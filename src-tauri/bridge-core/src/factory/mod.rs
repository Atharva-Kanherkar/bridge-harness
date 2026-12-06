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

pub mod admission;
pub mod analytics;
pub mod attestation;
pub mod audit_export;
pub mod blueprint;
pub mod budget;
pub mod cockpit;
pub mod canonical;
pub mod codeowners;
pub mod autonomy;
pub mod config_toml;
pub mod dag;
pub mod egress;
pub mod evidence_scrub;
pub mod evidence_vault;
pub mod egress_proxy;
pub mod git_gateway;
pub mod git_tokens;
pub mod holdouts;
pub mod intake;
pub mod lessons;
pub mod integrator;
pub mod key_file;
pub mod scheduler;
pub mod machine;
pub mod org_policy;
pub mod policy_merge;
pub mod proof;
pub mod proposal;
pub mod roles;
pub mod routing;
pub mod runner_agent;
pub mod sandbox;
pub mod sandbox_container;
pub mod sandbox_remote;
pub mod sandbox_service;
pub mod store;
pub mod test_mutation;
pub mod verify;
#[cfg(test)]
mod test_git;

use std::ops::Deref;
use std::sync::{Arc, Condvar, Mutex, OnceLock, PoisonError};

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
/// Batches one drain takes before yielding, so a backlog drains without one
/// pass holding the worker forever.
const OUTBOX_MAX_BATCHES: usize = 16;
/// How long an idle worker waits before looking for rows whose lease ran out.
const OUTBOX_POLL_SECONDS: u64 = 5;
/// How long finished rows are kept before they are pruned.
const OUTBOX_KEEP_DONE_DAYS: i64 = 7;
/// How often a signed-in person's Factory cards are synced with Bridge Cloud.
const CLOUD_SYNC_SECONDS: u64 = 60;
/// The Notes actor a materialized revision is written as.
const NOTES_ACTOR: &str = "agent:factory";

/// Whose rows a person's solo runs are: the personal owner Bridge Cloud gave
/// the signed-in person (its organization when the company manages them),
/// or [`LOCAL_PERSONAL_OWNER`] with no organization while signed out. A
/// signed-in person whose personal owner has not synced yet gets
/// `owner_pending` rather than the signed-out owner, so their runs never land
/// where another account would see them.
pub fn personal_scope(db: &Connection) -> Result<(OwnerScope, Actor), FactoryError> {
    let Some(user) = crate::bridge_account::stored_user(db)? else {
        return Ok((OwnerScope::new(LOCAL_PERSONAL_OWNER, None), Actor::Person(LOCAL_PERSON.into())));
    };
    let personal = crate::cloud_sync::store::list_owners(db, &user.id)?.into_iter().find(|owner| owner.kind == "person");
    let Some(owner) = personal else {
        return Err(FactoryError::OwnerPending);
    };
    Ok((OwnerScope::new(owner.owner_id, owner.org_id), Actor::Person(user.id)))
}

fn lock(core: &BridgeCore) -> crate::runtime::DbGuard<'_> {
    core.db.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Run `body` with the database and the caller's personal scope, then wake
/// the outbox worker. The worker performs the change's side effects on its
/// own thread, so a call never waits on them.
fn with_personal<T>(
    core: &BridgeCore,
    body: impl FnOnce(&Connection, &OwnerScope, &Actor) -> Result<T, FactoryError>,
) -> Result<T, FactoryError> {
    let result = {
        let db = lock(core);
        let (scope, actor) = personal_scope(&db)?;
        body(&db, &scope, &actor)
    };
    // A refusal is audited and may queue nothing, but waking costs one read.
    core.factory_outbox.wake();
    result
}

fn read_personal<T>(core: &BridgeCore, body: impl FnOnce(&Connection, &OwnerScope) -> Result<T, FactoryError>) -> Result<T, FactoryError> {
    let db = lock(core);
    let (scope, _) = personal_scope(&db)?;
    body(&db, &scope)
}

fn require<T>(value: Option<T>, what: &'static str) -> Result<T, FactoryError> {
    value.ok_or(FactoryError::NotFound { what })
}

pub fn create_initiative(
    core: &BridgeCore,
    params: &wire::InitiativeCreateParams,
) -> Result<wire::InitiativeCreateResult, FactoryError> {
    with_personal(core, |db, scope, actor| {
        let initiative = store::create_initiative(db, scope, actor, &params.title, &params.goal, params.budget_usd_cents, Utc::now())?;
        Ok(wire::InitiativeCreateResult { initiative })
    })
}

pub fn list_initiatives(
    core: &BridgeCore,
    params: &wire::InitiativeListParams,
) -> Result<wire::InitiativeListResult, FactoryError> {
    read_personal(core, |db, scope| {
        Ok(wire::InitiativeListResult { initiatives: store::list_initiatives(db, scope, params.include_archived)? })
    })
}

pub fn read_initiative(
    core: &BridgeCore,
    params: &wire::InitiativeGetParams,
) -> Result<wire::InitiativeGetResult, FactoryError> {
    read_personal(core, |db, scope| {
        let initiative = require(store::get_initiative(db, scope, &params.initiative_id)?, "initiative")?;
        let runs = store::list_runs(db, scope, Some(&initiative.id), true)?;
        Ok(wire::InitiativeGetResult { initiative, runs })
    })
}

/// Start a run under the platform policy and, in an owner an organization
/// governs, its locked Factory rules. Team and repo layers join the merge
/// when those policies exist.
pub fn start_run(core: &BridgeCore, params: &wire::RunStartParams) -> Result<wire::FactoryRunResult, FactoryError> {
    with_personal(core, |db, scope, actor| {
        let layers: Vec<policy_merge::PolicyLayer> = match actor {
            Actor::Person(person) => org_policy::locked_org_layer(db, scope, person)?.into_iter().collect(),
            _ => Vec::new(),
        };
        let request = store::StartRun {
            initiative_id: params.initiative_id.clone(),
            autonomy_tier: Some(params.autonomy_tier),
            project_id: params.project_id.clone(),
            trail_id: params.trail_id.clone(),
            workflow_ref: params.workflow_ref.clone(),
            budget_usd_cents: params.budget_usd_cents,
            budget_tokens: params.budget_tokens,
            budget_runtime_seconds: params.budget_runtime_seconds,
            base_branch: params.base_branch.clone(),
        };
        Ok(wire::FactoryRunResult { run: store::start_run(db, scope, actor, &request, &layers, Utc::now())? })
    })
}

pub fn read_run(core: &BridgeCore, params: &wire::RunGetParams) -> Result<wire::RunGetResult, FactoryError> {
    read_personal(core, |db, scope| {
        let run = require(store::get_run(db, scope, &params.run_id)?, "run")?;
        Ok(wire::RunGetResult {
            revisions: store::list_revisions(db, scope, &run.id)?,
            tasks: store::list_tasks(db, scope, &run.id)?,
            decisions: store::list_decisions(db, scope, &run.id)?,
            run,
        })
    })
}

/// `factory/run_cockpit`: the run with its tasks, lanes, stage routes, spend
/// and open decisions. The adapter catalog is read before the lock.
pub fn run_cockpit(core: &BridgeCore, params: &wire::RunCockpitParams) -> Result<wire::RunCockpitResult, FactoryError> {
    let descriptors = core.adapter_registry.descriptors();
    read_personal(core, |db, scope| cockpit::cockpit(db, scope, &params.run_id, &descriptors, Utc::now()))
}

/// `factory/task_log`: one page of a task's log.
pub fn task_log(core: &BridgeCore, params: &wire::TaskLogParams) -> Result<wire::TaskLogResult, FactoryError> {
    read_personal(core, |db, scope| cockpit::task_log(db, scope, params))
}

/// `factory/holdout_list`: summaries only; a holdout's files and command
/// never leave `factory/holdout_get`.
pub fn list_holdouts(core: &BridgeCore, params: &wire::HoldoutListParams) -> Result<wire::HoldoutListResult, FactoryError> {
    read_personal(core, |db, scope| Ok(wire::HoldoutListResult { holdouts: store::list_holdouts(db, scope, params.repo_id.as_deref())? }))
}

pub fn read_holdout(core: &BridgeCore, params: &wire::HoldoutGetParams) -> Result<wire::HoldoutGetResult, FactoryError> {
    read_personal(core, |db, scope| Ok(wire::HoldoutGetResult { holdout: require(store::get_holdout(db, scope, &params.id)?, "holdout")? }))
}

pub fn put_holdout(core: &BridgeCore, params: &wire::HoldoutPutParams) -> Result<wire::HoldoutPutResult, FactoryError> {
    with_personal(core, |db, scope, actor| Ok(wire::HoldoutPutResult { holdout: store::put_holdout(db, scope, params, actor, Utc::now())? }))
}

pub fn delete_holdout(core: &BridgeCore, params: &wire::HoldoutDeleteParams) -> Result<wire::HoldoutDeleteResult, FactoryError> {
    with_personal(core, |db, scope, actor| Ok(wire::HoldoutDeleteResult { deleted: store::delete_holdout(db, scope, &params.id, actor, Utc::now())? }))
}

pub fn list_gates(core: &BridgeCore, params: &wire::GateListParams) -> Result<wire::GateListResult, FactoryError> {
    read_personal(core, |db, scope| Ok(wire::GateListResult { gates: store::list_gates(db, scope, params.repo_id.as_deref())? }))
}

pub fn put_gate(core: &BridgeCore, params: &wire::GatePutParams) -> Result<wire::GatePutResult, FactoryError> {
    with_personal(core, |db, scope, actor| Ok(wire::GatePutResult { gate: store::put_gate(db, scope, params, actor, Utc::now())? }))
}

pub fn delete_gate(core: &BridgeCore, params: &wire::GateDeleteParams) -> Result<wire::GateDeleteResult, FactoryError> {
    with_personal(core, |db, scope, actor| Ok(wire::GateDeleteResult { deleted: store::delete_gate(db, scope, &params.id, actor, Utc::now())? }))
}

/// `factory/verification_get`: the checks on a task's commit (its head by
/// default), the signals raised, its attestation and the last remediation.
pub fn verification(core: &BridgeCore, params: &wire::VerificationGetParams) -> Result<wire::VerificationGetResult, FactoryError> {
    if params.commit_sha.as_deref().is_some_and(|sha| !store::is_commit_sha(sha)) {
        return Err(FactoryError::Invalid("A commit is a full lowercase commit SHA.".into()));
    }
    read_personal(core, |db, scope| {
        let task = require(store::get_task(db, scope, &params.task_id)?, "task")?;
        let remediation = store::remediation(db, scope, &task.id)?;
        let Some(commit) = params.commit_sha.clone().or(task.head_sha) else {
            return Ok(wire::VerificationGetResult { commit_sha: None, checks: Vec::new(), signals: Vec::new(), attestation: None, remediation });
        };
        let checks = store::list_checks(db, scope, &task.id, &commit)?;
        let signals = checks
            .iter()
            .filter(|check| check.kind == wire::FactoryCheckKind::Signal && check.status == wire::FactoryCheckStatus::Failed)
            .map(|check| check.name.clone())
            .collect();
        let attestation = store::attestation_for(db, scope, &task.id, &commit)?;
        Ok(wire::VerificationGetResult { commit_sha: Some(commit), checks, signals, attestation, remediation })
    })
}

/// `factory/attestation_verify`: check a stored attestation's signature
/// against this Bridge's key and the commit it names. The key is read after
/// the database lock is released.
pub fn verify_attestation(core: &BridgeCore, params: &wire::AttestationVerifyParams) -> Result<wire::AttestationVerifyResult, FactoryError> {
    let (summary, envelope) = read_personal(core, |db, scope| require(store::get_attestation(db, scope, &params.attestation_id)?, "attestation"))?;
    let checked = check_signature(core, &summary, &envelope)?;
    Ok(wire::AttestationVerifyResult {
        valid: checked.is_ok(),
        stale: summary.stale,
        reason: checked.err(),
        commit_sha: summary.commit_sha,
        payload_sha256: summary.payload_sha256,
        key_id: summary.key_id,
        statement: attestation::decode_statement(&envelope),
    })
}

/// Check a stored attestation's signature against this Bridge's key and the
/// commit it names. `Err` carries why it does not hold.
fn check_signature(core: &BridgeCore, summary: &wire::FactoryAttestationSummary, envelope: &str) -> Result<Result<(), String>, FactoryError> {
    let key = attestation::AttestationKey::load(&core.database_path.with_file_name(attestation::KEY_FILE))
        .map_err(|error| FactoryError::Invalid(error.to_string()))?;
    Ok(match &key {
        None => Err("This Bridge has no attestation key, so it cannot check the signature.".to_owned()),
        Some(key) => attestation::verify(envelope, &key.verifying_key(), &summary.commit_sha).and_then(|_| {
            match attestation::payload_digest(envelope) {
                Some(digest) if digest == summary.payload_sha256 => Ok(()),
                _ => Err("The envelope does not hold the payload that was stored.".to_owned()),
            }
        }),
    })
}

/// `factory/proof_get`: what the Proof page shows for one commit of a task.
/// Without a commit, the commit of the task's newest attestation, else its
/// head. The attestation is stale when its commit is not the task's head.
pub fn proof(core: &BridgeCore, params: &wire::ProofGetParams) -> Result<wire::ProofGetResult, FactoryError> {
    if params.commit_sha.as_deref().is_some_and(|sha| !store::is_commit_sha(sha)) {
        return Err(FactoryError::Invalid("A commit is a full lowercase commit SHA.".into()));
    }
    let now = Utc::now();
    let (mut result, envelope) = read_personal(core, |db, scope| {
        let task = require(store::get_task(db, scope, &params.task_id)?, "task")?;
        let commit = match &params.commit_sha {
            Some(commit) => Some(commit.clone()),
            None => store::latest_attestation(db, scope, &task.id)?.map(|attestation| attestation.commit_sha).or_else(|| task.head_sha.clone()),
        };
        let (checks, attestation, artifacts) = match &commit {
            Some(commit) => (
                store::list_checks(db, scope, &task.id, commit)?,
                store::attestation_for(db, scope, &task.id, commit)?,
                store::list_evidence(db, scope, &task.id, commit)?
                    .into_iter()
                    .filter(|artifact| artifact.expires_at.as_str() > store::stamp(now).as_str())
                    .collect(),
            ),
            None => (Vec::new(), None, Vec::new()),
        };
        let envelope = match &attestation {
            Some(summary) => store::get_attestation(db, scope, &summary.id)?.map(|(_, envelope)| envelope),
            None => None,
        };
        let signals = checks
            .iter()
            .filter(|check| check.kind == wire::FactoryCheckKind::Signal && check.status == wire::FactoryCheckStatus::Failed)
            .map(|check| check.name.clone())
            .collect();
        let stale = attestation.as_ref().is_some_and(|summary| summary.stale || task.head_sha.as_deref() != Some(summary.commit_sha.as_str()));
        let pr_head_sha = task.pr_number.and(task.head_sha.clone());
        let result = wire::ProofGetResult { task, commit_sha: commit, checks, signals, attestation, attestation_valid: None, stale, pr_head_sha, artifacts };
        Ok((result, envelope))
    })?;
    if let (Some(summary), Some(envelope)) = (&result.attestation, &envelope) {
        result.attestation_valid = Some(check_signature(core, summary, envelope)?.is_ok());
    }
    Ok(result)
}

/// `factory/evidence_get`: an artifact's scrubbed bytes from the local vault.
pub fn read_evidence(core: &BridgeCore, params: &wire::EvidenceGetParams) -> Result<wire::EvidenceGetResult, FactoryError> {
    use base64::Engine as _;
    let vault = evidence_vault::LocalEncryptedVault::beside(&core.database_path);
    let (artifact, bytes) = read_personal(core, |db, scope| vault.read(db, scope, &params.artifact_id, Utc::now()))?;
    Ok(wire::EvidenceGetResult {
        content_type: artifact.content_type.clone(),
        data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
        artifact,
    })
}

/// `factory/evidence_link`: a Bridge Cloud link to an uploaded artifact,
/// valid for at most 15 minutes. `evidence_local_only` for one that is not
/// in Bridge Cloud, or when Bridge Cloud is not in use here.
pub fn link_evidence(core: &Arc<BridgeCore>, params: &wire::EvidenceLinkParams) -> Result<wire::EvidenceLinkResult, FactoryError> {
    use crate::cloud_sync::evidence::{self as cloud, Link};
    let (scope, artifact) = read_personal(core, |db, scope| Ok((scope.clone(), require(store::get_evidence(db, scope, &params.artifact_id)?, "artifact")?)))?;
    if artifact.expires_at.as_str() <= store::stamp(Utc::now()).as_str() {
        return Err(FactoryError::EvidenceExpired);
    }
    if artifact.remote != wire::FactoryEvidenceRemote::Uploaded {
        return Err(FactoryError::EvidenceLocalOnly);
    }
    match cloud::link(core, &scope.owner_id, &artifact.sha256).map_err(|error| FactoryError::Invalid(error.to_string()))? {
        Some(Link::Url { url, expires_at }) => Ok(wire::EvidenceLinkResult { url, expires_at }),
        None => Err(FactoryError::EvidenceLocalOnly),
        Some(Link::Refused(refusal)) if refusal.status == 410 => Err(FactoryError::EvidenceExpired),
        Some(Link::Refused(refusal)) if refusal.status == 404 => Err(FactoryError::EvidenceLocalOnly),
        Some(Link::Refused(refusal)) => Err(FactoryError::Invalid(format!("Bridge Cloud refused the link ({}).", refusal.code))),
    }
}

/// `factory/sandbox_preflight`: each sandbox provider's readiness and, with
/// a `runId`, whether that run may use it. Nothing is audited. The run is
/// read under the database lock; the engine is asked after it is released.
pub fn sandbox_preflight(core: &BridgeCore, params: &wire::SandboxPreflightParams) -> Result<wire::SandboxPreflightResult, FactoryError> {
    let record = match &params.run_id {
        Some(run_id) => Some(read_personal(core, |db, scope| require(store::get_run_record(db, scope, run_id)?, "run"))?),
        None => None,
    };
    let decide = record.as_ref().map(|record| {
        move |kind: sandbox::SandboxProviderKind| {
            admission::decide_provider(kind, record.run.autonomy_tier, record.run.org_id.is_some(), &record.policy)
        }
    });
    let service = core
        .factory_sandboxes
        .get_or_init(|| Arc::new(sandbox_service::SandboxService::for_host(&core.database_path, &core.worktrees)));
    Ok(service.preflight(params.provider, decide.as_ref().map(|decide| decide as &dyn Fn(_) -> _)))
}

pub fn list_runs(core: &BridgeCore, params: &wire::RunListParams) -> Result<wire::RunListResult, FactoryError> {
    read_personal(core, |db, scope| {
        Ok(wire::RunListResult {
            runs: store::list_runs(db, scope, params.initiative_id.as_deref(), params.include_finished)?,
        })
    })
}

fn command(core: &BridgeCore, run_id: &str, command: RunCommand) -> Result<wire::FactoryRunResult, FactoryError> {
    with_personal(core, |db, scope, actor| {
        Ok(wire::FactoryRunResult { run: store::apply_command(db, scope, run_id, actor, &command, Utc::now())? })
    })
}

pub fn pause_run(core: &BridgeCore, params: &wire::RunPauseParams) -> Result<wire::FactoryRunResult, FactoryError> {
    command(core, &params.run_id, RunCommand::Pause)
}

pub fn resume_run(core: &BridgeCore, params: &wire::RunResumeParams) -> Result<wire::FactoryRunResult, FactoryError> {
    command(core, &params.run_id, RunCommand::Resume)
}

pub fn stop_run(core: &BridgeCore, params: &wire::RunStopParams) -> Result<wire::FactoryRunResult, FactoryError> {
    command(core, &params.run_id, RunCommand::Stop)
}

pub fn approve_blueprint(
    core: &BridgeCore,
    params: &wire::BlueprintApproveParams,
) -> Result<wire::BlueprintApproveResult, FactoryError> {
    with_personal(core, |db, scope, actor| {
        let (run, tasks) =
            store::approve_blueprint(db, scope, &params.run_id, &params.revision_id, &params.expected_sha256, actor, Utc::now())?;
        Ok(wire::BlueprintApproveResult { run, tasks })
    })
}

pub fn resolve_decision(
    core: &BridgeCore,
    params: &wire::DecisionResolveParams,
) -> Result<wire::DecisionResolveResult, FactoryError> {
    with_personal(core, |db, scope, actor| {
        Ok(wire::DecisionResolveResult {
            decision: store::resolve_decision(db, scope, &params.decision_id, &params.answer, actor, Utc::now())?,
        })
    })
}

fn parse_time(value: &str, what: &str) -> Result<chrono::DateTime<Utc>, FactoryError> {
    chrono::DateTime::parse_from_rfc3339(value.trim())
        .map(|at| at.with_timezone(&Utc))
        .map_err(|_| FactoryError::Invalid(format!("{what} is not an RFC 3339 time.")))
}

pub fn snooze_decision(core: &BridgeCore, params: &wire::DecisionSnoozeParams) -> Result<wire::FactoryDecisionResult, FactoryError> {
    let until = parse_time(&params.until, "until")?;
    with_personal(core, |db, scope, actor| {
        Ok(wire::FactoryDecisionResult { decision: store::snooze_decision(db, scope, &params.decision_id, until, actor, Utc::now())? })
    })
}

pub fn escalate_decision(core: &BridgeCore, params: &wire::DecisionEscalateParams) -> Result<wire::FactoryDecisionResult, FactoryError> {
    with_personal(core, |db, scope, actor| {
        Ok(wire::FactoryDecisionResult { decision: store::escalate_decision(db, scope, &params.decision_id, actor, Utc::now())? })
    })
}

/// Everything waiting on the person: decision cards, Blueprints and pull
/// requests ready to merge.
pub fn inbox(core: &BridgeCore, params: &wire::InboxParams) -> Result<wire::InboxResult, FactoryError> {
    let db = lock(core);
    let (scope, actor) = personal_scope(&db)?;
    let repo = params.repo_id.as_deref().map(str::trim).filter(|repo| !repo.is_empty());
    Ok(wire::InboxResult { cards: store::inbox(&db, &scope, &actor, repo, Utc::now())? })
}

pub fn analytics_get(core: &BridgeCore, params: &wire::AnalyticsGetParams) -> Result<wire::AnalyticsGetResult, FactoryError> {
    read_personal(core, |db, scope| analytics::analytics(db, scope, params))
}

/// The person's audit log, verified end to end, in the format asked for.
/// The export is itself audited.
/// A project's `.bridge/factory.toml`, parsed, when it has one. A file that
/// is not a regular file, is too large or does not parse refuses.
fn project_factory_file(db: &Connection, project_id: &str) -> Result<Option<config_toml::FactoryFile>, FactoryError> {
    autonomy::project_file(db, project_id)
}

/// Take an engineering signal: coalesce it, defer it, or start a run for it
/// under the project's factory file and the organization's locked rules.
pub fn signal_submit(core: &BridgeCore, params: &wire::SignalSubmitParams) -> Result<wire::SignalSubmitResult, FactoryError> {
    with_personal(core, |db, scope, actor| {
        let file = match params.project_id.as_deref() {
            Some(project_id) => project_factory_file(db, project_id)?,
            None => None,
        };
        let now = Utc::now();
        let claimed = intake::claim(db, scope, &actor.label(), params, now)?;
        let mut result = claimed.result;
        let Some(start) = claimed.start else { return Ok(result) };
        let mut layers: Vec<policy_merge::PolicyLayer> = match actor {
            Actor::Person(person) => org_policy::locked_org_layer(db, scope, person)?.into_iter().collect(),
            _ => Vec::new(),
        };
        layers.extend(file.as_ref().map(config_toml::FactoryFile::repo_layer));
        let initiative = store::create_initiative(db, scope, actor, &start.title, &start.goal, file.as_ref().and_then(|file| file.budget.max_usd_cents), now)?;
        let request = intake::run_request(file.as_ref(), initiative.id, params.project_id.clone(), start.workflow);
        let run = store::start_run(db, scope, actor, &request, &layers, now)?;
        intake::record_run(db, scope, &start.signal_id, &run.id, now)?;
        result.run_id = Some(run.id);
        Ok(result)
    })
}

/// Check a `.bridge/factory.toml` text against the caller's locked
/// organization rules. Stores nothing.
pub fn config_validate(core: &BridgeCore, params: &wire::ConfigValidateParams) -> Result<wire::ConfigValidateResult, FactoryError> {
    let db = lock(core);
    let (scope, actor) = personal_scope(&db)?;
    let org = match &actor {
        Actor::Person(person) => org_policy::locked_org_layer(&db, &scope, person)?,
        _ => None,
    };
    Ok(config_toml::validate(&params.text, org.as_ref()))
}

/// `factory/merge_eligibility`: whether a task may merge at L3, with every
/// reason it may not; with `enqueue`, queue it when it may and audit either way.
pub fn merge_eligibility(core: &BridgeCore, params: &wire::MergeEligibilityParams) -> Result<wire::MergeEligibilityResult, FactoryError> {
    autonomy::check_paths(&params.paths)?;
    let now = Utc::now();
    let (task, run_tier, limits, file, checks, attestation, envelope, actor) = {
        let db = lock(core);
        let (scope, actor) = personal_scope(&db)?;
        let task = require(store::get_task(&db, &scope, &params.task_id)?, "task")?;
        let record = store::get_run_record(&db, &scope, &task.run_id)?.ok_or(FactoryError::NotFound { what: "run" })?;
        if record.snapshot().is_terminal() {
            return Err(machine::Rejection::RunTerminal.into());
        }
        let file = match record.run.project_id.as_deref() {
            Some(project_id) => autonomy::project_file(&db, project_id)?,
            None => None,
        };
        let org = match &actor {
            Actor::Person(person) => org_policy::locked_org_layer(&db, &record.scope(), person)?,
            _ => None,
        };
        let layers: Vec<policy_merge::PolicyLayer> = org.iter().cloned().chain(file.as_ref().map(config_toml::FactoryFile::repo_layer)).collect();
        let current = policy_merge::merge(&layers).map_err(|error| FactoryError::FactoryFileInvalid { problems: 1, first: error.to_string() })?;
        let limits = autonomy::Limits::new(&record.policy, &current, org.as_ref());
        let checks = match &task.head_sha {
            Some(head) => store::list_checks(&db, &scope, &task.id, head)?,
            None => Vec::new(),
        };
        let attestation = store::latest_attestation(&db, &scope, &task.id)?;
        let envelope = match &attestation {
            Some(summary) => store::get_attestation(&db, &scope, &summary.id)?.map(|(_, envelope)| envelope),
            None => None,
        };
        (task, record.run.autonomy_tier, limits, file, checks, attestation, envelope, actor)
    };
    let attestation_valid = match (&attestation, &envelope) {
        (Some(summary), Some(envelope)) => check_signature(core, summary, envelope)?.is_ok(),
        _ => false,
    };
    let facts = autonomy::Facts {
        task: &task,
        run_tier,
        limits,
        file: file.as_ref(),
        paths: &params.paths,
        checks: &checks,
        attestation: attestation.as_ref(),
        attestation_valid,
    };
    let refusals = autonomy::eligibility(&facts);
    let enqueued = if params.enqueue {
        let db = lock(core);
        let (scope, _) = personal_scope(&db)?;
        autonomy::record_answer(&db, &scope, &task.id, task.head_sha.as_deref(), &params.paths, &refusals, &actor.label(), now)?
    } else {
        false
    };
    Ok(wire::MergeEligibilityResult { eligible: refusals.is_empty(), refusals, head_sha: task.head_sha, enqueued })
}

/// `factory/watch_alert`: an alert from production for L4's watches.
pub fn watch_alert(core: &BridgeCore, params: &wire::WatchAlertParams) -> Result<wire::WatchAlertResult, FactoryError> {
    let db = lock(core);
    let (scope, _) = personal_scope(&db)?;
    autonomy::watch_alert(&db, &scope, params, Utc::now())
}

/// `factory/lesson_submit`: take a lesson an agent proposed from repeated
/// failures, or refuse it with a code.
pub fn lesson_submit(core: &BridgeCore, params: &wire::LessonSubmitParams) -> Result<wire::LessonSubmitResult, FactoryError> {
    with_personal(core, |db, scope, actor| {
        let file = match params.project_id.as_deref() {
            Some(project_id) => autonomy::project_file(db, project_id)?,
            None => None,
        };
        lessons::submit(db, scope, &actor.label(), params, file.as_ref(), Utc::now())
    })
}

/// `factory/lessons_list`: a repository's lessons and recurring failures.
pub fn lessons_list(core: &BridgeCore, params: &wire::LessonsListParams) -> Result<wire::LessonsListResult, FactoryError> {
    read_personal(core, |db, scope| Ok(wire::LessonsListResult { lessons: lessons::list_lessons(db, scope, &params.repo_id)?, recurring: lessons::recurring(db, scope, &params.repo_id)? }))
}

pub fn audit_export(core: &BridgeCore, params: &wire::AuditExportParams) -> Result<wire::AuditExportResult, FactoryError> {
    with_personal(core, |db, scope, actor| audit_export::export(db, scope, &actor.label(), params, Utc::now()))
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
) -> Result<wire::FactoryRevision, FactoryError> {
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
    /// Remove a page this worker created but could not record, because its
    /// claim was taken over or another attempt recorded a page first.
    fn discard_note(&self, page_id: &str) -> Result<(), BridgeError>;
    /// Tell verifiers a rebased task needs verifying again.
    fn verification_requested(&self, requested: wire::FactoryVerificationRequested);
    /// Point pull request `number` in `repo` at `base`. Repeating it is
    /// harmless: GitHub accepts the base a pull request already has.
    fn retarget_pull_request(&self, repo: &git_tokens::RepoSlug, number: u64, base: &str) -> Result<(), BridgeError>;
    /// Upload a stored artifact's scrubbed bytes to Bridge Cloud under
    /// `owner_id`. An error is retried with the outbox's backoff.
    fn upload_evidence(&self, owner_id: &str, artifact: &wire::FactoryEvidence) -> Result<crate::cloud_sync::evidence::Upload, BridgeError>;
    /// Queue pull request `number` for merging at `head_sha`, if GitHub
    /// shows it open there touching only `paths`.
    fn enqueue_pull_request(&self, repo: &git_tokens::RepoSlug, number: u64, head_sha: &str, paths: &[String]) -> Result<git_tokens::MergeQueue, BridgeError>;
    /// Open (or find, by `marker`) a pull request reverting merged `number`.
    fn revert_pull_request(&self, repo: &git_tokens::RepoSlug, number: u64, marker: &str, title: &str, body: &str) -> Result<git_tokens::Revert, BridgeError>;
    /// Open (or find) a pull request adding `path` on `branch`; returns its
    /// number and URL.
    fn open_file_pull_request(&self, repo: &git_tokens::RepoSlug, branch: &str, path: &str, content: &str, title: &str, body: &str) -> Result<(u64, String), BridgeError>;
}

fn github_app(what: &str) -> Result<git_tokens::GithubAppMinter, BridgeError> {
    let failed = |error: git_tokens::TokenError| BridgeError::Invalid(format!("{what} failed: {error}"));
    let config = git_tokens::GithubAppConfig::from_env(|key| std::env::var(key).ok())
        .ok_or_else(|| BridgeError::Invalid(format!("The Factory GitHub App is not set up, so {what} cannot happen.")))?
        .map_err(failed)?;
    git_tokens::GithubAppMinter::new(config).map_err(failed)
}

struct CoreEffects<'a>(&'a Arc<BridgeCore>);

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

    fn discard_note(&self, page_id: &str) -> Result<(), BridgeError> {
        self.0.notes.delete(page_id, NOTES_ACTOR)
    }

    fn verification_requested(&self, requested: wire::FactoryVerificationRequested) {
        self.0.events.publish(CoreEvent::FactoryVerificationRequested(requested));
    }

    fn upload_evidence(&self, owner_id: &str, artifact: &wire::FactoryEvidence) -> Result<crate::cloud_sync::evidence::Upload, BridgeError> {
        let vault = evidence_vault::LocalEncryptedVault::beside(&self.0.database_path);
        let (stored, _, bytes) = vault.read_for_upload(&lock(self.0), &artifact.id).map_err(|error| BridgeError::Invalid(error.to_string()))?;
        crate::cloud_sync::evidence::upload(self.0, owner_id, &stored, &bytes)
    }

    fn retarget_pull_request(&self, repo: &git_tokens::RepoSlug, number: u64, base: &str) -> Result<(), BridgeError> {
        let failed = |error: git_tokens::TokenError| BridgeError::Invalid(format!("Retargeting pull request #{number} failed: {error}"));
        let config = git_tokens::GithubAppConfig::from_env(|key| std::env::var(key).ok())
            .ok_or_else(|| BridgeError::Invalid("The Factory GitHub App is not set up, so pull requests cannot be retargeted.".into()))?
            .map_err(failed)?;
        git_tokens::GithubAppMinter::new(config).map_err(failed)?.retarget_pull_request(repo, number, base).map_err(failed)
    }

    fn enqueue_pull_request(&self, repo: &git_tokens::RepoSlug, number: u64, head_sha: &str, paths: &[String]) -> Result<git_tokens::MergeQueue, BridgeError> {
        let what = format!("queueing pull request #{number}");
        github_app(&what)?
            .enqueue_pull_request(repo, number, head_sha, paths)
            .map_err(|error| BridgeError::Invalid(format!("{what} failed: {error}")))
    }

    fn revert_pull_request(&self, repo: &git_tokens::RepoSlug, number: u64, marker: &str, title: &str, body: &str) -> Result<git_tokens::Revert, BridgeError> {
        let what = format!("reverting pull request #{number}");
        github_app(&what)?
            .revert_pull_request(repo, number, marker, title, body)
            .map_err(|error| BridgeError::Invalid(format!("{what} failed: {error}")))
    }

    fn open_file_pull_request(&self, repo: &git_tokens::RepoSlug, branch: &str, path: &str, content: &str, title: &str, body: &str) -> Result<(u64, String), BridgeError> {
        let what = "opening a lesson pull request";
        github_app(what)?
            .open_file_pull_request(repo, branch, path, content, title, body)
            .map_err(|error| BridgeError::Invalid(format!("{what} failed: {error}")))
    }
}

/// The tag that marks a revision's Notes page, so a retry finds the page a
/// crashed attempt already made instead of making a second one.
pub fn note_tag(revision_id: &str) -> String {
    format!("factory-revision-{}", revision_id.to_lowercase())
}

/// A page title from a revision's Markdown heading, at most 80 characters.
pub fn note_title(markdown: &str) -> String {
    let line = markdown.lines().next().unwrap_or_default();
    let heading = line.trim_start_matches('#').trim().replace("\\#", "#");
    let title: String = heading.chars().take(80).collect();
    if title.is_empty() {
        "Factory revision".to_owned()
    } else {
        title
    }
}

fn payload_str<'a>(payload: &'a Value, field: &str) -> Result<&'a str, FactoryError> {
    payload
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| FactoryError::Invalid(format!("outbox payload has no {field}")))
}

/// Perform one claimed row's side effect as `worker`. Idempotent per row,
/// and fenced: a worker whose claim was taken over records nothing.
pub fn handle_outbox_item<D: Deref<Target = Connection>>(
    lock: &dyn Fn() -> D,
    effects: &dyn OutboxEffects,
    worker: &str,
    item: &OutboxItem,
) -> Result<(), FactoryError> {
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
            let (page, created) = match effects.find_note(&tag)? {
                Some(page) => (page, false),
                None => (effects.create_note(&note_title(&revision.markdown), &revision.markdown, &tag)?, true),
            };
            let fence = store::OutboxFence { item_id: &item.id, worker, attempt: item.attempts };
            let recorded = store::set_revision_note(&lock(), &scope, &revision.id, &page, fence);
            // A page this attempt made that did not end up on record is an
            // orphan: the claim moved on, or an earlier attempt won.
            if created && !recorded.as_ref().is_ok_and(|kept| *kept == page) {
                effects.discard_note(&page)?;
            }
            recorded.map(|_| ())
        }
        integrator::OUTBOX_REQUEST_VERIFICATION => {
            let task_id = payload_str(&item.payload, "taskId")?;
            let head_sha = payload_str(&item.payload, "headSha")?;
            // Only while the task still waits on that head: a newer rebase
            // asks for its own.
            let task = store::get_task(&lock(), &scope, task_id)?;
            if let Some(task) = task.filter(|task| task.state == machine::TaskState::Verifying && task.head_sha.as_deref() == Some(head_sha)) {
                effects.verification_requested(wire::FactoryVerificationRequested { run_id: task.run_id, task_id: task.id, head_sha: head_sha.to_owned() });
            }
            Ok(())
        }
        integrator::OUTBOX_RETARGET_PULL_REQUEST => {
            let repo = git_tokens::RepoSlug::parse(payload_str(&item.payload, "repo")?).map_err(|error| FactoryError::Invalid(error.to_string()))?;
            let number = item.payload.get("number").and_then(Value::as_u64).filter(|number| *number > 0);
            let number = number.ok_or_else(|| FactoryError::Invalid("outbox payload has no number".into()))?;
            effects.retarget_pull_request(&repo, number, payload_str(&item.payload, "base")?)?;
            Ok(())
        }
        autonomy::OUTBOX_ENQUEUE_MERGE => enqueue_merge(lock, effects, &scope, &item.payload),
        autonomy::OUTBOX_OPEN_ROLLBACK_PR => open_rollback(lock, effects, &scope, &item.payload),
        lessons::OUTBOX_OPEN_LESSON_PR => open_lesson_pr(lock, effects, &scope, &item.payload),
        store::OUTBOX_UPLOAD_EVIDENCE => {
            use crate::cloud_sync::evidence::Upload;
            let id = payload_str(&item.payload, "evidenceId")?;
            // Purged meanwhile, or already up: nothing to do.
            let artifact = store::get_evidence(&lock(), &scope, id)?;
            let Some(artifact) = artifact.filter(|artifact| artifact.remote != wire::FactoryEvidenceRemote::Uploaded) else {
                return Ok(());
            };
            let upload = if scope.owner_id == LOCAL_PERSONAL_OWNER { Upload::KeptLocal } else { effects.upload_evidence(&scope.owner_id, &artifact)? };
            let db = lock();
            let remote = match upload {
                Upload::Uploaded => wire::FactoryEvidenceRemote::Uploaded,
                Upload::KeptLocal => wire::FactoryEvidenceRemote::Local,
                Upload::Refused(code) => {
                    let line = format!("Bridge Cloud refused the artifact {} ({code}); it stays on this Mac.", artifact.name);
                    store::append_task_log(&db, &scope, &artifact.task_id, wire::FactoryLogStream::Verifier, &line, Utc::now())?;
                    wire::FactoryEvidenceRemote::Failed
                }
            };
            store::set_evidence_remote(&db, &artifact.id, remote)
        }
        other => Err(FactoryError::Invalid(format!("unknown outbox kind {other}"))),
    }
}

fn payload_repo_and_number(payload: &Value) -> Result<(git_tokens::RepoSlug, u64), FactoryError> {
    let repo = git_tokens::RepoSlug::parse(payload_str(payload, "repo")?).map_err(|error| FactoryError::Invalid(error.to_string()))?;
    let number = payload.get("prNumber").and_then(Value::as_u64).filter(|number| *number > 0);
    Ok((repo, number.ok_or_else(|| FactoryError::Invalid("outbox payload has no prNumber".into()))?))
}

/// `enqueue_merge`: only while the task is still open at the head that was
/// checked; what GitHub refuses is audited, not retried.
fn enqueue_merge<D: Deref<Target = Connection>>(lock: &dyn Fn() -> D, effects: &dyn OutboxEffects, scope: &OwnerScope, payload: &Value) -> Result<(), FactoryError> {
    let (repo, number) = payload_repo_and_number(payload)?;
    let head = payload_str(payload, "headSha")?;
    let task_id = payload_str(payload, "taskId")?;
    let paths: Vec<String> = payload.get("paths").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect();
    let task = store::get_task(&lock(), scope, task_id)?;
    if !task.is_some_and(|task| task.state == machine::TaskState::PrOpen && task.head_sha.as_deref() == Some(head)) {
        return autonomy::record_github_refusal(&lock(), scope, task_id, "head_moved", "The task moved on before the merge was queued.", Utc::now());
    }
    match effects.enqueue_pull_request(&repo, number, head, &paths)? {
        git_tokens::MergeQueue::Queued => Ok(()),
        git_tokens::MergeQueue::Refused { code, message } => autonomy::record_github_refusal(&lock(), scope, task_id, code, &message, Utc::now()),
    }
}

/// `open_rollback_pr`: ask GitHub for the revert and keep it on the watch.
fn open_rollback<D: Deref<Target = Connection>>(lock: &dyn Fn() -> D, effects: &dyn OutboxEffects, scope: &OwnerScope, payload: &Value) -> Result<(), FactoryError> {
    let (repo, number) = payload_repo_and_number(payload)?;
    let revert = effects.revert_pull_request(&repo, number, payload_str(payload, "marker")?, payload_str(payload, "title")?, payload_str(payload, "body")?)?;
    autonomy::record_rollback(&lock(), scope, payload_str(payload, "watchId")?, &revert, Utc::now())
}

/// `open_lesson_pr`: a pull request adding the lesson as a file to read,
/// once; nothing in the repository's config changes.
fn open_lesson_pr<D: Deref<Target = Connection>>(lock: &dyn Fn() -> D, effects: &dyn OutboxEffects, scope: &OwnerScope, payload: &Value) -> Result<(), FactoryError> {
    let lesson = lessons::get_lesson(&lock(), scope, payload_str(payload, "lessonId")?)?;
    let Some(lesson) = lesson.filter(|lesson| lesson.pr_url.is_none()) else { return Ok(()) };
    let repo = git_tokens::RepoSlug::parse(&lesson.repo_id).map_err(|error| FactoryError::Invalid(error.to_string()))?;
    let title = format!("Factory lesson: {}", lesson.title);
    let body = format!("{}\n\nBridge Factory proposes this lesson from repeated verification failures. It changes nothing until you apply it.", lesson.body.trim());
    let (number, url) = effects.open_file_pull_request(&repo, &lessons::branch(&lesson), &lessons::file_path(&lesson), &lessons::markdown(&lesson), &title, &body)?;
    lessons::record_pull_request(&lock(), scope, &lesson.id, number, &url, Utc::now())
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

/// Claim due rows as `worker`, perform each, and ack or retry it, batch
/// after batch until none are due. The lock is never held while an effect
/// runs, and each ack or retry is stamped when it happens, so a slow effect
/// cannot shorten the next row's backoff.
pub fn drain_outbox<D: Deref<Target = Connection>>(
    lock: &dyn Fn() -> D,
    effects: &dyn OutboxEffects,
    worker: &str,
    clock: &dyn Fn() -> DateTime<Utc>,
) -> Result<DrainReport, FactoryError> {
    let mut report = DrainReport::default();
    for _ in 0..OUTBOX_MAX_BATCHES {
        let claimed = store::claim_due(&lock(), worker, clock(), Duration::seconds(OUTBOX_LEASE_SECONDS), OUTBOX_BATCH)?;
        let full = claimed.len() == OUTBOX_BATCH;
        for item in claimed {
            settle(lock, worker, &item, handle_outbox_item(lock, effects, worker, &item), clock, &mut report)?;
        }
        if !full {
            break;
        }
    }
    Ok(report)
}

fn settle<D: Deref<Target = Connection>>(
    lock: &dyn Fn() -> D,
    worker: &str,
    item: &OutboxItem,
    outcome: Result<(), FactoryError>,
    clock: &dyn Fn() -> DateTime<Utc>,
    report: &mut DrainReport,
) -> Result<(), FactoryError> {
    let db = lock();
    let settled = match outcome {
        Ok(()) => store::ack(&db, &item.id, worker, item.attempts, clock()).map(|()| report.done += 1),
        Err(FactoryError::LeaseLost) => Err(FactoryError::LeaseLost),
        Err(error) => store::retry_later(&db, &item.id, worker, item.attempts, &error.to_string(), clock()).map(|status| {
            if status == OutboxStatus::Dead {
                report.dead += 1;
            } else {
                report.retried += 1;
            }
        }),
    };
    match settled {
        Ok(()) => Ok(()),
        Err(FactoryError::LeaseLost) => {
            report.lost += 1;
            Ok(())
        }
        Err(error) => Err(error),
    }
}

/// This process's outbox worker id. A restarted daemon gets a new one, so
/// its claims never pass the fence of the process that died.
pub fn worker_id() -> &'static str {
    static ID: OnceLock<String> = OnceLock::new();
    ID.get_or_init(|| format!("outbox:{}:{}", std::process::id(), uuid::Uuid::now_v7()))
}

/// Drain the outbox for `core` once, after bringing back snoozed cards and
/// escalating overdue ones (which may queue notifications).
pub fn drain(core: &Arc<BridgeCore>) -> Result<DrainReport, FactoryError> {
    store::sweep_decisions(&lock(core), Utc::now())?;
    autonomy::sweep_watches(&lock(core), Utc::now())?;
    drain_outbox(&|| lock(core), &CoreEffects(core), worker_id(), &Utc::now)
}

/// What one sync with Bridge Cloud did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CloudSyncReport {
    /// Owners whose cards the cloud took.
    pub synced: usize,
    pub applied: store::CloudApplied,
    /// Owners the cloud refused for good, and calls worth trying again.
    pub refused: usize,
    pub failed: usize,
}

/// Send the signed-in person's runs and cards to each owner they are in and
/// apply what the cloud answers. `post` makes one owner's call; the lock is
/// never held while it runs. Signed out, nothing is sent.
pub fn sync_with_cloud<D: Deref<Target = Connection>>(
    lock: &dyn Fn() -> D,
    post: &dyn Fn(&str, &Value) -> Result<crate::cloud_sync::factory_sync::Synced, BridgeError>,
    clock: &dyn Fn() -> DateTime<Utc>,
) -> Result<CloudSyncReport, FactoryError> {
    use crate::cloud_sync::factory_sync::Synced;
    let snapshots = {
        let db = lock();
        let Some(user) = crate::bridge_account::stored_user(&db)? else { return Ok(CloudSyncReport::default()) };
        let person = Actor::Person(user.id.clone());
        let mut snapshots = Vec::new();
        for owner in crate::cloud_sync::store::list_owners(&db, &user.id)? {
            let scope = OwnerScope::new(owner.owner_id, owner.org_id);
            if let Some(body) = store::sync_snapshot(&db, &scope, &person, clock())? {
                snapshots.push((scope, body));
            }
        }
        snapshots
    };
    let mut report = CloudSyncReport::default();
    for (scope, body) in snapshots {
        match post(&scope.owner_id, &body) {
            Ok(Synced::Answered(answer)) => {
                let applied = store::apply_cloud_sync(&lock(), &scope, &answer, clock())?;
                report.synced += 1;
                report.applied.answered += applied.answered;
                report.applied.snoozed += applied.snoozed;
                report.applied.escalated += applied.escalated;
            }
            // Bridge Cloud is not in use: no other owner will differ.
            Ok(Synced::KeptLocal) => break,
            Ok(Synced::Refused(code)) => {
                eprintln!("bridge factory: Bridge Cloud refused the Factory sync for {}: {code}", scope.owner_id);
                report.refused += 1;
            }
            Err(error) => {
                eprintln!("bridge factory: Factory sync for {} failed: {error}", scope.owner_id);
                report.failed += 1;
            }
        }
    }
    Ok(report)
}

fn sync_cloud_logged(core: &Arc<BridgeCore>) {
    let post = |owner_id: &str, body: &Value| crate::cloud_sync::factory_sync::sync(core, owner_id, body);
    if let Err(error) = sync_with_cloud(&|| lock(core), &post, &Utc::now) {
        eprintln!("bridge factory: cloud sync failed: {error}");
    }
}

fn drain_logged(core: &Arc<BridgeCore>) {
    if let Err(error) = drain(core) {
        eprintln!("bridge factory: outbox drain failed: {error}");
    }
}

/// Wakes the outbox worker: a change that queued a side effect calls
/// [`wake`](Self::wake), and shutdown calls [`close`](Self::close).
#[derive(Debug, Default)]
pub struct OutboxSignal {
    state: Mutex<SignalState>,
    changed: Condvar,
}

#[derive(Debug, Default)]
struct SignalState {
    woken: bool,
    closed: bool,
}

impl OutboxSignal {
    pub fn wake(&self) {
        self.state.lock().unwrap_or_else(PoisonError::into_inner).woken = true;
        self.changed.notify_all();
    }

    /// Stop the worker after its current pass.
    pub fn close(&self) {
        self.state.lock().unwrap_or_else(PoisonError::into_inner).closed = true;
        self.changed.notify_all();
    }

    /// Wait for a wake or `timeout`. Returns `false` once closed.
    fn wait(&self, timeout: std::time::Duration) -> bool {
        let state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let (mut state, _) = self
            .changed
            .wait_timeout_while(state, timeout, |state| !state.woken && !state.closed)
            .unwrap_or_else(PoisonError::into_inner);
        state.woken = false;
        !state.closed
    }
}

/// Drain the outbox now, whenever a change wakes the worker, and every few
/// seconds otherwise, so rows left behind by a daemon that died are finished
/// once their leases run out. Factory cards are synced with Bridge Cloud
/// about once a minute, and finished rows are pruned about hourly. Stops
/// when the core's event bus closes or the signal is closed.
pub fn start_outbox_maintenance(core: Arc<BridgeCore>) {
    let mut events = core.events.subscribe();
    std::thread::Builder::new()
        .name("bridge-factory-outbox".into())
        .spawn(move || {
            let mut last_prune: Option<std::time::Instant> = None;
            let mut last_cloud_sync: Option<std::time::Instant> = None;
            loop {
                // Before the drain, so notifications for cloud answers go out at once.
                if last_cloud_sync.is_none_or(|at| at.elapsed() >= std::time::Duration::from_secs(CLOUD_SYNC_SECONDS)) {
                    sync_cloud_logged(&core);
                    last_cloud_sync = Some(std::time::Instant::now());
                }
                drain_logged(&core);
                if last_prune.is_none_or(|at| at.elapsed() >= std::time::Duration::from_secs(3600)) {
                    let pruned = store::prune_outbox(&lock(&core), Utc::now() - Duration::days(OUTBOX_KEEP_DONE_DAYS));
                    if let Err(error) = pruned {
                        eprintln!("bridge factory: outbox prune failed: {error}");
                    }
                    last_prune = Some(std::time::Instant::now());
                }
                if !core.factory_outbox.wait(std::time::Duration::from_secs(OUTBOX_POLL_SECONDS)) {
                    break;
                }
                // Drop events seen meanwhile; stop once the bus is gone.
                loop {
                    match events.poll() {
                        Ok(Some(_)) | Err(crate::events::ReceiveError::Lagged(_)) => {}
                        Ok(None) => break,
                        Err(crate::events::ReceiveError::Closed) => return,
                    }
                }
            }
        })
        .ok();
}

#[cfg(test)]
pub(crate) mod tests;
