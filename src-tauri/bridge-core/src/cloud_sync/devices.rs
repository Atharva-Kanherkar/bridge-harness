//! `sync/list_sync_devices`, `sync/revoke_sync_device` and
//! `sync/delete_cloud_data`.

use crate::runtime::BridgeCore;
use crate::BridgeError;
use bridge_protocol::messages::{SyncDevices, SyncStatus};

const NOT_YET: &str = "This build of Bridge cannot manage sync devices yet.";

pub fn list_devices(_core: &BridgeCore) -> Result<SyncDevices, BridgeError> {
    Err(BridgeError::Invalid(NOT_YET.into()))
}

pub fn revoke_device(_core: &BridgeCore, _device_id: &str) -> Result<SyncDevices, BridgeError> {
    Err(BridgeError::Invalid(NOT_YET.into()))
}

pub fn delete_cloud_data(_core: &BridgeCore) -> Result<SyncStatus, BridgeError> {
    Err(BridgeError::Invalid(NOT_YET.into()))
}
