//! What kind of failure ended a provider turn, from the provider's own codes.
//!
//! Every provider already says what went wrong in a machine-readable way:
//! Codex sends `codexErrorInfo` (`cyberPolicy`, `usageLimitExceeded`, ...),
//! Claude puts an `error` code and a refusal's `stop_details` on the message it
//! synthesizes for an API failure, and OpenCode names its errors
//! (`ContentFilterError`, `ContextOverflowError`, ...). Bridge used to keep
//! only the prose and let the client guess from it with a regex that knew five
//! kinds, so a provider's safety block, a spent session and a model at
//! capacity all drew as "Something went wrong".
//!
//! This module reads the typed code first and the wording second, and the
//! result rides on every `error` event as `data.failure`. It only describes;
//! it never decides to retry, reroute or wait. A safety block in particular is
//! the provider's decision, and Bridge never routes around it.

use bridge_protocol::messages::{
    ProviderFailure, ProviderFailureCategory as Category, ProviderFailureSource as Source,
};
use regex::Regex;
use serde_json::{json, Value};
use std::sync::OnceLock;

use crate::agent::NormalizedEvent;

/// Stamp `data.failure` on every `error` event. An event that already carries
/// one keeps it: whoever built it knew more than the wording does.
pub fn stamp(adapter: &str, events: &mut [NormalizedEvent]) {
    for event in events.iter_mut().filter(|event| event.kind == "error") {
        if event.data.get("failure").is_some() {
            continue;
        }
        let failure = classify(adapter, event.text.as_deref(), &event.data);
        let Ok(failure) = serde_json::to_value(failure) else { continue };
        if !event.data.is_object() {
            let original = std::mem::take(&mut event.data);
            event.data = if original.is_null() { json!({}) } else { json!({"value": original}) };
        }
        event.data["failure"] = failure;
    }
}

/// Classify one error event from its adapter, text and provider data.
pub fn classify(adapter: &str, text: Option<&str>, data: &Value) -> ProviderFailure {
    let text = text.unwrap_or_default();
    let typed = match adapter {
        "codex" => codex(text, data),
        "claude" => claude(text, data),
        "opencode" => opencode(text, data),
        _ => None,
    };
    let mut failure = typed.unwrap_or_else(|| classify_text(text));
    finish(&mut failure, text);
    failure
}

/// Classify from the provider's wording alone.
pub fn classify_text(text: &str) -> ProviderFailure {
    let haystack = fold(text);
    let (category, reason, vendor) = text_reading(&haystack);
    let mut failure = failure(category, Source::Text);
    failure.reason = reason.map(str::to_owned);
    failure.vendor = vendor.map(str::to_owned);
    failure
}

fn failure(category: Category, source: Source) -> ProviderFailure {
    ProviderFailure {
        category,
        reason: None,
        code: None,
        vendor: None,
        retryable: default_retryable(category),
        explanation: None,
        learn_more_url: None,
        source,
    }
}

/// Whether the same message, sent again unchanged, could succeed.
fn default_retryable(category: Category) -> bool {
    matches!(
        category,
        Category::RateLimit
            | Category::Capacity
            | Category::ServerError
            | Category::Connection
            | Category::Aborted
            | Category::Unknown
    )
}

/// The provider's own link, only for a safety block, only on a vendor host.
/// The text is the provider's, but it can relay anything upstream sent; a link
/// the client renders as "Learn more" must not point somewhere arbitrary.
fn finish(failure: &mut ProviderFailure, text: &str) {
    if failure.category != Category::SafetyBlock {
        failure.learn_more_url = None;
        return;
    }
    failure.learn_more_url = failure
        .learn_more_url
        .as_deref()
        .and_then(vendor_url)
        .or_else(|| first_vendor_url(text))
        .or_else(|| failure.explanation.as_deref().and_then(first_vendor_url));
}

const VENDOR_HOSTS: &[&str] = &["chatgpt.com", "openai.com", "anthropic.com", "claude.com", "opencode.ai"];

fn vendor_url(candidate: &str) -> Option<String> {
    let trimmed = candidate.trim().trim_end_matches(['.', ',', ';', ':', '!', '?']);
    let parsed = reqwest::Url::parse(trimmed).ok()?;
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    let allowed = VENDOR_HOSTS
        .iter()
        .any(|vendor| host == *vendor || host.ends_with(&format!(".{vendor}")));
    allowed.then(|| parsed.to_string())
}

fn first_vendor_url(text: &str) -> Option<String> {
    static PATTERN: OnceLock<Option<Regex>> = OnceLock::new();
    let pattern = PATTERN.get_or_init(|| Regex::new(r"https://[^\s<>()\[\]`'\x22]+").ok()).as_ref()?;
    pattern.find_iter(text).find_map(|found| vendor_url(found.as_str()))
}

/// Lowercase with curly apostrophes folded, so one pattern covers "You’ve".
fn fold(text: &str) -> String {
    text.to_lowercase().replace('\u{2019}', "'")
}

fn whole_word(haystack: &str, token: &str) -> bool {
    haystack.match_indices(token).any(|(at, _)| {
        let before = haystack[..at].chars().next_back();
        let after = haystack[at + token.len()..].chars().next();
        !before.is_some_and(|c| c.is_ascii_alphanumeric()) && !after.is_some_and(|c| c.is_ascii_alphanumeric())
    })
}

fn hit_your_limit(haystack: &str) -> bool {
    static PATTERN: OnceLock<Option<Regex>> = OnceLock::new();
    PATTERN
        .get_or_init(|| Regex::new(r"hit your [a-z0-9 -]{0,24}limit").ok())
        .as_ref()
        .is_some_and(|pattern| pattern.is_match(haystack))
}

fn any(haystack: &str, needles: &[&str]) -> bool {
    needles.iter().any(|needle| haystack.contains(needle))
}

const SPENT_PHRASES: &[&str] = &[
    "usage limit",
    "usage_limit",
    "usage-limit",
    "insufficient account funds",
    "insufficient balance",
    "insufficient_quota",
    "insufficient quota",
    "credit balance is too low",
    "out of usage",
    "out of credit",
    "out of credits",
    "out of tokens",
    "monthly limit",
    "weekly limit",
    "daily limit",
    "plan limit",
    "spend limit",
    "usage cap",
    "no remaining",
    "no credits",
];

const RATE_LIMIT_PHRASES: &[&str] = &[
    "rate limit",
    "rate-limit",
    "rate_limit",
    "too many requests",
    "retry-after",
    "retry_after",
    "retry after",
    "requests per minute",
    "requests per second",
    "requests per hour",
];

const CONTEXT_PHRASES: &[&str] = &[
    "prompt is too long",
    "context window",
    "context length",
    "context_length_exceeded",
    "maximum context length",
    "input is too long",
];

const OUTPUT_PHRASES: &[&str] = &[
    "max_output_tokens",
    "max output tokens",
    "output token limit",
    "output length",
];

const MODEL_PHRASES: &[&str] = &[
    "issue with the selected model",
    "does not support this model",
    "is not supported when using",
    "model not found",
    "model_not_found",
    "may not exist or you may not have access",
];

const AUTH_PHRASES: &[&str] = &[
    "not logged in",
    "not signed in",
    "please run /login",
    "please log in",
    "please sign in",
    "please login",
    "please signin",
    "logged out",
    "failed to authenticate",
    "authentication failed",
    "re-authenticate",
    "reauthenticate",
    "oauth session expired",
    "access token could not be refreshed",
    "token has been revoked",
    "expired token",
    "expired credentials",
    "invalid api key",
    "invalid x-api-key",
    "api key",
    "api_key",
    "api-key",
    "sign in again",
    "unauthorized",
    "forbidden",
    "authentication_error",
];

const CONNECTION_PHRASES: &[&str] = &[
    "can't reach the api server",
    "stream disconnected",
    "unable to connect",
    "error sending request",
    "enotfound",
    "econnreset",
    "econnrefused",
    "etimedout",
    "timed out",
    "socket hang up",
    "connection reset",
    "connection refused",
    "connection closed",
    "network error",
    "fetch failed",
    "failed to fetch",
    "unreachable",
    "offline",
    "reconnecting",
    "no response from api",
];

/// Whether the wording says the account is spent, as opposed to throttled.
fn says_spent(haystack: &str) -> bool {
    hit_your_limit(haystack)
        || any(haystack, SPENT_PHRASES)
        || haystack.split(|c: char| !c.is_ascii_alphanumeric()).any(|word| word == "quota")
}

/// The reading from wording: category, reason, vendor. Ordered so the most
/// specific statement wins: a safety block that also says "try again" is
/// still a safety block.
fn text_reading(haystack: &str) -> (Category, Option<&'static str>, Option<&'static str>) {
    if haystack.contains("flagged for possible cybersecurity risk") {
        return (Category::SafetyBlock, Some("cyber"), Some("openai"));
    }
    if haystack.contains("safeguards flagged this message") {
        return (Category::SafetyBlock, Some("cyber"), Some("anthropic"));
    }
    if (haystack.contains("can't help with this") && (haystack.contains("anthropic.com/legal/aup") || haystack.contains("usage policy")))
        || any(haystack, &["violate our usage policy", "violates our usage policy", "violation of our usage policy"])
    {
        let vendor = any(haystack, &["anthropic", "claude"]).then_some("anthropic");
        return (Category::SafetyBlock, Some("usage_policy"), vendor);
    }
    if any(haystack, &["content_filter", "content filter", "content management policy"]) {
        return (Category::SafetyBlock, Some("content_filter"), None);
    }
    if says_spent(haystack) {
        return (Category::UsageLimit, None, None);
    }
    if any(haystack, &["at capacity", "overloaded"]) {
        return (Category::Capacity, None, None);
    }
    if any(haystack, RATE_LIMIT_PHRASES) || whole_word(haystack, "429") {
        return (Category::RateLimit, None, None);
    }
    if any(haystack, CONTEXT_PHRASES) {
        return (Category::ContextFull, None, None);
    }
    if any(haystack, OUTPUT_PHRASES) {
        return (Category::OutputLimit, None, None);
    }
    if haystack.contains("requires explicit opt in") {
        return (Category::ModelUnavailable, Some("opt_in_required"), None);
    }
    if any(haystack, MODEL_PHRASES) {
        return (Category::ModelUnavailable, None, None);
    }
    if any(haystack, AUTH_PHRASES) || whole_word(haystack, "401") || whole_word(haystack, "403") {
        return (Category::Auth, None, None);
    }
    if any(haystack, CONNECTION_PHRASES) || whole_word(haystack, "dns") {
        return (Category::Connection, None, None);
    }
    if any(haystack, &["internal server error", "server error"])
        || ["500", "502", "504"].iter().any(|code| whole_word(haystack, code))
    {
        return (Category::ServerError, None, None);
    }
    if whole_word(haystack, "503") {
        return (Category::Capacity, None, None);
    }
    let trimmed = haystack.trim().trim_end_matches('.');
    if matches!(trimmed, "aborted" | "request was aborted" | "api error: request was aborted" | "the operation was aborted") {
        return (Category::Aborted, None, None);
    }
    (Category::Unknown, None, None)
}

// --- Codex ------------------------------------------------------------------

/// The `TurnError` on an `error` notification (`params.error`) or a failed
/// `turn/completed` (`params.turn.error`).
fn codex(text: &str, data: &Value) -> Option<ProviderFailure> {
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
                    let spent = says_spent(&fold(text));
                    typed(if spent { Category::UsageLimit } else { Category::RateLimit }, None)
                }
                Some(503 | 529) => typed(Category::Capacity, None),
                Some(500..=599) => typed(Category::ServerError, None),
                Some(400..=499) => {
                    let worded = classify_text(text);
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
            let mut failure = classify_text(text);
            failure.code = Some(code.clone());
            failure
        }
    };
    if result.source == Source::Typed || result.category == Category::SafetyBlock {
        result.vendor.get_or_insert_with(|| "openai".to_owned());
    }
    Some(result)
}

// --- Claude -----------------------------------------------------------------

/// The result frame Claude ends a failed turn with, plus the API error its
/// synthetic assistant message carried (`data.apiError`, see
/// `agent::normalize_claude_result`).
fn claude(text: &str, data: &Value) -> Option<ProviderFailure> {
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
            let (text_category, text_reason, _) = text_reading(&fold(text));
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
    let haystack = fold(text);
    match code {
        Some("rate_limit") => {
            let category = if says_spent(&haystack) { Category::UsageLimit } else { Category::RateLimit };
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
    let mut failure = classify_text(text);
    if matches!(failure.category, Category::Unknown | Category::ServerError) && code == Some("server_error") {
        failure = typed(Category::ServerError, None, code);
    }
    failure.code = failure.code.or_else(|| code.map(str::to_owned));
    if code.is_some() || failure.category == Category::SafetyBlock {
        failure.vendor.get_or_insert_with(|| "anthropic".to_owned());
    }
    (code.is_some() || failure.category != Category::Unknown).then_some(failure)
}

// --- OpenCode ---------------------------------------------------------------

/// `session.error` properties: `{error: {name, data: {message, statusCode}}}`.
fn opencode(text: &str, data: &Value) -> Option<ProviderFailure> {
    let error = data.get("error")?;
    let name = error.get("name").and_then(Value::as_str)?;
    let typed = |category: Category, reason: Option<&str>| {
        let mut failure = failure(category, Source::Typed);
        failure.reason = reason.map(str::to_owned);
        failure.code = Some(name.to_owned());
        failure
    };
    let failure = match name {
        "ContentFilterError" => typed(Category::SafetyBlock, Some("content_filter")),
        "ContextOverflowError" => typed(Category::ContextFull, None),
        "MessageOutputLengthError" => typed(Category::OutputLimit, None),
        "ProviderAuthError" => typed(Category::Auth, None),
        "MessageAbortedError" => typed(Category::Aborted, None),
        "provider.quota" => typed(Category::UsageLimit, None),
        "APIError" => {
            let worded = classify_text(text);
            if worded.category != Category::Unknown {
                ProviderFailure { code: Some(name.to_owned()), ..worded }
            } else {
                let status = error.pointer("/data/statusCode").and_then(Value::as_u64);
                match status {
                    Some(401 | 403) => typed(Category::Auth, None),
                    Some(429) => typed(Category::RateLimit, None),
                    Some(503 | 529) => typed(Category::Capacity, None),
                    Some(500..=599) => typed(Category::ServerError, None),
                    _ => ProviderFailure { code: Some(name.to_owned()), ..worded },
                }
            }
        }
        _ => ProviderFailure { code: Some(name.to_owned()), ..classify_text(text) },
    };
    Some(failure)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn codex_error(info: Value, message: &str) -> Value {
        json!({"error": {"message": message, "codexErrorInfo": info, "additionalDetails": null, "misalignment": null}, "willRetry": false, "threadId": "t", "turnId": "u"})
    }

    fn codex_case(info: Value, message: &str) -> ProviderFailure {
        classify("codex", Some(message), &codex_error(info, message))
    }

    const OPENAI_CYBER: &str = "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. To get authorized for security work, join the Trusted Access for Cyber program: https://chatgpt.com/cyber";
    const CLAUDE_CYBER: &str = "API Error: Sonnet 5's safeguards flagged this message. Our intentionally broad safeguards allow us to deliver more capabilities faster, but can sometimes flag legitimate cybersecurity work. Apply to the Cyber Verification Program to reduce these interruptions. Learn more: https://support.claude.com/en/articles/14604842-real-time-cyber-safeguards-on-claude\n\nDetails: `[cyber]`\n\nRequest ID: req_test";

    #[test]
    fn codex_codes_map_to_categories() {
        let cases: &[(&str, Category, Option<&str>, bool)] = &[
            ("cyberPolicy", Category::SafetyBlock, Some("cyber"), false),
            ("bioPolicy", Category::SafetyBlock, Some("bio"), false),
            ("misalignmentPolicyViolation", Category::SafetyBlock, Some("misalignment"), false),
            ("tooManyDenials", Category::HarnessDenial, Some("too_many_denials"), false),
            ("inferenceHookDenied", Category::HarnessDenial, Some("inference_hook"), false),
            ("usageLimitExceeded", Category::UsageLimit, None, false),
            ("sessionBudgetExceeded", Category::UsageLimit, Some("session_budget"), false),
            ("rateLimitExceeded", Category::RateLimit, None, true),
            ("serverOverloaded", Category::Capacity, None, true),
            ("flexUnavailable", Category::Capacity, Some("flex"), true),
            ("policyCapacityUnavailable", Category::Capacity, Some("policy_capacity"), true),
            ("contextWindowExceeded", Category::ContextFull, None, false),
            ("modelNotFound", Category::ModelUnavailable, None, false),
            ("unauthorized", Category::Auth, None, false),
            ("internalServerError", Category::ServerError, None, true),
        ];
        for (code, category, reason, retryable) in cases {
            let failure = codex_case(json!(code), "provider text");
            assert_eq!(failure.category, *category, "{code}");
            assert_eq!(failure.reason.as_deref(), *reason, "{code}");
            assert_eq!(failure.retryable, *retryable, "{code}");
            assert_eq!(failure.code.as_deref(), Some(*code));
            assert_eq!(failure.source, Source::Typed, "{code}");
            assert_eq!(failure.vendor.as_deref(), Some("openai"), "{code}");
        }
        // The recorded block keeps the provider's own link.
        let recorded = codex_case(json!("cyberPolicy"), OPENAI_CYBER);
        assert_eq!(recorded.learn_more_url.as_deref(), Some("https://chatgpt.com/cyber"));
        // `other` and `badRequest` do not decide; the wording does.
        let other = codex_case(json!("other"), "{\"type\":\"error\",\"status\":400,\"error\":{\"type\":\"invalid_request_error\",\"message\":\"The 'gpt-5.3-codex' model is not supported when using Codex with a ChatGPT account.\"}}");
        assert_eq!(other.category, Category::ModelUnavailable);
        assert_eq!(other.source, Source::Text);
        assert_eq!(other.code.as_deref(), Some("other"));
        let unauthorized = codex_case(json!("other"), "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses");
        assert_eq!(unauthorized.category, Category::Auth);
        // The failed `turn/completed` sibling carries the same error under `turn`.
        let completed = classify("codex", Some(OPENAI_CYBER), &json!({"turn": {"status": "failed", "error": {"message": OPENAI_CYBER, "codexErrorInfo": "cyberPolicy"}}}));
        assert_eq!(completed.category, Category::SafetyBlock);
    }

    #[test]
    fn codex_http_status_decides_stream_failures() {
        let stream = |status: Value, text: &str| codex_case(json!({"responseStreamDisconnected": {"httpStatusCode": status}}), text);
        assert_eq!(stream(Value::Null, "stream disconnected before completion").category, Category::Connection);
        assert_eq!(stream(json!(401), "unexpected status 401").category, Category::Auth);
        assert_eq!(stream(json!(403), "forbidden").category, Category::Auth);
        assert_eq!(stream(json!(503), "service unavailable").category, Category::Capacity);
        assert_eq!(stream(json!(529), "overloaded").category, Category::Capacity);
        assert_eq!(stream(json!(502), "bad gateway").category, Category::ServerError);
        assert_eq!(stream(json!(400), OPENAI_CYBER).category, Category::SafetyBlock);
        let attempts = |text: &str| codex_case(json!({"responseTooManyFailedAttempts": {"httpStatusCode": 429}}), text);
        assert_eq!(attempts("exceeded retry limit, last status: 429 Too Many Requests").category, Category::RateLimit);
        assert_eq!(attempts("You've hit your usage limit. Try again at 5:01 AM.").category, Category::UsageLimit);
        assert_eq!(stream(Value::Null, "x").code.as_deref(), Some("responseStreamDisconnected"));
    }

    #[test]
    fn codex_misalignment_keeps_the_explanation() {
        let data = json!({"error": {"message": "Blocked.", "codexErrorInfo": "misalignmentPolicyViolation",
            "misalignment": {"detailedExplanation": "  The request asked for credentials outside the task.  ", "errorType": "scope", "steer": {"message": "Continue within scope."}}}});
        let failure = classify("codex", Some("Blocked."), &data);
        assert_eq!(failure.category, Category::SafetyBlock);
        assert_eq!(failure.reason.as_deref(), Some("misalignment"));
        assert_eq!(failure.explanation.as_deref(), Some("The request asked for credentials outside the task."));
        assert!(!failure.retryable);
    }

    #[test]
    fn claude_refusal_with_category_is_a_safety_block() {
        // The recorded refusal: the result frame plus the API error its
        // synthetic assistant message carried.
        let data = json!({
            "type": "result", "subtype": "success", "is_error": true, "stop_reason": "refusal", "terminal_reason": "api_error",
            "apiError": {"error": "invalid_request", "stopReason": "refusal", "stopDetails": {"type": "refusal", "category": "cyber",
                "explanation": "This request triggered cyber-related safeguards. To learn about the Cyber Verification Program and apply for access, visit our help center: https://support.claude.com/en/articles/14604842-real-time-cyber-safeguards-on-claude."}}
        });
        let failure = classify("claude", Some(CLAUDE_CYBER), &data);
        assert_eq!(failure.category, Category::SafetyBlock);
        assert_eq!(failure.reason.as_deref(), Some("cyber"));
        assert_eq!(failure.vendor.as_deref(), Some("anthropic"));
        assert_eq!(failure.code.as_deref(), Some("invalid_request"));
        assert_eq!(failure.source, Source::Typed);
        assert!(!failure.retryable);
        assert!(failure.explanation.as_deref().unwrap().starts_with("This request triggered cyber-related safeguards"));
        assert_eq!(
            failure.learn_more_url.as_deref(),
            Some("https://support.claude.com/en/articles/14604842-real-time-cyber-safeguards-on-claude")
        );
        // A legacy result frame with only `stop_reason` still reads as a block.
        let legacy = classify("claude", Some(CLAUDE_CYBER), &json!({"stop_reason": "refusal", "terminal_reason": "api_error"}));
        assert_eq!((legacy.category, legacy.reason.as_deref()), (Category::SafetyBlock, Some("cyber")));
        // A refusal with no category and no telling wording is the usage policy.
        let plain = classify("claude", Some("API Error: Claude can't help with this. Start a new session to continue.\nLearn more: https://www.anthropic.com/legal/aup"),
            &json!({"apiError": {"error": "invalid_request", "stopReason": "refusal", "stopDetails": null}}));
        assert_eq!(plain.reason.as_deref(), Some("usage_policy"));
        assert_eq!(plain.learn_more_url.as_deref(), Some("https://www.anthropic.com/legal/aup"));
        // A non-safety wording inside an uncategorized refusal must not leak its reason.
        let unrelated = classify("claude", Some("This feature requires explicit opt in."),
            &json!({"apiError": {"error": "invalid_request", "stopReason": "refusal", "stopDetails": null}}));
        assert_eq!((unrelated.category, unrelated.reason.as_deref()), (Category::SafetyBlock, Some("usage_policy")));
    }

    #[test]
    fn claude_codes_map_to_categories() {
        let api = |code: &str| json!({"apiError": {"error": code}});
        let cases: &[(&str, &str, Category, Option<&str>)] = &[
            ("model_not_found", "There's an issue with the selected model (x).", Category::ModelUnavailable, None),
            ("authentication_failed", "Failed to authenticate: OAuth session expired and could not be refreshed", Category::Auth, Some("authentication_failed")),
            ("oauth_org_not_allowed", "x", Category::Auth, Some("oauth_org_not_allowed")),
            ("account_on_hold", "x", Category::Auth, Some("account_on_hold")),
            ("verification_required", "x", Category::Auth, Some("verification_required")),
            ("cloud_credential_error", "x", Category::Auth, Some("cloud_credential_error")),
            ("billing_error", "Credit balance is too low", Category::UsageLimit, Some("billing")),
            ("overloaded", "x", Category::Capacity, None),
            ("max_output_tokens", "x", Category::OutputLimit, None),
        ];
        for (code, text, category, reason) in cases {
            let failure = classify("claude", Some(text), &api(code));
            assert_eq!(failure.category, *category, "{code}");
            assert_eq!(failure.reason.as_deref(), *reason, "{code}");
            assert_eq!(failure.code.as_deref(), Some(*code));
            assert_eq!(failure.vendor.as_deref(), Some("anthropic"));
        }
        let server = classify("claude", Some("API Error: 500 something broke"), &api("server_error"));
        assert_eq!((server.category, server.source), (Category::ServerError, Source::Typed));
        let capacity = classify("claude", Some("API Error: The API is at capacity. This is usually temporary."), &api("server_error"));
        assert_eq!(capacity.category, Category::Capacity);
        let unreachable = classify("claude", Some("API Error: Can't reach the API server, check your internet or DNS (ENOTFOUND)"), &api("unknown"));
        assert_eq!(unreachable.category, Category::Connection);
        let too_long = classify("claude", Some("Prompt is too long"), &json!({"terminal_reason": "prompt_too_long"}));
        assert_eq!(too_long.category, Category::ContextFull);
        let aborted = classify("claude", Some("Claude turn ended with error_during_execution"), &json!({"subtype": "error_during_execution", "terminal_reason": "aborted_streaming"}));
        assert_eq!(aborted.category, Category::Aborted);
        let budget = classify("claude", Some("x"), &json!({"subtype": "error_max_budget_usd"}));
        assert_eq!((budget.category, budget.reason.as_deref()), (Category::UsageLimit, Some("budget")));
    }

    #[test]
    fn claude_rate_limit_splits_usage_from_throttle() {
        let api = json!({"apiError": {"error": "rate_limit"}});
        for spent in [
            "You've hit your session limit · resets 6:20pm (Asia/Calcutta)",
            "You’ve hit your 5-hour limit · resets 7:50pm (Asia/Tokyo)",
            "You've hit your weekly limit · resets 3:30am (Asia/Calcutta)",
        ] {
            assert_eq!(classify("claude", Some(spent), &api).category, Category::UsageLimit, "{spent}");
        }
        let throttle = classify("claude", Some("API Error: Request rejected (429) · too many requests"), &api);
        assert_eq!(throttle.category, Category::RateLimit);
        assert!(throttle.retryable);
    }

    #[test]
    fn opencode_names_map_to_categories() {
        let named = |name: &str, message: &str, status: Option<u64>| {
            let data = json!({"sessionID": "ses", "error": {"name": name, "data": {"message": message, "statusCode": status}}});
            classify("opencode", Some(message), &data)
        };
        assert_eq!((named("ContentFilterError", "blocked", None).category, named("ContentFilterError", "blocked", None).reason.as_deref()), (Category::SafetyBlock, Some("content_filter")));
        assert_eq!(named("ContextOverflowError", "too long", None).category, Category::ContextFull);
        assert_eq!(named("MessageOutputLengthError", "x", None).category, Category::OutputLimit);
        assert_eq!(named("ProviderAuthError", "x", None).category, Category::Auth);
        assert_eq!(named("MessageAbortedError", "Aborted", None).category, Category::Aborted);
        assert_eq!(named("provider.quota", "Go usage limit exceeded", None).category, Category::UsageLimit);
        let cyber = named("APIError", OPENAI_CYBER, Some(400));
        assert_eq!((cyber.category, cyber.reason.as_deref(), cyber.vendor.as_deref()), (Category::SafetyBlock, Some("cyber"), Some("openai")));
        assert_eq!(cyber.code.as_deref(), Some("APIError"));
        assert_eq!(cyber.learn_more_url.as_deref(), Some("https://chatgpt.com/cyber"));
        let opt_in = named("APIError", "This model collects data used to improve its quality and requires explicit opt in: https://opencode.ai/workspace/wrk_x/go", Some(400));
        assert_eq!((opt_in.category, opt_in.reason.as_deref()), (Category::ModelUnavailable, Some("opt_in_required")));
        assert_eq!(named("APIError", "Cannot connect to API: Unable to connect. Is the computer able to access the url?", None).category, Category::Connection);
        assert_eq!(named("APIError", "boom", Some(401)).category, Category::Auth);
        assert_eq!(named("APIError", "boom", Some(529)).category, Category::Capacity);
        assert_eq!(named("UnknownError", "effect/sql/SqlError: Failed to execute statement", None).category, Category::Unknown);
    }

    #[test]
    fn text_fallback_reads_recorded_wordings() {
        let cases: &[(&str, Category, Option<&str>, Option<&str>)] = &[
            (OPENAI_CYBER, Category::SafetyBlock, Some("cyber"), Some("openai")),
            (CLAUDE_CYBER, Category::SafetyBlock, Some("cyber"), Some("anthropic")),
            ("Claude Code is unable to respond to this request, which appears to violate our Usage Policy (https://www.anthropic.com/legal/aup).", Category::SafetyBlock, Some("usage_policy"), Some("anthropic")),
            ("You've hit your session limit · resets 6:20pm (Asia/Calcutta)", Category::UsageLimit, None, None),
            ("You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at 5:01 AM.", Category::UsageLimit, None, None),
            ("Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go", Category::UsageLimit, None, None),
            ("Upstream request failed: Insufficient account funds", Category::UsageLimit, None, None),
            ("Insufficient balance. Top up at https://opencode.ai/console/wrk_x/billing?credits=1.", Category::UsageLimit, None, None),
            ("Go usage limit exceeded", Category::UsageLimit, None, None),
            ("Selected model is at capacity. Please try a different model.", Category::Capacity, None, None),
            ("Prompt is too long", Category::ContextFull, None, None),
            ("There's an issue with the selected model (fable-5-1). It may not exist or you may not have access to it.", Category::ModelUnavailable, None, None),
            ("API Error: 400 Claude Code 2.1.209 does not support this model; version 2.1.261 or later is required.", Category::ModelUnavailable, None, None),
            ("Not logged in · Please run /login", Category::Auth, None, None),
            ("Failed to authenticate: OAuth session expired and could not be refreshed", Category::Auth, None, None),
            ("Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.", Category::Auth, None, None),
            ("API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)", Category::Connection, None, None),
            ("stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)", Category::Connection, None, None),
            ("Reconnecting... 2/5", Category::Connection, None, None),
            ("Aborted", Category::Aborted, None, None),
            ("403 Forbidden", Category::Auth, None, None),
            ("Please log in to continue", Category::Auth, None, None),
            ("Authentication failed", Category::Auth, None, None),
            ("connection refused", Category::Connection, None, None),
            ("failed to fetch", Category::Connection, None, None),
            ("Request timed out", Category::Connection, None, None),
            ("You are out of usage on this plan", Category::UsageLimit, None, None),
            ("Weekly limit reached", Category::UsageLimit, None, None),
            ("Exceeded requests per minute", Category::RateLimit, None, None),
            ("effect/sql/SqlError: Failed to execute statement", Category::Unknown, None, None),
        ];
        for (text, category, reason, vendor) in cases {
            let failure = classify_text(text);
            assert_eq!(failure.category, *category, "{text}");
            assert_eq!(failure.reason.as_deref(), *reason, "{text}");
            assert_eq!(failure.vendor.as_deref(), *vendor, "{text}");
            assert_eq!(failure.source, Source::Text);
        }
        // An unrecognised failure stays retryable: declining a retry that
        // could have worked costs the reader more than offering one.
        assert!(classify_text("something odd").retryable);
        // A 429 inside a request id is not a rate limit.
        assert_eq!(classify_text("failed, request id req_4290abc").category, Category::Unknown);
    }

    #[test]
    fn learn_more_url_is_allowlisted() {
        let block = |text: &str| classify("cursor", Some(text), &json!({}));
        assert_eq!(block(OPENAI_CYBER).learn_more_url.as_deref(), Some("https://chatgpt.com/cyber"));
        assert_eq!(block("This content was flagged for possible cybersecurity risk. See https://evil.example/cyber.").learn_more_url, None);
        assert_eq!(block("This content was flagged for possible cybersecurity risk. See https://chatgpt.com.evil.example/x").learn_more_url, None);
        assert_eq!(block(r"This content was flagged for possible cybersecurity risk. See https://evil.example\.chatgpt.com/x").learn_more_url, None);
        assert_eq!(block("This content was flagged for possible cybersecurity risk. See https://user:pass@sub.chatgpt.com/x").learn_more_url, None);
        assert_eq!(block("This content was flagged for possible cybersecurity risk. See https://evil.example@.chatgpt.com/x").learn_more_url, None);
        // A non-vendor link earlier in the text does not hide the vendor's own page.
        assert_eq!(
            block("content filter blocked this; see https://evil.example/a then https://openai.com/policies.").learn_more_url.as_deref(),
            Some("https://openai.com/policies")
        );
        // Only a safety block carries a link: a usage limit's upgrade page is
        // not a "learn more" about the block.
        assert_eq!(block("You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro)").learn_more_url, None);
        // Trailing punctuation is not part of the link.
        assert_eq!(block("content filter blocked this; see https://openai.com/policies.").learn_more_url.as_deref(), Some("https://openai.com/policies"));
    }

    #[test]
    fn stamp_keeps_an_existing_failure() {
        let mut kept = NormalizedEvent::new("error");
        kept.text = Some(OPENAI_CYBER.into());
        kept.data = json!({"failure": {"category": "auth", "retryable": false, "source": "typed"}});
        let mut stamped = NormalizedEvent::new("error");
        stamped.text = Some(OPENAI_CYBER.into());
        stamped.data = codex_error(json!("cyberPolicy"), OPENAI_CYBER);
        let mut events = vec![kept, stamped];
        stamp("codex", &mut events);
        assert_eq!(events[0].data["failure"]["category"], "auth");
        let wire: ProviderFailure = serde_json::from_value(events[1].data["failure"].clone()).unwrap();
        assert_eq!(wire.category, Category::SafetyBlock);
        assert_eq!(events[1].data["failure"]["learnMoreUrl"], "https://chatgpt.com/cyber");
    }

    #[test]
    fn stamp_ignores_non_error_events() {
        let mut message = NormalizedEvent::new("message.completed");
        message.text = Some(OPENAI_CYBER.into());
        let mut null_data = NormalizedEvent::new("error");
        null_data.text = Some("Prompt is too long".into());
        null_data.data = Value::Null;
        let mut events = vec![message, null_data];
        stamp("claude", &mut events);
        assert!(events[0].data.get("failure").is_none());
        assert_eq!(events[1].data["failure"]["category"], "context_full");
    }
}
