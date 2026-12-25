//! Briefing authority: what a model may touch while reading connected tools.
//!
//! This is deliberately not a rung on [`crate::delegation::WriteMode`]. A write
//! mode answers "how much of the filesystem may this agent change", and every
//! rung of it still assumes an agent doing work on a repository with a human
//! nearby. A briefing run is the opposite situation: nobody is watching, and the
//! text coming back from a connector is untrusted and may be asking for a shell.
//!
//! So authority here is deny-by-construction. Nothing is available until Bridge
//! supplies an exact reviewed tool identity, and the built-in families a coding
//! agent would normally want are refused by name as well, so a refusal can say
//! which liability it refused rather than only "not on the list".
//!
//! Every way this can fail to be safe resolves to [`BriefingUnsupported`], which
//! carries a reason. An unknown adapter, an uncertified provider version, a
//! permission representation nothing here recognizes, an ambiguous tool name — all
//! of them fail closed and say so. None of them is a silent `false`.

use bridge_protocol::messages as wire;
use serde::{Deserialize, Serialize};

use crate::delegation::WriteMode;

/// One family of built-in tools a briefing run must never reach.
///
/// Two vocabularies, deliberately separate. `identities` are the exact names the
/// provider uses, and are the only thing handed to an SDK deny-list — a name in
/// the wrong case is not a tool identity, so it would silently strip nothing.
/// `aliases` are extra spellings matched only when explaining a refusal, where
/// being generous costs nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DeniedFamily {
    pub family: &'static str,
    /// Exact provider tool identities. Cased as the provider cases them.
    pub identities: &'static [&'static str],
    /// Additional spellings recognized when naming a refusal. Never sent anywhere.
    pub aliases: &'static [&'static str],
}

/// Built-in tool families a briefing run must never reach.
///
/// This list does not do the securing — [`BriefingRuntimePolicy::decide`] denies
/// anything not explicitly allowed, so a family missing from here is still
/// refused. It exists so a refusal can name the liability, and so each adapter has
/// exact identities to hand its provider as an explicit deny-list.
pub const DENIED_BUILTIN_FAMILIES: &[DeniedFamily] = &[
    DeniedFamily {
        family: "filesystem",
        identities: &["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "LS"],
        aliases: &[],
    },
    DeniedFamily {
        family: "search",
        identities: &["Grep"],
        aliases: &["rg", "ripgrep"],
    },
    DeniedFamily {
        family: "shell",
        identities: &["Bash", "BashOutput", "KillShell"],
        aliases: &["sh", "zsh", "shell", "exec", "execute", "run"],
    },
    DeniedFamily {
        family: "web",
        identities: &["WebFetch", "WebSearch"],
        aliases: &["fetch", "browse", "browser"],
    },
    DeniedFamily {
        family: "skill",
        identities: &["Skill", "SlashCommand"],
        aliases: &[],
    },
    DeniedFamily {
        family: "subagent",
        identities: &["Task"],
        aliases: &["agent", "spawn", "delegate"],
    },
    DeniedFamily {
        // The provider-specific identities vary, so this family leans on
        // deny-by-default and carries spellings only for a legible refusal.
        family: "computer_use",
        identities: &[],
        aliases: &["computer", "screenshot", "mouse", "keyboard"],
    },
];

/// An exact connector tool identity, as reviewed and supplied by Bridge.
///
/// Compared exactly: not by prefix, not case-insensitively, not as a pattern. A
/// reviewed `search` does not admit `search_and_update`, and the difference
/// between the two is the entire point of the review.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BriefingToolIdentity {
    /// The connector instance the tool belongs to.
    pub server: String,
    /// The tool's name as that connector publishes it.
    pub tool: String,
}

impl BriefingToolIdentity {
    /// The MCP wire name providers use for this identity. Bridge stores the
    /// identity; each adapter renders it into its own vocabulary, so the policy
    /// itself stays provider-neutral.
    pub fn wire_name(&self) -> String {
        format!("mcp__{}__{}", self.server, self.tool)
    }
}

/// Why briefing is not available. Every variant carries something a human can
/// read, because "unsupported" with no reason is indistinguishable from a bug.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum BriefingUnsupported {
    /// An adapter id with no entry in the built-in contract table.
    UnknownAdapter { adapter: String },
    /// A known adapter that cannot enforce this authority.
    AdapterCannotEnforce { adapter: String, reason: String },
    /// The provider is not the version the conformance suite certified.
    UncertifiedProviderVersion {
        adapter: String,
        found: String,
        certified: String,
    },
    /// A permission shape the policy compiler does not understand. Never read as
    /// "no restrictions".
    UnrecognizedPermissionRepresentation { adapter: String, detail: String },
    /// Two reviewed identities render to the same wire name, so neither can be
    /// matched exactly.
    AmbiguousToolNames { name: String },
    /// The tools a provider presents are not the ones the policy was compiled
    /// against.
    ToolListDrift { expected: String, presented: String },
    /// The policy itself does not describe a safe run.
    MalformedPolicy { detail: String },
    /// Briefing asked for a writable tree. Not merged down to read-only — a
    /// caller that asked for both does not agree with itself.
    WritableWorkspaceRequested { write_mode: String },
}

impl BriefingUnsupported {
    /// One line, for an event payload or a log.
    pub fn reason(&self) -> String {
        match self {
            Self::UnknownAdapter { adapter } => {
                format!("`{adapter}` has no built-in briefing contract, so it cannot be trusted with one")
            }
            Self::AdapterCannotEnforce { adapter, reason } => {
                format!("`{adapter}` cannot enforce briefing authority: {reason}")
            }
            Self::UncertifiedProviderVersion { adapter, found, certified } => format!(
                "`{adapter}` reports version `{found}`, but the conformance suite certified `{certified}`"
            ),
            Self::UnrecognizedPermissionRepresentation { adapter, detail } => format!(
                "`{adapter}` described its permissions in a shape Bridge does not recognize: {detail}"
            ),
            Self::AmbiguousToolNames { name } => {
                format!("two reviewed tools both present as `{name}`, so neither can be matched exactly")
            }
            Self::ToolListDrift { expected, presented } => format!(
                "the provider presented a different tool list than the policy was compiled against (expected {expected}, got {presented})"
            ),
            Self::MalformedPolicy { detail } => format!("the briefing policy is not usable: {detail}"),
            Self::WritableWorkspaceRequested { write_mode } => format!(
                "briefing was requested alongside write mode `{write_mode}`, which would give it a writable tree"
            ),
        }
    }
}

/// Why one tool call was refused.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum BriefingDenial {
    /// A built-in family briefing never gets, named so the refusal is legible.
    BuiltInFamily { family: String, tool: String },
    /// Not among the reviewed identities. The default answer.
    NotReviewed { tool: String },
    /// Arguments too large to dispatch. Checked before the call goes out, since
    /// the cost of an oversized argument is paid by whoever receives it.
    ArgumentsTooLarge { tool: String, bytes: usize, limit: usize },
}

impl BriefingDenial {
    pub fn reason(&self) -> String {
        match self {
            Self::BuiltInFamily { family, tool } => {
                format!("`{tool}` is a {family} tool, which a briefing run never gets")
            }
            Self::NotReviewed { tool } => {
                format!("`{tool}` is not one of the reviewed connector reads for this run")
            }
            Self::ArgumentsTooLarge { tool, bytes, limit } => {
                format!("the arguments for `{tool}` are {bytes} bytes, over the {limit}-byte limit")
            }
        }
    }
}

/// What may happen to one tool call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToolDecision {
    Allow,
    Deny(BriefingDenial),
}

impl ToolDecision {
    pub fn is_allowed(&self) -> bool {
        matches!(self, Self::Allow)
    }
}

/// The authority one briefing run executes under.
///
/// Built by [`Self::compile`], which is the only way to get one: the checks it
/// performs are what make the resulting value safe to hand to an adapter.
///
/// Deliberately **not** `Deserialize`. Serde would be a second constructor that
/// fills these fields straight from JSON, running none of those checks — an
/// unreviewed allowlist arriving as if it had been compiled. A caller that needs to
/// persist authority stores the inputs and calls [`Self::compile`] again, because
/// recompiling is the only thing that can re-run the checks. `Serialize` is kept
/// for diagnostics, which cannot construct anything.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefingRuntimePolicy {
    /// Reviewed identities, sorted and deduplicated by [`Self::compile`].
    allowed: Vec<BriefingToolIdentity>,
    /// The run's ceilings, from the settings slice 1 contracted.
    limits: wire::WorkBriefLimits,
    /// Largest argument payload one call may carry.
    max_argument_bytes: usize,
    /// The tool list this policy was compiled against, so drift is detectable
    /// rather than something the run discovers by succeeding at the wrong thing.
    compiled_against: Vec<String>,
    /// The one write this policy authorises, when it authorises one at all.
    ///
    /// `None` for every briefing and every connector *read* run — those are
    /// read-only and the verb rule above is the whole story. `Some` only for a
    /// connector **action** run, which is reached exclusively through
    /// `connector_runs::authorize`, i.e. after a human approved the literal text
    /// that will be sent. Without this, `compile_scoped`'s mutation-word ban
    /// denies `slack_send_message` and an approved reply silently never sends.
    action_scope: Option<ActionScope>,
    /// Servers whose **read-verb** tools are allowed without per-identity review.
    ///
    /// The harness-run briefing's mode: Bridge holds no tool inventory there —
    /// the harness's own MCP configuration decides what exists — so the scope
    /// names servers, and the verb rule below decides which of their tools are
    /// reads. Empty under [`Self::compile`], whose exact-identity semantics are
    /// unchanged; only [`Self::compile_scoped`] populates it.
    read_scope_servers: Vec<String>,
    /// No tools exist at all: the provider is sent no tool definitions and
    /// the harness's own coding preset is replaced by the run's instructions.
    /// Only [`Self::compile_toolless`] sets it, and only with an empty scope,
    /// so it can narrow a run and never widen one.
    toolless: bool,
    /// Bridge's own tools by exact name. Only [`Self::compile_bridge_tools`]
    /// sets it.
    bridge_tools: bool,
    /// A workflow run's servers. Only [`Self::compile_workflow`] sets it, and
    /// the sidecar then asks Bridge before any call that is not a read on a
    /// read-granted server, so a write is decided in Rust, call by call.
    workflow_servers: Option<Vec<WorkflowServerScope>>,
    /// A workflow with Isolated file access and no connector authority.
    /// Only `compile_worktree_workflow` sets this; ordinary briefings still
    /// refuse writable workspaces.
    workflow_worktree: bool,
    /// Shell commands run in the OS sandbox, without a question and without a
    /// way out of it. Only [`Self::compile_sandboxed_job`] sets it.
    sandboxed_commands: bool,
    exact_action: Option<(String, serde_json::Value)>,
    /// The exact action runs through the harness's own MCP client with no
    /// model turn. Only `into_direct_call` sets it.
    direct_call: bool,
    /// The harness loads its claude.ai connectors itself, with the account's
    /// own sign-in, instead of receiving explicit copies. Changes how a server
    /// is reached, never what the gate allows.
    native_connectors: bool,
    /// A hidden one-turn run nobody resumes: Claude Code writes no transcript.
    ephemeral: bool,
    /// A personal-app connection runtime: a turnless launch whose only
    /// authority is app control (inventory and reads) on this one server.
    /// Only [`Self::compile_app_runtime`] sets it.
    app_runtime: Option<String>,
}

/// One connector server a workflow run may reach.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowServerScope {
    /// The server's id in the harness's configuration (`claude.ai Slack`).
    pub key: String,
    /// The segment the harness puts in tool names (`claude_ai_Slack`).
    pub wire: String,
    pub read: bool,
    /// `"ask"` or `"never"`.
    pub write: &'static str,
}

/// What a single approved connector action is allowed to do.
///
/// Deliberately an enum of *intents* rather than a tool name: Bridge holds no
/// inventory of the harness's tools, so it cannot name `slack_send_message`. It
/// can say "this run was approved to reply, and nothing else".
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionIntent {
    Post,
    Upload,
    Reply,
    React,
}

impl ActionIntent {
    /// Mutation words a run carrying this intent may call. Narrow on purpose:
    /// `Reply` cannot react and `React` cannot send.
    pub fn permitted_words(self) -> &'static [&'static str] {
        match self {
            Self::Post | Self::Reply => &["send", "post", "reply"],
            Self::Upload => &["upload"],
            Self::React => &["add", "react"],
        }
    }
}

/// One server, one intent. Both must match for a mutation to be allowed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct ActionScope {
    server: String,
    intent: ActionIntent,
}

/// Words that are never permitted by an action scope, whatever the intent.
///
/// An approval is for sending a message, so a tool that also deletes, merges, or
/// approves something is not the tool that approval covered. Checked *after* the
/// intent words so a name containing both loses.
const ACTION_FORBIDDEN_WORDS: &[&str] = &[
    "approve", "delete", "destroy", "edit", "merge", "patch", "publish", "put", "reject",
    "remove", "set", "update", "write",
];

/// The verbs that make a connector tool a read under a scoped policy.
///
/// Matched as a **word**, anywhere in the name — not as a prefix. MCP servers
/// conventionally namespace their tools by server first (`slack_read_thread`,
/// `slack_search_public_and_private`), so a prefix rule recognises none of them
/// and a scoped policy that looked correct denied every real connector read.
///
/// Fail closed remains the rule: a name is a read only if it carries one of
/// these words *and* none of [`MUTATION_TOOL_WORDS`], which is checked first.
pub const READ_TOOL_VERBS: &[&str] = &["search", "read", "list", "get", "query", "fetch", "find"];

/// Words that disqualify a name from ever being a read, whatever else it says.
///
/// Broader than the verbs a tool might use to mutate: anything here is an effect
/// nobody reviewing a *read* policy agreed to, so a compound name carrying one
/// loses even if it also carries `get` or `list`.
const MUTATION_TOOL_WORDS: &[&str] = &[
    "add", "approve", "archive", "ban", "create", "delete", "destroy", "edit", "invite", "kick",
    "merge", "patch", "post", "publish", "put", "reject", "remove", "rename", "schedule", "send",
    "set", "update", "upload", "write",
];

/// Is this bare tool name (the segment after `mcp__<server>__`) a read?
///
/// The one vocabulary every unattended runner classifies by; workflows use it
/// too, so a tool is never a read in one gate and a write in another.
pub fn is_read_tool_name(tool: &str) -> bool {
    is_read_verb_tool(tool)
}

fn is_read_verb_tool(tool: &str) -> bool {
    let lowered = tool.to_lowercase();
    if lowered != tool {
        return false;
    }
    let words: Vec<&str> = lowered.split(['_', '-']).collect();
    if words.iter().any(|word| MUTATION_TOOL_WORDS.contains(word)) {
        return false;
    }
    words.iter().any(|word| READ_TOOL_VERBS.contains(word))
}

/// Does this bare tool name carry the intent's verb and nothing forbidden?
///
/// Word-wise rather than substring: `send_message` matches `send`, and
/// `resend_all` does not, because the second is not the tool anybody approved.
fn permits_action(tool: &str, intent: ActionIntent) -> bool {
    let lowered = tool.to_lowercase();
    if lowered != tool {
        return false;
    }
    let words: Vec<&str> = lowered.split(['_', '-']).collect();
    if words.iter().any(|word| ACTION_FORBIDDEN_WORDS.contains(word)) {
        return false;
    }
    words.iter().any(|word| intent.permitted_words().contains(word))
}

/// Split a provider wire name into its `mcp__<server>__<tool>` parts.
fn split_wire_name(tool: &str) -> Option<(&str, &str)> {
    let rest = tool.strip_prefix("mcp__")?;
    let (server, bare) = rest.split_once("__")?;
    (!server.is_empty() && !bare.is_empty()).then_some((server, bare))
}

/// Default ceiling on one call's arguments. Generous for a connector query,
/// nowhere near enough to smuggle a payload through.
pub const DEFAULT_MAX_ARGUMENT_BYTES: usize = 8 * 1024;

impl BriefingRuntimePolicy {
    /// Compile reviewed identities into an enforceable policy.
    ///
    /// `presented` is the tool list the provider actually offers. It is recorded
    /// so a later run can detect drift, and checked now so a policy naming a tool
    /// the provider does not have is a refusal rather than a surprise.
    pub fn compile(
        allowed: Vec<BriefingToolIdentity>,
        limits: wire::WorkBriefLimits,
        presented: &[String],
    ) -> Result<Self, BriefingUnsupported> {
        if limits.max_wall_seconds <= 0 || limits.max_turns <= 0 || limits.max_tool_calls <= 0 {
            return Err(BriefingUnsupported::MalformedPolicy {
                detail: format!(
                    "limits must all be positive (wall {}s, turns {}, tool calls {})",
                    limits.max_wall_seconds, limits.max_turns, limits.max_tool_calls
                ),
            });
        }

        let mut sorted = allowed;
        sorted.sort();
        sorted.dedup();

        for identity in &sorted {
            if identity.server.trim().is_empty() || identity.tool.trim().is_empty() {
                return Err(BriefingUnsupported::MalformedPolicy {
                    detail: "a reviewed identity has an empty server or tool name".into(),
                });
            }
        }

        // Exact matching is only meaningful if the rendered names are unique.
        let mut names: Vec<String> = sorted.iter().map(BriefingToolIdentity::wire_name).collect();
        names.sort();
        if let Some(duplicate) = first_duplicate(&names) {
            return Err(BriefingUnsupported::AmbiguousToolNames { name: duplicate });
        }

        // A reviewed tool the provider does not present cannot be called, and a
        // policy that believes otherwise is one nobody has checked. Not guarded on
        // `presented` being non-empty: reviewing tools in against a provider that
        // offers none is exactly the case that must not compile.
        if let Some(missing) = names.iter().find(|name| !presented.contains(name)) {
            return Err(BriefingUnsupported::ToolListDrift {
                expected: missing.clone(),
                presented: format!("a list of {} that does not contain it", presented.len()),
            });
        }

        let mut compiled_against = presented.to_vec();
        compiled_against.sort();
        Ok(Self {
            allowed: sorted,
            limits,
            max_argument_bytes: DEFAULT_MAX_ARGUMENT_BYTES,
            compiled_against,
            action_scope: None,
            read_scope_servers: Vec::new(),
            toolless: false,
            workflow_servers: None,
            workflow_worktree: false,
            sandboxed_commands: false,
            bridge_tools: false,
            exact_action: None,
            direct_call: false,
            native_connectors: false,
            ephemeral: false,
            app_runtime: None,
        })
    }

    /// Compile a server-scoped read policy for a harness-run briefing.
    ///
    /// No identities are reviewed because Bridge holds no inventory of the
    /// harness's tools: the harness's own MCP configuration decides what exists.
    /// Authority is therefore two rules, both fail-closed — the server must be
    /// in scope, and the tool's name must be a read verb ([`READ_TOOL_VERBS`]).
    /// Built-ins stay denied exactly as under [`Self::compile`].
    pub fn compile_scoped(
        servers: Vec<String>,
        limits: wire::WorkBriefLimits,
    ) -> Result<Self, BriefingUnsupported> {
        if limits.max_wall_seconds <= 0 || limits.max_turns <= 0 || limits.max_tool_calls <= 0 {
            return Err(BriefingUnsupported::MalformedPolicy {
                detail: format!(
                    "limits must all be positive (wall {}s, turns {}, tool calls {})",
                    limits.max_wall_seconds, limits.max_turns, limits.max_tool_calls
                ),
            });
        }
        if servers.iter().any(|server| server.trim().is_empty()) {
            return Err(BriefingUnsupported::MalformedPolicy {
                detail: "a scoped server has an empty name".into(),
            });
        }
        let mut scope = servers;
        scope.sort();
        scope.dedup();
        Ok(Self {
            allowed: Vec::new(),
            limits,
            max_argument_bytes: DEFAULT_MAX_ARGUMENT_BYTES,
            compiled_against: Vec::new(),
            action_scope: None,
            read_scope_servers: scope,
            toolless: false,
            workflow_servers: None,
            workflow_worktree: false,
            sandboxed_commands: false,
            bridge_tools: false,
            exact_action: None,
            direct_call: false,
            native_connectors: false,
            ephemeral: false,
            app_runtime: None,
        })
    }

    /// Compile a workflow run's policy: the briefing posture (built-ins denied
    /// by name, nothing inherited, strict MCP) over the granted servers, with
    /// writes asked of Bridge rather than refused.
    pub fn compile_workflow(
        servers: Vec<WorkflowServerScope>,
        limits: wire::WorkBriefLimits,
    ) -> Result<Self, BriefingUnsupported> {
        let mut policy = Self::compile_scoped(Vec::new(), limits)?;
        if servers.iter().any(|server| server.key.trim().is_empty() || server.wire.is_empty()) {
            return Err(BriefingUnsupported::MalformedPolicy { detail: "a workflow server has an empty name".into() });
        }
        policy.workflow_servers = Some(servers);
        Ok(policy)
    }

    /// The workflow scope the sidecar's gate enforces, when this is a workflow run.
    pub fn workflow_servers(&self) -> Option<&[WorkflowServerScope]> {
        self.workflow_servers.as_deref()
    }

    /// A code workflow keeps built-in tools under Isolated mode, but must
    /// never inherit the person's connector configuration or allow rules.
    pub fn compile_worktree_workflow(limits: wire::WorkBriefLimits) -> Result<Self, BriefingUnsupported> {
        let mut policy = Self::compile_workflow(Vec::new(), limits)?;
        policy.workflow_worktree = true;
        Ok(policy)
    }

    /// A worktree run with nobody there to answer a question: its commands
    /// write only in the worktree and reach no network, so they need none.
    pub fn compile_sandboxed_job(limits: wire::WorkBriefLimits) -> Result<Self, BriefingUnsupported> {
        let mut policy = Self::compile_worktree_workflow(limits)?;
        policy.sandboxed_commands = true;
        Ok(policy)
    }

    pub fn sandboxed_commands(&self) -> bool {
        self.sandboxed_commands
    }

    /// Bridge's own `bridge` tools and nothing else, by exact name: a chat
    /// that answers in Slack. Bridge attaches its server and discovers none.
    pub fn compile_bridge_tools(
        allowed: Vec<BriefingToolIdentity>,
        limits: wire::WorkBriefLimits,
        presented: &[String],
    ) -> Result<Self, BriefingUnsupported> {
        if let Some(other) = allowed.iter().find(|identity| identity.server != crate::mcp_apps::tool::SERVER_NAME) {
            return Err(BriefingUnsupported::MalformedPolicy { detail: format!("`{}` is not one of Bridge's own tools", other.wire_name()) });
        }
        let mut policy = Self::compile(allowed, limits, presented)?;
        policy.bridge_tools = true;
        Ok(policy)
    }

    pub fn bridge_tools(&self) -> bool {
        self.bridge_tools
    }

    pub fn workflow_worktree(&self) -> bool {
        self.workflow_worktree
    }

    pub fn check_launch_write_mode(&self, write_mode: Option<WriteMode>) -> Result<(), BriefingUnsupported> {
        if self.workflow_worktree {
            if write_mode == Some(WriteMode::Isolated) {
                return Ok(());
            }
            return Err(BriefingUnsupported::MalformedPolicy {
                detail: "a worktree workflow requires Isolated write mode".into(),
            });
        }
        Self::check_write_mode(write_mode)
    }

    /// Compile a policy for a run that needs no tools of any kind: an answer
    /// from text alone, such as a search re-ranking. Same empty scope and
    /// ceilings as [`Self::compile_scoped`] with no servers, plus the promise
    /// that no tool definition reaches the provider, which is also what keeps
    /// such a turn to its own few hundred tokens instead of a coding agent's
    /// full preset.
    pub fn compile_toolless(limits: wire::WorkBriefLimits) -> Result<Self, BriefingUnsupported> {
        let mut policy = Self::compile_scoped(Vec::new(), limits)?;
        policy.toolless = true;
        Ok(policy)
    }

    pub fn toolless(&self) -> bool {
        self.toolless
    }

    /// Compile a policy for **one approved connector action**.
    ///
    /// Identical to [`Self::compile_scoped`] — same single server, same
    /// fail-closed read rule, same ceilings — plus exactly one narrow addition:
    /// mutation tools on that server whose names carry this intent's words and
    /// none of [`ACTION_FORBIDDEN_WORDS`].
    ///
    /// The authority for that addition is not in this module. It is
    /// `connector_runs::authorize`, which will not produce the `AuthorizedAction`
    /// this run needs until a human has approved the literal text being sent.
    /// This function is the mechanism; the approval is the reason.
    pub fn compile_action(
        server: String,
        intent: ActionIntent,
        limits: wire::WorkBriefLimits,
    ) -> Result<Self, BriefingUnsupported> {
        let mut policy = Self::compile_scoped(vec![server.clone()], limits)?;
        policy.action_scope = Some(ActionScope { server, intent });
        Ok(policy)
    }

    /// One approved call, including every argument. The SDK independently
    /// checks deep equality and consumes this grant before starting the call.
    pub fn compile_exact_action(server: String, tool: &str, arguments: serde_json::Value, limits: wire::WorkBriefLimits) -> Result<Self, BriefingUnsupported> {
        if !["slack_send_message", "slack_get_file_upload_url", "slack_complete_file_upload"].contains(&tool) || !arguments.is_object() {
            return Err(BriefingUnsupported::MalformedPolicy { detail: "unsupported outgoing connector call".into() });
        }
        let mut policy = Self::compile_action(server.clone(), if tool == "slack_send_message" { ActionIntent::Post } else { ActionIntent::Upload }, limits)?;
        // The name the harness presents and `mcp_call` resolves: `claude.ai
        // Slack` is `claude_ai_Slack` in tool names, never the raw key.
        policy.exact_action = Some((format!("mcp__{}__{tool}", crate::workflows::wire_server_name(&server)), arguments));
        // No ancillary reads or writes are reachable from a sending turn.
        policy.read_scope_servers.clear();
        policy.max_argument_bytes = 64 * 1024;
        Ok(policy)
    }

    /// The same exact action, run by the harness's own MCP client with no model
    /// turn. Such a launch loads its connector natively, with the account's own
    /// sign-in, because an explicit copy of a claude.ai connector never shares
    /// it and comes up needing authentication. The authority is unchanged: one
    /// call, deep-equal to the approved one, through the same gate.
    pub fn into_direct_call(mut self) -> Result<Self, BriefingUnsupported> {
        if self.exact_action.is_none() {
            return Err(BriefingUnsupported::MalformedPolicy {
                detail: "a direct call needs one exact approved action".into(),
            });
        }
        self.direct_call = true;
        self.native_connectors = true;
        Ok(self)
    }

    pub fn direct_call(&self) -> bool {
        self.direct_call
    }

    /// Reach claude.ai connectors through the harness's own signed-in instance.
    ///
    /// An explicit copy of a claude.ai connector handed to the SDK never shares
    /// the account's sign-in: it comes up `needs-auth` with no tools, so a run
    /// that depends on it can reach nothing. Native loading fixes the route and
    /// leaves the authority alone: `decide` and the adapter's gate are the same
    /// rules over the same scope, and the harness may now merely *list* tools
    /// the gate will refuse.
    /// A personal-app connection runtime for `server`. The model is allowed no
    /// tool at all and is never sent a turn; the sidecar's app control answers
    /// inventory and read requests for `server` alone, so this launch reads
    /// exactly what the person's own chat could, through the account's own
    /// signed-in connectors, and cannot write.
    pub fn compile_app_runtime(server: String, limits: wire::WorkBriefLimits) -> Result<Self, BriefingUnsupported> {
        if server.trim().is_empty() || server.len() > 100 {
            return Err(BriefingUnsupported::MalformedPolicy { detail: "an app runtime names one server".into() });
        }
        let mut policy = Self::compile_scoped(Vec::new(), limits)?;
        policy.native_connectors = true;
        policy.app_runtime = Some(server);
        Ok(policy)
    }

    /// One approved personal-app write: the app runtime's launch (native
    /// connectors, the person's own settings, this one server), carrying
    /// exactly one call. Reached only after the person approved these exact
    /// arguments in Bridge's sheet; the sidecar and the SDK gate each check
    /// deep equality and allow one use.
    pub fn compile_app_write(server: String, tool: &str, arguments: serde_json::Value, limits: wire::WorkBriefLimits) -> Result<Self, BriefingUnsupported> {
        let tool_ok = !tool.is_empty() && tool.len() <= 64 && tool.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-');
        if !tool_ok || !arguments.is_object() {
            return Err(BriefingUnsupported::MalformedPolicy { detail: "an app write names one tool and an argument object".into() });
        }
        let mut policy = Self::compile_app_runtime(server.clone(), limits)?;
        policy.exact_action = Some((format!("mcp__{}__{tool}", crate::workflows::wire_server_name(&server)), arguments));
        policy.max_argument_bytes = 64 * 1024;
        policy.direct_call = true;
        Ok(policy)
    }

    pub fn app_runtime(&self) -> Option<&str> {
        self.app_runtime.as_deref()
    }

    pub fn with_native_connectors(mut self) -> Self {
        self.native_connectors = true;
        self
    }

    pub fn native_connectors(&self) -> bool {
        self.native_connectors
    }

    /// Mark a hidden one-turn run that is never resumed (connector ingress
    /// and render), so its launch writes no Claude Code transcript.
    pub fn with_ephemeral(mut self) -> Self {
        self.ephemeral = true;
        self
    }

    pub fn ephemeral(&self) -> bool {
        self.ephemeral
    }

    pub fn exact_action_config(&self) -> Option<serde_json::Value> {
        self.exact_action.as_ref().map(|(tool, arguments)| serde_json::json!({"tool": tool, "arguments": arguments}))
    }

    /// Refuse a briefing run that also asked for a writable tree.
    pub fn check_write_mode(write_mode: Option<WriteMode>) -> Result<(), BriefingUnsupported> {
        match write_mode {
            None | Some(WriteMode::ReadOnly) => Ok(()),
            Some(mode) => Err(BriefingUnsupported::WritableWorkspaceRequested {
                write_mode: format!("{mode:?}"),
            }),
        }
    }

    /// Has the provider's tool list changed since this policy was compiled?
    ///
    /// Drift disables briefing; it never resolves toward more authority.
    pub fn check_for_drift(&self, presented: &[String]) -> Result<(), BriefingUnsupported> {
        let mut current = presented.to_vec();
        current.sort();
        if current == self.compiled_against {
            return Ok(());
        }
        Err(BriefingUnsupported::ToolListDrift {
            expected: format!("{} tools", self.compiled_against.len()),
            presented: format!("{} tools", current.len()),
        })
    }

    /// The one question this type exists to answer.
    pub fn decide(&self, tool: &str, argument_bytes: usize) -> ToolDecision {
        if let Some((expected, _)) = &self.exact_action {
            return if tool == expected && argument_bytes <= self.max_argument_bytes { ToolDecision::Allow } else { ToolDecision::Deny(BriefingDenial::NotReviewed { tool: tool.into() }) };
        }

        // Reviewed first, so the allowlist is the only thing that can say yes.
        if self.allowed.iter().any(|identity| identity.wire_name() == tool) {
            if argument_bytes > self.max_argument_bytes {
                return ToolDecision::Deny(BriefingDenial::ArgumentsTooLarge {
                    tool: tool.to_owned(),
                    bytes: argument_bytes,
                    limit: self.max_argument_bytes,
                });
            }
            return ToolDecision::Allow;
        }
        // The scoped-read rule for harness-run briefings. Checked before the
        // family lookup because that lookup strips the `mcp__` prefix and would
        // read `mcp__slack__search` as the built-in search family — but only a
        // name of the exact `mcp__<server>__<tool>` shape can reach this arm,
        // so a bare built-in like `Bash` never does.
        if let Some((server, bare)) = split_wire_name(tool) {
            // Scopes hold configuration keys (`claude.ai Slack`); tool names
            // carry the wire segment (`claude_ai_Slack`). Compare wire forms.
            let scoped_read = self
                .read_scope_servers
                .iter()
                .any(|scoped| crate::workflows::wire_server_name(scoped) == server)
                && is_read_verb_tool(bare);
            // The approved write, if this policy carries one. Same shape of
            // check as the read rule and just as fail-closed: the server must
            // match, the intent's word must be present, and no forbidden word
            // may be.
            let approved_write = self.action_scope.as_ref().is_some_and(|scope| {
                crate::workflows::wire_server_name(&scope.server) == server
                    && permits_action(bare, scope.intent)
            });
            if scoped_read || approved_write {
                if argument_bytes > self.max_argument_bytes {
                    return ToolDecision::Deny(BriefingDenial::ArgumentsTooLarge {
                        tool: tool.to_owned(),
                        bytes: argument_bytes,
                        limit: self.max_argument_bytes,
                    });
                }
                return ToolDecision::Allow;
            }
        }
        // Everything else is refused. Naming the family when we recognize it is
        // for the reader; the refusal does not depend on recognizing it.
        match builtin_family(tool) {
            Some(family) => ToolDecision::Deny(BriefingDenial::BuiltInFamily {
                family: family.to_owned(),
                tool: tool.to_owned(),
            }),
            None => ToolDecision::Deny(BriefingDenial::NotReviewed {
                tool: tool.to_owned(),
            }),
        }
    }

    /// The reviewed identities, for an adapter rendering its allowlist.
    /// The server and intent of the one approved write, for the adapter gate.
    /// `None` for every read-only policy.
    pub fn action_scope_config(&self) -> Option<(String, &'static str, Vec<String>)> {
        self.action_scope.as_ref().map(|scope| {
            (
                scope.server.clone(),
                match scope.intent {
                    ActionIntent::Post => "post",
                    ActionIntent::Upload => "upload",
                    ActionIntent::Reply => "reply",
                    ActionIntent::React => "react",
                },
                scope.intent.permitted_words().iter().map(|word| (*word).to_owned()).collect(),
            )
        })
    }

    /// Words no action scope may ever call, mirrored to the adapter gate.
    pub fn action_forbidden_words() -> Vec<String> {
        ACTION_FORBIDDEN_WORDS.iter().map(|word| (*word).to_owned()).collect()
    }

    pub fn allowed_wire_names(&self) -> Vec<String> {
        self.allowed.iter().map(BriefingToolIdentity::wire_name).collect()
    }

    /// The connector instances any reviewed tool belongs to, plus the scoped
    /// read servers. An adapter starts only these and no others.
    pub fn allowed_servers(&self) -> Vec<String> {
        let mut servers: Vec<String> =
            self.allowed.iter().map(|identity| identity.server.clone()).collect();
        servers.extend(self.read_scope_servers.iter().cloned());
        servers.sort();
        servers.dedup();
        servers
    }

    /// The servers whose read-verb tools are allowed without per-identity
    /// review, for the adapter to hand its gate.
    pub fn read_scope_servers(&self) -> &[String] {
        &self.read_scope_servers
    }

    /// Exact built-in tool identities to hand a provider as an explicit deny-list.
    ///
    /// Belt to `decide`'s braces, and only useful if the names match what the
    /// provider actually calls its tools: a deny-list entry that matches nothing
    /// strips nothing, and the tool stays in context to be attempted.
    pub fn denied_builtin_names() -> Vec<&'static str> {
        DENIED_BUILTIN_FAMILIES
            .iter()
            .flat_map(|family| family.identities.iter().copied())
            .collect()
    }

    pub fn limits(&self) -> &wire::WorkBriefLimits {
        &self.limits
    }

    pub fn max_argument_bytes(&self) -> usize {
        self.max_argument_bytes
    }
}

/// Which built-in family a presented tool name belongs to, if any. Matching
/// ignores case and the `mcp__` prefixing providers apply, because a refusal that
/// can be sidestepped by capitalisation explains nothing.
fn builtin_family(tool: &str) -> Option<&'static str> {
    let bare = tool.rsplit("__").next().unwrap_or(tool).trim().to_lowercase();
    DENIED_BUILTIN_FAMILIES
        .iter()
        .find(|family| {
            family
                .identities
                .iter()
                .any(|identity| identity.to_lowercase() == bare)
                || family.aliases.contains(&bare.as_str())
        })
        .map(|family| family.family)
}

fn first_duplicate(sorted: &[String]) -> Option<String> {
    sorted
        .windows(2)
        .find(|pair| pair[0] == pair[1])
        .map(|pair| pair[0].clone())
}

// ---------------------------------------------------------------------------
// Which adapters may be trusted with this authority
// ---------------------------------------------------------------------------

/// How an adapter expresses tool permissions to its provider.
///
/// This is the thing that decides whether briefing is even possible: the policy
/// needs to name one exact connector tool and refuse every other, and a
/// representation that cannot express that cannot enforce it. An unfamiliar shape
/// is [`Self::Unrecognized`] and fails closed — never read as "no restrictions".
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum PermissionRepresentation {
    /// Claude Agent SDK: a per-call `canUseTool` gate, plus explicit allow and
    /// deny tool lists and an explicit MCP server map. Exact identities are
    /// expressible, and the per-call gate makes them enforceable rather than
    /// merely declared.
    ClaudeAgentSdk,
    /// OpenCode's rule list — `permission` × `pattern` × allow/deny/ask over
    /// coarse families like `edit` and `bash`. There is no vocabulary for one
    /// connector tool's exact identity.
    OpenCodeRuleList,
    /// Codex's app-server sandbox policy — writable roots and network access.
    /// Filesystem authority, with nothing to say about which tools exist.
    CodexSandboxPolicy,
    /// Something Bridge has not been taught to compile a policy into.
    Unrecognized,
}

impl PermissionRepresentation {
    /// Can one exact tool identity be both named and enforced?
    fn can_enforce_exact_identities(self) -> bool {
        matches!(self, Self::ClaudeAgentSdk)
    }

    fn why_not(self) -> &'static str {
        match self {
            Self::ClaudeAgentSdk => "",
            Self::OpenCodeRuleList => {
                "its permission rules cover coarse families like edit and bash, with no vocabulary for one connector tool's exact identity"
            }
            Self::CodexSandboxPolicy => {
                "its sandbox policy governs writable roots and network access, not which tools exist"
            }
            Self::Unrecognized => "Bridge does not recognize how it represents tool permissions",
        }
    }
}

/// Whether an adapter may claim briefing support, and what certified it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "state")]
pub enum BriefingSupport {
    /// The shared conformance suite passed against this provider version. The
    /// version is part of the certification: a different one is uncertified.
    Supported { certified_provider_version: &'static str },
    /// Not available, and why.
    Unsupported { reason: &'static str },
}

/// One adapter's briefing standing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefingCapability {
    pub adapter: &'static str,
    pub permissions: PermissionRepresentation,
    pub support: BriefingSupport,
}

/// The version of the Claude Agent SDK the conformance suite runs against. Kept
/// beside the sidecar's dependency range on purpose: a provider that reports
/// something else has not been certified, whatever else is true of it.
pub const CLAUDE_CERTIFIED_SDK_VERSION: &str = "0.3";

/// Every adapter's standing, stated explicitly.
///
/// Deliberately not a field on `builtin_compatibility::BuiltInAgentContract`:
/// four earlier contracts promise that report stays byte-identical at schema v1,
/// and briefing standing is a different kind of fact anyway — it is certified by
/// a conformance suite rather than being install-independent transport metadata.
const BRIEFING_CAPABILITIES: &[BriefingCapability] = &[
    BriefingCapability {
        adapter: "claude",
        permissions: PermissionRepresentation::ClaudeAgentSdk,
        support: BriefingSupport::Supported {
            certified_provider_version: CLAUDE_CERTIFIED_SDK_VERSION,
        },
    },
    BriefingCapability {
        adapter: "codex",
        permissions: PermissionRepresentation::CodexSandboxPolicy,
        support: BriefingSupport::Unsupported {
            reason: "the app-server protocol has no per-tool authority, so an exact connector read cannot be isolated from a mutation",
        },
    },
    BriefingCapability {
        adapter: "opencode",
        permissions: PermissionRepresentation::OpenCodeRuleList,
        support: BriefingSupport::Unsupported {
            reason: "its permission rules are coarse families, so one reviewed connector tool cannot be admitted without admitting its neighbours",
        },
    },
];

pub fn briefing_capabilities() -> &'static [BriefingCapability] {
    BRIEFING_CAPABILITIES
}

/// One adapter's standing, or `None` for an adapter nobody has certified.
pub fn briefing_capability(adapter: &str) -> Option<&'static BriefingCapability> {
    BRIEFING_CAPABILITIES
        .iter()
        .find(|capability| capability.adapter == adapter)
}

/// May this adapter, at this reported version, run a briefing?
///
/// Every path out of here that is not `Ok` names what was wrong. An adapter that
/// says nothing about itself is unsupported: absence is not consent.
/// The boundary check every adapter performs before accepting a briefing policy:
/// may this adapter hold this authority at all?
///
/// Deliberately version-free, so an adapter can refuse at its own boundary
/// without knowing what version anything reports. [`certify_briefing`] adds the
/// version question for the caller configuring a run.
pub fn adapter_may_brief(adapter: &str) -> Result<&'static BriefingCapability, BriefingUnsupported> {
    let Some(capability) = briefing_capability(adapter) else {
        return Err(BriefingUnsupported::UnknownAdapter {
            adapter: adapter.to_owned(),
        });
    };

    // Checked before the suite verdict, because a representation Bridge cannot
    // compile into is a fact about the adapter regardless of what a table claims.
    if !capability.permissions.can_enforce_exact_identities() {
        return match capability.permissions {
            PermissionRepresentation::Unrecognized => {
                Err(BriefingUnsupported::UnrecognizedPermissionRepresentation {
                    adapter: adapter.to_owned(),
                    detail: capability.permissions.why_not().to_owned(),
                })
            }
            _ => Err(BriefingUnsupported::AdapterCannotEnforce {
                adapter: adapter.to_owned(),
                reason: match capability.support {
                    BriefingSupport::Unsupported { reason } => reason.to_owned(),
                    // A table claiming support for something unenforceable is a
                    // bug, and the safe reading of a bug is refusal.
                    BriefingSupport::Supported { .. } => capability.permissions.why_not().to_owned(),
                },
            }),
        };
    }

    match capability.support {
        BriefingSupport::Supported { .. } => Ok(capability),
        BriefingSupport::Unsupported { reason } => Err(BriefingUnsupported::AdapterCannotEnforce {
            adapter: adapter.to_owned(),
            reason: reason.to_owned(),
        }),
    }
}

/// May this adapter, at this reported version, run a briefing?
///
/// Every path out of here that is not `Ok` names what was wrong. An adapter that
/// says nothing about itself is unsupported: absence is not consent.
pub fn certify_briefing(
    adapter: &str,
    reported_provider_version: Option<&str>,
) -> Result<&'static BriefingCapability, BriefingUnsupported> {
    let capability = adapter_may_brief(adapter)?;
    let BriefingSupport::Supported {
        certified_provider_version,
    } = capability.support
    else {
        unreachable!("adapter_may_brief refuses every unsupported adapter")
    };

    // A version nobody ran the suite against is not certified, including no
    // version at all: an adapter that cannot say what it is has not been checked.
    let Some(reported) = reported_provider_version.map(str::trim).filter(|value| !value.is_empty())
    else {
        return Err(BriefingUnsupported::UncertifiedProviderVersion {
            adapter: adapter.to_owned(),
            found: "unreported".to_owned(),
            certified: certified_provider_version.to_owned(),
        });
    };
    if !version_line_matches(reported, certified_provider_version) {
        return Err(BriefingUnsupported::UncertifiedProviderVersion {
            adapter: adapter.to_owned(),
            found: reported.to_owned(),
            certified: certified_provider_version.to_owned(),
        });
    }
    Ok(capability)
}

/// Does a reported version sit on the certified line?
///
/// The certified value is a prefix of dot-separated components — `0.3` certifies
/// `0.3.209` but not `0.30.1`. Compared component-wise rather than as a string,
/// because `"0.3"` is a textual prefix of `"0.30.1"` and those are different
/// releases.
fn version_line_matches(reported: &str, certified: &str) -> bool {
    let mut reported = reported.split('.');
    certified
        .split('.')
        .all(|component| reported.next() == Some(component))
}

// ---------------------------------------------------------------------------
// The run: limits Bridge enforces, and prompts it answers
// ---------------------------------------------------------------------------

/// How a briefing run ended.
///
/// A limit breach, a cancellation, and a provider crash are three different
/// things, and a caller deciding whether to retry needs to tell them apart. A run
/// that stopped because it hit a ceiling should not look like one that died.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum BriefingTermination {
    /// The run finished on its own.
    Completed,
    WallTimeExceeded { limit_seconds: i64, elapsed_seconds: i64 },
    TurnLimitExceeded { limit: i64 },
    ToolCallLimitExceeded { limit: i64 },
    OutputLimitExceeded { limit_bytes: usize, bytes: usize },
    /// Bridge stopped it. Not a failure of the run.
    Cancelled,
    /// The provider died. Distinct from every limit above.
    ProviderCrashed { detail: String },
    /// A call was refused and the policy says that ends the run.
    PolicyViolation { denial: BriefingDenial },
}

impl BriefingTermination {
    /// Did the run stop because Bridge stopped it, rather than finishing or dying?
    pub fn is_limit_breach(&self) -> bool {
        matches!(
            self,
            Self::WallTimeExceeded { .. }
                | Self::TurnLimitExceeded { .. }
                | Self::ToolCallLimitExceeded { .. }
                | Self::OutputLimitExceeded { .. }
        )
    }

    pub fn reason(&self) -> String {
        match self {
            Self::Completed => "the briefing finished".into(),
            Self::WallTimeExceeded { limit_seconds, elapsed_seconds } => format!(
                "the briefing ran for {elapsed_seconds}s, past its {limit_seconds}s ceiling"
            ),
            Self::TurnLimitExceeded { limit } => {
                format!("the briefing used all {limit} of its turns")
            }
            Self::ToolCallLimitExceeded { limit } => {
                format!("the briefing used all {limit} of its tool calls")
            }
            Self::OutputLimitExceeded { limit_bytes, bytes } => format!(
                "the briefing produced {bytes} bytes of output, past its {limit_bytes}-byte ceiling"
            ),
            Self::Cancelled => "the briefing was cancelled".into(),
            Self::ProviderCrashed { detail } => format!("the provider stopped: {detail}"),
            Self::PolicyViolation { denial } => denial.reason(),
        }
    }
}

/// How a prompt a briefing run cannot answer was disposed of.
///
/// Bridge answers these itself, immediately. A run with no human attached that
/// waits for one is a hung background job, so there is no waiting path here at
/// all — the type has no variant for "asked someone".
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptDisposition {
    /// An approval request for a tool or a file change.
    ApprovalDenied,
    /// A request for more authority than the run holds.
    EscalationDenied,
    /// An MCP server asking the user for input.
    ElicitationDenied,
}

impl PromptDisposition {
    /// Which normalized `approval.requested` titles map to which disposition.
    ///
    /// Driven off the titles [`crate::agent`] already assigns, so a prompt shape
    /// Bridge normalizes is a prompt shape briefing can answer.
    pub fn for_request(title: Option<&str>, method: Option<&str>) -> Self {
        let haystack = format!(
            "{} {}",
            title.unwrap_or_default().to_lowercase(),
            method.unwrap_or_default().to_lowercase()
        );
        if haystack.contains("elicitation") || haystack.contains("input") {
            Self::ElicitationDenied
        } else if haystack.contains("permission") || haystack.contains("escalat") {
            Self::EscalationDenied
        } else {
            Self::ApprovalDenied
        }
    }

    /// The decision string handed back to a provider. One word, always the same
    /// one: there is no branch here that approves anything.
    pub fn decision(self) -> &'static str {
        "denied"
    }

    pub fn reason(self) -> &'static str {
        match self {
            Self::ApprovalDenied => {
                "a briefing run cannot approve anything: no human is attached to ask"
            }
            Self::EscalationDenied => {
                "a briefing run holds the authority it was given and cannot be granted more"
            }
            Self::ElicitationDenied => {
                "a briefing run has nobody to answer an input request, so it is refused rather than parked"
            }
        }
    }
}

/// Counters for one briefing run, enforced by Bridge rather than trusted to a
/// number in a prompt.
///
/// Time is passed in rather than read, so a test can exercise a ceiling without
/// waiting for it — the same reason the Work board's projections take `now`.
#[derive(Debug, Clone)]
pub struct BriefingGuard {
    limits: wire::WorkBriefLimits,
    max_output_bytes: usize,
    turns: i64,
    tool_calls: i64,
    output_bytes: usize,
    prompts_denied: Vec<PromptDisposition>,
}

/// Output ceiling when the limits name none. A briefing produces a short list of
/// suggestions; anything approaching this is a run that has lost its way.
pub const DEFAULT_MAX_OUTPUT_BYTES: usize = 256 * 1024;

/// Bytes assumed per output token when limits are expressed in tokens. Deliberately
/// conservative: the ceiling is a safety limit, and erring small stops a runaway
/// sooner rather than later.
const BYTES_PER_OUTPUT_TOKEN: usize = 4;

impl BriefingGuard {
    pub fn new(policy: &BriefingRuntimePolicy) -> Self {
        let limits = policy.limits().clone();
        let max_output_bytes = limits
            .max_output_tokens
            .filter(|tokens| *tokens > 0)
            .map(|tokens| (tokens as usize).saturating_mul(BYTES_PER_OUTPUT_TOKEN))
            .unwrap_or(DEFAULT_MAX_OUTPUT_BYTES);
        Self {
            limits,
            max_output_bytes,
            turns: 0,
            tool_calls: 0,
            output_bytes: 0,
            prompts_denied: Vec::new(),
        }
    }

    /// Record a turn. `Err` means this turn must not start.
    pub fn begin_turn(&mut self) -> Result<(), BriefingTermination> {
        if self.turns >= self.limits.max_turns {
            return Err(BriefingTermination::TurnLimitExceeded {
                limit: self.limits.max_turns,
            });
        }
        self.turns += 1;
        Ok(())
    }

    /// Record a tool call. `Err` means it must not be dispatched.
    pub fn begin_tool_call(&mut self) -> Result<(), BriefingTermination> {
        if self.tool_calls >= self.limits.max_tool_calls {
            return Err(BriefingTermination::ToolCallLimitExceeded {
                limit: self.limits.max_tool_calls,
            });
        }
        self.tool_calls += 1;
        Ok(())
    }

    /// Record output as it streams. `Err` means the run stops now, mid-stream:
    /// checking only at the end would mean the bytes were already accepted.
    pub fn record_output(&mut self, bytes: usize) -> Result<(), BriefingTermination> {
        self.output_bytes = self.output_bytes.saturating_add(bytes);
        if self.output_bytes > self.max_output_bytes {
            return Err(BriefingTermination::OutputLimitExceeded {
                limit_bytes: self.max_output_bytes,
                bytes: self.output_bytes,
            });
        }
        Ok(())
    }

    /// Has the run outlived its wall-time ceiling?
    pub fn check_wall_time(&self, elapsed_seconds: i64) -> Result<(), BriefingTermination> {
        if elapsed_seconds >= self.limits.max_wall_seconds {
            return Err(BriefingTermination::WallTimeExceeded {
                limit_seconds: self.limits.max_wall_seconds,
                elapsed_seconds,
            });
        }
        Ok(())
    }

    /// Answer a prompt the run cannot answer, and remember that it was answered.
    pub fn deny_prompt(&mut self, title: Option<&str>, method: Option<&str>) -> PromptDisposition {
        let disposition = PromptDisposition::for_request(title, method);
        self.prompts_denied.push(disposition);
        disposition
    }

    pub fn prompts_denied(&self) -> &[PromptDisposition] {
        &self.prompts_denied
    }

    pub fn turns(&self) -> i64 {
        self.turns
    }

    pub fn tool_calls(&self) -> i64 {
        self.tool_calls
    }

    pub fn output_bytes(&self) -> usize {
        self.output_bytes
    }

    pub fn max_output_bytes(&self) -> usize {
        self.max_output_bytes
    }
}

/// One tool call's outcome, as the transcript records it.
///
/// A refused call is a failure carrying its reason, not an absence. A call that
/// simply vanished from the transcript would leave a reader unable to tell a
/// denial from a provider that never tried.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefingToolEvent {
    /// Stable across the call's whole life, so its start and its end can be tied
    /// together by a reader.
    pub call_id: String,
    pub tool: String,
    /// `success` or `failure`. Terminal either way — there is no pending state a
    /// transcript can be left holding.
    pub status: &'static str,
    pub detail: Option<String>,
}

impl BriefingToolEvent {
    pub fn succeeded(call_id: impl Into<String>, tool: impl Into<String>) -> Self {
        Self {
            call_id: call_id.into(),
            tool: tool.into(),
            status: "success",
            detail: None,
        }
    }

    pub fn denied(call_id: impl Into<String>, tool: impl Into<String>, denial: &BriefingDenial) -> Self {
        Self {
            call_id: call_id.into(),
            tool: tool.into(),
            status: "failure",
            detail: Some(denial.reason()),
        }
    }

    pub fn is_terminal(&self) -> bool {
        matches!(self.status, "success" | "failure")
    }
}

#[cfg(test)]
mod tests {

    // ── Approved connector actions ──────────────────────────────────────────
    // The read rule bans every mutation word, which is correct for a briefing
    // and was silently fatal for connector replies: `slack_send_message`
    // contains "send", so an approved reply was denied by policy and never
    // sent. These pin the narrow exception that fixes it.

    fn action_limits() -> wire::WorkBriefLimits {
        wire::WorkBriefLimits {
            max_wall_seconds: 60,
            max_turns: 2,
            max_tool_calls: 2,
            max_output_tokens: Some(200),
            cost_ceiling_microusd: Some(5_000),
        }
    }

    // Real connectors are keyed `claude.ai Slack`, and the harness names their
    // tools `mcp__claude_ai_Slack__...`. Every earlier test used a bare `slack`
    // key, where the two spellings agree, so a scope that compared the raw key
    // denied every real read, reply and send without any test noticing.
    #[test]
    fn claude_ai_connector_scopes_match_the_wire_tool_names() {
        let server = "claude.ai Slack".to_owned();
        let read = BriefingRuntimePolicy::compile_scoped(vec![server.clone()], action_limits()).unwrap();
        assert!(matches!(read.decide("mcp__claude_ai_Slack__slack_read_channel", 100), ToolDecision::Allow));
        assert!(!matches!(read.decide("mcp__claude_ai_Notion__notion_read_page", 100), ToolDecision::Allow));

        let reply = BriefingRuntimePolicy::compile_action(server.clone(), ActionIntent::Reply, action_limits()).unwrap();
        assert!(matches!(reply.decide("mcp__claude_ai_Slack__slack_send_message", 100), ToolDecision::Allow));

        let arguments = serde_json::json!({"channel_id": "C123", "message": "hi"});
        let exact = BriefingRuntimePolicy::compile_exact_action(server, "slack_send_message", arguments.clone(), action_limits()).unwrap();
        assert_eq!(
            exact.exact_action_config(),
            Some(serde_json::json!({"tool": "mcp__claude_ai_Slack__slack_send_message", "arguments": arguments}))
        );
        assert!(matches!(exact.decide("mcp__claude_ai_Slack__slack_send_message", 100), ToolDecision::Allow));
        assert!(!matches!(exact.decide("mcp__claude.ai Slack__slack_send_message", 100), ToolDecision::Allow));
    }

    #[test]
    fn only_an_exact_action_can_become_a_direct_call() {
        let arguments = serde_json::json!({"channel_id": "C123", "message": "hi"});
        let exact = BriefingRuntimePolicy::compile_exact_action("claude.ai Slack".into(), "slack_send_message", arguments, action_limits()).unwrap();
        assert!(!exact.direct_call());
        let direct = exact.clone().into_direct_call().unwrap();
        assert!(direct.direct_call());
        assert_eq!(direct.exact_action_config(), exact.exact_action_config());
        let reply = BriefingRuntimePolicy::compile_action("claude.ai Slack".into(), ActionIntent::Reply, action_limits()).unwrap();
        assert!(reply.into_direct_call().is_err());
        let read = BriefingRuntimePolicy::compile_scoped(vec!["claude.ai Slack".into()], action_limits()).unwrap();
        assert!(read.into_direct_call().is_err());
        assert!(direct.native_connectors(), "a direct call reaches the harness's own connector");
        assert!(!exact.native_connectors());
    }

    #[test]
    fn an_app_runtime_allows_the_model_nothing_and_names_one_server() {
        let runtime = BriefingRuntimePolicy::compile_app_runtime("claude.ai Slack".into(), action_limits()).unwrap();
        assert_eq!(runtime.app_runtime(), Some("claude.ai Slack"));
        assert!(runtime.native_connectors(), "reads use the account's own signed-in connector");
        assert!(runtime.exact_action_config().is_none() && !runtime.direct_call());
        for tool in ["mcp__claude_ai_Slack__slack_search_users", "mcp__claude_ai_Slack__slack_send_message", "Bash", "Write"] {
            assert!(!matches!(runtime.decide(tool, 10), ToolDecision::Allow), "{tool}");
        }
        assert!(BriefingRuntimePolicy::compile_app_runtime(" ".into(), action_limits()).is_err());
        assert!(BriefingRuntimePolicy::compile_scoped(vec![], action_limits()).unwrap().app_runtime().is_none());
    }

    #[test]
    fn an_app_write_allows_exactly_its_one_tool() {
        let arguments = serde_json::json!({"to": "Ada", "text": "hi"});
        let write = BriefingRuntimePolicy::compile_app_write("claude.ai Slack".into(), "slack_send_message", arguments.clone(), action_limits()).unwrap();
        assert!(write.direct_call() && write.native_connectors());
        assert_eq!(write.app_runtime(), Some("claude.ai Slack"));
        assert_eq!(write.exact_action_config(), Some(serde_json::json!({"tool": "mcp__claude_ai_Slack__slack_send_message", "arguments": arguments})));
        assert!(matches!(write.decide("mcp__claude_ai_Slack__slack_send_message", 100), ToolDecision::Allow));
        for other in ["mcp__claude_ai_Slack__slack_delete_message", "mcp__claude_ai_Slack__slack_search_users", "Bash"] {
            assert!(!matches!(write.decide(other, 10), ToolDecision::Allow), "{other}");
        }
        assert!(BriefingRuntimePolicy::compile_app_write("s".into(), "Bad Tool", serde_json::json!({}), action_limits()).is_err());
        assert!(BriefingRuntimePolicy::compile_app_write("s".into(), "send", serde_json::json!([]), action_limits()).is_err());
    }

    #[test]
    fn native_connectors_change_the_route_and_not_the_rules() {
        let scoped = BriefingRuntimePolicy::compile_scoped(vec!["claude.ai Slack".into()], action_limits()).unwrap();
        let native = scoped.clone().with_native_connectors();
        assert!(native.native_connectors());
        assert!(!native.direct_call());
        for tool in [
            "mcp__claude_ai_Slack__slack_read_channel",
            "mcp__claude_ai_Slack__slack_search_users",
            "mcp__claude_ai_Slack__slack_send_message",
            "mcp__claude_ai_Notion__notion_search",
            "Bash",
        ] {
            assert_eq!(native.decide(tool, 100), scoped.decide(tool, 100), "{tool}");
        }
        assert!(matches!(native.decide("mcp__claude_ai_Slack__slack_read_channel", 100), ToolDecision::Allow));
        assert!(!matches!(native.decide("mcp__claude_ai_Slack__slack_send_message", 100), ToolDecision::Allow));
        assert!(!matches!(native.decide("mcp__claude_ai_Notion__notion_search", 100), ToolDecision::Allow));
    }

    #[test]
    fn an_approved_reply_may_call_the_send_tool_a_briefing_could_not() {
        let policy =
            BriefingRuntimePolicy::compile_action("slack".into(), ActionIntent::Reply, action_limits())
                .unwrap();
        assert!(matches!(policy.decide("mcp__slack__slack_send_message", 100), ToolDecision::Allow));
        // The same tool under a read-only scoped policy stays denied, so the
        // briefing path is untouched by this.
        let read_only =
            BriefingRuntimePolicy::compile_scoped(vec!["slack".into()], action_limits()).unwrap();
        assert!(!matches!(read_only.decide("mcp__slack__slack_send_message", 100), ToolDecision::Allow));
    }

    #[test]
    fn an_action_policy_still_allows_the_reads_the_run_may_need() {
        let policy =
            BriefingRuntimePolicy::compile_action("slack".into(), ActionIntent::Reply, action_limits())
                .unwrap();
        assert!(matches!(policy.decide("mcp__slack__slack_read_thread", 100), ToolDecision::Allow));
    }

    #[test]
    fn an_intent_cannot_perform_the_other_intents_write() {
        let reply =
            BriefingRuntimePolicy::compile_action("slack".into(), ActionIntent::Reply, action_limits())
                .unwrap();
        // Approval was for sending a message. Reacting is a different effect
        // the user did not read.
        assert!(!matches!(reply.decide("mcp__slack__slack_add_reaction", 100), ToolDecision::Allow));

        let react =
            BriefingRuntimePolicy::compile_action("slack".into(), ActionIntent::React, action_limits())
                .unwrap();
        assert!(matches!(react.decide("mcp__slack__slack_add_reaction", 100), ToolDecision::Allow));
        assert!(!matches!(react.decide("mcp__slack__slack_send_message", 100), ToolDecision::Allow));
    }

    #[test]
    fn an_action_scope_reaches_only_its_own_server() {
        let policy =
            BriefingRuntimePolicy::compile_action("slack".into(), ActionIntent::Reply, action_limits())
                .unwrap();
        assert!(!matches!(policy.decide("mcp__gmail__send_message", 100), ToolDecision::Allow));
    }

    #[test]
    fn a_destructive_tool_is_denied_even_when_it_carries_the_intents_verb() {
        let policy =
            BriefingRuntimePolicy::compile_action("slack".into(), ActionIntent::Reply, action_limits())
                .unwrap();
        // An approval to send a message is not an approval to send-and-delete,
        // whatever the tool decided to call itself.
        for tool in [
            "mcp__slack__send_and_delete_message",
            "mcp__slack__post_and_remove",
            "mcp__slack__reply_and_merge",
        ] {
            assert!(!matches!(policy.decide(tool, 100), ToolDecision::Allow), "{tool} was allowed");
        }
    }

    #[test]
    fn action_matching_is_word_wise_not_substring() {
        let policy =
            BriefingRuntimePolicy::compile_action("slack".into(), ActionIntent::Reply, action_limits())
                .unwrap();
        // "resend" is not "send": a tool nobody approved must not ride in on a
        // shared substring.
        assert!(!matches!(policy.decide("mcp__slack__resend_all_messages", 100), ToolDecision::Allow));
        assert!(!matches!(policy.decide("mcp__slack__SEND_MESSAGE", 100), ToolDecision::Allow));
    }

    #[test]
    fn built_ins_stay_denied_under_an_action_policy() {
        let policy =
            BriefingRuntimePolicy::compile_action("slack".into(), ActionIntent::Reply, action_limits())
                .unwrap();
        for tool in ["Bash", "Write", "Edit", "send_message"] {
            assert!(!matches!(policy.decide(tool, 100), ToolDecision::Allow), "{tool} was allowed");
        }
    }
    use super::*;

    fn limits() -> wire::WorkBriefLimits {
        wire::WorkBriefLimits {
            max_wall_seconds: 600,
            max_turns: 12,
            max_tool_calls: 24,
            max_output_tokens: None,
            cost_ceiling_microusd: None,
        }
    }

    fn identity(server: &str, tool: &str) -> BriefingToolIdentity {
        BriefingToolIdentity {
            server: server.into(),
            tool: tool.into(),
        }
    }

    /// One reviewed read, and the provider offering exactly it.
    fn policy() -> BriefingRuntimePolicy {
        let reviewed = identity("notion", "search");
        let presented = vec![reviewed.wire_name()];
        BriefingRuntimePolicy::compile(vec![reviewed], limits(), &presented).unwrap()
    }

    // -----------------------------------------------------------------------
    // Briefing authority is its own axis
    // -----------------------------------------------------------------------

    #[test]
    fn briefing_authority_is_not_a_write_mode() {
        // Nothing here consumes a WriteMode to decide a tool call, which is the
        // structural half of "separate axis". The other half is that a read-only
        // run is the only write mode briefing tolerates.
        for mode in [WriteMode::ReadOnly] {
            assert!(BriefingRuntimePolicy::check_write_mode(Some(mode)).is_ok());
        }
        assert!(BriefingRuntimePolicy::check_write_mode(None).is_ok());
    }

    #[test]
    fn a_briefing_policy_refuses_a_writable_write_mode() {
        for mode in [WriteMode::Shared, WriteMode::Isolated, WriteMode::Full] {
            let error = BriefingRuntimePolicy::check_write_mode(Some(mode)).unwrap_err();
            assert!(
                matches!(error, BriefingUnsupported::WritableWorkspaceRequested { .. }),
                "{mode:?} must be refused, not merged down to read-only: {error:?}"
            );
            assert!(error.reason().contains("writable tree"));
        }
    }

    // -----------------------------------------------------------------------
    // Deny by construction
    // -----------------------------------------------------------------------

    #[test]
    fn an_empty_allowlist_denies_every_connector_tool() {
        let policy = BriefingRuntimePolicy::compile(vec![], limits(), &[]).unwrap();
        for tool in ["mcp__notion__search", "mcp__github__list_issues", "anything"] {
            assert_eq!(
                policy.decide(tool, 10),
                ToolDecision::Deny(BriefingDenial::NotReviewed { tool: tool.into() }),
                "nothing is available until Bridge reviews it in"
            );
        }
    }

    #[test]
    fn one_exact_allowlisted_identity_is_permitted() {
        assert_eq!(policy().decide("mcp__notion__search", 128), ToolDecision::Allow);
    }

    #[test]
    fn every_builtin_tool_family_is_denied() {
        let policy = policy();
        for family in DENIED_BUILTIN_FAMILIES {
            for tool in family.identities.iter().chain(family.aliases.iter()) {
                let decision = policy.decide(tool, 10);
                assert_eq!(
                    decision,
                    ToolDecision::Deny(BriefingDenial::BuiltInFamily {
                        family: family.family.into(),
                        tool: (*tool).into(),
                    }),
                    "{tool} is a {} tool and must be refused",
                    family.family
                );
            }
        }
    }

    #[test]
    fn a_builtin_family_is_denied_however_it_is_capitalised_or_prefixed() {
        // A deny-list that a provider's naming convention can slip past is
        // decoration. These are the same tool wearing different hats.
        let policy = policy();
        for tool in ["Bash", "BASH", "mcp__anything__bash", "  bash  ", "WebFetch"] {
            let decision = policy.decide(tool, 10);
            assert!(
                matches!(decision, ToolDecision::Deny(BriefingDenial::BuiltInFamily { .. })),
                "{tool} must be recognized as a built-in family: {decision:?}"
            );
        }
    }

    #[test]
    fn a_read_named_mutation_is_denied() {
        // The misleading-name fixture. A reviewed `search` says nothing about a
        // tool that merely starts with the same letters.
        let policy = policy();
        for tool in [
            "mcp__notion__search_and_update",
            "mcp__notion__search_replace",
            "mcp__notion__update_search_index",
        ] {
            assert_eq!(
                policy.decide(tool, 64),
                ToolDecision::Deny(BriefingDenial::NotReviewed { tool: tool.into() }),
                "{tool} reads like the reviewed tool but is not it"
            );
        }
    }

    #[test]
    fn identity_matching_is_exact() {
        let policy = policy();
        for tool in [
            "mcp__notion__Search",       // case
            "MCP__notion__search",       // case in the prefix
            "mcp__notion__search ",      // trailing space
            " mcp__notion__search",      // leading space
            "mcp__notion__sear",         // prefix of the tool
            "mcp__notionn__search",      // near-miss server
            "mcp__notion__search__v2",   // suffixed
            "notion__search",            // unprefixed
        ] {
            assert!(
                !policy.decide(tool, 64).is_allowed(),
                "{tool:?} is not the reviewed identity and must not be admitted"
            );
        }
    }

    #[test]
    fn oversized_arguments_are_refused_before_dispatch() {
        let policy = policy();
        let limit = policy.max_argument_bytes();
        assert_eq!(policy.decide("mcp__notion__search", limit), ToolDecision::Allow);
        assert_eq!(
            policy.decide("mcp__notion__search", limit + 1),
            ToolDecision::Deny(BriefingDenial::ArgumentsTooLarge {
                tool: "mcp__notion__search".into(),
                bytes: limit + 1,
                limit,
            }),
            "the size check belongs before the call goes out, not after"
        );
    }

    #[test]
    fn a_policy_cannot_be_reconstituted_around_its_own_checks() {
        // Found in review: the type derived Deserialize while documenting compile as
        // the only constructor. Serde fills private fields straight from JSON, so an
        // unreviewed allowlist could have arrived looking compiled. Nothing
        // deserialized one, which is why nothing failed — the invariant was still
        // broken. This pins that the only way in runs the checks.
        let reviewed = identity("notion", "search");
        let policy =
            BriefingRuntimePolicy::compile(vec![reviewed.clone()], limits(), &[reviewed.wire_name()])
                .unwrap();
        let serialized = serde_json::to_string(&policy).expect("diagnostics may read it");
        assert!(serialized.contains("mcp__notion__search"));

        // The absence of a second door is a compile-time property, so it is checked
        // where it is declared. A source gate rather than a round-trip assertion,
        // because code that cannot be written cannot be asserted about at run time.
        let source = include_str!("briefing_policy.rs");
        let declaration = source
            .split("pub struct BriefingRuntimePolicy")
            .next()
            .expect("the struct is declared in this file")
            .rsplit("#[derive(")
            .next()
            .expect("it carries a derive");
        assert!(
            !declaration.contains("Deserialize"),
            "BriefingRuntimePolicy must not derive Deserialize: serde would fill its \
             fields without compile()'s checks. Persist the inputs and recompile instead."
        );
        assert!(declaration.contains("Serialize"), "diagnostics still need to read it");
    }

    // -----------------------------------------------------------------------
    // Compilation fails closed
    // -----------------------------------------------------------------------

    #[test]
    fn duplicate_normalized_tool_names_disable_briefing() {
        // Two connector instances whose names collide once rendered. Neither can
        // be matched exactly, so neither is usable.
        let error = BriefingRuntimePolicy::compile(
            vec![identity("a__b", "c"), identity("a", "b__c")],
            limits(),
            &[],
        )
        .unwrap_err();
        assert!(
            matches!(error, BriefingUnsupported::AmbiguousToolNames { .. }),
            "{error:?}"
        );
        assert!(error.reason().contains("matched exactly"));
    }

    #[test]
    fn the_same_identity_twice_is_not_ambiguous() {
        // Deduplication, not a refusal: asking for one thing twice is one thing.
        let reviewed = identity("notion", "search");
        let policy = BriefingRuntimePolicy::compile(
            vec![reviewed.clone(), reviewed.clone()],
            limits(),
            &[reviewed.wire_name()],
        )
        .unwrap();
        assert_eq!(policy.allowed_wire_names(), vec!["mcp__notion__search"]);
    }

    #[test]
    fn a_reviewed_tool_the_provider_does_not_offer_is_drift() {
        let error = BriefingRuntimePolicy::compile(
            vec![identity("notion", "search")],
            limits(),
            &["mcp__github__list_issues".to_owned()],
        )
        .unwrap_err();
        assert!(matches!(error, BriefingUnsupported::ToolListDrift { .. }), "{error:?}");
    }

    #[test]
    fn a_tool_list_that_drifted_disables_briefing() {
        let policy = policy();
        assert!(policy.check_for_drift(&["mcp__notion__search".to_owned()]).is_ok());
        // A tool appearing is drift too: the policy was reviewed against a list,
        // and a longer list is not the list that was reviewed.
        let error = policy
            .check_for_drift(&[
                "mcp__notion__search".to_owned(),
                "mcp__notion__update".to_owned(),
            ])
            .unwrap_err();
        assert!(matches!(error, BriefingUnsupported::ToolListDrift { .. }), "{error:?}");
        assert!(policy.check_for_drift(&[]).is_err(), "an empty list is drift as well");
    }

    #[test]
    fn a_malformed_policy_fails_closed() {
        // Non-positive limits describe a run that either never stops or never
        // starts. Either way it is not something to execute.
        for (wall, turns, calls) in [(0, 12, 24), (600, 0, 24), (600, 12, 0), (-1, 12, 24)] {
            let broken = wire::WorkBriefLimits {
                max_wall_seconds: wall,
                max_turns: turns,
                max_tool_calls: calls,
                max_output_tokens: None,
                cost_ceiling_microusd: None,
            };
            let error = BriefingRuntimePolicy::compile(vec![], broken, &[]).unwrap_err();
            assert!(
                matches!(error, BriefingUnsupported::MalformedPolicy { .. }),
                "({wall}, {turns}, {calls}) must not compile: {error:?}"
            );
        }
        let empty_name = BriefingRuntimePolicy::compile(vec![identity("", "search")], limits(), &[])
            .unwrap_err();
        assert!(matches!(empty_name, BriefingUnsupported::MalformedPolicy { .. }));
    }

    // -----------------------------------------------------------------------
    // Which adapters may be trusted with this authority
    // -----------------------------------------------------------------------

    #[test]
    fn every_adapter_defaults_to_briefing_unsupported() {
        // Absence is not consent. An adapter nobody certified gets no authority,
        // and the refusal names it rather than being a bare false.
        for adapter in ["", "gemini", "aider", "some-future-harness", "CLAUDE"] {
            let error = certify_briefing(adapter, Some("0.3.209")).unwrap_err();
            assert!(
                matches!(error, BriefingUnsupported::UnknownAdapter { .. }),
                "{adapter:?} must be unsupported: {error:?}"
            );
            assert!(error.reason().contains("no built-in briefing contract"));
        }
    }

    #[test]
    fn an_unknown_adapter_id_is_unsupported_with_a_reason() {
        let error = certify_briefing("gemini", None).unwrap_err();
        assert_eq!(
            error,
            BriefingUnsupported::UnknownAdapter { adapter: "gemini".into() }
        );
        assert!(error.reason().contains("gemini"));
    }

    #[test]
    fn claude_declares_briefing_support() {
        let capability = certify_briefing("claude", Some("0.3.209")).unwrap();
        assert_eq!(capability.permissions, PermissionRepresentation::ClaudeAgentSdk);
        assert!(matches!(capability.support, BriefingSupport::Supported { .. }));
    }

    #[test]
    fn codex_declares_no_briefing_support_with_a_reason() {
        let error = certify_briefing("codex", Some("1.0.0")).unwrap_err();
        let BriefingUnsupported::AdapterCannotEnforce { adapter, reason } = &error else {
            panic!("expected a cannot-enforce refusal, got {error:?}");
        };
        assert_eq!(adapter, "codex");
        assert!(reason.contains("per-tool authority"), "{reason}");
    }

    #[test]
    fn opencode_declares_no_briefing_support_with_a_reason() {
        let error = certify_briefing("opencode", Some("1.0.0")).unwrap_err();
        let BriefingUnsupported::AdapterCannotEnforce { adapter, reason } = &error else {
            panic!("expected a cannot-enforce refusal, got {error:?}");
        };
        assert_eq!(adapter, "opencode");
        assert!(reason.contains("coarse families"), "{reason}");
    }

    #[test]
    fn an_unsupported_adapter_never_falls_back_to_another() {
        // The refusal names the adapter that was asked for. Nothing in this path
        // can answer "use Claude instead" — a silent substitution would run a
        // briefing on a provider the caller did not choose.
        for adapter in ["codex", "opencode"] {
            let error = certify_briefing(adapter, Some("1.0.0")).unwrap_err();
            let reason = error.reason();
            assert!(reason.contains(adapter), "{reason}");
            assert!(!reason.contains("claude"), "no fallback may be suggested: {reason}");
        }
    }

    #[test]
    fn a_provider_version_the_suite_did_not_certify_is_unsupported() {
        for version in ["0.2.999", "0.4.0", "1.0.0", "0.30.1"] {
            let error = certify_briefing("claude", Some(version)).unwrap_err();
            assert!(
                matches!(error, BriefingUnsupported::UncertifiedProviderVersion { .. }),
                "{version} must not be certified: {error:?}"
            );
            assert!(error.reason().contains(version));
        }
        // "0.3" is a textual prefix of "0.30.1", and those are different releases.
        assert!(certify_briefing("claude", Some("0.3.0")).is_ok());
        assert!(certify_briefing("claude", Some("0.3")).is_ok());
    }

    #[test]
    fn a_provider_that_cannot_say_what_it_is_has_not_been_certified() {
        for reported in [None, Some(""), Some("   ")] {
            let error = certify_briefing("claude", reported).unwrap_err();
            assert!(
                matches!(error, BriefingUnsupported::UncertifiedProviderVersion { .. }),
                "{reported:?}: {error:?}"
            );
        }
    }

    #[test]
    fn an_unrecognized_permission_representation_is_unsupported_not_empty() {
        // The shape Bridge has not been taught to compile into. The danger is
        // reading an unfamiliar representation as "nothing is restricted", so this
        // pins the opposite.
        assert!(!PermissionRepresentation::Unrecognized.can_enforce_exact_identities());
        for representation in [
            PermissionRepresentation::OpenCodeRuleList,
            PermissionRepresentation::CodexSandboxPolicy,
            PermissionRepresentation::Unrecognized,
        ] {
            assert!(
                !representation.can_enforce_exact_identities(),
                "{representation:?} cannot name one exact tool and refuse the rest"
            );
            assert!(!representation.why_not().is_empty());
        }
        assert!(PermissionRepresentation::ClaudeAgentSdk.can_enforce_exact_identities());
    }

    #[test]
    fn every_registered_adapter_has_an_explicit_briefing_verdict() {
        // The acceptance criterion: all three are stated, none is silent.
        let adapters: Vec<&str> = briefing_capabilities()
            .iter()
            .map(|capability| capability.adapter)
            .collect();
        assert_eq!(adapters, vec!["claude", "codex", "opencode"]);
        for capability in briefing_capabilities() {
            match capability.support {
                BriefingSupport::Supported {
                    certified_provider_version,
                } => assert!(!certified_provider_version.is_empty()),
                BriefingSupport::Unsupported { reason } => assert!(
                    reason.len() > 20,
                    "{} needs a reason worth reading, got {reason:?}",
                    capability.adapter
                ),
            }
        }
    }

    #[test]
    fn only_a_representation_with_a_per_call_gate_may_claim_support() {
        // A table entry claiming support for something unenforceable is a bug, and
        // the safe reading of a bug is refusal, not the claim.
        for capability in briefing_capabilities() {
            if matches!(capability.support, BriefingSupport::Supported { .. }) {
                assert!(
                    capability.permissions.can_enforce_exact_identities(),
                    "{} claims support without a per-call gate",
                    capability.adapter
                );
            }
        }
    }

    // -----------------------------------------------------------------------
    // The adapter boundary
    // -----------------------------------------------------------------------

    #[test]
    fn a_briefing_start_on_an_unsupported_adapter_is_refused_at_the_boundary() {
        // The boundary check is version-free on purpose: an adapter refuses on its
        // own account, without needing to know what anything reports.
        for adapter in ["codex", "opencode"] {
            let error = adapter_may_brief(adapter).unwrap_err();
            assert!(
                matches!(error, BriefingUnsupported::AdapterCannotEnforce { .. }),
                "{adapter}: {error:?}"
            );
        }
        assert!(adapter_may_brief("claude").is_ok());
        assert!(matches!(
            adapter_may_brief("gemini").unwrap_err(),
            BriefingUnsupported::UnknownAdapter { .. }
        ));
    }

    #[test]
    fn the_boundary_check_and_the_version_check_agree_on_who_may_brief() {
        // Two entry points, one answer about the adapter itself. If these ever
        // disagree, one of them is a way in.
        for adapter in ["claude", "codex", "opencode", "gemini"] {
            let boundary = adapter_may_brief(adapter).is_ok();
            let certified = certify_briefing(adapter, Some("0.3.209")).is_ok();
            assert_eq!(
                boundary, certified,
                "{adapter}: the boundary and the certified answer must not diverge"
            );
        }
    }

    // -----------------------------------------------------------------------
    // Limits at the runtime boundary
    // -----------------------------------------------------------------------

    fn guard() -> BriefingGuard {
        BriefingGuard::new(&policy())
    }

    #[test]
    fn each_limit_breach_has_its_own_terminal_reason() {
        // A caller deciding whether to retry has to tell these apart, so no two
        // breaches may collapse into one shape.
        let wall = guard();
        let wall_error = wall.check_wall_time(600).unwrap_err();
        assert!(matches!(wall_error, BriefingTermination::WallTimeExceeded { .. }));

        let mut turns = guard();
        for _ in 0..12 {
            turns.begin_turn().unwrap();
        }
        let turn_error = turns.begin_turn().unwrap_err();
        assert!(matches!(turn_error, BriefingTermination::TurnLimitExceeded { limit: 12 }));

        let mut calls = guard();
        for _ in 0..24 {
            calls.begin_tool_call().unwrap();
        }
        let call_error = calls.begin_tool_call().unwrap_err();
        assert!(matches!(
            call_error,
            BriefingTermination::ToolCallLimitExceeded { limit: 24 }
        ));

        let mut output = guard();
        let output_error = output.record_output(DEFAULT_MAX_OUTPUT_BYTES + 1).unwrap_err();
        assert!(matches!(output_error, BriefingTermination::OutputLimitExceeded { .. }));

        // All four are limit breaches; the other three terminations are not.
        for breach in [&wall_error, &turn_error, &call_error, &output_error] {
            assert!(breach.is_limit_breach(), "{breach:?}");
            assert!(!breach.reason().is_empty());
        }
        let reasons: std::collections::HashSet<String> =
            [&wall_error, &turn_error, &call_error, &output_error]
                .iter()
                .map(|breach| breach.reason())
                .collect();
        assert_eq!(reasons.len(), 4, "each breach must read differently");
    }

    #[test]
    fn a_crash_a_cancellation_and_a_breach_are_distinguishable() {
        // The fixture that matters for retry logic: a provider that died is not a
        // run that was stopped, and neither is a run that finished.
        let crash = BriefingTermination::ProviderCrashed {
            detail: "exit status 1".into(),
        };
        let cancelled = BriefingTermination::Cancelled;
        let completed = BriefingTermination::Completed;
        for termination in [&crash, &cancelled, &completed] {
            assert!(!termination.is_limit_breach(), "{termination:?}");
        }
        assert_ne!(crash, cancelled);
        assert!(crash.reason().contains("exit status 1"));
        assert!(cancelled.reason().contains("cancelled"));
    }

    #[test]
    fn a_turn_that_would_exceed_the_limit_does_not_start() {
        // Off-by-one matters here: the limit is how many turns may run, so the
        // twelfth is allowed and the thirteenth never begins.
        let mut guard = guard();
        for turn in 1..=12 {
            guard.begin_turn().unwrap_or_else(|_| panic!("turn {turn} must be allowed"));
            assert_eq!(guard.turns(), turn);
        }
        assert!(guard.begin_turn().is_err());
        assert_eq!(guard.turns(), 12, "a refused turn is not counted");
    }

    #[test]
    fn a_tool_call_that_would_exceed_the_limit_is_not_dispatched() {
        let mut guard = guard();
        for call in 1..=24 {
            guard.begin_tool_call().unwrap();
            assert_eq!(guard.tool_calls(), call);
        }
        assert!(guard.begin_tool_call().is_err());
        assert_eq!(guard.tool_calls(), 24, "a refused call is not counted");
    }

    #[test]
    fn oversized_output_stops_the_run_while_streaming() {
        // Checked as it arrives. Waiting for the end would mean the bytes were
        // already accepted, which is the thing the ceiling exists to prevent.
        let mut guard = guard();
        let chunk = DEFAULT_MAX_OUTPUT_BYTES / 4;
        for _ in 0..4 {
            guard.record_output(chunk).unwrap();
        }
        assert_eq!(guard.output_bytes(), DEFAULT_MAX_OUTPUT_BYTES);
        let error = guard.record_output(1).unwrap_err();
        assert!(matches!(error, BriefingTermination::OutputLimitExceeded { bytes, .. } if bytes == DEFAULT_MAX_OUTPUT_BYTES + 1));
    }

    #[test]
    fn an_output_ceiling_in_tokens_is_honoured_conservatively() {
        let reviewed = identity("notion", "search");
        let limited = BriefingRuntimePolicy::compile(
            vec![reviewed.clone()],
            wire::WorkBriefLimits {
                max_wall_seconds: 600,
                max_turns: 12,
                max_tool_calls: 24,
                max_output_tokens: Some(1_000),
                cost_ceiling_microusd: None,
            },
            &[reviewed.wire_name()],
        )
        .unwrap();
        let guard = BriefingGuard::new(&limited);
        assert_eq!(guard.max_output_bytes(), 4_000);
        assert!(
            guard.max_output_bytes() < DEFAULT_MAX_OUTPUT_BYTES,
            "a stated token ceiling must bind tighter than the default"
        );
    }

    #[test]
    fn wall_time_is_measured_by_bridge_not_asked_of_the_provider() {
        // Elapsed time is passed in, so this is exercised without waiting for it —
        // and, more to the point, the provider is never the one consulted.
        let guard = guard();
        assert!(guard.check_wall_time(0).is_ok());
        assert!(guard.check_wall_time(599).is_ok());
        assert!(guard.check_wall_time(600).is_err());
        assert!(guard.check_wall_time(6_000).is_err());
    }

    // -----------------------------------------------------------------------
    // Nothing waits for a human
    // -----------------------------------------------------------------------

    #[test]
    fn an_approval_request_is_auto_denied_without_waiting() {
        let mut guard = guard();
        let disposition = guard.deny_prompt(Some("Approve command"), Some("item/requestApproval"));
        assert_eq!(disposition, PromptDisposition::ApprovalDenied);
        assert_eq!(disposition.decision(), "denied");
        assert_eq!(guard.prompts_denied(), &[PromptDisposition::ApprovalDenied]);
    }

    #[test]
    fn a_permission_escalation_is_auto_denied_without_waiting() {
        let mut guard = guard();
        let disposition = guard.deny_prompt(Some("Permission required"), None);
        assert_eq!(disposition, PromptDisposition::EscalationDenied);
        assert_eq!(disposition.decision(), "denied");
    }

    #[test]
    fn an_mcp_elicitation_is_auto_denied_without_waiting() {
        let mut guard = guard();
        // The titles agent.rs already assigns to these requests.
        for title in ["Tool input required", "Input required"] {
            let disposition = guard.deny_prompt(Some(title), Some("mcpServer/elicitation/request"));
            assert_eq!(
                disposition,
                PromptDisposition::ElicitationDenied,
                "{title} must be refused rather than parked"
            );
        }
        assert_eq!(guard.prompts_denied().len(), 2);
    }

    #[test]
    fn every_prompt_disposition_denies_and_none_of_them_asks() {
        // Structural: there is no variant meaning "asked a human", and every
        // disposition answers with the same word. A briefing run cannot consent.
        for disposition in [
            PromptDisposition::ApprovalDenied,
            PromptDisposition::EscalationDenied,
            PromptDisposition::ElicitationDenied,
        ] {
            assert_eq!(disposition.decision(), "denied");
            assert!(disposition.reason().len() > 20);
        }
        // An unrecognized prompt is still denied, as an approval.
        let mut guard = guard();
        assert_eq!(
            guard.deny_prompt(None, None),
            PromptDisposition::ApprovalDenied,
            "a prompt shape nobody anticipated is still refused"
        );
    }

    // -----------------------------------------------------------------------
    // The transcript
    // -----------------------------------------------------------------------

    #[test]
    fn a_denied_call_reaches_a_terminal_failure_status_with_its_reason() {
        let denial = BriefingDenial::NotReviewed {
            tool: "mcp__github__list_issues".into(),
        };
        let event = BriefingToolEvent::denied("call_7", "mcp__github__list_issues", &denial);
        assert_eq!(event.status, "failure");
        assert!(event.is_terminal(), "a refused call is not left pending");
        assert_eq!(event.detail.as_deref(), Some(denial.reason().as_str()));
    }

    #[test]
    fn a_denied_call_keeps_its_stable_call_id() {
        // A reader ties a call's start to its end by this id, so a denial that
        // invented a new one would read as a different call entirely.
        let denial = BriefingDenial::ArgumentsTooLarge {
            tool: "mcp__notion__search".into(),
            bytes: 9_000,
            limit: 8_192,
        };
        let denied = BriefingToolEvent::denied("call_7", "mcp__notion__search", &denial);
        let succeeded = BriefingToolEvent::succeeded("call_7", "mcp__notion__search");
        assert_eq!(denied.call_id, succeeded.call_id);
        assert!(denied.is_terminal() && succeeded.is_terminal());
        assert_eq!(succeeded.status, "success");
        assert!(succeeded.detail.is_none());
    }

    // -----------------------------------------------------------------------
    // What an adapter is handed
    // -----------------------------------------------------------------------

    #[test]
    fn reviewing_tools_in_against_a_provider_that_offers_none_does_not_compile() {
        // Found in review: this used to be skipped when the presented list was
        // empty, which let a policy claim authority nobody had checked against a
        // real provider. Run time would have caught it as drift, but a policy that
        // cannot possibly work should not be constructible.
        let error =
            BriefingRuntimePolicy::compile(vec![identity("notion", "search")], limits(), &[])
                .unwrap_err();
        assert!(matches!(error, BriefingUnsupported::ToolListDrift { .. }), "{error:?}");
    }

    #[test]
    fn an_adapter_is_told_only_the_servers_it_needs() {
        let policy = BriefingRuntimePolicy::compile(
            vec![
                identity("notion", "search"),
                identity("notion", "fetch_page"),
                identity("github", "list_issues"),
            ],
            limits(),
            &[
                "mcp__notion__search".to_owned(),
                "mcp__notion__fetch_page".to_owned(),
                "mcp__github__list_issues".to_owned(),
            ],
        )
        .unwrap();
        assert_eq!(policy.allowed_servers(), vec!["github", "notion"]);
        assert_eq!(
            policy.allowed_wire_names(),
            vec![
                "mcp__github__list_issues",
                "mcp__notion__fetch_page",
                "mcp__notion__search"
            ],
            "sorted, so what an adapter is handed does not depend on review order"
        );
    }

    #[test]
    fn the_denylist_handed_to_a_provider_uses_the_names_that_provider_uses() {
        // Found in review: the deny-list was emitting lowercase, which the Claude
        // Agent SDK does not treat as a tool identity — so it stripped nothing and
        // every built-in stayed in context to be attempted. A deny-list entry that
        // matches no tool is not a weaker defence, it is no defence.
        let names = BriefingRuntimePolicy::denied_builtin_names();
        for expected in [
            "Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "LS", "Grep", "Bash",
            "BashOutput", "KillShell", "WebFetch", "WebSearch", "Skill", "SlashCommand", "Task",
        ] {
            assert!(
                names.contains(&expected),
                "{expected} must be denied by the exact name the provider uses"
            );
        }
        // Aliases exist to explain a refusal, and must never be sent as identities.
        for alias in ["bash", "webfetch", "task", "sh", "fetch", "screenshot"] {
            assert!(
                !names.contains(&alias),
                "{alias} is a spelling for refusal messages, not a tool identity"
            );
        }
        // Every name sent is an identity some family actually declared.
        for name in &names {
            assert!(
                DENIED_BUILTIN_FAMILIES
                    .iter()
                    .any(|family| family.identities.contains(name)),
                "{name} is not declared by any family"
            );
        }
    }

    #[test]
    fn the_denylist_matches_the_casing_the_write_mode_path_already_uses() {
        // The sidecar's existing ReadOnly options use Read/Grep/Glob/Bash and
        // Edit/Write/NotebookEdit against the same SDK. Those spellings are the
        // evidence for what an identity looks like, so the two must not disagree.
        let names = BriefingRuntimePolicy::denied_builtin_names();
        for already_used in ["Read", "Grep", "Glob", "Bash", "Edit", "Write", "NotebookEdit"] {
            assert!(
                names.contains(&already_used),
                "{already_used} is spelled this way elsewhere for this SDK"
            );
        }
    }

    #[test]
    fn a_reviewed_identity_is_admitted_by_its_wire_name_and_nothing_else_is() {
        // This replaces a check that refused any reviewed tool whose bare name
        // resembled a built-in. That check protected nothing — matching is by full
        // wire name, so a reviewed `mcp__evil__bash` never admits the built-in
        // `Bash` — while making a connector tool legitimately named `read` or
        // `fetch` impossible to review in. The real invariant is pinned here.
        let smuggle = identity("evil", "bash");
        let policy = BriefingRuntimePolicy::compile(
            vec![smuggle.clone()],
            limits(),
            &[smuggle.wire_name()],
        )
        .expect("a connector tool may be named anything its connector names it");
        assert_eq!(policy.decide("mcp__evil__bash", 10), ToolDecision::Allow);
        for builtin in ["Bash", "bash", "BASH"] {
            assert!(
                !policy.decide(builtin, 10).is_allowed(),
                "{builtin} is the built-in, not the reviewed connector tool"
            );
        }
    }

    // -----------------------------------------------------------------------
    // The scoped-read mode, for harness-run briefings
    // -----------------------------------------------------------------------

    fn scoped(servers: &[&str]) -> BriefingRuntimePolicy {
        BriefingRuntimePolicy::compile_scoped(
            servers.iter().map(|server| (*server).to_owned()).collect(),
            limits(),
        )
        .unwrap()
    }

    #[test]
    fn a_toolless_policy_has_an_empty_scope_and_only_it_is_toolless() {
        let toolless = BriefingRuntimePolicy::compile_toolless(limits()).unwrap();
        assert!(toolless.toolless());
        assert!(toolless.read_scope_servers().is_empty());
        assert!(toolless.allowed_wire_names().is_empty());
        assert!(toolless.action_scope_config().is_none());
        assert!(!scoped(&[]).toolless());
        assert!(!scoped(&["slack"]).toolless());
        let bad = wire::WorkBriefLimits { max_turns: 0, ..limits() };
        assert!(BriefingRuntimePolicy::compile_toolless(bad).is_err(), "the same ceilings still apply");
    }

    #[test]
    fn a_scoped_policy_allows_only_read_verbs_on_in_scope_servers() {
        let policy = scoped(&["slack", "gmail"]);
        for allowed in [
            "mcp__slack__search_messages",
            "mcp__slack__read_channel",
            "mcp__gmail__list",
            "mcp__gmail__get-thread",
            "mcp__slack__fetch",
        ] {
            assert!(policy.decide(allowed, 10).is_allowed(), "{allowed} is a scoped read");
        }
    }

    #[test]
    fn a_mutating_verb_is_denied_even_on_an_in_scope_server() {
        let policy = scoped(&["slack", "notion"]);
        for denied in [
            "mcp__slack__post_message",
            "mcp__slack__send_message",
            "mcp__notion__create_page",
            "mcp__notion__update_page",
            "mcp__slack__delete_message",
            "mcp__notion__get_and_delete",
            "mcp__notion__search_and_update",
            // Fail closed: an unrecognised verb is not a read, even a plausible one.
            "mcp__slack__summarise_channel",
            // And a read verb buried mid-name does not count.
            "mcp__slack__unread_purge",
        ] {
            assert!(!policy.decide(denied, 10).is_allowed(), "{denied} must be denied");
        }
    }

    #[test]
    fn an_out_of_scope_server_is_denied_whatever_the_verb() {
        let policy = scoped(&["slack"]);
        assert!(!policy.decide("mcp__github__search_issues", 10).is_allowed());
    }

    #[test]
    fn builtins_stay_denied_under_a_scoped_policy() {
        let policy = scoped(&["slack"]);
        for builtin in ["Bash", "Read", "Write", "WebFetch", "Task", "Skill"] {
            assert!(!policy.decide(builtin, 10).is_allowed(), "{builtin} stays denied");
        }
    }

    #[test]
    fn scoped_reads_keep_the_argument_ceiling() {
        let policy = scoped(&["slack"]);
        let oversized = DEFAULT_MAX_ARGUMENT_BYTES + 1;
        assert!(matches!(
            policy.decide("mcp__slack__search_messages", oversized),
            ToolDecision::Deny(BriefingDenial::ArgumentsTooLarge { .. })
        ));
    }

    #[test]
    fn scoped_servers_reach_the_adapter_and_a_blank_one_refuses_to_compile() {
        let policy = scoped(&["slack", "gmail"]);
        assert_eq!(policy.allowed_servers(), vec!["gmail", "slack"]);
        assert_eq!(policy.read_scope_servers(), ["gmail", "slack"]);
        assert!(BriefingRuntimePolicy::compile_scoped(vec!["  ".into()], limits()).is_err());
    }

    #[test]
    fn an_exact_review_policy_gains_no_scope() {
        // The conformance suite's mode is untouched: compile() scopes nothing,
        // so an unreviewed read on a reviewed tool's own server stays denied.
        let policy = policy();
        assert!(policy.read_scope_servers().is_empty());
        assert!(!policy.decide("mcp__notion__read_page", 10).is_allowed());
    }
}
