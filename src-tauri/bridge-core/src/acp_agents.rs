//! The ACP Registry as a Bridge surface: the catalog with this host's install
//! state, and the operations that change it.
//!
//! This module holds no install or protocol logic of its own. It joins the
//! catalog ([`crate::acp_registry`]), the receipts ([`crate::acp_registry_install`])
//! and the live adapters ([`crate::registry_acp_adapter`]) into the one shape a
//! client draws, and keeps the adapter registry in step with what is on disk:
//! an install registers a harness, a removal unregisters it, and boot
//! registers every receipt it finds.
//!
//! **Nothing here touches the network implicitly, and nothing slow runs on a
//! request.** Reading the catalog reads the cache. A refresh, an install and a
//! sign-in each return at once and finish on a thread of their own, announcing
//! themselves with `adapters_changed`: the daemon answers a connection's
//! requests one at a time, so a slow CDN or a person in a browser must never
//! hold that connection.
//!
//! **One operation per agent.** Install, update, sign-in and removal all claim
//! the agent in one table first and are refused while another holds it, so a
//! removal cannot run underneath a sign-in, and a panicking operation releases
//! its claim instead of wedging the agent until restart.

use crate::{
    acp_registry::{self, RegistryAgent},
    acp_registry_install::{self, AgentReceipt},
    acp_session::{AcpAuthKind, AcpAuthMethod},
    adapters::AdapterRegistry,
    events::CoreEvent,
    registry_acp_adapter::{LoginCommand, RegistryAcpAdapter},
    runtime::BridgeCore,
    BridgeError,
};
use bridge_protocol::messages::{
    AcpAgentOperation, AcpInstalledAgent, AcpRegistryEntry, AcpRegistrySnapshot, AcpSignInKind,
    AcpSignInMethod,
};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    panic::{catch_unwind, AssertUnwindSafe},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

/// The outcome of the last refresh, per data directory, so a snapshot read
/// from cache can still say the catalog is old and why.
static LAST_REFRESH: Mutex<Option<HashMap<PathBuf, (bool, Option<String>)>>> = Mutex::new(None);

fn remember_refresh(data_dir: &Path, stale: bool, error: Option<String>) {
    LAST_REFRESH
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get_or_insert_with(HashMap::new)
        .insert(data_dir.to_path_buf(), (stale, error));
}

fn last_refresh(data_dir: &Path) -> (bool, Option<String>) {
    LAST_REFRESH
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .as_ref()
        .and_then(|outcomes| outcomes.get(data_dir).cloned())
        .unwrap_or((false, None))
}

/// Installs and sign-ins in flight, and the last failure of each, keyed by
/// data directory and agent id.
static OPERATIONS: Mutex<Option<HashMap<(PathBuf, String), AcpAgentOperation>>> = Mutex::new(None);

fn operation(data_dir: &Path, agent_id: &str) -> Option<AcpAgentOperation> {
    OPERATIONS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .as_ref()
        .and_then(|operations| operations.get(&(data_dir.to_path_buf(), agent_id.to_owned())).cloned())
}

fn set_operation(data_dir: &Path, agent_id: &str, operation: Option<AcpAgentOperation>) {
    let mut guard = OPERATIONS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let operations = guard.get_or_insert_with(HashMap::new);
    let key = (data_dir.to_path_buf(), agent_id.to_owned());
    match operation {
        Some(operation) => {
            operations.insert(key, operation);
        }
        None => {
            operations.remove(&key);
        }
    }
}

/// Claim the agent for one operation, returning false when another already holds it.
fn try_begin(data_dir: &Path, agent_id: &str, kind: &str) -> bool {
    let mut guard = OPERATIONS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let operations = guard.get_or_insert_with(HashMap::new);
    let key = (data_dir.to_path_buf(), agent_id.to_owned());
    if operations.get(&key).is_some_and(|operation| operation.running) {
        return false;
    }
    operations.insert(key, AcpAgentOperation { kind: kind.to_owned(), running: true, error: None });
    true
}

/// Claim the agent for one background operation, refusing a second.
fn begin(data_dir: &Path, agent_id: &str, kind: &str) -> Result<(), BridgeError> {
    if !try_begin(data_dir, agent_id, kind) {
        return Err(BridgeError::Invalid(format!("{agent_id} is busy; wait for the current step to finish")));
    }
    Ok(())
}

/// Run `work` with a panic turned into an error, so the operation it belongs
/// to always ends and never holds its agent forever.
fn contained<T>(work: impl FnOnce() -> Result<T, BridgeError>) -> Result<T, BridgeError> {
    catch_unwind(AssertUnwindSafe(work))
        .unwrap_or_else(|_| Err(BridgeError::Invalid("the operation stopped unexpectedly".into())))
}

/// Record how an operation ended: cleared on success, kept with its error on
/// failure so a client can show it.
fn finish(data_dir: &Path, agent_id: &str, kind: &str, outcome: &Result<(), BridgeError>) {
    set_operation(
        data_dir,
        agent_id,
        outcome.as_ref().err().map(|error| AcpAgentOperation {
            kind: kind.to_owned(),
            running: false,
            error: Some(error.to_string()),
        }),
    );
}

/// Run `work` off the request thread, record how it ended, and tell clients.
fn in_background(
    core: &Arc<BridgeCore>,
    agent_id: &str,
    kind: &'static str,
    work: impl FnOnce(&Arc<BridgeCore>) -> Result<(), BridgeError> + Send + 'static,
) -> Result<(), BridgeError> {
    let directory = data_dir(core);
    begin(&directory, agent_id, kind)?;
    let worker = Arc::clone(core);
    let (id, worker_directory) = (agent_id.to_owned(), directory.clone());
    let name: String = format!("acp-{kind}-{id}").chars().take(30).collect();
    let spawned = std::thread::Builder::new().name(name).spawn(move || {
        let outcome = contained(|| work(&worker));
        finish(&worker_directory, &id, kind, &outcome);
        worker.events.publish(CoreEvent::AdaptersChanged);
    });
    if let Err(error) = spawned {
        set_operation(&directory, agent_id, None);
        return Err(BridgeError::Invalid(error.to_string()));
    }
    core.events.publish(CoreEvent::AdaptersChanged);
    Ok(())
}

pub fn data_dir(core: &BridgeCore) -> PathBuf {
    core.database_path
        .parent()
        .map_or_else(|| PathBuf::from("."), Path::to_path_buf)
}

fn adapters_changed(core: &BridgeCore) -> Arc<dyn Fn() + Send + Sync> {
    let events = core.events.clone();
    Arc::new(move || events.publish(CoreEvent::AdaptersChanged))
}

/// Register a harness for every installed registry agent. Called once at
/// boot; a receipt that no longer describes a runnable install is skipped.
pub fn register_installed(
    registry: &AdapterRegistry,
    data_dir: &Path,
    notify: Option<Arc<dyn Fn() + Send + Sync>>,
) -> usize {
    acp_registry_install::read_receipts(data_dir)
        .into_iter()
        .filter(|receipt| {
            registry
                .register_registry_agent(Arc::new(RegistryAcpAdapter::new(receipt.clone(), notify.clone())))
                .is_ok()
        })
        .count()
}

fn sign_in_method(method: &AcpAuthMethod) -> AcpSignInMethod {
    let (kind, terminal, variables, link) = match &method.kind {
        AcpAuthKind::Agent { terminal } => (AcpSignInKind::Agent, terminal.is_some(), Vec::new(), None),
        AcpAuthKind::Terminal { .. } => (AcpSignInKind::Terminal, true, Vec::new(), None),
        AcpAuthKind::EnvVar { variables, link } => (AcpSignInKind::EnvVar, false, variables.clone(), link.clone()),
    };
    AcpSignInMethod {
        id: method.id.clone(),
        name: method.name.clone(),
        description: method.description.clone(),
        kind,
        terminal,
        variables,
        link,
    }
}

/// Whether a sign-in method only works with a key the agent does not have.
/// Antigravity lists these two as methods it runs itself, but running one
/// neither asks for a key nor takes one: it reads the environment.
fn lacks_its_credential(agent_id: &str, method_id: &str, has: impl Fn(&str) -> bool) -> bool {
    match (agent_id, method_id) {
        ("antigravity-acp", "gemini-api-key") => !has("GEMINI_API_KEY"),
        ("antigravity-acp", "agent-platform") => {
            !(has("GOOGLE_API_KEY") || (has("GOOGLE_CLOUD_PROJECT") && has("GOOGLE_CLOUD_LOCATION")))
        }
        _ => false,
    }
}

fn installed(registry: &AdapterRegistry, receipt: &AgentReceipt, listed: Option<&RegistryAgent>) -> AcpInstalledAgent {
    let has = |name: &str| {
        receipt.env.get(name).cloned().or_else(|| std::env::var(name).ok()).is_some_and(|value| !value.trim().is_empty())
    };
    AcpInstalledAgent {
        version: receipt.version.clone(),
        distribution: receipt.distribution.as_str().to_owned(),
        installed_at: receipt.installed_at.clone(),
        update_available: listed.is_some_and(|agent| agent.version != receipt.version),
        sign_in_methods: registry
            .with_registry_agent(&receipt.agent_id, |adapter| {
                adapter
                    .auth_methods()
                    .iter()
                    .filter(|method| !lacks_its_credential(&receipt.agent_id, &method.id, has))
                    .map(sign_in_method)
                    .collect()
            })
            .unwrap_or_default(),
        signed_in: registry
            .with_registry_agent(&receipt.agent_id, RegistryAcpAdapter::signed_in)
            .unwrap_or(false),
        checking: registry
            .with_registry_agent(&receipt.agent_id, RegistryAcpAdapter::checking)
            .unwrap_or(false),
        problem: registry
            .with_registry_agent(&receipt.agent_id, RegistryAcpAdapter::problem)
            .flatten(),
    }
}

/// Only an HTTPS link leaves the catalog: a registry entry must not be able to
/// put a `javascript:`, `file:` or other scheme behind a "Source" link.
fn https_only(url: Option<&String>) -> Option<String> {
    url.map(|url| url.trim())
        .filter(|url| url.starts_with("https://") && !url.chars().any(char::is_whitespace))
        .map(str::to_owned)
}

fn distributions(agent: &RegistryAgent) -> Vec<String> {
    let mut offered = Vec::new();
    if !agent.distribution.binary.is_empty() {
        offered.push("binary".to_owned());
    }
    if agent.distribution.npx.is_some() {
        offered.push("npx".to_owned());
    }
    if agent.distribution.uvx.is_some() {
        offered.push("uvx".to_owned());
    }
    offered
}

/// The catalog joined with this host's installs, from cache only.
pub fn snapshot_for(registry: &AdapterRegistry, data_dir: &Path) -> AcpRegistrySnapshot {
    let catalog = acp_registry::cached_catalog(data_dir);
    let mut receipts: BTreeMap<String, AgentReceipt> = acp_registry_install::read_receipts(data_dir)
        .into_iter()
        .map(|receipt| (receipt.agent_id.clone(), receipt))
        .collect();
    let mut agents: Vec<AcpRegistryEntry> = catalog
        .as_ref()
        .map(|catalog| catalog.index.agents.as_slice())
        .unwrap_or_default()
        .iter()
        .filter(|agent| acp_registry::is_safe_agent_id(&agent.id))
        .map(|agent| {
            let receipt = receipts.remove(&agent.id);
            AcpRegistryEntry {
                id: agent.id.clone(),
                name: agent.name.clone(),
                version: agent.version.clone(),
                description: agent.description.clone(),
                authors: agent.authors.clone(),
                license: agent.license.clone(),
                website: https_only(agent.website.as_ref()),
                repository: https_only(agent.repository.as_ref()),
                icon: acp_registry::cached_icon(data_dir, &agent.id, &agent.version),
                distributions: distributions(agent),
                install_method: acp_registry_install::choose_distribution(agent)
                    .map(|kind| kind.as_str().to_owned()),
                built_in: acp_registry::builtin_alias(&agent.id).map(str::to_owned),
                installed: receipt.as_ref().map(|receipt| installed(registry, receipt, Some(agent))),
                delisted: false,
                operation: operation(data_dir, &agent.id),
            }
        })
        .collect();
    // An install the registry no longer lists stays visible, so it can still
    // be signed in to or removed.
    agents.extend(receipts.into_values().map(|receipt| AcpRegistryEntry {
        id: receipt.agent_id.clone(),
        name: receipt.name.clone(),
        version: receipt.version.clone(),
        description: receipt.description.clone(),
        authors: Vec::new(),
        license: String::new(),
        website: None,
        repository: None,
        icon: acp_registry::cached_icon(data_dir, &receipt.agent_id, &receipt.version),
        distributions: vec![receipt.distribution.as_str().to_owned()],
        install_method: None,
        built_in: None,
        installed: Some(installed(registry, &receipt, None)),
        delisted: true,
        operation: operation(data_dir, &receipt.agent_id),
    }));
    agents.sort_by_cached_key(|entry| entry.name.to_lowercase());
    let (stale, error) = last_refresh(data_dir);
    AcpRegistrySnapshot {
        agents,
        fetched_at: catalog.map(|catalog| catalog.fetched_at),
        stale,
        error,
        platform: acp_registry::PlatformTarget::current().map(|target| target.as_key().to_owned()),
        refreshing: is_refreshing(data_dir),
    }
}

pub fn snapshot(core: &BridgeCore) -> AcpRegistrySnapshot {
    snapshot_for(&core.adapter_registry, &data_dir(core))
}

/// Fetch the registry (conditionally, by ETag) and any missing logos.
pub fn refresh_catalog(data_dir: &Path) -> Result<acp_registry::Catalog, BridgeError> {
    match acp_registry::refresh(data_dir) {
        Ok(refreshed) => {
            let error = match &refreshed.outcome {
                acp_registry::RefreshOutcome::Offline(reason) | acp_registry::RefreshOutcome::FetchedUncached(reason) => {
                    Some(reason.clone())
                }
                _ => None,
            };
            remember_refresh(data_dir, refreshed.catalog.stale, error);
            acp_registry::fetch_missing_icons(data_dir, &refreshed.catalog.index.agents);
            Ok(refreshed.catalog)
        }
        Err(error) => {
            remember_refresh(data_dir, true, Some(error.to_string()));
            Err(error)
        }
    }
}

/// Data directories with a catalog refresh in flight.
static REFRESHING: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());

fn is_refreshing(data_dir: &Path) -> bool {
    REFRESHING
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .contains(data_dir)
}

/// Start a catalog and logo refresh in the background, unless one is already
/// running, and return the cached snapshot marked as refreshing. A failed
/// refresh is reported on the next snapshot, not as an error: the cached
/// catalog is still worth drawing.
pub fn refresh(core: &Arc<BridgeCore>) -> AcpRegistrySnapshot {
    let directory = data_dir(core);
    let claimed = REFRESHING
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(directory.clone());
    if claimed {
        let worker = Arc::clone(core);
        let worker_directory = directory.clone();
        let spawned = std::thread::Builder::new().name("acp-registry-refresh".into()).spawn(move || {
            drop(contained(|| refresh_catalog(&worker_directory)));
            REFRESHING
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&worker_directory);
            worker.events.publish(CoreEvent::AdaptersChanged);
        });
        if spawned.is_err() {
            REFRESHING
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&directory);
        }
    }
    snapshot(core)
}

/// Outcome of one synchronous keeper update for an installed registry agent.
#[derive(Debug, PartialEq, Eq)]
pub enum KeeperUpdateOutcome {
    Updated,
    /// Another operation (e.g. sign-in or removal) already holds this agent.
    Busy,
}

/// Update one installed registry agent synchronously on the caller's thread
/// (used by the background keeper so it sees real install failures and backs
/// them off instead of detaching a thread and assuming success).
pub fn update_for_keeper(
    core: &Arc<BridgeCore>,
    agent_id: &str,
) -> Result<KeeperUpdateOutcome, BridgeError> {
    let data_dir = data_dir(core);
    if let Some(harness) = acp_registry::builtin_alias(agent_id) {
        return Err(BridgeError::Invalid(format!(
            "{agent_id} is built into Bridge as the {harness} agent"
        )));
    }
    if !acp_registry::is_safe_agent_id(agent_id) {
        return Err(BridgeError::Invalid(format!("{agent_id:?} is not a valid agent id")));
    }
    if !try_begin(&data_dir, agent_id, "update") {
        return Ok(KeeperUpdateOutcome::Busy);
    }
    core.events.publish(CoreEvent::AdaptersChanged);
    let outcome = contained(|| install_now(core, agent_id));
    finish(&data_dir, agent_id, "update", &outcome);
    core.events.publish(CoreEvent::AdaptersChanged);
    outcome.map(|()| KeeperUpdateOutcome::Updated)
}

/// Install (or update) one agent from the registry and register it as a
/// harness without a restart. Returns at once; the work runs in the
/// background and its progress is on the snapshot.
pub fn install(core: &Arc<BridgeCore>, agent_id: &str) -> Result<AcpRegistrySnapshot, BridgeError> {
    let data_dir = data_dir(core);
    if let Some(harness) = acp_registry::builtin_alias(agent_id) {
        return Err(BridgeError::Invalid(format!(
            "{agent_id} is built into Bridge as the {harness} agent"
        )));
    }
    if !acp_registry::is_safe_agent_id(agent_id) {
        return Err(BridgeError::Invalid(format!("{agent_id:?} is not a valid agent id")));
    }
    let kind = if acp_registry_install::read_receipt(&data_dir, agent_id).is_some() { "update" } else { "install" };
    let id = agent_id.to_owned();
    in_background(core, agent_id, kind, move |core| install_now(core, &id))?;
    Ok(snapshot(core))
}

fn install_now(core: &Arc<BridgeCore>, agent_id: &str) -> Result<(), BridgeError> {
    let data_dir = data_dir(core);
    let catalog = match acp_registry::cached_catalog(&data_dir) {
        Some(catalog) => catalog,
        None => refresh_catalog(&data_dir)?,
    };
    let agent = catalog
        .index
        .agents
        .iter()
        .find(|agent| agent.id == agent_id)
        .ok_or_else(|| BridgeError::Invalid(format!("{agent_id} is not in the ACP Registry")))?;
    let receipt = acp_registry_install::install(&data_dir, agent, Some(&catalog.fetched_at))?;
    acp_registry::fetch_missing_icons(&data_dir, std::slice::from_ref(agent));
    let replaced = core
        .adapter_registry
        .with_registry_agent(agent_id, RegistryAcpAdapter::known_models)
        .flatten();
    core.adapter_registry
        .register_registry_agent(Arc::new(RegistryAcpAdapter::updating(receipt, Some(adapters_changed(core)), replaced)))
}

/// Remove an installed agent and its harness. Its chats keep their history.
///
/// The harness is unregistered before any file is touched, so a removal that
/// fails part way never leaves a harness pointing at a half-deleted install;
/// if the receipt survives the failure, the harness is put back.
pub fn uninstall(core: &Arc<BridgeCore>, agent_id: &str) -> Result<AcpRegistrySnapshot, BridgeError> {
    let data_dir = data_dir(core);
    begin(&data_dir, agent_id, "remove")?;
    let outcome = contained(|| {
        core.adapter_registry.unregister_registry_agent(agent_id);
        let removed = acp_registry_install::uninstall(&data_dir, agent_id);
        if removed.is_err() {
            if let Some(receipt) = acp_registry_install::read_receipt(&data_dir, agent_id) {
                drop(core.adapter_registry.register_registry_agent(Arc::new(RegistryAcpAdapter::new(
                    receipt,
                    Some(adapters_changed(core)),
                ))));
            }
        }
        removed
    });
    finish(&data_dir, agent_id, "remove", &outcome);
    core.events.publish(CoreEvent::AdaptersChanged);
    outcome?;
    Ok(snapshot(core))
}

/// Run one of the agent's own sign-in methods in the background. The person
/// may take minutes in a browser; the snapshot shows it running meanwhile.
pub fn authenticate(core: &Arc<BridgeCore>, agent_id: &str, method_id: &str) -> Result<AcpRegistrySnapshot, BridgeError> {
    if core.adapter_registry.with_registry_agent(agent_id, |_| ()).is_none() {
        return Err(BridgeError::Invalid(format!("{agent_id} is not installed")));
    }
    let (id, method) = (agent_id.to_owned(), method_id.to_owned());
    in_background(core, agent_id, "sign_in", move |core| {
        core.adapter_registry
            .with_registry_agent(&id, |adapter| adapter.authenticate(&method))
            .ok_or_else(|| BridgeError::Invalid(format!("{id} is no longer installed")))?
    })?;
    Ok(snapshot(core))
}

/// The terminal sign-in command for an installed registry agent, or `None`
/// when `agent_id` is not one. `method_id` picks one of its terminal methods.
pub fn terminal_login(
    core: &BridgeCore,
    agent_id: &str,
    method_id: Option<&str>,
) -> Option<Result<LoginCommand, BridgeError>> {
    core.adapter_registry
        .with_registry_agent(agent_id, |adapter| adapter.terminal_login(method_id))
}

/// After a terminal sign-in ends, prove the outcome with a real session in
/// the background. Returns false when `agent_id` is not a registry agent.
pub fn verify_after_login(core: &BridgeCore, agent_id: &str) -> bool {
    core.adapter_registry
        .with_registry_agent(agent_id, RegistryAcpAdapter::verify_in_background)
        .is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_marks_builtins_installs_and_delisted_agents() {
        let data = tempfile::tempdir().unwrap();
        let document = include_str!("../../../testing/fixtures/acp-registry-v1.json");
        acp_registry::write_cache(
            &acp_registry::cache_path(data.path()),
            &acp_registry::CachedCatalog {
                fetched_at: "2026-12-01T00:00:00Z".into(),
                source_url: acp_registry::REGISTRY_INDEX_URL.into(),
                etag: None,
                document: document.into(),
            },
        )
        .unwrap();
        // A delisted install: a receipt for an id the catalog does not carry.
        let root = acp_registry_install::agents_root(data.path()).join("gone-agent");
        std::fs::create_dir_all(root.join("1.0.0-binary")).unwrap();
        let executable = root.join("1.0.0-binary").join("agent");
        std::fs::write(&executable, "#!/bin/sh\n").unwrap();
        let receipt = AgentReceipt {
            schema: 1,
            agent_id: "gone-agent".into(),
            name: "Gone Agent".into(),
            version: "1.0.0".into(),
            description: "No longer listed".into(),
            distribution: acp_registry_install::DistributionKind::Binary,
            install_dir: root.join("1.0.0-binary"),
            executable,
            args: vec![],
            env: BTreeMap::new(),
            path_prepend: vec![],
            archive: None,
            sha256: None,
            package: None,
            platform: "darwin-aarch64".into(),
            installed_at: "2026-12-01T00:00:00Z".into(),
            registry_fetched_at: None,
        };
        std::fs::write(root.join("receipt.json"), serde_json::to_vec(&receipt).unwrap()).unwrap();

        let registry = AdapterRegistry::empty();
        let snapshot = snapshot_for(&registry, data.path());
        let listed = acp_registry::parse_index(document).unwrap().agents.len();
        assert_eq!(snapshot.agents.len(), listed + 1);
        assert_eq!(snapshot.fetched_at.as_deref(), Some("2026-12-01T00:00:00Z"));
        let names: Vec<_> = snapshot.agents.iter().map(|entry| entry.name.to_lowercase()).collect();
        let mut sorted = names.clone();
        sorted.sort();
        assert_eq!(names, sorted, "entries are sorted by name");
        let claude = snapshot.agents.iter().find(|entry| entry.id == "claude-acp").unwrap();
        assert_eq!(claude.built_in.as_deref(), Some("claude"));
        let gone = snapshot.agents.iter().find(|entry| entry.id == "gone-agent").unwrap();
        assert!(gone.delisted);
        assert_eq!(gone.installed.as_ref().unwrap().version, "1.0.0");
        assert!(!gone.installed.as_ref().unwrap().update_available);
    }

    #[test]
    fn a_sign_in_that_needs_a_missing_key_is_not_offered() {
        let lacks = |method: &str, set: &[&str]| lacks_its_credential("antigravity-acp", method, |name| set.contains(&name));
        assert!(lacks("gemini-api-key", &["GOOGLE_API_KEY"]));
        assert!(!lacks("gemini-api-key", &["GEMINI_API_KEY"]));
        assert!(lacks("agent-platform", &["GOOGLE_CLOUD_PROJECT"]));
        assert!(!lacks("agent-platform", &["GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"]));
        assert!(!lacks("agent-platform", &["GOOGLE_API_KEY"]));
        assert!(!lacks("oauth-personal", &[]));
        assert!(!lacks_its_credential("gemini", "gemini-api-key", |_| false), "other agents are left alone");
    }

    #[test]
    fn a_second_operation_on_a_busy_agent_is_refused() {
        let data = tempfile::tempdir().unwrap();
        assert!(try_begin(data.path(), "gemini", "install"));
        assert!(!try_begin(data.path(), "gemini", "update"), "keeper sees busy without clobbering");
        let error = begin(data.path(), "gemini", "sign_in").unwrap_err().to_string();
        assert!(error.contains("busy"), "{error}");
        // Another agent, or the same id under another data dir, is independent.
        begin(data.path(), "amp-acp", "install").unwrap();
        let other = tempfile::tempdir().unwrap();
        begin(other.path(), "gemini", "install").unwrap();
        // A finished operation keeps its failure for the client to show, and
        // no longer blocks a retry.
        set_operation(data.path(), "gemini", Some(AcpAgentOperation { kind: "install".into(), running: false, error: Some("npm failed".into()) }));
        assert_eq!(operation(data.path(), "gemini").unwrap().error.as_deref(), Some("npm failed"));
        begin(data.path(), "gemini", "install").unwrap();
    }

    #[test]
    fn a_panicking_operation_releases_its_agent() {
        let data = tempfile::tempdir().unwrap();
        begin(data.path(), "goose", "install").unwrap();
        let outcome = contained(|| -> Result<(), BridgeError> { panic!("installer bug") });
        finish(data.path(), "goose", "install", &outcome);
        let recorded = operation(data.path(), "goose").unwrap();
        assert!(!recorded.running);
        assert!(recorded.error.unwrap().contains("stopped unexpectedly"));
        begin(data.path(), "goose", "remove").unwrap();
    }

    #[test]
    fn only_https_source_links_leave_the_catalog() {
        assert_eq!(https_only(Some(&"https://github.com/block/goose".to_owned())).as_deref(), Some("https://github.com/block/goose"));
        for hostile in ["javascript:alert(1)", "file:///etc/passwd", "http://example.com", "https://example.com/ javascript:x", " data:text/html,x"] {
            assert_eq!(https_only(Some(&hostile.to_owned())), None, "{hostile}");
        }
        assert_eq!(https_only(None), None);
    }

    #[test]
    fn an_empty_data_dir_has_an_empty_snapshot() {
        let data = tempfile::tempdir().unwrap();
        let snapshot = snapshot_for(&AdapterRegistry::empty(), data.path());
        assert!(snapshot.agents.is_empty());
        assert!(snapshot.fetched_at.is_none());
    }
}
