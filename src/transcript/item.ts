import type { ToolCallDisplay } from "./toolCall";

export type ConversationItemType =
  | "message" | "reasoning" | "activity" | "plan" | "auto-plan" | "approval" | "permission"
  | "question" | "error" | "diff" | "artifact" | "delegation" | "checkpoint"
  | "compaction" | "context-compacted" | "branch-summary" | "model-change"
  | "raw";

export interface ConversationItem {
  key: string;
  type: ConversationItemType;
  eventId: number;
  role?: string;
  status?: string;
  title?: string;
  text: string;
  data: Record<string, unknown>;
  sequence: number;
  turn: number;
  entryId?: string;
  createdAt?: string;
  itemId?: string;
  callId?: string;
  identity?: string;
  harness?: string;
  tool?: ToolCallDisplay;
}

export function itemSignature(item: ConversationItem): string {
  return [
    item.identity ?? item.key,
    item.type,
    item.status ?? "",
    item.harness ?? "",
    item.text.length,
    item.title ?? "",
    item.eventId,
    item.sequence,
    item.turn,
    item.tool?.status ?? "",
    item.tool?.durationMs ?? "",
    item.tool?.progress ?? "",
    item.tool?.stopFailedAt ?? "",
    item.tool?.background ?? false,
    item.tool?.passive ?? false,
    item.tool?.statusLabel ?? "",
  ].join("\u0000");
}

export interface SubagentSource {
  sessionId: string;
  agent?: string;
  title?: string;
}

export function subagentSource(item: Pick<ConversationItem, "data">): SubagentSource | undefined {
  const raw = item.data.subagent;
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.sessionId !== "string" || record.sessionId === "") return undefined;
  return {
    sessionId: record.sessionId,
    agent: typeof record.agent === "string" && record.agent !== "" ? record.agent : undefined,
    title: typeof record.title === "string" && record.title !== "" ? record.title : undefined,
  };
}

export function subagentLabel(item: Pick<ConversationItem, "data">): string | undefined {
  const source = subagentSource(item);
  if (!source) return undefined;
  return source.agent ?? source.title ?? "subagent";
}

export function sameItem(left: ConversationItem, right: ConversationItem): boolean {
  return left === right || itemSignature(left) === itemSignature(right);
}

export function sameItems(left: readonly ConversationItem[], right: readonly ConversationItem[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  return left.every((item, index) => sameItem(item, right[index]));
}

const IDENTITY_KEYS = ["itemId", "planId", "runId", "approvalId", "requestId", "questionId"] as const;

const INTERACTION_TYPES: ReadonlySet<ConversationItemType> = new Set(["approval", "permission", "question"]);

export function itemIdentity(item: Pick<ConversationItem, "data" | "entryId" | "eventId" | "type" | "itemId">): string {
  if (INTERACTION_TYPES.has(item.type)) return `${item.type}:${item.eventId}`;
  if (typeof item.itemId === "string" && item.itemId) return item.itemId;
  for (const key of IDENTITY_KEYS) {
    const value = item.data[key];
    if (typeof value === "string" && value) return value;
  }
  return item.entryId ? `entry:${item.entryId}` : `${item.type}:${item.eventId}`;
}
