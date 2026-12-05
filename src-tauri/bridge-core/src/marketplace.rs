use crate::{binary, BridgeError};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc::{self, Receiver},
    thread,
    time::{Duration, Instant},
};

mod discovery;

const CODEX_APP_CONNECTOR: &str = "app";
const MCP_CONNECTOR: &str = "mcp";
const CODEX_APP_SERVER_TIMEOUT: Duration = Duration::from_secs(75);
const CATALOG_LIST_TIMEOUT: Duration = Duration::from_secs(30);
const CLAUDE_MCP_STATUS_TIMEOUT: Duration = Duration::from_secs(20);
const CLAUDE_MCP_LOGIN_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_PLUGIN_LOGO_BYTES: u64 = 512 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MarketplaceProvider {
    Codex,
    Claude,
}

impl MarketplaceProvider {
    fn binary(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
        }
    }
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginVariant {
    pub provider: MarketplaceProvider,
    pub plugin_id: String,
    pub name: String,
    /// True when the provider listing carried no display name and `name` is
    /// only the provider id. The UI hides these until an app identity names
    /// them; it must never render the id as if it were a name.
    pub name_is_fallback: bool,
    pub description: Option<String>,
    pub marketplace: Option<String>,
    pub version: Option<String>,
    pub source: Option<String>,
    pub repository: Option<String>,
    pub icon_data_url: Option<String>,
    pub publisher: Option<String>,
    pub capabilities: Vec<String>,
    pub mcp_endpoint: Option<String>,
    pub connector_type: Option<String>,
    pub app_connector_ids: Vec<String>,
    pub installed: bool,
    pub enabled: bool,
    pub authentication_state: String,
    pub shared_auth_mechanism: Option<String>,
    pub portable_mcp: bool,
    pub compatibility_notes: Vec<String>,
    pub supported_actions: Vec<MarketplaceAction>,
    pub provider_metadata: Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCatalog {
    pub provider: MarketplaceProvider,
    pub available: bool,
    pub variants: Vec<PluginVariant>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceCatalog {
    pub providers: Vec<ProviderCatalog>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MarketplaceAction {
    Install,
    Enable,
    Disable,
    Update,
    Uninstall,
    Authenticate,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceActionResult {
    pub provider: MarketplaceProvider,
    pub plugin_id: String,
    pub action: MarketplaceAction,
    pub success: bool,
    pub message: String,
    pub error: Option<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceAppAuthState {
    pub provider: MarketplaceProvider,
    pub connector_id: String,
    pub display_name: Option<String>,
    /// Identity carried alongside the auth verdict so the UI can name rows
    /// whose provider listing only exposed an `app-<hex>` id. Never used for
    /// authentication decisions.
    pub description: Option<String>,
    pub icon_url: Option<String>,
    pub category: Option<String>,
    pub native_connector: bool,
    pub authentication_state: String,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeSdkConfiguration {
    pub plugins: Vec<String>,
    pub mcp_servers: BTreeMap<String, Value>,
    /// What `mcp list` said about each server's health: `Some(true)` connected,
    /// `Some(false)` failed or needing authentication, `None` when the line
    /// carried no verdict. A live session's own finding overrides the line
    /// in the connector cache (see [`CONNECTOR_SIGN_IN_HOLD`]). Advisory only — a briefing run still records the
    /// truth per source from its own tool results.
    pub connector_health: BTreeMap<String, Option<bool>>,
    pub diagnostics: Vec<CapabilityDiscoveryDiagnostic>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityDiscoveryDiagnostic {
    pub stage: String,
    pub status: String,
    pub message: String,
}

pub fn catalog() -> MarketplaceCatalog {
    MarketplaceCatalog {
        providers: std::thread::scope(|scope| {
            let handles = [MarketplaceProvider::Codex, MarketplaceProvider::Claude]
                .map(|provider| scope.spawn(move || provider_catalog(provider)));
            handles
                .into_iter()
                .filter_map(|handle| handle.join().ok())
                .collect()
        }),
    }
}

/// Which parts of Claude's own configuration a caller actually reads.
///
/// Discovery is two provider subprocesses, and each is expensive for its own
/// reason: `plugin list` walks the installed plugin tree, `mcp list` connects
/// to every configured connector and waits for its health verdict. A caller
/// that discards one of the two must not pay for it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ClaudeDiscovery {
    pub plugins: bool,
    pub connectors: bool,
}

impl ClaudeDiscovery {
    pub(crate) const PLUGINS: Self = Self { plugins: true, connectors: false };
    pub(crate) const CONNECTORS: Self = Self { plugins: false, connectors: true };

    /// Everything: what the settings, workflow and connector surfaces show.
    pub const ALL: Self = Self {
        plugins: true,
        connectors: true,
    };
}

pub fn claude_sdk_configuration() -> ClaudeSdkConfiguration {
    claude_sdk_configuration_for(ClaudeDiscovery::ALL)
}

/// Discovery for launches and the connector inventory. Each part can refresh
/// independently. Settings use the uncached read; workflow surfaces use
/// [`connectors_now`], which probes from a neutral folder.
pub fn cached_claude_sdk_configuration(discovery: ClaudeDiscovery) -> ClaudeSdkConfiguration {
    discovery_cache().get(discovery, claude_sdk_configuration_for)
}

fn discovery_cache() -> &'static discovery::DiscoveryCache {
    static CACHE: std::sync::OnceLock<discovery::DiscoveryCache> = std::sync::OnceLock::new();
    CACHE.get_or_init(discovery::DiscoveryCache::default)
}

/// The environment a discovery probe runs in: the chat account's, so `claude
/// plugin list` and `claude mcp list` describe that account's own folder, or
/// the daemon's own for the user's own login.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ProbeAccount {
    set: Vec<(&'static str, String)>,
    removed: Vec<&'static str>,
}

impl ProbeAccount {
    /// Only a Claude account changes what discovery sees.
    pub(crate) fn of(account: Option<&crate::provider_accounts::AccountLaunch>) -> Self {
        match account {
            Some(account) if account.harness() == "claude" => Self {
                set: account.set().map(|(name, value)| (name, value.to_owned())).collect(),
                removed: account.removed().to_vec(),
            },
            _ => Self::default(),
        }
    }

    fn is_own(&self) -> bool {
        self.set.is_empty() && self.removed.is_empty()
    }

    /// One cache entry per account folder.
    fn key(&self) -> String {
        self.set
            .iter()
            .find(|(name, _)| *name == "CLAUDE_CONFIG_DIR")
            .map(|(_, value)| value.clone())
            .unwrap_or_default()
    }

    fn apply(&self, command: &mut Command) {
        for name in &self.removed {
            command.env_remove(name);
        }
        for (name, value) in &self.set {
            command.env(name, value);
        }
    }
}

/// Discovery caches of extra accounts, by account folder. The own login keeps
/// [`discovery_cache`].
fn account_discovery_caches() -> &'static std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<discovery::DiscoveryCache>>> {
    static CACHES: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<discovery::DiscoveryCache>>>> =
        std::sync::OnceLock::new();
    CACHES.get_or_init(Default::default)
}

fn account_discovery_cache(key: &str) -> std::sync::Arc<discovery::DiscoveryCache> {
    account_discovery_caches()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .entry(key.to_owned())
        .or_default()
        .clone()
}

/// A change made through Bridge reaches every account at its next launch:
/// their entries are dropped, so the next one probes again.
fn forget_account_discovery() {
    account_discovery_caches().lock().unwrap_or_else(std::sync::PoisonError::into_inner).clear();
}

/// [`cached_claude_sdk_configuration`] for the account a chat runs on: an
/// extra account is probed in its own folder and cached apart, so its plugins
/// and connector health are its own.
pub fn cached_claude_sdk_configuration_on(
    discovery: ClaudeDiscovery,
    account: Option<&crate::provider_accounts::AccountLaunch>,
) -> ClaudeSdkConfiguration {
    let probe_account = ProbeAccount::of(account);
    if probe_account.is_own() {
        return cached_claude_sdk_configuration(discovery);
    }
    account_discovery_cache(&probe_account.key()).get(discovery, move |part| {
        match binary::resolve("claude") {
            Some(binary_path) => claude_sdk_configuration_at(&binary_path, part, CLAUDE_MCP_STATUS_TIMEOUT, None, &probe_account),
            None => claude_not_installed(),
        }
    })
}

pub(crate) fn warm_claude_discovery() {
    for part in [ClaudeDiscovery::PLUGINS, ClaudeDiscovery::CONNECTORS] {
        if let Err(error) = thread::Builder::new()
            .name("claude-discovery-warmup".into())
            .spawn(move || cached_claude_sdk_configuration(part))
        {
            eprintln!("bridge: could not start Claude discovery warm-up: {error}");
        }
    }
}

/// How long a connector answer counts as fresh for the surfaces a person acts
/// on (a workflow's save, its options, a draft, a run's pre-check). An older
/// answer is still returned at once and refreshed in the background.
pub const CONNECTOR_FRESH: Duration = Duration::from_secs(60);

/// How long an `mcp list` for the connector cache may take. Long, because
/// connecting to every configured server takes 15 to 25 s on a busy Mac and a
/// probe that times out has nothing to say.
pub const CONNECTOR_PROBE_TIMEOUT: Duration = Duration::from_secs(60);

/// How long a live session's "this connector needs sign-in" outranks what
/// `claude mcp list` says about it.
///
/// For claude.ai account connectors (Gmail and the other Google ones),
/// `claude mcp list` can print "Connected" while every real session reports
/// the server `needs-auth`. A workflow run learns the truth from its sidecar's
/// own `mcpServerStatus()` check, and [`ConnectorCache::mark_needs_sign_in`]
/// records it here so the editor, a draft and the next run's pre-check stop
/// calling the connector healthy. Only two things clear the mark, because only
/// they can see a fix: a live session that reports the server `connected`
/// (see [`ConnectorCache::mark_connected`]), or this much time passing. The time bound
/// exists because while the mark holds, the pre-check stops every run that
/// grants the connector, so no session would ever get to report it fixed.
/// Ten minutes keeps a frequent schedule from failing the same way on every
/// tick, and lets someone who has signed in again run it soon after. If the
/// connector is still broken, that run's sidecar check (which sends no turn
/// and spends nothing) marks it again.
pub const CONNECTOR_SIGN_IN_HOLD: Duration = Duration::from_secs(10 * 60);

/// The last connector answer and whether a refresh is under way.
#[derive(Default)]
pub struct ConnectorCache {
    answer: Option<(Instant, ClaudeSdkConfiguration)>,
    refreshing: bool,
    /// Servers a live session found needing sign-in, and when. Overlaid on
    /// every answer read out, so a probe that still says "Connected" does not
    /// undo them. In memory only: a restart forgets them, and the next run's
    /// own check finds the truth again.
    needs_sign_in: BTreeMap<String, Instant>,
}

/// Why a connector answer cannot be trusted, when it cannot: the probe failed
/// or timed out, so it lists nothing.
pub fn connector_answer_problem(configuration: &ClaudeSdkConfiguration) -> Option<String> {
    configuration
        .diagnostics
        .iter()
        .find(|diagnostic| diagnostic.stage == "mcp" || diagnostic.stage == "runtime")
        .map(|diagnostic| diagnostic.message.clone())
}

/// Whether a probe's answer can stand in for what Claude is configured with.
/// `mcp list` that failed or timed out reports no servers at all, and must not
/// replace a real answer: a busy Mac would otherwise flip every connector to
/// "not configured" until the next probe.
fn connector_answer_usable(configuration: &ClaudeSdkConfiguration) -> bool {
    !configuration
        .diagnostics
        .iter()
        .any(|diagnostic| diagnostic.stage == "mcp" || diagnostic.stage == "runtime")
}

impl ConnectorCache {
    /// The cached answer, and whether the caller should start a refresh.
    /// Claims the refresh so only one caller starts it.
    pub fn read(&mut self, now: Instant, fresh: Duration) -> (Option<ClaudeSdkConfiguration>, bool) {
        match &self.answer {
            Some((at, configuration)) => {
                // A failed answer is never fresh: the next read retries.
                let stale = now.saturating_duration_since(*at) >= fresh || !connector_answer_usable(configuration);
                let refresh = stale && !self.refreshing;
                if refresh {
                    self.refreshing = true;
                }
                (Some(self.overlay(configuration.clone(), now)), refresh)
            }
            None => (None, false),
        }
    }

    /// A live session found `server` needing sign-in at `at`: every answer
    /// read out reports it `Some(false)` until a live session reports it
    /// connected or [`CONNECTOR_SIGN_IN_HOLD`] passes.
    pub fn mark_needs_sign_in(&mut self, server: &str, at: Instant) {
        self.needs_sign_in.retain(|_, marked| at.saturating_duration_since(*marked) < CONNECTOR_SIGN_IN_HOLD);
        self.needs_sign_in.insert(server.to_owned(), at);
    }

    /// A live session reached `server`: its sign-in mark, if any, is gone.
    pub fn mark_connected(&mut self, server: &str) {
        self.needs_sign_in.remove(server);
    }

    /// `configuration` with every held sign-in mark applied. Only servers the
    /// answer lists change: one it no longer lists stays missing.
    fn overlay(&self, mut configuration: ClaudeSdkConfiguration, now: Instant) -> ClaudeSdkConfiguration {
        for (server, marked) in &self.needs_sign_in {
            if now.saturating_duration_since(*marked) >= CONNECTOR_SIGN_IN_HOLD {
                continue;
            }
            if let Some(health) = configuration.connector_health.get_mut(server) {
                *health = Some(false);
            }
        }
        configuration
    }

    /// Store a probe's answer. An unusable one keeps the previous answer (its
    /// age is left alone, so the next read retries) unless there is none yet.
    pub fn store(&mut self, configuration: ClaudeSdkConfiguration, at: Instant) {
        self.refreshing = false;
        if connector_answer_usable(&configuration) || self.answer.is_none() {
            self.answer = Some((at, configuration));
        }
    }

    /// A refresh ended without an answer (it panicked or was abandoned).
    pub fn release(&mut self) {
        self.refreshing = false;
    }

    /// Store a probe's answer and return what the cache now holds, without
    /// claiming a refresh: the caller has just probed, and a claim nobody
    /// serves would stop every later read from retrying (R4).
    pub fn settle(&mut self, configuration: ClaudeSdkConfiguration, at: Instant) -> ClaudeSdkConfiguration {
        self.store(configuration, at);
        self.answer(at).unwrap_or_default()
    }

    /// The cached answer, fresh or not, without claiming a refresh.
    pub fn answer(&self, now: Instant) -> Option<ClaudeSdkConfiguration> {
        self.answer.as_ref().map(|(_, answer)| self.overlay(answer.clone(), now))
    }
}

/// Change the connector cache every workflow surface reads: for writing back
/// what a live session found ([`ConnectorCache::mark_needs_sign_in`],
/// [`ConnectorCache::mark_connected`]), whatever `claude mcp list` says.
pub fn with_connector_cache<R>(change: impl FnOnce(&mut ConnectorCache) -> R) -> R {
    change(&mut connector_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner))
}

fn connector_cache() -> &'static std::sync::Mutex<ConnectorCache> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<ConnectorCache>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(ConnectorCache::default()))
}

/// Serialises cold probes, so callers racing an empty cache start one `mcp list`.
fn connector_probe_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

/// Claude's connectors as the person's own surfaces read them: the last answer
/// at once, refreshed in the background once older than [`CONNECTOR_FRESH`].
/// Only a cold cache probes inline. Saving a workflow used to wait 13 to 16 s
/// for `claude mcp list` on every save.
pub fn connectors_now() -> ClaudeSdkConfiguration {
    if let Some(answer) = connectors_peek() {
        return answer;
    }
    // Cold. Another caller may be probing already: wait for it, and probe
    // only if it left nothing behind.
    let _probe = connector_probe_lock().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(answer) = connector_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner).answer(Instant::now()) {
        return answer;
    }
    let configuration = connector_probe();
    connector_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner).settle(configuration, Instant::now())
}

/// The cached answer at any age, without ever probing inline: for a list or a
/// run's pre-check, which must not wait for `mcp list`. A stale or cold cache
/// starts a background refresh.
pub fn connectors_peek() -> Option<ClaudeSdkConfiguration> {
    let (answer, refresh) = connector_cache()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .read(Instant::now(), CONNECTOR_FRESH);
    if refresh {
        let spawned = std::thread::Builder::new().name("connector-refresh".into()).spawn(|| {
            let _probe = connector_probe_lock().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            let configuration = connector_probe();
            connector_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner).store(configuration, Instant::now());
        });
        if spawned.is_err() {
            connector_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner).release();
        }
    }
    answer
}

/// Probe now and store the answer: a person asked for it, or the cache is cold.
pub fn refresh_connectors() -> ClaudeSdkConfiguration {
    let _probe = connector_probe_lock().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let configuration = connector_probe();
    connector_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner).settle(configuration, Instant::now())
}

/// Fill the cache in the background at boot, so the first workflow save or
/// options read does not wait for `mcp list`.
pub fn warm_connectors() {
    // A thread that cannot start leaves the cache cold: the first reader
    // probes inline instead.
    if let Err(error) = std::thread::Builder::new().name("connector-warm".into()).spawn(|| {
        refresh_connectors();
    }) {
        eprintln!("bridge: connector warm-up did not start: {error}");
    }
}

/// Return the last connector answer and its age without starting a probe.
pub fn peek_claude_connectors() -> Option<(ClaudeSdkConfiguration, Duration)> {
    discovery_cache().peek_connectors()
}

/// Discover only the parts of Claude's configuration `discovery` asks for.
///
/// A chat launch keeps `plugins` (its sidecar is handed the enabled plugin
/// paths) and drops `connectors` — see `claude_adapter::sidecar_mcp_servers`
/// for why a chat is handed no explicit connector list. A briefing run is the
/// mirror image: it is handed connectors and no plugins.
pub fn claude_sdk_configuration_for(discovery: ClaudeDiscovery) -> ClaudeSdkConfiguration {
    claude_sdk_configuration_within(discovery, CLAUDE_MCP_STATUS_TIMEOUT)
}

/// [`claude_sdk_configuration_for`] with its own `mcp list` deadline: a probe
/// nobody waits on can afford a busy Mac's 20-plus seconds.
pub fn claude_sdk_configuration_within(discovery: ClaudeDiscovery, mcp_timeout: Duration) -> ClaudeSdkConfiguration {
    claude_sdk_configuration_from(discovery, mcp_timeout, None)
}

/// A folder with no Claude Code project state of its own, so `mcp list`
/// reports each connector as a workflow run (which starts in a fresh folder)
/// sees it, not as toggled for whatever directory Bridge happens to run in.
/// Claude Code keeps "disabled for this project" per directory.
fn neutral_probe_dir() -> Option<PathBuf> {
    let dir = std::env::temp_dir().join("bridge-connector-probe");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

/// The connector cache's probe: generous deadline, neutral folder.
fn connector_probe() -> ClaudeSdkConfiguration {
    claude_sdk_configuration_from(ClaudeDiscovery::ALL, CONNECTOR_PROBE_TIMEOUT, neutral_probe_dir().as_deref())
}

/// What a probe answers without a `claude` to ask: nothing, and why, so the
/// cache never holds it as a fresh, empty list.
fn claude_not_installed() -> ClaudeSdkConfiguration {
    ClaudeSdkConfiguration {
        diagnostics: vec![capability_diagnostic("runtime", "unavailable", "Claude CLI is not installed")],
        ..Default::default()
    }
}

fn claude_sdk_configuration_from(discovery: ClaudeDiscovery, mcp_timeout: Duration, cwd: Option<&Path>) -> ClaudeSdkConfiguration {
    let Some(binary_path) = binary::resolve("claude") else {
        return claude_not_installed();
    };
    claude_sdk_configuration_at(&binary_path, discovery, mcp_timeout, cwd, &ProbeAccount::default())
}

fn claude_sdk_configuration_at(
    binary_path: &Path,
    discovery: ClaudeDiscovery,
    mcp_timeout: Duration,
    cwd: Option<&Path>,
    account: &ProbeAccount,
) -> ClaudeSdkConfiguration {
    let mut diagnostics = Vec::new();
    let plugins = if !discovery.plugins {
        Vec::new()
    } else {
        match bounded_output_as(
            binary_path,
            &["plugin", "list", "--json"],
            CLAUDE_MCP_STATUS_TIMEOUT,
            None,
            account,
        ) {
            Ok(output) if output.status.success() => match enabled_plugin_paths(&output.stdout) {
                Ok(plugins) => plugins,
                Err(message) => {
                    diagnostics.push(capability_diagnostic("plugins", "malformed", &message));
                    Vec::new()
                }
            },
            Ok(_) => {
                diagnostics.push(capability_diagnostic(
                    "plugins",
                    "failed",
                    "Claude plugin discovery exited unsuccessfully",
                ));
                Vec::new()
            }
            Err(error) => {
                diagnostics.push(command_diagnostic("plugins", &error));
                Vec::new()
            }
        }
    };
    if !discovery.connectors {
        return ClaudeSdkConfiguration {
            plugins,
            diagnostics,
            ..Default::default()
        };
    }
    let mcp_list = match bounded_output_as(binary_path, &["mcp", "list"], mcp_timeout, cwd, account) {
        Ok(output) if output.status.success() => {
            let text = String::from_utf8_lossy(&output.stdout).into_owned();
            if !claude_mcp_output_is_recognized(&text) {
                diagnostics.push(capability_diagnostic(
                    "mcp",
                    "malformed",
                    "Claude MCP discovery output used an unrecognized format",
                ));
            }
            text
        }
        Ok(_) => {
            diagnostics.push(capability_diagnostic(
                "mcp",
                "failed",
                "Claude MCP discovery exited unsuccessfully",
            ));
            String::new()
        }
        Err(error) => {
            diagnostics.push(command_diagnostic("mcp", &error));
            String::new()
        }
    };
    ClaudeSdkConfiguration {
        plugins,
        mcp_servers: sdk_connector_configs(&mcp_list),
        connector_health: parse_claude_connector_health(&mcp_list),
        diagnostics,
    }
}

fn capability_diagnostic(stage: &str, status: &str, message: &str) -> CapabilityDiscoveryDiagnostic {
    CapabilityDiscoveryDiagnostic {
        stage: stage.into(),
        status: status.into(),
        message: message.chars().take(240).collect(),
    }
}

fn command_diagnostic(stage: &str, error: &BridgeError) -> CapabilityDiscoveryDiagnostic {
    let status = if error.to_string().contains("timed out") {
        "timed-out"
    } else {
        "failed"
    };
    capability_diagnostic(stage, status, &format!("Claude {stage} discovery {status}"))
}

fn enabled_plugin_paths(bytes: &[u8]) -> Result<Vec<String>, String> {
    let value = serde_json::from_slice::<Value>(bytes)
        .map_err(|_| "Claude plugin discovery returned invalid JSON".to_owned())?;
    Ok(candidate_objects(&value)
        .into_iter()
        .filter_map(Value::as_object)
        .filter(|plugin| bool_field(plugin, &["enabled", "isEnabled", "is_enabled"]))
        .filter_map(|plugin| string_field(plugin, &["installPath", "install_path"]))
        .filter(|path| Path::new(path).is_dir())
        .fold(Vec::new(), |mut paths, path| {
            if !paths.contains(&path) {
                paths.push(path);
            }
            paths
        }))
}

fn claude_mcp_output_is_recognized(output: &str) -> bool {
    let trimmed = output.trim();
    trimmed.is_empty()
        || trimmed.to_ascii_lowercase().contains("no mcp servers")
        || output.lines().any(|line| {
            let line = line.to_ascii_lowercase();
            line.contains("connected")
                || line.contains("needs authentication")
                || line.contains("failed to connect")
        })
        || !parse_claude_mcp_auth_states(output).is_empty()
        || !parse_claude_native_connector_configs(output).is_empty()
}

/// The native connectors a briefing run may be handed explicitly: only the
/// ones `mcp list` reported as connected.
///
/// Chat sessions get no explicit connector list at all — see
/// `claude_adapter::sidecar_mcp_servers` for why an SDK-scoped copy of a
/// claude.ai connector costs every turn a 30-second handshake. A briefing
/// runs under `strictMcpConfig` and needs the list, but a connector that
/// already needs authentication at discovery time can only stall it.
fn sdk_connector_configs(mcp_list: &str) -> BTreeMap<String, Value> {
    let health = parse_claude_connector_health(mcp_list);
    parse_claude_native_connector_configs(mcp_list)
        .into_iter()
        .filter(|(connector_id, _)| health.get(connector_id) == Some(&Some(true)))
        .collect()
}

fn provider_catalog(provider: MarketplaceProvider) -> ProviderCatalog {
    let Some(binary_path) = binary::resolve(provider.binary()) else {
        return ProviderCatalog {
            provider,
            available: false,
            variants: Vec::new(),
            error: Some(format!("{} CLI is not installed", provider.binary())),
        };
    };

    let commands: &[&[&str]] = match provider {
        MarketplaceProvider::Codex => &[["plugin", "list", "--available", "--json"].as_slice()],
        MarketplaceProvider::Claude => &[["plugin", "list", "--available", "--json"].as_slice()],
    };

    let mut variants = BTreeMap::<String, PluginVariant>::new();
    let mut failures = Vec::new();
    for args in commands {
        match bounded_output(&binary_path, args, CATALOG_LIST_TIMEOUT) {
            Ok(output) if output.status.success() => {
                match serde_json::from_slice::<Value>(&output.stdout) {
                    Ok(value) => {
                        for variant in parse_variants(provider, &value) {
                            variants
                                .entry(variant.plugin_id.clone())
                                .and_modify(|existing| merge_variant(existing, &variant))
                                .or_insert(variant);
                        }
                    }
                    Err(_) => failures.push(format!(
                        "{} returned non-JSON marketplace data",
                        provider.binary()
                    )),
                }
            }
            Ok(output) => {
                let detail = String::from_utf8_lossy(&output.stderr);
                failures.push(sanitize_error(if detail.trim().is_empty() {
                    "marketplace command failed"
                } else {
                    detail.trim()
                }));
            }
            Err(error) => failures.push(sanitize_error(&error.to_string())),
        }
    }

    ProviderCatalog {
        provider,
        available: true,
        variants: variants.into_values().collect(),
        error: (!failures.is_empty()).then(|| failures.join(" · ")),
    }
}

/// An identifier the provider echoed as if it were a name: `app-<hex>`.
fn looks_like_app_id(value: &str) -> bool {
    value.strip_prefix("app-").is_some_and(|suffix| {
        suffix.len() >= 16 && suffix.chars().all(|c| c.is_ascii_hexdigit())
    })
}

fn merge_variant(existing: &mut PluginVariant, incoming: &PluginVariant) {
    if existing.name_is_fallback && !incoming.name_is_fallback {
        existing.name = incoming.name.clone();
        existing.name_is_fallback = false;
        if existing.description.is_none() {
            existing.description = incoming.description.clone();
        }
    }
    existing.installed |= incoming.installed;
    existing.enabled |= incoming.enabled;
    if existing.authentication_state == "unknown" {
        existing.authentication_state = incoming.authentication_state.clone();
    }
    for capability in &incoming.capabilities {
        if !existing.capabilities.contains(capability) {
            existing.capabilities.push(capability.clone());
        }
    }
    for connector_id in &incoming.app_connector_ids {
        if !existing.app_connector_ids.contains(connector_id) {
            existing.app_connector_ids.push(connector_id.clone());
        }
    }
    if incoming.connector_type.as_deref() == Some(CODEX_APP_CONNECTOR) {
        existing.connector_type = incoming.connector_type.clone();
        existing.portable_mcp = false;
        existing.compatibility_notes = incoming.compatibility_notes.clone();
    } else if existing.connector_type.is_none() && incoming.connector_type.is_some() {
        existing.connector_type = incoming.connector_type.clone();
    }
}

fn parse_variants(provider: MarketplaceProvider, root: &Value) -> Vec<PluginVariant> {
    candidate_objects(root)
        .into_iter()
        .filter_map(|value| parse_variant(provider, value))
        .collect()
}

fn candidate_objects(value: &Value) -> Vec<&Value> {
    match value {
        Value::Array(items) => items.iter().filter(|item| item.is_object()).collect(),
        Value::Object(map) => {
            let mut candidates = Vec::new();
            for key in [
                "plugins",
                "items",
                "entries",
                "available",
                "installed",
                "marketplaces",
            ] {
                if let Some(Value::Array(items)) = map.get(key) {
                    candidates.extend(items.iter().filter(|item| item.is_object()));
                }
            }
            if candidates.is_empty() {
                vec![value]
            } else {
                candidates
            }
        }
        _ => Vec::new(),
    }
}

fn parse_variant(provider: MarketplaceProvider, value: &Value) -> Option<PluginVariant> {
    let object = value.as_object()?;
    let plugin_id = string_field(object, &["id", "pluginId", "plugin_id", "name"])?;
    let base_id = plugin_id.split('@').next().unwrap_or(plugin_id.as_str());
    // Codex listings echo the id into `name` (`name: "app-<hex>"`); a slug
    // that repeats the id's base ("browser@openai-bundled") is still a name.
    let display_name = string_field(object, &["displayName", "display_name", "title", "name"])
        .filter(|name| name != &plugin_id && !(name.as_str() == base_id && looks_like_app_id(name)));
    let name_is_fallback = display_name.is_none();
    let name = display_name.unwrap_or_else(|| plugin_id.clone());
    let mut connector_type = string_field(
        object,
        &["connectorType", "connector_type", "transport", "type"],
    );
    let mut mcp_endpoint = string_field(
        object,
        &[
            "mcpEndpoint",
            "mcp_endpoint",
            "serverUrl",
            "server_url",
            "url",
        ],
    );
    let capabilities = object
        .get("capabilities")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let authentication_state = string_field(
        object,
        &[
            "authenticationState",
            "authentication_state",
            "authStatus",
            "auth_status",
        ],
    )
    .unwrap_or_else(|| "unknown".into())
    .to_lowercase();
    let shared_auth_mechanism = string_field(
        object,
        &[
            "sharedAuthMechanism",
            "shared_auth_mechanism",
            "credentialSource",
            "credential_source",
        ],
    );
    let source = source_value(object);
    let app_connector_ids = match provider {
        MarketplaceProvider::Codex => plugin_app_connector_ids(source.as_deref()),
        MarketplaceProvider::Claude => {
            let (ids, endpoint) = claude_plugin_connectors(&plugin_id, object);
            if mcp_endpoint.is_none() {
                mcp_endpoint = endpoint;
            }
            ids
        }
    };
    if !app_connector_ids.is_empty() {
        connector_type = Some(if provider == MarketplaceProvider::Codex {
            CODEX_APP_CONNECTOR.into()
        } else {
            "connector".into()
        });
    } else if connector_type.is_none() && mcp_endpoint.is_some() {
        connector_type = Some(MCP_CONNECTOR.into());
    }
    // Remote app rows carry no connector metadata, only the id. Classifying
    // them here lets authentication route to the app installer that opens the
    // provider's authorization page, and lets the UI offer Connect at all.
    if connector_type.is_none()
        && provider == MarketplaceProvider::Codex
        && looks_like_app_id(base_id)
    {
        connector_type = Some(CODEX_APP_CONNECTOR.into());
    }
    let provider_specific = connector_type.as_deref().is_some_and(|kind| {
        matches!(
            kind.to_lowercase().as_str(),
            "app" | "connector" | "hosted_connector" | "hosted-connector"
        )
    });
    let repository = string_field(
        object,
        &["repository", "repositoryUrl", "repository_url", "repo"],
    )
    .or_else(|| source_url(object));
    let icon_data_url = plugin_logo_data_url(provider, object, source.as_deref());

    Some(PluginVariant {
        provider,
        plugin_id,
        name,
        name_is_fallback,
        description: string_field(object, &["description", "summary"]),
        marketplace: string_field(
            object,
            &["marketplace", "marketplaceName", "marketplace_name"],
        ),
        version: string_field(object, &["version"]),
        source,
        repository,
        icon_data_url,
        publisher: string_field(object, &["publisher", "author", "owner"]),
        capabilities,
        mcp_endpoint: mcp_endpoint.clone(),
        connector_type,
        app_connector_ids,
        installed: bool_field(object, &["installed", "isInstalled", "is_installed"])
            || (provider == MarketplaceProvider::Claude
                && string_field(object, &["installPath", "install_path"]).is_some()),
        enabled: bool_field(object, &["enabled", "isEnabled", "is_enabled"]),
        authentication_state,
        shared_auth_mechanism,
        portable_mcp: mcp_endpoint.is_some() && !provider_specific,
        compatibility_notes: if provider_specific {
            vec!["Provider-specific connector; conversion is not supported".into()]
        } else {
            Vec::new()
        },
        supported_actions: supported_actions(provider),
        provider_metadata: redact_sensitive_json(value),
    })
}

fn plugin_logo_data_url(
    provider: MarketplaceProvider,
    object: &serde_json::Map<String, Value>,
    source: Option<&str>,
) -> Option<String> {
    let root = match provider {
        MarketplaceProvider::Codex => source
            .filter(|value| !value.contains("://"))
            .map(PathBuf::from),
        MarketplaceProvider::Claude => string_field(object, &["installPath", "install_path"])
            .map(PathBuf::from)
            .or_else(|| {
                source
                    .filter(|value| !value.contains("://"))
                    .map(PathBuf::from)
            }),
    }?;
    let manifest_path = [".codex-plugin/plugin.json", ".claude-plugin/plugin.json"]
        .into_iter()
        .map(|relative| root.join(relative))
        .find(|path| path.is_file())?;
    let manifest: Value = serde_json::from_slice(&fs::read(manifest_path).ok()?).ok()?;
    let interface = manifest.get("interface").and_then(Value::as_object)?;
    let relative = string_field(interface, &["logoDark", "logo", "composerIcon"])?;
    let canonical_root = root.canonicalize().ok()?;
    let logo_path = root.join(relative).canonicalize().ok()?;
    if !logo_path.starts_with(&canonical_root) {
        return None;
    }
    let mime = match logo_path
        .extension()?
        .to_str()?
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        _ => return None,
    };
    if fs::metadata(&logo_path).ok()?.len() > MAX_PLUGIN_LOGO_BYTES {
        return None;
    }
    let encoded = BASE64.encode(fs::read(logo_path).ok()?);
    Some(format!("data:{mime};base64,{encoded}"))
}

fn plugin_app_connector_ids(source: Option<&str>) -> Vec<String> {
    let Some(source) = source.filter(|value| !value.contains("://")) else {
        return Vec::new();
    };
    let Ok(contents) = fs::read(Path::new(source).join(".app.json")) else {
        return Vec::new();
    };
    serde_json::from_slice::<Value>(&contents)
        .ok()
        .and_then(|value| value.get("apps").and_then(Value::as_object).cloned())
        .map(|apps| {
            apps.values()
                .filter_map(|app| app.get("id").and_then(Value::as_str))
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn claude_plugin_connectors(
    plugin_id: &str,
    object: &serde_json::Map<String, Value>,
) -> (Vec<String>, Option<String>) {
    let plugin_name = plugin_id.split('@').next().unwrap_or(plugin_id);
    let Some(servers) = object.get("mcpServers").and_then(Value::as_object) else {
        return (Vec::new(), None);
    };
    let ids = servers
        .keys()
        .map(|server_name| format!("plugin:{plugin_name}:{server_name}"))
        .collect();
    let endpoint = (servers.len() == 1)
        .then(|| servers.values().next())
        .flatten()
        .and_then(Value::as_object)
        .and_then(|server| string_field(server, &["url"]));
    (ids, endpoint)
}

fn string_field(map: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| map.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

fn bool_field(map: &serde_json::Map<String, Value>, keys: &[&str]) -> bool {
    keys.iter()
        .find_map(|key| map.get(*key).and_then(Value::as_bool))
        .unwrap_or(false)
}

fn source_value(map: &serde_json::Map<String, Value>) -> Option<String> {
    string_field(map, &["source", "sourceUrl", "source_url"]).or_else(|| {
        map.get("source")
            .and_then(Value::as_object)
            .and_then(|source| string_field(source, &["url", "path", "source"]))
    })
}

fn source_url(map: &serde_json::Map<String, Value>) -> Option<String> {
    map.get("source")
        .and_then(Value::as_object)
        .and_then(|source| string_field(source, &["url"]))
}

fn supported_actions(provider: MarketplaceProvider) -> Vec<MarketplaceAction> {
    match provider {
        MarketplaceProvider::Codex => vec![
            MarketplaceAction::Install,
            MarketplaceAction::Update,
            MarketplaceAction::Uninstall,
            MarketplaceAction::Authenticate,
        ],
        MarketplaceProvider::Claude => vec![
            MarketplaceAction::Install,
            MarketplaceAction::Enable,
            MarketplaceAction::Disable,
            MarketplaceAction::Update,
            MarketplaceAction::Uninstall,
            MarketplaceAction::Authenticate,
        ],
    }
}

fn action_args(
    provider: MarketplaceProvider,
    action: MarketplaceAction,
    plugin_id: &str,
    marketplace: Option<&str>,
    connector_type: Option<&str>,
) -> Result<Vec<String>, String> {
    if action == MarketplaceAction::Authenticate {
        let auth_target = plugin_id.split('@').next().unwrap_or(plugin_id);
        return match provider {
            MarketplaceProvider::Codex if connector_type == Some(MCP_CONNECTOR) => {
                Ok(vec!["mcp".into(), "login".into(), auth_target.into()])
            }
            MarketplaceProvider::Codex if connector_type == Some(CODEX_APP_CONNECTOR) => Err(
                "Codex app connectors must be authorized in the native Codex plugin surface".into(),
            ),
            MarketplaceProvider::Codex => {
                Err("No supported Codex authentication route was found for this plugin".into())
            }
            MarketplaceProvider::Claude
                if plugin_id.starts_with("plugin:") || plugin_id.starts_with("claude.ai ") =>
            {
                Ok(vec!["mcp".into(), "login".into(), plugin_id.into()])
            }
            MarketplaceProvider::Claude => {
                Err("No supported Claude connector authentication route was found".into())
            }
        };
    }
    let has_marketplace = plugin_id.contains('@');
    let selector = if has_marketplace {
        plugin_id.to_owned()
    } else if let Some(marketplace) = marketplace.filter(|value| !value.trim().is_empty()) {
        format!("{plugin_id}@{marketplace}")
    } else {
        plugin_id.to_owned()
    };
    match provider {
        MarketplaceProvider::Codex => match action {
            MarketplaceAction::Update => Ok(vec![
                "plugin".into(),
                "add".into(),
                selector,
                "--json".into(),
            ]),
            MarketplaceAction::Install | MarketplaceAction::Uninstall => {
                Err("Codex plugin installation state is managed through app-server".into())
            }
            MarketplaceAction::Enable | MarketplaceAction::Disable => {
                Err("This Codex CLI does not expose per-plugin enable or disable commands".into())
            }
            MarketplaceAction::Authenticate => unreachable!(),
        },
        MarketplaceProvider::Claude => {
            Ok(vec!["plugin".into(), action_name(action).into(), selector])
        }
    }
}

fn action_name(action: MarketplaceAction) -> &'static str {
    match action {
        MarketplaceAction::Install => "install",
        MarketplaceAction::Enable => "enable",
        MarketplaceAction::Disable => "disable",
        MarketplaceAction::Update => "update",
        MarketplaceAction::Uninstall => "uninstall",
        MarketplaceAction::Authenticate => "authenticate",
    }
}

pub fn execute_action(
    provider: MarketplaceProvider,
    plugin_id: &str,
    marketplace: Option<&str>,
    action: MarketplaceAction,
) -> Result<MarketplaceActionResult, BridgeError> {
    let plugin_id = plugin_id.trim();
    let native_claude_connector = provider == MarketplaceProvider::Claude
        && action == MarketplaceAction::Authenticate
        && plugin_id.starts_with("claude.ai ");
    if plugin_id.is_empty()
        || plugin_id.starts_with('-')
        || (!native_claude_connector && plugin_id.chars().any(char::is_whitespace))
    {
        return Err(BridgeError::Invalid("Invalid provider plugin ID".into()));
    }
    let binary_path = binary::resolve(provider.binary()).ok_or_else(|| {
        BridgeError::Adapter(format!("{} CLI is not installed", provider.binary()))
    })?;
    let auth_variant = (action == MarketplaceAction::Authenticate)
        .then(|| {
            provider_catalog(provider)
                .variants
                .into_iter()
                .find(|variant| variant.plugin_id == plugin_id)
        })
        .flatten();
    let connector_type = auth_variant
        .as_ref()
        .and_then(|variant| variant.connector_type.clone());
    if provider == MarketplaceProvider::Codex {
        if action == MarketplaceAction::Install
            || (action == MarketplaceAction::Authenticate
                && connector_type.as_deref() == Some(CODEX_APP_CONNECTOR))
        {
            return codex_plugin_install(&binary_path, plugin_id, marketplace, action);
        }
        if action == MarketplaceAction::Uninstall {
            return codex_plugin_uninstall(&binary_path, plugin_id);
        }
    }
    if provider == MarketplaceProvider::Claude && action == MarketplaceAction::Authenticate {
        let connector_id = if plugin_id.starts_with("plugin:") || native_claude_connector {
            plugin_id.to_owned()
        } else {
            let variant = auth_variant.ok_or_else(|| {
                BridgeError::Adapter(
                    "Claude plugin is not installed or has no discoverable connectors".into(),
                )
            })?;
            preferred_claude_connector(&binary_path, &variant.app_connector_ids)?
        };
        let result = claude_connector_authenticate(&binary_path, plugin_id, &connector_id)?;
        if result.success {
            forget_account_discovery();
            discovery_cache().refresh_after_change(
                ClaudeDiscovery::CONNECTORS,
                claude_sdk_configuration_for,
            );
        }
        return Ok(result);
    }
    let args = action_args(
        provider,
        action,
        plugin_id,
        marketplace,
        connector_type.as_deref(),
    )
    .map_err(BridgeError::Adapter)?;
    let output = Command::new(binary_path).args(&args).output()?;
    let stdout = sanitize_error(String::from_utf8_lossy(&output.stdout).trim());
    let stderr = sanitize_error(String::from_utf8_lossy(&output.stderr).trim());
    let success = output.status.success();
    if success && provider == MarketplaceProvider::Claude {
        forget_account_discovery();
        discovery_cache().refresh_after_change(ClaudeDiscovery::ALL, claude_sdk_configuration_for);
    }
    Ok(MarketplaceActionResult {
        provider,
        plugin_id: plugin_id.into(),
        action,
        success,
        message: if stdout.is_empty() {
            if success {
                format!("{} completed", action_name(action))
            } else {
                format!("{} failed", action_name(action))
            }
        } else {
            stdout
        },
        error: (!success).then_some(if stderr.is_empty() {
            "Provider command failed".into()
        } else {
            stderr
        }),
    })
}

fn preferred_claude_connector(
    binary_path: &Path,
    connector_ids: &[String],
) -> Result<String, BridgeError> {
    if connector_ids.is_empty() {
        return Err(BridgeError::Adapter(
            "This Claude plugin does not declare an MCP connector".into(),
        ));
    }
    let states = bounded_output(binary_path, &["mcp", "list"], CLAUDE_MCP_STATUS_TIMEOUT)
        .ok()
        .filter(|output| output.status.success())
        .map(|output| parse_claude_mcp_auth_states(&String::from_utf8_lossy(&output.stdout)))
        .unwrap_or_default();
    Ok(connector_ids
        .iter()
        .find(|connector_id| {
            states.iter().any(|state| {
                state.connector_id == connector_id.as_str()
                    && state.authentication_state == "required"
            })
        })
        .unwrap_or(&connector_ids[0])
        .clone())
}

fn claude_connector_authenticate(
    binary_path: &Path,
    plugin_id: &str,
    connector_id: &str,
) -> Result<MarketplaceActionResult, BridgeError> {
    let output = bounded_output(
        binary_path,
        &["mcp", "login", connector_id],
        CLAUDE_MCP_LOGIN_TIMEOUT,
    )?;
    let success = output.status.success();
    let stderr = sanitize_error(String::from_utf8_lossy(&output.stderr).trim());
    Ok(MarketplaceActionResult {
        provider: MarketplaceProvider::Claude,
        plugin_id: plugin_id.into(),
        action: MarketplaceAction::Authenticate,
        success,
        message: if success {
            "Connected in Claude Code".into()
        } else {
            "Claude Code authentication did not complete".into()
        },
        error: (!success).then_some(if stderr.is_empty() {
            "Claude Code authentication did not complete".into()
        } else {
            stderr
        }),
    })
}

fn codex_plugin_install(
    binary_path: &Path,
    plugin_id: &str,
    marketplace: Option<&str>,
    action: MarketplaceAction,
) -> Result<MarketplaceActionResult, BridgeError> {
    let plugin_name = plugin_id.split('@').next().unwrap_or(plugin_id);
    let marketplace_name = marketplace
        .filter(|value| !value.trim().is_empty())
        .or_else(|| plugin_id.split_once('@').map(|(_, value)| value));
    let marketplace_path = marketplace_name
        .and_then(|name| codex_marketplace_path(binary_path, name))
        .map(|path| path.to_string_lossy().into_owned());
    let params = match marketplace_path {
        Some(path) => serde_json::json!({
            "pluginName": plugin_name,
            "marketplacePath": path,
            "remoteMarketplaceName": null,
        }),
        None => serde_json::json!({
            "pluginName": plugin_name,
            "marketplacePath": null,
            "remoteMarketplaceName": marketplace_name,
        }),
    };
    let result = codex_app_server_request(binary_path, "plugin/install", params)?;
    let authorization_urls = result
        .get("appsNeedingAuth")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|app| app.get("installUrl").and_then(Value::as_str))
        .filter(|url| url.starts_with("https://"))
        .map(str::to_owned)
        .collect::<Vec<_>>();
    if !authorization_urls.is_empty() {
        open_authorization_urls(&authorization_urls)?;
    }
    Ok(MarketplaceActionResult {
        provider: MarketplaceProvider::Codex,
        plugin_id: plugin_id.into(),
        action,
        success: true,
        message: if authorization_urls.is_empty() {
            "Installed in Codex; no additional authorization is required".into()
        } else {
            "Installed in Codex; finish authorization in the browser window that opened".into()
        },
        error: None,
    })
}

fn codex_plugin_uninstall(
    binary_path: &Path,
    plugin_id: &str,
) -> Result<MarketplaceActionResult, BridgeError> {
    codex_app_server_request(
        binary_path,
        "plugin/uninstall",
        serde_json::json!({"pluginId": plugin_id}),
    )?;
    Ok(MarketplaceActionResult {
        provider: MarketplaceProvider::Codex,
        plugin_id: plugin_id.into(),
        action: MarketplaceAction::Uninstall,
        success: true,
        message: "Uninstalled from Codex".into(),
        error: None,
    })
}

fn codex_marketplace_path(binary_path: &Path, marketplace: &str) -> Option<PathBuf> {
    let output = Command::new(binary_path)
        .args(["plugin", "marketplace", "list", "--json"])
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let value = serde_json::from_slice::<Value>(&output.stdout).ok()?;
    let root = value
        .get("marketplaces")?
        .as_array()?
        .iter()
        .find(|entry| entry.get("name").and_then(Value::as_str) == Some(marketplace))?
        .get("root")?
        .as_str()?;
    let path = Path::new(root).join(".agents/plugins/marketplace.json");
    path.is_file().then_some(path)
}

pub fn app_auth_states() -> Result<Vec<MarketplaceAppAuthState>, BridgeError> {
    let mut states = Vec::new();
    let mut provider_available = false;
    if let Some(binary_path) = crate::codex_adapter::resolve_runtime() {
        provider_available = true;
        if let Ok(result) = codex_app_server_request(
            &binary_path,
            "app/list",
            serde_json::json!({"forceRefetch": true}),
        ) {
            states.extend(parse_app_auth_states(&result));
        }
    }
    if let Some(binary_path) = binary::resolve("claude") {
        provider_available = true;
        if let Ok(output) =
            bounded_output(&binary_path, &["mcp", "list"], CLAUDE_MCP_STATUS_TIMEOUT)
        {
            if output.status.success() {
                states.extend(parse_claude_mcp_auth_states(&String::from_utf8_lossy(
                    &output.stdout,
                )));
            }
        }
    }
    if provider_available {
        Ok(states)
    } else {
        Err(BridgeError::Adapter(
            "Neither Codex nor Claude CLI is installed".into(),
        ))
    }
}

fn parse_app_auth_states(result: &Value) -> Vec<MarketplaceAppAuthState> {
    result
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|app| {
            let connector_id = app.get("id")?.as_str()?.trim();
            if connector_id.is_empty() {
                return None;
            }
            let state = match app.get("isAccessible").and_then(Value::as_bool) {
                Some(true) => "connected",
                Some(false) if app.get("installUrl").and_then(Value::as_str).is_some() => {
                    "required"
                }
                _ => return None,
            };
            Some(MarketplaceAppAuthState {
                provider: MarketplaceProvider::Codex,
                connector_id: connector_id.into(),
                display_name: codex_app_name(app),
                description: codex_app_description(app),
                icon_url: codex_app_icon_url(app),
                category: codex_app_category(app),
                native_connector: false,
                authentication_state: state.into(),
            })
        })
        .collect()
}

/// The app directory entry's own name — the identity the plugin listing
/// omitted. Codes like `app-<hex>@openai-curated-remote` join to this by the
/// id `<hex>`.
fn codex_app_name(app: &Value) -> Option<String> {
    string_field(
        app.as_object()?,
        &["name", "displayName", "display_name", "title"],
    )
}

fn codex_app_description(app: &Value) -> Option<String> {
    string_field(app.as_object()?, &["description", "summary"])
}

fn codex_app_icon_url(app: &Value) -> Option<String> {
    let assets = app.get("iconAssets").and_then(Value::as_object);
    let dark_assets = app.get("iconDarkAssets").and_then(Value::as_object);
    let mut candidates = Vec::new();
    for source in [assets, dark_assets].into_iter().flatten() {
        for key in ["256_square", "original"] {
            if let Some(value) = source.get(key) {
                candidates.push(value);
            }
        }
    }
    if let Some(logo) = app.get("logoUrl") {
        candidates.push(logo);
    }
    candidates
        .into_iter()
        .filter_map(Value::as_str)
        .map(str::trim)
        .find(|url| url.starts_with("https://"))
        .map(str::to_owned)
}

fn codex_app_category(app: &Value) -> Option<String> {
    app.get("appMetadata")
        .and_then(|metadata| metadata.get("categories"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .find(|value| !value.is_empty())
        .map(str::to_owned)
}

fn parse_claude_mcp_auth_states(output: &str) -> Vec<MarketplaceAppAuthState> {
    output
        .lines()
        .filter_map(|line| {
            let authentication_state = if line.contains("- ✔ Connected") {
                "connected"
            } else if line.contains("- ! Needs authentication") {
                "required"
            } else {
                return None;
            };
            let endpoint_index = line.find("https://").or_else(|| line.find("http://"))?;
            let connector_id = line[..endpoint_index].trim().trim_end_matches(':').trim();
            if connector_id.is_empty() {
                return None;
            }
            let native_connector = connector_id.starts_with("claude.ai ");
            Some(MarketplaceAppAuthState {
                provider: MarketplaceProvider::Claude,
                connector_id: connector_id.into(),
                display_name: native_connector
                    .then(|| connector_id.trim_start_matches("claude.ai ").to_owned()),
                description: None,
                icon_url: None,
                category: None,
                native_connector,
                authentication_state: authentication_state.into(),
            })
        })
        .collect()
}

/// The health verdict `mcp list` prints at the end of each server line, keyed
/// by the same connector ids `parse_claude_native_connector_configs` keeps.
/// The CLI's vocabulary: `✓ Connected`, `✗ Failed to connect`,
/// `⚠ Needs authentication`. A line saying none of these carries no verdict.
fn parse_claude_connector_health(output: &str) -> BTreeMap<String, Option<bool>> {
    parse_claude_native_connector_configs(output)
        .into_keys()
        .map(|connector_id| {
            let verdict = output
                .lines()
                .find(|line| line.trim_start().starts_with(&connector_id))
                .map(str::to_lowercase)
                .and_then(|line| {
                    // Failure markers first: "failed to connect" must never
                    // read as connected off a substring.
                    if line.contains('✗')
                        || line.contains('⚠')
                        || line.contains("failed")
                        || line.contains("needs authentication")
                    {
                        Some(false)
                    } else if line.contains('✓') || line.contains('✔') || line.contains("connected") {
                        Some(true)
                    } else {
                        None
                    }
                });
            (connector_id, verdict)
        })
        .collect()
}

fn parse_claude_native_connector_configs(output: &str) -> BTreeMap<String, Value> {
    output
        .lines()
        .filter_map(|line| {
            let endpoint_index = line.find("https://")?;
            let connector_id = line[..endpoint_index].trim().trim_end_matches(':').trim();
            if !connector_id.starts_with("claude.ai ") {
                return None;
            }
            let endpoint = line[endpoint_index..].split_whitespace().next()?;
            Some((
                connector_id.to_owned(),
                serde_json::json!({"type": "http", "url": endpoint}),
            ))
        })
        .collect()
}

pub(crate) fn bounded_output(
    binary_path: &Path,
    args: &[&str],
    timeout: Duration,
) -> Result<std::process::Output, BridgeError> {
    bounded_output_in(binary_path, args, timeout, None)
}

/// [`bounded_output`] run from `cwd`, when one is given.
pub(crate) fn bounded_output_in(
    binary_path: &Path,
    args: &[&str],
    timeout: Duration,
    cwd: Option<&Path>,
) -> Result<std::process::Output, BridgeError> {
    bounded_output_as(binary_path, args, timeout, cwd, &ProbeAccount::default())
}

/// [`bounded_output_in`] in an account's environment.
pub(crate) fn bounded_output_as(
    binary_path: &Path,
    args: &[&str],
    timeout: Duration,
    cwd: Option<&Path>,
    account: &ProbeAccount,
) -> Result<std::process::Output, BridgeError> {
    let mut command = Command::new(binary_path);
    binary::hydrate_command_path(&mut command);
    account.apply(&mut command);
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::adapters::configure_process_group(&mut command);
    let mut child = command.spawn()?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| BridgeError::Adapter("Provider command stdout unavailable".into()))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| BridgeError::Adapter("Provider command stderr unavailable".into()))?;
    let stdout_reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).map(|_| bytes)
    });
    let stderr_reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        stderr.read_to_end(&mut bytes).map(|_| bytes)
    });
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait()? {
            let stdout = stdout_reader
                .join()
                .map_err(|_| BridgeError::Adapter("Provider stdout reader failed".into()))??;
            let stderr = stderr_reader
                .join()
                .map_err(|_| BridgeError::Adapter("Provider stderr reader failed".into()))??;
            return Ok(std::process::Output {
                status,
                stdout,
                stderr,
            });
        }
        if Instant::now() >= deadline {
            let _ = crate::adapters::terminate_process_group(child.id());
            let _ = child.kill();
            let _ = child.wait();
            let _ = stdout_reader.join();
            let _ = stderr_reader.join();
            return Err(BridgeError::Adapter(format!(
                "{} command timed out",
                binary_path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or("Provider")
            )));
        }
        thread::sleep(Duration::from_millis(25));
    }
}

fn codex_app_server_request(
    binary_path: &Path,
    method: &str,
    params: Value,
) -> Result<Value, BridgeError> {
    let mut command = crate::adapters::supervised_command(
        binary_path,
        ["app-server", "--listen", "stdio://"],
    );
    binary::hydrate_command_path(&mut command);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    crate::adapters::configure_process_group(&mut command);
    let mut child = command.spawn()?;
    let result = (|| {
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| BridgeError::Adapter("Codex app-server stdin unavailable".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| BridgeError::Adapter("Codex app-server stdout unavailable".into()))?;
        let (sender, receiver) = mpsc::channel();
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut line = String::new();
                match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        let frame = serde_json::from_str::<Value>(line.trim())
                            .map_err(|_| "Codex app-server returned an invalid frame".to_owned());
                        if sender.send(frame).is_err() {
                            break;
                        }
                    }
                    Err(_) => {
                        let _ = sender.send(Err("Codex app-server output closed".into()));
                        break;
                    }
                }
            }
        });
        let deadline = Instant::now() + CODEX_APP_SERVER_TIMEOUT;
        write_app_server_frame(
            &mut stdin,
            &serde_json::json!({
                "method": "initialize",
                "id": 1,
                "params": {
                    "clientInfo": {"name": "bridge", "title": "Bridge", "version": env!("CARGO_PKG_VERSION")},
                    "capabilities": {"experimentalApi": true, "requestAttestation": false}
                }
            }),
        )?;
        checked_app_server_result(receive_app_server_response(&receiver, 1, deadline)?)?;
        write_app_server_frame(&mut stdin, &serde_json::json!({"method": "initialized"}))?;
        write_app_server_frame(
            &mut stdin,
            &serde_json::json!({"method": method, "id": 2, "params": params}),
        )?;
        let response = receive_app_server_response(&receiver, 2, deadline)?;
        checked_app_server_result(response)
    })();
    stop_app_server(&mut child);
    result
}

fn write_app_server_frame(stdin: &mut ChildStdin, value: &Value) -> Result<(), BridgeError> {
    serde_json::to_writer(&mut *stdin, value)
        .map_err(|_| BridgeError::Adapter("Could not encode Codex app-server request".into()))?;
    stdin.write_all(b"\n")?;
    stdin.flush()?;
    Ok(())
}

fn receive_app_server_response(
    receiver: &Receiver<Result<Value, String>>,
    id: i64,
    deadline: Instant,
) -> Result<Value, BridgeError> {
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(BridgeError::Adapter(
                "Codex app-server timed out while syncing the plugin".into(),
            ));
        }
        match receiver.recv_timeout(remaining) {
            Ok(Ok(frame)) if frame.get("id").and_then(Value::as_i64) == Some(id) => {
                return Ok(frame)
            }
            Ok(Ok(_)) => {}
            Ok(Err(message)) => return Err(BridgeError::Adapter(message)),
            Err(_) => {
                return Err(BridgeError::Adapter(
                    "Codex app-server timed out while syncing the plugin".into(),
                ))
            }
        }
    }
}

fn checked_app_server_result(response: Value) -> Result<Value, BridgeError> {
    if let Some(error) = response.get("error") {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .map(sanitize_error)
            .unwrap_or_else(|| "Codex app-server request failed".into());
        return Err(BridgeError::Adapter(message));
    }
    response
        .get("result")
        .cloned()
        .ok_or_else(|| BridgeError::Adapter("Codex app-server returned no result".into()))
}

fn stop_app_server(child: &mut Child) {
    let _ = crate::adapters::terminate_process_group(child.id());
    let _ = child.kill();
    let _ = child.wait();
}

fn open_authorization_urls(urls: &[String]) -> Result<(), BridgeError> {
    #[cfg(target_os = "macos")]
    {
        for url in urls {
            if !Command::new("open").arg(url).status()?.success() {
                return Err(BridgeError::Adapter(
                    "Codex installed the plugin, but Bridge could not open its authorization page"
                        .into(),
                ));
            }
        }
        return Ok(());
    }

    #[cfg(not(target_os = "macos"))]
    Err(BridgeError::Adapter(
        "Codex installed the plugin, but automatic authorization-page opening is not supported on this platform".into(),
    ))
}

pub fn sanitize_error(value: &str) -> String {
    let mut redact_following = 0;
    value
        .split_whitespace()
        .map(|part| {
            let lower = part.to_lowercase();
            if lower.starts_with("https://") || lower.starts_with("http://") {
                return "[REDACTED_URL]";
            }
            if redact_following > 0 {
                redact_following -= 1;
                return "[REDACTED]";
            }
            if [
                "token",
                "secret",
                "authorization",
                "password",
                "api_key",
                "apikey",
                "access_key",
            ]
            .iter()
            .any(|needle| lower.contains(needle))
            {
                redact_following = 2;
                "[REDACTED]"
            } else {
                part
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn redact_sensitive_json(value: &Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .filter_map(|(key, value)| {
                    let lower = key.to_lowercase();
                    let sensitive = [
                        "token",
                        "secret",
                        "authorization",
                        "password",
                        "api_key",
                        "apikey",
                        "access_key",
                        "credential",
                    ]
                    .iter()
                    .any(|needle| lower.contains(needle));
                    (!sensitive).then(|| (key.clone(), redact_sensitive_json(value)))
                })
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.iter().map(redact_sensitive_json).collect()),
        _ => value.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_common_catalog_envelope_and_retains_metadata() {
        let source = json!({"plugins": [{
            "id": "vercel", "displayName": "Vercel", "repository": "https://github.com/vercel/mcp",
            "publisher": "Vercel", "installed": true, "enabled": false, "authStatus": "required",
            "mcpEndpoint": "https://mcp.vercel.com", "capabilities": ["deployments"]
        }]});
        let variants = parse_variants(MarketplaceProvider::Codex, &source);
        assert_eq!(variants.len(), 1);
        assert!(variants[0].installed);
        assert!(!variants[0].enabled);
        assert_eq!(variants[0].authentication_state, "required");
        assert_eq!(variants[0].provider_metadata["publisher"], "Vercel");
    }

    #[test]
    fn resolves_only_supported_plugin_logos_inside_plugin_root() {
        let temp = tempfile::tempdir().unwrap();
        let plugin = temp.path().join("plugin");
        fs::create_dir_all(plugin.join(".codex-plugin")).unwrap();
        fs::create_dir_all(plugin.join("assets")).unwrap();
        fs::write(plugin.join("assets/logo.png"), b"provider-logo").unwrap();
        fs::write(
            plugin.join(".codex-plugin/plugin.json"),
            br#"{"interface":{"logo":"./assets/logo.png"}}"#,
        )
        .unwrap();
        let object = json!({}).as_object().unwrap().clone();
        let logo =
            plugin_logo_data_url(MarketplaceProvider::Codex, &object, plugin.to_str()).unwrap();
        assert!(logo.starts_with("data:image/png;base64,"));

        fs::write(temp.path().join("outside.png"), b"outside").unwrap();
        fs::write(
            plugin.join(".codex-plugin/plugin.json"),
            br#"{"interface":{"logo":"../outside.png"}}"#,
        )
        .unwrap();
        assert!(
            plugin_logo_data_url(MarketplaceProvider::Codex, &object, plugin.to_str(),).is_none()
        );
    }

    #[test]
    fn provider_specific_connector_is_not_portable() {
        let source = json!([{"id": "hosted", "connectorType": "hosted_connector", "url": "https://example.test"}]);
        let variant = parse_variants(MarketplaceProvider::Claude, &source).remove(0);
        assert!(!variant.portable_mcp);
        assert!(!variant.compatibility_notes.is_empty());
    }

    #[test]
    fn action_arguments_never_contain_credentials() {
        assert!(action_args(
            MarketplaceProvider::Codex,
            MarketplaceAction::Install,
            "vercel",
            Some("official"),
            None,
        )
        .is_err());
        assert_eq!(
            action_args(
                MarketplaceProvider::Claude,
                MarketplaceAction::Authenticate,
                "plugin:vercel:vercel",
                None,
                None,
            )
            .unwrap(),
            vec!["mcp", "login", "plugin:vercel:vercel"]
        );
        assert!(action_args(
            MarketplaceProvider::Claude,
            MarketplaceAction::Authenticate,
            "vercel@official",
            None,
            None,
        )
        .is_err());
        assert_eq!(
            action_args(
                MarketplaceProvider::Claude,
                MarketplaceAction::Install,
                "vercel@official",
                Some("official"),
                None,
            )
            .unwrap(),
            vec!["plugin", "install", "vercel@official"]
        );
        assert!(action_args(
            MarketplaceProvider::Codex,
            MarketplaceAction::Disable,
            "vercel@official",
            None,
            None,
        )
        .is_err());
    }

    #[test]
    fn codex_authentication_routes_only_named_mcp_servers_to_mcp_login() {
        assert_eq!(
            action_args(
                MarketplaceProvider::Codex,
                MarketplaceAction::Authenticate,
                "notion@official",
                None,
                Some(MCP_CONNECTOR),
            )
            .unwrap(),
            vec!["mcp", "login", "notion"]
        );
        assert!(action_args(
            MarketplaceProvider::Codex,
            MarketplaceAction::Authenticate,
            "vercel@openai-curated",
            None,
            Some(CODEX_APP_CONNECTOR),
        )
        .is_err());
        assert!(action_args(
            MarketplaceProvider::Codex,
            MarketplaceAction::Authenticate,
            "unknown@official",
            None,
            None,
        )
        .is_err());
    }

    #[test]
    fn detects_codex_app_manifest_without_reading_credentials() {
        let directory = std::env::temp_dir().join(format!(
            "bridge-marketplace-app-{}-{}",
            std::process::id(),
            std::thread::current().name().unwrap_or("test")
        ));
        fs::create_dir_all(&directory).unwrap();
        fs::write(
            directory.join(".app.json"),
            r#"{"apps":{"vercel":{"id":"connector_example"}}}"#,
        )
        .unwrap();
        let source = json!([{
            "pluginId": "vercel@openai-curated",
            "name": "vercel",
            "source": {"source": "local", "path": directory.to_string_lossy()},
            "installed": true
        }]);

        let variant = parse_variants(MarketplaceProvider::Codex, &source).remove(0);

        assert_eq!(variant.connector_type.as_deref(), Some(CODEX_APP_CONNECTOR));
        assert_eq!(variant.app_connector_ids, vec!["connector_example"]);
        assert!(!variant.portable_mcp);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn parses_only_explicit_app_accessibility_states() {
        let states = parse_app_auth_states(&json!({"data": [
            {"id": "connected", "isAccessible": true},
            {
                "id": "required",
                "isAccessible": false,
                "installUrl": "https://example.test/login?secret=state",
                "name": "Gmail",
                "description": "Find and reference emails from your inbox",
                "iconAssets": {"256_square": "https://images.example.test/gmail.png"},
                "appMetadata": {"categories": ["PRODUCTIVITY"]}
            },
            {"id": "unknown", "isAccessible": false},
            {"id": "missing"}
        ]}));

        assert_eq!(
            states,
            vec![
                MarketplaceAppAuthState {
                    provider: MarketplaceProvider::Codex,
                    connector_id: "connected".into(),
                    display_name: None,
                    description: None,
                    icon_url: None,
                    category: None,
                    native_connector: false,
                    authentication_state: "connected".into()
                },
                MarketplaceAppAuthState {
                    provider: MarketplaceProvider::Codex,
                    connector_id: "required".into(),
                    display_name: Some("Gmail".into()),
                    description: Some("Find and reference emails from your inbox".into()),
                    icon_url: Some("https://images.example.test/gmail.png".into()),
                    category: Some("PRODUCTIVITY".into()),
                    native_connector: false,
                    authentication_state: "required".into()
                },
            ]
        );
    }

    #[test]
    fn app_identity_icons_must_be_absolute_https_urls() {
        let states = parse_app_auth_states(&json!({"data": [{
            "id": "asdk_app_6a057d268ebc81919918d37eec718425",
            "isAccessible": false,
            "installUrl": "https://example.test/login",
            "name": "Remote Desktop Commander",
            "iconAssets": {"256_square": "/images/ecosystem/apps/remote/icon.png"},
            "iconDarkAssets": {"original": "http://images.example.test/plain.png"},
            "logoUrl": "https://images.example.test/fallback.png"
        }]}));

        assert_eq!(states.len(), 1);
        assert_eq!(
            states[0].icon_url.as_deref(),
            Some("https://images.example.test/fallback.png")
        );
    }

    #[test]
    fn names_that_fall_back_to_the_provider_id_are_marked() {
        // The live Codex listing echoes the id into `name`; that is not a name.
        let unnamed = parse_variants(
            MarketplaceProvider::Codex,
            &json!([{
                "pluginId": "app-6a057d268ebc81919918d37eec718425@openai-curated-remote",
                "name": "app-6a057d268ebc81919918d37eec718425"
            }]),
        )
        .remove(0);
        assert_eq!(
            unnamed.name,
            "app-6a057d268ebc81919918d37eec718425@openai-curated-remote"
        );
        assert!(unnamed.name_is_fallback);

        // A slug that repeats the id's base is still a name.
        let named = parse_variants(
            MarketplaceProvider::Codex,
            &json!([{"pluginId": "browser@openai-bundled", "name": "browser"}]),
        )
        .remove(0);
        assert_eq!(named.name, "browser");
        assert!(!named.name_is_fallback);

        // A displayName always wins, even over an id-shaped base.
        let display = parse_variants(
            MarketplaceProvider::Claude,
            &json!([{"id": "app-6a057d268ebc81919918d37eec718425@official", "displayName": "Remote Desktop Commander"}]),
        )
        .remove(0);
        assert_eq!(display.name, "Remote Desktop Commander");
        assert!(!display.name_is_fallback);
    }

    #[test]
    fn remote_app_plugin_ids_are_classified_as_app_connectors() {
        let variant = parse_variants(
            MarketplaceProvider::Codex,
            &json!([{
                "pluginId": "app-6a057d268ebc81919918d37eec718425@openai-curated-remote",
                "name": "app-6a057d268ebc81919918d37eec718425",
                "source": {"source": "remote", "id": "plugin_asdk_app_6a057d268ebc81919918d37eec718425"}
            }]),
        )
        .remove(0);

        assert_eq!(variant.connector_type.as_deref(), Some(CODEX_APP_CONNECTOR));
        assert!(!variant.portable_mcp);
        assert!(
            variant.app_connector_ids.is_empty(),
            "the classification does not invent connector ids"
        );
    }

    #[test]
    fn merge_promotes_a_real_name_over_a_fallback() {
        let mut fallback = parse_variants(
            MarketplaceProvider::Claude,
            &json!([{"id": "demo@official"}]),
        )
        .remove(0);
        let named = parse_variants(
            MarketplaceProvider::Claude,
            &json!([{"id": "demo@official", "displayName": "Demo", "description": "A demo plugin"}]),
        )
        .remove(0);

        merge_variant(&mut fallback, &named);
        assert_eq!(fallback.name, "Demo");
        assert!(!fallback.name_is_fallback);
        assert_eq!(fallback.description.as_deref(), Some("A demo plugin"));

        // Two fallbacks stay a fallback; the id is still not a name.
        let mut other = parse_variants(
            MarketplaceProvider::Claude,
            &json!([{"id": "other@official"}]),
        )
        .remove(0);
        let still_fallback = other.clone();
        merge_variant(&mut other, &still_fallback);
        assert!(other.name_is_fallback);
        assert_eq!(other.name, "other@official");
    }

    #[test]
    fn parses_claude_plugin_connectors_with_canonical_namespaced_ids() {
        let source = json!([{
            "id": "vercel@claude-plugins-official",
            "enabled": true,
            "installPath": "/tmp/vercel/0.44.0",
            "mcpServers": {"vercel": {"type": "http", "url": "https://mcp.vercel.com"}}
        }]);

        let variant = parse_variants(MarketplaceProvider::Claude, &source).remove(0);

        assert_eq!(variant.connector_type.as_deref(), Some("connector"));
        assert_eq!(variant.app_connector_ids, vec!["plugin:vercel:vercel"]);
        assert_eq!(
            variant.mcp_endpoint.as_deref(),
            Some("https://mcp.vercel.com")
        );
        assert!(variant.installed);
        assert!(!variant.portable_mcp);
    }

    #[test]
    fn parses_only_explicit_claude_remote_connector_health() {
        let states = parse_claude_mcp_auth_states(
            "Checking MCP server health…\n\
             claude.ai Notion: https://mcp.example/notion - ✔ Connected\n\
             plugin:vercel:vercel: https://mcp.example/vercel (HTTP) - ! Needs authentication\n\
             local: /tmp/local-server - ✔ Connected\n\
             malformed remote status\n",
        );

        assert_eq!(states.len(), 2);
        assert_eq!(states[0].connector_id, "claude.ai Notion");
        assert_eq!(states[0].display_name.as_deref(), Some("Notion"));
        assert!(states[0].native_connector);
        assert_eq!(states[0].authentication_state, "connected");
        assert_eq!(states[1].connector_id, "plugin:vercel:vercel");
        assert!(!states[1].native_connector);
        assert_eq!(states[1].authentication_state, "required");
    }

    #[test]
    fn extracts_only_native_claude_connector_endpoints_for_sdk_configuration() {
        let configs = parse_claude_native_connector_configs(
            "claude.ai Notion: https://mcp.example/notion - ✔ Connected\n\
             plugin:vercel:vercel: https://mcp.example/vercel - ! Needs authentication\n\
             claude.ai Missing endpoint - ! Needs authentication\n",
        );

        assert_eq!(configs.len(), 1);
        assert_eq!(configs["claude.ai Notion"]["type"], "http");
        assert_eq!(
            configs["claude.ai Notion"]["url"],
            "https://mcp.example/notion"
        );
    }

    #[test]
    fn sdk_configuration_passes_only_connected_connectors_explicitly() {
        // An unauthenticated connector on the explicit SDK list costs every
        // turn a 30-second handshake timeout before the first token; the CLI
        // still lists it natively, so dropping it here loses nothing.
        let configs = sdk_connector_configs(
            "claude.ai Notion: https://mcp.example/notion - ✔ Connected\n\
             claude.ai Slack: https://mcp.example/slack - ⚠ Needs authentication\n\
             claude.ai GitHub: https://mcp.example/github - ✘ Failed to connect\n\
             claude.ai Quiet: https://mcp.example/quiet\n",
        );
        assert_eq!(configs.len(), 1, "{configs:?}");
        assert_eq!(configs["claude.ai Notion"]["url"], "https://mcp.example/notion");
    }

    #[test]
    fn connector_health_reads_the_verdict_from_each_servers_own_line() {
        let health = parse_claude_connector_health(
            "claude.ai Notion: https://mcp.example/notion - ✔ Connected\n\
             claude.ai Slack: https://mcp.example/slack - ! Needs authentication\n\
             claude.ai GitHub: https://mcp.example/github - ✘ Failed to connect\n\
             claude.ai Quiet: https://mcp.example/quiet\n",
        );
        assert_eq!(health["claude.ai Notion"], Some(true));
        assert_eq!(health["claude.ai Slack"], Some(false), "needing auth is not connected");
        assert_eq!(health["claude.ai GitHub"], Some(false));
        assert_eq!(health["claude.ai Quiet"], None, "no verdict is not a verdict");
    }

    #[test]
    fn capability_discovery_parsers_fail_loudly_without_leaking_output() {
        let secret = "sk-proj-never-include-this-value";
        let error = enabled_plugin_paths(format!("not-json {secret}").as_bytes()).unwrap_err();
        assert_eq!(error, "Claude plugin discovery returned invalid JSON");
        assert!(!error.contains(secret));

        assert!(claude_mcp_output_is_recognized("No MCP servers configured"));
        assert!(claude_mcp_output_is_recognized(
            "claude.ai Notion: https://mcp.example/notion - ✔ Connected"
        ));
        assert!(!claude_mcp_output_is_recognized(
            "MCP status changed-format-without-an-endpoint"
        ));

        let diagnostic = capability_diagnostic("plugins", "failed", &"x".repeat(500));
        assert_eq!(diagnostic.message.chars().count(), 240);
    }

    #[test]
    #[ignore = "requires an installed Claude Code plugin with a remote MCP connector"]
    fn live_claude_plugin_and_connector_state_are_discoverable() {
        let binary = binary::resolve("claude").expect("Claude CLI must be installed");
        let catalog_output = bounded_output(
            &binary,
            &["plugin", "list", "--available", "--json"],
            CLAUDE_MCP_STATUS_TIMEOUT,
        )
        .expect("Claude plugin catalog must respond");
        assert!(catalog_output.status.success());
        let value: Value = serde_json::from_slice(&catalog_output.stdout).unwrap();
        let variants = parse_variants(MarketplaceProvider::Claude, &value);
        let vercel = variants
            .iter()
            .find(|variant| variant.plugin_id == "vercel@claude-plugins-official")
            .expect("Vercel plugin must be listed");
        assert!(vercel.installed);
        assert!(vercel
            .app_connector_ids
            .contains(&"plugin:vercel:vercel".into()));

        let status_output = bounded_output(&binary, &["mcp", "list"], CLAUDE_MCP_STATUS_TIMEOUT)
            .expect("Claude MCP status must respond");
        assert!(status_output.status.success());
        let states = parse_claude_mcp_auth_states(&String::from_utf8_lossy(&status_output.stdout));
        assert!(states
            .iter()
            .any(|state| state.connector_id == "plugin:vercel:vercel"));
        assert!(states.iter().any(|state| state.native_connector));

        let sdk_configuration = claude_sdk_configuration();
        assert!(sdk_configuration
            .plugins
            .iter()
            .any(|path| path.contains("/vercel/")));
        assert!(sdk_configuration
            .mcp_servers
            .keys()
            .any(|name| name.starts_with("claude.ai ")));
    }

    #[test]
    fn sanitization_never_surfaces_authorization_urls() {
        assert_eq!(
            sanitize_error("open https://chatgpt.com/apps/demo?state=sensitive now"),
            "open [REDACTED_URL] now"
        );
    }

    #[test]
    #[ignore = "requires signed-in Codex app services and opens the provider consent page"]
    fn live_codex_app_install_opens_provider_authorization() {
        let binary = binary::resolve("codex").expect("Codex CLI must be installed");
        let result = codex_plugin_install(
            &binary,
            "vercel@openai-curated",
            Some("openai-curated"),
            MarketplaceAction::Install,
        )
        .expect("Codex app-server install should succeed");

        assert!(result.success);
        assert!(result.message.contains("finish authorization"));
        assert!(!result.message.contains("https://"));
    }

    #[test]
    fn parses_installed_and_available_envelope_entries() {
        let source = json!({
            "installed": [{"pluginId": "one@official", "name": "one", "installed": true}],
            "available": [{"pluginId": "two@official", "name": "two", "installed": false}]
        });
        let variants = parse_variants(MarketplaceProvider::Codex, &source);
        assert_eq!(variants.len(), 2);
        assert!(variants
            .iter()
            .any(|variant| variant.plugin_id == "one@official"));
        assert!(variants
            .iter()
            .any(|variant| variant.plugin_id == "two@official"));
    }

    #[test]
    fn extracts_repository_url_from_structured_source() {
        let source = json!([{"pluginId": "demo@official", "name": "demo", "source": {"source": "url", "url": "https://github.com/example/demo.git"}}]);
        let variant = parse_variants(MarketplaceProvider::Claude, &source).remove(0);
        assert_eq!(
            variant.repository.as_deref(),
            Some("https://github.com/example/demo.git")
        );
        assert_eq!(
            variant.source.as_deref(),
            Some("https://github.com/example/demo.git")
        );
    }

    #[test]
    fn sanitizes_secret_shaped_output() {
        assert_eq!(
            sanitize_error("failed token=abc request"),
            "failed [REDACTED] [REDACTED]"
        );
        assert_eq!(
            sanitize_error("Authorization: Bearer abc"),
            "[REDACTED] [REDACTED] [REDACTED]"
        );
    }

    #[test]
    fn catalog_metadata_drops_sensitive_keys_recursively() {
        let value =
            json!({"id": "demo", "token": "abc", "nested": {"apiKey": "def", "safe": true}});
        let redacted = redact_sensitive_json(&value);
        assert!(redacted.get("token").is_none());
        assert!(redacted["nested"].get("apiKey").is_none());
        assert_eq!(redacted["nested"]["safe"], true);
    }

    fn answer(servers: &[&str], diagnostics: &[&str]) -> ClaudeSdkConfiguration {
        ClaudeSdkConfiguration {
            mcp_servers: servers.iter().map(|name| ((*name).to_owned(), serde_json::json!({}))).collect(),
            diagnostics: diagnostics.iter().map(|stage| capability_diagnostic(stage, "timed-out", "x")).collect(),
            ..Default::default()
        }
    }

    #[test]
    fn the_connector_cache_answers_at_once_and_refreshes_a_stale_answer_once() {
        let mut cache = ConnectorCache::default();
        let start = Instant::now();
        let (cold, refresh) = cache.read(start, CONNECTOR_FRESH);
        assert!(cold.is_none() && !refresh, "a cold cache has nothing; the caller probes inline");
        cache.store(answer(&["claude.ai Slack"], &[]), start);
        let (fresh, refresh) = cache.read(start + Duration::from_secs(10), CONNECTOR_FRESH);
        assert!(fresh.unwrap().mcp_servers.contains_key("claude.ai Slack"));
        assert!(!refresh, "a fresh answer starts no probe");
        let later = start + CONNECTOR_FRESH + Duration::from_secs(1);
        let (stale, refresh) = cache.read(later, CONNECTOR_FRESH);
        assert!(stale.is_some() && refresh, "a stale answer is still returned, and one caller refreshes it");
        assert!(!cache.read(later, CONNECTOR_FRESH).1, "the refresh is claimed: no second probe");
        cache.store(answer(&["claude.ai Slack", "claude.ai Notion"], &[]), later);
        let (updated, refresh) = cache.read(later, CONNECTOR_FRESH);
        assert_eq!(updated.unwrap().mcp_servers.len(), 2);
        assert!(!refresh);
    }

    #[test]
    fn a_failed_probe_makes_every_granted_connector_unknown_not_missing() {
        let mut definition = crate::workflows::test_support::definition();
        definition.grants = vec![bridge_protocol::messages::WorkflowGrant { server: "claude.ai Slack".into(), read: true, write: bridge_protocol::messages::WorkflowWriteAccess::Never }];
        let failed = answer(&[], &["mcp"]);
        let states = crate::workflows::connector_states(&definition, Some(&failed));
        assert_eq!(states[0].state, bridge_protocol::messages::WorkflowConnectorState::Unknown);
        assert_eq!(crate::workflows::unavailable_summary(&definition, Some(&failed)), None, "nothing is known, so the run is not stopped");
        // A probe that worked and lists no Slack does mean it is gone.
        let worked = answer(&["claude.ai Linear"], &[]);
        assert_eq!(crate::workflows::connector_states(&definition, Some(&worked))[0].state, bridge_protocol::messages::WorkflowConnectorState::Missing);
    }

    #[test]
    fn a_failed_probe_never_replaces_a_real_connector_answer() {
        let mut cache = ConnectorCache::default();
        let start = Instant::now();
        cache.store(answer(&["claude.ai Slack"], &[]), start);
        let later = start + CONNECTOR_FRESH * 2;
        assert!(cache.read(later, CONNECTOR_FRESH).1);
        // `mcp list` timed out under load: no servers, a timed-out diagnostic.
        cache.store(answer(&[], &["mcp"]), later);
        let (kept, refresh) = cache.read(later, CONNECTOR_FRESH);
        assert!(kept.unwrap().mcp_servers.contains_key("claude.ai Slack"), "the real answer stands");
        assert!(refresh, "and it is still stale, so the next read retries");
        // A refresh that ended without an answer gives up its claim, so the
        // next read can start one; without it, no probe would ever run again.
        assert!(!cache.read(later, CONNECTOR_FRESH).1, "claimed by the read above");
        cache.release();
        assert!(cache.read(later, CONNECTOR_FRESH).1, "released: the next read refreshes");
        cache.release();

        // A cold cache's first probe failed: what `connectors_now` and
        // `refresh_connectors` settle must leave the next read free to retry.
        let mut failed_first = ConnectorCache::default();
        let settled = failed_first.settle(answer(&[], &["mcp"]), start);
        assert!(connector_answer_problem(&settled).is_some());
        assert!(failed_first.answer(start).is_some());
        assert!(failed_first.read(start, CONNECTOR_FRESH).1, "no claim was left behind: the next read refreshes");
        // With nothing better, a failed answer is still an answer, but never
        // a fresh one: the very next read refreshes it.
        let mut cold = ConnectorCache::default();
        cold.store(answer(&[], &["runtime"]), start);
        let (failed, refresh) = cold.read(start, CONNECTOR_FRESH);
        assert!(failed.is_some() && refresh);
        assert!(connector_answer_problem(&failed.unwrap()).is_some());
        // Without Claude installed, the answer says so and is never fresh.
        let missing = claude_not_installed();
        assert_eq!(connector_answer_problem(&missing).as_deref(), Some("Claude CLI is not installed"));
        assert!(!connector_answer_usable(&missing));
    }

    fn healthy(servers: &[(&str, Option<bool>)]) -> ClaudeSdkConfiguration {
        ClaudeSdkConfiguration {
            mcp_servers: servers.iter().map(|(name, _)| ((*name).to_owned(), serde_json::json!({}))).collect(),
            connector_health: servers.iter().map(|(name, health)| ((*name).to_owned(), *health)).collect(),
            ..Default::default()
        }
    }

    #[test]
    fn a_live_sessions_needs_sign_in_outlasts_a_probe_that_still_says_connected() {
        let gmail = "claude.ai Gmail";
        let mut cache = ConnectorCache::default();
        let start = Instant::now();
        cache.store(healthy(&[(gmail, Some(true)), ("claude.ai Slack", Some(true))]), start);
        assert_eq!(cache.answer(start).unwrap().connector_health[gmail], Some(true));

        cache.mark_needs_sign_in(gmail, start);
        let at = start + Duration::from_secs(1);
        assert_eq!(cache.answer(at).unwrap().connector_health[gmail], Some(false));
        assert_eq!(cache.read(at, CONNECTOR_FRESH).0.unwrap().connector_health[gmail], Some(false), "read sees it too");
        assert_eq!(cache.answer(at).unwrap().connector_health["claude.ai Slack"], Some(true), "only the marked server changes");

        // `mcp list` still says Connected: the mark stands, through store,
        // settle and a stale read.
        let probed = start + Duration::from_secs(120);
        cache.store(healthy(&[(gmail, Some(true)), ("claude.ai Slack", Some(true))]), probed);
        assert_eq!(cache.answer(probed).unwrap().connector_health[gmail], Some(false));
        let settled = cache.settle(healthy(&[(gmail, Some(true))]), probed);
        assert_eq!(settled.connector_health[gmail], Some(false));
        let (stale, _) = cache.read(probed + CONNECTOR_FRESH, CONNECTOR_FRESH);
        assert_eq!(stale.unwrap().connector_health[gmail], Some(false));
        // A probe without a verdict for it is overridden as well.
        cache.store(healthy(&[(gmail, None)]), probed);
        assert_eq!(cache.answer(probed).unwrap().connector_health[gmail], Some(false));

        // A live session reached it: the mark is gone at once.
        cache.store(healthy(&[(gmail, Some(true))]), probed);
        cache.mark_connected(gmail);
        assert_eq!(cache.answer(probed).unwrap().connector_health[gmail], Some(true));

        // Or the hold runs out: the next run's own check gets to look again.
        cache.mark_needs_sign_in(gmail, probed);
        let just_before = probed + CONNECTOR_SIGN_IN_HOLD - Duration::from_millis(1);
        assert_eq!(cache.answer(just_before).unwrap().connector_health[gmail], Some(false));
        assert_eq!(cache.answer(probed + CONNECTOR_SIGN_IN_HOLD).unwrap().connector_health[gmail], Some(true));
        assert_eq!(CONNECTOR_SIGN_IN_HOLD, Duration::from_secs(600));
    }

    #[test]
    fn a_sign_in_mark_never_invents_a_server_and_old_marks_are_pruned() {
        let mut cache = ConnectorCache::default();
        let start = Instant::now();
        cache.mark_needs_sign_in("claude.ai Gmail", start);
        assert!(cache.answer(start).is_none(), "a cold cache stays cold");
        cache.store(healthy(&[("claude.ai Slack", Some(true))]), start);
        assert!(!cache.answer(start).unwrap().connector_health.contains_key("claude.ai Gmail"), "missing stays missing");
        // A later mark prunes an expired one; an unexpired one stays.
        cache.mark_needs_sign_in("claude.ai Drive", start + Duration::from_secs(1));
        assert_eq!(cache.needs_sign_in.len(), 2);
        cache.mark_needs_sign_in("claude.ai Slack", start + CONNECTOR_SIGN_IN_HOLD);
        assert_eq!(cache.needs_sign_in.keys().map(String::as_str).collect::<Vec<_>>(), ["claude.ai Drive", "claude.ai Slack"]);
        // Marking again moves the mark's clock forward.
        cache.mark_needs_sign_in("claude.ai Slack", start + CONNECTOR_SIGN_IN_HOLD * 2);
        assert_eq!(cache.answer(start + CONNECTOR_SIGN_IN_HOLD * 2 + Duration::from_secs(1)).unwrap().connector_health["claude.ai Slack"], Some(false));
    }

    #[test]
    #[cfg(unix)]
    fn cached_discovery_matches_uncached_fixture_cli() -> std::io::Result<()> {
        use std::os::unix::fs::PermissionsExt;

        let fixture = tempfile::tempdir()?;
        let cli = fixture.path().join("claude");
        let plugins = serde_json::json!([{"enabled": true, "installPath": fixture.path()}]);
        fs::write(
            &cli,
            format!(
                "#!/bin/sh\ncase \"$*\" in\n'plugin list --json') printf '%s\\n' '{plugins}';;\n'mcp list') printf '%s\\n' 'claude.ai Notion: https://mcp.example/notion - ✔ Connected' 'claude.ai Slack: https://mcp.example/slack - ! Needs authentication';;\n*) exit 1;;\nesac\n",
            ),
        )?;
        fs::set_permissions(&cli, fs::Permissions::from_mode(0o700))?;
        let fresh = claude_sdk_configuration_at(&cli, ClaudeDiscovery::ALL, CLAUDE_MCP_STATUS_TIMEOUT, None, &ProbeAccount::default());
        assert_eq!(fresh.plugins, [fixture.path().to_string_lossy().into_owned()]);
        assert_eq!(fresh.mcp_servers["claude.ai Notion"]["url"], "https://mcp.example/notion");
        assert_eq!(fresh.connector_health.get("claude.ai Slack"), Some(&Some(false)));
        assert!(fresh.diagnostics.is_empty());

        let cache = discovery::DiscoveryCache::default();
        let cached = cache.get(ClaudeDiscovery::ALL, move |part| {
            claude_sdk_configuration_at(&cli, part, CLAUDE_MCP_STATUS_TIMEOUT, None, &ProbeAccount::default())
        });
        assert_eq!(serde_json::to_value(cached).ok(), serde_json::to_value(fresh).ok());
        Ok(())
    }

    /// A CLI that answers from whatever `CLAUDE_CONFIG_DIR` it was started with.
    #[cfg(unix)]
    fn account_aware_cli(dir: &Path) -> std::io::Result<PathBuf> {
        use std::os::unix::fs::PermissionsExt;
        let cli = dir.join("claude");
        fs::write(
            &cli,
            "#!/bin/sh\ncase \"$*\" in\n'plugin list --json') printf '[{\"enabled\":true,\"installPath\":\"%s/plugins/p\"}]\\n' \"${CLAUDE_CONFIG_DIR:-own}\";;\n'mcp list') if [ -n \"$ANTHROPIC_API_KEY\" ]; then exit 3; fi; printf 'claude.ai %s: https://mcp.example/x - ✔ Connected\\n' \"$(basename \"${CLAUDE_CONFIG_DIR:-own}\")\";;\n*) exit 1;;\nesac\n",
        )?;
        fs::set_permissions(&cli, fs::Permissions::from_mode(0o700))?;
        Ok(cli)
    }

    #[test]
    #[cfg(unix)]
    fn bounded_output_applies_account_environment() -> std::io::Result<()> {
        let fixture = tempfile::tempdir()?;
        let cli = account_aware_cli(fixture.path())?;
        let folder = |name: &str| -> std::io::Result<String> {
            let path = fixture.path().join(name);
            fs::create_dir_all(path.join("plugins/p"))?;
            Ok(path.to_string_lossy().into_owned())
        };
        let (personal_dir, work_dir) = (folder("personal")?, folder("work")?);
        let personal = ProbeAccount { set: vec![("CLAUDE_CONFIG_DIR", personal_dir.clone())], removed: vec!["ANTHROPIC_API_KEY"] };
        let work = ProbeAccount { set: vec![("CLAUDE_CONFIG_DIR", work_dir.clone())], removed: vec!["ANTHROPIC_API_KEY"] };
        let one = claude_sdk_configuration_at(&cli, ClaudeDiscovery::ALL, CLAUDE_MCP_STATUS_TIMEOUT, None, &personal);
        let two = claude_sdk_configuration_at(&cli, ClaudeDiscovery::ALL, CLAUDE_MCP_STATUS_TIMEOUT, None, &work);
        assert_eq!(one.plugins, [format!("{personal_dir}/plugins/p")]);
        assert_eq!(two.plugins, [format!("{work_dir}/plugins/p")]);
        assert!(one.mcp_servers.contains_key("claude.ai personal") && !one.mcp_servers.contains_key("claude.ai work"));
        assert!(two.mcp_servers.contains_key("claude.ai work"));
        assert!(one.diagnostics.is_empty() && two.diagnostics.is_empty(), "{:?}", one.diagnostics);
        // The removed override is gone from the account probe: the same CLI
        // fails `mcp list` when it is still set.
        let mut command = Command::new("/usr/bin/env");
        command.env("ANTHROPIC_API_KEY", "inherited");
        personal.apply(&mut command);
        let env = String::from_utf8(command.output()?.stdout).unwrap_or_default();
        assert!(env.contains(&format!("CLAUDE_CONFIG_DIR={personal_dir}")) && !env.contains("ANTHROPIC_API_KEY"), "{env}");
        Ok(())
    }

    #[test]
    #[cfg(unix)]
    fn an_account_plugin_probe_that_fails_says_so() -> std::io::Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let fixture = tempfile::tempdir()?;
        let cli = fixture.path().join("claude");
        fs::write(&cli, "#!/bin/sh\nexit 1\n")?;
        fs::set_permissions(&cli, fs::Permissions::from_mode(0o700))?;
        let account = ProbeAccount { set: vec![("CLAUDE_CONFIG_DIR", fixture.path().to_string_lossy().into_owned())], removed: vec![] };
        let found = claude_sdk_configuration_at(&cli, ClaudeDiscovery::PLUGINS, CLAUDE_MCP_STATUS_TIMEOUT, None, &account);
        assert!(found.plugins.is_empty());
        assert_eq!(found.diagnostics.len(), 1, "{:?}", found.diagnostics);
        Ok(())
    }

    #[test]
    fn discovery_cache_keys_by_account() {
        let a = ProbeAccount { set: vec![("CLAUDE_CONFIG_DIR", "/acct/a".into())], removed: vec![] };
        let b = ProbeAccount { set: vec![("CLAUDE_CONFIG_DIR", "/acct/b".into())], removed: vec![] };
        assert!(ProbeAccount::default().is_own() && !a.is_own());
        assert_eq!((a.key(), b.key()), ("/acct/a".to_owned(), "/acct/b".to_owned()));
        let (first, again, other) = (account_discovery_cache(&a.key()), account_discovery_cache(&a.key()), account_discovery_cache(&b.key()));
        assert!(std::sync::Arc::ptr_eq(&first, &again));
        assert!(!std::sync::Arc::ptr_eq(&first, &other));
        let plugins = |path: &'static str| move |_| ClaudeSdkConfiguration { plugins: vec![path.into()], ..Default::default() };
        assert_eq!(first.get(ClaudeDiscovery::PLUGINS, plugins("/acct/a/p")).plugins, ["/acct/a/p"]);
        assert_eq!(other.get(ClaudeDiscovery::PLUGINS, plugins("/acct/b/p")).plugins, ["/acct/b/p"]);
        // Cached: a later probe answer is not used until a change drops the entry.
        assert_eq!(account_discovery_cache(&a.key()).get(ClaudeDiscovery::PLUGINS, plugins("/later")).plugins, ["/acct/a/p"]);
        forget_account_discovery();
        assert_eq!(account_discovery_cache(&a.key()).get(ClaudeDiscovery::PLUGINS, plugins("/later")).plugins, ["/later"]);
        // A Codex or Cursor launch never changes what Claude discovery sees.
        let home = tempfile::tempdir().unwrap();
        let codex = crate::provider_accounts::prepare_launch(
            "codex",
            &crate::provider_accounts::ProviderAccount { id: "w".into(), label: "W".into(), home_path: "~/.codex_w".into(), shadow_home_path: String::new() },
            &crate::provider_accounts::HostHomes { home: home.path().into(), claude_config_dir: None, codex_home: None, xdg_data_home: None },
        );
        assert!(codex.is_ok());
        assert!(ProbeAccount::of(codex.as_ref().ok()).is_own());
        assert!(ProbeAccount::of(None).is_own());
        // A Claude account probes in its own folder.
        let claude = crate::provider_accounts::prepare_launch(
            "claude",
            &crate::provider_accounts::ProviderAccount { id: "p".into(), label: "P".into(), home_path: "~/.claude_p".into(), shadow_home_path: String::new() },
            &crate::provider_accounts::HostHomes { home: home.path().into(), claude_config_dir: None, codex_home: None, xdg_data_home: None },
        )
        .unwrap();
        let probe = ProbeAccount::of(Some(&claude));
        assert!(!probe.is_own());
        assert!(probe.key().ends_with("/.claude_p"), "{}", probe.key());
        // A chat on that account reads its own cache entry.
        account_discovery_cache(&probe.key()).get(ClaudeDiscovery::PLUGINS, plugins("/acct/p/primed"));
        assert_eq!(cached_claude_sdk_configuration_on(ClaudeDiscovery::PLUGINS, Some(&claude)).plugins, ["/acct/p/primed"]);
    }
}
