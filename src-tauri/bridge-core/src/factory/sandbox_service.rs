//! Plug-and-play Factory sandbox registry and auto-mode provider selector.
//!
//! Instead of maintaining a custom container engine or egress proxy inside
//! Bridge, `SandboxService` wires external and harness-native sandbox
//! providers behind [`SandboxProvider`] and resolves the best available
//! backend automatically for Factory auto mode:
//!
//! 1. **`e2b`** — hosted or self-hosted Firecracker microVMs (`E2B_API_KEY` /
//!    `E2B_API_URL`)
//! 2. **`sandboxRuntime`** — Anthropic's open-source `@anthropic-ai/sandbox-runtime`
//!    (`srt`) OS guardrails
//! 3. **`harnessNative`** — delegates workspace sandboxing to the agent
//!    harness itself (Claude Code, Codex, OpenCode) inside a git worktree
//! 4. **`localWorktree`** — plain host worktree opt-in for L0/L1 runs
//!
//! Override auto selection with `BRIDGE_FACTORY_SANDBOX_PROVIDER`.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use bridge_protocol::messages as wire;

use super::admission::AdmissionRefusal;
use super::git_tokens::{GithubAppConfig, GithubAppMinter, TokenMinter};
use super::sandbox::{
    LocalWorktreeSandboxProvider, PreflightCheck, PreflightReport, PreflightRequest, SandboxError, SandboxProvider,
    SandboxProviderKind,
};
use super::sandbox_e2b::{E2bConfig, E2bSandboxProvider, E2bTransport, HttpE2bTransport};
use super::sandbox_harness::HarnessNativeSandboxProvider;
use super::sandbox_srt::{ProcessSrtRunner, SandboxRuntimeProvider, SrtRunner};

type ReadEnv = Box<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// Priority order when Factory runs in plug-and-play auto mode.
pub const AUTO_PROVIDER_PRIORITY: [SandboxProviderKind; 4] = [
    SandboxProviderKind::E2b,
    SandboxProviderKind::SandboxRuntime,
    SandboxProviderKind::HarnessNative,
    SandboxProviderKind::LocalWorktree,
];

/// Factory sandbox providers for one Bridge process.
pub struct SandboxService {
    read_env: ReadEnv,
    e2b: E2bSandboxProvider,
    srt: SandboxRuntimeProvider,
    harness: HarnessNativeSandboxProvider,
    local: LocalWorktreeSandboxProvider,
}

impl SandboxService {
    /// Production service: probes `E2B_API_KEY` / `E2B_API_URL` and `srt` on
    /// `PATH`, and falls back seamlessly to harness-native sandboxing.
    pub fn for_host(_database_path: &Path, worktrees: &Path) -> Self {
        let local_root = worktrees.join("factory");
        let env = |key: &str| std::env::var(key).ok();
        let e2b = E2bSandboxProvider::from_env(env);
        let srt_runner = ProcessSrtRunner::detect(env).map(|runner| Arc::new(runner) as Arc<dyn SrtRunner>);
        let srt = SandboxRuntimeProvider::new(local_root.join("srt"), srt_runner);
        let harness = HarnessNativeSandboxProvider::new(local_root.join("harness"));
        let local = LocalWorktreeSandboxProvider::new(local_root.join("local"));
        Self { read_env: Box::new(env), e2b, srt, harness, local }
    }

    /// Construct with explicit test doubles (no real `srt` binary or network).
    pub fn with_parts(
        local_root: PathBuf,
        e2b_config: Option<E2bConfig>,
        e2b_transport: Arc<dyn E2bTransport>,
        srt_runner: Option<Arc<dyn SrtRunner>>,
        read_env: ReadEnv,
    ) -> Self {
        let e2b = E2bSandboxProvider::new(e2b_config, e2b_transport);
        let srt = SandboxRuntimeProvider::new(local_root.join("srt"), srt_runner);
        let harness = HarnessNativeSandboxProvider::new(local_root.join("harness"));
        let local = LocalWorktreeSandboxProvider::new(local_root.join("local"));
        Self { read_env, e2b, srt, harness, local }
    }

    pub fn local(&self) -> &LocalWorktreeSandboxProvider {
        &self.local
    }

    pub fn harness(&self) -> &HarnessNativeSandboxProvider {
        &self.harness
    }

    pub fn srt(&self) -> &SandboxRuntimeProvider {
        &self.srt
    }

    pub fn e2b(&self) -> &E2bSandboxProvider {
        &self.e2b
    }

    /// Look up any plug-and-play provider by kind.
    pub fn provider(&self, kind: SandboxProviderKind) -> &dyn SandboxProvider {
        match kind {
            SandboxProviderKind::E2b => &self.e2b,
            SandboxProviderKind::SandboxRuntime => &self.srt,
            SandboxProviderKind::HarnessNative => &self.harness,
            SandboxProviderKind::LocalWorktree => &self.local,
        }
    }

    /// Explicit override via `BRIDGE_FACTORY_SANDBOX_PROVIDER` (ignores
    /// `"auto"` or unset).
    pub fn configured_override(&self) -> Option<SandboxProviderKind> {
        let raw = (self.read_env)("BRIDGE_FACTORY_SANDBOX_PROVIDER")?;
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("auto") {
            return None;
        }
        SandboxProviderKind::parse(trimmed)
    }

    /// Resolve the provider for Factory auto mode: honors an explicit
    /// `BRIDGE_FACTORY_SANDBOX_PROVIDER` override if available & admitted,
    /// otherwise picks the highest-priority plug-and-play provider that is
    /// both available on this host and admitted by policy.
    pub fn select_for_auto(
        &self,
        admission: Option<&dyn Fn(SandboxProviderKind) -> Result<(), AdmissionRefusal>>,
    ) -> Option<SandboxProviderKind> {
        let statuses = self.collect_statuses(None, admission);
        self.pick_recommended(&statuses)
    }

    fn pick_recommended(&self, statuses: &[wire::FactorySandboxStatus]) -> Option<SandboxProviderKind> {
        let usable = |kind: SandboxProviderKind| {
            statuses.iter().find(|s| s.kind == kind).is_some_and(|s| {
                s.available && s.admission.as_ref().is_none_or(|a| a.admitted)
            })
        };
        if let Some(override_kind) = self.configured_override() {
            if usable(override_kind) {
                return Some(override_kind);
            }
        }
        AUTO_PROVIDER_PRIORITY.into_iter().find(|&kind| usable(kind))
    }

    /// The GitHub App minter, `None` when unset, an error when misconfigured.
    fn minter(&self) -> Result<Option<Arc<dyn TokenMinter>>, String> {
        match GithubAppConfig::from_env(|key| (self.read_env)(key)) {
            None => Ok(None),
            Some(Err(error)) => Err(error.to_string()),
            Some(Ok(config)) => GithubAppMinter::new(config)
                .map(|minter| Some(Arc::new(minter) as Arc<dyn TokenMinter>))
                .map_err(|error| error.to_string()),
        }
    }

    fn collect_statuses(
        &self,
        only: Option<SandboxProviderKind>,
        admission: Option<&dyn Fn(SandboxProviderKind) -> Result<(), AdmissionRefusal>>,
    ) -> Vec<wire::FactorySandboxStatus> {
        let kinds = SandboxProviderKind::ALL.iter().copied().filter(|kind| only.is_none_or(|only| only == *kind));
        let mut providers = Vec::new();
        for kind in kinds {
            let mut status = report(kind, self.provider(kind).preflight(&PreflightRequest::default()));
            status.admission = admission.map(|decide| match decide(kind) {
                Ok(()) => wire::FactorySandboxAdmission { admitted: true, code: None, reason: None },
                Err(refusal) => wire::FactorySandboxAdmission {
                    admitted: false,
                    code: Some(refusal.code().into()),
                    reason: Some(refusal.to_string()),
                },
            });
            providers.push(status);
        }
        providers
    }

    /// Each provider's readiness, the recommended auto-mode provider, and with
    /// `admission`, whether a run may use each provider.
    pub fn preflight(
        &self,
        only: Option<SandboxProviderKind>,
        admission: Option<&dyn Fn(SandboxProviderKind) -> Result<(), AdmissionRefusal>>,
    ) -> wire::SandboxPreflightResult {
        let providers = self.collect_statuses(only, admission);
        let recommended = self.pick_recommended(&providers);
        let mut live_sandboxes = Vec::new();
        live_sandboxes.extend(self.e2b.live_ids());
        live_sandboxes.extend(self.srt.live_ids());
        live_sandboxes.extend(self.harness.live_ids());
        live_sandboxes.extend(self.local.live_ids());
        live_sandboxes.sort();

        let github_app = match self.minter() {
            Ok(minter) => wire::FactoryGithubAppStatus { configured: minter.is_some(), error: None },
            Err(error) => wire::FactoryGithubAppStatus { configured: false, error: Some(error) },
        };
        wire::SandboxPreflightResult {
            providers,
            recommended,
            github_app,
            live_sandboxes,
        }
    }

    /// Convenience helper for creating an HTTP transport when configuring E2B
    /// programmatically.
    pub fn http_e2b_transport() -> Result<Arc<dyn E2bTransport>, SandboxError> {
        Ok(Arc::new(HttpE2bTransport::new()?))
    }
}

fn check(check: &PreflightCheck) -> wire::FactorySandboxCheck {
    wire::FactorySandboxCheck { name: check.name.into(), ok: check.ok, detail: check.detail.clone() }
}

fn report(kind: SandboxProviderKind, result: Result<PreflightReport, SandboxError>) -> wire::FactorySandboxStatus {
    match result {
        Ok(report) => wire::FactorySandboxStatus {
            kind: report.kind,
            available: report.available,
            engine: report.engine,
            version: report.version,
            rootless: report.rootless,
            vm_isolated: report.vm_isolated,
            egress_enforced: report.egress_enforced,
            checks: report.checks.iter().map(check).collect(),
            admission: None,
        },
        Err(error) => wire::FactorySandboxStatus {
            kind,
            available: false,
            engine: None,
            version: None,
            rootless: None,
            vm_isolated: None,
            egress_enforced: matches!(kind, SandboxProviderKind::E2b | SandboxProviderKind::SandboxRuntime),
            checks: vec![wire::FactorySandboxCheck { name: "preflight".into(), ok: false, detail: error.to_string() }],
            admission: None,
        },
    }
}

#[cfg(test)]
#[path = "sandbox_service_tests.rs"]
mod tests;
