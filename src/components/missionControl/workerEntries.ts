import type { Session, WorkerRuntimeRecord } from "../../types";
import { activeAgentRows, descendantIds, isActiveTone } from "../agentRows";
import { agentName, agentRole, agentTopic } from "../agentIdentity";
import { waitingDetail, workerStatus, type WorkerStatus, type WorkerTone } from "../workerStatus";

const ACTIVE_STATUSES = new Set<Session["status"]>(["working", "waiting", "starting", "resuming", "checkpointing"]);

export function isActiveSession(session: Session): boolean {
  // Session updates are live; forest runtime snapshots can outlive a worker's turn.
  return ACTIVE_STATUSES.has(session.status) || session.activeTurnId != null;
}

// a worker tile can render before any forest has carried its runtime; the live
// session status is a better answer than "status unavailable" meanwhile.
export function tileStatus(session: Session, runtime?: WorkerRuntimeRecord): WorkerStatus {
  return workerStatus(runtime || !session.parentSessionId ? session : { ...session, parentSessionId: null }, runtime);
}

// a cached runtime can outlive the truth (a parent's forest reloads on the
// parent's own events), so a waiting or running runtime counts only while the
// live session says the same; otherwise the live session answers, with no reason.
export function agreedStatus(session: Session, runtime?: WorkerRuntimeRecord): WorkerStatus {
  const status = tileStatus(session, runtime);
  if (!runtime || !isActiveTone(status.tone)) return status;
  const live = status.tone === "waiting" ? session.status === "waiting" : isActiveSession(session);
  return live ? status : tileStatus(session);
}

export type WorkerEntry = {
  session: Session;
  status: WorkerStatus;
  pinned: boolean;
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

function buildEntry(session: Session, runtime: WorkerRuntimeRecord | undefined, pinned: boolean, from?: string): WorkerEntry {
  const status = agreedStatus(session, runtime);
  const subagent = session.kind === "harness_subagent";
  const entry = {
    session, status, pinned, from,
    name: agentName(session.id),
    role: (subagent ? session.title : agentTopic(session)) || (subagent ? "subagent" : agentRole(session.label)),
    // only a waiting entry has a reason, and only the one the runtime recorded.
    reason: status.tone === "waiting" ? status.detail ?? waitingDetail(runtime) : undefined,
  };
  return { ...entry, text: entryText(entry) };
}

// waiting on you first, then what needs attention, then running, then the rest.
const rank = (tone: WorkerTone) => tone === "waiting" ? 0 : tone === "attention" || tone === "stalled" || tone === "failed" ? 1 : tone === "working" ? 2 : 3;

function sortEntries(entries: WorkerEntry[]): WorkerEntry[] {
  return entries.sort((a, b) => rank(a.status.tone) - rank(b.status.tone));
}

/// The active workers under a chat, at any depth: the Agents pane's rows, plus
/// workers no runtime has been loaded for yet, which read their live status.
export function workerEntriesFor(chatId: string, sessions: readonly Session[], runtimes: readonly WorkerRuntimeRecord[], pinned: ReadonlySet<string>, from?: string): WorkerEntry[] {
  const rows = activeAgentRows(chatId, sessions, runtimes, pinned);
  const entries = rows.map(row => buildEntry(row.session, row.runtime, row.pinned, from));
  const mine = descendantIds(chatId, sessions);
  const known = new Set(runtimes.map(runtime => runtime.sessionId));
  for (const session of sessions) {
    if (!mine.has(session.id) || session.kind === "harness_subagent" || known.has(session.id)) continue;
    entries.push(buildEntry(session, undefined, pinned.has(session.id), from));
  }
  return sortEntries(entries.filter(entry => isActiveTone(entry.status.tone) || entry.pinned));
}

export type OffBoardWorkers = { root: Session; entries: WorkerEntry[] };

/// Active workers whose chat has neither a tile nor a queue card, so no tile
/// shows them. `onBoard` is every id with a tile or a card.
export function offBoardWorkers(sessions: readonly Session[], runtimes: readonly WorkerRuntimeRecord[], pinned: ReadonlySet<string>, onBoard: ReadonlySet<string>): OffBoardWorkers[] {
  const byId = new Map(sessions.map(session => [session.id, session]));
  const covered = (id: string) => {
    for (let current = byId.get(id), hops = 0; current && hops < 64; current = current.parentSessionId ? byId.get(current.parentSessionId) : undefined, hops += 1) {
      if (onBoard.has(current.id)) return true;
    }
    return false;
  };
  const groups: OffBoardWorkers[] = [];
  for (const root of sessions) {
    if (root.parentSessionId && byId.has(root.parentSessionId)) continue;
    if (onBoard.has(root.id)) continue;
    const from = root.title?.trim() || root.label;
    const entries = workerEntriesFor(root.id, sessions, runtimes, pinned, from).filter(entry => !covered(entry.session.id));
    // a worker whose own chat is missing from the list is its own root.
    if (root.parentSessionId) {
      const self = buildEntry(root, runtimes.find(runtime => runtime.sessionId === root.id), pinned.has(root.id), from);
      if (isActiveTone(self.status.tone) || self.pinned) entries.push(self);
    }
    if (entries.length) groups.push({ root, entries: sortEntries(entries) });
  }
  return groups;
}

/// Chats whose workers are active but whose forest no tile is loading: their
/// ids, and a key that changes when a worker's live status does.
export function forestRootsFor(sessions: readonly Session[], loading: ReadonlySet<string>): { roots: string[]; key: string } {
  const byId = new Map(sessions.map(session => [session.id, session]));
  const rootOf = (session: Session) => {
    let current = session;
    for (let hops = 0; current.parentSessionId && byId.has(current.parentSessionId) && hops < 64; hops += 1) current = byId.get(current.parentSessionId)!;
    return current;
  };
  const roots = new Map<string, string[]>();
  for (const session of sessions) {
    if (!session.parentSessionId || !isActiveSession(session)) continue;
    const root = rootOf(session);
    if (loading.has(root.id)) continue;
    roots.set(root.id, [...roots.get(root.id) ?? [], `${session.id}:${session.status}`]);
  }
  const ids = [...roots.keys()].sort();
  return { roots: ids, key: ids.map(id => `${id}=${roots.get(id)!.sort().join(",")}`).join("|") };
}
