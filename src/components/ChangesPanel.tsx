import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, CircleAlert, FileDiff, FolderGit2, FolderOpen, GitBranch, Quote } from "lucide-react";
import type { SessionChangesResult, SessionChangesUnavailable, SourceControlEntry, Workspace, WorkspaceFileChange, WorkspaceSourceControlResult } from "../types";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { FilterMenu } from "@/components/ui/filter-menu";
import { PaneState } from "@/components/ui/pane";
import { RowButton } from "@/components/ui/row";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Tip } from "@/components/ui/tooltip";
import { PatchView, type HunkRange } from "./DiffView";
import { GitActions } from "./GitActions";
import { glyphFor } from "./fileGlyph";
import { useResetOnChange } from "../useResetOnChange";
import { STATUS_LABEL, STATUS_LETTER, STATUS_TONE, refLabel, summarize, uncommittedSections, type ChangeSection } from "../gitStatus";

// The Changes pane: the checkout's Git state beside the conversation. One
// list, the way a source control sidebar reads: what is staged, what is
// changed but not staged, and what this branch already committed since it
// left its base, under a header that says which branch this is and what it
// is measured against.

/** Stats drift arrives in bursts while an agent writes; one reload after the
 *  burst is worth ten during it. */
export const STATS_REFRESH_DEBOUNCE_MS = 300;

/** How often an on-screen Changes pane re-reads the checkout. The stats drift
 *  is the fast path; this catches what it cannot see, such as an agent
 *  rewriting an already-changed line, or a commit made in a terminal. */
export const CHANGES_POLL_MS = 4000;

/** Which changes the list shows. */
export type ChangesScope = "all" | "uncommitted" | "chat";

const UNAVAILABLE: Record<SessionChangesUnavailable, { title: string; body: string }> = {
  no_turns: { title: "No turns recorded yet", body: "This chat's changes appear after its first turn." },
  snapshot_failed: { title: "Could not measure this chat's changes", body: "Snapshotting the folder failed or ran out of time." },
  not_git: { title: "No Git repository", body: "This chat's folder is not a Git repository." },
  no_folder: { title: "No folder", body: "This chat has no folder to measure." },
};

/** "42 minutes ago", coarse on purpose: it says when the baseline was taken. */
export function sinceLabel(iso: string | null | undefined, now = Date.now()): string {
  const then = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(then)) return "";
  const minutes = Math.max(0, Math.round((now - then) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} days ago`;
}

const sameEntry = (a: SourceControlEntry, b: SourceControlEntry) =>
  a.path === b.path && a.area === b.area && a.status === b.status && a.previousPath === b.previousPath
  && a.additions === b.additions && a.deletions === b.deletions && a.binary === b.binary;

const sameEntries = (a: readonly SourceControlEntry[], b: readonly SourceControlEntry[]) =>
  a.length === b.length && a.every((entry, index) => sameEntry(entry, b[index]));

/** A poll that found the same state must not re-render every row. */
export function sameSourceControl(a: WorkspaceSourceControlResult | undefined, b: WorkspaceSourceControlResult): boolean {
  if (!a) return false;
  if (a.repositoryState !== b.repositoryState || a.branch !== b.branch || a.head !== b.head || a.upstream !== b.upstream) return false;
  if (a.entriesTruncated !== b.entriesTruncated || a.compareUnavailable !== b.compareUnavailable || !sameEntries(a.entries, b.entries)) return false;
  if (a.ignored.length !== b.ignored.length || a.ignored.some((path, index) => path !== b.ignored[index])) return false;
  const left = a.compare;
  const right = b.compare;
  if (!left || !right) return left === right;
  return left.baseRef === right.baseRef && left.mergeBase === right.mergeBase && left.ahead === right.ahead
    && left.behind === right.behind && left.entriesTruncated === right.entriesTruncated && sameEntries(left.entries, right.entries);
}

/** A chat's own file as a row: the chat result carries its patch already. */
function chatEntry(file: WorkspaceFileChange): SourceControlEntry & { patch: string; patchTruncated: boolean } {
  const status = file.changeKind === "added" ? "added" : file.changeKind === "deleted" ? "deleted" : file.changeKind === "renamed" ? "renamed" : "modified";
  return {
    path: file.path, previousPath: file.previousPath, area: "unstaged", status,
    additions: file.binary ? null : file.additions, deletions: file.binary ? null : file.deletions, binary: file.binary,
    patch: file.patch, patchTruncated: file.patchTruncated,
  };
}

const rowKey = (entry: SourceControlEntry, section: string) => `${section}:${entry.area}:${entry.path}`;

function LineCounts({ additions, deletions, className }: { additions?: number | null; deletions?: number | null; className?: string }) {
  if (additions == null || deletions == null || (additions === 0 && deletions === 0)) return null;
  return <span className={cn("flex shrink-0 items-center gap-1 font-mono text-caption tabular-nums", className)}>
    {additions > 0 && <span className="text-success">+{additions}</span>}
    {deletions > 0 && <span className="text-destructive">−{deletions}</span>}
  </span>;
}

/** The diff under an opened row, read when the row opens and again on every
 *  poll while it stays open. The last good patch stays up during a reread. */
function EntryDiff({ workspaceId, entry, tick, patch: given, patchTruncated: givenTruncated, onQuoteHunk }: {
  workspaceId: string;
  entry: SourceControlEntry;
  tick: number;
  /** A patch the caller already has (a chat's own changes). */
  patch?: string;
  patchTruncated?: boolean;
  onQuoteHunk?: (range: HunkRange) => void;
}) {
  const [loaded, setLoaded] = useState<{ patch: string; truncated: boolean; binary: boolean }>();
  const [error, setError] = useState<string>();
  const { path, area, previousPath } = entry;
  useEffect(() => {
    if (given !== undefined) return;
    let live = true;
    bridgeApi.workspaceFileDiff(workspaceId, path, area, previousPath).then(result => {
      if (!live) return;
      setError(undefined);
      setLoaded(current => current && current.patch === result.patch && current.truncated === result.truncated && current.binary === result.binary ? current : result);
    }, failure => { if (live) setError(friendlyError(failure, "Bridge couldn't read this diff.")); });
    return () => { live = false; };
  }, [workspaceId, path, area, previousPath, tick, given]);

  const diff = given !== undefined ? { patch: given, truncated: Boolean(givenTruncated), binary: entry.binary } : loaded;
  if (error && !diff) return <p role="alert" className="px-3.5 py-3 text-meta text-destructive">{error}</p>;
  if (!diff) return <SkeletonRows label="Loading diff" rows={3} meta={false} framed={false} className="m-2" />;
  if (diff.binary) return <p className="px-3.5 py-3 text-meta text-muted-foreground">Binary file, no diff to show.</p>;
  if (!diff.patch.trim()) return <p className="px-3.5 py-3 text-meta text-muted-foreground">{diff.truncated ? "This diff is too large to show here. Open the file to read it." : "No line changes."}</p>;
  return <>
    <PatchView patch={diff.patch} path={path} onQuoteHunk={onQuoteHunk} />
    {diff.truncated && <p role="status" className="border-t border-warning/25 bg-warning/8 px-3.5 py-2 text-caption text-warning">Diff cut at its size limit. Open the file to read the rest.</p>}
  </>;
}

const EntryRow = memo(function EntryRow({ entry, workspaceId, expanded, tick, onToggle, onQuote, onOpenFile }: {
  entry: SourceControlEntry & { patch?: string; patchTruncated?: boolean };
  workspaceId: string;
  expanded: boolean;
  tick: number;
  onToggle: () => void;
  onQuote?: (path: string, range?: HunkRange) => void;
  onOpenFile?: (path: string) => void;
}) {
  const cut = entry.path.lastIndexOf("/");
  const name = entry.path.slice(cut + 1);
  const dir = cut > 0 ? entry.path.slice(0, cut) : "";
  const { Icon } = glyphFor(entry.path);
  const tone = STATUS_TONE[entry.status];
  const gone = entry.status === "deleted";
  const label = `${entry.path}, ${STATUS_LABEL[entry.status].toLowerCase()}${entry.previousPath ? ` from ${entry.previousPath}` : ""}`;
  return <div>
    <div className="group/row flex min-w-0 items-center pr-2">
      <Tip label={entry.previousPath ? `${entry.previousPath} → ${entry.path}` : entry.path}>
        <RowButton size="bare" shape="flush" onClick={onToggle} aria-expanded={expanded} aria-label={label} className="flex-1">
          <span className="flex min-h-7 w-full min-w-0 items-center gap-1.5 py-0.5 pl-3 pr-1.5 text-caption">
          <Icon size={13} strokeWidth={1.75} className={cn("shrink-0", tone)} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">
            <span className={cn("text-foreground", gone && "line-through decoration-foreground/40")}>{name}</span>
            {dir && <span className="ml-1.5 text-muted-foreground">{dir}</span>}
          </span>
          <LineCounts additions={entry.additions} deletions={entry.deletions} className="group-hover/row:hidden group-focus-within/row:hidden" />
          <span className={cn("w-3 shrink-0 text-center font-mono font-semibold group-hover/row:hidden group-focus-within/row:hidden", tone)} aria-hidden="true">{STATUS_LETTER[entry.status]}</span>
          </span>
        </RowButton>
      </Tip>
      <span className="hidden shrink-0 items-center group-hover/row:flex group-focus-within/row:flex">
        {onQuote && <Button variant="ghost" size="icon-compact" onClick={() => onQuote(entry.path)} aria-label={`Reference ${entry.path} in the composer`} tooltip="Reference in the composer">
          <Quote aria-hidden="true" />
        </Button>}
        {onOpenFile && !gone && <Button variant="ghost" size="icon-compact" onClick={() => onOpenFile(entry.path)} aria-label={`Open ${entry.path} in Files`} tooltip="Open in Files">
          <FolderOpen aria-hidden="true" />
        </Button>}
      </span>
    </div>
    {expanded && <div className="border-y border-border bg-code">
      <EntryDiff
        workspaceId={workspaceId}
        entry={entry}
        tick={tick}
        patch={entry.patch}
        patchTruncated={entry.patchTruncated}
        onQuoteHunk={onQuote ? range => onQuote(entry.path, range) : undefined}
      />
    </div>}
  </div>;
});

function SectionHeader({ label, count, hint, collapsed, onToggle }: { label: string; count: number; hint?: string; collapsed: boolean; onToggle: () => void }) {
  return <RowButton size="bare" tone="muted" shape="flush" onClick={onToggle} aria-expanded={!collapsed} className="mt-2">
    <span className="flex min-h-7 w-full min-w-0 items-center gap-1.5 px-3 py-0.5">
    <span className="flex min-w-0 items-center gap-1.5 text-caption font-semibold">
      <span className="truncate">{label}</span>
      <span className="font-medium tabular-nums">{count}</span>
      <ChevronDown size={12} className={cn("shrink-0 transition-transform", collapsed && "-rotate-90")} aria-hidden="true" />
    </span>
    {hint && <span className="ml-auto min-w-0 truncate font-mono text-caption normal-case text-muted-foreground">{hint}</span>}
    </span>
  </RowButton>;
}

/** Which branch, against what, how far apart. */
function BranchLine({ state }: { state: WorkspaceSourceControlResult }) {
  const compare = state.compare;
  const base = compare ? refLabel(compare.baseRef) : undefined;
  const head = state.branch ?? (state.head ? `detached at ${state.head.slice(0, 7)}` : "no commits yet");
  return <div className="min-w-0">
    <div className="flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground" role="group" aria-label={base ? `${head} compared with ${base}` : head}>
      <GitBranch size={13} className="shrink-0" aria-hidden="true" />
      <Tip label={state.branch ? `Current branch: ${state.branch}` : head}>
        <span className="min-w-0 truncate font-mono text-meta font-medium text-foreground" data-testid="changes-branch">{head}</span>
      </Tip>
      {base && compare && <>
        <span className="shrink-0" aria-hidden="true">→</span>
        <Tip label={`Compared with ${base}, from where this branch left it`}>
          <span className="min-w-0 shrink truncate font-mono" data-testid="changes-base">{base}</span>
        </Tip>
        {compare.ahead > 0 && <Tip label={`${compare.ahead} commit${compare.ahead === 1 ? "" : "s"} ahead of ${base}`}><span className="shrink-0 tabular-nums">↑{compare.ahead}</span></Tip>}
        {compare.behind > 0 && <Tip label={`${compare.behind} commit${compare.behind === 1 ? "" : "s"} behind ${base}`}><span className="shrink-0 tabular-nums">↓{compare.behind}</span></Tip>}
      </>}
    </div>
    {!compare && state.compareUnavailable && <p className="mt-0.5 text-caption text-muted-foreground">{state.compareUnavailable}</p>}
  </div>;
}

export function ChangesPanel({ workspace, sessionId, chatSignal, visible = false, onQuote, onOpenFile, onSaved, gitActions, turnActive = false, remoteReady, onRemoteChange, checkout }: {
  workspace: Workspace;
  /** The chat on screen. With it the scope menu offers this chat's own changes. */
  sessionId?: string;
  /** Changes when the chat's own stats drift, like the workspace stats do. */
  chatSignal?: string;
  /** On screen: poll as well as following the stats drift. */
  visible?: boolean;
  onQuote?: (path: string, range?: HunkRange) => void;
  onOpenFile?: (path: string) => void;
  /** Git state moved under a commit or push, so the workspace stats are stale. */
  onSaved?: () => void;
  gitActions?: boolean;
  turnActive?: boolean;
  remoteReady?: boolean;
  onRemoteChange?: (ready: boolean) => void;
  checkout?: { branch?: string | null; dirtyFiles?: number | null };
}) {
  const [scope, setScope] = useState<ChangesScope>("all");
  const [state, setState] = useState<WorkspaceSourceControlResult>();
  const [chat, setChat] = useState<SessionChangesResult>();
  const [loadError, setLoadError] = useState<string>();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // Bumped by every read, so an opened row rereads its diff with the list.
  const [tick, setTick] = useState(0);
  const requestGeneration = useRef(0);
  const statsSeen = useRef<string>();

  const reload = useCallback(async () => {
    const generation = ++requestGeneration.current;
    try {
      const [next, nextChat] = await Promise.all([
        bridgeApi.workspaceSourceControl(workspace.id),
        scope === "chat" && sessionId ? bridgeApi.sessionChanges(sessionId, true) : Promise.resolve(undefined),
      ]);
      if (generation !== requestGeneration.current) return;
      setState(current => sameSourceControl(current, next) ? current : next);
      if (nextChat) setChat(nextChat);
      setLoadError(undefined);
      setTick(value => value + 1);
    } catch (error) {
      if (generation !== requestGeneration.current) return;
      setLoadError(friendlyError(error, "Bridge couldn't read the changes. Try again."));
    }
  }, [scope, sessionId, workspace.id]);

  // Another chat or folder starts from nothing, before its first frame paints.
  useResetOnChange([sessionId, workspace.id], () => {
    setState(undefined); setChat(undefined); setLoadError(undefined); setExpanded(new Set()); setScope("all");
  });
  useEffect(() => {
    statsSeen.current = undefined;
    // oxlint-disable-next-line react/set-state-in-effect -- reload sets state only from its answer, after an await
    void reload();
    return () => { requestGeneration.current += 1; };
  }, [reload]);

  // The workspace's own stats are the change signal: the runtime pushes them
  // while an agent writes, so a drift rereads in place after the burst.
  useEffect(() => {
    const stats = `${workspace.dirtyFiles}:${workspace.additions}:${workspace.deletions}:${workspace.branch}:${chatSignal ?? ""}`;
    if (statsSeen.current === undefined) {
      statsSeen.current = stats;
      return;
    }
    if (statsSeen.current === stats) return;
    statsSeen.current = stats;
    const timer = window.setTimeout(() => void reload(), STATS_REFRESH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [workspace.dirtyFiles, workspace.additions, workspace.deletions, workspace.branch, chatSignal, reload]);

  // While on screen, reread on a slow serial clock. A failed poll keeps the
  // last good list. A hidden window skips the reread and catches up on return.
  useEffect(() => {
    if (!visible) return;
    let timer: number | undefined;
    let live = true;
    let missed = false;
    const next = () => {
      timer = window.setTimeout(() => {
        if (document.visibilityState === "hidden") { missed = true; next(); return; }
        void reload().finally(() => { if (live) next(); });
      }, CHANGES_POLL_MS);
    };
    const onVisible = () => {
      if (!missed || document.visibilityState !== "visible") return;
      missed = false;
      void reload();
    };
    document.addEventListener("visibilitychange", onVisible);
    next();
    return () => { live = false; window.clearTimeout(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [visible, reload]);

  const handleSaved = useCallback(() => {
    void reload();
    onSaved?.();
  }, [reload, onSaved]);

  const toggle = (setter: typeof setCollapsed, key: string) => setter(previous => {
    const next = new Set(previous);
    if (!next.delete(key)) next.add(key);
    return next;
  });

  const sections = useMemo<ChangeSection[]>(() => {
    if (!state) return [];
    if (scope === "chat") {
      const files = chat?.available ? chat.changes?.files ?? [] : [];
      return [{ id: "changes", label: "Changed in this chat", entries: files.map(chatEntry) }];
    }
    const uncommitted = uncommittedSections(state.entries);
    if (scope === "uncommitted" || !state.compare) return uncommitted;
    return [...uncommitted, { id: "committed", label: "Committed on branch", entries: state.compare.entries }];
  }, [state, scope, chat]);

  const uncommittedSummary = useMemo(() => summarize(state?.entries ?? []), [state]);
  const allSummary = useMemo(() => summarize([...(state?.entries ?? []), ...(state?.compare?.entries ?? [])]), [state]);
  const shown = scope === "all" ? allSummary : scope === "uncommitted" ? uncommittedSummary : summarize(sections.flatMap(section => section.entries));

  // A list Git had more rows for than one answer carries counts from below.
  const cut = scope !== "chat" && Boolean(state?.entriesTruncated || (scope === "all" && state?.compare?.entriesTruncated));
  const ahead = state?.compare?.ahead ?? 0;
  const scopeOptions = [
    { value: "all" as const, label: "All changes", hint: `${allSummary.files} file${allSummary.files === 1 ? "" : "s"}${ahead ? ` · ${ahead} commit${ahead === 1 ? "" : "s"}` : ""}` },
    { value: "uncommitted" as const, label: "Uncommitted", hint: uncommittedSummary.files ? `${uncommittedSummary.files} file${uncommittedSummary.files === 1 ? "" : "s"}` : "None" },
    ...(sessionId ? [{ value: "chat" as const, label: "This chat", hint: "Files this chat's turns changed" }] : []),
  ];

  const notGit = state?.repositoryState === "not_git";
  // Keyed so one instance survives the layouts below: a failed poll never
  // drops a prepared approval or a half-typed commit message.
  const actions = gitActions && sessionId && state && !notGit
    ? <GitActions key="git-actions" sessionId={sessionId} branch={checkout?.branch ?? state.branch} dirtyFiles={checkout?.dirtyFiles} turnActive={turnActive} remoteReady={remoteReady} onRemoteChange={onRemoteChange} onChanged={handleSaved} />
    : null;

  const frame = (body: ReactNode) => <div className="@container/changes flex h-full w-full flex-col">
    <div className="shrink-0 border-b border-border px-3 pb-1.5 pt-3">
      {state && !notGit ? <BranchLine state={state} /> : <div className="text-meta font-medium text-muted-foreground">Changes</div>}
      {state && !notGit && <div className="-ml-2 mt-1 flex min-w-0 items-center gap-1">
        <FilterMenu label="Which changes" tone="ghost" width={240} value={scope} options={scopeOptions} onChange={value => { setScope(value); setExpanded(new Set()); }} />
        <span className="text-caption tabular-nums text-muted-foreground" data-testid="changes-count">{shown.files}{cut ? "+" : ""}</span>
        {shown.known && shown.files > 0 && <span className="ml-auto flex items-center gap-1.5 font-mono text-caption tabular-nums">
          <span className="text-success">+{shown.additions}</span>
          <span className="text-destructive">−{shown.deletions}</span>
        </span>}
      </div>}
    </div>
    {actions && <div className="shrink-0 px-3 pt-2">{actions}</div>}
    <div className="min-h-0 flex-1 overflow-y-auto pb-4">{body}</div>
  </div>;

  if (loadError && !state) return frame(<PaneState icon={CircleAlert} title="Could not load changes" role="alert" action={<Button variant="outline" onClick={() => void reload()}>Try again</Button>}>{loadError}</PaneState>);
  if (!state) return frame(<SkeletonRows label="Loading changes" rows={6} lead="dot" meta={false} framed={false} className="m-3" />);
  if (notGit) return frame(<PaneState icon={FolderGit2} title="No Git repository">This folder is open in Files, but Changes needs a Git repository.</PaneState>);
  if (scope === "chat") {
    if (!chat) return frame(<SkeletonRows label="Loading this chat's changes" rows={4} lead="dot" meta={false} framed={false} className="m-3" />);
    if (!chat.available) {
      const reason = UNAVAILABLE[chat.unavailableReason ?? "no_turns"];
      return frame(<PaneState icon={FileDiff} title={reason.title} role="status" action={<Button variant="outline" onClick={() => setScope("all")}>Show all changes</Button>}>{reason.body}</PaneState>);
    }
  }

  const nothing = sections.every(section => section.entries.length === 0);
  const emptyBody = scope === "chat"
    ? "This chat's turns have not changed any files, or their changes were undone."
    : scope === "uncommitted" || !state.compare
      ? "The working tree matches the last commit."
      : `The working tree matches the last commit, and this branch has nothing beyond ${refLabel(state.compare.baseRef)}.`;
  if (nothing) return frame(<PaneState icon={FileDiff} title={scope === "chat" ? "No changes from this chat" : "No changes"} role="status">{emptyBody}</PaneState>);

  return frame(<>
    {loadError && <p role="alert" className="mx-3 mt-2 text-caption text-destructive">{loadError}</p>}
    {scope === "chat" && chat?.since && <p className="mx-3 mt-2 text-caption text-muted-foreground">
      Measured from before this chat's first turn, {sinceLabel(chat.since)}, across {chat.turns} turn{chat.turns === 1 ? "" : "s"}.
    </p>}
    {sections.map(section => {
      const isCollapsed = collapsed.has(section.id);
      const hint = section.id === "committed" && state.compare ? `vs ${refLabel(state.compare.baseRef)}` : undefined;
      const truncated = section.id === "committed" ? state.compare?.entriesTruncated : section.id !== "conflicts" && scope !== "chat" && state.entriesTruncated;
      return <section key={section.id} aria-label={section.label}>
        <SectionHeader label={section.label} count={section.entries.length} hint={hint} collapsed={isCollapsed} onToggle={() => toggle(setCollapsed, section.id)} />
        {!isCollapsed && <>
          {section.entries.length === 0 && <p className="px-3 py-1 text-caption text-muted-foreground">Nothing here.</p>}
          {section.entries.map(entry => {
            const key = rowKey(entry, section.id);
            return <EntryRow
              key={key}
              entry={entry}
              workspaceId={workspace.id}
              expanded={expanded.has(key)}
              tick={tick}
              onToggle={() => toggle(setExpanded, key)}
              onQuote={onQuote}
              onOpenFile={onOpenFile}
            />;
          })}
          {truncated && <p role="status" className="px-3 py-1 text-caption text-warning">More files changed than this list carries.</p>}
        </>}
      </section>;
    })}
  </>);
}
