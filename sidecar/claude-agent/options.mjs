import { briefingOptions, isBriefing, wireServerName, workflowDeniedServers } from "./briefing.mjs";
import { readOnlyOptions } from "./read-only.mjs";

/** The `bridge` server's tools that only read or display. */
export const BRIDGE_READ_TOOLS = ["mcp__bridge__html_preview", "mcp__bridge__html_render", "mcp__bridge__notes_search", "mcp__bridge__notes_read", "mcp__bridge__memory_search", "mcp__bridge__settings_read", "mcp__bridge__themes_read", "mcp__bridge__chats_search", "mcp__bridge__chats_read", "mcp__bridge__chats_history", "mcp__bridge__artifacts_list", "mcp__bridge__artifacts_open", "mcp__bridge__notes_comments_read", "mcp__bridge__device_list", "mcp__bridge__device_screenshot", "mcp__bridge__device_ui", "mcp__bridge__device_logs", "mcp__bridge__slack_channels", "mcp__bridge__slack_messages"];
/** The `bridge-org` server's read-only tools: scoped by Bridge Cloud to the signed-in person. */
export const BRIDGE_ORG_READ_TOOLS = ["mcp__bridge-org__org_overview", "mcp__bridge-org__list_people", "mcp__bridge-org__person_usage", "mcp__bridge-org__team_usage", "mcp__bridge-org__repository_usage", "mcp__bridge-org__plan_pressure", "mcp__bridge-org__seats", "mcp__bridge-org__decisions", "mcp__bridge-org__sessions", "mcp__bridge-org__search_prompts", "mcp__bridge-org__sql_select"];
/** The `bridge` server's tools whose only effect waits for the person's review:
 *  a memory proposal changes nothing until they approve it in Bridge, a
 *  drafted message is a card the person edits and sends themselves, and a
 *  drafted theme is a card they try and save. */
/** bridge-org tools that only leave a draft the person sends or discards in Bridge. */
/** bridge-org write tools only propose: Bridge shows the person a card and sends nothing until they approve it. */
export const BRIDGE_ORG_REVIEWED_TOOLS = ["mcp__bridge-org__playbook_propose", "mcp__bridge-org__policy_change", "mcp__bridge-org__team_create", "mcp__bridge-org__team_member_add", "mcp__bridge-org__member_invite", "mcp__bridge-org__budget_create", "mcp__bridge-org__decision_approve"];
export const BRIDGE_REVIEWED_TOOLS = ["mcp__bridge__memory_propose", "mcp__bridge__outgoing_draft", "mcp__bridge__apps_draft", "mcp__bridge__apps_open", "mcp__bridge__themes_draft"];
/** Bridge's own settings, changed at the person's request: the theme, how
 *  chats show thinking, what a new chat starts on. The catalog cannot widen
 *  what an agent may do (no access, permissions, keys or budgets), every
 *  change shows in the transcript and is undone the same way, so asking first
 *  would only turn "make the theme light" into a refusal. */
export const BRIDGE_PREFERENCE_TOOLS = ["mcp__bridge__settings_change"];

/** Bridge tools only the chat itself may call. A Claude-native subagent
 *  inherits the parent's MCP tools and the root chat's token, so the core
 *  cannot tell its calls apart; the sidecar can, by the hook input's agent_id. */
export const BRIDGE_TOP_LEVEL_TOOLS = ["mcp__bridge__apps_draft", "mcp__bridge__apps_open", "mcp__bridge__settings_read", "mcp__bridge__settings_change", "mcp__bridge__themes_read", "mcp__bridge__themes_draft", "mcp__bridge__chats_search", "mcp__bridge__chats_read", "mcp__bridge__chats_history", "mcp__bridge__notes_publish", "mcp__bridge__notes_share"];

/** Why a subagent is refused each top-level-only tool. */
const TOP_LEVEL_REASONS = {
  mcp__bridge__apps_draft: "Only the chat itself drafts a personal app; report back to it instead.",
  mcp__bridge__apps_open: "Only the chat itself opens a personal app for the person; report back to it instead.",
  mcp__bridge__settings_read: "Only the chat itself changes Bridge's settings; report back to it instead.",
  mcp__bridge__settings_change: "Only the chat itself changes Bridge's settings; report back to it instead.",
  mcp__bridge__themes_read: "Only the chat itself proposes themes for Bridge; report back to it instead.",
  mcp__bridge__themes_draft: "Only the chat itself proposes themes for Bridge; report back to it instead.",
  mcp__bridge__chats_search: "Only the chat itself reads the person's other chats; ask it for what you need from them.",
  mcp__bridge__chats_read: "Only the chat itself reads the person's other chats; ask it for what you need from them.",
  mcp__bridge__chats_history: "Only the chat itself reads its own earlier history; ask it for what you need from it.",
  mcp__bridge__notes_publish: "Only the chat itself publishes a page; report back to it instead.",
  mcp__bridge__notes_share: "Only the chat itself shares a page; report back to it instead.",
};

const BRIDGE_ORG_TOP_LEVEL_REASON = "Only the chat itself reads the organization's data; ask it for what you need.";

/** PreToolUse runs before the allowlist and before bypass mode, so this holds
 *  in every write mode. agent_id is present only on a subagent's calls. */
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

/**
 * Whether this launch lets the model itself call a read on `server`, decided
 * exactly as `permissionOptions` decides it. Personal-app previews call MCP
 * with no permission check, so they ask this first: a preview must never read
 * where the person's chosen mode would refuse the model.
 */
export function connectorReadPolicy({ writeMode, networkAllowed = false, mcpServers = {} } = {}) {
  switch (writeMode) {
    case "ReadOnly": {
      // Mirrors makeReadOnlyHook: network authority, and only projected servers.
      const projected = new Set(Object.keys(mcpServers ?? {}));
      return (server) => Boolean(networkAllowed) && projected.has(wireServerName(server));
    }
    case "Shared":
    case "Isolated":
      // No Claude prompt is ever shown, so a third-party MCP call is refused.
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
      // Bridge renders no Claude permission prompt, so anything that needs one
      // is refused outright. Bridge's own read-only tools change nothing and
      // run, and so does a memory proposal, which Bridge itself puts in front
      // of the person, and a change to Bridge's own settings; notes writes
      // stay refused until Bridge asks for them.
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

// Effort levels the Claude Agent SDK's `Options.effort` accepts. Bridge routes
// an effort per session; anything outside this set (e.g. Codex's `ultra`) is
// dropped so the SDK falls back to the model's own default rather than erroring.
const SDK_EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

export function sdkEffort(effort) {
  const value = typeof effort === "string" ? effort.trim().toLowerCase() : "";
  return SDK_EFFORT_LEVELS.has(value) ? value : null;
}

/** Claude Code's flag-tier settings for a chat's speed and ultracode. Fast
 * mode needs an explicit opt-in from an SDK host (`fastMode` in these flag
 * settings; without it the CLI reports `sdk_opt_in_required`). Ultracode is
 * offered as an effort level, the way `/effort ultracode` sets it, and runs at
 * the model's default effort. Bridge only sends either when the model's
 * catalog row offered it. */
export function sdkFlagSettings({ effort = null, speed = null } = {}) {
  const settings = {};
  const chosen = typeof speed === "string" ? speed.trim().toLowerCase() : "";
  if (chosen === "fast") settings.fastMode = true;
  // An explicit standard outranks a `fastMode` saved in the user's own
  // settings by an interactive `/fast`: flag settings sit above them.
  else if (chosen === "standard") settings.fastMode = false;
  if (typeof effort === "string" && effort.trim().toLowerCase() === "ultracode") settings.ultracode = true;
  return Object.keys(settings).length ? settings : null;
}

const isBridgeServer = (name) => {
  const lower = name.trim().toLowerCase();
  return lower === "bridge" || lower === "bridge-org";
};

/** The tool choice of a chat, as Rust sends it: the servers to deny and the
 * skills to keep. `skills` is null when the chat keeps every skill. A choice
 * can only remove, so a value of the wrong shape counts as no choice. */
export function chatToolSelection(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const names = (list) => [...new Set((Array.isArray(list) ? list : []).filter((name) => typeof name === "string" && name))];
  return {
    skills: Array.isArray(value.skills) ? names(value.skills) : null,
    // The Bridge server stays attached, whatever the choice says.
    deniedMcpServers: names(value.deniedMcpServers).filter((name) => !isBridgeServer(name)),
    // An unattended run in a sandbox: no connector starts at all.
    connectorsOff: value.connectorsOff === true,
  };
}

/** Add servers to the flag-tier `deniedMcpServers`. The result is a union:
 * each entry that is there stays, so no choice can remove a deny. The deny
 * matches the display name of a server and stops it before it starts. */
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

/** The built-in tools a worktree workflow keeps: reading, editing and running
 * code in its own worktree. An allow-list, so a built-in Claude Code adds
 * later is absent until someone decides it belongs in an unattended code job.
 * A name this Claude Code does not have is ignored. */
export const WORKTREE_WORKFLOW_TOOLS = [
  "Bash", "BashOutput", "KillShell", "Monitor", "TaskStop", "TaskOutput",
  "Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep", "LS",
  "TodoWrite", "WebFetch", "WebSearch", "Skill", "ToolSearch",
];

/** Built-ins an unattended run must never reach: they delegate, message
 * other sessions, act on the account remotely, schedule more work, publish,
 * or move the run out of its worktree. Several run without a permission
 * prompt, so the hook refuses them even if a future option lets one in. */
export const WORKFLOW_ESCAPE_TOOLS = [
  "Task", "Agent", "SendMessage", "ListAgents", "RemoteTrigger", "PushNotification", "Workflow",
  "CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "PublishPlugin", "ShareOnboardingGuide",
  "DesignSync", "EnterWorktree", "ExitWorktree",
];

const PUBLISHES = /\bgit\b[^\n;|&]*\s(?:commit|push)\b|\bgh\s+(?:pr|api|release|repo)\b/;

const decided = (permissionDecision, permissionDecisionReason) => ({
  continue: true,
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision, permissionDecisionReason },
});

/** Nobody is there to answer a question, so a command that the sandbox would
 * stop fails, and a Mac without a sandbox runs none. The person's settings stay
 * out: their allow rules and excluded commands would open it again. */
const jobSandbox = (cwd) => ({
  enabled: true,
  failIfUnavailable: true,
  autoAllowBashIfSandboxed: true,
  allowUnsandboxedCommands: false,
  network: { allowedDomains: [], strictAllowlist: true },
  filesystem: {
    denyRead: [
      "~/.ssh", "~/.aws", "~/.gnupg", "~/.kube", "~/.docker", "~/.azure", "~/.config/gh", "~/.config/gcloud",
      "~/.netrc", "~/.npmrc", "~/.git-credentials", "~/.cargo/credentials.toml", "~/.claude", "~/.codex",
      "~/Library/Keychains", "~/Library/Application Support", "~/Library/Messages", "~/Library/Mail",
    ],
    // Bridge keeps worktrees under Application Support.
    allowRead: cwd ? [cwd] : [],
  },
});

/** PreToolUse runs before user allow rules, including on native subagents.
 * File and shell tools keep Isolated permissions; MCP is always refused. */
function worktreeWorkflowOptions(sandboxed, cwd) {
  const escapes = new Set(WORKFLOW_ESCAPE_TOOLS);
  return {
    ...permissionOptions("Isolated"),
    ...(sandboxed ? { sandbox: jobSandbox(cwd), settingSources: [] } : { settingSources: ["user"] }),
    skills: "all",
    plugins: [],
    mcpServers: {},
    strictMcpConfig: true,
    tools: WORKTREE_WORKFLOW_TOOLS,
    disallowedTools: ["mcp__*", "Task", "Agent"],
    hooks: {
      PreToolUse: [{ hooks: [async (input = {}) => {
        if (input.tool_name?.startsWith("mcp__") || escapes.has(input.tool_name)) {
          return decided("deny", "Worktree workflows cannot use connectors or delegate to native agents.");
        }
        if (!sandboxed || input.tool_name !== "Bash") return { continue: true };
        // The sandbox holds every command, so the question Claude Code still
        // asks about one it cannot parse, such as `echo $?`, adds nothing.
        return PUBLISHES.test(input.tool_input?.command ?? "")
          ? decided("deny", "Bridge commits, pushes and opens the draft pull request when this job ends. Leave your changes in the folder and finish the report.")
          : decided("allow", "Runs in the job's sandbox.");
      }] }],
    },
  };
}

/** What a run in its own sandbox leaves out: every MCP server, whatever the
 * person's settings name, and the built-ins that reach other sessions, the
 * account or the person. Its own subagents stay. */
function connectorsOffOptions() {
  return {
    strictMcpConfig: true,
    mcpServers: {},
    disallowedTools: ["mcp__*", ...WORKFLOW_ESCAPE_TOOLS.filter((name) => name !== "Task" && name !== "Agent")],
  };
}

export function buildOptions({ sessionId, model, cwd, resume, instructions, writeMode, networkAllowed = false, outputDir = null, plugins = [], mcpServers = {}, briefing = null, effort = null, speed = null, projectTrusted = false, toolSelection = null, incognito = false, forkFrom = null }, ask = null, commitRules = null, sessionFrame = null) {
  // Only a chat applies its tool choice. A briefing or a workflow keeps the
  // authority that Bridge compiled for it.
  const selection = isBriefing({ briefing }) ? null : chatToolSelection(toolSelection);
  // A briefing run replaces the permission half of these options wholesale. It is
  // not a stricter write mode, so it does not layer on top of one — see
  // briefing.mjs and bridge-core/src/briefing_policy.rs.
  const authority = briefing?.workflow?.worktree === true
    ? worktreeWorkflowOptions(briefing.workflow.sandbox === true, cwd)
    : isBriefing({ briefing })
    ? briefingOptions(briefing, mcpServers, ask, projectTrusted)
    : {
        // User settings are required for user skills, commands, agents, and native
        // connector sign-in. Bridge's PreToolUse hook remains authoritative for
        // read-only workers even when user permissions contain broader allows.
        // A folder's own settings can run commands and widen permissions, so
        // they load only for a folder Claude Code trusts (see trust.mjs).
        settingSources: projectTrusted ? ["user", "project", "local"] : ["user"],
        // A list gives `Skill(<name>)` allow rules, each narrower than the
        // `Skill` rule of "all". An empty list gives no Skill rule.
        skills: selection?.skills ?? "all",
        strictMcpConfig: false,
        mcpServers,
        // Keep plugin skills/commands/agents, but fail closed on plugin-bundled
        // MCP servers: their OAuth context is not transferable to this SDK query.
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
  // A chat's team rules, checked again at `git commit` and `gh pr create`
  // (commit-rules.mjs): the first commit a rule covers is denied once with
  // the rules, so the agent checks before it commits; the retry runs.
  if (!isBriefing({ briefing }) && commitRules?.hook) {
    const existing = authority.hooks ?? {};
    authority.hooks = { ...existing, PreToolUse: [...(existing.PreToolUse ?? []), { matcher: "Bash", hooks: [commitRules.hook] }] };
  }
  // The rules and memories a compaction drops, put back before the turn goes
  // on (session-frame.mjs).
  if (!isBriefing({ briefing }) && sessionFrame?.hook) {
    authority.hooks = { ...(authority.hooks ?? {}), SessionStart: [{ hooks: [sessionFrame.hook] }] };
  }
  // Reasoning effort is handled natively by the SDK; low/medium are honoured
  // rather than dropped the way the old thinking-budget mapping dropped them.
  const resolvedEffort = sdkEffort(effort);
  const flagSettings = withDeniedServers(sdkFlagSettings({ effort, speed }), [
    ...(selection?.deniedMcpServers ?? []),
    ...workflowDeniedServers(briefing, mcpServers),
  ]);
  // A toolless briefing answers from text alone: no tool definitions are sent
  // at all, and its instructions replace the coding preset instead of riding
  // on it. Rust only sets this for a policy with an empty scope, and the
  // briefing gate still stands behind it.
  const toolless = isBriefing({ briefing }) && briefing.toolless === true;
  // A hidden one-turn run (connector ingress and render, a workflow draft)
  // is never resumed, so Claude Code writes no transcript for it. Without
  // this every poll left a session folder behind.
  // An incognito chat is the person's own: Bridge erases its copy when the
  // chat ends, and Claude Code keeps none to begin with.
  const ephemeral = (isBriefing({ briefing }) && briefing.ephemeral === true) || incognito === true;
  // A workflow's own budget, or any other briefing's ceilings.
  const budget = briefing?.workflow?.budget ?? (isBriefing({ briefing }) ? briefing.budget : null);
  return {
    ...(resolvedEffort ? { effort: resolvedEffort } : {}),
    ...(model ? { model } : {}),
    ...(cwd ? { cwd } : {}),
    ...(forkFrom && sessionId
      ? { resume: forkFrom, forkSession: true, sessionId }
      : resume && sessionId ? { resume: sessionId } : sessionId ? { sessionId } : {}),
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

// Discovery needs model metadata only, not a project's hooks, plugins or MCP startup.
export function catalogOptions() {
  return { settingSources: [], strictMcpConfig: true, mcpServers: {}, plugins: [], tools: [] };
}
