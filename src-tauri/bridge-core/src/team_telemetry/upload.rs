use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};

use crate::cloud_sync::client::{CallError, Refusal};
use crate::cloud_sync::engine::{self, Auth, PassError, Session};
use crate::cloud_sync::Config;
use crate::runtime::BridgeCore;
use crate::BridgeError;

use super::outbox::{self, Uploaded};

pub(crate) const MAX_BATCH_EVENTS: usize = 500;
pub(crate) const MAX_BATCH_BYTES: usize = 900 * 1024;
const FAILURE_BASE: Duration = Duration::from_secs(60);
const FAILURE_CAP: Duration = Duration::from_secs(30 * 60);
const BUSY_MIN: Duration = Duration::from_secs(5);
const BUSY_MAX: Duration = Duration::from_secs(10 * 60);
const BUSY_DEFAULT: Duration = Duration::from_secs(30);
const REQUEST_TIMEOUT: Option<Duration> = if cfg!(test) { Some(Duration::from_secs(3)) } else { None };
pub(crate) const BUSY: &str = "Bridge Cloud is busy, so agent telemetry is waiting. Bridge will send it shortly.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Ended {
    Done { sent: usize },
    Paused,
    Backoff,
}

pub(crate) struct Upload<'a> {
    pub core: &'a Arc<BridgeCore>,
    pub config: &'a Config,
    pub auth: &'a dyn Auth,
    pub person_id: &'a str,
    pub org_id: &'a str,
    pub capture_id: &'a str,
    pub policy_at: &'a str,
    pub deadline: Option<Instant>,
    pub max_batches: usize,
    pub read_policy_when_off: bool,
}

enum Answer {
    Accepted,
    Off,
    Bad(String),
    TooLarge,
    NotRegistered,
    Busy(Option<Duration>),
    TimedOut,
    Transient(String),
}

fn answer_of(result: Result<Result<serde_json::Value, Refusal>, CallError>) -> Answer {
    match result {
        Ok(Ok(_)) => Answer::Accepted,
        Err(CallError::TimedOut) => Answer::TimedOut,
        Ok(Err(refusal)) => match (refusal.status, refusal.code.as_str()) {
            (503, "telemetry_busy") => Answer::Busy(refusal.retry_after),
            (409, "telemetry_off") | (403, "not_managed") => Answer::Off,
            (403, "device_not_registered") => Answer::NotRegistered,
            (413, _) => Answer::TooLarge,
            (400, code) => Answer::Bad(format!("Bridge Cloud refused a batch of agent telemetry ({}).", if code.is_empty() { "bad_request" } else { code })),
            (status, code) => Answer::Transient(format!(
                "Bridge Cloud could not take agent telemetry (error {status}{}). Bridge will try again.",
                if code.is_empty() { String::new() } else { format!(", {code}") }
            )),
        },
        Err(error) => Answer::Transient(PassError::from(error).message()),
    }
}

fn request_limits(deadline: Option<Instant>) -> Option<(Duration, Duration)> {
    match deadline {
        Some(deadline) => {
            let left = deadline.saturating_duration_since(Instant::now());
            Some((left / 2, left))
        }
        None => REQUEST_TIMEOUT.map(|total| (total, total)),
    }
}

fn busy_until(now: DateTime<Utc>, retry_after: Option<Duration>) -> DateTime<Utc> {
    let wait = retry_after.unwrap_or(BUSY_DEFAULT).clamp(BUSY_MIN, BUSY_MAX);
    now + chrono::Duration::from_std(wait).unwrap_or_else(|_| chrono::Duration::seconds(30))
}

fn next_attempt(core: &BridgeCore, person_id: &str, now: DateTime<Utc>) -> DateTime<Utc> {
    let failures = core.with_read(|db| outbox::state(db, person_id)).ok().flatten().map_or(0, |state| state.failures);
    let wait = engine::backoff(failures, FAILURE_BASE, FAILURE_CAP, engine::jitter());
    now + chrono::Duration::from_std(wait).unwrap_or_else(|_| chrono::Duration::minutes(30))
}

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
    let mut halved_after_timeout = false;
    let mut dropped = None;
    while batches < upload.max_batches {
        if let Some((connect, total)) = request_limits(upload.deadline) {
            if total.is_zero() {
                break;
            }
            session = match session.with_timeouts(upload.config, connect, total) {
                Ok(session) => session,
                Err(error) => return fail(upload, &error.message()),
            };
        }
        let rows = core.with_read(|db| outbox::batch(db, upload.person_id, upload.org_id, size, MAX_BATCH_BYTES))?;
        if rows.is_empty() {
            break;
        }
        let (ids, events, broken) = parsed(rows);
        if !broken.is_empty() {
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
                outbox::record(&db, upload.person_id, upload.capture_id, Uploaded::Sent { at: now })?;
                sent += ids.len();
            }
            Answer::Off => {
                let db = core.try_db()?;
                if outbox::pause(&db, upload.person_id, upload.capture_id, upload.policy_at, now)? {
                    drop(db);
                    if upload.read_policy_when_off {
                        read_policy(&mut session);
                    }
                }
                return Ok(Ended::Paused);
            }
            Answer::Bad(_) | Answer::TooLarge if ids.len() > 1 => size = (ids.len() / 2).max(1),
            Answer::Bad(error) => {
                core.try_db().and_then(|db| outbox::delete(&db, &ids))?;
                dropped = Some(error);
                size = MAX_BATCH_EVENTS;
            }
            Answer::TooLarge => {
                core.try_db().and_then(|db| outbox::delete(&db, &ids))?;
                dropped = Some("An event was too large for Bridge Cloud.".to_owned());
                size = MAX_BATCH_EVENTS;
            }
            Answer::NotRegistered if !registered_again => {
                registered_again = true;
                if let Err(error) = session.me() {
                    return fail_batch(upload, &ids, &error.message());
                }
            }
            Answer::NotRegistered => return fail_batch(upload, &ids, "Bridge Cloud does not know this Mac yet. Bridge will try again."),
            Answer::Busy(retry_after) => return fail_batch_at(upload, &ids, BUSY, busy_until(now, retry_after)),
            Answer::TimedOut if upload.deadline.is_some() => {
                return fail_batch(upload, &ids, &PassError::TimedOut.message());
            }
            Answer::TimedOut if ids.len() > 1 && !halved_after_timeout => {
                halved_after_timeout = true;
                size = (ids.len() / 2).max(1);
            }
            Answer::TimedOut => return fail_batch(upload, &ids, BUSY),
            Answer::Transient(error) => return fail_batch(upload, &ids, &error),
        }
    }
    if let Some(error) = dropped {
        outbox::record(&*core.try_db()?, upload.person_id, upload.capture_id, Uploaded::Dropped { error: &error })?;
    }
    Ok(Ended::Done { sent })
}

fn read_policy(session: &mut Session<'_>) {
    let read = session.who_am_i().and_then(|me| session.sync_owners(&me));
    if let Err(error) = read {
        if error != PassError::PersonChanged {
            eprintln!("bridge team telemetry: could not read the telemetry policy again: {}", error.message());
        }
    }
}

fn parsed(rows: Vec<outbox::Row>) -> (Vec<String>, Vec<serde_json::Value>, Vec<String>) {
    let mut ids = Vec::with_capacity(rows.len());
    let mut events = Vec::with_capacity(rows.len());
    let mut broken = Vec::new();
    for row in rows {
        match serde_json::from_str::<serde_json::Value>(&row.payload) {
            Ok(event) if event.is_object() => {
                ids.push(row.event_id);
                events.push(event);
            }
            _ => broken.push(row.event_id),
        }
    }
    (ids, events, broken)
}

fn fail(upload: &Upload<'_>, error: &str) -> Result<Ended, BridgeError> {
    fail_batch(upload, &[], error)
}

fn fail_batch(upload: &Upload<'_>, ids: &[String], error: &str) -> Result<Ended, BridgeError> {
    let next = next_attempt(upload.core, upload.person_id, Utc::now());
    fail_batch_at(upload, ids, error, next)
}

fn fail_batch_at(upload: &Upload<'_>, ids: &[String], error: &str, next: DateTime<Utc>) -> Result<Ended, BridgeError> {
    let db = upload.core.try_db()?;
    outbox::mark_attempt(&db, ids, next)?;
    outbox::record(&db, upload.person_id, upload.capture_id, Uploaded::Failed { error, next })?;
    Ok(Ended::Backoff)
}
