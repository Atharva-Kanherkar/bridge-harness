//! How a Claude turn failed, read from Claude's own typed codes.
//!
//! Claude ends a failed turn with a result frame, and the synthetic assistant
//! message it sends for an API failure carries an `error` code and, for a
//! refusal, `stop_details` (kept as `data.apiError`, see
//! `agent::normalize_claude_result`). The adapter owns that reading:
//! `provider_failure::classify` delegates its `"claude"` arm to [`read`], so
//! the `data.failure` stamped on the wire and the outcome the lifecycle's
//! resolve stage reports come from the same place.

use crate::{
    harness_lifecycle::{self, TerminalSignal, TurnOutcome},
    provider_failure::{self, failure},
    provider_limit::LimitKind,
};
use bridge_protocol::messages::{
    ProviderFailure, ProviderFailureCategory as Category, ProviderFailureSource as Source,
};
use chrono::{DateTime, Utc};
use serde_json::Value;

/// The result frame Claude ends a failed turn with, plus the API error its
/// synthetic assistant message carried (`data.apiError`, see
/// `agent::normalize_claude_result`).
pub(crate) fn read(text: &str, data: &Value) -> Option<ProviderFailure> {
    let api = data.get("apiError");
    let code = api.and_then(|api| api.get("error")).and_then(Value::as_str);
    let stop_reason = api
        .and_then(|api| api.get("stopReason"))
        .and_then(Value::as_str)
        .or_else(|| data.get("stop_reason").and_then(Value::as_str));
    let stop_details = api
        .and_then(|api| api.get("stopDetails"))
        .or_else(|| data.get("stop_details"))
        .filter(|details| details.is_object());
    let typed = |category: Category, reason: Option<&str>, code: Option<&str>| {
        let mut failure = failure(category, Source::Typed);
        failure.reason = reason.map(str::to_owned);
        failure.code = code.map(str::to_owned);
        failure.vendor = Some("anthropic".into());
        failure
    };
    if stop_reason == Some("refusal") {
        let category = stop_details
            .and_then(|details| details.get("category"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|category| !category.is_empty())
            .map(|category| category.to_ascii_lowercase().replace([' ', '-'], "_"));
        let mut failure = typed(Category::SafetyBlock, None, code.or(Some("refusal")));
        failure.reason = Some(category.unwrap_or_else(|| {
            // The wording still says which: the cyber safeguards and the
            // general usage policy read differently.
            let (text_category, text_reason, _) = provider_failure::text_reading(&provider_failure::fold(text));
            let inferred = (text_category == Category::SafetyBlock)
                .then_some(text_reason)
                .flatten();
            inferred.unwrap_or("usage_policy").to_owned()
        }));
        failure.explanation = stop_details
            .and_then(|details| details.get("explanation"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|explanation| !explanation.is_empty())
            .map(str::to_owned);
        return Some(failure);
    }
    let haystack = provider_failure::fold(text);
    match code {
        Some("rate_limit") => {
            let category = if provider_failure::says_spent(&haystack) { Category::UsageLimit } else { Category::RateLimit };
            return Some(typed(category, None, code));
        }
        Some("billing_error") => return Some(typed(Category::UsageLimit, Some("billing"), code)),
        Some(auth @ ("authentication_failed" | "oauth_org_not_allowed" | "account_on_hold" | "verification_required" | "cloud_credential_error")) => {
            return Some(typed(Category::Auth, Some(auth), code));
        }
        Some("overloaded") => return Some(typed(Category::Capacity, None, code)),
        Some("model_not_found") => return Some(typed(Category::ModelUnavailable, None, code)),
        Some("max_output_tokens") => return Some(typed(Category::OutputLimit, None, code)),
        _ => {}
    }
    match data.get("terminal_reason").and_then(Value::as_str) {
        Some("prompt_too_long") => return Some(typed(Category::ContextFull, None, Some("prompt_too_long"))),
        Some(reason @ ("aborted_streaming" | "aborted_tools")) => return Some(typed(Category::Aborted, None, Some(reason))),
        _ => {}
    }
    if data.get("subtype").and_then(Value::as_str) == Some("error_max_budget_usd") {
        return Some(typed(Category::UsageLimit, Some("budget"), Some("error_max_budget_usd")));
    }
    let mut failure = provider_failure::classify_text(text);
    if matches!(failure.category, Category::Unknown | Category::ServerError) && code == Some("server_error") {
        failure = typed(Category::ServerError, None, code);
    }
    failure.code = failure.code.or_else(|| code.map(str::to_owned));
    if code.is_some() || failure.category == Category::SafetyBlock {
        failure.vendor.get_or_insert_with(|| "anthropic".to_owned());
    }
    (code.is_some() || failure.category != Category::Unknown).then_some(failure)
}

/// The limit a Claude failure states by its code.
///
/// A `rate_limit` API error whose words say the account is spent is a usage
/// limit; `overloaded` is Claude busy for everyone. The default reading runs
/// first and reads the typed class before the wording, so this only speaks
/// when that reading found nothing. A
/// `billing_error` and a spent `max_budget_usd` are not limits a wait or a
/// switch cures, so they stay plain failures. The API error carries no reset
/// field: the reset is the one the banner states, as clock time
/// ("resets 6:20pm (Asia/Calcutta)") or as an epoch.
fn typed_limit(failure: &ProviderFailure) -> Option<LimitKind> {
    if failure.source != Source::Typed {
        return None;
    }
    match (failure.code.as_deref()?, failure.category) {
        ("rate_limit", Category::UsageLimit) => Some(LimitKind::Usage),
        ("overloaded", Category::Capacity) => Some(LimitKind::Capacity),
        _ => None,
    }
}

/// The resolve stage for Claude.
pub(crate) fn resolve_outcome_at(signal: &TerminalSignal<'_>, now: DateTime<Utc>) -> TurnOutcome {
    harness_lifecycle::resolve_with_typed_limit_at(signal, now, typed_limit)
}
