//! Sending the outbox to `POST /v1/telemetry:ingest`, oldest first, through
//! the same session cloud sync uses (a token refreshed once on 401, and a
//! check that the same person is still signed in). No database lock is held
//! across a request.

use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};

use crate::cloud_sync::client::{CallError, Refusal};
use crate::cloud_sync::engine::{self, Auth, PassError, Session};
use crate::cloud_sync::Config;
use crate::runtime::BridgeCore;
use crate::BridgeError;

use super::outbox::{self, Uploaded};

/// The server takes at most 500 events and 1 MiB a batch.
pub(crate) const MAX_BATCH_EVENTS: usize = 500;
pub(crate) const MAX_BATCH_BYTES: usize = 900 * 1024;
const FAILURE_BASE: Duration = Duration::from_secs(60);
const FAILURE_CAP: Duration = Duration::from_secs(30 * 60);

/// How a run of uploads ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Ended {
    /// The outbox is empty, or the batch limit was reached.
    Done { sent: usize },
    /// The server said capture is off for this person.
    Paused,
    /// A failure that may pass; the next attempt waits.
    Backoff,
}

/// Who and what one run sends for.
pub(crate) struct Upload<'a> {
    pub core: &'a Arc<BridgeCore>,
    pub config: &'a Config,
    pub auth: &'a dyn Auth,
    pub person_id: &'a str,
    pub org_id: &'a str,
    /// The stored policy's `updated_at`, kept on a pause.
    pub policy_at: &'a str,
    /// When a flush (quit, sign-out) must be done: no batch starts after
    /// it, and each request may take only what is left.
    pub deadline: Option<Instant>,
    pub max_batches: usize,
}

enum Answer {
    Accepted,
    Off,
    Bad(String),
    TooLarge,
    NotRegistered,
    Transient(String),
}

fn answer_of(result: Result<Result<serde_json::Value, Refusal>, CallError>) -> Answer {
    match result {
        Ok(Ok(_)) => Answer::Accepted,
        Ok(Err(refusal)) => match (refusal.status, refusal.code.as_str()) {
            (409, "telemetry_off") | (403, "not_managed") => Answer::Off,
            (403, "device_not_registered") => Answer::NotRegistered,
            (413, _) => Answer::TooLarge,
            (429 | 500..=599, _) => Answer::Transient(format!("Bridge Cloud had a problem (error {}). Bridge will try again.", refusal.status)),
            (400, code) => Answer::Bad(format!("Bridge Cloud refused a batch of agent telemetry ({}).", if code.is_empty() { "bad_request" } else { code })),
            (status, code) => Answer::Bad(format!("Bridge Cloud refused agent telemetry (error {status}{}).", if code.is_empty() { String::new() } else { format!(", {code}") })),
        },
        Err(error) => Answer::Transient(PassError::from(error).message()),
    }
}

fn next_attempt(core: &BridgeCore, person_id: &str, now: DateTime<Utc>) -> DateTime<Utc> {
    let failures = core.with_read(|db| outbox::state(db, person_id)).ok().flatten().map_or(0, |state| state.failures);
    let wait = engine::backoff(failures, FAILURE_BASE, FAILURE_CAP, engine::jitter());
    now + chrono::Duration::from_std(wait).unwrap_or_else(|_| chrono::Duration::minutes(30))
}

/// Send batches until the outbox is empty, `max_batches` went, or a batch
/// fails. Every outcome is recorded for `account/telemetry_status`.
pub(crate) fn run(upload: &Upload<'_>) -> Result<Ended, BridgeError> {
    let core = upload.core;
    let mut session = match Session::open(core, upload.config, upload.auth) {
        Ok(session) => session,
        Err(PassError::PersonChanged) => return Ok(Ended::Done { sent: 0 }),
        Err(error) => return fail(upload, &error.message()),
    };
    if session.person_id() != upload.person_id {
        return Ok(Ended::Done { sent: 0 });
    }
    let mut size = MAX_BATCH_EVENTS;
    let mut sent = 0;
    let mut batches = 0;
    let mut registered_again = false;
    while batches < upload.max_batches {
        if let Some(deadline) = upload.deadline {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            session = match session.with_timeouts(upload.config, left / 2, left) {
                Ok(session) => session,
                Err(error) => return fail(upload, &error.message()),
            };
        }
        let rows = core.with_read(|db| outbox::batch(db, upload.person_id, upload.org_id, size, MAX_BATCH_BYTES))?;
        if rows.is_empty() {
            break;
        }
        let (ids, events, broken) = parsed(&rows);
        if !broken.is_empty() {
            // Never written by this code; a row that does not read back
            // would otherwise stop every upload behind it.
            let db = core.try_db()?;
            outbox::delete(&db, &broken)?;
        }
        if ids.is_empty() {
            continue;
        }
        let body = serde_json::json!({ "schema": 1, "events": events });
        let answer = answer_of(session.call(|client, token, device| {
            client.json_call(reqwest::Method::POST, "/v1/telemetry:ingest", token, device, Some(&body))
        }));
        batches += 1;
        let now = Utc::now();
        match answer {
            Answer::Accepted => {
                let db = core.try_db()?;
                outbox::delete(&db, &ids)?;
                outbox::record(&db, upload.person_id, Uploaded::Sent { at: now })?;
                sent += ids.len();
            }
            Answer::Off => {
                let db = core.try_db()?;
                outbox::clear(&db, upload.person_id)?;
                outbox::record(&db, upload.person_id, Uploaded::Paused { policy_at: upload.policy_at, at: now })?;
                return Ok(Ended::Paused);
            }
            Answer::Bad(error) => {
                // A batch the server will never take: drop it rather than
                // retry it forever, and say so.
                let db = core.try_db()?;
                outbox::delete(&db, &ids)?;
                outbox::record(&db, upload.person_id, Uploaded::Dropped { error: &error })?;
            }
            Answer::TooLarge if size > 1 => size = (ids.len() / 2).max(1),
            Answer::TooLarge => {
                let db = core.try_db()?;
                outbox::delete(&db, &ids)?;
                outbox::record(&db, upload.person_id, Uploaded::Dropped { error: "An event was too large for Bridge Cloud." })?;
            }
            Answer::NotRegistered if !registered_again => {
                // A Mac whose sync never ran: register it as a pass would, once.
                registered_again = true;
                if let Err(error) = session.me() {
                    return fail_batch(upload, &ids, &error.message());
                }
            }
            Answer::NotRegistered => return fail_batch(upload, &ids, "Bridge Cloud does not know this Mac yet. Bridge will try again."),
            Answer::Transient(error) => return fail_batch(upload, &ids, &error),
        }
    }
    Ok(Ended::Done { sent })
}

/// The rows that read back as JSON, their events, and the ids of any that
/// do not.
fn parsed(rows: &[(i64, String)]) -> (Vec<i64>, Vec<serde_json::Value>, Vec<i64>) {
    let mut ids = Vec::with_capacity(rows.len());
    let mut events = Vec::with_capacity(rows.len());
    let mut broken = Vec::new();
    for (id, payload) in rows {
        match serde_json::from_str::<serde_json::Value>(payload) {
            Ok(event) if event.is_object() => {
                ids.push(*id);
                events.push(event);
            }
            _ => broken.push(*id),
        }
    }
    (ids, events, broken)
}

fn fail(upload: &Upload<'_>, error: &str) -> Result<Ended, BridgeError> {
    fail_batch(upload, &[], error)
}

fn fail_batch(upload: &Upload<'_>, ids: &[i64], error: &str) -> Result<Ended, BridgeError> {
    let next = next_attempt(upload.core, upload.person_id, Utc::now());
    let db = upload.core.try_db()?;
    outbox::mark_attempt(&db, ids, next)?;
    outbox::record(&db, upload.person_id, Uploaded::Failed { error, next })?;
    Ok(Ended::Backoff)
}
