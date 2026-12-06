use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use zeroize::Zeroizing;

use super::*;
use crate::factory::machine::AutonomyTier;
use crate::factory::sandbox::{ExecSpec, ProcessOutput};
use crate::factory::sandbox_e2b::{E2bCreateRequest, E2bCreatedSandbox, DEFAULT_E2B_API_URL, DEFAULT_E2B_DOMAIN, DEFAULT_E2B_TEMPLATE};

struct StubE2b;

impl E2bTransport for StubE2b {
    fn create_sandbox(&self, _: &E2bConfig, _: &E2bCreateRequest) -> Result<E2bCreatedSandbox, SandboxError> {
        unreachable!()
    }
    fn exec_command(&self, _: &str, _: Option<&str>, _: &ExecSpec, _: &str) -> Result<ProcessOutput, SandboxError> {
        unreachable!()
    }
    fn read_file(&self, _: &str, _: Option<&str>, _: &str) -> Result<Vec<u8>, SandboxError> {
        unreachable!()
    }
    fn delete_sandbox(&self, _: &E2bConfig, _: &str) -> Result<(), SandboxError> {
        Ok(())
    }
}

struct StubSrt(Option<String>);

impl SrtRunner for StubSrt {
    fn version(&self) -> Option<String> {
        self.0.clone()
    }
    fn run(
        &self,
        _: &Path,
        _: &Path,
        _: &Path,
        _: &[String],
        _: &BTreeMap<String, String>,
        _: Duration,
    ) -> Result<ProcessOutput, SandboxError> {
        unreachable!()
    }
}

fn e2b_cfg() -> E2bConfig {
    E2bConfig {
        api_key: Zeroizing::new("e2b_test_key_123456".into()),
        api_url: DEFAULT_E2B_API_URL.into(),
        domain: DEFAULT_E2B_DOMAIN.into(),
        template_id: DEFAULT_E2B_TEMPLATE.into(),
        timeout_seconds: 300,
    }
}

fn service(e2b: Option<E2bConfig>, srt: Option<&str>, env: &[(&str, &str)]) -> SandboxService {
    let dir = tempfile::tempdir().unwrap().keep();
    let env_map: BTreeMap<String, String> = env.iter().map(|(k, v)| ((*k).to_string(), (*v).to_string())).collect();
    SandboxService::with_parts(
        dir,
        e2b,
        Arc::new(StubE2b),
        srt.map(|v| Arc::new(StubSrt(Some(v.to_string()))) as Arc<dyn SrtRunner>),
        Box::new(move |key| env_map.get(key).cloned()),
    )
}

fn status(result: &wire::SandboxPreflightResult, kind: SandboxProviderKind) -> &wire::FactorySandboxStatus {
    result.providers.iter().find(|s| s.kind == kind).expect("provider present")
}

#[test]
fn auto_mode_falls_back_to_harness_native_when_no_external_runtime_is_configured() {
    let svc = service(None, None, &[]);
    let result = svc.preflight(None, None);
    assert_eq!(result.providers.iter().map(|s| s.kind).collect::<Vec<_>>(), SandboxProviderKind::ALL);
    assert!(!status(&result, SandboxProviderKind::E2b).available);
    assert!(!status(&result, SandboxProviderKind::SandboxRuntime).available);
    assert!(status(&result, SandboxProviderKind::HarnessNative).available);
    assert!(status(&result, SandboxProviderKind::LocalWorktree).available);
    assert_eq!(result.recommended, Some(SandboxProviderKind::HarnessNative));
    assert!(!result.github_app.configured);
    assert!(result.github_app.error.is_none());
}

#[test]
fn auto_mode_prefers_srt_over_harness_native_when_installed() {
    let svc = service(None, Some("0.2.0"), &[]);
    let result = svc.preflight(None, None);
    assert!(status(&result, SandboxProviderKind::SandboxRuntime).available);
    assert_eq!(result.recommended, Some(SandboxProviderKind::SandboxRuntime));
}

#[test]
fn auto_mode_prefers_e2b_when_configured_and_honors_env_override() {
    let svc = service(Some(e2b_cfg()), Some("0.2.0"), &[]);
    assert_eq!(svc.select_for_auto(None), Some(SandboxProviderKind::E2b));

    let overridden = service(
        Some(e2b_cfg()),
        Some("0.2.0"),
        &[("BRIDGE_FACTORY_SANDBOX_PROVIDER", "harnessNative")],
    );
    assert_eq!(overridden.select_for_auto(None), Some(SandboxProviderKind::HarnessNative));
}

#[test]
fn preflight_respects_admission_when_computing_recommended_provider() {
    let svc = service(None, Some("0.2.0"), &[]);
    let org_policy = |kind: SandboxProviderKind| match kind {
        SandboxProviderKind::E2b | SandboxProviderKind::SandboxRuntime => Ok(()),
        SandboxProviderKind::HarnessNative | SandboxProviderKind::LocalWorktree => {
            Err(AdmissionRefusal::LocalWorktreeOrgDisabled)
        }
    };
    let result = svc.preflight(None, Some(&org_policy));
    assert_eq!(result.recommended, Some(SandboxProviderKind::SandboxRuntime));
    assert_eq!(
        status(&result, SandboxProviderKind::HarnessNative).admission.as_ref().unwrap().code.as_deref(),
        Some("local_worktree_org_disabled")
    );

    // If neither E2B nor srt is available under strict org admission, recommended is None.
    let no_ext = service(None, None, &[]);
    let none_admitted = no_ext.preflight(None, Some(&org_policy));
    assert_eq!(none_admitted.recommended, None);
}

#[test]
fn provider_filter_and_github_app_error_reporting() {
    let svc = service(None, None, &[("BRIDGE_FACTORY_GITHUB_APP_ID", "12345")]);
    let result = svc.preflight(Some(SandboxProviderKind::LocalWorktree), None);
    assert_eq!(result.providers.len(), 1);
    assert_eq!(result.providers[0].kind, SandboxProviderKind::LocalWorktree);
    assert!(!result.github_app.configured);
    assert!(result.github_app.error.as_deref().unwrap().contains("BRIDGE_FACTORY_GITHUB_INSTALLATION_ID"));

    // Tier refusal on localWorktree still attaches cleanly.
    let refuse_l3 = |kind: SandboxProviderKind| match kind {
        SandboxProviderKind::LocalWorktree => Err(AdmissionRefusal::LocalWorktreeTier(AutonomyTier::L3)),
        _ => Ok(()),
    };
    let filtered = svc.preflight(Some(SandboxProviderKind::LocalWorktree), Some(&refuse_l3));
    assert_eq!(filtered.providers[0].admission.as_ref().unwrap().code.as_deref(), Some("local_worktree_tier"));
    assert_eq!(filtered.recommended, None);
}
