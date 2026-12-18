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

function answers(item: ConversationItem): unknown[] {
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

function parsed(value: unknown): Data | undefined {
  if (typeof value !== "string") return objectValue(value);
  try {
    return objectValue(JSON.parse(value));
  } catch {
    return undefined;
  }
}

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
