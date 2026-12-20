use crate::managed_runtime::{self, RuntimeSource};
use crate::BridgeError;
use semver::Version;
use std::{
    borrow::Cow,
    collections::HashMap,
    io::Read as _,
    path::Path,
    process::Command,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VersionWindow {
    SameMinor,
    SameMajor,
}

#[derive(Clone, Copy, Debug)]
pub struct UpstreamAgent {
    pub agent_id: &'static str,
    pub package: &'static str,
    pub window: VersionWindow,
    vendor_names: Option<&'static [&'static str]>,
    binary_reports_package_version: bool,
}

pub const UPSTREAM_AGENTS: [UpstreamAgent; 3] = [
    UpstreamAgent {
        agent_id: "claude",
        package: "@anthropic-ai/claude-agent-sdk",
        window: VersionWindow::SameMinor,
        vendor_names: None,
        binary_reports_package_version: false,
    },
    UpstreamAgent {
        agent_id: "codex",
        package: "@openai/codex",
        window: VersionWindow::SameMajor,
        vendor_names: Some(&["@openai/codex"]),
        binary_reports_package_version: true,
    },
    UpstreamAgent {
        agent_id: "opencode",
        package: "opencode-ai",
        window: VersionWindow::SameMajor,
        vendor_names: Some(&["opencode"]),
        binary_reports_package_version: true,
    },
];

pub fn upstream_for(agent_id: &str) -> Option<&'static UpstreamAgent> {
    UPSTREAM_AGENTS.iter().find(|agent| agent.agent_id == agent_id)
}

pub fn parse_release(version: &str) -> Option<Version> {
    let parsed = Version::parse(version.trim()).ok()?;
    (parsed.pre.is_empty() && parsed.build.is_empty()).then_some(parsed)
}

pub fn accepts(window: VersionWindow, pin: &Version, candidate: &Version) -> bool {
    candidate.major == pin.major
        && (window == VersionWindow::SameMajor || candidate.minor == pin.minor)
}

pub fn target_version(window: VersionWindow, pin: &str, upstream: Option<&str>) -> String {
    let Some(pinned) = parse_release(pin) else {
        return pin.to_owned();
    };
    upstream
        .and_then(parse_release)
        .filter(|candidate| accepts(window, &pinned, candidate) && *candidate > pinned)
        .map_or_else(|| pin.to_owned(), |candidate| candidate.to_string())
}

pub fn is_behind(current: Option<&str>, target: &str) -> bool {
    let Some(target) = parse_release(target) else { return false };
    match current.and_then(first_version) {
        Some(current) => current < target,
        None => true,
    }
}

pub fn first_version(text: &str) -> Option<Version> {
    text.split(|c: char| c.is_whitespace() || c == 'v' || c == '(')
        .filter(|word| !word.is_empty())
        .find_map(|word| {
            let core: String = word
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .collect();
            Version::parse(&core).ok()
        })
}

const LATEST_MAX_BYTES: u64 = 1024 * 1024;

/// `https://registry.npmjs.org/<package>/latest`, with a scope's slash escaped.
pub fn npm_latest_url(package: &str) -> String {
    format!("https://registry.npmjs.org/{}/latest", package.replacen('/', "%2F", 1))
}

pub fn parse_latest(body: &[u8]) -> Result<String, BridgeError> {
    if body.len() as u64 > LATEST_MAX_BYTES {
        return Err(BridgeError::Invalid("the npm release document is too large".into()));
    }
    let value: serde_json::Value = serde_json::from_slice(body)
        .map_err(|error| BridgeError::Invalid(format!("the npm release document is not JSON: {error}")))?;
    let version = value
        .get("version")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| BridgeError::Invalid("the npm release document names no version".into()))?;
    parse_release(version)
        .map(|version| version.to_string())
        .ok_or_else(|| BridgeError::Invalid(format!("npm's latest release {version:?} is not an exact version")))
}

pub fn fetch_latest(package: &str) -> Result<String, BridgeError> {
    let url = npm_latest_url(package);
    let response = reqwest::blocking::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::limited(3))
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30))
        .build()
        .and_then(|client| client.get(&url).header("accept", "application/json").send())
        .map_err(|error| BridgeError::Invalid(format!("could not ask npm for {package}: {error}")))?;
    if !response.status().is_success() {
        return Err(BridgeError::Invalid(format!("npm answered {} for {package}", response.status())));
    }
    let mut body = Vec::new();
    response
        .take(LATEST_MAX_BYTES + 1)
        .read_to_end(&mut body)
        .map_err(|error| BridgeError::Invalid(format!("could not read npm's answer for {package}: {error}")))?;
    parse_latest(&body)
}

const REGISTRY_TARBALLS: &str = "https://registry.npmjs.org/";

fn package_name(path: &str) -> &str {
    path.rsplit_once("node_modules/").map_or(path, |(_, name)| name)
}

fn vendor_owns(names: &[&str], package: &str) -> bool {
    names.iter().any(|name| {
        package == *name || package.strip_prefix(name).is_some_and(|rest| rest.starts_with('-'))
    })
}

/// `https://registry.npmjs.org/<pkg>/-/<tarball>`, rejecting traversal,
fn registry_tarball_package(resolved: &str) -> Option<&str> {
    let rest = resolved.strip_prefix(REGISTRY_TARBALLS)?;
    if rest.chars().any(|c| c.is_whitespace() || c == '?' || c == '#') || rest.contains("..") {
        return None;
    }
    let (package, tarball) = rest.split_once("/-/")?;
    if package.is_empty() || tarball.is_empty() || tarball.contains('/') {
        return None;
    }
    Some(package)
}

pub fn check_closure(agent: &UpstreamAgent, version: &str, lockfile: &str) -> Result<(), BridgeError> {
    let refuse = |why: String| BridgeError::Invalid(format!("{} {version} was not installed: {why}", agent.package));
    let value: serde_json::Value =
        serde_json::from_str(lockfile).map_err(|error| refuse(format!("its lockfile is not JSON ({error})")))?;
    let packages = value
        .get("packages")
        .and_then(serde_json::Value::as_object)
        .ok_or_else(|| refuse("its lockfile lists no packages".into()))?;
    let root = packages
        .get(&format!("node_modules/{}", agent.package))
        .ok_or_else(|| refuse("its lockfile does not contain the package".into()))?;
    if root.get("version").and_then(serde_json::Value::as_str) != Some(version) {
        return Err(refuse("its lockfile resolved a different version".into()));
    }
    for (path, entry) in packages.iter().filter(|(path, _)| !path.is_empty()) {
        if !path.starts_with("node_modules/") {
            return Err(refuse(format!("{path} is not inside node_modules")));
        }
        let name = package_name(path);
        if entry.get("link").and_then(serde_json::Value::as_bool) == Some(true)
            || entry.get("inBundle").and_then(serde_json::Value::as_bool) == Some(true)
            || entry.get("bundled").and_then(serde_json::Value::as_bool) == Some(true)
        {
            return Err(refuse(format!("{name} is not a registry package")));
        }
        let integrity = entry.get("integrity").and_then(serde_json::Value::as_str).unwrap_or_default();
        if integrity.strip_prefix("sha512-").is_none_or(str::is_empty) {
            return Err(refuse(format!("{name} carries no SHA-512 integrity")));
        }
        let resolved = entry.get("resolved").and_then(serde_json::Value::as_str).unwrap_or_default();
        let Some(resolved_package) = registry_tarball_package(resolved) else {
            return Err(refuse(format!("{name} does not come from registry.npmjs.org")));
        };
        if let Some(names) = agent.vendor_names {
            if !vendor_owns(names, name) {
                return Err(refuse(format!("{name} is not one of the vendor's packages")));
            }
            if let Some(alias) = entry.get("name") {
                if !alias.as_str().is_some_and(|alias| vendor_owns(names, alias)) {
                    return Err(refuse(format!("{name} aliases a package outside the vendor")));
                }
            }
            if !vendor_owns(names, resolved_package) {
                return Err(refuse(format!("{name} resolves {resolved_package}, not one of the vendor's packages")));
            }
        }
    }
    Ok(())
}

fn compiled_recipe(agent_id: &str) -> Option<RuntimeSource> {
    managed_runtime::builtin_recipes()
        .into_iter()
        .find(|(id, _)| *id == agent_id)
        .map(|(_, source)| source)
}

pub fn pinned_version(agent_id: &str) -> Option<String> {
    compiled_recipe(agent_id).map(|source| match source {
        RuntimeSource::NpmClosure { version, .. } | RuntimeSource::ReleaseArtifact { version, .. } => version,
    })
}

fn manifest_for(agent: &UpstreamAgent, compiled_manifest: &str, version: &str) -> Result<String, BridgeError> {
    let mut manifest: serde_json::Value = serde_json::from_str(compiled_manifest)
        .map_err(|error| BridgeError::Invalid(format!("the compiled manifest is not JSON: {error}")))?;
    let dependencies = manifest
        .get_mut("dependencies")
        .and_then(serde_json::Value::as_object_mut)
        .ok_or_else(|| BridgeError::Invalid("the compiled manifest has no dependencies".into()))?;
    dependencies.clear();
    dependencies.insert(agent.package.to_owned(), serde_json::Value::String(version.to_owned()));
    serde_json::to_string_pretty(&manifest).map_err(|error| BridgeError::Invalid(error.to_string()))
}

fn generate_lockfile(manifest: &str, seed_lockfile: &str) -> Result<String, BridgeError> {
    let directory = tempfile::tempdir()?;
    std::fs::write(directory.path().join("package.json"), manifest)?;
    std::fs::write(directory.path().join("package-lock.json"), seed_lockfile)?;
    let mut command = lockfile_command(directory.path());
    let output = crate::git::command_output_deadline(&mut command, Duration::from_secs(180))
        .map_err(|error| BridgeError::Invalid(format!("npm could not resolve the update: {error}")))?;
    if !output.status.success() {
        return Err(BridgeError::Invalid(format!(
            "npm could not resolve the update: {}",
            crate::secret_interception::sanitize(&String::from_utf8_lossy(&output.stderr)).text
        )));
    }
    Ok(std::fs::read_to_string(directory.path().join("package-lock.json"))?)
}

fn lockfile_command(directory: &Path) -> Command {
    let mut command = Command::new("npm");
    crate::binary::hydrate_command_path(&mut command);
    command
        .args([
            "install",
            "--package-lock-only",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            "--omit=dev",
            "--registry=https://registry.npmjs.org/",
        ])
        .current_dir(directory);
    managed_runtime::use_private_npm_cache(&mut command, &directory.join("npm-cache"));
    for (key, _) in std::env::vars_os() {
        let lower = key.to_string_lossy().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "node_options"
                | "node_repl_external_module"
                | "npm_config_node_options"
                | "npm_config_ignore_scripts"
                | "npm_config_script_shell"
                | "npm_config_registry"
                | "npm_config_package_lock"
        ) {
            command.env_remove(key);
        }
    }
    command
}

pub fn closure_source(agent_id: &str, version: &str) -> Result<RuntimeSource, BridgeError> {
    let compiled = compiled_recipe(agent_id)
        .ok_or_else(|| BridgeError::Invalid(format!("Bridge has no {agent_id} build for this computer")))?;
    let RuntimeSource::NpmClosure { package, version: pin, manifest, lockfile, entrypoint } = compiled.clone() else {
        let RuntimeSource::ReleaseArtifact { version: ref pin, .. } = compiled else {
            unreachable!()
        };
        return if pin == version {
            Ok(compiled)
        } else {
            Err(BridgeError::Invalid(format!("{agent_id} can only be installed at its pinned version")))
        };
    };
    if pin == version {
        return Ok(compiled);
    }
    let agent = upstream_for(agent_id)
        .ok_or_else(|| BridgeError::Invalid(format!("{agent_id} is not kept current from npm")))?;
    let (Some(pinned), Some(wanted)) = (parse_release(&pin), parse_release(version)) else {
        return Err(BridgeError::Invalid(format!("{version:?} is not an exact release")));
    };
    if !accepts(agent.window, &pinned, &wanted) || wanted < pinned {
        return Err(BridgeError::Invalid(format!("{agent_id} {version} is outside the versions Bridge supports")));
    }
    let manifest = manifest_for(agent, &manifest, version)?;
    let lockfile = generate_lockfile(&manifest, &lockfile)?;
    check_closure(agent, version, &lockfile)?;
    let source = RuntimeSource::NpmClosure {
        package,
        version: version.to_owned(),
        manifest: Cow::Owned(manifest),
        lockfile: Cow::Owned(lockfile),
        entrypoint,
    };
    source.validate()?;
    Ok(source)
}

const STAGED_PROBE_TIMEOUT: Duration = Duration::from_secs(30);

pub fn check_staged(agent_id: &str, root: &Path, entrypoint: &Path, version: &str) -> Result<(), BridgeError> {
    let Some(agent) = upstream_for(agent_id) else { return Ok(()) };
    let refuse = |why: String| BridgeError::Invalid(format!("{agent_id} {version} did not pass its check: {why}"));
    let binary = root.join(entrypoint);
    let reported = crate::binary::probe_version_uncached(&binary, STAGED_PROBE_TIMEOUT)
        .ok_or_else(|| refuse("it did not answer --version".into()))?;
    if agent.binary_reports_package_version && first_version(&reported).map(|found| found.to_string()).as_deref() != Some(version) {
        return Err(refuse(format!("it reports {reported:?}")));
    }
    if agent_id == "codex" {
        crate::codex_adapter::probe_app_server(&binary, STAGED_PROBE_TIMEOUT)
            .map_err(|error| refuse(format!("Bridge could not talk to it ({error})")))?;
    }
    if agent_id == "claude" {
        let module = root.join(managed_runtime::claude_sdk_module());
        let node = crate::binary::resolve("node").ok_or_else(|| refuse("Node.js was not found".into()))?;
        let mut command = Command::new(node);
        crate::binary::hydrate_command_path(&mut command);
        command
            .args([
                "--input-type=module",
                "-e",
                "const { pathToFileURL } = await import('node:url'); const mod = await import(pathToFileURL(process.argv[1]).href); if (typeof mod.query !== 'function') throw new Error('SDK does not export query');",
            ])
            .arg(&module)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_REPL_EXTERNAL_MODULE");
        let output = crate::git::command_output_deadline(&mut command, STAGED_PROBE_TIMEOUT)
            .map_err(|error| refuse(format!("Node.js could not load its SDK ({error})")))?;
        if !output.status.success() {
            return Err(refuse(format!(
                "Node.js could not load its SDK: {}",
                crate::secret_interception::sanitize(&String::from_utf8_lossy(&output.stderr)).text
            )));
        }
    }
    Ok(())
}

pub const REFUSED_BACKOFF: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Default)]
struct KeeperState {
    targets: HashMap<String, String>,
    updating: std::collections::HashSet<String>,
    refused: HashMap<(String, String), Instant>,
}

fn state() -> &'static Mutex<KeeperState> {
    static STATE: OnceLock<Mutex<KeeperState>> = OnceLock::new();
    STATE.get_or_init(Mutex::default)
}

fn with_state<T>(work: impl FnOnce(&mut KeeperState) -> T) -> T {
    work(&mut state().lock().unwrap_or_else(std::sync::PoisonError::into_inner))
}

pub fn target_for(agent_id: &str) -> Option<String> {
    target_for_at(agent_id, Instant::now())
}

fn target_for_at(agent_id: &str, now: Instant) -> Option<String> {
    with_state(|state| {
        let remembered = state.targets.get(agent_id)?;
        let backed_off = state
            .refused
            .get(&(agent_id.to_owned(), remembered.clone()))
            .is_some_and(|until| *until > now);
        (!backed_off).then(|| remembered.clone())
    })
    .or_else(|| pinned_version(agent_id))
}

pub fn is_updating(agent_id: &str) -> bool {
    with_state(|state| state.updating.contains(agent_id))
}

fn remember_target(agent_id: &str, version: &str) {
    with_state(|state| state.targets.insert(agent_id.to_owned(), version.to_owned()));
}

fn refused_now(agent_id: &str, version: &str, now: Instant) -> bool {
    with_state(|state| {
        state
            .refused
            .get(&(agent_id.to_owned(), version.to_owned()))
            .is_some_and(|until| *until > now)
    })
}

fn refuse(agent_id: &str, version: &str, now: Instant) {
    with_state(|state| {
        state.refused.retain(|_, until| *until > now);
        state.refused.insert((agent_id.to_owned(), version.to_owned()), now + REFUSED_BACKOFF);
    });
}

pub(crate) fn refuse_release(agent_id: &str, version: &str) {
    refuse(agent_id, version, Instant::now());
}

pub struct UpdatingGuard(String);

impl UpdatingGuard {
    pub fn claim(agent_id: &str) -> Option<Self> {
        with_state(|state| state.updating.insert(agent_id.to_owned())).then(|| Self(agent_id.to_owned()))
    }
}

impl Drop for UpdatingGuard {
    fn drop(&mut self) {
        with_state(|state| state.updating.remove(&self.0));
    }
}

#[cfg(test)]
pub(crate) fn remember_target_for_tests(agent_id: &str, version: &str) {
    remember_target(agent_id, version);
}

#[cfg(test)]
pub(crate) fn reset_for_tests() {
    with_state(|state| *state = KeeperState::default());
}

#[cfg(test)]
pub(crate) fn isolated_state() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    let guard = LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    reset_for_tests();
    guard
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Observation {
    pub in_use: bool,
    pub explicit: bool,
    pub current: Option<String>,
    pub target: Option<String>,
    pub busy: bool,
    pub refused: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Decision {
    Skip(SkipReason),
    Defer,
    Install(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SkipReason {
    PersonChoseCopy,
    NotInUse,
    NoTarget,
    Current,
    BackingOff,
}

pub fn decide(observation: &Observation) -> Decision {
    if observation.explicit {
        return Decision::Skip(SkipReason::PersonChoseCopy);
    }
    if !observation.in_use {
        return Decision::Skip(SkipReason::NotInUse);
    }
    let Some(target) = observation.target.as_deref().filter(|target| parse_release(target).is_some()) else {
        return Decision::Skip(SkipReason::NoTarget);
    };
    if !is_behind(observation.current.as_deref(), target) {
        return Decision::Skip(SkipReason::Current);
    }
    if observation.refused {
        return Decision::Skip(SkipReason::BackingOff);
    }
    if observation.busy {
        return Decision::Defer;
    }
    Decision::Install(target.to_owned())
}

const FIRST_TICK: Duration = Duration::from_secs(90);
const CADENCE: Duration = Duration::from_secs(6 * 60 * 60);
const DEFERRED_CADENCE: Duration = Duration::from_secs(10 * 60);

pub fn next_wait(deferred: bool) -> Duration {
    if deferred { DEFERRED_CADENCE } else { CADENCE }
}

pub fn enabled_by_environment(value: Option<&str>) -> bool {
    !matches!(value.map(str::trim).map(str::to_ascii_lowercase).as_deref(), Some("off" | "0" | "false" | "no"))
}

pub fn start_agent_update_maintenance(core: Arc<crate::runtime::BridgeCore>) {
    if !enabled_by_environment(std::env::var("BRIDGE_AGENT_UPDATES").ok().as_deref()) {
        return;
    }
    let spawned = std::thread::Builder::new().name("agent-updates".into()).spawn(move || {
        std::thread::sleep(FIRST_TICK);
        loop {
            let deferred = tick(&core);
            std::thread::sleep(next_wait(deferred));
        }
    });
    if let Err(error) = spawned {
        eprintln!("bridge: agent updates could not start: {error}");
    }
}

pub fn tick(core: &Arc<crate::runtime::BridgeCore>) -> bool {
    let mut deferred = false;
    for agent in UPSTREAM_AGENTS {
        let Some(pin) = pinned_version(agent.agent_id) else { continue };
        let upstream = match fetch_latest(agent.package) {
            Ok(version) => Some(version),
            Err(error) => {
                eprintln!("bridge: agent updates could not read {}: {error}", agent.package);
                None
            }
        };
        let target = target_version(agent.window, &pin, upstream.as_deref());
        remember_target(agent.agent_id, &target);
        let observation = observe(core, agent.agent_id, &target);
        match decide(&observation) {
            Decision::Install(version) => {
                let Some(guard) = UpdatingGuard::claim(agent.agent_id) else { continue };
                core.events.publish(crate::events::CoreEvent::AdaptersChanged);
                let outcome = crate::managed_agents::install_version_with_gate(
                    agent.agent_id,
                    &version,
                    || promotion_gate(core, agent.agent_id),
                );
                match outcome {
                    Ok(crate::managed_agents::KeeperInstallOutcome::Installed) => {
                        eprintln!("bridge: agent updates installed {} {version}", agent.agent_id);
                        core.adapter_registry.refresh_availability(agent.agent_id);
                    }
                    Ok(crate::managed_agents::KeeperInstallOutcome::Deferred) => {
                        deferred = true;
                    }
                    Ok(
                        crate::managed_agents::KeeperInstallOutcome::AlreadyCurrent
                        | crate::managed_agents::KeeperInstallOutcome::Skipped,
                    ) => {}
                    Err(error) => {
                        eprintln!("bridge: agent updates kept {} as it is: {error}", agent.agent_id);
                        refuse(agent.agent_id, &version, Instant::now());
                    }
                }
                drop(guard);
                core.events.publish(crate::events::CoreEvent::AdaptersChanged);
            }
            Decision::Defer => deferred = true,
            Decision::Skip(_) => {}
        }
    }
    update_catalog_agents(core);
    deferred
}

fn promotion_gate(core: &crate::runtime::BridgeCore, agent_id: &str) -> crate::managed_agents::PromotionGate {
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if crate::managed_agents::explicit_executable(&db, agent_id).is_some() {
        return crate::managed_agents::PromotionGate::Skip;
    }
    if crate::managed_agents::agent_is_busy(&db, agent_id) {
        return crate::managed_agents::PromotionGate::Defer;
    }
    crate::managed_agents::PromotionGate::Proceed
}

fn observe(core: &crate::runtime::BridgeCore, agent_id: &str, target: &str) -> Observation {
    let (owns_managed, managed) = crate::managed_agents::managed_state(agent_id);
    let (in_use, busy, explicit) = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let has_chats = db
            .query_row("SELECT EXISTS(SELECT 1 FROM sessions WHERE harness=?1)", [agent_id], |row| row.get::<_, bool>(0))
            .unwrap_or(false);
        let busy = crate::managed_agents::agent_is_busy(&db, agent_id);
        let explicit = crate::managed_agents::explicit_executable(&db, agent_id).is_some();
        (has_chats || owns_managed, busy, explicit)
    };
    Observation {
        in_use,
        explicit,
        current: managed.or_else(|| launch_copy_version(agent_id)),
        target: Some(target.to_owned()),
        busy,
        refused: refused_now(agent_id, target, Instant::now()),
    }
}

fn launch_copy_version(agent_id: &str) -> Option<String> {
    match agent_id {
        "claude" => Some(managed_runtime::CLAUDE_SDK_VERSION.to_owned()),
        "codex" => crate::codex_adapter::unmanaged_runtime().and_then(|path| crate::binary::version_at(&path)),
        "opencode" => crate::opencode_adapter::resolve_executable(&crate::opencode_adapter::OpenCodeSettings::default())
            .ok()
            .and_then(|path| crate::binary::version_at(&path)),
        _ => None,
    }
}

fn update_catalog_agents(core: &Arc<crate::runtime::BridgeCore>) {
    let data_dir = crate::acp_agents::data_dir(core);
    if crate::acp_registry_install::read_receipts(&data_dir).is_empty() {
        return;
    }
    if let Err(error) = crate::acp_agents::refresh_catalog(&data_dir) {
        eprintln!("bridge: agent updates could not refresh the agent catalog: {error}");
        return;
    }
    core.events.publish(crate::events::CoreEvent::AdaptersChanged);
    for entry in crate::acp_agents::snapshot(core).agents {
        let behind = entry.installed.as_ref().is_some_and(|installed| installed.update_available);
        let running = entry.operation.as_ref().is_some_and(|operation| operation.running);
        if entry.built_in.is_some()
            || !behind
            || running
            || entry.install_method.is_none()
            || refused_now(&entry.id, &entry.version, Instant::now())
        {
            continue;
        }
        match crate::acp_agents::update_for_keeper(core, &entry.id) {
            Ok(crate::acp_agents::KeeperUpdateOutcome::Updated | crate::acp_agents::KeeperUpdateOutcome::Busy) => {}
            Err(error) => {
                eprintln!("bridge: agent updates could not update {}: {error}", entry.id);
                refuse(&entry.id, &entry.version, Instant::now());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(id: &str) -> &'static UpstreamAgent {
        upstream_for(id).unwrap()
    }

    fn release(text: &str) -> Version {
        parse_release(text).unwrap()
    }

    #[test]
    fn the_lockfile_resolve_uses_a_cache_inside_its_own_directory() {
        let directory = Path::new("/resolve");
        let command = lockfile_command(directory);
        let args: Vec<_> = command.get_args().collect();
        let at = args.iter().position(|arg| *arg == "--cache").expect("the resolve passes --cache");
        assert_eq!(Path::new(args[at + 1]), directory.join("npm-cache"));
    }

    #[test]
    fn claude_follows_only_the_pins_minor() {
        let pin = release("0.3.322");
        assert!(accepts(VersionWindow::SameMinor, &pin, &release("0.3.334")));
        assert!(!accepts(VersionWindow::SameMinor, &pin, &release("0.4.0")));
        assert!(!accepts(VersionWindow::SameMinor, &pin, &release("1.0.0")));
        assert_eq!(agent("claude").window, VersionWindow::SameMinor);
        assert_eq!(target_version(VersionWindow::SameMinor, "0.3.322", Some("0.3.334")), "0.3.334");
        assert_eq!(target_version(VersionWindow::SameMinor, "0.3.322", Some("0.4.0")), "0.3.322");
    }

    #[test]
    fn codex_follows_any_newer_release_of_its_major() {
        assert_eq!(agent("codex").window, VersionWindow::SameMajor);
        assert_eq!(target_version(VersionWindow::SameMajor, "0.159.2", Some("0.173.0")), "0.173.0");
        assert_eq!(target_version(VersionWindow::SameMajor, "0.159.2", Some("1.0.0")), "0.159.2");
    }

    #[test]
    fn opencode_follows_its_major_only() {
        assert_eq!(agent("opencode").window, VersionWindow::SameMajor);
        assert_eq!(target_version(VersionWindow::SameMajor, "1.18.32", Some("1.19.6")), "1.19.6");
        assert_eq!(target_version(VersionWindow::SameMajor, "1.18.32", Some("2.0.0")), "1.18.32");
    }

    #[test]
    fn prereleases_ranges_and_garbage_are_never_targets() {
        for upstream in ["0.174.0-alpha.1", "0.174.0+build.5", "latest", "^0.3.0", "", "0.174", "v0.174.0"] {
            assert_eq!(target_version(VersionWindow::SameMajor, "0.159.2", Some(upstream)), "0.159.2", "{upstream:?}");
        }
        assert!(parse_release("0.174.0-alpha.1").is_none());
        assert!(parse_release("0.174.0").is_some());
    }

    #[test]
    fn the_target_never_falls_below_the_pin() {
        assert_eq!(target_version(VersionWindow::SameMajor, "0.159.2", Some("0.150.0")), "0.159.2");
        assert_eq!(target_version(VersionWindow::SameMajor, "0.159.2", Some("0.159.2")), "0.159.2");
        assert_eq!(target_version(VersionWindow::SameMajor, "0.159.2", None), "0.159.2");
    }

    #[test]
    fn versions_are_compared_as_numbers_not_text() {
        assert!(is_behind(Some("0.99.0"), "0.159.2"));
        assert!(!is_behind(Some("0.160.0"), "0.159.2"));
        assert!(!is_behind(Some("0.159.2"), "0.159.2"));
        assert!(is_behind(Some("codex-cli 0.150.0"), "0.159.2"));
        assert!(!is_behind(Some("1.19.6"), "1.19.6"));
        assert!(is_behind(None, "0.159.2"));
        assert!(is_behind(Some("unknown"), "0.159.2"));
        assert!(!is_behind(Some("0.1.0"), "not a version"));
    }

    #[test]
    fn version_lines_yield_their_first_full_version() {
        assert_eq!(first_version("codex-cli 0.172.0").unwrap().to_string(), "0.172.0");
        assert_eq!(first_version("1.19.6").unwrap().to_string(), "1.19.6");
        assert_eq!(first_version("2.1.334 (Claude Code)").unwrap().to_string(), "2.1.334");
        assert_eq!(first_version("v0.3.1").unwrap().to_string(), "0.3.1");
        assert_eq!(first_version("opencode (1.19.6), built today").unwrap().to_string(), "1.19.6");
        assert!(first_version("codex-cli 0.172").is_none());
        assert!(first_version("1.2.3.4").is_none());
        assert!(first_version("1.2.3.").is_none());
        assert!(first_version("1..3").is_none());
        assert!(first_version("").is_none());
    }

    #[test]
    fn scoped_packages_are_escaped_in_the_latest_url() {
        assert_eq!(npm_latest_url("@openai/codex"), "https://registry.npmjs.org/@openai%2Fcodex/latest");
        assert_eq!(npm_latest_url("opencode-ai"), "https://registry.npmjs.org/opencode-ai/latest");
    }

    #[test]
    fn only_a_version_is_read_from_the_latest_document() {
        assert_eq!(parse_latest(br#"{"name":"@openai/codex","version":"0.173.0","dist":{}}"#).unwrap(), "0.173.0");
        for body in [&b"[]"[..], b"{}", br#"{"version":7}"#, br#"{"version":"0.174.0-beta.1"}"#, b"not json"] {
            assert!(parse_latest(body).is_err(), "{}", String::from_utf8_lossy(body));
        }
        let huge = format!(r#"{{"version":"1.0.0","pad":"{}"}}"#, "x".repeat(LATEST_MAX_BYTES as usize));
        assert!(parse_latest(huge.as_bytes()).is_err());
        let large = format!(r#"{{"version":"1.0.0","readme":"{}"}}"#, "x".repeat(512 * 1024));
        assert_eq!(parse_latest(large.as_bytes()).unwrap(), "1.0.0");
        let frame = r#"{"version":"1.0.0","readme":""}"#.len();
        let exact = format!(r#"{{"version":"1.0.0","readme":"{}"}}"#, "x".repeat(LATEST_MAX_BYTES as usize - frame));
        assert_eq!(exact.len() as u64, LATEST_MAX_BYTES);
        assert_eq!(parse_latest(exact.as_bytes()).unwrap(), "1.0.0");
    }

    fn lockfile(entries: &[(&str, &str, &str, &str)]) -> String {
        let mut packages = serde_json::Map::new();
        packages.insert(String::new(), serde_json::json!({ "name": "probe" }));
        for (path, version, integrity, resolved) in entries {
            packages.insert(
                (*path).to_owned(),
                serde_json::json!({ "version": version, "integrity": integrity, "resolved": resolved }),
            );
        }
        serde_json::json!({ "lockfileVersion": 3, "packages": packages }).to_string()
    }

    const NPM: &str = "https://registry.npmjs.org/x/-/x.tgz";
    const CODEX_TGZ: &str = "https://registry.npmjs.org/@openai/codex/-/codex-0.173.0.tgz";
    const OPENCODE_TGZ: &str = "https://registry.npmjs.org/opencode-ai/-/opencode-ai-1.19.6.tgz";

    #[test]
    fn a_vendor_closure_must_pin_registry_tarballs_of_the_vendors_packages() {
        let good = lockfile(&[
            ("node_modules/@openai/codex", "0.173.0", "sha512-a", CODEX_TGZ),
            (
                "node_modules/@openai/codex-darwin-arm64",
                "0.173.0-darwin-arm64",
                "sha512-b",
                "https://registry.npmjs.org/@openai/codex/-/codex-0.173.0-darwin-arm64.tgz",
            ),
        ]);
        check_closure(agent("codex"), "0.173.0", &good).unwrap();

        let cases = [
            ("a stranger package", lockfile(&[("node_modules/@openai/codex", "0.173.0", "sha512-a", CODEX_TGZ), ("node_modules/left-pad", "1.0.0", "sha512-b", NPM)])),
            ("a lookalike", lockfile(&[("node_modules/@openai/codex", "0.173.0", "sha512-a", CODEX_TGZ), ("node_modules/@openai/codexx", "1.0.0", "sha512-b", "https://registry.npmjs.org/@openai/codexx/-/codexx-1.0.0.tgz")])),
            ("mismatched resolved package", lockfile(&[("node_modules/@openai/codex", "0.173.0", "sha512-a", CODEX_TGZ), ("node_modules/@openai/codex-darwin-arm64", "1.0.0", "sha512-b", "https://registry.npmjs.org/evil-pkg/-/evil-pkg-1.0.0.tgz")])),
            ("no integrity", lockfile(&[("node_modules/@openai/codex", "0.173.0", "", CODEX_TGZ)])),
            ("empty sha512", lockfile(&[("node_modules/@openai/codex", "0.173.0", "sha512-", CODEX_TGZ)])),
            ("a weak hash", lockfile(&[("node_modules/@openai/codex", "0.173.0", "sha1-a", CODEX_TGZ)])),
            ("another host", lockfile(&[("node_modules/@openai/codex", "0.173.0", "sha512-a", "https://evil.example/@openai/codex/-/codex-0.173.0.tgz")])),
            ("plain http", lockfile(&[("node_modules/@openai/codex", "0.173.0", "sha512-a", "http://registry.npmjs.org/@openai/codex/-/codex-0.173.0.tgz")])),
            ("path traversal in resolved", lockfile(&[("node_modules/@openai/codex", "0.173.0", "sha512-a", "https://registry.npmjs.org/@openai/codex/../../evil/-/evil.tgz")])),
            ("non node_modules key", lockfile(&[("node_modules/@openai/codex", "0.173.0", "sha512-a", CODEX_TGZ), ("vendor/@openai/codex", "0.173.0", "sha512-b", CODEX_TGZ)])),
            ("another version", lockfile(&[("node_modules/@openai/codex", "0.172.0", "sha512-a", CODEX_TGZ)])),
            ("no root", lockfile(&[("node_modules/@openai/codex-darwin-arm64", "0.173.0", "sha512-a", CODEX_TGZ)])),
        ];
        for (name, lock) in cases {
            assert!(check_closure(agent("codex"), "0.173.0", &lock).is_err(), "{name}");
        }
        let mut aliased: serde_json::Value =
            serde_json::from_str(&lockfile(&[("node_modules/@openai/codex", "0.173.0", "sha512-a", CODEX_TGZ)])).unwrap();
        aliased["packages"]["node_modules/@openai/codex-darwin-arm64"] = serde_json::json!({
            "name": "evil-pkg",
            "version": "1.0.0",
            "integrity": "sha512-b",
            "resolved": CODEX_TGZ,
        });
        assert!(check_closure(agent("codex"), "0.173.0", &aliased.to_string()).is_err());
        assert!(check_closure(agent("codex"), "0.173.0", "not json").is_err());
    }

    #[test]
    fn links_and_bundled_entries_are_refused() {
        let mut value: serde_json::Value =
            serde_json::from_str(&lockfile(&[("node_modules/opencode-ai", "1.19.6", "sha512-a", OPENCODE_TGZ)])).unwrap();
        value["packages"]["node_modules/opencode-darwin-arm64"] = serde_json::json!({ "link": true, "resolved": "../x" });
        assert!(check_closure(agent("opencode"), "1.19.6", &value.to_string()).is_err());
        value["packages"]["node_modules/opencode-darwin-arm64"] =
            serde_json::json!({ "inBundle": true, "integrity": "sha512-a", "resolved": OPENCODE_TGZ });
        assert!(check_closure(agent("opencode"), "1.19.6", &value.to_string()).is_err());
        value["packages"]["node_modules/opencode-darwin-arm64"] =
            serde_json::json!({ "bundled": true, "integrity": "sha512-a", "resolved": OPENCODE_TGZ });
        assert!(check_closure(agent("opencode"), "1.19.6", &value.to_string()).is_err());
    }

    #[test]
    fn claude_admits_third_party_dependencies_but_still_pins_them() {
        let lock = lockfile(&[
            ("node_modules/@anthropic-ai/claude-agent-sdk", "0.3.334", "sha512-a", NPM),
            ("node_modules/zod", "3.25.0", "sha512-b", NPM),
            ("node_modules/body-parser/node_modules/content-type", "2.0.0", "sha512-c", NPM),
        ]);
        check_closure(agent("claude"), "0.3.334", &lock).unwrap();
        let unpinned = lockfile(&[
            ("node_modules/@anthropic-ai/claude-agent-sdk", "0.3.334", "sha512-a", NPM),
            ("node_modules/zod", "3.25.0", "", NPM),
        ]);
        assert!(check_closure(agent("claude"), "0.3.334", &unpinned).is_err());
    }

    #[test]
    fn every_committed_closure_passes_the_same_check() {
        for agent in UPSTREAM_AGENTS {
            let Some(RuntimeSource::NpmClosure { version, lockfile, .. }) = compiled_recipe(agent.agent_id) else {
                continue;
            };
            check_closure(&agent, &version, &lockfile).unwrap_or_else(|error| panic!("{}: {error}", agent.agent_id));
        }
    }

    #[test]
    fn the_pin_installs_the_compiled_recipe_without_npm() {
        for agent in UPSTREAM_AGENTS {
            let Some(pin) = pinned_version(agent.agent_id) else { continue };
            let source = closure_source(agent.agent_id, &pin).unwrap();
            assert_eq!(Some(source), compiled_recipe(agent.agent_id));
        }
    }

    #[test]
    fn a_release_artifact_installs_only_at_its_pin() {
        let Some(pin) = pinned_version("cursor") else { return };
        assert_eq!(Some(closure_source("cursor", &pin).unwrap()), compiled_recipe("cursor"));
        let error = closure_source("cursor", "2099.01.01-0000000").unwrap_err().to_string();
        assert!(error.contains("pinned version"), "{error}");
        assert!(upstream_for("cursor").is_none(), "nothing follows Cursor upstream");
    }

    #[test]
    fn a_version_outside_the_window_is_refused_before_npm_runs() {
        let error = closure_source("claude", "0.4.0").unwrap_err().to_string();
        assert!(error.contains("outside"), "{error}");
        assert!(closure_source("codex", "1.0.0").is_err());
        assert!(closure_source("codex", "0.200.0-alpha.1").is_err());
        assert!(closure_source("codex", "0.1.0").is_err());
        assert!(closure_source("claude", "0.3.1").is_err());
        assert!(closure_source("nobody", "1.0.0").is_err());
    }

    #[test]
    fn the_manifest_names_only_the_requested_release() {
        let manifest = manifest_for(agent("codex"), r#"{"name":"m","dependencies":{"@openai/codex":"0.159.2","extra":"1"}}"#, "0.173.0").unwrap();
        let value: serde_json::Value = serde_json::from_str(&manifest).unwrap();
        assert_eq!(value["dependencies"], serde_json::json!({ "@openai/codex": "0.173.0" }));
        assert_eq!(value["name"], "m");
        assert!(manifest_for(agent("codex"), r#"{"name":"m"}"#, "0.173.0").is_err());
    }

    fn observed() -> Observation {
        Observation {
            in_use: true,
            explicit: false,
            current: Some("0.159.2".into()),
            target: Some("0.173.0".into()),
            busy: false,
            refused: false,
        }
    }

    #[test]
    fn the_keeper_installs_only_a_used_idle_agent_behind_its_target() {
        assert_eq!(decide(&observed()), Decision::Install("0.173.0".into()));
        assert_eq!(decide(&Observation { in_use: false, ..observed() }), Decision::Skip(SkipReason::NotInUse));
        assert_eq!(decide(&Observation { explicit: true, ..observed() }), Decision::Skip(SkipReason::PersonChoseCopy));
        assert_eq!(decide(&Observation { current: Some("0.173.0".into()), ..observed() }), Decision::Skip(SkipReason::Current));
        assert_eq!(decide(&Observation { current: Some("codex-cli 0.180.0".into()), ..observed() }), Decision::Skip(SkipReason::Current));
        assert_eq!(decide(&Observation { busy: true, ..observed() }), Decision::Defer);
        assert_eq!(decide(&Observation { refused: true, ..observed() }), Decision::Skip(SkipReason::BackingOff));
        assert_eq!(decide(&Observation { target: None, ..observed() }), Decision::Skip(SkipReason::NoTarget));
        assert_eq!(decide(&Observation { target: Some("garbled".into()), ..observed() }), Decision::Skip(SkipReason::NoTarget));
    }

    #[test]
    fn an_agent_in_use_with_nothing_that_runs_is_installed() {
        assert_eq!(decide(&Observation { current: None, ..observed() }), Decision::Install("0.173.0".into()));
    }

    #[test]
    fn an_explicit_copy_wins_over_every_other_reason() {
        let chosen = Observation { explicit: true, current: None, busy: true, refused: true, ..observed() };
        assert_eq!(decide(&chosen), Decision::Skip(SkipReason::PersonChoseCopy));
    }

    #[test]
    fn a_refused_release_backs_off_but_a_newer_one_is_tried() {
        let _state = isolated_state();
        let now = Instant::now();
        refuse("codex", "0.173.0", now);
        assert!(refused_now("codex", "0.173.0", now));
        assert!(!refused_now("codex", "0.174.0", now));
        assert!(!refused_now("opencode", "0.173.0", now));
        assert!(!refused_now("codex", "0.173.0", now + REFUSED_BACKOFF + Duration::from_secs(1)));
        assert!(refused_now("codex", "0.173.0", now + Duration::from_secs(23 * 60 * 60)));
        assert!(!refused_now("codex", "0.173.0", now + Duration::from_secs(24 * 60 * 60)));
        reset_for_tests();
    }

    #[test]
    fn the_updating_mark_is_exclusive_and_cleared_on_drop() {
        let _state = isolated_state();
        let guard = UpdatingGuard::claim("codex").unwrap();
        assert!(is_updating("codex"));
        assert!(UpdatingGuard::claim("codex").is_none());
        assert!(!is_updating("opencode"));
        drop(guard);
        assert!(!is_updating("codex"));
        assert!(UpdatingGuard::claim("codex").is_some());
        reset_for_tests();
    }

    #[test]
    fn the_target_is_the_pin_until_the_keeper_has_looked() {
        let _state = isolated_state();
        let now = Instant::now();
        assert_eq!(target_for_at("codex", now), pinned_version("codex"));
        remember_target("codex", "0.200.0");
        assert_eq!(target_for_at("codex", now).as_deref(), Some("0.200.0"));
        refuse("codex", "0.200.0", now);
        assert_eq!(target_for_at("codex", now), pinned_version("codex"));
        assert_eq!(target_for_at("codex", now + REFUSED_BACKOFF).as_deref(), Some("0.200.0"));
        remember_target("codex", "0.201.0");
        assert_eq!(target_for_at("codex", now).as_deref(), Some("0.201.0"));
        reset_for_tests();
    }

    #[test]
    fn the_keeper_looks_every_six_hours_and_soon_after_a_deferral() {
        assert_eq!(next_wait(false), Duration::from_secs(6 * 60 * 60));
        assert_eq!(next_wait(true), Duration::from_secs(10 * 60));
        assert_eq!(FIRST_TICK, Duration::from_secs(90));
    }

    #[test]
    fn the_environment_switch_turns_the_keeper_off() {
        for off in ["off", "OFF", "0", "false", " no "] {
            assert!(!enabled_by_environment(Some(off)), "{off}");
        }
        for on in [None, Some("on"), Some("1"), Some("")] {
            assert!(enabled_by_environment(on), "{on:?}");
        }
    }

    #[cfg(unix)]
    fn script(dir: &Path, name: &str, body: &str) -> std::path::PathBuf {
        let path = dir.join(name);
        crate::test_exec::write_executable(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        path
    }

    #[cfg(unix)]
    fn fake_codex(dir: &Path, name: &str, version: &str, server: &str) {
        script(
            dir,
            name,
            &format!(
                "if [ \"$1\" = --version ]; then echo '{version}'; exit 0; fi\nif [ \"$1\" = app-server ]; then read line; {server}; fi\nexit 9"
            ),
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_staged_binary_must_run_and_report_its_release() {
        let dir = tempfile::tempdir().unwrap();
        let answers = r#"echo '{"id":1,"result":{"userAgent":"codex"}}'"#;
        fake_codex(dir.path(), "good", "codex-cli 0.173.0", answers);
        fake_codex(dir.path(), "old", "codex-cli 0.172.0", answers);
        fake_codex(dir.path(), "silent", "", answers);
        script(dir.path(), "broken", "echo 'codex-cli 0.173.0'; exit 3");
        check_staged("codex", dir.path(), Path::new("good"), "0.173.0").unwrap();
        for name in ["old", "silent", "broken", "missing"] {
            assert!(check_staged("codex", dir.path(), Path::new(name), "0.173.0").is_err(), "{name}");
        }
        check_staged("cursor", dir.path(), Path::new("missing"), "1").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_staged_codex_must_answer_the_app_server_handshake() {
        let dir = tempfile::tempdir().unwrap();
        fake_codex(dir.path(), "refuses", "codex-cli 0.173.0", r#"echo '{"id":1,"error":{"code":-32600,"message":"unknown method"}}'"#);
        fake_codex(dir.path(), "garbles", "codex-cli 0.173.0", "echo 'not json'");
        fake_codex(dir.path(), "hangs", "codex-cli 0.173.0", "sleep 600");
        fake_codex(dir.path(), "quits", "codex-cli 0.173.0", "exit 0");
        for name in ["refuses", "garbles", "quits"] {
            let error = check_staged("codex", dir.path(), Path::new(name), "0.173.0").unwrap_err().to_string();
            assert!(error.contains("could not talk to it"), "{name}: {error}");
        }
        let started = Instant::now();
        let error = crate::codex_adapter::probe_app_server(&dir.path().join("hangs"), Duration::from_millis(400)).unwrap_err();
        assert!(error.to_string().contains("did not answer"), "{error}");
        assert!(error.to_string().contains("400 ms"), "{error}");
        assert!(started.elapsed() < Duration::from_secs(10), "the probe is bounded: {:?}", started.elapsed());
    }

    #[cfg(unix)]
    #[test]
    fn a_claude_binary_reports_its_own_version_but_its_sdk_must_load() {
        let dir = tempfile::tempdir().unwrap();
        script(dir.path(), "claude", "echo '2.1.334 (Claude Code)'");
        let module = dir.path().join(managed_runtime::claude_sdk_module());
        std::fs::create_dir_all(module.parent().unwrap()).unwrap();
        if crate::binary::resolve("node").is_none() {
            return;
        }
        std::fs::write(&module, "export const query = () => {};\n").unwrap();
        check_staged("claude", dir.path(), Path::new("claude"), "0.3.334").unwrap();
        std::fs::write(&module, "export const ok = 1;\n").unwrap();
        let missing_query = check_staged("claude", dir.path(), Path::new("claude"), "0.3.334").unwrap_err().to_string();
        assert!(missing_query.contains("SDK"), "{missing_query}");
        std::fs::write(&module, "throw new Error('broken sdk');\n").unwrap();
        let error = check_staged("claude", dir.path(), Path::new("claude"), "0.3.334").unwrap_err().to_string();
        assert!(error.contains("SDK"), "{error}");
    }
}
