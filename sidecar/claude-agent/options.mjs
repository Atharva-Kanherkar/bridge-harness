import { briefingOptions, isBriefing, wireServerName, workflowDeniedServers } from "./briefing.mjs";
import { readOnlyOptions } from "./read-only.mjs";

export const BRIDGE_READ_TOOLS = ["mcp__bridge__html_preview", "mcp__bridge__html_render", "mcp__bridge__notes_search", "mcp__bridge__notes_read", "mcp__bridge__memory_search", "mcp__bridge__settings_read", "mcp__bridge__chats_search", "mcp__bridge__chats_read", "mcp__bridge__chats_history", "mcp__bridge__artifacts_list", "mcp__bridge__artifacts_open", "mcp__bridge__notes_comments_read", "mcp__bridge__device_list", "mcp__bridge__device_screenshot", "mcp__bridge__device_ui", "mcp__bridge__device_logs"];
export const BRIDGE_ORG_READ_TOOLS = ["mcp__bridge-org__org_overview", "mcp__bridge-org__list_people", "mcp__bridge-org__person_usage", "mcp__bridge-org__team_usage", "mcp__bridge-org__repository_usage", "mcp__bridge-org__plan_pressure", "mcp__bridge-org__seats", "mcp__bridge-org__decisions", "mcp__bridge-org__sessions", "mcp__bridge-org__search_prompts", "mcp__bridge-org__sql_select"];
export const BRIDGE_ORG_REVIEWED_TOOLS = ["mcp__bridge-org__playbook_propose"];
export const BRIDGE_REVIEWED_TOOLS = ["mcp__bridge__memory_propose", "mcp__bridge__outgoing_draft", "mcp__bridge__apps_draft", "mcp__bridge__apps_open"];
export const BRIDGE_PREFERENCE_TOOLS = ["mcp__bridge__settings_change"];

export const BRIDGE_TOP_LEVEL_TOOLS = ["mcp__bridge__apps_draft", "mcp__bridge__apps_open", "mcp__bridge__settings_read", "mcp__bridge__settings_change", "mcp__bridge__chats_search", "mcp__bridge__chats_read", "mcp__bridge__chats_history", "mcp__bridge__notes_publish", "mcp__bridge__notes_share"];

const TOP_LEVEL_REASONS = {
  mcp__bridge__apps_draft: "Only the chat itself drafts a personal app; report back to it instead.",
  mcp__bridge__apps_open: "Only the chat itself opens a personal app for the person; report back to it instead.",
  mcp__bridge__settings_read: "Only the chat itself changes Bridge's settings; report back to it instead.",
  mcp__bridge__settings_change: "Only the chat itself changes Bridge's settings; report back to it instead.",
  mcp__bridge__chats_search: "Only the chat itself reads the person's other chats; ask it for what you need from them.",
  mcp__bridge__chats_read: "Only the chat itself reads the person's other chats; ask it for what you need from them.",
  mcp__bridge__chats_history: "Only the chat itself reads its own earlier history; ask it for what you need from it.",
  mcp__bridge__notes_publish: "Only the chat itself publishes a page; report back to it instead.",
  mcp__bridge__notes_share: "Only the chat itself shares a page; report back to it instead.",
};

const BRIDGE_ORG_TOP_LEVEL_REASON = "Only the chat itself reads the organization's data; ask it for what you need.";

export function makeTopLevelOnlyHook() {
  const guarded = new Set(BRIDGE_TOP_LEVEL_TOOLS);
  return async function topLevelOnlyPreToolUse(input = {}) {
    if (!input.agent_id) return { continue: true };
    const reason = guarded.has(input.tool_name)
      ? TOP_LEVEL_REASONS[input.tool_name]
      : typeof input.tool_name === "string" && input.tool_name.startsWith("mcp__bridge-org__")
      ? BRIDGE_ORG_TOP_LEVEL_REASON
      : null;
    if (!reason) return { continue: true };
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    };
  };
}

export function connectorReadPolicy({ writeMode, networkAllowed = false, mcpServers = {} } = {}) {
  switch (writeMode) {
    case "ReadOnly": {
      const projected = new Set(Object.keys(mcpServers ?? {}));
      return (server) => Boolean(networkAllowed) && projected.has(wireServerName(server));
    }
    case "Shared":
    case "Isolated":
      return () => false;
    case "Full":
    default:
      return () => true;
  }
}

export function permissionOptions(mode, networkAllowed = false, mcpServers = {}, outputDir = null) {
  switch (mode) {
    case "ReadOnly":
      return readOnlyOptions({ networkAllowed, mcpServers, outputDir });
    case "Shared":
    case "Isolated": {
      const allowedTools = [
        ...(mcpServers.bridge ? [...BRIDGE_READ_TOOLS, ...BRIDGE_REVIEWED_TOOLS, ...BRIDGE_PREFERENCE_TOOLS] : []),
        ...(mcpServers["bridge-org"] ? [...BRIDGE_ORG_READ_TOOLS, ...BRIDGE_ORG_REVIEWED_TOOLS] : []),
      ];
      return allowedTools.length
        ? { permissionMode: "acceptEdits", allowedTools }
        : { permissionMode: "acceptEdits" };
    }
    case "Full":
    default:
      return {
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
      };
  }
}

const SDK_EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

export function sdkEffort(effort) {
  const value = typeof effort === "string" ? effort.trim().toLowerCase() : "";
  return SDK_EFFORT_LEVELS.has(value) ? value : null;
}

export function sdkFlagSettings({ effort = null, speed = null } = {}) {
  const settings = {};
  const chosen = typeof speed === "string" ? speed.trim().toLowerCase() : "";
  if (chosen === "fast") settings.fastMode = true;
  else if (chosen === "standard") settings.fastMode = false;
  if (typeof effort === "string" && effort.trim().toLowerCase() === "ultracode") settings.ultracode = true;
  return Object.keys(settings).length ? settings : null;
}

const isBridgeServer = (name) => {
  const lower = name.trim().toLowerCase();
  return lower === "bridge" || lower === "bridge-org";
};

export function chatToolSelection(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const names = (list) => [...new Set((Array.isArray(list) ? list : []).filter((name) => typeof name === "string" && name))];
  return {
    skills: Array.isArray(value.skills) ? names(value.skills) : null,
    deniedMcpServers: names(value.deniedMcpServers).filter((name) => !isBridgeServer(name)),
    connectorsOff: value.connectorsOff === true,
  };
}

export function withDeniedServers(settings, names = []) {
  const existing = Array.isArray(settings?.deniedMcpServers) ? settings.deniedMcpServers : [];
  const denied = new Set(existing.map((entry) => entry?.serverName));
  const added = [];
  for (const name of names) {
    if (typeof name !== "string" || !name || denied.has(name) || isBridgeServer(name)) continue;
    denied.add(name);
    added.push({ serverName: name });
  }
  return added.length ? { ...settings, deniedMcpServers: [...existing, ...added] } : settings;
}

export const WORKTREE_WORKFLOW_TOOLS = [
  "Bash", "BashOutput", "KillShell", "Monitor", "TaskStop", "TaskOutput",
  "Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep", "LS",
  "TodoWrite", "WebFetch", "WebSearch", "Skill", "ToolSearch",
];

export const WORKFLOW_ESCAPE_TOOLS = [
  "Task", "Agent", "SendMessage", "ListAgents", "RemoteTrigger", "PushNotification", "Workflow",
  "CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "PublishPlugin", "ShareOnboardingGuide",
  "DesignSync", "EnterWorktree", "ExitWorktree",
];

function worktreeWorkflowOptions() {
  const escapes = new Set(WORKFLOW_ESCAPE_TOOLS);
  return {
    ...permissionOptions("Isolated"),
    settingSources: ["user"],
    skills: "all",
    plugins: [],
    mcpServers: {},
    strictMcpConfig: true,
    tools: WORKTREE_WORKFLOW_TOOLS,
    disallowedTools: ["mcp__*", "Task", "Agent"],
    hooks: {
      PreToolUse: [{ hooks: [async (input = {}) => (input.tool_name?.startsWith("mcp__") || escapes.has(input.tool_name)) ? {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "Worktree workflows cannot use connectors or delegate to native agents.",
        },
      } : { continue: true }] }],
    },
  };
}

function connectorsOffOptions() {
  return {
    strictMcpConfig: true,
    mcpServers: {},
    disallowedTools: ["mcp__*", ...WORKFLOW_ESCAPE_TOOLS.filter((name) => name !== "Task" && name !== "Agent")],
  };
}

export function buildOptions({ sessionId, model, cwd, resume, instructions, writeMode, networkAllowed = false, outputDir = null, plugins = [], mcpServers = {}, briefing = null, effort = null, speed = null, projectTrusted = false, toolSelection = null, incognito = false }, ask = null) {
  const selection = isBriefing({ briefing }) ? null : chatToolSelection(toolSelection);
  const authority = briefing?.workflow?.worktree === true
    ? worktreeWorkflowOptions()
    : isBriefing({ briefing })
    ? briefingOptions(briefing, mcpServers, ask, projectTrusted)
    : {
        settingSources: projectTrusted ? ["user", "project", "local"] : ["user"],
        skills: selection?.skills ?? "all",
        strictMcpConfig: false,
        mcpServers,
        plugins: plugins.map(plugin => typeof plugin === "string"
          ? { type: "local", path: plugin, skipMcpDiscovery: true }
          : { type: "local", ...plugin }),
        ...permissionOptions(writeMode, networkAllowed, mcpServers, outputDir),
        ...(selection?.connectorsOff ? connectorsOffOptions() : {}),
      };
  if (!isBriefing({ briefing }) && (mcpServers.bridge || mcpServers["bridge-org"])) {
    const existing = authority.hooks ?? {};
    authority.hooks = { ...existing, PreToolUse: [...(existing.PreToolUse ?? []), { hooks: [makeTopLevelOnlyHook()] }] };
  }
  const resolvedEffort = sdkEffort(effort);
  const flagSettings = withDeniedServers(sdkFlagSettings({ effort, speed }), [
    ...(selection?.deniedMcpServers ?? []),
    ...workflowDeniedServers(briefing, mcpServers),
  ]);
  const toolless = isBriefing({ briefing }) && briefing.toolless === true;
  const ephemeral = (isBriefing({ briefing }) && briefing.ephemeral === true) || incognito === true;
  const budget = briefing?.workflow?.budget ?? (isBriefing({ briefing }) ? briefing.budget : null);
  return {
    ...(resolvedEffort ? { effort: resolvedEffort } : {}),
    ...(model ? { model } : {}),
    ...(cwd ? { cwd } : {}),
    ...(resume && sessionId ? { resume: sessionId } : sessionId ? { sessionId } : {}),
    includePartialMessages: true,
    forwardSubagentText: true,
    perTaskStopAffordance: true,
    ...(instructions
      ? { systemPrompt: toolless ? instructions : { type: "preset", preset: "claude_code", append: instructions } }
      : {}),
    ...authority,
    ...(budget?.maxTurns != null ? { maxTurns: budget.maxTurns } : {}),
    ...(budget?.costCeilingMicrousd != null ? { maxBudgetUsd: budget.costCeilingMicrousd / 1_000_000 } : {}),
    ...(toolless ? { tools: [] } : {}),
    ...(ephemeral ? { persistSession: false } : {}),
    ...(flagSettings ? { settings: flagSettings } : {}),
  };
}

export function catalogOptions() {
  return { settingSources: [], strictMcpConfig: true, mcpServers: {}, plugins: [], tools: [] };
}
