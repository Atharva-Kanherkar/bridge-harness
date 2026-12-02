//! `sync/list_sync_devices`, `sync/revoke_sync_device` and
//! `sync/delete_cloud_data`. Unlike the status and the switch these talk to
//! Bridge Cloud while the caller waits, through the engine's call path. While
//! sync is unavailable each answers the status's reason and makes no request.

use super::client::{CallError, CloudDevice};
use super::config::Config;
use super::engine::{Auth, PassError, Session};
use super::status::status_with;
use super::store;
use super::worker::AccountAuth;
use crate::runtime::BridgeCore;
use crate::BridgeError;
use bridge_protocol::messages::{SyncDevice, SyncDevices, SyncStatus};
use std::cmp::Reverse;
use std::sync::Arc;

const THIS_MAC: &str = "This is the Mac you are using, so it cannot be removed here.";
const NOT_YOURS: &str = "That device is not one of yours.";
const NO_PERSONAL_OWNER: &str = "Bridge Cloud has no data of your own to delete.";
const SOMEONE_ELSE: &str = "Someone else signed in to Bridge, so nothing was changed.";
const DELETED_THEN_SOMEONE_ELSE: &str = "The cloud data was deleted, and someone else has signed in to Bridge since.";

pub fn list_devices(core: &Arc<BridgeCore>) -> Result<SyncDevices, BridgeError> {
    let account_available = crate::bridge_account::status(core)?.available;
    list_devices_with(core, Config::resolve().as_ref(), account_available, &AccountAuth(core.clone()))
}

pub fn revoke_device(core: &Arc<BridgeCore>, device_id: &str) -> Result<SyncDevices, BridgeError> {
    let account_available = crate::bridge_account::status(core)?.available;
    revoke_device_with(core, Config::resolve().as_ref(), account_available, &AccountAuth(core.clone()), device_id)
}

pub fn delete_cloud_data(core: &Arc<BridgeCore>) -> Result<SyncStatus, BridgeError> {
    let account_available = crate::bridge_account::status(core)?.available;
    delete_cloud_data_with(core, Config::resolve().as_ref(), account_available, &AccountAuth(core.clone()))
}

/// The address to call, or the reason sync is unavailable as the status
/// gives it.
fn available<'c>(core: &BridgeCore, config: Option<&'c Config>, account_available: bool) -> Result<&'c Config, BridgeError> {
    match (status_with(core, config, account_available)?.reason, config) {
        (None, Some(config)) => Ok(config),
        (reason, _) => Err(BridgeError::Invalid(reason.unwrap_or_default())),
    }
}

/// The person's devices, this install's first. If this install is not yet
/// their device it is made one and registered first, as a sync pass does.
pub(crate) fn list_devices_with(core: &BridgeCore, config: Option<&Config>, account_available: bool, auth: &dyn Auth) -> Result<SyncDevices, BridgeError> {
    let config = available(core, config, account_available)?;
    // Serialized with sync passes so a revoke + re-sign-in cannot race with a
    // pass's `/v1/me` and register two devices for this Mac.
    let _exclusive = core.sync.exclusive();
    let mut session = Session::open(core, config, auth).map_err(failed)?;
    session.me().map_err(failed)?;
    fresh_list(&mut session)
}

/// Revoke another of the person's devices and answer the fresh list. This
/// install's own device is refused before any request: the cloud would let a
/// device revoke itself.
pub(crate) fn revoke_device_with(
    core: &BridgeCore,
    config: Option<&Config>,
    account_available: bool,
    auth: &dyn Auth,
    device_id: &str,
) -> Result<SyncDevices, BridgeError> {
    let config = available(core, config, account_available)?;
    let _exclusive = core.sync.exclusive();
    // The device checked is the one of the session that sends the request,
    // so a sign-in in between cannot make it check one person's device and
    // revoke another's. Opening it asks the cloud nothing.
    let mut session = Session::open(core, config, auth).map_err(failed)?;
    if session.device_id() == device_id {
        return Err(BridgeError::Invalid(THIS_MAC.into()));
    }
    match session.call(|client, token, device| client.revoke_device(token, device, device_id)) {
        Ok(()) => {}
        // Not the person's, or not an id at all: nothing was sent for the latter.
        Err(CallError::NotFound | CallError::Malformed) => return Err(BridgeError::Invalid(NOT_YOURS.into())),
        Err(error) => return Err(failed(error.into())),
    }
    super::announce(core);
    fresh_list(&mut session)
}

/// Delete what Bridge Cloud holds under the person's own owner. Only after
/// the cloud confirms it, and in one transaction, this install turns every
/// collection off for them and forgets that owner's queue, cursors and
/// watermarks. Settings, taste rules and this device are left as they are.
pub(crate) fn delete_cloud_data_with(core: &BridgeCore, config: Option<&Config>, account_available: bool, auth: &dyn Auth) -> Result<SyncStatus, BridgeError> {
    let config = available(core, config, account_available)?;
    // No pass runs from here to the end of the cleanup: one could otherwise
    // ask `/v1/me` after the cloud deleted the owner, get a fresh one and push
    // everything to it, or apply a page pulled before the delete afterwards.
    // A pass that waited reads the switches as this leaves them.
    let _exclusive = core.sync.exclusive();
    let mut session = Session::open(core, config, auth).map_err(failed)?;
    // The cloud deletes an owner only for a registered device.
    let me = session.me().map_err(failed)?;
    let owner = me.owners.iter().find(|owner| owner.kind == "person").ok_or_else(|| BridgeError::Invalid(NO_PERSONAL_OWNER.into()))?;
    session.same_person().map_err(failed)?;
    session
        .call(|client, token, device| client.delete_owner(token, device, &owner.id))
        .map_err(|error| failed(error.into()))?;
    {
        // The cloud data is gone whoever is signed in now, so this is
        // recorded for the person it belonged to.
        let mut db = core.try_db()?;
        let tx = db.transaction()?;
        store::forget_cloud_data(&tx, session.person_id(), &owner.id)?;
        tx.commit()?;
    }
    super::announce(core);
    // Someone else signed in while it ran: their status is not the answer
    // to this person's delete.
    let now_signed_in = crate::bridge_account::stored_user(&*core.try_db()?)?.map(|person| person.id);
    if now_signed_in.as_deref() != Some(session.person_id()) {
        return Err(BridgeError::Invalid(DELETED_THEN_SOMEONE_ELSE.into()));
    }
    status_with(core, Some(config), account_available)
}

fn fresh_list(session: &mut Session<'_>) -> Result<SyncDevices, BridgeError> {
    let devices = session.call(|client, token, device| client.list_devices(token, device)).map_err(|error| failed(error.into()))?;
    session.same_person().map_err(failed)?;
    Ok(SyncDevices { devices: arrange(devices, session.device_id()) })
}

/// Revoked devices left out; this install first, then the most recently seen.
fn arrange(devices: Vec<CloudDevice>, current: &str) -> Vec<SyncDevice> {
    let mut out: Vec<SyncDevice> = devices
        .into_iter()
        .filter(|device| device.revoked_at.is_none())
        .map(|device| SyncDevice {
            current: device.id == current,
            id: device.id,
            name: device.name,
            platform: device.platform,
            last_seen_at: device.last_seen_at,
        })
        .collect();
    // Stamps are ISO 8601 in one format, so text order is time order; a
    // device never seen sorts last.
    out.sort_by(|a, b| {
        (Reverse(a.current), Reverse(a.last_seen_at.as_deref()), &a.id).cmp(&(Reverse(b.current), Reverse(b.last_seen_at.as_deref()), &b.id))
    });
    out
}

fn failed(error: PassError) -> BridgeError {
    match error {
        PassError::PersonChanged => BridgeError::Invalid(SOMEONE_ELSE.into()),
        other => BridgeError::Invalid(other.message()),
    }
}
