import { useCallback, useEffect, useRef, useState, type DragEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { Columns2, ExternalLink, GitBranch, GripVertical, History, Keyboard, Maximize2, MessageSquare, Minimize2, Plus, RotateCcw, Rows2, Search, TerminalSquare, Trash2, X } from "lucide-react";
import { bridgeApi } from "../api";
import { useNow } from "../useNow";
import { friendlyError } from "../errors";
import { cn } from "../lib/utils";
import { addTab, appendToLastLeaf, autoSplitDirection, closeLeaves, emptyLayout, insertSplit, leafIds, reorderTab, resizeNode, restoreLayout, type PaneNode, type SplitDirection, type TerminalLayout, type TerminalTab } from "../terminal/layout";
import type { TerminalRecord } from "../terminal/types";
import { TERMINAL_SHORTCUTS, terminalChord, terminalCommand, type TerminalCommand } from "../terminal/shortcuts";
import { TERMINAL_AGENTS, ranInShell, recentlyClosed, resumesConversation, terminalHistoryChanged, terminalTitle, useTerminalHistory } from "../terminal/history";
import { chatListTime } from "./sidebarChats";
import { HarnessMark } from "./harnessMarks";
import { TerminalSurface } from "./TerminalSurface";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Kbd } from "./ui/kbd";
import { APP_GLYPHS } from "../apps/registry";
import { PaneState } from "./ui/pane";
import { MenuItem, MenuPanel, MenuSeparator, useMenuPanel } from "./ui/menu-panel";
import { RowButton } from "./ui/row";
import { Tip } from "./ui/tooltip";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { useLatest } from "../useLatest";

// The Terminals page, multiplexed the way Orca does it: one strip of tabs per
// workspace, where a tab is a terminal or a split of terminals. A one-pane tab
// draws no pane chrome, because the tab already says what it is; a split tab
// gives each pane a slim header so panes can be told apart, dragged and
// closed. Only the active tab is mounted, so hidden tabs hold no GPU context;
// the processes behind them keep running in the host.

const PANE_DRAG = "application/x-bridge-terminal-pane";
const TAB_DRAG = "application/x-bridge-terminal-tab";
const AGENTS = TERMINAL_AGENTS;
/** A renamed terminal keeps its name; an agent reads as its conversation; a
 *  shell reads as its first command. The footer already names the branch. */
const displayTitle = (record: TerminalRecord) => terminalTitle(record);
function measuredDirection(element: HTMLElement | undefined): SplitDirection | undefined {
  const rect = element?.getBoundingClientRect();
  if (!rect?.width || !rect.height) return;
  return rect.width > rect.height ? "horizontal" : "vertical";
}
const writes = new Map<string, Promise<void>>();
function saveLayout(workspace: string, layout: TerminalLayout) {
  const next = (writes.get(workspace) ?? Promise.resolve()).catch(() => {}).then(() => bridgeApi.saveTerminalLayout(workspace, layout));
  writes.set(workspace, next);
  void next.finally(() => { if (writes.get(workspace) === next) writes.delete(workspace); }).catch(() => {});
  return next;
}
type WorkspaceState = { layout: TerminalLayout; records: Record<string, TerminalRecord> };
type DropSide = "left" | "right" | "top" | "bottom";
type TabDrop = { tabId: string; side: "left" | "right" | "into" };
type PaneActions = {
  workspaceId: string;
  layout: TerminalLayout;
  records: Record<string, TerminalRecord>;
  focus: (id: string) => void;
  split: (id: string, direction: SplitDirection) => void;
  close: (id: string) => void;
  /** Start the terminal again: as `agentId` when given, else as it was. */
  restart: (id: string, agentId?: string) => void;
  deleteHistory: (id: string) => void;
  rename: (id: string, title: string) => void;
  maximize: (id: string) => void;
  move: (id: string, target: string, direction: SplitDirection, before: boolean) => void;
  resize: (path: string, ratio: number) => void;
  openMenu: (id: string, event: ReactMouseEvent) => void;
  onRecord: (record: TerminalRecord) => void;
  searchRequest: { id: string; serial: number } | null;
  searchHandled: () => void;
  elements: Map<string, HTMLElement>;
};

function syncTabTitles(before: TerminalLayout, after: TerminalLayout, records: Record<string, TerminalRecord>): TerminalLayout {
  const firstBefore = new Map(before.tabs.map(t => [t.id, leafIds(t.root)[0]]));
  let changed = false;
  const tabs = after.tabs.map(t => {
    const first = leafIds(t.root)[0];
    const prev = firstBefore.get(t.id);
    if (!prev || prev === first) return t;
    const record = records[first];
    if (!record) return t;
    const title = displayTitle(record);
    if (title === t.title) return t;
    changed = true;
    return { ...t, title };
  });
  return changed ? { ...after, tabs } : after;
}
function tabDropSide(event: DragEvent, fallback?: TabDrop["side"]): "left" | "right" {
  const rect = event.currentTarget.getBoundingClientRect();
  if (rect.width > 0) return event.clientX < rect.left + rect.width / 2 ? "left" : "right";
  return fallback === "left" ? "left" : "right";
}

function IconButton({ title, onClick, children, className }: { title: string; onClick: () => void; children: ReactNode; className?: string }) {
  return <Button variant="ghost" size="icon-compact" tooltip={title} aria-label={title} className={className} onClick={onClick}>{children}</Button>;
}

/** A shell's icon, or the agent's own mark. */
function TerminalIcon({ record }: { record?: TerminalRecord }) {
  return record?.agentId ? <HarnessMark harness={record.agentId} size={12} className="shrink-0" /> : <TerminalSquare size={12} className="shrink-0" aria-hidden="true" />;
}

/** Freshly mounted inline title editor; avoids stale drafts and Enter/Escape blur races. */
function InlineRenameInput({ initialValue, ariaLabel, onDone }: { initialValue: string; ariaLabel: string; onDone: (title: string | null, restoreFocus: boolean) => void }) {
  const [draft, setDraft] = useState(initialValue);
  const done = useRef(false);
  const finish = (commit: boolean, restoreFocus: boolean) => {
    if (done.current) return;
    done.current = true;
    onDone(commit ? draft.trim() || null : null, restoreFocus);
  };
  return <Input size="sm" autoFocus aria-label={ariaLabel} maxLength={120} className="min-w-0 flex-1" value={draft}
    onChange={event => setDraft(event.target.value)}
    onBlur={() => finish(true, false)}
    onKeyDown={event => {
      if (event.key === "Enter") { event.preventDefault(); finish(true, true); }
      else if (event.key === "Escape") { event.preventDefault(); finish(false, true); }
      event.stopPropagation();
    }} />;
}

function Pane({ id, actions, chrome }: { id: string; actions: PaneActions; chrome: boolean }) {
  const record = actions.records[id];
  const [renaming, setRenaming] = useState(false);
  const [drop, setDrop] = useState<DropSide>();
  const renameButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!drop) return;
    const clear = () => setDrop(undefined);
    window.addEventListener("dragend", clear);
    return () => window.removeEventListener("dragend", clear);
  }, [drop]);
  if (!record) return null;
  const focused = actions.layout.activeLeafId === id;
  function dropSide(event: DragEvent): DropSide {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width, y = (event.clientY - rect.top) / rect.height;
    const nearX = Math.min(x, 1 - x), nearY = Math.min(y, 1 - y);
    return nearX < nearY ? (x < .5 ? "left" : "right") : (y < .5 ? "top" : "bottom");
  }
  const title = displayTitle(record);
  return <section aria-label={`Pane ${title}`} data-leaf-id={id} ref={element => { if (element) actions.elements.set(id, element); else actions.elements.delete(id); }} onPointerDownCapture={() => actions.focus(id)} onFocusCapture={() => actions.focus(id)}
    onDragOver={event => { if (event.dataTransfer.types.includes(PANE_DRAG)) { event.preventDefault(); event.dataTransfer.dropEffect = "move"; setDrop(dropSide(event)); } }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDrop(undefined); }}
    onDrop={event => {
      setDrop(undefined);
      try {
        const payload = JSON.parse(event.dataTransfer.getData(PANE_DRAG));
        if (payload.workspaceId !== actions.workspaceId || !actions.records[payload.id]) return;
        event.preventDefault(); const edge = dropSide(event);
        actions.move(payload.id, id, edge === "left" || edge === "right" ? "horizontal" : "vertical", edge === "left" || edge === "top");
      } catch { /* Ignore external drags. */ }
    }} className="group/pane relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-code">
    {chrome && <>
      {/* oxlint-disable-next-line bridge/no-native-title-tooltip -- drag handle: a Tip on the whole header would stack with the tooltips of the controls inside it */}
      <div data-pane-header draggable={!renaming} title="Drag to move pane" onContextMenu={renaming ? undefined : event => actions.openMenu(id, event)} onDragStart={event => { event.dataTransfer.setData(PANE_DRAG, JSON.stringify({ workspaceId: actions.workspaceId, id })); event.dataTransfer.effectAllowed = "move"; }} className={cn("flex h-7 shrink-0 cursor-grab items-center gap-1 border-b border-border px-1 active:cursor-grabbing", focused ? "bg-accent text-foreground" : "bg-background text-muted-foreground")}>
        <GripVertical size={12} className="shrink-0 text-muted-foreground/70" aria-hidden="true" />
        <TerminalIcon record={record} />
        {renaming ? <InlineRenameInput initialValue={title} ariaLabel="Pane title" onDone={(next, restoreFocus) => { setRenaming(false); if (next && next !== title) actions.rename(id, next); if (restoreFocus) window.requestAnimationFrame(() => renameButton.current?.focus()); }} /> : <Button ref={renameButton} variant="ghost" size="compact" tooltip="Rename pane" aria-label={`Rename ${title}`} className="min-w-0 flex-1 justify-start" onClick={() => setRenaming(true)}><span className="truncate">{title}</span></Button>}
        <Tip label={record.status === "running" ? "Process running" : "Process ended"}><span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", record.status === "running" ? "bg-success" : "bg-muted-foreground")} /></Tip>
        <div className={cn("flex shrink-0 items-center transition-opacity group-hover/pane:opacity-100 group-focus-within/pane:opacity-100", !focused && "opacity-0")}>
          <IconButton title={`Split ${title} right`} onClick={() => actions.split(id, "horizontal")}><Columns2 size={13} /></IconButton>
          <IconButton title={`Split ${title} down`} onClick={() => actions.split(id, "vertical")}><Rows2 size={13} /></IconButton>
          <IconButton title={`Maximize ${title} (${terminalChord("maximize")})`} onClick={() => actions.maximize(id)}><Maximize2 size={13} /></IconButton>
          <IconButton title={`Close ${title}`} onClick={() => actions.close(id)}><X size={13} /></IconButton>
        </div>
      </div>
    </>}
    <TerminalSurface record={record} focused={focused} onRecord={actions.onRecord} onSearchHandled={actions.searchHandled} searchRequest={actions.searchRequest?.id === id ? actions.searchRequest.serial : 0} />
    {record.status !== "running" && <div data-ended-bar className="flex shrink-0 items-center gap-2 border-t border-border bg-background px-2 py-1.5 text-meta text-muted-foreground">
      <span className="min-w-0 flex-1 truncate">Process ended{record.exitCode != null ? ` · exit ${record.exitCode}` : ""} · history kept</span>
      {resumesConversation(record) && <Button variant="ghost" size="compact" onClick={() => actions.restart(id, record.agentId ?? undefined)}><MessageSquare />Resume conversation</Button>}
      {ranInShell(record)
        ? <Button variant="ghost" size="compact" onClick={() => actions.restart(id)}><RotateCcw />Start shell here</Button>
        : !resumesConversation(record) && <Button variant="ghost" size="compact" onClick={() => actions.restart(id)}><RotateCcw />Restart</Button>}
      <Button variant="ghost" size="compact" onClick={() => actions.deleteHistory(id)}><Trash2 />Delete history</Button>
    </div>}
    {drop && <div aria-hidden="true" className={cn("pointer-events-none absolute z-10 rounded border-2 border-ring bg-selection/40", drop === "left" && "inset-y-0 left-0 w-1/2", drop === "right" && "inset-y-0 right-0 w-1/2", drop === "top" && "inset-x-0 top-0 h-1/2", drop === "bottom" && "inset-x-0 bottom-0 h-1/2")} />}
  </section>;
}

function SplitTree({ node, path = "", actions, chrome }: { node: PaneNode; path?: string; actions: PaneActions; chrome: boolean }) {
  const container = useRef<HTMLDivElement>(null);
  if (node.type === "leaf") return <Pane id={node.leafId} actions={actions} chrome={chrome} />;
  const horizontal = node.direction === "horizontal";
  const firstMin = minimumSize(node.first), secondMin = minimumSize(node.second);
  const position = (x: number, y: number) => {
    const rect = container.current?.getBoundingClientRect();
    if (rect) actions.resize(path, horizontal ? (x - rect.left) / rect.width : (y - rect.top) / rect.height);
  };
  return <div ref={container} className="grid h-full min-h-0 min-w-0" style={horizontal ? { gridTemplateColumns: `minmax(${firstMin.width}px, ${node.ratio}fr) 5px minmax(${secondMin.width}px, ${1 - node.ratio}fr)` } : { gridTemplateRows: `minmax(${firstMin.height}px, ${node.ratio}fr) 5px minmax(${secondMin.height}px, ${1 - node.ratio}fr)` }}>
    <SplitTree node={node.first} path={`${path}0`} actions={actions} chrome={chrome} />
    {/* A one-pixel line in a five-pixel grab band, as Orca draws its dividers. */}
    <div role="separator" tabIndex={0} aria-label="Resize terminal split" aria-orientation={horizontal ? "vertical" : "horizontal"} aria-valuemin={10} aria-valuemax={90} aria-valuenow={Math.round(node.ratio * 100)}
      onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); }}
      onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) position(event.clientX, event.clientY); }}
      onPointerUp={event => { position(event.clientX, event.clientY); event.currentTarget.releasePointerCapture(event.pointerId); }}
      onKeyDown={event => {
        if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home"].includes(event.key)) return;
        event.preventDefault(); actions.resize(path, event.key === "Home" ? .5 : node.ratio + (["ArrowLeft", "ArrowUp"].includes(event.key) ? -.05 : .05));
      }} className={cn("relative bg-code before:absolute before:bg-border before:transition-colors hover:before:bg-ring focus-visible:outline-none focus-visible:before:bg-ring", horizontal ? "cursor-col-resize before:inset-y-0 before:left-1/2 before:w-px" : "cursor-row-resize before:inset-x-0 before:top-1/2 before:h-px")} />
    <SplitTree node={node.second} path={`${path}1`} actions={actions} chrome={chrome} />
  </div>;
}

function minimumSize(node: PaneNode): { width: number; height: number } {
  if (node.type === "leaf") return { width: 240, height: 150 };
  const a = minimumSize(node.first), b = minimumSize(node.second);
  return node.direction === "horizontal" ? { width: a.width + b.width + 5, height: Math.max(a.height, b.height) } : { width: Math.max(a.width, b.width), height: a.height + b.height + 5 };
}

function releaseTerminalFocus() {
  const active = document.activeElement;
  // Move focus before React removes a pane's textarea, so browser focus and
  // accessibility bookkeeping never retain a detached terminal input.
  if (active instanceof HTMLElement && active.closest(".xterm")?.closest("[data-terminal-workspace]")) active.blur();
}

/** One tab on the strip: icon, title, pane count and close, Orca's anatomy. */
function StripTab({ tab, label, record, ended, panes, active, single, expanded, drop, renaming, onSelect, onKey, onRename, onRenameDone, onClose, onRestore, onMenu, onDragStart, onDragOver, onDragLeave, onDrop }: {
  tab: TerminalTab;
  label: string;
  record?: TerminalRecord;
  ended: boolean;
  panes: number;
  active: boolean;
  single: boolean;
  expanded: boolean;
  drop?: TabDrop["side"];
  renaming: boolean;
  onSelect: () => void;
  onKey: (event: ReactKeyboardEvent) => void;
  onRename: () => void;
  onRenameDone: (title: string | null, restoreFocus: boolean) => void;
  onClose: () => void;
  onRestore: () => void;
  onMenu: (event: ReactMouseEvent) => void;
  onDragStart: (event: DragEvent) => void;
  onDragOver: (event: DragEvent) => void;
  onDragLeave: (event: DragEvent) => void;
  onDrop: (event: DragEvent) => void;
}) {
  return <div data-tab-id={tab.id} draggable={!renaming} onDragStart={onDragStart} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}
    onContextMenu={renaming ? undefined : onMenu}
    // Middle-click closes, as in a browser; holding it down must not start autoscroll.
    onMouseDown={event => { if (event.button === 1) event.preventDefault(); }}
    onAuxClick={event => { if (event.button === 1 && !renaming) { event.preventDefault(); onClose(); } }}
    className={cn("group/tab relative flex h-full w-52 min-w-28 shrink items-center gap-0.5 border-r border-border pr-1 pl-2.5",
      active ? "bg-card" : "bg-background hover:bg-accent/40",
      drop === "into" && "bg-selection/40",
      drop === "left" && "before:absolute before:inset-y-0 before:left-0 before:z-10 before:w-0.5 before:bg-ring",
      drop === "right" && "after:absolute after:inset-y-0 after:right-0 after:z-10 after:w-0.5 after:bg-ring")}>
    {active && !single && <span aria-hidden="true" data-tab-underline className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 bg-foreground" />}
    {renaming
      ? <InlineRenameInput initialValue={label} ariaLabel={`Rename tab ${label}`} onDone={onRenameDone} />
      : <RowButton size="bare" tone="strip" shape="flush" role="tab" aria-selected={active} tabIndex={active ? 0 : -1} aria-label={label} className="h-full min-w-0 flex-1"
          onClick={onSelect} onDoubleClick={onRename} onKeyDown={onKey}>
          <span className="flex min-w-0 flex-1 items-center gap-1.5 text-meta">
            <TerminalIcon record={record} />
            <span className="min-w-0 flex-1 truncate">{label}</span>
            {ended && <Tip label="Process ended"><span className="h-1.5 w-1.5 shrink-0 rounded-full bg-muted-foreground/60" /></Tip>}
            {panes > 1 && <Tip label={`${panes} panes`}><span className="shrink-0 font-mono text-micro text-muted-foreground tabular-nums">{panes}</span></Tip>}
          </span>
        </RowButton>}
    {!renaming && expanded && <Button variant="ghost" size="icon-compact" tooltip="Restore panes" aria-label="Restore panes" onClick={onRestore}><Minimize2 /></Button>}
    {/* Orca keeps an inactive tab's close button hidden until the tab is hovered. */}
    {!renaming && <span className={cn("flex shrink-0", !active && "opacity-0 group-hover/tab:opacity-100 focus-within:opacity-100")}><Button variant="ghost" size="icon-compact" tooltip="Close tab" aria-label={`Close tab ${label}`} onClick={onClose}><X /></Button></span>}
  </div>;
}

export type TerminalFocusRequest = { terminalId: string; nonce: number };

export function TerminalWorkspace({ workspaceId, name, branch, onError, focusRequest, chatTitle, onOpenChat }: {
  workspaceId: string;
  /** The project, for the empty state. */
  name: string;
  branch: string;
  onError: (message: string) => void;
  /** Show this terminal: select its tab, or reopen it when it was closed. */
  focusRequest?: TerminalFocusRequest | null;
  /** The chat a terminal came from, by id, when it is still around. */
  chatTitle?: (chatId: string) => string | undefined;
  onOpenChat?: (chatId: string) => void;
}) {
  const [state, setState] = useState<WorkspaceState | null>(null);
  const [error, setError] = useState<string>();
  const [retrySave, setRetrySave] = useState(false);
  const [busy, setBusy] = useState(false);
  const [shortcuts, setShortcuts] = useState(false);
  const [searchRequest, setSearchRequest] = useState<{ id: string; serial: number } | null>(null);
  const [renamingTab, setRenamingTab] = useState<string>();
  const [tabDrop, setTabDrop] = useState<TabDrop>();
  const [menuTab, setMenuTab] = useState<string>();
  const [menuPane, setMenuPane] = useState<string>();
  const newTabMenu = useMenuPanel<HTMLButtonElement>({ width: 224, height: 300 });
  const tabMenu = useMenuPanel<HTMLButtonElement>({ width: 224, height: 260 });
  const paneMenu = useMenuPanel<HTMLButtonElement>({ width: 224, height: 260 });
  const current = useLatest(state);
  // Where each pane's element is, filled in by the panes' ref callbacks.
  const [elements] = useState(() => new Map<string, HTMLElement>());
  const strip = useRef<HTMLDivElement>(null);
  const draggingTab = useRef<string | null>(null);
  const closing = useRef(new Set<string>());
  const pendingTabFocus = useRef<string | null>(null);
  const [backgroundDrop, setBackgroundDrop] = useState(false);
  const alive = useRef(true);
  const dirty = useRef(false);
  const closeMenus = () => { newTabMenu.close(); tabMenu.close(); paneMenu.close(); };
  // Every terminal the runtime keeps for this workspace, closed ones too:
  // the Recently closed menu, and titles a shell earned after it opened.
  const history = useTerminalHistory();
  const closedTerminals = recentlyClosed(history, workspaceId);
  const now = useNow(60_000);
  const fresh = new Map(history.filter(r => r.workspaceId === workspaceId).map(r => [r.terminalId, r]));
  /** A record with what the runtime learned since this page read it. */
  const latest = (record: TerminalRecord): TerminalRecord => {
    const known = fresh.get(record.terminalId);
    if (!known || known.generation !== record.generation) return record;
    return { ...record, command: record.command ?? known.command, agentId: known.agentId, agentTitle: known.agentTitle, agentSessionId: known.agentSessionId, agentStartedAt: known.agentStartedAt };
  };
  const errorHandler = useCallback((value: unknown, fallback: string) => { if (alive.current) { setError(friendlyError(value, fallback)); setRetrySave(false); } }, []);
  const load = useCallback(async () => {
    try {
      await writes.get(workspaceId)?.catch(() => {});
      const data = await bridgeApi.terminalWorkspace(workspaceId);
      if (!alive.current) return;
      setState({ records: Object.fromEntries(data.terminals.map(t => [t.terminalId, t])), layout: restoreLayout(data.layout, data.terminals) });
      setError(undefined);
    } catch (value) { errorHandler(value, "Couldn't open the terminal workspace."); }
  }, [workspaceId, errorHandler]);
  // oxlint-disable-next-line react/set-state-in-effect -- load sets state only from its answer, after an await
  useEffect(() => { alive.current = true; void load(); return () => { alive.current = false; }; }, [load]);
  const savedLayout = state?.layout;
  const activeTabId = state?.layout.activeTabId;
  useEffect(() => {
    if (!savedLayout || !dirty.current) return;
    const layout = savedLayout;
    const timer = setTimeout(() => { dirty.current = false; void saveLayout(workspaceId, layout).catch(value => { errorHandler(value, "Couldn't save the terminal layout."); if (alive.current) setRetrySave(true); }); }, 200);
    return () => clearTimeout(timer);
  }, [savedLayout, workspaceId, errorHandler]);
  useEffect(() => () => {
    if (dirty.current && current.current) void saveLayout(workspaceId, current.current.layout).catch(() => {});
  }, [workspaceId, current]);
  useEffect(() => {
    if (!tabDrop && !backgroundDrop) return;
    const clear = () => { draggingTab.current = null; setTabDrop(undefined); setBackgroundDrop(false); };
    window.addEventListener("dragend", clear);
    return () => window.removeEventListener("dragend", clear);
  }, [tabDrop, backgroundDrop]);
  useEffect(() => {
    if (!activeTabId) return;
    [...strip.current?.querySelectorAll<HTMLElement>("[data-tab-id]") ?? []]
      .find(element => element.dataset.tabId === activeTabId)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeTabId]);
  useEffect(() => {
    const id = pendingTabFocus.current;
    if (!id || renamingTab === id) return;
    pendingTabFocus.current = null;
    window.requestAnimationFrame(() => [...strip.current?.querySelectorAll<HTMLElement>("[data-tab-id]") ?? []]
      .find(element => element.dataset.tabId === id)?.querySelector<HTMLElement>('[role="tab"]')?.focus());
  }, [activeTabId, renamingTab]);
  const focusTabButton = (id: string) => { pendingTabFocus.current = id; };
  const change = (update: (layout: TerminalLayout) => TerminalLayout, movesPanes = false) => {
    if (movesPanes) releaseTerminalFocus();
    setState(s => {
      if (!s) return s;
      const next = syncTabTitles(s.layout, update(s.layout), s.records);
      if (next === s.layout) return s;
      dirty.current = true;
      return { ...s, layout: next };
    });
  };
  /** A new terminal opens in its own tab, as in Orca; a split names the pane
   * it splits. Split shells inherit that pane's cwd; everything else, agent
   * CLIs included, starts at the checkout root. */
  async function launch(agentId?: string, split?: { target: string; direction?: SplitDirection }) {
    newTabMenu.close();
    if (busy) return;
    setBusy(true);
    try {
      const target = split?.target;
      const source = target && !agentId ? await bridgeApi.terminalSnapshot(workspaceId, target) : undefined;
      const record = await bridgeApi.createTerminal({ workspaceId, terminalId: crypto.randomUUID(), agentId, cwd: source?.record.cwd, restart: false });
      if (!alive.current) return;
      releaseTerminalFocus();
      dirty.current = true;
      setState(s => {
        const previous = s ?? { layout: emptyLayout(), records: {} };
        const records = { ...previous.records, [record.terminalId]: record };
        const tab = target ? previous.layout.tabs.find(t => leafIds(t.root).includes(target)) : undefined;
        if (!tab || !target) return { records, layout: addTab(previous.layout, record.terminalId, displayTitle(record)) };
        const direction = split?.direction ?? measuredDirection(elements.get(target)) ?? autoSplitDirection(tab.root, target);
        return { records, layout: insertSplit(previous.layout, target, record.terminalId, direction) };
      });
      terminalHistoryChanged();
    } catch (value) { if (alive.current) onError(friendlyError(value, agentId ? "Couldn't start the agent." : "Couldn't open a terminal.")); }
    finally { if (alive.current) setBusy(false); }
  }
  /** Close every terminal named; the ones that closed leave the layout even
   * when another one fails, and the failure is reported once. */
  async function closeTerminals(ids: string[]) {
    const pending = ids.filter(id => !closing.current.has(id));
    if (!pending.length) return;
    closeMenus();
    for (const id of pending) closing.current.add(id);
    try {
      const results = await Promise.allSettled(pending.map(id => bridgeApi.closeTerminal(workspaceId, id)));
      if (!alive.current) return;
      const closed = pending.filter((_, index) => results[index].status === "fulfilled");
      if (closed.length) {
        releaseTerminalFocus();
        dirty.current = true;
        setState(s => {
          if (!s) return s;
          const records = { ...s.records };
          for (const id of closed) delete records[id];
          return { records, layout: syncTabTitles(s.layout, closeLeaves(s.layout, closed), records) };
        });
      }
      const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failure) errorHandler(failure.reason, pending.length > 1 ? "Couldn't close every terminal." : "Couldn't close the terminal.");
      if (closed.length) terminalHistoryChanged();
    } finally {
      for (const id of pending) closing.current.delete(id);
    }
  }
  /** Bring a closed terminal back as a tab with its saved output. */
  async function reopenClosed(id: string) {
    closeMenus();
    try {
      const record = await bridgeApi.reopenTerminal(workspaceId, id);
      if (!alive.current) return;
      releaseTerminalFocus();
      dirty.current = true;
      setState(s => {
        const previous = s ?? { layout: emptyLayout(), records: {} };
        const records = { ...previous.records, [record.terminalId]: record };
        const owner = previous.layout.tabs.find(t => leafIds(t.root).includes(record.terminalId));
        if (owner) return { records, layout: { ...previous.layout, activeTabId: owner.id, activeLeafId: record.terminalId, expandedLeafId: null } };
        return { records, layout: addTab(previous.layout, record.terminalId, displayTitle(record)) };
      });
      terminalHistoryChanged();
    } catch (value) { errorHandler(value, "Couldn't reopen the terminal."); }
  }
  /** Forget a terminal for good: its pane leaves and its output is deleted. */
  async function deleteHistory(id: string) {
    const record = current.current?.records[id];
    if (!window.confirm(`Delete the saved output of ${record ? displayTitle(record) : "this terminal"}? This can't be undone.`)) return;
    try {
      await bridgeApi.deleteTerminalHistory(workspaceId, id);
      if (!alive.current) return;
      releaseTerminalFocus();
      dirty.current = true;
      setState(s => {
        if (!s) return s;
        const records = { ...s.records };
        delete records[id];
        return { records, layout: syncTabTitles(s.layout, closeLeaves(s.layout, [id]), records) };
      });
      terminalHistoryChanged();
    } catch (value) { errorHandler(value, "Couldn't delete the terminal's history."); }
  }
  // A terminal named from outside (the sidebar, Archived chats): select its
  // tab, or reopen it when it was closed. Once per request.
  const handledFocus = useRef(0);
  const focusTarget = focusRequest && state ? focusRequest : null;
  useEffect(() => {
    if (!focusTarget || handledFocus.current === focusTarget.nonce) return;
    handledFocus.current = focusTarget.nonce;
    const owner = current.current?.layout.tabs.find(t => leafIds(t.root).includes(focusTarget.terminalId));
    if (owner) change(l => ({ ...l, activeTabId: owner.id, activeLeafId: focusTarget.terminalId, expandedLeafId: null }), true);
    // oxlint-disable-next-line react/set-state-in-effect -- consumes the sidebar's focus request once; reopening closes any open menu before it awaits
    else void reopenClosed(focusTarget.terminalId);
  });
  const onRecord = useCallback((record: TerminalRecord) => {
    if (!alive.current) return;
    setState(s => s?.records[record.terminalId] ? { ...s, records: { ...s.records, [record.terminalId]: record } } : s);
  }, []);
  async function restart(id: string, agentId?: string) {
    if (busy) return;
    setBusy(true);
    try { onRecord(await bridgeApi.createTerminal({ workspaceId, terminalId: id, agentId, restart: true })); terminalHistoryChanged(); }
    catch (value) { errorHandler(value, "Couldn't restart the terminal."); }
    finally { if (alive.current) setBusy(false); }
  }
  async function rename(id: string, title: string) {
    try {
      const updated = await bridgeApi.renameTerminal(workspaceId, id, title);
      if (!alive.current) return;
      onRecord(updated);
      change(layout => ({ ...layout, tabs: layout.tabs.map(t => leafIds(t.root)[0] === id ? { ...t, title } : t) }));
      terminalHistoryChanged();
    } catch (value) { errorHandler(value, "Couldn't rename the terminal."); }
  }
  function selectTab(id: string) {
    closeMenus();
    if (current.current?.layout.activeTabId === id) return;
    change(layout => { const tab = layout.tabs.find(t => t.id === id); return tab ? { ...layout, activeTabId: id, activeLeafId: leafIds(tab.root)[0], expandedLeafId: null } : layout; }, true);
  }
  function detachToTab(id: string) {
    if (state?.records[id]) change(layout => addTab(closeLeaves(layout, [id]), id, displayTitle(state.records[id])), true);
  }
  /** Drops that land beside the panes, not on one. */
  const onBackground = (event: DragEvent) => event.dataTransfer.types.includes(PANE_DRAG) && !(event.target as Element).closest("[data-leaf-id]");
  function dropOnBackground(event: DragEvent) {
    setBackgroundDrop(false);
    if (!onBackground(event)) return;
    try {
      const payload = JSON.parse(event.dataTransfer.getData(PANE_DRAG));
      const record = state?.records[payload.id];
      if (payload.workspaceId !== workspaceId || !record) return;
      event.preventDefault();
      change(l => appendToLastLeaf(l, payload.id, displayTitle(record)), true);
    } catch { /* External drag. */ }
  }
  const layout = state?.layout ?? emptyLayout();
  const records = Object.fromEntries(Object.entries(state?.records ?? {}).map(([id, record]) => [id, latest(record)]));
  const tab = layout.tabs.find(t => t.id === layout.activeTabId);
  // A tab is its first terminal. The saved layout's title is only what that
  // was called when the tab opened, so read the live record.
  const tabLabel = (t: TerminalTab) => { const first = records[leafIds(t.root)[0]]; return first ? displayTitle(first) : t.title; };
  /** The pane a tab-level action means: the focused one in the active tab, else the tab's first. */
  const tabTarget = (t: TerminalTab) => { const ids = leafIds(t.root); return t.id === layout.activeTabId && layout.activeLeafId && ids.includes(layout.activeLeafId) ? layout.activeLeafId : ids[0]; };
  const actions: PaneActions = {
    workspaceId, layout, records, searchRequest, onRecord, elements,
    searchHandled: () => setSearchRequest(null),
    focus: id => { if (current.current?.layout.activeLeafId !== id) change(l => ({ ...l, activeLeafId: id })); },
    split: (id, direction) => { void launch(undefined, { target: id, direction }); },
    close: id => { void closeTerminals([id]); }, restart: (id, agentId) => { void restart(id, agentId); }, rename: (id, title) => { void rename(id, title); },
    deleteHistory: id => { void deleteHistory(id); },
    maximize: id => change(l => {
      const owner = l.tabs.find(t => leafIds(t.root).includes(id));
      if (!owner || leafIds(owner.root).length < 2) return l.expandedLeafId ? { ...l, expandedLeafId: null } : l;
      return { ...l, expandedLeafId: l.expandedLeafId === id ? null : id, activeLeafId: id };
    }, true),
    move: (id, target, direction, before) => { closeMenus(); change(l => insertSplit(l, target, id, direction, before), true); },
    resize: (path, ratio) => change(l => ({ ...l, tabs: l.tabs.map(t => t.id === l.activeTabId ? { ...t, root: resizeNode(t.root, path, ratio) } : t) })),
    openMenu: (id, event) => {
      event.preventDefault();
      newTabMenu.close();
      tabMenu.close();
      setMenuPane(id);
      const fallback = document.activeElement && document.activeElement !== document.body ? undefined : event.currentTarget.querySelector<HTMLElement>("button");
      paneMenu.openAt({ x: event.clientX, y: event.clientY }, fallback);
    },
  };
  function command(id: TerminalCommand) {
    closeMenus();
    const active = layout.activeLeafId;
    if (id === "new-tab") { void launch(); return; }
    if (id === "reopen-closed") { if (closedTerminals[0]) void reopenClosed(closedTerminals[0].terminalId); return; }
    if (!active || !tab) return;
    if (id === "split-right" || id === "split-down") actions.split(active, id === "split-right" ? "horizontal" : "vertical");
    if (id === "close-pane") actions.close(active);
    if (id === "maximize") actions.maximize(active);
    if (id === "search") setSearchRequest(value => ({ id: active, serial: (value?.serial ?? 0) + 1 }));
    if (id === "next-pane" || id === "previous-pane") {
      const ids = leafIds(tab.root), next = ids[(ids.indexOf(active) + (id === "next-pane" ? 1 : ids.length - 1)) % ids.length];
      change(l => ({ ...l, activeLeafId: next, expandedLeafId: l.expandedLeafId ? next : null }), !!layout.expandedLeafId);
    }
    if (id === "next-tab" || id === "previous-tab") selectTab(layout.tabs[(layout.tabs.indexOf(tab) + (id === "next-tab" ? 1 : layout.tabs.length - 1)) % layout.tabs.length].id);
  }
  /** Arrow keys walk the strip as a WAI-ARIA tablist: selection follows focus. */
  function tabKey(event: ReactKeyboardEvent, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const count = layout.tabs.length;
    const next = event.key === "ArrowRight" ? (index + 1) % count : event.key === "ArrowLeft" ? (index + count - 1) % count : event.key === "Home" ? 0 : event.key === "End" ? count - 1 : null;
    if (next === null) return;
    event.preventDefault();
    const id = layout.tabs[next].id;
    selectTab(id);
    focusTabButton(id);
  }
  function tabDragOver(event: DragEvent, t: TerminalTab) {
    const types = event.dataTransfer.types;
    if (types.includes(TAB_DRAG)) {
      if (draggingTab.current === t.id) return;
      event.preventDefault(); event.dataTransfer.dropEffect = "move";
      const side = tabDropSide(event, tabDrop?.tabId === t.id ? tabDrop.side : undefined);
      if (tabDrop?.tabId !== t.id || tabDrop.side !== side) setTabDrop({ tabId: t.id, side });
    } else if (types.includes(PANE_DRAG)) {
      event.preventDefault(); event.dataTransfer.dropEffect = "move";
      if (tabDrop?.tabId !== t.id || tabDrop.side !== "into") setTabDrop({ tabId: t.id, side: "into" });
    }
  }
  function tabDropOn(event: DragEvent, t: TerminalTab) {
    const side = tabDropSide(event, tabDrop?.tabId === t.id ? tabDrop.side : undefined);
    draggingTab.current = null;
    setTabDrop(undefined);
    const from = event.dataTransfer.getData(TAB_DRAG);
    if (from) { event.preventDefault(); if (from !== t.id) change(l => reorderTab(l, from, t.id, side === "right")); return; }
    try {
      const payload = JSON.parse(event.dataTransfer.getData(PANE_DRAG));
      if (payload.workspaceId !== workspaceId || !records[payload.id]) return;
      event.preventDefault();
      actions.move(payload.id, leafIds(t.root).at(-1)!, "horizontal", false);
    } catch { /* External drag. */ }
  }
  const menuTabValue = layout.tabs.find(t => t.id === menuTab);
  const menuTabIndex = menuTabValue ? layout.tabs.indexOf(menuTabValue) : -1;
  const menuPaneRecord = menuPane ? records[menuPane] : undefined;
  const menuPaneTab = menuPane ? layout.tabs.find(t => leafIds(t.root).includes(menuPane)) : undefined;
  const activeTabIds = tab ? leafIds(tab.root) : [];
  const expanded = !!layout.expandedLeafId && activeTabIds.length > 1 && activeTabIds.includes(layout.expandedLeafId);
  const root: PaneNode | undefined = expanded ? { type: "leaf", leafId: layout.expandedLeafId! } : tab?.root;
  const chrome = !expanded && activeTabIds.length > 1;
  const minimum = root ? minimumSize(root) : undefined;
  const focusedRecord = layout.activeLeafId ? records[layout.activeLeafId] : undefined;
  const pick = (run: () => void) => { tabMenu.close(); paneMenu.close(); run(); };
  return <div data-terminal-workspace className="flex min-h-0 flex-1 flex-col"
    onDragEnd={() => { draggingTab.current = null; setTabDrop(undefined); setBackgroundDrop(false); }}
    onKeyDownCapture={event => { const id = terminalCommand(event.nativeEvent); if (id) { event.preventDefault(); event.stopPropagation(); command(id); } }}>
    <div className="flex h-10 shrink-0 items-stretch border-b border-foreground/8 bg-background">
      {/* With no terminal open, the strip says which branch one would open on. */}
      {state && !layout.tabs.length && branch && <span className="flex min-w-0 items-center gap-2 pl-5 text-ui text-foreground/70"><GitBranch size={15} strokeWidth={1.6} aria-hidden="true" className="shrink-0" /><span className="truncate">{branch}</span></span>}
      <div ref={strip} role="tablist" aria-label="Terminal tabs" className="flex min-w-0 items-stretch overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setTabDrop(undefined); }}>
        {layout.tabs.map((t, index) => {
          const ids = leafIds(t.root);
          const ended = ids.length > 0 && ids.every(id => records[id] && records[id].status !== "running");
          return <StripTab key={t.id} tab={t} label={tabLabel(t)} record={records[ids[0]]} ended={ended} panes={ids.length}
            active={t.id === layout.activeTabId} single={layout.tabs.length === 1} expanded={t.id === layout.activeTabId && expanded}
            drop={tabDrop?.tabId === t.id ? tabDrop.side : undefined} renaming={renamingTab === t.id}
            onSelect={() => selectTab(t.id)} onKey={event => tabKey(event, index)}
            onRename={() => setRenamingTab(t.id)}
            onRenameDone={(title, restoreFocus) => { setRenamingTab(undefined); if (title && title !== tabLabel(t)) void rename(ids[0], title); if (restoreFocus) focusTabButton(t.id); }}
            onClose={() => { void closeTerminals(ids); }}
            onRestore={() => change(l => ({ ...l, expandedLeafId: null }), true)}
            onMenu={event => { event.preventDefault(); newTabMenu.close(); paneMenu.close(); setMenuTab(t.id); tabMenu.openAt({ x: event.clientX, y: event.clientY }, event.currentTarget.querySelector<HTMLElement>('[role="tab"]')); }}
            onDragStart={event => { draggingTab.current = t.id; event.dataTransfer.setData(TAB_DRAG, t.id); event.dataTransfer.effectAllowed = "move"; }}
            onDragOver={event => tabDragOver(event, t)}
            onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null) && tabDrop?.tabId === t.id) setTabDrop(undefined); }}
            onDrop={event => tabDropOn(event, t)} />;
        })}
      </div>
      <div className="flex shrink-0 items-center px-1.5">
        <Button ref={newTabMenu.triggerRef} variant="ghost" size="icon" disabled={busy || !state} aria-label="New tab" aria-haspopup="menu" aria-expanded={newTabMenu.open} tooltip={`New tab (${terminalChord("new-tab")})`} onClick={() => { tabMenu.close(); paneMenu.close(); newTabMenu.toggle(); }}><Plus /></Button>
        {busy && <SkeletonRegion label="Opening terminal" className="ml-1"><Skeleton className="h-2.5 w-16" /></SkeletonRegion>}
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-0.5 pr-2 pl-3">
        {layout.activeLeafId && <>
          <IconButton title={`Split right (${terminalChord("split-right")})`} onClick={() => command("split-right")}><Columns2 size={14} /></IconButton>
          <IconButton title={`Split down (${terminalChord("split-down")})`} onClick={() => command("split-down")}><Rows2 size={14} /></IconButton>
          {tab && activeTabIds.length > 1 && <IconButton title="Move focused pane to a new tab" onClick={() => detachToTab(layout.activeLeafId!)}><ExternalLink size={14} /></IconButton>}
          <IconButton title={`Search scrollback (${terminalChord("search")})`} onClick={() => command("search")}><Search size={14} /></IconButton>
        </>}
        <IconButton title="Terminal shortcuts" onClick={() => setShortcuts(v => !v)}><Keyboard size={15} /></IconButton>
      </div>
    </div>
    <MenuPanel controller={newTabMenu} label="New tab">
      <MenuItem label="Terminal" leading={<TerminalSquare size={13} aria-hidden="true" />} trailing={<Kbd>{terminalChord("new-tab")}</Kbd>} onClick={() => { void launch(); }} />
      <MenuSeparator />
      <p className="px-2 pt-1 pb-1.5 text-micro text-muted-foreground">Agent CLIs</p>
      {AGENTS.map(agent => <MenuItem key={agent.id} label={agent.label} leading={<HarnessMark harness={agent.id} size={13} />} onClick={() => { void launch(agent.id); }} />)}
      {closedTerminals.length > 0 && <>
        <MenuSeparator />
        <p className="flex items-center gap-1.5 px-2 pt-1 pb-1.5 text-micro text-muted-foreground"><History size={11} aria-hidden="true" />Recently closed</p>
        {closedTerminals.map((record, index) => <MenuItem key={record.terminalId} label={displayTitle(record)} leading={<TerminalIcon record={record} />}
          trailing={index === 0 ? <Kbd>{terminalChord("reopen-closed")}</Kbd> : <span className="text-micro text-muted-foreground">{chatListTime(Date.parse(record.closedAt ?? record.createdAt), now)}</span>}
          onClick={() => { void reopenClosed(record.terminalId); }} />)}
      </>}
    </MenuPanel>
    {menuTabValue && <MenuPanel controller={tabMenu} label="Tab actions">
      <MenuItem label="Split right" onClick={() => pick(() => actions.split(tabTarget(menuTabValue), "horizontal"))} />
      <MenuItem label="Split down" onClick={() => pick(() => actions.split(tabTarget(menuTabValue), "vertical"))} />
      <MenuSeparator />
      <MenuItem label="Rename tab" onClick={() => pick(() => setRenamingTab(menuTabValue.id))} />
      <MenuSeparator />
      <MenuItem label="Close tab" onClick={() => pick(() => { void closeTerminals(leafIds(menuTabValue.root)); })} />
      <MenuItem label="Close other tabs" disabled={layout.tabs.length <= 1} onClick={() => pick(() => { void closeTerminals(layout.tabs.filter(t => t.id !== menuTabValue.id).flatMap(t => leafIds(t.root))); })} />
      <MenuItem label="Close tabs to the right" disabled={menuTabIndex === layout.tabs.length - 1} onClick={() => pick(() => { void closeTerminals(layout.tabs.slice(menuTabIndex + 1).flatMap(t => leafIds(t.root))); })} />
    </MenuPanel>}
    {menuPane && menuPaneRecord && <MenuPanel controller={paneMenu} label="Pane actions">
      <MenuItem label="Split right" onClick={() => pick(() => actions.split(menuPane, "horizontal"))} />
      <MenuItem label="Split down" onClick={() => pick(() => actions.split(menuPane, "vertical"))} />
      <MenuItem label={layout.expandedLeafId === menuPane ? "Restore panes" : "Maximize pane"} onClick={() => pick(() => actions.maximize(menuPane))} />
      <MenuItem label="Move to new tab" disabled={!menuPaneTab || leafIds(menuPaneTab.root).length < 2} onClick={() => pick(() => detachToTab(menuPane))} />
      {menuPaneRecord.status !== "running" && <MenuItem label="Restart" onClick={() => pick(() => actions.restart(menuPane))} />}
      <MenuSeparator />
      <MenuItem label="Close pane" onClick={() => pick(() => actions.close(menuPane))} />
      <MenuItem label="Delete history" onClick={() => pick(() => actions.deleteHistory(menuPane))} />
    </MenuPanel>}
    {error && <div role="alert" className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-2 text-xs text-destructive"><span className="flex-1">{error}</span>{(!state || retrySave) && <Button variant="link" size="inline" onClick={() => { if (state) void saveLayout(workspaceId, state.layout).then(() => setError(undefined)).catch(value => { errorHandler(value, "Couldn't save the terminal layout."); if (alive.current) setRetrySave(true); }); else void load(); }}>Retry</Button>}<Button variant="destructive-ghost" size="icon-compact" aria-label="Dismiss terminal error" onClick={() => setError(undefined)}><X /></Button></div>}
    {shortcuts && <div className="grid shrink-0 grid-cols-2 gap-x-5 gap-y-1 border-b border-border bg-muted/30 px-4 py-3 text-meta sm:grid-cols-3">{TERMINAL_SHORTCUTS.map(s => <div key={s.id} className="flex justify-between gap-3"><span className="text-muted-foreground">{s.label}</span><kbd className="font-mono">{terminalChord(s.id)}</kbd></div>)}</div>}
    <div data-terminal-panel className={cn("relative min-h-0 flex-1 overflow-auto", root && "bg-code", backgroundDrop && "bg-selection/20")}
      onDragOver={event => { if (onBackground(event)) { event.preventDefault(); event.dataTransfer.dropEffect = "move"; setBackgroundDrop(true); } else setBackgroundDrop(false); }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setBackgroundDrop(false); }}
      onDrop={dropOnBackground}>
      {backgroundDrop && <div aria-hidden="true" className="pointer-events-none absolute inset-2 z-10 grid place-items-center rounded-md border-2 border-dashed border-ring text-xs text-muted-foreground">Drop to add beside the last pane</div>}
      {!state ? error ? <div role="alert" className="grid h-full place-items-center text-xs text-muted-foreground">Terminal workspace could not be opened.</div> : <SkeletonRegion label="Restoring workspace" className="flex h-full flex-col gap-2 p-3"><Skeleton className="h-3 w-2/5" /><Skeleton className="h-3 w-1/4" /></SkeletonRegion> : root ? <div role="tabpanel" aria-label={tab ? tabLabel(tab) : undefined} className="h-full w-full" style={minimum ? { minWidth: minimum.width, minHeight: minimum.height } : undefined}><SplitTree node={root} actions={actions} chrome={chrome} /></div> : <PaneState icon={APP_GLYPHS.terminals} title={`Open a terminal in ${name}`} action={<Button disabled={busy} loading={busy} onClick={() => { void launch(); }}><Plus aria-hidden="true" />Open terminal</Button>}>Start a shell{branch && ` on ${branch}`}. Find previous coding agent sessions in History.</PaneState>}
    </div>
    {focusedRecord && <div data-terminal-footer className="flex h-6 shrink-0 items-center gap-3 border-t border-border bg-background px-3 font-mono text-micro text-muted-foreground">
      <Tip label={focusedRecord.cwd}><span className="min-w-0 flex-1 truncate">{focusedRecord.cwd}</span></Tip>
      {focusedRecord.historyTruncated && <Tip label="Older history was trimmed to the storage budget"><span className="shrink-0">History trimmed</span></Tip>}
      {focusedRecord.chatId && chatTitle?.(focusedRecord.chatId) && onOpenChat && <Button variant="link" size="inline" className="max-w-56 shrink-0" onClick={() => onOpenChat(focusedRecord.chatId!)}><span className="truncate">from {chatTitle(focusedRecord.chatId)}</span></Button>}
      {branch && <span className="max-w-48 shrink-0 truncate">{branch}</span>}
    </div>}
  </div>;
}
