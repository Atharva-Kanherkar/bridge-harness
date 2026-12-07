//! End-to-end Auto sandbox execution helpers: harness launch recipes,
//! autonomous toolchain inventory/ledger, host-side evidence collection,
//! delivery, and run loop coordination.
//!
//! Bridge collects, hashes, scrubs, and presents evidence; it never verifies,
//! parses evidence contents to decide pass/fail, or gates run completion on
//! evidence content.

pub mod credentials;
pub mod delivery;
pub mod evidence;
pub mod launcher;
pub mod oauth_proxy;
pub mod recipes;
pub mod runner;
pub mod toolchain;

#[cfg(test)]
mod live_msb_tests;
