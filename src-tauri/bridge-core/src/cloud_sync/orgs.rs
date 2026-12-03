//! `sync/list_cloud_owners`, `sync/leave_cloud_owner`, and
//! `sync/share_taste_rule`. Like `devices.rs`, these talk to Bridge Cloud
//! through the engine's call path while the caller waits, and answer the
//! status's unavailable reason without making a request when sync is
//! unavailable.

use super::client::{CallError, Owner, Refusal, WireChange};
use super::config::Config;
use super::engine::{Auth, PassError, Session};
use super::status::status_with;
use super::store;
use super::taste_rules;
use super::worker::AccountAuth;
use crate::runtime::BridgeCore;
use crate::BridgeError;
use bridge_protocol::messages::{CloudOwner, CloudOwners, ShareTasteRuleResult};
use std::sync::Arc;

const SOMEONE_ELSE: &str = "Someone else signed in to Bridge, so nothing was changed.";
const NOT_LEAVABLE: &str = "Only an organization or team can be left.";
const NOT_FOUND_OWNER: &str = "You are not a member of that organization or team.";
const LAST_ORG_OWNER: &str = "You are the only owner of this organization. Promote another member before leaving.";
const NOT_SHAREABLE_RULE: &str = "Only your own active or paused taste rules can be shared with a team.";
const NOT_A_TEAM: &str = "Choose a team you belong to before sharing.";
const NO_PERSONAL_OWNER: &str = "Bridge Cloud has no personal space to share this rule from.";
const APPROVAL_REQUIRED: &str = "Sharing with this team requires a team admin.";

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
    let (scope_key, payload) = {
        let db = core.try_db()?;
        taste_rules::shareable_record(&db, record_id)?
            .ok_or_else(|| BridgeError::Invalid(NOT_SHAREABLE_RULE.into()))?
    };
    let _exclusive = core.sync.exclusive();
    let mut session = Session::open(core, config, auth).map_err(failed)?;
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

    ensure_personal_rule_uploaded(core, &mut session, &personal.id, record_id, &scope_key, &payload)?;

    session.same_person().map_err(failed)?;
    let shared = match session.call(|client, token, device| {
        client.share_record(token, device, team_owner_id, taste_rules::NAME, record_id, Some(&personal.id))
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

fn ensure_personal_rule_uploaded(
    core: &BridgeCore,
    session: &mut Session<'_>,
    personal_owner_id: &str,
    record_id: &str,
    scope_key: &str,
    payload: &serde_json::Value,
) -> Result<(), BridgeError> {
    let hash = store::fingerprint(scope_key, Some(payload));
    let known = {
        let db = core.try_db()?;
        store::record_rev(&db, personal_owner_id, taste_rules::NAME, record_id)?
    };
    if known.as_ref().is_some_and(|rev| rev.rev > 0 && rev.synced_hash.as_deref() == Some(hash.as_str())) {
        return Ok(());
    }
    let change = WireChange {
        collection: taste_rules::NAME.into(),
        id: record_id.to_owned(),
        scope_key: scope_key.to_owned(),
        schema_version: taste_rules::SCHEMA_VERSION,
        payload: Some(payload.clone()),
        base_rev: known.as_ref().map_or(0, |rev| rev.rev),
        deleted: false,
    };
    let results = session
        .call(|client, token, device| client.push(token, device, personal_owner_id, std::slice::from_ref(&change)))
        .map_err(|error| failed(error.into()))?;
    let Some(first) = results.first() else {
        return Err(BridgeError::Invalid("Bridge Cloud did not answer the rule upload.".into()));
    };
    match first.status.as_str() {
        "applied" => {
            if let Some(rev) = first.rev {
                session.same_person().map_err(failed)?;
                let db = core.try_db()?;
                store::set_record_rev(&db, personal_owner_id, taste_rules::NAME, record_id, rev, &hash)?;
            }
            Ok(())
        }
        "stale" => Ok(()),
        _ => Err(BridgeError::Invalid(
            first
                .reason
                .clone()
                .unwrap_or_else(|| "Bridge Cloud refused to upload this rule before sharing.".into()),
        )),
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

fn map_share_refusal(refusal: &Refusal) -> BridgeError {
    match refusal.code.as_str() {
        "approval_required" => BridgeError::Invalid(APPROVAL_REQUIRED.into()),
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
