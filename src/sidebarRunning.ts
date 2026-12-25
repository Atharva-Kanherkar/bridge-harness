import { isToolItem, reduceConversation, toolCallDisplay } from "./conversation";
import { isToolLive, type ToolCallDisplay } from "./transcript/toolCall";
import { createLiveReducer, type LiveReducer } from "./transcript/incremental";
import { readWireKind } from "./transcript/wire";
import type { AgentEvent, Session } from "./types";
import { byRecency, type LiveAgents } from "./components/sidebarChats";

// Which chats the sidebar's Running group lists, and what each row says. A
// view, not a move: every chat here is still in its project folder too.

/**
 * Whether the chat's own turn is in flight.
 *
 * Not `status === "working"`: that status also covers a provider that is up
 * with nothing to do, and a chat that sat idle under it would read as running
 * for good. A turn is in flight once the provider has acknowledged it
 * (`activeTurnId`, the field the backend's `turn.started` handler writes), or
 * while a send to it is still on its way: the same two signals the
 * transcript's `turnActive` reads before it falls back to the status.
 */
export function turnInFlight(chat: Pick<Session, "activeTurnId">, sending = false): boolean {
  return !!chat.activeTurnId || sending;
}

export type RunningChat = {
  chat: Session;
  /** Epoch ms this run started, as well as this view knows it. */
  since: number;
  /** The chat's own turn is in flight. */
  turn: boolean;
  /** Live workers anywhere under the chat. */
  workers: number;
  /** Of those, the ones waiting on the person. */
  workersWaiting: number;
  /** Background tasks the chat's agent left running past its turn. */
  background: number;
  /** The chat itself is waiting on the person. */
  needsYou: boolean;
  /** The step in flight, in the transcript's own words. Null when there is none. */
  action: string | null;
};

export type RunningInput = {
  /** The top-level chats the sidebar lists. */
  chats: readonly Session[];
  /** Each chat's live descendant agents (`liveAgentSessions`). */
  liveAgents?: LiveAgents;
  /** Every session, workers included: their states. Without it a live worker counts as working. */
  sessions?: readonly Session[];
  /** Chats with a send still on its way. */
  sending?: ReadonlySet<string>;
  /** The live event buffer, every session's frames. */
  events?: readonly AgentEvent[];
  /** When this view first saw each chat running: the clock for a run whose start the live stream no longer holds. */
  seen?: ReadonlyMap<string, number>;
  now: number;
};

/** "1 task in background", "3 tasks in background". */
export function backgroundLabel(count: number): string {
  return `${count} ${count === 1 ? "task" : "tasks"} in background`;
}

/**
 * One live reducer per chat with a turn in flight. Every batch, from any chat,
 * reads every running chat's action again; kept per chat, a chat whose turn
 * did not move folds nothing, and one that did folds only its new frames.
 * A chat's reducer goes when its turn ends.
 */
const actionReducers = new Map<string, LiveReducer>();

function reducerFor(chatId: string): LiveReducer {
  let reducer = actionReducers.get(chatId);
  if (!reducer) actionReducers.set(chatId, reducer = createLiveReducer());
  return reducer;
}

/** Every chat with a turn, a worker or a background task in flight, the newest run first. */
export function runningChats({ chats, liveAgents, sessions, sending, events = [], seen, now }: RunningInput): RunningChat[] {
  const byId = sessions ? new Map(sessions.map(session => [session.id, session])) : undefined;
  const rows: RunningChat[] = [];
  const turning = new Set<string>();
  for (const chat of chats) {
    const turn = turnInFlight(chat, sending?.has(chat.id) ?? false);
    if (turn) turning.add(chat.id);
    const live = liveAgents?.get(chat.id) ?? [];
    const background = chat.backgroundTasks ?? 0;
    if (!turn && live.length === 0 && background === 0) continue;
    const workers = live.map(id => byId?.get(id)).filter((worker): worker is Session => !!worker);
    const own = turn ? turnFrames(events, chat.id) : [];
    const known = seen?.get(chat.id);
    const since = turn
      ? turnStartedAt(own) ?? known ?? now
      : known ?? earliestStart(workers) ?? now;
    rows.push({
      chat,
      since,
      turn,
      workers: live.length,
      background,
      workersWaiting: workers.filter(worker => worker.status === "waiting").length,
      needsYou: chat.status === "waiting",
      action: turn ? liveAction(own, reducerFor(chat.id)) : null,
    });
  }
  for (const chatId of actionReducers.keys()) if (!turning.has(chatId)) actionReducers.delete(chatId);
  return rows.sort((a, b) => b.since - a.since || byRecency(a.chat, b.chat) || a.chat.id.localeCompare(b.chat.id));
}

/** Everything the Running rows read from the live frames: when each turn in
 *  flight started and the step it is on. Unchanged, the rows are too. */
export function runningDigest(chats: readonly Session[], sending: ReadonlySet<string> | undefined, events: readonly AgentEvent[]): string {
  return chats
    .filter(chat => turnInFlight(chat, sending?.has(chat.id) ?? false))
    .map(chat => {
      const own = turnFrames(events, chat.id);
      return JSON.stringify([chat.id, turnStartedAt(own), liveAction(own, reducerFor(chat.id))]);
    })
    .join("\n");
}

/** The clocks to carry into the next pass: one per chat still running, gone once it stops. */
export function rememberRunning(rows: readonly RunningChat[]): Map<string, number> {
  return new Map(rows.map(row => [row.chat.id, row.since]));
}

export type RunningDetail = { text: string; tone: "live" | "needsYou" };

/** The row's second line after the timer: who needs the person, else the step, else the workers, else the background work. */
export function runningDetail(row: RunningChat): RunningDetail {
  if (row.needsYou) return { text: "Needs you", tone: "needsYou" };
  if (row.workersWaiting > 0) {
    return { text: `${row.workersWaiting} ${row.workersWaiting === 1 ? "worker needs" : "workers need"} you`, tone: "needsYou" };
  }
  if (row.action) return { text: row.action, tone: "live" };
  if (row.workers > 0) return { text: `${row.workers} ${row.workers === 1 ? "worker" : "workers"} working`, tone: "live" };
  if (!row.turn && row.background > 0) return { text: backgroundLabel(row.background), tone: "live" };
  return { text: "Working", tone: "live" };
}

/** `0:13`, `12:05`, `1:02:03`: a stopwatch, not a duration in words. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

/**
 * The live frames split by session, once per frame list. A session whose frames
 * did not change keeps the same array as last time, so the reducer and the
 * turn slice below see the same object and skip their work: a batch from one
 * chat costs the other running chats one pass over the list, not a fold each.
 */
let partitioned: { events: readonly AgentEvent[]; bySession: Map<string, AgentEvent[]> } | undefined;

function bySession(events: readonly AgentEvent[]): Map<string, AgentEvent[]> {
  if (partitioned?.events === events) return partitioned.bySession;
  const next = new Map<string, AgentEvent[]>();
  for (const event of events) {
    const list = next.get(event.sessionId);
    if (list) list.push(event);
    else next.set(event.sessionId, [event]);
  }
  const previous = partitioned?.bySession;
  if (previous) {
    for (const [sessionId, list] of next) {
      const held = previous.get(sessionId);
      if (held && held.length === list.length && held.every((event, index) => event === list[index])) next.set(sessionId, held);
    }
  }
  partitioned = { events, bySession: next };
  return next;
}

const NO_EVENTS: AgentEvent[] = [];
const turnSlices = new WeakMap<AgentEvent[], AgentEvent[]>();

/**
 * One session's frames from its newest turn on. Older turns cannot hold the
 * step in flight, and leaving them out keeps the fold small on a long chat.
 * The same session array gives the same slice.
 */
export function turnFrames(events: readonly AgentEvent[], sessionId: string): AgentEvent[] {
  const own = bySession(events).get(sessionId) ?? NO_EVENTS;
  const held = turnSlices.get(own);
  if (held) return held;
  let slice = own;
  for (let index = own.length - 1; index >= 0; index--) {
    if (readWireKind(own[index].kind) === "turn.started") { slice = own.slice(index); break; }
  }
  turnSlices.set(own, slice);
  return slice;
}

/**
 * When the turn in flight started, read off its `turn.started` frame. Null when
 * the buffer no longer holds it, or when the newest turn frame it does hold
 * ended a turn: that start belonged to an earlier one.
 */
export function turnStartedAt(events: readonly AgentEvent[]): number | null {
  for (let index = events.length - 1; index >= 0; index--) {
    const kind = readWireKind(events[index].kind);
    if (!kind.startsWith("turn.")) continue;
    if (kind !== "turn.started") return null;
    const at = Date.parse(events[index].createdAt);
    return Number.isFinite(at) ? at : null;
  }
  return null;
}

function earliestStart(sessions: readonly Session[]): number | null {
  const starts = sessions.map(session => Date.parse(session.startedAt ?? "")).filter(Number.isFinite);
  return starts.length ? Math.min(...starts) : null;
}

/**
 * What a live call is doing, worded the way the transcript's live card words
 * it. A command the transcript shortened to its first words keeps them, less
 * a dangling flag: `cargo test -p` reads as `cargo test`.
 */
export function actionLabel(call: ToolCallDisplay): string {
  const shortened = !!call.command && !!call.target && call.command !== call.target && call.command.startsWith(call.target);
  const target = shortened ? call.target!.replace(/(\s+-\S*)+$/, "") : call.target;
  if (call.passive) return `Watching${target ? ` ${target}` : ""}`;
  return call.intent ?? `${call.doing}${target ? ` ${target}` : ""}`;
}

/** The newest call still running in a turn that is in flight. */
export function liveAction(events: readonly AgentEvent[], reducer?: LiveReducer): string | null {
  if (!events.length) return null;
  const items = reducer ? reducer.reduce(events) : reduceConversation([...events]);
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (!isToolItem(item)) continue;
    const call = toolCallDisplay(item);
    if (isToolLive(call, true)) return actionLabel(call);
  }
  return null;
}
