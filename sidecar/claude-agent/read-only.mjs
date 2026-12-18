import { realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";

const LOCAL_READ_TOOLS = ["Read", "Grep", "Glob", "Skill", "TodoWrite"];
const NETWORK_CAPABLE_TOOLS = ["Bash", "WebFetch", "WebSearch"];
const DIRECT_WRITE_TOOLS = ["Edit", "Write", "NotebookEdit", "Task"];
const READ_TOOL_VERBS = ["search", "read", "list", "get", "query", "fetch", "find"];
const MUTATION_WORDS = new Set([
  "add", "approve", "create", "delete", "edit", "merge", "patch", "post", "publish",
  "put", "reject", "remove", "send", "set", "update", "write",
]);

export function isMcpRead(toolName) {
  if (typeof toolName !== "string" || !toolName.startsWith("mcp__")) return false;
  const split = toolName.indexOf("__", "mcp__".length);
  if (split <= "mcp__".length) return false;
  const original = toolName.slice(split + 2);
  const bare = original.toLowerCase();
  if (original !== bare || bare.split(/[_-]/).some((word) => MUTATION_WORDS.has(word))) return false;
  return READ_TOOL_VERBS.some(
    (verb) => bare === verb || (bare.startsWith(verb) && ["_", "-"].includes(bare[verb.length])),
  );
}

function mcpServerName(toolName) {
  const split = toolName.indexOf("__", "mcp__".length);
  return split > "mcp__".length ? toolName.slice("mcp__".length, split) : null;
}

function decision(permissionDecision, permissionDecisionReason) {
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision,
      permissionDecisionReason,
    },
  };
}

export function isInsideOutputDir(filePath, outputDir) {
  if (typeof filePath !== "string" || !filePath.trim() || typeof outputDir !== "string" || !outputDir) return false;
  const root = resolve(outputDir);
  let realRoot = root;
  try { realRoot = realpathSync(root); } catch { return false; }
  const target = resolve(root, filePath);
  const inside = (base) => target === base || target.startsWith(base.endsWith(sep) ? base : base + sep);
  if (!inside(root) && !inside(realRoot)) return false;
  let probe = target;
  while (true) {
    try {
      const real = realpathSync(probe);
      return real === realRoot || real.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep);
    } catch {
      if (probe === root) return false;
      const parent = dirname(probe);
      if (parent === probe) return false;
      probe = parent;
    }
  }
}

export function makeReadOnlyHook({ networkAllowed = false, mcpServers = {}, outputDir = null } = {}) {
  const local = new Set(LOCAL_READ_TOOLS);
  const network = new Set(NETWORK_CAPABLE_TOOLS);
  const reviewedServers = new Set(Object.keys(mcpServers));
  return async function readOnlyPreToolUse(input = {}) {
    const toolName = input.tool_name;
    if (local.has(toolName)) {
      return decision("allow", `Bridge read-only policy allows ${toolName}`);
    }
    if (toolName === "Write" && outputDir) {
      const filePath = input.tool_input?.file_path;
      if (isInsideOutputDir(filePath, outputDir)) {
        return decision("allow", `Bridge read-only policy allows the assigned artifact ${filePath}`);
      }
      return decision("deny", `Bridge read-only policy denied a write outside the assigned output directory: ${filePath ?? "<missing>"}`);
    }
    if (networkAllowed && network.has(toolName)) {
      return decision("allow", `Bridge read-only network policy allows ${toolName}`);
    }
    if (networkAllowed && isMcpRead(toolName) && reviewedServers.has(mcpServerName(toolName))) {
      return decision("allow", `Bridge read-only policy allows reviewed MCP server read ${toolName}`);
    }
    const reason = network.has(toolName) || isMcpRead(toolName)
      ? `Bridge read-only policy denied ${toolName} because this task has no network authorization`
      : `Bridge read-only policy denied mutating or unknown tool ${toolName ?? "<missing>"}`;
    return decision("deny", reason);
  };
}

export function readOnlyOptions({ networkAllowed = false, mcpServers = {}, outputDir = null } = {}) {
  const tools = networkAllowed
    ? [...LOCAL_READ_TOOLS, ...NETWORK_CAPABLE_TOOLS]
    : [...LOCAL_READ_TOOLS];
  if (outputDir) tools.push("Write");
  const reviewedMcpServers = networkAllowed ? mcpServers : {};
  return {
    settingSources: ["user"],
    strictMcpConfig: true,
    mcpServers: reviewedMcpServers,
    plugins: [],
    permissionMode: "default",
    permissionPrompts: "none",
    tools,
    disallowedTools: DIRECT_WRITE_TOOLS.filter((tool) => !(tool === "Write" && outputDir)),
    hooks: {
      PreToolUse: [{ hooks: [makeReadOnlyHook({ networkAllowed, mcpServers: reviewedMcpServers, outputDir })] }],
    },
  };
}
