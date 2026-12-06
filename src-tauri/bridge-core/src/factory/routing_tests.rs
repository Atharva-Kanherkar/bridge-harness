use super::*;
use crate::delegation::Effort;
use crate::model::{CapabilityTier, ModelOption};
use crate::model_profiles::{recommended_profiles, save_profiles, ProfileSelectionMode};

fn model(id: &str, tier: CapabilityTier) -> ModelOption {
    ModelOption {
        id: id.into(),
        label: id.into(),
        tier,
        available: true,
        compatible: true,
        lifecycle: crate::model::ModelLifecycle::Stable,
        source: crate::model::ModelCatalogSource::CuratedFallback,
        supported_effort_levels: Vec::new(),
        speed_tiers: Vec::new(),
        default_for_tier: true,
    }
}

pub(crate) fn catalog() -> Vec<AdapterDescriptor> {
    vec![AdapterDescriptor {
        sandbox_modes: crate::model::SandboxMode::ALL.to_vec(),
        id: "provider-a".into(),
        label: "Provider A".into(),
        available: true,
        auth_state: crate::model::AuthState::Unknown,
        version: Some("1".into()),
        capabilities: vec!["tools".into()],
        unavailable_kind: None,
        unavailable_reason: None,
        models: vec![
            model("fast-model", CapabilityTier::Fast),
            model("standard-model", CapabilityTier::Standard),
            model("frontier-model", CapabilityTier::Strong),
        ],
        default_model: Some("standard-model".into()),
        model_catalog: crate::model::ModelCatalogDiagnostics::curated(),
    }]
}

/// A database with the recommended profiles saved.
pub(crate) fn configured() -> Connection {
    let db = crate::factory::store::tests::memory_db();
    let mut drafts = recommended_profiles(&catalog()).unwrap();
    for draft in &mut drafts {
        draft.selection_mode = Some(ProfileSelectionMode::TrackStandard);
        draft.pinned = false;
    }
    save_profiles(&db, &catalog(), &drafts).unwrap();
    db
}

#[test]
fn reasoning_stages_use_the_planner_and_coding_stages_the_implementer() {
    for stage in [FactoryWorkStage::Shaping, FactoryWorkStage::Blueprint, FactoryWorkStage::SecurityReview, FactoryWorkStage::ArchitectureReview] {
        assert_eq!(purpose_for(stage), ProfilePurpose::Planner, "{stage}");
    }
    for stage in [FactoryWorkStage::Build, FactoryWorkStage::LintFix, FactoryWorkStage::RebaseConflict] {
        assert_eq!(purpose_for(stage), ProfilePurpose::Implementer, "{stage}");
    }
    assert_eq!(purpose_for(FactoryWorkStage::Verify), ProfilePurpose::Verifier);
    assert_eq!(FactoryWorkStage::ALL.len(), 8, "a new stage needs a row above");
}

#[test]
fn each_stage_routes_to_its_saved_profile() {
    let db = configured();
    let catalog = catalog();
    for (stage, model) in [
        (FactoryWorkStage::Shaping, "frontier-model"),
        (FactoryWorkStage::Blueprint, "frontier-model"),
        (FactoryWorkStage::Build, "standard-model"),
        (FactoryWorkStage::RebaseConflict, "standard-model"),
        (FactoryWorkStage::Verify, "standard-model"),
    ] {
        let route = route(&db, &catalog, stage).unwrap();
        assert_eq!((route.stage, route.profile.provider.as_str(), route.profile.model.as_str()), (stage, "provider-a", model), "{stage}");
        assert_eq!(route.profile.purpose, route.purpose);
    }
}

#[test]
fn a_profile_the_person_pinned_wins() {
    let db = crate::factory::store::tests::memory_db();
    let catalog = catalog();
    let mut drafts = recommended_profiles(&catalog).unwrap();
    for draft in &mut drafts {
        draft.selection_mode = Some(ProfileSelectionMode::TrackStandard);
        draft.pinned = false;
        if draft.purpose == ProfilePurpose::Implementer {
            draft.model = "fast-model".into();
            draft.effort = Effort::Low;
            draft.selection_mode = Some(ProfileSelectionMode::Pinned);
            draft.pinned = true;
        }
    }
    save_profiles(&db, &catalog, &drafts).unwrap();
    let build = route(&db, &catalog, FactoryWorkStage::Build).unwrap();
    assert_eq!((build.profile.model.as_str(), build.profile.effort), ("fast-model", Effort::Low));
    assert_eq!(route(&db, &catalog, FactoryWorkStage::Blueprint).unwrap().profile.model, "frontier-model");
}

#[test]
fn without_model_setup_every_stage_is_refused() {
    let db = crate::factory::store::tests::memory_db();
    let error = route(&db, &catalog(), FactoryWorkStage::Build).unwrap_err();
    assert_eq!(error.code(), "no_profile");
    assert!(error.to_string().contains("build"), "{error}");
    // Set up, but the provider went away.
    let db = configured();
    let mut gone = catalog();
    gone[0].available = false;
    assert_eq!(route(&db, &gone, FactoryWorkStage::Shaping).unwrap_err().code(), "no_profile");
}
