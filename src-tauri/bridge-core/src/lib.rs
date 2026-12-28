//! Tauri-free runtime for Bridge.
//!
//! Everything the desktop shell does that is not IPC wiring lives here: the
//! SQLite stores, harness adapters, PTY session runtimes, delegation policy,
//! worktree coordination, and supervision. The [`BridgeCore`] runtime owns
//! that state; hosts (the Tauri shell today, a headless daemon later) wrap it
//! in their own transport.

pub mod account_secrets;
pub(crate) mod account_usage;
pub mod api_keys;
pub mod acp_agents;
pub mod acp_events;
pub mod acp_harness;
pub mod acp_registry;
pub mod acp_registry_install;
pub mod acp_session;
pub mod adapters;
pub mod agent_availability;
pub mod device_tools;
#[cfg(test)]
mod device_tools_eval;
pub mod devices;
pub mod disk_space;
pub mod storage_agent;
pub mod storage_sweep;
pub mod agent;
pub mod agent_config;
pub mod agent_integration;
pub mod agent_lifecycle;
pub mod analytics;
pub mod artifacts;
pub mod artifacts_agent;
pub mod attention;
pub mod attention_presence;
pub mod attention_wait;
pub mod auto;
pub mod auto_run;
pub mod api;
pub mod app_state_delta;
pub mod apps;
pub mod app_preferences;
pub mod approvals;
pub mod attribution_settings;
pub mod delegation_notify;
pub mod automations;
pub mod backend_binding;
mod background_activity;
pub mod bench;
pub mod binary;
pub mod briefing_conformance;
pub mod briefing_policy;
pub mod build_cache;
pub mod browser_bridge;
/// Throwaway browser clones on a RAM disk. macOS only: it needs `hdiutil` and
/// `diskutil`, and the attached-tab bridge above stays the cross-platform path.
#[cfg(target_os = "macos")]
pub mod browser_clone;
/// Two-layer containment for a browser clone: a request checker on the CDP
/// Fetch domain and a local egress proxy. Shares an allow list with the clone.
#[cfg(target_os = "macos")]
pub mod browser_clone_guard;
/// macOS-only, one-domain cookie import from the user's Chrome or Brave
/// profile, decrypting via the system Keychain. Never reads the password store.
#[cfg(target_os = "macos")]
pub mod browser_clone_signin;
/// The narrow, capability-bound command surface an agent uses to drive one
/// guarded clone. No cookie, storage, or eval kind exists on it.
#[cfg(target_os = "macos")]
pub mod clone_browser_tool;
#[cfg(all(test, target_os = "macos"))]
mod clone_browser_eval;
#[cfg(test)]
mod orchestrator_wait_eval;
#[cfg(test)]
mod perf_bench;
#[cfg(test)]
mod settings_tools_eval;
#[cfg(test)]
pub(crate) mod test_exec;
/// Composes the clone process, guard, sign-in, and agent tool into the
/// actual flow: approve, spawn, sign in, arm, drive, and destroy.
#[cfg(target_os = "macos")]
pub mod clone_orchestrator;
pub mod builtin_compatibility;
mod cached_sql;
pub mod capability_projection;
pub mod chat_changes;
pub mod chat_search;
pub mod chat_defaults;
pub mod chat_layout;
pub mod chat_prewarm;
pub mod chat_warmup;
pub mod check_runner;
pub mod claude_adapter;
pub mod claude_import;
pub mod codex_import;
pub mod conductor_import;
pub mod opencode_import;
pub mod orca_import;
pub mod superset_import;
pub mod t3code_import;
pub mod codex_adapter;
mod codex_update;
pub mod compaction_controller;
pub mod connector_eval;
pub mod connector_inbox;
pub mod connector_runs;
pub mod connector_settings;
pub mod connector_runs_live;
pub mod connector_surface;
pub mod completion;
pub mod context;
pub mod context_breakdown;
pub mod context_inventory;
pub mod context_windows;
pub mod entry_tokens;
pub mod folder_trust;
pub mod credential_broker;
pub mod credential_policy;
pub mod cursor_adapter;
pub mod database_recovery;
pub mod grok_adapter;
pub mod registry_acp_adapter;
pub mod delegation;
pub mod diagnostics;
pub mod early_compaction;
#[cfg(test)]
mod early_compaction_eval;
pub mod early_compaction_settings;
pub mod events;
pub mod everywhere;
pub mod external_import;
pub mod factory;
pub mod import_bundle;
pub mod import_continue;
pub mod import_flags;
pub mod incognito;
pub mod cloud_chat;
pub mod cloud_pack;
mod cloud_sign_in;
pub mod import_job;
pub mod import_worktrees;
pub mod import_sqlite;
pub mod import_placement;
pub mod import_sources;
pub mod frame_queue;
pub mod git;
pub mod source_control;
pub mod github_surface;
pub mod github_poll;
pub mod github_policy;
pub mod handoff;
pub mod harness_lifecycle;
pub mod health;
pub mod handoff_facts;
#[cfg(test)]
mod handoff_eval;
#[cfg(test)]
mod handoff_properties;
pub mod history_tools;
#[cfg(test)]
mod history_tools_eval;
pub mod knowledge;
pub mod latency;
pub mod learning_job;
pub mod learning_router;
pub mod live_turn;
pub mod managed_agents;
pub mod agent_updates;
pub mod managed_payload;
pub mod managed_runtime;
pub mod marketplace;
/// HTML visual replies: `html_preview` and `html_render` on the `bridge` server.
pub mod html_render;
pub mod mcp_apps;
pub mod notes;
pub mod outgoing;
pub mod outgoing_tools;
pub mod memory_activity;
pub mod memory_cleanup;
pub mod memory_consolidation;
pub mod memory_consolidation_live;
pub mod memory_dream;
pub mod memory_extraction;
pub mod memory_extraction_live;
pub mod memory_learn;
pub mod memory_ledger;
pub mod memory_model;
pub mod memory_insights;
pub mod memory_packet;
pub mod memory_retention;
pub mod memory_similarity;
pub mod memory_story;
pub mod memory_topics;
pub mod memory_tools;
#[cfg(test)]
mod memory_evals;
#[cfg(test)]
mod memory_properties;
pub mod meter;
pub mod meter_sources;
pub mod menu_bar;
pub mod usage_overview;
pub mod model;
pub mod model_catalog;
pub mod model_profiles;
pub mod opencode_adapter;
mod opencode_v2;
pub mod pi_adapter;
pub mod orchestrator;
pub mod orchestrator_wait;
pub mod ownership;
pub mod policy;
pub mod policy_coordinator;
pub mod provider_accounts;
pub mod shared_capabilities;
pub mod provider_failure;
pub mod provider_limit;
pub mod provider_threads;
pub mod policy_replay;
pub mod project_archive;
pub mod project_layout;
pub mod project_onboarding;
pub mod process_ledger;
pub mod prompt_authority;
pub mod prompt_compiler;
pub mod prompt_sections;
pub mod prompt_studio;
pub mod prompt_mutation_policy;
pub mod prompt_mutations;
pub mod prompts;
/// Test-only: asserts core DTOs and their bridge-protocol mirrors agree.
#[cfg(test)]
mod protocol_mirror;
pub mod restoration;
pub mod router_replay;
pub mod routing_evaluation;
pub mod routing_evaluation_live;
pub mod routing_policy;
pub mod read_pool;
mod runtime;
pub mod secret_interception;
pub mod shell_command;
pub mod harness_subagents;
pub mod session_context;
pub mod session_forest;
pub mod session_input;
pub mod session_interruption;
pub mod session_prs;
pub mod session_recall;
pub mod session_reference;
pub mod session_titles;
pub mod themes;
pub mod title_jobs;
pub mod token_report;
pub mod tool_facts;
pub mod tool_limit;
pub mod tool_selection;
pub mod trails;
pub mod title_jobs_live;
pub mod session_supervisor;
pub mod sessions;
pub mod settings_tools;
pub mod shared_skills;
pub mod skill_marketplace;
pub mod slash;
pub mod sleep_guard;
pub mod repo_stamp;
pub mod store;
pub mod usage_import;
pub mod suggestion_engine;
pub mod terminal_workspace;
pub mod thread_carry;
pub mod transcript_export;
pub mod switch_summary;
pub mod verification_pipeline;
pub mod voice;
pub mod usage;
pub mod usage_pricing;
pub mod screen_time;
pub mod usage_insights;
pub mod org_insights;
pub mod org_playbooks;
pub mod org_changes;
pub mod org_tools;
pub mod playbooks;
pub mod usage_summary;
mod usage_dashboard;
pub mod usage_history;
pub mod verified_catalog;
pub mod worker_adoption;
pub mod worker_artifacts;
pub mod worker_guard;
pub mod worker_lifecycle;
pub mod worker_pool;
pub mod worker_retry;
pub mod worker_settings;
pub mod reviewer_settings;
pub mod reviews;
pub mod bridge_account;
pub mod cloud_sync;
pub mod companion;
pub mod phone_link;
pub mod slack_bot;
mod web_socket;
pub mod taste;
pub mod team_telemetry;
pub mod limit_recovery;
pub mod dependency_seed;
pub mod worker_sandbox;
pub mod work;
pub mod work_actions;
pub mod work_brief_parser;
pub mod work_briefing_config;
pub mod work_brief_runner;
pub mod work_brief_store;
pub mod work_briefing_live;
pub mod work_briefing_trigger;
pub mod work_connectors;
pub mod workflow_schedule;
pub mod workflow_steps;
pub mod workflow_templates;
pub mod workflow_draft;
pub mod workflow_import;
pub mod workflow_events;
pub mod workflow_ingress;
pub mod workflow_repo_file;
pub mod workflow_run;
pub mod workflow_trigger;
pub mod workflows;
pub mod work_evidence;
pub mod work_fingerprint;
pub mod work_reconcile;
pub mod work_task_state;
pub mod work_observation;
pub mod workspace_files;
pub mod workspaces;
pub mod worktree_coordinator;
pub mod worktree_registry;

pub use runtime::{
    start_health_server, BootConfig, BridgeCore, DelegationState, RuntimeSession,
    SessionLifecycleClaim, COMPLETION_VERIFY_TIMEOUT_SECONDS, WORKER_APPROVAL_TIMEOUT_SECONDS,
    WORKER_STALL_TIMEOUT_SECONDS,
};

use serde::Serialize;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum BridgeError {
    #[error("{0}")]
    Invalid(String),
    #[error("Another operation ({0}) is already in progress for this session; try again once it finishes")]
    SessionLifecycleBusy(&'static str),
    #[error("Git: {0}")]
    Git(String),
    #[error("Database: {0}")]
    Db(#[from] rusqlite::Error),
    /// Opening or migrating `bridge.db` failed because the file is not a
    /// database or is malformed. Same message and wire code as `Db`; hosts
    /// match on it to offer recovery instead of a bare failure. See
    /// `database_recovery`.
    #[error("Database: {0}")]
    DatabaseDamaged(rusqlite::Error),
    #[error("I/O: {0}")]
    Io(#[from] std::io::Error),
    #[error("Adapter: {0}")]
    Adapter(String),
    #[error("PTY: {0}")]
    Pty(String),
    #[error("Credential policy: {0}")]
    CredentialPolicy(String),
    /// A chat's worktree is gone and could not be restored from the branch it
    /// was cut on. Nothing was created in its place.
    #[error("{0}")]
    WorktreeMissing(WorktreeMissing),
    /// An agent's write on a shared page named no revision, or one the page
    /// moved past where the write lands (artifacts A6). Nothing was written.
    #[error("{0}")]
    NoteRevision(Box<crate::notes::revision::RevisionConflict>),
}

/// The detail of [`BridgeError::WorktreeMissing`]: the path the chat runs in
/// and the branch Bridge recorded for it, when it recorded one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeMissing {
    pub path: String,
    pub branch: Option<String>,
}

impl std::fmt::Display for WorktreeMissing {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.branch {
            Some(branch) => write!(
                formatter,
                "This chat's worktree is gone and could not be restored from its branch {branch}. Nothing was created at {}. Restore the branch, or start a new chat.",
                self.path
            ),
            None => write!(
                formatter,
                "This chat's folder is gone and no branch was recorded to restore it from. Nothing was created at {}. Restore the folder, or start a new chat.",
                self.path
            ),
        }
    }
}
impl Serialize for BridgeError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

impl From<&BridgeError> for bridge_protocol::ErrorCode {
    /// Exhaustive on purpose — adding a `BridgeError` variant must fail to
    /// compile here until the protocol contract assigns it a stable code.
    fn from(error: &BridgeError) -> Self {
        match error {
            BridgeError::Invalid(_) | BridgeError::SessionLifecycleBusy(_) => bridge_protocol::ErrorCode::Invalid,
            BridgeError::Git(_) => bridge_protocol::ErrorCode::Git,
            BridgeError::Db(_) | BridgeError::DatabaseDamaged(_) => {
                bridge_protocol::ErrorCode::Database
            }
            BridgeError::Io(_) => bridge_protocol::ErrorCode::Io,
            BridgeError::Adapter(_) => bridge_protocol::ErrorCode::Adapter,
            BridgeError::Pty(_) => bridge_protocol::ErrorCode::Pty,
            BridgeError::CredentialPolicy(_) => {
                bridge_protocol::ErrorCode::CredentialPolicyViolation
            }
            BridgeError::WorktreeMissing(_) => bridge_protocol::ErrorCode::WorktreeMissing,
            BridgeError::NoteRevision(_) => bridge_protocol::ErrorCode::ArtifactStale,
        }
    }
}

// The `HarnessId` ↔ `model::Harness` conversions live beside `Harness` in
// `model.rs`, because the wire id is now an open validated newtype rather than
// an enum mirrored variant for variant. See `model::Harness` for why core
// stays closed over the built-ins while the wire does not.

#[cfg(test)]
mod tests {
    use super::*;
    use bridge_protocol::ErrorCode;

    #[test]
    fn every_bridge_error_variant_maps_to_its_stable_protocol_code() {
        let cases: Vec<(BridgeError, ErrorCode, i64)> = vec![
            (BridgeError::Invalid("x".into()), ErrorCode::Invalid, 1000),
            (BridgeError::Git("x".into()), ErrorCode::Git, 1001),
            (
                BridgeError::Db(rusqlite::Error::QueryReturnedNoRows),
                ErrorCode::Database,
                1002,
            ),
            (
                BridgeError::Io(std::io::Error::new(std::io::ErrorKind::Other, "x")),
                ErrorCode::Io,
                1003,
            ),
            (BridgeError::Adapter("x".into()), ErrorCode::Adapter, 1004),
            (BridgeError::Pty("x".into()), ErrorCode::Pty, 1005),
            (
                BridgeError::CredentialPolicy("x".into()),
                ErrorCode::CredentialPolicyViolation,
                1006,
            ),
            (
                BridgeError::WorktreeMissing(WorktreeMissing {
                    path: "/x".into(),
                    branch: Some("bridge/x".into()),
                }),
                ErrorCode::WorktreeMissing,
                1007,
            ),
            (
                BridgeError::NoteRevision(Box::new(crate::notes::revision::RevisionConflict::Required {
                    current_rev: "1:abcdef01".into(),
                })),
                ErrorCode::ArtifactStale,
                3101,
            ),
        ];
        for (error, expected, expected_code) in cases {
            let mapped = ErrorCode::from(&error);
            assert_eq!(mapped, expected, "{error}");
            assert_eq!(mapped.code(), expected_code, "{error}");
        }
    }

    #[test]
    fn a_missing_worktree_names_its_branch() {
        let error = BridgeError::WorktreeMissing(WorktreeMissing {
            path: "/repos/demo-task".into(),
            branch: Some("bridge/task".into()),
        });
        let text = error.to_string();
        assert!(text.contains("bridge/task"), "{text}");
        assert!(text.contains("/repos/demo-task"), "{text}");
    }
}

mod runtime_budget;

pub mod provider_usage;
