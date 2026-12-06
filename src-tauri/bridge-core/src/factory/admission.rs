//! Which sandbox provider and credential a Factory task may run on.
//!
//! Decided before a sandbox boots, from the run's scope, tier and effective
//! policy and the deployment's credential policy:
//!
//! - A local worktree enforces neither egress nor branch scope, so it is
//!   never used at L2 or above, and under an org only when the locked org
//!   layer granted it.
//! - The deployment's credential policy (`credential_policy`) applies to
//!   every task.
//! - An org task needs a metered credential (API key or cloud provider)
//!   unless the locked org layer granted consumer subscriptions; one Bridge
//!   cannot identify is refused.
//!
//! A refusal appends a `sandbox_admission_refused` audit event in its own
//! transaction. An admitted task writes nothing: admission is asked again
//! for every sandbox, and a log of yeses would only be noise.

use chrono::{DateTime, Utc};
use rusqlite::Connection;
use serde_json::json;

use super::machine::{Actor, AutonomyTier};
use super::policy_merge::{EffectivePolicy, PolicyField};
use super::sandbox::SandboxProviderKind;
use super::store::{self, FactoryError, OwnerScope};
use crate::credential_policy::{self, AuthSource, CredentialPolicy};

pub const AUDIT_ADMISSION_REFUSED: &str = "sandbox_admission_refused";

/// What a task asks to run on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AdmissionRequest<'a> {
    pub provider: SandboxProviderKind,
    pub tier: AutonomyTier,
    pub org_id: Option<&'a str>,
    pub credential_policy: CredentialPolicy,
    pub auth_source: AuthSource,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum AdmissionRefusal {
    #[error("A local worktree is only for L0 and L1 runs; this run is {0}.")]
    LocalWorktreeTier(AutonomyTier),
    #[error("This organization requires an isolated sandbox (E2B or srt) unless local worktrees are allowed.")]
    LocalWorktreeOrgDisabled,
    #[error("A policy layer turned local worktrees off for this run.")]
    LocalWorktreeRefused,
    #[error("This deployment's credential policy does not admit the credential this task would run on.")]
    CredentialPolicyViolation,
    #[error("Organization tasks run on an API key or a cloud-provider account unless the organization allows subscriptions.")]
    ConsumerSubscription,
    #[error("Organization tasks need a credential Bridge can identify; this one is signed out or unknown.")]
    CredentialUnverified,
}

impl AdmissionRefusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::LocalWorktreeTier(_) => "local_worktree_tier",
            Self::LocalWorktreeOrgDisabled => "local_worktree_org_disabled",
            Self::LocalWorktreeRefused => "local_worktree_refused",
            Self::CredentialPolicyViolation => "credential_policy_violation",
            Self::ConsumerSubscription => "consumer_subscription",
            Self::CredentialUnverified => "credential_unverified",
        }
    }
}

pub fn auth_source_name(source: AuthSource) -> &'static str {
    match source {
        AuthSource::ApiKey => "apiKey",
        AuthSource::CloudProvider => "cloudProvider",
        AuthSource::Subscription => "subscription",
        AuthSource::SignedOut => "signedOut",
        AuthSource::Unknown => "unknown",
    }
}

/// The decision alone, with no side effects.
pub fn decide(request: &AdmissionRequest<'_>, policy: &EffectivePolicy) -> Result<(), AdmissionRefusal> {
    decide_provider(request.provider, request.tier, request.org_id.is_some(), policy)?;
    decide_credential(request, policy)
}

/// Whether a run at `tier`, in an org or not, may use `provider`. The part
/// of [`decide`] a preflight can answer before any credential is chosen.
pub fn decide_provider(provider: SandboxProviderKind, tier: AutonomyTier, in_org: bool, policy: &EffectivePolicy) -> Result<(), AdmissionRefusal> {
    match provider {
        // Externally isolated sandboxes (hosted/self-hosted Firecracker microVMs
        // or OS-enforced `@anthropic-ai/sandbox-runtime`) are admitted at all
        // tiers and in organizations.
        SandboxProviderKind::E2b | SandboxProviderKind::SandboxRuntime => Ok(()),
        // Harness-native sandboxing delegates isolation to the agent harness
        // (Claude Code, Codex, OpenCode) inside a git worktree: admitted for
        // solo auto mode at any tier; org runs require an explicit org grant
        // or an isolated provider (`e2b` / `sandboxRuntime`).
        SandboxProviderKind::HarnessNative => {
            if in_org && !policy.granted_by_org(PolicyField::AllowLocalWorktree) {
                return Err(AdmissionRefusal::LocalWorktreeOrgDisabled);
            }
            if !in_org && policy.allow_local_worktree == Some(false) {
                return Err(AdmissionRefusal::LocalWorktreeRefused);
            }
            Ok(())
        }
        // Plain host worktree without harness or external sandbox: L0/L1 only.
        SandboxProviderKind::LocalWorktree => {
            if tier >= AutonomyTier::L2 {
                return Err(AdmissionRefusal::LocalWorktreeTier(tier));
            }
            if in_org && !policy.granted_by_org(PolicyField::AllowLocalWorktree) {
                return Err(AdmissionRefusal::LocalWorktreeOrgDisabled);
            }
            if !in_org && policy.allow_local_worktree == Some(false) {
                return Err(AdmissionRefusal::LocalWorktreeRefused);
            }
            Ok(())
        }
    }
}

fn decide_credential(request: &AdmissionRequest<'_>, policy: &EffectivePolicy) -> Result<(), AdmissionRefusal> {
    if !credential_policy::admits(request.credential_policy, request.auth_source) {
        return Err(AdmissionRefusal::CredentialPolicyViolation);
    }
    if request.org_id.is_some() {
        match request.auth_source {
            AuthSource::ApiKey | AuthSource::CloudProvider => {}
            AuthSource::Subscription if policy.granted_by_org(PolicyField::AllowConsumerSubscriptions) => {}
            AuthSource::Subscription => return Err(AdmissionRefusal::ConsumerSubscription),
            AuthSource::SignedOut | AuthSource::Unknown => return Err(AdmissionRefusal::CredentialUnverified),
        }
    }
    Ok(())
}

/// Why `admit` did not return `Ok`.
#[derive(Debug, thiserror::Error)]
pub enum AdmitError {
    #[error(transparent)]
    Refused(#[from] AdmissionRefusal),
    #[error(transparent)]
    Store(#[from] FactoryError),
}

/// Whose run a refusal is recorded against.
pub struct AdmissionTarget<'a> {
    pub scope: &'a OwnerScope,
    pub run_id: &'a str,
    pub task_id: Option<&'a str>,
    pub actor: &'a Actor,
}

/// Decide, and audit a refusal against the run (and task, if any).
pub fn admit(
    db: &Connection,
    target: &AdmissionTarget<'_>,
    request: &AdmissionRequest<'_>,
    policy: &EffectivePolicy,
    now: DateTime<Utc>,
) -> Result<(), AdmitError> {
    let Err(refusal) = decide(request, policy) else { return Ok(()) };
    let payload = json!({
        "code": refusal.code(),
        "provider": request.provider.as_str(),
        "tier": request.tier.as_str(),
        "credentialSource": auth_source_name(request.auth_source),
        "credentialPolicy": request.credential_policy.name(),
    });
    let entry = store::AuditEntry {
        run_id: Some(target.run_id),
        task_id: target.task_id,
        actor_id: &target.actor.label(),
        event_kind: AUDIT_ADMISSION_REFUSED,
        payload: &payload,
    };
    store::record_audit(db, target.scope, &entry, now)?;
    Err(AdmitError::Refused(refusal))
}

#[cfg(test)]
#[path = "admission_tests.rs"]
mod tests;
