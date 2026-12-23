//! End-to-end Auto sandbox execution helpers: harness launch recipes,
//! autonomous toolchain inventory/ledger, host-side evidence collection,
//! delivery, and run loop coordination.
//!
//! Bridge collects, hashes, scrubs, and presents evidence; it never verifies,
//! parses evidence contents to decide pass/fail, or gates run completion on
//! evidence content.

pub mod claude_login;
pub mod closed;
pub mod delivery;
pub mod evidence;
pub mod host_delivery;
pub mod memory_queue;
pub mod recipes;
pub mod repo_install;
pub mod runner;
pub mod sandbox_run;
pub mod toolchain;

#[cfg(test)]
mod closed_live_tests;
#[cfg(test)]
mod live_msb_tests;
