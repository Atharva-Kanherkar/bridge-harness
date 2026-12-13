//! The budgets that cover the signed-in person (#1434), read from
//! `GET /v1/me/telemetry/budget` at most every 15 minutes while capture is
//! on, and kept for `account/telemetry_status`. A failed read keeps the last
//! answer; capture ending, a pause or another person signing in forgets it.
//! Nothing here blocks a turn or changes how an upload ended.

use std::sync::Arc;

use bridge_protocol::messages as wire;
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::Deserialize;

use crate::cloud_sync::engine::{Auth, Session};
use crate::cloud_sync::Config;
use crate::runtime::BridgeCore;
use crate::BridgeError;

/// How often the budget is read while capture is on.
pub(crate) const READ_EVERY: chrono::Duration = chrono::Duration::minutes(15);

/// Migration 135.
pub(crate) fn install(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS team_telemetry_budget (
            person_id TEXT PRIMARY KEY,
            org_id TEXT NOT NULL,
            body TEXT,
            read_at TEXT NOT NULL
        );",
    )?;
    Ok(())
}

/// The answer as the Worker sends it.
#[derive(Debug, Deserialize)]
struct Answer {
    month: String,
    budgets: Vec<Item>,
}

#[derive(Debug, Deserialize)]
struct Item {
    target_kind: wire::TeamBudgetTarget,
    name: String,
    #[serde(deserialize_with = "saturating_percent")]
    percent: u32,
    state: String,
    month_microusd: Option<u64>,
    spent_microusd: Option<u64>,
}

/// A whole percent from any JSON number, capped at `u32::MAX`: a tiny budget
/// can pass it, and one such budget must not discard the others.
fn saturating_percent<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<u32, D::Error> {
    let value = f64::deserialize(deserializer)?;
    if value.is_nan() || value <= 0.0 {
        return Ok(0);
    }
    // `as` saturates a float above `u32::MAX` and drops the fraction.
    Ok(value as u32)
}

fn read_at(db: &Connection, person_id: &str, org_id: &str) -> Result<Option<DateTime<Utc>>, BridgeError> {
    let at: Option<String> = db
        .query_row("SELECT read_at FROM team_telemetry_budget WHERE person_id = ?1 AND org_id = ?2", [person_id, org_id], |row| row.get(0))
        .optional()?;
    Ok(at.and_then(|at| DateTime::parse_from_rfc3339(&at).ok()).map(|at| at.with_timezone(&Utc)))
}

/// Read the budget when the last read is 15 minutes old or there is none.
/// Returns whether a fresh answer was stored. A failure stamps the attempt and
/// keeps the stored answer, so a cloud without the route is asked again only
/// every 15 minutes.
pub(crate) fn read_when_due(
    core: &Arc<BridgeCore>,
    config: &Config,
    auth: &dyn Auth,
    person_id: &str,
    org_id: &str,
    now: DateTime<Utc>,
) -> Result<bool, BridgeError> {
    if core.with_read(|db| read_at(db, person_id, org_id))?.is_some_and(|last| now - last < READ_EVERY && last <= now) {
        return Ok(false);
    }
    let body = match Session::open(core, config, auth) {
        Ok(mut session) if session.person_id() == person_id => {
            match session.call(|client, token, device| client.json_call(reqwest::Method::GET, "/v1/me/telemetry/budget", token, device, None)) {
                Ok(Ok(value)) => serde_json::from_value::<Answer>(value.clone()).ok().map(|_| value.to_string()),
                _ => None,
            }
        }
        _ => None,
    };
    let db = core.try_db()?;
    // Still the one signed in, still capturing for this organization.
    let capturing: bool = db
        .query_row("SELECT EXISTS(SELECT 1 FROM team_telemetry_state WHERE person_id = ?1 AND org_id = ?2)", [person_id, org_id], |row| row.get(0))?;
    if !capturing {
        return Ok(false);
    }
    let at = now.to_rfc3339();
    match &body {
        Some(body) => db.execute(
            "INSERT INTO team_telemetry_budget (person_id, org_id, body, read_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (person_id) DO UPDATE SET org_id = excluded.org_id, body = excluded.body, read_at = excluded.read_at",
            params![person_id, org_id, body, at],
        )?,
        None => db.execute(
            "INSERT INTO team_telemetry_budget (person_id, org_id, body, read_at) VALUES (?1, ?2, NULL, ?3)
             ON CONFLICT (person_id) DO UPDATE SET
               body = CASE WHEN team_telemetry_budget.org_id = excluded.org_id THEN team_telemetry_budget.body END,
               org_id = excluded.org_id, read_at = excluded.read_at",
            params![person_id, org_id, at],
        )?,
    };
    Ok(body.is_some())
}

/// The stored budget closest to its limit, once it reaches 80%; none below.
pub(crate) fn notice(db: &Connection, person_id: &str, org_id: &str) -> Result<Option<wire::TeamBudget>, BridgeError> {
    let body: Option<Option<String>> = db
        .query_row("SELECT body FROM team_telemetry_budget WHERE person_id = ?1 AND org_id = ?2", [person_id, org_id], |row| row.get(0))
        .optional()?;
    let Some(answer) = body.flatten().and_then(|body| serde_json::from_str::<Answer>(&body).ok()) else { return Ok(None) };
    let month = answer.month;
    Ok(answer
        .budgets
        .into_iter()
        .filter_map(|item| {
            let state = match item.state.as_str() {
                "over" => wire::TeamBudgetState::Over,
                "warning" => wire::TeamBudgetState::Warning,
                _ => return None,
            };
            Some(wire::TeamBudget {
                target_kind: item.target_kind,
                name: item.name,
                percent: item.percent,
                state,
                month_microusd: item.month_microusd,
                spent_microusd: item.spent_microusd,
                month: month.clone(),
            })
        })
        .max_by_key(|budget| budget.percent))
}
