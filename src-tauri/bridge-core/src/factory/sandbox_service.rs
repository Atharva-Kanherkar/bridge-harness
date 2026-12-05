//! The sandbox machinery one Bridge runs, started on first use: the egress
//! proxy, the container provider when Docker or Podman is on PATH, and the
//! opt-in local worktree provider. P3's runner prepares sandboxes through
//! it; for now `factory/sandbox_preflight` is the only caller.
//!
//! The first preflight that finds an engine starts the proxy, bound where
//! that engine's forwarder can reach it. Nothing is reaped or audited here:
//! a preflight is a question.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use super::admission::AdmissionRefusal;
use super::canonical::sha256_hex;
use super::egress_proxy::{EgressProxy, ProxyConfig, SystemDialer, SystemResolver};
use super::git_tokens::{GithubAppConfig, GithubAppMinter, TokenMinter};
use super::sandbox::{LocalWorktreeSandboxProvider, PreflightCheck, PreflightReport, PreflightRequest, SandboxProvider, SandboxProviderKind};
use super::sandbox_remote;
use super::sandbox_container::{proxy_bind_address, ContainerCli, ContainerConfig, ContainerSandboxProvider, ProcessCli};
use bridge_protocol::messages as wire;

pub type DetectEngine = Box<dyn Fn() -> Option<Arc<dyn ContainerCli>> + Send + Sync>;
pub type ReadEnv = Box<dyn Fn(&str) -> Option<String> + Send + Sync>;

pub struct SandboxService {
    instance: String,
    detect: DetectEngine,
    read_env: ReadEnv,
    local: LocalWorktreeSandboxProvider,
    state: Mutex<State>,
    /// Held while the container provider is built, so two callers never
    /// build two (each would track its own live sandboxes).
    building: Mutex<()>,
}

#[derive(Default)]
struct State {
    proxy: Option<Arc<EgressProxy>>,
    proxy_error: Option<String>,
    container: Option<Arc<ContainerSandboxProvider>>,
}

/// Why the container provider cannot be built right now.
struct Unavailable {
    engine: Option<String>,
    check: PreflightCheck,
}

/// A stable label for the Bridge whose database lives at `database`, so a
/// restart recognizes what a crash left behind and two Bridges on one engine
/// never touch each other's sandboxes.
pub fn instance_label(database: &Path) -> String {
    sha256_hex(database.to_string_lossy().as_bytes())[..16].to_string()
}

impl SandboxService {
    /// The real service: Docker or Podman from PATH (or
    /// `BRIDGE_FACTORY_CONTAINER_ENGINE`), the GitHub App from the
    /// environment, local worktrees under `worktrees/factory`.
    pub fn for_host(database: &Path, worktrees: &Path) -> Self {
        let env = |key: &str| std::env::var(key).ok();
        Self::with_parts(
            instance_label(database),
            worktrees.join("factory"),
            Box::new(move || ProcessCli::detect(env).map(|cli| Arc::new(cli) as Arc<dyn ContainerCli>)),
            Box::new(env),
        )
    }

    pub fn with_parts(instance: String, local_root: PathBuf, detect: DetectEngine, read_env: ReadEnv) -> Self {
        Self { instance, detect, read_env, local: LocalWorktreeSandboxProvider::new(local_root), state: Mutex::default(), building: Mutex::default() }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn local(&self) -> &LocalWorktreeSandboxProvider {
        &self.local
    }

    /// The GitHub App minter, `None` when unset, an error when misconfigured.
    fn minter(&self) -> Result<Option<Arc<dyn TokenMinter>>, String> {
        match GithubAppConfig::from_env(|key| (self.read_env)(key)) {
            None => Ok(None),
            Some(Err(error)) => Err(error.to_string()),
            Some(Ok(config)) => GithubAppMinter::new(config).map(|minter| Some(Arc::new(minter) as Arc<dyn TokenMinter>)).map_err(|error| error.to_string()),
        }
    }

    /// The container provider, built the first time an engine is found. A
    /// failure is retried on the next call: Docker may start later.
    fn container(&self) -> Result<Arc<ContainerSandboxProvider>, Unavailable> {
        let _building = self.building.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(provider) = self.state().container.clone() {
            return Ok(provider);
        }
        let Some(cli) = (self.detect)() else {
            return Err(Unavailable {
                engine: None,
                check: PreflightCheck::new("engine_found", false, "neither docker nor podman is on PATH"),
            });
        };
        let engine = Some(cli.engine().name().to_string());
        let proxy = self.start_proxy(cli.as_ref()).map_err(|detail| Unavailable {
            engine: engine.clone(),
            check: PreflightCheck::new("egress_proxy", false, detail),
        })?;
        // A broken GitHub App config is reported on its own; the sandbox can
        // still run, it just cannot push.
        let minter = self.minter().ok().flatten();
        let mut config = ContainerConfig::new(proxy.addr().port());
        config.instance = self.instance.clone();
        let provider = Arc::new(ContainerSandboxProvider::new(cli, proxy, minter, config));
        self.state().container = Some(provider.clone());
        Ok(provider)
    }

    fn start_proxy(&self, cli: &dyn ContainerCli) -> Result<Arc<EgressProxy>, String> {
        if let Some(proxy) = self.state().proxy.clone() {
            return Ok(proxy);
        }
        let started = proxy_bind_address(cli).map_err(|error| error.to_string()).and_then(|bind| {
            EgressProxy::start((bind, 0).into(), Box::new(SystemResolver), Box::new(SystemDialer), ProxyConfig::default())
                .map_err(|error| format!("the egress proxy could not listen on {bind}: {error}"))
        });
        let mut state = self.state();
        match started {
            Ok(proxy) => {
                let proxy = Arc::new(proxy);
                state.proxy = Some(proxy.clone());
                state.proxy_error = None;
                Ok(proxy)
            }
            Err(error) => {
                state.proxy_error = Some(error.clone());
                Err(error)
            }
        }
    }

    /// Each provider's readiness, and with `admission` whether a run may
    /// use it. Runs engine CLI calls: hosts call this off the UI thread.
    pub fn preflight(
        &self,
        only: Option<SandboxProviderKind>,
        admission: Option<&dyn Fn(SandboxProviderKind) -> Result<(), AdmissionRefusal>>,
    ) -> wire::SandboxPreflightResult {
        let kinds = SandboxProviderKind::ALL.iter().copied().filter(|kind| only.is_none_or(|only| only == *kind));
        let mut started = None;
        let mut providers = Vec::new();
        for kind in kinds {
            let mut status = match kind {
                SandboxProviderKind::Container => match self.container() {
                    Ok(provider) => {
                        let status = report(kind, provider.preflight(&PreflightRequest { check_images: true }));
                        started = Some(provider);
                        status
                    }
                    Err(unavailable) => unavailable_status(kind, &unavailable),
                },
                SandboxProviderKind::LocalWorktree => report(kind, self.local.preflight(&PreflightRequest::default())),
                SandboxProviderKind::VpcRunner => report(kind, Ok(sandbox_remote::vpc_runner_preflight())),
                SandboxProviderKind::CloudMicrovm => {
                    let cli = started.as_ref().map(|provider: &Arc<ContainerSandboxProvider>| provider.cli()).or_else(|| (self.detect)());
                    report(kind, Ok(sandbox_remote::microvm_preflight(&sandbox_remote::probe_host(cli.as_deref()))))
                }
            };
            status.admission = admission.map(|decide| match decide(kind) {
                Ok(()) => wire::FactorySandboxAdmission { admitted: true, code: None, reason: None },
                Err(refusal) => wire::FactorySandboxAdmission { admitted: false, code: Some(refusal.code().into()), reason: Some(refusal.to_string()) },
            });
            providers.push(status);
        }
        let started = started.or_else(|| self.state().container.clone());
        let (cached, capacity) = started.as_ref().map_or((0, ContainerConfig::new(0).snapshot_capacity), |provider| provider.snapshot_counts());
        let mut live_sandboxes: Vec<String> = started.as_ref().map(|provider| provider.live_ids()).unwrap_or_default();
        live_sandboxes.extend(self.local.live_ids());
        live_sandboxes.sort();
        let state = self.state();
        let egress_proxy = match &state.proxy {
            Some(proxy) => wire::FactoryEgressProxyStatus { listening: true, port: Some(proxy.addr().port()), error: None },
            None => wire::FactoryEgressProxyStatus {
                listening: false,
                port: None,
                error: Some(state.proxy_error.clone().unwrap_or_else(|| "starts with the first container sandbox: no engine found yet".into())),
            },
        };
        drop(state);
        let github_app = match self.minter() {
            Ok(minter) => wire::FactoryGithubAppStatus { configured: minter.is_some(), error: None },
            Err(error) => wire::FactoryGithubAppStatus { configured: false, error: Some(error) },
        };
        wire::SandboxPreflightResult {
            providers,
            egress_proxy,
            github_app,
            snapshots: wire::FactorySnapshotCacheStatus { cached: saturate(cached), capacity: saturate(capacity) },
            live_sandboxes,
        }
    }
}

fn saturate(count: usize) -> u32 {
    u32::try_from(count).unwrap_or(u32::MAX)
}

fn check(check: &PreflightCheck) -> wire::FactorySandboxCheck {
    wire::FactorySandboxCheck { name: check.name.into(), ok: check.ok, detail: check.detail.clone() }
}

fn report(kind: SandboxProviderKind, result: Result<PreflightReport, super::sandbox::SandboxError>) -> wire::FactorySandboxStatus {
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
        Err(error) => unavailable_status(kind, &Unavailable { engine: None, check: PreflightCheck::new("preflight", false, error.to_string()) }),
    }
}

fn unavailable_status(kind: SandboxProviderKind, unavailable: &Unavailable) -> wire::FactorySandboxStatus {
    wire::FactorySandboxStatus {
        kind,
        available: false,
        engine: unavailable.engine.clone(),
        version: None,
        rootless: None,
        vm_isolated: None,
        egress_enforced: kind == SandboxProviderKind::Container,
        checks: vec![check(&unavailable.check)],
        admission: None,
    }
}

#[cfg(test)]
#[path = "sandbox_service_tests.rs"]
mod tests;
