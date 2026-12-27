//! The person's own Slack app, connected from this Mac over Socket Mode. The
//! tokens go in with `connect_slack`, live in the Keychain, and no answer
//! carries them.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SlackConnectionState {
    /// No Slack app is connected.
    #[default]
    Off,
    /// Opening the connection, or opening it again after it dropped.
    Connecting,
    Connected,
    /// Slack refused the tokens. Bridge waits for the person to act.
    Failed,
}

/// The Slack connection of this Mac.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SlackStatus {
    pub state: SlackConnectionState,
    /// Whether this build can keep the tokens: it needs the macOS Keychain.
    pub can_save: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<SlackWorkspace>,
    /// The one Slack person the bot answers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<SlackPerson>,
    /// Sent to the bot in a direct message, this makes the sender the owner.
    /// Absent once there is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_code: Option<String>,
    /// The channels that may read a project, by name.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub channels: Vec<SlackChannelProject>,
    /// The people besides the owner who may ask, by name.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub people: Vec<SlackPerson>,
    /// Whether a Claude API key is saved for those people's questions. The
    /// owner's own sign-in never runs them.
    #[serde(default)]
    pub team_key: bool,
    /// What went wrong, in words a person can act on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// Why answers do not appear while the agent writes them. Each answer then
    /// shows once it is complete.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_error: Option<String>,
    /// The Slack permissions Bridge needs that the app lacks. The app's
    /// manifest has to be updated and the app installed again.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub missing_scopes: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SlackWorkspace {
    pub id: String,
    pub name: String,
    /// The bot's own name in that workspace.
    pub bot_name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SlackPerson {
    pub id: String,
    pub name: String,
}

/// A channel and the one project its questions may read.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SlackChannelProject {
    pub id: String,
    pub name: String,
    pub project_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SlackChannel {
    pub id: String,
    pub name: String,
}

/// What Settings offers to pick from, read from Slack on request.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SlackDirectory {
    /// The public channels the bot is a member of.
    pub channels: Vec<SlackChannel>,
    /// The workspace's own people, without the owner, guests and other bots.
    pub people: Vec<SlackPerson>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetSlackChannelParams {
    pub channel_id: String,
    /// The project the channel may read. Absent takes the channel off the list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetSlackPersonParams {
    pub person_id: String,
    pub allowed: bool,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetSlackTeamKeyParams {
    /// A Claude API key. Absent forgets the saved one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
}

impl std::fmt::Debug for SetSlackTeamKeyParams {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("SetSlackTeamKeyParams").finish_non_exhaustive()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectSlackParams {
    /// `xapp-…`, with the `connections:write` scope.
    pub app_token: String,
    /// `xoxb-…`, from installing the app in the workspace.
    pub bot_token: String,
}

impl std::fmt::Debug for ConnectSlackParams {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("ConnectSlackParams").finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_tokens_never_print_and_unknown_fields_are_refused() {
        let params: ConnectSlackParams = serde_json::from_value(json!({ "appToken": "xapp-1-secret", "botToken": "xoxb-secret" })).unwrap();
        assert!(!format!("{params:?}").contains("secret"));
        let key: SetSlackTeamKeyParams = serde_json::from_value(json!({ "key": "sk-ant-secret" })).unwrap();
        assert!(!format!("{key:?}").contains("secret"));
        assert!(serde_json::from_value::<ConnectSlackParams>(json!({ "appToken": "a", "botToken": "b", "signingSecret": "c" })).is_err());
    }

    #[test]
    fn a_status_leaves_out_what_is_absent() {
        assert_eq!(serde_json::to_value(SlackStatus::default()).unwrap(), json!({ "state": "off", "canSave": false, "teamKey": false }));
    }
}
