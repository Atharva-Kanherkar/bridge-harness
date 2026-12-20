import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, Lock, RotateCw, ToggleRight, Wrench, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { MenuPanel, MenuSeparator, useMenuPanel } from "@/components/ui/menu-panel";
import { Skeleton, SkeletonRows, pendingClass } from "@/components/ui/skeleton";
import { Tip } from "@/components/ui/tooltip";
import { bridgeApi } from "../api";
import { allOn, baseChoice, fits, leavesOut, overlay, removed, switched, type Choice } from "../chatToolChoice";
import { relativeTime } from "../connectorSurface";
import { formatTokens } from "../contextBreakdown";
import { friendlyError } from "../errors";
import { normalizeAccount } from "../providerAccounts";
import type { ChatToolItem, ChatTools, ChatToolSelection, ChatToolsDraft } from "../types";
import { RowButton } from "@/components/ui/row";
import { SwitchTrack } from "@/components/ui/switch";

export type ChatToolsControlProps = { disabled?: boolean } & (
  | { sessionId: string; harness: string; account?: string | null; draft?: undefined }
  | { draft: ChatToolsDraft; choice: ChatToolSelection | null; onChoiceChange: (choice: ChatToolSelection | null) => void; sessionId?: undefined }
);

type Notice = { tone: "saved" | "refusal" | "error"; text: string };
type RowId = { kind: string; id: string };
type Pending = RowId & { on: boolean | null };
const sameRow = (a: RowId, b: RowId) => a.kind === b.kind && a.id === b.id;

const HARNESS_LABEL: Record<string, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode" };
const SECTIONS = [
  { title: "Connectors", kinds: ["server", "apps", "app"] },
  { title: "Skills", kinds: ["skill", "allSkills"] },
  { title: "Plugins", kinds: ["plugin"] },
] as const;

const describeTarget = (harness: string, account: string | null) =>
  `${HARNESS_LABEL[harness] ?? harness} (${account ? `account ${account}` : "own login"})`;

function grouped(items: ChatToolItem[]): [string, ChatToolItem[]][] {
  const groups = new Map<string, ChatToolItem[]>();
  for (const item of items) groups.set(item.group, [...groups.get(item.group) ?? [], item]);
  return [...groups];
}

export function ChatToolsControl(props: ChatToolsControlProps) {
  const { disabled } = props;
  const menu = useMenuPanel<HTMLButtonElement>({ width: 336, height: 480 });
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
  const generation = useRef(0);
  const inFlight = useRef(new Map<string, { read: Promise<ChatTools>; shared: boolean }>());
  const saves = useRef(new Map<string, Pending>());
  const shown = useRef<string | null>(null);
  const refocus = useRef<RowId | null>(null);
  const refocusFrame = useRef<number | null>(null);

  const read = useCallback((fresh: boolean): Promise<ChatTools> => {
    const prior = inFlight.current.get(key);
    if (prior?.shared && !fresh) return prior.read;
    const params = sessionId ? { sessionId } : { draft: { harness: draftHarness ?? "", account: draftAccount, workspaceId: draftWorkspace } };
    const start = () => bridgeApi.chatTools(params);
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
      shown.current = null;
      generation.current += 1;
    };
  }, [key, load]);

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
  const draftTarget = props.draft && saved && !fits(saved, props.draft.harness, normalizeAccount(props.draft.harness, draftAccount))
    ? `Chosen for ${describeTarget(saved.harness, normalizeAccount(saved.harness, saved.account))}, not applied`
    : null;
  const unitless = !!data && data.items.length === 0 && data.sources.length === 0;
  if (unitless && !draftTarget) return null;

  const account = data ? normalizeAccount(data.harness, data.account) : null;
  const own = !!data && fits(saved, data.harness, account);
  const base = data ? baseChoice(saved, data.harness, account) : null;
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
    const target = key;
    const here = () => shown.current === target;
    const end = () => { if (saves.current.get(target) === mine) saves.current.delete(target); };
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
      void load(true);
    }
  };

  const turnAllOn = () => {
    if (!base) return;
    if (!props.draft) return void change(allOn(base), { kind: "all", id: "", on: true });
    setNotice(null);
    props.onChoiceChange(null);
  };
  const turningAllOn = pending?.kind === "all";

  const loading = !data && !loadError;
  const chipLabel = loading ? "Tools: loading" : choiceNotApplied ? "Tools: not applied" : offCount ? `Tools: ${offCount} left out` : "Tools: all on";
  const toggle = () => {
    if (!menu.open) {
      setNotice(null);
      if (!pending) void load();
    }
    menu.toggle();
  };

  return <>
    <Button
      ref={menu.triggerRef}
      variant="quiet"
      size="sm"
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
    </Button>
    <MenuPanel controller={menu} label="Tools of this chat">
      <div className="px-2 pb-1.5 pt-1">
        <p className="text-ui font-medium text-foreground">Tools of this chat</p>
        <p className="text-caption leading-4 text-muted-foreground">
          {props.draft ? "Leave out what this chat does not need. The chat starts with this choice." : "Leave out what this chat does not need. A change applies at the next turn."}
        </p>
        {base && leavesOut(base) && <Button
          variant="ghost"
          size="xs"
          role="menuitem"
          tabIndex={-1}
          disabled={!!pending || disabled}
          onClick={turnAllOn}
          loading={turningAllOn}
          className="-ml-2 mt-1"
        ><ToggleRight className="size-3" aria-hidden="true" />Turn all on</Button>}
      </div>
      {notApplied && <div className="mx-1 mb-1 rounded-md bg-accent px-2 py-1.5">
        <p role="note" className="text-caption leading-4 text-warning">{notApplied}</p>
        {props.draft && draftTarget && <Button
          variant="outline"
          size="xs"
          role="menuitem"
          tabIndex={-1}
          disabled={disabled}
          onClick={() => { setNotice(null); props.onChoiceChange(null); }}
          className="mt-1"
        ><X className="size-3" aria-hidden="true" />Clear this choice</Button>}
      </div>}
      {notice && <p
        role={notice.tone === "saved" ? "status" : "alert"}
        className={cn("mx-1 mb-1 px-1 text-caption leading-4", notice.tone === "error" ? "text-destructive" : notice.tone === "refusal" ? "text-warning" : "text-muted-foreground")}
      >{notice.text}</p>}
      {loading && <SkeletonRows label="Loading tools" rows={4} meta={false} trailing framed={false} density="menu" />}
      {!data && loadError && <div className="px-2 py-1.5">
        <p role="alert" className="text-caption leading-4 text-destructive">{loadError}</p>
        <Button variant="ghost" size="xs" role="menuitem" tabIndex={-1} onClick={() => void load()} className="-ml-2 mt-1">
          <RotateCw className="size-3" aria-hidden="true" />Try again
        </Button>
      </div>}
      {data && base && <>
        {!items.length && <p className="px-2 py-1.5 text-meta text-muted-foreground">
          {unitless ? data.selection.notAppliedReason ?? "Nothing to list yet." : "Nothing to list yet."}
        </p>}
        {SECTIONS.map(section => {
          const members = items.filter(item => (section.kinds as readonly string[]).includes(item.kind));
          if (!members.length) return null;
          const groups = grouped(members);
          return <div key={section.title} role="group" aria-label={section.title} className="pb-1">
            <p className="px-2 pb-0.5 pt-1.5 text-caption font-medium text-muted-foreground">{section.title}</p>
            {groups.map(([group, entries]) => <div key={group}>
              {groups.length > 1 && <p className="px-2 pt-1 text-caption text-faint">{group}</p>}
              {entries.map(item => <ToolRow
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
            </div>)}
          </div>;
        })}
        {data.sources.length > 0 && <>
          <MenuSeparator />
          <div className="px-2 pb-1 pt-0.5 text-caption leading-4 text-muted-foreground">
            <p className="font-medium">Read from</p>
            {data.sources.map(source => <p key={`${source.kind}:${source.label}`} className={cn(!source.available && "text-faint")}>
              {source.label}{source.available && source.at ? ` · ${relativeTime(source.at)}` : ""}
              {source.note ? <span className="block text-faint">{source.note}</span> : null}
            </p>)}
          </div>
        </>}
      </>}
    </MenuPanel>
  </>;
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
    variant="quiet"
    size="icon-xs"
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
        <span className="block truncate text-ui text-foreground">{item.label}</span>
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
        <span className={cn("block truncate text-ui", on ? "text-foreground" : "text-muted-foreground")}>{item.label}</span>
        {meta}
      </span>

      <SwitchTrack checked={on} busy={busy} />
    </span></RowButton>
    {remove}
  </div>;
}
