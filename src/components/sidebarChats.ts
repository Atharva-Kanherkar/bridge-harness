import { HIDDEN_SESSION_KINDS, type HiddenSessionKind } from "../protocol/generated/protocol";
import { childrenOf, type StructureNode, type TreeNode } from "../projectTree";
import type { Session, SessionStatus, Workspace } from "../types";
import { harnessLabel } from "../utils";

export { HIDDEN_SESSION_KINDS, type HiddenSessionKind };

export const BRIEFING_SESSION_KIND: HiddenSessionKind = "briefing";
export const EXTRACTION_SESSION_KIND: HiddenSessionKind = "extraction";
export const SUGGESTION_SESSION_KIND: HiddenSessionKind = "suggestion";
export const EVALUATION_SESSION_KIND: HiddenSessionKind = "outcome_evaluation";
export const CONSOLIDATION_SESSION_KIND: HiddenSessionKind = "consolidation";
export const CONNECTOR_SESSION_KIND: HiddenSessionKind = "connector";
export const CHAT_SEARCH_SESSION_KIND: HiddenSessionKind = "chat_search";
export const WORKFLOW_SESSION_KIND: HiddenSessionKind = "workflow";
export const WORKFLOW_DRAFT_SESSION_KIND: HiddenSessionKind = "workflow_draft";

const HIDDEN_SESSION_KIND_SET: ReadonlySet<string> = new Set(HIDDEN_SESSION_KINDS);

export function isHiddenSession(chat: Pick<Session, "kind">): boolean {
  return !!chat.kind && HIDDEN_SESSION_KIND_SET.has(chat.kind);
}

export function visibleChats(chats: Session[]): Session[] {
  return chats.filter(chat => !isHiddenSession(chat));
}

export type ChatGroupBy = "date" | "project" | "agent" | "status" | "none";
export type ChatSortBy = "recency" | "name" | "manual";
export type ChatStatusFilter = "all" | "active" | "waiting" | "failed";

export type ChatView = {
  status: ChatStatusFilter;
  agent: string;
  groupBy: ChatGroupBy;
  sortBy: ChatSortBy;
};

export type ChatGroup = { key: string; label: string; chats: Session[] };

export const CHAT_VIEW_KEY = "bridge.sidebar.chatView";

export const DEFAULT_CHAT_VIEW: ChatView = { status: "all", agent: "all", groupBy: "project", sortBy: "recency" };

export const GROUP_ROW_CAP = 12;

const GROUP_BY_VALUES: ChatGroupBy[] = ["date", "project", "agent", "status", "none"];
const SORT_BY_VALUES: ChatSortBy[] = ["recency", "name", "manual"];
const STATUS_VALUES: ChatStatusFilter[] = ["all", "active", "waiting", "failed"];

export const CHAT_GROUP_BY_LABELS: Record<ChatGroupBy, string> = {
  date: "Date",
  project: "Project",
  agent: "Agent",
  status: "Status",
  none: "None",
};

export const CHAT_SORT_BY_LABELS: Record<ChatSortBy, string> = {
  recency: "Recency",
  name: "Name",
  manual: "Manual",
};

export const CHAT_STATUS_LABELS: Record<ChatStatusFilter, string> = {
  all: "All",
  active: "Active",
  waiting: "Waiting",
  failed: "Failed",
};

export type StatusBucket = "active" | "waiting" | "failed" | "idle";

const STATUS_BUCKETS: Record<StatusBucket, SessionStatus[]> = {
  active: ["working", "starting", "resuming", "restored", "checkpointing", "warm"],
  waiting: ["waiting"],
  failed: ["failed"],
  idle: [],
};

const STATUS_BUCKET_ORDER: StatusBucket[] = ["active", "waiting", "failed", "idle"];

const STATUS_BUCKET_LABELS: Record<StatusBucket, string> = {
  active: "Active",
  waiting: "Waiting on you",
  failed: "Failed",
  idle: "Idle",
};

export function statusBucket(status: SessionStatus): StatusBucket {
  for (const bucket of STATUS_BUCKET_ORDER) {
    if (STATUS_BUCKETS[bucket].includes(status)) return bucket;
  }
  return "idle";
}

const LIVE_AGENT_STATUSES: readonly SessionStatus[] = [...STATUS_BUCKETS.active, ...STATUS_BUCKETS.waiting];

export type LiveAgents = ReadonlyMap<string, readonly string[]>;

export function liveAgentSessions(sessions: readonly Session[]): LiveAgents {
  const byId = new Map(sessions.map(session => [session.id, session]));
  const live = new Map<string, string[]>();
  for (const session of sessions) {
    if (!session.parentSessionId || !LIVE_AGENT_STATUSES.includes(session.status)) continue;
    let root = byId.get(session.parentSessionId);
    const seen = new Set<string>();
    while (root?.parentSessionId && byId.has(root.parentSessionId) && !seen.has(root.id)) {
      seen.add(root.id);
      root = byId.get(root.parentSessionId);
    }
    if (!root) continue;
    live.set(root.id, [...(live.get(root.id) ?? []), session.id]);
  }
  return live;
}

export function isWorkerSession(session: Pick<Session, "parentSessionId" | "kind"> | undefined): boolean {
  return !!session?.parentSessionId && session.kind !== "imported";
}

export type ImportedSubagent = { chat: Session; depth: number };

export function importedSubagents(sessions: readonly Session[]): ReadonlyMap<string, readonly ImportedSubagent[]> {
  const byId = new Map(sessions.map(session => [session.id, session]));
  const children = new Map<string, Session[]>();
  for (const session of sessions) {
    if (session.kind !== "imported" || !session.parentSessionId || !byId.has(session.parentSessionId)) continue;
    children.set(session.parentSessionId, [...(children.get(session.parentSessionId) ?? []), session]);
  }
  const started = (session: Session) => session.startedAt ?? "";
  const out = new Map<string, ImportedSubagent[]>();
  for (const session of sessions) {
    if (session.parentSessionId || !children.has(session.id)) continue;
    const rows: ImportedSubagent[] = [];
    const seen = new Set<string>([session.id]);
    const walk = (parent: string, depth: number) => {
      const kids = [...(children.get(parent) ?? [])].sort((a, b) => started(a).localeCompare(started(b)) || a.id.localeCompare(b.id));
      for (const kid of kids) {
        if (seen.has(kid.id)) continue;
        seen.add(kid.id);
        rows.push({ chat: kid, depth });
        walk(kid.id, depth + 1);
      }
    };
    walk(session.id, 1);
    out.set(session.id, rows);
  }
  return out;
}

export function chatBucket(chat: Session, liveAgents?: LiveAgents): StatusBucket {
  const own = statusBucket(chat.status);
  return own === "idle" && (liveAgents?.get(chat.id)?.length ?? 0) > 0 ? "active" : own;
}

export const PLACEHOLDER_LABELS = new Set(["orchestrator", "bridge orchestrator", "new chat", "chat"]);

export function chatName(chat: Pick<Session, "title" | "label">): string {
  if (chat.title) return chat.title;
  return PLACEHOLDER_LABELS.has(chat.label.trim().toLowerCase()) ? "New chat" : chat.label;
}

export function chatTimestamp(chat: Session): number | null {
  const raw = chat.startedAt ?? chat.endedAt;
  if (!raw) return null;
  const value = Date.parse(raw);
  return Number.isFinite(value) ? value : null;
}

export function chatListTime(at: number | null, now: number): string | null {
  if (at === null || !Number.isFinite(at)) return null;
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 60) return "now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function startOfDay(value: number): number {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

const monthDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const monthDayYear = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });

export function dayLabel(value: number, now: number): string {
  const day = startOfDay(value);
  const today = startOfDay(now);
  if (day === today) return "Today";
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  if (day === yesterday.getTime()) return "Yesterday";
  const sameYear = new Date(day).getFullYear() === new Date(today).getFullYear();
  return (sameYear ? monthDay : monthDayYear).format(new Date(day));
}

export function agentOptions(chats: Session[]): { id: string; label: string }[] {
  const seen = new Map<string, string>();
  for (const chat of chats) {
    if (!seen.has(chat.harness)) seen.set(chat.harness, harnessLabel(chat.harness));
  }
  return [...seen.entries()]
    .map(([id, label]) => ({ id, label }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export function filterChats(
  chats: Session[],
  {
    query = "",
    status = "all",
    agent = "all",
    workspaceTitle,
    liveAgents,
  }: {
    query?: string;
    status?: ChatStatusFilter;
    agent?: string;
    liveAgents?: LiveAgents;
    workspaceTitle?: (workspaceId: string | null | undefined) => string | undefined;
  } = {},
): Session[] {
  const needle = query.trim().toLowerCase();
  return chats.filter(chat => {
    if (status !== "all" && chatBucket(chat, liveAgents) !== status) return false;
    if (agent !== "all" && chat.harness !== agent) return false;
    if (!needle) return true;
    const project = workspaceTitle?.(chat.workspaceId) ?? "";
    const ladder = chat.titleLadder?.join(" ") ?? "";
    const haystack = `${chatName(chat)} ${ladder} ${chat.label} ${harnessLabel(chat.harness)} ${chat.model ?? ""} ${project}`.toLowerCase();
    return haystack.includes(needle);
  });
}

export function byRecency(a: Session, b: Session): number {
  const left = chatTimestamp(a);
  const right = chatTimestamp(b);
  if (left === null && right === null) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return right - left;
}

function byName(a: Session, b: Session): number {
  return chatName(a).localeCompare(chatName(b));
}

export type ChatRanks = ReadonlyMap<string, number>;

export function chatRanks(order: readonly string[]): ChatRanks {
  return new Map(order.map((id, index) => [id, index]));
}

function sortChatsBy(chats: Session[], sortBy: ChatSortBy, ranks?: ChatRanks): Session[] {
  if (sortBy === "manual") {
    return [...chats].sort((a, b) => {
      const left = ranks?.get(a.id);
      const right = ranks?.get(b.id);
      if (left === undefined && right === undefined) return byRecency(a, b);
      if (left === undefined) return -1;
      if (right === undefined) return 1;
      return left - right;
    });
  }
  return [...chats].sort(sortBy === "name" ? byName : byRecency);
}

function bucketBy(chats: Session[], key: (chat: Session) => string): Map<string, Session[]> {
  const buckets = new Map<string, Session[]>();
  for (const chat of chats) {
    const id = key(chat);
    const bucket = buckets.get(id);
    if (bucket) bucket.push(chat);
    else buckets.set(id, [chat]);
  }
  return buckets;
}

function mostRecent(chats: Session[]): number {
  return chats.reduce((latest, chat) => Math.max(latest, chatTimestamp(chat) ?? Number.NEGATIVE_INFINITY), Number.NEGATIVE_INFINITY);
}

export const NO_PROJECT_GROUP_KEY = "__no_project__";
const UNDATED_KEY = "__earlier__";
const ALL_KEY = "all";

export function chatGroupKey(chat: Session, groupBy: ChatGroupBy, liveAgents?: LiveAgents): string {
  switch (groupBy) {
    case "none":
      return ALL_KEY;
    case "date": {
      const at = chatTimestamp(chat);
      return at === null ? UNDATED_KEY : String(startOfDay(at));
    }
    case "project":
      return chat.workspaceId ?? NO_PROJECT_GROUP_KEY;
    case "agent":
      return chat.harness;
    case "status":
      return chatBucket(chat, liveAgents);
  }
}

export function groupChats(
  chats: Session[],
  {
    groupBy,
    sortBy,
    workspaces = [],
    now,
    liveAgents,
    ranks,
  }: {
    groupBy: ChatGroupBy;
    sortBy: ChatSortBy;
    workspaces?: Workspace[];
    now: number;
    liveAgents?: LiveAgents;
    ranks?: ChatRanks;
  },
): ChatGroup[] {
  const sortChats = (group: Session[], by: ChatSortBy) => sortChatsBy(group, by, ranks);
  const keyOf = (chat: Session) => chatGroupKey(chat, groupBy, liveAgents);
  if (groupBy === "none") return [{ key: ALL_KEY, label: "", chats: sortChats(chats, sortBy) }];

  if (groupBy === "date") {
    const buckets = bucketBy(chats, keyOf);
    const days = [...buckets.keys()]
      .filter(key => key !== UNDATED_KEY)
      .sort((a, b) => Number(b) - Number(a))
      .map(key => ({ key, label: dayLabel(Number(key), now), chats: sortChats(buckets.get(key)!, sortBy) }));
    const undated = buckets.get(UNDATED_KEY);
    return undated ? [...days, { key: UNDATED_KEY, label: "Earlier", chats: sortChats(undated, sortBy) }] : days;
  }

  if (groupBy === "project") {
    const titles = new Map(workspaces.map(workspace => [workspace.id, workspace.title]));
    const buckets = bucketBy(chats, keyOf);
    const projects = [...buckets.keys()]
      .filter(key => key !== NO_PROJECT_GROUP_KEY)
      .map(key => ({ key, label: titles.get(key) ?? "Unknown project", chats: sortChats(buckets.get(key)!, sortBy) }));
    projects.sort((a, b) => (sortBy === "name" ? a.label.localeCompare(b.label) : mostRecent(b.chats) - mostRecent(a.chats)));
    const loose = buckets.get(NO_PROJECT_GROUP_KEY);
    return loose ? [...projects, { key: NO_PROJECT_GROUP_KEY, label: "No project", chats: sortChats(loose, sortBy) }] : projects;
  }

  if (groupBy === "agent") {
    const buckets = bucketBy(chats, keyOf);
    return [...buckets.entries()]
      .map(([key, group]) => ({ key, label: harnessLabel(key), chats: sortChats(group, sortBy) }))
      .sort((a, b) => b.chats.length - a.chats.length || a.label.localeCompare(b.label));
  }

  const buckets = bucketBy(chats, keyOf);
  return STATUS_BUCKET_ORDER.filter(bucket => buckets.has(bucket)).map(bucket => ({
    key: bucket,
    label: STATUS_BUCKET_LABELS[bucket],
    chats: sortChats(buckets.get(bucket)!, sortBy),
  }));
}

function treeRowText(node: TreeNode): string {
  return (node.kind === "checkout" && node.branch ? `${node.name} ${node.branch}` : node.name).toLowerCase();
}

export function visibleTreeKeys(nodes: readonly StructureNode[], listed: (workspaceId: string) => number, needle: string): Set<string> {
  const shown = new Set<string>();
  const showAll = (node: TreeNode) => {
    shown.add(node.key);
    for (const child of childrenOf(node)) showAll(child);
  };
  const visit = (node: TreeNode): boolean => {
    if (needle && treeRowText(node).includes(needle)) {
      showAll(node);
      return true;
    }
    let any = (node.kind === "folder" || node.kind === "checkout") && listed(node.workspace.id) > 0;
    for (const child of childrenOf(node)) if (visit(child)) any = true;
    if (any) shown.add(node.key);
    return any;
  };
  for (const node of nodes) visit(node);
  return shown;
}

export function splitPinned(chats: readonly Session[], pinned: readonly string[]): { pinned: Session[]; rest: Session[] } {
  const byId = new Map(chats.map(chat => [chat.id, chat]));
  const pins = new Set<string>();
  const out: Session[] = [];
  for (const id of pinned) {
    const chat = byId.get(id);
    if (!chat || pins.has(id)) continue;
    pins.add(id);
    out.push(chat);
  }
  return { pinned: out, rest: chats.filter(chat => !pins.has(chat.id)) };
}

export function moveWithin(ids: readonly string[], id: string, toIndex: number): string[] {
  const from = ids.indexOf(id);
  if (from < 0) return [...ids];
  const rest = ids.filter((_, index) => index !== from);
  const at = Math.max(0, Math.min(rest.length, toIndex));
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

function oneOf<T extends string>(value: unknown, allowed: T[], fallback: T): T {
  return typeof value === "string" && (allowed as string[]).includes(value) ? (value as T) : fallback;
}

export function readChatView(): ChatView {
  if (typeof localStorage === "undefined") return DEFAULT_CHAT_VIEW;
  let stored: unknown;
  try {
    stored = JSON.parse(localStorage.getItem(CHAT_VIEW_KEY) ?? "");
  } catch {
    return DEFAULT_CHAT_VIEW;
  }
  if (!stored || typeof stored !== "object") return DEFAULT_CHAT_VIEW;
  const raw = stored as Record<string, unknown>;
  return {
    status: oneOf(raw.status, STATUS_VALUES, DEFAULT_CHAT_VIEW.status),
    agent: typeof raw.agent === "string" && raw.agent ? raw.agent : DEFAULT_CHAT_VIEW.agent,
    groupBy: oneOf(raw.groupBy, GROUP_BY_VALUES, DEFAULT_CHAT_VIEW.groupBy),
    sortBy: oneOf(raw.sortBy, SORT_BY_VALUES, DEFAULT_CHAT_VIEW.sortBy),
  };
}

export function writeChatView(view: ChatView): void {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(CHAT_VIEW_KEY, JSON.stringify(view));
}
