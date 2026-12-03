//! What the Live Activity shows: running chats, chats waiting on the person,
//! the tightest limit per provider the menu bar shows, and the newest thing
//! still waiting. Its JSON is the activity's content state; the iPhone app
//! decodes these exact snake_case keys.

use crate::attention::{self, AttentionKind};
use crate::BridgeError;
use bridge_protocol::messages::{CompanionNotifyKind, CompanionSettings, MenuBarProvider, UsageMetricStatus};
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

/// The cloud refuses more.
pub(crate) const MAX_LIMITS: usize = 6;
pub(crate) const MAX_TITLE: usize = 120;
pub(crate) const MAX_BODY: usize = 400;
/// A headline older than this is no longer news on the island.
const HEADLINE_HOURS: i64 = 12;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Status {
    pub updated_at: i64,
    pub running: u32,
    pub waiting: u32,
    pub limits: Vec<Limit>,
    pub headline: Option<Headline>,
}

impl Status {
    /// The same picture, whenever it was taken.
    pub fn same_view(&self, other: &Self) -> bool {
        self.running == other.running && self.waiting == other.waiting && self.limits == other.limits && self.headline == other.headline
    }

    pub fn busy(&self) -> bool {
        self.running > 0 || self.waiting > 0
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Limit {
    pub provider: String,
    pub label: String,
    pub window: String,
    /// Whole percent used, 0 to 100.
    pub used: u8,
    pub resets_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Headline {
    pub kind: String,
    pub title: String,
    pub at: i64,
}

pub(crate) fn provider_label(provider: MenuBarProvider) -> &'static str {
    match provider {
        MenuBarProvider::Codex => "Codex",
        MenuBarProvider::Claude => "Claude",
        MenuBarProvider::Cursor => "Cursor",
        MenuBarProvider::OpenCode => "OpenCode",
        MenuBarProvider::Antigravity => "Antigravity",
    }
}

/// At most `max` characters, printable, cut on a character boundary.
pub(crate) fn clip(text: &str, max: usize) -> String {
    let clean: String = text.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let trimmed = clean.trim();
    if trimmed.chars().count() <= max {
        return trimmed.to_owned();
    }
    let mut out: String = trimmed.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

pub(crate) fn build(db: &Connection, settings: &CompanionSettings, now: DateTime<Utc>) -> Result<Status, BridgeError> {
    let running: i64 = db.query_row(
        "SELECT COUNT(*) FROM sessions WHERE status='working' AND parent_session_id IS NULL AND archived_at IS NULL",
        [],
        |row| row.get(0),
    )?;
    let waiting = attention::unread_summary(db)?.needs_you();
    Ok(Status {
        updated_at: now.timestamp(),
        running: u32::try_from(running).unwrap_or(u32::MAX).min(9999),
        waiting: u32::try_from(waiting).unwrap_or(u32::MAX).min(9999),
        limits: limits(db, now.timestamp())?,
        headline: if settings.notifications { headline(db, &settings.notify_kinds, now)? } else { None },
    })
}

/// The fullest current window of each enabled provider, favorites first in
/// the menu bar's order. A window whose reading is stale or missing is left
/// out: an unknown limit is never shown as 0%.
pub(crate) fn limits(db: &Connection, now: i64) -> Result<Vec<Limit>, BridgeError> {
    let pinned = crate::menu_bar::load(db)?.pinned_providers;
    let mut found: Vec<(usize, Limit)> = Vec::new();
    for (provider, windows) in crate::usage_overview::cached_quota_windows(db, now)? {
        let tightest = windows
            .iter()
            .filter(|window| window.used_percent.status == UsageMetricStatus::Current)
            .filter_map(|window| window.used_percent.value.filter(|value| value.is_finite()).map(|used| (window, used)))
            .max_by(|a, b| a.1.total_cmp(&b.1));
        let Some((window, used)) = tightest else { continue };
        let rank = pinned
            .iter()
            .position(|favorite| *favorite == provider)
            .unwrap_or(pinned.len() + MenuBarProvider::ALL.iter().position(|p| *p == provider).unwrap_or(0));
        found.push((
            rank,
            Limit {
                provider: provider.id().into(),
                label: provider_label(provider).into(),
                window: clip(&window.label, 24),
                used: used.round().clamp(0.0, 100.0) as u8,
                resets_at: window.resets_at.filter(|at| *at > now),
            },
        ));
    }
    found.sort_by_key(|(rank, _)| *rank);
    Ok(found.into_iter().map(|(_, limit)| limit).take(MAX_LIMITS).collect())
}

/// The newest unanswered, unseen row of a kind the person forwards.
fn headline(db: &Connection, kinds: &[CompanionNotifyKind], now: DateTime<Utc>) -> Result<Option<Headline>, BridgeError> {
    if kinds.is_empty() {
        return Ok(None);
    }
    let wanted: Vec<&str> = kinds.iter().map(|kind| kind.id()).collect();
    let row: Option<(String, String, String)> = db
        .query_row(
            &format!(
                "SELECT kind,title,created_at FROM attention_events
                 WHERE audience='human' AND superseded_by IS NULL AND resolved_at IS NULL AND seen_at IS NULL
                   AND kind IN ({})
                 ORDER BY sequence DESC LIMIT 1",
                wanted.iter().map(|kind| format!("'{kind}'")).collect::<Vec<_>>().join(",")
            ),
            params![],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((kind, title, created_at)) = row else { return Ok(None) };
    let Ok(at) = DateTime::parse_from_rfc3339(&created_at) else { return Ok(None) };
    if now.signed_duration_since(at.with_timezone(&Utc)).num_hours() >= HEADLINE_HOURS || AttentionKind::parse(&kind).is_none() {
        return Ok(None);
    }
    Ok(Some(Headline { kind, title: clip(&title, MAX_TITLE), at: at.timestamp() }))
}
