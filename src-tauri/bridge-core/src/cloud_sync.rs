pub(crate) mod artifacts;
pub(crate) mod client;
pub(crate) mod comments;
pub(crate) mod page_storage;
pub mod collection;
mod config;
mod devices;
pub mod effective;
pub(crate) mod engine;
pub(crate) mod insights;
pub(crate) mod memory;
pub(crate) mod notes;
pub(crate) mod orgs;
pub(crate) mod policy;
pub(crate) mod settings;
pub(crate) mod mirror;
pub(crate) mod share_latest;
pub(crate) mod shared;
mod status;
pub(crate) mod store;
pub(crate) mod taste_rules;
mod worker;
pub(crate) mod workflows;

pub use collection::{Applied, Collection, LocalChange, LocalChanges, LocalRefusal, PulledRecord};
pub use config::{Config, CLOUD_URL_ENV};
pub use devices::{delete_cloud_data, list_devices, revoke_device};
pub use orgs::{delete_shared_workflow, edit_shared_workflow, leave_cloud_owner, list_cloud_owners, share_taste_rule, share_workflow};
pub use policy::{effective_telemetry, repository_matches, EffectiveTelemetry};
pub use status::{acknowledge_managed_notice, acknowledge_telemetry_notice, run_now, set_collection, status};
pub use worker::{notify_local_change, register_collection, start_cloud_sync, wake, SyncRuntime};
pub(crate) use worker::AccountAuth;
#[cfg(test)]
pub(crate) use worker::CloudAccess;

use crate::events::CoreEvent;
use crate::runtime::BridgeCore;

fn announce(core: &BridgeCore) {
    core.events.publish(CoreEvent::SyncChanged);
}

#[doc(hidden)]
pub mod fuzz_hooks {
    use crate::BridgeError;
    use bridge_protocol::messages as wire;
    use rusqlite::Connection;

    pub fn workflow_payload(definition: &wire::WorkflowDefinition) -> serde_json::Value {
        super::workflows::fuzz_payload(definition)
    }

    pub fn reconcile_shared_workflows(db: &mut Connection) -> Result<(), BridgeError> {
        let tx = db.transaction()?;
        super::workflows::reconcile_shared(&tx)?;
        tx.commit()?;
        Ok(())
    }

    pub fn forget_owner(db: &mut Connection, owner_id: &str) -> Result<(), BridgeError> {
        let tx = db.transaction()?;
        super::store::forget_owner(&tx, owner_id)?;
        super::workflows::reconcile_shared(&tx)?;
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
