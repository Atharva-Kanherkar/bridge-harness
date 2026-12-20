use bridge_protocol::messages::ProviderFailureCategory;
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::cloud_sync::policy::{TELEMETRY_ACTIVITY, TELEMETRY_PROMPTS, TELEMETRY_TRANSCRIPTS, TELEMETRY_USAGE};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
pub(crate) enum Kind {
    #[serde(rename = "session.started")]
    SessionStarted,
    #[serde(rename = "session.ended")]
    SessionEnded,
    #[serde(rename = "turn.usage")]
    TurnUsage,
    #[serde(rename = "quota.reading")]
    QuotaReading,
    #[serde(rename = "presence.minute")]
    PresenceMinute,
    #[serde(rename = "tool.completed")]
    ToolCompleted,
    #[serde(rename = "approval.decided")]
    ApprovalDecided,
    #[serde(rename = "pr.linked")]
    PrLinked,
    #[serde(rename = "turn.failed")]
    TurnFailed,
    #[serde(rename = "prompt")]
    Prompt,
    #[serde(rename = "reply")]
    Reply,
    #[serde(rename = "tool.io")]
    ToolIo,
    #[serde(rename = "rule.delivered")]
    RuleDelivered,
}

impl Kind {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::SessionStarted => "session.started",
            Self::SessionEnded => "session.ended",
            Self::TurnUsage => "turn.usage",
            Self::QuotaReading => "quota.reading",
            Self::PresenceMinute => "presence.minute",
            Self::ToolCompleted => "tool.completed",
            Self::ApprovalDecided => "approval.decided",
            Self::PrLinked => "pr.linked",
            Self::TurnFailed => "turn.failed",
            Self::Prompt => "prompt",
            Self::Reply => "reply",
            Self::ToolIo => "tool.io",
            Self::RuleDelivered => "rule.delivered",
        }
    }

    pub(crate) const fn level(self) -> u8 {
        match self {
            Self::SessionStarted | Self::SessionEnded | Self::TurnUsage | Self::QuotaReading | Self::PresenceMinute => {
                TELEMETRY_USAGE
            }
            Self::ToolCompleted | Self::ApprovalDecided | Self::PrLinked | Self::TurnFailed | Self::RuleDelivered => {
                TELEMETRY_ACTIVITY
            }
            Self::Prompt => TELEMETRY_PROMPTS,
            Self::Reply | Self::ToolIo => TELEMETRY_TRANSCRIPTS,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Origin {
    Bridge,
    Import,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum BillingMode {
    ApiKey,
    Unknown,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub(crate) struct Tokens {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uncached_input: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_read: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_write: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<i64>,
}

impl Tokens {
    pub(crate) fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub(crate) struct Cost {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reported_microusd: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_microusd: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_source: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub(crate) struct Quota {
    pub window: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub used_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub(crate) struct Tool {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_server: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub success: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Approval {
    pub decision: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct PullRequest {
    pub repo: String,
    pub number: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub findings: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub(crate) struct Account {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Failure {
    pub reason: ProviderFailureCategory,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct DeliveredRule {
    pub owner_id: String,
    pub record_id: String,
}

pub(crate) const MAX_DELIVERED_RULES: usize = 32;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub(crate) struct Event {
    pub event_id: String,
    #[serde(skip)]
    pub key: String,
    pub kind: Kind,
    pub at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<Origin>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub harness: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<Account>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub serving_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens: Option<Tokens>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost: Option<Cost>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub billing_mode: Option<BillingMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quota: Option<Quota>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<Tool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval: Option<Approval>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pr: Option<PullRequest>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure: Option<Failure>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rules: Option<Vec<DeliveredRule>>,
}

impl Event {
    pub(crate) fn new(kind: Kind, key: &str, at: DateTime<Utc>) -> Self {
        Self {
            event_id: String::new(),
            key: key.to_owned(),
            kind,
            at: wire_time(at),
            session_id: None,
            turn_id: None,
            origin: None,
            harness: None,
            account: None,
            model: None,
            serving_model: None,
            tokens: None,
            cost: None,
            billing_mode: None,
            quota: None,
            repo: None,
            tool: None,
            approval: None,
            pr: None,
            failure: None,
            text: None,
            rules: None,
        }
    }
}

pub(crate) fn event_id(capture_id: &str, kind: Kind, key: &str) -> String {
    let digest = Sha256::digest(format!("bridge-telemetry:v1:{capture_id}:{}:{key}", kind.as_str()).as_bytes());
    let mut bytes = [0_u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    uuid::Uuid::from_bytes(bytes).hyphenated().to_string()
}

pub(crate) fn wire_time(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub(crate) fn parse_time(raw: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(raw.trim()).ok().map(|at| at.with_timezone(&Utc))
}

pub(crate) fn wire_id(raw: &str) -> String {
    let fits = (1..=128).contains(&raw.len())
        && raw.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-'))
        && raw != "."
        && raw != "..";
    if fits {
        return raw.to_owned();
    }
    let digest = Sha256::digest(raw.as_bytes());
    format!("h:{}", digest[..16].iter().map(|byte| format!("{byte:02x}")).collect::<String>())
}

pub(crate) fn wire_harness(stored: &str) -> Option<&'static str> {
    Some(match stored {
        "shell" => return None,
        "claude" => "claude",
        "codex" => "codex",
        "opencode" => "opencode",
        "cursor" => "cursor",
        "pi" => "pi",
        "grok" => "grok",
        "gemini" => "gemini",
        "antigravity" | "antigravity-acp" => "antigravity",
        _ => "other",
    })
}

pub(crate) fn short_text(value: &str, max: usize) -> bool {
    let units = value.encode_utf16().count();
    (1..=max).contains(&units)
        && !value.chars().any(|character| (character as u32) < 0x20 || character as u32 == 0x7f)
        && !value.trim().trim_matches('\u{feff}').is_empty()
}

pub(crate) fn is_repo(value: &str) -> bool {
    let part = |part: &str| {
        (1..=100).contains(&part.len())
            && part.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
            && part != "."
            && part != ".."
    };
    value.split_once('/').is_some_and(|(owner, name)| part(owner) && part(name))
}

const MAX_COUNT: i64 = 1_000_000_000_000;

impl Event {
    pub(crate) fn conformed(mut self, now: DateTime<Utc>) -> Option<Self> {
        let at = parse_time(&self.at)?;
        if at > now + chrono::Duration::hours(23) || at < now - chrono::Duration::days(729) {
            return None;
        }
        let text = |value: Option<String>, max: usize| value.filter(|value| short_text(value, max));
        let count = |value: Option<i64>| value.filter(|value| (0..=MAX_COUNT).contains(value));
        self.account = self
            .account
            .map(|account| Account {
                id: account.id.filter(|value| !value.is_empty()).map(|value| wire_id(&value)),
                label: text(account.label, 64),
                email: text(account.email.map(|value| value.trim().to_lowercase()), 254),
            })
            .filter(|account| account.id.is_some() || account.label.is_some() || account.email.is_some());
        self.model = text(self.model, 128);
        self.serving_model = text(self.serving_model, 128);
        self.repo = self.repo.filter(|repo| is_repo(repo));
        self.tokens = self.tokens.map(|tokens| Tokens {
            uncached_input: count(tokens.uncached_input),
            cache_read: count(tokens.cache_read),
            cache_write: count(tokens.cache_write),
            output: count(tokens.output),
            reasoning: count(tokens.reasoning),
        });
        self.tokens = self.tokens.filter(|tokens| !tokens.is_empty());
        self.cost = self.cost.map(|cost| Cost {
            reported_microusd: count(cost.reported_microusd),
            estimated_microusd: count(cost.estimated_microusd),
            price_source: text(cost.price_source, 64),
        });
        self.cost = self.cost.filter(|cost| cost.reported_microusd.is_some() || cost.estimated_microusd.is_some());
        if let Some(quota) = self.quota.as_mut() {
            quota.plan = text(quota.plan.take(), 64);
            quota.used_percent = quota.used_percent.filter(|used| used.is_finite() && (0.0..=1000.0).contains(used));
        }
        if let Some(tool) = self.tool.as_mut() {
            tool.name = text(tool.name.take(), 128);
            tool.mcp_server = text(tool.mcp_server.take(), 128);
        }
        self.pr = self.pr.filter(|pr| is_repo(&pr.repo) && (1..=MAX_COUNT).contains(&pr.number));
        if self.kind == Kind::PrLinked && self.pr.is_none() {
            return None;
        }
        let fits = |id: &str| wire_id(id) == id;
        self.rules = self.rules.map(|rules| {
            rules.into_iter().filter(|rule| fits(&rule.owner_id) && fits(&rule.record_id)).take(MAX_DELIVERED_RULES).collect::<Vec<_>>()
        });
        self.rules = self.rules.filter(|rules| !rules.is_empty());
        if self.kind == Kind::RuleDelivered && self.rules.is_none() {
            return None;
        }
        Some(self)
    }
}
