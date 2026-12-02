//! How a Codex turn failed, read from Codex's own typed codes.
//!
//! Codex puts a `codexErrorInfo` on the `TurnError` of an `error`
//! notification (`params.error`) and of a failed `turn/completed`
//! (`params.turn.error`). The adapter owns that reading:
//! `provider_failure::classify` delegates its `"codex"` arm to [`read`], so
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

/// The `TurnError` on an `error` notification (`params.error`) or a failed
/// `turn/completed` (`params.turn.error`).
pub(crate) fn read(text: &str, data: &Value) -> Option<ProviderFailure> {
    let error = data
        .get("error")
        .filter(|error| error.is_object())
        .or_else(|| data.pointer("/turn/error").filter(|error| error.is_object()))?;
    let info = error.get("codexErrorInfo")?;
    let (code, status) = match info {
        Value::String(code) => (code.clone(), None),
        Value::Object(object) => {
            let (code, detail) = object.iter().next()?;
            (code.clone(), detail.get("httpStatusCode").and_then(Value::as_u64))
        }
        _ => return None,
    };
    let typed = |category: Category, reason: Option<&str>| {
        let mut failure = failure(category, Source::Typed);
        failure.reason = reason.map(str::to_owned);
        failure.code = Some(code.clone());
        failure
    };
    let mut result = match code.as_str() {
        "cyberPolicy" => typed(Category::SafetyBlock, Some("cyber")),
        "bioPolicy" => typed(Category::SafetyBlock, Some("bio")),
        "misalignmentPolicyViolation" => {
            let mut failure = typed(Category::SafetyBlock, Some("misalignment"));
            failure.explanation = error
                .pointer("/misalignment/detailedExplanation")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|explanation| !explanation.is_empty())
                .map(str::to_owned);
            failure
        }
        "tooManyDenials" => typed(Category::HarnessDenial, Some("too_many_denials")),
        "inferenceHookDenied" => typed(Category::HarnessDenial, Some("inference_hook")),
        "usageLimitExceeded" => typed(Category::UsageLimit, None),
        "sessionBudgetExceeded" => typed(Category::UsageLimit, Some("session_budget")),
        "rateLimitExceeded" => typed(Category::RateLimit, None),
        "serverOverloaded" => typed(Category::Capacity, None),
        "flexUnavailable" => typed(Category::Capacity, Some("flex")),
        "policyCapacityUnavailable" => typed(Category::Capacity, Some("policy_capacity")),
        "contextWindowExceeded" => typed(Category::ContextFull, None),
        "modelNotFound" => typed(Category::ModelUnavailable, None),
        "unauthorized" => typed(Category::Auth, None),
        "internalServerError" => typed(Category::ServerError, None),
        "httpConnectionFailed" | "responseStreamConnectionFailed" | "responseStreamDisconnected" | "responseTooManyFailedAttempts" => {
            match status {
                Some(401 | 403) => typed(Category::Auth, None),
                Some(429) => {
                    let spent = provider_failure::says_spent(&provider_failure::fold(text));
                    typed(if spent { Category::UsageLimit } else { Category::RateLimit }, None)
                }
                Some(503 | 529) => typed(Category::Capacity, None),
                Some(500..=599) => typed(Category::ServerError, None),
                Some(400..=499) => {
                    let worded = provider_failure::classify_text(text);
                    if worded.category != Category::Unknown {
                        ProviderFailure { code: Some(code.clone()), ..worded }
                    } else {
                        typed(Category::Connection, None)
                    }
                }
                _ => typed(Category::Connection, None),
            }
        }
        // `other`, `badRequest`, `sandboxError` and codes newer than this
        // build: the code does not decide, so the wording does.
        _ => {
            let mut failure = provider_failure::classify_text(text);
            failure.code = Some(code.clone());
            failure
        }
    };
    if result.source == Source::Typed || result.category == Category::SafetyBlock {
        result.vendor.get_or_insert_with(|| "openai".to_owned());
    }
    Some(result)
}

/// The limit a Codex failure states by its code alone.
///
/// `usageLimitExceeded` is the account out of quota; `serverOverloaded` is
/// Codex busy for everyone. The default reading, which runs first, already
/// reads both from the typed class, and reads every other code (a
/// throttling `rateLimitExceeded`, a `sessionBudgetExceeded`) by its class
/// and then the wording; this only speaks when that reading found nothing.
/// Codex's `TurnError` carries no reset field, so the reset is always the one
/// its message states.
fn typed_limit(failure: &ProviderFailure) -> Option<LimitKind> {
    if failure.source != Source::Typed {
        return None;
    }
    match failure.code.as_deref()? {
        "usageLimitExceeded" => Some(LimitKind::Usage),
        "serverOverloaded" => Some(LimitKind::Capacity),
        _ => None,
    }
}

/// The resolve stage for Codex.
pub(crate) fn resolve_outcome_at(signal: &TerminalSignal<'_>, now: DateTime<Utc>) -> TurnOutcome {
    harness_lifecycle::resolve_with_typed_limit_at(signal, now, typed_limit)
}
