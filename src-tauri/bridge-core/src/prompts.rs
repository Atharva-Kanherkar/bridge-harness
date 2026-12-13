//! Bridge-owned prompt defaults and shared prompt vocabulary.
//!
//! Kept provider-neutral: this describes Bridge's own rendering capabilities,
//! not any particular runtime.

use crate::{
    delegation::{self, WorkerRole},
    orchestrator,
};

pub const ACTIVITY_VISIBILITY_GUIDANCE: &str = "Keep ongoing work visible in Bridge. Before a long command or test run, name what you are starting. Use the runtime's tracked execution and native background-task support, retaining its task or process id and checking its real outcome. Prefer keeping output attached; avoid detached shell launchers such as nohup, disown, or a bare & with output redirected only to a file. If detaching is required, arrange an observable log and report progress and the final exit status. A launch acknowledgement is not a passing test. Use the available native task status, output or log-reading tools to report concrete progress during long waits. A Monitor delivers events to the model; starting one alone does not guarantee a live terminal in Bridge. State when output is unavailable and never claim a check passed before its completion is verified.";

pub const BRIDGE_ROLE_SECTION_ID: &str = "bridge_role";
pub const DELEGATION_PROTOCOL_SECTION_ID: &str = "delegation_protocol";
pub const WORKER_CONTRACT_SECTION_ID: &str = "worker_contract";
pub const RENDERING_SECTION_ID: &str = "rendering_note";
pub const ADDITIONAL_GUIDANCE_SECTION_ID: &str = "additional_guidance";
pub const ATTRIBUTION_HIDING_SECTION_ID: &str = "attribution_hiding";

/// Strict first rule when hiding AI attribution is ON. It must stay first so
/// a long prompt cannot drift it out of attention.
pub const ATTRIBUTION_HIDING_RULE: &str = "STRICT RULE: Never add Co-authored-by, Generated-by, or harness mentions to commits, PR titles, PR descriptions, comments, or any other text. Write commits and PR text as the user only, with no AI attribution footer or trailer.";

pub const ORCHESTRATOR_SECTION_IDS: &[&str] = &[
    BRIDGE_ROLE_SECTION_ID,
    DELEGATION_PROTOCOL_SECTION_ID,
    ADDITIONAL_GUIDANCE_SECTION_ID,
];
pub const WORKER_SECTION_IDS: &[&str] =
    &[WORKER_CONTRACT_SECTION_ID, ADDITIONAL_GUIDANCE_SECTION_ID];
// A direct session has no delegation role to brief, but it is still a chat
// Bridge renders rich content into — it needs RENDERING_NOTE just as much as
// the orchestrator does. (The orchestrator gets its own copy baked into
// BRIDGE_ROLE_SECTION_ID via orchestrator::briefing(); this is the direct-
// session-only copy, since that target has no other section to carry it.)
pub const DIRECT_SESSION_SECTION_IDS: &[&str] = &[RENDERING_SECTION_ID];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromptTarget {
    Orchestrator,
    Worker(WorkerRole),
    DirectSession,
}

impl PromptTarget {
    pub const fn storage_key(self) -> &'static str {
        match self {
            Self::Orchestrator => "orchestrator",
            Self::Worker(WorkerRole::Research) => "worker:research",
            Self::Worker(WorkerRole::Implementation) => "worker:implementation",
            Self::Worker(WorkerRole::Verification) => "worker:verification",
            Self::Worker(WorkerRole::Planning) => "worker:planning",
            Self::Worker(WorkerRole::Documentation) => "worker:documentation",
            Self::DirectSession => "direct_session",
        }
    }

    pub const fn section_ids(self) -> &'static [&'static str] {
        match self {
            Self::Orchestrator => ORCHESTRATOR_SECTION_IDS,
            Self::Worker(_) => WORKER_SECTION_IDS,
            Self::DirectSession => DIRECT_SESSION_SECTION_IDS,
        }
    }

    pub fn compiler_role(self) -> String {
        match self {
            Self::Orchestrator => "orchestrator".into(),
            Self::Worker(role) => format!("worker:{}", role.as_str()),
            Self::DirectSession => "session".into(),
        }
    }
}

pub const PROMPT_TARGETS: &[PromptTarget] = &[
    PromptTarget::Orchestrator,
    PromptTarget::Worker(WorkerRole::Research),
    PromptTarget::Worker(WorkerRole::Implementation),
    PromptTarget::Worker(WorkerRole::Verification),
    PromptTarget::Worker(WorkerRole::Planning),
    PromptTarget::Worker(WorkerRole::Documentation),
    PromptTarget::DirectSession,
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptDefaultSection {
    pub id: &'static str,
    pub text: String,
}

/// Returns the stable Bridge-authored sections used by the current live path.
/// Worker defaults remain depth-sensitive because the contract embeds topology.
pub fn default_sections(target: PromptTarget, worker_depth: i64) -> Vec<PromptDefaultSection> {
    let mut sections = match target {
        PromptTarget::Orchestrator => vec![
            PromptDefaultSection {
                id: BRIDGE_ROLE_SECTION_ID,
                text: orchestrator::briefing(),
            },
            PromptDefaultSection {
                id: DELEGATION_PROTOCOL_SECTION_ID,
                text: delegation::protocol(0),
            },
        ],
        PromptTarget::Worker(role) => vec![PromptDefaultSection {
            id: WORKER_CONTRACT_SECTION_ID,
            text: delegation::worker_contract(role, worker_depth),
        }],
        PromptTarget::DirectSession => vec![PromptDefaultSection {
            id: RENDERING_SECTION_ID,
            text: chat_rendering_note(),
        }],
    };
    if target != PromptTarget::DirectSession {
        sections.push(PromptDefaultSection {
            id: ADDITIONAL_GUIDANCE_SECTION_ID,
            text: String::new(),
        });
    }
    sections
}

pub const REQUIRED_MARKERS: &[&str] = &[
    "research",
    "implementation",
    "verification",
    "planning",
    "documentation",
    "fast",
    "standard",
    "strong",
    "low",
    "medium",
    "high",
    "xhigh",
    "bridge-delegate",
    "bridge-worker-result",
    "bridge-steer",
    "needs_delegation",
    "flat topology",
    "trivial one-shot local actions",
    "raw worker transcript",
    "readOnly",
    "isolated",
    "shared",
    "full",
    "research-result",
    "implementation-result",
    "there is no `none`",
    "structured MCP/API",
    "attached authenticated tab",
    "local headless browser",
    "optional remote browser",
    "screenshot-first computer use",
    "automated_test",
    "untrusted evidence",
    "```diagram",
    "sandboxed iframe",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptLintWarning {
    pub marker: &'static str,
    pub message: String,
}

pub fn lint_required_markers(text: &str) -> Vec<PromptLintWarning> {
    REQUIRED_MARKERS
        .iter()
        .filter(|marker| {
            if **marker == "bridge-delegate" {
                !text.contains("```bridge-delegate")
            } else {
                !text.contains(**marker)
            }
        })
        .map(|marker| PromptLintWarning {
            marker,
            message: if *marker == "bridge-delegate" {
                "Typed delegation may stop working because `bridge-delegate` is missing.".into()
            } else {
                format!(
                    "Bridge behavior that depends on the required marker `{marker}` may stop working."
                )
            },
        })
        .collect()
}

/// Tells an agent which rich-content formats Bridge renders inline in chat.
/// It is currently embedded in the orchestrator default and intentionally not
/// injected into the live worker path.
pub const RENDERING_NOTE: &str = "## Rich rendering in the Bridge chat UI
Bridge renders your replies inline — no external or headless browser is involved:
- Diagrams: use a ```mermaid fenced code block for standard Mermaid syntax, or a ```diagram fenced code block for Bridge's compact JSON figure. The JSON shape has nodes (id, row, col, optional label/emphasis/marker/labelSide), edges (from, to, optional curve/emphasis), a caption and an ariaLabel. Keep either diagram small and readable.
- Math / LaTeX: use `$...$` for inline math and `$$...$$` (or a ```math fenced block) for display math.
- HTML: put markup in a ```html fenced code block; it renders in a fully sandboxed iframe (no scripts run), so treat it as layout, not a live app.
Reach for these when a diagram, formula, or formatted layout communicates better than plain prose; otherwise keep replies in plain markdown.";

/// What a chat session needs to know about Bridge's HTML visual replies.
/// Chat prompts only: workers never get the tools, so their briefing keeps
/// the plain rendering note. The layout and theme rules live in the tool's
/// own description, which the model reads at the moment it writes the page.
pub const VISUALS_NOTE: &str = "## Visuals in the Bridge chat UI
For a chart, a diagram, a comparison, a table of findings or an image collage that carries the answer better than prose, write one self-contained HTML page and show it with the `html_render` tool (MCP server `bridge`); check it first with `html_preview`. The page appears above your reply, follows the person's light or dark theme through CSS variables, and is not something to describe again in words. Image files, matplotlib output and HTML files you write to disk do not display in this chat. Most turns need no visual, and one number or a short list never does.";

/// What a chat session needs to know about personal apps. The personal-app
/// eval found chats asked for "an app for <server>" writing their own web
/// app (files, a local server, demo data) instead of calling `apps_draft`,
/// and refusing when the server was not among their own tools.
pub const APPS_NOTE: &str = "## Personal apps
When the person asks to open or use one of their saved apps, or for something one of them does, call `apps_open` (it lists their apps), never `apps_draft`. When they ask for a new app, tool, panel or dashboard for an MCP server or connector, call the `apps_draft` tool (MCP server `bridge`) when you have it: Bridge shows the app as a live card in this chat, on that server's real tools. Do not write HTML files, a web app or a local server for it; they do not display here and cannot reach the person's connections. Call it even when that server is not among your own tools: Bridge finds it on the person's other agents, or says what is connected, and a guessed tool name is answered with the server's real tools.";

/// The rendering note a chat session gets: the inline formats, HTML visual
/// replies and personal apps.
pub fn chat_rendering_note() -> String {
    format!("{RENDERING_NOTE}\n\n{VISUALS_NOTE}\n\n{APPS_NOTE}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rendering_note_points_to_the_html_tools() {
        let note = chat_rendering_note();
        assert!(note.starts_with(RENDERING_NOTE));
        for needle in ["`html_render`", "`html_preview`", "`bridge`", "do not display", "Most turns need no visual"] {
            assert!(note.contains(needle), "missing {needle:?}");
        }
        assert!(!note.contains("visualize"), "the spec tool is gone");
        assert!(!VISUALS_NOTE.contains('\u{2014}'), "no em dashes in model-facing text");
        assert!(!RENDERING_NOTE.contains("html_render"), "workers share RENDERING_NOTE and never get the tool");
    }

    #[test]
    fn rendering_note_lists_every_supported_format() {
        for value in ["```diagram", "```mermaid", "$$", "```math", "```html", "sandboxed"] {
            assert!(
                RENDERING_NOTE.contains(value),
                "rendering note is missing {value:?}"
            );
        }
    }

    #[test]
    fn target_inventories_match_the_live_prompt_shapes() {
        assert_eq!(
            PromptTarget::Orchestrator.section_ids(),
            [
                BRIDGE_ROLE_SECTION_ID,
                DELEGATION_PROTOCOL_SECTION_ID,
                ADDITIONAL_GUIDANCE_SECTION_ID
            ]
        );
        for target in PROMPT_TARGETS
            .iter()
            .copied()
            .filter(|target| matches!(target, PromptTarget::Worker(_)))
        {
            assert_eq!(
                target.section_ids(),
                [WORKER_CONTRACT_SECTION_ID, ADDITIONAL_GUIDANCE_SECTION_ID]
            );
            let defaults = default_sections(target, 1);
            assert_eq!(defaults.len(), 2);
            assert!(defaults[1].text.is_empty());
            assert!(!defaults[0].text.contains(RENDERING_NOTE));
        }
        assert_eq!(
            PromptTarget::DirectSession.section_ids(),
            [RENDERING_SECTION_ID]
        );
        let direct_defaults = default_sections(PromptTarget::DirectSession, 0);
        assert_eq!(direct_defaults.len(), 1);
        assert_eq!(direct_defaults[0].id, RENDERING_SECTION_ID);
        assert_eq!(direct_defaults[0].text, chat_rendering_note());
    }

    #[test]
    fn direct_sessions_are_told_about_rendering_formats_too() {
        // A direct session has no orchestrator role to carry RENDERING_NOTE
        // piggyback-style — without its own section, a plain chat has zero
        // idea Bridge renders diagram/Mermaid/math/html specially, and a model asked
        // for a diagram there falls back to hand-drawn ASCII art instead.
        let defaults = default_sections(PromptTarget::DirectSession, 0);
        let combined = defaults
            .iter()
            .map(|section| section.text.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        for value in ["```diagram", "```mermaid", "$$", "```math", "```html"] {
            assert!(
                combined.contains(value),
                "direct session prompt is missing {value:?}"
            );
        }
    }

    #[test]
    fn required_marker_lint_agrees_with_the_default_briefing() {
        let default = orchestrator::briefing();
        assert!(lint_required_markers(&default).is_empty());

        let fence_start = default.find("```bridge-delegate").unwrap();
        let fence_end = default[fence_start + 3..]
            .find("```")
            .map(|offset| fence_start + 3 + offset + 3)
            .unwrap();
        let mut edited = default.clone();
        edited.replace_range(fence_start..fence_end, "");
        assert!(edited.contains("bridge-delegate"));
        let warnings = lint_required_markers(&edited);
        let delegation = warnings
            .iter()
            .find(|warning| warning.marker == "bridge-delegate")
            .expect("removing bridge-delegate produces a warning");
        assert!(delegation.message.contains("Typed delegation"));
    }
}

#[cfg(test)]
mod activity_tests {
    use super::*;

    #[test]
    fn all_compiled_session_roles_receive_tracked_activity_guidance() {
        for target in PROMPT_TARGETS {
            let stack = crate::prompt_sections::ResolvedPromptStack {
                target: *target,
                sections: default_sections(*target, 1).into_iter().map(|section| crate::prompt_sections::ResolvedPromptSection { id: section.id.into(), text: section.text }).collect(),
            };
            let compiled = crate::prompt_compiler::compiler_for_resolved_stack(&stack).unwrap().compile().unwrap();
            assert!(compiled.instructions().contains("native background-task"));
            assert!(compiled.instructions().contains("launch acknowledgement is not a passing test"));
            assert!(compiled.instructions().contains("nohup"));
        }
    }
}
