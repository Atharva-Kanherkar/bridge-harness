use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProviderFailureCategory {
    SafetyBlock,
    HarnessDenial,
    UsageLimit,
    RateLimit,
    Capacity,
    Auth,
    ContextFull,
    OutputLimit,
    ModelUnavailable,
    ServerError,
    Connection,
    Aborted,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProviderFailureSource {
    Typed,
    Text,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderFailure {
    pub category: ProviderFailureCategory,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vendor: Option<String>,
    pub retryable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub explanation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub learn_more_url: Option<String>,
    pub source: ProviderFailureSource,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn provider_failure_round_trips_camel_case() {
        let failure = ProviderFailure {
            category: ProviderFailureCategory::SafetyBlock,
            reason: Some("cyber".into()),
            code: Some("cyberPolicy".into()),
            vendor: Some("openai".into()),
            retryable: false,
            explanation: None,
            learn_more_url: Some("https://chatgpt.com/cyber".into()),
            source: ProviderFailureSource::Typed,
        };
        let value = serde_json::to_value(&failure).unwrap();
        assert_eq!(
            value,
            json!({
                "category": "safety_block",
                "reason": "cyber",
                "code": "cyberPolicy",
                "vendor": "openai",
                "retryable": false,
                "learnMoreUrl": "https://chatgpt.com/cyber",
                "source": "typed"
            })
        );
        assert_eq!(serde_json::from_value::<ProviderFailure>(value).unwrap(), failure);
        let bare: ProviderFailure = serde_json::from_value(
            json!({"category": "unknown", "retryable": true, "source": "text"}),
        )
        .unwrap();
        assert_eq!(bare.category, ProviderFailureCategory::Unknown);
        assert!(bare.reason.is_none() && bare.learn_more_url.is_none());
    }
}
