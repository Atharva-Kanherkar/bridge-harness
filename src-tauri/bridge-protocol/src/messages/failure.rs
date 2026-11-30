//! What kind of failure ended a provider turn.
//!
//! Not a method payload: core stamps it on every `error` session event as
//! `data.failure`, and clients draw the failure from it instead of guessing
//! from the provider's wording. Generated beside the method payloads so the
//! client reads the same shape core writes.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// The class of a provider failure. Each one has a different repair, which is
/// the whole reason to tell them apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProviderFailureCategory {
    /// A provider's safety system or usage policy blocked the request or the
    /// reply. Bridge never retries or reroutes one on its own.
    SafetyBlock,
    /// The harness's own reviewer, hook or permission policy refused to go on.
    HarnessDenial,
    /// The plan, credits or budget behind the account are spent.
    UsageLimit,
    /// Requests came too close together; the plan itself has room.
    RateLimit,
    /// The provider or the model has no capacity right now, for everyone.
    Capacity,
    /// A sign-in or credential problem.
    Auth,
    /// The conversation no longer fits the model's context window.
    ContextFull,
    /// The reply hit the model's output limit.
    OutputLimit,
    /// The model does not exist, or this account cannot use it.
    ModelUnavailable,
    /// The provider's API failed on its side.
    ServerError,
    /// The network or the response stream broke.
    Connection,
    /// The turn was stopped before it finished.
    Aborted,
    /// Nothing recognised it.
    Unknown,
}

/// How a failure was recognised.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProviderFailureSource {
    /// A machine code the provider sent decided it.
    Typed,
    /// Only the provider's wording did.
    Text,
}

/// One classified provider failure.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderFailure {
    pub category: ProviderFailureCategory,
    /// A finer reading inside the category, snake_case and open-ended: `cyber`,
    /// `bio`, `misalignment`, `usage_policy`, `content_filter`,
    /// `too_many_denials`, `billing`. New readings can appear at any time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// The provider's own machine code, verbatim (`cyberPolicy`,
    /// `model_not_found`, `ContentFilterError`). For diagnostics, not display.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// The model vendor whose system decided, when known: `openai`,
    /// `anthropic`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vendor: Option<String>,
    /// Whether sending the same message again, unchanged, could succeed.
    pub retryable: bool,
    /// The provider's own explanation. Display only, never parsed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub explanation: Option<String>,
    /// The provider's own page for this failure, only on a known vendor host.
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
        // Every optional field may be absent on the wire.
        let bare: ProviderFailure = serde_json::from_value(
            json!({"category": "unknown", "retryable": true, "source": "text"}),
        )
        .unwrap();
        assert_eq!(bare.category, ProviderFailureCategory::Unknown);
        assert!(bare.reason.is_none() && bare.learn_more_url.is_none());
    }
}
