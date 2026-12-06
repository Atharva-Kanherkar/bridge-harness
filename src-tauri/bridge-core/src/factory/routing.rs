//! Which model profile each kind of Factory work runs on.
//!
//! Reasoning-heavy stages (shaping, the Blueprint, security and architecture
//! review) use the `planner` profile, which tracks the strong tier. Coding
//! stages (build, lint fixes, rebase conflicts) use `implementer`.
//! Verification uses `verifier`. The profiles are the ones the person saved
//! in model setup, so changing a profile there changes what Factory routes
//! to, and a profile's own fallback applies.

use bridge_protocol::messages::FactoryWorkStage;
use rusqlite::Connection;

use crate::model::AdapterDescriptor;
use crate::model_profiles::{self, ProfilePurpose, ResolvedProfile};

use super::store::FactoryError;

/// The model profile purpose a stage runs on.
pub fn purpose_for(stage: FactoryWorkStage) -> ProfilePurpose {
    match stage {
        FactoryWorkStage::Shaping
        | FactoryWorkStage::Blueprint
        | FactoryWorkStage::SecurityReview
        | FactoryWorkStage::ArchitectureReview => ProfilePurpose::Planner,
        FactoryWorkStage::Build | FactoryWorkStage::LintFix | FactoryWorkStage::RebaseConflict => ProfilePurpose::Implementer,
        FactoryWorkStage::Verify => ProfilePurpose::Verifier,
    }
}

/// A stage resolved to the model it runs on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Route {
    pub stage: FactoryWorkStage,
    pub purpose: ProfilePurpose,
    pub profile: ResolvedProfile,
}

/// Resolve `stage` against the saved model profiles and the adapters
/// available now. Refused with `no_profile` when model setup is not done or
/// no profile in the stage's fallback chain has an available model.
pub fn route(db: &Connection, descriptors: &[AdapterDescriptor], stage: FactoryWorkStage) -> Result<Route, FactoryError> {
    let purpose = purpose_for(stage);
    let profile = model_profiles::resolve_profile(db, descriptors, purpose)?.ok_or(FactoryError::NoProfile { stage })?;
    Ok(Route { stage, purpose, profile })
}

#[cfg(test)]
#[path = "routing_tests.rs"]
pub(crate) mod tests;
