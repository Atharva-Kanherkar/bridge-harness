//! The agents API: the payload lifecycle of the built-in integrations, typed for
//! RPC.
//!
//! This module owns no installation or ownership logic. It reads
//! [`crate::managed_payload`] for what Bridge owns, [`crate::managed_runtime`]
//! for what would actually launch, and translates both into the wire types in
//! `bridge_protocol::messages`.
//!
//! # Why a domain error instead of `BridgeError`
//!
//! The protocol reserves `1000` codes for `BridgeError` variants and `3000` codes
//! for this domain. Widening `BridgeError` with seven RPC conditions would put one
//! domain's public semantics into the global runtime error enum and contradict
//! that split. So the seven conditions live in [`ManagedAgentError`], which the
//! daemon maps to its stable code at the dispatch boundary — the same place
//! `BridgeError` is already mapped.
//!
//! `Runtime` wraps a `BridgeError` so an I/O or database failure keeps its own
//! existing code rather than being flattened into a managed-agent condition.

use crate::managed_payload::{
    ManagedPayloadStatus, ManagedPayloadStore, PayloadRecipe, RepairReason,
};
use crate::managed_runtime::{self, HttpsArtifactFetcher, RuntimeResolution};
use crate::BridgeError;
use bridge_protocol::messages::{
    ManagedAgentBacking, ManagedAgentInspection, ManagedAgentList, ManagedAgentOperationKind,
    ManagedAgentOperationOutcome, ManagedAgentOperationResult, ManagedAgentReceiptSummary,
    ManagedAgentStatus,
};
use rusqlite::Connection;
use std::{error::Error, fmt, path::Path};

/// The built-in integrations, with the label a client shows.
///
/// The single list this domain iterates. A new agent is not added here without
/// also being added to the recipes, so the two cannot drift into disagreeing
/// about which agents exist.
pub const BUILT_IN_AGENTS: [(&str, &str); 4] = [
    ("claude", "Claude Code"),
    ("codex", "Codex"),
    ("cursor", "Cursor"),
    ("opencode", "OpenCode"),
];

/// One condition per stable error code, so a client never has to match on message
/// text to tell them apart.
#[derive(Debug)]
pub enum ManagedAgentError {
    /// No vendor build exists for this host.
    UnsupportedPlatform { agent_id: String },
    /// A fetched runtime did not match its pinned digest.
    IntegrityFailure { agent_id: String, detail: String },
    /// A user-managed runtime is not Bridge's to remove.
    ExternalNotManaged { agent_id: String, candidate: String },
    /// Another operation, or a live process, holds this agent.
    Busy { agent_id: String },
    /// The installation's receipt could not be read or does not describe it.
    CorruptReceipt {
        agent_id: String,
        reason: RepairReason,
    },
    /// The vendor reported a prerequisite of its own. The message is the vendor's,
    /// carried verbatim, and is never Bridge credential state.
    VendorPrerequisiteMissing {
        agent_id: String,
        vendor_message: String,
    },
    /// The installation cannot be removed in its current state.
    UninstallNotPermitted { agent_id: String, detail: String },
    /// Not a managed-agent condition: an underlying failure that already has a
    /// code of its own.
    Runtime(BridgeError),
    /// No such built-in agent.
    UnknownAgent { agent_id: String },
}

impl fmt::Display for ManagedAgentError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnsupportedPlatform { agent_id } => write!(
                formatter,
                "{agent_id} has no vendor build for this operating system and architecture"
            ),
            Self::IntegrityFailure { agent_id, detail } => {
                write!(formatter, "{agent_id} failed its integrity check: {detail}")
            }
            Self::ExternalNotManaged {
                agent_id,
                candidate,
            } => write!(
                formatter,
                "{agent_id} is a user-managed runtime at {candidate}; Bridge holds no receipt for \
                 it and will not remove it"
            ),
            Self::Busy { agent_id } => {
                write!(formatter, "{agent_id} is busy with another operation")
            }
            Self::CorruptReceipt { agent_id, reason } => write!(
                formatter,
                "{agent_id} has an installation its receipt does not describe: {reason:?}"
            ),
            Self::VendorPrerequisiteMissing {
                agent_id,
                vendor_message,
            } => write!(formatter, "{agent_id} reported: {vendor_message}"),
            Self::UninstallNotPermitted { agent_id, detail } => {
                write!(formatter, "{agent_id} cannot be removed: {detail}")
            }
            Self::Runtime(error) => write!(formatter, "{error}"),
            Self::UnknownAgent { agent_id } => {
                write!(formatter, "{agent_id} is not a built-in agent")
            }
        }
    }
}

impl Error for ManagedAgentError {
    /// Exposes the wrapped failure, so a caller walking the chain sees the real
    /// cause rather than only this layer's summary.
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Runtime(error) => Some(error),
            _ => None,
        }
    }
}

impl From<BridgeError> for ManagedAgentError {
    fn from(error: BridgeError) -> Self {
        Self::Runtime(error)
    }
}

/// Tauri serializes a command error by `Serialize`, so the code travels with the
/// message rather than being flattened into a bare string.
impl serde::Serialize for ManagedAgentError {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let code = bridge_protocol::ErrorCode::from(self);
        let mut state = serializer.serialize_struct("ManagedAgentError", 3)?;
        state.serialize_field("code", &code.code())?;
        state.serialize_field("kind", code.name())?;
        state.serialize_field("message", &self.to_string())?;
        state.end()
    }
}

impl From<&ManagedAgentError> for bridge_protocol::ErrorCode {
    /// Exhaustive on purpose, matching the `BridgeError` mapping: a new condition
    /// must fail to compile here until the protocol assigns it a stable code.
    fn from(error: &ManagedAgentError) -> Self {
        use bridge_protocol::ErrorCode;
        match error {
            ManagedAgentError::UnsupportedPlatform { .. } => ErrorCode::UnsupportedPlatform,
            ManagedAgentError::IntegrityFailure { .. } => ErrorCode::IntegrityFailure,
            ManagedAgentError::ExternalNotManaged { .. } => ErrorCode::ExternalNotManaged,
            ManagedAgentError::Busy { .. } => ErrorCode::AgentBusy,
            ManagedAgentError::CorruptReceipt { .. } => ErrorCode::CorruptReceipt,
            ManagedAgentError::VendorPrerequisiteMissing { .. } => {
                ErrorCode::VendorPrerequisiteMissing
            }
            ManagedAgentError::UninstallNotPermitted { .. } => ErrorCode::UninstallNotPermitted,
            // Keeps the underlying code rather than flattening an I/O failure
            // into a managed-agent condition.
            ManagedAgentError::Runtime(error) => ErrorCode::from(error),
            ManagedAgentError::UnknownAgent { .. } => ErrorCode::UnknownAgent,
        }
    }
}

type Result<T> = std::result::Result<T, ManagedAgentError>;

fn label_for(agent_id: &str) -> Result<&'static str> {
    BUILT_IN_AGENTS
        .iter()
        .find(|(id, _)| *id == agent_id)
        .map(|(_, label)| *label)
        .ok_or_else(|| ManagedAgentError::UnknownAgent {
            agent_id: agent_id.to_owned(),
        })
}

fn store() -> Result<ManagedPayloadStore> {
    managed_runtime::managed_root()
        .map(ManagedPayloadStore::new)
        .ok_or_else(|| {
            ManagedAgentError::Runtime(BridgeError::Invalid(
                "managed payload storage is not registered; the runtime has not booted".into(),
            ))
        })
}

fn receipt_of(
    status: &ManagedPayloadStatus,
) -> Option<&crate::managed_payload::ManagedPayloadReceipt> {
    match status {
        ManagedPayloadStatus::Installed { receipt, .. } => Some(receipt),
        ManagedPayloadStatus::NotInstalled | ManagedPayloadStatus::Repairable { .. } => None,
    }
}

/// How a payload condition maps to a repair reason, for error reporting.
fn repair_reason(status: &ManagedPayloadStatus) -> Option<RepairReason> {
    match status {
        ManagedPayloadStatus::Repairable { reason } => Some(*reason),
        ManagedPayloadStatus::NotInstalled | ManagedPayloadStatus::Installed { .. } => None,
    }
}

/// What Bridge would actually launch for this agent, and where it came from.
///
/// This is the read path the contract promises: a runtime on PATH shows as
/// `external` and is reported, not hidden, because a user needs to see the copy
/// they already have before deciding to install a managed one.
///
/// Takes the caller's payload observation rather than looking it up again, so a
/// status and the resolution beside it always describe the same snapshot of the
/// tree — and so the tree is digested once per question instead of twice.
/// What would launch, resolved the way the agent's adapter resolves it: an
/// executable the person configured first, when it is one, then Bridge's copy,
/// then their own.
///
/// The configured path used to be left out, so a configured OpenCode was shown
/// as whichever `opencode` was on PATH, with that copy's path and version.
fn resolution_of(agent_id: &str, payload: &ManagedPayloadStatus, explicit: Option<&Path>) -> Option<RuntimeResolution> {
    let system = system_runtime(agent_id);
    managed_runtime::resolve_runtime(agent_id, explicit, payload, &[], system.clone())
        .ok()
        // A configured path that is not an executable stops the adapter with
        // its own reason; the row still says what else is on the computer.
        .or_else(|| managed_runtime::resolve_runtime(agent_id, None, payload, &[], system).ok())
}

/// The executable the person configured for an agent, if any. Only OpenCode
/// takes one today.
pub fn explicit_executable(db: &Connection, agent_id: &str) -> Option<std::path::PathBuf> {
    match agent_id {
        "opencode" => crate::agent_config::opencode_settings(crate::agent_config::harness_config(db, "opencode").as_ref())
            .ok()
            .and_then(|settings| settings.executable_path)
            .map(std::path::PathBuf::from),
        _ => None,
    }
}

/// Every configured executable, read once so the slow status work that
/// follows never holds the database.
pub fn explicit_executables(db: &Connection) -> std::collections::HashMap<String, std::path::PathBuf> {
    BUILT_IN_AGENTS
        .iter()
        .filter_map(|(agent_id, _)| explicit_executable(db, agent_id).map(|path| ((*agent_id).to_owned(), path)))
        .collect()
}

/// A user's own install of `agent_id`, resolved the way that agent's adapter
/// resolves it.
///
/// Every agent but Cursor publishes a binary named after its id. Cursor's CLI
/// installs as `cursor-agent` (`cursor` is the editor) and its adapter also
/// accepts the ambiguous `agent`, so the name preference is asked for rather
/// than restated here: a card offering to install a CLI the adapter is already
/// launching is worse than no card, and the uninstall guard that refuses to
/// remove an unmanaged copy reads the same answer.
fn system_runtime(agent_id: &str) -> Option<std::path::PathBuf> {
    match agent_id {
        "cursor" => crate::cursor_adapter::system_executable(),
        // Codex also launches the CLI inside Codex.app when PATH has none;
        // leaving that out showed a working Codex as not installed.
        "codex" => crate::codex_adapter::unmanaged_runtime(),
        other => crate::binary::resolve(other),
    }
}

/// Terminal launches require a CLI, rather than an SDK/ACP entrypoint.
pub(crate) fn interactive_executable(agent_id: &str) -> std::result::Result<std::path::PathBuf, crate::BridgeError> {
    if !["codex", "claude", "opencode", "cursor", "grok"].contains(&agent_id) {
        return Err(crate::BridgeError::Invalid("Unknown terminal agent".into()));
    }
    // These managed payloads are native interactive CLIs. Claude's managed
    // entrypoint is an SDK module, so it must resolve a separate CLI on PATH.
    if ["codex", "opencode"].contains(&agent_id) {
        if let Some(path) = managed_runtime::managed_entrypoint(agent_id) { return Ok(path); }
    }
    system_runtime(agent_id).ok_or_else(|| crate::BridgeError::Invalid(format!("{agent_id} CLI is not installed on PATH. Install its interactive CLI, then try New Agent again.")))
}

fn backing_of(resolution: Option<&RuntimeResolution>) -> ManagedAgentBacking {
    match resolution {
        Some(RuntimeResolution::Managed(_)) => ManagedAgentBacking::Managed,
        Some(RuntimeResolution::Explicit(_)) => ManagedAgentBacking::Explicit,
        Some(RuntimeResolution::Bundled(_)) => ManagedAgentBacking::Bundled,
        Some(RuntimeResolution::External(_)) => ManagedAgentBacking::External,
        None => ManagedAgentBacking::None,
    }
}

/// Resolve one agent's status from the three independent facts: what Bridge owns,
/// what would launch, and where that came from.
///
/// Reads the payload once. Every caller here either already holds an observation
/// or wants exactly one, so the lookup is the caller's to make — see
/// [`status_from_payload`].
fn status_of(agent_id: &str, explicit: Option<&Path>) -> Result<ManagedAgentStatus> {
    let store = store()?;
    let payload = store.status(agent_id).map_err(ManagedAgentError::Runtime)?;
    status_from_payload(agent_id, &payload, explicit)
}

/// One agent's status, derived from a payload observation the caller already has.
fn status_from_payload(
    agent_id: &str,
    payload: &ManagedPayloadStatus,
    explicit: Option<&Path>,
) -> Result<ManagedAgentStatus> {
    let label = label_for(agent_id)?;
    let resolution = resolution_of(agent_id, payload, explicit);
    let backing = backing_of(resolution.as_ref());

    // Ownership and launchability are separate questions. Bridge owns a drifted
    // payload — it is removable — but would not launch it, so `backing` describes
    // the copy that would run while `removable` describes what Bridge owns.
    let owns_payload = !matches!(payload, ManagedPayloadStatus::NotInstalled);
    let state = match (payload, &resolution) {
        (ManagedPayloadStatus::Repairable { .. }, _) => "repairable",
        (ManagedPayloadStatus::Installed { .. }, Some(RuntimeResolution::Managed(_))) => "ready",
        (ManagedPayloadStatus::Installed { .. }, _) => "installed",
        (ManagedPayloadStatus::NotInstalled, Some(_)) => "external",
        (ManagedPayloadStatus::NotInstalled, None) => "not_installed",
    };

    Ok(ManagedAgentStatus {
        agent_id: agent_id.to_owned(),
        label: label.to_owned(),
        state: state.to_owned(),
        backing,
        removable: owns_payload,
        executable: resolution
            .as_ref()
            .map(|resolution| resolution.path().display().to_string()),
        version: receipt_of(payload).map(|receipt| receipt.version.clone()),
        pinned_version: recipe_for(agent_id).ok().and_then(|_| crate::agent_updates::target_for(agent_id)),
        update_available: payload_behind_target(agent_id, payload),
        updating: crate::agent_updates::is_updating(agent_id),
        vendor_message: None,
        process_id: None,
        consecutive_failures: 0,
        last_failure: None,
    })
}

/// What the copy of an agent Bridge owns reports about itself, for the session
/// backend binding.
///
/// Degrades to "nothing reported" rather than failing. A runtime on PATH has no
/// receipt to read, and a host that has not registered a managed root has no
/// payload store at all — in both cases the honest answer is that the backing
/// reports no version and no installation, not that the launch should fail.
pub fn backend_backing(agent_id: &str) -> crate::backend_binding::BackendBacking {
    let backing = crate::backend_binding::BackendBacking::default();
    let Ok(store) = store() else { return backing };
    let Ok(payload) = store.status(agent_id) else {
        return backing;
    };
    let Some(receipt) = receipt_of(&payload) else {
        return backing;
    };
    crate::backend_binding::BackendBacking {
        version: bridge_protocol::messages::BackendVersion::parse(&receipt.version).ok(),
        installation: bridge_protocol::messages::InstallationId::parse(&receipt.installation_id)
            .ok(),
    }
}

/// Every built-in integration and its current state.
pub fn list_managed_agents() -> Result<ManagedAgentList> {
    list_managed_agents_with(&std::collections::HashMap::new())
}

/// Every built-in integration, with the executables the person configured.
pub fn list_managed_agents_with(
    explicit: &std::collections::HashMap<String, std::path::PathBuf>,
) -> Result<ManagedAgentList> {
    let mut agents = Vec::with_capacity(BUILT_IN_AGENTS.len());
    for (agent_id, _) in BUILT_IN_AGENTS {
        agents.push(status_of(agent_id, explicit.get(agent_id).map(std::path::PathBuf::as_path))?);
    }
    Ok(ManagedAgentList { agents })
}

/// One agent's receipt summary and detected external runtime, reported separately.
pub fn inspect_managed_agent(agent_id: &str) -> Result<ManagedAgentInspection> {
    inspect_managed_agent_with(agent_id, None)
}

/// One agent's inspection, with the executable the person configured for it.
pub fn inspect_managed_agent_with(agent_id: &str, explicit: Option<&Path>) -> Result<ManagedAgentInspection> {
    let store = store()?;
    // One observation answers all three questions below. Reading the payload per
    // question digested the same tree four times for one call.
    let payload = store.status(agent_id).map_err(ManagedAgentError::Runtime)?;
    let status = status_from_payload(agent_id, &payload, explicit)?;
    let receipt = receipt_of(&payload).map(|receipt| ManagedAgentReceiptSummary {
        schema_version: receipt.schema_version,
        agent_id: receipt.agent_id.clone(),
        version: receipt.version.clone(),
        platform: receipt.platform.clone(),
        source: receipt.source.clone(),
        integrity_sha256: receipt.integrity_sha256.clone(),
        installation_id: receipt.installation_id.clone(),
        installed_at: receipt.installed_at.clone(),
    });
    Ok(ManagedAgentInspection {
        status,
        receipt,
        // Reported so a user can see the copy they already have. Visible is not
        // removable: uninstall refuses this path with its own code.
        external_runtime: external_candidate(agent_id, &payload, explicit),
    })
}

/// Is a live provider process running for this agent?
///
/// Reads the tracked adapter pids the session supervisor records, and confirms
/// each is really alive by its recorded OS identity — a stale row must not make
/// an agent permanently un-removable. This is what stops a payload being deleted
/// out from under a running session.
fn live_process_for(db: &Connection, agent_id: &str) -> std::result::Result<bool, BridgeError> {
    let mut statement = db.prepare(
        "SELECT adapter_pid, adapter_process_identity FROM sessions \
         WHERE harness=?1 AND adapter_pid IS NOT NULL",
    )?;
    let rows = statement
        .query_map([agent_id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows.into_iter().any(|(pid, identity)| {
        let pid = u32::try_from(pid).unwrap_or(0);
        match (pid, identity) {
            (0, _) => false,
            (pid, Some(identity)) => {
                crate::adapters::process_identity(pid).as_deref() == Some(identity.as_str())
            }
            (pid, None) => crate::adapters::process_identity(pid).is_some(),
        }
    }))
}

fn result_of(
    agent_id: &str,
    kind: ManagedAgentOperationKind,
    outcome: ManagedAgentOperationOutcome,
) -> Result<ManagedAgentOperationResult> {
    result_with(agent_id, kind, outcome, None)
}

fn result_with(
    agent_id: &str,
    kind: ManagedAgentOperationKind,
    outcome: ManagedAgentOperationOutcome,
    explicit: Option<&Path>,
) -> Result<ManagedAgentOperationResult> {
    Ok(ManagedAgentOperationResult {
        agent_id: agent_id.to_owned(),
        kind,
        outcome,
        status: status_of(agent_id, explicit)?,
    })
}

/// One agent's status, with the executable the person configured for it.
pub fn status_with(agent_id: &str, explicit: Option<&Path>) -> Result<ManagedAgentStatus> {
    label_for(agent_id)?;
    status_of(agent_id, explicit)
}

/// Translate a payload-engine failure into the condition a caller can act on.
///
/// A blanket "not permitted" would have made `CorruptReceipt` and the 1000-range
/// I/O codes unreachable on the destructive path, which is exactly where a caller
/// most needs to know which of the three it is hitting.
fn classify(
    agent_id: &str,
    error: BridgeError,
    receipt: Option<RepairReason>,
) -> ManagedAgentError {
    let message = error.to_string();
    if let Some(reason) = receipt {
        return ManagedAgentError::CorruptReceipt {
            agent_id: agent_id.to_owned(),
            reason,
        };
    }
    if message.contains("receipt") {
        return ManagedAgentError::CorruptReceipt {
            agent_id: agent_id.to_owned(),
            reason: RepairReason::ReceiptChainMismatch,
        };
    }
    if message.contains("integrity") {
        return ManagedAgentError::IntegrityFailure {
            agent_id: agent_id.to_owned(),
            detail: message,
        };
    }
    // Anything else keeps its own code rather than being recast.
    ManagedAgentError::Runtime(error)
}

/// Fetch, verify, and install an agent's pinned payload.
///
/// Runs to completion before returning. Slow for a large closure, and honest: the
/// result says what happened rather than handing back an id for a job that does
/// not exist.
fn perform_install(agent_id: &str, repair: bool) -> Result<ManagedAgentOperationOutcome> {
    let pinned = recipe_for(agent_id)?;
    let pinned_ver = pinned_version(&pinned);
    let target = crate::agent_updates::target_for(agent_id);
    let source = source_for_install(pinned.clone(), target.as_deref(), |version| {
        crate::agent_updates::closure_source(agent_id, version)
    });
    let chosen_ver = pinned_version(&source);
    match install_source(agent_id, source, repair) {
        Ok(outcome) => Ok(outcome),
        Err(error) if chosen_ver != pinned_ver => {
            // The newer upstream release failed to fetch, stage, or pass its
            // check. Back it off and install the known-good compiled pin so
            // manual Install / Repair is never bricked by a bad vendor release.
            eprintln!(
                "bridge: managed install fell back from {agent_id} {chosen_ver} to pin {pinned_ver}: {error}"
            );
            crate::agent_updates::refuse_release(agent_id, &chosen_ver);
            install_source(agent_id, pinned, repair)
        }
        Err(error) => Err(error),
    }
}

/// What a person's Install fetches: the release Bridge keeps the agent at.
/// When that newer release cannot be resolved right now, the compiled pin is
/// still a good install, and the keeper moves it on later. The pin itself
/// needs no resolving.
fn source_for_install(
    pinned: managed_runtime::RuntimeSource,
    target: Option<&str>,
    resolve: impl FnOnce(&str) -> std::result::Result<managed_runtime::RuntimeSource, BridgeError>,
) -> managed_runtime::RuntimeSource {
    match target {
        Some(target) if target != pinned_version(&pinned) => resolve(target).unwrap_or(pinned),
        _ => pinned,
    }
}

/// Whether the keeper may still promote a staged release after the slow fetch
/// and staging check finish.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PromotionGate {
    Proceed,
    Defer,
    Skip,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum KeeperInstallOutcome {
    Installed,
    AlreadyCurrent,
    Deferred,
    Skipped,
}

/// Install one agent at an exact release, as the keeper does. The release is
/// resolved and checked by [`crate::agent_updates::closure_source`].
pub fn install_version(agent_id: &str, version: &str) -> Result<ManagedAgentOperationOutcome> {
    label_for(agent_id)?;
    let source = crate::agent_updates::closure_source(agent_id, version).map_err(ManagedAgentError::Runtime)?;
    install_source(agent_id, source, false)
}

/// Install one agent at an exact release with a pre-promotion check, so a
/// session started (or an explicit executable configured) during the slow npm
/// fetch aborts promotion instead of replacing files under a live process.
pub(crate) fn install_version_with_gate(
    agent_id: &str,
    version: &str,
    can_promote: impl FnOnce() -> PromotionGate,
) -> Result<KeeperInstallOutcome> {
    label_for(agent_id)?;
    let source = crate::agent_updates::closure_source(agent_id, version).map_err(ManagedAgentError::Runtime)?;
    install_source_with_gate(agent_id, source, false, can_promote)
}

/// What Bridge currently owns for `agent_id`: `(owns_payload, intact_version)`.
/// `owns_payload` is true for both intact and repairable payloads so the keeper
/// treats a drifted Bridge copy as in use and heals it.
pub(crate) fn managed_state(agent_id: &str) -> (bool, Option<String>) {
    let Ok(store) = store() else { return (false, None) };
    let Ok(payload) = store.status(agent_id) else { return (false, None) };
    match &payload {
        ManagedPayloadStatus::NotInstalled => (false, None),
        ManagedPayloadStatus::Installed { receipt, .. } => (true, Some(receipt.version.clone())),
        ManagedPayloadStatus::Repairable { .. } => (true, None),
    }
}

/// The version of the payload Bridge keeps for this agent, when it holds one
/// that is intact.
pub fn managed_version(agent_id: &str) -> Option<String> {
    managed_state(agent_id).1
}

/// A session on this agent is alive, so its files must not change under it.
pub(crate) fn agent_is_busy(db: &Connection, agent_id: &str) -> bool {
    // A read that fails is treated as busy: waiting is always safe.
    live_process_for(db, agent_id).unwrap_or(true)
}

struct StagingCleanup(std::path::PathBuf);

impl Drop for StagingCleanup {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).ok();
    }
}

fn install_source(
    agent_id: &str,
    source: managed_runtime::RuntimeSource,
    repair: bool,
) -> Result<ManagedAgentOperationOutcome> {
    match install_source_with_gate(agent_id, source, repair, || PromotionGate::Proceed)? {
        KeeperInstallOutcome::AlreadyCurrent => Ok(ManagedAgentOperationOutcome::AlreadyCurrent),
        KeeperInstallOutcome::Installed => Ok(if repair {
            ManagedAgentOperationOutcome::Repaired
        } else {
            ManagedAgentOperationOutcome::Installed
        }),
        KeeperInstallOutcome::Deferred | KeeperInstallOutcome::Skipped => {
            unreachable!("unconditional PromotionGate::Proceed cannot defer or skip")
        }
    }
}

fn install_source_with_gate(
    agent_id: &str,
    source: managed_runtime::RuntimeSource,
    repair: bool,
    can_promote: impl FnOnce() -> PromotionGate,
) -> Result<KeeperInstallOutcome> {
    let store = store()?;
    let existing = store.status(agent_id).map_err(ManagedAgentError::Runtime)?;
    if !repair && receipt_matches_pin(receipt_of(&existing), &source) {
        return Ok(KeeperInstallOutcome::AlreadyCurrent);
    }

    // Unique per attempt so concurrent or interrupted fetches never collide on
    // the same staging tree, and always removed on return or panic.
    let staging = store.root().join(".staging-fetch").join(format!(
        "{}-{}",
        staging_key(agent_id, &source),
        uuid::Uuid::new_v4().simple()
    ));
    let _cleanup = StagingCleanup(staging.clone());
    let staged = managed_runtime::prepare(&source, &staging, &HttpsArtifactFetcher).map_err(
        |(stage, error)| match stage {
            managed_runtime::PrepareStage::Integrity => ManagedAgentError::IntegrityFailure {
                agent_id: agent_id.to_owned(),
                detail: error.to_string(),
            },
            _ => ManagedAgentError::Runtime(error),
        },
    )?;

    // The staged copy has to run before it may replace one that does.
    crate::agent_updates::check_staged(
        agent_id,
        &staged.source_path,
        &staged.entrypoint,
        &pinned_version(&source),
    )
    .map_err(ManagedAgentError::Runtime)?;

    match can_promote() {
        PromotionGate::Proceed => {}
        PromotionGate::Defer => return Ok(KeeperInstallOutcome::Deferred),
        PromotionGate::Skip => return Ok(KeeperInstallOutcome::Skipped),
    }

    let recipe = PayloadRecipe {
        agent_id: agent_id.to_owned(),
        version: pinned_version(&source),
        platform: managed_runtime::npm_platform_suffix(platform_naming(agent_id))
            .ok_or_else(|| ManagedAgentError::UnsupportedPlatform {
                agent_id: agent_id.to_owned(),
            })?
            .to_owned(),
        source: source_label(&source),
        expected_sha256: staged.sha256.clone(),
        source_path: staged.source_path.clone(),
        shape: staged.shape,
        entrypoint: staged.entrypoint.clone(),
    };

    let outcome = promote_payload(&store, &existing, &recipe, repair);
    outcome.map_err(|error| classify(agent_id, error, repair_reason(&existing)))
}

fn promote_payload(
    store: &ManagedPayloadStore,
    existing: &ManagedPayloadStatus,
    recipe: &PayloadRecipe,
    repair: bool,
) -> std::result::Result<KeeperInstallOutcome, BridgeError> {
    if matches!(existing, ManagedPayloadStatus::Repairable { .. }) {
        // Same-version drift heals via `store.repair`; if the target moved
        // since the drifted copy was installed (or after restart before the
        // keeper ran), `store.repair` refuses the version mismatch and
        // `store.install` promotes the fresh version and prunes the old one.
        match store.repair(recipe) {
            Ok(_) => Ok(KeeperInstallOutcome::Installed),
            Err(_) => store.install(recipe).map(|_| KeeperInstallOutcome::Installed),
        }
    } else if repair {
        store.repair(recipe).map(|_| KeeperInstallOutcome::Installed)
    } else {
        store.install(recipe).map(|_| KeeperInstallOutcome::Installed)
    }
}

fn pinned_version(source: &managed_runtime::RuntimeSource) -> String {
    match source {
        managed_runtime::RuntimeSource::NpmClosure { version, .. } => version.clone(),
        managed_runtime::RuntimeSource::ReleaseArtifact { version, .. } => version.clone(),
    }
}

/// Where the installed bytes came from, exactly precise enough to tell two pins
/// apart.
///
/// An npm closure is identified by its package and exact version. A release
/// artifact carries its digest beside the url, because the url alone is stable
/// across a corrected pin and the receipt is the only record of which bytes were
/// actually installed.
/// Does an installed receipt describe exactly the pinned recipe?
///
/// Both halves, because a vendor's version string is not a promise about bytes:
/// a re-pinned digest under an unchanged version has to reinstall rather than
/// report the superseded payload as current.
///
/// `None` — no receipt, so nothing of Bridge's is installed — is not a match:
/// there is no payload to be current.
fn receipt_matches_pin(
    receipt: Option<&crate::managed_payload::ManagedPayloadReceipt>,
    source: &managed_runtime::RuntimeSource,
) -> bool {
    receipt.is_some_and(|receipt| {
        receipt.version == pinned_version(source) && receipt.source == source_label(source)
    })
}

/// Is the payload Bridge owns for this agent behind the version Bridge keeps
/// it at?
///
/// False when Bridge owns nothing: an agent with no managed payload has no
/// update, and installing a first copy is a different action. False for a
/// payload newer than the target, too: "different" is not "behind", and
/// treating it as behind offered an Update that installed an older release.
fn payload_behind_target(agent_id: &str, payload: &ManagedPayloadStatus) -> bool {
    let Some(receipt) = receipt_of(payload) else { return false };
    // No recipe for this platform means Bridge cannot say the payload is behind
    // one. Reporting an update it could not perform would be a dead button.
    if recipe_for(agent_id).is_err() {
        return false;
    }
    crate::agent_updates::target_for(agent_id)
        .is_some_and(|target| crate::agent_updates::is_behind(Some(&receipt.version), &target))
}

fn source_label(source: &managed_runtime::RuntimeSource) -> String {
    match source {
        managed_runtime::RuntimeSource::NpmClosure {
            package, version, ..
        } => format!("npm:{package}@{version}"),
        managed_runtime::RuntimeSource::ReleaseArtifact { url, sha256, .. } => {
            format!("{url}#sha256={sha256}")
        }
    }
}

/// The staging directory name for one fetch.
///
/// Keyed on the pinned bytes, not only the version: two pins of the same vendor
/// version with different digests would otherwise share a directory, and a
/// leftover fetch from the superseded pin could stand in for the corrected one.
fn staging_key(agent_id: &str, source: &managed_runtime::RuntimeSource) -> String {
    let version = pinned_version(source);
    match source {
        managed_runtime::RuntimeSource::NpmClosure { .. } => format!("{agent_id}-{version}"),
        managed_runtime::RuntimeSource::ReleaseArtifact { sha256, .. } => {
            format!("{agent_id}-{version}-{}", sha256.get(..12).unwrap_or(sha256))
        }
    }
}

fn platform_naming(agent_id: &str) -> managed_runtime::PlatformNaming {
    if agent_id == "opencode" {
        managed_runtime::PlatformNaming::WindowsSpelled
    } else {
        managed_runtime::PlatformNaming::NodePlatform
    }
}

/// Install an agent's managed payload from its pinned recipe.
pub fn install_managed_agent(agent_id: &str) -> Result<ManagedAgentOperationResult> {
    label_for(agent_id)?;
    let guard = crate::agent_updates::UpdatingGuard::claim(agent_id).ok_or_else(|| {
        ManagedAgentError::Busy {
            agent_id: agent_id.to_owned(),
        }
    })?;
    let outcome = perform_install(agent_id, false)?;
    drop(guard);
    result_of(agent_id, ManagedAgentOperationKind::Install, outcome)
}

/// Repair a drifted managed payload through the engine's receipt-proven path.
pub fn repair_managed_agent(agent_id: &str) -> Result<ManagedAgentOperationResult> {
    label_for(agent_id)?;
    let guard = crate::agent_updates::UpdatingGuard::claim(agent_id).ok_or_else(|| {
        ManagedAgentError::Busy {
            agent_id: agent_id.to_owned(),
        }
    })?;
    let outcome = perform_install(agent_id, true)?;
    drop(guard);
    result_of(agent_id, ManagedAgentOperationKind::Repair, outcome)
}

/// Remove a managed payload.
///
/// Refuses a runtime Bridge does not own, and refuses while a provider process is
/// still alive for this agent: deleting the tree under a running session is the
/// failure this whole epic exists to prevent.
pub fn uninstall_managed_agent(
    db: &Connection,
    agent_id: &str,
) -> Result<ManagedAgentOperationResult> {
    label_for(agent_id)?;
    let guard = crate::agent_updates::UpdatingGuard::claim(agent_id).ok_or_else(|| {
        ManagedAgentError::Busy {
            agent_id: agent_id.to_owned(),
        }
    })?;
    let explicit = explicit_executable(db, agent_id);
    let store = store()?;
    let payload = store.status(agent_id).map_err(ManagedAgentError::Runtime)?;

    if matches!(payload, ManagedPayloadStatus::NotInstalled) {
        // Nothing of Bridge's here. If a runtime is nonetheless resolvable it is
        // the user's, and saying so is more useful than "already absent".
        if let Some(candidate) = external_candidate(agent_id, &payload, explicit.as_deref()) {
            return Err(ManagedAgentError::ExternalNotManaged {
                agent_id: agent_id.to_owned(),
                candidate,
            });
        }
        drop(guard);
        return result_with(
            agent_id,
            ManagedAgentOperationKind::Uninstall,
            ManagedAgentOperationOutcome::AlreadyAbsent,
            explicit.as_deref(),
        );
    }

    if live_process_for(db, agent_id).map_err(ManagedAgentError::Runtime)? {
        return Err(ManagedAgentError::Busy {
            agent_id: agent_id.to_owned(),
        });
    }

    store
        .uninstall(agent_id)
        .map_err(|error| classify(agent_id, error, repair_reason(&payload)))?;
    drop(guard);
    result_with(
        agent_id,
        ManagedAgentOperationKind::Uninstall,
        ManagedAgentOperationOutcome::Removed,
        explicit.as_deref(),
    )
}

/// A user-managed runtime, if one is resolvable without a managed payload.
fn external_candidate(agent_id: &str, payload: &ManagedPayloadStatus, explicit: Option<&Path>) -> Option<String> {
    match resolution_of(agent_id, payload, explicit)? {
        RuntimeResolution::External(path) | RuntimeResolution::Explicit(path) => {
            Some(path.display().to_string())
        }
        RuntimeResolution::Managed(_) | RuntimeResolution::Bundled(_) => None,
    }
}

fn recipe_for(agent_id: &str) -> Result<managed_runtime::RuntimeSource> {
    managed_runtime::builtin_recipes()
        .into_iter()
        .find(|(id, _)| *id == agent_id)
        .map(|(_, source)| source)
        .ok_or_else(|| ManagedAgentError::UnsupportedPlatform {
            agent_id: agent_id.to_owned(),
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::managed_payload::{full_digests_of, tree_walks_of, PayloadRecipe, PayloadShape};
    use bridge_protocol::ErrorCode;
    use std::collections::HashSet;
    use std::path::{Path, PathBuf};

    /// Install a directory payload for `agent_id` and return its `payload/` root.
    ///
    /// Uses a real built-in agent id, because `status_of` refuses anything else
    /// before it reaches storage — a fixture id would test nothing.
    fn install_fixture(store: &ManagedPayloadStore, fixture: &Path, agent_id: &str) -> PathBuf {
        install_fixture_at(store, fixture, agent_id, "9.9.9")
    }

    fn install_fixture_at(store: &ManagedPayloadStore, fixture: &Path, agent_id: &str, version: &str) -> PathBuf {
        let source = fixture.join(format!("{agent_id}-{version}-tree"));
        std::fs::create_dir_all(source.join("bin")).unwrap();
        std::fs::write(
            source.join("bin/agent"),
            format!("{agent_id} fixture").as_bytes(),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = source.join("bin/agent");
            let mut permissions = std::fs::metadata(&path).unwrap().permissions();
            permissions.set_mode(0o755);
            std::fs::set_permissions(&path, permissions).unwrap();
        }
        std::fs::write(source.join("README"), b"fixture").unwrap();
        let entrypoint = PathBuf::from("bin/agent");
        let recipe = PayloadRecipe {
            agent_id: agent_id.into(),
            version: version.into(),
            platform: "darwin-aarch64".into(),
            source: format!("fixture://{agent_id}"),
            expected_sha256: crate::managed_payload::source_digest(
                &source,
                PayloadShape::Directory,
                &entrypoint,
            )
            .unwrap(),
            source_path: source,
            shape: PayloadShape::Directory,
            entrypoint,
        };
        let receipt = store.install(&recipe).unwrap().receipt().clone();
        let payload = store
            .root()
            .join(receipt.owned_root().unwrap())
            .join("payload");
        // A freshly written payload is younger than the verification cache's
        // granularity margin, so it is deliberately not cacheable. These assertions
        // are about the steady state, which is a payload installed some time ago.
        let backdated = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        fn age(path: &Path, backdated: std::time::SystemTime) {
            for entry in std::fs::read_dir(path).unwrap() {
                let child = entry.unwrap().path();
                if child.is_dir() {
                    age(&child, backdated);
                } else {
                    std::fs::File::open(&child)
                        .unwrap()
                        .set_modified(backdated)
                        .unwrap();
                }
            }
        }
        age(&payload, backdated);
        payload
    }

    /// Total full digests across a set of payload roots.
    fn digests(roots: &[PathBuf]) -> u32 {
        roots.iter().map(|root| full_digests_of(root)).sum()
    }

    /// Total tree walks across a set of payload roots.
    ///
    /// The metric the deduplication moves. Digests alone would be satisfied by the
    /// verification cache and would not notice a redundant read returning.
    fn walks(roots: &[PathBuf]) -> u32 {
        roots.iter().map(|root| tree_walks_of(root)).sum()
    }

    /// Holds the process-wide managed-root registration and clears it on drop.
    ///
    /// Clearing on the success path alone was a bug: a failing assertion unwinds,
    /// releasing the lock while leaving `MANAGED_ROOT` pointing at a temp directory
    /// that is about to be deleted, so the next test to take the lock fails for a
    /// reason that has nothing to do with it. Exactly the failure mode the live
    /// tests' `exclusive_managed_root` exists to prevent.
    struct ManagedRootGuard {
        /// Held for the guard's lifetime; never read, which is the point.
        _lock: std::sync::MutexGuard<'static, ()>,
    }

    impl Drop for ManagedRootGuard {
        fn drop(&mut self) {
            crate::managed_runtime::clear_managed_root();
        }
    }

    #[must_use]
    fn exclusive_managed_root(root: &Path) -> ManagedRootGuard {
        let guard = crate::managed_runtime::MANAGED_ROOT_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        crate::managed_runtime::register_managed_root(root);
        ManagedRootGuard { _lock: guard }
    }

    #[test]
    fn list_and_inspect_read_each_payload_once() {
        // The listing reads the keeper's shared `updating` and target state,
        // which other tests set while this one runs.
        let _state = crate::agent_updates::isolated_state();
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("managed-runtimes");
        let store = ManagedPayloadStore::new(&root);
        let roots: Vec<PathBuf> = BUILT_IN_AGENTS
            .iter()
            .map(|(agent_id, _)| install_fixture(&store, fixture.path(), agent_id))
            .collect();
        // Registered after the fixtures exist, and cleared however this test exits.
        let _root = exclusive_managed_root(&root);

        // One walk and one full read per agent. Before the observation was threaded
        // through `resolve_runtime` this was two of each per agent — six for three.
        let digests_before = digests(&roots);
        let walks_before = walks(&roots);
        let listed = list_managed_agents().unwrap();
        assert_eq!(listed.agents.len(), BUILT_IN_AGENTS.len());
        let after_first = digests(&roots);
        assert_eq!(
            after_first - digests_before,
            BUILT_IN_AGENTS.len() as u32,
            "one full read per agent, not one per question asked about it"
        );
        let walks_after_first = walks(&roots);
        assert_eq!(
            walks_after_first - walks_before,
            BUILT_IN_AGENTS.len() as u32,
            "one walk per agent: a cache hit still costs a walk, so a duplicated \
             read is only visible in this count"
        );

        // Every agent resolves to its managed payload, so the reads above were real
        // verifications and not an early return on a missing installation.
        for agent in &listed.agents {
            assert_eq!(agent.backing, ManagedAgentBacking::Managed, "{agent:?}");
            assert_eq!(agent.state, "ready", "{agent:?}");
        }

        // Repeat list: served from the verification cache.
        let listed_again = list_managed_agents().unwrap();
        assert_eq!(listed_again, listed, "the wire payload must not change");
        assert_eq!(
            digests(&roots),
            after_first,
            "a repeat list must not re-read any tree"
        );
        assert_eq!(
            walks(&roots) - walks_after_first,
            BUILT_IN_AGENTS.len() as u32,
            "a repeat list still walks once per agent — that is the whole cost"
        );

        // Inspect used to read one agent's tree four times: status_of read it,
        // resolve_runtime read it again, the receipt lookup a third time, and
        // external_candidate a fourth.
        let walks_before_inspect = walks(&roots);
        let inspected = inspect_managed_agent("claude").unwrap();
        assert!(inspected.receipt.is_some(), "the receipt must be reported");
        assert_eq!(inspected.status.backing, ManagedAgentBacking::Managed);
        assert_eq!(
            digests(&roots),
            after_first,
            "inspect must not re-read a tree that is already verified"
        );
        assert_eq!(
            walks(&roots) - walks_before_inspect,
            1,
            "inspect must walk one tree once, where it used to walk it four times"
        );
    }

    /// A payload installed under an older pin must report an update, and an
    /// agent Bridge owns nothing for must not.
    ///
    /// The bug this locks: a managed payload stays receipt-valid forever, so
    /// `managed_entrypoint` kept resolving a runtime installed months ago while
    /// the pin moved on. Nothing compared the two, so a provider's newly
    /// released models never reached the picker and no surface said why.
    #[test]
    fn a_payload_behind_its_pin_reports_an_update_naming_the_pinned_version() {
        let _state = crate::agent_updates::isolated_state();
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("managed-runtimes");
        let store = ManagedPayloadStore::new(&root);
        // 0.0.1 is behind every pin.
        install_fixture_at(&store, fixture.path(), "claude", "0.0.1");
        let _root = exclusive_managed_root(&root);

        let listed = list_managed_agents().unwrap();
        let claude = listed
            .agents
            .iter()
            .find(|agent| agent.agent_id == "claude")
            .expect("claude is a built-in agent");
        assert_eq!(claude.version.as_deref(), Some("0.0.1"));
        assert!(
            claude.update_available,
            "an installed payload behind the pin is an update, not a current install"
        );
        assert_eq!(
            claude.pinned_version.as_deref(),
            Some(crate::managed_runtime::CLAUDE_SDK_VERSION),
            "the status has to name what an update would move to"
        );
        assert!(!claude.updating, "nothing is installing");

        for agent in &listed.agents {
            if agent.agent_id == "claude" {
                continue;
            }
            assert!(
                !agent.update_available,
                "an agent Bridge owns no payload for has no update to offer: {agent:?}"
            );
        }
    }

    /// "Not the pin" was read as "behind the pin", so a payload newer than the
    /// pin (one the keeper installed, or one left by a newer build) offered an
    /// Update that installed an older release.
    #[test]
    fn a_payload_newer_than_the_pin_never_offers_a_downgrade() {
        let _state = crate::agent_updates::isolated_state();
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("managed-runtimes");
        let store = ManagedPayloadStore::new(&root);
        install_fixture_at(&store, fixture.path(), "claude", "9.9.9");
        let _root = exclusive_managed_root(&root);

        let claude = list_managed_agents()
            .unwrap()
            .agents
            .into_iter()
            .find(|agent| agent.agent_id == "claude")
            .unwrap();
        assert_eq!(claude.version.as_deref(), Some("9.9.9"));
        assert!(!claude.update_available, "{claude:?}");
    }

    /// Once the keeper has found a newer release, the status names it, and a
    /// payload at the pin reads as behind it.
    #[test]
    fn the_status_names_the_release_the_keeper_keeps_the_agent_at() {
        let _state = crate::agent_updates::isolated_state();
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("managed-runtimes");
        let store = ManagedPayloadStore::new(&root);
        install_fixture_at(&store, fixture.path(), "claude", crate::managed_runtime::CLAUDE_SDK_VERSION);
        let _root = exclusive_managed_root(&root);
        let claude = || {
            list_managed_agents().unwrap().agents.into_iter().find(|agent| agent.agent_id == "claude").unwrap()
        };
        assert!(!claude().update_available, "at the pin, before the keeper looks");

        crate::agent_updates::remember_target_for_tests("claude", "0.3.9999");
        assert!(claude().update_available);
        assert_eq!(claude().pinned_version.as_deref(), Some("0.3.9999"));

        let guard = crate::agent_updates::UpdatingGuard::claim("claude").unwrap();
        assert!(claude().updating);
        drop(guard);
        assert!(!claude().updating);
        crate::agent_updates::reset_for_tests();
    }

    /// A configured OpenCode was shown as whichever `opencode` was on PATH,
    /// with that copy's path, because the status never asked for the path the
    /// person chose. The adapter launches the configured one.
    #[cfg(unix)]
    #[test]
    fn a_configured_executable_is_the_copy_the_status_reports() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = tempfile::tempdir().unwrap();
        let _root = exclusive_managed_root(&fixture.path().join("managed-runtimes"));
        let chosen = fixture.path().join("my-opencode");
        std::fs::write(&chosen, "#!/bin/sh\necho 1.19.6\n").unwrap();
        std::fs::set_permissions(&chosen, std::fs::Permissions::from_mode(0o755)).unwrap();

        let explicit = std::collections::HashMap::from([("opencode".to_owned(), chosen.clone())]);
        let opencode = list_managed_agents_with(&explicit)
            .unwrap()
            .agents
            .into_iter()
            .find(|agent| agent.agent_id == "opencode")
            .unwrap();
        assert_eq!(opencode.backing, ManagedAgentBacking::Explicit, "{opencode:?}");
        assert_eq!(opencode.executable.as_deref(), Some(chosen.to_str().unwrap()));
        assert!(!opencode.removable, "the person's chosen copy is never Bridge's to remove");

        let inspected = inspect_managed_agent_with("opencode", Some(&chosen)).unwrap();
        assert_eq!(inspected.status.backing, ManagedAgentBacking::Explicit);
        // The person's own copy is reported as theirs, by its path.
        assert_eq!(inspected.external_runtime.as_deref(), Some(chosen.to_str().unwrap()));

        // A configured path that is not an executable does not hide what else is
        // on the computer: the adapter says why it cannot start, and the row
        // still reads as it did before.
        let gone = fixture.path().join("gone");
        let fallback = status_with("opencode", Some(&gone)).unwrap();
        assert_ne!(fallback.backing, ManagedAgentBacking::Explicit);
        assert_eq!(fallback, status_with("opencode", None).unwrap());
    }

    #[test]
    fn the_configured_executable_is_read_from_opencode_settings_only() {
        let db = crate::store::open(std::path::Path::new(":memory:")).unwrap();
        assert!(explicit_executables(&db).is_empty());
        let mut opencode = crate::agent_config::harness_config(&db, "opencode").expect("a default OpenCode config");
        opencode.advanced = serde_json::json!({ "executablePath": "  /opt/custom/opencode  " });
        crate::agent_config::save_harness(&db, opencode).unwrap();
        assert_eq!(explicit_executable(&db, "opencode"), Some(std::path::PathBuf::from("/opt/custom/opencode")));
        assert_eq!(explicit_executable(&db, "codex"), None);
        assert_eq!(explicit_executables(&db).len(), 1);
    }

    #[test]
    fn an_install_fetches_the_kept_release_and_falls_back_to_the_pin() {
        let source = |version: &str| managed_runtime::RuntimeSource::NpmClosure {
            package: "@openai/codex".into(),
            version: version.into(),
            manifest: std::borrow::Cow::Borrowed("{}"),
            lockfile: std::borrow::Cow::Borrowed("{}"),
            entrypoint: PathBuf::from("bin/codex"),
        };
        let resolved = std::cell::Cell::new(0);
        let resolve = |version: &str| {
            resolved.set(resolved.get() + 1);
            Ok(source(version))
        };
        // Newer than the pin: the newer release is resolved and fetched.
        assert_eq!(source_for_install(source("0.159.2"), Some("0.173.0"), resolve), source("0.173.0"));
        assert_eq!(resolved.get(), 1);
        // At the pin, or before the keeper has looked: nothing to resolve.
        assert_eq!(source_for_install(source("0.159.2"), Some("0.159.2"), resolve), source("0.159.2"));
        assert_eq!(source_for_install(source("0.159.2"), None, resolve), source("0.159.2"));
        assert_eq!(resolved.get(), 1, "the pin is never resolved");
        // The newer release cannot be resolved now: the pin is still installed.
        let offline = |_: &str| Err(BridgeError::Invalid("offline".into()));
        assert_eq!(source_for_install(source("0.159.2"), Some("0.173.0"), offline), source("0.159.2"));
    }

    #[test]
    fn the_keeper_reads_the_version_of_an_intact_bridge_copy_only() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("managed-runtimes");
        let store = ManagedPayloadStore::new(&root);
        let payload = install_fixture_at(&store, fixture.path(), "codex", "0.173.0");
        let _root = exclusive_managed_root(&root);
        assert_eq!(managed_state("codex"), (true, Some("0.173.0".into())));
        assert_eq!(managed_version("codex").as_deref(), Some("0.173.0"));
        assert_eq!(managed_state("opencode"), (false, None), "nothing of Bridge's is installed");
        assert_eq!(managed_version("opencode"), None, "nothing of Bridge's is installed");
        // A copy that drifted is still owned by Bridge (so the keeper treats it
        // as in use and heals it), but reports no intact version to compare against.
        std::fs::write(payload.join("bin/agent"), b"tampered").unwrap();
        assert_eq!(managed_state("codex"), (true, None));
        assert_eq!(managed_version("codex"), None);
    }

    #[test]
    fn a_repairable_payload_heals_both_same_version_and_moved_target() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("managed-runtimes");
        let store = ManagedPayloadStore::new(&root);

        let build_recipe = |version: &str, label: &str| {
            let source = fixture.path().join(format!("src-{label}"));
            std::fs::create_dir_all(source.join("bin")).unwrap();
            let bin = source.join("bin/agent");
            std::fs::write(&bin, format!("#!/bin/sh\necho {version}\n")).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
            let entrypoint = PathBuf::from("bin/agent");
            PayloadRecipe {
                agent_id: "codex".into(),
                version: version.into(),
                platform: "darwin-aarch64".into(),
                source: format!("fixture://codex@{version}"),
                expected_sha256: crate::managed_payload::source_digest(
                    &source,
                    PayloadShape::Directory,
                    &entrypoint,
                )
                .unwrap(),
                source_path: source,
                shape: PayloadShape::Directory,
                entrypoint,
            }
        };

        // Case 1: 0.159.2 drifts, target has moved to 0.173.0, Repair heals to 0.173.0.
        let payload = install_fixture_at(&store, fixture.path(), "codex", "0.159.2");
        std::fs::write(payload.join("bin/agent"), b"corrupt").unwrap();
        let drifted = store.status("codex").unwrap();
        assert!(matches!(drifted, ManagedPayloadStatus::Repairable { .. }));
        let moved = build_recipe("0.173.0", "moved");
        assert_eq!(promote_payload(&store, &drifted, &moved, true).unwrap(), KeeperInstallOutcome::Installed);
        match store.status("codex").unwrap() {
            ManagedPayloadStatus::Installed { receipt, .. } => assert_eq!(receipt.version, "0.173.0"),
            other => panic!("expected Installed after repair, got {other:?}"),
        }

        // Case 2: 0.173.0 drifts, keeper installs the same 0.173.0 (`repair: false`) and heals it.
        let installed_entrypoint = match store.status("codex").unwrap() {
            ManagedPayloadStatus::Installed { entrypoint, .. } => entrypoint,
            other => panic!("expected Installed, got {other:?}"),
        };
        std::fs::write(&installed_entrypoint, b"corrupt again").unwrap();
        let drifted_same = store.status("codex").unwrap();
        assert!(matches!(drifted_same, ManagedPayloadStatus::Repairable { .. }));
        assert_eq!(promote_payload(&store, &drifted_same, &moved, false).unwrap(), KeeperInstallOutcome::Installed);
        assert!(matches!(store.status("codex").unwrap(), ManagedPayloadStatus::Installed { .. }));

        // Case 3: Nothing installed -> repair still refuses.
        let empty = ManagedPayloadStore::new(fixture.path().join("empty-root"));
        assert!(promote_payload(&empty, &ManagedPayloadStatus::NotInstalled, &moved, true).is_err());
    }

    #[test]
    fn user_operations_refuse_as_busy_while_an_update_holds_the_agent() {
        let _state = crate::agent_updates::isolated_state();
        let _guard = crate::agent_updates::UpdatingGuard::claim("codex").unwrap();
        let db = rusqlite::Connection::open_in_memory().unwrap();
        for error in [
            install_managed_agent("codex").unwrap_err(),
            repair_managed_agent("codex").unwrap_err(),
            uninstall_managed_agent(&db, "codex").unwrap_err(),
        ] {
            assert!(matches!(error, ManagedAgentError::Busy { .. }), "{error}");
        }
    }

    #[test]
    fn an_agent_is_busy_only_while_one_of_its_sessions_is_alive() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE sessions (id TEXT PRIMARY KEY, harness TEXT, adapter_pid INTEGER, adapter_process_identity TEXT);",
        )
        .unwrap();
        assert!(!agent_is_busy(&db, "codex"), "no sessions");
        let me = std::process::id();
        let identity = crate::adapters::process_identity(me).expect("this test process has an identity");
        db.execute(
            "INSERT INTO sessions(id,harness,adapter_pid,adapter_process_identity) VALUES('live','codex',?1,?2)",
            rusqlite::params![i64::from(me), identity],
        )
        .unwrap();
        assert!(agent_is_busy(&db, "codex"), "a live session holds its agent");
        assert!(!agent_is_busy(&db, "opencode"), "another agent's session does not");
        db.execute("UPDATE sessions SET adapter_process_identity='someone else' WHERE id='live'", []).unwrap();
        assert!(!agent_is_busy(&db, "codex"), "a reused pid is not this session");
        // A store that cannot answer reads as busy: waiting is always safe.
        let broken = rusqlite::Connection::open_in_memory().unwrap();
        assert!(agent_is_busy(&broken, "codex"));
    }

    #[test]
    fn every_domain_condition_has_a_distinct_stable_code() {
        // One condition per code, so a client branches on `code` and never on
        // message text.
        let conditions = [
            ManagedAgentError::UnsupportedPlatform {
                agent_id: "codex".into(),
            },
            ManagedAgentError::IntegrityFailure {
                agent_id: "codex".into(),
                detail: "digest".into(),
            },
            ManagedAgentError::ExternalNotManaged {
                agent_id: "codex".into(),
                candidate: "/usr/bin/codex".into(),
            },
            ManagedAgentError::Busy {
                agent_id: "codex".into(),
            },
            ManagedAgentError::CorruptReceipt {
                agent_id: "codex".into(),
                reason: RepairReason::CorruptActiveReceipt,
            },
            ManagedAgentError::VendorPrerequisiteMissing {
                agent_id: "codex".into(),
                vendor_message: "Run `codex login`.".into(),
            },
            ManagedAgentError::UninstallNotPermitted {
                agent_id: "codex".into(),
                detail: "running".into(),
            },
        ];
        let codes: Vec<ErrorCode> = conditions.iter().map(ErrorCode::from).collect();
        assert_eq!(
            codes.iter().collect::<HashSet<_>>().len(),
            conditions.len(),
            "each condition must map to its own code"
        );
        for code in &codes {
            assert!(
                (3000..3100).contains(&code.code()),
                "{code:?} must live in the managed-agent range"
            );
        }
    }

    #[test]
    fn an_underlying_failure_keeps_its_own_code() {
        // A database or I/O failure is not a managed-agent condition and must not
        // be flattened into one.
        let wrapped = ManagedAgentError::Runtime(BridgeError::Invalid("nope".into()));
        assert_eq!(ErrorCode::from(&wrapped), ErrorCode::Invalid);
        assert!(!(3000..3100).contains(&ErrorCode::from(&wrapped).code()));
    }

    #[test]
    fn serialized_errors_carry_their_code() {
        // Tauri serializes a command error by Serialize, so the code has to be in
        // the payload — a bare string would force clients back to text matching.
        let value = serde_json::to_value(ManagedAgentError::ExternalNotManaged {
            agent_id: "codex".into(),
            candidate: "/opt/homebrew/bin/codex".into(),
        })
        .unwrap();
        assert_eq!(value["code"], 3002);
        assert_eq!(value["kind"], "external_not_managed");
        assert!(value["message"]
            .as_str()
            .unwrap()
            .contains("holds no receipt"));
    }

    #[test]
    fn a_vendor_prerequisite_carries_the_vendor_message_verbatim() {
        let vendor = "Not logged in. Run `codex login` to authenticate.";
        let error = ManagedAgentError::VendorPrerequisiteMissing {
            agent_id: "codex".into(),
            vendor_message: vendor.into(),
        };
        assert_eq!(
            ErrorCode::from(&error),
            ErrorCode::VendorPrerequisiteMissing
        );
        assert!(
            error.to_string().contains(vendor),
            "the vendor's own text must survive: {error}"
        );
    }

    #[test]
    fn the_built_in_agent_list_matches_the_recipes() {
        // The two lists cannot drift into disagreeing about which agents exist.
        let recipes: HashSet<&str> = managed_runtime::builtin_recipes()
            .into_iter()
            .map(|(id, _)| id)
            .collect();
        let declared: HashSet<&str> = BUILT_IN_AGENTS.iter().map(|(id, _)| *id).collect();
        assert_eq!(declared, recipes);
    }

    #[test]
    fn an_unknown_agent_is_refused_before_any_storage_access() {
        // Refused on identity alone, so a bad id never reaches the filesystem —
        // and under its own code, so a client can tell it from a real failure.
        let db = rusqlite::Connection::open_in_memory().unwrap();
        for error in [
            install_managed_agent("not-an-agent").unwrap_err(),
            repair_managed_agent("not-an-agent").unwrap_err(),
            uninstall_managed_agent(&db, "not-an-agent").unwrap_err(),
        ] {
            assert!(
                matches!(error, ManagedAgentError::UnknownAgent { .. }),
                "unexpected error: {error}"
            );
            assert_eq!(ErrorCode::from(&error), ErrorCode::UnknownAgent);
            assert_eq!(ErrorCode::from(&error).code(), 3007);
        }
    }

    #[test]
    fn a_live_provider_process_blocks_removal() {
        // The destructive path must refuse while something is still running
        // against the payload, and refuse under `AgentBusy` so a client can say
        // why rather than guessing from text.
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE sessions (id TEXT PRIMARY KEY, harness TEXT, adapter_pid INTEGER, \
             adapter_process_identity TEXT);",
        )
        .unwrap();

        // No rows: nothing is running.
        assert!(!live_process_for(&db, "codex").unwrap());

        // This process is genuinely alive, and its recorded identity matches.
        let pid = std::process::id();
        let identity = crate::adapters::process_identity(pid);
        db.execute(
            "INSERT INTO sessions(id,harness,adapter_pid,adapter_process_identity) \
             VALUES('s1','codex',?1,?2)",
            rusqlite::params![i64::from(pid), identity],
        )
        .unwrap();
        assert!(
            live_process_for(&db, "codex").unwrap(),
            "a live tracked process must block removal"
        );
        // A different agent is unaffected.
        assert!(!live_process_for(&db, "claude").unwrap());

        // A stale row must not make an agent permanently un-removable: the
        // recorded identity no longer matches the pid.
        db.execute(
            "UPDATE sessions SET adapter_process_identity='a different process entirely'",
            [],
        )
        .unwrap();
        assert!(
            !live_process_for(&db, "codex").unwrap(),
            "a stale row must not block removal forever"
        );
    }

    #[test]
    fn store_failures_keep_their_own_condition() {
        // A blanket "not permitted" would have made these unreachable on the one
        // path where a caller most needs to tell them apart.
        let corrupt = classify(
            "codex",
            BridgeError::Invalid("managed payload uninstall refused corrupt active receipt".into()),
            None,
        );
        assert_eq!(ErrorCode::from(&corrupt), ErrorCode::CorruptReceipt);

        let drifted = classify(
            "codex",
            BridgeError::Invalid("staged integrity mismatch".into()),
            None,
        );
        assert_eq!(ErrorCode::from(&drifted), ErrorCode::IntegrityFailure);

        // Anything else keeps its own 1000-range code rather than being recast.
        let io = classify(
            "codex",
            BridgeError::Io(std::io::Error::other("disk went away")),
            None,
        );
        assert_eq!(ErrorCode::from(&io), ErrorCode::Io);
        assert!(io.source().is_some(), "the real cause stays reachable");

        // A known repair reason is reported as itself.
        let reason = classify(
            "codex",
            BridgeError::Invalid("x".into()),
            Some(RepairReason::IntegrityDrift),
        );
        assert!(matches!(
            reason,
            ManagedAgentError::CorruptReceipt {
                reason: RepairReason::IntegrityDrift,
                ..
            }
        ));
    }
}
