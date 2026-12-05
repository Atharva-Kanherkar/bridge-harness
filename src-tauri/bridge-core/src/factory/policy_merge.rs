//! Factory policy precedence: Platform > LockedOrg > Team > Repo > Blueprint > Agent.
//!
//! Layers merge from the top down over the platform defaults, which are the
//! loosest anything may ever be. A layer may keep or tighten a constraint the
//! layers above it set; it may never loosen one. A loosening fails the whole
//! merge, so a run never starts under a policy some layer quietly weakened.
//! This is a scaffold: later PRs feed real org, team and repo layers in.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::canonical::{canonical_json_of, sha256_hex};
use super::machine::{AutonomyTier, RiskClass};
use crate::BridgeError;

/// A policy layer, in precedence order: earlier variants win.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PolicyLayerKind {
    Platform,
    LockedOrg,
    Team,
    Repo,
    Blueprint,
    Agent,
}

impl PolicyLayerKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Platform => "platform",
            Self::LockedOrg => "lockedOrg",
            Self::Team => "team",
            Self::Repo => "repo",
            Self::Blueprint => "blueprint",
            Self::Agent => "agent",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PolicyField {
    MaxAutonomyTier,
    MaxBudgetUsdCents,
    MaxBudgetTokens,
    MaxParallelTasks,
    MaxAutoMergeRisk,
    RequireHumanBlueprintApproval,
}

impl PolicyField {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::MaxAutonomyTier => "maxAutonomyTier",
            Self::MaxBudgetUsdCents => "maxBudgetUsdCents",
            Self::MaxBudgetTokens => "maxBudgetTokens",
            Self::MaxParallelTasks => "maxParallelTasks",
            Self::MaxAutoMergeRisk => "maxAutoMergeRisk",
            Self::RequireHumanBlueprintApproval => "requireHumanBlueprintApproval",
        }
    }
}

/// What one layer says. `None` means the layer is silent on that field; a
/// layer cannot use silence to lift a limit set above it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyConstraints {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_autonomy_tier: Option<AutonomyTier>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_budget_usd_cents: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_budget_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_parallel_tasks: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_auto_merge_risk: Option<RiskClass>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub require_human_blueprint_approval: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyLayer {
    pub kind: PolicyLayerKind,
    /// Where the layer came from, for the error a person reads.
    pub source: String,
    pub constraints: PolicyConstraints,
}

/// The policy a run is held to, with the layer that set each field.
/// Budgets of `None` are unlimited.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectivePolicy {
    pub max_autonomy_tier: AutonomyTier,
    pub max_budget_usd_cents: Option<i64>,
    pub max_budget_tokens: Option<i64>,
    pub max_parallel_tasks: u32,
    pub max_auto_merge_risk: RiskClass,
    pub require_human_blueprint_approval: bool,
    /// Fields a layer set. A field missing here still has its default.
    pub provenance: BTreeMap<PolicyField, PolicyLayerKind>,
}

/// The ceiling for every field: the loosest any run may be.
pub const PLATFORM_MAX_PARALLEL_TASKS: u32 = 16;

impl EffectivePolicy {
    pub fn platform_defaults() -> Self {
        Self {
            max_autonomy_tier: AutonomyTier::L4,
            max_budget_usd_cents: None,
            max_budget_tokens: None,
            max_parallel_tasks: PLATFORM_MAX_PARALLEL_TASKS,
            // Critical work never merges without a person, whatever the tier.
            max_auto_merge_risk: RiskClass::High,
            require_human_blueprint_approval: false,
            provenance: BTreeMap::new(),
        }
    }

    /// SHA-256 of the canonical JSON of this policy, provenance included.
    pub fn hash(&self) -> Result<String, BridgeError> {
        Ok(sha256_hex(canonical_json_of(self)?.as_bytes()))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PolicyMergeError {
    #[error("The {kind} policy layer must come before the {after} layer, and each layer appears once.")]
    LayerOutOfOrder { kind: &'static str, after: &'static str },
    #[error("The {layer} policy ({origin}) tries to loosen {field} from {current} to {requested}, which {set_by} set.")]
    Loosening {
        layer: &'static str,
        origin: String,
        field: &'static str,
        current: String,
        requested: String,
        /// The layer that set the current value, or `platform defaults`.
        set_by: &'static str,
    },
    #[error("The {layer} policy sets {field} to a negative number.")]
    Negative { layer: &'static str, field: &'static str },
    #[error("The {layer} policy sets {field} to 0, so no task could ever run.")]
    Zero { layer: &'static str, field: &'static str },
}

impl PolicyMergeError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::LayerOutOfOrder { .. } => "layer_out_of_order",
            Self::Loosening { .. } => "loosening",
            Self::Negative { .. } => "negative_limit",
            Self::Zero { .. } => "zero_limit",
        }
    }
}

impl From<PolicyMergeError> for BridgeError {
    fn from(error: PolicyMergeError) -> Self {
        BridgeError::Invalid(error.to_string())
    }
}

struct Merger {
    policy: EffectivePolicy,
}

impl Merger {
    fn set_by(&self, field: PolicyField) -> &'static str {
        self.policy.provenance.get(&field).map_or("platform defaults", |kind| kind.as_str())
    }

    fn loosening(&self, layer: &PolicyLayer, field: PolicyField, current: String, requested: String) -> PolicyMergeError {
        PolicyMergeError::Loosening {
            layer: layer.kind.as_str(),
            origin: layer.source.clone(),
            field: field.as_str(),
            current,
            requested,
            set_by: self.set_by(field),
        }
    }

    /// A field where lower is tighter. `current = None` is unlimited.
    fn tighten_max<T: Ord + Copy + std::fmt::Display>(
        &self,
        layer: &PolicyLayer,
        field: PolicyField,
        current: Option<T>,
        requested: T,
    ) -> Result<bool, PolicyMergeError> {
        match current {
            Some(current) if requested > current => {
                Err(self.loosening(layer, field, current.to_string(), requested.to_string()))
            }
            Some(current) => Ok(requested < current),
            None => Ok(true),
        }
    }

    fn apply(&mut self, layer: &PolicyLayer) -> Result<(), PolicyMergeError> {
        let c = &layer.constraints;
        if let Some(tier) = c.max_autonomy_tier {
            if self.tighten_max(layer, PolicyField::MaxAutonomyTier, Some(self.policy.max_autonomy_tier), tier)? {
                self.policy.max_autonomy_tier = tier;
                self.policy.provenance.insert(PolicyField::MaxAutonomyTier, layer.kind);
            }
        }
        if let Some(cents) = c.max_budget_usd_cents {
            if cents < 0 {
                return Err(PolicyMergeError::Negative { layer: layer.kind.as_str(), field: PolicyField::MaxBudgetUsdCents.as_str() });
            }
            if self.tighten_max(layer, PolicyField::MaxBudgetUsdCents, self.policy.max_budget_usd_cents, cents)? {
                self.policy.max_budget_usd_cents = Some(cents);
                self.policy.provenance.insert(PolicyField::MaxBudgetUsdCents, layer.kind);
            }
        }
        if let Some(tokens) = c.max_budget_tokens {
            if tokens < 0 {
                return Err(PolicyMergeError::Negative { layer: layer.kind.as_str(), field: PolicyField::MaxBudgetTokens.as_str() });
            }
            if self.tighten_max(layer, PolicyField::MaxBudgetTokens, self.policy.max_budget_tokens, tokens)? {
                self.policy.max_budget_tokens = Some(tokens);
                self.policy.provenance.insert(PolicyField::MaxBudgetTokens, layer.kind);
            }
        }
        if let Some(parallel) = c.max_parallel_tasks {
            if parallel == 0 {
                return Err(PolicyMergeError::Zero { layer: layer.kind.as_str(), field: PolicyField::MaxParallelTasks.as_str() });
            }
            if self.tighten_max(layer, PolicyField::MaxParallelTasks, Some(self.policy.max_parallel_tasks), parallel)? {
                self.policy.max_parallel_tasks = parallel;
                self.policy.provenance.insert(PolicyField::MaxParallelTasks, layer.kind);
            }
        }
        if let Some(risk) = c.max_auto_merge_risk {
            if self.tighten_max(layer, PolicyField::MaxAutoMergeRisk, Some(self.policy.max_auto_merge_risk), risk)? {
                self.policy.max_auto_merge_risk = risk;
                self.policy.provenance.insert(PolicyField::MaxAutoMergeRisk, layer.kind);
            }
        }
        if let Some(require) = c.require_human_blueprint_approval {
            let current = self.policy.require_human_blueprint_approval;
            if current && !require {
                return Err(self.loosening(layer, PolicyField::RequireHumanBlueprintApproval, "true".into(), "false".into()));
            }
            if require && !current {
                self.policy.require_human_blueprint_approval = true;
                self.policy.provenance.insert(PolicyField::RequireHumanBlueprintApproval, layer.kind);
            }
        }
        Ok(())
    }
}

/// Merge `layers`, given in precedence order, over the platform defaults.
pub fn merge(layers: &[PolicyLayer]) -> Result<EffectivePolicy, PolicyMergeError> {
    let mut merger = Merger { policy: EffectivePolicy::platform_defaults() };
    let mut previous: Option<PolicyLayerKind> = None;
    for layer in layers {
        if let Some(previous) = previous {
            if layer.kind <= previous {
                return Err(PolicyMergeError::LayerOutOfOrder { kind: layer.kind.as_str(), after: previous.as_str() });
            }
        }
        merger.apply(layer)?;
        previous = Some(layer.kind);
    }
    Ok(merger.policy)
}

#[cfg(test)]
#[path = "policy_merge_tests.rs"]
mod tests;
