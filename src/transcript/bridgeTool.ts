import type { ConversationItem } from "./item";

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

// ACP agents (Cursor) title an MCP call by server and tool, e.g. "bridge: apps_draft".
const ACP_TITLE = /^\s*(?:mcp__)?bridge(?:\s*[:/.]\s*|_{1,2})([a-z_]+)\s*$/;

/** Which of Bridge's own `tools` this call is, as each agent names it: Claude, Codex, OpenCode, Cursor. */
export function bridgeTool<Tool extends string>(item: ConversationItem, tools: readonly Tool[]): Tool | undefined {
  if (item.type !== "activity" && item.type !== "artifact") return undefined;
  const data = item.data;
  const named = tools.find(tool => data.name === `mcp__bridge__${tool}`
    || (data.type === "mcpToolCall" && data.server === "bridge" && data.tool === tool)
    || data.tool === `bridge_${tool}`);
  if (named) return named;
  const acp = typeof item.title === "string" && object(data.update) !== undefined ? ACP_TITLE.exec(item.title) : null;
  return tools.find(tool => tool === acp?.[1]);
}

/** Every JSON object the call may have answered with. Streamed input is never among them; a failed call has none. */
export function bridgeToolAnswers(item: ConversationItem): Record<string, unknown>[] {
  if (item.status === "failed" || item.data.is_error === true) return [];
  const result = object(item.data.result);
  if (result?.isError === true) return [];
  const texts = (value: unknown) => typeof value === "string" ? [value] : Array.isArray(value) ? value.map(part => object(part)?.text) : [];
  // ACP (Cursor): the start frame stays under `update`, and the completion's
  // fields are merged into the item's root. The answer is a rawOutput or an
  // ACP text content block; tool input (`rawInput`) is never read.
  const acpNested = (value: unknown) => Array.isArray(value) ? value.map(part => object(object(part)?.content)?.text) : [];
  const fromAcp = (frame: Record<string, unknown> | undefined) => frame ? [
    frame.rawOutput, object(frame.rawOutput)?.structuredContent, ...texts(object(frame.rawOutput)?.content), ...acpNested(frame.content),
  ] : [];
  const start = object(item.data.update);
  const candidates = [result?.structuredContent, item.data.structuredContent, ...texts(result?.content),
    item.data.aggregatedOutput, ...texts(item.data.content), object(item.data.state)?.output,
    ...fromAcp(item.data), ...fromAcp(object(start?.update) ?? start)];
  return candidates.flatMap(value => {
    let parsed = value;
    if (typeof value === "string") { try { parsed = JSON.parse(value); } catch { return []; } }
    const answer = object(parsed);
    return answer ? [answer] : [];
  });
}

/** A `contentHash` as the core writes one. */
export const isContentHash = (value: unknown): value is string => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
