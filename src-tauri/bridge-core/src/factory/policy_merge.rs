//! Factory policy precedence: Platform > LockedOrg > Team > Repo > Blueprint > Agent.
//!
//! Layers merge from the top down over the platform defaults, which are the
//! loosest anything may ever be. A layer may keep or tighten a constraint the
//! layers above it set; it may never loosen one. A loosening fails the whole
//! merge, so a run never starts under a policy some layer quietly weakened.
//! This is a scaffold: later PRs feed real org, team and repo layers in.
//!
//! Grants (`allowLocalWorktree`, `allowConsumerSubscriptions`) start
//! undecided. A layer may grant or refuse; once refused, no later layer
//! grants. Who granted is kept in the provenance, because some grants only
//! count when the locked org layer made them. Private egress networks may
//! only be opened by the platform or locked org layer; later layers may only
//! narrow them.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::canonical::{canonical_json_of, sha256_hex};
use super::egress;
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
    AllowLocalWorktree,
    AllowConsumerSubscriptions,
    EgressAllowPrivateCidrs,
    CiRequired,
    CrossFamilyVerification,
    EvidenceRetentionDays,
    AllowedProviders,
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
            Self::AllowLocalWorktree => "allowLocalWorktree",
            Self::AllowConsumerSubscriptions => "allowConsumerSubscriptions",
            Self::EgressAllowPrivateCidrs => "egressAllowPrivateCidrs",
            Self::CiRequired => "ciRequired",
            Self::CrossFamilyVerification => "crossFamilyVerification",
            Self::EvidenceRetentionDays => "evidenceRetentionDays",
            Self::AllowedProviders => "allowedProviders",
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
    /// May a task run in a plain git worktree on the host, with no egress
    /// control? Only ever at L0 or L1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_local_worktree: Option<bool>,
    /// May an org task run on a consumer-subscription login?
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_consumer_subscriptions: Option<bool>,
    /// Private networks (a staging twin) a sandbox may reach.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub egress_allow_private_cidrs: Option<Vec<String>>,
    /// Must a candidate's commit carry passing CI? Missing CI then fails.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ci_required: Option<bool>,
    /// Must the verifier's model come from another family than the
    /// builder's?
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cross_family_verification: Option<bool>,
    /// How long verification evidence is kept: 30, 90 or 365 days. A layer
    /// may shorten what a layer above it set, never lengthen it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_retention_days: Option<u32>,
    /// Model providers (`anthropic`, `openai`, ...) Factory work may route
    /// to. A layer may only narrow what a layer above allowed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_providers: Option<Vec<String>>,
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
    /// `None` until a layer decides. Absent from the JSON while undecided, so
    /// a P1 policy hashes as it did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_local_worktree: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_consumer_subscriptions: Option<bool>,
    /// Normalized, sorted CIDRs. Empty means every private network is closed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub egress_allow_private_cidrs: Vec<String>,
    /// Requirements: off until a layer turns them on, then on for every
    /// layer below. Absent from the JSON while off, so older policies hash
    /// as they did.
    #[serde(default, skip_serializing_if = "is_false")]
    pub ci_required: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub cross_family_verification: bool,
    /// Days verification evidence is kept. Absent from the JSON at the
    /// default, so older policies hash as they did.
    #[serde(default = "default_retention_days", skip_serializing_if = "is_default_retention")]
    pub evidence_retention_days: u32,
    /// Sorted provider ids; `None` allows every provider. Absent from the
    /// JSON while `None`, so older policies hash as they did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_providers: Option<Vec<String>>,
    /// Fields a layer set. A field missing here still has its default.
    pub provenance: BTreeMap<PolicyField, PolicyLayerKind>,
}

#[allow(clippy::trivially_copy_pass_by_ref)] // serde's skip_serializing_if passes a reference.
fn is_false(value: &bool) -> bool {
    !*value
}

/// Evidence retention when no layer sets one.
pub const DEFAULT_EVIDENCE_RETENTION_DAYS: u32 = 30;
/// The retention periods a layer may choose.
pub const EVIDENCE_RETENTION_CHOICES: [u32; 3] = [30, 90, 365];

fn default_retention_days() -> u32 {
    DEFAULT_EVIDENCE_RETENTION_DAYS
}

#[allow(clippy::trivially_copy_pass_by_ref)] // serde's skip_serializing_if passes a reference.
fn is_default_retention(days: &u32) -> bool {
    *days == DEFAULT_EVIDENCE_RETENTION_DAYS
}

/// The most providers a layer may list.
pub const MAX_ALLOWED_PROVIDERS: usize = 32;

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
            allow_local_worktree: None,
            allow_consumer_subscriptions: None,
            egress_allow_private_cidrs: Vec::new(),
            ci_required: false,
            cross_family_verification: false,
            evidence_retention_days: DEFAULT_EVIDENCE_RETENTION_DAYS,
            allowed_providers: None,
            provenance: BTreeMap::new(),
        }
    }

    /// Whether `field` was granted, and by the locked org layer.
    pub fn granted_by_org(&self, field: PolicyField) -> bool {
        let value = match field {
            PolicyField::AllowLocalWorktree => self.allow_local_worktree,
            PolicyField::AllowConsumerSubscriptions => self.allow_consumer_subscriptions,
            _ => None,
        };
        value == Some(true) && self.provenance.get(&field) == Some(&PolicyLayerKind::LockedOrg)
    }

    /// Whether Factory work may route to `provider`.
    pub fn allows_provider(&self, provider: &str) -> bool {
        self.allowed_providers.as_ref().is_none_or(|allowed| allowed.iter().any(|id| id.eq_ignore_ascii_case(provider)))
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
    #[error("The {layer} policy lists {cidr} in egressAllowPrivateCidrs: {reason}")]
    InvalidCidr { layer: &'static str, cidr: String, reason: String },
    #[error("The {layer} policy keeps evidence for {days} days; choose 30, 90 or 365.")]
    UnsupportedRetention { layer: &'static str, days: u32 },
    #[error("The {layer} policy lists {provider:?} in allowedProviders: {reason}")]
    InvalidProvider { layer: &'static str, provider: String, reason: &'static str },
}

impl PolicyMergeError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::LayerOutOfOrder { .. } => "layer_out_of_order",
            Self::Loosening { .. } => "loosening",
            Self::Negative { .. } => "negative_limit",
            Self::Zero { .. } => "zero_limit",
            Self::InvalidCidr { .. } => "invalid_cidr",
            Self::UnsupportedRetention { .. } => "unsupported_retention",
            Self::InvalidProvider { .. } => "invalid_provider",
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

    /// A grant: undecided, granted or refused. Refused is final.
    fn grant(&mut self, layer: &PolicyLayer, field: PolicyField, requested: bool) -> Result<(), PolicyMergeError> {
        let current = match field {
            PolicyField::AllowLocalWorktree => self.policy.allow_local_worktree,
            _ => self.policy.allow_consumer_subscriptions,
        };
        match (current, requested) {
            (Some(false), true) => Err(self.loosening(layer, field, "false".into(), "true".into())),
            (Some(current), requested) if current == requested => Ok(()),
            _ => {
                match field {
                    PolicyField::AllowLocalWorktree => self.policy.allow_local_worktree = Some(requested),
                    _ => self.policy.allow_consumer_subscriptions = Some(requested),
                }
                self.policy.provenance.insert(field, layer.kind);
                Ok(())
            }
        }
    }

    /// Private egress networks: introduced by the platform or locked org
    /// layer only, then narrowed (every network inside one already open).
    fn private_cidrs(&mut self, layer: &PolicyLayer, requested: &[String]) -> Result<(), PolicyMergeError> {
        let field = PolicyField::EgressAllowPrivateCidrs;
        let invalid = |cidr: &str, reason: String| PolicyMergeError::InvalidCidr {
            layer: layer.kind.as_str(),
            cidr: cidr.to_string(),
            reason,
        };
        if requested.len() > egress::MAX_PRIVATE_CIDRS {
            return Err(invalid(&format!("{} networks", requested.len()), format!("at most {} are allowed.", egress::MAX_PRIVATE_CIDRS)));
        }
        let mut nets = Vec::with_capacity(requested.len());
        for cidr in requested {
            nets.push(egress::parse_private_cidr(cidr).map_err(|error| invalid(cidr, error.to_string()))?);
        }
        nets.sort();
        nets.dedup();
        let introducing = !self.policy.provenance.contains_key(&field);
        let may_introduce = matches!(layer.kind, PolicyLayerKind::Platform | PolicyLayerKind::LockedOrg);
        if !(introducing && may_introduce) {
            let current: Vec<ipnet::IpNet> =
                self.policy.egress_allow_private_cidrs.iter().filter_map(|cidr| cidr.parse().ok()).collect();
            let narrower = nets.iter().all(|net| current.iter().any(|open| open.contains(net)));
            if !narrower {
                let show = |list: &[String]| format!("[{}]", list.join(", "));
                let requested: Vec<String> = nets.iter().map(ToString::to_string).collect();
                return Err(self.loosening(layer, field, show(&self.policy.egress_allow_private_cidrs), show(&requested)));
            }
        }
        self.policy.egress_allow_private_cidrs = nets.iter().map(ToString::to_string).collect();
        self.policy.provenance.insert(field, layer.kind);
        Ok(())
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
            self.require(layer, PolicyField::RequireHumanBlueprintApproval, require)?;
        }
        if let Some(days) = c.evidence_retention_days {
            self.retention(layer, days)?;
        }
        if let Some(require) = c.ci_required {
            self.require(layer, PolicyField::CiRequired, require)?;
        }
        if let Some(require) = c.cross_family_verification {
            self.require(layer, PolicyField::CrossFamilyVerification, require)?;
        }
        if let Some(providers) = &c.allowed_providers {
            self.providers(layer, providers)?;
        }
        self.apply_sandbox(layer)
    }

    /// Allowed model providers: a set each layer may only narrow.
    fn providers(&mut self, layer: &PolicyLayer, requested: &[String]) -> Result<(), PolicyMergeError> {
        let invalid = |provider: &str, reason| PolicyMergeError::InvalidProvider { layer: layer.kind.as_str(), provider: provider.to_owned(), reason };
        if requested.len() > MAX_ALLOWED_PROVIDERS {
            return Err(invalid(&format!("{} providers", requested.len()), "at most 32 may be listed."));
        }
        let mut ids = Vec::with_capacity(requested.len());
        for provider in requested {
            let id = provider.trim().to_ascii_lowercase();
            let shaped = (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
            if !shaped {
                return Err(invalid(provider, "a provider id is letters, digits, dots, dashes and underscores."));
            }
            ids.push(id);
        }
        ids.sort();
        ids.dedup();
        let field = PolicyField::AllowedProviders;
        if let Some(current) = &self.policy.allowed_providers {
            if !ids.iter().all(|id| current.contains(id)) {
                let show = |list: &[String]| format!("[{}]", list.join(", "));
                return Err(self.loosening(layer, field, show(current), show(&ids)));
            }
        }
        self.policy.allowed_providers = Some(ids);
        self.policy.provenance.insert(field, layer.kind);
        Ok(())
    }

    /// A requirement: any layer may turn it on; none below may turn it off.
    fn require(&mut self, layer: &PolicyLayer, field: PolicyField, requested: bool) -> Result<(), PolicyMergeError> {
        let policy = &self.policy;
        let current = match field {
            PolicyField::RequireHumanBlueprintApproval => policy.require_human_blueprint_approval,
            PolicyField::CiRequired => policy.ci_required,
            _ => policy.cross_family_verification,
        };
        if current && !requested {
            return Err(self.loosening(layer, field, "true".into(), "false".into()));
        }
        if requested && !current {
            match field {
                PolicyField::RequireHumanBlueprintApproval => self.policy.require_human_blueprint_approval = true,
                PolicyField::CiRequired => self.policy.ci_required = true,
                _ => self.policy.cross_family_verification = true,
            }
            self.policy.provenance.insert(field, layer.kind);
        }
        Ok(())
    }

    /// Evidence retention: any supported period up to what a layer above set
    /// (365 when none did).
    fn retention(&mut self, layer: &PolicyLayer, days: u32) -> Result<(), PolicyMergeError> {
        if !EVIDENCE_RETENTION_CHOICES.contains(&days) {
            return Err(PolicyMergeError::UnsupportedRetention { layer: layer.kind.as_str(), days });
        }
        let field = PolicyField::EvidenceRetentionDays;
        let cap = if self.policy.provenance.contains_key(&field) { self.policy.evidence_retention_days } else { 365 };
        if days > cap {
            return Err(self.loosening(layer, field, cap.to_string(), days.to_string()));
        }
        self.policy.evidence_retention_days = days;
        self.policy.provenance.insert(field, layer.kind);
        Ok(())
    }

    /// The P2 sandbox fields: grants and private egress networks.
    fn apply_sandbox(&mut self, layer: &PolicyLayer) -> Result<(), PolicyMergeError> {
        let c = &layer.constraints;
        if let Some(allow) = c.allow_local_worktree {
            self.grant(layer, PolicyField::AllowLocalWorktree, allow)?;
        }
        if let Some(allow) = c.allow_consumer_subscriptions {
            self.grant(layer, PolicyField::AllowConsumerSubscriptions, allow)?;
        }
        if let Some(cidrs) = &c.egress_allow_private_cidrs {
            self.private_cidrs(layer, cidrs)?;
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
