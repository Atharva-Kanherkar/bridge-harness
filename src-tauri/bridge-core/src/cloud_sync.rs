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

mod client;
pub mod collection;
mod config;
pub(crate) mod engine;
pub(crate) mod store;
mod worker;

pub use collection::{Collection, LocalChange, LocalChanges, PulledRecord};
pub use config::{Config, CLOUD_URL_ENV};
pub use worker::{notify_local_change, register_collection, start_cloud_sync, wake, SyncRuntime};

use crate::runtime::BridgeCore;

/// Something a client shows about sync moved. The `sync/changed` hint is
/// published from here once the sync protocol exists.
fn announce(_core: &BridgeCore) {}

#[cfg(test)]
mod tests;
