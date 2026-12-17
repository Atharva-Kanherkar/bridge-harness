//! The Bridge account: who is signed in to Bridge itself.
//!
//! Separate from provider accounts (Claude, Codex and the rest), which belong
//! to their vendors. Nothing in this domain accepts or returns a token: the
//! host keeps the refresh token in the OS keychain and the access token in
//! memory, and a client only ever learns who is signed in.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AccountState {
    #[default]
    SignedOut,
    /// The sign-in page is open in the person's browser and the host is
    /// waiting for it to come back.
    SigningIn,
    SignedIn,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AccountUser {
    pub id: String,
    pub email: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub organization_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AccountStatus {
    pub state: AccountState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<AccountUser>,
    /// Why the last sign-in or session refresh ended signed out, in words a
    /// person can act on. Never carries a token or a provider response body.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Whether this host can sign in at all: it has a client id and a keychain
    /// to keep the session in. False leaves Bridge working as it does signed
    /// out.
    pub available: bool,
    /// The origin shared pages open on (`https://<pages-host>`), so a pasted
    /// `/a/` or `/p/` link to it opens in Notes. None when this build's
    /// Bridge Cloud has no known pages host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pages_origin: Option<String>,
}

/// What the organization that manages the signed-in person records of their
/// agent work, and how sending it is going (`account/telemetry_status`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TeamTelemetryStatus {
    /// 0 Off, 1 Usage, 2 Activity, 3 Prompts, 4 Transcripts. Off when nobody
    /// is signed in or no organization manages the person.
    pub level: u8,
    pub scope: TeamTelemetryScope,
    /// Events on this Mac waiting to upload.
    pub pending: u64,
    /// When a batch last uploaded, RFC 3339.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_upload_at: Option<String>,
    /// Why the last upload did not go, in words a person can act on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// The admin console's My usage page in the managing organization, when
    /// it records the person and this build knows where the console is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub my_usage_url: Option<String>,
    /// The budget that covers the person and is closest to its limit this
    /// month, once it reaches 80%. Read from the organization about every 15
    /// minutes while capture is on; absent otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget: Option<TeamBudget>,
}

/// A monthly budget on billed spend (API keys plus seats) and where it
/// stands. API-equivalent value never counts toward it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TeamBudget {
    pub target_kind: TeamBudgetTarget,
    /// The organization's or team's name, or the person's own.
    pub name: String,
    /// Whole percent of the budget spent this month, rounded down.
    pub percent: u32,
    pub state: TeamBudgetState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub month_microusd: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spent_microusd: Option<u64>,
    /// `YYYY-MM`, a UTC month.
    pub month: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TeamBudgetTarget {
    Org,
    Team,
    Person,
}

/// `warning` from 80%, `over` from 100%.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TeamBudgetState {
    Warning,
    Over,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TeamTelemetryScope {
    /// `owner/name` patterns levels 2 to 4 apply in; `None` is every
    /// repository.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repositories: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BeginAccountSignIn {
    /// The page to open in the person's own browser.
    pub authorization_url: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_signed_out_status_carries_no_user_and_no_token_shaped_field() {
        let wire = serde_json::to_value(AccountStatus { available: true, ..Default::default() }).unwrap();
        assert_eq!(wire, json!({ "state": "signed_out", "available": true }));
    }

    #[test]
    fn a_signed_in_status_names_the_user_in_camel_case() {
        let status = AccountStatus {
            state: AccountState::SignedIn,
            user: Some(AccountUser {
                id: "user_1".into(),
                email: "ada@example.com".into(),
                name: "Ada Lovelace".into(),
                avatar_url: Some("https://example.com/a.png".into()),
                organization_id: None,
            }),
            error: None,
            available: true,
            pages_origin: Some("https://bridge-pages.agentclash.dev".into()),
        };
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            json!({
                "state": "signed_in",
                "user": { "id": "user_1", "email": "ada@example.com", "name": "Ada Lovelace", "avatarUrl": "https://example.com/a.png" },
                "available": true,
                "pagesOrigin": "https://bridge-pages.agentclash.dev",
            })
        );
    }
}
