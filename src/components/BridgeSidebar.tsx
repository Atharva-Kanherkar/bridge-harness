import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Archive, ArrowUpToLine, AtSign, Bot, Check, CheckCheck, ChevronRight, CircleDot, Copy, CornerUpLeft, Download, Folder, FolderPlus, FolderTree, GitFork, MoreHorizontal, PencilLine, Search, Square, SquareCheck, SquarePen, type LucideIcon } from "lucide-react";
import { HatGlasses } from "./hatGlassesIcon";
import { Pin, PinOff, Pinned } from "./pinIcons";
import { WindowNavButtons } from "./WindowNavButtons";
import { APP_GLYPHS, APPS_GLYPH, type AppKey, type BadgeText, type LaunchEntry } from "../apps/registry";
import { HarnessMark } from "./harnessMarks";
import { FittedTitle } from "./FittedTitle";
import type { AgentEvent, AttentionKind, Project, Session, SessionStatus, Workspace } from "../types";
import type { AccountStatus, ArrangeChatsParams, ArrangeProjectsParams, ChatSearchHit, CreateProjectGroupParams, ProjectItem, ProjectLayout, ReviewJob, SearchChatsResult, SessionPullRequest, TrailGroupingPreview, TrailSuggestion, TrailSummary } from "../protocol/generated/protocol";
import { EMPTY_PROJECT_LAYOUT } from "../projectLayoutRules";
import { buildProjectTree, placeNames } from "../projectTree";
import { ProjectTreeDialogs, SidebarProjectTree, type ProjectTreeActions, type TreeDialog } from "./SidebarProjectTree";
import { NO_SIDEBAR_SELECTION, treeSelectionFrom, type SidebarSelection } from "./sidebarSelection";

export type { SidebarSelection };
import { SidebarNewChatDraft, type NewChatDraftEntry } from "./SidebarNewChatDraft";
import { SidebarTrailButton } from "./trails/SidebarTrailButton";
import { SidebarTrailBoard, TrailQuestion, type TrailBoardActions } from "./trails/SidebarTrailBoard";
import { TrailGroupingHint } from "./trails/TrailGroupingHint";
import { GroupLabel } from "./SidebarGroupLabel";
import { trailsBySession } from "../trails";
import { questionText, trailBoard } from "../trailBoard";
import { PullRequestGlyph, type SidebarPullRequests } from "./ChatPullRequests";
import { SHELF_TONE } from "./WorkShelf";
import { sidebarPrChip } from "../workSummary";
import { chordLabel, type CommandId } from "../keymap";
import { cn } from "@/lib/utils";
import { MOTION_DURATION, useMotionTransition } from "../motion";
import { harnessLabel } from "../utils";
import { NOTIFY_LEVELS, useDelegationNotify } from "../delegationNotify";
import { EARLY_COMPACTION_CHAT_NOTE, useEarlyCompaction } from "../earlyCompaction";
import { toPublicAlias } from "../referenceChip";
import { MenuItem, MenuPanel, MenuSeparator, useMenuPanel } from "@/components/ui/menu-panel";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { MachineMenu } from "./MachineMenu";
import { SidebarAccount } from "./SidebarAccount";
import { Tip } from "@/components/ui/tooltip";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { SidebarFilterMenu } from "./SidebarFilterMenu";
import { CHAT_SEARCH_LIST_ID, ChatSearchResults, chatSearchOptionId } from "./ChatSearchResults";
import { CHAT_SEARCH_MIN_CHARS, useChatSearch, type ChatSearchRequest, type ChatSearchSnapshot, type OpenSearchHit } from "../chatSearch";
import { SIDEBAR_CHAT_DRAG } from "./missionControl/drag";
import { canLearnFrom } from "./LearnFromChat";
import { SidebarRunning } from "./SidebarRunning";
import { backgroundLabel, rememberRunning, runningChats } from "../sidebarRunning";
import {
  DEFAULT_CHAT_VIEW,
  GROUP_ROW_CAP,
  NO_PROJECT_GROUP_KEY,
  agentOptions,
  chatGroupKey,
  chatListTime,
  chatName,
  chatRanks,
  chatTimestamp,
  filterChats,
  groupChats,
  moveWithin,
  readChatView,
  splitPinned,
  statusBucket,
  type ImportedSubagent,
  type LiveAgents,
  writeChatView,
  type ChatView,
} from "./sidebarChats";
import { useNow } from "../useNow";
import { useLatest } from "../useLatest";
import { useResetOnChange } from "../useResetOnChange";
import { INTERRUPTED_EXPLANATION, isInterrupted } from "./InterruptedMarker";

const MIN_WIDTH = 200;
const MAX_WIDTH = 400;
const DEFAULT_WIDTH = 248;
const WIDTH_KEY = "bridge.sidebar.width";
const COLLAPSED_KEY = "bridge.sidebar.collapsed";

function readWidth(): number {
  const raw = localStorage.getItem(WIDTH_KEY);
  const value = raw ? Number(raw) : DEFAULT_WIDTH;
  if (!Number.isFinite(value)) return DEFAULT_WIDTH;
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, value));
}

function toggleKey(keys: Set<string>, key: string): Set<string> {
  const next = new Set(keys);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

// Working, waiting, and failure states pair a status dot with readable text.
// An unread request anywhere in the chat's tree reads as waiting too: workers
// never get a row, so their approvals surface on the chat that started them,
// and stay there after the person looked at one without answering it.
// A chat Bridge closed mid-turn reads as cut off until its next turn starts,
// with the same warning dot: it is waiting on a person to look at it.
// Background tasks come last: the agent is idle and can be talked to, but a
// test run or watcher it left behind is still going.
export function rowStatus(status: SessionStatus, liveAgents = 0, unread?: AttentionKind, interrupted = false, backgroundTasks = 0, agentsWaiting = 0): { label: string; dot: string } | null {
  const bucket = statusBucket(status);
  if (bucket === "waiting" || unread === "needsYou" || agentsWaiting > 0) return { label: "needs you", dot: "bg-warning" };
  if (bucket === "active") return { label: "working", dot: "bg-success" };
  if (bucket === "failed") return { label: "failed", dot: "bg-destructive" };
  if (interrupted) return { label: "cut off", dot: "bg-warning" };
  // The orchestrator's turn is over but the agents it started are not. A
  // different dot, because the chat is busy without being the one working.
  if (liveAgents > 0) return { label: `${liveAgents} ${liveAgents === 1 ? "agent" : "agents"} working`, dot: "bg-info" };
  if (backgroundTasks > 0) return { label: backgroundLabel(backgroundTasks), dot: "bg-info" };
  return null;
}

/** How long the pointer or keyboard focus rests on a row before its history is
 * read. Long enough that sweeping across the list reads nothing, short enough
 * to finish before the click. */
export const PREFETCH_INTENT_MS = 90;

/** Hover and focus intent for one row. Resting on it starts the prefetch;
 * leaving it before or after that calls it off. */
function usePrefetchIntent(onPrefetch?: () => (() => void) | undefined) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const callOff = useRef<(() => void) | undefined>(undefined);
  const latest = useLatest(onPrefetch);
  const intent = useMemo(() => ({
    rest: () => {
      clearTimeout(timer.current);
      timer.current = setTimeout(() => { callOff.current = latest.current?.(); }, PREFETCH_INTENT_MS);
    },
    leave: () => {
      clearTimeout(timer.current);
      callOff.current?.();
      callOff.current = undefined;
    },
  }), [latest]);
  useEffect(() => intent.leave, [intent]);
  return intent;
}

/**
 * What a chat row can do, the same object for every row. Each action calls
 * the sidebar's newest handler, so the object never changes while the set of
 * actions on offer stays the same.
 */
type ChatRowActions = {
  open: (chatId: string) => void;
  /** Warm a chat's history before the click lands. Returns how to call it off. */
  prefetch?: (chatId: string) => (() => void) | undefined;
  archive?: (chat: Session) => void;
  markRead?: (chatId: string) => void;
  markUnread?: (chatId: string) => void;
  mention?: (chat: Session) => void;
  fork?: (chat: Session) => void;
  saveAsWorkflow?: (chat: Session) => void;
  learnFrom?: (chat: Session) => void;
  /** Pick the chat for a benchmark, or put it back. The first pick starts
   *  select mode, where a click on a row toggles it instead of opening it. */
  pickForBench?: (chatId: string) => void;
  openTrail?: (trailId: string) => void;
  /** Take the chat off the trail it is listed under. */
  leaveTrail?: (chatId: string) => void;
  /** Put a chat that is on none on a trail. */
  joinTrail?: (chat: Session) => void;
  /** Pin the chat, or unpin it. */
  togglePin?: (chatId: string) => void;
  /** Put the chat first in its section. */
  moveToTop?: (chatId: string) => void;
  /** Option+Up or Option+Down: one place up or down in its section. */
  moveBy?: (chatId: string, delta: -1 | 1) => void;
  /** The row started being dragged, or the drag ended. */
  dragStart?: (chatId: string) => void;
  dragEnd?: () => void;
};

/** What the row's accessible description says about dragging it. */
const DRAG_TO_MISSION_CONTROL = "Drag into Mission Control to keep this chat in the grid";
const DRAG_TO_ARRANGE = "Drag to reorder or pin, or into Mission Control to keep this chat in the grid. Option+Up and Option+Down move it";

// Memoized: the sidebar re-renders for every live frame of every running
// chat, and a list of a hundred rows redrawn each time kept the main thread
// busy while someone typed. A row redraws when its own chat moves.
const ChatRow = memo(function ChatRow({
  chat,
  active,
  indented,
  time,
  actions,
  forkedFrom,
  forkLabel,
  liveAgents,
  agentsWaiting,
  unread,
  draft = false,
  pullRequests,
  trail,
  listedByTrail = false,
  pinned = false,
  movable = false,
  first = false,
  treeLevel,
  treeParent,
  picked,
}: {
  chat: Session;
  active: boolean;
  indented: boolean;
  time: string | null;
  actions: ChatRowActions;
  /** The chat this one was forked from: the menu offers a jump back to it. */
  forkedFrom?: string;
  forkLabel?: string;
  /** Live agents under this chat, counted by the host from every session. */
  liveAgents?: number;
  /** Of those, the ones waiting on the person. */
  agentsWaiting?: number;
  /** The strongest unread kind in this chat's tree, from the attention ledger. */
  unread?: AttentionKind;
  /** Words or images wait unsent in this chat's composer. */
  draft?: boolean;
  /** PRs linked to this chat; the row shows the most urgent one. */
  pullRequests?: SessionPullRequest[];
  /** The trail this chat sits on: hovering the row shows its button, hovering that shows the trail. */
  trail?: TrailSummary;
  /** The list is grouped by trail: the menu can take the chat off its trail, or put it on one. */
  listedByTrail?: boolean;
  /** The chat is pinned: its menu offers Unpin. */
  pinned?: boolean;
  /** The list can be rearranged right now (no search or filter is on). */
  movable?: boolean;
  /** First in its section, so Move to top has nowhere to go. */
  first?: boolean;
  /** Its `aria-level` in the project tree; absent outside it. */
  treeLevel?: number;
  /** The tree row it sits under, for Left to go back to. */
  treeParent?: string;
  /** Chats are being picked for a benchmark, and whether this one is. */
  picked?: boolean;
}) {
  // An incognito chat's conversation never reaches another chat.
  const forkable = chat.kind !== "worker" && !chat.incognito;
  const picking = picked !== undefined;
  const onClick = () => picking ? actions.pickForBench?.(chat.id) : actions.open(chat.id);
  const onPickForBench = actions.pickForBench && forkable ? () => actions.pickForBench?.(chat.id) : undefined;
  const onPrefetch = !picking && actions.prefetch && (() => actions.prefetch?.(chat.id));
  const onArchive = actions.archive && (() => actions.archive?.(chat));
  const onMention = actions.mention && !chat.incognito ? () => actions.mention?.(chat) : undefined;
  const onFork = actions.fork && forkable ? () => actions.fork?.(chat) : undefined;
  const onSaveAsWorkflow = actions.saveAsWorkflow && forkable ? () => actions.saveAsWorkflow?.(chat) : undefined;
  const onLearnFrom = actions.learnFrom && canLearnFrom(chat) ? () => actions.learnFrom?.(chat) : undefined;
  const onJumpToParent = forkedFrom ? () => actions.open(forkedFrom) : undefined;
  const onMarkRead = actions.markRead && (() => actions.markRead?.(chat.id));
  const onMarkUnread = actions.markUnread && (() => actions.markUnread?.(chat.id));
  const onOpenTrail = actions.openTrail;
  const onLeaveTrail = listedByTrail && trail && actions.leaveTrail ? () => actions.leaveTrail?.(chat.id) : undefined;
  const onJoinTrail = listedByTrail && !trail && !chat.incognito && actions.joinTrail ? () => actions.joinTrail?.(chat) : undefined;
  const onTogglePin = actions.togglePin && (() => actions.togglePin?.(chat.id));
  const onMoveToTop = actions.moveToTop && movable && !first ? () => actions.moveToTop?.(chat.id) : undefined;
  const name = chatName(chat);
  // The hover names the chat in full: the ladder's longest rung, whatever width shows.
  const full = chat.titleLadder?.at(-1) ?? name;
  const interrupted = isInterrupted(chat);
  // The row only has room for "cut off"; the hover carries the whole account.
  const detail = `${full} — ${harnessLabel(chat.harness)}${chat.model ? ` · ${chat.model}` : ""}${interrupted ? `. ${INTERRUPTED_EXPLANATION}` : ""}`;
  const status = rowStatus(chat.status, liveAgents, unread, interrupted, chat.backgroundTasks ?? 0, agentsWaiting);
  const pr = sidebarPrChip(pullRequests);
  // The open chat shows its draft in the composer.
  const unsent = draft && !active;
  const intent = usePrefetchIntent(active || !onPrefetch ? undefined : onPrefetch);
  return (
    <span className={cn(
      "group/row relative flex items-center rounded-md transition-colors",
      active ? "bg-selection text-selection-foreground" : "hover:bg-accent",
      unsent && "bg-foreground/3 dark:bg-foreground/4 dark:hover:bg-accent",
    )}>
    <Tip label={detail} side="right"><RowButton
      size="bare"
      tone="plain"
      role={treeLevel ? "treeitem" : picking ? "checkbox" : undefined}
      aria-checked={picked}
      aria-level={treeLevel}
      data-tree-key={treeLevel ? `chat:${chat.id}` : undefined}
      data-tree-parent={treeLevel ? treeParent : undefined}
      draggable={!picking}
      onDragStart={event => {
        event.dataTransfer.setData(SIDEBAR_CHAT_DRAG, chat.id);
        // Copy into Mission Control's grid; move within this list, when it can be arranged.
        event.dataTransfer.effectAllowed = actions.dragStart ? "copyMove" : "copy";
        actions.dragStart?.(chat.id);
      }}
      onDragEnd={actions.dragEnd}
      onKeyDown={movable && actions.moveBy ? event => {
        if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
        event.preventDefault();
        actions.moveBy?.(chat.id, event.key === "ArrowUp" ? -1 : 1);
      } : undefined}
      onClick={onClick}
      onPointerEnter={intent.rest}
      onPointerLeave={intent.leave}
      onFocus={intent.rest}
      onBlur={intent.leave}
      aria-description={picking ? undefined : movable ? DRAG_TO_ARRANGE : DRAG_TO_MISSION_CONTROL}
      aria-keyshortcuts={movable && actions.moveBy ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
      aria-current={active ? "page" : undefined}
      className="h-11 flex-1"
    >
      {picking && (picked
        ? <SquareCheck size={14} strokeWidth={1.7} className={cn("shrink-0", indented ? "ml-7" : "ml-2")} aria-hidden="true" />
        : <Square size={14} strokeWidth={1.7} className={cn("shrink-0 text-muted-foreground", indented ? "ml-7" : "ml-2")} aria-hidden="true" />)}
      <span className={cn("flex min-w-0 flex-1 flex-col justify-center gap-0.5", indented && !picking ? "pl-7" : "pl-2")}>
        {unread && <span className="sr-only">Unread: </span>}
        <span className="flex min-w-0 items-center gap-1.5">
          {unread && <span className="size-1.5 shrink-0 rounded-full bg-foreground" aria-hidden="true" />}
          {chat.incognito && <><HatGlasses size={13} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" data-sidebar-incognito="" /><span className="sr-only">Incognito: </span></>}
          {unsent && <Tip label="Unsent draft"><span className="flex shrink-0 text-muted-foreground" data-sidebar-draft=""><PencilLine size={11} strokeWidth={1.7} aria-hidden="true" /><span className="sr-only">Unsent draft: </span></span></Tip>}
          <FittedTitle
            title={name}
            ladder={chat.title ? chat.titleLadder : undefined}
            className={cn("min-w-0 flex-1 truncate text-ui leading-4 text-foreground", (active || unread) && "font-medium")}
          />
        </span>
        {/* The fork origin is extra context, not a replacement for the status
            line: a fork still has to show whether it is working and when it
            last moved, like any other chat. */}
        <span className="flex min-w-0 items-center gap-1.5 truncate text-caption leading-3.5 text-muted-foreground">
          {status && <><span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", status.dot)} aria-hidden="true" /><span>{status.label}</span></>}
          {/* The PR comes before the time: on a narrow rail the time is what
              truncates, never the word saying whether the PR landed. The
              number lives in the hover and the screen-reader text. */}
          {pr && <>
            {status && <span aria-hidden="true">·</span>}
            <Tip label={pr.title}><span data-sidebar-pr={pr.pr.number} className="flex shrink-0 items-center gap-1">
              <PullRequestGlyph pr={pr.pr} size={11} />
              <span className="sr-only">Pull request #{pr.pr.number} </span>
              <span className={pr.tone === "danger" ? SHELF_TONE.danger : undefined}>{pr.text}</span>
              {pr.more > 0 && <span className="text-faint" aria-label={`and ${pr.more} more`}>+{pr.more}</span>}
            </span></Tip>
          </>}
          {/* Working plus a PR already fills the line, and a working chat is
              current anyway, so the time steps aside rather than clip. */}
          {time && !(status && pr) && <>
            {(status || pr) && <span aria-hidden="true">·</span>}
            <span className="shrink-0 tabular-nums text-faint">{time}</span>
          </>}
          {forkLabel && <>
            {(status || time || pr) && <span aria-hidden="true">·</span>}
            <GitFork size={9} strokeWidth={1.6} className="shrink-0 text-faint" aria-hidden="true" />
            <span className="truncate">forked from {forkLabel}</span>
          </>}
        </span>
      </span>
    </RowButton></Tip>
    {/* Revealed on hover or keyboard focus: one three-dot menu holding every
        row action, so the row itself stays a single click target. The copy
        action puts the public `brio_…` alias on the clipboard — the token the
        composer recognizes — and the mention action drops the same alias
        straight into the open chat's draft. Sibling of the row button, never
        a descendant of it: a <button> inside a <button> is invalid HTML. */}
    {!picking && trail && onOpenTrail && <SidebarTrailButton trail={trail} onOpenTrail={onOpenTrail} />}
    {!picking && <ChatRowMenu
      chat={chat}
      name={name}
      pinned={pinned}
      onTogglePin={onTogglePin}
      onMoveToTop={onMoveToTop}
      onMention={onMention}
      onFork={onFork}
      onSaveAsWorkflow={onSaveAsWorkflow}
      onLearnFrom={onLearnFrom}
      onPickForBench={onPickForBench}
      onArchive={onArchive}
      forkLabel={forkLabel}
      onJumpToParent={onJumpToParent}
      onMarkRead={unread ? onMarkRead : undefined}
      onMarkUnread={unread ? undefined : onMarkUnread}
      onLeaveTrail={onLeaveTrail}
      onJoinTrail={onJoinTrail}
    />}
    <HarnessMark harness={chat.harness} size={13} className={cn("mr-2 shrink-0", !active && "text-muted-foreground")} />
    </span>
  );
});

/**
 * A chat's imported subagents, under its row: how many, and when unfolded,
 * one row each, nested by depth. They open like any imported chat.
 */
function SubagentList({ chatName: parentName, rows, open, indented, activeSessionId, now, onToggle, onOpenSession }: {
  chatName: string;
  rows: readonly ImportedSubagent[];
  open: boolean;
  indented: boolean;
  activeSessionId?: string;
  now: number;
  onToggle: () => void;
  onOpenSession: (id: string) => void;
}) {
  const count = `${rows.length} subagent${rows.length === 1 ? "" : "s"}`;
  return (
    <div className="flex flex-col gap-0.5" data-subagents-of={parentName}>
      <RowButton
        size="sm"
        tone="muted"
        onClick={onToggle}
        aria-expanded={open}
        aria-label={`${open ? "Hide" : "Show"} ${count} of ${parentName}`}
      >
        <span className={cn("flex min-w-0 items-center gap-1", indented ? "pl-7.5" : "pl-2.5")}>
          <ChevronRight size={11} strokeWidth={1.7} className={cn("shrink-0 transition-transform", open && "rotate-90")} aria-hidden="true" />
          <span className="truncate">{count}</span>
        </span>
      </RowButton>
      {open && rows.map(({ chat, depth }) => {
        const active = chat.id === activeSessionId;
        const time = chatListTime(chatTimestamp(chat), now);
        return (
          <Tip key={chat.id} label={`${chatName(chat)} — subagent of ${parentName}`}>
            <RowButton
              tone="selection"
              active={active}
              onClick={() => onOpenSession(chat.id)}
              aria-current={active ? "page" : undefined}
              data-subagent-row={chat.id}
              style={{ paddingLeft: `${(indented ? 2.25 : 1) + depth * 0.75}rem` }}
            >
              <Bot size={12} strokeWidth={1.6} className={cn("shrink-0", !active && "text-muted-foreground")} aria-hidden="true" />
              <span className={cn("min-w-0 flex-1 truncate text-meta", active ? "font-medium" : "text-muted-foreground")}>{chatName(chat)}</span>
              {time && <span className="shrink-0 tabular-nums text-caption text-faint">{time}</span>}
            </RowButton>
          </Tip>
        );
      })}
    </div>
  );
}

const ROW_MENU_WIDTH = 224;
const ROW_MENU_HEIGHT_ESTIMATE = 430;

function ChatRowMenu({
  chat,
  name,
  pinned = false,
  onTogglePin,
  onMoveToTop,
  onMention,
  onFork,
  onSaveAsWorkflow,
  onLearnFrom,
  onPickForBench,
  onArchive,
  forkLabel,
  onJumpToParent,
  onMarkRead,
  onMarkUnread,
  onLeaveTrail,
  onJoinTrail,
}: {
  chat: Session;
  name: string;
  pinned?: boolean;
  /** Pin the chat, or unpin it when `pinned`. */
  onTogglePin?: () => void;
  onMoveToTop?: () => void;
  onMention?: () => void;
  onFork?: () => void;
  onSaveAsWorkflow?: () => void;
  /** Read this chat for rules and memories now. */
  onLearnFrom?: () => void;
  /** Start picking chats for a benchmark, this one first. */
  onPickForBench?: () => void;
  onArchive?: () => void;
  forkLabel?: string;
  onJumpToParent?: () => void;
  /** Offered while the chat is unread; clears its dot. */
  onMarkRead?: () => void;
  /** Offered while it is not; brings the dot back until you open it. */
  onMarkUnread?: () => void;
  onLeaveTrail?: () => void;
  onJoinTrail?: () => void;
}) {
  const menu = useMenuPanel<HTMLButtonElement>({ width: ROW_MENU_WIDTH, height: ROW_MENU_HEIGHT_ESTIMATE });
  const alias = toPublicAlias(chat.id);
  const run = (action: () => void) => () => { action(); menu.close(); };
  return (
    <>
      <span
        className={cn(
          "mr-1 flex shrink-0 transition-opacity has-focus-visible:opacity-100 group-hover/row:opacity-100",
          menu.open ? "opacity-100" : "opacity-0",
        )}
      >
        <Button
          ref={menu.triggerRef}
          variant="ghost"
          size="icon"
          onClick={event => { event.stopPropagation(); menu.toggle(); }}
          tooltip={`Chat actions for ${name}`}
          aria-label={`Chat actions for ${name}`}
          aria-haspopup="menu"
          aria-expanded={menu.open}
        >
          <MoreHorizontal strokeWidth={1.7} aria-hidden="true" />
        </Button>
      </span>
      <MenuPanel controller={menu} label={`Chat actions for ${name}`}>
        {onTogglePin && (
          pinned
            ? <MenuItem label="Unpin chat" ariaLabel={`Unpin ${name}`} onClick={run(onTogglePin)} leading={<PinOff size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />} />
            : <MenuItem label="Pin chat" ariaLabel={`Pin ${name}`} onClick={run(onTogglePin)} leading={<Pin size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />} />
        )}
        {onMoveToTop && (
          <MenuItem label="Move to top" ariaLabel={`Move ${name} to the top`} onClick={run(onMoveToTop)} leading={<ArrowUpToLine size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />} />
        )}
        {(onTogglePin || onMoveToTop) && <MenuSeparator />}
        {onMarkRead && (
          <MenuItem label="Mark as read" onClick={run(onMarkRead)} leading={<CheckCheck size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />} />
        )}
        {onMarkUnread && (
          <MenuItem label="Mark as unread" onClick={run(onMarkUnread)} leading={<CircleDot size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />} />
        )}
        {(onMarkRead || onMarkUnread) && <MenuSeparator />}
        {onLeaveTrail && (
          <MenuItem label="Take off this trail" onClick={run(onLeaveTrail)} leading={<CornerUpLeft size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />} />
        )}
        {onJoinTrail && (
          <MenuItem label="Add to trail…" onClick={run(onJoinTrail)} leading={<APP_GLYPHS.trails size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />} />
        )}
        {(onLeaveTrail || onJoinTrail) && <MenuSeparator />}
        <MenuItem
          label="Copy chat ID"
          onClick={run(() => { void navigator.clipboard?.writeText(alias); })}
          leading={<Copy size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />}
          trailing={<span className="shrink-0 font-mono text-caption text-muted-foreground">{alias}</span>}
        />
        {onMention && (
          <MenuItem label="Mention in current chat" onClick={run(onMention)} leading={<AtSign size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />} />
        )}
        {onFork && (
          <MenuItem label="Fork chat…" onClick={run(onFork)} leading={<GitFork size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />} />
        )}
        {onSaveAsWorkflow && (
          <MenuItem label="Save as workflow…" onClick={run(onSaveAsWorkflow)} leading={<APP_GLYPHS.workflows size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />} />
        )}
        {onLearnFrom && (
          <MenuItem label="Learn from this chat" onClick={run(onLearnFrom)} leading={<APP_GLYPHS.memory size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />} />
        )}
        {onPickForBench && (
          <MenuItem label="Select for a benchmark" onClick={run(onPickForBench)} leading={<APP_GLYPHS.bench size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />} />
        )}
        {onJumpToParent && forkLabel && (
          <MenuItem label={`Open parent: ${forkLabel}`} onClick={run(onJumpToParent)} leading={<GitFork size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />} />
        )}
        <ChatEarlyCompaction chatId={chat.id} />
        {chat.kind !== "worker" && <ChatNoticeLevel chatId={chat.id} />}
        {onArchive && (
          <>
            <MenuSeparator />
            {chat.incognito
              ? <MenuItem label="End and erase" ariaLabel={`End and erase ${name}`} onClick={run(onArchive)} leading={<HatGlasses size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />} />
              : <MenuItem label="Archive" ariaLabel={`Archive ${name}`} onClick={run(onArchive)} leading={<Archive size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />} />}
          </>
        )}
      </MenuPanel>
    </>
  );
}

/**
 * The opt-out of one chat. It shows only while the global switch is on, because a chat cannot turn the feature on.
 * The host decides which chat the feature covers, so the row tests no harness.
 */
function ChatEarlyCompaction({ chatId }: { chatId: string }) {
  const { view, error, busy, set } = useEarlyCompaction(chatId);
  if (!view?.globalEnabled || !view.sessionEligible) return null;
  const on = view.enabled === true;
  return (
    <>
      <MenuSeparator />
      <RowButton
        role="menuitemcheckbox"
        aria-checked={on}
        disabled={busy}
        className="items-start"
        onClick={() => set(view.sessionOptedOut ? null : false)}
      >
        <Check size={12} strokeWidth={1.7} className={cn("mt-1 shrink-0", on ? "text-foreground" : "opacity-0")} aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <span className="block truncate">Compact early</span>
          <span className="block text-caption leading-snug text-muted-foreground">{EARLY_COMPACTION_CHAT_NOTE}</span>
        </span>
      </RowButton>
      {error && <p role="alert" className="pb-1 pl-7 pr-2 text-caption leading-snug text-destructive">{error}</p>}
    </>
  );
}

/** Per-orchestrator override of which worker notices cost it a model turn. */
function ChatNoticeLevel({ chatId }: { chatId: string }) {
  const { view, set } = useDelegationNotify(chatId);
  return (
    <>
      <MenuSeparator />
      <div className="px-2 pb-0.5 pt-1 text-caption text-muted-foreground">Worker notices</div>
      {NOTIFY_LEVELS.map(option => {
        const current = view?.level === option.value;
        const inherited = current && view?.sessionOverride == null;
        return (
          <MenuItem
            key={option.value}
            role="menuitemradio"
            checked={current}
            disabled={!view}
            label={option.label}
            hint={option.description}
            onClick={() => set(inherited ? null : option.value)}
            leading={<Check size={12} strokeWidth={1.7} className={cn("shrink-0", current ? "text-foreground" : "opacity-0")} aria-hidden="true" />}
            trailing={inherited && <span className="shrink-0 text-caption text-muted-foreground">default</span>}
          />
        );
      })}
    </>
  );
}

function SectionLabel({ children, action, icon: Icon = Folder }: { children: React.ReactNode; action?: React.ReactNode; icon?: LucideIcon }) {
  return (
    <div className="flex h-7 items-center gap-1.5 px-2">
      <Icon size={13} strokeWidth={1.6} className="shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="text-meta font-medium text-muted-foreground">{children}</span>
      {action && <span className="ml-auto flex items-center gap-0.5">{action}</span>}
    </div>
  );
}

function RailIconButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <Button variant="ghost" size="icon" onClick={onClick} tooltip={label} aria-label={label}>
      {children}
    </Button>
  );
}

function ActionRow({
  icon: Icon,
  label,
  onClick,
  active = false,
  disabled = false,
  chord,
  badge,
  unpinnable = false,
  look = "chat",
}: {
  /** `app`: the 4px rows an app screen's sidebar wears. A chat keeps its
   *  rounder rows. The marks are the same beside both. */
  look?: "chat" | "app";
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  /** A count of things waiting on the person, read after the label. */
  badge?: { count: string; label: string };
  /** Advertise the row's binding in its tooltip, read from the keymap so the
   *  two cannot disagree. The accessible name stays the plain label. */
  chord?: CommandId;
  /** A pinned app with an Unpin button beside it (a `group/pin` sibling):
   *  the row keeps its hover look while the pointer is on that button, and
   *  the badge steps aside for it. */
  unpinnable?: boolean;
}) {
  return (
    <Tip label={label} shortcut={chord ? chordLabel(chord) : undefined}>
    <RowButton
      tone="selection"
      shape={look === "app" ? "app" : "card"}
      active={active}
      onClick={onClick}
      disabled={disabled}
      aria-label={badge ? `${label}, ${badge.label}` : label}
      aria-current={active ? "page" : undefined}
    >
      <Icon size={16} strokeWidth={1.6} className="shrink-0 text-foreground/75" aria-hidden="true" />
      <span className={cn(active && "font-medium")}>{label}</span>
      {badge && <span aria-hidden="true" className={cn("ml-auto rounded-full bg-foreground/10 px-1.5 text-caption tabular-nums text-muted-foreground", unpinnable && "group-hover/pin:opacity-0")}>{badge.count}</span>}
    </RowButton>
    </Tip>
  );
}


const NO_IDS: readonly string[] = [];
const NO_PROJECTS: readonly Project[] = [];
const NO_REVIEWS: readonly ReviewJob[] = [];
/** The section key of the Pinned list; group keys are never this. */
const PINNED_SECTION = "__pinned__";

/** Where a dragged row would land: before the row at `slot` in `section`,
 *  or after the last row when `slot` is the section's length. */
type DropAt = { section: string; slot: number };

/** What the host does for a sidebar grouped by trail. */
export type SidebarTrailGrouping = {
  /** Open "is this chat part of that?" questions. */
  suggestions: readonly TrailSuggestion[];
  /** What grouping would make, while the person has not been offered it yet. */
  offer?: TrailGroupingPreview;
  /** The offer was taken or turned down: never make it again. */
  onOfferDone: () => void;
  onChoose: (enabled: boolean) => void;
  onAnswer: (sessionId: string, accept: boolean) => void;
  onArchive: (trailId: string) => void;
  onUngroup: (trailId: string) => void;
  onTakeOff: (trailId: string, sessionId: string) => void;
  onAddTo: (chat: Session) => void;
};

export type BridgeSidebarProps = {
  /** Every top-level session. The rail derives both the project tree and the
   * history from this one list, so a chat cannot be visible in one and missing
   * from the other. */
  chats: Session[];
  /** Each chat's live descendant agents. Workers never reach `chats`, so the
   * host counts them from every session and hands the answer in. */
  liveAgents?: LiveAgents;
  /** Every session, workers included: the Running group reads their states.
   * Without it a live worker counts as working. */
  sessions?: readonly Session[];
  /** The live event buffer: when a turn started and the step it is on. */
  liveEvents?: readonly AgentEvent[];
  /** Chats with a send still on its way, which the transcript already counts
   * as a turn in flight. */
  sendingChatIds?: ReadonlySet<string>;
  /** Imported subagent chats, keyed by the top-level chat they belong to
   * (`importedSubagents`). Like workers they never reach `chats`; unlike
   * workers they are history, listed under their chat's row to open. */
  subagents?: ReadonlyMap<string, readonly ImportedSubagent[]>;
  /** Top-level chat id to the strongest unread kind in its tree
   * (`attention/unread_summary`'s `byChat`). */
  unread?: Readonly<Record<string, AttentionKind>>;
  /** Chats with something typed and not sent. */
  draftIds?: ReadonlySet<string>;
  /** The unsent new chat, while its screen is not the open one. */
  newChatDraft?: NewChatDraftEntry;
  /** Session id to the pull requests linked to that chat. */
  pullRequests?: SidebarPullRequests;
  /** Trails, for the trail button and card on a chat's row. */
  trails?: readonly TrailSummary[];
  onOpenTrail?: (trailId: string) => void;
  /** Trails that make themselves. Absent when the host cannot: the filter
   *  menu then does not offer Trail. */
  trailGrouping?: SidebarTrailGrouping;
  /** PR reviews at work (`useActiveReviews`): the Active group lists them
   * beside the running chats, since a review has no chat of its own. */
  activeReviews?: readonly ReviewJob[];
  onOpenReview?: (job: ReviewJob) => void;
  /** Every workspace, chats or not: the Project grouping lists each one. */
  workspaces: Workspace[];
  /** The repositories the workspaces belong to; a project row wears its name. */
  projects?: readonly Project[];
  /** Groups and places as core keeps them (`workspaces/get_project_layout`).
   *  Absent: every project and folder sits at the top level. */
  projectLayout?: ProjectLayout;
  /** Move groups, projects, folders or checkouts. Absent: nothing can be
   *  dragged or moved in the tree. */
  onArrangeProjects?: (params: ArrangeProjectsParams) => void;
  /** Keep a fold. Absent: folds are the rail's own. */
  onSetProjectCollapsed?: (item: ProjectItem, collapsed: boolean) => void;
  /** Make a group; resolves to its id, or null when core refused. */
  onCreateProjectGroup?: (params: CreateProjectGroupParams) => Promise<string | null>;
  onRenameProjectGroup?: (id: string, name: string) => void;
  /** Delete a group; what was in it takes its place. */
  onDeleteProjectGroup?: (id: string) => void;
  /** The single place the main canvas is showing beside this rail. */
  selection?: SidebarSelection;
  /** The person's username on this computer, shown while nobody is signed in. */
  accountName: string;
  /** Who is signed in to Bridge. Absent until it is read. */
  account?: AccountStatus;
  onOpenAccount?: () => void;
  onSignOut?: () => void;
  /** A version waiting to be installed whose notice was dismissed. */
  updateVersion?: string;
  onShowUpdate?: () => void;
  newChatBusy?: boolean;
  /** Drawer state below the sm breakpoint, where the rail is off-canvas. */
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  onOpenNewChat: () => void;
  /** Opens a new incognito chat draft (erased when the chat ends), or leaves
   *  the one already open. */
  onOpenIncognitoChat?: () => void;
  /** The "+" on a project, folder or checkout row, grouped-by-project only —
   * skips the picker step since the row already names the workspace (a
   * project's: its main checkout). */
  onNewChatInProject?: (workspaceId: string) => void;
  /** "Archive project" on a folder's menu, "Archive workspace" on a
   * checkout's, grouped-by-project only. */
  onArchiveProject?: (workspaceId: string) => void;
  /** "Archive project" on a repository's menu: all of its checkouts. */
  onArchiveRepository?: (projectId: string) => void;
  /** The Projects header's "New folder" action. */
  onOpenProjects: () => void;
  /** The Apps row opens the launcher, where every app lives. */
  onOpenApps: () => void;
  /** Everything every app is waiting on, summed. Hidden when absent. */
  appsBadge?: BadgeText;
  /** Apps the person pinned, in pin order, drawn as rows under Apps. */
  pinnedApps?: readonly { app: Pick<LaunchEntry, "key" | "name" | "icon">; badge?: BadgeText }[];
  /** An app screen, not a chat, is beside the sidebar: the Apps row and the
   *  pins wear the app glyphs and 4px rows. In a chat they keep their icons. */
  appChrome?: boolean;
  onOpenApp: (key: AppKey) => void;
  /** Absent when the host cannot unpin: the pinned rows then show no Unpin. */
  onUnpinApp?: (key: AppKey) => void;
  /** Drawn in the bottom rail after the name: the usage dot. */
  railTrailing?: React.ReactNode;
  onOpenSettings: () => void;
  onOpenSession: (id: string) => void;
  /** The pointer or focus is resting on a chat: warm its history. Returns how
   * to call it off, for when the reader moves on. */
  onPrefetchSession?: (id: string) => (() => void) | undefined;
  /** Open the search field on `query` and search deeper, as `/find` does,
   * or put an earlier search back as it was. A new `nonce` repeats the
   * request for the same query. */
  searchRequest?: ChatSearchRequest;
  /** Open a chosen search hit, archived ones included. Without it a hit opens
   * through `onOpenSession`. */
  onOpenSearchHit?: OpenSearchHit;
  /** Absent when the host cannot archive — the row then shows no action. */
  onArchiveChat?: (chat: Session) => void;
  /** Clear a chat's unread dot by hand, workers' rows included. */
  onMarkChatRead?: (chatId: string) => void;
  /** Bring a chat's unread dot back by hand. */
  onMarkChatUnread?: (chatId: string) => void;
  /** Drop `@session:<alias>` for this chat into the open chat's draft. */
  onMentionChat?: (chat: Session) => void;
  /** Open the fork dialog at this chat's head. */
  onForkChat?: (chat: Session) => void;
  /** Draft a workflow from this chat and open it in the Workflows page. */
  onSaveChatAsWorkflow?: (chat: Session) => void;
  onLearnFromChat?: (chat: Session) => void;
  /** Benchmark a model on the chats picked in the list. */
  onBenchmarkChats?: (chatIds: string[]) => void;
  /** Chats the person pinned, in pin order (`sessions/get_chat_layout`). */
  pinnedChatIds?: readonly string[];
  /** The order the person arranged chats in, first to last. */
  chatOrder?: readonly string[];
  /** Pin, unpin or move chats. Absent when the host cannot: rows then offer
   *  no pin and cannot be dragged into place. */
  onArrangeChats?: (params: ArrangeChatsParams) => void;
  /** Hidden, not shrunk: from `sm` up a collapsed rail gives back every pixel
   * and leaves nothing on screen. When set, the rail uses this state instead of
   * its own. */
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  /** Panel + history chevrons. Hidden when those controls live on the title bar. */
  showWindowNav?: boolean;
  canBack?: boolean;
  canForward?: boolean;
  onBack?: () => void;
  onForward?: () => void;
};

export function BridgeSidebar({
  chats,
  liveAgents,
  sessions,
  liveEvents,
  sendingChatIds,
  subagents,
  unread,
  draftIds,
  newChatDraft,
  pullRequests,
  trails,
  onOpenTrail,
  trailGrouping,
  activeReviews = NO_REVIEWS,
  onOpenReview,
  workspaces,
  projects = NO_PROJECTS,
  projectLayout = EMPTY_PROJECT_LAYOUT,
  onArrangeProjects,
  onSetProjectCollapsed,
  onCreateProjectGroup,
  onRenameProjectGroup,
  onDeleteProjectGroup,
  selection = NO_SIDEBAR_SELECTION,
  accountName,
  account,
  onOpenAccount,
  onSignOut,
  updateVersion,
  onShowUpdate,
  newChatBusy = false,
  mobileOpen = false,
  onCloseMobile,
  onOpenNewChat,
  onOpenIncognitoChat,
  onNewChatInProject,
  onArchiveProject,
  onArchiveRepository,
  onOpenProjects,
  onOpenApps,
  appsBadge,
  pinnedApps = [],
  appChrome = false,
  onOpenApp,
  onUnpinApp,
  railTrailing,
  onOpenSettings,
  onOpenSession,
  onPrefetchSession,
  searchRequest,
  onOpenSearchHit,
  onArchiveChat,
  onMarkChatRead,
  onMarkChatUnread,
  onMentionChat,
  onForkChat,
  onSaveChatAsWorkflow,
  onLearnFromChat,
  onBenchmarkChats,
  pinnedChatIds = NO_IDS,
  chatOrder = NO_IDS,
  onArrangeChats,
  collapsed: collapsedProp,
  onCollapsedChange,
  showWindowNav = true,
  canBack = false,
  canForward = false,
  onBack,
  onForward,
}: BridgeSidebarProps) {
  const activeSessionId = selection.kind === "session" ? selection.sessionId : undefined;
  const activeApp = selection.kind === "app" ? selection.app : null;
  const settingsActive = selection.kind === "settings";
  const incognitoDraftOpen = selection.kind === "incognito-draft";
  const treeSelection = useMemo(() => treeSelectionFrom(selection), [selection]);
  const [width, setWidth] = useState(readWidth);
  const [internalCollapsed, setInternalCollapsed] = useState(() => localStorage.getItem(COLLAPSED_KEY) === "1");
  const collapsed = collapsedProp ?? internalCollapsed;
  const setCollapsed = useCallback((next: boolean | ((value: boolean) => boolean)) => {
    const resolved = typeof next === "function" ? next(collapsed) : next;
    if (onCollapsedChange) onCollapsedChange(resolved);
    else setInternalCollapsed(resolved);
  }, [collapsed, onCollapsedChange]);
  const [resizing, setResizing] = useState(false);
  const [savedView, setView] = useState<ChatView>(readChatView);
  // A saved trail view with a host that cannot make trails reads as the default.
  const view = useMemo<ChatView>(() => savedView.groupBy === "trail" && !trailGrouping ? { ...savedView, groupBy: DEFAULT_CHAT_VIEW.groupBy } : savedView, [savedView, trailGrouping]);
  const viewRef = useLatest(view);
  // A `/find` that is already waiting opens the field from the first frame.
  const [searchOpen, setSearchOpen] = useState(!!searchRequest);
  const [query, setQuery] = useState(searchRequest?.query ?? "");
  const [shownInFull, setShownInFull] = useState<Set<string>>(new Set());
  const [foldedGroups, setFoldedGroups] = useState<Set<string>>(new Set());
  // Chats whose imported subagents are unfolded. The chat holding the open
  // subagent unfolds by itself, so the open row is always on screen.
  const activeSubagentOf = useMemo(() => {
    if (!activeSessionId || !subagents) return undefined;
    for (const [chatId, rows] of subagents) if (rows.some(row => row.chat.id === activeSessionId)) return chatId;
    return undefined;
  }, [activeSessionId, subagents]);
  const [openSubagents, setOpenSubagents] = useState<Set<string>>(() => new Set(activeSubagentOf ? [activeSubagentOf] : []));
  useResetOnChange([activeSubagentOf], () => {
    if (activeSubagentOf) setOpenSubagents(current => current.has(activeSubagentOf) ? current : new Set(current).add(activeSubagentOf));
  });
  const toggleSubagents = useCallback((chatId: string) => setOpenSubagents(current => toggleKey(current, chatId)), []);
  // Day headers are relative, so a rail left open past midnight would keep
  // calling yesterday's chats "Today" until the list next changed.
  const now = useNow(60_000);
  const resizeHandleRef = useRef<HTMLDivElement>(null);
  const widthRef = useLatest(width);

  // A hidden rail keeps the width it was last dragged to, so reopening lands
  // where the user left it rather than back at the default.
  useEffect(() => {
    if (!collapsed) localStorage.setItem(WIDTH_KEY, String(width));
  }, [width, collapsed]);

  // A host that passes `collapsed` owns that state and what is saved of it:
  // Mission Control's sidebar is not the chat sidebar's preference.
  const ownsCollapsed = collapsedProp === undefined;
  useEffect(() => {
    if (ownsCollapsed) localStorage.setItem(COLLAPSED_KEY, collapsed ? "1" : "0");
  }, [collapsed, ownsCollapsed]);

  const grouping = useLatest(trailGrouping);
  const changeView = useCallback((next: ChatView) => {
    setView(next);
    writeChatView(next);
    if ((next.groupBy === "trail") !== (viewRef.current.groupBy === "trail")) grouping.current?.onChoose(next.groupBy === "trail");
    // A cap and a fold both belong to a group key, and the keys change meaning
    // with the grouping.
    setShownInFull(new Set());
    setFoldedGroups(new Set());
  }, [grouping, viewRef]);

  const toggleCollapsed = useCallback(() => setCollapsed(value => !value), [setCollapsed]);

  // The drawer only exists below sm. A window widened past it would otherwise
  // keep the drawer's state alive with nothing on screen to show for it.
  useEffect(() => {
    if (!mobileOpen || !onCloseMobile || typeof window.matchMedia !== "function") return;
    const wide = window.matchMedia("(width >= 40rem)");
    const closeWhenWide = () => { if (wide.matches) onCloseMobile(); };
    closeWhenWide();
    wide.addEventListener("change", closeWhenWide);
    return () => wide.removeEventListener("change", closeWhenWide);
  }, [mobileOpen, onCloseMobile]);

  // An answer already in hand for the restored query, and a hit that turned
  // out to be gone. Both belong to the words on screen and leave with them.
  const [seed, setSeed] = useState<SearchChatsResult | undefined>(searchRequest?.restore?.result);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchFieldRef = useRef<HTMLInputElement>(null);
  // The card the field's arrows chose, held against the answer it belongs
  // to: a fresh answer starts on its first card, and a restored one on the
  // card that was chosen before.
  const [picked, setPicked] = useState<{ of?: SearchChatsResult; id: string } | undefined>(
    searchRequest?.restore ? { of: searchRequest.restore.result, id: searchRequest.restore.selectedId } : undefined,
  );

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setQuery("");
    setSeed(undefined);
    setUnavailable(null);
  }, []);
  const changeQuery = useCallback((next: string) => {
    setQuery(next);
    setSeed(undefined);
    setUnavailable(null);
  }, []);

  // While filtering, the field takes the wide slot and New Chat stays
  // available beside it. Escape or an empty blur restores the main action.
  const openSearch = useCallback(() => setSearchOpen(true), []);

  // Content search across every chat, beside the title filter. Only while
  // the field is open: a closed field must not keep a deep search alive.
  const chatSearch = useChatSearch(searchOpen ? query : "", seed);
  const { runDeep } = chatSearch;
  const [pendingDeep, setPendingDeep] = useState<string | null>(searchRequest?.deep && !searchRequest.restore ? searchRequest.query.trim() : null);
  useResetOnChange([searchRequest], () => {
    if (!searchRequest) return;
    setSearchOpen(true);
    setQuery(searchRequest.query);
    setUnavailable(null);
    // A restore shows the answer it carries and never asks again. Only
    // `/find` asks for the deep stage; the launcher starts with the index.
    setSeed(searchRequest.restore?.result);
    setPicked(searchRequest.restore ? { of: searchRequest.restore.result, id: searchRequest.restore.selectedId } : undefined);
    setPendingDeep(searchRequest.deep && !searchRequest.restore ? searchRequest.query.trim() : null);
  });
  // Back lands where the list was scrolled when the hit was chosen.
  useLayoutEffect(() => {
    if (searchRequest?.restore && listRef.current) listRef.current.scrollTop = searchRequest.restore.scrollTop;
  }, [searchRequest]);

  // Every way of choosing a hit comes through here, so a click and Enter
  // route an archived chat the same way.
  const openHit = useCallback((hit: ChatSearchHit) => {
    const result = chatSearch.result;
    if (onOpenSearchHit && result) {
      const back: ChatSearchSnapshot = { query: query.trim(), result, selectedId: hit.sessionId, scrollTop: listRef.current?.scrollTop ?? 0 };
      if (!onOpenSearchHit(hit, back)) {
        setUnavailable(`“${hit.title}” is no longer available.`);
        return;
      }
    } else {
      onOpenSession(hit.sessionId);
    }
    closeSearch();
  }, [chatSearch.result, onOpenSearchHit, onOpenSession, query, closeSearch]);
  // `/find` asks for the deep stage once the open field holds its query.
  useEffect(() => {
    if (pendingDeep === null || !searchOpen || pendingDeep !== query.trim()) return;
    // oxlint-disable-next-line react/set-state-in-effect -- consumes the one-shot request in the pass that starts the deep search
    setPendingDeep(null);
    runDeep();
  }, [pendingDeep, searchOpen, query, runDeep]);

  // The selection only ever points into the answer on screen. A new answer
  // (a new query, or the deep stage replacing the index) starts on its first
  // card; with no cards there is nothing for Enter to open.
  const searchHits = chatSearch.result?.hits ?? [];
  const pickedIndex = picked && picked.of === chatSearch.result ? searchHits.findIndex(hit => hit.sessionId === picked.id) : -1;
  const selectedIndex = pickedIndex >= 0 ? pickedIndex : searchHits.length ? 0 : -1;
  const moveSelection = useCallback((delta: number) => {
    const hits = chatSearch.result?.hits ?? [];
    if (!hits.length) return;
    const next = Math.min(hits.length - 1, Math.max(0, selectedIndex + delta));
    setPicked({ of: chatSearch.result, id: hits[next].sessionId });
  }, [chatSearch.result, selectedIndex]);
  useEffect(() => {
    if (selectedIndex < 0) return;
    document.getElementById(chatSearchOptionId(selectedIndex))?.scrollIntoView?.({ block: "nearest" });
  }, [selectedIndex]);
  const onSearchEnter = useCallback(() => {
    const hit = chatSearch.result?.hits[selectedIndex];
    if (hit) openHit(hit);
  }, [chatSearch.result, selectedIndex, openHit]);
  // Search deeper may run a model, so it is never Enter: it is its own
  // button. Focus goes back to the field, where Enter opens the selection.
  const searchDeeper = useCallback(() => {
    if (chatSearch.deepRunning) return;
    runDeep();
    searchFieldRef.current?.focus();
  }, [chatSearch.deepRunning, runDeep]);

  const stopResize = useCallback((pointerId?: number) => {
    setResizing(false);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    if (pointerId !== undefined && resizeHandleRef.current?.hasPointerCapture(pointerId)) {
      resizeHandleRef.current.releasePointerCapture(pointerId);
    }
  }, []);

  const startResize = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (collapsed) return;
    event.preventDefault();
    event.stopPropagation();

    const handle = resizeHandleRef.current;
    if (!handle) return;

    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startWidth = widthRef.current;

    handle.setPointerCapture(pointerId);
    setResizing(true);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      const next = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startWidth + (moveEvent.clientX - startX)));
      setWidth(next);
    };

    const onEnd = (endEvent: PointerEvent) => {
      if (endEvent.pointerId !== pointerId) return;
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onEnd);
      handle.removeEventListener("pointercancel", onEnd);
      stopResize(pointerId);
    };

    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onEnd);
    handle.addEventListener("pointercancel", onEnd);
  }, [collapsed, stopResize, widthRef]);

  useEffect(() => () => stopResize(), [stopResize]);

  const needle = query.trim().toLowerCase();
  const searching = needle.length > 0;

  const toggleFold = useCallback((key: string) => setFoldedGroups(current => toggleKey(current, key)), []);
  const toggleShownInFull = useCallback((key: string) => setShownInFull(current => toggleKey(current, key)), []);

  const agents = useMemo(() => agentOptions(chats), [chats]);
  const chatsById = useMemo(() => new Map(chats.map(chat => [chat.id, chat])), [chats]);
  const trailBySession = useMemo(() => trailsBySession(trails ?? []), [trails]);
  // Chats being picked for a benchmark; null when none are. Escape leaves.
  const [benchPicks, setBenchPicks] = useState<Set<string> | null>(null);
  const pickingForBench = benchPicks !== null;
  useEffect(() => {
    if (!pickingForBench) return;
    const leave = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); setBenchPicks(null); } };
    document.addEventListener("keydown", leave);
    return () => document.removeEventListener("keydown", leave);
  }, [pickingForBench]);
  // One actions object for every chat row; see `ChatRowActions`.
  const rowHandlers = useLatest({ onOpenSession, onPrefetchSession, onArchiveChat, onMarkChatRead, onMarkChatUnread, onMentionChat, onForkChat, onSaveChatAsWorkflow, onLearnFromChat, onBenchmarkChats, onOpenTrail, trailGrouping, trailBySession });
  const canArrange = !!onArrangeChats;
  const canPrefetch = !!onPrefetchSession, canArchive = !!onArchiveChat, canMarkRead = !!onMarkChatRead, canMarkUnread = !!onMarkChatUnread;
  const canMention = !!onMentionChat, canFork = !!onForkChat, canSaveAsWorkflow = !!onSaveChatAsWorkflow, canLearn = !!onLearnFromChat, canOpenTrail = !!onOpenTrail, canBenchmark = !!onBenchmarkChats;
  const canGroupByTrail = !!trailGrouping, byTrail = view.groupBy === "trail";
  // The project tree, built from every chat so a filter never reorders it:
  // what was never arranged sits by its newest chat.
  const projectTree = useMemo(() => {
    const newest = new Map<string, number>();
    for (const chat of chats) {
      if (!chat.workspaceId) continue;
      const at = chatTimestamp(chat) ?? Number.NEGATIVE_INFINITY;
      newest.set(chat.workspaceId, Math.max(newest.get(chat.workspaceId) ?? Number.NEGATIVE_INFINITY, at));
    }
    return buildProjectTree({ layout: projectLayout, projects, workspaces, activity: id => newest.get(id) ?? Number.NEGATIVE_INFINITY });
  }, [chats, projectLayout, projects, workspaces]);
  // A search finds a chat by its workspace's title, its project's name and
  // every group above it.
  const workspaceTitle = useMemo(() => {
    const names = placeNames(projectTree);
    return (id: string | null | undefined) => (id ? names.get(id) : undefined);
  }, [projectTree]);
  const visible = useMemo(
    () => filterChats(chats, { query, status: view.status, agent: view.agent, workspaceTitle, liveAgents, trailTitle: byTrail ? id => trailBySession.get(id)?.title : undefined }),
    [chats, query, view.status, view.agent, workspaceTitle, liveAgents, byTrail, trailBySession],
  );
  // Pinned chats leave their group for the Pinned section; filters apply to
  // both, so a search still finds a pinned chat.
  const split = useMemo(() => splitPinned(visible, pinnedChatIds), [visible, pinnedChatIds]);
  const ranks = useMemo(() => chatRanks(chatOrder), [chatOrder]);
  const groups = useMemo(
    () => groupChats(split.rest, { groupBy: view.groupBy, sortBy: view.sortBy, workspaces, now, liveAgents, ranks }),
    [split.rest, view.groupBy, view.sortBy, workspaces, now, liveAgents, ranks],
  );
  const pinnedRows = split.pinned;
  // A filtered list cannot say where the chats it hides should go, so the
  // order only moves while everything is listed. Pinning still works.
  const filtering = searching || view.status !== "all" || view.agent !== "all";
  // A list grouped by trail orders itself.
  const movable = canArrange && !filtering && !byTrail;
  const board = useMemo(
    () => byTrail ? trailBoard({ chats: split.rest, trails: trails ?? [], suggestions: trailGrouping?.suggestions, liveAgents, unread, pullRequests, now, filtering }, chats) : [],
    [byTrail, split.rest, trails, trailGrouping?.suggestions, liveAgents, unread, pullRequests, now, filtering, chats],
  );
  const chatTitle = useCallback((id: string) => {
    const chat = chatsById.get(id);
    return chat && chatName(chat);
  }, [chatsById]);
  const boardActions = useMemo<TrailBoardActions>(() => ({
    openTrail: id => rowHandlers.current.onOpenTrail?.(id),
    answer: (sessionId, accept) => rowHandlers.current.trailGrouping?.onAnswer(sessionId, accept),
    archive: id => rowHandlers.current.trailGrouping?.onArchive(id),
    ungroup: id => rowHandlers.current.trailGrouping?.onUngroup(id),
  }), [rowHandlers]);
  const byProject = view.groupBy === "project";
  // The tree's chats per workspace, and the chats no known workspace holds.
  const treeChats = useMemo(() => {
    const known = new Set(workspaces.map(workspace => workspace.id));
    const byWorkspace = new Map<string, Session[]>();
    const unknownWorkspaces: { workspaceId: string; chats: Session[] }[] = [];
    let loose: Session[] = [];
    if (!byProject) return { byWorkspace, unknown: unknownWorkspaces, loose };
    for (const group of groups) {
      if (group.key === NO_PROJECT_GROUP_KEY) loose = group.chats;
      else if (known.has(group.key)) byWorkspace.set(group.key, group.chats);
      else unknownWorkspaces.push({ workspaceId: group.key, chats: group.chats });
    }
    return { byWorkspace, unknown: unknownWorkspaces, loose };
  }, [byProject, groups, workspaces]);
  const [treeDialog, setTreeDialog] = useState<TreeDialog | null>(null);
  const treeActions = useMemo<ProjectTreeActions>(() => ({
    arrange: onArrangeProjects,
    setCollapsed: onSetProjectCollapsed,
    createGroup: onCreateProjectGroup,
    renameGroup: onRenameProjectGroup,
    deleteGroup: onDeleteProjectGroup,
    newChatIn: onNewChatInProject,
    archiveWorkspace: onArchiveProject,
    archiveRepository: onArchiveRepository,
  }), [onArrangeProjects, onSetProjectCollapsed, onCreateProjectGroup, onRenameProjectGroup, onDeleteProjectGroup, onNewChatInProject, onArchiveProject, onArchiveRepository]);

  const [dragging, setDragging] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<DropAt | null>(null);
  const dragTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(dragTimer.current), []);
  const endDrag = useCallback(() => {
    clearTimeout(dragTimer.current);
    setDragging(null);
    setDropAt(null);
  }, []);

  /** The ids a section lists, in order. */
  const sectionIds = (section: string): string[] =>
    section === PINNED_SECTION
      ? pinnedRows.map(chat => chat.id)
      : groups.find(group => group.key === section)?.chats.map(chat => chat.id) ?? [];
  /** The group a chat belongs to when it is not pinned. */
  const homeOf = (chatId: string): string | undefined => {
    const chat = chatsById.get(chatId);
    return chat ? chatGroupKey(chat, view.groupBy, liveAgents) : undefined;
  };
  const sectionOf = (chatId: string): string | undefined => pinnedChatIds.includes(chatId) ? PINNED_SECTION : homeOf(chatId);

  /** Put `chatId` at `to` in `section`: its final place when it is already
   *  there, else the place it is inserted at. Sends nothing when it is
   *  already there. Moving within a group turns the Manual sort on, starting
   *  from the order on screen; a pinned chat placed in its group is unpinned
   *  there in the same call. */
  const place = (chatId: string, section: string, to: number) => {
    if (!onArrangeChats) return;
    const ids = sectionIds(section);
    const from = ids.indexOf(chatId);
    if (from === to) return;
    const next = from >= 0 ? moveWithin(ids, chatId, to) : [...ids.slice(0, to), chatId, ...ids.slice(to)];
    if (section === PINNED_SECTION) {
      // Pins of chats this list cannot show (archived ones) keep their pin, after.
      const shown = new Set(next);
      onArrangeChats({ pinned: [...next, ...pinnedChatIds.filter(id => !shown.has(id))] });
      return;
    }
    if (view.sortBy !== "manual") {
      // Not `changeView`: the grouping is the same, so folds and caps stay.
      const manual: ChatView = { ...view, sortBy: "manual" };
      setView(manual);
      writeChatView(manual);
    }
    onArrangeChats(pinnedChatIds.includes(chatId)
      ? { pinned: pinnedChatIds.filter(id => id !== chatId), order: next }
      : { order: next });
  };

  /** Where a drag over row `index` of `section` would land, or null when the
   *  chat cannot go there. A chat moves within its own group, or into Pinned. */
  const dropSlot = (section: string, index: number, after: boolean): DropAt | null | undefined => {
    if (!dragging) return undefined;
    if (section !== PINNED_SECTION && homeOf(dragging) !== section) return undefined;
    const slot = index + (after ? 1 : 0);
    const from = sectionIds(section).indexOf(dragging);
    // Either side of the row itself leaves it where it is.
    return from >= 0 && (slot === from || slot === from + 1) ? null : { section, slot };
  };
  const overRow = (section: string, index: number) => (event: React.DragEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const next = dropSlot(section, index, event.clientY > rect.top + rect.height / 2);
    if (next === undefined) {
      setDropAt(null);
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDropAt(current => current?.section === next?.section && current?.slot === next?.slot ? current : next);
  };
  const dropHere = (event: React.DragEvent<HTMLElement>) => {
    event.preventDefault();
    const chatId = dragging;
    const at = dropAt;
    endDrag();
    if (!chatId || !at) return;
    const from = sectionIds(at.section).indexOf(chatId);
    place(chatId, at.section, from >= 0 && at.slot > from ? at.slot - 1 : at.slot);
  };

  const arrangement = useLatest({
    togglePin: (chatId: string) => {
      onArrangeChats?.({ pinned: pinnedChatIds.includes(chatId) ? pinnedChatIds.filter(id => id !== chatId) : [...pinnedChatIds, chatId] });
    },
    moveToTop: (chatId: string) => {
      const section = sectionOf(chatId);
      if (movable && section) place(chatId, section, 0);
    },
    moveBy: (chatId: string, delta: -1 | 1) => {
      const section = sectionOf(chatId);
      if (!movable || !section) return;
      const ids = sectionIds(section);
      const from = ids.indexOf(chatId);
      const to = from + delta;
      if (from < 0 || to < 0 || to >= ids.length) return;
      place(chatId, section, to);
    },
    dragStart: (chatId: string) => {
      if (!movable) return;
      // After the browser has its drag image: changing the list inside
      // dragstart can cancel the drag before it begins.
      clearTimeout(dragTimer.current);
      dragTimer.current = setTimeout(() => setDragging(chatId), 0);
    },
    dragEnd: endDrag,
  });
  const rowActions = useMemo<ChatRowActions>(() => ({
    open: id => rowHandlers.current.onOpenSession(id),
    prefetch: canPrefetch ? id => rowHandlers.current.onPrefetchSession?.(id) : undefined,
    archive: canArchive ? chat => rowHandlers.current.onArchiveChat?.(chat) : undefined,
    markRead: canMarkRead ? id => rowHandlers.current.onMarkChatRead?.(id) : undefined,
    markUnread: canMarkUnread ? id => rowHandlers.current.onMarkChatUnread?.(id) : undefined,
    mention: canMention ? chat => rowHandlers.current.onMentionChat?.(chat) : undefined,
    fork: canFork ? chat => rowHandlers.current.onForkChat?.(chat) : undefined,
    saveAsWorkflow: canSaveAsWorkflow ? chat => rowHandlers.current.onSaveChatAsWorkflow?.(chat) : undefined,
    learnFrom: canLearn ? chat => rowHandlers.current.onLearnFromChat?.(chat) : undefined,
    pickForBench: canBenchmark ? id => setBenchPicks(picks => toggleKey(picks ?? new Set(), id)) : undefined,
    openTrail: canOpenTrail ? id => rowHandlers.current.onOpenTrail?.(id) : undefined,
    leaveTrail: canGroupByTrail ? id => {
      const trail = rowHandlers.current.trailBySession.get(id);
      if (trail) rowHandlers.current.trailGrouping?.onTakeOff(trail.id, id);
    } : undefined,
    joinTrail: canGroupByTrail ? chat => rowHandlers.current.trailGrouping?.onAddTo(chat) : undefined,
    togglePin: canArrange ? id => arrangement.current.togglePin(id) : undefined,
    moveToTop: canArrange ? id => arrangement.current.moveToTop(id) : undefined,
    moveBy: canArrange ? (id, delta) => arrangement.current.moveBy(id, delta) : undefined,
    dragStart: canArrange ? id => arrangement.current.dragStart(id) : undefined,
    dragEnd: canArrange ? () => arrangement.current.dragEnd() : undefined,
  }), [rowHandlers, arrangement, canPrefetch, canArchive, canMarkRead, canMarkUnread, canMention, canFork, canSaveAsWorkflow, canLearn, canBenchmark, canOpenTrail, canArrange, canGroupByTrail]);
  const waitingAgents = useMemo(() => new Set((sessions ?? []).filter(item => item.parentSessionId && item.status === "waiting").map(item => item.id)), [sessions]);
  // Every chat with a turn or a worker in flight, whatever the filters say.
  // The clocks carry from pass to pass, so a run whose start the live buffer
  // has since dropped keeps the time it had rather than starting over.
  // `seen` is a cache of the moment this view first saw each run, so it has to
  // be read and written where the rows are built, against the clock right then.
  // A render React discards only records a start time that is kept anyway.
  const runningSeen = useRef<ReadonlyMap<string, number>>(new Map());
  /* oxlint-disable react/refs, react/purity -- first-seen start times, a cache that never decides what renders */
  const running = useMemo(() => {
    const rows = runningChats({ chats, liveAgents, sessions, sending: sendingChatIds, events: liveEvents, seen: runningSeen.current, now: Date.now() });
    runningSeen.current = rememberRunning(rows);
    return rows;
  }, [chats, liveAgents, sessions, sendingChatIds, liveEvents]);
  /* oxlint-enable react/refs, react/purity */
  const showRunning = (running.length > 0 || activeReviews.length > 0) && !searching;

  /** One chat in a section: its row, its imported subagents, and the drop
   *  line a drag over it would land on. */
  const renderChat = (chat: Session, section: string, index: number, count: number, indented: boolean, tree?: { level: number; parent: string }) => {
    // `forkParentSessionId`, not `parentSessionId`: the latter
    // names a delegated worker, and workers never reach this list.
    const forkedFrom = chat.forkParentSessionId;
    const source = forkedFrom ? chatsById.get(forkedFrom) : undefined;
    const kids = subagents?.get(chat.id);
    const lineBefore = dropAt?.section === section && dropAt.slot === index;
    const lineAfter = dropAt?.section === section && index === count - 1 && dropAt.slot === count;
    return (
      <div
        key={chat.id}
        className="relative flex flex-col gap-0.5"
        data-chat-row={chat.id}
        data-thread-item=""
        onDragOver={dragging ? overRow(section, index) : undefined}
        onDrop={dragging ? dropHere : undefined}
      >
        {(lineBefore || lineAfter) && (
          <span aria-hidden="true" data-drop-line={lineBefore ? "before" : "after"} className={cn("pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-foreground/70", lineBefore ? "-top-px" : "-bottom-px")} />
        )}
        <ChatRow
          chat={chat}
          active={chat.id === activeSessionId}
          indented={indented}
          time={chatListTime(chatTimestamp(chat), now)}
          actions={rowActions}
          forkedFrom={forkedFrom ?? undefined}
          forkLabel={forkedFrom ? source?.label ?? "session" : undefined}
          liveAgents={liveAgents?.get(chat.id)?.length}
          agentsWaiting={liveAgents?.get(chat.id)?.filter(id => waitingAgents.has(id)).length}
          unread={unread?.[chat.id]}
          draft={draftIds?.has(chat.id)}
          pullRequests={pullRequests?.[chat.id]}
          trail={trailBySession.get(chat.id)}
          listedByTrail={byTrail}
          pinned={section === PINNED_SECTION}
          movable={movable}
          first={index === 0}
          treeLevel={tree?.level}
          treeParent={tree?.parent}
          picked={benchPicks?.has(chat.id)}
        />
        {kids && kids.length > 0 && <SubagentList
          chatName={chatName(chat)}
          rows={kids}
          open={openSubagents.has(chat.id)}
          indented={indented}
          activeSessionId={activeSessionId}
          now={now}
          onToggle={() => toggleSubagents(chat.id)}
          onOpenSession={onOpenSession}
        />}
      </div>
    );
  };
  /** A workspace's chats in the project tree, capped like any group. */
  const renderTreeChats = (section: string, sectionChats: readonly Session[], level: number, parent: string) => {
    const overCap = sectionChats.length > GROUP_ROW_CAP;
    const capped = overCap && !shownInFull.has(section);
    const rows = capped ? sectionChats.slice(0, GROUP_ROW_CAP) : sectionChats;
    return (
      <>
        {rows.map((chat, index) => renderChat(chat, section, index, rows.length, false, { level, parent }))}
        {overCap && (
          <RowButton size="sm" tone="muted" aria-expanded={!capped} onClick={() => toggleShownInFull(section)}>
            <span className="pl-0.5">{capped ? `Show ${sectionChats.length - GROUP_ROW_CAP} more` : "Show less"}</span>
          </RowButton>
        )}
      </>
    );
  };
  // While a chat is dragged and nothing is pinned, Pinned shows as a place
  // to drop it.
  const showPinZone = !!dragging && pinnedRows.length === 0;

  // Collapsing takes the rail off the screen entirely; the panel controls move
  // to the canvas' chrome row, which is the only way back in besides ⌘B. The
  // drawer below `sm` is a second, independent axis, so an open drawer still
  // shows the whole rail even while the desktop side is put away.
  const hidden = collapsed && !mobileOpen;
  const animateWidth = !resizing;
  const scrimTransition = useMotionTransition(MOTION_DURATION.overlay);

  return (
    <>
      {/* Below sm the rail is an off-canvas drawer, so narrow windows keep
          their navigation instead of losing it entirely. */}
      {/* The drawer itself keeps its Tailwind `transition-transform` slide — it
          stays mounted, so CSS can carry it both ways. The scrim is the half
          that unmounts, which is why it needs AnimatePresence to fade out at
          all instead of blinking away. */}
      <AnimatePresence>
        {mobileOpen && (
          <motion.button
            type="button"
            className="fixed inset-0 z-30 bg-scrim sm:hidden"
            onClick={onCloseMobile}
            aria-label="Close navigation"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={scrimTransition}
          />
        )}
      </AnimatePresence>
      <aside
        // `inert` is what makes "hidden" true rather than merely invisible:
        // nothing inside can be clicked, focused, or read out while the rail is
        // mid-wipe or fully away. React 18 has no typing for it, so it is
        // spread in as the plain attribute it is.
        {...(hidden ? { inert: "" } : {})}
        aria-hidden={hidden || undefined}
        data-slot="sidebar"
        className={cn(
          "z-40 flex shrink-0 flex-col font-sans antialiased",
          "fixed inset-y-0 left-0 w-[min(84vw,20rem)] transition-transform duration-300 ease-out-bridge",
          mobileOpen ? "visible translate-x-0" : "invisible -translate-x-full",
          "sm:visible sm:relative sm:z-20 sm:w-(--sidebar-w) sm:translate-none",
          "u-vibrancy-sidebar bg-sidebar",
          // Hidden means hidden: no rail, no icons, not even the seam.
          hidden ? "overflow-hidden" : "border-r border-sidebar-border picture:border-transparent",
          animateWidth ? "sm:transition-[width] sm:duration-300 sm:ease-out-bridge" : "sm:transition-none",
        )}
        style={{
          "--sidebar-w": `${collapsed ? 0 : width}px`,
          "--sidebar-panel-w": `${width}px`,
        } as React.CSSProperties}
      >
      {/* The panel keeps its open width while the aside animates to zero, so the
          rail wipes off the edge instead of reflowing every row on the way out. */}
      {/* The contents fade as the width goes, so the outgoing header does not
          sit beside the chrome row's incoming panel button for the whole wipe. */}
      <div data-slot="sidebar-inner" className={cn(
        "flex w-full min-h-0 flex-1 flex-col sm:w-(--sidebar-panel-w) sm:transition-opacity sm:duration-200",
        hidden && "sm:opacity-0",
      )}>
      {showWindowNav && (
        <div className="flex h-11 shrink-0 items-center gap-0.5 u-traffic-inset pl-22 pr-3 traffic:h-13" data-tauri-drag-region="deep">
          <WindowNavButtons
            spread
            // In the drawer this is the one visible way to put the rail
            // away, so it closes the drawer rather than flipping the desktop
            // collapse, which shows nothing below sm.
            collapsed={hidden}
            onToggleCollapsed={mobileOpen && onCloseMobile ? onCloseMobile : toggleCollapsed}
            canBack={canBack}
            canForward={canForward}
            onBack={onBack ?? (() => {})}
            onForward={onForward ?? (() => {})}
          />
        </div>
      )}
      <div className={cn("flex min-h-0 flex-1 flex-col overflow-hidden px-3 pb-3", showWindowNav ? "pt-1" : "pt-3")}>
        {/* New Chat leads the row; Search expands into the wide slot only
            while filtering, with a compact compose button beside the field. */}
        <div
          className="mb-3 flex shrink-0 items-center gap-1.5"
          onBlur={event => {
            // Focusing compose is part of its click. Keep it in place until
            // the click completes; only dismiss on focus leaving the row.
            if (!query.trim() && !event.currentTarget.contains(event.relatedTarget)) closeSearch();
          }}
        >
          {searchOpen && (
            <InputGroup className="flex-1">
              <InputGroupAddon>
                <Search strokeWidth={1.6} aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                ref={searchFieldRef}
                type="text"
                value={query}
                autoFocus
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={searchHits.length > 0}
                aria-controls={searchHits.length ? CHAT_SEARCH_LIST_ID : undefined}
                aria-activedescendant={selectedIndex >= 0 ? chatSearchOptionId(selectedIndex) : undefined}
                onChange={event => changeQuery(event.target.value)}
                onKeyDown={event => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "Escape") closeSearch();
                  if ((event.key === "ArrowDown" || event.key === "ArrowUp") && searchHits.length) {
                    event.preventDefault();
                    moveSelection(event.key === "ArrowDown" ? 1 : -1);
                  }
                  if (event.key === "Enter") {
                    event.preventDefault();
                    onSearchEnter();
                  }
                }}
                placeholder="Search chats and what was said…"
                aria-label="Filter chats and projects"
              />
            </InputGroup>
          )}
          <Tip label="New Chat" shortcut={chordLabel("new-chat")}>
            <Button
              variant="outline"
              size={searchOpen ? "icon" : "default"}
              onClick={() => { closeSearch(); onOpenNewChat(); }}
              disabled={newChatBusy}
              aria-label="New Chat"
              className={cn(!searchOpen && "min-w-0 flex-1 justify-start")}
            >
              <SquarePen strokeWidth={1.6} aria-hidden="true" />
              {!searchOpen && <><span className="min-w-0 flex-1 truncate text-left">New Chat</span><span aria-hidden="true" className="text-caption font-normal text-muted-foreground">{chordLabel("new-chat")}</span></>}
            </Button>
          </Tip>
          {!searchOpen && onOpenIncognitoChat && (
            <Button
              variant={incognitoDraftOpen ? "secondary" : "outline"}
              size="icon"
              onClick={onOpenIncognitoChat}
              disabled={newChatBusy}
              aria-label="New incognito chat"
              aria-pressed={incognitoDraftOpen}
              tooltip={incognitoDraftOpen ? "Leave incognito" : "New incognito chat"}
            >
              <HatGlasses strokeWidth={1.6} aria-hidden="true" />
            </Button>
          )}
          {!searchOpen && (
            <Button variant="outline" size="icon" onClick={openSearch} aria-label="Search" tooltip="Search">
              <Search strokeWidth={1.6} aria-hidden="true" />
            </Button>
          )}
        </div>

        {/* One row for every app, then the few the person pinned. Everything
            else lives in the launcher, so a new app costs the sidebar nothing. */}
        <nav aria-label="Main navigation" className="mb-4 shrink-0 space-y-0.5">
          <ActionRow icon={APPS_GLYPH} look={appChrome ? "app" : "chat"} label="Apps" chord="open-launcher" onClick={onOpenApps} badge={appsBadge} />
          {/* While something runs, the Active group below carries the way into
              Mission Control, so its pin would only repeat it. */}
          {pinnedApps.filter(pin => !(pin.app.key === "mission-control" && showRunning)).map(pin => {
            const { app } = pin;
            const row = <ActionRow icon={app.icon} look={appChrome ? "app" : "chat"} label={app.name} onClick={() => onOpenApp(app.key)} active={activeApp === app.key} badge={pin.badge} unpinnable={Boolean(onUnpinApp)} />;
            if (!onUnpinApp) return <div key={app.key}>{row}</div>;
            // Unpin sits beside the row, never inside it: a <button> inside a
            // <button> is invalid HTML. It shows on hover and keyboard focus.
            return (
              <div key={app.key} className={cn("group/pin relative transition-colors hover:bg-accent", appChrome ? "rounded-app" : "rounded-lg")}>
                {row}
                <span className="absolute right-1 top-1 flex opacity-0 transition-opacity has-focus-visible:opacity-100 group-hover/pin:opacity-100">
                  <Button
                    variant="ghost"
                    size="icon-compact"
                    onClick={() => onUnpinApp(app.key)}
                    tooltip={`Unpin ${app.name}`}
                    aria-label={`Unpin ${app.name}`}
                  >
                    <PinOff strokeWidth={1.7} aria-hidden="true" />
                  </Button>
                </span>
              </div>
            );
          })}
        </nav>

        {/* Above Projects and out of their scroll, so what is running stays in
            view. A search has the rail to itself. */}
        {showRunning && (
          <SidebarRunning
            rows={running}
            reviews={activeReviews}
            activeSessionId={activeSessionId}
            onOpenSession={onOpenSession}
            onOpenReview={onOpenReview}
            trailBySession={trailBySession}
            onOpenTrail={onOpenTrail}
            onOpenMissionControl={() => onOpenApp("mission-control")}
            missionControlActive={activeApp === "mission-control"}
          />
        )}

        <div
          ref={listRef}
          className="-mr-2 min-h-0 flex-1 overflow-y-auto pr-2"
          onDragLeave={dragging ? event => {
            // Off the list entirely (into Mission Control, say): no line.
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropAt(null);
          } : undefined}
        >
          {searchOpen && query.trim().length >= CHAT_SEARCH_MIN_CHARS && (
            <ChatSearchResults
              query={query.trim()}
              result={chatSearch.result}
              loading={chatSearch.loading}
              deepRunning={chatSearch.deepRunning}
              error={chatSearch.error}
              notice={unavailable}
              activeSessionId={activeSessionId}
              selectedIndex={selectedIndex}
              titleMatches={visible.length > 0}
              now={now}
              onOpen={openHit}
              onSearchDeeper={searchDeeper}
              onRetry={chatSearch.retry}
            />
          )}
          {/* Nothing pinned yet: while a chat is dragged, a place to pin it
              floats over the top of the list. It takes no room, so the rows
              under the pointer never jump when the drag starts. */}
          {showPinZone && (
            <div
              data-pin-zone=""
              onDragOver={overRow(PINNED_SECTION, 0)}
              onDrop={dropHere}
              className={cn(
                "sticky top-0 z-20 -mb-7 flex h-7 items-center justify-center gap-1.5 rounded-md border border-dashed bg-popover text-caption text-muted-foreground shadow-float transition-colors",
                dropAt?.section === PINNED_SECTION ? "border-foreground/50 text-foreground" : "border-border",
              )}
            >
              <Pin size={11} strokeWidth={1.7} aria-hidden="true" />
              Drop here to pin
            </div>
          )}
          {newChatDraft && !searching && <SidebarNewChatDraft {...newChatDraft} />}
          {pinnedRows.length > 0 && (
            <section aria-label="Pinned chats" className="mb-2 flex flex-col gap-0.5" data-sidebar-pinned="">
              <SectionLabel icon={Pinned}>Pinned</SectionLabel>
              {pinnedRows.map((chat, index) => {
                const row = renderChat(chat, PINNED_SECTION, index, pinnedRows.length, false);
                // A pin takes the chat out of the trail list, not its question.
                const question = byTrail ? trailGrouping?.suggestions.find(asked => asked.sessionId === chat.id) : undefined;
                return question ? (
                  <div key={chat.id} className="flex flex-col">
                    {row}
                    <TrailQuestion text={questionText(question, chatTitle)} onAnswer={accept => boardActions.answer(chat.id, accept)} />
                  </div>
                ) : row;
              })}
            </section>
          )}
          <SectionLabel icon={byTrail ? APP_GLYPHS.trails : Folder} action={
            <span className="flex items-center gap-0.5">
              <SidebarFilterMenu view={view} agents={agents} allowProjectGrouping allowTrailGrouping={canGroupByTrail} onChange={changeView} />
              {byProject && onCreateProjectGroup && (
                <RailIconButton label="New group" onClick={() => setTreeDialog({ kind: "create", parentId: null })}>
                  <FolderTree size={13} strokeWidth={1.5} aria-hidden="true" />
                </RailIconButton>
              )}
              <RailIconButton label="New folder" onClick={onOpenProjects}>
                <FolderPlus size={13} strokeWidth={1.5} aria-hidden="true" />
              </RailIconButton>
            </span>
          }>
            {byTrail ? "Trails" : "Projects"}
          </SectionLabel>
          {trailGrouping?.offer && !byTrail && !filtering && (
            <TrailGroupingHint
              chats={trailGrouping.offer.chats}
              trails={trailGrouping.offer.trails}
              onAccept={() => { trailGrouping.onOfferDone(); changeView({ ...view, groupBy: "trail" }); }}
              onDismiss={trailGrouping.onOfferDone}
            />
          )}

          {byProject ? (
            <SidebarProjectTree
              tree={projectTree}
              chatsByWorkspace={treeChats.byWorkspace}
              loose={treeChats.loose}
              unknown={treeChats.unknown}
              filtering={filtering}
              needle={needle}
              selection={treeSelection}
              movable={!filtering}
              actions={treeActions}
              openDialog={setTreeDialog}
              renderChats={renderTreeChats}
            />
          ) : byTrail ? (
            <SidebarTrailBoard sections={board} filtering={filtering} activeSessionId={activeSessionId} chatTitle={chatTitle} actions={boardActions} renderChat={renderChat} />
          ) : groups.map(group => {
            // Capped while searching too: a one-letter query matches nearly
            // every chat, and mounting all of them froze the field.
            const overCap = group.chats.length > GROUP_ROW_CAP;
            const capped = overCap && !shownInFull.has(group.key);
            // Folding needs a header to unfold from.
            const folded = !!group.label && foldedGroups.has(group.key);
            const rows = folded ? [] : capped ? group.chats.slice(0, GROUP_ROW_CAP) : group.chats;
            return (
              <div key={group.key} className="mb-2 flex flex-col gap-0.5">
                {group.label && (
                  <GroupLabel
                    label={group.label}
                    count={group.chats.length}
                    folded={folded}
                    active={group.chats.some(chat => chat.id === activeSessionId)}
                    onToggle={() => toggleFold(group.key)}
                  />
                )}
                {rows.map((chat, index) => renderChat(chat, group.key, index, rows.length, !!group.label))}
                {overCap && !folded && (
                  <RowButton size="sm" tone="muted" aria-expanded={!capped} onClick={() => toggleShownInFull(group.key)}>
                    <span className={group.label ? "pl-5.5" : "pl-0.5"}>
                      {capped ? `Show ${group.chats.length - GROUP_ROW_CAP} more` : "Show less"}
                    </span>
                  </RowButton>
                )}
              </div>
            );
          })}
          {/* From two characters the content search runs too, and its
              section owns the one empty state for both. */}
          {!visible.length && !(searchOpen && needle.length >= CHAT_SEARCH_MIN_CHARS) && (
            <p className="px-2 py-1 text-caption leading-relaxed text-muted-foreground/70">
              {chats.length ? "No chat matches this filter." : "No chats yet. New Chat opens in the repo you were last in."}
            </p>
          )}
        </div>

        {benchPicks && <div role="group" aria-label="Chats for a benchmark" className="mt-1 flex shrink-0 items-center gap-1.5 border-t border-sidebar-border pt-2 pb-1 pl-2">
          <span role="status" className="min-w-0 flex-1 truncate text-meta text-muted-foreground tabular-nums">{benchPicks.size} picked</span>
          <Button variant="ghost" size="compact" onClick={() => setBenchPicks(null)}>Cancel</Button>
          <Button size="compact" disabled={benchPicks.size === 0} onClick={() => { onBenchmarkChats?.([...benchPicks]); setBenchPicks(null); }}>Benchmark</Button>
        </div>}
        {/* A rail pinned to the bottom: another machine while the window
            works on one, then who is using Bridge and the usage dot. */}
        <div className="mt-1 shrink-0 border-t border-sidebar-border pt-1.5">
          <MachineMenu awayOnly />
          <div className="flex items-center gap-0.5">
            <SidebarAccount
              localName={accountName}
              account={account}
              settingsActive={settingsActive}
              onOpenSettings={onOpenSettings}
              onOpenAccount={onOpenAccount}
              onSignOut={onSignOut}
            />
            {updateVersion && onShowUpdate && (
              <Button variant="ghost" size="icon-compact" tooltip={`Bridge ${updateVersion} is ready`} aria-label={`Update to Bridge ${updateVersion}`} onClick={onShowUpdate}>
                <Download size={14} aria-hidden="true" />
              </Button>
            )}
            {railTrailing}
          </div>
        </div>
      </div>
      </div>

      <ProjectTreeDialogs dialog={treeDialog} tree={projectTree} actions={treeActions} onClose={() => setTreeDialog(null)} onOpen={setTreeDialog} />
      {!collapsed && (
        <div
          ref={resizeHandleRef}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          tabIndex={0}
          aria-valuemin={MIN_WIDTH}
          aria-valuemax={MAX_WIDTH}
          aria-valuenow={width}
          onKeyDown={event => {
            const delta = event.key === "ArrowLeft" ? -16 : event.key === "ArrowRight" ? 16 : 0;
            if (!delta && event.key !== "Home" && event.key !== "End") return;
            event.preventDefault();
            setWidth(current => event.key === "Home" ? MIN_WIDTH : event.key === "End" ? MAX_WIDTH : Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, current + delta)));
          }}
          onPointerDown={startResize}
          className={cn(
            "absolute inset-y-0 -right-3 z-30 hidden w-3 cursor-col-resize touch-none select-none sm:block",
            "after:absolute after:inset-y-4 after:left-0 after:w-px after:transition-colors",
            resizing ? "after:bg-ring/60" : "after:bg-transparent hover:after:bg-border",
          )}
        />
      )}
      </aside>
    </>
  );
}
