use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::envelope::RpcError;
use crate::error::ErrorCode;
use crate::methods::MethodName;

pub const HANDSHAKE_METHOD: &str = "protocol/handshake";

pub const PROTOCOL_VERSION: ProtocolVersion = ProtocolVersion {
    major: 1,
    minor: OG_IMAGE_MINOR,
};

pub const OG_IMAGE_MINOR: u32 = 123;

pub const SOURCE_CONTROL_MINOR: u32 = 122;

pub const EXPORT_PAGE_MINOR: u32 = 121;

pub const APP_BLOCKS_MINOR: u32 = 120;

pub const BLOCK_STORAGE_MINOR: u32 = 118;

pub const DEVICES_MINOR: u32 = 119;

pub const MEMORY_TOPICS_MINOR: u32 = 115;

pub const LIVE_PAGES_MINOR: u32 = 114;

pub const PHONE_LINK_MINOR: u32 = 113;

pub const BENCH_MINOR: u32 = 112;

pub const CONNECT_HISTORY_MINOR: u32 = 111;

pub const TOOL_CALLS_IN_CHAT_MINOR: u32 = 110;

pub const PLAYBOOK_PROPOSALS_MINOR: u32 = 116;

pub const PLAYBOOK_DRAFTS_MINOR: u32 = 117;

pub const BACKGROUND_STOP_MINOR: u32 = 108;

pub const AGENT_SHARING_MINOR: u32 = 107;

pub const ORG_INSIGHTS_MINOR: u32 = 104;

pub const SHARED_EDITING_MINOR: u32 = 103;

pub const SHELL_COMMAND_MINOR: u32 = 105;

pub const AGENT_TERMINAL_MINOR: u32 = 106;

pub const PROJECT_LAYOUT_MINOR: u32 = 109;

pub const ARTIFACT_READING_MINOR: u32 = 102;

pub const CHAT_LAYOUT_MINOR: u32 = 101;

pub const ARTIFACT_SHARING_MINOR: u32 = 100;

pub const APP_STATE_DELTA_MINOR: u32 = 99;

pub const ACCOUNT_SIGN_IN_IDENTITY_MINOR: u32 = 98;

pub const ARTIFACTS_MINOR: u32 = 97;

pub const GITHUB_ADMIN_MERGE_MINOR: u32 = 96;

pub const PREWARM_CHAT_MINOR: u32 = 95;

pub const TERMINAL_HISTORY_MINOR: u32 = 94;

pub const TEAM_TELEMETRY_STATUS_MINOR: u32 = 93;

pub const TELEMETRY_POLICY_MINOR: u32 = 92;

pub const TEAM_SHARED_WORKFLOWS_MINOR: u32 = 91;

pub const WORKFLOW_PEOPLE_MINOR: u32 = 90;

pub const AUTO_SANDBOX_RUNNER_MINOR: u32 = 89;

pub const AUTO_PLAN_GATE_MINOR: u32 = 88;

pub const EVERYWHERE_MINOR: u32 = 87;

pub const FACTORY_SANDBOX_MINOR: u32 = 86;

pub const FACTORY_MINOR: u32 = 85;

pub const WORKFLOW_IMPORT_MINOR: u32 = 84;

pub const CHAT_SESSION_RESPONSE_MINOR: u32 = 74;

pub const REVERIFY_SUPERSEDED_MINOR: u32 = 80;

pub const SESSION_PUSH_MINOR: u32 = 69;

pub const OPEN_PULL_REQUEST_MINOR: u32 = 72;

pub const SESSION_CHECKOUT_DIVERGENCE_MINOR: u32 = 79;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProtocolVersion {
    pub major: u32,
    pub minor: u32,
}

impl ProtocolVersion {
    pub fn accepts(self, client: ProtocolVersion) -> bool {
        const AUTOMATIC_MEMORY_MINOR: u32 = 17;
        const INDEPENDENT_VOICE_MINOR: u32 = 21;
        const SCOPED_CHAT_SETTINGS_MINOR: u32 = 23;
        const OUTGOING_SEND_MINOR: u32 = 32;
        const TRAILS_MINOR: u32 = 33;
        const TRAIL_ISSUES_MINOR: u32 = 35;
        const WORKFLOW_EVENTS_MINOR: u32 = 54;
        const MORE_TRIGGERS_MINOR: u32 = 55;
        const MULTI_STEP_MINOR: u32 = 65;
        self.major == client.major
            && client.minor <= self.minor
            && !(self.major == 1
                && self.minor >= AUTOMATIC_MEMORY_MINOR
                && client.minor < AUTOMATIC_MEMORY_MINOR)
            && !(self.major == 1
                && self.minor >= INDEPENDENT_VOICE_MINOR
                && client.minor < INDEPENDENT_VOICE_MINOR)
            && !(self.major == 1
                && self.minor >= SCOPED_CHAT_SETTINGS_MINOR
                && client.minor < SCOPED_CHAT_SETTINGS_MINOR)
            && !(self.major == 1
                && self.minor >= OUTGOING_SEND_MINOR
                && client.minor < OUTGOING_SEND_MINOR)
            && !(self.major == 1
                && self.minor >= TRAIL_ISSUES_MINOR
                && (TRAILS_MINOR..TRAIL_ISSUES_MINOR).contains(&client.minor))
            && !(self.major == 1
                && self.minor >= WORKFLOW_EVENTS_MINOR
                && client.minor < WORKFLOW_EVENTS_MINOR)
            && !(self.major == 1
                && self.minor >= MORE_TRIGGERS_MINOR
                && client.minor < MORE_TRIGGERS_MINOR)
            && !(self.major == 1
                && self.minor >= MULTI_STEP_MINOR
                && client.minor < MULTI_STEP_MINOR)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClientInfo {
    pub name: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    pub name: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HandshakeRequest {
    pub protocol_version: ProtocolVersion,
    pub client: ClientInfo,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_token: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HandshakeResponse {
    pub protocol_version: ProtocolVersion,
    pub server: ServerInfo,
    pub capabilities: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_id: Option<String>,
}

pub fn negotiate(request: &HandshakeRequest) -> Result<HandshakeResponse, RpcError> {
    if !PROTOCOL_VERSION.accepts(request.protocol_version) {
        return Err(RpcError::with_data(
            ErrorCode::IncompatibleProtocol,
            format!(
                "client {} speaks protocol {}.{}, server speaks {}.{}",
                request.client.name,
                request.protocol_version.major,
                request.protocol_version.minor,
                PROTOCOL_VERSION.major,
                PROTOCOL_VERSION.minor,
            ),
            json!({
                "clientProtocolVersion": request.protocol_version,
                "serverProtocolVersion": PROTOCOL_VERSION,
            }),
        ));
    }
    Ok(HandshakeResponse {
        protocol_version: PROTOCOL_VERSION,
        server: ServerInfo {
            name: "bridge".into(),
            version: env!("CARGO_PKG_VERSION").into(),
        },
        capabilities: MethodName::domains()
            .iter()
            .map(|domain| (*domain).into())
            .collect(),
        build_id: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn menu_bar_client_rejects_daemon_without_usage_overview() {
        let older = ProtocolVersion { major: 1, minor: 8 };
        assert!(!older.accepts(PROTOCOL_VERSION));
    }

    #[test]
    fn menu_layout_client_rejects_daemon_without_customization() {
        let older = ProtocolVersion { major: 1, minor: 9 };
        assert!(!older.accepts(PROTOCOL_VERSION));
    }

    #[test]
    fn manual_refresh_client_rejects_daemon_without_interaction_boundary() {
        assert!(!ProtocolVersion {
            major: 1,
            minor: 10
        }
        .accepts(PROTOCOL_VERSION));
    }

    #[test]
    fn favorites_client_rejects_daemon_that_cannot_persist_provider_order() {
        assert!(!ProtocolVersion {
            major: 1,
            minor: 11
        }
        .accepts(PROTOCOL_VERSION));
    }

    #[test]
    fn integrated_client_rejects_both_pre_menu_and_pre_terminal_daemons() {
        for older in [
            ProtocolVersion { major: 1, minor: 8 },
            ProtocolVersion {
                major: 1,
                minor: 12,
            },
        ] {
            assert!(!older.accepts(PROTOCOL_VERSION));
        }
    }

    #[test]
    fn menu_presentation_client_rejects_daemon_without_new_settings() {
        assert!(!ProtocolVersion {
            major: 1,
            minor: 13
        }
        .accepts(PROTOCOL_VERSION));
        assert!(!ProtocolVersion {
            major: 1,
            minor: 14
        }
        .accepts(PROTOCOL_VERSION));
    }

    #[test]
    fn dashboard_history_client_rejects_a_daemon_without_account_history() {
        let older = ProtocolVersion {
            major: 1,
            minor: 15,
        };
        assert!(!older.accepts(PROTOCOL_VERSION));
    }

    #[test]
    fn automatic_memory_is_a_bidirectional_compatibility_boundary() {
        let before_automatic_memory = ProtocolVersion {
            major: 1,
            minor: 16,
        };
        assert!(!before_automatic_memory.accepts(PROTOCOL_VERSION));
        assert!(!PROTOCOL_VERSION.accepts(before_automatic_memory));
    }

    #[test]
    fn independent_voice_rejects_stale_clients_and_daemons() {
        for minor in [17, 18, 19, 20] {
            let older = ProtocolVersion { major: 1, minor };
            assert!(!older.accepts(PROTOCOL_VERSION));
            assert!(!PROTOCOL_VERSION.accepts(older));
        }
    }

    #[test]
    fn attribution_client_rejects_daemon_without_attribution_settings() {
        let before_attribution = ProtocolVersion { major: 1, minor: 17 };
        assert!(!before_attribution.accepts(PROTOCOL_VERSION));
        assert!(
            ProtocolVersion { major: 1, minor: 18 }.accepts(before_attribution),
            "attribution is additive: a 1.17 client still pairs with a 1.18 daemon"
        );
        assert!(
            ProtocolVersion { major: 1, minor: 18 }.accepts(before_attribution),
            "the 1.17 minimum-client boundary still holds on a 1.18 daemon"
        );
    }

    #[test]
    fn chat_search_client_rejects_daemon_without_search_chats() {
        let before_search = ProtocolVersion { major: 1, minor: 18 };
        assert!(!before_search.accepts(PROTOCOL_VERSION));
        assert!(
            ProtocolVersion { major: 1, minor: 19 }.accepts(before_search),
            "chat search is additive: a 1.18 client still pairs with a 1.19 daemon"
        );
        assert!(ProtocolVersion { major: 1, minor: 19 }.accepts(before_search));
    }

    #[test]
    fn context_windows_client_rejects_daemon_without_the_method() {
        let before = ProtocolVersion { major: 1, minor: 19 };
        assert!(!before.accepts(PROTOCOL_VERSION));
        assert!(
            ProtocolVersion { major: 1, minor: 20 }.accepts(before),
            "context windows are additive: a 1.19 client still pairs with a 1.20 daemon"
        );
        assert!(ProtocolVersion { major: 1, minor: 20 }.accepts(before));
    }

    #[test]
    fn unread_summary_client_rejects_a_daemon_without_the_method() {
        let before_unread = ProtocolVersion { major: 1, minor: 25 };
        let unread = ProtocolVersion { major: 1, minor: 26 };
        assert!(!before_unread.accepts(unread));
        assert!(unread.accepts(before_unread), "a 1.25 client still pairs with a 1.26 daemon");
        assert!(
            !PROTOCOL_VERSION.accepts(before_unread),
            "the outgoing send boundary intentionally requires a 1.32 client"
        );
    }

    #[test]
    fn presence_client_rejects_a_daemon_without_the_lease() {
        let before = ProtocolVersion { major: 1, minor: 26 };
        let presence = ProtocolVersion { major: 1, minor: 27 };
        assert!(!before.accepts(presence));
        assert!(presence.accepts(before), "a 1.26 client still pairs with a 1.27 daemon");
        assert!(!PROTOCOL_VERSION.accepts(before), "the outgoing send boundary requires 1.32");
    }

    #[test]
    fn web_banner_client_rejects_a_daemon_without_the_capability() {
        let before = ProtocolVersion { major: 1, minor: 27 };
        let web_banners = ProtocolVersion { major: 1, minor: 28 };
        assert!(!before.accepts(web_banners));
        assert!(web_banners.accepts(before), "a 1.27 client still pairs with a 1.28 daemon");
        assert!(!PROTOCOL_VERSION.accepts(before), "the outgoing send boundary requires 1.32");
    }

    #[test]
    fn post_client_rejects_a_daemon_without_the_method() {
        let before = ProtocolVersion { major: 1, minor: 28 };
        let post = ProtocolVersion { major: 1, minor: 29 };
        assert!(!before.accepts(post));
        assert!(post.accepts(before), "a 1.28 client still pairs with a 1.29 daemon");
        assert!(!PROTOCOL_VERSION.accepts(before), "the outgoing send boundary requires 1.32");
    }

    #[test]
    fn wait_client_rejects_a_daemon_without_the_method() {
        let before = ProtocolVersion { major: 1, minor: 29 };
        let wait = ProtocolVersion { major: 1, minor: 30 };
        assert!(!before.accepts(wait));
        assert!(wait.accepts(before), "a 1.29 client still pairs with a 1.30 daemon");
        assert!(!PROTOCOL_VERSION.accepts(before), "the outgoing send boundary requires 1.32");
    }

    #[test]
    fn trail_issues_require_new_clients_and_daemons() {
        let before = ProtocolVersion { major: 1, minor: 34 };
        let issues = ProtocolVersion { major: 1, minor: 35 };
        assert!(!before.accepts(issues), "a 1.35 client needs the issue kinds");
        assert!(!issues.accepts(before), "a 1.34 client cannot draw an issue member");
        assert!(!issues.accepts(ProtocolVersion { major: 1, minor: 33 }), "nor can the first trails client");
        assert!(issues.accepts(ProtocolVersion { major: 1, minor: 32 }), "a client without trails never meets an issue");
        assert!(issues.accepts(issues));
    }

    #[test]
    fn continue_imported_client_rejects_a_daemon_without_it() {
        let before = ProtocolVersion { major: 1, minor: 44 };
        let continuing = ProtocolVersion { major: 1, minor: 45 };
        assert!(!before.accepts(continuing));
        assert!(continuing.accepts(before), "a 1.44 client still pairs with a 1.45 daemon");
    }

    #[test]
    fn a_1_45_client_pairs_with_a_1_46_daemon() {
        let before = ProtocolVersion { major: 1, minor: 45 };
        let tools = ProtocolVersion { major: 1, minor: 46 };
        assert!(tools.accepts(before), "a 1.45 client still pairs with a 1.46 daemon");
        assert!(ProtocolVersion { major: 1, minor: 52 }.accepts(before));
        assert!(!before.accepts(tools), "a 1.46 client needs the tool methods");
    }

    #[test]
    fn a_1_46_client_pairs_with_a_1_47_daemon() {
        let before = ProtocolVersion { major: 1, minor: 46 };
        let screen_time = ProtocolVersion { major: 1, minor: 47 };
        assert!(screen_time.accepts(before), "a 1.46 client still pairs with a 1.47 daemon");
        assert!(!before.accepts(screen_time), "a 1.47 client needs the Screen Time methods");
    }

    #[test]
    fn a_binary_input_client_rejects_a_daemon_that_refuses_the_field() {
        let before = ProtocolVersion { major: 1, minor: 47 };
        let binary = ProtocolVersion { major: 1, minor: 48 };
        assert!(binary.accepts(before), "a 1.47 client still pairs with a 1.48 daemon");
        assert!(!before.accepts(binary), "a 1.48 client sends `binary` on every terminal write");
    }

    #[test]
    fn a_1_48_client_pairs_with_a_chat_changes_daemon() {
        let before = ProtocolVersion { major: 1, minor: 48 };
        let chat_changes = ProtocolVersion { major: 1, minor: 49 };
        assert!(chat_changes.accepts(before), "a 1.48 client never calls session_changes");
        assert!(!before.accepts(chat_changes), "a 1.49 client needs session_changes");
    }

    #[test]
    fn a_1_49_client_pairs_with_a_reviews_daemon() {
        let before = ProtocolVersion { major: 1, minor: 49 };
        let reviews = ProtocolVersion { major: 1, minor: 50 };
        assert!(reviews.accepts(before), "a 1.49 client never calls reviews/*");
        assert!(!before.accepts(reviews), "a 1.50 client needs the reviews domain");
    }

    #[test]
    fn a_1_50_client_pairs_with_a_lean_state_daemon() {
        let before = ProtocolVersion { major: 1, minor: 50 };
        let lean = ProtocolVersion { major: 1, minor: 51 };
        assert!(lean.accepts(before), "a 1.50 client never calls get_app_state or refresh_workspace_stats");
        assert!(!before.accepts(lean), "a 1.51 app reads its state through get_app_state");
    }

    #[test]
    fn a_1_51_client_pairs_with_an_early_compaction_daemon() {
        let before = ProtocolVersion { major: 1, minor: 51 };
        let early = ProtocolVersion { major: 1, minor: 52 };
        assert!(!before.accepts(early), "a 1.52 client needs the switch methods");
        assert!(early.accepts(before), "a 1.51 client still pairs with a 1.52 daemon");
    }

    #[test]
    fn event_workflows_pair_only_with_a_matching_daemon_and_client() {
        let before = ProtocolVersion { major: 1, minor: 53 };
        let events = ProtocolVersion { major: 1, minor: 54 };
        assert!(!events.accepts(before), "a 1.53 client cannot read an event trigger in a workflow list");
        assert!(!before.accepts(events), "a 1.54 client needs the preview, template and refresh methods");
        assert!(events.accepts(events));
        assert!(!PROTOCOL_VERSION.accepts(ProtocolVersion { major: 1, minor: 17 }), "older clients stay refused");
    }

    #[test]
    fn more_triggers_pair_only_with_a_matching_daemon_and_client() {
        let before = ProtocolVersion { major: 1, minor: 54 };
        let more = ProtocolVersion { major: 1, minor: 55 };
        assert!(!more.accepts(before), "a 1.54 client cannot read a Gmail, Linear or Notion trigger");
        assert!(!before.accepts(more), "a 1.55 client's new triggers would be refused by a 1.54 daemon");
        assert!(more.accepts(more));
    }

    #[test]
    fn multi_step_workflows_pair_only_with_a_matching_daemon_and_client() {
        let before = ProtocolVersion { major: 1, minor: 64 };
        let steps = ProtocolVersion { major: 1, minor: 65 };
        assert!(!steps.accepts(before), "a 1.64 client would save every step's servers and files away");
        assert!(!steps.accepts(ProtocolVersion { major: 1, minor: 56 }));
        assert!(!before.accepts(steps), "a 1.65 client's steps would be refused by a 1.64 daemon");
        assert!(steps.accepts(steps));
    }

    #[test]
    fn archived_projects_are_additive_over_1_69() {
        let before = ProtocolVersion { major: 1, minor: 69 };
        let archive = ProtocolVersion { major: 1, minor: 70 };
        assert!(archive.accepts(before), "a 1.69 client never calls the project archive methods");
        assert!(!before.accepts(archive), "a 1.70 client needs workspaces/archive_project");
        for method in ["workspaces/archive_project", "workspaces/unarchive_project", "workspaces/list_archived_projects"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn on_demand_session_reads_are_additive_over_1_66() {
        let before = ProtocolVersion { major: 1, minor: 66 };
        let on_demand = ProtocolVersion { major: 1, minor: 67 };
        assert!(
            on_demand.accepts(before),
            "a 1.66 client never calls sessions/get_session or sessions/list_sessions"
        );
        assert!(
            !before.accepts(on_demand),
            "a 1.67 client needs sessions/get_session and sessions/list_sessions"
        );
        assert!(on_demand.accepts(on_demand));
        assert!(
            !on_demand.accepts(ProtocolVersion { major: 1, minor: 64 }),
            "1.67 preserves the 1.65 multi-step workflow boundary"
        );
    }

    #[test]
    fn companion_methods_are_additive_over_1_75() {
        let before = ProtocolVersion { major: 1, minor: 75 };
        let companion = ProtocolVersion { major: 1, minor: 76 };
        assert!(PROTOCOL_VERSION.minor >= companion.minor);
        assert!(companion.accepts(before), "a 1.75 client never calls the companion methods");
        assert!(!before.accepts(companion), "a 1.76 client needs companion/list_companions");
        for method in [
            "companion/list_companions",
            "companion/begin_companion_pairing",
            "companion/remove_companion",
            "companion/save_companion_settings",
            "companion/send_companion_test",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn shared_capability_methods_are_additive_over_1_77() {
        let before = ProtocolVersion { major: 1, minor: 77 };
        let shared = ProtocolVersion { major: 1, minor: 78 };
        assert!(PROTOCOL_VERSION.minor >= shared.minor);
        assert!(shared.accepts(before), "a 1.77 client never calls the shared capability methods");
        assert!(!before.accepts(shared), "a 1.78 client needs config/get_shared_capabilities");
        for method in ["config/get_shared_capabilities", "config/adopt_shared_capability"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn earlier_entries_are_additive_over_1_74() {
        let before = ProtocolVersion { major: 1, minor: 74 };
        let earlier = ProtocolVersion { major: 1, minor: 75 };
        assert!(PROTOCOL_VERSION.minor >= earlier.minor);
        assert!(earlier.accepts(before), "a 1.74 client never calls sessions/get_earlier_entries");
        assert!(!before.accepts(earlier), "a 1.75 client needs sessions/get_earlier_entries");
        assert!(MethodName::parse("sessions/get_earlier_entries").is_some());
    }

    #[test]
    fn workflow_repo_file_fields_are_additive_over_1_76() {
        let before = ProtocolVersion { major: 1, minor: 76 };
        let repo_file = ProtocolVersion { major: 1, minor: 77 };
        assert!(PROTOCOL_VERSION.minor >= repo_file.minor);
        assert!(repo_file.accepts(before), "a 1.76 client ignores optional repo file fields");
        assert!(!before.accepts(repo_file), "a 1.77 client expects repo file fields from the daemon");
    }

    #[test]
    fn sync_devices_and_cloud_data_deletion_are_additive_over_1_72() {
        let before = ProtocolVersion { major: 1, minor: 72 };
        let devices = ProtocolVersion { major: 1, minor: 73 };
        assert!(devices.accepts(before), "a 1.72 client never calls the device or delete methods");
        assert!(
            !before.accepts(devices),
            "a 1.73 client needs sync/list_sync_devices, sync/revoke_sync_device and sync/delete_cloud_data"
        );
        assert!(devices.accepts(devices));
        assert!(
            !devices.accepts(ProtocolVersion { major: 1, minor: 64 }),
            "1.73 preserves the 1.65 multi-step workflow boundary"
        );
    }

    #[test]
    fn lean_chat_create_and_start_are_additive_over_1_73() {
        let before = ProtocolVersion { major: 1, minor: 73 };
        let lean = ProtocolVersion {
            major: 1,
            minor: CHAT_SESSION_RESPONSE_MINOR,
        };
        assert!(
            lean.accepts(before),
            "a 1.73 client never calls create_configured_chat_session or start_chat_session"
        );
        assert!(
            !before.accepts(lean),
            "a 1.74 client needs sessions/create_configured_chat_session and sessions/start_chat_session"
        );
        assert!(lean.accepts(lean));
        for method in [
            "sessions/create_configured_chat_session",
            "sessions/start_chat_session",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn server_issued_github_approvals_keep_older_clients_paired() {
        let before = ProtocolVersion { major: 1, minor: 67 };
        let approvals = ProtocolVersion { major: 1, minor: 68 };
        assert!(
            approvals.accepts(before),
            "a 1.67 client keeps its session; only its GitHub writes are refused, at decode"
        );
        assert!(!before.accepts(approvals), "a 1.68 client needs github/github_prepare_act");
        assert!(approvals.accepts(approvals));
    }

    #[test]
    fn chat_commit_and_push_methods_are_additive_for_1_68_clients() {
        let before = ProtocolVersion { major: 1, minor: 68 };
        let push = ProtocolVersion { major: 1, minor: SESSION_PUSH_MINOR };
        assert!(push.accepts(before), "a 1.68 client never calls the commit or push methods");
        assert!(!before.accepts(push), "a 1.69 client needs workspaces/push_session_branch");
        assert!(
            push.accepts(ProtocolVersion { major: 1, minor: 67 }),
            "a 1.67 client still pairs; its GitHub writes are refused at decode"
        );
    }

    #[test]
    fn interrupted_chat_marks_are_additive_over_1_70() {
        let before = ProtocolVersion { major: 1, minor: 70 };
        let marked = ProtocolVersion { major: 1, minor: 71 };
        assert!(
            marked.accepts(before),
            "a 1.70 client ignores Session.stopReason and shows the chat as stopped"
        );
        assert!(
            marked.accepts(ProtocolVersion { major: 1, minor: SESSION_PUSH_MINOR }),
            "a 1.69 client still pairs, as it did with 1.70"
        );
        assert!(marked.accepts(marked));
        assert!(
            marked.accepts(ProtocolVersion { major: 1, minor: 67 }),
            "1.71 keeps the 1.67 client paired, as 1.70 did"
        );
        assert!(
            !marked.accepts(ProtocolVersion { major: 1, minor: 64 }),
            "1.71 preserves the 1.65 multi-step workflow boundary"
        );
    }

    #[test]
    fn workflow_import_is_additive() {
        let current = ProtocolVersion { major: 1, minor: WORKFLOW_IMPORT_MINOR };
        assert!(PROTOCOL_VERSION.accepts(current));
        for minor in [78, 79, 80, 81, 82, 83] {
            let before = ProtocolVersion { major: 1, minor };
            assert!(current.accepts(before));
            assert!(!before.accepts(current));
        }
    }

    #[test]
    fn everywhere_is_additive() {
        let current = ProtocolVersion { major: 1, minor: EVERYWHERE_MINOR };
        assert!(PROTOCOL_VERSION.accepts(current));
        for minor in [80, 81, 82, 83, WORKFLOW_IMPORT_MINOR, FACTORY_MINOR, FACTORY_SANDBOX_MINOR] {
            let before = ProtocolVersion { major: 1, minor };
            assert!(current.accepts(before));
            assert!(!before.accepts(current));
        }
    }

    #[test]
    fn chat_prewarm_is_additive() {
        let current = ProtocolVersion { major: 1, minor: PREWARM_CHAT_MINOR };
        assert!(PROTOCOL_VERSION.accepts(current));
        assert_eq!(PREWARM_CHAT_MINOR, TERMINAL_HISTORY_MINOR + 1);
        for minor in [TELEMETRY_POLICY_MINOR, TEAM_TELEMETRY_STATUS_MINOR, TERMINAL_HISTORY_MINOR] {
            let before = ProtocolVersion { major: 1, minor };
            assert!(current.accepts(before), "a 1.{minor} client pairs");
            assert!(!before.accepts(current), "a 1.{minor} daemon refuses a 1.95 client");
        }
        for method in ["sessions/prewarm_chat", "sessions/cancel_chat_prewarm"] {
            assert!(crate::MethodName::parse(method).is_some(), "{method} parses");
        }
    }

    #[test]
    fn auto_plan_gate_is_additive() {
        let current = ProtocolVersion { major: 1, minor: AUTO_PLAN_GATE_MINOR };
        assert!(PROTOCOL_VERSION.accepts(current));
        for minor in [FACTORY_MINOR, FACTORY_SANDBOX_MINOR, EVERYWHERE_MINOR] {
            let before = ProtocolVersion { major: 1, minor };
            assert!(current.accepts(before));
            assert!(!before.accepts(current));
        }
    }

    #[test]
    fn auto_sandbox_runner_is_additive() {
        let current = ProtocolVersion { major: 1, minor: AUTO_SANDBOX_RUNNER_MINOR };
        assert!(PROTOCOL_VERSION.accepts(current));
        for minor in [FACTORY_SANDBOX_MINOR, EVERYWHERE_MINOR, AUTO_PLAN_GATE_MINOR] {
            let before = ProtocolVersion { major: 1, minor };
            assert!(current.accepts(before));
            assert!(!before.accepts(current));
        }
    }

    #[test]
    fn reverify_superseded_is_additive() {
        let current = ProtocolVersion { major: 1, minor: REVERIFY_SUPERSEDED_MINOR };
        assert!(PROTOCOL_VERSION.accepts(current));
        for minor in [76, 77, 78, 79] {
            let before = ProtocolVersion { major: 1, minor };
            assert!(current.accepts(before));
            assert!(!before.accepts(current));
        }
    }

    #[test]
    fn open_pull_request_methods_are_additive_for_older_clients() {
        let open = ProtocolVersion { major: 1, minor: OPEN_PULL_REQUEST_MINOR };
        assert!(PROTOCOL_VERSION.accepts(open));
        for minor in [70, 71] {
            let before = ProtocolVersion { major: 1, minor };
            assert!(open.accepts(before), "a 1.{minor} client never opens a pull request");
            assert!(!before.accepts(open), "a 1.72 client needs github/github_open_pull_request");
        }
        assert!(
            open.accepts(ProtocolVersion { major: 1, minor: 67 }),
            "a 1.67 client still pairs; its GitHub writes are refused at decode"
        );
    }

    #[test]
    fn session_checkout_divergence_is_additive() {
        let before = ProtocolVersion { major: 1, minor: SESSION_CHECKOUT_DIVERGENCE_MINOR - 1 };
        assert!(PROTOCOL_VERSION.accepts(before));
        assert!(!before.accepts(PROTOCOL_VERSION));
    }

    #[test]
    fn a_1_57_client_pairs_with_a_reviewer_activity_daemon() {
        let before = ProtocolVersion { major: 1, minor: 57 };
        let activity = ProtocolVersion { major: 1, minor: 58 };
        assert!(activity.accepts(before), "a 1.57 client never asks for activity");
        assert!(!before.accepts(activity), "a 1.58 client needs reviews/review_activity");
    }

    #[test]
    fn a_1_55_client_pairs_with_a_reviews_dashboard_daemon() {
        let before = ProtocolVersion { major: 1, minor: 55 };
        let dashboard = ProtocolVersion { major: 1, minor: 56 };
        assert!(dashboard.accepts(before), "a 1.55 client never asks for the overview");
        assert!(!before.accepts(dashboard), "a 1.56 client needs reviews/review_overview");
    }

    #[test]
    fn memory_paging_is_additive_for_older_clients() {
        let before = ProtocolVersion { major: 1, minor: 56 };
        let paging = ProtocolVersion { major: 1, minor: 57 };
        assert!(paging.accepts(before), "a 1.56 client reads the first page as before");
        assert!(!before.accepts(paging), "a 1.57 client needs memory/review_memory_records");
        assert!(paging.accepts(paging));
    }

    #[test]
    fn one_memory_model_is_additive_for_older_clients() {
        let before = ProtocolVersion { major: 1, minor: 58 };
        let memory_model = ProtocolVersion { major: 1, minor: 59 };
        assert!(memory_model.accepts(before), "a 1.58 client never asks for the memory model");
        assert!(!before.accepts(memory_model), "a 1.59 client needs memory/get_memory_model");
    }

    #[test]
    fn memory_retention_is_additive_for_older_clients() {
        let before = ProtocolVersion { major: 1, minor: 59 };
        let retention = ProtocolVersion { major: 1, minor: 60 };
        assert!(retention.accepts(before), "a 1.59 client never asks for retention settings");
        assert!(!before.accepts(retention), "a 1.60 client needs memory/get_retention_settings");
    }

    #[test]
    fn a_1_60_client_pairs_with_a_screen_time_breakdown_daemon() {
        let before = ProtocolVersion { major: 1, minor: 60 };
        let breakdown = ProtocolVersion { major: 1, minor: 61 };
        assert!(breakdown.accepts(before), "a 1.60 client never sends chats and ignores the new result fields");
        assert!(!before.accepts(breakdown), "a 1.61 client sends chats, which a 1.60 daemon refuses");
    }

    #[test]
    fn a_1_61_client_pairs_with_a_reconciling_daemon() {
        let before = ProtocolVersion { major: 1, minor: 61 };
        let reconcile = ProtocolVersion { major: 1, minor: 62 };
        assert!(reconcile.accepts(before), "a 1.61 client reads the new counts as absent");
    }

    #[test]
    fn a_1_62_client_pairs_with_a_dreaming_daemon() {
        let before = ProtocolVersion { major: 1, minor: 62 };
        let dreaming = ProtocolVersion { major: 1, minor: 63 };
        assert!(dreaming.accepts(before), "a 1.62 client never asks for a dream and reads its fields as absent");
    }

    #[test]
    fn a_1_65_client_pairs_with_a_daemon_that_syncs() {
        let before = ProtocolVersion { major: 1, minor: 65 };
        let sync = ProtocolVersion { major: 1, minor: 66 };
        assert!(sync.accepts(before), "a 1.65 client never calls sync/* and ignores the hint");
        assert!(!before.accepts(sync), "a 1.66 client needs the sync domain");
        assert!(MethodName::domains().contains(&"sync"));
    }

    #[test]
    fn a_1_63_client_pairs_with_a_daemon_that_has_accounts() {
        let before = ProtocolVersion { major: 1, minor: 63 };
        let accounts = ProtocolVersion { major: 1, minor: 64 };
        assert!(accounts.accepts(before), "a 1.63 client never calls account/* and ignores the hint");
        assert!(!before.accepts(accounts), "a 1.64 client needs the account domain");
        assert!(MethodName::domains().contains(&"account"));
    }

    #[test]
    fn a_1_52_client_pairs_with_a_daemon_that_posts_reviews() {
        let before = ProtocolVersion { major: 1, minor: 52 };
        let posting = ProtocolVersion { major: 1, minor: 53 };
        assert!(posting.accepts(before), "a 1.52 client never decides or posts a review");
        assert!(!before.accepts(posting));
    }

    #[test]
    fn background_import_client_rejects_a_daemon_without_it() {
        let before = ProtocolVersion { major: 1, minor: 43 };
        let import = ProtocolVersion { major: 1, minor: 44 };
        assert!(!before.accepts(import));
        assert!(import.accepts(before), "a 1.43 client still pairs with a 1.44 daemon");
    }

    #[test]
    fn my_apps_client_rejects_a_daemon_without_surfaces() {
        let before = ProtocolVersion { major: 1, minor: 42 };
        let surfaces = ProtocolVersion { major: 1, minor: 43 };
        assert!(!before.accepts(surfaces));
        assert!(surfaces.accepts(before), "a 1.42 client still pairs with a 1.43 daemon");
    }

    #[test]
    fn opencode_courier_preference_client_rejects_an_older_daemon() {
        let before = ProtocolVersion { major: 1, minor: 41 };
        let flag = ProtocolVersion { major: 1, minor: 42 };
        assert!(!before.accepts(flag));
        assert!(flag.accepts(before), "a 1.41 client still pairs with a 1.42 daemon");
    }

    #[test]
    fn opened_apps_client_rejects_a_daemon_without_them() {
        let before = ProtocolVersion { major: 1, minor: 40 };
        let opened = ProtocolVersion { major: 1, minor: 41 };
        assert!(!before.accepts(opened));
        assert!(opened.accepts(before), "a 1.40 client still pairs with a 1.41 daemon");
    }

    #[test]
    fn client_latency_client_rejects_a_daemon_without_the_method() {
        let before = ProtocolVersion { major: 1, minor: 39 };
        let latency = ProtocolVersion { major: 1, minor: 40 };
        assert!(!before.accepts(latency));
        assert!(latency.accepts(before), "a 1.39 client still pairs with a 1.40 daemon");
    }

    #[test]
    fn personal_apps_client_rejects_a_daemon_without_them() {
        let before = ProtocolVersion { major: 1, minor: 37 };
        let personal = ProtocolVersion { major: 1, minor: 38 };
        assert!(!before.accepts(personal));
        assert!(personal.accepts(before), "a 1.37 client still pairs with a 1.38 daemon");
    }

    #[test]
    fn trail_candidates_client_rejects_a_daemon_without_the_method() {
        let before = ProtocolVersion { major: 1, minor: 36 };
        let candidates = ProtocolVersion { major: 1, minor: 37 };
        assert!(!before.accepts(candidates));
        assert!(candidates.accepts(before), "a 1.36 client still pairs with a 1.37 daemon");
    }

    #[test]
    fn mark_unread_client_rejects_a_daemon_without_the_method() {
        let before = ProtocolVersion { major: 1, minor: 33 };
        let unread = ProtocolVersion { major: 1, minor: 34 };
        assert!(!before.accepts(unread));
        assert!(unread.accepts(before), "a 1.33 client still pairs with a 1.34 daemon");
    }

    #[test]
    fn apps_client_rejects_a_daemon_without_the_domain() {
        let before = ProtocolVersion { major: 1, minor: 35 };
        let apps = ProtocolVersion { major: 1, minor: 36 };
        assert!(!before.accepts(apps));
        assert!(apps.accepts(before), "a 1.35 client still pairs with a 1.36 daemon");
    }

    #[test]
    fn outgoing_send_states_require_new_clients_and_daemons() {
        for minor in 23..32 {
            let old = ProtocolVersion { major: 1, minor };
            assert!(!PROTOCOL_VERSION.accepts(old), "client {minor} cannot decode sent states");
            assert!(!old.accepts(PROTOCOL_VERSION));
        }
        assert!(PROTOCOL_VERSION.accepts(PROTOCOL_VERSION));
        assert!(ProtocolVersion { major: 1, minor: PROTOCOL_VERSION.minor + 1 }.accepts(PROTOCOL_VERSION));
    }

    #[test]
    fn a_trails_daemon_still_serves_a_client_without_trails() {
        let without_trails = ProtocolVersion { major: 1, minor: 32 };
        let last = ProtocolVersion { major: 1, minor: 52 };
        assert!(last.accepts(without_trails), "a 1.32 client pairs and never shows trails");
        assert!(!without_trails.accepts(PROTOCOL_VERSION), "a trails client needs a daemon that serves trails");
    }

    fn request(major: u32, minor: u32) -> HandshakeRequest {
        HandshakeRequest {
            protocol_version: ProtocolVersion { major, minor },
            client: ClientInfo {
                name: "test-client".into(),
                version: "1.2.3".into(),
            },
            auth_token: None,
        }
    }

    #[test]
    fn compatible_client_receives_server_identity_and_capabilities() {
        let response = negotiate(&request(PROTOCOL_VERSION.major, PROTOCOL_VERSION.minor)).unwrap();
        assert_eq!(response.protocol_version, PROTOCOL_VERSION);
        assert_eq!(response.server.name, "bridge");
        assert_eq!(response.server.version, env!("CARGO_PKG_VERSION"));
        assert_eq!(response.capabilities, MethodName::domains());
    }

    #[test]
    fn incompatible_client_is_rejected_with_the_stable_code() {
        for incompatible in [
            request(PROTOCOL_VERSION.major + 1, 0),
            request(PROTOCOL_VERSION.major, PROTOCOL_VERSION.minor + 1),
            request(PROTOCOL_VERSION.major, 16),
        ] {
            let error = negotiate(&incompatible).unwrap_err();
            assert_eq!(error.code, ErrorCode::IncompatibleProtocol.code());
            assert_eq!(error.code, 2000, "rejection code is part of the contract");
            let data = error.data.unwrap();
            assert_eq!(
                data["serverProtocolVersion"],
                serde_json::to_value(PROTOCOL_VERSION).unwrap()
            );
            assert!(data["clientProtocolVersion"].is_object());
        }
    }

    #[test]
    fn persistent_terminal_clients_reject_daemons_without_snapshot_recovery() {
        let before_terminal_history = ProtocolVersion { major: 1, minor: 7 };
        assert!(!before_terminal_history.accepts(PROTOCOL_VERSION));
    }

    #[test]
    fn prompt_mutation_clients_cannot_pair_with_daemons_that_discard_worker_grants() {
        let daemon_before_worker_grants = ProtocolVersion { major: 1, minor: 6 };
        assert!(
            !daemon_before_worker_grants.accepts(PROTOCOL_VERSION),
            "a stale daemon would silently discard workerPromptProposalRoles on save"
        );
    }

    #[test]
    fn protocol_0_clients_are_refused_rather_than_served_values_they_cannot_decode() {
        for stale in [request(0, 9), request(0, 8), request(0, 0)] {
            let error = negotiate(&stale).unwrap_err();
            assert_eq!(error.code, ErrorCode::IncompatibleProtocol.code());
            let data = error.data.unwrap();
            assert_eq!(
                data["serverProtocolVersion"],
                serde_json::to_value(PROTOCOL_VERSION).unwrap(),
                "the rejection tells the client what to upgrade to"
            );
        }
        assert!(
            !PROTOCOL_VERSION.accepts(ProtocolVersion { major: 0, minor: 9 }),
            "opening a result value domain is a breaking change"
        );
    }

    #[test]
    fn handshake_shapes_round_trip() {
        let request = request(PROTOCOL_VERSION.major, PROTOCOL_VERSION.minor);
        let encoded = serde_json::to_string(&request).unwrap();
        assert_eq!(
            serde_json::from_str::<HandshakeRequest>(&encoded).unwrap(),
            request
        );
        assert!(
            encoded.contains("protocolVersion"),
            "wire fields are camelCase"
        );
        assert!(
            !encoded.contains("authToken"),
            "an absent token stays off the wire"
        );
        let response = negotiate(&request).unwrap();
        let encoded = serde_json::to_string(&response).unwrap();
        assert_eq!(
            serde_json::from_str::<HandshakeResponse>(&encoded).unwrap(),
            response
        );
    }

    #[test]
    fn the_auth_token_rides_the_request_and_never_the_response() {
        let mut authenticated = request(PROTOCOL_VERSION.major, PROTOCOL_VERSION.minor);
        authenticated.auth_token = Some("secret-token".into());
        let encoded = serde_json::to_string(&authenticated).unwrap();
        assert!(encoded.contains("\"authToken\":\"secret-token\""));
        assert_eq!(
            serde_json::from_str::<HandshakeRequest>(&encoded).unwrap(),
            authenticated
        );
        let response = negotiate(&authenticated).unwrap();
        assert!(!serde_json::to_string(&response)
            .unwrap()
            .contains("secret-token"));
    }

    #[test]
    fn orgs_teams_and_sharing_are_additive_over_1_80() {
        let before = ProtocolVersion { major: 1, minor: 80 };
        let orgs = ProtocolVersion { major: 1, minor: 81 };
        assert!(PROTOCOL_VERSION.accepts(orgs));
        assert!(orgs.accepts(before), "a 1.80 client ignores optional shared markers and never calls org/share methods");
        assert!(!before.accepts(orgs), "a 1.81 client needs sync/list_cloud_owners, sync/leave_cloud_owner, and sync/share_taste_rule");
        assert!(orgs.accepts(orgs));
        for method in [
            "sync/list_cloud_owners",
            "sync/leave_cloud_owner",
            "sync/share_taste_rule",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn the_managed_notice_is_additive_over_1_81() {
        let before = ProtocolVersion { major: 1, minor: 81 };
        let managed = ProtocolVersion { major: 1, minor: 82 };
        assert!(managed.accepts(before), "a 1.81 client ignores the optional managed notice");
        assert!(!before.accepts(managed), "a 1.82 client needs sync/acknowledge_managed_notice");
        assert!(MethodName::parse("sync/acknowledge_managed_notice").is_some());
    }

    #[test]
    fn the_policy_reason_is_additive_over_1_82() {
        let before = ProtocolVersion { major: 1, minor: 82 };
        let policy = ProtocolVersion { major: 1, minor: 83 };
        assert!(PROTOCOL_VERSION.accepts(policy));
        assert!(policy.accepts(before), "a 1.82 client ignores the optional policyReason");
        assert!(!before.accepts(policy), "a 1.83 client reads policyReason to disable a switch");
        let status: crate::messages::SyncCollectionStatus =
            serde_json::from_value(serde_json::json!({ "collection": "memory", "enabled": false, "pending": 0 })).unwrap();
        assert_eq!(status.policy_reason, None, "a 1.82 daemon's status still reads");
        let held = crate::messages::SyncCollectionStatus { policy_reason: Some("Set by Acme, which manages this account.".into()), ..status };
        assert_eq!(serde_json::to_value(&held).unwrap()["policyReason"], "Set by Acme, which manages this account.");
    }

    #[test]
    fn the_factory_methods_are_additive_over_1_84() {
        let before = ProtocolVersion { major: 1, minor: WORKFLOW_IMPORT_MINOR };
        let factory = ProtocolVersion { major: 1, minor: FACTORY_MINOR };
        assert!(PROTOCOL_VERSION.accepts(factory), "later minors keep the factory methods");
        assert!(factory.accepts(before), "a 1.84 client never calls the factory methods");
        assert!(!before.accepts(factory), "a 1.85 client needs them");
        for method in ["factory/run_start", "factory/blueprint_approve", "factory/decision_resolve", "factory/initiative_get"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn sandbox_preflight_is_additive_over_1_85() {
        let before = ProtocolVersion { major: 1, minor: FACTORY_MINOR };
        let sandboxes = ProtocolVersion { major: 1, minor: FACTORY_SANDBOX_MINOR };
        assert!(PROTOCOL_VERSION.accepts(sandboxes), "later minors keep the preflight");
        assert!(sandboxes.accepts(before), "a 1.85 client never calls the preflight");
        assert!(!before.accepts(sandboxes), "a 1.86 client needs it");
        assert!(MethodName::parse("factory/sandbox_preflight").is_some());
    }

    #[test]
    fn per_person_workflow_approvals_are_additive_over_1_89() {
        let before = ProtocolVersion { major: 1, minor: AUTO_SANDBOX_RUNNER_MINOR };
        let people = ProtocolVersion { major: 1, minor: WORKFLOW_PEOPLE_MINOR };
        assert_eq!(WORKFLOW_PEOPLE_MINOR, AUTO_SANDBOX_RUNNER_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(people));
        assert!(people.accepts(before), "a 1.89 client ignores approvedByMe and myAlwaysAllow");
        assert!(!before.accepts(people), "a 1.90 client reads approvals per person");
    }

    #[test]
    fn team_shared_workflows_are_additive_over_1_90() {
        let before = ProtocolVersion { major: 1, minor: WORKFLOW_PEOPLE_MINOR };
        let shared = ProtocolVersion { major: 1, minor: TEAM_SHARED_WORKFLOWS_MINOR };
        assert_eq!(TEAM_SHARED_WORKFLOWS_MINOR, WORKFLOW_PEOPLE_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(shared));
        assert!(shared.accepts(before), "a 1.90 client ignores owner and readOnly and never shares a workflow");
        assert!(!before.accepts(shared), "a 1.91 client needs workflows/share_workflow");
        for method in ["workflows/share_workflow", "workflows/copy_workflow_to_personal", "workflows/revoke_always_allow"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn telemetry_policy_is_additive_over_1_91() {
        let before = ProtocolVersion { major: 1, minor: TEAM_SHARED_WORKFLOWS_MINOR };
        let telemetry = ProtocolVersion { major: 1, minor: TELEMETRY_POLICY_MINOR };
        assert_eq!(TELEMETRY_POLICY_MINOR, TEAM_SHARED_WORKFLOWS_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(telemetry));
        assert!(telemetry.accepts(before), "a 1.91 client ignores telemetry on SyncStatus");
        assert!(!before.accepts(telemetry), "a 1.92 client needs sync/acknowledge_telemetry_notice");
        assert!(MethodName::parse("sync/acknowledge_telemetry_notice").is_some());
    }

    #[test]
    fn team_telemetry_status_is_additive_over_1_92() {
        let before = ProtocolVersion { major: 1, minor: TELEMETRY_POLICY_MINOR };
        let status = ProtocolVersion { major: 1, minor: TEAM_TELEMETRY_STATUS_MINOR };
        assert_eq!(TEAM_TELEMETRY_STATUS_MINOR, TELEMETRY_POLICY_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(status));
        assert!(status.accepts(before), "a 1.92 client never asks for the telemetry status");
        assert!(!before.accepts(status), "a 1.93 client needs account/telemetry_status");
        assert!(MethodName::parse("account/telemetry_status").is_some());
    }

    #[test]
    fn terminal_history_is_additive_over_1_93() {
        let before = ProtocolVersion { major: 1, minor: TEAM_TELEMETRY_STATUS_MINOR };
        let history = ProtocolVersion { major: 1, minor: TERMINAL_HISTORY_MINOR };
        assert_eq!(TERMINAL_HISTORY_MINOR, TEAM_TELEMETRY_STATUS_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(history));
        assert!(history.accepts(before), "a 1.93 client never asks for terminal history");
        assert!(!before.accepts(history), "a 1.94 client needs terminal/list_terminal_history");
        for method in ["list_terminal_history", "reopen_terminal", "delete_terminal_history", "search_terminal_history"] {
            assert!(MethodName::parse(&format!("terminal/{method}")).is_some(), "{method}");
        }
    }

    #[test]
    fn github_admin_merge_is_additive_over_1_95() {
        let before = ProtocolVersion { major: 1, minor: PREWARM_CHAT_MINOR };
        let admin = ProtocolVersion { major: 1, minor: GITHUB_ADMIN_MERGE_MINOR };
        assert_eq!(GITHUB_ADMIN_MERGE_MINOR, PREWARM_CHAT_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(admin));
        assert!(admin.accepts(before), "a 1.95 client never sends admin and ignores viewerCanBypass");
        assert!(!before.accepts(admin), "a 1.96 client may send admin, which a 1.95 daemon refuses at decode");
    }

    #[test]
    fn artifacts_are_additive_over_1_96() {
        let before = ProtocolVersion { major: 1, minor: GITHUB_ADMIN_MERGE_MINOR };
        let artifacts = ProtocolVersion { major: 1, minor: ARTIFACTS_MINOR };
        assert_eq!(ARTIFACTS_MINOR, GITHUB_ADMIN_MERGE_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(artifacts));
        assert!(artifacts.accepts(before), "a 1.96 client never calls artifacts/*");
        assert!(!before.accepts(artifacts), "a 1.97 client needs the artifacts/* methods");
        for method in [
            "artifacts/publish_artifact",
            "artifacts/share_artifact",
            "artifacts/open_artifact_link",
            "artifacts/duplicate_artifact",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn account_sign_in_identity_is_additive_over_1_97() {
        let before = ProtocolVersion { major: 1, minor: ARTIFACTS_MINOR };
        let identity = ProtocolVersion { major: 1, minor: ACCOUNT_SIGN_IN_IDENTITY_MINOR };
        assert_eq!(ACCOUNT_SIGN_IN_IDENTITY_MINOR, ARTIFACTS_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(identity));
        assert!(identity.accepts(before), "a 1.97 client ignores signedInAs and usage account");
        assert!(!before.accepts(identity), "a 1.98 client reads signedInAs and usage account");
    }

    #[test]
    fn app_state_delta_is_additive_over_1_98() {
        let before = ProtocolVersion { major: 1, minor: ACCOUNT_SIGN_IN_IDENTITY_MINOR };
        let delta = ProtocolVersion { major: 1, minor: APP_STATE_DELTA_MINOR };
        assert_eq!(APP_STATE_DELTA_MINOR, ACCOUNT_SIGN_IN_IDENTITY_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(delta));
        assert!(delta.accepts(before), "a 1.98 client still reads state/get_app_state");
        assert!(!before.accepts(delta), "a 1.99 client reads state/get_app_state_delta");
    }

    #[test]
    fn artifact_sharing_is_additive_over_1_99() {
        let before = ProtocolVersion { major: 1, minor: APP_STATE_DELTA_MINOR };
        let sharing = ProtocolVersion { major: 1, minor: ARTIFACT_SHARING_MINOR };
        assert_eq!(ARTIFACT_SHARING_MINOR, APP_STATE_DELTA_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(sharing));
        assert!(sharing.accepts(before), "a 1.99 client ignores accessRequests and inviteUrl");
        assert!(!before.accepts(sharing), "a 1.100 client calls artifacts/decide_artifact_access_request");
        assert!(MethodName::parse("artifacts/decide_artifact_access_request").is_some());
    }

    #[test]
    fn chat_layout_is_additive_over_1_100() {
        let before = ProtocolVersion { major: 1, minor: ARTIFACT_SHARING_MINOR };
        let layout = ProtocolVersion { major: 1, minor: CHAT_LAYOUT_MINOR };
        assert_eq!(CHAT_LAYOUT_MINOR, ARTIFACT_SHARING_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(layout));
        assert!(layout.accepts(before), "a 1.100 client never calls the chat layout methods");
        assert!(!before.accepts(layout), "a 1.101 client reads sessions/get_chat_layout");
    }

    #[test]
    fn the_phone_link_is_additive_over_1_112() {
        let before = ProtocolVersion { major: 1, minor: BENCH_MINOR };
        let phone = ProtocolVersion { major: 1, minor: PHONE_LINK_MINOR };
        assert_eq!(PHONE_LINK_MINOR, BENCH_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(phone));
        assert!(phone.accepts(before), "a 1.112 client never calls phone/*");
        assert!(!before.accepts(phone), "a 1.113 client needs phone/phone_link_status");
        for method in [
            "phone/phone_link_status",
            "phone/save_phone_link_settings",
            "phone/create_phone_offer",
            "phone/cancel_phone_offer",
            "phone/rename_phone_device",
            "phone/revoke_phone_device",
            "phone/reset_phone_link",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn artifact_reading_is_additive_over_1_101() {
        let before = ProtocolVersion { major: 1, minor: CHAT_LAYOUT_MINOR };
        let reading = ProtocolVersion { major: 1, minor: ARTIFACT_READING_MINOR };
        assert_eq!(ARTIFACT_READING_MINOR, CHAT_LAYOUT_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(reading));
        assert!(reading.accepts(before), "a 1.101 client never calls artifacts/read_artifact");
        assert!(!before.accepts(reading), "a 1.102 client reads artifacts/read_artifact");
        assert!(MethodName::parse("artifacts/read_artifact").is_some());
        assert!(MethodName::parse("artifacts/read_artifact_image").is_some());
    }

    #[test]
    fn shared_editing_is_additive_over_1_102() {
        let before = ProtocolVersion { major: 1, minor: ARTIFACT_READING_MINOR };
        let editing = ProtocolVersion { major: 1, minor: SHARED_EDITING_MINOR };
        assert_eq!(SHARED_EDITING_MINOR, ARTIFACT_READING_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(editing));
        assert!(editing.accepts(before), "a 1.102 client never calls artifacts/sync_shared_page");
        assert!(!before.accepts(editing), "a 1.103 client edits shared pages");
        for method in ["sync_shared_page", "pin_shared_page", "remove_shared_page", "copy_shared_page"] {
            assert!(MethodName::parse(&format!("artifacts/{method}")).is_some(), "{method}");
        }
    }

    #[test]
    fn org_insights_are_additive_over_1_103() {
        let before = ProtocolVersion { major: 1, minor: SHARED_EDITING_MINOR };
        let insights = ProtocolVersion { major: 1, minor: ORG_INSIGHTS_MINOR };
        assert_eq!(ORG_INSIGHTS_MINOR, SHARED_EDITING_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(insights));
        assert!(insights.accepts(before), "a 1.103 client never calls the org insight methods");
        assert!(!before.accepts(insights), "a 1.104 client calls usage/run_org_insight");
        assert!(MethodName::parse("usage/run_org_insight").is_some());
        assert!(MethodName::parse("usage/list_org_insights").is_some());
    }

    #[test]
    fn shell_commands_are_additive_over_1_104() {
        let before = ProtocolVersion { major: 1, minor: ORG_INSIGHTS_MINOR };
        let shell = ProtocolVersion { major: 1, minor: SHELL_COMMAND_MINOR };
        assert_eq!(SHELL_COMMAND_MINOR, ORG_INSIGHTS_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(shell));
        assert!(shell.accepts(before), "a 1.104 client never calls sessions/run_shell_command");
        assert!(!before.accepts(shell), "a 1.105 client runs sessions/run_shell_command");
        assert!(MethodName::parse("sessions/run_shell_command").is_some());
        assert!(MethodName::parse("sessions/stop_shell_command").is_some());
    }

    #[test]
    fn agent_terminals_are_additive_over_1_105() {
        let before = ProtocolVersion { major: 1, minor: SHELL_COMMAND_MINOR };
        let named = ProtocolVersion { major: 1, minor: AGENT_TERMINAL_MINOR };
        assert_eq!(AGENT_TERMINAL_MINOR, SHELL_COMMAND_MINOR + 1);
        assert!(named.accepts(before), "a 1.105 client ignores the new record fields");
        assert!(!before.accepts(named), "a 1.106 client waits for terminal-changed");
    }

    #[test]
    fn agent_sharing_is_additive_over_1_106() {
        let before = ProtocolVersion { major: 1, minor: AGENT_TERMINAL_MINOR };
        let sharing = ProtocolVersion { major: 1, minor: AGENT_SHARING_MINOR };
        assert_eq!(AGENT_SHARING_MINOR, AGENT_TERMINAL_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(sharing));
        assert!(sharing.accepts(before), "a 1.106 client never calls artifacts/decide_agent_artifact_change");
        assert!(!before.accepts(sharing), "a 1.107 client decides agent changes");
        assert!(MethodName::parse("artifacts/get_agent_artifact_change").is_some());
        assert!(MethodName::parse("artifacts/decide_agent_artifact_change").is_some());
    }

    #[test]
    fn background_stop_is_additive_over_1_107() {
        let before = ProtocolVersion { major: 1, minor: AGENT_SHARING_MINOR };
        let stop = ProtocolVersion { major: 1, minor: BACKGROUND_STOP_MINOR };
        assert_eq!(BACKGROUND_STOP_MINOR, AGENT_SHARING_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(stop));
        assert!(stop.accepts(before), "a 1.107 client never calls sessions/stop_background_task");
        assert!(!before.accepts(stop), "a 1.108 client stops background processes");
        assert!(MethodName::parse("sessions/stop_background_task").is_some());
    }

    #[test]
    fn live_pages_are_additive_over_1_113() {
        let before = ProtocolVersion { major: 1, minor: PHONE_LINK_MINOR };
        let live = ProtocolVersion { major: 1, minor: LIVE_PAGES_MINOR };
        assert_eq!(LIVE_PAGES_MINOR, PHONE_LINK_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(live));
        assert!(live.accepts(before), "a 1.113 client never calls the live page or comment methods");
        assert!(!before.accepts(live), "a 1.114 client opens live pages and comments");
        for method in [
            "notes/set_active_page",
            "notes/list_page_comments",
            "notes/add_page_comment",
            "notes/resolve_page_comment",
            "notes/dispatch_comment_to_agent",
            "notes/decide_comment_dispatch",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn playbook_drafts_are_additive_over_1_116() {
        let before = ProtocolVersion { major: 1, minor: PLAYBOOK_PROPOSALS_MINOR };
        let drafts = ProtocolVersion { major: 1, minor: PLAYBOOK_DRAFTS_MINOR };
        assert_eq!(PLAYBOOK_DRAFTS_MINOR, PLAYBOOK_PROPOSALS_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(drafts));
        assert!(drafts.accepts(before), "a 1.116 client never drafts playbooks");
        assert!(!before.accepts(drafts), "a 1.117 client drafts playbooks");
        assert!(MethodName::parse("usage/draft_org_playbook").is_some());
        let params: crate::messages::DraftOrgPlaybookParams =
            serde_json::from_value(serde_json::json!({ "orgId": "org_1", "targetOwnerId": "own_team", "findingId": "fnd_1" })).unwrap();
        assert_eq!(params.finding_id.as_deref(), Some("fnd_1"));
        assert_eq!(serde_json::to_value(&params).unwrap()["targetOwnerId"], "own_team");
        let bare: crate::messages::DraftOrgPlaybookParams = serde_json::from_value(serde_json::json!({ "orgId": "org_1", "targetOwnerId": "own_team" })).unwrap();
        assert_eq!(bare.finding_id, None);
        assert!(serde_json::from_value::<crate::messages::DraftOrgPlaybookParams>(serde_json::json!({ "orgId": "o", "targetOwnerId": "t", "extra": 1 })).is_err());
        let nothing = crate::messages::UsageDraftOrgPlaybookResult { status: crate::messages::OrgPlaybookDraftStatus::Nothing, playbook: None, detail: Some("quiet".into()) };
        assert_eq!(serde_json::to_value(&nothing).unwrap(), serde_json::json!({ "status": "nothing", "detail": "quiet" }));
    }

    #[test]
    fn playbook_proposals_are_additive_over_1_115() {
        let before = ProtocolVersion { major: 1, minor: MEMORY_TOPICS_MINOR };
        let proposals = ProtocolVersion { major: 1, minor: PLAYBOOK_PROPOSALS_MINOR };
        assert_eq!(PLAYBOOK_PROPOSALS_MINOR, MEMORY_TOPICS_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(proposals));
        assert!(proposals.accepts(before), "a 1.115 client never calls the playbook methods");
        assert!(!before.accepts(proposals), "a 1.116 client proposes playbooks");
        for method in ["sync/propose_playbook", "sync/list_my_playbooks", "sync/list_playbook_drafts", "sync/resolve_playbook_draft"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn devices_are_additive_over_1_118() {
        let before = ProtocolVersion { major: 1, minor: BLOCK_STORAGE_MINOR };
        let devices = ProtocolVersion { major: 1, minor: DEVICES_MINOR };
        assert_eq!(DEVICES_MINOR, BLOCK_STORAGE_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(devices));
        assert!(devices.accepts(before), "a 1.118 client never calls the device methods");
        assert!(!before.accepts(devices), "a 1.119 client calls methods a 1.118 daemon does not have");
    }

    #[test]
    fn bench_is_additive_over_1_111() {
        let before = ProtocolVersion { major: 1, minor: CONNECT_HISTORY_MINOR };
        let bench = ProtocolVersion { major: 1, minor: BENCH_MINOR };
        assert_eq!(BENCH_MINOR, CONNECT_HISTORY_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(bench));
        assert!(bench.accepts(before), "a 1.111 client never calls the bench methods");
        assert!(!before.accepts(bench), "a 1.112 client calls methods a 1.111 daemon does not have");
    }

    #[test]
    fn tool_calls_in_chat_is_additive_over_1_109() {
        let before = ProtocolVersion { major: 1, minor: PROJECT_LAYOUT_MINOR };
        let preference = ProtocolVersion { major: 1, minor: TOOL_CALLS_IN_CHAT_MINOR };
        assert_eq!(TOOL_CALLS_IN_CHAT_MINOR, PROJECT_LAYOUT_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(preference));
        assert!(preference.accepts(before), "a 1.109 client still pairs with a 1.110 daemon");
        assert!(!before.accepts(preference), "a 1.110 client saves a field a 1.109 daemon refuses");
    }

    #[test]
    fn connect_history_is_additive_over_1_110() {
        let before = ProtocolVersion { major: 1, minor: TOOL_CALLS_IN_CHAT_MINOR };
        let history = ProtocolVersion { major: 1, minor: CONNECT_HISTORY_MINOR };
        assert_eq!(CONNECT_HISTORY_MINOR, TOOL_CALLS_IN_CHAT_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(history));
        assert!(history.accepts(before), "a 1.110 client ignores the field");
    }

    #[test]
    fn block_storage_is_additive_over_1_117() {
        let before = ProtocolVersion { major: 1, minor: PLAYBOOK_DRAFTS_MINOR };
        let storage = ProtocolVersion { major: 1, minor: BLOCK_STORAGE_MINOR };
        assert_eq!(BLOCK_STORAGE_MINOR, PLAYBOOK_DRAFTS_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(storage));
        assert!(storage.accepts(before), "a 1.117 client never calls the block storage methods");
        assert!(!before.accepts(storage), "a 1.118 client calls artifacts/get_artifact_storage");
        for method in [
            "artifacts/get_artifact_storage",
            "artifacts/set_artifact_storage",
            "artifacts/delete_artifact_storage",
            "artifacts/list_artifact_storage",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn source_control_is_additive_over_1_121() {
        let before = ProtocolVersion { major: 1, minor: EXPORT_PAGE_MINOR };
        let reads = ProtocolVersion { major: 1, minor: SOURCE_CONTROL_MINOR };
        assert_eq!(SOURCE_CONTROL_MINOR, EXPORT_PAGE_MINOR + 1);
        assert!(reads.accepts(before), "a 1.121 client never calls the source control reads");
        assert!(!before.accepts(reads), "a 1.122 client calls workspaces/workspace_source_control");
        for method in ["workspaces/workspace_source_control", "workspaces/workspace_file_diff"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn og_image_is_additive_over_1_122() {
        let before = ProtocolVersion { major: 1, minor: SOURCE_CONTROL_MINOR };
        let og = ProtocolVersion { major: 1, minor: OG_IMAGE_MINOR };
        assert_eq!(OG_IMAGE_MINOR, SOURCE_CONTROL_MINOR + 1);
        assert_eq!(PROTOCOL_VERSION, og);
        assert!(og.accepts(before), "a 1.122 client never calls artifacts/put_artifact_og_image");
        assert!(!before.accepts(og), "a 1.123 client calls artifacts/put_artifact_og_image");
        assert!(MethodName::parse("artifacts/put_artifact_og_image").is_some());
    }

    #[test]
    fn export_page_is_additive_over_1_120() {
        let before = ProtocolVersion { major: 1, minor: APP_BLOCKS_MINOR };
        let export = ProtocolVersion { major: 1, minor: EXPORT_PAGE_MINOR };
        assert_eq!(EXPORT_PAGE_MINOR, APP_BLOCKS_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(export));
        assert!(export.accepts(before), "a 1.120 client never calls notes/export_page");
        assert!(!before.accepts(export), "a 1.121 client calls notes/export_page");
        assert!(MethodName::parse("notes/export_page").is_some());
    }

    #[test]
    fn app_blocks_are_additive_over_1_119() {
        let before = ProtocolVersion { major: 1, minor: DEVICES_MINOR };
        let apps = ProtocolVersion { major: 1, minor: APP_BLOCKS_MINOR };
        assert_eq!(APP_BLOCKS_MINOR, DEVICES_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(apps));
        assert!(apps.accepts(before), "a 1.119 client never calls the app block methods");
        assert!(!before.accepts(apps), "a 1.120 client calls artifacts/get_artifact_app_connection");
        for method in [
            "apps/open_page_app_block",
            "artifacts/get_artifact_app_connection",
            "artifacts/approve_artifact_app_connection",
            "artifacts/call_artifact_app_tool",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn memory_topics_is_additive_over_1_114() {
        let before = ProtocolVersion { major: 1, minor: LIVE_PAGES_MINOR };
        let topics = ProtocolVersion { major: 1, minor: MEMORY_TOPICS_MINOR };
        assert_eq!(MEMORY_TOPICS_MINOR, LIVE_PAGES_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(topics));
        assert!(topics.accepts(before), "a 1.114 client never calls the clean-up or topic methods");
        assert!(!before.accepts(topics), "a 1.115 client reads memory/get_cleanup_suggestions");
        for method in ["memory/get_cleanup_suggestions", "memory/clean_up", "memory/get_topics"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn project_layout_is_additive_over_1_108() {
        let before = ProtocolVersion { major: 1, minor: BACKGROUND_STOP_MINOR };
        let layout = ProtocolVersion { major: 1, minor: PROJECT_LAYOUT_MINOR };
        assert_eq!(PROJECT_LAYOUT_MINOR, BACKGROUND_STOP_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(layout));
        assert!(layout.accepts(before), "a 1.108 client never calls the project layout methods");
        assert!(!before.accepts(layout), "a 1.109 client reads workspaces/get_project_layout");
        for method in [
            "workspaces/get_project_layout",
            "workspaces/create_project_group",
            "workspaces/update_project_group",
            "workspaces/delete_project_group",
            "workspaces/arrange_projects",
            "workspaces/set_project_collapsed",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }
}
