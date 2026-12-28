//! The dashboard's numbers, from the local database only: no model call and
//! no connector probe, so opening Settings costs nothing.

use std::collections::BTreeMap;

use bridge_protocol::messages::{
    EverywhereAppStats, EverywhereAssistKind, EverywhereAssistOutcome, EverywhereKnownApp,
    EverywhereOverview, EverywhereRecentAssist, EverywhereSettings, EverywhereStats,
};
use chrono::{DateTime, Duration, Local, NaiveTime, TimeZone, Utc};
use rusqlite::Connection;

use super::store::{self, stamp, AssistRow};
use super::{context, policy};
use crate::BridgeError;

pub const RECENT_ASSISTS: usize = 10;
const PREVIEW_CHARS: usize = 140;

/// Whether the person saw it. The native layer reports an outcome for every
/// suggestion it showed and none for one that arrived too late to show.
fn shown(assist: &AssistRow) -> bool {
    assist.suggestion_chars > 0 && assist.outcome.is_some()
}

/// Counts over a set of assists.
pub fn stats(assists: &[AssistRow]) -> EverywhereStats {
    let mut stats = EverywhereStats::default();
    let mut latencies: Vec<u32> = Vec::new();
    for assist in assists {
        if let Some(latency) = assist.latency_ms {
            latencies.push(latency);
        }
        stats.chars_accepted = stats.chars_accepted.saturating_add(assist.accepted_chars);
        let kept = matches!(assist.outcome, Some(EverywhereAssistOutcome::Accepted | EverywhereAssistOutcome::Partial));
        match assist.kind {
            EverywhereAssistKind::Ask => stats.asked += 1,
            EverywhereAssistKind::Continue => {
                if !shown(assist) {
                    continue;
                }
                stats.suggested += 1;
                match assist.outcome {
                    Some(EverywhereAssistOutcome::Accepted) => stats.accepted += 1,
                    Some(EverywhereAssistOutcome::Partial) => stats.partial += 1,
                    Some(EverywhereAssistOutcome::Dismissed) => stats.dismissed += 1,
                    _ => {}
                }
            }
            EverywhereAssistKind::Write | EverywhereAssistKind::Expand | EverywhereAssistKind::Rewrite => {
                if kept {
                    stats.written += 1;
                } else if matches!(assist.outcome, Some(EverywhereAssistOutcome::Dismissed | EverywhereAssistOutcome::Undone)) {
                    stats.dismissed += 1;
                }
            }
        }
    }
    if stats.suggested > 0 {
        let kept = u64::from(stats.accepted + stats.partial);
        stats.acceptance_rate_bps = Some((kept * 10_000 / u64::from(stats.suggested)) as u32);
    }
    stats.median_latency_ms = median(&mut latencies);
    stats
}

fn median(values: &mut [u32]) -> Option<u32> {
    if values.is_empty() {
        return None;
    }
    values.sort_unstable();
    let middle = values.len() / 2;
    Some(if values.len() % 2 == 0 {
        ((u64::from(values[middle - 1]) + u64::from(values[middle])) / 2) as u32
    } else {
        values[middle]
    })
}

/// The start of the person's local day, in UTC.
pub fn local_day_start(now: DateTime<Utc>) -> DateTime<Utc> {
    let local = now.with_timezone(&Local);
    let midnight = local.date_naive().and_time(NaiveTime::MIN);
    Local.from_local_datetime(&midnight).earliest().map(|at| at.with_timezone(&Utc)).unwrap_or(now - Duration::hours(24))
}

fn recent(row: &AssistRow) -> EverywhereRecentAssist {
    EverywhereRecentAssist {
        id: row.id.clone(),
        created_at: row.created_at.clone(),
        kind: row.kind,
        app_name: row.app_name.clone(),
        bundle_id: row.bundle_id.clone(),
        outcome: row.outcome,
        // Text the capture level did not allow is not kept, so there is
        // nothing to preview: the dashboard says so instead.
        preview: if row.text_kept { context::cap_words(row.suggestion.trim(), PREVIEW_CHARS) } else { String::new() },
        sources: row.sources.clone(),
        latency_ms: row.latency_ms,
    }
}

/// Apps with a rule or seen in front, with their effective access.
pub fn known_apps(db: &Connection, settings: &EverywhereSettings) -> Result<Vec<EverywhereKnownApp>, BridgeError> {
    let mut apps: BTreeMap<String, EverywhereKnownApp> = BTreeMap::new();
    for (bundle_id, name, last_seen_at) in store::apps(db)? {
        let (access, reason) = policy::effective_access(settings, &bundle_id, "", "", None);
        apps.insert(
            bundle_id.to_ascii_lowercase(),
            EverywhereKnownApp { bundle_id, name, access, reason, last_seen_at: Some(last_seen_at) },
        );
    }
    for rule in &settings.apps {
        let key = rule.bundle_id.trim().to_ascii_lowercase();
        if apps.contains_key(&key) {
            continue;
        }
        let (access, reason) = policy::effective_access(settings, &rule.bundle_id, "", "", None);
        apps.insert(
            key,
            EverywhereKnownApp { bundle_id: rule.bundle_id.clone(), name: rule.name.clone(), access, reason, last_seen_at: None },
        );
    }
    let mut list: Vec<EverywhereKnownApp> = apps.into_values().collect();
    list.sort_by(|a, b| b.last_seen_at.cmp(&a.last_seen_at).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(list)
}

/// The dashboard. `day_start` is the start of the person's day in UTC.
pub fn overview(
    db: &Connection,
    settings: &EverywhereSettings,
    now: DateTime<Utc>,
    day_start: DateTime<Utc>,
) -> Result<EverywhereOverview, BridgeError> {
    let week_start = now - Duration::days(7);
    let week = store::assists_since(db, &stamp(week_start))?;
    let today_start = stamp(day_start);
    let today: Vec<AssistRow> = week.iter().filter(|row| row.created_at >= today_start).cloned().collect();
    let mut per_app: BTreeMap<String, (u32, u32)> = BTreeMap::new();
    for row in &week {
        if row.kind == EverywhereAssistKind::Ask || !shown(row) {
            continue;
        }
        let entry = per_app.entry(row.bundle_id.to_ascii_lowercase()).or_default();
        entry.0 += 1;
        if matches!(row.outcome, Some(EverywhereAssistOutcome::Accepted | EverywhereAssistOutcome::Partial)) {
            entry.1 += 1;
        }
    }
    let apps = known_apps(db, settings)?
        .into_iter()
        .map(|app| {
            let (suggested, accepted) = per_app.get(&app.bundle_id.to_ascii_lowercase()).copied().unwrap_or_default();
            EverywhereAppStats {
                bundle_id: app.bundle_id,
                app_name: app.name,
                access: app.access,
                reason: app.reason,
                suggested,
                accepted,
                last_seen_at: app.last_seen_at,
            }
        })
        .collect();
    Ok(EverywhereOverview {
        today: stats(&today),
        week: stats(&week),
        recent: store::recent_assists(db, RECENT_ASSISTS)?.iter().map(recent).collect(),
        apps,
        sessions_today: store::sessions_started_since(db, &today_start)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::everywhere::settings::default_settings;
    use bridge_protocol::messages::{EverywhereAccess, EverywhereAccessReason, EverywhereAppRule, EverywhereEffectiveAccess};

    fn assist(id: &str, kind: EverywhereAssistKind, outcome: Option<EverywhereAssistOutcome>, chars: u32, latency: Option<u32>, at: &str) -> AssistRow {
        AssistRow {
            id: id.into(),
            kind,
            bundle_id: "com.apple.mail".into(),
            app_name: "Mail".into(),
            place: "re: invoice".into(),
            suggestion: "x".repeat(chars as usize),
            suggestion_chars: chars,
            text_kept: false,
            sources: vec!["Mail".into()],
            outcome,
            accepted_chars: if matches!(outcome, Some(EverywhereAssistOutcome::Accepted)) { chars } else { 0 },
            latency_ms: latency,
            created_at: at.into(),
        }
    }

    #[test]
    fn stats_count_outcomes_and_median_latency() {
        use EverywhereAssistKind as K;
        use EverywhereAssistOutcome as O;
        let at = "2026-12-05T10:00:00.000Z";
        let rows = vec![
            assist("1", K::Continue, Some(O::Accepted), 10, Some(400), at),
            assist("2", K::Continue, Some(O::Partial), 20, Some(600), at),
            assist("3", K::Continue, Some(O::Dismissed), 8, Some(500), at),
            assist("4", K::Continue, Some(O::Ignored), 8, Some(300), at),
            assist("5", K::Continue, None, 0, Some(200), at),
            assist("6", K::Write, Some(O::Accepted), 300, Some(2_000), at),
            assist("7", K::Rewrite, Some(O::Undone), 80, None, at),
            assist("8", K::Ask, None, 120, Some(3_000), at),
            assist("9", K::Continue, None, 30, Some(4_000), at),
        ];
        let got = stats(&rows);
        assert_eq!(got.suggested, 4, "an empty one and one that came too late were never shown");
        assert_eq!((got.accepted, got.partial, got.dismissed), (1, 1, 2));
        assert_eq!((got.written, got.asked), (1, 1));
        assert_eq!(got.chars_accepted, 310);
        assert_eq!(got.acceptance_rate_bps, Some(5_000));
        // The late one counts here: 200, 300, 400, 500, 600, 2000, 3000, 4000 → 550.
        assert_eq!(got.median_latency_ms, Some(550));
        assert_eq!(stats(&[]), EverywhereStats::default());
        assert_eq!(median(&mut [1, 3]), Some(2));
    }

    #[test]
    fn overview_reads_today_week_recent_and_apps() {
        let db = store::scratch();
        let now = store::parse_time("2026-12-05T12:00:00Z").unwrap();
        let day = store::parse_time("2026-12-05T00:00:00Z").unwrap();
        store::insert_assist(&db, &assist("old", EverywhereAssistKind::Continue, Some(EverywhereAssistOutcome::Accepted), 10, Some(100), "2026-11-20T09:00:00.000Z")).unwrap();
        store::insert_assist(&db, &assist("yesterday", EverywhereAssistKind::Continue, Some(EverywhereAssistOutcome::Accepted), 10, Some(100), "2026-12-04T09:00:00.000Z")).unwrap();
        let mut kept = assist("today", EverywhereAssistKind::Continue, Some(EverywhereAssistOutcome::Dismissed), 12, Some(300), "2026-12-05T09:00:00.000Z");
        kept.text_kept = true;
        kept.suggestion = " $4,180 for October.".into();
        store::insert_assist(&db, &kept).unwrap();
        store::insert_assist(&db, &assist("late", EverywhereAssistKind::Continue, None, 12, Some(4_000), "2026-12-05T09:30:00.000Z")).unwrap();
        store::insert_assist(&db, &assist("asked", EverywhereAssistKind::Ask, None, 40, Some(900), "2026-12-05T08:30:00.000Z")).unwrap();
        store::upsert_app(&db, "com.apple.mail", "Mail", "2026-12-05T09:00:00.000Z").unwrap();
        store::upsert_app(&db, "com.apple.Terminal", "Terminal", "2026-12-05T08:00:00.000Z").unwrap();
        store::insert_session(&db, "s1", "Working in Mail", "2026-12-05T09:00:00.000Z").unwrap();
        store::insert_session(&db, "s0", "Working in Mail", "2026-12-04T09:00:00.000Z").unwrap();
        let mut settings = default_settings();
        settings.apps = vec![EverywhereAppRule { bundle_id: "notion.id".into(), name: "Notion".into(), access: EverywhereAccess::Remember }];
        let got = overview(&db, &settings, now, day).unwrap();
        assert_eq!((got.today.suggested, got.today.dismissed), (1, 1));
        assert_eq!((got.week.suggested, got.week.accepted), (2, 1), "older than 7 days is out of the week");
        let recent: Vec<&str> = got.recent.iter().map(|row| row.id.as_str()).collect();
        assert_eq!(recent, ["today", "asked", "yesterday", "old"], "a suggestion that came too late is not listed");
        assert_eq!(got.recent[0].preview, "$4,180 for October.");
        assert_eq!(got.recent[2].preview, "", "text the capture level did not keep is not previewed");
        assert_eq!(got.sessions_today, 1);
        let names: Vec<&str> = got.apps.iter().map(|app| app.app_name.as_str()).collect();
        assert_eq!(names, vec!["Mail", "Terminal", "Notion"]);
        assert_eq!((got.apps[0].suggested, got.apps[0].accepted), (2, 1));
        assert_eq!((got.apps[1].access, got.apps[1].reason), (EverywhereEffectiveAccess::Off, EverywhereAccessReason::CodeOrTerminal));
        assert_eq!((got.apps[2].access, got.apps[2].last_seen_at.as_deref()), (EverywhereEffectiveAccess::Remember, None));
        assert!(local_day_start(now) <= now && now - local_day_start(now) < Duration::hours(25));
    }
}
