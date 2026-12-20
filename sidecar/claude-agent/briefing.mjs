import { isDeepStrictEqual } from "node:util";

function deny(message, toolUseID) {
  return { behavior: "deny", message, ...(toolUseID ? { toolUseID } : {}) };
}

function allow(toolUseID) {
  return { behavior: "allow", ...(toolUseID ? { toolUseID } : {}) };
}

const READ_TOOL_VERBS = new Set(["search", "read", "list", "get", "query", "fetch", "find"]);
const MUTATION_WORDS = new Set([
  "add", "approve", "archive", "ban", "create", "delete", "destroy", "edit", "invite", "kick",
  "merge", "patch", "post", "publish", "put", "reject", "remove", "rename", "schedule", "send",
  "set", "update", "upload", "write",
]);

export function isReadToolName(name) {
  if (typeof name !== "string" || !/^[a-z0-9_-]{1,64}$/.test(name)) return false;
  const words = name.split(/[_-]/);
  return !words.some(word => MUTATION_WORDS.has(word)) && words.some(word => READ_TOOL_VERBS.has(word));
}

export function wireServerName(server) {
  return String(server).replace(/[^A-Za-z0-9_-]/g, "_");
}

function splitWireName(toolName) {
  if (!toolName.startsWith("mcp__")) return null;
  const rest = toolName.slice("mcp__".length);
  const split = rest.indexOf("__");
  if (split <= 0) return null;
  const server = rest.slice(0, split);
  const original = rest.slice(split + 2);
  if (!original) return null;
  return { server, bare: original, words: original.split(/[_-]/), lowercase: original === original.toLowerCase() };
}

function isScopedRead(toolName, readScopeServers) {
  if (!readScopeServers.size) return false;
  const parts = splitWireName(toolName);
  if (!parts?.lowercase || !readScopeServers.has(parts.server)) return false;
  if (parts.words.some((word) => MUTATION_WORDS.has(word))) return false;
  return parts.words.some((word) => READ_TOOL_VERBS.has(word));
}

function isApprovedAction(toolName, actionScope) {
  if (!actionScope) return false;
  const parts = splitWireName(toolName);
  if (!parts?.lowercase || parts.server !== actionScope.server) return false;
  if (parts.words.some((word) => actionScope.forbiddenWords.has(word))) return false;
  return parts.words.some((word) => actionScope.permittedWords.has(word));
}

export function makeBriefingGate({
  allowedTools = [],
  readScopeServers = [],
  actionScope = null,
  exactAction = null,
  maxArgumentBytes = 8192,
} = {}) {
  const reviewed = new Set(allowedTools);
  const scoped = new Set(readScopeServers.map(wireServerName));
  const action = actionScope
    ? {
        server: wireServerName(actionScope.server),
        permittedWords: new Set(actionScope.permittedWords ?? []),
        forbiddenWords: new Set(actionScope.forbiddenWords ?? []),
      }
    : null;
  let consumed = false;
  return async function canUseTool(toolName, input, options = {}) {
    const toolUseID = options?.toolUseID;
    if (exactAction) {
      if (consumed || toolName !== exactAction.tool || !isDeepStrictEqual(input, exactAction.arguments)) {
        return deny("this call does not match the one-use approved destination and payload", toolUseID);
      }
      if (Buffer.byteLength(JSON.stringify(input), "utf8") > maxArgumentBytes) return deny("approved arguments exceed the limit", toolUseID);
      consumed = true;
      return allow(toolUseID);
    }
    if (
      !reviewed.has(toolName) &&
      !isScopedRead(toolName, scoped) &&
      !isApprovedAction(toolName, action)
    ) {
      return deny(
        `\`${toolName}\` is not one of the reviewed connector reads for this briefing run`,
        toolUseID,
      );
    }
    let bytes;
    try {
      bytes = Buffer.byteLength(JSON.stringify(input ?? {}), "utf8");
    } catch {
      return deny(`the arguments for \`${toolName}\` could not be measured`, toolUseID);
    }
    if (bytes > maxArgumentBytes) {
      return deny(
        `the arguments for \`${toolName}\` are ${bytes} bytes, over the ${maxArgumentBytes}-byte limit`,
        toolUseID,
      );
    }
    return allow(toolUseID);
  };
}

export function makeWorkflowGate({ servers = [], maxArgumentBytes = 8192, ask = null } = {}) {
  const byWire = new Map(servers.map((server) => [server.wire, server]));
  return async function canUseTool(toolName, input, options = {}) {
    const toolUseID = options?.toolUseID;
    const parts = splitWireName(toolName);
    const server = parts ? byWire.get(parts.server) : undefined;
    if (!server) {
      return deny(`\`${toolName}\` is not a connector this workflow may use`, toolUseID);
    }
    let bytes;
    try {
      bytes = Buffer.byteLength(JSON.stringify(input ?? {}), "utf8");
    } catch {
      return deny(`the arguments for \`${toolName}\` could not be measured`, toolUseID);
    }
    if (bytes > maxArgumentBytes) {
      return deny(`the arguments for \`${toolName}\` are ${bytes} bytes, over the ${maxArgumentBytes}-byte limit`, toolUseID);
    }
    const isRead = parts.lowercase
      && !parts.words.some((word) => MUTATION_WORDS.has(word))
      && parts.words.some((word) => READ_TOOL_VERBS.has(word));
    if (isRead && server.read) return allow(toolUseID);
    if (server.write === "ask" && typeof ask === "function") {
      const behavior = await ask(toolName, input, toolUseID);
      return behavior === "allow"
        ? allow(toolUseID)
        : deny(`\`${toolName}\` was not approved for this run`, toolUseID);
    }
    return deny(`\`${toolName}\` is not granted to this workflow`, toolUseID);
  };
}

export function isDirectCall(briefing) {
  return briefing?.directCall === true && Boolean(briefing?.exactAction);
}

export function loadsConnectorsNatively(briefing) {
  return briefing?.nativeConnectors === true || isDirectCall(briefing) || isAppRuntime(briefing);
}

export function isAppRuntime(briefing) {
  return typeof briefing?.appRuntime?.server === "string" && briefing.appRuntime.server.length > 0;
}

export function briefingOptions(briefing, mcpServers = {}, ask = null, projectTrusted = false) {
  if (briefing?.workflow) return workflowOptions(briefing, mcpServers, ask);
  const allowedServers = new Set([
    ...(briefing?.allowedServers ?? []),
    ...(briefing?.readScopeServers ?? []),
    ...(briefing?.actionScope ? [briefing.actionScope.server] : []),
    ...(isAppRuntime(briefing) ? [briefing.appRuntime.server] : []),
  ]);
  const native = loadsConnectorsNatively(briefing);
  const scopedMcpServers = Object.fromEntries(
    Object.entries(mcpServers).filter(([name]) => allowedServers.has(name) && !(native && name.startsWith("claude.ai "))),
  );
  return {
    permissionMode: "default",
    tools: [],
    disallowedTools: briefing?.deniedBuiltins ?? [],
    canUseTool: makeBriefingGate({
      allowedTools: briefing?.allowedTools ?? [],
      readScopeServers: briefing?.readScopeServers ?? [],
      actionScope: briefing?.actionScope ?? null,
      exactAction: briefing?.exactAction ?? null,
      maxArgumentBytes: briefing?.maxArgumentBytes,
    }),
    strictMcpConfig: !native,
    mcpServers: scopedMcpServers,
    settingSources: isAppRuntime(briefing) ? (projectTrusted ? ["user", "project", "local"] : ["user"]) : [],
    plugins: [],
  };
}

export function isAccountConnector(name) {
  return typeof name === "string" && name.startsWith("claude.ai ");
}

function connectorWorkflow(briefing) {
  return Boolean(briefing?.workflow) && briefing.workflow.worktree !== true;
}

export function workflowGrantedServers(briefing) {
  return connectorWorkflow(briefing) ? (briefing.workflow.servers ?? []).map((server) => server.key) : [];
}

export function workflowAccountServers(briefing) {
  return workflowGrantedServers(briefing).filter(isAccountConnector);
}

export function workflowDeniedServers(briefing, mcpServers = {}) {
  if (!connectorWorkflow(briefing)) return [];
  const granted = new Set(workflowGrantedServers(briefing));
  return Object.keys(mcpServers ?? {}).filter((name) => !granted.has(name));
}

function workflowOptions(briefing, mcpServers, ask) {
  const servers = briefing.workflow.servers ?? [];
  const keys = new Set(servers.map((server) => server.key));
  const native = servers.some((server) => isAccountConnector(server.key));
  return {
    permissionMode: "default",
    tools: [],
    disallowedTools: briefing.deniedBuiltins ?? [],
    canUseTool: makeWorkflowGate({ servers, maxArgumentBytes: briefing.maxArgumentBytes, ask }),
    strictMcpConfig: !native,
    mcpServers: Object.fromEntries(Object.entries(mcpServers).filter(([name]) => keys.has(name) && !isAccountConnector(name))),
    settingSources: [],
    plugins: [],
  };
}

export function connectorsToAwait(briefing) {
  if (briefing?.workflow) {
    return { granted: workflowGrantedServers(briefing), waitFor: workflowAccountServers(briefing) };
  }
  if (briefing?.nativeConnectors !== true || isDirectCall(briefing) || isAppRuntime(briefing)) {
    return { granted: [], waitFor: [] };
  }
  const granted = [...new Set([
    ...(briefing.allowedServers ?? []),
    ...(briefing.readScopeServers ?? []),
    ...(briefing.actionScope ? [briefing.actionScope.server] : []),
  ])];
  return { granted, waitFor: granted.filter(isAccountConnector) };
}

export function isBriefing(config) {
  return Boolean(config?.briefing);
}
