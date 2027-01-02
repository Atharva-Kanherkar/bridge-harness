/**
 * Harness-agnostic reader for Bridge-owned MCP tool calls (`bridge` and
 * `bridge-org`).
 *
 * `bridge-core` stamps canonical `data.bridgeMcp = { server, tool, arguments? }`
 * once at event ingestion so every transcript feature (`html_render`,
 * `outgoing_draft`, `apps_draft`/`apps_open`, `themes_draft`, `notes_share`/
 * `notes_publish`, and `bridge-org` approvals) works identically across every
 * current and future harness. Historical persisted rows without `data.bridgeMcp`
 * fall back through the same strict extractor.
 */

import type { ConversationItem } from "./item";

const BRIDGE_SERVERS = ["bridge-org", "bridge"] as const;
export type BridgeMcpServer = (typeof BRIDGE_SERVERS)[number];

export interface BridgeMcpCall {
  server: BridgeMcpServer;
  tool: string;
  arguments?: Record<string, unknown>;
}

const VALID_TOOL = /^[a-z][a-z0-9_]*$/;

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function parsedObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    try {
      return object(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  return object(value);
}

function isBridgeServer(value: unknown): value is BridgeMcpServer {
  return typeof value === "string" && (BRIDGE_SERVERS as readonly string[]).includes(value);
}

function firstString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function firstObject(obj: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> | undefined {
  for (const key of keys) {
    const parsed = parsedObject(obj[key]);
    if (parsed) return parsed;
  }
  return undefined;
}

function explicitServer(obj: Record<string, unknown>): string | undefined {
  return firstString(obj, ["server", "serverName", "server_name", "ServerName"]);
}

function explicitTool(obj: Record<string, unknown>): string | undefined {
  return firstString(obj, ["tool", "toolName", "tool_name", "ToolName"]);
}

function hasCommandInput(value: unknown): boolean {
  const obj = parsedObject(value);
  return obj !== undefined && ("CommandLine" in obj || "command" in obj || "commandLine" in obj);
}

/**
 * Whether the value is a call to somebody else's server. It takes a server and
 * a tool: a Bridge tool may have a `server` argument of its own.
 */
function namesOtherServer(value: unknown): boolean {
  const obj = parsedObject(value);
  if (!obj || explicitTool(obj) === undefined) return false;
  const server = explicitServer(obj);
  return server !== undefined && !isBridgeServer(server);
}

function fromStructuredWrapper(value: unknown): BridgeMcpCall | undefined {
  const obj = parsedObject(value);
  if (!obj || hasCommandInput(obj)) return undefined;
  const server = explicitServer(obj);
  if (!isBridgeServer(server)) return undefined;
  const tool = explicitTool(obj);
  if (!tool || !VALID_TOOL.test(tool)) return undefined;
  const args = firstObject(obj, ["arguments", "Arguments", "args", "input"]);
  return args ? { server, tool, arguments: args } : { server, tool };
}

function parseAcpTitle(title: string): { server: BridgeMcpServer; tool: string } | undefined {
  const trimmed = title.trim();
  const rest = trimmed.startsWith("mcp__") ? trimmed.slice(5) : trimmed;
  for (const server of BRIDGE_SERVERS) {
    if (!rest.startsWith(server)) continue;
    const afterServer = rest.slice(server.length);
    let tool: string | undefined;
    if (afterServer.startsWith("__")) {
      tool = afterServer.slice(2);
    } else if (afterServer.startsWith("_")) {
      tool = afterServer.slice(1);
    } else {
      const sepTrimmed = afterServer.trimStart();
      if (sepTrimmed.startsWith(":") || sepTrimmed.startsWith("/") || sepTrimmed.startsWith(".")) {
        tool = sepTrimmed.slice(1).trimStart();
      }
    }
    if (tool && VALID_TOOL.test(tool)) return { server, tool };
  }
  return undefined;
}

/** Extract canonical `{ server, tool, arguments? }` for a Bridge MCP call from any harness. */
export function bridgeMcpCall(data: Record<string, unknown>, title?: string): BridgeMcpCall | undefined {
  const canonical = object(data.bridgeMcp);
  if (canonical && isBridgeServer(canonical.server) && typeof canonical.tool === "string" && VALID_TOOL.test(canonical.tool)) {
    const args = parsedObject(canonical.arguments);
    return args ? { server: canonical.server, tool: canonical.tool, arguments: args } : { server: canonical.server, tool: canonical.tool };
  }

  if (hasCommandInput(data) || namesOtherServer(data)) return undefined;

  const update = object(data.update);
  const innerUpdate = object(update?.update);
  const rawInputs = [data.rawInput, update?.rawInput, innerUpdate?.rawInput];

  if (typeof data.name === "string") {
    for (const server of BRIDGE_SERVERS) {
      const prefix = `mcp__${server}__`;
      if (data.name.startsWith(prefix)) {
        const tool = data.name.slice(prefix.length);
        if (VALID_TOOL.test(tool)) {
          const args = parsedObject(data.input);
          return args ? { server, tool, arguments: args } : { server, tool };
        }
      }
    }
  }

  const rootStructured = fromStructuredWrapper(data);
  if (rootStructured) return rootStructured;

  if (typeof data.tool === "string") {
    for (const server of BRIDGE_SERVERS) {
      const prefix = `${server}_`;
      if (data.tool.startsWith(prefix)) {
        const tool = data.tool.slice(prefix.length);
        if (VALID_TOOL.test(tool)) {
          const args = parsedObject(object(data.state)?.input) ?? parsedObject(data.input);
          return args ? { server, tool, arguments: args } : { server, tool };
        }
      }
    }
  }

  for (const raw of rawInputs) {
    const wrapped = fromStructuredWrapper(raw);
    if (wrapped) return wrapped;
  }

  const isAcp = update !== undefined || typeof data.sessionUpdate === "string";
  if (isAcp && !rawInputs.some(raw => hasCommandInput(raw) || namesOtherServer(raw))) {
    const titleCandidates = [title, typeof data.title === "string" ? data.title : undefined, typeof update?.title === "string" ? update.title : undefined];
    for (const candidate of titleCandidates) {
      if (!candidate) continue;
      const parsed = parseAcpTitle(candidate);
      if (parsed) {
        const args = rawInputs.map(parsedObject).find((entry): entry is Record<string, unknown> => entry !== undefined);
        return args ? { ...parsed, arguments: args } : parsed;
      }
    }
  }

  return undefined;
}

/** Which of Bridge's own `tools` a tool-data bag names on `server`. */
export function bridgeToolData<Tool extends string>(
  data: Record<string, unknown>,
  tools: readonly Tool[],
  server: BridgeMcpServer = "bridge",
  title?: string,
): Tool | undefined {
  const call = bridgeMcpCall(data, title);
  if (!call || call.server !== server) return undefined;
  return tools.find(tool => tool === call.tool);
}

/** Which of Bridge's own `tools` this conversation item is on `server`. */
export function bridgeTool<Tool extends string>(
  item: ConversationItem,
  tools: readonly Tool[],
  server: BridgeMcpServer = "bridge",
): Tool | undefined {
  if (item.type !== "activity" && item.type !== "artifact") return undefined;
  return bridgeToolData(item.data, tools, server, item.title);
}

/** The canonical arguments object a Bridge MCP call carried, if present. */
export function bridgeToolArguments(
  item: ConversationItem,
  server?: BridgeMcpServer,
): Record<string, unknown> | undefined {
  const call = bridgeMcpCall(item.data, item.title);
  if (!call || (server && call.server !== server)) return undefined;
  return call.arguments;
}

/** Whether any harness reported this Bridge MCP call as failed or errored. */
export function bridgeToolFailed(item: ConversationItem): boolean {
  const data = item.data;
  if (item.status === "failed" || data.is_error === true) return true;
  const result = object(data.result);
  const state = object(data.state);
  const start = object(data.update);
  const acpFrame = object(start?.update) ?? start;
  return result?.isError === true
    || state?.status === "error"
    || object(data.error) !== undefined
    || object(data.rawOutput)?.isError === true
    || object(acpFrame?.rawOutput)?.isError === true;
}

/** Whether this Bridge MCP call has reached a settled completed status. */
export function bridgeToolSettled(item: ConversationItem): boolean {
  return item.status === "completed" || object(item.data.state)?.status === "completed";
}

function contentTexts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (!Array.isArray(value)) return [];
  return value.map(part => object(part)?.text).filter((text): text is string => typeof text === "string");
}

function joinedContentText(value: unknown): string | undefined {
  const parts = contentTexts(value);
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function acpNestedTexts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(part => object(object(part)?.content)?.text)
    .filter((text): text is string => typeof text === "string");
}

function acpFrames(item: ConversationItem): (Record<string, unknown> | undefined)[] {
  const start = object(item.data.update);
  return [item.data, object(start?.update) ?? start];
}

/** Every JSON object the call may have answered with. Streamed input is never among them; a failed call has none. */
export function bridgeToolAnswers(item: ConversationItem): Record<string, unknown>[] {
  if (bridgeToolFailed(item)) return [];
  const data = item.data;
  const result = object(data.result);
  const fromAcp = (frame: Record<string, unknown> | undefined) => frame ? [
    frame.rawOutput,
    object(frame.rawOutput)?.structuredContent,
    ...contentTexts(object(frame.rawOutput)?.content),
    ...acpNestedTexts(frame.content),
  ] : [];
  const candidates = [
    result?.structuredContent,
    data.structuredContent,
    ...contentTexts(result?.content),
    data.aggregatedOutput,
    ...contentTexts(data.content),
    object(data.state)?.output,
    ...acpFrames(item).flatMap(fromAcp),
  ];
  return candidates.flatMap(value => {
    const answer = parsedObject(value);
    return answer ? [answer] : [];
  });
}

/** Non-empty trimmed text outputs (and optionally error/fallback text) returned by a Bridge MCP call. */
export function bridgeToolTextOutputs(
  item: ConversationItem,
  options?: { includeErrors?: boolean; includeItemText?: boolean },
): string[] {
  const data = item.data;
  const result = object(data.result);
  const state = object(data.state);
  const fromAcpText = (frame: Record<string, unknown> | undefined): (string | undefined)[] => {
    if (!frame) return [];
    const rawOut = object(frame.rawOutput);
    return [
      typeof frame.rawOutput === "string" ? frame.rawOutput : undefined,
      joinedContentText(rawOut?.content),
      typeof rawOut?.output === "string" ? rawOut.output : undefined,
      typeof rawOut?.text === "string" ? rawOut.text : undefined,
      ...acpNestedTexts(frame.content),
      ...(options?.includeErrors ? [typeof rawOut?.error === "string" ? rawOut.error : undefined] : []),
    ];
  };
  const raw = [
    typeof data.aggregatedOutput === "string" ? data.aggregatedOutput : undefined,
    joinedContentText(data.content),
    joinedContentText(result?.content),
    typeof state?.output === "string" ? state.output : undefined,
    ...acpFrames(item).flatMap(fromAcpText),
    ...(options?.includeErrors ? [
      typeof state?.error === "string" ? state.error : undefined,
      typeof object(data.error)?.message === "string" ? (object(data.error)!.message as string) : undefined,
    ] : []),
    ...(options?.includeItemText ? [item.text || undefined] : []),
  ];
  return raw
    .map(value => (typeof value === "string" ? value.trim() : ""))
    .filter(value => value.length > 0);
}

/** A `contentHash` as the core writes one. */
export const isContentHash = (value: unknown): value is string => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
