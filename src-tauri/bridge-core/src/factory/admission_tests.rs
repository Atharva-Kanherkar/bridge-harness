use super::*;
use crate::factory::policy_merge::{merge, PolicyConstraints, PolicyLayer, PolicyLayerKind};
use crate::factory::store::tests::{memory_db, person, solo, started, t0};

fn layer(kind: PolicyLayerKind, local: Option<bool>, subscriptions: Option<bool>) -> PolicyLayer {
    PolicyLayer {
        kind,
        source: format!("{} test", kind.as_str()),
        constraints: PolicyConstraints {
            allow_local_worktree: local,
            allow_consumer_subscriptions: subscriptions,
            ..PolicyConstraints::default()
        },
    }
}

fn request(provider: SandboxProviderKind, tier: AutonomyTier, org: Option<&str>, source: AuthSource) -> AdmissionRequest<'_> {
    AdmissionRequest { provider, tier, org_id: org, credential_policy: CredentialPolicy::UserManaged, auth_source: source }
}

const LOCAL: SandboxProviderKind = SandboxProviderKind::LocalWorktree;
const E2B: SandboxProviderKind = SandboxProviderKind::E2b;
const SRT: SandboxProviderKind = SandboxProviderKind::SandboxRuntime;
const HARNESS: SandboxProviderKind = SandboxProviderKind::HarnessNative;

#[test]
fn a_person_may_opt_into_a_local_worktree_at_l0_and_l1_only() {
    let undecided = EffectivePolicy::platform_defaults();
    for tier in [AutonomyTier::L0, AutonomyTier::L1] {
        assert_eq!(decide(&request(LOCAL, tier, None, AuthSource::Subscription), &undecided), Ok(()));
    }
    for tier in [AutonomyTier::L2, AutonomyTier::L3, AutonomyTier::L4] {
        let refused = decide(&request(LOCAL, tier, None, AuthSource::ApiKey), &undecided).unwrap_err();
        assert_eq!(refused, AdmissionRefusal::LocalWorktreeTier(tier));
        assert_eq!(refused.code(), "local_worktree_tier");
    }
    // Even an org grant never lifts the tier limit.
    let granted = merge(&[layer(PolicyLayerKind::LockedOrg, Some(true), None)]).unwrap();
    assert_eq!(decide(&request(LOCAL, AutonomyTier::L2, Some("org-1"), AuthSource::ApiKey), &granted).unwrap_err().code(), "local_worktree_tier");
    // A layer that turned it off wins for a person too.
    let off = merge(&[layer(PolicyLayerKind::Repo, Some(false), None)]).unwrap();
    assert_eq!(decide(&request(LOCAL, AutonomyTier::L0, None, AuthSource::ApiKey), &off).unwrap_err().code(), "local_worktree_refused");
}

#[test]
fn under_an_org_a_local_worktree_needs_the_org_layers_grant() {
    let org = Some("org-1");
    let undecided = EffectivePolicy::platform_defaults();
    assert_eq!(decide(&request(LOCAL, AutonomyTier::L1, org, AuthSource::ApiKey), &undecided).unwrap_err().code(), "local_worktree_org_disabled");
    let by_team = merge(&[layer(PolicyLayerKind::Team, Some(true), None)]).unwrap();
    assert_eq!(decide(&request(LOCAL, AutonomyTier::L1, org, AuthSource::ApiKey), &by_team).unwrap_err().code(), "local_worktree_org_disabled");
    let by_org = merge(&[layer(PolicyLayerKind::LockedOrg, Some(true), None)]).unwrap();
    assert_eq!(decide(&request(LOCAL, AutonomyTier::L1, org, AuthSource::ApiKey), &by_org), Ok(()));
    let then_refused = merge(&[layer(PolicyLayerKind::LockedOrg, Some(true), None), layer(PolicyLayerKind::Repo, Some(false), None)]).unwrap();
    assert_eq!(decide(&request(LOCAL, AutonomyTier::L1, org, AuthSource::ApiKey), &then_refused).unwrap_err().code(), "local_worktree_org_disabled");
}

#[test]
fn org_tasks_need_a_metered_credential_unless_the_org_allows_subscriptions() {
    let org = Some("org-1");
    let undecided = EffectivePolicy::platform_defaults();
    for source in [AuthSource::ApiKey, AuthSource::CloudProvider] {
        assert_eq!(decide(&request(E2B, AutonomyTier::L3, org, source), &undecided), Ok(()));
    }
    assert_eq!(decide(&request(E2B, AutonomyTier::L2, org, AuthSource::Subscription), &undecided).unwrap_err().code(), "consumer_subscription");
    for source in [AuthSource::SignedOut, AuthSource::Unknown] {
        assert_eq!(decide(&request(E2B, AutonomyTier::L2, org, source), &undecided).unwrap_err().code(), "credential_unverified");
    }
    let by_team = merge(&[layer(PolicyLayerKind::Team, None, Some(true))]).unwrap();
    assert_eq!(decide(&request(E2B, AutonomyTier::L2, org, AuthSource::Subscription), &by_team).unwrap_err().code(), "consumer_subscription");
    let by_org = merge(&[layer(PolicyLayerKind::LockedOrg, None, Some(true))]).unwrap();
    assert_eq!(decide(&request(E2B, AutonomyTier::L2, org, AuthSource::Subscription), &by_org), Ok(()));
    // A grant does not admit what Bridge cannot identify.
    assert_eq!(decide(&request(E2B, AutonomyTier::L2, org, AuthSource::Unknown), &by_org).unwrap_err().code(), "credential_unverified");
    // Without an org, a person's own subscription is fine.
    assert_eq!(decide(&request(E2B, AutonomyTier::L2, None, AuthSource::Subscription), &undecided), Ok(()));
}

#[test]
fn the_deployment_credential_policy_applies_to_every_task() {
    let policy = EffectivePolicy::platform_defaults();
    let mut solo_subscription = request(E2B, AutonomyTier::L1, None, AuthSource::Subscription);
    solo_subscription.credential_policy = CredentialPolicy::ApiKeyOnly;
    assert_eq!(decide(&solo_subscription, &policy).unwrap_err().code(), "credential_policy_violation");
    let granted = merge(&[layer(PolicyLayerKind::LockedOrg, None, Some(true))]).unwrap();
    let mut org_subscription = request(E2B, AutonomyTier::L1, Some("org-1"), AuthSource::Subscription);
    org_subscription.credential_policy = CredentialPolicy::ApiKeyOnly;
    assert_eq!(decide(&org_subscription, &granted).unwrap_err().code(), "credential_policy_violation", "an org grant never loosens the deployment");
    let mut enterprise = request(E2B, AutonomyTier::L1, Some("org-1"), AuthSource::ApiKey);
    enterprise.credential_policy = CredentialPolicy::EnterpriseManaged;
    assert_eq!(decide(&enterprise, &policy).unwrap_err().code(), "credential_policy_violation");
    enterprise.auth_source = AuthSource::CloudProvider;
    assert_eq!(decide(&enterprise, &policy), Ok(()));
}

#[test]
fn a_refusal_is_audited_on_the_chain_and_an_admission_writes_nothing() {
    let db = memory_db();
    let scope = solo();
    let run = started(&db, &scope, AutonomyTier::L2);
    let before = store::list_audit_events(&db, &scope, Some(&run.id)).unwrap().len();
    let actor = person();
    let target = AdmissionTarget { scope: &scope, run_id: &run.id, task_id: Some("task-a"), actor: &actor };
    let policy = EffectivePolicy::platform_defaults();

    admit(&db, &target, &request(E2B, AutonomyTier::L2, None, AuthSource::Subscription), &policy, t0()).unwrap();
    assert_eq!(store::list_audit_events(&db, &scope, Some(&run.id)).unwrap().len(), before, "admitted: nothing written");

    let error = admit(&db, &target, &request(LOCAL, AutonomyTier::L2, None, AuthSource::ApiKey), &policy, t0()).unwrap_err();
    assert!(matches!(error, AdmitError::Refused(AdmissionRefusal::LocalWorktreeTier(AutonomyTier::L2))));
    let events = store::list_audit_events(&db, &scope, Some(&run.id)).unwrap();
    assert_eq!(events.len(), before + 1);
    let event = events.last().unwrap();
    assert_eq!(event.event_kind, AUDIT_ADMISSION_REFUSED);
    assert_eq!(event.task_id.as_deref(), Some("task-a"));
    assert_eq!(event.actor_id, "person:p1");
    let payload: serde_json::Value = serde_json::from_str(&event.payload_json).unwrap();
    assert_eq!(
        payload,
        json!({"code": "local_worktree_tier", "provider": "localWorktree", "tier": "l2", "credentialSource": "apiKey", "credentialPolicy": "user-managed"})
    );
    assert!(store::verify_audit_chain(&db, &scope.owner_id).unwrap() > before);
}

#[test]
fn every_refusal_code_is_audited_with_its_code_and_the_chain_holds() {
    let db = memory_db();
    let scope = solo();
    let run = started(&db, &scope, AutonomyTier::L2);
    let actor = person();
    let target = AdmissionTarget { scope: &scope, run_id: &run.id, task_id: None, actor: &actor };
    let undecided = EffectivePolicy::platform_defaults();
    let off = merge(&[layer(PolicyLayerKind::Repo, Some(false), None)]).unwrap();
    let org = Some("org-1");
    let mut api_key_only = request(E2B, AutonomyTier::L1, None, AuthSource::Subscription);
    api_key_only.credential_policy = CredentialPolicy::ApiKeyOnly;
    let cases = [
        ("local_worktree_tier", request(LOCAL, AutonomyTier::L3, None, AuthSource::ApiKey), &undecided),
        ("local_worktree_org_disabled", request(LOCAL, AutonomyTier::L1, org, AuthSource::ApiKey), &undecided),
        ("local_worktree_refused", request(LOCAL, AutonomyTier::L0, None, AuthSource::ApiKey), &off),
        ("credential_policy_violation", api_key_only, &undecided),
        ("consumer_subscription", request(E2B, AutonomyTier::L1, org, AuthSource::Subscription), &undecided),
        ("credential_unverified", request(E2B, AutonomyTier::L1, org, AuthSource::SignedOut), &undecided),
    ];
    let before = store::list_audit_events(&db, &scope, Some(&run.id)).unwrap().len();
    for (code, asked, policy) in &cases {
        let Err(AdmitError::Refused(refusal)) = admit(&db, &target, asked, policy, t0()) else { panic!("{code} was admitted") };
        assert_eq!(refusal.code(), *code);
        let events = store::list_audit_events(&db, &scope, Some(&run.id)).unwrap();
        let event = events.last().unwrap();
        assert_eq!(event.event_kind, AUDIT_ADMISSION_REFUSED);
        let payload: serde_json::Value = serde_json::from_str(&event.payload_json).unwrap();
        assert_eq!(payload["code"], *code);
    }
    assert_eq!(store::list_audit_events(&db, &scope, Some(&run.id)).unwrap().len(), before + cases.len());
    store::verify_audit_chain(&db, &scope.owner_id).unwrap();
}

#[test]
fn every_refusal_and_source_has_a_distinct_stable_name() {
    let refusals = [
        AdmissionRefusal::LocalWorktreeTier(AutonomyTier::L2),
        AdmissionRefusal::LocalWorktreeOrgDisabled,
        AdmissionRefusal::LocalWorktreeRefused,
        AdmissionRefusal::CredentialPolicyViolation,
        AdmissionRefusal::ConsumerSubscription,
        AdmissionRefusal::CredentialUnverified,
    ];
    let codes: std::collections::BTreeSet<_> = refusals.iter().map(|refusal| refusal.code()).collect();
    assert_eq!(codes.len(), refusals.len());
    let sources = [AuthSource::ApiKey, AuthSource::CloudProvider, AuthSource::Subscription, AuthSource::SignedOut, AuthSource::Unknown];
    let names: std::collections::BTreeSet<_> = sources.iter().map(|source| auth_source_name(*source)).collect();
    assert_eq!(names.len(), sources.len());
}

#[test]
fn isolated_providers_are_admitted_at_every_tier_and_harness_native_is_held_like_a_worktree() {
    let undecided = EffectivePolicy::platform_defaults();
    let org = Some("org-1");
    for tier in [AutonomyTier::L0, AutonomyTier::L1, AutonomyTier::L2, AutonomyTier::L3, AutonomyTier::L4] {
        // E2B and srt confine the task themselves: every tier, solo or org.
        assert_eq!(decide(&request(E2B, tier, org, AuthSource::ApiKey), &undecided), Ok(()));
        assert_eq!(decide(&request(SRT, tier, org, AuthSource::ApiKey), &undecided), Ok(()));
        assert_eq!(decide(&request(SRT, tier, None, AuthSource::Subscription), &undecided), Ok(()));
    }
    // Harness-native runs on the host under the harness's own promise, so it
    // gets exactly the local worktree's gate: L0 and L1 only.
    for tier in [AutonomyTier::L0, AutonomyTier::L1] {
        assert_eq!(decide(&request(HARNESS, tier, None, AuthSource::Subscription), &undecided), Ok(()));
    }
    for tier in [AutonomyTier::L2, AutonomyTier::L3, AutonomyTier::L4] {
        assert_eq!(decide(&request(HARNESS, tier, None, AuthSource::Subscription), &undecided), Err(AdmissionRefusal::LocalWorktreeTier(tier)));
    }
    let granted = merge(&[layer(PolicyLayerKind::LockedOrg, Some(true), None)]).unwrap();
    assert_eq!(decide(&request(HARNESS, AutonomyTier::L3, org, AuthSource::ApiKey), &granted).unwrap_err().code(), "local_worktree_tier");
    assert_eq!(decide(&request(HARNESS, AutonomyTier::L1, org, AuthSource::ApiKey), &undecided).unwrap_err().code(), "local_worktree_org_disabled");
    assert_eq!(decide(&request(HARNESS, AutonomyTier::L1, org, AuthSource::ApiKey), &granted), Ok(()));
    let off = merge(&[layer(PolicyLayerKind::Repo, Some(false), None)]).unwrap();
    assert_eq!(decide(&request(HARNESS, AutonomyTier::L0, None, AuthSource::ApiKey), &off).unwrap_err().code(), "local_worktree_refused");
}
