use crate::{
    acp_harness::{self, HarnessIdentity},
    acp_registry_install::AgentReceipt,
    acp_session::{AcpAuthKind, AcpAuthMethod, AcpCapabilities, AcpError, AcpLaunch, AcpSession},
    adapters::{LaunchFingerprint, ResumeRequest, ShutdownReason, StartRequest, StartedAdapter, StartupPhase, WarmStart},
    agent::NormalizedEvent,
    delegation::WriteMode,
    model::{AdapterDescriptor, AuthState, ModelCatalogDiagnostics, ModelCatalogSource, ModelOption, UnavailableKind},
    BridgeError,
};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, RwLock,
    },
    thread,
    time::Duration,
};

const PROBE_TIMEOUT: Duration = Duration::from_secs(30);

pub const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(5 * 60);

const RESUME_UNAVAILABLE: &str =
    "Registry agents are restored from a checkpoint rather than reconnected natively";

#[derive(Debug, Clone, PartialEq)]
pub struct RegistryProfile {
    pub agent_name: Option<String>,
    pub agent_version: Option<String>,
    pub auth_methods: Vec<AcpAuthMethod>,
    pub session_opened: bool,
    pub models: Vec<ModelOption>,
    pub default_model: Option<String>,
}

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

    pub const fn kind(&self) -> UnavailableKind {
        match self {
            Self::NeedsSignIn { .. } | Self::Starting => UnavailableKind::NotReady,
            Self::Missing { .. } | Self::NotProtocol { .. } | Self::ProbeFailed { .. } => UnavailableKind::CannotStart,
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoginCommand {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

struct State {
    probe: RwLock<Option<Outcome>>,
    methods: RwLock<Vec<AcpAuthMethod>>,
    probing: Mutex<()>,
    checking: AtomicBool,
    remembered: Option<PathBuf>,
    notify: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl State {
    fn methods(&self) -> Vec<AcpAuthMethod> {
        self.methods.read().unwrap_or_else(std::sync::PoisonError::into_inner).clone()
    }

    fn set_methods(&self, methods: Vec<AcpAuthMethod>) {
        *self.methods.write().unwrap_or_else(std::sync::PoisonError::into_inner) = methods;
    }

    fn outcome(&self) -> Option<Outcome> {
        self.probe.read().unwrap_or_else(std::sync::PoisonError::into_inner).clone()
    }

    fn record(&self, outcome: Outcome) {
        match &outcome {
            Ok(profile) => {
                self.set_methods(profile.auth_methods.clone());
                if profile.session_opened {
                    self.remember(profile);
                }
            }
            Err(RegistryUnavailable::NeedsSignIn { methods }) if !methods.is_empty() => self.set_methods(methods.clone()),
            Err(_) => {}
        }
        *self.probe.write().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(outcome);
        self.announce();
    }

    fn announce(&self) {
        if let Some(notify) = &self.notify {
            notify();
        }
    }

    fn record_discovery(&self, fresh: Outcome) {
        if let Ok(profile) = &fresh {
            self.set_methods(profile.auth_methods.clone());
        }
        let mut cached = self.probe.write().unwrap_or_else(std::sync::PoisonError::into_inner);
        *cached = Some(match (fresh, cached.take()) {
            (Ok(mut fresh), Some(Ok(previous))) if previous.session_opened => {
                fresh.session_opened = true;
                fresh.models = previous.models;
                fresh.default_model = previous.default_model;
                Ok(fresh)
            }
            (Ok(fresh), Some(Err(RegistryUnavailable::NeedsSignIn { methods }))) => {
                let methods = if fresh.auth_methods.is_empty() { methods } else { fresh.auth_methods };
                Err(RegistryUnavailable::NeedsSignIn { methods })
            }
            (Ok(mut fresh), None) => {
                if let Some(remembered) = self.recall() {
                    fresh.models = remembered.models;
                    fresh.default_model = remembered.default_model;
                }
                Ok(fresh)
            }
            (fresh, _) => fresh,
        });
        drop(cached);
        self.announce();
    }

    fn needs_session_check(&self) -> bool {
        matches!(self.outcome(), Some(Ok(profile)) if !profile.session_opened && profile.models.is_empty())
    }

    fn remember(&self, profile: &RegistryProfile) {
        let Some(path) = &self.remembered else { return };
        let remembered = RememberedModels {
            models: profile.models.clone(),
            default_model: profile.default_model.clone(),
        };
        if let Ok(bytes) = serde_json::to_vec(&remembered) {
            drop(std::fs::write(path, bytes));
        }
    }

    fn recall(&self) -> Option<RememberedModels> {
        let bytes = std::fs::read(self.remembered.as_ref()?).ok()?;
        serde_json::from_slice::<RememberedModels>(&bytes)
            .ok()
            .filter(|remembered| !remembered.models.is_empty())
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RememberedModels {
    models: Vec<ModelOption>,
    default_model: Option<String>,
}

const REMEMBERED_MODELS_FILE: &str = ".bridge-models.json";

struct Checking<'a>(&'a State);

impl<'a> Checking<'a> {
    fn start(state: &'a State) -> Self {
        state.checking.store(true, Ordering::Release);
        state.announce();
        Self(state)
    }
}

impl Drop for Checking<'_> {
    fn drop(&mut self) {
        self.0.checking.store(false, Ordering::Release);
    }
}

pub struct RegistryAcpAdapter {
    receipt: AgentReceipt,
    state: Arc<State>,
}

impl RegistryAcpAdapter {
    fn launch(
        &self,
        request: StartRequest<'_>,
        sandbox: Option<&crate::worker_sandbox::ReadOnlySandbox>,
    ) -> Result<StartedAdapter, BridgeError> {
        let label = &self.receipt.name;
        if !self.receipt.executable.is_file() {
            return Err(BridgeError::Invalid(
                RegistryUnavailable::Missing { path: self.receipt.executable.clone() }.reason(label),
            ));
        }
        if let Some(on_progress) = request.on_progress {
            on_progress(StartupPhase::Spawning);
        }
        let mut launch = launch_for(&self.receipt, Path::new(request.cwd), crate::acp_session::DEFAULT_HANDSHAKE_TIMEOUT);
        for (name, value) in crate::provider_accounts::account_env(request.account) {
            launch = launch.env(name, value);
        }
        if let Some(sandbox) = sandbox {
            launch = launch.read_only(sandbox)?;
        }
        for entry in bridge_servers(&request) {
            launch = launch.mcp_server(entry);
        }
        let session = AcpSession::connect(launch).map_err(|error| {
            let mapped = self.error_with(&error, request.account);
            if request.account.is_none() && matches!(error, AcpError::AuthenticationRequired { .. }) {
                self.state.record(Err(RegistryUnavailable::NeedsSignIn { methods: self.auth_methods() }));
            }
            mapped
        })?;
        let known = self.state.outcome().and_then(Result::ok).map(|profile| profile.models).unwrap_or_default();
        let established = after_session(profile_from(session.capabilities()), &session, &known);
        let selection = acp_harness::Selection { model: request.model, effort: request.effort };
        let started = acp_harness::run_session(
            self.identity_with(request.account),
            session,
            selection,
            request.instructions,
            request.on_progress,
        )?;
        if request.account.is_none() {
            self.state.record(Ok(established));
        }
        Ok(started)
    }

    fn launch_fingerprint(&self, request: &StartRequest<'_>) -> LaunchFingerprint {
        let receipt = &self.receipt;
        let absent = || "absent".to_owned();
        let mut fingerprint = LaunchFingerprint::default();
        let mut program = vec![receipt.executable.to_string_lossy().into_owned()];
        program.extend(receipt.args.iter().cloned());
        program.extend(receipt.env.iter().map(|(name, value)| format!("{name}={value}")));
        program.push(launch_path(receipt));
        fingerprint.insert("program", program.join("\0"));
        fingerprint.insert("version", &receipt.version);
        fingerprint.insert("cwd", request.cwd);
        fingerprint.insert("model", request.model.map_or_else(absent, str::to_owned));
        fingerprint.insert("effort", request.effort.map_or_else(absent, str::to_owned));
        fingerprint.insert("speed", request.speed.map_or_else(absent, str::to_owned));
        let account: Vec<String> = crate::provider_accounts::account_env(request.account)
            .into_iter()
            .map(|(name, value)| format!("{name}={value}"))
            .collect();
        fingerprint.insert("account", account.join("\0"));
        fingerprint.insert("mcpServers", serde_json::to_string(&bridge_servers(request)).unwrap_or_default());
        fingerprint.insert("instructions", request.instructions.map_or_else(absent, str::to_owned));
        fingerprint.insert(
            "levers",
            format!("{:?}\0{}\0{}\0{}", request.write_mode, request.interactive, request.read_only_sandbox.is_some(), request.briefing.is_some()),
        );
        fingerprint
    }

    pub fn new(receipt: AgentReceipt, notify: Option<Arc<dyn Fn() + Send + Sync>>) -> Self {
        let adapter = Self::idle(receipt, notify);
        adapter.refresh_in_background();
        adapter
    }

    fn idle(receipt: AgentReceipt, notify: Option<Arc<dyn Fn() + Send + Sync>>) -> Self {
        let remembered = Some(receipt.install_dir.join(REMEMBERED_MODELS_FILE));
        Self {
            receipt,
            state: Arc::new(State {
                probe: RwLock::new(None),
                methods: RwLock::new(Vec::new()),
                probing: Mutex::new(()),
                checking: AtomicBool::new(false),
                remembered,
                notify,
            }),
        }
    }

    pub fn receipt(&self) -> &AgentReceipt {
        &self.receipt
    }

    pub fn auth_methods(&self) -> Vec<AcpAuthMethod> {
        self.state.methods()
    }

    pub fn problem(&self) -> Option<String> {
        match self.state.outcome() {
            Some(Err(reason @ (RegistryUnavailable::Missing { .. }
            | RegistryUnavailable::NotProtocol { .. }
            | RegistryUnavailable::ProbeFailed { .. }))) => Some(reason.reason(&self.receipt.name)),
            _ => None,
        }
    }

    pub fn signed_in(&self) -> bool {
        matches!(self.state.outcome(), Some(Ok(profile)) if profile.session_opened)
    }

    pub fn checking(&self) -> bool {
        self.state.checking.load(Ordering::Acquire)
    }

    fn refresh_in_background(&self) {
        let receipt = self.receipt.clone();
        let state = self.state.clone();
        let name: String = format!("{}-discover", receipt.agent_id).chars().take(30).collect();
        drop(thread::Builder::new().name(name).spawn(move || {
            {
                let _in_flight = state.probing.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                state.record_discovery(discover(&receipt));
            }
            if state.needs_session_check() {
                drop(run_setup(&receipt, &state));
            }
        }));
    }

    pub fn verify_in_background(&self) {
        let receipt = self.receipt.clone();
        let state = self.state.clone();
        let name: String = format!("{}-verify", receipt.agent_id).chars().take(30).collect();
        drop(thread::Builder::new().name(name).spawn(move || {
            drop(run_setup(&receipt, &state));
        }));
    }

    pub fn env_var_auth(&self) -> Option<(String, Vec<String>)> {
        env_var_auth_for(&self.auth_methods())
    }

    fn identity(&self) -> HarnessIdentity {
        self.identity_with(None)
    }

    fn identity_with(&self, account: Option<&crate::provider_accounts::AccountLaunch>) -> HarnessIdentity {
        let mut secrets = environment_secrets(&self.auth_methods());
        if let Some(account) = account {
            for (_, value) in account.set() {
                if !value.is_empty() {
                    secrets.push(value.to_owned());
                }
            }
        }
        HarnessIdentity::new(
            self.receipt.agent_id.clone(),
            self.receipt.name.clone(),
            Arc::new(move |text: &str| acp_harness::redact_values(text, &secrets)),
        )
    }

    fn method(&self, method_id: &str) -> Result<AcpAuthMethod, BridgeError> {
        let mut methods = self.auth_methods();
        if methods.is_empty() {
            if let Ok(profile) = discover(&self.receipt) {
                methods = profile.auth_methods;
                self.state.set_methods(methods.clone());
            }
        }
        methods
            .into_iter()
            .find(|method| method.id == method_id)
            .ok_or_else(|| {
                BridgeError::Invalid(format!(
                    "{} does not offer the sign-in method {method_id:?}",
                    self.receipt.name
                ))
            })
    }

    pub fn authenticate(&self, method_id: &str) -> Result<(), BridgeError> {
        let method = self.method(method_id)?;
        match &method.kind {
            AcpAuthKind::EnvVar { variables, .. } => {
                return Err(BridgeError::Invalid(format!(
                    "{} reads its credential from {}; set it in your environment and restart Bridge",
                    self.receipt.name,
                    variables.join(" or ")
                )))
            }
            AcpAuthKind::Terminal { .. } => {
                return Err(BridgeError::Invalid(format!(
                    "{} signs in with {} in a terminal; use its terminal sign-in",
                    self.receipt.name, method.name
                )))
            }
            AcpAuthKind::Agent { .. } => {}
        }
        let directory = tempfile::tempdir()?;
        let launch = launch_for(&self.receipt, directory.path(), PROBE_TIMEOUT).ledger_kind("acp.setup");
        AcpSession::authenticate(launch, method_id, SIGN_IN_TIMEOUT).map_err(|error| self.error(&error))?;
        crate::adapters::HarnessAdapter::prepare_setup(self)
    }

    pub fn terminal_login(&self, method_id: Option<&str>) -> Result<LoginCommand, BridgeError> {
        let methods = self.auth_methods();
        let candidates = methods
            .iter()
            .filter(|method| method_id.is_none_or(|wanted| method.id == wanted));
        for method in candidates {
            let (program, args, extra) = match &method.kind {
                AcpAuthKind::Terminal { args, env } => (self.receipt.executable.clone(), args.clone(), env.clone()),
                AcpAuthKind::Agent { terminal: Some(command) } => {
                    (resolve_on(&command.command, &self.receipt), command.args.clone(), command.env.clone())
                }
                _ => continue,
            };
            let mut env = self.receipt.env.clone();
            env.extend(extra);
            env.insert("PATH".into(), launch_path(&self.receipt));
            return Ok(LoginCommand { program, args, env });
        }
        Err(BridgeError::Invalid(match method_id {
            Some(wanted) => format!("{} has no terminal sign-in named {wanted:?}", self.receipt.name),
            None => format!("{} does not offer a terminal sign-in", self.receipt.name),
        }))
    }

    fn error(&self, error: &AcpError) -> BridgeError {
        self.error_with(error, None)
    }

    fn error_with(&self, error: &AcpError, account: Option<&crate::provider_accounts::AccountLaunch>) -> BridgeError {
        let label = &self.receipt.name;
        match error {
            AcpError::AuthenticationRequired { .. } => {
                BridgeError::Invalid(RegistryUnavailable::NeedsSignIn { methods: self.auth_methods() }.reason(label))
            }
            other => BridgeError::Invalid((self.identity_with(account).redact)(&format!("{label}: {other}"))),
        }
    }
}

fn env_var_auth_for(methods: &[AcpAuthMethod]) -> Option<(String, Vec<String>)> {
    let mut overrides = Vec::new();
    for method in methods {
        if let AcpAuthKind::EnvVar { variables, .. } = &method.kind {
            for variable in variables {
                let trimmed = variable.trim();
                if !trimmed.is_empty() && !overrides.iter().any(|seen| seen == trimmed) {
                    overrides.push(trimmed.to_owned());
                }
            }
        }
    }
    let primary = overrides.first()?.clone();
    Some((primary, overrides))
}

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
    if path.is_absolute() || path.components().count() > 1 {
        return path.to_path_buf();
    }
    which::which_in(command, Some(launch_path(receipt)), std::env::temp_dir())
        .unwrap_or_else(|_| path.to_path_buf())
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

fn bridge_servers(request: &StartRequest<'_>) -> Vec<agent_client_protocol::schema::v1::McpServer> {
    crate::mcp_apps::attaches_to(request.interactive, request.write_mode, request.read_only_sandbox, request.briefing)
        .then(|| crate::mcp_apps::ServerLaunch::for_session(request.session_id))
        .flatten()
        .map(|server| server.acp_entries())
        .unwrap_or_default()
}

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

fn after_session(mut profile: RegistryProfile, session: &AcpSession, known: &[ModelOption]) -> RegistryProfile {
    let options = &session.session_state().config_options;
    profile.session_opened = true;
    profile.models = acp_harness::model_options(options);
    acp_harness::carry_effort_levels(&mut profile.models, known, options);
    profile.default_model = acp_harness::default_model(&profile.models);
    profile
}

fn after_probe(mut profile: RegistryProfile, session: &AcpSession) -> RegistryProfile {
    profile.session_opened = true;
    profile.models = acp_harness::probe_model_options(session);
    profile.default_model = acp_harness::default_model(&profile.models);
    profile
}

fn classify(error: &AcpError, methods: Vec<AcpAuthMethod>, redact: &dyn Fn(&str) -> String) -> RegistryUnavailable {
    match error {
        AcpError::HandshakeTimeout { output, .. } => {
            RegistryUnavailable::NotProtocol { output: output.as_deref().map(redact) }
        }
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

fn run_setup(receipt: &AgentReceipt, state: &State) -> Result<(), RegistryUnavailable> {
    let _in_flight = state.probing.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let checking = Checking::start(state);
    let (outcome, methods) = setup_once(receipt, state.methods());
    drop(checking);
    if !methods.is_empty() {
        state.set_methods(methods);
    }
    let result = outcome.as_ref().map(|_| ()).map_err(Clone::clone);
    state.record(outcome);
    result
}

fn setup_once(receipt: &AgentReceipt, known: Vec<AcpAuthMethod>) -> (Outcome, Vec<AcpAuthMethod>) {
    if !receipt.executable.is_file() {
        return (Err(RegistryUnavailable::Missing { path: receipt.executable.clone() }), Vec::new());
    }
    let secrets = environment_secrets(&known);
    let redact = move |text: &str| acp_harness::redact_values(text, &secrets);
    let directory = match tempfile::tempdir() {
        Ok(directory) => directory,
        Err(error) => return (Err(RegistryUnavailable::ProbeFailed { reason: error.to_string() }), Vec::new()),
    };
    let launch = launch_for(receipt, directory.path(), crate::acp_session::DEFAULT_HANDSHAKE_TIMEOUT).ledger_kind("acp.setup");
    match AcpSession::connect(launch) {
        Ok(session) => {
            let established = after_probe(profile_from(session.capabilities()), &session);
            session.shutdown(ShutdownReason::Completed);
            let methods = established.auth_methods.clone();
            (Ok(established), methods)
        }
        Err(error) => {
            let methods = if known.is_empty() {
                discover(receipt).map(|profile| profile.auth_methods).unwrap_or_default()
            } else {
                known
            };
            (Err(classify(&error, methods.clone(), &redact)), methods)
        }
    }
}

impl crate::adapters::HarnessAdapter for RegistryAcpAdapter {
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }

    fn prepare_setup(&self) -> Result<(), BridgeError> {
        run_setup(&self.receipt, &self.state).map_err(|reason| BridgeError::Invalid(reason.reason(&self.receipt.name)))
    }

    fn refresh_availability(&self) {
        self.refresh_in_background();
    }

    fn descriptor(&self) -> AdapterDescriptor {
        let cached = self.state.outcome();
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
            capabilities: crate::builtin_compatibility::acp_descriptor_capabilities(),
            sandbox_modes: crate::builtin_compatibility::CURSOR_SANDBOXES.to_vec(),
            unavailable_kind: unavailable.as_ref().map(RegistryUnavailable::kind),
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
        self.launch(request, None)
    }

    fn start_reviewer(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        let sandbox = crate::acp_harness::reviewer_sandbox(&self.receipt.name, &request)?;
        self.launch(request, Some(sandbox))
    }

    fn resume(&self, _request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        Err(BridgeError::Invalid(RESUME_UNAVAILABLE.into()))
    }

    fn prewarm_chat(&self, request: StartRequest<'_>, _tools: Option<&crate::tool_selection::ToolLaunch>) -> Result<Option<WarmStart>, BridgeError> {
        let fingerprint = self.launch_fingerprint(&request);
        let started = self.start(request)?;
        Ok(Some(WarmStart { started, fingerprint, keep_early_frames: true }))
    }

    fn chat_fingerprint(&self, request: StartRequest<'_>, _tools: Option<&crate::tool_selection::ToolLaunch>) -> Result<Option<LaunchFingerprint>, BridgeError> {
        Ok(Some(self.launch_fingerprint(&request)))
    }

    fn supports_native_resume(&self) -> bool {
        false
    }

    fn normalize(&self, value: &Value) -> Vec<NormalizedEvent> {
        acp_harness::decode_event(value).into_iter().collect()
    }
}

#[cfg(test)]
pub(crate) mod tests {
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

    pub(crate) fn fake_receipt(directory: &Path, env: &[(&str, &str)]) -> AgentReceipt {
        let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../testing/fixtures/acp-fake-agent.sh");
        let executable = directory.join("fake-agent");
        let spawns = directory.join("spawns.log");
        crate::test_exec::write_executable(
            &executable,
            format!("#!/bin/sh\necho spawn >> '{}'\nexec /bin/sh '{}' \"$@\"\n", spawns.display(), script.display()),
        )
        .unwrap();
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

    fn select(id: &str, category: &str, current: &str, values: &[&str]) -> Value {
        serde_json::json!({
            "id": id,
            "name": id,
            "category": category,
            "type": "select",
            "currentValue": current,
            "options": values.iter().map(|value| serde_json::json!({"value": value, "name": value})).collect::<Vec<_>>(),
        })
    }

    fn per_model_thinking(directory: &Path) -> PathBuf {
        let config = directory.join("config");
        std::fs::create_dir_all(&config).unwrap();
        let options = |model: &str, levels: &[&str]| {
            Value::Array(vec![
                select("model", "model", model, &["neon", "carbon"]),
                select("thinking_level", "thought_level", "high", levels),
                select("mode", "mode", "default", &["default", "yolo"]),
            ])
            .to_string()
        };
        std::fs::write(config.join("session.json"), options("neon", &["low", "medium", "high", "xhigh"])).unwrap();
        std::fs::write(config.join("model-carbon.json"), options("carbon", &["low", "medium", "high"])).unwrap();
        config
    }

    fn set_log(config: &Path) -> Vec<String> {
        std::fs::read_to_string(config.join("set.log"))
            .unwrap_or_default()
            .lines()
            .map(str::to_owned)
            .collect()
    }

    fn levels(adapter: &RegistryAcpAdapter, model: &str) -> Vec<String> {
        adapter
            .descriptor()
            .models
            .into_iter()
            .find(|option| option.id == model)
            .unwrap_or_else(|| panic!("{model} is not offered"))
            .supported_effort_levels
    }

    fn settled(adapter: &RegistryAcpAdapter) {
        for _ in 0..400 {
            if adapter.state.outcome().is_some() {
                return;
            }
            thread::sleep(Duration::from_millis(25));
        }
        panic!("discovery never finished");
    }

    #[test]
    fn descriptor_uses_registry_id_label_and_version() {
        let directory = tempfile::tempdir().unwrap();
        let adapter = RegistryAcpAdapter::idle(fake_receipt(directory.path(), &[]), None);
        adapter.state.record_discovery(discover(&adapter.receipt));
        let descriptor = adapter.descriptor();
        assert_eq!(descriptor.id, "fake-registry-agent");
        assert_eq!(descriptor.label, "Fake Agent");
        assert_eq!(descriptor.version.as_deref(), Some("9.9.9"));
        assert!(descriptor.available, "{:?}", descriptor.unavailable_reason);
        assert!(matches!(descriptor.auth_state, AuthState::Unknown));
        assert!(!adapter.supports_native_resume());
    }

    #[test]
    fn signing_in_and_starting_are_not_ready_and_the_rest_cannot_start() {
        assert_eq!(RegistryUnavailable::Starting.kind(), UnavailableKind::NotReady);
        assert_eq!(RegistryUnavailable::NeedsSignIn { methods: vec![] }.kind(), UnavailableKind::NotReady);
        assert_eq!(RegistryUnavailable::Missing { path: "/gone".into() }.kind(), UnavailableKind::CannotStart);
        assert_eq!(RegistryUnavailable::NotProtocol { output: None }.kind(), UnavailableKind::CannotStart);
        assert_eq!(RegistryUnavailable::ProbeFailed { reason: "boom".into() }.kind(), UnavailableKind::CannotStart);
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
        assert_eq!(descriptor.unavailable_kind, Some(UnavailableKind::CannotStart));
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

    fn logged_prompts(log: &Path, count: usize) -> Vec<String> {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            let prompts: Vec<String> = std::fs::read_to_string(log)
                .unwrap_or_default()
                .lines()
                .map(|line| {
                    let request: Value = serde_json::from_str(line).unwrap();
                    request["params"]["prompt"][0]["text"].as_str().unwrap().to_owned()
                })
                .collect();
            if prompts.len() >= count || std::time::Instant::now() > deadline {
                return prompts;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn a_warm_start_matches_its_cold_fingerprint_and_names_each_difference() {
        let directory = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let adapter = RegistryAcpAdapter::idle(fake_receipt(directory.path(), &[("BRIDGE_ACP_FAKE_STARTUP_COMMANDS", "1")]), None);
        let cwd = workspace.path().to_string_lossy().into_owned();
        let elsewhere = directory.path().to_string_lossy().into_owned();
        let base = StartRequest { instructions: Some("be brief"), interactive: true, ..request(&cwd, Some(WriteMode::Full)) };
        let warm = adapter.prewarm_chat(base, None).unwrap().expect("a registry agent warms");
        assert!(warm.keep_early_frames, "an ACP agent's startup frames are the chat's");
        let spawns = std::fs::read_to_string(directory.path().join("spawns.log")).unwrap();
        assert_eq!(spawns.lines().count(), 1, "the warm start spawned the agent");
        let cold = adapter.chat_fingerprint(base, None).unwrap().unwrap();
        assert_eq!(warm.fingerprint.diff(&cold), Vec::<String>::new(), "same request, same launch");
        let cases: [(&str, StartRequest<'_>); 6] = [
            ("cwd", StartRequest { cwd: &elsewhere, ..base }),
            ("model", StartRequest { model: Some("other"), ..base }),
            ("effort", StartRequest { effort: Some("high"), ..base }),
            ("instructions", StartRequest { instructions: Some("be long"), ..base }),
            ("speed", StartRequest { speed: Some("fast"), ..base }),
            ("levers", StartRequest { write_mode: Some(WriteMode::Isolated), ..base }),
        ];
        for (name, changed) in cases {
            let other = adapter.chat_fingerprint(changed, None).unwrap().unwrap();
            assert_eq!(cold.diff(&other), [name], "{name}");
        }
        let mut started = warm.started;
        let mut line = String::new();
        started.reader.read_line(&mut line).unwrap();
        let value: Value = serde_json::from_str(line.trim()).unwrap();
        let kinds: Vec<String> = adapter.normalize(&value).into_iter().map(|event| event.kind).collect();
        assert_eq!(kinds, ["commands.updated"], "the command list the agent sent on opening: {line}");
        started.runtime.stop(ShutdownReason::Completed);
    }

    #[test]
    fn the_first_prompt_asks_the_agent_to_say_what_it_is_doing() {
        let directory = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let log = directory.path().join("prompts.log");
        let log_value = log.to_string_lossy().into_owned();
        let adapter = RegistryAcpAdapter::idle(
            fake_receipt(directory.path(), &[("BRIDGE_ACP_FAKE_PROMPT_LOG", log_value.as_str())]),
            None,
        );
        let cwd = workspace.path().to_string_lossy().into_owned();
        let mut start = request(&cwd, None);
        start.instructions = Some("Bridge session rules");
        let mut started = adapter.start(start).unwrap();

        let finish_turn = |started: &mut StartedAdapter| {
            let mut line = String::new();
            while started.reader.read_line(&mut line).unwrap() > 0 {
                let value: Value = serde_json::from_str(line.trim()).unwrap();
                line.clear();
                if adapter.normalize(&value).iter().any(|event| event.kind == "turn.completed") {
                    return;
                }
            }
            panic!("the turn never completed");
        };
        started.runtime.send_turn("first ask").unwrap();
        finish_turn(&mut started);
        started.runtime.send_turn("second ask").unwrap();
        finish_turn(&mut started);
        let prompts = logged_prompts(&log, 2);
        started.runtime.stop(ShutdownReason::Completed);

        assert_eq!(prompts.len(), 2, "{prompts:?}");
        assert_eq!(
            prompts[0],
            format!("{}\n\nBridge session rules\n\nfirst ask", acp_harness::PROGRESS_NARRATION),
        );
        assert_eq!(prompts[1], "second ask");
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
        assert!(adapter.terminal_login(None).is_err(), "no methods are known before a probe");
        adapter.prepare_setup().unwrap();
        let login = adapter.terminal_login(None).unwrap();
        assert_eq!(login.program, adapter.receipt().executable);
        assert_eq!(login.args, vec!["--login".to_owned()]);
        assert_eq!(login.env.get("MODE").map(String::as_str), Some("login"));
        assert!(login.env.contains_key("PATH"));
    }

    #[test]
    fn read_only_and_briefing_starts_are_refused() {
        let directory = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let adapter = RegistryAcpAdapter::idle(fake_receipt(directory.path(), &[]), None);
        let error = adapter
            .start(request("/tmp", Some(WriteMode::ReadOnly)))
            .err()
            .unwrap()
            .to_string();
        assert!(error.contains("read-only"), "{error}");

        let sandbox = crate::worker_sandbox::ReadOnlySandbox::offline(workspace.path()).unwrap();
        let cwd = workspace.path().to_string_lossy().into_owned();
        let mut sandboxed = request(&cwd, None);
        sandboxed.read_only_sandbox = Some(&sandbox);
        let error = adapter.start(sandboxed).err().unwrap().to_string();
        assert!(error.contains("read-only"), "{error}");
        sandbox.cleanup();

        let limits = bridge_protocol::messages::WorkBriefLimits {
            max_wall_seconds: 60,
            max_turns: 1,
            max_tool_calls: 1,
            max_output_tokens: None,
            cost_ceiling_microusd: None,
        };
        let policy = crate::briefing_policy::BriefingRuntimePolicy::compile_scoped(Vec::new(), limits).unwrap();
        let mut briefing = request(&cwd, None);
        briefing.briefing = Some(&policy);
        let error = adapter.start(briefing).err().unwrap().to_string();
        assert!(error.contains("cannot run a briefing"), "{error}");
        assert!(!directory.path().join("spawns.log").exists(), "a refused start never spawns the agent");
    }

    #[test]
    fn reviewer_start_needs_the_offline_sandbox() {
        let directory = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let cwd = workspace.path().to_string_lossy().into_owned();
        let sandbox = crate::worker_sandbox::ReadOnlySandbox::offline(workspace.path()).unwrap();
        let in_checkout = workspace.path().join("agent-wrote-here.log");
        let in_output = sandbox.output_dir().join("prompts.log");
        let adapter = RegistryAcpAdapter::idle(
            fake_receipt(
                directory.path(),
                &[("BRIDGE_ACP_FAKE_LOG", in_checkout.to_str().unwrap()), ("BRIDGE_ACP_FAKE_PROMPT_LOG", in_output.to_str().unwrap())],
            ),
            None,
        );
        let error = adapter.start_reviewer(request(&cwd, Some(WriteMode::ReadOnly))).err().unwrap().to_string();
        assert!(error.contains("offline read-only sandbox"), "{error}");
        let limits = bridge_protocol::messages::WorkBriefLimits {
            max_wall_seconds: 60,
            max_turns: 1,
            max_tool_calls: 1,
            max_output_tokens: None,
            cost_ceiling_microusd: None,
        };
        let policy = crate::briefing_policy::BriefingRuntimePolicy::compile_scoped(Vec::new(), limits).unwrap();
        let mut briefing = request(&cwd, Some(WriteMode::ReadOnly));
        briefing.read_only_sandbox = Some(&sandbox);
        briefing.briefing = Some(&policy);
        assert!(adapter.start_reviewer(briefing).err().unwrap().to_string().contains("cannot run a briefing"));
        let mut writable = request(&cwd, Some(WriteMode::Isolated));
        writable.read_only_sandbox = Some(&sandbox);
        assert!(adapter.start_reviewer(writable).err().unwrap().to_string().contains("reviews read-only"));
        assert!(!directory.path().join("spawns.log").exists(), "a refused start never spawns the agent");

        let mut reviewer = request(&cwd, Some(WriteMode::ReadOnly));
        reviewer.read_only_sandbox = Some(&sandbox);
        if !crate::worker_sandbox::ACP_READ_ONLY_SUPPORTED {
            let error = adapter.start_reviewer(reviewer).err().unwrap().to_string();
            assert!(error.contains("cannot review on this platform"), "{error}");
            assert!(!directory.path().join("spawns.log").exists());
            sandbox.cleanup();
            return;
        }
        let mut started = adapter.start_reviewer(reviewer).expect("a sandboxed reviewer starts");
        started.runtime.send_turn("review it").unwrap();
        let mut line = String::new();
        let mut done = false;
        while !done && started.reader.read_line(&mut line).unwrap() > 0 {
            let value: Value = serde_json::from_str(line.trim()).unwrap();
            done = adapter.normalize(&value).iter().any(|event| event.kind == "turn.completed");
            line.clear();
        }
        assert!(done, "the turn ran to the end inside the sandbox");
        started.runtime.stop(ShutdownReason::Completed);
        assert!(std::fs::read_to_string(&in_output).unwrap().contains("review it"), "the agent writes its own output dir");
        assert!(!in_checkout.exists(), "the agent cannot write in the checkout");
        assert!(!directory.path().join("spawns.log").exists(), "nor anywhere else outside its output dir");
        sandbox.cleanup();
    }

    #[test]
    fn discovery_does_not_clear_a_signed_out_agent() {
        let directory = tempfile::tempdir().unwrap();
        let methods = r#"[{"id":"oauth","name":"Sign in"}]"#;
        let adapter = RegistryAcpAdapter::idle(
            fake_receipt(directory.path(), &[("BRIDGE_ACP_FAKE_REQUIRE_AUTH", "1"), ("BRIDGE_ACP_FAKE_AUTH_METHODS", methods)]),
            None,
        );
        assert!(adapter.prepare_setup().is_err());
        assert!(matches!(adapter.descriptor().auth_state, AuthState::SignedOut));
        adapter.state.record_discovery(discover(adapter.receipt()));
        assert!(matches!(adapter.descriptor().auth_state, AuthState::SignedOut));
        assert!(!adapter.signed_in());
    }

    #[test]
    fn a_session_check_after_sign_in_proves_it() {
        let directory = tempfile::tempdir().unwrap();
        let adapter = RegistryAcpAdapter::idle(fake_receipt(directory.path(), &[]), None);
        adapter.state.record(Err(RegistryUnavailable::NeedsSignIn { methods: Vec::new() }));
        assert!(run_setup(adapter.receipt(), &adapter.state).is_ok());
        assert!(matches!(adapter.descriptor().auth_state, AuthState::SignedIn));
        assert!(adapter.signed_in());
        assert_eq!(adapter.problem(), None);
    }

    #[test]
    fn a_session_check_starts_the_agent_once() {
        let directory = tempfile::tempdir().unwrap();
        let adapter = RegistryAcpAdapter::idle(fake_receipt(directory.path(), &[]), None);
        adapter.prepare_setup().unwrap();
        let spawns = std::fs::read_to_string(directory.path().join("spawns.log")).unwrap();
        assert_eq!(spawns.lines().count(), 1, "{spawns}");
    }

    #[test]
    fn terminal_login_runs_the_chosen_method_and_keeps_bridges_path() {
        let directory = tempfile::tempdir().unwrap();
        let methods = r#"[{"id":"first","name":"First","type":"terminal","args":["--first"]},{"id":"second","name":"Second","type":"terminal","args":["--second"],"env":{"PATH":"/nowhere","MODE":"two"}}]"#;
        let adapter = RegistryAcpAdapter::idle(fake_receipt(directory.path(), &[("BRIDGE_ACP_FAKE_AUTH_METHODS", methods)]), None);
        adapter.prepare_setup().unwrap();
        assert_eq!(adapter.terminal_login(None).unwrap().args, vec!["--first".to_owned()]);
        let second = adapter.terminal_login(Some("second")).unwrap();
        assert_eq!(second.args, vec!["--second".to_owned()]);
        assert_eq!(second.env.get("MODE").map(String::as_str), Some("two"));
        assert_ne!(second.env.get("PATH").map(String::as_str), Some("/nowhere"));
        assert!(adapter.terminal_login(Some("missing")).is_err());
    }

    #[test]
    fn authenticate_refuses_terminal_and_unknown_methods_before_spawning() {
        let directory = tempfile::tempdir().unwrap();
        let methods = r#"[{"id":"tui","name":"Terminal","type":"terminal","args":["--login"]},{"id":"key","name":"API key","type":"env_var","vars":[{"name":"FAKE_KEY"}]}]"#;
        let adapter = RegistryAcpAdapter::idle(fake_receipt(directory.path(), &[("BRIDGE_ACP_FAKE_AUTH_METHODS", methods)]), None);
        adapter.prepare_setup().unwrap();
        let before = std::fs::read_to_string(directory.path().join("spawns.log")).unwrap().lines().count();
        assert!(adapter.authenticate("tui").unwrap_err().to_string().contains("in a terminal"));
        assert!(adapter.authenticate("key").unwrap_err().to_string().contains("FAKE_KEY"));
        assert!(adapter.authenticate("made-up").unwrap_err().to_string().contains("does not offer"));
        let after = std::fs::read_to_string(directory.path().join("spawns.log")).unwrap().lines().count();
        assert_eq!(before, after);
    }

    #[test]
    fn a_session_check_learns_each_models_thinking_levels() {
        let directory = tempfile::tempdir().unwrap();
        let config = per_model_thinking(directory.path());
        let config_dir = config.to_string_lossy().into_owned();
        let adapter = RegistryAcpAdapter::idle(
            fake_receipt(directory.path(), &[("BRIDGE_ACP_FAKE_CONFIG_DIR", &config_dir)]),
            None,
        );
        adapter.prepare_setup().unwrap();
        assert_eq!(levels(&adapter, "neon"), ["low", "medium", "high", "xhigh"]);
        assert_eq!(levels(&adapter, "carbon"), ["low", "medium", "high"]);
        assert_eq!(adapter.descriptor().default_model.as_deref(), Some("neon"));
        assert!(!adapter.checking(), "the wait ends with the check");
        assert_eq!(set_log(&config), ["model=carbon"], "only the models other than the current one are selected");
    }

    #[test]
    fn an_agent_without_a_thinking_selector_is_not_probed() {
        let directory = tempfile::tempdir().unwrap();
        let config = directory.path().join("config");
        std::fs::create_dir_all(&config).unwrap();
        std::fs::write(config.join("session.json"), Value::Array(vec![select("model", "model", "a", &["a", "b"])]).to_string()).unwrap();
        let config_dir = config.to_string_lossy().into_owned();
        let adapter = RegistryAcpAdapter::idle(
            fake_receipt(directory.path(), &[("BRIDGE_ACP_FAKE_CONFIG_DIR", &config_dir)]),
            None,
        );
        adapter.prepare_setup().unwrap();
        assert!(levels(&adapter, "b").is_empty());
        assert!(set_log(&config).is_empty());
    }

    #[test]
    fn start_applies_the_model_then_a_thinking_level_that_model_offers() {
        let directory = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let config = per_model_thinking(directory.path());
        let config_dir = config.to_string_lossy().into_owned();
        let adapter = RegistryAcpAdapter::idle(
            fake_receipt(directory.path(), &[("BRIDGE_ACP_FAKE_CONFIG_DIR", &config_dir)]),
            None,
        );
        let cwd = workspace.path().to_string_lossy().into_owned();
        let mut chosen = request(&cwd, None);
        chosen.model = Some("carbon");
        chosen.effort = Some("medium");
        adapter.start(chosen).unwrap().runtime.stop(ShutdownReason::Completed);
        assert_eq!(set_log(&config), ["model=carbon", "thinking_level=medium"]);

        std::fs::remove_file(config.join("set.log")).unwrap();
        let mut stale = request(&cwd, None);
        stale.model = Some("carbon");
        stale.effort = Some("xhigh");
        adapter.start(stale).unwrap().runtime.stop(ShutdownReason::Completed);
        assert_eq!(set_log(&config), ["model=carbon"]);
    }

    #[test]
    fn a_chat_session_keeps_the_thinking_levels_a_check_learned() {
        let directory = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let config = per_model_thinking(directory.path());
        let config_dir = config.to_string_lossy().into_owned();
        let adapter = RegistryAcpAdapter::idle(
            fake_receipt(directory.path(), &[("BRIDGE_ACP_FAKE_CONFIG_DIR", &config_dir)]),
            None,
        );
        adapter.prepare_setup().unwrap();
        let cwd = workspace.path().to_string_lossy().into_owned();
        adapter.start(request(&cwd, None)).unwrap().runtime.stop(ShutdownReason::Completed);
        assert_eq!(levels(&adapter, "carbon"), ["low", "medium", "high"]);
    }

    fn eventually(adapter: &RegistryAcpAdapter, done: impl Fn(&RegistryAcpAdapter) -> bool) {
        for _ in 0..400 {
            if done(adapter) {
                return;
            }
            thread::sleep(Duration::from_millis(25));
        }
        panic!("the adapter never settled");
    }

    #[test]
    fn a_first_start_with_nothing_remembered_learns_the_models_without_a_chat() {
        let directory = tempfile::tempdir().unwrap();
        let config = per_model_thinking(directory.path());
        let config_dir = config.to_string_lossy().into_owned();
        let receipt = fake_receipt(directory.path(), &[("BRIDGE_ACP_FAKE_CONFIG_DIR", &config_dir)]);

        let adapter = RegistryAcpAdapter::new(receipt.clone(), None);
        eventually(&adapter, |adapter| !adapter.descriptor().models.is_empty() && !adapter.checking());
        assert!(adapter.signed_in(), "the session that listed the models proves sign-in");
        assert_eq!(adapter.descriptor().default_model.as_deref(), Some("neon"));
        assert!(receipt.install_dir.join(REMEMBERED_MODELS_FILE).is_file(), "the next restart starts from them");
    }

    #[test]
    fn a_restart_with_remembered_models_opens_no_session() {
        let directory = tempfile::tempdir().unwrap();
        let config = per_model_thinking(directory.path());
        let config_dir = config.to_string_lossy().into_owned();
        let receipt = fake_receipt(directory.path(), &[("BRIDGE_ACP_FAKE_CONFIG_DIR", &config_dir)]);
        RegistryAcpAdapter::idle(receipt.clone(), None).prepare_setup().unwrap();
        let before = set_log(&config).len();

        let restarted = RegistryAcpAdapter::new(receipt, None);
        settled(&restarted);
        thread::sleep(Duration::from_millis(500));
        assert!(!restarted.checking() && !restarted.signed_in(), "remembered models need no session check");
        assert_eq!(set_log(&config).len(), before, "no model was switched to probe again");
    }

    #[test]
    fn a_restart_shows_the_models_the_last_session_proved_without_claiming_sign_in() {
        let directory = tempfile::tempdir().unwrap();
        let config = per_model_thinking(directory.path());
        let config_dir = config.to_string_lossy().into_owned();
        let receipt = fake_receipt(directory.path(), &[("BRIDGE_ACP_FAKE_CONFIG_DIR", &config_dir)]);
        RegistryAcpAdapter::idle(receipt.clone(), None).prepare_setup().unwrap();

        let restarted = RegistryAcpAdapter::new(receipt, None);
        settled(&restarted);
        assert_eq!(levels(&restarted, "carbon"), ["low", "medium", "high"]);
        assert_eq!(restarted.descriptor().default_model.as_deref(), Some("neon"));
        assert!(!restarted.signed_in(), "remembered models are not proof of a session");
    }

    #[test]
    fn image_turns_follow_the_agents_advertised_prompt_capability() {
        let directory = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let cwd = workspace.path().to_string_lossy().into_owned();
        let log = directory.path().join("wire.log");
        let log_path = log.to_string_lossy().into_owned();
        let image = bridge_protocol::messages::TurnImage {
            media_type: "image/png".into(),
            base64_data: "iVBORw0KGgo=".into(),
        };

        let plain = RegistryAcpAdapter::idle(fake_receipt(directory.path(), &[]), None);
        let mut started = plain.start(request(&cwd, None)).unwrap();
        assert!(!started.runtime.supports_images());
        let error = started
            .runtime
            .send_turn_with_images("describe this", crate::adapters::TurnContext::default(), std::slice::from_ref(&image))
            .unwrap_err()
            .to_string();
        assert!(error.contains("image attachments"), "{error}");
        started.runtime.stop(ShutdownReason::Completed);

        let capable = RegistryAcpAdapter::idle(
            fake_receipt(
                directory.path(),
                &[
                    ("BRIDGE_ACP_FAKE_PROMPT_IMAGES", "1"),
                    ("BRIDGE_ACP_FAKE_LOG", &log_path),
                ],
            ),
            None,
        );
        let mut started = capable.start(request(&cwd, None)).unwrap();
        assert!(started.runtime.supports_images());
        started
            .runtime
            .send_turn_with_images("describe this", crate::adapters::TurnContext::default(), &[image])
            .unwrap();
        let mut line = String::new();
        while started.reader.read_line(&mut line).unwrap() > 0 {
            let value: Value = serde_json::from_str(line.trim()).unwrap();
            let done = capable.normalize(&value).iter().any(|event| event.kind == "turn.completed");
            line.clear();
            if done {
                break;
            }
        }
        let wire = std::fs::read_to_string(&log).unwrap();
        assert!(wire.contains(r#""type":"image""#) && wire.contains(r#""mimeType":"image/png""#), "{wire}");
        started.runtime.stop(ShutdownReason::Completed);
    }

    #[test]
    fn interrupt_request_sends_session_cancel_without_the_runtime_lock() {
        let directory = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let cwd = workspace.path().to_string_lossy().into_owned();
        let log = directory.path().join("cancel.log");
        let log_path = log.to_string_lossy().into_owned();
        let adapter = RegistryAcpAdapter::idle(
            fake_receipt(directory.path(), &[("BRIDGE_ACP_FAKE_LOG", &log_path)]),
            None,
        );
        let mut started = adapter.start(request(&cwd, None)).unwrap();
        let cancel = started.runtime.interrupt_request().expect("ACP runtime exposes lock-free cancel");
        cancel().unwrap();
        for _ in 0..100 {
            if std::fs::read_to_string(&log).unwrap_or_default().contains("session/cancel") {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        let wire = std::fs::read_to_string(&log).unwrap_or_default();
        assert!(wire.contains("session/cancel"), "{wire}");
        started.runtime.stop(ShutdownReason::Completed);
    }

    #[test]
    fn env_var_auth_for_returns_primary_and_deduplicated_variables() {
        let none = vec![AcpAuthMethod {
            id: "oauth".into(),
            name: "OAuth".into(),
            description: None,
            kind: AcpAuthKind::Agent { terminal: None },
        }];
        assert_eq!(env_var_auth_for(&none), None);

        let mixed = vec![
            none[0].clone(),
            AcpAuthMethod {
                id: "k1".into(),
                name: "Key 1".into(),
                description: None,
                kind: AcpAuthKind::EnvVar { variables: vec![" ".into(), "PRIMARY_KEY".into(), "ALT_KEY".into()], link: None },
            },
            AcpAuthMethod {
                id: "k2".into(),
                name: "Key 2".into(),
                description: None,
                kind: AcpAuthKind::EnvVar { variables: vec!["ALT_KEY".into(), "EXTRA_KEY".into()], link: None },
            },
        ];
        assert_eq!(
            env_var_auth_for(&mixed),
            Some(("PRIMARY_KEY".into(), vec!["PRIMARY_KEY".into(), "ALT_KEY".into(), "EXTRA_KEY".into()]))
        );
    }
}
