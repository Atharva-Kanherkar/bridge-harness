//! The sandbox machinery one Bridge runs, and how auto mode picks a sandbox
//! for a task.
//!
//! Providers, in auto mode's order ([`AUTO_PROVIDER_PRIORITY`]):
//! 1. **`microsandbox`**: a local microVM through `msb`, on Apple Silicon or
//!    Linux with KVM. Needs no account and no running daemon.
//! 2. **`container`**: Docker or Podman, no host mounts, egress and pushes
//!    through Bridge's egress proxy and git gateway. Started on first use.
//! 3. **`e2b`**: an E2B microVM, when `BRIDGE_FACTORY_E2B_API_KEY` is set.
//! 4. **`localWorktree`**: on the host, not confined by Bridge. Admission
//!    keeps it to L0 and L1.
//!
//! Auto mode takes the first provider that is available *and* admitted for
//! the run. It never falls back silently: an explicit
//! `BRIDGE_FACTORY_SANDBOX_PROVIDER` that cannot be used, or is not a
//! provider at all, recommends nothing and says why, and so does a run no
//! provider can take.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use super::admission::AdmissionRefusal;
use super::canonical::sha256_hex;
use super::egress_proxy::{EgressProxy, ProxyConfig, SystemDialer, SystemResolver};
use super::git_tokens::{GithubAppConfig, GithubAppMinter, TokenMinter};
use super::sandbox::{LocalWorktreeSandboxProvider, PreflightCheck, PreflightReport, PreflightRequest, SandboxError, SandboxProvider, SandboxProviderKind};
use super::sandbox_container::{proxy_bind_address, ContainerCli, ContainerConfig, ContainerSandboxProvider, ProcessCli};
use super::sandbox_e2b::{E2bConfig, E2bSandboxProvider, E2bTransport};
use super::sandbox_microsandbox::{MicrosandboxConfig, MicrosandboxProvider};
use bridge_protocol::messages as wire;

pub type DetectEngine = Box<dyn Fn() -> Option<Arc<dyn ContainerCli>> + Send + Sync>;
pub type ReadEnv = Box<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// Auto mode's order: a local microVM first (the strongest boundary, and no
/// account or daemon), then a container, then E2B, then the host.
pub const AUTO_PROVIDER_PRIORITY: [SandboxProviderKind; 4] =
    [SandboxProviderKind::Microsandbox, SandboxProviderKind::Container, SandboxProviderKind::E2b, SandboxProviderKind::LocalWorktree];

/// The variable that pins one provider instead of auto selection.
pub const PROVIDER_OVERRIDE_ENV: &str = "BRIDGE_FACTORY_SANDBOX_PROVIDER";

pub struct SandboxService {
    instance: String,
    detect: DetectEngine,
    read_env: ReadEnv,
    microsandbox: MicrosandboxProvider,
    e2b: E2bSandboxProvider,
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

/// What auto mode would pick, or why nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AutoChoice {
    Use(SandboxProviderKind),
    Refused(String),
}

/// A stable label for the Bridge whose database lives at `database`, so a
/// restart recognizes what a crash left behind and two Bridges on one engine
/// never touch each other's sandboxes.
pub fn instance_label(database: &Path) -> String {
    sha256_hex(database.to_string_lossy().as_bytes())[..16].to_string()
}

/// The non-container providers a service is built with.
pub struct Providers {
    pub microsandbox: MicrosandboxProvider,
    pub e2b: E2bSandboxProvider,
}

impl SandboxService {
    /// The real service: `msb` from PATH (or `BRIDGE_FACTORY_MSB_BIN`),
    /// Docker or Podman from PATH (or `BRIDGE_FACTORY_CONTAINER_ENGINE`), E2B
    /// from `BRIDGE_FACTORY_E2B_*`, the GitHub App from the environment, local
    /// worktrees under `worktrees/factory`.
    pub fn for_host(database: &Path, worktrees: &Path) -> Self {
        let env = |key: &str| std::env::var(key).ok();
        let instance = instance_label(database);
        let providers = Providers { microsandbox: MicrosandboxProvider::from_env(env, &instance), e2b: E2bSandboxProvider::from_env(env) };
        Self::with_parts(
            instance,
            worktrees.join("factory"),
            Box::new(move || ProcessCli::detect(env).map(|cli| Arc::new(cli) as Arc<dyn ContainerCli>)),
            Box::new(env),
            providers,
        )
    }

    pub fn with_parts(instance: String, local_root: PathBuf, detect: DetectEngine, read_env: ReadEnv, providers: Providers) -> Self {
        Self {
            instance,
            detect,
            read_env,
            microsandbox: providers.microsandbox,
            e2b: providers.e2b,
            local: LocalWorktreeSandboxProvider::new(local_root.join("local")),
            state: Mutex::default(),
            building: Mutex::default(),
        }
    }

    /// Providers for tests: E2B through `e2b`, or unconfigured, and no
    /// microsandbox (set `microsandbox` on the result for one).
    pub fn test_providers(e2b: Option<(E2bConfig, Arc<dyn E2bTransport>)>) -> Providers {
        let e2b = match e2b {
            Some((config, transport)) => E2bSandboxProvider::new(Some(config), transport),
            None => E2bSandboxProvider::new(None, Arc::new(super::sandbox_e2b::UnavailableTransport)),
        };
        let microsandbox = MicrosandboxProvider::new(Err("msb is not on PATH".into()), Ok(()), MicrosandboxConfig::from_env(|_| None));
        Providers { microsandbox, e2b }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn local(&self) -> &LocalWorktreeSandboxProvider {
        &self.local
    }

    pub fn e2b(&self) -> &E2bSandboxProvider {
        &self.e2b
    }

    pub fn microsandbox(&self) -> &MicrosandboxProvider {
        &self.microsandbox
    }

    /// The provider of `kind`. The container provider is built (and the
    /// egress proxy started) on first use; an error says why it cannot be.
    pub fn provider(&self, kind: SandboxProviderKind) -> Result<Arc<dyn SandboxProvider + '_>, SandboxError> {
        Ok(match kind {
            SandboxProviderKind::Container => self.container().map_err(|unavailable| SandboxError::Unavailable { provider: "container", reason: unavailable.check.detail })?,
            SandboxProviderKind::Microsandbox => Arc::new(Borrowed(&self.microsandbox)),
            SandboxProviderKind::E2b => Arc::new(Borrowed(&self.e2b)),
            SandboxProviderKind::LocalWorktree => Arc::new(Borrowed(&self.local)),
        })
    }

    /// Returns a `'static` owned handle to the provider of `kind`, keeping the
    /// parent [`SandboxService`] alive for background Auto sandbox runs.
    pub fn provider_owned(self: &Arc<Self>, kind: SandboxProviderKind) -> Result<Arc<dyn SandboxProvider>, SandboxError> {
        Ok(match kind {
            SandboxProviderKind::Container => self.container().map_err(|unavailable| SandboxError::Unavailable { provider: "container", reason: unavailable.check.detail })?,
            SandboxProviderKind::Microsandbox | SandboxProviderKind::E2b | SandboxProviderKind::LocalWorktree => {
                Arc::new(OwnedServiceProvider { service: Arc::clone(self), kind })
            }
        })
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

    /// One provider's readiness. Runs engine probes: call off the UI thread.
    fn status(&self, kind: SandboxProviderKind) -> wire::FactorySandboxStatus {
        match kind {
            SandboxProviderKind::Container => match self.container() {
                Ok(provider) => report(kind, provider.preflight(&PreflightRequest { check_images: true })),
                Err(unavailable) => unavailable_status(kind, &unavailable),
            },
            SandboxProviderKind::Microsandbox => report(kind, self.microsandbox.preflight(&PreflightRequest::default())),
            SandboxProviderKind::E2b => report(kind, self.e2b.preflight(&PreflightRequest::default())),
            SandboxProviderKind::LocalWorktree => report(kind, self.local.preflight(&PreflightRequest::default())),
        }
    }

    fn statuses(
        &self,
        kinds: &[SandboxProviderKind],
        admission: Option<&dyn Fn(SandboxProviderKind) -> Result<(), AdmissionRefusal>>,
    ) -> Vec<wire::FactorySandboxStatus> {
        kinds
            .iter()
            .map(|&kind| {
                let mut status = self.status(kind);
                status.admission = admission.map(|decide| match decide(kind) {
                    Ok(()) => wire::FactorySandboxAdmission { admitted: true, code: None, reason: None },
                    Err(refusal) => wire::FactorySandboxAdmission { admitted: false, code: Some(refusal.code().into()), reason: Some(refusal.to_string()) },
                });
                status
            })
            .collect()
    }

    /// The pinned provider, if `BRIDGE_FACTORY_SANDBOX_PROVIDER` names one.
    /// `Err` when it is set to something that is not a provider.
    pub fn configured_override(&self) -> Result<Option<SandboxProviderKind>, String> {
        let Some(raw) = (self.read_env)(PROVIDER_OVERRIDE_ENV) else { return Ok(None) };
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("auto") {
            return Ok(None);
        }
        SandboxProviderKind::parse(trimmed).map(Some).ok_or_else(|| {
            let known: Vec<&str> = SandboxProviderKind::ALL.iter().map(|kind| kind.as_str()).collect();
            format!("{PROVIDER_OVERRIDE_ENV}={trimmed} is not a sandbox provider (one of auto, {})", known.join(", "))
        })
    }

    /// What auto mode picks from already-gathered statuses.
    fn choose(&self, statuses: &[wire::FactorySandboxStatus]) -> AutoChoice {
        let find = |kind: SandboxProviderKind| statuses.iter().find(|status| status.kind == kind);
        let usable = |status: &wire::FactorySandboxStatus| status.available && status.admission.as_ref().is_none_or(|admission| admission.admitted);
        let why_not = |status: &wire::FactorySandboxStatus| -> String {
            if let Some(admission) = status.admission.as_ref().filter(|admission| !admission.admitted) {
                return admission.reason.clone().unwrap_or_else(|| "it is not admitted for this run".into());
            }
            let failed: Vec<String> = status.checks.iter().filter(|check| !check.ok).map(|check| check.detail.clone()).collect();
            if failed.is_empty() { "it is not available on this host".into() } else { failed.join("; ") }
        };
        match self.configured_override() {
            Err(reason) => return AutoChoice::Refused(reason),
            Ok(Some(kind)) => {
                return match find(kind) {
                    Some(status) if usable(status) => AutoChoice::Use(kind),
                    Some(status) => AutoChoice::Refused(format!("{PROVIDER_OVERRIDE_ENV} pins {}, which cannot run this task: {}", kind.as_str(), why_not(status))),
                    None => AutoChoice::Refused(format!("{PROVIDER_OVERRIDE_ENV} pins {}, which was not checked", kind.as_str())),
                };
            }
            Ok(None) => {}
        }
        if let Some(kind) = AUTO_PROVIDER_PRIORITY.into_iter().find(|&kind| find(kind).is_some_and(usable)) {
            return AutoChoice::Use(kind);
        }
        let isolated = [SandboxProviderKind::Microsandbox, SandboxProviderKind::Container, SandboxProviderKind::E2b];
        let reasons: Vec<String> = isolated.iter().filter_map(|&kind| find(kind).map(|status| format!("{}: {}", kind.as_str(), why_not(status)))).collect();
        AutoChoice::Refused(format!(
            "No sandbox can run this task. An isolated sandbox is needed: install microsandbox (`brew install superradcompany/tap/microsandbox`), start Docker or set BRIDGE_FACTORY_E2B_API_KEY. {}",
            reasons.join(" ")
        ))
    }

    /// The provider auto mode picks for a run, given its admission rule.
    pub fn select_for_auto(&self, admission: Option<&dyn Fn(SandboxProviderKind) -> Result<(), AdmissionRefusal>>) -> AutoChoice {
        let statuses = self.statuses(SandboxProviderKind::ALL, admission);
        self.choose(&statuses)
    }

    /// Picks a sandbox provider for an Auto run whose capabilities satisfy
    /// `resources` before applying `AUTO_PROVIDER_PRIORITY` and admission.
    ///
    /// Fails with `sandbox.gpu_unavailable` when a GPU is requested and no
    /// available admitted provider offers a matching GPU, or
    /// `sandbox.resources_unavailable` when CPU, memory, or disk exceeds every
    /// available admitted provider.
    pub fn select_for_auto_with_resources(
        &self,
        resources: Option<&super::sandbox::AutoResourceRequest>,
        admission: Option<&dyn Fn(SandboxProviderKind) -> Result<(), AdmissionRefusal>>,
    ) -> Result<SandboxProviderKind, SandboxError> {
        let statuses = self.statuses(SandboxProviderKind::ALL, admission);
        let Some(req) = resources else {
            return match self.choose(&statuses) {
                AutoChoice::Use(kind) => Ok(kind),
                AutoChoice::Refused(reason) => Err(SandboxError::Unavailable { provider: "auto", reason }),
            };
        };

        let pinned = self
            .configured_override()
            .map_err(|reason| SandboxError::invalid("invalid_provider_override", reason))?;
        let usable = |status: &wire::FactorySandboxStatus| {
            status.available && status.admission.as_ref().is_none_or(|admission| admission.admitted)
        };
        let candidates: Vec<&wire::FactorySandboxStatus> = match pinned {
            Some(kind) => statuses.iter().filter(|s| s.kind == kind && usable(s)).collect(),
            None => AUTO_PROVIDER_PRIORITY
                .iter()
                .filter_map(|&kind| statuses.iter().find(|s| s.kind == kind && usable(s)))
                .collect(),
        };

        if let Some(gpu_req) = &req.gpu {
            let gpu_matches: Vec<&wire::FactorySandboxStatus> = candidates
                .iter()
                .copied()
                .filter(|status| {
                    status
                        .capabilities
                        .as_ref()
                        .and_then(|caps| caps.gpu)
                        .is_some_and(|avail| avail.satisfies(gpu_req.kind))
                })
                .collect();
            if gpu_matches.is_empty() {
                let checked: Vec<&str> = candidates.iter().map(|s| s.kind.as_str()).collect();
                let scope = if checked.is_empty() {
                    "no available admitted sandbox provider".to_string()
                } else {
                    format!("checked available providers ({}) have no matching GPU", checked.join(", "))
                };
                let vram = gpu_req
                    .min_vram_gib
                    .map(|gib| format!(" with at least {gib} GiB VRAM"))
                    .unwrap_or_default();
                return Err(SandboxError::invalid(
                    "sandbox.gpu_unavailable",
                    format!(
                        "Requested {}x {} GPU{vram}, but {scope}. Configure a GPU-capable sandbox provider or remove the GPU request.",
                        gpu_req.count,
                        gpu_req.kind.as_str()
                    ),
                ));
            }
            return pick_by_capacity(&gpu_matches, req);
        }

        if candidates.is_empty() {
            return match self.choose(&statuses) {
                AutoChoice::Use(kind) => Ok(kind),
                AutoChoice::Refused(reason) => Err(SandboxError::Unavailable { provider: "auto", reason }),
            };
        }
        pick_by_capacity(&candidates, req)
    }

    /// Each provider's readiness, what auto mode would pick, and with
    /// `admission` whether a run may use each provider.
    pub fn preflight(
        &self,
        only: Option<SandboxProviderKind>,
        admission: Option<&dyn Fn(SandboxProviderKind) -> Result<(), AdmissionRefusal>>,
    ) -> wire::SandboxPreflightResult {
        let kinds: Vec<SandboxProviderKind> = SandboxProviderKind::ALL.iter().copied().filter(|kind| only.is_none_or(|only| only == *kind)).collect();
        let providers = self.statuses(&kinds, admission);
        // A narrowed preflight cannot rank providers it did not check.
        let (recommended, recommended_reason) = if only.is_some() {
            (None, None)
        } else {
            match self.choose(&providers) {
                AutoChoice::Use(kind) => (Some(kind), None),
                AutoChoice::Refused(reason) => (None, Some(reason)),
            }
        };
        let container = self.state().container.clone();
        let (cached, capacity) = container.as_ref().map_or((0, ContainerConfig::new(0).snapshot_capacity), |provider| provider.snapshot_counts());
        let mut live_sandboxes: Vec<String> = container.as_ref().map(|provider| provider.live_ids()).unwrap_or_default();
        live_sandboxes.extend(self.microsandbox.live_ids());
        live_sandboxes.extend(self.e2b.live_ids());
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
            recommended,
            recommended_reason,
            egress_proxy,
            github_app,
            snapshots: wire::FactorySnapshotCacheStatus { cached: saturate(cached), capacity: saturate(capacity) },
            live_sandboxes,
        }
    }
}

fn pick_by_capacity(
    candidates: &[&wire::FactorySandboxStatus],
    req: &super::sandbox::AutoResourceRequest,
) -> Result<SandboxProviderKind, SandboxError> {
    if let Some(found) = candidates.iter().find(|status| {
        status.capabilities.as_ref().is_some_and(|caps| {
            caps.max_cpus >= req.cpus && caps.max_memory_mib >= req.memory_mib && caps.max_disk_gib >= req.disk_gib
        })
    }) {
        return Ok(found.kind);
    }
    let summary: Vec<String> = candidates
        .iter()
        .map(|status| match &status.capabilities {
            Some(caps) => format!(
                "{} (max {} CPU, {} MiB RAM, {} GiB disk)",
                status.kind.as_str(),
                caps.max_cpus,
                caps.max_memory_mib,
                caps.max_disk_gib
            ),
            None => format!("{} (capabilities unknown)", status.kind.as_str()),
        })
        .collect();
    Err(SandboxError::invalid(
        "sandbox.resources_unavailable",
        format!(
            "Requested {} CPU, {} MiB RAM, {} GiB disk exceeds every available admitted sandbox provider: {}.",
            req.cpus,
            req.memory_mib,
            req.disk_gib,
            summary.join("; ")
        ),
    ))
}

/// A provider the service owns, lent out behind the same `Arc` as the
/// container provider.
struct Borrowed<'a, P: SandboxProvider>(&'a P);

impl<P: SandboxProvider> SandboxProvider for Borrowed<'_, P> {
    fn kind(&self) -> SandboxProviderKind {
        self.0.kind()
    }
    fn preflight(&self, request: &PreflightRequest) -> Result<PreflightReport, SandboxError> {
        self.0.preflight(request)
    }
    fn snapshot_build(&self, key: &super::sandbox::SnapshotKey, recipe: &super::sandbox::SnapshotRecipe) -> Result<super::sandbox::SnapshotHandle, SandboxError> {
        self.0.snapshot_build(key, recipe)
    }
    fn prepare(&self, task: &super::sandbox::TaskSpec, egress: &super::egress::EgressPolicy, secrets: &super::sandbox::ScopedSecretGrant) -> Result<super::sandbox::SandboxHandle, SandboxError> {
        self.0.prepare(task, egress, secrets)
    }
    fn exec(&self, handle: &super::sandbox::SandboxHandle, command: &super::sandbox::ExecSpec) -> Result<super::sandbox::ExecOutput, SandboxError> {
        self.0.exec(handle, command)
    }
    fn collect_artifacts(&self, handle: &super::sandbox::SandboxHandle, paths: &[String]) -> Result<Vec<super::sandbox::CollectedArtifact>, SandboxError> {
        self.0.collect_artifacts(handle, paths)
    }
    fn export_file(&self, handle: &super::sandbox::SandboxHandle, path: &str, dest: &Path, max_bytes: u64) -> Result<super::sandbox::ExportedFile, SandboxError> {
        self.0.export_file(handle, path, dest, max_bytes)
    }
    fn export_branch(&self, handle: &super::sandbox::SandboxHandle) -> Result<super::sandbox::ExportedBranch, SandboxError> {
        self.0.export_branch(handle)
    }
    fn teardown(&self, handle: &super::sandbox::SandboxHandle) -> Result<(), SandboxError> {
        self.0.teardown(handle)
    }
}

/// An owned `'static` provider handle backed by `Arc<SandboxService>`.
struct OwnedServiceProvider {
    service: Arc<SandboxService>,
    kind: SandboxProviderKind,
}

impl OwnedServiceProvider {
    fn inner(&self) -> &dyn SandboxProvider {
        match self.kind {
            SandboxProviderKind::Microsandbox => &self.service.microsandbox,
            SandboxProviderKind::E2b => &self.service.e2b,
            SandboxProviderKind::LocalWorktree => &self.service.local,
            SandboxProviderKind::Container => unreachable!("container uses its own Arc"),
        }
    }
}

impl SandboxProvider for OwnedServiceProvider {
    fn kind(&self) -> SandboxProviderKind {
        self.kind
    }
    fn preflight(&self, request: &PreflightRequest) -> Result<PreflightReport, SandboxError> {
        self.inner().preflight(request)
    }
    fn snapshot_build(&self, key: &super::sandbox::SnapshotKey, recipe: &super::sandbox::SnapshotRecipe) -> Result<super::sandbox::SnapshotHandle, SandboxError> {
        self.inner().snapshot_build(key, recipe)
    }
    fn prepare(&self, task: &super::sandbox::TaskSpec, egress: &super::egress::EgressPolicy, secrets: &super::sandbox::ScopedSecretGrant) -> Result<super::sandbox::SandboxHandle, SandboxError> {
        self.inner().prepare(task, egress, secrets)
    }
    fn exec(&self, handle: &super::sandbox::SandboxHandle, command: &super::sandbox::ExecSpec) -> Result<super::sandbox::ExecOutput, SandboxError> {
        self.inner().exec(handle, command)
    }
    fn collect_artifacts(&self, handle: &super::sandbox::SandboxHandle, paths: &[String]) -> Result<Vec<super::sandbox::CollectedArtifact>, SandboxError> {
        self.inner().collect_artifacts(handle, paths)
    }
    fn export_file(&self, handle: &super::sandbox::SandboxHandle, path: &str, dest: &Path, max_bytes: u64) -> Result<super::sandbox::ExportedFile, SandboxError> {
        self.inner().export_file(handle, path, dest, max_bytes)
    }
    fn export_branch(&self, handle: &super::sandbox::SandboxHandle) -> Result<super::sandbox::ExportedBranch, SandboxError> {
        self.inner().export_branch(handle)
    }
    fn teardown(&self, handle: &super::sandbox::SandboxHandle) -> Result<(), SandboxError> {
        self.inner().teardown(handle)
    }
}

fn saturate(count: usize) -> u32 {
    u32::try_from(count).unwrap_or(u32::MAX)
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
            capabilities: Some(report.capabilities),
        },
        Err(error) => wire::FactorySandboxStatus {
            kind,
            available: false,
            engine: None,
            version: None,
            rootless: None,
            vm_isolated: None,
            egress_enforced: matches!(kind, SandboxProviderKind::Microsandbox | SandboxProviderKind::Container | SandboxProviderKind::E2b),
            checks: vec![wire::FactorySandboxCheck { name: "preflight".into(), ok: false, detail: error.to_string() }],
            admission: None,
            capabilities: None,
        },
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
        egress_enforced: true,
        checks: vec![check(&unavailable.check)],
        admission: None,
        capabilities: None,
    }
}

#[cfg(test)]
#[path = "sandbox_service_tests.rs"]
mod tests;
