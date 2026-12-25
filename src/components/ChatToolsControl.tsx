import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { ChevronDown, Lock, RotateCw, Search, ToggleRight, Wrench, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MenuPanel, MenuSeparator, useMenuPanel } from "@/components/ui/menu-panel";
import { SegmentedGroup, SegmentedItem } from "@/components/ui/segmented";
import { Skeleton, SkeletonRows, pendingClass } from "@/components/ui/skeleton";
import { Tip } from "@/components/ui/tooltip";
import { bridgeApi } from "../api";
import { allOn, baseChoice, fits, leavesOut, overlay, removed, switched, type Choice } from "../chatToolChoice";
import { foldedTools, groupTools, LONG_LIST, matchesTool, sectionItems, shortLabel, TOOL_SECTIONS, toolTabs, type ToolTab } from "../chatToolList";
import { relativeTime } from "../connectorSurface";
import { formatTokens } from "../contextBreakdown";
import { friendlyError } from "../errors";
import { normalizeAccount } from "../providerAccounts";
import type { ChatToolItem, ChatTools, ChatToolSelection, ChatToolsDraft } from "../types";
import { RowButton } from "@/components/ui/row";
import { SwitchTrack } from "@/components/ui/switch";
import { useLatest } from "../useLatest";

/**
 * The connectors and skills a chat starts with, beside the access control.
 *
 * A choice only leaves items out, so the chip counts what is off. A chat saves
 * each switch through the shared busy guard and applies it at its next turn. A
 * busy chat refuses and keeps its old choice. A draft has no chat yet, so its
 * choice stays with the caller and travels inside the create of the chat.
 */
export type ChatToolsControlProps = { disabled?: boolean; host?: ChatToolsHost } & (
  | { sessionId: string; harness: string; account?: string | null; draft?: undefined }
  | { draft: ChatToolsDraft; choice: ChatToolSelection | null; onChoiceChange: (choice: ChatToolSelection | null) => void; sessionId?: undefined }
);

/** What the tools say about themselves on the trigger of the control that hosts them. */
export type ChatToolsSummary = {
  /** Short words for a choice that differs from all on, such as "3 tools off". Null at all on. */
  change: string | null;
  /** The row's own words in the host's panel. */
  status: string;
  loading: boolean;
};

/** Another control draws the trigger and opens the panel: the Options menu. */
export type ChatToolsHost = {
  trigger: RefObject<HTMLButtonElement>;
  /** Each new value opens the panel. */
  openRequest: number;
  /** Null when this chat has no tools to list. */
  onSummary: (summary: ChatToolsSummary | null) => void;
};

type Notice = { tone: "saved" | "refusal" | "error"; text: string };
/** A server and a skill can share a name, so a row is its kind and its id. */
type RowId = { kind: string; id: string };
type Pending = RowId & { on: boolean | null };
const sameRow = (a: RowId, b: RowId) => a.kind === b.kind && a.id === b.id;

const HARNESS_LABEL: Record<string, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode" };
const describeTarget = (harness: string, account: string | null) =>
  `${HARNESS_LABEL[harness] ?? harness} (${account ? `account ${account}` : "own login"})`;

export function ChatToolsControl(props: ChatToolsControlProps) {
  const { disabled, host } = props;
  const menu = useMenuPanel<HTMLButtonElement>({ width: 376, height: 480, beside: true, anchorTo: host?.trigger });
  const sessionId = props.sessionId;
  const draftHarness = props.draft?.harness;
  const draftAccount = props.draft?.account ?? null;
  const draftWorkspace = props.draft?.workspaceId ?? null;
  const key = sessionId
    ? `chat:${sessionId}:${props.harness}:${props.account ?? ""}`
    : `draft:${draftHarness}:${draftAccount ?? ""}:${draftWorkspace ?? ""}`;
  const [view, setView] = useState<{ key: string; data?: ChatTools; error?: string }>({ key });
  const [pending, setPending] = useState<Pending | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<ToolTab>("Connectors");
  const [expanded, setExpanded] = useState<readonly string[]>([]);
  const generation = useRef(0);
  // The read in flight of each target. A read that a save can outdate is not shared.
  const inFlight = useRef(new Map<string, { read: Promise<ChatTools>; shared: boolean }>());
  // The save in flight of each target, so a return to a chat shows its save.
  const saves = useRef(new Map<string, Pending>());
  // The target on screen, or null after the control unmounts.
  const shown = useRef<string | null>(null);
  const refocus = useRef<RowId | null>(null);
  const refocusFrame = useRef<number | null>(null);

  const read = useCallback((fresh: boolean): Promise<ChatTools> => {
    const prior = inFlight.current.get(key);
    if (prior?.shared && !fresh) return prior.read;
    const params = sessionId ? { sessionId } : { draft: { harness: draftHarness ?? "", account: draftAccount, workspaceId: draftWorkspace } };
    const start = () => bridgeApi.chatTools(params);
    // A warm Codex read sends three requests under a limit of four for each chat, so
    // a new read of the same target starts when the read in flight ends.
    const entry = { read: prior ? prior.read.then(start, start) : start(), shared: !saves.current.has(key) };
    const release = () => { if (inFlight.current.get(key) === entry) inFlight.current.delete(key); };
    entry.read.then(release, release);
    inFlight.current.set(key, entry);
    return entry.read;
  }, [key, sessionId, draftHarness, draftAccount, draftWorkspace]);

  const load = useCallback(async (fresh = false) => {
    const ticket = ++generation.current;
    try {
      const data = await read(fresh);
      if (ticket === generation.current) setView({ key, data });
    } catch (error) {
      // A failed read keeps the last list of this chat on screen.
      if (ticket === generation.current) setView(current => ({ key, data: current.key === key ? current.data : undefined, error: friendlyError(error, "Couldn't load this chat's tools.") }));
    }
  }, [key, read]);

  useEffect(() => {
    shown.current = key;
    setPending(saves.current.get(key) ?? null);
    setNotice(null);
    refocus.current = null;
    void load();
    return () => {
      // A late answer for the old target, or after an unmount, changes no state.
      shown.current = null;
      generation.current += 1;
    };
  }, [key, load]);

  // The menu gives the focus to its trigger after a click on an item, but a switch leaves
  // the menu open. The switch takes the focus back once it is enabled again.
  const { panelRef, triggerRef } = menu;
  const restoreFocus = useCallback(() => {
    const row = refocus.current;
    if (row === null) return;
    const panel = panelRef.current;
    const target = [...panel?.querySelectorAll<HTMLElement>("[data-tool-item]") ?? []]
      .find(element => sameRow({ kind: element.dataset.toolKind ?? "", id: element.dataset.toolItem ?? "" }, row))
      ?.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"]');
    if (panel && target?.disabled) return;
    refocus.current = null;
    const active = document.activeElement;
    if (target && (active === triggerRef.current || active === document.body || panel?.contains(active))) target.focus();
  }, [panelRef, triggerRef]);
  const requestFocus = (row: RowId) => {
    refocus.current = row;
    if (refocusFrame.current !== null) window.cancelAnimationFrame(refocusFrame.current);
    refocusFrame.current = window.requestAnimationFrame(() => {
      refocusFrame.current = null;
      restoreFocus();
    });
  };
  useEffect(() => {
    if (!pending) restoreFocus();
  }, [pending, restoreFocus]);
  // A focus request ends when the menu closes or the control unmounts.
  useEffect(() => {
    if (!menu.open) return;
    return () => {
      refocus.current = null;
      if (refocusFrame.current !== null) window.cancelAnimationFrame(refocusFrame.current);
      refocusFrame.current = null;
    };
  }, [menu.open]);

  const data = view.key === key ? view.data : undefined;
  const loadError = view.key === key ? view.error : undefined;
  const saved = props.draft ? props.choice : data?.choice ?? null;
  // A draft knows its own target, so it finds a choice for another target with no read.
  const draftTarget = props.draft && saved && !fits(saved, props.draft.harness, normalizeAccount(props.draft.harness, draftAccount))
    ? `Chosen for ${describeTarget(saved.harness, normalizeAccount(saved.harness, saved.account))}, not applied`
    : null;
  const unitless = !!data && data.items.length === 0 && data.sources.length === 0;
  // A harness with no units lists nothing and reads nothing. The create refuses a draft
  // choice for another target, so that choice stays in view until the person clears it.
  const hidden = unitless && !draftTarget;

  const account = data ? normalizeAccount(data.harness, data.account) : null;
  const own = !!data && fits(saved, data.harness, account);
  const base = data ? baseChoice(saved, data.harness, account) : null;
  // The host reads a draft without its choice, so the local choice sets the states. The
  // host also sets the states from a choice of another account, which the next launch ignores.
  const local = !!props.draft || (!!saved && !own);
  const items = !data || !base ? [] : local ? overlay(data.items.filter(entry => entry.seen), base) : data.items;
  const offCount = items.filter(item => item.state === "off").length;
  const notApplied = draftTarget ?? (data && !data.selection.applies ? data.selection.notAppliedReason ?? "Not applied" : null);
  const choiceNotApplied = !!notApplied && !!saved;

  const change = async (next: Choice, mine: Pending) => {
    if (!data) return;
    setNotice(null);
    if (props.draft) {
      props.onChoiceChange(next);
      return;
    }
    if (!sessionId) return;
    // The answer of a save reaches the state only while its chat is on screen, also
    // after the person left the chat and came back to it.
    const target = key;
    const here = () => shown.current === target;
    const end = () => { if (saves.current.get(target) === mine) saves.current.delete(target); };
    // A save outdates each read that started before it, and no later read shares one.
    ++generation.current;
    const prior = inFlight.current.get(target);
    if (prior) prior.shared = false;
    saves.current.set(target, mine);
    setPending(mine);
    try {
      const outcome = await bridgeApi.updateChatTools({ sessionId, expectedRevision: data.selection.revision, selection: next });
      if (!here()) return end();
      if (outcome.refusal) {
        end();
        setPending(null);
        setNotice({ tone: "refusal", text: friendlyError(outcome.refusal, "The tool choice wasn't saved.") });
        return;
      }
      const ticket = ++generation.current;
      const fresh = await read(true).catch(() => null);
      end();
      if (!here()) return;
      setPending(null);
      // The saved choice belongs to the target of the chat, so it applies.
      if (ticket === generation.current) setView({ key: target, data: fresh ?? {
        ...data,
        choice: next,
        items: overlay(data.items.filter(entry => entry.seen), next),
        selection: { revision: outcome.revision ?? data.selection.revision + 1, harness: next.harness, account: next.account, applies: true, notAppliedReason: null },
      } });
      setNotice({ tone: "saved", text: "Saved. The change applies at the next turn." });
    } catch (error) {
      end();
      if (!here()) return;
      setPending(null);
      setNotice({ tone: "error", text: friendlyError(error, "Couldn't save the tool choice.") });
      // A stale revision means another window saved first: show its choice.
      void load(true);
    }
  };

  // A chat that the harness did not resume with a changed set needs the exact set of no
  // choice, and a list of each Claude skill is not that set.
  const turnAllOn = () => {
    if (!base) return;
    if (!props.draft) return void change(allOn(base), { kind: "all", id: "", on: true });
    // A draft drops its choice: no choice is the same set, and it fits each target.
    setNotice(null);
    props.onChoiceChange(null);
  };
  const turningAllOn = pending?.kind === "all";

  const long = items.length > LONG_LIST;
  const wanted = long ? query.trim() : "";
  const tabs = long && !wanted ? toolTabs(items) : [];
  // The last item of a tab can go, such as the last one that was off.
  const activeTab = tabs.find(entry => entry.tab === tab)?.tab ?? tabs[0]?.tab;
  const visible = wanted ? items.filter(item => matchesTool(item, wanted)) : activeTab === "Off" ? items.filter(item => item.state === "off") : items;
  const sections = TOOL_SECTIONS
    .filter(section => !activeTab || activeTab === "Off" || section.title === activeTab)
    .map(section => ({ title: section.title, members: sectionItems(visible, section) }))
    .filter(section => section.members.length > 0);

  const loading = !data && !loadError;
  const chipLabel = loading ? "Tools: loading" : choiceNotApplied ? "Tools: not applied" : offCount ? `Tools: ${offCount} left out` : "Tools: all on";
  const summaryChange = loading ? null : choiceNotApplied ? "Tools not applied" : offCount ? `${offCount} ${offCount === 1 ? "tool" : "tools"} off` : null;
  const status = loading ? "Loading" : choiceNotApplied ? "Not applied" : offCount ? `${offCount} off` : loadError ? "Couldn't load" : "All on";
  const onSummary = host?.onSummary;
  useEffect(() => {
    onSummary?.(hidden ? null : { change: summaryChange, status, loading });
  }, [onSummary, hidden, summaryChange, status, loading]);
  useEffect(() => () => onSummary?.(null), [onSummary]);
  const toggle = () => {
    if (!menu.open) {
      setNotice(null);
      setQuery("");
      setTab("Connectors");
      setExpanded([]);
      if (!pending) void load();
    }
    menu.toggle();
  };
  const toggleRef = useLatest(toggle);
  const openRequest = host?.openRequest ?? 0;
  const handledRequest = useRef(openRequest);
  useEffect(() => {
    if (openRequest === handledRequest.current) return;
    handledRequest.current = openRequest;
    if (!menu.open) toggleRef.current();
  }, [openRequest, toggleRef, menu.open]);
  if (hidden) return null;

  return <>
    {!host && <Button
      ref={menu.triggerRef}
      variant="ghost"
      disabled={disabled}
      onClick={toggle}
      aria-haspopup="menu"
      aria-expanded={menu.open}
      aria-busy={loading || undefined}
      aria-label={chipLabel}
      tooltip={notApplied ?? (offCount ? `${offCount} left out of this chat` : "The connectors and skills of this chat")}
      className="min-w-0"
    >
      <Wrench size={13} aria-hidden="true" className="shrink-0" />
      <span className="whitespace-nowrap @max-lg/composer:hidden">Tools</span>
      {loading
        ? <Skeleton className="h-2.5 w-8" />
        : choiceNotApplied
        ? <span className="whitespace-nowrap text-warning">not applied</span>
        : offCount > 0 && <span className="whitespace-nowrap rounded-full bg-accent px-1.5 tabular-nums text-foreground">{offCount} off</span>}
      <ChevronDown size={14} className={cn("shrink-0 transition-transform @max-md/composer:hidden", menu.open && "rotate-180")} aria-hidden="true" />
    </Button>}
    {/* A long list keeps its height, so the search field stays in place while the results change. */}
    <MenuPanel controller={menu} label="Tools of this chat" className={cn("@container flex flex-col", long && "h-120")}>
      <div className="shrink-0 px-2 pb-1.5 pt-1">
        <div className="flex min-h-6 items-center justify-between gap-2">
          <p className="text-ui font-medium text-foreground">Tools of this chat</p>
          {base && leavesOut(base) && <Button
            variant="ghost"
            role="menuitem"
            tabIndex={-1}
            disabled={!!pending || disabled}
            onClick={turnAllOn}
            loading={turningAllOn}
            className="-mr-1"
          ><ToggleRight className="size-3" aria-hidden="true" />Turn all on</Button>}
        </div>
        <p className="text-caption leading-4 text-muted-foreground">
          {props.draft ? "Turn off what this chat does not need." : "Turn off what this chat does not need, from its next turn."}
        </p>
      </div>
      {notApplied && <div className="mx-1 mb-1 shrink-0 rounded-md bg-accent px-2 py-1.5">
        <p role="note" className="text-caption leading-4 text-warning">{notApplied}</p>
        {/* The create refuses a draft choice for another target, so the draft can drop it. */}
        {props.draft && draftTarget && <Button
          variant="outline"
          role="menuitem"
          tabIndex={-1}
          disabled={disabled}
          onClick={() => { setNotice(null); props.onChoiceChange(null); }}
          className="mt-1"
        ><X className="size-3" aria-hidden="true" />Clear this choice</Button>}
      </div>}
      {notice && <p
        role={notice.tone === "saved" ? "status" : "alert"}
        className={cn("mx-1 mb-1 shrink-0 px-1 text-caption leading-4", notice.tone === "error" ? "text-destructive" : notice.tone === "refusal" ? "text-warning" : "text-muted-foreground")}
      >{notice.text}</p>}
      {loading && <SkeletonRows label="Loading tools" rows={4} meta={false} trailing framed={false} density="menu" />}
      {!data && loadError && <div className="px-2 py-1.5">
        <p role="alert" className="text-caption leading-4 text-destructive">{loadError}</p>
        <Button variant="ghost" role="menuitem" tabIndex={-1} onClick={() => void load()} className="-ml-2 mt-1">
          <RotateCw className="size-3" aria-hidden="true" />Try again
        </Button>
      </div>}
      {long && <ToolSearch query={query} onQuery={setQuery} trigger={triggerRef} />}
      {tabs.length > 1 && <SegmentedGroup tabs label="Kind of tool" className="mx-1 mb-1">
        {tabs.map(entry => <SegmentedItem key={entry.tab} tab active={entry.tab === activeTab} onClick={() => setTab(entry.tab)} className="flex-1">
          {entry.tab}<span className="tabular-nums text-muted-foreground @max-xs:hidden">{entry.count}</span>
        </SegmentedItem>)}
      </SegmentedGroup>}
      {/* A new tab or search starts at the top of its list. */}
      {data && base && <div key={`${activeTab ?? ""}:${wanted}`} data-tool-list="" className={cn("flex-1 overflow-y-auto", long ? "min-h-28" : "min-h-0")}>
        {!items.length && <p className="px-2 py-1.5 text-meta text-muted-foreground">
          {unitless ? data.selection.notAppliedReason ?? "Nothing to list yet." : "Nothing to list yet."}
        </p>}
        {wanted && !visible.length && <p role="status" className="px-2 py-3 text-ui text-muted-foreground">No tools match “{wanted}”.</p>}
        {sections.map(section => {
          const groups = groupTools(section.members);
          return <div key={section.title} role="group" aria-label={section.title} className="pb-1">
            {/* The tab already names its section. */}
            {section.title !== activeTab && <p className="px-2 pb-0.5 pt-1.5 text-caption font-medium text-muted-foreground">{section.title}</p>}
            {groups.map(([group, entries]) => {
              const id = `${section.title}:${group}`;
              const folded = foldedTools(entries);
              // A search and the Off tab are already short answers, so they fold nothing.
              const folds = long && !wanted && activeTab !== "Off" && folded.length < entries.length;
              const open = expanded.includes(id);
              return <div key={group}>
              {(groups.length > 1 || entries.some(entry => shortLabel(entry) !== entry.label)) && <p className="px-2 pt-1.5 text-caption text-faint">{group}</p>}
              {(folds && !open ? folded : entries).map(item => <ToolRow
                key={`${item.kind}:${item.id}`}
                item={item}
                pending={pending && sameRow(pending, item) ? pending : null}
                busy={!!pending || !!disabled}
                onSwitch={on => {
                  requestFocus(item);
                  void change(switched(base, item, on, items), { kind: item.kind, id: item.id, on });
                }}
                onRemove={() => void change(removed(base, item), { kind: item.kind, id: item.id, on: null })}
              />)}
              {folds && <Button variant="ghost" aria-expanded={open} aria-label={open ? `Show less of ${group}` : `Show all ${entries.length} of ${group}`}
                onClick={() => setExpanded(open ? expanded.filter(entry => entry !== id) : [...expanded, id])}>
                {open ? "Show less" : `Show all ${entries.length}`}
                <ChevronDown className={cn("size-3", open && "rotate-180")} aria-hidden="true" />
              </Button>}
            </div>;
            })}
          </div>;
        })}
        {!wanted && data.sources.length > 0 && <>
          <MenuSeparator />
          <div className="px-2 pb-1 pt-0.5 text-caption leading-4 text-muted-foreground">
            <p className="font-medium">Read from</p>
            {data.sources.map(source => <p key={`${source.kind}:${source.label}`} className={cn(!source.available && "text-faint")}>
              {source.label}{source.available && source.at ? ` · ${relativeTime(source.at)}` : ""}
              {source.note ? <span className="block text-faint">{source.note}</span> : null}
            </p>)}
          </div>
        </>}
      </div>}
    </MenuPanel>
  </>;
}

/** The search field of a long list. It takes the focus when the menu opens, and the arrows go on to the rows. */
function ToolSearch({ query, onQuery, trigger }: { query: string; onQuery: (query: string) => void; trigger: RefObject<HTMLButtonElement> }) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const active = document.activeElement;
    if (active === trigger.current || active === document.body) input.current?.focus();
  }, [trigger]);
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Home" || event.key === "End") return event.stopPropagation();
    if (event.key === "Escape" && query) {
      event.preventDefault();
      event.stopPropagation();
      onQuery("");
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    event.stopPropagation();
    const rows = event.currentTarget.closest('[role="menu"]')?.querySelectorAll<HTMLElement>('[data-tool-list] [role^="menuitem"]:not([disabled])');
    rows?.[event.key === "ArrowDown" ? 0 : rows.length - 1]?.focus();
  };
  return <div className="mx-1 mb-1.5 flex h-8 shrink-0 items-center gap-2 rounded-md border border-foreground/15 px-2 text-ui">
    <Search size={13} className="shrink-0 text-muted-foreground" aria-hidden="true" />
    <Input unstyled size="bare" ref={input} className="min-w-0 flex-1" value={query} onChange={event => onQuery(event.target.value)} onKeyDown={onKeyDown}
      placeholder="Search tools" aria-label="Search tools" autoComplete="off" autoCorrect="off" spellCheck={false} />
    {query && <Button variant="ghost" size="icon" aria-label="Clear search" tooltip="Clear search" onClick={() => { onQuery(""); input.current?.focus(); }}><X aria-hidden="true" /></Button>}
  </div>;
}

function figureText(item: ChatToolItem): string | null {
  return item.tokens ? `${formatTokens(item.tokens.value)} tokens · ${item.tokens.source}` : null;
}

function ToolRow({ item, pending, busy, onSwitch, onRemove }: {
  item: ChatToolItem;
  pending: Pending | null;
  busy: boolean;
  onSwitch: (on: boolean) => void;
  onRemove: () => void;
}) {
  const figure = figureText(item);
  const remove = !item.seen && <Button
    variant="ghost"
    size="icon"
    role="menuitem"
    tabIndex={-1}
    disabled={busy}
    onClick={onRemove}
    aria-label={`Remove ${item.label} from the choice`}
    tooltip="Remove from the choice"
    loading={pending?.on === null}
  ><X aria-hidden="true" /></Button>;
  const meta = <>
    {item.fixedReason && <span className="block text-caption leading-4 text-muted-foreground">{item.fixedReason}</span>}
    {figure && <Tip label={figure}><span className="block truncate text-caption leading-4 text-muted-foreground">{figure}</span></Tip>}
    {!item.seen && <span className="block text-caption leading-4 text-faint">Saved, not listed now</span>}
  </>;
  if (item.state === "fixed") {
    return <div data-tool-kind={item.kind} data-tool-item={item.id} className="flex items-start gap-2 rounded-md px-2 py-1.5">
      <Lock size={12} aria-hidden="true" className="mt-0.5 shrink-0 text-faint" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-ui text-foreground">{shortLabel(item)}</span>
        {meta}
      </span>
      {remove}
    </div>;
  }
  const on = pending?.on ?? item.state === "on";
  return <div data-tool-kind={item.kind} data-tool-item={item.id} className="flex items-center gap-1">
    <RowButton size="bare" tone="default" shape="card"
      role="menuitemcheckbox"
      tabIndex={-1}
      aria-checked={on}
      disabled={busy}
      onClick={() => onSwitch(!on)}
      aria-busy={pending?.on != null || undefined}><span className={cn("flex min-h-7 min-w-0 flex-1 items-center gap-2 px-2 py-1", pendingClass(pending?.on != null))}>
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate text-ui", on ? "text-foreground" : "text-muted-foreground")}>{shortLabel(item)}</span>
        {meta}
      </span>

      <SwitchTrack checked={on} busy={busy} />
    </span></RowButton>
    {remove}
  </div>;
}
