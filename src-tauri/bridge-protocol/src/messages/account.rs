use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AccountState {
    #[default]
    SignedOut,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pages_origin: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TeamTelemetryStatus {
    pub level: u8,
    pub scope: TeamTelemetryScope,
    pub pending: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_upload_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub my_usage_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget: Option<TeamBudget>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TeamBudget {
    pub target_kind: TeamBudgetTarget,
    pub name: String,
    pub percent: u32,
    pub state: TeamBudgetState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub month_microusd: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spent_microusd: Option<u64>,
    pub month: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TeamBudgetTarget {
    Org,
    Team,
    Person,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TeamBudgetState {
    Warning,
    Over,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TeamTelemetryScope {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repositories: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BeginAccountSignIn {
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
