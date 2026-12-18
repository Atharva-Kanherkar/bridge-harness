use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalRecord {
    pub workspace_id: String,
    pub terminal_id: String,
    pub generation: String,
    pub title: String,
    pub cwd: String,
    pub agent_id: Option<String>,
    pub status: String,
    pub rows: u16,
    pub cols: u16,
    pub created_at: String,
    #[serde(default)]
    pub exit_code: Option<u32>,
    #[serde(default)]
    pub history_truncated: bool,
    #[serde(default)]
    pub closed_at: Option<String>,
    #[serde(default)]
    pub last_active_at: Option<String>,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub chat_id: Option<String>,
    #[serde(default)]
    pub agent_session_id: Option<String>,
    #[serde(default)]
    pub agent_title: Option<String>,
    #[serde(default)]
    pub agent_started_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateTerminalParams {
    pub workspace_id: String,
    pub terminal_id: String,
    pub agent_id: Option<String>,
    pub cwd: Option<String>,
    #[serde(default)]
    pub restart: bool,
    #[serde(default)]
    pub chat_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetTerminalSnapshotParams {
    pub workspace_id: String,
    pub terminal_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetTerminalWorkspaceParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSnapshot {
    pub record: TerminalRecord,
    pub sequence: u64,
    pub ansi: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalWorkspace {
    pub terminals: Vec<TerminalRecord>,
    pub layout: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveTerminalWorkspaceParams {
    pub workspace_id: String,
    pub layout: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenameTerminalParams {
    pub workspace_id: String,
    pub terminal_id: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalFrame {
    pub workspace_id: String,
    pub terminal_id: String,
    pub generation: String,
    pub sequence: u64,
    pub data: String,
    pub rows: Option<u16>,
    pub cols: Option<u16>,
    pub status: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenTerminalParams {
    pub workspace_id: String,
    pub terminal_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WriteTerminalParams {
    pub workspace_id: String,
    pub terminal_id: String,
    pub data: String,
    #[serde(default)]
    pub binary: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResizeTerminalParams {
    pub workspace_id: String,
    pub terminal_id: String,
    pub rows: u16,
    pub cols: u16,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloseTerminalParams {
    pub workspace_id: String,
    pub terminal_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListTerminalsParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListTerminalsResult {
    pub terminal_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListTerminalHistoryParams {
    #[serde(default)]
    pub workspace_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListTerminalHistoryResult {
    pub terminals: Vec<TerminalRecord>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReopenTerminalParams {
    pub workspace_id: String,
    pub terminal_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteTerminalHistoryParams {
    pub workspace_id: String,
    pub terminal_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchTerminalHistoryParams {
    pub query: String,
    #[serde(default)]
    pub workspace_ids: Option<Vec<String>>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSearchHit {
    pub record: TerminalRecord,
    pub snippet: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchTerminalHistoryResult {
    pub hits: Vec<TerminalSearchHit>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messages::common::round_trip;
    use serde_json::json;

    #[test]
    fn terminal_params_round_trip() {
        let open = OpenTerminalParams {
            workspace_id: "w-1".into(),
            terminal_id: "t1".into(),
        };
        assert_eq!(
            serde_json::to_value(&open).unwrap(),
            json!({"workspaceId": "w-1", "terminalId": "t1"})
        );
        assert_eq!(round_trip(&open), open);

        let write = WriteTerminalParams {
            workspace_id: "w-1".into(),
            terminal_id: "t1".into(),
            data: "ls -la\n".into(),
            binary: false,
        };
        assert_eq!(
            serde_json::to_value(&write).unwrap(),
            json!({"workspaceId": "w-1", "terminalId": "t1", "data": "ls -la\n", "binary": false})
        );
        assert_eq!(round_trip(&write), write);
        assert_eq!(
            serde_json::from_value::<WriteTerminalParams>(
                json!({"workspaceId": "w-1", "terminalId": "t1", "data": "ls -la\n"})
            )
            .unwrap(),
            write
        );
        let mouse = WriteTerminalParams { data: "\u{1b}[M \u{ff}!".into(), binary: true, ..write.clone() };
        assert_eq!(round_trip(&mouse), mouse);

        let resize = ResizeTerminalParams {
            workspace_id: "w-1".into(),
            terminal_id: "t1".into(),
            rows: 48,
            cols: 160,
        };
        assert_eq!(
            serde_json::to_value(&resize).unwrap(),
            json!({"workspaceId": "w-1", "terminalId": "t1", "rows": 48, "cols": 160})
        );
        assert_eq!(round_trip(&resize), resize);

        let close = CloseTerminalParams {
            workspace_id: "w-1".into(),
            terminal_id: "t1".into(),
        };
        assert_eq!(
            serde_json::to_value(&close).unwrap(),
            json!({"workspaceId": "w-1", "terminalId": "t1"})
        );
        assert_eq!(round_trip(&close), close);

        let list = ListTerminalsParams {
            workspace_id: "w-1".into(),
        };
        assert_eq!(
            serde_json::to_value(&list).unwrap(),
            json!({"workspaceId": "w-1"})
        );
        assert_eq!(round_trip(&list), list);

        let listed = ListTerminalsResult {
            terminal_ids: vec!["t1".into(), "t2".into()],
        };
        assert_eq!(
            serde_json::to_value(&listed).unwrap(),
            json!({"terminalIds": ["t1", "t2"]})
        );
        assert_eq!(round_trip(&listed), listed);
    }

    #[test]
    fn terminal_params_reject_incomplete_payloads() {
        assert!(serde_json::from_value::<OpenTerminalParams>(json!({})).is_err());
        assert!(
            serde_json::from_value::<OpenTerminalParams>(json!({"workspaceId": "w"})).is_err(),
            "a shell needs an identity"
        );
        assert!(
            serde_json::from_value::<WriteTerminalParams>(json!({"workspaceId": "w"})).is_err()
        );
        assert!(
            serde_json::from_value::<WriteTerminalParams>(json!({"workspaceId": "w", "data": "x"}))
                .is_err(),
            "writes address one shell"
        );
        assert!(
            serde_json::from_value::<CloseTerminalParams>(json!({"workspaceId": "w"})).is_err(),
            "close addresses one shell"
        );
        assert!(
            serde_json::from_value::<ResizeTerminalParams>(
                json!({"workspaceId": "w", "terminalId": "t", "rows": 48})
            )
            .is_err(),
            "cols is required"
        );
        assert!(
            serde_json::from_value::<ResizeTerminalParams>(
                json!({"workspaceId": "w", "terminalId": "t", "rows": 48, "cols": -1})
            )
            .is_err(),
            "terminal dimensions are unsigned"
        );
        assert!(
            serde_json::from_value::<WriteTerminalParams>(
                json!({"workspace_id": "w", "data": "x"})
            )
            .is_err(),
            "wire names are camelCase"
        );
    }
}
