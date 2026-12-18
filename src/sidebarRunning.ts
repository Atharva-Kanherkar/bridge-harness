import { isToolItem, reduceConversation, toolCallDisplay } from "./conversation";
import { isToolLive, type ToolCallDisplay } from "./transcript/toolCall";
import { readWireKind } from "./transcript/wire";
import type { AgentEvent, Session } from "./types";
import { byRecency, type LiveAgents } from "./components/sidebarChats";

export function turnInFlight(chat: Pick<Session, "activeTurnId">, sending = false): boolean {
  return !!chat.activeTurnId || sending;
}

export type RunningChat = {
  chat: Session;
  since: number;
  turn: boolean;
  workers: number;
  workersWaiting: number;
  background: number;
  needsYou: boolean;
  action: string | null;
};

export type RunningInput = {
  chats: readonly Session[];
  liveAgents?: LiveAgents;
  sessions?: readonly Session[];
  sending?: ReadonlySet<string>;
  events?: readonly AgentEvent[];
  seen?: ReadonlyMap<string, number>;
  now: number;
};

export function backgroundLabel(count: number): string {
  return `${count} ${count === 1 ? "task" : "tasks"} in background`;
}

export function runningChats({ chats, liveAgents, sessions, sending, events = [], seen, now }: RunningInput): RunningChat[] {
  const byId = sessions ? new Map(sessions.map(session => [session.id, session])) : undefined;
  const rows: RunningChat[] = [];
  for (const chat of chats) {
    const turn = turnInFlight(chat, sending?.has(chat.id) ?? false);
    const live = liveAgents?.get(chat.id) ?? [];
    const background = chat.backgroundTasks ?? 0;
    if (!turn && live.length === 0 && background === 0) continue;
    const workers = live.map(id => byId?.get(id)).filter((worker): worker is Session => !!worker);
    const own = turn ? sessionEvents(events, chat.id) : [];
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
      action: turn ? liveAction(own) : null,
    });
  }
  return rows.sort((a, b) => b.since - a.since || byRecency(a.chat, b.chat) || a.chat.id.localeCompare(b.chat.id));
}

export function rememberRunning(rows: readonly RunningChat[]): Map<string, number> {
  return new Map(rows.map(row => [row.chat.id, row.since]));
}

export type RunningDetail = { text: string; tone: "live" | "needsYou" };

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

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

function sessionEvents(events: readonly AgentEvent[], sessionId: string): AgentEvent[] {
  const own = events.filter(event => event.sessionId === sessionId);
  for (let index = own.length - 1; index >= 0; index--) {
    if (readWireKind(own[index].kind) === "turn.started") return own.slice(index);
  }
  return own;
}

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

export function actionLabel(call: ToolCallDisplay): string {
  const shortened = !!call.command && !!call.target && call.command !== call.target && call.command.startsWith(call.target);
  const target = shortened ? call.target!.replace(/(\s+-\S*)+$/, "") : call.target;
  if (call.passive) return `Watching${target ? ` ${target}` : ""}`;
  return call.intent ?? `${call.doing}${target ? ` ${target}` : ""}`;
}

export function liveAction(events: readonly AgentEvent[]): string | null {
  if (!events.length) return null;
  const items = reduceConversation([...events]);
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (!isToolItem(item)) continue;
    const call = toolCallDisplay(item);
    if (isToolLive(call, true)) return actionLabel(call);
  }
  return null;
}
