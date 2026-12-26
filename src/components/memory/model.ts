import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type { MemoryActivityEntry, MemoryRecord, MemoryStoryChat } from "../../types";

// What the Memory screens share: a memory's words, dates and lists. No React.

export const ACCOUNT_SCOPE = "account:local";
/** Mirrors the contract cap in bridge-protocol's memory messages. */
export const MAX_MEMORY_BODY_CHARS = 4000;

/**
 * How long a body is *to the ledger*: trimmed, counted in code points. A
 * JavaScript `.length` counts UTF-16 units, so an emoji would score two and a
 * trailing newline would score at all, and the screen would refuse bodies the
 * server accepts. Mirrors `require_body` in memory_ledger.
 */
export function bodyLength(text: string): number {
  return [...text.trim()].length;
}

export const KINDS = ["preference", "fact", "decision", "constraint"] as const;
export type Kind = typeof KINDS[number];
const KIND_LABEL: Record<Kind, string> = { preference: "Preference", fact: "Fact", decision: "Decision", constraint: "Constraint" };
const KIND_PLURAL: Record<Kind, string> = { preference: "Preferences", fact: "Facts", decision: "Decisions", constraint: "Constraints" };
export const kindLabel = (kind: string) => KIND_LABEL[kind as Kind] ?? kind;
export const kindPlural = (kind: string) => KIND_PLURAL[kind as Kind] ?? kind;
export const KIND_OPTIONS = KINDS.map(kind => ({ value: kind as string, label: KIND_LABEL[kind] }));

export type MemoryStatus = "active" | "proposed" | "expired";
/** What one list holds: the records read so far, how many there are, and
 *  whether more are left to read. */
export type MemoryList = { records: MemoryRecord[]; total: number; more: boolean };

/** Reads a list until it holds at least `want` records, or all of it. */
export async function readMemories(status: MemoryStatus, want = Infinity, scopeKey = ACCOUNT_SCOPE): Promise<MemoryList> {
  const records: MemoryRecord[] = [];
  let cursor: string | undefined;
  let total = 0;
  do {
    const page = await bridgeApi.listMemoryRecords(scopeKey, status === "active" ? undefined : status, cursor ? { cursor } : {});
    records.push(...page.records);
    total = page.total ?? records.length;
    cursor = page.nextCursor ?? undefined;
  } while (cursor && records.length < want);
  return { records, total, more: cursor !== undefined };
}

export const count = (total: number, one: string, many = `${one}s`) => `${total.toLocaleString()} ${total === 1 ? one : many}`;

/** "Aug 24", with the year once it is not this one. */
export function day(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  return at.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(at.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) });
}

/** The longest text a row shows as its title. */
const MAX_TITLE = 220;

/** A memory's text as one row title. `cut` says that some of it, or its line
 *  breaks, are only in the opened row. The title never changes with opening. */
export function rowTitle(body: string): { title: string; cut: boolean } {
  const text = body.trim();
  const line = text.replace(/\s+/g, " ");
  if ([...line].length <= MAX_TITLE) return { title: line, cut: text.includes("\n") };
  const start = [...line].slice(0, MAX_TITLE).join("");
  const space = start.lastIndexOf(" ");
  return { title: `${(space > MAX_TITLE / 2 ? start.slice(0, space) : start).trimEnd()}…`, cut: true };
}

/** Why it was saved, without the id of the message it cites. */
export const reasonOf = (record: MemoryRecord) => record.rationale?.replace(/^\[[^\]]*\]\s*/, "").trim() || undefined;

/** The key a row hides under. A waiting memory keeps its id once it is saved,
 *  so the two states hide apart. */
export const rowKey = (record: Pick<MemoryRecord, "id" | "status">) => record.status === "active" ? record.id : `${record.status}:${record.id}`;

export type SourceGroup = { key: string; title: string; at?: string; chat?: MemoryStoryChat; records: MemoryRecord[] };

/** Memories under the chat each came from, the newest chat first. What the
 *  person wrote stands under the day of the newest; a chat that is gone has no
 *  name and goes last. */
export function groupBySource(records: readonly MemoryRecord[], chats: ReadonlyMap<string, MemoryStoryChat>): SourceGroup[] {
  const groups = new Map<string, SourceGroup>();
  for (const record of records) {
    const chat = record.sourceSessionId ? chats.get(record.sourceSessionId) : undefined;
    const own = !chat && !record.sourceSessionId && record.provenance === "user_explicit";
    const key = chat ? chat.sessionId : own ? "own" : "gone";
    const group = groups.get(key) ?? { key, chat, title: chat ? chat.title : own ? "Added by you" : "From earlier chats", at: chat?.at, records: [] };
    if (own && (!group.at || record.createdAt > group.at)) group.at = record.createdAt;
    group.records.push(record);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
}

/** One line for a settled run: what it did, or why it did not. */
export function runDetail(entry: MemoryActivityEntry): string {
  if (entry.source === "retention") {
    return entry.detail === "unused_retired"
      ? `Retired ${count(entry.applied, "unused memory", "unused memories")}`
      : `${count(entry.applied, "memory", "memories")} nobody answered went away`;
  }
  if (entry.source === "extraction" && entry.detail === "nothing_new") return "Nothing new to read";
  if (entry.status !== "completed") {
    const status = `${entry.status.charAt(0).toUpperCase()}${entry.status.slice(1)}`;
    return entry.detail ? `${status}: ${friendlyError(entry.detail, "The memory job hit an error.")}` : status;
  }
  if (entry.source === "extraction") {
    const found = `Read a chat and found ${count(entry.applied, "new memory", "new memories")}`;
    return (entry.known ?? 0) > 0 ? `${found}, ${entry.known} already known` : found;
  }
  return `${entry.applied} applied, ${entry.refused} refused${entry.detail ? ` · ${entry.detail}` : ""}`;
}
