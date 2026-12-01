import type { Session, WorkerRuntimeRecord } from "../../types";
import { descendantIds, isActiveTone } from "../agentRows";
import { chatName } from "../sidebarChats";
import { agentName, agentRole, agentTopic } from "../agentIdentity";
import { workerStatus, type WorkerStatus, type WorkerTone } from "../workerStatus";

const ACTIVE_STATUSES = new Set<Session["status"]>(["working", "waiting", "starting", "resuming", "checkpointing"]);
const RUNNING_STATUSES = new Set<Session["status"]>(["working", "starting", "resuming"]);
const MAX_DEPTH = 64;

export function isActiveSession(session: Session): boolean {
  // Session updates are live; forest runtime snapshots can outlive a worker's turn.
  return ACTIVE_STATUSES.has(session.status) || session.activeTurnId != null;
}

// a worker tile can render before any forest has carried its runtime; the live
// session status is a better answer than "status unavailable" meanwhile.
export function tileStatus(session: Session, runtime?: WorkerRuntimeRecord): WorkerStatus {
  return workerStatus(runtime || !session.parentSessionId ? session : { ...session, parentSessionId: null }, runtime);
}

/// The status of one worker entry. The live session decides whether the worker
/// is working or waiting on you; a cached runtime (a parent's forest reloads only
/// on the parent's own events, so it can be stale) adds the waiting reason, and
/// only when it says waiting too. Failed, stalled and attention tones are not
/// something a session status can say, so they come from the runtime as on a tile.
export function entryStatus(session: Session, runtime?: WorkerRuntimeRecord): WorkerStatus {
  const status = tileStatus(session, runtime);
  if (status.tone === "failed" || status.tone === "stalled" || status.tone === "attention") return status;
  if (session.status === "waiting") return status.tone === "waiting" ? status : { tone: "waiting", label: "NEEDS YOU" };
  if (RUNNING_STATUSES.has(session.status) || session.activeTurnId != null) return status.tone === "working" ? status : { tone: "working", label: "WORKING" };
  return tileStatus(session);
}

export type WorkerEntry = {
  session: Session;
  status: WorkerStatus;
  name: string;
  role: string;
  reason?: string;
  /** The chat this worker belongs to, set only on the board-level strip. */
  from?: string;
  /** Everything the entry says, for its accessible name and tooltip (the row truncates). */
  text: string;
};

function entryText(entry: Omit<WorkerEntry, "text">): string {
  return [entry.name, entry.role, entry.status.label.toLowerCase(), entry.reason, entry.from ? `in ${entry.from}` : undefined].filter(Boolean).join(", ");
}

function buildEntry(session: Session, runtime: WorkerRuntimeRecord | undefined, from?: string): WorkerEntry {
  const status = entryStatus(session, runtime);
  const subagent = session.kind === "harness_subagent";
  const entry = {
    session, status, from,
    name: agentName(session.id),
    role: (subagent ? session.title : agentTopic(session)) || (subagent ? "subagent" : agentRole(session.label)),
    // only a waiting entry has a reason, and only the one a waiting runtime recorded.
    reason: status.tone === "waiting" ? status.detail : undefined,
  };
  return { ...entry, text: entryText(entry) };
}

// waiting on you first, then what needs attention, then running, then the rest.
const rank = (tone: WorkerTone) => tone === "waiting" ? 0 : tone === "attention" || tone === "stalled" || tone === "failed" ? 1 : tone === "working" ? 2 : 3;

/// A new array, ordered by who needs you first, then by when the worker started.
export function sortEntries(entries: readonly WorkerEntry[]): WorkerEntry[] {
  return [...entries].sort((a, b) => rank(a.status.tone) - rank(b.status.tone) || (a.session.startedAt ?? "").localeCompare(b.session.startedAt ?? ""));
}

/// The active workers under a chat, at any depth, read from their live session
/// and any runtime loaded for them. Only active ones: a pinned tile is not an
/// active worker, so pins play no part here.
export function workerEntriesFor(chatId: string, sessions: readonly Session[], runtimes: ReadonlyMap<string, WorkerRuntimeRecord>, from?: string): WorkerEntry[] {
  const mine = descendantIds(chatId, sessions);
  const entries: WorkerEntry[] = [];
  for (const session of sessions) {
    if (!mine.has(session.id)) continue;
    const entry = buildEntry(session, runtimes.get(session.id), from);
    if (isActiveTone(entry.status.tone)) entries.push(entry);
  }
  return sortEntries(entries);
}

function rootOf(session: Session, byId: ReadonlyMap<string, Session>): Session {
  let current = session;
  for (let hops = 0; current.parentSessionId && byId.has(current.parentSessionId) && hops < MAX_DEPTH; hops += 1) current = byId.get(current.parentSessionId)!;
  return current;
}

// the sessions that might have an active entry, grouped by the chat they hang from
// (a worker whose own chat is missing from the list is its own root). One pass.
function activeWorkersByRoot(sessions: readonly Session[], byId: ReadonlyMap<string, Session>): Map<string, Session[]> {
  const groups = new Map<string, Session[]>();
  for (const session of sessions) {
    if (!session.parentSessionId || !isActiveSession(session)) continue;
    const root = rootOf(session, byId).id;
    const group = groups.get(root);
    if (group) group.push(session); else groups.set(root, [session]);
  }
  return groups;
}

/// Active workers whose chat has neither a tile nor a queue card, so no tile
/// shows them, as one list in one order: a waiting worker of one chat is never
/// pushed behind another chat's running ones. `onBoard` is every id with a tile
/// or a card. A worker whose own chat is missing has no chat to name.
export function offBoardWorkers(sessions: readonly Session[], runtimes: ReadonlyMap<string, WorkerRuntimeRecord>, onBoard: ReadonlySet<string>): WorkerEntry[] {
  const byId = new Map(sessions.map(session => [session.id, session]));
  const covered = (session: Session) => {
    for (let current: Session | undefined = session, hops = 0; current && hops < MAX_DEPTH; current = current.parentSessionId ? byId.get(current.parentSessionId) : undefined, hops += 1) {
      if (onBoard.has(current.id)) return true;
    }
    return false;
  };
  const entries: WorkerEntry[] = [];
  for (const [rootId, active] of activeWorkersByRoot(sessions, byId)) {
    const root = byId.get(rootId)!;
    const label = chatName(root);
    for (const session of active) {
      if (covered(session)) continue;
      const entry = buildEntry(session, runtimes.get(session.id), session.id === rootId ? undefined : label);
      if (isActiveTone(entry.status.tone)) entries.push(entry);
    }
  }
  return sortEntries(entries);
}

/// The chats whose workers are active but whose forest no tile is loading, each
/// with the part of the key that is its own: it changes when one of that chat's
/// workers changes live status, and no other chat's does.
export function forestRootsFor(sessions: readonly Session[], loading: ReadonlySet<string>): Map<string, string> {
  const byId = new Map(sessions.map(session => [session.id, session]));
  const roots = new Map<string, string>();
  for (const [rootId, active] of [...activeWorkersByRoot(sessions, byId)].sort(([a], [b]) => a.localeCompare(b))) {
    if (loading.has(rootId)) continue;
    roots.set(rootId, active.map(session => `${session.id}:${session.status}`).sort().join(","));
  }
  return roots;
}
