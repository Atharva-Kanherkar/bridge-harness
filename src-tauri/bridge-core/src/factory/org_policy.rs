//! An organization's locked Factory rules as a policy layer.
//!
//! An org admin sets them in Bridge Cloud (`organizations.policy.factory`,
//! `cloud/src/policy.ts`); `/v1/me` hands them to every device of the
//! organization's people, and `cloud_sync` stores them. A run in an owner
//! the organization governs (the org owner, its teams, and the personal
//! owner of a person it manages, which all carry its `org_id`) merges them as
//! the `lockedOrg` layer, so no team, repo, Blueprint or agent layer can ask
//! for more. Rules this build cannot read refuse the run rather than being
//! skipped: a locked rule must never silently stop applying.

use serde::Deserialize;

use super::machine::AutonomyTier;
use super::policy_merge::{PolicyConstraints, PolicyLayer, PolicyLayerKind};
use super::store::{FactoryError, OwnerScope};
use rusqlite::Connection;

/// `organizations.policy.factory`, as the cloud validates it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FactoryOrgPolicy {
    #[serde(default)]
    pub max_tier: Option<AutonomyTier>,
    #[serde(default)]
    pub ci_required: Option<bool>,
    #[serde(default)]
    pub cross_family_verification: Option<bool>,
    #[serde(default)]
    pub require_human_blueprint_approval: Option<bool>,
    #[serde(default)]
    pub allow_consumer_subscriptions: Option<bool>,
    #[serde(default)]
    pub max_budget_usd_cents: Option<i64>,
    #[serde(default)]
    pub max_parallel_tasks: Option<u32>,
    #[serde(default)]
    pub allowed_providers: Option<Vec<String>>,
}

impl FactoryOrgPolicy {
    pub fn constraints(&self, evidence_retention_days: Option<u32>) -> PolicyConstraints {
        PolicyConstraints {
            max_autonomy_tier: self.max_tier,
            max_budget_usd_cents: self.max_budget_usd_cents,
            max_parallel_tasks: self.max_parallel_tasks,
            require_human_blueprint_approval: self.require_human_blueprint_approval,
            allow_consumer_subscriptions: self.allow_consumer_subscriptions,
            ci_required: self.ci_required,
            cross_family_verification: self.cross_family_verification,
            evidence_retention_days,
            allowed_providers: self.allowed_providers.clone(),
            ..PolicyConstraints::default()
        }
    }
}

/// The `lockedOrg` layer for a run in `scope` started by `person_id`, or
/// `None` when no organization governs the owner or it set no rules.
pub fn locked_org_layer(db: &Connection, scope: &OwnerScope, person_id: &str) -> Result<Option<PolicyLayer>, FactoryError> {
    let Some(org_id) = scope.org_id.as_deref() else { return Ok(None) };
    let Some(policy) = crate::cloud_sync::store::org_policy(db, person_id, org_id)? else { return Ok(None) };
    let factory = match &policy.factory {
        None | Some(serde_json::Value::Null) => FactoryOrgPolicy::default(),
        Some(rules) => FactoryOrgPolicy::deserialize(rules).map_err(|error| {
            FactoryError::Invalid(format!("Your organization's Factory rules could not be read ({error}). Update Bridge, or ask an admin to check them."))
        })?,
    };
    let constraints = factory.constraints(policy.evidence_retention_days);
    if constraints == PolicyConstraints::default() {
        return Ok(None);
    }
    Ok(Some(PolicyLayer { kind: PolicyLayerKind::LockedOrg, source: format!("organization {org_id}"), constraints }))
}

#[cfg(test)]
#[path = "org_policy_tests.rs"]
mod tests;
