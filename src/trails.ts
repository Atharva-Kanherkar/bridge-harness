import type { TrailBriefItem, TrailEvent, TrailMemberRef, TrailState, TrailSummary } from "./protocol/generated/protocol";

export type TrailMemberAdded = {
  trailId: string;
  trailTitle: string;
  member: TrailMemberRef;
  label: string;
};

export class TrailStartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TrailStartError";
  }
}

export type TrailsChangedPayload = {
  trailId?: string | null;
  added: TrailMemberAdded[];
};

export const TRAIL_STATE_ORDER: TrailState[] = ["needsYou", "inProgress", "shipped"];

export const TRAIL_STATE_LABEL: Record<TrailState, string> = {
  needsYou: "Needs you",
  inProgress: "In progress",
  shipped: "Shipped",
};

export const TRAIL_STAGES = ["Plan", "Chats", "Pull request", "Shipped"] as const;

export function stageLabel(stage: number): string {
  return stage <= 0 ? "Not started" : TRAIL_STAGES[Math.min(stage, TRAIL_STAGES.length) - 1];
}

export type TrailSection = { state: TrailState; label: string; trails: TrailSummary[] };

export function groupTrails(trails: TrailSummary[]): TrailSection[] {
  return TRAIL_STATE_ORDER
    .map(state => ({ state, label: TRAIL_STATE_LABEL[state], trails: trails.filter(trail => trail.state === state && !trail.archivedAt) }))
    .filter(section => section.trails.length > 0);
}

export function needsYouCount(trails: TrailSummary[]): number {
  return trails.filter(trail => trail.state === "needsYou" && !trail.archivedAt).length;
}

export function trailForSession(trails: TrailSummary[], sessionId: string | undefined | null): TrailSummary | undefined {
  if (!sessionId) return undefined;
  return trails.find(trail => trail.sessionIds.includes(sessionId));
}

function dayKey(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "Undated";
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function dayLabel(at: string, now = new Date()): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "Undated";
  const key = dayKey(at);
  if (key === dayKey(now.toISOString())) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (key === dayKey(yesterday.toISOString())) return "Yesterday";
  return date.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}

export type TrailDay = { key: string; label: string; events: TrailEvent[] };

export function groupByDay(events: TrailEvent[], now = new Date()): TrailDay[] {
  const days: TrailDay[] = [];
  for (const event of events) {
    const key = dayKey(event.at);
    const last = days[days.length - 1];
    if (last && last.key === key) last.events.push(event);
    else days.push({ key, label: dayLabel(event.at, now), events: [event] });
  }
  return days;
}

export function timeLabel(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function whenLabel(at: string, now = new Date()): string {
  const day = dayLabel(at, now);
  if (day === "Undated") return "";
  if (day === "Today") return timeLabel(at);
  if (day === "Yesterday") return day;
  const date = new Date(at);
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}

export function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  return `${(tokens / 1000).toFixed(tokens < 10_000 ? 1 : 0).replace(/\.0$/, "")}k`;
}

export function briefTotal(items: TrailBriefItem[], chosen: ReadonlySet<string>): number {
  return items.filter(item => chosen.has(item.id)).reduce((sum, item) => sum + item.tokens, 0);
}

export function defaultBriefSelection(items: TrailBriefItem[]): Set<string> {
  return new Set(items.filter(item => item.defaultOn).map(item => item.id));
}

export function chosenInOrder(items: TrailBriefItem[], chosen: ReadonlySet<string>): string[] {
  return items.filter(item => chosen.has(item.id)).map(item => item.id);
}

export function memberNoun(ref: TrailMemberRef): string {
  switch (ref.kind) {
    case "session": return "chat";
    case "note": return "note";
    case "pullRequest": return "pull request";
    case "outgoing": return "message";
    case "issue": return "issue";
  }
}

/** What a brief item is, from its id's prefix (`pr:https://…`, `chat:session-1`). */
export type BriefKind = "issue" | "note" | "pullRequest" | "chat" | "message" | "other";

export function briefKind(id: string): BriefKind {
  const prefix = id.slice(0, id.indexOf(":"));
  switch (prefix) {
    case "issue": return "issue";
    case "note": return "note";
    case "pr": return "pullRequest";
    case "chat": return "chat";
    case "message": return "message";
    default: return "other";
  }
}

export function latestEvents(events: readonly TrailEvent[], count: number): TrailEvent[] {
  const latest: TrailEvent[] = [];
  for (let index = events.length - 1; index >= 0 && latest.length < count; index--) {
    if (events[index].kind !== "removed") latest.push(events[index]);
  }
  return latest;
}

export function trailsBySession(trails: readonly TrailSummary[]): Map<string, TrailSummary> {
  const bySession = new Map<string, TrailSummary>();
  for (const trail of trails) {
    for (const sessionId of trail.sessionIds) if (!bySession.has(sessionId)) bySession.set(sessionId, trail);
  }
  return bySession;
}
