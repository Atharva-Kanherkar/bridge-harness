import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Archive, ArrowUpToLine, AtSign, Bot, Check, CheckCheck, ChevronRight, CircleDot, Copy, EyeOff, Folder, FolderPlus, FolderTree, GitFork, MoreHorizontal, Search, Settings2, SquarePen, type LucideIcon } from "lucide-react";
import { Pin, PinOff, Pinned } from "./pinIcons";
import { WindowNavButtons } from "./WindowNavButtons";
import { APP_GLYPHS, APPS_GLYPH, type AppKey, type BadgeText, type LaunchEntry } from "../apps/registry";
import { HarnessMark } from "./harnessMarks";
import { FittedTitle } from "./FittedTitle";
import type { AgentEvent, AttentionKind, Project, Session, SessionStatus, Workspace } from "../types";
import type { ArrangeChatsParams, ArrangeProjectsParams, ChatSearchHit, CreateProjectGroupParams, ProjectItem, ProjectLayout, ReviewJob, SearchChatsResult, SessionPullRequest, TrailSummary } from "../protocol/generated/protocol";
import { EMPTY_PROJECT_LAYOUT } from "../projectLayoutRules";
import { buildProjectTree, placeNames } from "../projectTree";
import { ProjectTreeDialogs, SidebarProjectTree, type ProjectTreeActions, type TreeDialog } from "./SidebarProjectTree";
import { NO_SIDEBAR_SELECTION, treeSelectionFrom, type SidebarSelection } from "./sidebarSelection";

export type { SidebarSelection };
import { SidebarTrailButton } from "./trails/SidebarTrailButton";
import { trailsBySession } from "../trails";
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
import { Tip } from "@/components/ui/tooltip";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { SidebarFilterMenu } from "./SidebarFilterMenu";
import { CHAT_SEARCH_LIST_ID, ChatSearchResults, chatSearchOptionId } from "./ChatSearchResults";
import { CHAT_SEARCH_MIN_CHARS, useChatSearch, type ChatSearchRequest, type ChatSearchSnapshot, type OpenSearchHit } from "../chatSearch";
import { SIDEBAR_CHAT_DRAG } from "./missionControl/drag";
import { SidebarRunning } from "./SidebarRunning";
import { backgroundLabel, rememberRunning, runningChats } from "../sidebarRunning";
import {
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

export function rowStatus(status: SessionStatus, liveAgents = 0, unread?: AttentionKind, interrupted = false, backgroundTasks = 0): { label: string; dot: string } | null {
  const bucket = statusBucket(status);
  if (bucket === "waiting" || unread === "needsYou") return { label: "needs you", dot: "bg-warning" };
  if (bucket === "active") return { label: "working", dot: "bg-success" };
  if (bucket === "failed") return { label: "failed", dot: "bg-destructive" };
  if (interrupted) return { label: "cut off", dot: "bg-warning" };
  if (liveAgents > 0) return { label: `${liveAgents} ${liveAgents === 1 ? "agent" : "agents"} working`, dot: "bg-info" };
  if (backgroundTasks > 0) return { label: backgroundLabel(backgroundTasks), dot: "bg-info" };
  return null;
}

export const PREFETCH_INTENT_MS = 90;

function usePrefetchIntent(onPrefetch?: () => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useLatest(onPrefetch);
  useEffect(() => () => clearTimeout(timer.current), []);
  return useMemo(() => ({
    start: () => {
      clearTimeout(timer.current);
      timer.current = setTimeout(() => latest.current?.(), PREFETCH_INTENT_MS);
    },
    cancel: () => clearTimeout(timer.current),
    now: () => { clearTimeout(timer.current); latest.current?.(); },
  }), [latest]);
}

type ChatRowActions = {
  open: (chatId: string) => void;
  prefetch?: (chatId: string) => void;
  archive?: (chat: Session) => void;
  markRead?: (chatId: string) => void;
  markUnread?: (chatId: string) => void;
  mention?: (chat: Session) => void;
  fork?: (chat: Session) => void;
  saveAsWorkflow?: (chat: Session) => void;
  openTrail?: (trailId: string) => void;
  togglePin?: (chatId: string) => void;
  moveToTop?: (chatId: string) => void;
  moveBy?: (chatId: string, delta: -1 | 1) => void;
  dragStart?: (chatId: string) => void;
  dragEnd?: () => void;
};

const DRAG_TO_MISSION_CONTROL = "Drag into Mission Control to keep this chat in the grid";
const DRAG_TO_ARRANGE = "Drag to reorder or pin, or into Mission Control to keep this chat in the grid. Option+Up and Option+Down move it";

const ChatRow = memo(function ChatRow({
  chat,
  active,
  indented,
  time,
  actions,
  forkedFrom,
  forkLabel,
  liveAgents,
  unread,
  pullRequests,
  trail,
  pinned = false,
  movable = false,
  first = false,
  treeLevel,
  treeParent,
}: {
  chat: Session;
  active: boolean;
  indented: boolean;
  time: string | null;
  actions: ChatRowActions;
  forkedFrom?: string;
  forkLabel?: string;
  liveAgents?: number;
  unread?: AttentionKind;
  pullRequests?: SessionPullRequest[];
  trail?: TrailSummary;
  pinned?: boolean;
  movable?: boolean;
  first?: boolean;
  treeLevel?: number;
  treeParent?: string;
}) {
  const forkable = chat.kind !== "worker" && !chat.incognito;
  const onClick = () => actions.open(chat.id);
  const onPrefetch = actions.prefetch && (() => actions.prefetch?.(chat.id));
  const onArchive = actions.archive && (() => actions.archive?.(chat));
  const onMention = actions.mention && !chat.incognito ? () => actions.mention?.(chat) : undefined;
  const onFork = actions.fork && forkable ? () => actions.fork?.(chat) : undefined;
  const onSaveAsWorkflow = actions.saveAsWorkflow && forkable ? () => actions.saveAsWorkflow?.(chat) : undefined;
  const onJumpToParent = forkedFrom ? () => actions.open(forkedFrom) : undefined;
  const onMarkRead = actions.markRead && (() => actions.markRead?.(chat.id));
  const onMarkUnread = actions.markUnread && (() => actions.markUnread?.(chat.id));
  const onOpenTrail = actions.openTrail;
  const onTogglePin = actions.togglePin && (() => actions.togglePin?.(chat.id));
  const onMoveToTop = actions.moveToTop && movable && !first ? () => actions.moveToTop?.(chat.id) : undefined;
  const name = chatName(chat);
  const full = chat.titleLadder?.at(-1) ?? name;
  const interrupted = isInterrupted(chat);
  const detail = `${full} — ${harnessLabel(chat.harness)}${chat.model ? ` · ${chat.model}` : ""}${interrupted ? `. ${INTERRUPTED_EXPLANATION}` : ""}`;
  const status = rowStatus(chat.status, liveAgents, unread, interrupted, chat.backgroundTasks ?? 0);
  const pr = sidebarPrChip(pullRequests);
  const intent = usePrefetchIntent(active ? undefined : onPrefetch);
  return (
    <span className={cn(
      "group/row relative flex items-center rounded-md transition-colors",
      active ? "bg-selection text-selection-foreground" : "hover:bg-accent",
    )}>
    <Tip label={detail} side="right"><RowButton
      size="bare"
      tone="plain"
      role={treeLevel ? "treeitem" : undefined}
      aria-level={treeLevel}
      data-tree-key={treeLevel ? `chat:${chat.id}` : undefined}
      data-tree-parent={treeLevel ? treeParent : undefined}
      draggable
      onDragStart={event => {
        event.dataTransfer.setData(SIDEBAR_CHAT_DRAG, chat.id);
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
      onPointerEnter={intent.start}
      onPointerLeave={intent.cancel}
      onFocus={intent.now}
      aria-description={movable ? DRAG_TO_ARRANGE : DRAG_TO_MISSION_CONTROL}
      aria-keyshortcuts={movable && actions.moveBy ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
      aria-current={active ? "page" : undefined}
      className="h-11 flex-1"
    >
      <span className={cn("flex min-w-0 flex-1 flex-col justify-center gap-0.5", indented ? "pl-7" : "pl-2")}>
        {unread && <span className="sr-only">Unread: </span>}
        <span className="flex min-w-0 items-center gap-1.5">
          {unread && <span className="size-1.5 shrink-0 rounded-full bg-foreground" aria-hidden="true" />}
          {chat.incognito && <><EyeOff size={11} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" data-sidebar-incognito="" /><span className="sr-only">Incognito: </span></>}
          <FittedTitle
            title={name}
            ladder={chat.title ? chat.titleLadder : undefined}
            className={cn("min-w-0 flex-1 truncate text-ui leading-4 text-foreground", (active || unread) && "font-medium")}
          />
        </span>
        <span className="flex min-w-0 items-center gap-1.5 truncate text-caption leading-3.5 text-muted-foreground">
          {status && <><span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", status.dot)} aria-hidden="true" /><span>{status.label}</span></>}
          {pr && <>
            {status && <span aria-hidden="true">·</span>}
            <Tip label={pr.title}><span data-sidebar-pr={pr.pr.number} className="flex shrink-0 items-center gap-1">
              <PullRequestGlyph pr={pr.pr} size={11} />
              <span className="sr-only">Pull request #{pr.pr.number} </span>
              <span className={pr.tone === "danger" ? SHELF_TONE.danger : undefined}>{pr.text}</span>
              {pr.more > 0 && <span className="text-faint" aria-label={`and ${pr.more} more`}>+{pr.more}</span>}
            </span></Tip>
          </>}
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
    {trail && onOpenTrail && <SidebarTrailButton trail={trail} onOpenTrail={onOpenTrail} />}
    <ChatRowMenu
      chat={chat}
      name={name}
      pinned={pinned}
      onTogglePin={onTogglePin}
      onMoveToTop={onMoveToTop}
      onMention={onMention}
      onFork={onFork}
      onSaveAsWorkflow={onSaveAsWorkflow}
      onArchive={onArchive}
      forkLabel={forkLabel}
      onJumpToParent={onJumpToParent}
      onMarkRead={unread ? onMarkRead : undefined}
      onMarkUnread={unread ? undefined : onMarkUnread}
    />
    <HarnessMark harness={chat.harness} size={13} className={cn("mr-2 shrink-0", !active && "text-muted-foreground")} />
    </span>
  );
});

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
const ROW_MENU_HEIGHT_ESTIMATE = 400;

function ChatRowMenu({
  chat,
  name,
  pinned = false,
  onTogglePin,
  onMoveToTop,
  onMention,
  onFork,
  onSaveAsWorkflow,
  onArchive,
  forkLabel,
  onJumpToParent,
  onMarkRead,
  onMarkUnread,
}: {
  chat: Session;
  name: string;
  pinned?: boolean;
  onTogglePin?: () => void;
  onMoveToTop?: () => void;
  onMention?: () => void;
  onFork?: () => void;
  onSaveAsWorkflow?: () => void;
  onArchive?: () => void;
  forkLabel?: string;
  onJumpToParent?: () => void;
  onMarkRead?: () => void;
  onMarkUnread?: () => void;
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
          variant="quiet"
          size="icon-xs"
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
        {onJumpToParent && forkLabel && (
          <MenuItem label={`Open parent: ${forkLabel}`} onClick={run(onJumpToParent)} leading={<GitFork size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />} />
        )}
        <ChatEarlyCompaction chatId={chat.id} />
        {chat.kind !== "worker" && <ChatNoticeLevel chatId={chat.id} />}
        {onArchive && (
          <>
            <MenuSeparator />
            {chat.incognito
              ? <MenuItem label="End and erase" ariaLabel={`End and erase ${name}`} onClick={run(onArchive)} leading={<EyeOff size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />} />
              : <MenuItem label="Archive" ariaLabel={`Archive ${name}`} onClick={run(onArchive)} leading={<Archive size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />} />}
          </>
        )}
      </MenuPanel>
    </>
  );
}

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

function GroupLabel({
  label,
  count,
  folded,
  active,
  onToggle,
}: {
  label: string;
  count: number;
  folded: boolean;
  active: boolean;
  onToggle: () => void;
}) {
  return (
    <div
      className={cn(
        "group flex h-7 w-full items-center gap-2 rounded-md pl-2 pr-1 text-left text-ui text-foreground/90 transition-colors",
        active ? "bg-accent font-medium text-foreground" : "hover:bg-accent/70 hover:text-foreground",
      )}
    >
      <Tip label={folded ? `Show ${label}` : `Hide ${label}`}>
      <RowButton
        size="bare"
        tone="plain"
        onClick={onToggle}
        aria-expanded={!folded}
        className="h-full flex-1"
      >
        <ChevronRight
          size={11}
          strokeWidth={2}
          aria-hidden="true"
          className={cn("shrink-0 text-muted-foreground/60 transition-transform", !folded && "rotate-90")}
        />
        <span className="min-w-0 truncate text-meta text-muted-foreground">{label}</span>
      </RowButton>
      </Tip>
      <span className="ml-auto shrink-0 text-caption tabular-nums text-muted-foreground/60">{count}</span>
    </div>
  );
}

function RailIconButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <Button variant="quiet" size="icon-xs" onClick={onClick} tooltip={label} aria-label={label}>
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
  look?: "chat" | "app";
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  badge?: { count: string; label: string };
  chord?: CommandId;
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
const PINNED_SECTION = "__pinned__";

type DropAt = { section: string; slot: number };

export type BridgeSidebarProps = {
  chats: Session[];
  liveAgents?: LiveAgents;
  sessions?: readonly Session[];
  liveEvents?: readonly AgentEvent[];
  sendingChatIds?: ReadonlySet<string>;
  subagents?: ReadonlyMap<string, readonly ImportedSubagent[]>;
  unread?: Readonly<Record<string, AttentionKind>>;
  pullRequests?: SidebarPullRequests;
  trails?: readonly TrailSummary[];
  onOpenTrail?: (trailId: string) => void;
  activeReviews?: readonly ReviewJob[];
  onOpenReview?: (job: ReviewJob) => void;
  workspaces: Workspace[];
  projects?: readonly Project[];
  projectLayout?: ProjectLayout;
  onArrangeProjects?: (params: ArrangeProjectsParams) => void;
  onSetProjectCollapsed?: (item: ProjectItem, collapsed: boolean) => void;
  onCreateProjectGroup?: (params: CreateProjectGroupParams) => Promise<string | null>;
  onRenameProjectGroup?: (id: string, name: string) => void;
  onDeleteProjectGroup?: (id: string) => void;
  selection?: SidebarSelection;
  accountName: string;
  newChatBusy?: boolean;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  onOpenNewChat: () => void;
  onOpenIncognitoChat?: () => void;
  onNewChatInProject?: (workspaceId: string) => void;
  onArchiveProject?: (workspaceId: string) => void;
  onArchiveRepository?: (projectId: string) => void;
  onOpenProjects: () => void;
  onOpenApps: () => void;
  appsBadge?: BadgeText;
  pinnedApps?: readonly { app: Pick<LaunchEntry, "key" | "name" | "icon">; badge?: BadgeText }[];
  appChrome?: boolean;
  onOpenApp: (key: AppKey) => void;
  onUnpinApp?: (key: AppKey) => void;
  railTrailing?: React.ReactNode;
  onOpenSettings: () => void;
  onOpenSession: (id: string) => void;
  onPrefetchSession?: (id: string) => void;
  searchRequest?: ChatSearchRequest;
  onOpenSearchHit?: OpenSearchHit;
  onArchiveChat?: (chat: Session) => void;
  onMarkChatRead?: (chatId: string) => void;
  onMarkChatUnread?: (chatId: string) => void;
  onMentionChat?: (chat: Session) => void;
  onForkChat?: (chat: Session) => void;
  onSaveChatAsWorkflow?: (chat: Session) => void;
  pinnedChatIds?: readonly string[];
  chatOrder?: readonly string[];
  onArrangeChats?: (params: ArrangeChatsParams) => void;
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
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
  pullRequests,
  trails,
  onOpenTrail,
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
  const [view, setView] = useState<ChatView>(readChatView);
  const [searchOpen, setSearchOpen] = useState(!!searchRequest);
  const [query, setQuery] = useState(searchRequest?.query ?? "");
  const [shownInFull, setShownInFull] = useState<Set<string>>(new Set());
  const [foldedGroups, setFoldedGroups] = useState<Set<string>>(new Set());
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
  const now = useNow(60_000);
  const resizeHandleRef = useRef<HTMLDivElement>(null);
  const widthRef = useLatest(width);

  useEffect(() => {
    if (!collapsed) localStorage.setItem(WIDTH_KEY, String(width));
  }, [width, collapsed]);

  const ownsCollapsed = collapsedProp === undefined;
  useEffect(() => {
    if (ownsCollapsed) localStorage.setItem(COLLAPSED_KEY, collapsed ? "1" : "0");
  }, [collapsed, ownsCollapsed]);

  const changeView = useCallback((next: ChatView) => {
    setView(next);
    writeChatView(next);
    setShownInFull(new Set());
    setFoldedGroups(new Set());
  }, []);

  const toggleCollapsed = useCallback(() => setCollapsed(value => !value), [setCollapsed]);

  useEffect(() => {
    if (!mobileOpen || !onCloseMobile || typeof window.matchMedia !== "function") return;
    const wide = window.matchMedia("(width >= 40rem)");
    const closeWhenWide = () => { if (wide.matches) onCloseMobile(); };
    closeWhenWide();
    wide.addEventListener("change", closeWhenWide);
    return () => wide.removeEventListener("change", closeWhenWide);
  }, [mobileOpen, onCloseMobile]);

  const [seed, setSeed] = useState<SearchChatsResult | undefined>(searchRequest?.restore?.result);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchFieldRef = useRef<HTMLInputElement>(null);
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

  const openSearch = useCallback(() => setSearchOpen(true), []);

  const chatSearch = useChatSearch(searchOpen ? query : "", seed);
  const { runDeep } = chatSearch;
  const [pendingDeep, setPendingDeep] = useState<string | null>(searchRequest?.deep && !searchRequest.restore ? searchRequest.query.trim() : null);
  useResetOnChange([searchRequest], () => {
    if (!searchRequest) return;
    setSearchOpen(true);
    setQuery(searchRequest.query);
    setUnavailable(null);
    setSeed(searchRequest.restore?.result);
    setPicked(searchRequest.restore ? { of: searchRequest.restore.result, id: searchRequest.restore.selectedId } : undefined);
    setPendingDeep(searchRequest.deep && !searchRequest.restore ? searchRequest.query.trim() : null);
  });
  useLayoutEffect(() => {
    if (searchRequest?.restore && listRef.current) listRef.current.scrollTop = searchRequest.restore.scrollTop;
  }, [searchRequest]);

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
  useEffect(() => {
    if (pendingDeep === null || !searchOpen || pendingDeep !== query.trim()) return;
    // oxlint-disable-next-line react/set-state-in-effect -- consumes the one-shot request in the pass that starts the deep search
    setPendingDeep(null);
    runDeep();
  }, [pendingDeep, searchOpen, query, runDeep]);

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
  const rowHandlers = useLatest({ onOpenSession, onPrefetchSession, onArchiveChat, onMarkChatRead, onMarkChatUnread, onMentionChat, onForkChat, onSaveChatAsWorkflow, onOpenTrail });
  const canArrange = !!onArrangeChats;
  const canPrefetch = !!onPrefetchSession, canArchive = !!onArchiveChat, canMarkRead = !!onMarkChatRead, canMarkUnread = !!onMarkChatUnread;
  const canMention = !!onMentionChat, canFork = !!onForkChat, canSaveAsWorkflow = !!onSaveChatAsWorkflow, canOpenTrail = !!onOpenTrail;
  const projectTree = useMemo(() => {
    const newest = new Map<string, number>();
    for (const chat of chats) {
      if (!chat.workspaceId) continue;
      const at = chatTimestamp(chat) ?? Number.NEGATIVE_INFINITY;
      newest.set(chat.workspaceId, Math.max(newest.get(chat.workspaceId) ?? Number.NEGATIVE_INFINITY, at));
    }
    return buildProjectTree({ layout: projectLayout, projects, workspaces, activity: id => newest.get(id) ?? Number.NEGATIVE_INFINITY });
  }, [chats, projectLayout, projects, workspaces]);
  const workspaceTitle = useMemo(() => {
    const names = placeNames(projectTree);
    return (id: string | null | undefined) => (id ? names.get(id) : undefined);
  }, [projectTree]);
  const visible = useMemo(
    () => filterChats(chats, { query, status: view.status, agent: view.agent, workspaceTitle, liveAgents }),
    [chats, query, view.status, view.agent, workspaceTitle, liveAgents],
  );
  const split = useMemo(() => splitPinned(visible, pinnedChatIds), [visible, pinnedChatIds]);
  const ranks = useMemo(() => chatRanks(chatOrder), [chatOrder]);
  const groups = useMemo(
    () => groupChats(split.rest, { groupBy: view.groupBy, sortBy: view.sortBy, workspaces, now, liveAgents, ranks }),
    [split.rest, view.groupBy, view.sortBy, workspaces, now, liveAgents, ranks],
  );
  const pinnedRows = split.pinned;
  const filtering = searching || view.status !== "all" || view.agent !== "all";
  const movable = canArrange && !filtering;
  const byProject = view.groupBy === "project";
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

  const sectionIds = (section: string): string[] =>
    section === PINNED_SECTION
      ? pinnedRows.map(chat => chat.id)
      : groups.find(group => group.key === section)?.chats.map(chat => chat.id) ?? [];
  const homeOf = (chatId: string): string | undefined => {
    const chat = chatsById.get(chatId);
    return chat ? chatGroupKey(chat, view.groupBy, liveAgents) : undefined;
  };
  const sectionOf = (chatId: string): string | undefined => pinnedChatIds.includes(chatId) ? PINNED_SECTION : homeOf(chatId);

  const place = (chatId: string, section: string, to: number) => {
    if (!onArrangeChats) return;
    const ids = sectionIds(section);
    const from = ids.indexOf(chatId);
    if (from === to) return;
    const next = from >= 0 ? moveWithin(ids, chatId, to) : [...ids.slice(0, to), chatId, ...ids.slice(to)];
    if (section === PINNED_SECTION) {
      const shown = new Set(next);
      onArrangeChats({ pinned: [...next, ...pinnedChatIds.filter(id => !shown.has(id))] });
      return;
    }
    if (view.sortBy !== "manual") {
      const manual: ChatView = { ...view, sortBy: "manual" };
      setView(manual);
      writeChatView(manual);
    }
    onArrangeChats(pinnedChatIds.includes(chatId)
      ? { pinned: pinnedChatIds.filter(id => id !== chatId), order: next }
      : { order: next });
  };

  const dropSlot = (section: string, index: number, after: boolean): DropAt | null | undefined => {
    if (!dragging) return undefined;
    if (section !== PINNED_SECTION && homeOf(dragging) !== section) return undefined;
    const slot = index + (after ? 1 : 0);
    const from = sectionIds(section).indexOf(dragging);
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
    openTrail: canOpenTrail ? id => rowHandlers.current.onOpenTrail?.(id) : undefined,
    togglePin: canArrange ? id => arrangement.current.togglePin(id) : undefined,
    moveToTop: canArrange ? id => arrangement.current.moveToTop(id) : undefined,
    moveBy: canArrange ? (id, delta) => arrangement.current.moveBy(id, delta) : undefined,
    dragStart: canArrange ? id => arrangement.current.dragStart(id) : undefined,
    dragEnd: canArrange ? () => arrangement.current.dragEnd() : undefined,
  }), [rowHandlers, arrangement, canPrefetch, canArchive, canMarkRead, canMarkUnread, canMention, canFork, canSaveAsWorkflow, canOpenTrail, canArrange]);
  const runningSeen = useRef<ReadonlyMap<string, number>>(new Map());
  /* oxlint-disable react/refs, react/purity -- first-seen start times, a cache that never decides what renders */
  const running = useMemo(() => {
    const rows = runningChats({ chats, liveAgents, sessions, sending: sendingChatIds, events: liveEvents, seen: runningSeen.current, now: Date.now() });
    runningSeen.current = rememberRunning(rows);
    return rows;
  }, [chats, liveAgents, sessions, sendingChatIds, liveEvents]);
  /* oxlint-enable react/refs, react/purity */
  const showRunning = (running.length > 0 || activeReviews.length > 0) && !searching;

  const renderChat = (chat: Session, section: string, index: number, count: number, indented: boolean, tree?: { level: number; parent: string }) => {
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
          unread={unread?.[chat.id]}
          pullRequests={pullRequests?.[chat.id]}
          trail={trailBySession.get(chat.id)}
          pinned={section === PINNED_SECTION}
          movable={movable}
          first={index === 0}
          treeLevel={tree?.level}
          treeParent={tree?.parent}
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
  const showPinZone = !!dragging && pinnedRows.length === 0;

  const hidden = collapsed && !mobileOpen;
  const animateWidth = !resizing;
  const scrimTransition = useMotionTransition(MOTION_DURATION.overlay);

  return (
    <>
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
        {...(hidden ? { inert: "" } : {})}
        aria-hidden={hidden || undefined}
        className={cn(
          "z-40 flex shrink-0 flex-col font-sans antialiased",
          "fixed inset-y-0 left-0 w-[min(84vw,20rem)] transition-transform duration-300 ease-out-bridge",
          mobileOpen ? "visible translate-x-0" : "invisible -translate-x-full",
          "sm:visible sm:relative sm:z-20 sm:w-(--sidebar-w) sm:translate-x-0",
          "u-vibrancy-sidebar bg-sidebar",
          hidden ? "overflow-hidden" : "border-r border-sidebar-border",
          animateWidth ? "sm:transition-[width] sm:duration-300 sm:ease-out-bridge" : "sm:transition-none",
        )}
        style={{
          "--sidebar-w": `${collapsed ? 0 : width}px`,
          "--sidebar-panel-w": `${width}px`,
        } as React.CSSProperties}
      >
      <div className={cn(
        "flex w-full min-h-0 flex-1 flex-col sm:w-(--sidebar-panel-w) sm:transition-opacity sm:duration-200",
        hidden && "sm:opacity-0",
      )}>
      {showWindowNav && (
        <div className="flex h-11 shrink-0 items-center gap-0.5 u-traffic-inset pl-24 pr-1.5" data-tauri-drag-region="deep">
          <WindowNavButtons
            spread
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
        <div
          className="mb-3 flex shrink-0 items-center gap-1.5"
          onBlur={event => {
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
              size={searchOpen ? "icon-sm" : "sm"}
              onClick={() => { closeSearch(); onOpenNewChat(); }}
              disabled={newChatBusy}
              aria-label="New Chat"
              className={cn(searchOpen ? "size-8 sm:size-8" : "min-w-0 flex-1 justify-start")}
            >
              <SquarePen strokeWidth={1.6} aria-hidden="true" />
              {!searchOpen && <><span className="min-w-0 flex-1 truncate text-left">New Chat</span><span aria-hidden="true" className="text-caption font-normal text-muted-foreground">{chordLabel("new-chat")}</span></>}
            </Button>
          </Tip>
          {!searchOpen && onOpenIncognitoChat && (
            <Button
              variant={incognitoDraftOpen ? "secondary" : "outline"}
              size="icon-sm"
              onClick={onOpenIncognitoChat}
              disabled={newChatBusy}
              aria-label="New incognito chat"
              aria-pressed={incognitoDraftOpen}
              tooltip={incognitoDraftOpen ? "Leave incognito" : "New incognito chat"}
              className="size-8 sm:size-8"
            >
              <EyeOff strokeWidth={1.6} aria-hidden="true" />
            </Button>
          )}
          {!searchOpen && (
            <Button variant="outline" size="icon-sm" onClick={openSearch} aria-label="Search" tooltip="Search" className="size-8 sm:size-8">
              <Search strokeWidth={1.6} aria-hidden="true" />
            </Button>
          )}
        </div>

        <nav aria-label="Main navigation" className="mb-4 shrink-0 space-y-0.5">
          <ActionRow icon={APPS_GLYPH} look={appChrome ? "app" : "chat"} label="Apps" chord="open-launcher" onClick={onOpenApps} badge={appsBadge} />
          {pinnedApps.filter(pin => !(pin.app.key === "mission-control" && showRunning)).map(pin => {
            const { app } = pin;
            const row = <ActionRow icon={app.icon} look={appChrome ? "app" : "chat"} label={app.name} onClick={() => onOpenApp(app.key)} active={activeApp === app.key} badge={pin.badge} unpinnable={Boolean(onUnpinApp)} />;
            if (!onUnpinApp) return <div key={app.key}>{row}</div>;
            return (
              <div key={app.key} className={cn("group/pin relative transition-colors hover:bg-accent", appChrome ? "rounded-app" : "rounded-lg")}>
                {row}
                <span className="absolute right-1 top-1 flex opacity-0 transition-opacity has-focus-visible:opacity-100 group-hover/pin:opacity-100">
                  <Button
                    variant="quiet"
                    size="icon-2xs"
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
          {pinnedRows.length > 0 && (
            <section aria-label="Pinned chats" className="mb-2 flex flex-col gap-0.5" data-sidebar-pinned="">
              <SectionLabel icon={Pinned}>Pinned</SectionLabel>
              {pinnedRows.map((chat, index) => renderChat(chat, PINNED_SECTION, index, pinnedRows.length, false))}
            </section>
          )}
          <SectionLabel action={
            <span className="flex items-center gap-0.5">
              <SidebarFilterMenu view={view} agents={agents} allowProjectGrouping onChange={changeView} />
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
            Projects
          </SectionLabel>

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
          ) : groups.map(group => {
            const overCap = group.chats.length > GROUP_ROW_CAP;
            const capped = overCap && !shownInFull.has(group.key);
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
          {!visible.length && !(searchOpen && needle.length >= CHAT_SEARCH_MIN_CHARS) && (
            <p className="px-2 py-1 text-caption leading-relaxed text-muted-foreground/70">
              {chats.length ? "No chat matches this filter." : "No chats yet. New Chat opens in the repo you were last in."}
            </p>
          )}
        </div>

        <div className="mt-1 flex shrink-0 items-center gap-0.5 border-t border-sidebar-border pt-1.5">
          <RowButton tone="selection" shape="card" active={settingsActive} onClick={onOpenSettings} aria-label={`Open settings for ${accountName}`} aria-current={settingsActive ? "page" : undefined} className="flex-1">
            <Settings2 size={16} strokeWidth={1.6} className={cn(!settingsActive && "text-muted-foreground")} aria-hidden="true" />
            <span className={cn("truncate text-meta", !settingsActive && "text-muted-foreground")}>Settings</span>
          </RowButton>
          {railTrailing}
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
