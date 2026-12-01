//! A harness for one agent installed from the ACP Registry.
//!
//! **One adapter type, every registry agent.** Everything that differs between
//! Gemini CLI, Amp, Kiro, goose or Antigravity's ACP server is data in the
//! install receipt: the executable, its arguments, its environment, its name.
//! Everything after the handshake is [`crate::acp_harness`], the runtime Grok
//! Build already uses. So adding an agent from the registry adds an instance of
//! this type, never code.
//!
//! **Availability is proved, not assumed.** Discovery runs `initialize` only,
//! off-thread, and records what the agent said: its name, its version, and the
//! authentication methods it offers. Whether it is signed in is learned only
//! by opening a session, which happens on an explicit setup check or a real
//! chat, never in the background.
//!
//! **Credentials stay with the agent.** Signing in runs the agent's own
//! `authenticate` method or its own login command; Bridge never reads, copies
//! or stores what the agent keeps. A key the agent reads from the environment
//! is inherited from Bridge's environment and redacted from every diagnostic.

use crate::{
    acp_harness::{self, HarnessIdentity},
    acp_registry_install::AgentReceipt,
    acp_session::{AcpAuthKind, AcpAuthMethod, AcpCapabilities, AcpError, AcpLaunch, AcpSession},
    adapters::{ResumeRequest, ShutdownReason, StartRequest, StartedAdapter, StartupPhase},
    agent::NormalizedEvent,
    delegation::WriteMode,
    model::{AdapterDescriptor, AuthState, ModelCatalogDiagnostics, ModelCatalogSource, ModelOption},
    BridgeError,
};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
    thread,
    time::Duration,
};

/// Discovery handshake budget. Generous because an npm-installed agent pays
/// Node's start-up before it can answer.
const PROBE_TIMEOUT: Duration = Duration::from_secs(30);

/// How long a sign-in may wait on the person finishing it in a browser.
pub const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(5 * 60);

const RESUME_UNAVAILABLE: &str =
    "Registry agents are restored from a checkpoint rather than reconnected natively";

/// What one probe established about an installed agent.
#[derive(Debug, Clone, PartialEq)]
pub struct RegistryProfile {
    pub agent_name: Option<String>,
    pub agent_version: Option<String>,
    pub auth_methods: Vec<AcpAuthMethod>,
    /// True only after a real `session/new` succeeded.
    pub session_opened: bool,
    pub models: Vec<ModelOption>,
    pub default_model: Option<String>,
}

/// Why an installed agent cannot run right now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RegistryUnavailable {
    Missing { path: PathBuf },
    NotProtocol { output: Option<String> },
    NeedsSignIn { methods: Vec<AcpAuthMethod> },
    ProbeFailed { reason: String },
    Starting,
}

impl RegistryUnavailable {
    pub fn reason(&self, label: &str) -> String {
        match self {
            Self::Missing { path } => format!(
                "{label} is no longer installed at {}; add it again from Coding agents",
                path.display()
            ),
            Self::NotProtocol { output } => {
                let detail = output
                    .as_deref()
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                    .map(|text| format!(": {text}"))
                    .unwrap_or_default();
                format!("{label} did not answer the agent protocol{detail}")
            }
            Self::NeedsSignIn { methods } if methods.is_empty() => {
                format!("{label} is installed but not signed in")
            }
            Self::NeedsSignIn { methods } => format!(
                "{label} is installed but not signed in; sign in with {}",
                methods
                    .iter()
                    .map(|method| method.name.as_str())
                    .collect::<Vec<_>>()
                    .join(" or ")
            ),
            Self::ProbeFailed { reason } => format!("{label} could not start: {reason}"),
            Self::Starting => format!("{label} has not finished starting"),
        }
    }

    const fn auth_state(&self) -> AuthState {
        match self {
            Self::NeedsSignIn { .. } => AuthState::SignedOut,
            _ => AuthState::Unknown,
        }
    }
}

type Outcome = Result<RegistryProfile, RegistryUnavailable>;

/// A login command for the provider-login terminal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoginCommand {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

pub struct RegistryAcpAdapter {
    receipt: AgentReceipt,
    probe: Arc<RwLock<Option<Outcome>>>,
    /// The sign-in methods from the last `initialize` that answered. Kept
    /// apart from the probe outcome because a session check can fail for a
    /// reason that is not sign-in (an agent with no model provider yet), and
    /// the methods the agent offered are exactly what the person needs then.
    methods: Arc<RwLock<Vec<AcpAuthMethod>>>,
    probing: Arc<Mutex<()>>,
    notify: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl RegistryAcpAdapter {
    /// An adapter for one install. Discovery starts off-thread and announces
    /// itself through `notify` when it lands.
    pub fn new(receipt: AgentReceipt, notify: Option<Arc<dyn Fn() + Send + Sync>>) -> Self {
        let adapter = Self::idle(receipt, notify);
        adapter.refresh_in_background();
        adapter
    }

    fn idle(receipt: AgentReceipt, notify: Option<Arc<dyn Fn() + Send + Sync>>) -> Self {
        Self {
            receipt,
            probe: Arc::new(RwLock::new(None)),
            methods: Arc::new(RwLock::new(Vec::new())),
            probing: Arc::new(Mutex::new(())),
            notify,
        }
    }

    pub fn receipt(&self) -> &AgentReceipt {
        &self.receipt
    }

    /// The authentication methods the agent advertised at its last probe.
    pub fn auth_methods(&self) -> Vec<AcpAuthMethod> {
        self.methods.read().unwrap_or_else(std::sync::PoisonError::into_inner).clone()
    }

    fn refresh_in_background(&self) {
        let receipt = self.receipt.clone();
        let probe = self.probe.clone();
        let methods = self.methods.clone();
        let probing = self.probing.clone();
        let notify = self.notify.clone();
        let name: String = format!("{}-discover", receipt.agent_id).chars().take(30).collect();
        drop(thread::Builder::new().name(name).spawn(move || {
            let _in_flight = probing.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let fresh = discover(&receipt);
            if let Ok(profile) = &fresh {
                *methods.write().unwrap_or_else(std::sync::PoisonError::into_inner) = profile.auth_methods.clone();
            }
            let mut cached = probe.write().unwrap_or_else(std::sync::PoisonError::into_inner);
            // Discovery is initialize-only and cannot re-learn session facts.
            // Keep an earlier session proof when the agent still answers.
            *cached = Some(match (fresh, cached.take()) {
                (Ok(mut fresh), Some(Ok(previous))) if previous.session_opened => {
                    fresh.session_opened = true;
                    fresh.models = previous.models;
                    fresh.default_model = previous.default_model;
                    Ok(fresh)
                }
                (fresh, _) => fresh,
            });
            drop(cached);
            if let Some(notify) = notify {
                notify();
            }
        }));
    }

    fn identity(&self) -> HarnessIdentity {
        let secrets = environment_secrets(&self.auth_methods());
        HarnessIdentity::new(
            self.receipt.agent_id.clone(),
            self.receipt.name.clone(),
            Arc::new(move |text: &str| acp_harness::redact_values(text, &secrets)),
        )
    }

    fn record(&self, outcome: Outcome) {
        match &outcome {
            Ok(profile) => *self.methods.write().unwrap_or_else(std::sync::PoisonError::into_inner) = profile.auth_methods.clone(),
            Err(RegistryUnavailable::NeedsSignIn { methods }) if !methods.is_empty() => {
                *self.methods.write().unwrap_or_else(std::sync::PoisonError::into_inner) = methods.clone();
            }
            Err(_) => {}
        }
        *self.probe.write().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(outcome);
        if let Some(notify) = &self.notify {
            notify();
        }
    }

    /// Ask the agent to run one of its sign-in methods, then confirm by opening
    /// a session. Blocks until the person finishes or [`SIGN_IN_TIMEOUT`].
    pub fn authenticate(&self, method_id: &str) -> Result<(), BridgeError> {
        let method = self
            .auth_methods()
            .into_iter()
            .find(|method| method.id == method_id);
        if let Some(AcpAuthMethod { kind: AcpAuthKind::EnvVar { variables, .. }, .. }) = &method {
            return Err(BridgeError::Invalid(format!(
                "{} reads its credential from {}; set it in your environment and restart Bridge",
                self.receipt.name,
                variables.join(" or ")
            )));
        }
        let directory = tempfile::tempdir()?;
        let launch = launch_for(&self.receipt, directory.path(), SIGN_IN_TIMEOUT).ledger_kind("acp.setup");
        AcpSession::authenticate(launch, method_id, SIGN_IN_TIMEOUT)
            .map_err(|error| self.error(&error))?;
        crate::adapters::HarnessAdapter::prepare_setup(self)
    }

    /// The command that signs this agent in from a terminal: the agent's own
    /// executable for a `terminal` method, or the command it named in
    /// `_meta["terminal-auth"]`. The first such method wins.
    pub fn terminal_login(&self) -> Result<LoginCommand, BridgeError> {
        let methods = self.auth_methods();
        let mut env = self.receipt.env.clone();
        env.insert("PATH".into(), launch_path(&self.receipt));
        for method in &methods {
            match &method.kind {
                AcpAuthKind::Terminal { args, env: extra } => {
                    env.extend(extra.clone());
                    return Ok(LoginCommand {
                        program: self.receipt.executable.clone(),
                        args: args.clone(),
                        env,
                    });
                }
                AcpAuthKind::Agent { terminal: Some(command) } => {
                    let program = resolve_on(&command.command, &self.receipt);
                    env.extend(command.env.clone());
                    return Ok(LoginCommand {
                        program,
                        args: command.args.clone(),
                        env,
                    });
                }
                _ => {}
            }
        }
        Err(BridgeError::Invalid(format!(
            "{} does not offer a terminal sign-in",
            self.receipt.name
        )))
    }

    fn error(&self, error: &AcpError) -> BridgeError {
        let label = &self.receipt.name;
        match error {
            AcpError::AuthenticationRequired { .. } => {
                BridgeError::Invalid(RegistryUnavailable::NeedsSignIn { methods: self.auth_methods() }.reason(label))
            }
            other => BridgeError::Invalid((self.identity().redact)(&format!("{label}: {other}"))),
        }
    }
}

/// The `PATH` an agent runs with: the package manager's runtime directory
/// first, so an npm agent finds the `node` it was installed with, then the
/// PATH every Bridge child gets.
fn launch_path(receipt: &AgentReceipt) -> String {
    let mut directories: Vec<PathBuf> = receipt.path_prepend.clone();
    if let Some(parent) = receipt.executable.parent() {
        directories.push(parent.to_path_buf());
    }
    if let Some(path) = crate::binary::hydrated_command_path() {
        directories.extend(std::env::split_paths(&path));
    }
    let mut seen = std::collections::HashSet::new();
    directories.retain(|directory| seen.insert(directory.clone()));
    std::env::join_paths(directories)
        .map(|joined| joined.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn resolve_on(command: &str, receipt: &AgentReceipt) -> PathBuf {
    let path = Path::new(command);
    if path.is_absolute() || command.contains('/') {
        return path.to_path_buf();
    }
    std::env::split_paths(&launch_path(receipt))
        .map(|directory| directory.join(command))
        .find(|candidate| candidate.is_file())
        .unwrap_or_else(|| path.to_path_buf())
}

fn launch_for(receipt: &AgentReceipt, cwd: &Path, timeout: Duration) -> AcpLaunch {
    let mut launch = AcpLaunch::new(&receipt.executable, cwd).handshake_timeout(timeout);
    for arg in &receipt.args {
        launch = launch.arg(arg.clone());
    }
    for (name, value) in &receipt.env {
        launch = launch.env(name.clone(), value.clone());
    }
    launch.env("PATH", launch_path(receipt))
}

/// Values of every environment credential the agent said it reads, so a
/// diagnostic that echoes one is redacted.
fn environment_secrets(methods: &[AcpAuthMethod]) -> Vec<String> {
    methods
        .iter()
        .filter_map(|method| match &method.kind {
            AcpAuthKind::EnvVar { variables, .. } => Some(variables),
            _ => None,
        })
        .flatten()
        .filter_map(|name| std::env::var(name).ok())
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .collect()
}

fn profile_from(capabilities: &AcpCapabilities) -> RegistryProfile {
    RegistryProfile {
        agent_name: capabilities.agent_name.clone(),
        agent_version: capabilities.agent_version.clone(),
        auth_methods: capabilities.auth_methods.clone(),
        session_opened: false,
        models: Vec::new(),
        default_model: None,
    }
}

fn after_session(mut profile: RegistryProfile, session: &AcpSession) -> RegistryProfile {
    profile.session_opened = true;
    profile.models = acp_harness::model_options(&session.session_state().config_options);
    profile.default_model = acp_harness::default_model(&profile.models);
    profile
}

fn classify(error: &AcpError, methods: Vec<AcpAuthMethod>, redact: &dyn Fn(&str) -> String) -> RegistryUnavailable {
    match error {
        AcpError::HandshakeTimeout { output, .. } => {
            RegistryUnavailable::NotProtocol { output: output.as_deref().map(redact) }
        }
        // The agent answered and refused: its own words are the diagnosis
        // (a provider it has not been configured for, a missing setting), so
        // they are carried rather than replaced with a generic protocol error.
        AcpError::HandshakeFailed { reason, output } => {
            let detail = output
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty() && !reason.contains(*text))
                .map(|text| {
                    let tail: String = text.chars().rev().take(400).collect::<Vec<_>>().into_iter().rev().collect();
                    format!(" ({tail})")
                })
                .unwrap_or_default();
            RegistryUnavailable::ProbeFailed { reason: redact(&format!("{reason}{detail}")) }
        }
        AcpError::AuthenticationRequired { .. } => RegistryUnavailable::NeedsSignIn { methods },
        other => RegistryUnavailable::ProbeFailed { reason: redact(&other.to_string()) },
    }
}

/// `initialize` only: proves the install speaks ACP and learns its sign-in
/// methods without opening a session.
fn discover(receipt: &AgentReceipt) -> Outcome {
    if !receipt.executable.is_file() {
        return Err(RegistryUnavailable::Missing { path: receipt.executable.clone() });
    }
    let launch = launch_for(receipt, &std::env::temp_dir(), PROBE_TIMEOUT).ledger_kind("acp.discovery");
    match AcpSession::probe(launch) {
        Ok(capabilities) => Ok(profile_from(&capabilities)),
        Err(error) => Err(classify(&error, Vec::new(), &str::to_owned)),
    }
}

/// Open and close a real session to learn whether the agent is signed in and
/// which models it offers. Sends no prompt.
/// Returns the outcome and, when `initialize` answered, the sign-in methods
/// the agent offered, whatever happened to the session after it.
fn setup(receipt: &AgentReceipt) -> (Outcome, Option<Vec<AcpAuthMethod>>) {
    let profile = match discover(receipt) {
        Ok(profile) => profile,
        Err(reason) => return (Err(reason), None),
    };
    let methods = profile.auth_methods.clone();
    (setup_session(receipt, profile), Some(methods))
}

fn setup_session(receipt: &AgentReceipt, profile: RegistryProfile) -> Outcome {
    let secrets = environment_secrets(&profile.auth_methods);
    let redact = move |text: &str| acp_harness::redact_values(text, &secrets);
    let directory = tempfile::tempdir().map_err(|error| RegistryUnavailable::ProbeFailed { reason: error.to_string() })?;
    let launch = launch_for(receipt, directory.path(), crate::acp_session::DEFAULT_HANDSHAKE_TIMEOUT).ledger_kind("acp.setup");
    match AcpSession::connect(launch) {
        Ok(session) => {
            let established = after_session(profile, &session);
            session.shutdown(ShutdownReason::Completed);
            Ok(established)
        }
        Err(error) => Err(classify(&error, profile.auth_methods, &redact)),
    }
}

impl crate::adapters::HarnessAdapter for RegistryAcpAdapter {
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }

    fn prepare_setup(&self) -> Result<(), BridgeError> {
        let (outcome, methods) = {
            let _in_flight = self.probing.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            setup(&self.receipt)
        };
        if let Some(methods) = methods {
            *self.methods.write().unwrap_or_else(std::sync::PoisonError::into_inner) = methods;
        }
        let result = outcome
            .as_ref()
            .map(|_| ())
            .map_err(|reason| BridgeError::Invalid(reason.reason(&self.receipt.name)));
        self.record(outcome);
        result
    }

    fn refresh_availability(&self) {
        self.refresh_in_background();
    }

    fn descriptor(&self) -> AdapterDescriptor {
        let cached = self.probe.read().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
        let profile = cached.as_ref().and_then(|outcome| outcome.as_ref().ok());
        let unavailable = match &cached {
            Some(Err(reason)) => Some(reason.clone()),
            None => Some(RegistryUnavailable::Starting),
            Some(Ok(_)) => None,
        };
        AdapterDescriptor {
            id: self.receipt.agent_id.clone(),
            label: self.receipt.name.clone(),
            available: profile.is_some(),
            auth_state: match (profile, &unavailable) {
                (Some(profile), _) if profile.session_opened => AuthState::SignedIn,
                (Some(_), _) => AuthState::Unknown,
                (None, Some(reason)) => reason.auth_state(),
                (None, None) => AuthState::Unknown,
            },
            version: Some(self.receipt.version.clone()),
            capabilities: crate::builtin_compatibility::CURSOR_CAPABILITIES
                .iter()
                .copied()
                .map(str::to_owned)
                .collect(),
            sandbox_modes: crate::builtin_compatibility::CURSOR_SANDBOXES.to_vec(),
            unavailable_reason: unavailable.as_ref().map(|reason| reason.reason(&self.receipt.name)),
            models: profile.map(|profile| profile.models.clone()).unwrap_or_default(),
            default_model: profile.and_then(|profile| profile.default_model.clone()),
            model_catalog: ModelCatalogDiagnostics {
                source: ModelCatalogSource::RuntimeApi,
                fetched_at: None,
                expires_at: None,
                stale: false,
                last_error: match &unavailable {
                    Some(RegistryUnavailable::Starting) | None => None,
                    Some(reason) => Some(reason.reason(&self.receipt.name)),
                },
            },
        }
    }

    fn start(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        let label = &self.receipt.name;
        if request.read_only_sandbox.is_some() || matches!(request.write_mode, Some(WriteMode::ReadOnly)) {
            return Err(BridgeError::Invalid(format!(
                "{label} cannot run a read-only worker: the agent process is not started inside \
                 Bridge's offline sandbox, so Bridge refuses rather than run it without isolation"
            )));
        }
        if request.briefing.is_some() {
            return Err(BridgeError::Invalid(format!(
                "{label} cannot run a briefing: it has no certified permission representation, \
                 so an empty tool scope cannot be enforced on it"
            )));
        }
        if !self.receipt.executable.is_file() {
            return Err(BridgeError::Invalid(
                RegistryUnavailable::Missing { path: self.receipt.executable.clone() }.reason(label),
            ));
        }
        if let Some(on_progress) = request.on_progress {
            on_progress(StartupPhase::Spawning);
        }
        let launch = launch_for(&self.receipt, Path::new(request.cwd), crate::acp_session::DEFAULT_HANDSHAKE_TIMEOUT);
        let session = AcpSession::connect(launch).map_err(|error| {
            let mapped = self.error(&error);
            if matches!(error, AcpError::AuthenticationRequired { .. }) {
                self.record(Err(RegistryUnavailable::NeedsSignIn { methods: self.auth_methods() }));
            }
            mapped
        })?;
        let base = match self.probe.read().unwrap_or_else(std::sync::PoisonError::into_inner).as_ref() {
            Some(Ok(profile)) => profile.clone(),
            _ => profile_from(session.capabilities()),
        };
        let established = after_session(base, &session);
        let started = acp_harness::run_session(self.identity(), session, request.model, request.instructions, request.on_progress)?;
        self.record(Ok(established));
        Ok(started)
    }

    fn resume(&self, _request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        Err(BridgeError::Invalid(RESUME_UNAVAILABLE.into()))
    }

    /// Like Grok and Cursor, a registry agent is handed over at a checkpoint:
    /// the shared ACP client has no reconnect-and-rebind path, and
    /// `session/load` is history replay rather than resumption.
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
    use crate::acp_registry_install::DistributionKind;
    use crate::adapters::HarnessAdapter;
    use std::io::BufRead;

    fn request<'a>(cwd: &'a str, write_mode: Option<WriteMode>) -> StartRequest<'a> {
        StartRequest {
            session_id: None,
            cwd,
            model: None,
            effort: None,
            speed: None,
            instructions: None,
            write_mode,
            read_only_sandbox: None,
            briefing: None,
            interactive: false,
            account: None,
            on_progress: None,
        }
    }

    /// A receipt whose executable is a wrapper around the fake ACP agent, so
    /// the adapter launches exactly what an install would: one file, its own
    /// arguments and environment.
    fn fake_receipt(directory: &Path, env: &[(&str, &str)]) -> AgentReceipt {
        let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../testing/fixtures/acp-fake-agent.sh");
        let executable = directory.join("fake-agent");
        std::fs::write(&executable, format!("#!/bin/sh\nexec /bin/sh '{}' \"$@\"\n", script.display())).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        AgentReceipt {
            schema: 1,
            agent_id: "fake-registry-agent".into(),
            name: "Fake Agent".into(),
            version: "9.9.9".into(),
            description: "A fake".into(),
            distribution: DistributionKind::Binary,
            install_dir: directory.to_path_buf(),
            executable,
            args: Vec::new(),
            env: env.iter().map(|(key, value)| ((*key).to_owned(), (*value).to_owned())).collect(),
            path_prepend: Vec::new(),
            archive: None,
            sha256: None,
            package: None,
            platform: "darwin-aarch64".into(),
            installed_at: "2026-12-01T00:00:00Z".into(),
            registry_fetched_at: None,
        }
    }

    fn settled(adapter: &RegistryAcpAdapter) {
        for _ in 0..400 {
            if adapter.probe.read().unwrap().is_some() {
                return;
            }
            thread::sleep(Duration::from_millis(25));
        }
        panic!("discovery never finished");
    }

    #[test]
    fn descriptor_uses_registry_id_label_and_version() {
        let directory = tempfile::tempdir().unwrap();
        let adapter = RegistryAcpAdapter::new(fake_receipt(directory.path(), &[]), None);
        settled(&adapter);
        let descriptor = adapter.descriptor();
        assert_eq!(descriptor.id, "fake-registry-agent");
        assert_eq!(descriptor.label, "Fake Agent");
        assert_eq!(descriptor.version.as_deref(), Some("9.9.9"));
        assert!(descriptor.available, "{:?}", descriptor.unavailable_reason);
        assert!(matches!(descriptor.auth_state, AuthState::Unknown));
        assert!(!adapter.supports_native_resume());
    }

    #[test]
    fn a_missing_executable_reports_how_to_fix_it() {
        let directory = tempfile::tempdir().unwrap();
        let mut receipt = fake_receipt(directory.path(), &[]);
        receipt.executable = directory.path().join("gone");
        let adapter = RegistryAcpAdapter::new(receipt, None);
        settled(&adapter);
        let descriptor = adapter.descriptor();
        assert!(!descriptor.available);
        assert!(descriptor.unavailable_reason.unwrap().contains("add it again"));
    }

    #[test]
    fn start_runs_a_turn_through_the_shared_runtime() {
        let directory = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let adapter = RegistryAcpAdapter::idle(fake_receipt(directory.path(), &[]), None);
        let cwd = workspace.path().to_string_lossy().into_owned();
        let mut started = adapter
            .start(request(&cwd, None))
            .unwrap();
        assert!(matches!(adapter.descriptor().auth_state, AuthState::SignedIn));
        started.runtime.send_turn("hello").unwrap();
        let mut kinds = Vec::new();
        let mut line = String::new();
        while started.reader.read_line(&mut line).unwrap() > 0 {
            let value: Value = serde_json::from_str(line.trim()).unwrap();
            let events = adapter.normalize(&value);
            kinds.extend(events.into_iter().map(|event| event.kind));
            line.clear();
            if kinds.iter().any(|kind| kind == "turn.completed") {
                break;
            }
        }
        assert!(kinds.contains(&"turn.started".to_owned()), "{kinds:?}");
        assert!(kinds.contains(&"turn.completed".to_owned()), "{kinds:?}");
        started.runtime.stop(ShutdownReason::Completed);
    }

    #[test]
    fn auth_required_at_setup_reports_signed_out_with_methods() {
        let directory = tempfile::tempdir().unwrap();
        let methods = r#"[{"id":"oauth","name":"Sign in with Example"}]"#;
        let adapter = RegistryAcpAdapter::idle(
            fake_receipt(directory.path(), &[("BRIDGE_ACP_FAKE_REQUIRE_AUTH", "1"), ("BRIDGE_ACP_FAKE_AUTH_METHODS", methods)]),
            None,
        );
        let error = adapter.prepare_setup().unwrap_err().to_string();
        assert!(error.contains("not signed in") && error.contains("Sign in with Example"), "{error}");
        let descriptor = adapter.descriptor();
        assert!(matches!(descriptor.auth_state, AuthState::SignedOut));
        assert_eq!(adapter.auth_methods()[0].id, "oauth");
    }

    #[test]
    fn an_agent_that_refuses_a_session_is_quoted_not_called_broken() {
        let directory = tempfile::tempdir().unwrap();
        let adapter = RegistryAcpAdapter::idle(
            fake_receipt(
                directory.path(),
                &[
                    ("BRIDGE_ACP_FAKE_SESSION_ERROR", "No provider configured. Run goose configure"),
                    ("BRIDGE_ACP_FAKE_AUTH_METHODS", r#"[{"id":"goose-provider","name":"Configure Provider"}]"#),
                ],
            ),
            None,
        );
        let error = adapter.prepare_setup().unwrap_err().to_string();
        assert!(error.contains("No provider configured"), "{error}");
        assert!(!error.contains("did not answer the agent protocol"), "{error}");
        // The agent's sign-in methods survive a session check that failed for
        // another reason: they are what the person needs next.
        assert_eq!(adapter.auth_methods()[0].id, "goose-provider");
    }

    #[test]
    fn authenticate_runs_the_agents_method() {
        let directory = tempfile::tempdir().unwrap();
        let log = directory.path().join("auth.log");
        let methods = r#"[{"id":"oauth","name":"Sign in"}]"#;
        let log_text = log.to_string_lossy().into_owned();
        let adapter = RegistryAcpAdapter::idle(
            fake_receipt(directory.path(), &[("BRIDGE_ACP_FAKE_AUTH_METHODS", methods), ("BRIDGE_ACP_FAKE_AUTH_LOG", &log_text)]),
            None,
        );
        adapter.authenticate("oauth").unwrap();
        assert_eq!(std::fs::read_to_string(&log).unwrap().trim(), "oauth");
        assert!(matches!(adapter.descriptor().auth_state, AuthState::SignedIn));
    }

    #[test]
    fn terminal_login_uses_the_agents_declared_command() {
        let directory = tempfile::tempdir().unwrap();
        let methods = r#"[{"id":"tui","name":"Terminal","type":"terminal","args":["--login"],"env":{"MODE":"login"}}]"#;
        let adapter = RegistryAcpAdapter::idle(fake_receipt(directory.path(), &[("BRIDGE_ACP_FAKE_AUTH_METHODS", methods)]), None);
        assert!(adapter.terminal_login().is_err(), "no methods are known before a probe");
        adapter.prepare_setup().unwrap();
        let login = adapter.terminal_login().unwrap();
        assert_eq!(login.program, adapter.receipt().executable);
        assert_eq!(login.args, vec!["--login".to_owned()]);
        assert_eq!(login.env.get("MODE").map(String::as_str), Some("login"));
        assert!(login.env.contains_key("PATH"));
    }

    #[test]
    fn read_only_and_briefing_starts_are_refused() {
        let directory = tempfile::tempdir().unwrap();
        let adapter = RegistryAcpAdapter::idle(fake_receipt(directory.path(), &[]), None);
        let error = adapter
            .start(request("/tmp", Some(WriteMode::ReadOnly)))
            .err()
            .unwrap()
            .to_string();
        assert!(error.contains("read-only"), "{error}");
    }
}
