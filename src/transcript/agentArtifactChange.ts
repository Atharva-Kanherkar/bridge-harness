/**
 * Which transcript rows are Bridge's own `notes_share` or `notes_publish`
 * calls that left a sharing change waiting for the person (A6), and the id
 * of that change.
 *
 * Keyed on the server and tool, never on the harness, the way
 * `outgoing.ts` is: Claude names the tool `mcp__bridge__notes_share`, Codex
 * sends an `mcpToolCall` with `server: "bridge"`, and OpenCode names it
 * `bridge_notes_share`. Only Bridge's tool answer is read: text the model
 * wrote, or another server's tool of the same name, never makes a card.
 */

import type { ConversationItem } from "./item";

type Data = Record<string, unknown>;

const TOOLS = new Set(["notes_share", "notes_publish"]);
const APPROVAL_ID = /^achg_[0-9a-f]{32}$/;

const objectValue = (value: unknown): Data | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Data) : undefined;

function toolOf(data: Data): string | undefined {
  if (typeof data.name === "string" && data.name.startsWith("mcp__bridge__")) return data.name.slice("mcp__bridge__".length);
  if (data.type === "mcpToolCall") return data.server === "bridge" && typeof data.tool === "string" ? data.tool : undefined;
  if (typeof data.tool === "string" && data.tool.startsWith("bridge_")) return data.tool.slice("bridge_".length);
  return undefined;
}

/** Whether a tool row is Bridge's `notes_share` or `notes_publish`. */
export function isAgentSharingItem(item: ConversationItem): boolean {
  if (item.type !== "activity" && item.type !== "artifact") return false;
  const tool = toolOf(item.data);
  return tool !== undefined && TOOLS.has(tool);
}

function texts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.map(part => objectValue(part)?.text).filter((text): text is string => typeof text === "string");
}

/** Every place a harness may have put the tool's answer, most structured first. */
export function answers(item: ConversationItem): unknown[] {
  const data = item.data;
  const result = objectValue(data.result);
  const state = objectValue(data.state);
  return [
    result?.structuredContent,
    data.structuredContent,
    ...texts(result?.content),
    typeof data.aggregatedOutput === "string" ? data.aggregatedOutput : undefined,
    ...texts(data.content),
    typeof state?.output === "string" ? state.output : undefined,
  ];
}

export function parsed(value: unknown): Data | undefined {
  if (typeof value !== "string") return objectValue(value);
  try {
    return objectValue(JSON.parse(value));
  } catch {
    return undefined;
  }
}

/** The id of the sharing change a call left for the person, once the call has answered with one. */
export function agentSharingApprovalId(item: ConversationItem): string | undefined {
  if (!isAgentSharingItem(item)) return undefined;
  for (const candidate of answers(item)) {
    const answer = parsed(candidate);
    if (answer?.status === "needs_approval" && typeof answer.approvalId === "string" && APPROVAL_ID.test(answer.approvalId)) {
      return answer.approvalId;
    }
  }
  return undefined;
}
