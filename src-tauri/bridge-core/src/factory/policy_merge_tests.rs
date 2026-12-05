use super::*;

fn layer(kind: PolicyLayerKind, constraints: PolicyConstraints) -> PolicyLayer {
    PolicyLayer { kind, source: format!("{} test", kind.as_str()), constraints }
}

fn tier(tier: AutonomyTier) -> PolicyConstraints {
    PolicyConstraints { max_autonomy_tier: Some(tier), ..Default::default() }
}

#[test]
fn defaults_are_the_platform_ceiling() {
    let policy = merge(&[]).unwrap();
    assert_eq!(policy, EffectivePolicy::platform_defaults());
    assert_eq!(policy.max_autonomy_tier, AutonomyTier::L4);
    assert_eq!(policy.max_budget_usd_cents, None);
    assert_eq!(policy.max_parallel_tasks, PLATFORM_MAX_PARALLEL_TASKS);
    assert_eq!(policy.max_auto_merge_risk, RiskClass::High);
    assert!(!policy.require_human_blueprint_approval);
    assert!(policy.provenance.is_empty());
}

#[test]
fn repo_can_tighten_l2_to_l1() {
    let policy = merge(&[
        layer(PolicyLayerKind::LockedOrg, tier(AutonomyTier::L2)),
        layer(PolicyLayerKind::Repo, tier(AutonomyTier::L1)),
    ])
    .unwrap();
    assert_eq!(policy.max_autonomy_tier, AutonomyTier::L1);
    assert_eq!(policy.provenance.get(&PolicyField::MaxAutonomyTier), Some(&PolicyLayerKind::Repo));
}

#[test]
fn repo_cannot_loosen_l2_to_l3() {
    let error = merge(&[
        layer(PolicyLayerKind::LockedOrg, tier(AutonomyTier::L2)),
        layer(PolicyLayerKind::Repo, tier(AutonomyTier::L3)),
    ])
    .unwrap_err();
    assert_eq!(
        error,
        PolicyMergeError::Loosening {
            layer: "repo",
            origin: "repo test".into(),
            field: "maxAutonomyTier",
            current: "l2".into(),
            requested: "l3".into(),
            set_by: "lockedOrg",
        }
    );
    assert_eq!(error.code(), "loosening");
    assert_eq!(
        error.to_string(),
        "The repo policy (repo test) tries to loosen maxAutonomyTier from l2 to l3, which lockedOrg set."
    );
    for kind in [PolicyLayerKind::Blueprint, PolicyLayerKind::Agent, PolicyLayerKind::Team] {
        assert!(matches!(
            merge(&[layer(PolicyLayerKind::LockedOrg, tier(AutonomyTier::L2)), layer(kind, tier(AutonomyTier::L4))]),
            Err(PolicyMergeError::Loosening { .. })
        ));
    }
}

#[test]
fn every_field_tightens_and_refuses_loosening() {
    struct Case {
        field: PolicyField,
        upper: PolicyConstraints,
        tighter: PolicyConstraints,
        looser: PolicyConstraints,
        check: fn(&EffectivePolicy) -> bool,
    }
    let cases = [
        Case {
            field: PolicyField::MaxAutonomyTier,
            upper: tier(AutonomyTier::L3),
            tighter: tier(AutonomyTier::L0),
            looser: tier(AutonomyTier::L4),
            check: |policy| policy.max_autonomy_tier == AutonomyTier::L0,
        },
        Case {
            field: PolicyField::MaxBudgetUsdCents,
            upper: PolicyConstraints { max_budget_usd_cents: Some(10_000), ..Default::default() },
            tighter: PolicyConstraints { max_budget_usd_cents: Some(9_999), ..Default::default() },
            looser: PolicyConstraints { max_budget_usd_cents: Some(10_001), ..Default::default() },
            check: |policy| policy.max_budget_usd_cents == Some(9_999),
        },
        Case {
            field: PolicyField::MaxBudgetTokens,
            upper: PolicyConstraints { max_budget_tokens: Some(1_000_000), ..Default::default() },
            tighter: PolicyConstraints { max_budget_tokens: Some(1), ..Default::default() },
            looser: PolicyConstraints { max_budget_tokens: Some(1_000_001), ..Default::default() },
            check: |policy| policy.max_budget_tokens == Some(1),
        },
        Case {
            field: PolicyField::MaxParallelTasks,
            upper: PolicyConstraints { max_parallel_tasks: Some(4), ..Default::default() },
            tighter: PolicyConstraints { max_parallel_tasks: Some(3), ..Default::default() },
            looser: PolicyConstraints { max_parallel_tasks: Some(5), ..Default::default() },
            check: |policy| policy.max_parallel_tasks == 3,
        },
        Case {
            field: PolicyField::MaxAutoMergeRisk,
            upper: PolicyConstraints { max_auto_merge_risk: Some(RiskClass::Medium), ..Default::default() },
            tighter: PolicyConstraints { max_auto_merge_risk: Some(RiskClass::Low), ..Default::default() },
            looser: PolicyConstraints { max_auto_merge_risk: Some(RiskClass::High), ..Default::default() },
            check: |policy| policy.max_auto_merge_risk == RiskClass::Low,
        },
        Case {
            field: PolicyField::RequireHumanBlueprintApproval,
            upper: PolicyConstraints { require_human_blueprint_approval: Some(true), ..Default::default() },
            tighter: PolicyConstraints { require_human_blueprint_approval: Some(true), ..Default::default() },
            looser: PolicyConstraints { require_human_blueprint_approval: Some(false), ..Default::default() },
            check: |policy| policy.require_human_blueprint_approval,
        },
    ];
    for case in cases {
        let tightened = merge(&[layer(PolicyLayerKind::Team, case.upper.clone()), layer(PolicyLayerKind::Agent, case.tighter)]).unwrap();
        assert!((case.check)(&tightened), "{} tightens", case.field.as_str());
        let error = merge(&[layer(PolicyLayerKind::Team, case.upper.clone()), layer(PolicyLayerKind::Agent, case.looser)]).unwrap_err();
        match error {
            PolicyMergeError::Loosening { layer, field, set_by, .. } => {
                assert_eq!((layer, field, set_by), ("agent", case.field.as_str(), "team"), "{}", case.field.as_str());
            }
            other => panic!("{}: expected loosening, got {other:?}", case.field.as_str()),
        }
        // The same value is neither tighter nor looser: accepted, provenance kept.
        let kept = merge(&[layer(PolicyLayerKind::Team, case.upper.clone()), layer(PolicyLayerKind::Agent, case.upper)]).unwrap();
        assert_eq!(kept.provenance.get(&case.field), Some(&PolicyLayerKind::Team), "{}", case.field.as_str());
    }
}

#[test]
fn defaults_refuse_loosening_too() {
    let error = merge(&[layer(
        PolicyLayerKind::Platform,
        PolicyConstraints { max_parallel_tasks: Some(PLATFORM_MAX_PARALLEL_TASKS + 1), ..Default::default() },
    )])
    .unwrap_err();
    assert!(matches!(error, PolicyMergeError::Loosening { set_by: "platform defaults", field: "maxParallelTasks", .. }));
    let error = merge(&[layer(
        PolicyLayerKind::Agent,
        PolicyConstraints { max_auto_merge_risk: Some(RiskClass::Critical), ..Default::default() },
    )])
    .unwrap_err();
    assert!(matches!(error, PolicyMergeError::Loosening { field: "maxAutoMergeRisk", .. }));
    // Turning off a requirement nobody set is not a loosening.
    let policy = merge(&[layer(
        PolicyLayerKind::Repo,
        PolicyConstraints { require_human_blueprint_approval: Some(false), ..Default::default() },
    )])
    .unwrap();
    assert!(!policy.require_human_blueprint_approval);
    assert!(policy.provenance.is_empty());
}

#[test]
fn an_unlimited_budget_takes_any_limit_and_silence_lifts_none() {
    let policy = merge(&[
        layer(PolicyLayerKind::Team, PolicyConstraints { max_budget_usd_cents: Some(500), ..Default::default() }),
        layer(PolicyLayerKind::Repo, PolicyConstraints::default()),
    ])
    .unwrap();
    assert_eq!(policy.max_budget_usd_cents, Some(500));
    assert_eq!(policy.max_budget_tokens, None);
    let policy = merge(&[layer(PolicyLayerKind::Agent, PolicyConstraints { max_budget_tokens: Some(0), ..Default::default() })]).unwrap();
    assert_eq!(policy.max_budget_tokens, Some(0));
}

#[test]
fn negative_limits_are_refused() {
    let error = merge(&[layer(PolicyLayerKind::Repo, PolicyConstraints { max_budget_usd_cents: Some(-1), ..Default::default() })]).unwrap_err();
    assert_eq!(error, PolicyMergeError::Negative { layer: "repo", field: "maxBudgetUsdCents" });
    assert_eq!(error.code(), "negative_limit");
    let error = merge(&[layer(PolicyLayerKind::Repo, PolicyConstraints { max_budget_tokens: Some(-5), ..Default::default() })]).unwrap_err();
    assert_eq!(error, PolicyMergeError::Negative { layer: "repo", field: "maxBudgetTokens" });
}

#[test]
fn zero_parallel_tasks_is_refused_but_one_is_allowed() {
    let error = merge(&[layer(PolicyLayerKind::Blueprint, PolicyConstraints { max_parallel_tasks: Some(0), ..Default::default() })]).unwrap_err();
    assert_eq!(error, PolicyMergeError::Zero { layer: "blueprint", field: "maxParallelTasks" });
    assert_eq!(error.code(), "zero_limit");
    let policy = merge(&[layer(PolicyLayerKind::Agent, PolicyConstraints { max_parallel_tasks: Some(1), ..Default::default() })]).unwrap();
    assert_eq!(policy.max_parallel_tasks, 1);
}

#[test]
fn layers_out_of_order_or_repeated_are_rejected() {
    let error = merge(&[
        layer(PolicyLayerKind::Repo, PolicyConstraints::default()),
        layer(PolicyLayerKind::Team, PolicyConstraints::default()),
    ])
    .unwrap_err();
    assert_eq!(error, PolicyMergeError::LayerOutOfOrder { kind: "team", after: "repo" });
    assert_eq!(error.code(), "layer_out_of_order");
    let error = merge(&[
        layer(PolicyLayerKind::Team, PolicyConstraints::default()),
        layer(PolicyLayerKind::Team, PolicyConstraints::default()),
    ])
    .unwrap_err();
    assert_eq!(error, PolicyMergeError::LayerOutOfOrder { kind: "team", after: "team" });
    // Skipping layers is fine; every kind in order is fine.
    let all = [
        PolicyLayerKind::Platform,
        PolicyLayerKind::LockedOrg,
        PolicyLayerKind::Team,
        PolicyLayerKind::Repo,
        PolicyLayerKind::Blueprint,
        PolicyLayerKind::Agent,
    ];
    assert!(merge(&all.map(|kind| layer(kind, PolicyConstraints::default()))).is_ok());
    assert!(merge(&[layer(PolicyLayerKind::Platform, tier(AutonomyTier::L3)), layer(PolicyLayerKind::Agent, tier(AutonomyTier::L3))]).is_ok());
}

#[test]
fn provenance_names_the_tightest_layer() {
    let policy = merge(&[
        layer(PolicyLayerKind::Platform, tier(AutonomyTier::L3)),
        layer(PolicyLayerKind::LockedOrg, tier(AutonomyTier::L3)),
        layer(PolicyLayerKind::Team, PolicyConstraints { max_parallel_tasks: Some(2), ..tier(AutonomyTier::L2) }),
        layer(PolicyLayerKind::Blueprint, tier(AutonomyTier::L1)),
    ])
    .unwrap();
    assert_eq!(policy.max_autonomy_tier, AutonomyTier::L1);
    assert_eq!(policy.provenance.get(&PolicyField::MaxAutonomyTier), Some(&PolicyLayerKind::Blueprint));
    assert_eq!(policy.provenance.get(&PolicyField::MaxParallelTasks), Some(&PolicyLayerKind::Team));
    assert_eq!(policy.provenance.get(&PolicyField::MaxBudgetTokens), None);
}

#[test]
fn hash_is_stable_and_sensitive() {
    let base = merge(&[layer(PolicyLayerKind::Team, tier(AutonomyTier::L2))]).unwrap();
    let again = merge(&[layer(PolicyLayerKind::Team, tier(AutonomyTier::L2))]).unwrap();
    assert_eq!(base.hash().unwrap(), again.hash().unwrap());
    assert!(super::super::canonical::is_sha256_hex(&base.hash().unwrap()));
    let tighter = merge(&[layer(PolicyLayerKind::Team, tier(AutonomyTier::L1))]).unwrap();
    assert_ne!(base.hash().unwrap(), tighter.hash().unwrap());
    // Same values, different source of the value: a different policy.
    let other_layer = merge(&[layer(PolicyLayerKind::Repo, tier(AutonomyTier::L2))]).unwrap();
    assert_ne!(base.hash().unwrap(), other_layer.hash().unwrap());
}

#[test]
fn constraints_refuse_unknown_fields() {
    assert!(serde_json::from_str::<PolicyConstraints>(r#"{"maxAutonomyTier":"l1"}"#).is_ok());
    assert!(serde_json::from_str::<PolicyConstraints>(r#"{"maxAutonomyTier":"l1","allowEverything":true}"#).is_err());
}

fn grants(local: Option<bool>, subscriptions: Option<bool>) -> PolicyConstraints {
    PolicyConstraints { allow_local_worktree: local, allow_consumer_subscriptions: subscriptions, ..Default::default() }
}

fn cidrs(list: &[&str]) -> PolicyConstraints {
    PolicyConstraints {
        egress_allow_private_cidrs: Some(list.iter().map(ToString::to_string).collect()),
        ..Default::default()
    }
}

#[test]
fn a_grant_is_undecided_until_a_layer_decides_and_a_refusal_is_final() {
    let undecided = merge(&[]).unwrap();
    assert_eq!(undecided.allow_local_worktree, None);
    assert!(!undecided.granted_by_org(PolicyField::AllowLocalWorktree));

    let org = merge(&[layer(PolicyLayerKind::LockedOrg, grants(Some(true), Some(true)))]).unwrap();
    assert_eq!(org.allow_local_worktree, Some(true));
    assert!(org.granted_by_org(PolicyField::AllowLocalWorktree));
    assert!(org.granted_by_org(PolicyField::AllowConsumerSubscriptions));

    // true over true keeps the org's provenance.
    let kept = merge(&[
        layer(PolicyLayerKind::LockedOrg, grants(Some(true), None)),
        layer(PolicyLayerKind::Repo, grants(Some(true), None)),
    ])
    .unwrap();
    assert!(kept.granted_by_org(PolicyField::AllowLocalWorktree));

    // A lower layer may refuse what the org granted.
    let refused = merge(&[
        layer(PolicyLayerKind::LockedOrg, grants(Some(true), None)),
        layer(PolicyLayerKind::Team, grants(Some(false), None)),
    ])
    .unwrap();
    assert_eq!(refused.allow_local_worktree, Some(false));
    assert!(!refused.granted_by_org(PolicyField::AllowLocalWorktree));

    // Nobody grants after a refusal.
    let error = merge(&[
        layer(PolicyLayerKind::LockedOrg, grants(None, Some(false))),
        layer(PolicyLayerKind::Repo, grants(None, Some(true))),
    ])
    .unwrap_err();
    assert_eq!(error.code(), "loosening");
    assert!(error.to_string().contains("allowConsumerSubscriptions"), "{error}");
    assert!(error.to_string().contains("lockedOrg"), "{error}");
}

#[test]
fn a_grant_from_below_the_org_is_not_an_org_grant() {
    let team = merge(&[layer(PolicyLayerKind::Team, grants(Some(true), Some(true)))]).unwrap();
    assert_eq!(team.allow_local_worktree, Some(true));
    assert!(!team.granted_by_org(PolicyField::AllowLocalWorktree));
    assert!(!team.granted_by_org(PolicyField::AllowConsumerSubscriptions));
    assert!(!team.granted_by_org(PolicyField::MaxAutonomyTier));
}

#[test]
fn private_cidrs_are_opened_by_the_org_and_only_narrowed_below_it() {
    let org = merge(&[layer(PolicyLayerKind::LockedOrg, cidrs(&["10.20.3.4/16", "fd00::/8", "10.20.0.0/16"]))]).unwrap();
    assert_eq!(org.egress_allow_private_cidrs, vec!["10.20.0.0/16".to_string(), "fd00::/8".to_string()]);
    assert_eq!(org.provenance.get(&PolicyField::EgressAllowPrivateCidrs), Some(&PolicyLayerKind::LockedOrg));

    let narrowed = merge(&[
        layer(PolicyLayerKind::LockedOrg, cidrs(&["10.20.0.0/16"])),
        layer(PolicyLayerKind::Repo, cidrs(&["10.20.5.0/24"])),
    ])
    .unwrap();
    assert_eq!(narrowed.egress_allow_private_cidrs, vec!["10.20.5.0/24".to_string()]);

    let closed = merge(&[
        layer(PolicyLayerKind::LockedOrg, cidrs(&["10.20.0.0/16"])),
        layer(PolicyLayerKind::Team, cidrs(&[])),
    ])
    .unwrap();
    assert!(closed.egress_allow_private_cidrs.is_empty());

    for (higher, lower) in [(vec!["10.20.0.0/16"], vec!["10.0.0.0/8"]), (vec!["10.20.0.0/16"], vec!["192.168.0.0/16"]), (vec![], vec!["10.0.0.0/8"])] {
        let error = merge(&[layer(PolicyLayerKind::LockedOrg, cidrs(&higher)), layer(PolicyLayerKind::Team, cidrs(&lower))]).unwrap_err();
        assert_eq!(error.code(), "loosening", "{higher:?} then {lower:?}");
    }
    // Only the platform or org layer may open a network in the first place.
    for kind in [PolicyLayerKind::Team, PolicyLayerKind::Repo, PolicyLayerKind::Blueprint, PolicyLayerKind::Agent] {
        let error = merge(&[layer(kind, cidrs(&["10.0.0.0/8"]))]).unwrap_err();
        assert_eq!(error.code(), "loosening", "{kind:?}");
    }
    assert!(merge(&[layer(PolicyLayerKind::Platform, cidrs(&["10.0.0.0/8"]))]).is_ok());
    // The org may not widen what the platform opened.
    let error = merge(&[
        layer(PolicyLayerKind::Platform, cidrs(&["10.20.0.0/16"])),
        layer(PolicyLayerKind::LockedOrg, cidrs(&["10.0.0.0/8"])),
    ])
    .unwrap_err();
    assert_eq!(error.code(), "loosening");
}

#[test]
fn public_link_local_and_malformed_cidrs_are_refused() {
    for bad in ["8.8.8.0/24", "169.254.0.0/16", "127.0.0.0/8", "0.0.0.0/0", "not a cidr"] {
        let error = merge(&[layer(PolicyLayerKind::LockedOrg, cidrs(&[bad]))]).unwrap_err();
        assert_eq!(error.code(), "invalid_cidr", "{bad}");
        assert!(error.to_string().contains("lockedOrg"), "{error}");
    }
    let many: Vec<String> = (0..=egress::MAX_PRIVATE_CIDRS).map(|i| format!("10.{i}.0.0/16")).collect();
    let error = merge(&[layer(
        PolicyLayerKind::LockedOrg,
        PolicyConstraints { egress_allow_private_cidrs: Some(many), ..Default::default() },
    )])
    .unwrap_err();
    assert_eq!(error.code(), "invalid_cidr");
}

#[test]
fn a_p1_policy_serializes_and_hashes_as_it_did() {
    // The exact canonical JSON P1 stored for the platform defaults.
    let p1 = r#"{"maxAutoMergeRisk":"high","maxAutonomyTier":"l4","maxBudgetTokens":null,"maxBudgetUsdCents":null,"maxParallelTasks":16,"provenance":{},"requireHumanBlueprintApproval":false}"#;
    let defaults = EffectivePolicy::platform_defaults();
    assert_eq!(canonical_json_of(&defaults).unwrap(), p1);
    assert_eq!(defaults.hash().unwrap(), sha256_hex(p1.as_bytes()));
    // A stored P1 row still reads back.
    let read: EffectivePolicy = serde_json::from_str(p1).unwrap();
    assert_eq!(read, defaults);
    // The new fields appear only once decided.
    let decided = merge(&[layer(PolicyLayerKind::LockedOrg, grants(Some(false), None))]).unwrap();
    let json = canonical_json_of(&decided).unwrap();
    assert!(json.contains(r#""allowLocalWorktree":false"#), "{json}");
    assert!(!json.contains("allowConsumerSubscriptions"), "{json}");
    assert_ne!(decided.hash().unwrap(), defaults.hash().unwrap());
}

#[test]
fn every_new_field_has_a_stable_name() {
    assert_eq!(PolicyField::AllowLocalWorktree.as_str(), "allowLocalWorktree");
    assert_eq!(PolicyField::AllowConsumerSubscriptions.as_str(), "allowConsumerSubscriptions");
    assert_eq!(PolicyField::EgressAllowPrivateCidrs.as_str(), "egressAllowPrivateCidrs");
    let parsed: PolicyConstraints =
        serde_json::from_str(r#"{"allowLocalWorktree":true,"egressAllowPrivateCidrs":["10.0.0.0/8"]}"#).unwrap();
    assert_eq!(parsed.allow_local_worktree, Some(true));
}

fn requirements(ci: Option<bool>, cross: Option<bool>) -> PolicyConstraints {
    PolicyConstraints { ci_required: ci, cross_family_verification: cross, ..Default::default() }
}

#[test]
fn verification_requirements_turn_on_and_never_off_below() {
    let defaults = EffectivePolicy::platform_defaults();
    assert!(!defaults.ci_required && !defaults.cross_family_verification);

    let on = merge(&[layer(PolicyLayerKind::Repo, requirements(Some(true), Some(true)))]).unwrap();
    assert!(on.ci_required && on.cross_family_verification);
    assert_eq!(on.provenance.get(&PolicyField::CiRequired), Some(&PolicyLayerKind::Repo));

    for constraints in [requirements(Some(false), None), requirements(None, Some(false))] {
        let error = merge(&[
            layer(PolicyLayerKind::LockedOrg, requirements(Some(true), Some(true))),
            layer(PolicyLayerKind::Repo, constraints),
        ])
        .unwrap_err();
        assert_eq!(error.code(), "loosening");
        assert!(error.to_string().contains("lockedOrg"), "{error}");
    }
    // Saying "on" again, or off where nothing required it, is fine.
    merge(&[layer(PolicyLayerKind::LockedOrg, requirements(Some(true), None)), layer(PolicyLayerKind::Team, requirements(Some(true), Some(false)))]).unwrap();
}

#[test]
fn a_policy_without_the_requirements_reads_and_hashes_as_before() {
    let defaults = EffectivePolicy::platform_defaults();
    let json = canonical_json_of(&defaults).unwrap();
    assert!(!json.contains("ciRequired") && !json.contains("crossFamilyVerification"), "{json}");
    let read: EffectivePolicy = serde_json::from_str(&json).unwrap();
    assert_eq!(read, defaults);
    let on = merge(&[layer(PolicyLayerKind::LockedOrg, requirements(Some(true), None))]).unwrap();
    assert!(canonical_json_of(&on).unwrap().contains(r#""ciRequired":true"#));
    assert_eq!(PolicyField::CiRequired.as_str(), "ciRequired");
    assert_eq!(PolicyField::CrossFamilyVerification.as_str(), "crossFamilyVerification");
}

#[test]
fn evidence_retention_defaults_to_30_and_a_lower_layer_only_shortens_it() {
    let layer = |kind, days| PolicyLayer { kind, source: format!("{kind:?}"), constraints: PolicyConstraints { evidence_retention_days: Some(days), ..Default::default() } };
    assert_eq!(EffectivePolicy::platform_defaults().evidence_retention_days, 30);
    let longer = merge(&[layer(PolicyLayerKind::Repo, 365)]).unwrap();
    assert_eq!(longer.evidence_retention_days, 365, "with no cap above, a repo may keep evidence a year");
    let capped = merge(&[layer(PolicyLayerKind::LockedOrg, 90), layer(PolicyLayerKind::Repo, 30)]).unwrap();
    assert_eq!(capped.evidence_retention_days, 30);
    let error = merge(&[layer(PolicyLayerKind::LockedOrg, 90), layer(PolicyLayerKind::Repo, 365)]).unwrap_err();
    assert_eq!(error.code(), "loosening");
    assert_eq!(merge(&[layer(PolicyLayerKind::Repo, 45)]).unwrap_err().code(), "unsupported_retention");
    let old: EffectivePolicy = serde_json::from_str(&serde_json::to_string(&EffectivePolicy::platform_defaults()).unwrap()).unwrap();
    assert_eq!(old.evidence_retention_days, 30);
    assert!(!serde_json::to_string(&EffectivePolicy::platform_defaults()).unwrap().contains("evidenceRetentionDays"), "the default hashes as before");
}
