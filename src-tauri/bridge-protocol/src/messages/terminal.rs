//! The terminal domain: the PTYs attached to a workspace. A workspace holds
//! several shells — a dev server, a watcher, a prompt — each addressed by a
//! client-chosen terminal id. Terminal bytes flow back as transient
//! notifications, never as durable events.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// Persistent terminal identity. A new process always gets a new generation.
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
    /// When the person closed it. A closed terminal keeps its output until
    /// they delete it or the history budget trims it.
    #[serde(default)]
    pub closed_at: Option<String>,
    /// The last output or start, for ordering terminals beside chats.
    #[serde(default)]
    pub last_active_at: Option<String>,
    /// The first command typed into a plain shell, for its display title.
    #[serde(default)]
    pub command: Option<String>,
    /// The chat whose dock or code block started this terminal.
    #[serde(default)]
    pub chat_id: Option<String>,
    /// The agent CLI's own session id, so a restart resumes its conversation.
    #[serde(default)]
    pub agent_session_id: Option<String>,
    /// What the agent calls its conversation, from its window title.
    #[serde(default)]
    pub agent_title: Option<String>,
    /// When the agent was started inside this shell. Absent when the terminal
    /// was launched as the agent.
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
    /// The chat that asked for this terminal, kept on its record.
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
    /// Client-chosen shell identity within the workspace. Opening an id that
    /// is already running is a no-op, which is what makes reattach safe.
    pub terminal_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WriteTerminalParams {
    pub workspace_id: String,
    pub terminal_id: String,
    /// Raw bytes to write to the PTY, exactly as typed.
    pub data: String,
    /// `data` is a binary string: every char is one byte (0x00 to 0xFF), not
    /// text to encode as UTF-8. xterm.js reports X10 mouse events this way.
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

/// The shells still running for a workspace, so a reopened window reattaches
/// instead of respawning.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListTerminalsResult {
    pub terminal_ids: Vec<String>,
}

/// Every terminal the person had, closed ones included, newest activity
/// first. Without `workspace_ids`, every workspace that still exists.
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

/// Bring a closed terminal back into its workspace with its saved output.
/// Starts no process: the person chooses to start a shell or resume.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReopenTerminalParams {
    pub workspace_id: String,
    pub terminal_id: String,
}

/// Forget a terminal and its saved output, ending its process first.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteTerminalHistoryParams {
    pub workspace_id: String,
    pub terminal_id: String,
}

/// Saved terminal output containing `query`, one hit per terminal.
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
    /// Plain text around the match; empty when only the title matched.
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
        // Clients that predate binary input omit the field; it means text.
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
