use super::*;
use crate::factory::machine::Actor;
use crate::factory::policy_merge::merge;
use crate::factory::store::tests::{memory_db, t0};
use crate::factory::store::{self, StartRun};
use rusqlite::params;
use serde_json::json;

const ORG: &str = "org-1";

fn org_scope() -> OwnerScope {
    OwnerScope::new("owner-org", Some(ORG.into()))
}

fn person() -> Actor {
    Actor::Person("p1".into())
}

/// `/v1/me` listed `policy` for `ORG` to p1.
fn stored(db: &Connection, policy: serde_json::Value) {
    db.execute(
        "INSERT INTO sync_org_policy (person_id, org_id, org_name, policy, updated_at) VALUES ('p1', ?1, 'Acme', ?2, 'now')
         ON CONFLICT DO UPDATE SET policy = excluded.policy",
        params![ORG, policy.to_string()],
    )
    .unwrap();
}

fn locked() -> serde_json::Value {
    json!({"factory": {"max_tier": "l2", "ci_required": true, "cross_family_verification": true, "allowed_providers": ["anthropic", "OpenAI"]}, "evidence_retention_days": 90})
}

fn repo(constraints: serde_json::Value) -> PolicyLayer {
    PolicyLayer { kind: PolicyLayerKind::Repo, source: ".bridge/factory.toml".into(), constraints: serde_json::from_value(constraints).unwrap() }
}

fn start(db: &Connection, layers: &[PolicyLayer], tier: AutonomyTier) -> Result<bridge_protocol::messages::FactoryRun, FactoryError> {
    let initiative = store::create_initiative(db, &org_scope(), &person(), "Checkout", "Faster", None, t0()).unwrap();
    store::start_run(db, &org_scope(), &person(), &StartRun { initiative_id: initiative.id, autonomy_tier: Some(tier), ..Default::default() }, layers, t0())
}

fn rejected(db: &Connection) -> usize {
    store::list_audit_events(db, &org_scope(), None).unwrap().iter().filter(|event| event.event_kind == "transition_rejected").count()
}

#[test]
fn an_organizations_factory_rules_become_the_locked_org_layer() {
    let db = memory_db();
    assert_eq!(locked_org_layer(&db, &org_scope(), "p1").unwrap(), None, "nothing stored");
    assert_eq!(locked_org_layer(&db, &OwnerScope::new("own-guest", None), "p1").unwrap(), None, "a guest's own owner is never governed");
    stored(&db, json!({"personal_sync": "allowed"}));
    assert_eq!(locked_org_layer(&db, &org_scope(), "p1").unwrap(), None, "no Factory rules");

    stored(&db, locked());
    let layer = locked_org_layer(&db, &org_scope(), "p1").unwrap().unwrap();
    assert_eq!(layer.kind, PolicyLayerKind::LockedOrg);
    let policy = merge(&[layer]).unwrap();
    assert_eq!(policy.max_autonomy_tier, AutonomyTier::L2);
    assert!(policy.ci_required && policy.cross_family_verification);
    assert_eq!(policy.evidence_retention_days, 90);
    assert_eq!(policy.allowed_providers, Some(vec!["anthropic".to_owned(), "openai".to_owned()]));
    assert!(policy.allows_provider("Anthropic") && !policy.allows_provider("google"));
    // Another person's copy of the policy does not apply to p1.
    assert_eq!(locked_org_layer(&db, &org_scope(), "p2").unwrap(), None);
}

#[test]
fn rules_this_build_cannot_read_refuse_the_run_instead_of_lapsing() {
    let db = memory_db();
    stored(&db, json!({"factory": {"max_tier": "l2", "require_quantum_review": true}}));
    let error = locked_org_layer(&db, &org_scope(), "p1").unwrap_err();
    assert_eq!(error.code(), "invalid");
    assert!(error.to_string().contains("could not be read"), "{error}");
    stored(&db, json!({"factory": {"max_tier": "l9"}}));
    assert!(locked_org_layer(&db, &org_scope(), "p1").is_err());
}

#[test]
fn a_repo_or_agent_asking_for_more_than_the_locked_rules_is_refused_and_audited() {
    let db = memory_db();
    stored(&db, locked());
    let org = locked_org_layer(&db, &org_scope(), "p1").unwrap().unwrap();

    // A tier above the ceiling.
    assert_eq!(start(&db, std::slice::from_ref(&org), AutonomyTier::L3).unwrap_err().code(), "tier_above_policy");
    for (constraints, field) in [
        (json!({"ciRequired": false}), "ciRequired"),
        (json!({"crossFamilyVerification": false}), "crossFamilyVerification"),
        (json!({"maxAutonomyTier": "l4"}), "maxAutonomyTier"),
        (json!({"allowedProviders": ["anthropic", "google"]}), "allowedProviders"),
        (json!({"evidenceRetentionDays": 365}), "evidenceRetentionDays"),
    ] {
        let error = start(&db, &[org.clone(), repo(constraints)], AutonomyTier::L1).unwrap_err();
        assert_eq!(error.code(), "loosening", "{field}");
        assert!(error.to_string().contains(field) && error.to_string().contains("lockedOrg"), "{error}");
    }
    assert_eq!(rejected(&db), 6, "every refusal is in the audit log");

    // Narrowing is fine, and the run carries the merged policy.
    let run = start(&db, &[org, repo(json!({"allowedProviders": ["anthropic"], "maxAutonomyTier": "l1"}))], AutonomyTier::L1).unwrap();
    assert_eq!(run.autonomy_ceiling, AutonomyTier::L1);
}

#[test]
fn a_turn_on_a_provider_the_policy_does_not_allow_is_refused() {
    let only_openai = merge(&[PolicyLayer {
        kind: PolicyLayerKind::LockedOrg,
        source: "organization org-1".into(),
        constraints: PolicyConstraints { allowed_providers: Some(vec!["openai".into()]), ..Default::default() },
    }])
    .unwrap();
    assert!(!only_openai.allows_provider("anthropic"));
    let error = merge(&[
        PolicyLayer { kind: PolicyLayerKind::LockedOrg, source: "org".into(), constraints: PolicyConstraints { allowed_providers: Some(vec!["Not ok!".into()]), ..Default::default() } },
    ])
    .unwrap_err();
    assert_eq!(error.code(), "invalid_provider");
}

/// The cloud's `FACTORY_POLICY_KEYS` and defaults, read from its source, are
/// exactly what this build reads: a key the cloud adds first would refuse
/// every governed run here.
#[test]
fn the_cloud_policy_keys_are_the_ones_this_build_reads() {
    const CLOUD: &str = include_str!("../../../../cloud/src/policy.ts");
    let list = CLOUD.split("export const FACTORY_POLICY_KEYS = [").nth(1).and_then(|rest| rest.split(']').next()).expect("FACTORY_POLICY_KEYS in cloud/src/policy.ts");
    let keys: Vec<&str> = list.split(',').map(|key| key.trim().trim_matches('"')).filter(|key| !key.is_empty()).collect();
    assert_eq!(keys.len(), 8, "{keys:?}");
    let all_null: serde_json::Map<String, serde_json::Value> = keys.iter().map(|key| ((*key).to_owned(), serde_json::Value::Null)).collect();
    assert_eq!(FactoryOrgPolicy::deserialize(serde_json::Value::Object(all_null)).unwrap(), FactoryOrgPolicy::default());

    // The defaults `/v1/me` sends set no rule at all.
    let defaults = json!({
        "max_tier": null, "ci_required": false, "cross_family_verification": false,
        "require_human_blueprint_approval": false, "allow_consumer_subscriptions": null,
        "max_budget_usd_cents": null, "max_parallel_tasks": null, "allowed_providers": null,
    });
    let rules = FactoryOrgPolicy::deserialize(&defaults).unwrap();
    let constraints = rules.constraints(None);
    let merged = merge(&[PolicyLayer { kind: PolicyLayerKind::LockedOrg, source: "org".into(), constraints }]).unwrap();
    assert_eq!(merged, merge(&[]).unwrap(), "false and null set nothing");
}
