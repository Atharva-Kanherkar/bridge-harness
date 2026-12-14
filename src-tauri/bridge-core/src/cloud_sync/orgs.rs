//! `sync/list_cloud_owners`, `sync/leave_cloud_owner`, and
//! `sync/share_taste_rule`. Like `devices.rs`, these talk to Bridge Cloud
//! through the engine's call path while the caller waits, and answer the
//! status's unavailable reason without making a request when sync is
//! unavailable.

use super::client::{CallError, Me, Owner, Refusal, WireChange};
use super::config::Config;
use super::engine::{Auth, PassError, Session};
use super::policy;
use super::status::status_with;
use super::store;
use super::taste_rules;
use super::worker::AccountAuth;
use crate::{memory_ledger, runtime::BridgeCore};
use crate::BridgeError;
use super::workflows;
use bridge_protocol::messages::{self as wire, CloudOwner, CloudOwners, MemoryRecord, ShareTasteRuleResult, ShareWorkflowResult, TASTE_RULE_KINDS};
use std::sync::Arc;

const SOMEONE_ELSE: &str = "Someone else signed in to Bridge, so nothing was changed.";
const NOT_LEAVABLE: &str = "Only an organization or team can be left.";
const NOT_FOUND_OWNER: &str = "You are not a member of that organization or team.";
const LAST_ORG_OWNER: &str = "You are the only owner of this organization. Promote another member before leaving.";
const NOT_SHAREABLE_RULE: &str = "Only your own active or paused taste rules can be shared with a team.";
const NOT_A_TEAM: &str = "Choose a team you belong to before sharing.";
const NO_PERSONAL_OWNER: &str = "Bridge Cloud has no personal space to share this rule from.";
const RULE_CHANGED: &str = "The rule changed in Bridge Cloud. Sync Taste rules and try sharing again.";
const APPROVAL_REQUIRED: &str = "Sharing with this team requires a team admin.";
const NOT_SHAREABLE_WORKFLOW: &str = "Only your own workflows can be shared with a team.";
const WORKFLOW_CHANGED: &str = "The workflow changed in Bridge Cloud. Sync Workflows and try sharing again.";
const SHARED_WORKFLOW_DECLINED: &str = "Bridge Cloud declined the change. Sync Workflows and try again.";
/// Why a person who may not write a team cannot share a workflow with it.
/// Stable text; clients may match on it.
pub const SHARE_NEEDS_WRITE: &str = "Only people who can edit this team's workflows can share with it.";
const TEAM_COPY_LOCKED: &str = "The team's copy of this workflow is locked, so it was not updated.";
const ORG_DOES_NOT_ALLOW: &str = "Your organization does not allow sharing taste rules.";

pub fn list_cloud_owners(core: &Arc<BridgeCore>) -> Result<CloudOwners, BridgeError> {
    let account_available = crate::bridge_account::status(core)?.available;
    list_cloud_owners_with(core, Config::resolve().as_ref(), account_available, &AccountAuth(core.clone()))
}

pub fn leave_cloud_owner(core: &Arc<BridgeCore>, owner_id: &str) -> Result<CloudOwners, BridgeError> {
    let account_available = crate::bridge_account::status(core)?.available;
    leave_cloud_owner_with(core, Config::resolve().as_ref(), account_available, &AccountAuth(core.clone()), owner_id)
}

pub fn share_taste_rule(core: &Arc<BridgeCore>, record_id: &str, team_owner_id: &str) -> Result<ShareTasteRuleResult, BridgeError> {
    let account_available = crate::bridge_account::status(core)?.available;
    share_taste_rule_with(core, Config::resolve().as_ref(), account_available, &AccountAuth(core.clone()), record_id, team_owner_id)
}

pub fn share_workflow(core: &Arc<BridgeCore>, workflow_id: &str, team_owner_id: &str) -> Result<ShareWorkflowResult, BridgeError> {
    let account_available = crate::bridge_account::status(core)?.available;
    share_workflow_with(core, Config::resolve().as_ref(), account_available, &AccountAuth(core.clone()), workflow_id, team_owner_id)
}

/// Change a shared workflow's definition: pushed to its team or organization
/// owner at the revision this install saw, with the cloud enforcing the role
/// again. Refused with [`crate::workflows::SHARED_READ_ONLY`] when this person
/// may not write there. Validation is the caller's job.
pub fn edit_shared_workflow(
    core: &Arc<BridgeCore>,
    workflow_id: &str,
    definition: &wire::WorkflowDefinition,
) -> Result<wire::SaveWorkflowResult, BridgeError> {
    let (person_id, record) = {
        let db = core.try_db()?;
        let read_only = || BridgeError::Invalid(crate::workflows::SHARED_READ_ONLY.into());
        let owner_id = crate::workflows::cloud_owner(&db, workflow_id)?.ok_or_else(read_only)?;
        let person = crate::bridge_account::stored_user(&db)?.ok_or_else(read_only)?;
        let record = store::shared_record(&db, &owner_id, workflows::NAME, workflow_id)?.ok_or_else(read_only)?;
        (person.id, record)
    };
    let config = Config::resolve();
    let config = available(core, config.as_ref(), crate::bridge_account::status(core)?.available)?;
    edit_shared_workflow_with(core, config, &AccountAuth(core.clone()), &person_id, record, definition)
}

pub(crate) fn edit_shared_workflow_with(
    core: &BridgeCore,
    config: &Config,
    auth: &dyn Auth,
    person_id: &str,
    record: store::SharedRecord,
    definition: &wire::WorkflowDefinition,
) -> Result<wire::SaveWorkflowResult, BridgeError> {
    let _exclusive = core.sync.exclusive();
    let mut session = Session::open(core, config, auth).map_err(failed)?;
    if session.person_id() != person_id {
        return Err(failed(PassError::PersonChanged));
    }
    let me = session.me().map_err(failed)?;
    session.sync_owners(&me).map_err(failed)?;
    let payload = {
        let db = core.try_db()?;
        if record.locked || !store::can_write_owner(&db, person_id, &record.owner_id)? {
            return Err(BridgeError::Invalid(crate::workflows::SHARED_READ_ONLY.into()));
        }
        workflows::shared_edit_payload(&db, definition, &record.payload)?.map_err(BridgeError::Invalid)?
    };
    // An edit that changes nothing the team holds (one that only touched
    // `alwaysAllow`, which is dropped) writes no team revision.
    if !workflows::same_shared_definition(&record.scope_key, &payload, &record.payload) {
        push_shared(core, &mut session, record.clone(), Some(payload))?;
    }
    let workflow = crate::workflows::require(&*core.try_db()?, &record.record_id)?;
    Ok(wire::SaveWorkflowResult { needs_approval: !workflow.approved, workflow })
}

/// Delete a shared workflow for its whole team: a person who may write its
/// owner pushes a tombstone at the revision this install saw, and the local
/// copy goes through the reconcile. Anyone else is refused with
/// [`crate::workflows::SHARED_NOT_DELETABLE`].
pub fn delete_shared_workflow(core: &Arc<BridgeCore>, workflow_id: &str) -> Result<(), BridgeError> {
    let (person_id, record) = {
        let db = core.try_db()?;
        let refused = || BridgeError::Invalid(crate::workflows::SHARED_NOT_DELETABLE.into());
        let owner_id = crate::workflows::cloud_owner(&db, workflow_id)?.ok_or_else(refused)?;
        let person = crate::bridge_account::stored_user(&db)?.ok_or_else(refused)?;
        let record = store::shared_record(&db, &owner_id, workflows::NAME, workflow_id)?.ok_or_else(refused)?;
        // A member is refused without a request; a writer's role is checked
        // again against a fresh `/v1/me`.
        if record.locked || !store::can_write_owner(&db, &person.id, &owner_id)? {
            return Err(refused());
        }
        (person.id, record)
    };
    let config = Config::resolve();
    let config = available(core, config.as_ref(), crate::bridge_account::status(core)?.available)?;
    delete_shared_workflow_with(core, config, &AccountAuth(core.clone()), &person_id, record)
}

pub(crate) fn delete_shared_workflow_with(
    core: &BridgeCore,
    config: &Config,
    auth: &dyn Auth,
    person_id: &str,
    record: store::SharedRecord,
) -> Result<(), BridgeError> {
    let _exclusive = core.sync.exclusive();
    let mut session = Session::open(core, config, auth).map_err(failed)?;
    if session.person_id() != person_id {
        return Err(failed(PassError::PersonChanged));
    }
    let me = session.me().map_err(failed)?;
    session.sync_owners(&me).map_err(failed)?;
    {
        let db = core.try_db()?;
        if record.locked || !store::can_write_owner(&db, person_id, &record.owner_id)? {
            return Err(BridgeError::Invalid(crate::workflows::SHARED_NOT_DELETABLE.into()));
        }
    }
    push_shared(core, &mut session, record, None)
}

/// Push a new definition (`Some`) or a tombstone (`None`) for a mirrored team
/// or organization workflow at the revision this install saw, then apply it
/// here: the mirrored record changes or goes, and the reconcile updates or
/// deletes the local copy, stopping its live runs.
fn push_shared(
    core: &BridgeCore,
    session: &mut Session<'_>,
    mut record: store::SharedRecord,
    payload: Option<serde_json::Value>,
) -> Result<(), BridgeError> {
    let change = WireChange {
        collection: record.collection.clone(),
        id: record.record_id.clone(),
        scope_key: record.scope_key.clone(),
        schema_version: record.schema_version,
        payload: payload.clone(),
        base_rev: record.rev,
        deleted: payload.is_none(),
    };
    session.same_person().map_err(failed)?;
    let results = session
        .call(|client, token, device| client.push(token, device, &record.owner_id, std::slice::from_ref(&change)))
        .map_err(|error| failed(error.into()))?;
    let Some(rev) = results.first().and_then(|result| (result.status == "applied").then_some(result.rev).flatten()) else {
        super::wake(core);
        return Err(BridgeError::Invalid(SHARED_WORKFLOW_DECLINED.into()));
    };
    session.same_person().map_err(failed)?;
    let changes = {
        let mut db = core.try_db()?;
        let tx = db.transaction()?;
        match payload {
            Some(payload) => {
                record.rev = rev;
                record.payload = payload;
                record.updated_at = chrono::Utc::now().to_rfc3339();
                store::put_shared(&tx, &record)?;
            }
            None => store::drop_shared(&tx, &record.owner_id, &record.collection, &record.record_id)?,
        }
        let changes = workflows::reconcile_shared(&tx)?;
        tx.commit()?;
        changes
    };
    changes.finish(core);
    super::wake(core);
    Ok(())
}

/// Share one of the person's own, project-free workflows with a team. Its
/// personal record (pushed first if Bridge Cloud does not have this version)
/// is copied into the team owner; Bridge Cloud drops the person's "always
/// allow" grants from the copy and refuses any team workflow that carries
/// one, so the team gets the definition only, approved by nobody.
pub(crate) fn share_workflow_with(
    core: &BridgeCore,
    config: Option<&Config>,
    account_available: bool,
    auth: &dyn Auth,
    workflow_id: &str,
    team_owner_id: &str,
) -> Result<ShareWorkflowResult, BridgeError> {
    let config = available(core, config, account_available)?;
    let _exclusive = core.sync.exclusive();
    let (person_id, payload, definition) = {
        let db = core.try_db()?;
        let person = crate::bridge_account::stored_user(&db)?
            .ok_or_else(|| failed(PassError::PersonChanged))?;
        if !store::collection_enabled(&db, &person.id, workflows::NAME)? {
            return Err(BridgeError::Invalid("Turn on Workflows sync before sharing with a team.".into()));
        }
        let workflow = crate::workflows::get_for(&db, workflow_id, &person.id)?
            .filter(|workflow| workflow.owner.is_none())
            .ok_or_else(|| BridgeError::Invalid(NOT_SHAREABLE_WORKFLOW.into()))?;
        let payload = workflows::shareable(&db, &workflow)?.map_err(BridgeError::Invalid)?;
        (person.id, payload, workflow.definition)
    };
    let mut session = Session::open(core, config, auth).map_err(failed)?;
    if session.person_id() != person_id {
        return Err(failed(PassError::PersonChanged));
    }
    let me = session.me().map_err(failed)?;
    session.sync_owners(&me).map_err(failed)?;
    let team = me
        .owners
        .iter()
        .find(|owner| owner.id == team_owner_id && owner.kind == "team")
        .ok_or_else(|| BridgeError::Invalid(NOT_A_TEAM.into()))?;
    let team_name = if team.name.is_empty() { team.id.clone() } else { team.name.clone() };
    let personal = me
        .owners
        .iter()
        .find(|owner| owner.kind == "person")
        .ok_or_else(|| BridgeError::Invalid(NO_PERSONAL_OWNER.into()))?;
    // Whoever shares can edit and remove what they shared: only into a team
    // they may write.
    let existing = {
        let db = core.try_db()?;
        if !store::can_write_owner(&db, &person_id, team_owner_id)? {
            return Err(BridgeError::Invalid(SHARE_NEEDS_WRITE.into()));
        }
        team_copy_of(&db, &person_id, team_owner_id, &personal.id, workflow_id)?
    };
    // Sharing again updates the team's copy instead of making another.
    if let Some(record) = existing {
        if record.locked {
            return Err(BridgeError::Invalid(TEAM_COPY_LOCKED.into()));
        }
        let update = {
            let db = core.try_db()?;
            workflows::shared_edit_payload(&db, &definition, &record.payload)?.map_err(BridgeError::Invalid)?
        };
        let id = record.record_id.clone();
        if !workflows::same_shared_definition(&record.scope_key, &update, &record.payload) {
            push_shared(core, &mut session, record, Some(update))?;
        }
        super::announce(core);
        return Ok(ShareWorkflowResult { workflow_id: id, team_owner_id: team_owner_id.to_owned(), team_name });
    }
    let upload = Upload {
        collection: workflows::NAME,
        schema_version: workflows::SCHEMA_VERSION,
        record_id: workflow_id,
        scope_key: "account",
        payload: &payload,
        changed: WORKFLOW_CHANGED,
    };
    let source_rev = ensure_personal_uploaded(core, &mut session, &personal.id, &upload)?;
    session.same_person().map_err(failed)?;
    let shared = match session.call(|client, token, device| {
        client.share_record(token, device, team_owner_id, workflows::NAME, workflow_id, &personal.id, source_rev)
    }) {
        Ok(Ok(shared)) => shared,
        Ok(Err(refusal)) => return Err(map_workflow_share_refusal(&refusal)),
        Err(CallError::NotFound) => return Err(BridgeError::Invalid(NOT_A_TEAM.into())),
        Err(error) => return Err(failed(error.into())),
    };
    super::wake(core);
    super::announce(core);
    Ok(ShareWorkflowResult { workflow_id: shared.id, team_owner_id: shared.owner_id, team_name })
}

/// The team's copy of the person's own workflow `record_id`, shared earlier
/// from their personal owner, as this install last mirrored it.
fn team_copy_of(
    db: &rusqlite::Connection,
    person_id: &str,
    team_owner_id: &str,
    personal_owner_id: &str,
    record_id: &str,
) -> Result<Option<store::SharedRecord>, BridgeError> {
    Ok(store::shared_records(db, person_id, workflows::NAME)?.into_iter().find(|record| {
        let from = record.payload.get("shared_from");
        record.owner_id == team_owner_id
            && from.and_then(|from| from.get("record_id")).and_then(serde_json::Value::as_str) == Some(record_id)
            && from.and_then(|from| from.get("owner_id")).and_then(serde_json::Value::as_str) == Some(personal_owner_id)
    }))
}

pub(super) fn map_workflow_share_refusal(refusal: &Refusal) -> BridgeError {
    match refusal.code.as_str() {
        "approval_required" => BridgeError::Invalid(APPROVAL_REQUIRED.into()),
        "source_changed" => BridgeError::Invalid(WORKFLOW_CHANGED.into()),
        "not_found" | "record_not_found" => BridgeError::Invalid("That workflow or team could not be found in Bridge Cloud.".into()),
        "role_required" => BridgeError::Invalid("You do not have permission to share workflows with this team.".into()),
        "policy_collections_allowed" => BridgeError::Invalid("Your organization does not allow sharing workflows.".into()),
        "policy_personal_sync" => BridgeError::Invalid("Your organization turned off personal sync for this account.".into()),
        "workflow_grants_not_shared" => BridgeError::Invalid("Bridge Cloud refused a team workflow that carries \"always allow\" grants.".into()),
        _ => BridgeError::Invalid("Could not share this workflow with the team.".into()),
    }
}

pub(crate) enum SharedTasteEdit<'a> {
    State { status: Option<&'a str>, pinned: Option<bool> },
    Body { body: &'a str, kind: Option<&'a str> },
    Delete,
}

/// Local private records use the ledger. Shared rules write to their owner at
/// the revision this install saw, with the cloud enforcing the current role and lock.
pub(crate) fn edit_shared_taste(
    core: &Arc<BridgeCore>,
    record_id: &str,
    edit: SharedTasteEdit<'_>,
) -> Result<Option<MemoryRecord>, BridgeError> {
    let record_id = record_id.trim();
    let (person, record) = {
        let db = core.try_db()?;
        let Some(person) = crate::bridge_account::stored_user(&db)? else { return Ok(None) };
        if memory_ledger::load_record(&db, record_id)?.is_some() ||
            !store::collection_enabled(&db, &person.id, taste_rules::NAME)? {
            return Ok(None);
        }
        let mut matching = store::shared_records(&db, &person.id, taste_rules::NAME)?.into_iter()
            .filter(|record| record.record_id == record_id);
        let Some(record) = matching.next() else { return Ok(None) };
        if matching.next().is_some() {
            return Err(BridgeError::Invalid("More than one shared rule has this ID.".into()));
        }
        (person, record)
    };
    let config = Config::resolve();
    let config = available(core, config.as_ref(), crate::bridge_account::status(core)?.available)?;
    edit_shared_taste_with(core, config, &AccountAuth(core.clone()), &person.id, record, edit).map(Some)
}

pub(crate) fn edit_shared_taste_with(
    core: &BridgeCore,
    config: &Config,
    auth: &dyn Auth,
    person_id: &str,
    mut record: store::SharedRecord,
    edit: SharedTasteEdit<'_>,
) -> Result<MemoryRecord, BridgeError> {
    let _exclusive = core.sync.exclusive();
    let mut session = Session::open(core, config, auth).map_err(failed)?;
    if session.person_id() != person_id {
        return Err(failed(PassError::PersonChanged));
    }
    let me = session.me().map_err(failed)?;
    session.sync_owners(&me).map_err(failed)?;
    if let Some(refused) = taste_rules_refused(&me, &record.owner_id) {
        return Err(BridgeError::Invalid(refused));
    }
    {
        let db = core.try_db()?;
        let (held, _) = store::held_collections(&db, person_id, [taste_rules::NAME])?;
        let syncing_taste = store::collection_enabled(&db, person_id, taste_rules::NAME)?
            || held.contains(taste_rules::NAME)
            || personal_taste_rules_refused(&me).is_some();
        if record.locked || !store::can_write_owner(&db, person_id, &record.owner_id)? || !syncing_taste {
            return Err(BridgeError::Invalid("This organization or team rule is read-only.".into()));
        }
    }
    let deleted = matches!(edit, SharedTasteEdit::Delete);
    let status = apply_shared_edit(&mut record, edit)?;
    let change = WireChange {
        collection: record.collection.clone(),
        id: record.record_id.clone(),
        scope_key: record.scope_key.clone(),
        schema_version: record.schema_version,
        payload: (!deleted).then(|| record.payload.clone()),
        base_rev: record.rev,
        deleted,
    };
    session.same_person().map_err(failed)?;
    let results = session.call(|client, token, device| {
        client.push(token, device, &record.owner_id, std::slice::from_ref(&change))
    }).map_err(|error| failed(error.into()))?;
    let applied = results.first().and_then(|result| {
        (result.status == "applied").then_some(result.rev).flatten()
    });
    let Some(rev) = applied else {
        super::wake(core);
        return Err(BridgeError::Invalid("Bridge Cloud declined the update. Sync Taste rules and try again.".into()));
    };
    session.same_person().map_err(failed)?;
    record.rev = rev;
    record.updated_at = chrono::Utc::now().to_rfc3339();
    let result = {
        let db = core.try_db()?;
        let result = super::effective::shared_taste_result(&db, person_id, &record, &status)?
            .ok_or_else(|| BridgeError::Invalid("Bridge could not display the updated shared rule.".into()))?;
        if deleted {
            store::drop_shared(&db, &record.owner_id, &record.collection, &record.record_id)?;
        } else {
            store::put_shared(&db, &record)?;
        }
        result
    };
    core.events.publish(crate::events::CoreEvent::MemoryChanged { scope_key: result.scope_key.clone() });
    super::wake(core);
    Ok(result)
}

fn apply_shared_edit(record: &mut store::SharedRecord, edit: SharedTasteEdit<'_>) -> Result<String, BridgeError> {
    let payload = record.payload.as_object_mut()
        .ok_or_else(|| BridgeError::Invalid("This shared rule could not be read.".into()))?;
    let status = payload.get("status").and_then(serde_json::Value::as_str).unwrap_or("active").to_owned();
    match edit {
        SharedTasteEdit::State { status: next, pinned } => {
            if let Some(next) = next {
                if !matches!(next, "active" | "paused") || !matches!(status.as_str(), "active" | "paused") {
                    return Err(BridgeError::Invalid(format!("A {status} taste rule cannot be made {next}.")));
                }
                payload.insert("status".into(), next.into());
                if next == "paused" {
                    payload.insert("paused_reason".into(), "Paused by you.".into());
                } else {
                    payload.remove("paused_reason");
                }
            }
            if let Some(pinned) = pinned {
                payload.insert("pinned".into(), pinned.into());
            }
        }
        SharedTasteEdit::Body { body, kind } => {
            if status != "active" {
                return Err(BridgeError::Invalid("Only an active taste rule can be edited.".into()));
            }
            payload.insert("body".into(), memory_ledger::require_body(body)?.into());
            if let Some(kind) = kind {
                if !TASTE_RULE_KINDS.contains(&kind) {
                    return Err(BridgeError::Invalid("Choose a valid taste rule kind.".into()));
                }
                payload.insert("kind".into(), kind.into());
            }
        }
        SharedTasteEdit::Delete => {
            payload.insert("status".into(), "deleted".into());
            payload.insert("valid_to".into(), chrono::Utc::now().to_rfc3339().into());
        }
    }
    Ok(payload.get("status").and_then(serde_json::Value::as_str).unwrap_or("active").to_owned())
}

fn available<'c>(core: &BridgeCore, config: Option<&'c Config>, account_available: bool) -> Result<&'c Config, BridgeError> {
    match (status_with(core, config, account_available)?.reason, config) {
        (None, Some(config)) => Ok(config),
        (reason, _) => Err(BridgeError::Invalid(reason.unwrap_or_default())),
    }
}

/// Organizations and teams the signed-in person belongs to, refreshing the
/// local `sync_owners` cache and dropping any departed shared owners.
pub(crate) fn list_cloud_owners_with(
    core: &BridgeCore,
    config: Option<&Config>,
    account_available: bool,
    auth: &dyn Auth,
) -> Result<CloudOwners, BridgeError> {
    let config = available(core, config, account_available)?;
    let _exclusive = core.sync.exclusive();
    let mut session = Session::open(core, config, auth).map_err(failed)?;
    let me = session.me().map_err(failed)?;
    session.sync_owners(&me).map_err(failed)?;
    Ok(CloudOwners { owners: shared_owner_list(&me.owners) })
}

/// Why a run of `owner_id`'s workflow may not start, or `None` when Bridge
/// Cloud just confirmed that the signed-in person still belongs to that team
/// or organization. The configured cloud and the Bridge account. Tests only:
/// a run uses [`membership_refusal_then`].
#[cfg(test)]
pub(crate) fn membership_refusal(core: &Arc<BridgeCore>, owner_id: &str) -> Option<String> {
    membership_refusal_then(core, owner_id, &mut |_| {})
}

/// Why a run of `owner_id`'s workflow may not start, or `None` when Bridge
/// Cloud just confirmed membership, against the configured cloud and the
/// Bridge account. Calls `before_drop` with the refusal when `/v1/me`
/// answered without the owner, before the refreshed owner list deletes that
/// owner's workflows (and so the run that asked).
pub(crate) fn membership_refusal_then(core: &Arc<BridgeCore>, owner_id: &str, before_drop: &mut dyn FnMut(&str)) -> Option<String> {
    #[cfg(test)]
    if let Some(access) = core.sync.access() {
        return membership_refusal_with(core, access.config.as_ref(), access.account_available, access.auth.as_ref(), owner_id, before_drop);
    }
    let account_available = crate::bridge_account::status(core).is_ok_and(|status| status.available);
    membership_refusal_with(core, Config::resolve().as_ref(), account_available, &AccountAuth(core.clone()), owner_id, before_drop)
}

/// How long the membership check waits to connect, and in all. A run waits
/// on it, so it gives up well before a pass would.
pub(crate) const MEMBERSHIP_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
pub(crate) const MEMBERSHIP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);
/// The pause before asking once more after an unreachable or failing cloud.
const MEMBERSHIP_RETRY_AFTER: std::time::Duration =
    std::time::Duration::from_millis(if cfg!(test) { 10 } else { 1_000 });

/// Whether a failed `/v1/me` is worth one more try before failing a run: no
/// answer, or the cloud's own trouble. A refused sign-in or someone else
/// signed in is not.
pub(crate) fn membership_retryable(error: &PassError) -> bool {
    matches!(error, PassError::Unreachable | PassError::TimedOut | PassError::Server(_))
}

/// Asks `/v1/me` while the caller waits, never with the database lock or the
/// sync lock held (the sync lock is taken only to write the refreshed owner
/// list), with a short timeout and one retry for an unreachable or failing
/// cloud. The owner list is refreshed on the way, so a departed owner's
/// records and workflows go at once, after `before_drop` has had the
/// refusal. Fails closed: signed out, offline, a refused session or someone
/// else signed in all refuse, as does an answer that no longer lists the
/// owner.
pub(crate) fn membership_refusal_with(
    core: &BridgeCore,
    config: Option<&Config>,
    account_available: bool,
    auth: &dyn Auth,
    owner_id: &str,
    before_drop: &mut dyn FnMut(&str),
) -> Option<String> {
    let team = core
        .try_db()
        .ok()
        .and_then(|db| {
            let person = crate::bridge_account::stored_user(&db).ok()??;
            store::owner_by_id(&db, &person.id, owner_id).ok()?
        })
        .map_or_else(|| "the team that shares this workflow".to_owned(), |owner| owner.name);
    let unconfirmed = |why: String| Some(format!("Bridge could not confirm that you still belong to {team}, so the run did not start. {why}"));
    let config = match available(core, config, account_available) {
        Ok(config) => config,
        Err(BridgeError::Invalid(why)) => return unconfirmed(why),
        Err(error) => return unconfirmed(error.to_string()),
    };
    let ask = || -> Result<(Session<'_>, Me), PassError> {
        let mut session = Session::open(core, config, auth)?.with_timeouts(config, MEMBERSHIP_CONNECT_TIMEOUT, MEMBERSHIP_TIMEOUT)?;
        let me = session.who_am_i()?;
        Ok((session, me))
    };
    let asked = match ask() {
        Err(error) if membership_retryable(&error) => {
            std::thread::sleep(MEMBERSHIP_RETRY_AFTER);
            ask()
        }
        other => other,
    };
    let (mut session, me) = match asked {
        Ok(asked) => asked,
        Err(error) => return unconfirmed(membership_error(&error)),
    };
    let member = me.owners.iter().any(|owner| owner.id == owner_id && matches!(owner.kind.as_str(), "team" | "org"));
    let refusal = (!member).then(|| format!("You are no longer a member of {team}, so this workflow no longer runs here."));
    if let Some(refusal) = refusal.as_deref() {
        before_drop(refusal);
    }
    let refreshed = {
        let _exclusive = core.sync.exclusive();
        session.sync_owners(&me)
    };
    match (refusal, refreshed) {
        (Some(refusal), _) => Some(refusal),
        (None, Ok(())) => None,
        (None, Err(error)) => unconfirmed(membership_error(&error)),
    }
}

fn membership_error(error: &PassError) -> String {
    match error {
        PassError::PersonChanged => "Someone else is signed in to Bridge.".into(),
        PassError::Unreachable => "Bridge Cloud could not be reached. Run it again once you are online.".into(),
        other => other.message(),
    }
}

/// Leave an organization or team owner, drop its local shared records, and
/// return the refreshed owner list.
pub(crate) fn leave_cloud_owner_with(
    core: &BridgeCore,
    config: Option<&Config>,
    account_available: bool,
    auth: &dyn Auth,
    owner_id: &str,
) -> Result<CloudOwners, BridgeError> {
    let config = available(core, config, account_available)?;
    let _exclusive = core.sync.exclusive();
    let mut session = Session::open(core, config, auth).map_err(failed)?;
    let me = session.me().map_err(failed)?;
    let target = me
        .owners
        .iter()
        .find(|owner| owner.id == owner_id)
        .ok_or_else(|| BridgeError::Invalid(NOT_FOUND_OWNER.into()))?;
    if target.kind == "person" {
        return Err(BridgeError::Invalid(NOT_LEAVABLE.into()));
    }
    session.same_person().map_err(failed)?;
    match session.call(|client, token, device| client.leave_owner(token, device, owner_id)) {
        Ok(Ok(())) => {}
        Ok(Err(refusal)) => return Err(map_leave_refusal(&refusal)),
        Err(CallError::NotFound | CallError::Malformed) => return Err(BridgeError::Invalid(NOT_FOUND_OWNER.into())),
        Err(error) => return Err(failed(error.into())),
    }
    session.same_person().map_err(failed)?;
    let workflows = {
        let mut db = core.try_db()?;
        let tx = db.transaction()?;
        for owner in &me.owners {
            if owner.id == target.id || (target.kind == "org" && owner.kind == "team" && owner.org_id == target.org_id) {
                store::forget_owner(&tx, &owner.id)?;
            }
        }
        let workflows = super::workflows::reconcile_shared(&tx)?;
        tx.commit()?;
        workflows
    };
    workflows.finish(core);
    super::announce(core);
    core.events.publish(crate::events::CoreEvent::MemoryChanged {
        scope_key: bridge_protocol::messages::ACCOUNT_MEMORY_SCOPE.into(),
    });
    let after = session.me().map_err(failed)?;
    session.sync_owners(&after).map_err(failed)?;
    super::announce(core);
    Ok(CloudOwners { owners: shared_owner_list(&after.owners) })
}

/// Share one personal taste rule with a team owner. If the personal rule has
/// not yet been pushed to the person's personal owner (or has local edits),
/// push it first so Bridge Cloud can copy it into the team owner without
/// altering the person's own rule.
pub(crate) fn share_taste_rule_with(
    core: &BridgeCore,
    config: Option<&Config>,
    account_available: bool,
    auth: &dyn Auth,
    record_id: &str,
    team_owner_id: &str,
) -> Result<ShareTasteRuleResult, BridgeError> {
    let config = available(core, config, account_available)?;
    let _exclusive = core.sync.exclusive();
    let (person_id, scope_key, payload) = {
        let db = core.try_db()?;
        let person = crate::bridge_account::stored_user(&db)?
            .ok_or_else(|| failed(PassError::PersonChanged))?;
        // A rule is shared from the person's own copy, which their company
        // keeps out of the cloud.
        let (held, held_by) = store::held_collections(&db, &person.id, [taste_rules::NAME])?;
        if !held.is_empty() {
            return Err(BridgeError::Invalid(policy::held_by(&held_by)));
        }
        if !store::collection_enabled(&db, &person.id, taste_rules::NAME)? {
            return Err(BridgeError::Invalid("Turn on Taste rules sync before sharing with a team.".into()));
        }
        let (scope, payload) = taste_rules::shareable_record(&db, record_id)?
            .ok_or_else(|| BridgeError::Invalid(NOT_SHAREABLE_RULE.into()))?;
        (person.id, scope, payload)
    };
    let mut session = Session::open(core, config, auth).map_err(failed)?;
    if session.person_id() != person_id {
        return Err(failed(PassError::PersonChanged));
    }
    let me = session.me().map_err(failed)?;
    session.sync_owners(&me).map_err(failed)?;
    if let Some(refused) = personal_taste_rules_refused(&me) {
        return Err(BridgeError::Invalid(refused));
    }
    let team = me
        .owners
        .iter()
        .find(|owner| owner.id == team_owner_id && owner.kind == "team")
        .ok_or_else(|| BridgeError::Invalid(NOT_A_TEAM.into()))?;
    if let Some(refused) = taste_rules_refused(&me, team_owner_id) {
        return Err(BridgeError::Invalid(refused));
    }
    let team_name = if team.name.is_empty() { team.id.clone() } else { team.name.clone() };
    let personal = me
        .owners
        .iter()
        .find(|owner| owner.kind == "person")
        .ok_or_else(|| BridgeError::Invalid(NO_PERSONAL_OWNER.into()))?;

    let upload = Upload {
        collection: taste_rules::NAME,
        schema_version: taste_rules::SCHEMA_VERSION,
        record_id,
        scope_key: &scope_key,
        payload: &payload,
        changed: RULE_CHANGED,
    };
    let source_rev = ensure_personal_uploaded(core, &mut session, &personal.id, &upload)?;

    session.same_person().map_err(failed)?;
    let shared = match session.call(|client, token, device| {
        client.share_record(token, device, team_owner_id, taste_rules::NAME, record_id, &personal.id, source_rev)
    }) {
        Ok(Ok(shared)) => shared,
        Ok(Err(refusal)) => return Err(map_share_refusal(&refusal)),
        Err(CallError::NotFound) => return Err(BridgeError::Invalid(NOT_A_TEAM.into())),
        Err(error) => return Err(failed(error.into())),
    };

    super::wake(core);
    super::announce(core);
    Ok(ShareTasteRuleResult {
        record_id: shared.id,
        team_owner_id: shared.owner_id,
        team_name,
    })
}

/// The personal record a share copies from.
struct Upload<'a> {
    collection: &'static str,
    schema_version: u32,
    record_id: &'a str,
    scope_key: &'a str,
    payload: &'a serde_json::Value,
    /// What to say when the cloud's copy moved on under this one.
    changed: &'static str,
}

/// Make sure the person's own owner holds exactly this version of the record,
/// pushing it if not, and answer its rev.
fn ensure_personal_uploaded(
    core: &BridgeCore,
    session: &mut Session<'_>,
    personal_owner_id: &str,
    upload: &Upload<'_>,
) -> Result<u64, BridgeError> {
    let Upload { collection, schema_version, record_id, scope_key, payload, changed } = *upload;
    let hash = store::fingerprint(scope_key, Some(payload));
    let known = {
        let db = core.try_db()?;
        store::record_rev(&db, personal_owner_id, collection, record_id)?
    };
    if let Some(rev) = known.as_ref().filter(|rev| rev.rev > 0 && rev.synced_hash.as_deref() == Some(hash.as_str())) {
        return Ok(rev.rev);
    }
    session.same_person().map_err(failed)?;
    let change = WireChange {
        collection: collection.into(),
        id: record_id.to_owned(),
        scope_key: scope_key.to_owned(),
        schema_version,
        payload: Some(payload.clone()),
        base_rev: known.as_ref().map_or(0, |rev| rev.rev),
        deleted: false,
    };
    let results = session
        .call(|client, token, device| client.push(token, device, personal_owner_id, std::slice::from_ref(&change)))
        .map_err(|error| failed(error.into()))?;
    let Some(first) = results.first() else {
        return Err(BridgeError::Invalid("Bridge Cloud did not answer the upload before sharing.".into()));
    };
    match first.status.as_str() {
        "applied" => {
            let rev = first.rev.ok_or_else(|| BridgeError::Invalid("Bridge Cloud did not report the uploaded revision.".into()))?;
            session.same_person().map_err(failed)?;
            let db = core.try_db()?;
            store::set_record_rev(&db, personal_owner_id, collection, record_id, rev, &hash)?;
            Ok(rev)
        }
        "stale" => Err(BridgeError::Invalid(changed.into())),
        _ => Err(BridgeError::Invalid(match first.reason.as_deref() {
            Some(reason) => super::engine::refused_message(collection, reason),
            None => "Bridge Cloud refused the upload before sharing.".into(),
        })),
    }
}

fn shared_owner_list(owners: &[Owner]) -> Vec<CloudOwner> {
    let mut out: Vec<CloudOwner> = owners
        .iter()
        .filter(|owner| matches!(owner.kind.as_str(), "org" | "team"))
        .map(|owner| CloudOwner {
            id: owner.id.clone(),
            kind: owner.kind.clone(),
            name: if owner.name.is_empty() { owner.id.clone() } else { owner.name.clone() },
            org_id: owner.org_id.clone(),
            parent_owner_id: owner.parent_owner_id.clone(),
            role: if owner.role.is_empty() { "member".to_string() } else { owner.role.clone() },
        })
        .collect();
    out.sort_by(|a, b| {
        let rank = |owner: &CloudOwner| match owner.kind.as_str() {
            "org" => 0u8,
            "team" if owner.parent_owner_id.is_none() => 1,
            _ => 2,
        };
        (rank(a), a.name.to_lowercase(), &a.id).cmp(&(rank(b), b.name.to_lowercase(), &b.id))
    });
    out
}

fn map_leave_refusal(refusal: &Refusal) -> BridgeError {
    match refusal.code.as_str() {
        "last_org_owner" => BridgeError::Invalid(LAST_ORG_OWNER.into()),
        "not_leavable" => BridgeError::Invalid(NOT_LEAVABLE.into()),
        "not_found" => BridgeError::Invalid(NOT_FOUND_OWNER.into()),
        _ => BridgeError::Invalid("Could not leave that organization or team.".into()),
    }
}

/// Why the person's managing organization keeps `taste_rule` out of their own
/// owner, checked against fresh `/me` before uploading.
fn personal_taste_rules_refused(me: &Me) -> Option<String> {
    let org_id = me.person.managed_org_id.as_deref()?;
    let org = me.owners.iter().find(|owner| owner.kind == "org" && owner.org_id.as_deref() == Some(org_id))?;
    if !org.policy.as_ref()?.blocks_personal(taste_rules::NAME) {
        return None;
    }
    let name = org.name.trim();
    Some(policy::held_by(if name.is_empty() { "your company" } else { name }))
}

/// Why `owner_id`'s organization refuses taste rules, when its policy does.
/// Checked before anything is sent.
fn taste_rules_refused(me: &Me, owner_id: &str) -> Option<String> {
    let org_id = me.owners.iter().find(|owner| owner.id == owner_id)?.org_id.as_deref()?;
    let org = me.owners.iter().find(|owner| owner.kind == "org" && owner.org_id.as_deref() == Some(org_id))?;
    if org.policy.as_ref()?.allows(taste_rules::NAME) {
        return None;
    }
    let name = org.name.trim();
    Some(policy::taste_rules_not_allowed(if name.is_empty() { "Your organization" } else { name }))
}

fn map_share_refusal(refusal: &Refusal) -> BridgeError {
    match refusal.code.as_str() {
        "policy_collections_allowed" => BridgeError::Invalid(ORG_DOES_NOT_ALLOW.into()),
        "policy_personal_sync" => BridgeError::Invalid("Your organization turned off personal sync for this account.".into()),
        "policy_about_me_memory" => BridgeError::Invalid("Your organization does not allow syncing memories about you.".into()),
        "approval_required" => BridgeError::Invalid(APPROVAL_REQUIRED.into()),
        "source_changed" => BridgeError::Invalid(RULE_CHANGED.into()),
        "not_found" => BridgeError::Invalid("That rule or team could not be found in Bridge Cloud.".into()),
        "role_required" => BridgeError::Invalid("You do not have permission to share rules with this team.".into()),
        _ => BridgeError::Invalid("Could not share this rule with the team.".into()),
    }
}

fn failed(error: PassError) -> BridgeError {
    match error {
        PassError::PersonChanged => BridgeError::Invalid(SOMEONE_ELSE.into()),
        other => BridgeError::Invalid(other.message()),
    }
}
