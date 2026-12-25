/**
 * The sidebar grouped by trail: which section each piece of work belongs in,
 * and the one line that says why. Pure, so every state is assertable without
 * a DOM.
 */

import type { AttentionKind, Session } from "./types";
import type { SessionPullRequest, TrailSuggestion, TrailSummary } from "./protocol/generated/protocol";
import { chatPrStatus } from "./chatPullRequests";
import { isInterrupted } from "./components/InterruptedMarker";
import { byRecency, chatBucket, chatListTime, chatTimestamp, type LiveAgents } from "./components/sidebarChats";

const DAY = 86_400_000;
/** A trail or chat that has not moved for this long is quiet. */
export const QUIET_AFTER_MS = 3 * DAY;
/** An open pull request nobody touched for this long stops asking. */
export const FORGOTTEN_AFTER_MS = 14 * DAY;

export type BoardSectionKey = "needsYou" | "moving" | "loose" | "quiet" | "done";

export type BoardLine = { text: string; tone: "needsYou" | "danger" | "ready" | "live" | "plain" };

export type BoardTrail = {
  kind: "trail";
  key: string;
  trail: TrailSummary;
  chats: Session[];
  line: BoardLine;
  unread: boolean;
  /** One of its chats waits on the person, so it starts open. */
  asks: boolean;
};
export type BoardChat = { kind: "chat"; key: string; chat: Session; question?: TrailSuggestion };
export type BoardItem = BoardTrail | BoardChat;
export type BoardSection = { key: BoardSectionKey; label: string; items: BoardItem[] };

const SECTIONS: readonly { key: BoardSectionKey; label: string }[] = [
  { key: "needsYou", label: "Needs you" },
  { key: "moving", label: "Moving" },
  { key: "loose", label: "Loose chats" },
  { key: "quiet", label: "Quiet" },
  { key: "done", label: "Done" },
];

/** Sections that start folded: nothing in them asks for anything. */
export const FOLDED_AT_FIRST: ReadonlySet<BoardSectionKey> = new Set(["quiet", "done"]);

export type BoardInput = {
  chats: readonly Session[];
  trails: readonly TrailSummary[];
  suggestions?: readonly TrailSuggestion[];
  liveAgents?: LiveAgents;
  unread?: Readonly<Record<string, AttentionKind>>;
  pullRequests?: Readonly<Record<string, SessionPullRequest[] | undefined>>;
  now: number;
  /** The list is searched or filtered: a trail with no chat left in it is not listed. */
  filtering?: boolean;
};

type Ask = BoardLine & { rank: number };

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function isBusy(chat: Session, liveAgents?: LiveAgents): boolean {
  return chatBucket(chat, liveAgents) === "active" || (chat.backgroundTasks ?? 0) > 0;
}

/** What one chat asks of the person. A chat that broke long ago has been seen. */
function chatAsk(chat: Session, { unread, now }: BoardInput): Ask | null {
  if (chat.status === "waiting" || unread?.[chat.id] === "needsYou") return { rank: 0, text: "Waiting for your answer", tone: "needsYou" };
  const recent = now - (chatTimestamp(chat) ?? 0) < QUIET_AFTER_MS;
  if (recent && chat.status === "failed") return { rank: 1, text: "A chat failed", tone: "danger" };
  if (recent && isInterrupted(chat)) return { rank: 1, text: "A chat was cut off", tone: "needsYou" };
  return null;
}

/** What the trail's open pull requests ask of the person, worst first. */
function pullAsk(pulls: readonly SessionPullRequest[]): Ask | null {
  const asks: Ask[] = [];
  for (const pull of pulls) {
    const { phase } = chatPrStatus(pull);
    if (phase === "conflicts") asks.push({ rank: 2, text: `#${pull.number} has merge conflicts`, tone: "danger" });
    else if (phase === "failing") asks.push({ rank: 2, text: `Checks failed on #${pull.number}`, tone: "danger" });
    else if (phase === "passing" && !pull.isDraft) asks.push({ rank: 4, text: `#${pull.number} is ready to merge`, tone: "ready" });
  }
  return asks.sort((a, b) => a.rank - b.rank)[0] ?? null;
}

function pullsOf(chats: readonly Session[], byChat: BoardInput["pullRequests"]): SessionPullRequest[] {
  const pulls = new Map<string, SessionPullRequest>();
  for (const chat of chats) for (const pull of byChat?.[chat.id] ?? []) if (!pulls.has(pull.url)) pulls.set(pull.url, pull);
  return [...pulls.values()];
}

/** When the work itself last moved. `updatedAt` and `createdAt` say when the
 *  trail was tidied or made, which may be long after. */
function lastMoved(trail: TrailSummary, chats: readonly Session[]): number {
  const events = [trail.lastEvent?.at ?? (chats.length ? "" : trail.createdAt)].map(Date.parse).filter(Number.isFinite);
  return Math.max(0, ...events, ...chats.map(chat => chatTimestamp(chat) ?? 0));
}

type Placed = { section: BoardSectionKey; rank: number; at: number; item: BoardItem };

/** Every chat that is on the trail decides, also the ones a pin or a filter keeps out of `shown`. */
function placeTrail(trail: TrailSummary, all: readonly Session[], shown: readonly Session[], input: BoardInput): Placed {
  const at = lastMoved(trail, all);
  const age = input.now - at;
  const busy = all.filter(chat => isBusy(chat, input.liveAgents)).length;
  const asked = all.map(chat => chatAsk(chat, input)).filter((ask): ask is Ask => ask !== null).sort((a, b) => a.rank - b.rank)[0];
  // The chat that waits leads its trail.
  const wait = (chat: Session) => chatAsk(chat, input)?.rank ?? Number.MAX_SAFE_INTEGER;
  const item = (line: BoardLine): BoardTrail => ({
    kind: "trail", key: `trail:${trail.id}`, trail, chats: [...shown].sort((a, b) => wait(a) - wait(b) || byRecency(a, b)), line: { text: line.text, tone: line.tone },
    asks: asked !== undefined,
    unread: all.some(chat => !!input.unread?.[chat.id]),
  });
  const when = chatListTime(at, input.now);
  // The chats the row opens to: a member may be archived, a worker or pinned.
  const count = `${shown.length ? plural(shown.length, "chat") : "No chats here"}${when ? ` · ${when}` : ""}`;

  if (asked) return { section: "needsYou", rank: asked.rank, at, item: item(asked) };
  const done = trail.archivedAt ? "Archived" : trail.state === "shipped" ? "Merged" : null;
  if (busy === 0 && done) return { section: "done", rank: 0, at, item: item({ text: done, tone: "plain" }) };
  if (busy > 0) return { section: "moving", rank: 0, at, item: item({ text: `${plural(busy, "chat")} working`, tone: "live" }) };

  const pulls = pullsOf(all, input.pullRequests);
  const pull = pullAsk(pulls);
  const other: Ask | null = trail.state === "needsYou" ? { rank: 3, text: trail.needsYouReason ?? "Needs you", tone: "needsYou" } : null;
  const ask = pull && other ? (pull.rank <= other.rank ? pull : other) : pull ?? other;
  if (ask && age < FORGOTTEN_AFTER_MS) return { section: "needsYou", rank: ask.rank, at, item: item(ask) };
  const checking = pulls.find(candidate => chatPrStatus(candidate).phase === "running");
  if (checking) return { section: "moving", rank: 1, at, item: item({ text: `Checks running on #${checking.number}`, tone: "live" }) };
  return { section: age < QUIET_AFTER_MS ? "moving" : "quiet", rank: 2, at, item: item({ text: count, tone: "plain" }) };
}

function placeChat(chat: Session, question: TrailSuggestion | undefined, input: BoardInput): Placed {
  const at = chatTimestamp(chat) ?? 0;
  const item: BoardChat = { kind: "chat", key: `chat:${chat.id}`, chat, question };
  const ask = chatAsk(chat, input);
  if (ask) return { section: "needsYou", rank: ask.rank, at, item };
  const fresh = question !== undefined || isBusy(chat, input.liveAgents) || !!input.unread?.[chat.id] || input.now - at < QUIET_AFTER_MS;
  return { section: fresh ? "loose" : "quiet", rank: 3, at, item };
}

/**
 * The sections, in order, empty ones dropped. Every chat in `chats` is in
 * exactly one place: under its trail, or on its own. `known` is every chat
 * the sidebar holds, so a pinned or filtered chat still counts for its trail.
 */
export function trailBoard(input: BoardInput, known: readonly Session[] = input.chats): BoardSection[] {
  const byId = new Map(known.map(chat => [chat.id, chat]));
  const shown = new Map(input.chats.map(chat => [chat.id, chat]));
  const questions = new Map((input.suggestions ?? []).map(question => [question.sessionId, question]));
  const placed: Placed[] = [];
  for (const trail of input.trails) {
    const mine = trail.sessionIds.flatMap(id => shown.get(id) ?? []);
    for (const chat of mine) shown.delete(chat.id);
    // An archived trail is only listed to give its chats a place.
    if (mine.length === 0 && (input.filtering || trail.archivedAt)) continue;
    placed.push(placeTrail(trail, trail.sessionIds.flatMap(id => byId.get(id) ?? []), mine, input));
  }
  for (const chat of shown.values()) placed.push(placeChat(chat, questions.get(chat.id), input));
  placed.sort((a, b) => a.rank - b.rank || b.at - a.at || a.item.key.localeCompare(b.item.key));
  return SECTIONS
    .map(({ key, label }) => ({ key, label, items: placed.filter(entry => entry.section === key).map(entry => entry.item) }))
    .filter(section => section.items.length > 0);
}

/** The words of a question under a chat. */
export function questionText(question: TrailSuggestion, chatTitle: (id: string) => string | undefined): string {
  if (question.trailId || !question.withSessionId) return `Part of “${question.title}”?`;
  return `Same work as “${chatTitle(question.withSessionId) ?? question.title}”?`;
}
