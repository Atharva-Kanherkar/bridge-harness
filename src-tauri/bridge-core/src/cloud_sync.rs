//! Bridge Cloud sync: the app half.
//!
//! Local first. A collection writes to the local store as it always has; this
//! module then queues what changed, pushes it to Bridge Cloud, and pulls what
//! other devices changed, without knowing what any record means. It is off
//! until the person turns a collection on, and signed out, built without a
//! cloud address, or with every collection off it never makes a request.
//!
//! Records are owned by an owner (a person, a team or an organization), never
//! by a person directly: cursors, the outbox and record revs are all keyed by
//! owner, and only the owners the signed-in person belongs to are touched.
//! A team's or organization's records are pulled into a table of their own,
//! never pushed, and dropped when the cloud stops listing that owner;
//! `effective` resolves them with the person's own.

pub(crate) mod artifacts;
pub(crate) mod client;
pub(crate) mod comments;
pub(crate) mod page_storage;
pub mod collection;
pub(crate) mod config;
mod devices;
pub mod effective;
pub(crate) mod engine;
pub(crate) mod insights;
pub(crate) mod memory;
pub(crate) mod notes;
pub(crate) mod orgs;
pub(crate) mod policy;
pub(crate) mod projects;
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

/// Something `sync/sync_status` reports moved: tell clients to read it again.
fn announce(core: &BridgeCore) {
    core.events.publish(CoreEvent::SyncChanged);
}

/// Entry points for the fuzz targets in `bridge-core/fuzz`. Not an API.
#[doc(hidden)]
pub mod fuzz_hooks {
    use crate::BridgeError;
    use bridge_protocol::messages as wire;
    use rusqlite::Connection;

    /// The payload a workflow syncs as.
    pub fn workflow_payload(definition: &wire::WorkflowDefinition) -> serde_json::Value {
        super::workflows::fuzz_payload(definition)
    }

    /// Make local shared workflows match `sync_shared_records`, as a pass does
    /// after a shared page. Live runs are not stopped (there is no core).
    pub fn reconcile_shared_workflows(db: &mut Connection) -> Result<(), BridgeError> {
        let tx = db.transaction()?;
        super::workflows::reconcile_shared(&tx)?;
        tx.commit()?;
        Ok(())
    }

    /// Forget an owner as `drop_departed` does, then reconcile.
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
