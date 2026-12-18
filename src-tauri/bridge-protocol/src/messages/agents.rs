use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

macro_rules! agent_ref_params {
    ($($name:ident),* $(,)?) => {
        $(
            #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            pub struct $name {
                pub agent_id: String,
            }
        )*
    };
}

agent_ref_params![
    PrepareAgentSetupParams,
    InspectManagedAgentParams,
    InstallManagedAgentParams,
    RepairManagedAgentParams,
    UninstallManagedAgentParams,
    InstallAcpAgentParams,
    UninstallAcpAgentParams,
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthenticateAcpAgentParams {
    pub agent_id: String,
    pub method_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AcpSignInKind {
    Agent,
    Terminal,
    EnvVar,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AcpSignInMethod {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub kind: AcpSignInKind,
    pub terminal: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub variables: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AcpInstalledAgent {
    pub version: String,
    pub distribution: String,
    pub installed_at: String,
    pub update_available: bool,
    pub sign_in_methods: Vec<AcpSignInMethod>,
    #[serde(default)]
    pub signed_in: bool,
    #[serde(default)]
    pub checking: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AcpRegistryEntry {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub authors: Vec<String>,
    pub license: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub website: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub distributions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub built_in: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed: Option<AcpInstalledAgent>,
    #[serde(default)]
    pub delisted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation: Option<AcpAgentOperation>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AcpAgentOperation {
    pub kind: String,
    pub running: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AcpRegistrySnapshot {
    pub agents: Vec<AcpRegistryEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetched_at: Option<String>,
    pub stale: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    #[serde(default)]
    pub refreshing: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ManagedAgentBacking {
    Managed,
    External,
    Explicit,
    Bundled,
    None,
}

impl ManagedAgentBacking {
    pub const fn is_removable(self) -> bool {
        matches!(self, Self::Managed)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ManagedAgentFailure {
    pub context: String,
    pub attempt: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ManagedAgentReceiptSummary {
    pub schema_version: u32,
    pub agent_id: String,
    pub version: String,
    pub platform: String,
    pub source: String,
    pub integrity_sha256: String,
    pub installation_id: String,
    pub installed_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ManagedAgentStatus {
    pub agent_id: String,
    pub label: String,
    pub state: String,
    pub backing: ManagedAgentBacking,
    pub removable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executable: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_version: Option<String>,
    pub update_available: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub updating: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vendor_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_id: Option<u32>,
    pub consecutive_failures: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_failure: Option<ManagedAgentFailure>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ManagedAgentList {
    pub agents: Vec<ManagedAgentStatus>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ManagedAgentInspection {
    pub status: ManagedAgentStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt: Option<ManagedAgentReceiptSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_runtime: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ManagedAgentOperationKind {
    Install,
    Repair,
    Uninstall,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ManagedAgentOperationOutcome {
    Installed,
    Repaired,
    Removed,
    AlreadyCurrent,
    AlreadyAbsent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ManagedAgentOperationResult {
    pub agent_id: String,
    pub kind: ManagedAgentOperationKind,
    pub outcome: ManagedAgentOperationOutcome,
    pub status: ManagedAgentStatus,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messages::common::round_trip;
    use serde_json::json;

    fn status() -> ManagedAgentStatus {
        ManagedAgentStatus {
            agent_id: "codex".into(),
            label: "Codex".into(),
            state: "ready".into(),
            backing: ManagedAgentBacking::Managed,
            removable: true,
            executable: Some("/managed/agents/codex/installations/i/payload/bin/codex".into()),
            version: Some("0.147.0".into()),
            pinned_version: Some("0.148.0".into()),
            update_available: true,
            updating: false,
            vendor_message: None,
            process_id: None,
            consecutive_failures: 0,
            last_failure: None,
        }
    }

    #[test]
    fn agents_dtos_round_trip() {
        round_trip(&PrepareAgentSetupParams {
            agent_id: "cursor".into(),
        });
        round_trip(&InspectManagedAgentParams {
            agent_id: "claude".into(),
        });
        round_trip(&InstallManagedAgentParams {
            agent_id: "claude".into(),
        });
        round_trip(&status());
        round_trip(&ManagedAgentList {
            agents: vec![status()],
        });
        round_trip(&ManagedAgentInspection {
            status: status(),
            receipt: Some(ManagedAgentReceiptSummary {
                schema_version: 1,
                agent_id: "codex".into(),
                version: "0.147.0".into(),
                platform: "darwin-arm64".into(),
                source: "npm:@openai/codex@0.147.0".into(),
                integrity_sha256: "a".repeat(64),
                installation_id: "b".repeat(24),
                installed_at: "2026-08-10T00:00:00+00:00".into(),
            }),
            external_runtime: Some("/opt/homebrew/bin/codex".into()),
        });
        round_trip(&ManagedAgentOperationResult {
            agent_id: "codex".into(),
            kind: ManagedAgentOperationKind::Install,
            outcome: ManagedAgentOperationOutcome::Installed,
            status: status(),
        });
    }

    #[test]
    fn agents_params_reject_unknown_fields() {
        macro_rules! assert_strict {
            ($($name:ident),*) => { $({
                assert!(serde_json::from_value::<$name>(json!({"agentId": "codex"})).is_ok());
                assert!(
                    serde_json::from_value::<$name>(json!({"agentId": "codex", "force": true}))
                        .is_err(),
                    "{} must refuse an unknown top-level field, not ignore it",
                    stringify!($name)
                );
            })* };
        }
        assert_strict!(
            PrepareAgentSetupParams,
            InspectManagedAgentParams,
            InstallManagedAgentParams,
            RepairManagedAgentParams,
            UninstallManagedAgentParams,
            InstallAcpAgentParams,
            UninstallAcpAgentParams
        );
    }

    #[test]
    fn acp_registry_dtos_round_trip() {
        round_trip(&AuthenticateAcpAgentParams { agent_id: "gemini".into(), method_id: "oauth-personal".into() });
        round_trip(&AcpRegistrySnapshot {
            agents: vec![AcpRegistryEntry {
                id: "gemini".into(),
                name: "Gemini CLI".into(),
                version: "0.71.1".into(),
                description: "Google's agent".into(),
                authors: vec!["Google".into()],
                license: "Apache-2.0".into(),
                website: None,
                repository: Some("https://github.com/google-gemini/gemini-cli".into()),
                icon: Some("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=".into()),
                distributions: vec!["npx".into()],
                install_method: Some("npx".into()),
                built_in: None,
                installed: Some(AcpInstalledAgent {
                    version: "0.70.0".into(),
                    distribution: "npx".into(),
                    installed_at: "2026-12-01T00:00:00+00:00".into(),
                    update_available: true,
                    sign_in_methods: vec![AcpSignInMethod {
                        id: "oauth-personal".into(),
                        name: "Log in with Google".into(),
                        description: None,
                        kind: AcpSignInKind::Agent,
                        terminal: false,
                        variables: vec![],
                        link: None,
                    }],
                    signed_in: false,
                    checking: false,
                    problem: Some("Gemini CLI did not answer the agent protocol".into()),
                }),
                delisted: false,
                operation: Some(AcpAgentOperation { kind: "update".into(), running: true, error: None }),
            }],
            fetched_at: Some("2026-12-01T00:00:00+00:00".into()),
            stale: false,
            error: None,
            platform: Some("darwin-aarch64".into()),
            refreshing: true,
        });
    }

    #[test]
    fn only_a_managed_backing_is_removable() {
        assert!(ManagedAgentBacking::Managed.is_removable());
        for backing in [
            ManagedAgentBacking::External,
            ManagedAgentBacking::Explicit,
            ManagedAgentBacking::Bundled,
            ManagedAgentBacking::None,
        ] {
            assert!(
                !backing.is_removable(),
                "{backing:?} is not Bridge's to remove"
            );
        }
    }

    #[test]
    fn wire_names_are_snake_case_and_stable() {
        assert_eq!(
            serde_json::to_value(ManagedAgentBacking::External).unwrap(),
            json!("external")
        );
        assert_eq!(
            serde_json::to_value(ManagedAgentOperationKind::Uninstall).unwrap(),
            json!("uninstall")
        );
        assert_eq!(
            serde_json::to_value(ManagedAgentOperationOutcome::AlreadyAbsent).unwrap(),
            json!("already_absent")
        );
    }

    #[test]
    fn an_operation_result_says_what_happened_not_that_something_started() {
        let value = serde_json::to_value(ManagedAgentOperationResult {
            agent_id: "codex".into(),
            kind: ManagedAgentOperationKind::Uninstall,
            outcome: ManagedAgentOperationOutcome::Removed,
            status: ManagedAgentStatus {
                backing: ManagedAgentBacking::None,
                removable: false,
                state: "not_installed".into(),
                version: None,
                executable: None,
                ..status()
            },
        })
        .unwrap();
        assert!(value.get("operationId").is_none(), "no id without a stream");
        assert_eq!(value["outcome"], json!("removed"));
        assert_eq!(value["status"]["state"], json!("not_installed"));
        assert_eq!(value["status"]["removable"], json!(false));
    }

    #[test]
    fn updating_is_sent_only_while_true_and_optional_from_an_older_daemon() {
        let idle = serde_json::to_value(status()).unwrap();
        assert!(idle.get("updating").is_none());
        let busy = serde_json::to_value(ManagedAgentStatus { updating: true, ..status() }).unwrap();
        assert_eq!(busy["updating"], json!(true));
        let older: ManagedAgentStatus = serde_json::from_value(idle).unwrap();
        assert!(!older.updating);
    }

    #[test]
    fn no_field_in_the_domain_concerns_credentials() {
        let surface = serde_json::to_string(&ManagedAgentInspection {
            status: ManagedAgentStatus {
                vendor_message: Some("Run `codex login`.".into()),
                ..status()
            },
            receipt: None,
            external_runtime: None,
        })
        .unwrap();
        for forbidden in ["token", "apiKey", "password", "secret", "credential"] {
            assert!(
                !surface.to_lowercase().contains(&forbidden.to_lowercase()),
                "{forbidden} must not appear in the agents wire surface"
            );
        }
    }
}
