//! The Grok Build harness: finding the vendor's CLI, confirming it speaks
//! the Agent Client Protocol, and running a session through the shared ACP client.
//!
//! **Grok Build runs directly over ACP stdio without a Node sidecar.**
//! Unlike Claude (which requires the Node-based Claude Agent SDK sidecar),
//! Grok Build exposes a native ACP server via `grok agent --no-leader stdio`.
//! Everything after the handshake — turns, streaming, permissions, cancellation,
//! and replay — is [`crate::acp_session`] and [`crate::acp_events`] unchanged.
//!
//! **Strict 1:1 Subprocess Supervision (`--no-leader`).**
//! Bridge supervises the child process lifecycle, signal propagation, and worktree
//! containment. The `--no-leader` argument ensures Grok does not attach to an
//! unmanaged shared background daemon, avoiding worktree lock contention and
//! orphaned processes.
//!
//! **Vendor Authentication Boundary.**
//! Bridge never reads, stores, copies, or persists Grok credentials or cookies.
//! Where a key is configured (`XAI_API_KEY` or `GROK_API_KEY`), it is passed
//! strictly via the child process environment and is redacted from failure context,
//! logs, and events.

use crate::{
    acp_harness::{self, HarnessIdentity},
    acp_session::{AcpCapabilities, AcpError, AcpLaunch, AcpSession, AcpSessionState},
    adapters::{ResumeRequest, ShutdownReason, StartRequest, StartedAdapter, StartupPhase},
    agent::NormalizedEvent,
    binary,
    context_inventory::{AdapterContextInventory, ContextLifecyclePhase},
    delegation::WriteMode,
    model::{AdapterDescriptor, AuthState, ModelCatalogDiagnostics, ModelCatalogSource, ModelOption, UnavailableKind},
    BridgeError,
};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
    thread,
    time::Duration,
};

pub const HARNESS_ID: &str = "grok";
pub const HARNESS_LABEL: &str = "Grok Build";

/// The vendor's executable name.
const PUBLISHED_EXECUTABLE: &str = "grok";

/// The protocol launch arguments.
const ACP_SUBCOMMANDS: [&str; 3] = ["agent", "--no-leader", "stdio"];

/// Environment variables for xAI / Grok API keys.
const KEY_VARIABLES: [&str; 2] = ["XAI_API_KEY", "GROK_API_KEY"];

/// The vendor's sign-in command.
const SIGN_IN_COMMAND: &str = "grok login";

/// How long the probe waits for an ACP handshake.
const PROBE_TIMEOUT: Duration = Duration::from_secs(12);

/// Vendor identification markers.
const VENDOR_MARKERS: [&str; 2] = ["grok", "xai"];

const RESUME_UNAVAILABLE: &str =
    "Grok advertises history replay and not resumption, so Bridge restores its sessions from \
     a checkpoint rather than reconnecting";

/// Where the vendor's CLI was found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrokExecutable {
    pub path: PathBuf,
    pub version: String,
}

/// Why the harness is unavailable, stated with actionable remedies.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GrokUnavailable {
    NotInstalled,
    UnreadableVersion {
        path: PathBuf,
    },
    NotProtocol {
        version: String,
        output: Option<String>,
    },
    Unidentified {
        version: String,
        reported: Option<String>,
    },
    NeedsSignIn {
        version: String,
    },
    ProbeFailed {
        version: String,
        reason: String,
    },
}

impl GrokUnavailable {
    pub fn reason(&self) -> String {
        match self {
            Self::NotInstalled => {
                format!("Grok is not installed; install the {PUBLISHED_EXECUTABLE} CLI or check that it is on PATH")
            }
            Self::UnreadableVersion { path } => {
                format!("Could not read the version of Grok at {}", path.display())
            }
            Self::NotProtocol { version, output } => {
                let detail = output
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| format!(": {s}"))
                    .unwrap_or_default();
                format!(
                    "Grok {version} answered with non-protocol output instead of the agent protocol{detail}"
                )
            }
            Self::Unidentified { version, reported } => match reported {
                Some(name) => format!(
                    "The executable found as {PUBLISHED_EXECUTABLE} ({version}) identified itself as {name:?}, not as Grok"
                ),
                None => format!(
                    "The executable found as {PUBLISHED_EXECUTABLE} ({version}) has not identified itself as Grok"
                ),
            },
            Self::NeedsSignIn { version } => {
                format!("Grok {version} is installed but not signed in; run {SIGN_IN_COMMAND}")
            }
            Self::ProbeFailed { version, reason } => {
                format!("Grok {version} could not start an agent session: {reason}")
            }
        }
    }

    /// Signing in repairs a signed-out Grok; the rest cannot start.
    pub const fn kind(&self) -> UnavailableKind {
        match self {
            Self::NeedsSignIn { .. } => UnavailableKind::NotReady,
            Self::NotInstalled
            | Self::UnreadableVersion { .. }
            | Self::NotProtocol { .. }
            | Self::Unidentified { .. }
            | Self::ProbeFailed { .. } => UnavailableKind::CannotStart,
        }
    }

    pub const fn auth_state(&self) -> AuthState {
        match self {
            Self::NeedsSignIn { .. } => AuthState::SignedOut,
            _ => AuthState::Unknown,
        }
    }
}

/// What one completed probe established about a Grok build.
#[derive(Debug, Clone, PartialEq)]
pub struct GrokProfile {
    pub executable: PathBuf,
    pub version: String,
    pub agent_name: Option<String>,
    pub load_session: bool,
    pub resume_session: bool,
    pub additional_directories: bool,
    pub prompt_images: bool,
    pub auth_methods: Vec<String>,
    /// `initialize` proves protocol support, not an authenticated provider
    /// session. This becomes true only after a real `session/new` succeeds.
    pub session_opened: bool,
    pub modes: Vec<String>,
    pub current_mode: Option<String>,
    pub models: Vec<ModelOption>,
    pub default_model: Option<String>,
}

#[derive(Debug, Clone)]
struct CachedProbe {
    executable: PathBuf,
    version: String,
    outcome: Result<GrokProfile, GrokUnavailable>,
}

impl CachedProbe {
    fn describes(&self, executable: &GrokExecutable) -> bool {
        self.executable == executable.path && self.version == executable.version
    }
}

fn locate_with(
    managed: &dyn Fn() -> Option<PathBuf>,
    resolve: &dyn Fn(&str) -> Option<PathBuf>,
    version_at: &dyn Fn(&Path) -> Option<String>,
) -> Result<GrokExecutable, GrokUnavailable> {
    let path = managed()
        .or_else(|| resolve(PUBLISHED_EXECUTABLE))
        .ok_or(GrokUnavailable::NotInstalled)?;
    let version = version_at(&path)
        .map(|version| version.trim().to_owned())
        .filter(|version| !version.is_empty())
        .ok_or_else(|| GrokUnavailable::UnreadableVersion { path: path.clone() })?;
    Ok(GrokExecutable { path, version })
}

pub fn locate() -> Result<GrokExecutable, GrokUnavailable> {
    locate_with(
        &|| {
            std::env::var_os("BRIDGE_GROK_BIN")
                .map(PathBuf::from)
                .filter(|p| p.is_file() || p.exists())
                .or_else(|| crate::managed_runtime::managed_entrypoint(HARNESS_ID))
        },
        &binary::resolve,
        &binary::version_at,
    )
}

pub fn system_executable() -> Option<PathBuf> {
    std::env::var_os("BRIDGE_GROK_BIN")
        .map(PathBuf::from)
        .filter(|p| p.is_file() || p.exists())
        .or_else(|| binary::resolve(PUBLISHED_EXECUTABLE))
}

pub fn login_executable() -> Result<PathBuf, GrokUnavailable> {
    Ok(locate()?.path)
}

/// Every configured Grok credential, each paired with the variable it came
/// from. All of them are active: the child inherits the parent environment, so
/// a value set under either name reaches the agent and can surface in a
/// diagnostic. Redaction and injection therefore work over the whole set rather
/// than a single first-found key.
fn configured_keys() -> Vec<(&'static str, String)> {
    KEY_VARIABLES
        .iter()
        .filter_map(|name| {
            std::env::var(name)
                .ok()
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
                .map(|value| (*name, value))
        })
        .collect()
}

fn launch_for(
    executable: &Path,
    cwd: &Path,
    keys: &[(&'static str, String)],
    timeout: Duration,
) -> AcpLaunch {
    let mut launch = AcpLaunch::new(executable, cwd)
        .arg(ACP_SUBCOMMANDS[0])
        .arg(ACP_SUBCOMMANDS[1])
        .arg(ACP_SUBCOMMANDS[2])
        .handshake_timeout(timeout);
    for (name, value) in keys {
        launch = launch.env(*name, value);
    }
    launch
}

fn redact<K: AsRef<str>>(text: &str, keys: &[(K, String)]) -> String {
    let mut redacted = text.to_owned();
    for (_, value) in keys {
        if !value.is_empty() {
            redacted = redacted.replace(value.as_str(), "[redacted]");
        }
    }
    redacted
}

fn probe(executable: &GrokExecutable, timeout: Duration) -> Result<GrokProfile, GrokUnavailable> {
    let keys = configured_keys();
    let launch = launch_for(&executable.path, &std::env::temp_dir(), &keys, timeout)
        .ledger_kind("acp.discovery");
    let capabilities = match AcpSession::probe(launch) {
        Ok(capabilities) => capabilities,
        Err(error) => return Err(classify_probe_failure(&executable.version, &error, &keys)),
    };
    let profile = read_profile(executable, &capabilities, &AcpSessionState::default());
    let profile = profile?;
    if !identifies_as_grok(profile.agent_name.as_deref()) {
        return Err(GrokUnavailable::Unidentified {
            version: executable.version.clone(),
            reported: profile.agent_name,
        });
    }
    Ok(profile)
}

/// User-requested setup opens a temporary session to learn actual auth and models.
/// No prompt is sent. The shared ACP client bounds startup and reaps failures.
fn setup_profile(executable: &GrokExecutable) -> Result<GrokProfile, GrokUnavailable> {
    let profile = probe(executable, PROBE_TIMEOUT)?;
    let directory = tempfile::tempdir().map_err(|error| GrokUnavailable::ProbeFailed {
        version: executable.version.clone(),
        reason: error.to_string(),
    })?;
    let keys = configured_keys();
    let session = AcpSession::connect(
        launch_for(
            &executable.path,
            directory.path(),
            &keys,
            crate::acp_session::DEFAULT_HANDSHAKE_TIMEOUT,
        )
        .ledger_kind("acp.setup"),
    )
    .map_err(|error| classify_probe_failure(&executable.version, &error, &keys))?;
    let established = profile_after_session(&profile, &session);
    session.shutdown(ShutdownReason::Completed);
    Ok(established)
}

fn setup_and_record(
    cache: &Arc<RwLock<Option<CachedProbe>>>,
    gate: &Arc<Mutex<()>>,
    located: Result<GrokExecutable, GrokUnavailable>,
) -> Result<GrokProfile, GrokUnavailable> {
    let _in_flight = gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let (executable, version, outcome) = match located {
        Ok(executable) => {
            let outcome = setup_profile(&executable);
            (executable.path, executable.version, outcome)
        }
        Err(reason) => (PathBuf::new(), String::new(), Err(reason)),
    };
    // A failed setup must clear any previous sign-in/catalog proof.
    *cache.write().unwrap() = Some(CachedProbe {
        executable,
        version,
        outcome: outcome.clone(),
    });
    outcome
}

fn identifies_as_grok(agent_name: Option<&str>) -> bool {
    agent_name.is_some_and(|name| {
        let lower = name.to_ascii_lowercase();
        VENDOR_MARKERS.iter().any(|marker| lower.contains(marker))
    })
}

fn classify_probe_failure(
    version: &str,
    error: &AcpError,
    keys: &[(&'static str, String)],
) -> GrokUnavailable {
    match error {
        AcpError::Launch { reason } => GrokUnavailable::ProbeFailed {
            version: version.to_owned(),
            reason: redact(reason, keys),
        },
        AcpError::HandshakeTimeout { output, .. } | AcpError::HandshakeFailed { output, .. } => {
            GrokUnavailable::NotProtocol {
                version: version.to_owned(),
                output: output.as_deref().map(|output| redact(output, keys)),
            }
        }
        AcpError::AuthenticationRequired { .. } => GrokUnavailable::NeedsSignIn {
            version: version.to_owned(),
        },
        other => GrokUnavailable::ProbeFailed {
            version: version.to_owned(),
            reason: redact(&other.to_string(), keys),
        },
    }
}

/// Build a profile from an initialize-only discovery handshake.
///
/// ACP agents report model selectors and modes only after `session/new`; those
/// fields stay empty until [`profile_after_session`] refreshes the cache
/// following a requested setup or chat session.
fn read_profile(
    executable: &GrokExecutable,
    capabilities: &AcpCapabilities,
    state: &AcpSessionState,
) -> Result<GrokProfile, GrokUnavailable> {
    let models = acp_harness::model_options(&state.config_options);
    let default_model = acp_harness::default_model(&models);
    Ok(GrokProfile {
        executable: executable.path.clone(),
        version: executable.version.clone(),
        agent_name: capabilities.agent_name.clone(),
        load_session: capabilities.load_session,
        resume_session: capabilities.resume_session,
        additional_directories: capabilities.additional_directories,
        prompt_images: capabilities.prompt_images,
        auth_methods: capabilities
            .auth_methods
            .iter()
            .map(|method| method.id.clone())
            .collect(),
        session_opened: false,
        modes: state
            .modes
            .as_ref()
            .map(|modes| {
                modes
                    .available_modes
                    .iter()
                    .map(|mode| mode.id.0.to_string())
                    .collect()
            })
            .unwrap_or_default(),
        current_mode: state
            .modes
            .as_ref()
            .map(|modes| modes.current_mode_id.0.to_string()),
        models,
        default_model,
    })
}

/// Refresh the pieces an agent reports only after opening a real session.
/// Discovery remains `initialize`-only; a successful user launch fills the
/// picker cache for later starts without making background discovery expensive.
fn profile_after_session(profile: &GrokProfile, session: &AcpSession) -> GrokProfile {
    let mut refreshed = profile.clone();
    refreshed.session_opened = true;
    refreshed.modes = session
        .session_state()
        .modes
        .as_ref()
        .map(|modes| {
            modes
                .available_modes
                .iter()
                .map(|mode| mode.id.0.to_string())
                .collect()
        })
        .unwrap_or_default();
    refreshed.current_mode = session
        .session_state()
        .modes
        .as_ref()
        .map(|modes| modes.current_mode_id.0.to_string());
    refreshed.models = acp_harness::model_options(&session.session_state().config_options);
    refreshed.default_model = acp_harness::default_model(&refreshed.models);
    refreshed
}

pub fn advertised_auth_method(profile: &GrokProfile) -> Option<&str> {
    profile.auth_methods.first().map(String::as_str)
}

pub(crate) fn grok_context_inventory(
    lifecycle_phase: ContextLifecyclePhase,
) -> Result<Vec<AdapterContextInventory>, BridgeError> {
    crate::acp_harness::context_inventory(HARNESS_ID, "Grok", lifecycle_phase)
}

fn identity(extra_secrets: Vec<(String, String)>) -> HarnessIdentity {
    HarnessIdentity::new(
        HARNESS_ID,
        "Grok",
        Arc::new(move |text: &str| {
            let redacted = redact(text, &configured_keys());
            redact(&redacted, &extra_secrets)
        }),
    )
}

fn launch(
    profile: &GrokProfile,
    cwd: &str,
    model: Option<&str>,
    instructions: Option<&str>,
    account: Option<&crate::provider_accounts::AccountLaunch>,
    on_progress: Option<crate::adapters::StartupProgress<'_>>,
    mcp_server: Option<crate::mcp_apps::ServerLaunch>,
    sandbox: Option<&crate::worker_sandbox::ReadOnlySandbox>,
) -> Result<(StartedAdapter, GrokProfile), BridgeError> {
    let default_keys = if account.is_some() { Vec::new() } else { configured_keys() };
    let account_keys = crate::provider_accounts::account_env(account);
    if let Some(on_progress) = on_progress {
        on_progress(StartupPhase::Spawning);
    }
    let mut spawn = launch_for(
        &profile.executable,
        Path::new(cwd),
        &default_keys,
        crate::acp_session::DEFAULT_HANDSHAKE_TIMEOUT,
    );
    for (name, value) in &account_keys {
        spawn = spawn.env(name.as_str(), value);
    }
    if let Some(server) = mcp_server {
        for entry in server.acp_entries() {
            spawn = spawn.mcp_server(entry);
        }
    }
    if let Some(sandbox) = sandbox {
        spawn = spawn.read_only(sandbox)?;
    }
    let redact_keys: Vec<(String, String)> = default_keys
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value))
        .chain(account_keys.into_iter().filter(|(_, value)| !value.is_empty()))
        .collect();
    let session = AcpSession::connect(spawn)
        .map_err(|error| launch_error(&error, &redact_keys))?;
    let established_profile = profile_after_session(profile, &session);
    let started = acp_harness::run_session(
        identity(redact_keys),
        session,
        acp_harness::Selection { model, effort: None },
        instructions,
        on_progress,
    )?;
    Ok((started, established_profile))
}

fn launch_error<K: AsRef<str>>(error: &AcpError, keys: &[(K, String)]) -> BridgeError {
    match error {
        AcpError::AuthenticationRequired { .. } => {
            BridgeError::Invalid(format!("Grok is not signed in; run {SIGN_IN_COMMAND}"))
        }
        other => BridgeError::Invalid(redact(&other.to_string(), keys)),
    }
}

pub struct GrokAdapter {
    probe: Arc<RwLock<Option<CachedProbe>>>,
    probing: Arc<Mutex<()>>,
    notify: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl GrokAdapter {
    pub fn new(on_discovered: Option<Arc<dyn Fn() + Send + Sync>>) -> Self {
        let adapter = Self {
            probe: Arc::new(RwLock::new(None)),
            probing: Arc::new(Mutex::new(())),
            notify: on_discovered,
        };
        let probe = adapter.probe.clone();
        let probing = adapter.probing.clone();
        let notify = adapter.notify.clone();
        let _ = thread::Builder::new()
            .name("grok-discover".into())
            .spawn(move || {
                drop(store_probe(&probe, &probing));
                if let Some(notify) = notify {
                    notify();
                }
            });
        adapter
    }

    fn profile(&self) -> Result<GrokProfile, GrokUnavailable> {
        // Resolve the binary first, then accept a cached outcome only when it
        // still describes that exact `(path, version)`. Short-circuiting on a
        // cached success before locating would pin `start()` to a stale
        // executable after `BRIDGE_GROK_BIN` changes or the binary is upgraded.
        // Locating is the cheap `--version` read; the expensive ACP handshake
        // is what the `(path, version)` cache spares us here.
        let executable = locate()?;
        self.profile_for(&executable)
    }

    /// Cache decision for an already-located executable: reuse the cached
    /// outcome only when it still describes this exact `(path, version)`,
    /// otherwise re-probe. Split out so cache invalidation is testable without
    /// depending on what `locate()` finds in the ambient environment.
    fn profile_for(&self, executable: &GrokExecutable) -> Result<GrokProfile, GrokUnavailable> {
        if let Some(cached) = self.probe.read().unwrap().as_ref() {
            if cached.describes(executable) {
                return cached.outcome.clone();
            }
        }
        store_probe(&self.probe, &self.probing)
    }
}

#[cfg(test)]
impl GrokAdapter {
    fn with_probe(outcome: Result<GrokProfile, GrokUnavailable>) -> Self {
        let executable = outcome
            .as_ref()
            .map(|profile| profile.executable.clone())
            .unwrap_or_default();
        let version = outcome
            .as_ref()
            .map(|profile| profile.version.clone())
            .unwrap_or_default();
        Self {
            probe: Arc::new(RwLock::new(Some(CachedProbe {
                executable,
                version,
                outcome,
            }))),
            probing: Arc::new(Mutex::new(())),
            notify: None,
        }
    }
}

fn store_probe(
    cache: &Arc<RwLock<Option<CachedProbe>>>,
    gate: &Arc<Mutex<()>>,
) -> Result<GrokProfile, GrokUnavailable> {
    let _in_flight = gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let located = locate();
    if let Ok(executable) = located.as_ref() {
        if let Some(cached) = cache.read().unwrap().as_ref() {
            if cached.describes(executable) {
                return cached.outcome.clone();
            }
        }
    }
    probe_and_record(cache, located)
}

fn refresh_probe(
    cache: &Arc<RwLock<Option<CachedProbe>>>,
    gate: &Arc<Mutex<()>>,
) -> Result<GrokProfile, GrokUnavailable> {
    let _in_flight = gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    probe_and_record(cache, locate())
}

fn probe_and_record(
    cache: &Arc<RwLock<Option<CachedProbe>>>,
    located: Result<GrokExecutable, GrokUnavailable>,
) -> Result<GrokProfile, GrokUnavailable> {
    let (executable, version, outcome) = match located {
        Ok(executable) => {
            let mut outcome = probe(&executable, PROBE_TIMEOUT);
            // Initialize-only discovery cannot rediscover session facts. Retain
            // them only after a successful probe of the same path and version.
            // Changed builds and failed probes replace the old proof entirely.
            {
                let previous = cache.read().unwrap();
                if let (Ok(fresh), Some(cached)) = (&mut outcome, previous.as_ref()) {
                    if cached.describes(&executable) {
                        if let Ok(established) = &cached.outcome {
                            if established.session_opened {
                                fresh.session_opened = true;
                                fresh.models = established.models.clone();
                                fresh.default_model = established.default_model.clone();
                                fresh.modes = established.modes.clone();
                                fresh.current_mode = established.current_mode.clone();
                            }
                        }
                    }
                }
            }
            (executable.path.clone(), executable.version.clone(), outcome)
        }
        Err(reason) => (PathBuf::new(), String::new(), Err(reason)),
    };
    *cache.write().unwrap() = Some(CachedProbe {
        executable,
        version,
        outcome: outcome.clone(),
    });
    outcome
}

impl crate::adapters::HarnessAdapter for GrokAdapter {
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }

    fn id(&self) -> String {
        HARNESS_ID.into()
    }

    fn prepare_setup(&self) -> Result<(), BridgeError> {
        let result = setup_and_record(&self.probe, &self.probing, locate());
        if let Some(notify) = &self.notify {
            notify();
        }
        result
            .map(|_| ())
            .map_err(|reason| BridgeError::Invalid(reason.reason()))
    }

    fn refresh_availability(&self) {
        let probe = self.probe.clone();
        let probing = self.probing.clone();
        let notify = self.notify.clone();
        let _ = thread::Builder::new()
            .name("grok-refresh".into())
            .spawn(move || {
                drop(refresh_probe(&probe, &probing));
                if let Some(notify) = notify {
                    notify();
                }
            });
    }

    fn descriptor(&self) -> AdapterDescriptor {
        let cached = self.probe.read().unwrap().clone();
        let outcome = cached.as_ref().map(|cached| &cached.outcome);
        let profile = outcome.and_then(|outcome| outcome.as_ref().ok());
        let unavailable = outcome.and_then(|outcome| outcome.as_ref().err());
        // The kind comes from the same match as the sentence.
        let blocked = profile.is_none().then(|| match unavailable {
            Some(reason) => (reason.kind(), reason.reason()),
            None if binary::resolve(PUBLISHED_EXECUTABLE).is_none() => {
                (UnavailableKind::CannotStart, GrokUnavailable::NotInstalled.reason())
            }
            None => (UnavailableKind::NotReady, "Grok has not finished starting".into()),
        });
        AdapterDescriptor {
            id: HARNESS_ID.into(),
            label: HARNESS_LABEL.into(),
            available: profile.is_some(),
            // `initialize` proves the binary speaks ACP but deliberately does
            // not authenticate. A successful setup or chat session proves login.
            auth_state: match (profile, unavailable) {
                (Some(profile), _) if profile.session_opened => AuthState::SignedIn,
                (Some(_), _) => AuthState::Unknown,
                (None, Some(reason)) => reason.auth_state(),
                (None, None) => AuthState::Unknown,
            },
            version: cached
                .as_ref()
                .filter(|cached| !cached.version.is_empty())
                .map(|cached| cached.version.clone()),
            capabilities: crate::builtin_compatibility::acp_descriptor_capabilities(),
            sandbox_modes: crate::builtin_compatibility::CURSOR_SANDBOXES.to_vec(),
            unavailable_kind: blocked.as_ref().map(|(kind, _)| *kind),
            unavailable_reason: blocked.map(|(_, reason)| reason),
            models: profile
                .map(|profile| profile.models.clone())
                .unwrap_or_default(),
            default_model: profile.and_then(|profile| profile.default_model.clone()),
            model_catalog: ModelCatalogDiagnostics {
                source: ModelCatalogSource::RuntimeApi,
                fetched_at: None,
                expires_at: None,
                stale: false,
                last_error: unavailable.map(|reason| reason.reason()),
            },
        }
    }

    fn start(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        if request.read_only_sandbox.is_some()
            || matches!(request.write_mode, Some(WriteMode::ReadOnly))
        {
            return Err(BridgeError::Invalid(
                "Grok read-only workers are unsupported because its CLI is spawned by the agent \
                 protocol client rather than inside the offline sandbox; refusing to start without \
                 isolation"
                    .into(),
            ));
        }
        if request.briefing.is_some() {
            return Err(BridgeError::Invalid(
                "Grok cannot run a briefing: it has no certified permission representation, so \
                 an empty tool scope cannot be enforced on it"
                    .into(),
            ));
        }
        let profile = self
            .profile()
            .map_err(|reason| BridgeError::Invalid(reason.reason()))?;
        let (started, established_profile) = launch(
            &profile,
            request.cwd,
            request.model,
            request.instructions,
            request.account,
            request.on_progress,
            crate::mcp_apps::attaches_to(
                request.interactive,
                request.write_mode,
                request.read_only_sandbox,
                request.briefing,
            )
            .then(|| crate::mcp_apps::ServerLaunch::for_session(request.session_id))
            .flatten(),
            None,
        )?;
        if request.account.is_none() {
            *self.probe.write().unwrap() = Some(CachedProbe {
                executable: established_profile.executable.clone(),
                version: established_profile.version.clone(),
                outcome: Ok(established_profile),
            });
            if let Some(notify) = &self.notify {
                notify();
            }
        }
        Ok(started)
    }

    /// A hidden PR reviewer: the one read-only start Grok accepts, because
    /// the agent runs inside the offline sandbox the reviewer hands it
    /// ([`crate::acp_harness::reviewer_sandbox`]) and gets no Bridge tools.
    fn start_reviewer(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        let sandbox = crate::acp_harness::reviewer_sandbox("Grok", &request)?;
        let profile = self
            .profile()
            .map_err(|reason| BridgeError::Invalid(reason.reason()))?;
        let (started, _) = launch(
            &profile,
            request.cwd,
            request.model,
            request.instructions,
            request.account,
            request.on_progress,
            None,
            Some(sandbox),
        )?;
        Ok(started)
    }

    /// Unreachable while [`Self::supports_native_resume`] is false — the
    /// registry refuses the call before it reaches here — and stated rather
    /// than left to a panic so the reason a Grok session returns through a
    /// checkpoint is legible where a reader looks for it.
    fn resume(&self, _request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        Err(BridgeError::Invalid(RESUME_UNAVAILABLE.into()))
    }

    /// Grok is restored from a checkpoint, not reconnected natively, for the
    /// same two independent reasons the Cursor adapter documents.
    ///
    /// The `resume_session` flag recorded on the negotiated profile is the
    /// agent's advertisement, not a green light Bridge can act on: the shared
    /// ACP client scopes every turn to the session its handshake opened, so it
    /// has no reconnect-and-rebind path a `resume()` could drive today, and
    /// `session/load` is history replay rather than resumption. Wiring true
    /// native `session/resume` — the throwaway-`session/new`-then-rebind dance
    /// the shared layer would need — is a follow-up that must be validated
    /// against a live Grok build advertising the capability, not asserted from
    /// an offline handshake. Until then Bridge hands the session over at a
    /// checkpoint, which is what it can actually do, and this returns false so
    /// the registry never offers a resume Bridge cannot perform.
    fn supports_native_resume(&self) -> bool {
        false
    }

    fn normalize(&self, value: &Value) -> Vec<NormalizedEvent> {
        acp_harness::decode_event(value).into_iter().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp_harness::{decode_event, option_for_decision, OfferedOption};
    use crate::model::{CapabilityTier, ModelLifecycle};
    use crate::adapters::HarnessAdapter;

    #[allow(dead_code)]
    struct FakeGrokCli {
        mode: &'static str,
        version: &'static str,
        agent_name: &'static str,
    }

    #[allow(dead_code)]
    impl FakeGrokCli {
        const fn speaking_protocol() -> Self {
            Self {
                mode: "protocol",
                version: "1.0.4-e2b819f",
                agent_name: "Grok Build",
            }
        }

        const fn mode(mut self, mode: &'static str) -> Self {
            self.mode = mode;
            self
        }

        const fn version(mut self, version: &'static str) -> Self {
            self.version = version;
            self
        }

        const fn agent_name(mut self, agent_name: &'static str) -> Self {
            self.agent_name = agent_name;
            self
        }

        fn install(&self, directory: &Path, name: &str) -> PathBuf {
            let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../testing/fixtures/grok-fake-cli.sh");
            let path = directory.join(name);
            crate::test_exec::write_executable(
                &path,
                format!(
                    "#!/bin/sh\n\
                     BRIDGE_GROK_FAKE_MODE='{}' \\\n\
                     BRIDGE_GROK_FAKE_VERSION='{}' \\\n\
                     BRIDGE_GROK_FAKE_AGENT_NAME='{}' \\\n\
                     BRIDGE_GROK_FAKE_TRACE='{}' exec /bin/sh '{}' \"$@\"\n",
                    self.mode,
                    self.version,
                    self.agent_name,
                    path.with_extension("requests").display(),
                    fixture.display()
                ),
            )
            .expect("the fake CLI is written");
            path
        }
    }

    #[test]
    fn setup_check_learns_session_facts_without_a_prompt_and_refresh_preserves_them() {
        let directory = tempfile::tempdir().unwrap();
        let path = FakeGrokCli::speaking_protocol().install(directory.path(), "grok");
        let executable = GrokExecutable {
            path: path.clone(),
            version: "1.0.4-e2b819f".into(),
        };
        let adapter = GrokAdapter::with_probe(probe(&executable, PROBE_TIMEOUT));
        assert_eq!(adapter.descriptor().auth_state, AuthState::Unknown);
        assert!(adapter.descriptor().models.is_empty());

        setup_and_record(&adapter.probe, &adapter.probing, Ok(executable.clone())).unwrap();
        let established = adapter.descriptor();
        assert_eq!(established.auth_state, AuthState::SignedIn);
        assert!(!established.models.is_empty());
        assert!(established.default_model.is_some());
        let trace_path = path.with_extension("requests");
        let trace = std::fs::read_to_string(&trace_path).unwrap();
        assert_eq!(trace.matches("\"method\":\"session/new\"").count(), 1);
        assert!(!trace.contains("session/prompt"));

        probe_and_record(&adapter.probe, Ok(executable)).unwrap();
        let refreshed = adapter.descriptor();
        assert_eq!(refreshed.auth_state, AuthState::SignedIn);
        assert_eq!(refreshed.models, established.models);
        assert_eq!(refreshed.default_model, established.default_model);
        let trace = std::fs::read_to_string(trace_path).unwrap();
        assert_eq!(
            trace.matches("\"method\":\"session/new\"").count(),
            1,
            "ordinary discovery never opens another session"
        );
        assert!(!trace.contains("session/prompt"));
    }

    #[test]
    fn setup_proof_is_cleared_when_the_build_changes_or_discovery_fails() {
        let directory = tempfile::tempdir().unwrap();
        let path = FakeGrokCli::speaking_protocol().install(directory.path(), "grok");
        let executable = GrokExecutable {
            path: path.clone(),
            version: "1.0.4-e2b819f".into(),
        };
        let adapter = GrokAdapter::with_probe(probe(&executable, PROBE_TIMEOUT));
        setup_and_record(&adapter.probe, &adapter.probing, Ok(executable.clone())).unwrap();
        let changed = GrokExecutable {
            version: "1.0.5-newbuild".into(),
            ..executable.clone()
        };
        probe_and_record(&adapter.probe, Ok(changed)).unwrap();
        assert_eq!(adapter.descriptor().auth_state, AuthState::Unknown);
        assert!(adapter.descriptor().models.is_empty());

        setup_and_record(&adapter.probe, &adapter.probing, Ok(executable)).unwrap();
        assert_eq!(adapter.descriptor().auth_state, AuthState::SignedIn);
        assert!(probe_and_record(&adapter.probe, Err(GrokUnavailable::NotInstalled)).is_err());
        assert!(!adapter.descriptor().available);
        assert!(adapter.descriptor().models.is_empty());
        assert_ne!(adapter.descriptor().auth_state, AuthState::SignedIn);
    }

    #[test]
    fn setup_sign_in_failure_replaces_old_proof_but_retains_installation_version() {
        let directory = tempfile::tempdir().unwrap();
        let path = FakeGrokCli::speaking_protocol().install(directory.path(), "grok");
        let executable = GrokExecutable {
            path: path.clone(),
            version: "1.0.4-e2b819f".into(),
        };
        let adapter = GrokAdapter::with_probe(probe(&executable, PROBE_TIMEOUT));
        setup_and_record(&adapter.probe, &adapter.probing, Ok(executable.clone())).unwrap();
        FakeGrokCli::speaking_protocol()
            .mode("needs_login")
            .install(directory.path(), "grok");
        assert!(matches!(
            setup_and_record(&adapter.probe, &adapter.probing, Ok(executable.clone())),
            Err(GrokUnavailable::NeedsSignIn { .. })
        ));
        let descriptor = adapter.descriptor();
        assert_eq!(descriptor.auth_state, AuthState::SignedOut);
        assert!(!descriptor.available);
        assert!(descriptor.models.is_empty());
        assert_eq!(descriptor.version, Some(executable.version));
    }

    #[test]
    fn fake_cli_start_and_turn_stream() {
        let temp_dir = tempfile::tempdir().unwrap();
        let exec_path = FakeGrokCli::speaking_protocol().install(temp_dir.path(), "grok");

        let executable = GrokExecutable {
            path: exec_path.clone(),
            version: "1.0.4-e2b819f".into(),
        };
        let profile = probe(&executable, Duration::from_secs(5)).unwrap();
        let adapter = GrokAdapter::with_probe(Ok(profile));

        // start() re-locates the binary to validate the cache is still current;
        // point discovery at the fake CLI so its `(path, version)` matches the
        // seeded probe and the cached profile is reused rather than re-probed.
        std::env::set_var("BRIDGE_GROK_BIN", &exec_path);

        let worktree = tempfile::tempdir().unwrap();
        let started = adapter.start(StartRequest {
            session_id: None,
            cwd: worktree.path().to_str().unwrap(),
            model: Some("grok-code"),
            effort: None,
            speed: None,
            instructions: Some("You are a helpful assistant"),
            write_mode: None,
            read_only_sandbox: None,
            briefing: None,
            interactive: false,
            account: None,
            on_progress: None,
        });
        std::env::remove_var("BRIDGE_GROK_BIN");
        let mut started = started.unwrap();

        started.runtime.send_turn("Hello Grok").unwrap();

        let mut lines = Vec::new();
        let mut line = String::new();
        while started.reader.read_line(&mut line).unwrap() > 0 {
            let val: Value = serde_json::from_str(line.trim()).unwrap();
            let event = decode_event(&val).unwrap();
            lines.push(event.kind);
            if lines.contains(&"turn.started".to_string()) && lines.len() >= 2 {
                break;
            }
            line.clear();
        }

        assert!(lines.contains(&"turn.started".to_string()));
        started.runtime.stop(ShutdownReason::Completed);
    }

    #[test]
    fn locate_finds_grok_on_path() {
        let managed = || None;
        let resolve = |name: &str| {
            if name == "grok" {
                Some(PathBuf::from("/usr/local/bin/grok"))
            } else {
                None
            }
        };
        let version_at = |_path: &Path| Some("1.0.4".into());

        let executable = locate_with(&managed, &resolve, &version_at).unwrap();
        assert_eq!(executable.path, PathBuf::from("/usr/local/bin/grok"));
        assert_eq!(executable.version, "1.0.4");
    }

    #[test]
    fn locate_reports_not_installed_when_missing() {
        let managed = || None;
        let resolve = |_name: &str| None;
        let version_at = |_path: &Path| None;

        let err = locate_with(&managed, &resolve, &version_at).unwrap_err();
        assert_eq!(err, GrokUnavailable::NotInstalled);
    }

    #[test]
    fn locate_reports_unreadable_version() {
        let managed = || None;
        let resolve = |name: &str| {
            if name == "grok" {
                Some(PathBuf::from("/bin/grok"))
            } else {
                None
            }
        };
        let version_at = |_path: &Path| None;

        let err = locate_with(&managed, &resolve, &version_at).unwrap_err();
        assert_eq!(
            err,
            GrokUnavailable::UnreadableVersion {
                path: PathBuf::from("/bin/grok")
            }
        );
    }

    #[test]
    fn launch_for_constructs_no_leader_args_and_env() {
        let exec = Path::new("/bin/grok");
        let cwd = Path::new("/tmp/worktree");
        let keys = vec![("XAI_API_KEY", "xai-secret-key-123".to_string())];
        let launch = launch_for(exec, cwd, &keys, Duration::from_secs(5));

        assert_eq!(launch.executable, PathBuf::from("/bin/grok"));
        assert_eq!(launch.cwd, PathBuf::from("/tmp/worktree"));
        assert_eq!(launch.args, vec!["agent", "--no-leader", "stdio"]);
        assert_eq!(
            launch.env.get("XAI_API_KEY"),
            Some(&"xai-secret-key-123".to_string())
        );
    }

    #[test]
    fn launch_for_injects_every_configured_key_under_its_own_name() {
        let exec = Path::new("/bin/grok");
        let cwd = Path::new("/tmp/worktree");
        let keys = vec![
            ("XAI_API_KEY", "xai-value".to_string()),
            ("GROK_API_KEY", "grok-value".to_string()),
        ];
        let launch = launch_for(exec, cwd, &keys, Duration::from_secs(5));

        assert_eq!(
            launch.env.get("XAI_API_KEY"),
            Some(&"xai-value".to_string())
        );
        assert_eq!(
            launch.env.get("GROK_API_KEY"),
            Some(&"grok-value".to_string())
        );
    }

    #[test]
    fn redact_sanitizes_configured_keys() {
        let one = vec![("XAI_API_KEY", "xai-secret-12345".to_string())];
        assert_eq!(
            redact("Error with token xai-secret-12345 in output", &one),
            "Error with token [redacted] in output"
        );
        assert_eq!(redact("Normal error message", &one), "Normal error message");
        assert_eq!(redact::<&str>("Normal error message", &[]), "Normal error message");
    }

    #[test]
    fn redact_sanitizes_every_active_key_when_both_are_set() {
        // Both variables set to distinct values: a diagnostic can carry either,
        // so redaction must strip both, not just the first-found key.
        let keys = vec![
            ("XAI_API_KEY", "xai-secret-aaa".to_string()),
            ("GROK_API_KEY", "grok-secret-bbb".to_string()),
        ];
        assert_eq!(
            redact("leaked xai-secret-aaa and grok-secret-bbb here", &keys),
            "leaked [redacted] and [redacted] here"
        );
    }

    #[test]
    fn cached_probe_describes_exact_binary() {
        let probe = CachedProbe {
            executable: PathBuf::from("/bin/grok"),
            version: "1.0.0".into(),
            outcome: Err(GrokUnavailable::NotInstalled),
        };

        let match_exec = GrokExecutable {
            path: PathBuf::from("/bin/grok"),
            version: "1.0.0".into(),
        };
        let diff_version = GrokExecutable {
            path: PathBuf::from("/bin/grok"),
            version: "1.0.1".into(),
        };
        let diff_path = GrokExecutable {
            path: PathBuf::from("/usr/bin/grok"),
            version: "1.0.0".into(),
        };

        assert!(probe.describes(&match_exec));
        assert!(!probe.describes(&diff_version));
        assert!(!probe.describes(&diff_path));
    }

    #[test]
    fn profile_reuses_cache_only_for_the_same_binary() {
        let cached_profile = GrokProfile {
            executable: PathBuf::from("/synthetic/grok"),
            version: "1.0.0-cached".into(),
            agent_name: Some("grok".into()),
            load_session: true,
            resume_session: false,
            additional_directories: false,
            prompt_images: false,
            auth_methods: Vec::new(),
            session_opened: false,
            modes: Vec::new(),
            current_mode: None,
            models: Vec::new(),
            default_model: None,
        };
        let adapter = GrokAdapter::with_probe(Ok(cached_profile));

        // Same (path, version): the cached success is reused verbatim.
        let same = GrokExecutable {
            path: PathBuf::from("/synthetic/grok"),
            version: "1.0.0-cached".into(),
        };
        assert_eq!(adapter.profile_for(&same).unwrap().version, "1.0.0-cached");

        // Binary upgraded in place (version changed): the stale cached profile
        // must not be returned. Re-probing the synthetic path cannot reproduce
        // the cached version, so any outcome here is an error or a freshly read
        // profile — never the stale success the old short-circuit returned.
        let upgraded = GrokExecutable {
            path: PathBuf::from("/synthetic/grok"),
            version: "1.0.1-upgraded".into(),
        };
        assert!(
            adapter
                .profile_for(&upgraded)
                .map(|profile| profile.version)
                != Ok("1.0.0-cached".to_string()),
            "cache invalidation must not return the stale profile"
        );
    }

    #[test]
    fn option_for_decision_maps_standard_choices() {
        let options = vec![
            OfferedOption {
                id: "allow-once-id".into(),
                kind: "allow_once".into(),
            },
            OfferedOption {
                id: "allow-always-id".into(),
                kind: "allow_always".into(),
            },
            OfferedOption {
                id: "reject-once-id".into(),
                kind: "reject_once".into(),
            },
        ];

        assert_eq!(
            option_for_decision("accept", &options),
            Some("allow-once-id")
        );
        assert_eq!(
            option_for_decision("acceptForSession", &options),
            Some("allow-always-id")
        );
        assert_eq!(
            option_for_decision("decline", &options),
            Some("reject-once-id")
        );
        assert_eq!(
            option_for_decision("cancel", &options),
            Some("reject-once-id")
        );
        assert_eq!(option_for_decision("unknown", &options), None);
    }

    #[test]
    fn grok_context_inventory_covers_all_phases() {
        let start_inv = grok_context_inventory(ContextLifecyclePhase::Start).unwrap();
        assert_eq!(start_inv.len(), 2);

        let turn_inv = grok_context_inventory(ContextLifecyclePhase::PerTurn).unwrap();
        assert_eq!(turn_inv.len(), 1);
    }

    #[test]
    fn fake_cli_probe_is_initialize_only() {
        let directory = tempfile::tempdir().unwrap();
        let fixture = FakeGrokCli::speaking_protocol().install(directory.path(), "grok");
        let executable = GrokExecutable {
            path: fixture,
            version: "1.0.4-e2b819f".into(),
        };

        let profile = probe(&executable, Duration::from_secs(5)).unwrap();
        assert_eq!(profile.version, "1.0.4-e2b819f");
        assert!(profile.load_session);
        assert!(!profile.session_opened);
        assert!(profile.models.is_empty());
        assert!(profile.modes.is_empty());
    }

    #[test]
    fn fake_cli_probe_fails_on_terminal_mode() {
        let directory = tempfile::tempdir().unwrap();
        let fixture = FakeGrokCli::speaking_protocol()
            .mode("terminal")
            .version("1.0.4")
            .install(directory.path(), "grok");
        let executable = GrokExecutable {
            path: fixture,
            version: "1.0.4".into(),
        };

        let err = probe(&executable, Duration::from_secs(3)).unwrap_err();
        assert!(matches!(err, GrokUnavailable::NotProtocol { .. }));
    }

    #[test]
    fn fake_cli_probe_does_not_open_a_session_to_check_login() {
        let directory = tempfile::tempdir().unwrap();
        let fixture = FakeGrokCli::speaking_protocol()
            .mode("needs_login")
            .version("1.0.4")
            .install(directory.path(), "grok");
        let executable = GrokExecutable {
            path: fixture,
            version: "1.0.4".into(),
        };

        let profile = probe(&executable, Duration::from_secs(3)).unwrap();
        assert!(!profile.session_opened);
    }

    #[test]
    fn classify_probe_failure_modes() {
        let err = classify_probe_failure(
            "1.0.0",
            &AcpError::AuthenticationRequired {
                reason: "auth required".into(),
            },
            &[],
        );
        assert_eq!(
            err,
            GrokUnavailable::NeedsSignIn {
                version: "1.0.0".into()
            }
        );

        let err2 = classify_probe_failure(
            "1.0.0",
            &AcpError::HandshakeFailed {
                reason: "failed".into(),
                output: Some("ANSI terminal noise".into()),
            },
            &[],
        );
        assert_eq!(
            err2,
            GrokUnavailable::NotProtocol {
                version: "1.0.0".into(),
                output: Some("ANSI terminal noise".into()),
            }
        );
    }

    #[test]
    fn adapter_descriptor_matches_contract() {
        let adapter = GrokAdapter::with_probe(Ok(GrokProfile {
            executable: PathBuf::from("/bin/grok"),
            version: "1.0.4".into(),
            agent_name: Some("Grok Build".into()),
            load_session: true,
            resume_session: false,
            additional_directories: false,
            prompt_images: true,
            auth_methods: vec!["grok_login".into()],
            session_opened: true,
            modes: vec!["agent".into(), "plan".into()],
            current_mode: Some("agent".into()),
            models: vec![ModelOption {
                id: "grok-code".into(),
                label: "Grok Code".into(),
                tier: CapabilityTier::Standard,
                available: true,
                compatible: true,
                lifecycle: ModelLifecycle::Stable,
                source: ModelCatalogSource::RuntimeApi,
                supported_effort_levels: Vec::new(),
                speed_tiers: Vec::new(),
                default_for_tier: true,
            }],
            default_model: Some("grok-code".into()),
        }));

        let desc = adapter.descriptor();
        assert_eq!(desc.id, "grok");
        assert_eq!(desc.label, "Grok Build");
        assert!(desc.available);
        assert_eq!(desc.auth_state, AuthState::SignedIn);
        assert_eq!(desc.version.as_deref(), Some("1.0.4"));
        assert_eq!(desc.default_model.as_deref(), Some("grok-code"));
    }

    #[test]
    fn grok_adapter_descriptor_reports_when_uninstalled() {
        let adapter = GrokAdapter::with_probe(Err(GrokUnavailable::NotInstalled));
        let desc = adapter.descriptor();
        assert_eq!(desc.id, "grok");
        assert_eq!(desc.label, "Grok Build");
        assert!(!desc.available);
        assert_eq!(desc.auth_state, AuthState::Unknown);
        assert!(desc.unavailable_reason.is_some());
        assert_eq!(desc.unavailable_kind, Some(UnavailableKind::CannotStart));
    }

    #[test]
    fn a_reviewer_start_needs_the_offline_sandbox_and_a_worker_still_cannot_have_one() {
        let adapter = GrokAdapter::with_probe(Err(GrokUnavailable::NotInstalled));
        let workspace = tempfile::tempdir().unwrap();
        let cwd = workspace.path().to_str().unwrap().to_owned();
        let sandbox = crate::worker_sandbox::ReadOnlySandbox::offline(workspace.path()).unwrap();
        let request = |read_only_sandbox| StartRequest {
            session_id: None,
            cwd: &cwd,
            model: None,
            effort: None,
            speed: None,
            instructions: None,
            write_mode: Some(WriteMode::ReadOnly),
            read_only_sandbox,
            briefing: None,
            interactive: false,
            account: None,
            on_progress: None,
        };
        let error = adapter.start_reviewer(request(None)).err().unwrap().to_string();
        assert!(error.contains("offline read-only sandbox"), "{error}");
        let error = adapter.start(request(Some(&sandbox))).err().unwrap().to_string();
        assert!(error.contains("refusing to start without isolation"), "{error}");
        // With a sandbox the reviewer gets as far as the missing binary.
        let error = adapter.start_reviewer(request(Some(&sandbox))).err().unwrap().to_string();
        let expected = if crate::worker_sandbox::ACP_READ_ONLY_SUPPORTED { GrokUnavailable::NotInstalled.reason() } else { "cannot review on this platform".into() };
        assert!(error.contains(&expected), "{error}");
        sandbox.cleanup();
    }
}
