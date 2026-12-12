//! `sync/sync_status`, `sync/set_sync_collection` and `sync/run_sync_now`.
//! Each answers from local state at once; none waits on the cloud.

use super::config::Config;
use super::store;
use super::worker::wake;
use crate::runtime::BridgeCore;
use crate::BridgeError;
use bridge_protocol::messages::{SetSyncCollectionParams, SyncCollectionStatus, SyncManagedNotice, SyncStatus, SyncTelemetry};

const NO_ADDRESS: &str = "This build of Bridge has no Bridge Cloud address, so it does not sync.";
const NO_ACCOUNT: &str = "Sync needs a Bridge sign-in, which this build of Bridge does not have.";
const SIGNED_OUT: &str = "Sign in to Bridge to sync.";
const UNKNOWN_COLLECTION: &str = "This build of Bridge does not sync that.";

pub fn status(core: &BridgeCore) -> Result<SyncStatus, BridgeError> {
    let account_available = crate::bridge_account::status(core)?.available;
    status_with(core, Config::resolve().as_ref(), account_available)
}

pub(crate) fn status_with(core: &BridgeCore, config: Option<&Config>, account_available: bool) -> Result<SyncStatus, BridgeError> {
    let db = core.try_db()?;
    let person = crate::bridge_account::stored_user(&db)?;
    let reason = if config.is_none() {
        Some(NO_ADDRESS)
    } else if !account_available {
        Some(NO_ACCOUNT)
    } else if person.is_none() {
        Some(SIGNED_OUT)
    } else {
        None
    };
    let available = reason.is_none();
    let switches = match &person {
        Some(person) => store::switches(&db, &person.id)?,
        None => Vec::new(),
    };
    let mut collections = core.sync.collections();
    collections.sort_by_key(|collection| collection.name());
    let (held, held_by) = match &person {
        Some(person) => store::held_collections(&db, &person.id, collections.iter().map(|collection| collection.name()))?,
        None => Default::default(),
    };
    let mut out = Vec::with_capacity(collections.len());
    for collection in collections {
        let name = collection.name();
        let switch = switches.iter().find(|switch| switch.collection == name);
        let (pending, parked, refused) = match &person {
            Some(person) => (
                store::pending_count(&db, &person.id, name)?,
                store::parked_count(&db, &person.id, name)?,
                store::refusal_count(&db, &person.id, name)?,
            ),
            None => (0, 0, 0),
        };
        let last_error = switch
            .and_then(|switch| switch.last_error.clone())
            .or_else(|| (parked > 0).then(|| refused_summary(name, parked)))
            .or_else(|| (refused > 0).then(|| held_summary(name, refused)));
        // Held off by the managing organization: off, whatever the switch
        // says until the next pass turns it off.
        let policy_reason = held.contains(name).then(|| super::policy::held_by(&held_by));
        out.push(SyncCollectionStatus {
            collection: name.into(),
            enabled: policy_reason.is_none() && switch.is_some_and(|switch| switch.enabled),
            last_synced_at: switch.and_then(|switch| switch.last_synced_at.clone()),
            pending,
            last_error,
            policy_reason,
        });
    }
    let managed = match &person {
        Some(person) if available => store::managed_notice(&db, &person.id)?
            .map(|notice| SyncManagedNotice { organization_name: notice.org_name, acknowledged: notice.acknowledged }),
        _ => None,
    };
    let telemetry = match &person {
        Some(person) if available => store::telemetry_row(&db, &person.id)?.map(|row| SyncTelemetry {
            organization_name: row.telemetry.org_name.unwrap_or_default(),
            level: row.telemetry.level,
            repositories: row.telemetry.repositories,
            notice_pending: row.notice_pending,
        }),
        _ => None,
    };
    drop(db);
    let worker = core.sync.state();
    Ok(SyncStatus {
        available,
        reason: reason.map(Into::into),
        syncing: available && worker.syncing,
        last_error: worker.last_error.filter(|_| available),
        collections: out,
        managed,
        telemetry,
    })
}

/// `sync/acknowledge_telemetry_notice`: the person read what their company
/// now records of their agent work.
pub fn acknowledge_telemetry_notice(core: &BridgeCore) -> Result<SyncStatus, BridgeError> {
    let account_available = crate::bridge_account::status(core)?.available;
    acknowledge_telemetry_notice_with(core, Config::resolve().as_ref(), account_available)
}

pub(crate) fn acknowledge_telemetry_notice_with(
    core: &BridgeCore,
    config: Option<&Config>,
    account_available: bool,
) -> Result<SyncStatus, BridgeError> {
    if let Some(reason) = status_with(core, config, account_available)?.reason {
        return Err(BridgeError::Invalid(reason));
    }
    let acknowledged = {
        let db = core.try_db()?;
        let person = crate::bridge_account::stored_user(&db)?.ok_or_else(|| BridgeError::Invalid(SIGNED_OUT.into()))?;
        store::acknowledge_telemetry(&db, &person.id, chrono::Utc::now())?
    };
    if acknowledged {
        super::announce(core);
    }
    status_with(core, config, account_available)
}

/// `sync/acknowledge_managed_notice`: the person read what their company's
/// management means. Sync runs again at once.
pub fn acknowledge_managed_notice(core: &BridgeCore) -> Result<SyncStatus, BridgeError> {
    let account_available = crate::bridge_account::status(core)?.available;
    acknowledge_managed_notice_with(core, Config::resolve().as_ref(), account_available)
}

pub(crate) fn acknowledge_managed_notice_with(
    core: &BridgeCore,
    config: Option<&Config>,
    account_available: bool,
) -> Result<SyncStatus, BridgeError> {
    if let Some(reason) = status_with(core, config, account_available)?.reason {
        return Err(BridgeError::Invalid(reason));
    }
    let acknowledged = {
        let db = core.try_db()?;
        let person = crate::bridge_account::stored_user(&db)?.ok_or_else(|| BridgeError::Invalid(SIGNED_OUT.into()))?;
        store::acknowledge_managed(&db, &person.id, chrono::Utc::now())?
    };
    if acknowledged {
        wake(core);
        super::announce(core);
    }
    status_with(core, config, account_available)
}

fn held_summary(collection: &str, held: u32) -> String {
    if held == 1 {
        format!("1 {collection} change was not sent from this device.")
    } else {
        format!("{held} {collection} changes were not sent from this device.")
    }
}

fn refused_summary(collection: &str, parked: u32) -> String {
    if parked == 1 {
        format!("1 {collection} change was not accepted by Bridge Cloud.")
    } else {
        format!("{parked} {collection} changes were not accepted by Bridge Cloud.")
    }
}

/// Turn one collection on or off for the signed-in person. Off stops pushing
/// and pulling it and clears nothing. One the managing organization holds
/// off cannot be turned on.
pub fn set_collection(core: &BridgeCore, params: &SetSyncCollectionParams) -> Result<SyncStatus, BridgeError> {
    let account_available = crate::bridge_account::status(core)?.available;
    set_collection_with(core, Config::resolve().as_ref(), account_available, params)
}

pub(crate) fn set_collection_with(
    core: &BridgeCore,
    config: Option<&Config>,
    account_available: bool,
    params: &SetSyncCollectionParams,
) -> Result<SyncStatus, BridgeError> {
    if let Some(reason) = status_with(core, config, account_available)?.reason {
        return Err(BridgeError::Invalid(reason));
    }
    if !core.sync.collections().iter().any(|collection| collection.name() == params.collection) {
        return Err(BridgeError::Invalid(UNKNOWN_COLLECTION.into()));
    }
    {
        let db = core.try_db()?;
        let person = crate::bridge_account::stored_user(&db)?.ok_or_else(|| BridgeError::Invalid(SIGNED_OUT.into()))?;
        if params.enabled {
            let (held, held_by) = store::held_collections(&db, &person.id, [params.collection.as_str()])?;
            if !held.is_empty() {
                return Err(BridgeError::Invalid(super::policy::held_by(&held_by)));
            }
        }
        store::set_enabled(&db, &person.id, &params.collection, params.enabled)?;
    }
    if params.enabled {
        wake(core);
    }
    super::announce(core);
    status_with(core, config, account_available)
}

/// Wake the worker and answer the status as it is now. The pass asks
/// whether an organization manages the person, even with nothing on.
pub fn run_now(core: &BridgeCore) -> Result<SyncStatus, BridgeError> {
    core.sync.request_management_check();
    wake(core);
    status(core)
}
