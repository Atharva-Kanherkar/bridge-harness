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

pub(crate) mod client;
pub mod collection;
mod config;
mod devices;
pub mod evidence;
pub mod factory_sync;
pub mod effective;
pub(crate) mod engine;
pub(crate) mod memory;
pub(crate) mod orgs;
pub(crate) mod policy;
pub mod runner;
pub(crate) mod settings;
mod status;
pub(crate) mod store;
pub(crate) mod taste_rules;
mod worker;
pub(crate) mod workflows;

pub use collection::{Applied, Collection, LocalChange, LocalChanges, LocalRefusal, PulledRecord};
pub use config::{Config, CLOUD_URL_ENV};
pub use devices::{delete_cloud_data, list_devices, revoke_device};
pub use orgs::{leave_cloud_owner, list_cloud_owners, share_taste_rule};
pub use status::{acknowledge_managed_notice, run_now, set_collection, status};
pub use worker::{notify_local_change, register_collection, start_cloud_sync, wake, SyncRuntime};
pub(crate) use worker::AccountAuth;

use crate::events::CoreEvent;
use crate::runtime::BridgeCore;

/// Something `sync/sync_status` reports moved: tell clients to read it again.
fn announce(core: &BridgeCore) {
    core.events.publish(CoreEvent::SyncChanged);
}

#[cfg(test)]
mod tests;
