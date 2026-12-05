//! Bridge Factory: the owner-scoped control plane that turns a goal into
//! shipped work. See `testing/feat-factory-p1-core.md`.
//!
//! Models propose and Rust decides. `machine` is the pure reducer that owns
//! every run state change, `policy_merge` the precedence lattice that caps a
//! run's autonomy, `blueprint` the strict parser for what agents propose,
//! `store` the owner-scoped tables with their outbox and audit chain, and
//! `canonical` the hashing they share. This module is the service the hosts
//! call: it resolves whose rows a call touches, maps the wire types, and
//! drains the outbox.

pub mod blueprint;
pub mod canonical;
pub mod machine;
pub mod policy_merge;
pub mod store;

use std::ops::Deref;
use std::sync::{Arc, OnceLock, PoisonError};

use bridge_protocol::messages as wire;
use chrono::{DateTime, Duration, Utc};
use rusqlite::Connection;
use serde_json::Value;

use crate::events::CoreEvent;
use crate::runtime::BridgeCore;
use crate::BridgeError;
use machine::{Actor, RunCommand};
use store::{FactoryError, OutboxItem, OutboxStatus, OwnerScope};

/// The owner of a person's solo runs while no Bridge account is signed in.
pub const LOCAL_PERSONAL_OWNER: &str = "local:person";
/// The person id used for a signed-out person.
pub const LOCAL_PERSON: &str = "local";
const OUTBOX_LEASE_SECONDS: i64 = 60;
const OUTBOX_BATCH: usize = 32;
const OUTBOX_POLL_SECONDS: u64 = 5;
/// The Notes actor a materialized revision is written as.
const NOTES_ACTOR: &str = "agent:factory";

/// Whose rows a person's solo runs are: the personal owner Bridge Cloud gave
/// the signed-in person (its organization when the company manages them),
/// or [`LOCAL_PERSONAL_OWNER`] with no organization while signed out.
pub fn personal_scope(db: &Connection) -> Result<(OwnerScope, Actor), BridgeError> {
    let Some(user) = crate::bridge_account::stored_user(db)? else {
        return Ok((OwnerScope::new(LOCAL_PERSONAL_OWNER, None), Actor::Person(LOCAL_PERSON.into())));
    };
    let personal = crate::cloud_sync::store::list_owners(db, &user.id)?.into_iter().find(|owner| owner.kind == "person");
    let scope = match personal {
        Some(owner) => OwnerScope::new(owner.owner_id, owner.org_id),
        None => OwnerScope::new(LOCAL_PERSONAL_OWNER, None),
    };
    Ok((scope, Actor::Person(user.id)))
}

fn lock(core: &BridgeCore) -> crate::runtime::DbGuard<'_> {
    core.db.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Run `body` with the database and the caller's personal scope, then drain
/// the outbox so the change's events go out now rather than on the next tick.
fn with_personal<T>(
    core: &BridgeCore,
    body: impl FnOnce(&Connection, &OwnerScope, &Actor) -> Result<T, FactoryError>,
) -> Result<T, BridgeError> {
    let result = {
        let db = lock(core);
        let (scope, actor) = personal_scope(&db)?;
        body(&db, &scope, &actor)
    };
    if result.is_ok() {
        drain_logged(core);
    }
    Ok(result?)
}

fn read_personal<T>(core: &BridgeCore, body: impl FnOnce(&Connection, &OwnerScope) -> Result<T, FactoryError>) -> Result<T, BridgeError> {
    let db = lock(core);
    let (scope, _) = personal_scope(&db)?;
    Ok(body(&db, &scope)?)
}

fn require<T>(value: Option<T>, what: &'static str) -> Result<T, FactoryError> {
    value.ok_or(FactoryError::NotFound { what })
}

pub fn create_initiative(
    core: &BridgeCore,
    params: &wire::CreateFactoryInitiativeParams,
) -> Result<wire::CreateFactoryInitiativeResult, BridgeError> {
    with_personal(core, |db, scope, actor| {
        let initiative = store::create_initiative(db, scope, actor, &params.title, &params.goal, params.budget_usd_cents, Utc::now())?;
        Ok(wire::CreateFactoryInitiativeResult { initiative })
    })
}

pub fn list_initiatives(
    core: &BridgeCore,
    params: &wire::ListFactoryInitiativesParams,
) -> Result<wire::ListFactoryInitiativesResult, BridgeError> {
    read_personal(core, |db, scope| {
        Ok(wire::ListFactoryInitiativesResult { initiatives: store::list_initiatives(db, scope, params.include_archived)? })
    })
}

pub fn read_initiative(
    core: &BridgeCore,
    params: &wire::ReadFactoryInitiativeParams,
) -> Result<wire::ReadFactoryInitiativeResult, BridgeError> {
    read_personal(core, |db, scope| {
        let initiative = require(store::get_initiative(db, scope, &params.initiative_id)?, "initiative")?;
        let runs = store::list_runs(db, scope, Some(&initiative.id), true)?;
        Ok(wire::ReadFactoryInitiativeResult { initiative, runs })
    })
}

/// Start a solo run under the platform policy. Organization, team and repo
/// layers join the merge when those policies exist.
pub fn start_run(core: &BridgeCore, params: &wire::StartFactoryRunParams) -> Result<wire::FactoryRunResult, BridgeError> {
    with_personal(core, |db, scope, actor| {
        let request = store::StartRun {
            initiative_id: params.initiative_id.clone(),
            autonomy_tier: Some(params.autonomy_tier),
            project_id: params.project_id.clone(),
            trail_id: params.trail_id.clone(),
            workflow_ref: params.workflow_ref.clone(),
            budget_usd_cents: params.budget_usd_cents,
            budget_tokens: params.budget_tokens,
        };
        Ok(wire::FactoryRunResult { run: store::start_run(db, scope, actor, &request, &[], Utc::now())? })
    })
}

pub fn read_run(core: &BridgeCore, params: &wire::ReadFactoryRunParams) -> Result<wire::ReadFactoryRunResult, BridgeError> {
    read_personal(core, |db, scope| {
        let run = require(store::get_run(db, scope, &params.run_id)?, "run")?;
        Ok(wire::ReadFactoryRunResult {
            revisions: store::list_revisions(db, scope, &run.id)?,
            tasks: store::list_tasks(db, scope, &run.id)?,
            decisions: store::list_decisions(db, scope, &run.id)?,
            run,
        })
    })
}

pub fn list_runs(core: &BridgeCore, params: &wire::ListFactoryRunsParams) -> Result<wire::ListFactoryRunsResult, BridgeError> {
    read_personal(core, |db, scope| {
        Ok(wire::ListFactoryRunsResult {
            runs: store::list_runs(db, scope, params.initiative_id.as_deref(), params.include_finished)?,
        })
    })
}

fn command(core: &BridgeCore, run_id: &str, command: RunCommand) -> Result<wire::FactoryRunResult, BridgeError> {
    with_personal(core, |db, scope, actor| {
        Ok(wire::FactoryRunResult { run: store::apply_command(db, scope, run_id, actor, &command, None, Utc::now())? })
    })
}

pub fn pause_run(core: &BridgeCore, params: &wire::PauseFactoryRunParams) -> Result<wire::FactoryRunResult, BridgeError> {
    command(core, &params.run_id, RunCommand::Pause)
}

pub fn resume_run(core: &BridgeCore, params: &wire::ResumeFactoryRunParams) -> Result<wire::FactoryRunResult, BridgeError> {
    command(core, &params.run_id, RunCommand::Resume)
}

pub fn stop_run(core: &BridgeCore, params: &wire::StopFactoryRunParams) -> Result<wire::FactoryRunResult, BridgeError> {
    command(core, &params.run_id, RunCommand::Stop)
}

pub fn approve_blueprint(
    core: &BridgeCore,
    params: &wire::ApproveFactoryBlueprintParams,
) -> Result<wire::ApproveFactoryBlueprintResult, BridgeError> {
    with_personal(core, |db, scope, actor| {
        let (run, tasks) =
            store::approve_blueprint(db, scope, &params.run_id, &params.revision_id, &params.expected_sha256, actor, Utc::now())?;
        Ok(wire::ApproveFactoryBlueprintResult { run, tasks })
    })
}

pub fn resolve_decision(
    core: &BridgeCore,
    params: &wire::ResolveFactoryDecisionParams,
) -> Result<wire::ResolveFactoryDecisionResult, BridgeError> {
    with_personal(core, |db, scope, actor| {
        Ok(wire::ResolveFactoryDecisionResult {
            decision: store::resolve_decision(db, scope, &params.decision_id, &params.answer, actor, Utc::now())?,
        })
    })
}

/// Record an agent's reply on one of the person's runs: a prototype take or
/// a Blueprint, whichever `kind` names. Prose without the one fenced block
/// is refused and audited; it never moves the run.
pub fn record_agent_reply(
    core: &BridgeCore,
    run_id: &str,
    agent_id: &str,
    kind: wire::FactoryRevisionKind,
    reply: &str,
) -> Result<wire::FactoryRevision, BridgeError> {
    with_personal(core, |db, scope, _| {
        let agent = Actor::Agent(agent_id.to_owned());
        match kind {
            wire::FactoryRevisionKind::PrototypeTake => store::record_prototype_take(db, scope, run_id, &agent, reply, Utc::now()),
            wire::FactoryRevisionKind::Blueprint => store::record_blueprint(db, scope, run_id, &agent, reply, Utc::now()),
        }
    })
}

// ---------------------------------------------------------------------------
// Outbox worker

/// The side effects the outbox performs. Each must be safe to repeat for the
/// same row: the outbox delivers at least once.
pub trait OutboxEffects {
    fn run_changed(&self, changed: wire::FactoryRunChanged);
    fn decision_created(&self, created: wire::FactoryDecisionCreated);
    /// The Notes page carrying `tag`, if one exists.
    fn find_note(&self, tag: &str) -> Result<Option<String>, BridgeError>;
    /// Create a Notes page carrying `tag`; returns its id.
    fn create_note(&self, title: &str, markdown: &str, tag: &str) -> Result<String, BridgeError>;
}

struct CoreEffects<'a>(&'a BridgeCore);

impl OutboxEffects for CoreEffects<'_> {
    fn run_changed(&self, changed: wire::FactoryRunChanged) {
        self.0.events.publish(CoreEvent::FactoryRunChanged(changed));
    }

    fn decision_created(&self, created: wire::FactoryDecisionCreated) {
        self.0.events.publish(CoreEvent::FactoryDecisionCreated(created));
    }

    fn find_note(&self, tag: &str) -> Result<Option<String>, BridgeError> {
        let filter = crate::notes::service::ListFilter {
            tags: vec![tag.to_owned()],
            include_archived: true,
            limit: Some(1),
            ..Default::default()
        };
        Ok(self.0.notes.list(&filter)?.into_iter().next().map(|note| note.id))
    }

    fn create_note(&self, title: &str, markdown: &str, tag: &str) -> Result<String, BridgeError> {
        let page = crate::notes::service::CreatePage {
            title: Some(title.to_owned()),
            content: Some(markdown.to_owned()),
            tags: vec!["factory".into(), tag.to_owned()],
            ..Default::default()
        };
        Ok(self.0.notes.create(page, NOTES_ACTOR)?.id)
    }
}

/// The tag that marks a revision's Notes page, so a retry finds the page a
/// crashed attempt already made instead of making a second one.
pub fn note_tag(revision_id: &str) -> String {
    format!("factory-revision-{}", revision_id.to_lowercase())
}

/// A page title from a revision's Markdown heading, at most 80 characters.
pub fn note_title(markdown: &str) -> String {
    let heading = markdown.lines().next().unwrap_or_default().trim_start_matches('#').trim();
    let title: String = heading.chars().take(80).collect();
    if title.is_empty() {
        "Factory revision".to_owned()
    } else {
        title
    }
}

fn payload_str<'a>(payload: &'a Value, field: &str) -> Result<&'a str, BridgeError> {
    payload
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| BridgeError::Invalid(format!("outbox payload has no {field}")))
}

/// Perform one claimed row's side effect. Idempotent per row.
pub fn handle_outbox_item<D: Deref<Target = Connection>>(
    lock: &dyn Fn() -> D,
    effects: &dyn OutboxEffects,
    item: &OutboxItem,
) -> Result<(), BridgeError> {
    let scope = item.scope();
    match item.kind.as_str() {
        store::OUTBOX_NOTIFY_RUN_CHANGED => {
            let run_id = payload_str(&item.payload, "runId")?;
            let run = store::get_run(&lock(), &scope, run_id)?;
            if let Some(run) = run {
                effects.run_changed(wire::FactoryRunChanged {
                    run_id: run.id,
                    initiative_id: run.initiative_id,
                    stage: run.stage,
                    overlay: run.overlay,
                });
            }
            Ok(())
        }
        store::OUTBOX_NOTIFY_DECISION_CREATED => {
            effects.decision_created(wire::FactoryDecisionCreated {
                decision_id: payload_str(&item.payload, "decisionId")?.to_owned(),
                run_id: payload_str(&item.payload, "runId")?.to_owned(),
            });
            Ok(())
        }
        store::OUTBOX_MATERIALIZE_NOTE => {
            let revision_id = payload_str(&item.payload, "revisionId")?;
            let revision = store::get_revision(&lock(), &scope, revision_id)?;
            let Some(revision) = revision.filter(|revision| revision.notes_page_id.is_none()) else {
                return Ok(());
            };
            let tag = note_tag(&revision.id);
            let page = match effects.find_note(&tag)? {
                Some(page) => page,
                None => effects.create_note(&note_title(&revision.markdown), &revision.markdown, &tag)?,
            };
            store::set_revision_note(&lock(), &scope, &revision.id, &page)?;
            Ok(())
        }
        other => Err(BridgeError::Invalid(format!("unknown outbox kind {other}"))),
    }
}

/// What one drain did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DrainReport {
    pub done: usize,
    pub retried: usize,
    pub dead: usize,
    /// Rows whose lease was taken over while this worker ran them.
    pub lost: usize,
}

/// Claim due rows as `worker`, perform each, and ack or retry it. The lock
/// is never held while an effect runs.
pub fn drain_outbox<D: Deref<Target = Connection>>(
    lock: &dyn Fn() -> D,
    effects: &dyn OutboxEffects,
    worker: &str,
    now: DateTime<Utc>,
) -> Result<DrainReport, FactoryError> {
    let claimed = store::claim_due(&lock(), worker, now, Duration::seconds(OUTBOX_LEASE_SECONDS), OUTBOX_BATCH)?;
    let mut report = DrainReport::default();
    for item in claimed {
        let outcome = handle_outbox_item(lock, effects, &item);
        let db = lock();
        let settled = match outcome {
            Ok(()) => store::ack(&db, &item.id, worker, item.attempts, now).map(|()| report.done += 1),
            Err(error) => store::retry_later(&db, &item.id, worker, item.attempts, &error.to_string(), now).map(|status| {
                if status == OutboxStatus::Dead {
                    report.dead += 1;
                } else {
                    report.retried += 1;
                }
            }),
        };
        match settled {
            Ok(()) => {}
            Err(FactoryError::LeaseLost) => report.lost += 1,
            Err(error) => return Err(error),
        }
    }
    Ok(report)
}

/// This process's outbox worker id. A restarted daemon gets a new one, so
/// its claims never pass the fence of the process that died.
pub fn worker_id() -> &'static str {
    static ID: OnceLock<String> = OnceLock::new();
    ID.get_or_init(|| format!("outbox:{}:{}", std::process::id(), uuid::Uuid::now_v7()))
}

/// Drain the outbox for `core` once.
pub fn drain(core: &BridgeCore) -> Result<DrainReport, FactoryError> {
    drain_outbox(&|| lock(core), &CoreEffects(core), worker_id(), Utc::now())
}

fn drain_logged(core: &BridgeCore) {
    if let Err(error) = drain(core) {
        eprintln!("bridge factory: outbox drain failed: {error}");
    }
}

/// Drain the outbox now and then every few seconds, so rows left behind by a
/// daemon that died are finished once their leases run out.
pub fn start_outbox_maintenance(core: Arc<BridgeCore>) {
    std::thread::spawn(move || loop {
        drain_logged(&core);
        std::thread::sleep(std::time::Duration::from_secs(OUTBOX_POLL_SECONDS));
    });
}

#[cfg(test)]
mod tests;
