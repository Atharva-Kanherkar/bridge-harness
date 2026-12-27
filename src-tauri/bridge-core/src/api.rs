//! The host-agnostic body of every protocol method.
//!
//! One function per method in the `bridge-protocol` registry, all blocking and
//! all Tauri-free. Hosts own only their transport concerns: the Tauri shell
//! decodes invoke arguments and places calls on its blocking pool so nothing
//! runs on the macOS UI thread; the `bridged` daemon deserializes contracted
//! params and calls these on its per-connection threads. Neither host may
//! carry method logic of its own — a body that exists twice will drift.
//!
//! Events: every function publishes on `core.events` (after the corresponding
//! DB commit, per the event contract) — never through a host event system.

use crate::events::CoreEvent;
use crate::model::{
    AdapterDescriptor, AgentEvent, BridgeState, CapabilityTier, Harness, SessionForestSnapshot,
};
use crate::{
    adapters, agent, agent_config, agent_integration, automations, binary, browser_bridge,
    claude_import, compaction_controller, completion, delegation, external_import, git, handoff,
    learning_job, learning_router, live_turn, marketplace, memory_ledger,
    meter, model_profiles, opencode_adapter, prompt_studio, prompts, routing_evaluation,
    secret_interception,
    session_recall, session_supervisor,
    sessions, skill_marketplace, slash, store,
    suggestion_engine, switch_summary, usage_history, usage_import, usage_pricing, usage_summary,
    verification_pipeline,
    verified_catalog, work, work_actions,
    work_observation, work_reconcile, work_task_state, worker_adoption,
    worker_lifecycle, workspace_files, worktree_registry, BridgeCore, BridgeError,
    RuntimeSession,
};
use bridge_protocol::messages as wire;
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;
use uuid::Uuid;

// --- health / state ----------------------------------------------------------

#[derive(Serialize)]
pub struct Health {
    pub ok: bool,
    pub version: &'static str,
    pub harnesses: HashMap<&'static str, bool>,
    pub database: String,
    pub telemetry_database: String,
    pub snapshot_directory: String,
    pub snapshot_count: u64,
    pub snapshot_total_bytes: u64,
    pub adapters: Vec<AdapterDescriptor>,
    /// Actionable environment warnings (today: macOS TCC-protected project
    /// paths and ad-hoc code signing). Empty when the environment is clean.
    pub warnings: Vec<crate::health::HealthWarning>,
    /// The execution topology and credential policy this process runs under.
    pub deployment: crate::credential_policy::DeploymentInfo,
}

pub fn health(core: &Arc<BridgeCore>) -> Result<Health, BridgeError> {
    let adapters = core.adapter_registry.descriptors();
    let (snapshot_count, snapshot_total_bytes) =
        crate::store::history_snapshot_stats(&core.snapshot_dir);
    let opencode_available = adapters
        .iter()
        .find(|adapter| adapter.id == "opencode")
        .is_some_and(|adapter| adapter.available);
    Ok(Health {
        ok: true,
        version: env!("CARGO_PKG_VERSION"),
        harnesses: HashMap::from([
            ("claude", binary::resolve("claude").is_some()),
            ("codex", crate::codex_adapter::resolve_runtime().is_some()),
            ("opencode", opencode_available),
            ("shell", true),
        ]),
        database: core.database_path.to_string_lossy().into(),
        telemetry_database: core.telemetry_database_path.to_string_lossy().into(),
        snapshot_directory: core.snapshot_dir.to_string_lossy().into(),
        snapshot_count,
        snapshot_total_bytes,
        adapters,
        warnings: crate::health::macos_environment_warnings(core),
        deployment: crate::credential_policy::active(),
    })
}

pub fn refresh_model_catalogs(core: &Arc<BridgeCore>) -> Result<Health, BridgeError> {
    core.adapter_registry.refresh_model_catalogs();
    health(core)
}

pub fn prepare_agent_setup(
    core: &Arc<BridgeCore>,
    agent_id: &str,
) -> Result<AdapterDescriptor, BridgeError> {
    core.adapter_registry.prepare_agent_setup(agent_id)
}

/// The only command the Codex update confirmation may execute. There are no
/// renderer-supplied URLs or shell arguments at this boundary.
pub fn install_codex_update() -> Result<(), BridgeError> {
    crate::codex_update::install()
}

/// Every session, Bridge's background runs included, exactly as before
/// `state/get_app_state` existed. The app reads [`get_app_state`].
pub fn get_state(core: &Arc<BridgeCore>) -> Result<BridgeState, BridgeError> {
    core.full_state_snapshot()
}

/// What the app shows: [`get_state`] without Bridge's background runs.
pub fn get_app_state(core: &Arc<BridgeCore>) -> Result<BridgeState, BridgeError> {
    core.state_snapshot()
}

/// [`get_app_state`]'s document as a change since `since`, a revision this
/// client already holds ([`crate::app_state_delta`]).
pub fn get_app_state_delta(
    core: &Arc<BridgeCore>,
    since: Option<&str>,
) -> Result<crate::app_state_delta::AppStateDelta, BridgeError> {
    let state = core.state_snapshot()?;
    core.app_state_revisions.answer(state, since)
}

/// Fetch one session by id, including background runs omitted from
/// [`get_app_state`].
pub fn get_session(
    core: &Arc<BridgeCore>,
    session_id: &str,
) -> Result<store::SessionLookup, BridgeError> {
    let db = core.try_db()?;
    Ok(store::SessionLookup {
        session: store::session(&db, session_id)?,
    })
}

/// Page through sessions newest-first, optionally narrowed to one `kind`.
pub fn list_sessions(
    core: &Arc<BridgeCore>,
    kind: Option<&str>,
    cursor: Option<&str>,
    limit: Option<u32>,
    include_archived: bool,
) -> Result<store::SessionPage, BridgeError> {
    let db = core.try_db()?;
    store::list_sessions(&db, kind, cursor, limit, include_archived)
}

/// A daemon-issued discovery, keyed by the id the caller must reference it
/// by. Neither `preview` nor `commit` accepts a client-supplied
/// `DiscoveryResult`: a compromised renderer, or any local client holding the
/// daemon socket token, could otherwise hand-build one naming `approvedRoots:
/// ["/"]` and read any file readable by the process.
fn require_cached_discovery(
    core: &Arc<BridgeCore>,
    discovery_id: &str,
) -> Result<external_import::DiscoveryResult, BridgeError> {
    core.external_import_discoveries
        .lock()
        .unwrap()
        .get(discovery_id)
        .cloned()
        .ok_or_else(|| {
            BridgeError::Invalid(
                "This discovery is no longer available in this session; run discovery again"
                    .into(),
            )
        })
}

pub fn discover_external_import(
    core: &Arc<BridgeCore>,
    params: &wire::DiscoverExternalImportParams,
) -> Result<wire::ExternalImportDiscovery, BridgeError> {
    use external_import::ExternalHarnessImporter;
    let request: external_import::DiscoveryRequest = protocol_wire(params.clone())?;
    let discovery = match request.provider.as_str() {
        claude_import::PROVIDER => claude_import::ClaudeCodeImporter.discover(&request)?,
        crate::codex_import::PROVIDER => crate::codex_import::CodexImporter.discover(&request)?,
        crate::opencode_import::PROVIDER => crate::opencode_import::OpenCodeImporter.discover(&request)?,
        provider => {
            return Err(BridgeError::Invalid(format!(
                "External import provider '{provider}' is not available in this build"
            )))
        }
    };
    core.external_import_discoveries
        .lock()
        .unwrap()
        .insert(discovery.discovery_id.clone(), discovery.clone());
    protocol_wire(discovery)
}

pub fn preview_external_import(
    core: &Arc<BridgeCore>,
    params: &wire::PreviewExternalImportParams,
) -> Result<wire::ExternalImportPreview, BridgeError> {
    use external_import::ExternalHarnessImporter;
    let discovery = require_cached_discovery(core, &params.discovery_id)?;
    let selection = external_import::DiscoverySelection {
        artifact_ids: params.artifact_ids.clone(),
    };
    core.external_import_previews
        .lock()
        .unwrap()
        .insert(params.discovery_id.clone(), params.artifact_ids.clone());
    let candidates = match discovery.provider.as_str() {
        claude_import::PROVIDER => {
            claude_import::ClaudeCodeImporter.preview(&discovery, &selection)?
        }
        crate::codex_import::PROVIDER => {
            crate::codex_import::CodexImporter.preview(&discovery, &selection)?
        }
        crate::opencode_import::PROVIDER => {
            crate::opencode_import::OpenCodeImporter.preview(&discovery, &selection)?
        }
        provider => {
            return Err(BridgeError::Invalid(format!(
                "External import provider '{provider}' is not available in this build"
            )))
        }
    };
    Ok(wire::ExternalImportPreview {
        candidates: protocol_wire(preview_summaries(candidates))?,
    })
}

/// What preview sends to the client: every field except a chat's messages,
/// replaced by their count. Commit re-reads the source from disk and never
/// trusts a client payload, so the messages are not needed on the wire, and a
/// large import would otherwise exceed the daemon's message size limit.
fn preview_summaries(
    candidates: Vec<external_import::ImportCandidate>,
) -> Vec<external_import::ImportCandidate> {
    candidates
        .into_iter()
        .map(|mut candidate| {
            if let Some(payload) = candidate.normalized_payload.as_object_mut() {
                if let Some(messages) = payload.remove("messages") {
                    let count = messages.as_array().map(Vec::len).unwrap_or(0);
                    payload.insert("messageCount".into(), serde_json::Value::from(count));
                }
            }
            candidate
        })
        .collect()
}

/// Read-only: which tools on this machine Bridge can import from.
pub fn detect_import_sources(
    core: &Arc<BridgeCore>,
) -> Result<wire::ImportSourcesDetection, BridgeError> {
    let (home, claude_config_dir) = claude_import::claude_env()
        .ok_or_else(|| BridgeError::Invalid("HOME is not set; Bridge cannot look for other tools".into()))?;
    // The account folders in Settings count too: the import reads them.
    let homes = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        crate::import_continue::sign_in_homes(&db).unwrap_or_default()
    };
    let accounts = crate::import_sources::AccountFolders {
        claude: crate::import_continue::folders(&homes.claude),
        codex: crate::import_continue::folders(&homes.codex),
        opencode: crate::import_continue::folders(&homes.opencode),
        bridge_data: crate::import_placement::Rules::for_core(core).bridge_dirs,
    };
    Ok(wire::ImportSourcesDetection {
        sources: crate::import_sources::detect_with(
            &home,
            claude_config_dir.as_deref(),
            &accounts,
            std::env::var_os("CODEX_HOME").filter(|value| !value.is_empty()).map(std::path::PathBuf::from).as_deref(),
            std::env::var_os("XDG_DATA_HOME").filter(|value| !value.is_empty()).map(std::path::PathBuf::from).as_deref(),
        ),
        detected_at: chrono::Utc::now().to_rfc3339(),
    })
}

/// Import everything from one tool in the background; returns at once.
pub fn start_import(
    core: &Arc<BridgeCore>,
    params: &wire::StartImportParams,
) -> Result<wire::ImportJob, BridgeError> {
    crate::import_job::start(core, &params.tool)
}

/// How an imported chat would continue, before the first send.
pub fn import_continuation(
    core: &Arc<BridgeCore>,
    params: &wire::ImportContinuationParams,
) -> Result<wire::ImportContinuation, BridgeError> {
    let plan = crate::import_continue::plan(core, &params.session_id)?;
    Ok(wire::ImportContinuation { mode: plan.mode.into(), reason: plan.reason })
}

/// Continue an imported chat in a new chat; the imported one never changes.
pub fn continue_imported_chat(
    core: &Arc<BridgeCore>,
    params: &wire::ContinueImportedChatParams,
) -> Result<wire::ContinuedImportedChat, BridgeError> {
    let (session_id, plan) = crate::import_continue::continue_chat(core, &params.session_id)?;
    Ok(wire::ContinuedImportedChat { session_id, mode: plan.mode.into(), reason: plan.reason })
}

/// The latest background import, running or finished.
pub fn import_status(core: &Arc<BridgeCore>) -> Result<wire::ImportJobStatus, BridgeError> {
    Ok(wire::ImportJobStatus { job: crate::import_job::status(core)?, jobs: crate::import_job::status_by_tool(core)? })
}

/// Chats written per transaction. A big import commits batch by batch so the
/// database lock every send waits on is held for one batch at a time.
const IMPORT_BATCH: usize = 25;

/// Group candidates so a chat and every chat under it share a batch, then
/// pack groups into batches of about `IMPORT_BATCH`.
/// Selected candidates grouped into families: a chat with its subagents, or
/// one item on its own. A family is committed together or not at all.
pub(crate) fn import_families(
    candidates: &[external_import::NormalizedImportCandidate],
    selected: &std::collections::HashSet<&str>,
) -> Vec<Vec<String>> {
    use std::collections::{BTreeMap, HashMap};
    let parent: HashMap<&str, &str> = candidates
        .iter()
        .filter_map(|candidate| {
            let id = candidate.candidate.candidate_id.as_str();
            candidate
                .candidate
                .normalized_payload
                .get("parentCandidateId")
                .or_else(|| candidate.candidate.normalized_payload.get("forkParentCandidateId"))
                .and_then(serde_json::Value::as_str)
                .map(|parent| (id, parent))
        })
        .collect();
    let root = |start: &str| -> String {
        let mut current = start.to_owned();
        for _ in 0..64 {
            match parent.get(current.as_str()) {
                Some(next) if selected.contains(next) => current = (*next).to_owned(),
                _ => break,
            }
        }
        current
    };
    let mut groups: BTreeMap<usize, Vec<String>> = BTreeMap::new();
    let mut position: HashMap<String, usize> = HashMap::new();
    for candidate in candidates {
        let id = candidate.candidate.candidate_id.as_str();
        if !selected.contains(id) {
            continue;
        }
        let next = position.len();
        let slot = *position.entry(root(id)).or_insert(next);
        groups.entry(slot).or_default().push(id.to_owned());
    }
    groups.into_values().collect()
}

pub(crate) fn import_batches(
    candidates: &[external_import::NormalizedImportCandidate],
    selected: &std::collections::HashSet<&str>,
) -> Vec<Vec<String>> {
    let mut batches: Vec<Vec<String>> = Vec::new();
    for ids in import_families(candidates, selected) {
        match batches.last_mut() {
            Some(batch) if batch.len() + ids.len() <= IMPORT_BATCH => batch.extend(ids),
            _ => batches.push(ids),
        }
    }
    batches
}

/// Commit `candidates` batch by batch (see [`import_batches`]). A failed batch
/// rolls back on its own; earlier batches stay and the result says so.
fn commit_in_batches(
    core: &Arc<BridgeCore>,
    candidates: &[external_import::NormalizedImportCandidate],
    plan: &external_import::ImportPlan,
    selected: &std::collections::HashSet<&str>,
) -> Result<external_import::ImportCommit, BridgeError> {
    let mut commit: Option<external_import::ImportCommit> = None;
    for (index, batch) in import_batches(candidates, selected).into_iter().enumerate() {
        let batch_plan = external_import::ImportPlan {
            selected_candidate_ids: batch,
            ..plan.clone()
        };
        let result = {
            let db = core.db.lock().unwrap();
            external_import::commit_import(&db, candidates, &batch_plan)
        };
        let batch_commit = match (result, commit.as_mut()) {
            (Ok(batch_commit), _) => batch_commit,
            (Err(error), None) => return Err(error),
            (Err(error), Some(so_far)) => {
                // Earlier batches are committed and stay; this one rolled back.
                so_far.rollback_state = "partial".into();
                so_far.diagnostics.push(external_import::ImportDiagnostic {
                    code: "batch_failed".into(),
                    severity: "error".into(),
                    classification: external_import::SourceClassification::Documented,
                    message: format!("Batch {} rolled back and the rest was not imported: {error}", index + 1),
                    recovery: Some("Run the import again; chats already imported are skipped".into()),
                    source_label: None,
                });
                break;
            }
        };
        if batch_commit.imported > 0 {
            core.events.publish(CoreEvent::StateChanged);
        }
        match commit.as_mut() {
            None => commit = Some(batch_commit),
            Some(total) => {
                total.candidate_results.extend(batch_commit.candidate_results);
                total.created_bridge_ids.extend(batch_commit.created_bridge_ids);
                total.imported += batch_commit.imported;
                total.skipped += batch_commit.skipped;
                total.changed += batch_commit.changed;
                total.conflicted += batch_commit.conflicted;
                total.rejected += batch_commit.rejected;
                total.unsupported += batch_commit.unsupported;
                total.diagnostics.extend(batch_commit.diagnostics);
            }
        }
    }
    commit.ok_or_else(|| BridgeError::Invalid("Select at least one import candidate".into()))
}

pub fn commit_external_import(
    core: &Arc<BridgeCore>,
    params: &wire::CommitExternalImportParams,
) -> Result<wire::ExternalImportCommit, BridgeError> {
    use external_import::ExternalHarnessImporter;
    let discovery = require_cached_discovery(core, &params.discovery_id)?;
    let plan: external_import::ImportPlan = protocol_wire(params.plan.clone())?;
    // Re-derive every candidate from disk against the discovery this daemon
    // actually walked, instead of trusting a client-supplied
    // `ExternalImportCandidate`. This closes the discover/preview/commit
    // TOCTOU window: a file rewritten since preview, a forged
    // `normalizedPayload`, or a hand-built `contentHash`/`candidateId` are all
    // caught here because the source bytes are read and re-hashed right now,
    // through the same schema-gate and structural-allowlist checks preview
    // already applied.
    // What commit re-reads: the artifacts the caller names, else the ones the
    // last preview read, else (no preview ran) every artifact.
    let previewed = core
        .external_import_previews
        .lock()
        .unwrap()
        .get(&params.discovery_id)
        .cloned();
    let artifact_ids = match params.artifact_ids.clone().or(previewed) {
        Some(ids) => {
            let known: std::collections::HashSet<&str> = discovery
                .artifacts
                .iter()
                .map(|artifact| artifact.artifact_id.as_str())
                .collect();
            if let Some(unknown) = ids.iter().find(|id| !known.contains(id.as_str())) {
                return Err(BridgeError::Invalid(format!(
                    "Import commit names artifact '{unknown}' that this discovery did not find"
                )));
            }
            ids
        }
        None => discovery
            .artifacts
            .iter()
            .map(|artifact| artifact.artifact_id.clone())
            .collect(),
    };
    let selection = external_import::DiscoverySelection { artifact_ids };
    let previewed = match discovery.provider.as_str() {
        claude_import::PROVIDER => {
            claude_import::ClaudeCodeImporter.preview(&discovery, &selection)?
        }
        crate::codex_import::PROVIDER => {
            crate::codex_import::CodexImporter.preview(&discovery, &selection)?
        }
        crate::opencode_import::PROVIDER => {
            crate::opencode_import::OpenCodeImporter.preview(&discovery, &selection)?
        }
        provider => {
            return Err(BridgeError::Invalid(format!(
                "External import provider '{provider}' is not available in this build"
            )))
        }
    };
    let candidates = previewed
        .into_iter()
        // `Unsupported` is diagnostic-only by construction (an artifact whose
        // preview failed) and `normalize` refuses it outright; excluding it
        // here means a plan naming its id fails closed with "unknown
        // candidate" rather than a confusing normalize error.
        .filter(|candidate| candidate.kind != external_import::CandidateKind::Unsupported)
        .map(|candidate| match candidate.source.provider.as_str() {
            claude_import::PROVIDER => claude_import::ClaudeCodeImporter.normalize(candidate),
            crate::codex_import::PROVIDER => crate::codex_import::CodexImporter.normalize(candidate),
            crate::opencode_import::PROVIDER => crate::opencode_import::OpenCodeImporter.normalize(candidate),
            provider => Err(BridgeError::Invalid(format!(
                "External import provider '{provider}' is not available in this build"
            ))),
        })
        .collect::<Result<Vec<_>, _>>()?;
    let selected: std::collections::HashSet<&str> = plan
        .selected_candidate_ids
        .iter()
        .map(String::as_str)
        .collect();
    if let Some(unknown) = plan.selected_candidate_ids.iter().find(|id| {
        !candidates
            .iter()
            .any(|candidate| &candidate.candidate.candidate_id == *id)
    }) {
        return Err(BridgeError::Invalid(format!(
            "Import plan references unknown candidate '{unknown}'"
        )));
    }
    let commit = commit_in_batches(core, &candidates, &plan, &selected)?;
    let imported_ids: std::collections::HashSet<&str> = commit
        .candidate_results
        .iter()
        .filter(|result| result.status == external_import::ImportCandidateStatus::Imported)
        .map(|result| result.candidate_id.as_str())
        .collect();
    let memory_imported = candidates.iter().any(|candidate| {
        candidate.candidate.kind == external_import::CandidateKind::Memory
            && imported_ids.contains(candidate.candidate.candidate_id.as_str())
    });
    if memory_imported {
        if let Some(scope_key) = plan.memory_scope.clone() {
            core.events.publish(CoreEvent::MemoryChanged { scope_key });
        }
    }
    // A committed import writes sessions/memory/setup rows directly, with no
    // other path that would tell the frontend to refetch — without this the
    // sidebar shows nothing new until the app restarts.
    protocol_wire(commit)
}

// --- github ----------------------------------------------------------------

/// The GitHub reader's core DTOs and the protocol DTOs intentionally share
/// their serialized shape. Converting at this boundary keeps the protocol
/// crate independent of core while making a field rename fail loudly here.
fn github_wire<T: DeserializeOwned, U: Serialize>(value: U) -> Result<T, BridgeError> {
    serde_json::from_value(serde_json::to_value(value).map_err(|error| BridgeError::Invalid(error.to_string()))?)
        .map_err(|error| BridgeError::Invalid(format!("GitHub protocol conversion failed: {error}")))
}

pub(crate) fn protocol_wire<T: DeserializeOwned, U: Serialize>(value: U) -> Result<T, BridgeError> {
    serde_json::from_value(serde_json::to_value(value).map_err(|error| BridgeError::Invalid(error.to_string()))?)
        .map_err(|error| BridgeError::Invalid(format!("Protocol conversion failed: {error}")))
}

fn github_error(error: crate::github_surface::GithubSurfaceError) -> BridgeError {
    BridgeError::Invalid(error.to_string())
}

// ── connectors ───────────────────────────────────────────────────────────────
// In-app surfaces over the harness's own authenticated MCP servers. Bridge
// holds no connector credential: every read and every write below is a bounded
// harness turn, and every write passes an approval gate that names the literal
// effect before anything runs.

fn connector_family(family: &str) -> Result<crate::work_connectors::ConnectorFamily, BridgeError> {
    crate::work_connectors::ConnectorFamily::parse(family)
        .ok_or_else(|| BridgeError::Invalid(format!("unknown connector family `{family}`")))
}

pub fn connector_list(
    core: &Arc<BridgeCore>,
    refresh: bool,
) -> Result<wire::ConnectorListResult, BridgeError> {
    let _ = (core, refresh);
    let connectors = connector_descriptors(&crate::connector_runs_live::discover_harness_connectors());
    Ok(wire::ConnectorListResult { connectors })
}

/// The wire form of the connectors that `harnesses` report.
pub(crate) fn connector_descriptors(
    harnesses: &[crate::connector_surface::HarnessConnectors],
) -> Vec<wire::ConnectorDescriptor> {
    crate::connector_surface::resolve_availability(harnesses)
        .into_iter()
        .map(|entry| wire::ConnectorDescriptor {
            explanation: entry.reason.as_ref().map(|reason| reason.explanation(entry.family)),
            reason: entry.reason.as_ref().map(connector_reason_wire),
            family: entry.family.as_str().into(),
            display_name: entry.family.display_name().into(),
            // Carried to the UI so a pane can say where a connection lives, and so
            // no client has to keep its own table of which harness owns what.
            harness: entry.harness,
            has_inbox: entry.family.has_inbox_support(),
            server: entry.server,
            available: entry.available,
        })
        .collect()
}

fn connector_reason_wire(
    reason: &crate::connector_surface::UnavailableReason,
) -> wire::ConnectorUnavailableReason {
    use crate::connector_surface::UnavailableReason;
    match reason {
        UnavailableReason::AuthRequired => wire::ConnectorUnavailableReason::AuthRequired,
        UnavailableReason::Unreachable => wire::ConnectorUnavailableReason::Unreachable,
        UnavailableReason::NotConfigured => wire::ConnectorUnavailableReason::NotConfigured,
        UnavailableReason::NoResolver => wire::ConnectorUnavailableReason::NoResolver,
    }
}

/// Most items one inbox read returns, whatever the caller asked for.
const CONNECTOR_INBOX_MAX: u32 = 200;

pub fn connector_inbox(
    core: &Arc<BridgeCore>,
    limit: Option<u32>,
    viewing: bool,
) -> Result<wire::ConnectorInboxResult, BridgeError> {
    let limit = limit.unwrap_or(50).clamp(1, CONNECTOR_INBOX_MAX);
    // Someone is reading the Inbox: keep ingress running for a while. A
    // background read (the unread badge) does not count (R3).
    if viewing {
        core.connector_poller.viewed(chrono::Utc::now());
    }
    let db = core.db.lock().unwrap();
    let items = crate::connector_inbox::list(&db, limit as usize)?
        .into_iter()
        .map(connector_item_wire)
        .collect();
    let unread_count = crate::connector_inbox::unread_count(&db)?.clamp(0, i64::from(u32::MAX)) as u32;
    let poll = crate::work_connectors::ConnectorFamily::ALL
        .into_iter()
        .filter(|family| family.has_inbox_support())
        .map(|family| {
            let status = crate::connector_inbox::poll_status(&db, family)?;
            Ok(wire::ConnectorPollStatus {
                family: family.as_str().into(),
                last_attempt_at: status.last_attempt_at,
                last_success_at: status.last_success_at,
                degraded: status.degraded,
            })
        })
        .collect::<Result<Vec<_>, BridgeError>>()?;
    let include_read_mentions = crate::connector_settings::read(&db).include_read_mentions;
    Ok(wire::ConnectorInboxResult { items, unread_count, poll, include_read_mentions })
}

fn connector_item_wire(stored: crate::connector_inbox::StoredItem) -> wire::ConnectorInboxItem {
    use crate::connector_inbox::ItemState;
    use crate::connector_surface::ItemKind;
    let crate::connector_inbox::StoredItem { item, state, card, render_rejection, resolution } = stored;
    wire::ConnectorInboxItem {
        item_key: item.key(),
        family: item.family.as_str().into(),
        channel_id: item.channel_id,
        channel_label: item.channel_label,
        author: item.author,
        kind: match item.kind {
            ItemKind::DirectMessage => wire::ConnectorItemKind::DirectMessage,
            ItemKind::Mention => wire::ConnectorItemKind::Mention,
            ItemKind::ThreadReply => wire::ConnectorItemKind::ThreadReply,
        },
        text: item.text,
        permalink: item.permalink,
        received_at: item.received_at,
        state: match state {
            ItemState::Pending => wire::ConnectorItemState::Pending,
            ItemState::Rendered => wire::ConnectorItemState::Rendered,
            ItemState::Resolved => wire::ConnectorItemState::Resolved,
        },
        card: card.map(connector_card_wire),
        render_rejection,
        resolution,
    }
}

fn connector_card_wire(card: crate::connector_surface::ConnectorCard) -> wire::ConnectorCardPayload {
    use crate::connector_surface::CardBlock;
    wire::ConnectorCardPayload {
        item_key: card.item_key,
        headline: card.headline,
        blocks: card
            .blocks
            .into_iter()
            .map(|block| match block {
                CardBlock::Message { author, text, timestamp } => {
                    wire::ConnectorCardBlock::Message { author, text, timestamp }
                }
                CardBlock::Context { text } => wire::ConnectorCardBlock::Context { text },
                CardBlock::Summary { text } => wire::ConnectorCardBlock::Summary { text },
                CardBlock::Fact { label, value } => wire::ConnectorCardBlock::Fact { label, value },
            })
            .collect(),
        suggested_replies: card.suggested_replies,
        harness_rendered: card.harness_rendered,
    }
}

/// Reply or react to one inbox item.
///
/// Two calls by design. The first arrives with `approved: None`, is refused, and
/// returns the literal effect for Bridge's own confirmation dialog; the second
/// carries the user's answer. There is no sticky grant — what gets approved is a
/// specific string going to a specific place, which is not a thing that can be
/// approved in advance.
pub fn connector_act(
    core: &Arc<BridgeCore>,
    item_key: &str,
    action: wire::ConnectorActionRequest,
    approved: Option<bool>,
) -> Result<wire::ConnectorActResult, BridgeError> {
    use crate::connector_runs::{authorize, ActionRefusal, ApprovalDecision, ConnectorAction};

    let stored = {
        let db = core.db.lock().unwrap();
        crate::connector_inbox::load(&db, item_key)?
    };
    let Some(stored) = stored else {
        return Ok(wire::ConnectorActResult::Refused {
            reason: "that message is no longer in the inbox".into(),
        });
    };
    let already_resolved = stored.state == crate::connector_inbox::ItemState::Resolved;
    let action = match action {
        wire::ConnectorActionRequest::Reply { text } => {
            ConnectorAction::Reply { item: stored.item.clone(), text }
        }
        wire::ConnectorActionRequest::React { emoji } => {
            ConnectorAction::React { item: stored.item.clone(), emoji }
        }
    };
    let available = crate::connector_runs_live::available_server(core, stored.item.family)
        .map(|_| ())
        .ok_or_else(|| {
            format!("{} is not connected in this harness", stored.item.family.display_name())
        });
    let decision = approved.map(|approved| {
        if approved { ApprovalDecision::Approved } else { ApprovalDecision::Denied }
    });

    match authorize(action, decision, already_resolved, available) {
        Ok(authorized) => match crate::connector_runs_live::execute_action(core, &authorized) {
            Ok(()) => Ok(wire::ConnectorActResult::Sent { item_key: item_key.into() }),
            Err(reason) => Ok(wire::ConnectorActResult::Refused { reason }),
        },
        Err(ActionRefusal::ApprovalRequired { effect }) => {
            Ok(wire::ConnectorActResult::ApprovalRequired { effect })
        }
        Err(refusal) => Ok(wire::ConnectorActResult::Refused { reason: refusal.detail() }),
    }
}

/// Put an item away without answering it. Not a write to the connector — it
/// resolves the Bridge-side item only, so it needs no approval.
/// Persist the inbox's preferences and re-read them, so the caller renders what
/// was actually stored rather than what it asked for.
pub fn connector_set_settings(
    core: &Arc<BridgeCore>,
    include_read_mentions: bool,
) -> Result<wire::ConnectorSetSettingsResult, BridgeError> {
    let db = core.db.lock().unwrap();
    let stored = crate::connector_settings::write(
        &db,
        crate::connector_settings::ConnectorSettings { include_read_mentions },
    )?;
    Ok(wire::ConnectorSetSettingsResult {
        include_read_mentions: stored.include_read_mentions,
    })
}

pub fn connector_dismiss(
    core: &Arc<BridgeCore>,
    item_key: &str,
) -> Result<wire::ConnectorDismissResult, BridgeError> {
    let (dismissed, stored) = {
        let db = core.db.lock().unwrap();
        let stored = crate::connector_inbox::load(&db, item_key)?;
        let dismissed = crate::connector_inbox::resolve(
            &db,
            item_key,
            crate::connector_inbox::Resolution::Dismissed,
            &chrono::Utc::now().to_rfc3339(),
        )?;
        (dismissed, stored)
    };
    if dismissed {
        // The dismissed item's own family, not a constant: this published
        // "slack" for every family, which was wrong the moment a second one
        // existed and was invisible while only one did.
        let family = stored
            .map(|item| item.item.family.as_str().to_owned())
            .unwrap_or_else(|| "unknown".into());
        core.events.publish(crate::events::CoreEvent::ConnectorInboxChanged { family });
    }
    Ok(wire::ConnectorDismissResult { dismissed })
}

/// Run one ingress cycle now. The manual counterpart to the timer.
pub fn connector_refresh(
    core: &Arc<BridgeCore>,
    family: &str,
) -> Result<wire::ConnectorRefreshResult, BridgeError> {
    let family = connector_family(family)?;
    if !family.has_inbox_support() {
        return Err(BridgeError::Invalid(format!(
            "{} has no in-app inbox in this build",
            family.display_name()
        )));
    }
    let announced = crate::connector_runs_live::poll_once(core, family);
    Ok(wire::ConnectorRefreshResult { announced: announced.min(u32::MAX as usize) as u32 })
}

pub fn github_status(core: &Arc<BridgeCore>, workspace_id: &str, refresh: bool) -> Result<wire::GithubStatusResult, BridgeError> {
    let availability = github_wire(if refresh { core.github_surface.refresh_availability() } else { core.github_surface.availability() })?;
    let repository = if matches!(availability, wire::GithubAvailability::Available) {
        let path = locked_workspace_path(core, workspace_id)?;
        if refresh { core.github_surface.invalidate_repository(Path::new(&path)); }
        core.github_surface.resolve_repository(Path::new(&path)).ok().map(github_wire).transpose()?
    } else { None };
    Ok(wire::GithubStatusResult { availability, repository })
}

pub fn github_prs(core: &Arc<BridgeCore>, workspace_id: &str) -> Result<wire::GithubPullRequestsResult, BridgeError> {
    let path = locked_workspace_path(core, workspace_id)?;
    let summaries = core.github_surface.list_prs(Path::new(&path)).map_err(github_error)?;
    // The pane showed this repository: auto-review, when on, may watch it.
    core.reviews.auto.expose(workspace_id, PathBuf::from(&path));
    if core.github_poller.begin_refresh(workspace_id) {
        let polling_core = Arc::clone(core);
        let polling_workspace_id = workspace_id.to_owned();
        let polling_path = PathBuf::from(path);
        thread::spawn(move || {
            if let Ok(summaries) = polling_core.github_surface.list_prs_for_polling(&polling_path) {
                polling_core.github_poller.watch(
                    &polling_workspace_id,
                    polling_path,
                    &summaries,
                );
            }
            polling_core.github_poller.finish_refresh(&polling_workspace_id);
        });
    }
    let pull_requests = github_wire(summaries)?;
    Ok(wire::GithubPullRequestsResult { pull_requests })
}

pub fn github_pr(core: &Arc<BridgeCore>, workspace_id: &str, number: u64) -> Result<wire::GithubPullRequestResult, BridgeError> {
    let path = locked_workspace_path(core, workspace_id)?;
    let workspace = Path::new(&path);
    let pull_request = github_wire(core.github_surface.pr_detail(workspace, number).map_err(github_error)?)?;
    let review_threads = github_wire(core.github_surface.pr_review_threads(workspace, number).map_err(github_error)?)?;
    let files = github_wire(core.github_surface.pr_files(workspace, number).map_err(github_error)?)?;
    Ok(wire::GithubPullRequestResult { pull_request, review_threads, files })
}

pub fn github_checks(core: &Arc<BridgeCore>, workspace_id: &str, number: u64) -> Result<wire::GithubChecksResult, BridgeError> {
    let path = locked_workspace_path(core, workspace_id)?;
    // The pane asks every few seconds: one batched request warms the cache,
    // where `gh pr checks` alone sends three.
    core.github_surface.batch_pull_requests(&[(path.clone().into(), number)]);
    let checks = github_wire(core.github_surface.pr_checks(Path::new(&path), number).map_err(github_error)?)?;
    Ok(wire::GithubChecksResult { checks })
}

/// A chat's drafted messages, oldest first.
pub fn list_outgoing(core: &Arc<BridgeCore>, session_id: &str) -> Result<wire::ListOutgoingResult, BridgeError> {
    crate::outgoing::send::recover_interrupted(core, session_id)?;
    let db = core.db.lock().unwrap();
    Ok(wire::ListOutgoingResult { items: crate::outgoing::list(&db, session_id)? })
}

fn outgoing_changed(core: &Arc<BridgeCore>, item: &wire::OutgoingMessage) {
    core.events.publish(CoreEvent::OutgoingChanged { session_id: item.session_id.clone(), id: item.id.clone() });
}

/// The person's edit or Fix of a draft, against the revision they saw.
pub fn update_outgoing(
    core: &Arc<BridgeCore>,
    id: &str,
    revision: u32,
    body: Option<&str>,
    apply_fixes: bool,
    attachments: Option<&[String]>,
) -> Result<wire::UpdateOutgoingResult, BridgeError> {
    let item = {
        let db = core.db.lock().unwrap();
        crate::outgoing::update(&db, id, revision, body, apply_fixes, attachments, &chrono::Utc::now().to_rfc3339())?
    };
    outgoing_changed(core, &item);
    Ok(wire::UpdateOutgoingResult { item })
}

/// First call describes the exact effect; the UI returns its one-use token
/// only after the person approves. Full access never bypasses this gate.
pub fn send_outgoing(core: &Arc<BridgeCore>, id: &str, revision: u32, approved: Option<bool>, approval_token: Option<&str>) -> Result<wire::SendOutgoingResult, BridgeError> {
    crate::outgoing::send::run(core, id, revision, approved, approval_token,
        |item| crate::outgoing::send::resolve_target(core, item),
        |item, target| crate::outgoing::send::execute_target(core, item, target))
}

/// The text to put on the clipboard; the client writes it there.
pub fn copy_outgoing(core: &Arc<BridgeCore>, id: &str, revision: u32) -> Result<wire::CopyOutgoingResult, BridgeError> {
    let (text, item) = {
        let db = core.db.lock().unwrap();
        crate::outgoing::copy(&db, id, revision, &chrono::Utc::now().to_rfc3339())?
    };
    outgoing_changed(core, &item);
    Ok(wire::CopyOutgoingResult { text, item })
}

/// One image a draft carries, read and checked again for the card.
pub fn read_outgoing_attachment(core: &Arc<BridgeCore>, id: &str, index: u32) -> Result<wire::ReadOutgoingAttachmentResult, BridgeError> {
    let db = core.db.lock().unwrap();
    let (mime, data_base64) = crate::outgoing::read_attachment(&db, id, index)?;
    Ok(wire::ReadOutgoingAttachmentResult { mime, data_base64 })
}

pub fn discard_outgoing(core: &Arc<BridgeCore>, id: &str) -> Result<wire::DiscardOutgoingResult, BridgeError> {
    let item = {
        let db = core.db.lock().unwrap();
        crate::outgoing::discard(&db, id, &chrono::Utc::now().to_rfc3339())?
    };
    outgoing_changed(core, &item);
    Ok(wire::DiscardOutgoingResult { item })
}

// --- trails: one page per piece of work ------------------------------------
//
// The notes store has its own lock, so every trails call reads notes into a
// snapshot first and only then takes the core database lock.

fn trail_now() -> String {
    chrono::Utc::now().to_rfc3339()
}

fn trails_changed(core: &Arc<BridgeCore>, trail_id: &str) {
    core.events.publish(CoreEvent::TrailsChanged(wire::TrailsChanged { trail_id: Some(trail_id.to_owned()), added: Vec::new() }));
}

fn trail_summary(core: &Arc<BridgeCore>, trail_id: &str) -> Result<wire::TrailSummary, BridgeError> {
    let notes = crate::trails::timeline::NoteSnapshot::all(core.notes.as_ref());
    let db = core.db.lock().unwrap();
    let row = crate::trails::store::require(&db, trail_id)?;
    crate::trails::timeline::summary(&db, &notes, &row)
}

/// A snapshot with the bodies of the trail's notes, for the brief.
fn trail_brief_notes(core: &Arc<BridgeCore>, trail_id: &str) -> Result<crate::trails::timeline::NoteSnapshot, BridgeError> {
    let ids: Vec<String> = {
        let db = core.db.lock().unwrap();
        crate::trails::store::require(&db, trail_id)?;
        crate::trails::store::members(&db, trail_id)?
            .into_iter()
            .filter(|member| member.kind == wire::TrailMemberKind::Note)
            .map(|member| member.reference)
            .collect()
    };
    Ok(crate::trails::timeline::NoteSnapshot::default().with_markdown(core.notes.as_ref(), &ids))
}

/// Every app, with its state on this Mac and its badge.
pub fn list_apps(core: &Arc<BridgeCore>) -> Result<wire::ListAppsResult, BridgeError> {
    // The generation before anything is read: a trails hint that lands
    // mid-read leaves the stored count older than the hint, so the next read
    // derives again.
    let trails_generation = core.events.trails_generation();
    let cached = crate::apps::badges::Cached { cache: &core.app_badges, trails_generation };
    // Notes first: the notes store takes its own lock, never under the
    // core's. Only a trails count that must be derived again needs them.
    let notes = if core.app_badges.trails(trails_generation).is_some() {
        crate::trails::timeline::NoteSnapshot::default()
    } else {
        crate::trails::timeline::NoteSnapshot::all(core.notes.as_ref())
    };
    let db = core.try_db()?;
    let apps = crate::apps::badges::summaries(&db, &notes, Some(cached))?;
    let (personal, unreadable_personal) = personal_entries(&db)?;
    Ok(wire::ListAppsResult { apps, personal, unreadable_personal })
}

/// The person's locked apps with whether each is on and where it is pinned,
/// and the ones whose stored version cannot be read.
fn personal_entries(db: &rusqlite::Connection) -> Result<(Vec<wire::PersonalAppEntry>, Vec<wire::UnreadablePersonalApp>), BridgeError> {
    let off = crate::apps::registry::disabled_ids(db)?;
    let pins = crate::apps::registry::pins(db)?;
    let mut catalogue = crate::apps::personal::catalogue(db)?;
    let position = |id: &str| pins.iter().position(|pin| pin == id).map(|index| index as u32);
    for app in &mut catalogue.unreadable {
        app.pinned = position(&app.id);
    }
    let entries = catalogue
        .apps
        .into_iter()
        .map(|app| wire::PersonalAppEntry {
            enabled: !off.contains(&app.id),
            pinned: position(&app.id),
            app,
        })
        .collect();
    Ok((entries, catalogue.unreadable))
}

/// The person opens one of their apps from the Store or the launcher.
pub fn open_personal_app_surface(core: &Arc<BridgeCore>, params: &wire::OpenPersonalAppSurfaceParams) -> Result<wire::PersonalAppSurfaceOpen, BridgeError> {
    crate::apps::open::open_surface(core, &params.app_id)
}

/// The person's own app in one block of their page (A9).
pub fn open_page_app_block(core: &Arc<BridgeCore>, params: &wire::OpenPageAppBlockParams) -> Result<wire::PersonalAppSurfaceOpen, BridgeError> {
    crate::apps::open::open_page_block(core, params)
}

/// The app's pane closed: its open and any write waiting on it go.
pub fn close_personal_app_surface(core: &Arc<BridgeCore>, params: &wire::ClosePersonalAppSurfaceParams) -> Result<wire::ClosePersonalAppSurfaceResult, BridgeError> {
    Ok(wire::ClosePersonalAppSurfaceResult { closed: crate::apps::open::close_surface(&*core.try_db()?, &params.open_id)? })
}

/// Pin or unpin an app in the sidebar. Core holds the three-pin limit.
pub fn set_app_pinned(core: &Arc<BridgeCore>, params: &wire::SetAppPinnedParams) -> Result<wire::ListAppsResult, BridgeError> {
    let now = chrono::Utc::now().to_rfc3339();
    let changed = crate::apps::registry::set_pinned(&*core.try_db()?, &params.id, params.pinned, &now)?;
    if changed {
        core.events.publish(CoreEvent::AppsChanged);
    }
    list_apps(core)
}

/// The chat list's layout: the pinned chats and the manual order.
pub fn get_chat_layout(core: &Arc<BridgeCore>) -> Result<wire::ChatLayout, BridgeError> {
    core.with_read(crate::chat_layout::layout)
}

/// Pin, unpin or move chats in the chat list. Every client rereads the layout
/// on the hint, so the sidebars agree.
pub fn arrange_chats(core: &Arc<BridgeCore>, params: &wire::ArrangeChatsParams) -> Result<wire::ChatLayout, BridgeError> {
    let now = chrono::Utc::now().to_rfc3339();
    let (layout, changed) = crate::chat_layout::arrange(&*core.try_db()?, params.pinned.as_deref(), params.order.as_deref(), &now)?;
    if changed {
        core.events.publish(CoreEvent::ChatLayoutChanged);
    }
    Ok(layout)
}

/// The project layout: the groups, and where each project, folder and
/// checkout sits in the rail. See [`crate::project_layout`].
pub fn get_project_layout(core: &Arc<BridgeCore>) -> Result<wire::ProjectLayout, BridgeError> {
    core.with_read(crate::project_layout::layout)
}

/// Publish the project layout hint when a change moved it, so every client
/// rereads it.
fn project_layout_moved(core: &Arc<BridgeCore>, (layout, changed): (wire::ProjectLayout, bool)) -> wire::ProjectLayout {
    if changed {
        core.events.publish(CoreEvent::ProjectLayoutChanged);
    }
    layout
}

/// Make a project group.
pub fn create_project_group(core: &Arc<BridgeCore>, params: &wire::CreateProjectGroupParams) -> Result<wire::CreateProjectGroupResult, BridgeError> {
    let now = chrono::Utc::now().to_rfc3339();
    let (group_id, layout) = crate::project_layout::create_group(
        &*core.try_db()?,
        &params.name,
        params.parent_id.as_deref(),
        params.index,
        params.color.as_deref(),
        &now,
    )?;
    core.events.publish(CoreEvent::ProjectLayoutChanged);
    Ok(wire::CreateProjectGroupResult { group_id, layout })
}

/// Rename a project group or change its colour.
pub fn update_project_group(core: &Arc<BridgeCore>, params: &wire::UpdateProjectGroupParams) -> Result<wire::ProjectLayout, BridgeError> {
    let now = chrono::Utc::now().to_rfc3339();
    let moved = crate::project_layout::update_group(&*core.try_db()?, &params.id, params.name.as_deref(), params.color.as_deref(), &now)?;
    Ok(project_layout_moved(core, moved))
}

/// Delete a project group. Nothing in it is deleted.
pub fn delete_project_group(core: &Arc<BridgeCore>, params: &wire::DeleteProjectGroupParams) -> Result<wire::ProjectLayout, BridgeError> {
    let now = chrono::Utc::now().to_rfc3339();
    let moved = crate::project_layout::delete_group(&*core.try_db()?, &params.id, &now)?;
    Ok(project_layout_moved(core, moved))
}

/// Move groups, projects, folders or checkouts into a container, in order.
pub fn arrange_projects(core: &Arc<BridgeCore>, params: &wire::ArrangeProjectsParams) -> Result<wire::ProjectLayout, BridgeError> {
    let now = chrono::Utc::now().to_rfc3339();
    let moved = crate::project_layout::arrange(&*core.try_db()?, &params.container, &params.children, &now)?;
    Ok(project_layout_moved(core, moved))
}

/// Fold or unfold a group, project or folder in the rail.
pub fn set_project_collapsed(core: &Arc<BridgeCore>, params: &wire::SetProjectCollapsedParams) -> Result<wire::ProjectLayout, BridgeError> {
    let moved = crate::project_layout::set_collapsed(&*core.try_db()?, &params.item, params.collapsed)?;
    Ok(project_layout_moved(core, moved))
}

/// Every personal app's latest version, most recently locked first.
pub fn list_personal_apps(core: &Arc<BridgeCore>) -> Result<wire::ListPersonalAppsResult, BridgeError> {
    Ok(wire::ListPersonalAppsResult { apps: crate::apps::personal::list(&*core.try_db()?)? })
}

/// One personal app's latest version, with its view.
pub fn get_personal_app(core: &Arc<BridgeCore>, params: &wire::GetPersonalAppParams) -> Result<wire::PersonalApp, BridgeError> {
    crate::apps::personal::get(&*core.try_db()?, &params.id)
}

pub fn get_personal_app_draft(core: &Arc<BridgeCore>, params: &wire::GetPersonalAppDraftParams) -> Result<wire::PersonalAppDraft, BridgeError> {
    crate::apps::draft::get(&*core.try_db()?, params, chrono::Utc::now())
}

pub fn get_personal_app_open(core: &Arc<BridgeCore>, params: &wire::GetPersonalAppOpenParams) -> Result<wire::PersonalAppOpen, BridgeError> {
    crate::apps::open::get(&*core.try_db()?, params)
}

pub fn call_personal_app_tool(core: &Arc<BridgeCore>, params: &wire::CallPersonalAppToolParams) -> Result<wire::PersonalAppCallResult, BridgeError> {
    crate::apps::open::call(core, params)
}

pub fn preview_personal_app_tool(core: &Arc<BridgeCore>, params: &wire::PreviewPersonalAppToolParams) -> Result<Value, BridgeError> {
    crate::apps::draft::preview(core, params)
}

/// Lock a previewed draft as a personal app version. A version that can do
/// more than the last one is reported, and stored only with `allowWider`.
pub fn lock_personal_app(core: &Arc<BridgeCore>, params: &wire::LockPersonalAppParams) -> Result<wire::LockPersonalAppResult, BridgeError> {
    let result = crate::apps::personal::lock(
        &*core.try_db()?,
        &params.draft_id,
        &params.content_hash,
        // An acceptance without the review it accepts is not one.
        if params.allow_wider { params.review.as_deref() } else { None },
        chrono::Utc::now(),
    )?;
    if matches!(result, wire::LockPersonalAppResult::Locked { .. }) {
        core.events.publish(CoreEvent::AppsChanged);
    }
    Ok(result)
}

/// Remove a personal app: every version and any draft waiting for it.
pub fn delete_personal_app(core: &Arc<BridgeCore>, params: &wire::DeletePersonalAppParams) -> Result<wire::ListPersonalAppsResult, BridgeError> {
    let removed = crate::apps::personal::delete(&*core.try_db()?, &params.id)?;
    if removed {
        core.events.publish(CoreEvent::AppsChanged);
    }
    list_personal_apps(core)
}

/// Turn an app on or off. Off removes its tools from new chats, refuses
/// their calls, drops its prompt text, its pin and its badge.
pub fn set_app_enabled(core: &Arc<BridgeCore>, params: &wire::SetAppEnabledParams) -> Result<wire::ListAppsResult, BridgeError> {
    let now = chrono::Utc::now().to_rfc3339();
    let changed = crate::apps::registry::set_enabled(&*core.try_db()?, &params.id, params.enabled, &now)?;
    if changed {
        core.events.publish(CoreEvent::AppsChanged);
    }
    list_apps(core)
}

// ---------------------------------------------------------------------------
// Bridge Factory. Bodies live in `crate::factory`; see its module docs.

pub fn factory_initiative_create(core: &Arc<BridgeCore>, params: &wire::InitiativeCreateParams) -> Result<wire::InitiativeCreateResult, crate::factory::store::FactoryError> {
    crate::factory::create_initiative(core, params)
}

pub fn factory_initiative_list(core: &Arc<BridgeCore>, params: &wire::InitiativeListParams) -> Result<wire::InitiativeListResult, crate::factory::store::FactoryError> {
    crate::factory::list_initiatives(core, params)
}

pub fn factory_initiative_get(core: &Arc<BridgeCore>, params: &wire::InitiativeGetParams) -> Result<wire::InitiativeGetResult, crate::factory::store::FactoryError> {
    crate::factory::read_initiative(core, params)
}

pub fn factory_run_start(core: &Arc<BridgeCore>, params: &wire::RunStartParams) -> Result<wire::FactoryRunResult, crate::factory::store::FactoryError> {
    crate::factory::start_run(core, params)
}

pub fn factory_run_get(core: &Arc<BridgeCore>, params: &wire::RunGetParams) -> Result<wire::RunGetResult, crate::factory::store::FactoryError> {
    crate::factory::read_run(core, params)
}

pub fn factory_run_list(core: &Arc<BridgeCore>, params: &wire::RunListParams) -> Result<wire::RunListResult, crate::factory::store::FactoryError> {
    crate::factory::list_runs(core, params)
}

pub fn factory_run_pause(core: &Arc<BridgeCore>, params: &wire::RunPauseParams) -> Result<wire::FactoryRunResult, crate::factory::store::FactoryError> {
    crate::factory::pause_run(core, params)
}

pub fn factory_run_resume(core: &Arc<BridgeCore>, params: &wire::RunResumeParams) -> Result<wire::FactoryRunResult, crate::factory::store::FactoryError> {
    crate::factory::resume_run(core, params)
}

pub fn factory_run_stop(core: &Arc<BridgeCore>, params: &wire::RunStopParams) -> Result<wire::FactoryRunResult, crate::factory::store::FactoryError> {
    crate::factory::stop_run(core, params)
}

pub fn factory_blueprint_approve(core: &Arc<BridgeCore>, params: &wire::BlueprintApproveParams) -> Result<wire::BlueprintApproveResult, crate::factory::store::FactoryError> {
    crate::factory::approve_blueprint(core, params)
}

pub fn factory_decision_resolve(core: &Arc<BridgeCore>, params: &wire::DecisionResolveParams) -> Result<wire::DecisionResolveResult, crate::factory::store::FactoryError> {
    crate::factory::resolve_decision(core, params)
}

pub fn factory_sandbox_preflight(core: &Arc<BridgeCore>, params: &wire::SandboxPreflightParams) -> Result<wire::SandboxPreflightResult, crate::factory::store::FactoryError> {
    crate::factory::sandbox_preflight(core, params)
}

/// Every trail, needs-you first. Follows new links before reading.
pub fn list_trails(core: &Arc<BridgeCore>, include_archived: bool) -> Result<wire::ListTrailsResult, BridgeError> {
    crate::trails::live::sweep_and_publish(core, false);
    let notes = crate::trails::timeline::NoteSnapshot::all(core.notes.as_ref());
    let db = core.db.lock().unwrap();
    let mut trails = crate::trails::store::list(&db, include_archived)?
        .iter()
        .map(|row| crate::trails::timeline::summary(&db, &notes, row))
        .collect::<Result<Vec<_>, _>>()?;
    crate::trails::timeline::sort_summaries(&mut trails);
    let suggestions = if crate::trails::grouping::setting(&db)?.enabled {
        crate::trails::grouping::suggestions(&db)?
            .into_iter()
            .map(|asked| wire::TrailSuggestion { session_id: asked.session_id, trail_id: asked.trail_id, with_session_id: asked.with_session_id, title: asked.title })
            .collect()
    } else {
        Vec::new()
    };
    Ok(wire::ListTrailsResult { trails, suggestions })
}

/// One trail's page. `refresh` re-reads its pull requests from GitHub first
/// (network: hosts run this off the UI thread).
pub fn read_trail(core: &Arc<BridgeCore>, trail_id: &str, refresh: bool) -> Result<wire::ReadTrailResult, BridgeError> {
    crate::trails::live::sweep_and_publish(core, false);
    if refresh {
        let sessions: Vec<String> = {
            let db = core.db.lock().unwrap();
            crate::trails::store::require(&db, trail_id)?;
            let mut statement = db.prepare(
                "SELECT DISTINCT p.session_id FROM session_pull_requests p
                 JOIN trail_members m ON m.kind='pullRequest' AND m.ref=p.url WHERE m.trail_id=?1",
            )?;
            let sessions = statement.query_map(params![trail_id], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
            sessions
        };
        for session_id in sessions {
            // A failed read keeps the last good snapshot, labelled stale.
            let _ = crate::session_prs::session_pull_requests(core, &session_id, true);
        }
        // Issues and the PRs' closing references, then whatever they link.
        let read = crate::trails::issues::read_trail(core, trail_id)?;
        if read.stored {
            crate::trails::live::sweep_and_publish(core, false);
        }
        // A failed read waits for its retry; the hint wakes the trail loop
        // so it schedules one.
        if read.failed {
            trails_changed(core, trail_id);
        }
    }
    let notes = crate::trails::timeline::NoteSnapshot::all(core.notes.as_ref());
    let db = core.db.lock().unwrap();
    let row = crate::trails::store::require(&db, trail_id)?;
    Ok(wire::ReadTrailResult { trail: crate::trails::timeline::detail(&db, &notes, &row)? })
}

pub fn create_trail(core: &Arc<BridgeCore>, params: &wire::CreateTrailParams) -> Result<wire::CreateTrailResult, BridgeError> {
    let id = {
        let db = core.db.lock().unwrap();
        let now = trail_now();
        let workspace_id = match (&params.workspace_id, &params.session_id) {
            (Some(workspace), _) => Some(workspace.clone()),
            (None, Some(session)) => crate::trails::timeline::session_facts(&db, session)?
                .ok_or_else(|| BridgeError::Invalid("That chat no longer exists.".into()))?
                .workspace_id,
            (None, None) => None,
        };
        let row = crate::trails::store::create(&db, &params.title, workspace_id.as_deref(), &now)?;
        if let Some(session) = &params.session_id {
            let member = wire::TrailMemberRef { kind: wire::TrailMemberKind::Session, reference: session.clone() };
            if let Err(error) = crate::trails::store::add_member(&db, &row.id, &member, wire::TrailAddedBy::Person, &now) {
                db.execute("DELETE FROM trails WHERE id=?1", params![row.id])?;
                return Err(error);
            }
        }
        row.id
    };
    // A chat brings its PRs, drafts, notes and forks along, announced once.
    crate::trails::live::sweep_and_publish(core, false);
    trails_changed(core, &id);
    Ok(wire::CreateTrailResult { trail: trail_summary(core, &id)? })
}

pub fn update_trail(core: &Arc<BridgeCore>, params: &wire::UpdateTrailParams) -> Result<wire::UpdateTrailResult, BridgeError> {
    {
        let db = core.db.lock().unwrap();
        let now = trail_now();
        crate::trails::store::require(&db, &params.trail_id)?;
        if let Some(title) = &params.title {
            crate::trails::store::rename(&db, &params.trail_id, title, &now)?;
        }
        if let Some(archived) = params.archived {
            crate::trails::store::set_archived(&db, &params.trail_id, archived, &now)?;
        }
    }
    trails_changed(core, &params.trail_id);
    Ok(wire::UpdateTrailResult { trail: trail_summary(core, &params.trail_id)? })
}

/// Whether the record a person names exists, so a typo never becomes a member.
fn trail_member_exists(core: &Arc<BridgeCore>, member: &wire::TrailMemberRef) -> Result<bool, BridgeError> {
    use crate::trails::NoteSource;
    if member.kind == wire::TrailMemberKind::Note {
        return Ok(core.notes.note(&member.reference).is_some());
    }
    let db = core.db.lock().unwrap();
    Ok(match member.kind {
        wire::TrailMemberKind::Session => crate::trails::timeline::session_facts(&db, &member.reference)?.is_some(),
        wire::TrailMemberKind::PullRequest => crate::trails::timeline::pull_facts(&db, &member.reference)?.is_some(),
        wire::TrailMemberKind::Outgoing => crate::outgoing::get(&db, &member.reference)?.is_some(),
        wire::TrailMemberKind::Issue => crate::trails::issues::get(&db, &member.reference)?.is_some(),
        wire::TrailMemberKind::Note => unreachable!("answered above"),
    })
}

/// The issue a person pasted (a link, `owner/repo#n`, or `#n` on a trail with
/// a project), read from GitHub outside the database lock and stored, so the
/// member is its canonical URL and the page shows it at once. An issue GitHub
/// cannot read is refused and stores nothing.
fn trail_issue(core: &Arc<BridgeCore>, trail_id: &str, raw: &str) -> Result<wire::TrailMemberRef, BridgeError> {
    use crate::trails::issues;
    let workspace = crate::trails::store::require(&core.db.lock().unwrap(), trail_id)?.workspace_id;
    // A full reference needs no project; only `#n` asks which repository.
    let issue = match issues::parse_reference(raw, None) {
        Ok(issue) => issue,
        Err(_) => issues::parse_reference(raw, issues::default_repository(core, workspace.as_deref()).as_ref())?,
    };
    let snapshot = issues::fetch(core, &issue, &issues::cwd(core, workspace.as_deref()))?;
    issues::save(&core.db.lock().unwrap(), &snapshot)?;
    Ok(wire::TrailMemberRef { kind: wire::TrailMemberKind::Issue, reference: snapshot.url })
}

pub fn add_trail_member(core: &Arc<BridgeCore>, trail_id: &str, member: &wire::TrailMemberRef) -> Result<wire::AddTrailMemberResult, BridgeError> {
    let member = if member.kind == wire::TrailMemberKind::Issue {
        trail_issue(core, trail_id, &member.reference)?
    } else {
        if !trail_member_exists(core, member)? {
            return Err(BridgeError::Invalid("Bridge can't find that record any more.".into()));
        }
        member.clone()
    };
    {
        let db = core.db.lock().unwrap();
        crate::trails::store::add_member(&db, trail_id, &member, wire::TrailAddedBy::Person, &trail_now())?;
    }
    crate::trails::live::sweep_and_publish(core, false);
    trails_changed(core, trail_id);
    Ok(wire::AddTrailMemberResult { trail: trail_summary(core, trail_id)? })
}

/// What a person can put on a trail by hand, by kind. Notes are searched in
/// their own store before the core database lock is taken.
pub fn list_trail_candidates(core: &Arc<BridgeCore>, params: &wire::ListTrailCandidatesParams) -> Result<wire::ListTrailCandidatesResult, BridgeError> {
    let notes = if params.kind == wire::TrailMemberKind::Note {
        let filter = crate::notes::service::ListFilter {
            query: params.query.clone(),
            limit: Some(crate::trails::candidates::LIMIT * 2),
            ..Default::default()
        };
        core.notes.list(&filter)?
    } else {
        Vec::new()
    };
    // A read: a lock poisoned elsewhere still lists.
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let candidates = crate::trails::candidates::list(&db, &params.trail_id, params.kind, params.query.as_deref(), &notes)?;
    Ok(wire::ListTrailCandidatesResult { candidates })
}

/// Take a record off a trail. It never comes back on its own.
pub fn remove_trail_member(core: &Arc<BridgeCore>, trail_id: &str, member: &wire::TrailMemberRef) -> Result<wire::RemoveTrailMemberResult, BridgeError> {
    {
        let db = core.db.lock().unwrap();
        crate::trails::store::remove_member(&db, trail_id, member, &trail_now())?;
    }
    trails_changed(core, trail_id);
    Ok(wire::RemoveTrailMemberResult { trail: trail_summary(core, trail_id)? })
}

/// Whether the sidebar's trails make themselves, and what turning that on
/// would make of the chats there are.
pub fn get_trail_grouping(core: &Arc<BridgeCore>, preview: bool) -> Result<wire::GetTrailGroupingResult, BridgeError> {
    use crate::trails::grouping;
    core.with_read(|db| {
        let enabled = grouping::setting(db)?.enabled;
        let preview = if preview && !enabled {
            let plan = grouping::prepare(db, &mut grouping::Subjects::default(), chrono::Utc::now())?;
            let chats: usize = plan.forms.iter().map(Vec::len).sum();
            Some(wire::TrailGroupingPreview { chats: chats as u32, trails: plan.forms.len() as u32 })
        } else {
            None
        };
        Ok(wire::GetTrailGroupingResult { enabled, preview })
    })
}

/// Turn it on or off. On groups what links already tie together before it
/// returns, so the sidebar has something to show; the rest follows.
pub fn set_trail_grouping(core: &Arc<BridgeCore>, enabled: bool) -> Result<wire::SetTrailGroupingResult, BridgeError> {
    use crate::trails::{grouping, live};
    grouping::set_enabled(&lock_db(core), enabled, &trail_now())?;
    if enabled {
        live::group_and_publish(core, &mut grouping::Subjects::default())?;
    }
    // Wakes the trail loop, which reads the chats no link explains.
    core.events.publish(CoreEvent::StateChanged);
    Ok(wire::SetTrailGroupingResult { enabled })
}

/// Answer "is this chat part of that?".
pub fn answer_trail_suggestion(core: &Arc<BridgeCore>, session_id: &str, accept: bool) -> Result<wire::AnswerTrailSuggestionResult, BridgeError> {
    let trail = crate::trails::grouping::answer(&lock_db(core), session_id, accept, &trail_now())?;
    match &trail {
        Some(trail) => {
            crate::trails::live::sweep_and_publish(core, false);
            trails_changed(core, trail);
        }
        None => core.events.publish(CoreEvent::TrailsChanged(wire::TrailsChanged { trail_id: None, added: Vec::new() })),
    }
    Ok(wire::AnswerTrailSuggestionResult { trail: trail.map(|trail| trail_summary(core, &trail)).transpose()? })
}

/// Take a trail apart. Its chats stay as they are and are not grouped with
/// each other again.
pub fn dissolve_trail(core: &Arc<BridgeCore>, trail_id: &str) -> Result<wire::DissolveTrailResult, BridgeError> {
    let chats = crate::trails::grouping::dissolve(&lock_db(core), trail_id, &trail_now())?;
    trails_changed(core, trail_id);
    Ok(wire::DissolveTrailResult { chats: chats as u32 })
}

pub fn preview_trail_brief(core: &Arc<BridgeCore>, trail_id: &str) -> Result<wire::PreviewTrailBriefResult, BridgeError> {
    let notes = trail_brief_notes(core, trail_id)?;
    let db = core.db.lock().unwrap();
    let row = crate::trails::store::require(&db, trail_id)?;
    crate::trails::brief::preview(&db, &notes, &row)
}

/// Start a new chat on a trail: write the chosen brief items into its history
/// before its first message, and put it on the trail.
pub fn carry_trail_brief(core: &Arc<BridgeCore>, params: &wire::CarryTrailBriefParams) -> Result<wire::CarryTrailBriefResult, BridgeError> {
    let notes = trail_brief_notes(core, &params.trail_id)?;
    let carried = {
        let db = core.db.lock().unwrap();
        crate::trails::brief::carry(&db, &notes, &params.trail_id, &params.session_id, &params.items, &trail_now())?
    };
    trails_changed(core, &params.trail_id);
    Ok(wire::CarryTrailBriefResult { carried, trail: trail_summary(core, &params.trail_id)? })
}

/// The pull requests attached to one chat, newest first, with live state.
/// Reading (re)arms the poller, so a reopened chat resumes background updates
/// without the GitHub pane being open.
pub fn github_session_prs(
    core: &Arc<BridgeCore>,
    session_id: &str,
    refresh: bool,
) -> Result<wire::GithubSessionPrsResult, BridgeError> {
    let views = crate::session_prs::session_pull_requests(core, session_id, refresh)?;
    let pull_requests = views
        .into_iter()
        .map(github_wire)
        .collect::<Result<Vec<_>, _>>()?;
    Ok(wire::GithubSessionPrsResult { pull_requests })
}

/// Every chat's linked pull requests, for the chat list. Snapshot-only unless
/// `refresh`, and then only open pull requests touch `gh`.
pub fn github_sidebar_prs(
    core: &Arc<BridgeCore>,
    refresh: bool,
) -> Result<wire::GithubSidebarPrsResult, BridgeError> {
    let chats = crate::session_prs::sidebar_pull_requests(core, refresh)?
        .into_iter()
        .map(|(session_id, views)| {
            let pull_requests = views.into_iter().map(github_wire).collect::<Result<Vec<_>, _>>()?;
            Ok(wire::ChatPullRequests { session_id, pull_requests })
        })
        .collect::<Result<Vec<_>, BridgeError>>()?;
    Ok(wire::GithubSidebarPrsResult { chats })
}

/// Attach a chat to a pull request the user named explicitly. Verification is
/// server-side and repository-scoped; the client cannot bind an arbitrary PR.
pub fn github_attach_pr(
    core: &Arc<BridgeCore>,
    session_id: &str,
    reference: &str,
) -> Result<wire::GithubAttachPrResult, BridgeError> {
    let reference = crate::session_prs::parse_attach_reference(reference)?;
    let view = crate::session_prs::attach(core, session_id, &reference, crate::session_prs::ATTRIBUTION_MANUAL)?;
    Ok(wire::GithubAttachPrResult {
        attached: true,
        message: format!("Attached PR #{}.", view.number),
        pull_request: Some(github_wire(view)?),
    })
}

pub fn github_issues(core: &Arc<BridgeCore>, workspace_id: &str) -> Result<wire::GithubIssuesResult, BridgeError> {
    let path = locked_workspace_path(core, workspace_id)?;
    let issues = github_wire(core.github_surface.list_issues(Path::new(&path)).map_err(github_error)?)?;
    Ok(wire::GithubIssuesResult { issues })
}

pub fn github_issue(core: &Arc<BridgeCore>, workspace_id: &str, number: u64) -> Result<wire::GithubIssueResult, BridgeError> {
    let path = locked_workspace_path(core, workspace_id)?;
    let issue = github_wire(core.github_surface.issue_detail(Path::new(&path), number).map_err(github_error)?)?;
    Ok(wire::GithubIssueResult { issue })
}

pub fn github_repository(core: &Arc<BridgeCore>, workspace_id: &str) -> Result<wire::GithubRepositoryResult, BridgeError> {
    let path = locked_workspace_path(core, workspace_id)?;
    github_wire(core.github_surface.repository_overview(Path::new(&path)).map_err(github_error)?)
}

pub fn github_merge_config(core: &Arc<BridgeCore>, workspace_id: &str) -> Result<wire::GithubMergeConfigResult, BridgeError> {
    let path = locked_workspace_path(core, workspace_id)?;
    let config = core.github_surface.merge_config(Path::new(&path)).map_err(github_error)?;
    github_wire(config)
}

/// One image or video from a GitHub body, for media the webview cannot load on
/// its own (a private attachment, or a video served without a media type).
pub fn github_media(core: &Arc<BridgeCore>, workspace_id: &str, url: &str) -> Result<wire::GithubMediaResult, BridgeError> {
    use base64::Engine as _;
    let path = locked_workspace_path(core, workspace_id)?;
    let media = core.github_surface.media(Path::new(&path), url).map_err(github_error)?;
    Ok(wire::GithubMediaResult {
        mime_type: media.mime_type,
        data: base64::engine::general_purpose::STANDARD.encode(media.bytes),
    })
}

/// Record one mutating GitHub action and issue a short-lived, single-use
/// approval for it. Resolves the workspace's repository (read-only) so the
/// approval and the confirmation statement name the exact target; nothing is
/// written to GitHub here.
pub fn github_prepare_act(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    action: wire::GithubAction,
) -> Result<wire::GithubPrepareActResult, BridgeError> {
    let action: crate::github_surface::GithubAction = github_wire(action)?;
    let path = locked_workspace_path(core, workspace_id)?;
    let repository = core
        .github_surface
        .approval_repository(Path::new(&path))
        .map_err(github_error)?;
    let statement = crate::github_policy::describe(&action, &repository.selector());
    let (approval_id, expires_at) =
        crate::github_policy::issue(&core.github_approvals, workspace_id, repository, action);
    Ok(wire::GithubPrepareActResult {
        approval_id,
        expires_at: chrono::DateTime::from_timestamp(expires_at, 0)
            .unwrap_or_default()
            .to_rfc3339(),
        statement,
    })
}

/// Run one action prepared by [`github_prepare_act`]. The approval is spent
/// *before* the workspace is resolved: a missing, used, expired or foreign
/// approval returns without spawning any subprocess. The action that runs is
/// the stored one, and only if the workspace still points at the approved
/// repository.
pub fn github_act(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    approval_id: &str,
) -> Result<wire::GithubActResult, BridgeError> {
    let approval = match crate::github_policy::consume(&core.github_approvals, approval_id, workspace_id) {
        Ok(approval) => approval,
        Err(refusal) => {
            return Ok(wire::GithubActResult {
                executed: false,
                message: format!("Declined: {}", refusal.reason()),
            })
        }
    };
    let action = approval.action;
    let path = locked_workspace_path(core, workspace_id)?;
    let workspace = Path::new(&path);
    let is_rerun = matches!(action, crate::github_surface::GithubAction::Rerun { .. });
    let outcome = core.github_surface.act_approved(workspace, &action, &approval.repository);
    // A re-run makes the checks queue again; re-list so the slice-3 poller picks
    // the PR back up and the rollup returns to "running" without a manual nudge.
    // This also runs after a partial rerun failure: one run may already be
    // queued even if a later `gh run rerun` is refused.
    if is_rerun {
        if let Ok(summaries) = core.github_surface.list_prs_for_polling(workspace) {
            core.github_poller.watch(workspace_id, workspace.to_path_buf(), &summaries);
        }
    }
    let message = outcome.map_err(github_error)?;
    Ok(wire::GithubActResult { executed: true, message })
}

/// Review a pull request from the GitHub pane's older entry point. A local
/// harness queues a review job (`reviews::start`), exactly as
/// `reviews/start_review` does; `session_id` is ignored, since a review has
/// no parent chat. The answer says where to follow it.
///
/// `bugbot` (and `cursor-bugbot`) is not a local job: it posts `cursor review`
/// on the pull request so Cursor Bugbot runs the review on GitHub.
pub fn github_review(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    number: u64,
    harness: &str,
    _session_id: Option<String>,
) -> Result<wire::GithubReviewResult, BridgeError> {
    if is_cursor_bugbot(harness) {
        return request_cursor_bugbot_review(core, workspace_id, number);
    }
    let job = crate::reviews::start(
        core,
        &wire::StartReviewParams {
            workspace_id: workspace_id.to_owned(),
            number,
            harnesses: Some(vec![harness.to_owned()]),
            trigger: None,
            fresh: None,
        },
    )?;
    let with = job.harnesses.join(" and ");
    let message = match job.status {
        wire::ReviewJobStatus::Drafted => {
            format!("A review of PR #{number} by {with} is already drafted. Triage it in the pull request's Reviews section.")
        }
        wire::ReviewJobStatus::Posting => format!("A review of PR #{number} by {with} is being posted."),
        wire::ReviewJobStatus::Preparing | wire::ReviewJobStatus::Reviewing => {
            format!("PR #{number} is already being reviewed by {with}. Follow it in the pull request's Reviews section.")
        }
        _ => format!("Review of PR #{number} queued with {with}. Follow it in the pull request's Reviews section."),
    };
    Ok(wire::GithubReviewResult {
        status: job.status.as_str().into(),
        session_id: None,
        job_id: Some(job.id),
        message,
    })
}

// ── reviews ──────────────────────────────────────────────────────────────────
// Pull-request reviews as stored background jobs on Bridge's own runner. See
// `reviews`. `github_review` above queues one of these for a local harness.

pub fn start_review(core: &Arc<BridgeCore>, params: &wire::StartReviewParams) -> Result<wire::ReviewJobResult, BridgeError> {
    Ok(wire::ReviewJobResult { job: crate::reviews::start(core, params)? })
}

pub fn list_reviews(core: &Arc<BridgeCore>, params: &wire::ListReviewsParams) -> Result<wire::ReviewJobList, BridgeError> {
    crate::reviews::list(core, params)
}

pub fn review_activity(core: &Arc<BridgeCore>, params: &wire::ReviewActivityParams) -> Result<wire::ReviewActivityList, BridgeError> {
    let db = crate::reviews::lock_db(core);
    crate::reviews::store::require_job(&db, &params.job_id)?;
    Ok(wire::ReviewActivityList { entries: crate::reviews::store::activity(&db, &params.job_id)? })
}

pub fn review_overview(core: &Arc<BridgeCore>, params: &wire::ReviewOverviewParams) -> Result<wire::ReviewOverview, BridgeError> {
    crate::reviews::overview::overview(core, params)
}

pub fn get_review(core: &Arc<BridgeCore>, params: &wire::GetReviewParams) -> Result<wire::ReviewJobDetail, BridgeError> {
    crate::reviews::get(core, &params.job_id)
}

pub fn cancel_review(core: &Arc<BridgeCore>, params: &wire::CancelReviewParams) -> Result<wire::ReviewJobResult, BridgeError> {
    Ok(wire::ReviewJobResult { job: crate::reviews::cancel(core, &params.job_id)? })
}

pub fn retry_review(core: &Arc<BridgeCore>, params: &wire::RetryReviewParams) -> Result<wire::ReviewJobResult, BridgeError> {
    Ok(wire::ReviewJobResult { job: crate::reviews::retry(core, &params.job_id)? })
}

pub fn decide_review(core: &Arc<BridgeCore>, params: &wire::DecideReviewParams) -> Result<wire::ReviewFindingList, BridgeError> {
    crate::reviews::decide(core, params)
}

pub fn post_review(core: &Arc<BridgeCore>, params: &wire::PostReviewParams) -> Result<wire::ReviewJobResult, BridgeError> {
    Ok(wire::ReviewJobResult { job: crate::reviews::post(core, &params.job_id)? })
}

pub fn get_review_job_settings(core: &Arc<BridgeCore>) -> Result<wire::ReviewJobSettings, BridgeError> {
    crate::reviews::job_settings(core)
}

pub fn save_review_job_settings(
    core: &Arc<BridgeCore>,
    params: &wire::SaveReviewJobSettingsParams,
) -> Result<wire::ReviewJobSettings, BridgeError> {
    crate::reviews::save_job_settings(core, &params.settings)
}

// ── bench ────────────────────────────────────────────────────────────────────
// The person's own chats replayed against a model and graded. See `bench`.

pub fn bench_candidates(core: &Arc<BridgeCore>, params: &wire::BenchCandidatesParams) -> Result<wire::BenchCandidates, BridgeError> {
    crate::bench::runner::candidates(core, params)
}

pub fn bench_estimate(core: &Arc<BridgeCore>, params: &wire::BenchEstimateParams) -> Result<wire::BenchEstimate, BridgeError> {
    crate::bench::runner::estimate(core, params)
}

pub fn start_bench(core: &Arc<BridgeCore>, params: &wire::StartBenchParams) -> Result<wire::BenchRunResult, BridgeError> {
    if !core.with_read(|db| crate::apps::registry::is_enabled(db, "bench"))? {
        return Err(BridgeError::Invalid("Bench is in beta. Turn it on in the Store first.".into()));
    }
    Ok(wire::BenchRunResult { run: crate::bench::runner::start(core, params)? })
}

pub fn cancel_bench(core: &Arc<BridgeCore>, params: &wire::CancelBenchParams) -> Result<wire::BenchRunResult, BridgeError> {
    Ok(wire::BenchRunResult { run: crate::bench::runner::cancel(core, &params.run_id)? })
}

pub fn bench_run(core: &Arc<BridgeCore>, params: &wire::BenchRunParams) -> Result<wire::BenchRunDetail, BridgeError> {
    crate::bench::runner::run(core, &params.run_id)
}

pub fn bench_result(core: &Arc<BridgeCore>, params: &wire::BenchResultParams) -> Result<wire::BenchResultDetail, BridgeError> {
    crate::bench::runner::result(core, params)
}

pub fn list_bench_runs(core: &Arc<BridgeCore>, params: &wire::ListBenchRunsParams) -> Result<wire::BenchRunList, BridgeError> {
    crate::bench::runner::runs(core, params)
}

// ── devices ──────────────────────────────────────────────────────────────────

pub fn list_devices(core: &BridgeCore) -> Result<wire::DeviceList, BridgeError> {
    match core.devices.list() {
        Ok(devices) => Ok(wire::DeviceList { devices: devices.into_iter().map(Into::into).collect(), sdk_missing: None }),
        Err(error) if error.code == crate::devices::DeviceErrorCode::SdkMissing => Ok(wire::DeviceList { devices: Vec::new(), sdk_missing: Some(error.message) }),
        Err(error) => Err(error.into()),
    }
}

pub fn open_device(core: &BridgeCore, params: &wire::OpenDeviceParams) -> Result<wire::DeviceStream, BridgeError> {
    let open = core.devices.open(&params.device)?;
    Ok(wire::DeviceStream { device: open.serial, stream_url: open.stream_url })
}

pub fn shut_down_device(core: &BridgeCore, params: &wire::ShutDownDeviceParams) -> Result<wire::DeviceShutDown, BridgeError> {
    core.devices.shut_down(&params.device)?;
    Ok(wire::DeviceShutDown { device: params.device.clone() })
}

fn is_cursor_bugbot(harness: &str) -> bool {
    matches!(
        harness.trim().to_ascii_lowercase().as_str(),
        "bugbot" | "cursor-bugbot" | "cursor_bugbot"
    )
}

fn request_cursor_bugbot_review(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    number: u64,
) -> Result<wire::GithubReviewResult, BridgeError> {
    let path = locked_workspace_path(core, workspace_id)?;
    core.github_surface
        .comment_on_pull_request(Path::new(&path), number, "cursor review")
        .map_err(github_error)?;
    Ok(wire::GithubReviewResult {
        status: "launched".into(),
        session_id: None,
        job_id: None,
        message: format!(
            "Asked Cursor Bugbot to review PR #{number}. It will comment on the pull request."
        ),
    })
}

/// Check a PR's head branch out into a task worktree of its own — a new
/// workspace node beside the source workspace, never a mutation of it. The
/// resolved PR data (head branch, title) comes from the surface, not the
/// client, so a stale panel cannot check out the wrong branch.
/// Connect a workspace to a GitHub repository.
///
/// The URL is validated against the same rule the clone flow uses before any
/// git command sees it, so an operator cannot smuggle a git option through the
/// remote argument.
pub fn github_connect(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    remote_url: &str,
) -> Result<wire::GithubConnectResult, BridgeError> {
    let remote_url = crate::project_onboarding::validate_github_url(remote_url)?.to_owned();
    let path = locked_workspace_path(core, workspace_id)?;
    let connected = core
        .github_surface
        .connect_repository(Path::new(&path), &remote_url)
        .map_err(github_error)?;
    let history = bring_down_history(core, workspace_id, Path::new(&path))?;
    core.link_new_repository(workspace_id)?;
    Ok(wire::GithubConnectResult {
        repository: github_wire(connected.repository)?,
        initialized: connected.initialized,
        replaced_remote: connected.replaced_remote,
        history,
    })
}

/// The most file names a refusal carries; the total says how many there were.
const BLOCKED_PATHS_SHOWN: usize = 20;

/// Put a just-connected repository's files into a folder that has no commits
/// of its own, so the two share history and the first push is not refused.
/// `None` when the folder already has commits: that history is the person's to
/// combine. The connection stands whatever happens here, so a remote that
/// cannot be read is an outcome, not an error.
fn bring_down_history(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    folder: &Path,
) -> Result<Option<wire::GithubConnectHistory>, BridgeError> {
    use wire::GithubConnectHistoryOutcome as Outcome;
    const REMOTE: &str = "origin";
    if git::has_commits(folder) {
        return Ok(None);
    }
    let answer = |outcome| wire::GithubConnectHistory { outcome, branch: None, blocked_paths: Vec::new(), blocked_total: 0, message: None };
    let branch = match git::fetch_default_branch(folder, REMOTE)? {
        Ok(Some(branch)) => branch,
        Ok(None) => return Ok(Some(answer(Outcome::Empty))),
        Err(message) => return Ok(Some(wire::GithubConnectHistory { message: Some(message), ..answer(Outcome::Failed) })),
    };
    // The download ran unlocked; only writing the files excludes a checkout or
    // a chat starting here. A commit made meanwhile keeps its history.
    let checked_out = with_workspace_lock(core, workspace_id, || {
        if git::has_commits(folder) {
            return Ok(None);
        }
        git::check_out_beside_local_files(folder, REMOTE, &branch).map(Some)
    })?;
    let history = match checked_out {
        None => return Ok(None),
        Some(Ok(())) => {
            crate::repo_stamp::invalidate_containing(folder);
            answer(Outcome::CheckedOut)
        }
        Some(Err(git::RemoteFilesRefusal::WouldReplace(mut paths))) => {
            let blocked_total = u32::try_from(paths.len()).unwrap_or(u32::MAX);
            paths.truncate(BLOCKED_PATHS_SHOWN);
            wire::GithubConnectHistory { blocked_paths: paths, blocked_total, ..answer(Outcome::Blocked) }
        }
        Some(Err(git::RemoteFilesRefusal::Failed(message))) => wire::GithubConnectHistory { message: Some(message), ..answer(Outcome::Failed) },
    };
    Ok(Some(wire::GithubConnectHistory { branch: Some(branch), ..history }))
}

pub fn github_checkout(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    number: u64,
) -> Result<wire::GithubCheckoutResult, BridgeError> {
    let path = locked_workspace_path(core, workspace_id)?;
    let workspace = Path::new(&path);
    let detail = core
        .github_surface
        .pr_detail(workspace, number)
        .map_err(github_error)?;
    let head_branch = detail.summary.head_branch.clone();
    let title = detail.summary.title.clone();
    let remote = crate::github_surface::resolve_remote_name(workspace);
    let project_id: Option<String> = core.db.lock().unwrap().query_row(
        "SELECT project_id FROM workspaces WHERE id=?1",
        params![workspace_id],
        |row| row.get(0),
    )?;
    let checkout = crate::worktree_coordinator::WorktreeCoordinator::checkout_pull_request(
        &core.db,
        &core.worktrees,
        workspace,
        &remote,
        number,
        &head_branch,
        &title,
        project_id.as_deref(),
    )?;
    if !checkout.reused {
        // A new node in the workspace tree; every client refetches state.
        core.events.publish(CoreEvent::StateChanged);
    }
    Ok(wire::GithubCheckoutResult {
        workspace_id: checkout.workspace_id,
        path: checkout.path.to_string_lossy().into_owned(),
        branch: checkout.branch,
        reused: checkout.reused,
    })
}

// --- verified catalog --------------------------------------------------------

/// The Bridge Verified catalog in force, and how it came to be trusted.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedCatalog<'core> {
    pub generation: u64,
    pub provenance: &'core verified_catalog::Provenance,
    pub entries: &'core [verified_catalog::VerifiedEntry],
    /// What the catalog contributed to backend resolution, and which entries
    /// this build could not serve.
    pub registration: &'core agent_integration::CatalogRegistration,
    /// The refusal code if a cached snapshot lost to the bundled bootstrap at
    /// boot. `None` when the cache was used or there was none.
    pub cache_rejected: Option<&'core str>,
}

/// Read the catalog this build is serving.
///
/// Deliberately **not** a protocol method. #164 lands the catalog itself, and
/// putting it on the wire belongs with the marketplace screen that consumes it —
/// a DTO shaped now, with no reader, would be a contract written against a
/// caller nobody has seen. Its absence from the registry is a decision, and this
/// function is where that decision stops costing anything: the day the screen
/// exists, its method body is one line.
pub fn verified_catalog(core: &Arc<BridgeCore>) -> VerifiedCatalog<'_> {
    VerifiedCatalog {
        generation: core.catalog.generation(),
        provenance: core.catalog.provenance(),
        entries: core.catalog.entries(),
        registration: &core.catalog_registration,
        cache_rejected: core.catalog_cache_rejected.as_deref(),
    }
}

/// What the current conformance suite checks, and which revision it is.
///
/// The desktop never runs the suite — #168's pipeline runs where a candidate
/// can be installed in a clean environment and where vendor credentials live.
/// What the desktop can usefully answer is *what a verdict means*: a UI showing
/// "Bridge Verified" should be able to say what was checked to earn it, without
/// the marketplace screen restating a list that would then drift from the one
/// the suite actually runs.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerificationSuite {
    pub suite_version: u32,
    pub checks: Vec<&'static str>,
    /// How many times the required set must agree with itself before a verdict
    /// is trusted.
    pub determinism_runs: usize,
}

pub fn verification_suite() -> VerificationSuite {
    VerificationSuite {
        suite_version: verification_pipeline::SUITE_VERSION,
        checks: verification_pipeline::CheckId::ALL
            .iter()
            .map(|check| check.as_str())
            .collect(),
        determinism_runs: verification_pipeline::DETERMINISM_RUNS,
    }
}

// --- projects / workspaces ---------------------------------------------------

pub fn add_project(core: &Arc<BridgeCore>, path: &str) -> Result<BridgeState, BridgeError> {
    core.add_project(path)
}

pub fn create_workspace(core: &Arc<BridgeCore>, title: &str) -> Result<BridgeState, BridgeError> {
    core.create_workspace(title)
}

pub fn connect_workspace_folder(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    path: &str,
) -> Result<BridgeState, BridgeError> {
    let exists: bool = core.db.lock().unwrap().query_row(
        "SELECT EXISTS(SELECT 1 FROM workspaces WHERE id=?1)",
        params![workspace_id],
        |row| row.get(0),
    )?;
    if !exists {
        return Err(BridgeError::Invalid("workspace does not exist".into()));
    }
    let operation = core.workspace_operation(workspace_id);
    let _operation = crate::runtime::lock_operation(&operation);
    let still_exists: bool = core.db.lock().unwrap().query_row(
        "SELECT EXISTS(SELECT 1 FROM workspaces WHERE id=?1)",
        params![workspace_id],
        |row| row.get(0),
    )?;
    if !still_exists {
        return Err(BridgeError::Invalid("workspace does not exist".into()));
    }
    core.connect_workspace_folder(workspace_id, path)
}

pub fn clone_workspace_repo(core: &Arc<BridgeCore>, url: &str, destination: Option<&str>) -> Result<BridgeState, BridgeError> {
    core.clone_workspace_repo(url, destination)
}

pub fn search_github_repos(query: &str) -> Result<bridge_protocol::messages::SearchGithubReposResult, BridgeError> {
    Ok(bridge_protocol::messages::SearchGithubReposResult { repositories: crate::project_onboarding::search_github_repos(query)? })
}

pub fn locate_workspace_folders(query: &str, search_roots: &[String]) -> Result<bridge_protocol::messages::LocateWorkspaceFoldersResult, BridgeError> {
    Ok(bridge_protocol::messages::LocateWorkspaceFoldersResult { candidates: crate::project_onboarding::locate_folders(query, search_roots)? })
}

/// List the current chat's workspace files for the composer's `@file`
/// autocomplete. Returns an empty list for chats with no connected folder.
pub fn list_workspace_files(
    core: &Arc<BridgeCore>,
    session_id: &str,
) -> Result<Vec<String>, BridgeError> {
    match core.session_workspace_root(session_id) {
        Some(root) => workspace_files::list_files(&root),
        None => Ok(Vec::new()),
    }
}

/// List a workspace's files for the editor's tree and file palette. Same
/// `git ls-files` view as the composer's `@file` autocomplete, so the two
/// surfaces never disagree about what "the project" is.
pub fn list_workspace_tree(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
) -> Result<Vec<String>, BridgeError> {
    let path = core.workspace_path(workspace_id)?;
    workspace_files::list_files(Path::new(&path))
}

/// Read one workspace file for the editor. Resolves the path under the lock,
/// then reads outside it, same as [`workspace_changes`].
pub fn read_workspace_file(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    path: &str,
) -> Result<workspace_files::FileContents, BridgeError> {
    let root = core.workspace_path(workspace_id)?;
    workspace_files::read_file(Path::new(&root), path)
}

/// A file the person picked, as an image attachment if it is an image.
pub fn read_image_file(path: &str) -> Result<wire::ReadImageFileResult, BridgeError> {
    let image = workspace_files::read_image(Path::new(path))?
        .map(|(media_type, base64_data)| wire::TurnImage { media_type, base64_data });
    Ok(wire::ReadImageFileResult { image })
}

fn with_workspace_lock<T>(
    core: &BridgeCore,
    workspace_id: &str,
    body: impl FnOnce() -> T,
) -> T {
    let operation = core.workspace_operation(workspace_id);
    let _operation = crate::runtime::lock_operation(&operation);
    body()
}

fn with_optional_workspace_lock<T>(
    core: &BridgeCore,
    workspace_id: Option<&str>,
    body: impl FnOnce() -> T,
) -> T {
    let operation = workspace_id.map(|workspace_id| core.workspace_operation(workspace_id));
    let _operation = operation.as_ref().map(|operation| crate::runtime::lock_operation(operation));
    body()
}

/// Snapshot the workspace path under the operation lock, then drop it so a
/// slow read-only git command cannot stall checkout, writes, or chat start.
fn locked_workspace_path(core: &BridgeCore, workspace_id: &str) -> Result<String, BridgeError> {
    with_workspace_lock(core, workspace_id, || core.workspace_path(workspace_id))
}

/// Whether a session exists and is rooted in the given workspace — the guard for
/// reusing a caller-supplied parent session before attaching a worker to it.
fn session_belongs_to_workspace(
    core: &BridgeCore,
    session_id: &str,
    workspace_id: &str,
) -> Result<bool, BridgeError> {
    let owner: Option<String> = core
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT workspace_id FROM sessions WHERE id=?1",
            params![session_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(owner.as_deref() == Some(workspace_id))
}

/// Checkout must not move HEAD under a running agent, an open terminal, or a
/// live chat that already has a user turn. An empty idle session (the new-chat
/// strip before the first message) is allowed so the branch picker works.
fn workspace_blocks_checkout(
    db: &Connection,
    workspace_id: &str,
) -> Result<bool, BridgeError> {
    let running: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE workspace_id=?1 AND ended_at IS NULL AND status IN ('starting','working','waiting','ready','warm','resuming','restored','checkpointing'))",
        params![workspace_id],
        |row| row.get(0),
    )?;
    if running {
        return Ok(true);
    }
    let history: bool = db.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM sessions s
            JOIN session_entries e ON e.session_id = s.id
            WHERE s.workspace_id=?1 AND s.ended_at IS NULL AND e.kind='user.message'
        )",
        params![workspace_id],
        |row| row.get(0),
    )?;
    Ok(history)
}

/// Write one workspace file, refusing the write if it changed on disk since
/// the editor read it. Returns the new content hash.
pub fn write_workspace_file(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    path: &str,
    content: &str,
    base_sha256: Option<&str>,
) -> Result<workspace_files::WriteOutcome, BridgeError> {
    core.workspace_path(workspace_id)?;
    with_workspace_lock(core, workspace_id, || {
        let root = core.workspace_path(workspace_id)?;
        let written = workspace_files::write_file(Path::new(&root), path, content, base_sha256)?;
        // No tool event reports an editor save; the next message's
        // repository stamp must not reuse one taken before it.
        crate::repo_stamp::invalidate_containing(&Path::new(&root).join(path));
        Ok(written)
    })
}

pub fn refresh_workspace(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
) -> Result<BridgeState, BridgeError> {
    refresh_workspace_stats(core, workspace_id)?;
    core.state_snapshot()
}

/// Re-read one workspace's Git counts and branch, and return that workspace.
///
/// The app polls this every few seconds for the chat on screen. It used to
/// return the whole app state, rebuilt under the database lock each time
/// (59 MB on a lived-in install), which the app then swapped in wholesale.
/// The row is written only when a count or the branch moved. A plain folder
/// that has become a repository is linked first, so the answer carries its
/// project.
pub fn refresh_workspace_stats(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
) -> Result<crate::workspaces::RefreshedWorkspace, BridgeError> {
    // Resolve the path under the lock, then run Git outside it so a slow
    // status scan cannot delay checkout, message submission, or editor saves.
    core.workspace_path(workspace_id)?;
    let path = locked_workspace_path(core, workspace_id)?;
    core.link_new_repository(workspace_id)?;
    let stats = git::stats(Path::new(&path))?;
    let branch = git::current_branch(Path::new(&path));
    Ok(crate::workspaces::RefreshedWorkspace {
        workspace: core.record_workspace_git_stats(workspace_id, stats, branch.as_deref())?,
    })
}

pub fn list_workspace_branches(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
) -> Result<git::WorkspaceBranches, BridgeError> {
    core.workspace_path(workspace_id)?;
    let path = locked_workspace_path(core, workspace_id)?;
    git::list_branches(Path::new(&path))
}

pub fn checkout_workspace_branch(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    branch: &str,
) -> Result<BridgeState, BridgeError> {
    core.workspace_path(workspace_id)?;
    with_workspace_lock(core, workspace_id, || {
        let (path, mut active) = {
            let db = core.db.lock().unwrap();
            let path: String = db.query_row(
                "SELECT path FROM workspaces WHERE id=?1",
                params![workspace_id],
                |row| row.get(0),
            )?;
            let active = workspace_blocks_checkout(&db, workspace_id)?;
            (path, active)
        };
        active |= core
            .runtimes
            .lock()
            .unwrap()
            .contains_key(&format!("terminal:{workspace_id}"));

        let switched = git::checkout_branch(Path::new(&path), branch, active)?;
        let (dirty, additions, deletions) = git::stats(Path::new(&path))?;
        let current = switched.current.ok_or_else(|| {
            BridgeError::Invalid(
                "the selected branch left the workspace in detached HEAD state".into(),
            )
        })?;
        let mut db = core.db.lock().unwrap();
        let transaction = db.transaction()?;
        transaction.execute(
            "UPDATE workspaces SET branch=?2,dirty_files=?3,additions=?4,deletions=?5 WHERE id=?1",
            params![workspace_id, current, dirty, additions, deletions],
        )?;
        transaction.execute(
            "DELETE FROM work_fact_cache WHERE kind=?1 AND cache_key=?2",
            params![work::FACT_CACHE_BASE_DIVERGENCE, workspace_id],
        )?;
        transaction.commit()?;
        drop(db);
        core.events.publish(CoreEvent::StateChanged);
        core.state_snapshot()
    })
}

/// The workspace's uncommitted changeset for the importance-first review UI:
/// every path that differs from `HEAD`, tracked or not, each with a unified
/// diff and an importance badge. Resolves the path under the lock, then runs
/// Git entirely outside it, same as [`refresh_workspace`].
pub fn workspace_changes(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
) -> Result<git::WorkspaceChangeset, BridgeError> {
    core.workspace_path(workspace_id)?;
    let path = locked_workspace_path(core, workspace_id)?;
    git::workspace_changeset(Path::new(&path))
}

/// The checkout's branch, its changes by area (staged, unstaged, untracked,
/// committed on the branch), the compare with the default branch, and its
/// ignored paths: what the Files tree and the Changes pane draw. Resolves the
/// path under the lock, then runs Git outside it.
pub fn workspace_source_control(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
) -> Result<crate::source_control::WorkspaceSourceControl, BridgeError> {
    core.workspace_path(workspace_id)?;
    let path = locked_workspace_path(core, workspace_id)?;
    crate::source_control::source_control(Path::new(&path))
}

/// One file's diff in one area, for the Changes row that was opened.
pub fn workspace_file_diff(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    path: &str,
    previous_path: Option<&str>,
    area: bridge_protocol::messages::SourceControlArea,
) -> Result<crate::source_control::SourceControlFileDiff, BridgeError> {
    use crate::source_control::SourceControlArea as Area;
    use bridge_protocol::messages::SourceControlArea as Wire;
    let area = match area {
        Wire::Staged => Area::Staged,
        Wire::Unstaged => Area::Unstaged,
        Wire::Untracked => Area::Untracked,
        Wire::Committed => Area::Committed,
    };
    core.workspace_path(workspace_id)?;
    let root = locked_workspace_path(core, workspace_id)?;
    crate::source_control::file_diff(Path::new(&root), path, previous_path, area)
}

/// What one chat's own turns changed, rather than everything uncommitted in
/// its folder. Resolves the folder under the lock, then runs Git outside it.
/// See [`crate::chat_changes`].
pub fn session_changes(
    core: &Arc<BridgeCore>,
    session_id: &str,
    include_patches: bool,
) -> Result<crate::chat_changes::SessionChanges, BridgeError> {
    match core.session_workspace_root(session_id) {
        Some(root) => crate::chat_changes::session_changes(&root, session_id, include_patches),
        None => Ok(crate::chat_changes::SessionChanges::unavailable(
            crate::chat_changes::SessionChangesUnavailable::NoFolder,
        )),
    }
}

/// A turn is running in a session, by the test the input path uses
/// (`active_turn_id` or a working status), widened to the statuses of a turn
/// starting, resuming or paused mid-turn on an approval: any of them may still
/// write to the checkout.
const TURN_RUNNING: &str =
    "(s.active_turn_id IS NOT NULL OR s.status IN ('starting','working','waiting','resuming','checkpointing'))";

/// A chat's checkout for committing or pushing: its folder, which must be a
/// Git repository, and the workspace whose operation lock guards it.
fn session_checkout(core: &BridgeCore, session_id: &str) -> Option<(PathBuf, Option<String>)> {
    let root = core.session_workspace_root(session_id)?;
    if !git::is_repository(&root) {
        return None;
    }
    let workspace_id: Option<String> = core
        .db
        .lock()
        .unwrap()
        .query_row("SELECT workspace_id FROM sessions WHERE id=?1", params![session_id], |row| row.get(0))
        .optional()
        .ok()
        .flatten()
        .flatten();
    Some((root, workspace_id))
}

/// Whether the session is a worker rather than a top-level chat, by the same
/// test `dispatch_agent_shortcut` uses. A worker's worktree is committed by
/// adoption, so these methods never act on it. Reads the database only.
fn is_worker_session(core: &BridgeCore, session_id: &str) -> Result<bool, BridgeError> {
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let depth: Option<i64> = db
        .query_row("SELECT COALESCE(depth,0) FROM sessions WHERE id=?1", params![session_id], |row| row.get(0))
        .optional()?;
    Ok(depth.is_some_and(|depth| depth != 0) || store::worker_runtime(&db, session_id)?.is_some())
}

/// Whether this chat has a turn running, or any other session (a worker, a
/// second chat) is running in the checkout or in a folder inside it.
fn checkout_is_busy(core: &BridgeCore, session_id: &str, root: &Path) -> Result<bool, BridgeError> {
    let running: Vec<(String, Option<String>)> = {
        let db = core.db.lock().unwrap();
        let mut statement = db.prepare(&format!(
            "SELECT s.id, COALESCE(s.cwd, w.path) FROM sessions s LEFT JOIN workspaces w ON w.id=s.workspace_id
             WHERE s.ended_at IS NULL AND {TURN_RUNNING}"
        ))?;
        let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        rows.collect::<Result<_, _>>()?
    };
    let canonical_root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    Ok(running.into_iter().any(|(id, path)| {
        id == session_id
            || path.is_some_and(|path| {
                // `Path::starts_with` compares whole components: `/a/repo2` is not inside `/a/repo`.
                std::fs::canonicalize(&path).unwrap_or_else(|_| PathBuf::from(&path)).starts_with(&canonical_root)
            })
    }))
}

fn commit_refused(
    reason: wire::CommitRefusalReason,
    message: impl Into<String>,
    hook_output: Option<String>,
) -> wire::CommitSessionChangesResult {
    wire::CommitSessionChangesResult::Refused { reason, message: message.into(), hook_output }
}

fn push_refused(reason: wire::PushRefusalReason, message: impl Into<String>) -> wire::PreparePushSessionBranchResult {
    wire::PreparePushSessionBranchResult::Refused { reason, message: message.into() }
}

fn push_run_refused(
    reason: wire::PushRefusalReason,
    message: impl Into<String>,
    detail: Option<String>,
) -> wire::PushSessionBranchResult {
    wire::PushSessionBranchResult::Refused { reason, message: message.into(), detail, hook_output: None }
}

const NO_CHECKOUT: &str = "This chat has no Git checkout to commit or push from.";
const TURN_ACTIVE: &str = "A turn is still running in this checkout. Wait for it to finish, or stop it, then try again.";
const WORKER_CHECKOUT: &str = "This is a worker's checkout. Bridge commits it when its result is adopted.";

fn push_reason(refusal: &git::PushRefusal) -> wire::PushRefusalReason {
    use git::PushRefusal as Refusal;
    use wire::PushRefusalReason as Reason;
    match refusal {
        Refusal::DetachedHead => Reason::DetachedHead,
        Refusal::NoRemote => Reason::NoRemote,
        Refusal::AmbiguousRemote(_) => Reason::AmbiguousRemote,
        Refusal::MultiplePushUrls { .. } => Reason::MultiplePushUrls,
        Refusal::MirrorRemote { .. } => Reason::MirrorRemote,
        Refusal::DefaultBranch { .. } => Reason::DefaultBranch,
        Refusal::DefaultBranchUnknown { .. } => Reason::DefaultBranchUnknown,
        Refusal::BranchChanged { .. } => Reason::BranchChanged,
        Refusal::HeadMoved { .. } => Reason::HeadMoved,
        Refusal::RemoteChanged { .. } => Reason::RemoteChanged,
        Refusal::NonFastForward(_) => Reason::NonFastForward,
        Refusal::AuthFailed(_) => Reason::AuthFailed,
        Refusal::TimedOut | Refusal::RemoteQueryTimedOut => Reason::TimedOut,
        Refusal::RemoteUnreachable(_) => Reason::RemoteUnreachable,
        Refusal::RemoteRejected(_) => Reason::RemoteRejected,
        Refusal::HookFailed(_) => Reason::HookFailed,
    }
}

fn commit_refusal(refusal: git::CommitRefusal) -> wire::CommitSessionChangesResult {
    use git::CommitRefusal as Refusal;
    use wire::CommitRefusalReason as Reason;
    let reason = match &refusal {
        Refusal::EmptyMessage => Reason::EmptyMessage,
        Refusal::DetachedHead => Reason::DetachedHead,
        Refusal::PathOutsideCheckout(_) => Reason::PathOutsideCheckout,
        Refusal::IdentityMissing => Reason::IdentityMissing,
        Refusal::NothingToCommit => Reason::NothingToCommit,
        Refusal::RepositoryBusy => Reason::RepositoryBusy,
        Refusal::SigningFailed => Reason::SigningFailed,
        Refusal::HookFailed(_) => Reason::HookFailed,
        Refusal::TimedOut => Reason::TimedOut,
    };
    let hook_output = match &refusal {
        Refusal::HookFailed(output) => Some(output.clone()),
        _ => None,
    };
    commit_refused(reason, refusal.message(), hook_output)
}

/// Commit what is in a chat's checkout: everything, or exactly `paths`. A
/// person-initiated host method; agents are never offered it as a tool.
/// Needs no approval: the commit is local and the person can undo it.
///
/// The workspace lock covers the busy check and staging only. `git commit`
/// runs the person's hooks, which may take minutes, so it runs unlocked; a
/// message sent meanwhile starts its turn.
pub fn commit_session_changes(
    core: &Arc<BridgeCore>,
    session_id: &str,
    message: &str,
    paths: Option<&[String]>,
) -> Result<wire::CommitSessionChangesResult, BridgeError> {
    use wire::CommitRefusalReason as Reason;
    if is_worker_session(core, session_id)? {
        return Ok(commit_refused(Reason::WorkerCheckout, WORKER_CHECKOUT, None));
    }
    let Some((root, workspace_id)) = session_checkout(core, session_id) else {
        return Ok(commit_refused(Reason::NoCheckout, NO_CHECKOUT, None));
    };
    let staged = with_optional_workspace_lock(core, workspace_id.as_deref(), || {
        if checkout_is_busy(core, session_id, &root)? {
            return Ok(Err(commit_refused(Reason::TurnActive, TURN_ACTIVE, None)));
        }
        Ok::<_, BridgeError>(git::stage_checkout(&root, message, paths)?.map_err(commit_refusal))
    })?;
    let staged = match staged {
        Ok(staged) => staged,
        Err(refused) => return Ok(refused),
    };
    let committed = git::commit_staged(&root, &staged, message);
    crate::repo_stamp::invalidate_containing(&root);
    let outcome = match committed? {
        Ok(outcome) => outcome,
        Err(refusal) => return Ok(commit_refusal(refusal)),
    };
    Ok(wire::CommitSessionChangesResult::Committed {
        sha: outcome.sha,
        branch: outcome.branch,
        files_changed: outcome.files_changed,
        insertions: outcome.insertions,
        deletions: outcome.deletions,
    })
}

/// Decide what pushing the chat's branch would send and issue a single-use,
/// two-minute approval for exactly that. Read-only: nothing is fetched or pushed.
pub fn prepare_push_session_branch(
    core: &Arc<BridgeCore>,
    session_id: &str,
) -> Result<wire::PreparePushSessionBranchResult, BridgeError> {
    use wire::PushRefusalReason as Reason;
    if is_worker_session(core, session_id)? {
        return Ok(push_refused(Reason::WorkerCheckout, WORKER_CHECKOUT));
    }
    let Some((root, _)) = session_checkout(core, session_id) else {
        return Ok(push_refused(Reason::NoCheckout, NO_CHECKOUT));
    };
    if checkout_is_busy(core, session_id, &root)? {
        return Ok(push_refused(Reason::TurnActive, TURN_ACTIVE));
    }
    let plan = match git::plan_push(&root)? {
        Ok(plan) => plan,
        Err(refusal) => return Ok(push_refused(push_reason(&refusal), refusal.message())),
    };
    let statement = git::describe_push(&plan);
    let target = plan.target;
    let (remote, branch, head_sha) = (target.remote.clone(), target.branch.clone(), target.head_sha.clone());
    let (approval_id, expires_at) = core.push_approvals.issue(session_id, target);
    Ok(wire::PreparePushSessionBranchResult::Prepared {
        approval_id,
        expires_at: chrono::DateTime::from_timestamp(expires_at, 0).unwrap_or_default().to_rfc3339(),
        statement,
        remote,
        branch,
        head_sha,
    })
}

/// Run a push prepared by [`prepare_push_session_branch`]. The approval is
/// spent before the checkout is looked at, so a missing, used, expired or
/// foreign id never starts git. The push runs only if the branch, its head and
/// the remote's address are still what the person approved.
pub fn push_session_branch(
    core: &Arc<BridgeCore>,
    session_id: &str,
    approval_id: &str,
) -> Result<wire::PushSessionBranchResult, BridgeError> {
    use crate::approvals::ApprovalRefusal;
    use wire::PushRefusalReason as Reason;
    // Checked before the approval is spent and before any git: a worker never
    // pushes from here, whatever id it holds.
    if is_worker_session(core, session_id)? {
        return Ok(push_run_refused(Reason::WorkerCheckout, WORKER_CHECKOUT, None));
    }
    let target = match core.push_approvals.consume(approval_id, session_id) {
        Ok(target) => target,
        Err(ApprovalRefusal::Unknown) => {
            return Ok(push_run_refused(Reason::ApprovalUnknown, "That push approval is unknown or was already used. Prepare the push again.", None))
        }
        Err(ApprovalRefusal::Expired) => {
            return Ok(push_run_refused(Reason::ApprovalExpired, "That push approval expired. Prepare the push again.", None))
        }
        Err(ApprovalRefusal::WrongSubject) => {
            return Ok(push_run_refused(Reason::ApprovalWrongSession, "That push approval belongs to another chat.", None))
        }
    };
    let Some((root, _)) = session_checkout(core, session_id) else {
        return Ok(push_run_refused(Reason::NoCheckout, NO_CHECKOUT, None));
    };
    if checkout_is_busy(core, session_id, &root)? {
        return Ok(push_run_refused(Reason::TurnActive, TURN_ACTIVE, None));
    }
    match git::push_target(&root, &target)? {
        Ok(outcome) => Ok(wire::PushSessionBranchResult::Pushed {
            remote: target.remote,
            branch: target.branch,
            head_sha: target.head_sha,
            up_to_date: outcome.up_to_date,
            set_upstream: outcome.set_upstream,
        }),
        Err(refusal) => Ok(wire::PushSessionBranchResult::Refused {
            reason: push_reason(&refusal),
            message: refusal.message(),
            detail: refusal.detail().map(str::to_owned),
            hook_output: refusal.hook_output().map(str::to_owned),
        }),
    }
}

// --- opening a pull request for a chat's branch ------------------------------

/// The longest pull request title, in characters.
const PULL_REQUEST_TITLE_LIMIT: usize = 256;
/// The largest pull request body, in bytes.
const PULL_REQUEST_BODY_LIMIT: usize = 65_536;
/// How much of `gh`'s own words a refusal carries.
const GH_DETAIL_LIMIT: usize = 1024;

/// A refusal to prepare or open a pull request, before it takes the shape of
/// either method's answer.
struct OpenRefusal {
    reason: wire::OpenPullRequestRefusalReason,
    message: String,
    detail: Option<String>,
    availability: Option<wire::GithubAvailability>,
}

impl OpenRefusal {
    fn new(reason: wire::OpenPullRequestRefusalReason, message: impl Into<String>) -> Self {
        Self { reason, message: message.into(), detail: None, availability: None }
    }

    fn with_detail(mut self, detail: impl Into<String>) -> Self {
        let detail = git::bounded_detail(&detail.into(), GH_DETAIL_LIMIT);
        self.detail = (!detail.trim().is_empty()).then_some(detail);
        self
    }

    fn prepare(self) -> wire::GithubPrepareOpenPullRequestResult {
        wire::GithubPrepareOpenPullRequestResult::Refused {
            reason: self.reason,
            message: self.message,
            detail: self.detail,
            availability: self.availability,
        }
    }

    fn open(self) -> wire::GithubOpenPullRequestResult {
        wire::GithubOpenPullRequestResult::Refused {
            reason: self.reason,
            message: self.message,
            detail: self.detail,
            availability: self.availability,
        }
    }
}

/// Unwrap a step of the open-pull-request checks, or answer its refusal.
macro_rules! open_step {
    ($step:expr, $shape:ident) => {
        match $step {
            Ok(value) => value,
            Err(refusal) => return Ok(OpenRefusal::$shape(refusal)),
        }
    };
}

fn same_repository(left: &crate::github_surface::GithubRepository, right: &crate::github_surface::GithubRepository) -> bool {
    left.host.eq_ignore_ascii_case(&right.host)
        && left.owner.eq_ignore_ascii_case(&right.owner)
        && left.name.trim_end_matches(".git").eq_ignore_ascii_case(right.name.trim_end_matches(".git"))
}

/// The chat's checkout, its workspace, and the branch and commit it is on.
struct ChatHead {
    root: PathBuf,
    workspace_id: String,
    /// `None`: detached HEAD.
    branch: Option<(String, String)>,
}

fn chat_head(core: &BridgeCore, session_id: &str) -> Result<Result<ChatHead, OpenRefusal>, BridgeError> {
    use wire::OpenPullRequestRefusalReason as Reason;
    let Some((root, Some(workspace_id))) = session_checkout(core, session_id) else {
        return Ok(Err(OpenRefusal::new(Reason::NoCheckout, "This chat has no Git checkout in a workspace to open a pull request from.")));
    };
    let branch = git::branch_and_head(&root)?;
    Ok(Ok(ChatHead { root, workspace_id, branch }))
}

/// `gh` is installed and signed in, or the refusal saying why not.
fn github_ready(core: &BridgeCore) -> Result<Result<(), OpenRefusal>, BridgeError> {
    use crate::github_surface::{GithubAvailability, GithubSurfaceError};
    use wire::OpenPullRequestRefusalReason as Reason;
    let status = core.github_surface.availability();
    if status == GithubAvailability::Available {
        return Ok(Ok(()));
    }
    let message = GithubSurfaceError::Unavailable { status: status.clone() }.user_message();
    let mut refusal = OpenRefusal::new(Reason::GithubUnavailable, message);
    refusal.availability = Some(github_wire(status)?);
    Ok(Err(refusal))
}

fn remote_refusal(refusal: git::PushRefusal) -> OpenRefusal {
    use git::PushRefusal as Refusal;
    use wire::OpenPullRequestRefusalReason as Reason;
    match refusal {
        Refusal::NoRemote => OpenRefusal::new(Reason::NoRemote, "This repository has no remote, so GitHub has no branch to open a pull request from."),
        Refusal::AmbiguousRemote(_) => {
            let message = refusal.message();
            OpenRefusal::new(Reason::AmbiguousRemote, message)
        }
        Refusal::MultiplePushUrls { .. } | Refusal::MirrorRemote { .. } => {
            let message = refusal.message();
            OpenRefusal::new(Reason::UnsupportedRemote, message)
        }
        Refusal::AuthFailed(detail) => OpenRefusal::new(
            Reason::AuthFailed,
            "The remote refused the credentials, or none were available without a prompt.",
        )
        .with_detail(detail),
        Refusal::RemoteQueryTimedOut | Refusal::TimedOut => OpenRefusal::new(
            Reason::TimedOut,
            "The remote did not answer in time. Nothing was opened.",
        ),
        Refusal::RemoteUnreachable(detail) => {
            OpenRefusal::new(Reason::RemoteUnreachable, "The remote could not be reached. Nothing was opened.").with_detail(detail)
        }
        other => OpenRefusal::new(Reason::RemoteUnreachable, other.message()),
    }
}

/// Where a pull request for the chat's branch comes from: the remote a push
/// of the branch goes to (the rule `plan_push` uses), its one push URL, and
/// the GitHub repository that URL names. Nothing else names the repository.
struct PullRequestSource {
    remote: String,
    push_url: String,
    repository: crate::github_surface::GithubRepository,
}

fn pull_request_source(root: &Path, head: &str) -> Result<Result<PullRequestSource, OpenRefusal>, BridgeError> {
    use crate::github_surface::{github_dot_com_repository, parse_remote_url};
    use wire::OpenPullRequestRefusalReason as Reason;
    let remote = match git::pull_request_remote(root, head)? {
        Ok(remote) => remote,
        Err(refusal) => return Ok(Err(remote_refusal(refusal))),
    };
    let Some(repository) = github_dot_com_repository(&remote.push_url) else {
        return Ok(Err(OpenRefusal::new(
            Reason::RemoteNotGithub,
            format!(
                "`{}` pushes to {}, which is not a repository on github.com. Bridge opens a pull request only for a branch pushed straight to github.com.",
                remote.name,
                git::display_remote_url(&remote.push_url)
            ),
        )));
    };
    // A fetch address on github.com is compared as one; any other parseable
    // address names another repository.
    let fetched = remote.fetch_url.as_deref().and_then(|url| github_dot_com_repository(url).or_else(|| parse_remote_url(url)));
    if let Some(other) = fetched.filter(|named| !same_repository(named, &repository)) {
        return Ok(Err(OpenRefusal::new(
            Reason::RepositoryMismatch,
            format!(
                "`{}` reads from {} but pushes to {}. Bridge does not open a pull request when the two differ.",
                remote.name,
                other.selector(),
                repository.selector()
            ),
        )));
    }
    Ok(Ok(PullRequestSource { remote: remote.name, push_url: remote.push_url, repository }))
}

/// A `gh` read on the open-pull-request path that failed.
fn github_read_refusal(error: crate::github_surface::GithubSurfaceError) -> OpenRefusal {
    OpenRefusal::new(wire::OpenPullRequestRefusalReason::GithubRefused, error.user_message()).with_detail(error.to_string())
}

/// Unicode format characters (general category Cf): bidirectional overrides
/// and isolates, zero-width spaces and joiners, and the like. A branch name
/// holding one can read as another name.
fn is_format_character(c: char) -> bool {
    matches!(
        u32::from(c),
        0xAD | 0x600..=0x605
            | 0x61C
            | 0x6DD
            | 0x70F
            | 0x890..=0x891
            | 0x8E2
            | 0x180E
            | 0x200B..=0x200F
            | 0x202A..=0x202E
            | 0x2060..=0x2064
            | 0x2066..=0x206F
            | 0xFEFF
            | 0xFFF9..=0xFFFB
            | 0x110BD
            | 0x110CD
            | 0x13430..=0x1343F
            | 0x1BCA0..=0x1BCA3
            | 0x1D173..=0x1D17A
            | 0xE0001
            | 0xE0020..=0xE007F
    )
}

/// The refusal for a base that is not a branch name Git accepts, could be
/// read as an option, or holds a format character. Every base goes through
/// it, the one a person names and the default GitHub names.
fn base_name_refusal(root: &Path, base: &str) -> Option<OpenRefusal> {
    use wire::OpenPullRequestRefusalReason as Reason;
    if base.chars().any(is_format_character) {
        return Some(OpenRefusal::new(
            Reason::InvalidBase,
            format!("{base:?} holds an invisible formatting character (such as a right-to-left override), so it could read as another branch."),
        ));
    }
    (!git::valid_branch_name(root, base)).then(|| OpenRefusal::new(Reason::InvalidBase, format!("{base:?} is not a branch name.")))
}

/// The branch to merge into: the one named, or else the default branch
/// GitHub names for the repository. Either is checked as a branch name.
fn pull_request_base(
    surface: &crate::github_surface::GithubSurface,
    root: &Path,
    repository: &crate::github_surface::GithubRepository,
    head: &str,
    base: Option<&str>,
) -> Result<Result<String, OpenRefusal>, BridgeError> {
    use wire::OpenPullRequestRefusalReason as Reason;
    let base = match base {
        Some(base) => base.to_owned(),
        None => match surface.default_branch(root, repository) {
            Ok(Some(base)) => base,
            Ok(None) => {
                return Ok(Err(OpenRefusal::new(
                    Reason::DefaultBranchUnknown,
                    format!("GitHub names no default branch for {}. Name the branch to merge into.", repository.qualified_selector()),
                )))
            }
            Err(error) => return Ok(Err(github_read_refusal(error))),
        },
    };
    if let Some(refusal) = base_name_refusal(root, &base) {
        return Ok(Err(refusal));
    }
    if base == head {
        return Ok(Err(OpenRefusal::new(
            Reason::HeadIsBase,
            format!("`{head}` is the branch to merge into. Move the work to its own branch first."),
        )));
    }
    Ok(Ok(base))
}

/// Check that a pull request from `head` at `head_sha` into `base` (or the
/// repository's default branch) can be opened. Answers the base.
///
/// `git ls-remote` on the push URL is only a reachability check. The head
/// commit, the default branch and the base are read from GitHub through
/// `gh`, the channel that opens the pull request: Git runs with the
/// checkout's own configuration (`core.sshCommand`, `url.*.insteadOf`),
/// which the agent working there can change.
fn check_remote_for_pull_request(
    surface: &crate::github_surface::GithubSurface,
    root: &Path,
    source: &PullRequestSource,
    head: &str,
    head_sha: &str,
    base: Option<&str>,
) -> Result<Result<String, OpenRefusal>, BridgeError> {
    use wire::OpenPullRequestRefusalReason as Reason;
    let remote = &source.remote;
    let repository = &source.repository;
    if let Err(refusal) = git::read_remote_branches(root, &source.push_url, &[head])? {
        return Ok(Err(remote_refusal(refusal)));
    }
    let selector = repository.qualified_selector();
    let github_head = match surface.branch_head(root, repository, head) {
        Ok(Some(sha)) => sha,
        Ok(None) => {
            return Ok(Err(OpenRefusal::new(
                Reason::BranchNotOnRemote,
                format!(
                    "GitHub has no branch `{head}` in {selector} (`{remote}`), or the account `gh` is signed in with cannot see that repository. Push first, or check the account's access."
                ),
            )))
        }
        Err(error) => return Ok(Err(github_read_refusal(error))),
    };
    if github_head != head_sha {
        return Ok(Err(OpenRefusal::new(
            Reason::RemoteBranchNotAtHead,
            format!(
                "On GitHub, `{head}` in {selector} is at {}, not at this checkout's {}. Push first.",
                short_sha(&github_head),
                short_sha(head_sha)
            ),
        )));
    }
    let base = match pull_request_base(surface, root, repository, head, base)? {
        Ok(base) => base,
        Err(refusal) => return Ok(Err(refusal)),
    };
    let base_sha = match surface.branch_head(root, repository, &base) {
        Ok(Some(sha)) => sha,
        Ok(None) => {
            return Ok(Err(OpenRefusal::new(
                Reason::BaseMissing,
                format!("GitHub has no branch `{base}` in {selector} to merge into."),
            )))
        }
        Err(error) => return Ok(Err(github_read_refusal(error))),
    };
    if git::commits_not_in(root, &base_sha, head_sha) == Some(0) {
        return Ok(Err(OpenRefusal::new(
            Reason::NothingToOpen,
            format!("`{head}` has no commit that `{base}` does not already have."),
        )));
    }
    Ok(Ok(base))
}

/// Check a pull request for the chat's own branch can be opened and issue a
/// single-use, two-minute approval for exactly it: the remote and push URL the
/// branch went to, the repository that URL names, the branch, its commit, the
/// base, the title, the body and the draft flag. Nothing is written. A
/// person-initiated host method; agents are never offered it.
pub fn prepare_open_pull_request(
    core: &Arc<BridgeCore>,
    session_id: &str,
    title: &str,
    body: &str,
    draft: bool,
    base: Option<&str>,
) -> Result<wire::GithubPrepareOpenPullRequestResult, BridgeError> {
    use wire::OpenPullRequestRefusalReason as Reason;
    if is_worker_session(core, session_id)? {
        return Ok(OpenRefusal::new(Reason::WorkerCheckout, "This is a worker's checkout. Its work reaches GitHub through the chat that adopts it.").prepare());
    }
    let chat = open_step!(chat_head(core, session_id)?, prepare);
    if title.trim().is_empty() {
        return Ok(OpenRefusal::new(Reason::EmptyTitle, "A pull request needs a title.").prepare());
    }
    if title.chars().count() > PULL_REQUEST_TITLE_LIMIT {
        return Ok(OpenRefusal::new(Reason::TitleTooLong, format!("The title is longer than {PULL_REQUEST_TITLE_LIMIT} characters.")).prepare());
    }
    if title.chars().any(char::is_control) {
        return Ok(OpenRefusal::new(Reason::InvalidTitle, "The title must be one line without control characters.").prepare());
    }
    if body.len() > PULL_REQUEST_BODY_LIMIT {
        return Ok(OpenRefusal::new(Reason::BodyTooLong, format!("The description is larger than {} KiB.", PULL_REQUEST_BODY_LIMIT / 1024)).prepare());
    }
    let Some((head, head_sha)) = chat.branch else {
        return Ok(OpenRefusal::new(Reason::DetachedHead, "The checkout is not on a branch (detached HEAD), so there is no branch to open a pull request from.").prepare());
    };
    if head.chars().any(is_format_character) {
        return Ok(OpenRefusal::new(
            Reason::InvalidHead,
            format!("The branch name {head:?} holds an invisible formatting character (such as a right-to-left override), so it could read as another branch. Rename the branch first."),
        )
        .prepare());
    }
    if let Some(refusal) = base.and_then(|base| base_name_refusal(&chat.root, base)) {
        return Ok(refusal.prepare());
    }
    open_step!(github_ready(core)?, prepare);
    let source = open_step!(pull_request_source(&chat.root, &head)?, prepare);
    let base = open_step!(check_remote_for_pull_request(&core.github_surface, &chat.root, &source, &head, &head_sha, base)?, prepare);
    let selector = source.repository.selector();
    let statement = crate::github_policy::describe_open_pull_request(&selector, &head, &head_sha, &base, title, draft);
    let target = crate::github_policy::OpenPullRequestTarget {
        repository: source.repository,
        remote: source.remote,
        push_url: source.push_url,
        head: head.clone(),
        head_sha: head_sha.clone(),
        base: base.clone(),
        title: title.to_owned(),
        body_sha256: crate::github_policy::body_digest(body),
        draft,
    };
    let (approval_id, expires_at) = core.pull_request_approvals.issue(session_id, target);
    Ok(wire::GithubPrepareOpenPullRequestResult::Prepared {
        approval_id,
        expires_at: chrono::DateTime::from_timestamp(expires_at, 0).unwrap_or_default().to_rfc3339(),
        statement,
        repository: selector,
        head,
        head_sha,
        base,
        draft,
    })
}

/// What the client sends to `github/github_open_pull_request` besides the approval.
pub struct OpenPullRequestRequest<'a> {
    pub title: &'a str,
    pub body: &'a str,
    pub draft: bool,
    pub base: &'a str,
}

/// An open pull request already on the branch: linked when it merges into the
/// approved base, refused when the only ones merge elsewhere, `None` when
/// there is none.
fn link_existing(
    found: Vec<crate::github_surface::BranchPullRequest>,
    approved_base: &str,
    link: impl FnOnce(&crate::github_surface::BranchPullRequest) -> Result<wire::SessionPullRequest, BridgeError>,
) -> Result<Option<wire::GithubOpenPullRequestResult>, BridgeError> {
    use wire::OpenPullRequestRefusalReason as Reason;
    if let Some(same) = found.iter().find(|pull| pull.base == approved_base) {
        let pull_request = link(same)?;
        return Ok(Some(wire::GithubOpenPullRequestResult::Existing { pull_request }));
    }
    Ok(found.first().map(|other| {
        OpenRefusal::new(
            Reason::AlreadyOpenIntoAnotherBase,
            format!(
                "Pull request #{} for this branch is already open into `{}`, not `{approved_base}`. Bridge linked nothing and opened nothing.",
                other.number, other.base
            ),
        )
        .with_detail(other.url.clone())
        .open()
    }))
}

type ApprovedPullRequest = crate::github_policy::OpenPullRequestTarget;

fn short_sha(sha: &str) -> &str {
    sha.get(..7).unwrap_or(sha)
}

/// The act's own fields against the approved ones.
fn request_differs(request: &OpenPullRequestRequest<'_>, approved: &ApprovedPullRequest) -> Option<OpenRefusal> {
    use wire::OpenPullRequestRefusalReason as Reason;
    let (reason, what) = if request.title != approved.title {
        (Reason::TitleChanged, "title")
    } else if crate::github_policy::body_digest(request.body) != approved.body_sha256 {
        (Reason::BodyChanged, "description")
    } else if request.base != approved.base {
        (Reason::BaseChanged, "branch to merge into")
    } else if request.draft != approved.draft {
        (Reason::DraftChanged, "draft setting")
    } else {
        return None;
    };
    Some(OpenRefusal::new(reason, format!("The {what} differs from the one you approved. Prepare the pull request again.")))
}

/// The chat's checkout against the approved branch and commit.
fn checkout_differs(branch: Option<&(String, String)>, approved: &ApprovedPullRequest) -> Option<OpenRefusal> {
    use wire::OpenPullRequestRefusalReason as Reason;
    match branch {
        Some((branch, sha)) if *branch == approved.head && *sha == approved.head_sha => None,
        Some((branch, sha)) if *branch == approved.head => Some(OpenRefusal::new(
            Reason::HeadMoved,
            format!(
                "`{}` moved from {} to {} after you approved the pull request.",
                approved.head,
                short_sha(&approved.head_sha),
                short_sha(sha)
            ),
        )),
        Some((branch, _)) => Some(OpenRefusal::new(
            Reason::BranchChanged,
            format!("The checkout moved from `{}` to `{branch}` after you approved the pull request.", approved.head),
        )),
        None => Some(OpenRefusal::new(
            Reason::BranchChanged,
            format!("The checkout left `{}` (detached HEAD) after you approved the pull request.", approved.head),
        )),
    }
}

/// The remote the branch pushes to now against the approved one.
fn remote_differs(source: &PullRequestSource, approved: &ApprovedPullRequest) -> Option<OpenRefusal> {
    use wire::OpenPullRequestRefusalReason as Reason;
    if source.remote == approved.remote && source.push_url == approved.push_url {
        return None;
    }
    if !same_repository(&source.repository, &approved.repository) {
        return Some(OpenRefusal::new(
            Reason::RepositoryChanged,
            format!(
                "The branch now pushes to {} instead of {}. Prepare the pull request again.",
                source.repository.selector(),
                approved.repository.selector()
            ),
        ));
    }
    // The transport stays in view: the same repository over SSH and over
    // HTTPS would otherwise read the same. Credentials never do.
    let address = |url: &str| match url.split_once("://") {
        Some((scheme, _)) => format!("{scheme}://{}", git::display_remote_url(url)),
        None => format!("{} over SSH", git::display_remote_url(url)),
    };
    let now = format!("`{}` at {}", source.remote, address(&source.push_url));
    let then = format!("`{}` at {}", approved.remote, address(&approved.push_url));
    Some(OpenRefusal::new(Reason::RemoteChanged, format!("The branch now pushes to {now} instead of {then}. Prepare the pull request again.")))
}

/// A create that GitHub refused, other than "already exists".
fn create_refusal(failure: crate::github_surface::PullRequestCreateFailure, approved: &ApprovedPullRequest) -> OpenRefusal {
    use crate::github_surface::PullRequestCreateFailure as Failure;
    use wire::OpenPullRequestRefusalReason as Reason;
    match failure {
        Failure::TimedOut => OpenRefusal::new(
            Reason::TimedOut,
            "GitHub did not answer in time, so the pull request may have been opened. Preparing again is safe: Bridge links an open pull request for this branch instead of opening a second.",
        ),
        Failure::NoCommits(said) => OpenRefusal::new(
            Reason::NothingToOpen,
            format!("GitHub says `{}` has no commit that `{}` does not already have.", approved.head, approved.base),
        )
        .with_detail(said),
        Failure::AlreadyExists(said) | Failure::Refused(said) => {
            let message = crate::github_surface::GithubSurfaceError::CommandFailed { operation: "pr create", stderr: said.clone() }.user_message();
            OpenRefusal::new(Reason::GithubRefused, message).with_detail(said)
        }
    }
}

/// What a successful `gh pr create` printed.
enum Printed {
    /// A pull request in the approved repository: its number and address.
    Here(u64, String),
    /// A pull request in another repository. Never linked.
    Elsewhere(wire::GithubOpenPullRequestResult),
    /// No pull request address at all.
    Unnamed,
}

fn opened_in(printed: &str, approved: &ApprovedPullRequest) -> Printed {
    use crate::session_prs::parse_pull_request_url;
    let named = printed.lines().rev().map(str::trim).find_map(|line| parse_pull_request_url(line).map(|url| (line, url)));
    let Some((line, url)) = named else {
        return Printed::Unnamed;
    };
    let named = crate::github_surface::GithubRepository { host: url.host.clone(), owner: url.owner.clone(), name: url.name.clone() };
    if same_repository(&named, &approved.repository) {
        return Printed::Here(url.number, line.to_owned());
    }
    let (repository, approved_repository) = (named.qualified_selector(), approved.repository.qualified_selector());
    Printed::Elsewhere(wire::GithubOpenPullRequestResult::OpenedElsewhere {
        notice: format!(
            "GitHub opened pull request #{} in {repository}, not in the approved {approved_repository}. Bridge did not link it. Review or close it on GitHub before preparing again.",
            url.number
        ),
        url: line.to_owned(),
        repository,
        approved_repository,
    })
}

/// `gh pr create` succeeded without naming the pull request and none into the
/// approved base could be found: it very likely exists all the same.
fn opened_unconfirmed(approved: &ApprovedPullRequest, printed: String, why: Option<String>) -> wire::GithubOpenPullRequestResult {
    let repository = approved.repository.qualified_selector();
    let why = why.map(|why| format!(" {why}")).unwrap_or_default();
    wire::GithubOpenPullRequestResult::OpenedUnconfirmed {
        notice: format!(
            "GitHub accepted the pull request for `{}` into `{}` in {repository} but did not say which one it opened, and Bridge could not find it.{why} Check the branch on GitHub before preparing again.",
            approved.head, approved.base
        ),
        repository,
        head: approved.head.clone(),
        base: approved.base.clone(),
        read_back: wire::OpenedPullRequestReadBack::Unconfirmed { approved_head_sha: approved.head_sha.clone() },
        recorded: false,
        detail: (!printed.trim().is_empty()).then_some(printed),
    }
}

/// What GitHub reports for the pull request just opened, against what was
/// approved: the read-back, the head commit to record (empty when
/// unconfirmed), and any notice for the person. A head commit or base other
/// than the approved one is not linked at all: the answer is
/// `openedDiffers`, the error side.
fn classify_read_back(
    number: u64,
    url: &str,
    approved: &ApprovedPullRequest,
    read: Result<crate::github_surface::PullRequestReadBack, crate::github_surface::GithubSurfaceError>,
) -> Result<(wire::OpenedPullRequestReadBack, String, Vec<String>), wire::GithubOpenPullRequestResult> {
    match read {
        Ok(read) if !read.head_sha.is_empty() && read.head_sha == approved.head_sha && read.base == approved.base => {
            let confirmed = wire::OpenedPullRequestReadBack::Confirmed { head_sha: read.head_sha.clone(), base: read.base };
            Ok((confirmed, read.head_sha, Vec::new()))
        }
        Ok(read) if !read.head_sha.is_empty() => Err(wire::GithubOpenPullRequestResult::OpenedDiffers {
            notice: format!(
                "GitHub opened pull request #{number}, but on GitHub it is `{}` at {} into `{}`, not the approved {} into `{}`. The branch changed after Bridge checked it, so the pull request may hold commits you did not approve. Bridge did not link it. Review it on GitHub.",
                approved.head,
                short_sha(&read.head_sha),
                read.base,
                short_sha(&approved.head_sha),
                approved.base
            ),
            url: url.to_owned(),
            repository: approved.repository.qualified_selector(),
            head: approved.head.clone(),
            approved_head_sha: approved.head_sha.clone(),
            github_head_sha: read.head_sha,
            approved_base: approved.base.clone(),
            github_base: read.base,
            recorded: false,
        }),
        failed => {
            let why = match failed {
                Err(error) => error.user_message(),
                Ok(_) => "GitHub did not report a head commit.".to_owned(),
            };
            let notice = format!(
                "GitHub opened pull request #{number}, but Bridge could not read back its head commit, so it is not confirmed to be the approved {}. {why}",
                short_sha(&approved.head_sha)
            );
            Ok((wire::OpenedPullRequestReadBack::Unconfirmed { approved_head_sha: approved.head_sha.clone() }, String::new(), vec![notice]))
        }
    }
}

/// Spend the approval for an open. A worker is refused before the approval is
/// spent and before any process: it never opens a pull request from here,
/// whatever id it holds.
fn spend_open_approval(
    core: &Arc<BridgeCore>,
    session_id: &str,
    approval_id: &str,
) -> Result<Result<ApprovedPullRequest, OpenRefusal>, BridgeError> {
    use crate::approvals::ApprovalRefusal;
    use wire::OpenPullRequestRefusalReason as Reason;
    if is_worker_session(core, session_id)? {
        return Ok(Err(OpenRefusal::new(
            Reason::WorkerCheckout,
            "This is a worker's checkout. Its work reaches GitHub through the chat that adopts it.",
        )));
    }
    Ok(core.pull_request_approvals.consume(approval_id, session_id).map_err(|refusal| match refusal {
        ApprovalRefusal::Unknown => {
            OpenRefusal::new(Reason::ApprovalUnknown, "That approval is unknown or was already used. Prepare the pull request again.")
        }
        ApprovalRefusal::Expired => OpenRefusal::new(Reason::ApprovalExpired, "That approval expired. Prepare the pull request again."),
        ApprovalRefusal::WrongSubject => OpenRefusal::new(Reason::ApprovalWrongSession, "That approval belongs to another chat."),
    }))
}

/// Open the pull request prepared by [`prepare_open_pull_request`], once. The
/// approval is spent before anything else is looked at. An open pull request
/// already on the branch into the same base is linked instead of a second one
/// being opened, which makes preparing again after a timeout safe.
pub fn open_pull_request(
    core: &Arc<BridgeCore>,
    session_id: &str,
    approval_id: &str,
    request: &OpenPullRequestRequest<'_>,
) -> Result<wire::GithubOpenPullRequestResult, BridgeError> {
    use crate::github_surface::{Mergeability, PullRequestBrief, PullRequestCreate, PullRequestCreateFailure, PullRequestState};
    use wire::OpenPullRequestRefusalReason as Reason;
    let approved = match spend_open_approval(core, session_id, approval_id)? {
        Ok(approved) => approved,
        Err(refusal) => return Ok(refusal.open()),
    };
    if let Some(refusal) = request_differs(request, &approved) {
        return Ok(refusal.open());
    }
    let chat = open_step!(chat_head(core, session_id)?, open);
    if let Some(refusal) = checkout_differs(chat.branch.as_ref(), &approved) {
        return Ok(refusal.open());
    }
    open_step!(github_ready(core)?, open);
    let source = open_step!(pull_request_source(&chat.root, &approved.head)?, open);
    if let Some(refusal) = remote_differs(&source, &approved) {
        return Ok(refusal.open());
    }
    let repository = approved.repository.clone();
    let brief = |number: u64, title: String, url: String, is_draft: bool, head_sha: String| PullRequestBrief {
        number,
        title,
        state: PullRequestState::Open,
        is_draft,
        head_branch: approved.head.clone(),
        head_sha,
        url,
        mergeability: Mergeability::Unknown,
        repository: repository.clone(),
    };
    let link_found = |found: &crate::github_surface::BranchPullRequest| -> Result<wire::SessionPullRequest, BridgeError> {
        let found_brief = brief(found.number, found.title.clone(), found.url.clone(), found.is_draft, found.head_sha.clone());
        github_wire(crate::session_prs::link_opened(core, session_id, &chat.workspace_id, &chat.root, &found_brief, false)?)
    };
    let lookup_refused = |error| github_read_refusal(error).open();
    // One open at a time from the check to the link, so two approvals for
    // one branch cannot both find nothing and both create.
    let _opening = core.pull_request_opening.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    // GitHub, not the checkout's Git configuration, must still have the
    // approved commit on the branch right before the create.
    open_step!(
        check_remote_for_pull_request(&core.github_surface, &chat.root, &source, &approved.head, &approved.head_sha, Some(&approved.base))?,
        open
    );
    let find = || core.github_surface.open_pull_requests_for_head(&chat.root, &repository, &approved.head);
    match find() {
        Ok(found) => {
            if let Some(answer) = link_existing(found, &approved.base, link_found)? {
                return Ok(answer);
            }
        }
        Err(error) => return Ok(lookup_refused(error)),
    }
    let create = PullRequestCreate {
        head: &approved.head,
        base: &approved.base,
        title: &approved.title,
        body: request.body,
        draft: approved.draft,
    };
    let printed = match core.github_surface.create_pull_request(&chat.root, &repository, &create) {
        Ok(Ok(printed)) => printed,
        Ok(Err(PullRequestCreateFailure::AlreadyExists(said))) => {
            return match find() {
                Ok(found) => Ok(link_existing(found, &approved.base, link_found)?.unwrap_or_else(|| {
                    OpenRefusal::new(
                        Reason::GithubRefused,
                        "GitHub says a pull request for this branch already exists, but Bridge could not find it open. Bridge linked nothing and opened nothing.",
                    )
                    .with_detail(said)
                    .open()
                })),
                Err(error) => Ok(lookup_refused(error)),
            }
        }
        Ok(Err(failure)) => return Ok(create_refusal(failure, &approved).open()),
        Err(error) => return Ok(lookup_refused(error)),
    };
    let (number, url) = match opened_in(&printed, &approved) {
        Printed::Here(number, url) => (number, url),
        Printed::Elsewhere(answer) => return Ok(answer),
        // The lookup before the create found none into this base under the
        // lock, so one found now is the one just opened.
        Printed::Unnamed => match find() {
            Ok(found) => match found.into_iter().find(|pull| pull.base == approved.base) {
                Some(pull) => (pull.number, pull.url),
                None => return Ok(opened_unconfirmed(&approved, printed, None)),
            },
            Err(error) => return Ok(opened_unconfirmed(&approved, printed, Some(error.user_message()))),
        },
    };
    // GitHub's own head commit is what gets recorded, never the approved one
    // unconfirmed.
    let (read_back, github_head_sha, mut notices) =
        match classify_read_back(number, &url, &approved, core.github_surface.pull_request_read_back(&chat.root, &repository, number)) {
            Ok(read) => read,
            Err(differs) => return Ok(differs),
        };
    let opened_brief = brief(number, approved.title.clone(), url, approved.draft, github_head_sha);
    let (view, recorded) = match crate::session_prs::link_opened(core, session_id, &chat.workspace_id, &chat.root, &opened_brief, true) {
        Ok(view) => (view, true),
        Err(error) => {
            eprintln!("[github] pull request #{number} was opened but could not be linked to {session_id}: {error}");
            notices.push(format!(
                "GitHub opened pull request #{number}, but Bridge could not record it on this chat ({error}). Attach it by number to see it here."
            ));
            (crate::session_prs::unrecorded_opened_view(&opened_brief), false)
        }
    };
    Ok(wire::GithubOpenPullRequestResult::Created {
        pull_request: github_wire(view)?,
        read_back,
        recorded,
        notice: (!notices.is_empty()).then(|| notices.join(" ")),
    })
}

pub fn archive_workspace(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
) -> Result<BridgeState, BridgeError> {
    // The core publishes state-changed as soon as the archive commits, so a
    // snapshot failure below cannot leave listeners unaware of it.
    core.workspace_path(workspace_id)?;
    let operation = core.workspace_operation(workspace_id);
    let _operation = crate::runtime::lock_operation(&operation);
    if core
        .runtimes
        .lock()
        .unwrap()
        .contains_key(&format!("terminal:{workspace_id}"))
    {
        return Err(BridgeError::Invalid(
            "Close the workspace terminal before archiving this workspace".into(),
        ));
    }
    core.archive_workspace(workspace_id)?;
    core.state_snapshot()
}

/// Put a project away with every chat in it. See [`crate::project_archive`].
pub fn archive_project(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
) -> Result<wire::ArchiveProjectResult, BridgeError> {
    crate::project_archive::archive_project(core, workspace_id)
}

pub fn unarchive_project(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
) -> Result<wire::UnarchiveProjectResult, BridgeError> {
    crate::project_archive::unarchive_project(core, workspace_id)
}

pub fn list_archived_projects(
    core: &Arc<BridgeCore>,
) -> Result<wire::ArchivedProjectsResult, BridgeError> {
    let db = core.try_db()?;
    crate::project_archive::list_archived_projects(&db)
}

// --- sessions ----------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForestDigest {
    pub digest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_digest: Option<String>,
}

pub use bridge_protocol::messages::{
    ContextBreakdownDigestResult, ContextBreakdownResult, ContextWindowsResult,
};

/// The cheap half of forest polling: an opaque token that changes whenever
/// `get_session_forest` would return different store-derived content.
pub fn get_session_forest_digest(
    core: &Arc<BridgeCore>,
    session_id: &str,
) -> Result<ForestDigest, BridgeError> {
    let parts = core.session_forest_digest_parts(session_id)?;
    Ok(ForestDigest {
        digest: parts.digest,
        history_digest: Some(parts.history_digest),
    })
}

/// The bounded, source-labelled context breakdown for one session.
pub fn get_context_breakdown(
    core: &Arc<BridgeCore>,
    session_id: &str,
) -> Result<wire::ContextBreakdownResult, BridgeError> {
    core.context_breakdown(session_id)
}

/// The cheap half of breakdown polling: an opaque token covering prompt
/// compilations, config revisions, adapter observations, and branch changes.
pub fn get_context_breakdown_digest(
    core: &Arc<BridgeCore>,
    session_id: &str,
) -> Result<wire::ContextBreakdownDigestResult, BridgeError> {
    core.context_breakdown_digest(session_id)
}

/// Every live context window in the chat's agent tree, as each harness
/// reports it.
pub fn get_context_windows(
    core: &Arc<BridgeCore>,
    session_id: &str,
) -> Result<wire::ContextWindowsResult, BridgeError> {
    core.context_windows(session_id)
}

/// One chat's forest snapshot. `limit` asks for only the newest entries of
/// the active branch (clamped to 1..=1500, default 1500), which is how a long
/// chat paints its first page before the full window arrives.
pub fn get_session_forest(
    core: &Arc<BridgeCore>,
    session_id: &str,
    limit: Option<u32>,
) -> Result<SessionForestSnapshot, BridgeError> {
    // Git may be slow on large repositories or during index contention. Never
    // call this while holding the global SQLite lock.
    let repository_path = core.session_repository_path(session_id)?;
    let repository_state = match repository_path {
        Some(path) => store::repository_state_for_path(&path),
        None => serde_json::json!({"status":"unavailable"}),
    };
    core.session_forest_page_with_repository_state(
        session_id,
        repository_state,
        crate::sessions::snapshot_entry_limit(limit),
    )
}

/// The page of a chat just older than an entry the client holds. A snapshot
/// carries the newest 1,500 entries; this is how a reader scrolls past them.
pub fn get_earlier_entries(
    core: &Arc<BridgeCore>,
    session_id: &str,
    before_entry_id: &str,
    limit: Option<u32>,
) -> Result<crate::model::EarlierSessionEntries, BridgeError> {
    core.earlier_session_entries(session_id, before_entry_id, limit)
}

/// One page of a chat's history and nothing else: the newest whole turns
/// without `cursor`, the turns just older than a previous page with one. Runs
/// no Git and reads no workspace rows, so a chat's first page never waits on
/// a large repository. `sessions/get_session_forest` still carries the rest.
pub fn get_session_history(
    core: &Arc<BridgeCore>,
    session_id: &str,
    cursor: Option<&str>,
    max_entries: Option<u32>,
    max_bytes: Option<u32>,
) -> Result<crate::model::SessionHistoryPage, BridgeError> {
    core.session_history(session_id, cursor, max_entries, max_bytes)
}

/// Replay durable session events after a cursor — the recovery half of the
/// notify-then-replay event contract.
pub fn replay_session_events(
    core: &Arc<BridgeCore>,
    session_id: &str,
    after_sequence: i64,
    limit: Option<u32>,
    tail: Option<bool>,
) -> Result<Vec<AgentEvent>, BridgeError> {
    core.replay_session_events(session_id, after_sequence, limit, tail)
}

pub fn activate_session_entry(
    core: &Arc<BridgeCore>,
    session_id: &str,
    entry_id: &str,
) -> Result<SessionForestSnapshot, BridgeError> {
    // The core publishes state-changed once the head move is recorded.
    core.activate_session_entry(session_id, entry_id)
}

pub fn create_chat(
    core: &Arc<BridgeCore>,
    harness: &Harness,
    model: Option<&str>,
    title: Option<&str>,
    purpose: Option<&str>,
) -> Result<BridgeState, BridgeError> {
    create_chat_with_auto(core, harness, model, title, purpose, false)
}

pub fn create_chat_with_auto(
    core: &Arc<BridgeCore>,
    harness: &Harness,
    model: Option<&str>,
    title: Option<&str>,
    purpose: Option<&str>,
    auto_mode: bool,
) -> Result<BridgeState, BridgeError> {
    core.create_purposed_chat_with_auto(harness, model, title, purpose, auto_mode)
}

/// Return the identity from the insert instead of inferring it from a snapshot.
pub fn create_chat_id(
    core: &Arc<BridgeCore>,
    harness: &Harness,
    model: Option<&str>,
    title: Option<&str>,
) -> Result<wire::CreateChatIdResult, BridgeError> {
    let session_id = core.create_chat_id(harness, model, title)?;
    core.events.publish(CoreEvent::StateChanged);
    Ok(wire::CreateChatIdResult { session_id })
}

pub fn create_aside_chat(
    core: &Arc<BridgeCore>,
    source_session_id: &str,
    harness: &Harness,
    model: Option<&str>,
    title: Option<&str>,
) -> Result<wire::CreateAsideChatResult, BridgeError> {
    let (session_id, carried, native_fork) =
        core.create_aside_chat_id(source_session_id, harness, model, title)?;
    Ok(wire::CreateAsideChatResult {
        state: protocol_wire(core.state_snapshot()?)?,
        source_session_id: source_session_id.to_owned(),
        session_id,
        handoff_status: if native_fork {
            "forked"
        } else if carried {
            "carried"
        } else {
            "empty"
        }
        .into(),
        fidelity: if native_fork {
            "native"
        } else if carried {
            "projected_at_boundary"
        } else {
            "native"
        }
        .into(),
    })
}

/// Resolve a session id, entry id, or `brio_…` alias into its typed
/// descriptor. `Unknown` is the single shape for both missing ids and
/// unauthorized ones, so resolution never leaks existence.
pub fn resolve_reference(
    core: &Arc<BridgeCore>,
    id: &str,
) -> Result<wire::ResolveReferenceResult, BridgeError> {
    // Returned straight through, not round-tripped through `serde_json::Value`:
    // the core builds the wire type itself, so the compiler holds the contract
    // rather than a hand-written payload that only fails at runtime.
    core.resolve_reference(id)
}

/// Fork a session's conversation branch at an entry. Returns the exact fork
/// id, its own forest snapshot, and the app state so the sidebar can switch
/// to the fork immediately. The parent is never modified.
pub fn fork_session(
    core: &Arc<BridgeCore>,
    session_id: &str,
    entry_id: &str,
    title: Option<&str>,
    harness: Option<&Harness>,
    model: Option<&str>,
    worktree_policy: &str,
) -> Result<wire::ForkSessionResult, BridgeError> {
    let (fork_id, snapshot, fidelity) =
        core.fork_session(session_id, entry_id, title, harness, model, worktree_policy)?;
    Ok(wire::ForkSessionResult {
        state: protocol_wire(core.state_snapshot()?)?,
        session_id: fork_id,
        snapshot: protocol_wire(snapshot)?,
        fidelity: fidelity.into(),
    })
}

/// Create an orchestrator session inside a workspace. Multiple are allowed.
pub fn create_workspace_session(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    create_worktree: bool,
) -> Result<BridgeState, BridgeError> {
    create_workspace_session_with_model(core, workspace_id, create_worktree,
        sessions::WorkspaceSessionKind::Orchestrator, None, None)
}

/// Create a workspace root session with its mode and direct provider selection.
pub fn create_workspace_session_with_model(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    create_worktree: bool,
    kind: sessions::WorkspaceSessionKind,
    direct_harness: Option<&Harness>,
    direct_model: Option<&str>,
) -> Result<BridgeState, BridgeError> {
    create_workspace_session_with_options(
        core,
        workspace_id,
        create_worktree,
        kind,
        direct_harness,
        direct_model,
        false,
    )
}

/// Create a workspace root session with its mode, direct provider selection,
/// and Auto mode flag.
pub fn create_workspace_session_with_options(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    create_worktree: bool,
    kind: sessions::WorkspaceSessionKind,
    direct_harness: Option<&Harness>,
    direct_model: Option<&str>,
    auto_mode: bool,
) -> Result<BridgeState, BridgeError> {
    core.workspace_path(workspace_id)?;
    let operation = core.workspace_operation(workspace_id);
    let _operation = crate::runtime::lock_operation(&operation);
    let plan = core.plan_workspace_session_with_options(
        workspace_id, create_worktree, kind, direct_harness, direct_model, auto_mode,
    )?;
    let worktree = match plan.worktree_source().map(str::to_owned) {
        Some(source) => Some(sessions::prepare_workspace_worktree(
            &core.worktrees,
            plan.workspace_title(),
            Path::new(&source),
            plan.session_id(),
            kind,
        )?),
        None => None,
    };
    core.persist_workspace_session(plan, worktree)
}

pub fn approve_auto_plan(
    core: &Arc<BridgeCore>,
    session_id: &str,
    plan_id: &str,
    sandbox: Option<wire::AutoSandboxSetup>,
) -> Result<wire::AutoRunActionResult, BridgeError> {
    let (session, proposal) = match sandbox {
        Some(setup) => crate::auto::sandbox_run::approve(core, session_id, plan_id, setup)?,
        None => crate::auto_run::approve_with_events(core, session_id, plan_id)?,
    };
    Ok(wire::AutoRunActionResult {
        session: protocol_wire(session)?,
        proposal,
    })
}

pub fn get_auto_sandbox(core: &Arc<BridgeCore>, session_id: &str, plan_id: &str) -> Result<wire::AutoSandboxOffer, BridgeError> {
    crate::auto::sandbox_run::offer(core, session_id, plan_id)
}

pub fn revise_auto_plan(
    core: &Arc<BridgeCore>,
    session_id: &str,
    plan_id: &str,
    feedback: &str,
) -> Result<wire::AutoRunActionResult, BridgeError> {
    revise_auto_plan_with_spec(core, session_id, plan_id, feedback, None)
}

pub fn revise_auto_plan_with_spec(
    core: &Arc<BridgeCore>,
    session_id: &str,
    plan_id: &str,
    feedback: &str,
    goal_spec: Option<wire::AutoGoalSpec>,
) -> Result<wire::AutoRunActionResult, BridgeError> {
    let (session, proposal) = crate::auto_run::revise_with_events_and_spec(
        core, session_id, plan_id, feedback, goal_spec,
    )?;
    Ok(wire::AutoRunActionResult {
        session: protocol_wire(session)?,
        proposal,
    })
}

pub fn cancel_auto_run(
    core: &Arc<BridgeCore>,
    session_id: &str,
) -> Result<wire::AutoRunActionResult, BridgeError> {
    let (session, proposal) = crate::auto_run::cancel_with_events(core, session_id)?;
    Ok(wire::AutoRunActionResult {
        session: protocol_wire(session)?,
        proposal,
    })
}

pub fn start_session(
    core: &Arc<BridgeCore>,
    workspace_id: String,
    harness: Option<Harness>,
    model: Option<String>,
) -> Result<BridgeState, BridgeError> {
    live_turn::start_session(core, workspace_id, harness, model)
}

/// Start (or hot-return) a session by id. A `direct` chat runs the stored
/// harness/model with no routing briefing; an `orchestrator` session runs its configured harness with
/// the routing briefing + delegation protocol.
pub fn start_chat(core: &Arc<BridgeCore>, session_id: String) -> Result<BridgeState, BridgeError> {
    // The "imported history cannot resume" gate lives in `live_turn::start_chat`
    // itself, since that is also the function `resume_for_send` reaches from
    // the composer's implicit resume path — a check only here would miss it.
    live_turn::start_chat(core, session_id)
}

/// Change a root chat's provider/model. Stops any running adapter so the next
/// message starts a fresh provider session with the explicit user selection.
pub fn update_chat_model(
    core: &Arc<BridgeCore>,
    session_id: &str,
    harness: &Harness,
    model: Option<&str>,
    effort: Option<&str>,
) -> Result<BridgeState, BridgeError> {
    update_chat_model_with_account(core, session_id, harness, model, effort, None)
}

/// [`update_chat_model`] with the account the chat signs in with. `None`
/// keeps the chat's account on the same harness; the harness id is the
/// user's own login.
pub fn update_chat_model_with_account(
    core: &Arc<BridgeCore>,
    session_id: &str,
    harness: &Harness,
    model: Option<&str>,
    effort: Option<&str>,
    account: Option<&str>,
) -> Result<BridgeState, BridgeError> {
    update_chat_selection(core, session_id, harness, model, effort, account, None)
}

/// [`update_chat_model_with_account`] with the chat's speed tier: an id from
/// the selected model's `speed_tiers`, or `standard`. `None` keeps the current
/// speed when the target model still offers it.
pub fn update_chat_selection(
    core: &Arc<BridgeCore>,
    session_id: &str,
    harness: &Harness,
    model: Option<&str>,
    effort: Option<&str>,
    account: Option<&str>,
    speed: Option<&str>,
) -> Result<BridgeState, BridgeError> {
    // Exclusive for the whole plan -> teardown -> commit window: a concurrent
    // start would otherwise slip in after teardown and be orphaned by the
    // commit clearing its process and turn state.
    let _lifecycle = core.claim_session_lifecycle_after_warmup(session_id, "model switch")?;
    crate::chat_defaults::validate_model_switch(&core.db.lock().unwrap(), &core.adapter_registry, session_id, &store::harness_name(harness))?;
    let account = account.map_or(crate::sessions::AccountRequest::Keep, crate::sessions::AccountRequest::Choose);
    let change = core.plan_chat_selection_change(session_id, harness, model, account)?;
    let (previous_model, previous_effort, previous_speed): (Option<String>, Option<String>, Option<String>) = core.db.lock().unwrap().query_row(
        "SELECT model,effort,speed FROM sessions WHERE id=?1", params![session_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let target_model = change.as_ref().map(|change| change.selected_model())
        .unwrap_or(previous_model.as_deref());
    let descriptor = core.adapter_registry.descriptors().into_iter()
        .find(|adapter| adapter.id == store::harness_name(harness))
        .ok_or_else(|| BridgeError::Invalid("Model adapter is unavailable".into()))?;
    let (next_effort, next_speed) = if target_model.is_none() && descriptor.models.is_empty() && effort.is_none() && speed.is_none() {
        // Provider defaults have no advertised effort controls yet. Drop the
        // outgoing provider's effort rather than carrying it into this launch.
        (None, None)
    } else {
        let selected = descriptor.models.iter().find(|option| Some(option.id.as_str()) == target_model)
            .ok_or_else(|| BridgeError::Invalid("Selected model is unavailable; refresh models".into()))?;
        (
            selected_chat_effort(selected, effort, previous_effort.as_deref())?,
            selected_chat_speed(selected, speed, previous_speed.as_deref())?,
        )
    };
    let effort_changed = next_effort != previous_effort;
    let speed_changed = next_speed != previous_speed;
    let model_changed = change.is_some();
    if let Some(mut change) = change {
        // An account change that carries the thread copies its transcript into
        // the new account's home first, with the runtime stopped so nothing is
        // still appending to it. A failed copy leaves an ordinary handover.
        if change.carries_thread() {
            core.stop_session_adapter(session_id, adapters::ShutdownReason::Replaced);
            change.carry_thread();
        }
        // Only a switch the next turn can natively resume skips the handover.
        // The agent resumes its own thread under the new model and keeps the
        // conversation, so asking the outgoing model to summarise would spend
        // a turn and a 20-second budget producing something nothing reads —
        // and every timeout would land in the ledger as a compaction failure.
        // Anything else — a harness change, an adapter without native resume,
        // a chat with no stored thread — still summarises exactly as before.
        // Take the outgoing model's handoff summary off the switch's critical
        // path. Rather than block the invoke while the old provider writes a
        // checkpoint, detach its runtime — kept alive on its own reader — and
        // let a background waiter summarise after the switch commits. The
        // switch itself proceeds on Bridge's mechanical projection, which
        // loses nothing the stored history did not already hold.
        let detached = if !change.resumes_natively() {
            detach_switch_summary(core, session_id)
        } else {
            false
        };
        if !detached {
            core.stop_session_adapter(session_id, adapters::ShutdownReason::Replaced);
        }
        // With no live (attached) runtime, settle any turn residue so the
        // commit's revision check sees the idle row the plan verified.
        core.settle_adapterless_turn_state(session_id, std::time::Duration::from_secs(3))?;
        if let Err(error) = core.commit_chat_model_change(change) {
            if detached {
                // The switch never landed: stop the detached runtime and cancel
                // its pending request so a later reply is not misparsed.
                switch_summary::abort(core, session_id);
                let _ = core.cancel_switch_summary(
                    session_id,
                    "model switch did not commit; summary abandoned",
                    1,
                );
            }
            return Err(error);
        }
        if detached {
            let background = core.clone();
            let session = session_id.to_owned();
            thread::spawn(move || switch_summary::deliver_and_wait(background, session));
        }
    }
    if effort_changed || speed_changed {
        if !model_changed {
            // Effort and speed are launch options. Keep the native session
            // identity and restart its runtime on the next turn so a warm query
            // cannot ignore them.
            core.stop_session_adapter(session_id, adapters::ShutdownReason::Replaced);
        }
        let db = core.db.lock().unwrap();
        let transaction = db.unchecked_transaction()?;
        session_supervisor::SessionSupervisor::clear_adapter_process_in_transaction(&transaction, session_id)?;
        transaction.execute(
            "UPDATE sessions SET effort=?2,speed=?3 WHERE id=?1 AND active_turn_id IS NULL",
            rusqlite::params![session_id, next_effort, next_speed],
        )?;
        transaction.commit()?;
    }
    core.state_snapshot()
}

/// An explicit speed must be one the model lists (or `standard`, where there
/// is a faster tier to leave). An inherited one the new model does not offer
/// returns to the provider's default instead of failing a later turn.
fn selected_chat_speed(
    model: &crate::model::ModelOption,
    requested: Option<&str>,
    previous: Option<&str>,
) -> Result<Option<String>, BridgeError> {
    let offered = |value: &str| value == adapters::STANDARD_SPEED
        || model.speed_tiers.iter().any(|tier| tier.id == value);
    if let Some(value) = requested {
        if !offered(value) {
            return Err(BridgeError::Invalid(format!(
                "{} does not offer speed {value}; refresh models and choose a listed speed",
                model.label,
            )));
        }
    }
    Ok(requested.or(previous)
        .filter(|value| !model.speed_tiers.is_empty() && offered(value))
        .map(str::to_owned))
}

/// Explicit user choices are validated; inherited choices incompatible with a
/// new model return to the provider default instead of leaking across harnesses.
fn selected_chat_effort(
    model: &crate::model::ModelOption,
    requested: Option<&str>,
    previous: Option<&str>,
) -> Result<Option<String>, BridgeError> {
    if let Some(value) = requested {
        if !model.supported_effort_levels.iter().any(|level| level == value) {
            return Err(BridgeError::Invalid(format!(
                "{} does not support thinking level {value}; refresh models and choose a supported level",
                model.label,
            )));
        }
    }
    Ok(requested.or(previous)
        .filter(|value| model.supported_effort_levels.iter().any(|level| level == value))
        .map(str::to_owned))
}

/// Plan the outgoing model's handoff summary and detach its runtime so the
/// switch can commit without waiting on it. Returns whether a detached summary
/// is now in flight; `false` means there was nothing worth summarising or no
/// live provider, and the caller stops the adapter the ordinary way.
///
/// The summary itself is delivered and awaited off-thread by
/// [`switch_summary::deliver_and_wait`], under the controller's own budget —
/// never the switch's, which now returns immediately.
fn detach_switch_summary(core: &Arc<BridgeCore>, session_id: &str) -> bool {
    let request = match core.plan_switch_summary(session_id) {
        Ok(Some(request)) => request,
        _ => return false,
    };
    if switch_summary::detach(core, session_id, request) {
        return true;
    }
    // `plan_switch_summary` saw a live runtime but it went away before detach.
    // Cancel the request it began so a later reply is not misparsed.
    let _ = core.cancel_switch_summary(
        session_id,
        "no live provider to summarise; stored history carried",
        0,
    );
    false
}

/// Carry a source chat's projected context into another chat as a durable
/// handoff brief — the `$harness` shortcut's way of giving the new sibling
/// chat the conversation it was asked about. Best-effort: `carried` reports
/// whether anything was carried.
pub fn carry_session_handoff(
    core: &Arc<BridgeCore>,
    target_session_id: &str,
    source_session_id: &str,
) -> Result<wire::CarrySessionHandoffResult, BridgeError> {
    let db = core.db.lock().unwrap();
    let carried = handoff::carry_brief(&db, target_session_id, source_session_id)?;
    Ok(wire::CarrySessionHandoffResult { carried })
}

pub fn prepare_turn(
    core: &Arc<BridgeCore>,
    session_id: String,
    text: String,
) -> Result<secret_interception::SanitizedTurn, BridgeError> {
    live_turn::prepare_turn(core, session_id, text)
}

/// The webview's marks for one send, written to the latency ledger as a
/// `latency.client` row. Bounded and name-checked: a timing row is a few
/// numbers under short names, never free text from the page.
pub fn record_client_latency(
    core: &Arc<BridgeCore>,
    params: &wire::RecordClientLatencyParams,
) -> Result<(), BridgeError> {
    const MAX_STEPS: usize = 32;
    let is_name = |value: &str| {
        !value.is_empty() && value.len() <= 48 && value.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_' || byte == b'.')
    };
    if !matches!(params.flow.as_str(), "new_chat" | "send") {
        return Err(BridgeError::Invalid(format!("unknown latency flow {}", params.flow)));
    }
    if params.steps.len() > MAX_STEPS || !params.steps.iter().all(|step| is_name(&step.name)) {
        return Err(BridgeError::Invalid("latency steps must be at most 32 short snake_case names".into()));
    }
    let steps: Vec<serde_json::Value> = params
        .steps
        .iter()
        .map(|step| serde_json::json!([step.name, step.at_ms]))
        .collect();
    let body = serde_json::json!({ "flow": params.flow, "steps": steps });
    crate::latency::record(&core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner), "latency.client", &params.session_id, &body);
    Ok(())
}

pub fn send_turn(
    core: &Arc<BridgeCore>,
    session_id: String,
    text: String,
) -> Result<(), BridgeError> {
    live_turn::send_turn(core, session_id, text)
}

pub fn voice_capabilities(core: &Arc<BridgeCore>, params: wire::VoiceCapabilitiesParams) -> Result<wire::VoiceCapabilitiesResult, BridgeError> { crate::voice::capabilities(core, params) }
pub fn voice_start(core: &Arc<BridgeCore>, params: wire::VoiceStartParams) -> Result<wire::VoiceStartResult, BridgeError> { crate::voice::start(core, params) }
pub fn voice_append(core: &Arc<BridgeCore>, params: wire::VoiceAppendParams) -> Result<(), BridgeError> { crate::voice::append(core, params) }
pub fn voice_stop(core: &Arc<BridgeCore>, params: wire::VoiceStopParams) -> Result<(), BridgeError> { crate::voice::stop(core, params) }
pub fn voice_cancel(core: &Arc<BridgeCore>, params: wire::VoiceCancelParams) -> Result<(), BridgeError> { crate::voice::cancel(core, params) }

pub fn voice_local_status(core: &Arc<BridgeCore>) -> Result<wire::VoiceLocalStatusResult, BridgeError> {
    let cfg = core.voice.config.get();
    Ok(core.voice.local_install.status(&cfg.local_model_id))
}

pub fn voice_local_setup(core: &Arc<BridgeCore>, params: wire::VoiceLocalSetupParams) -> Result<wire::VoiceLocalStatusResult, BridgeError> {
    if !params.confirm_download {
        return Err(BridgeError::Invalid("Local dictation setup requires explicit download confirmation".into()));
    }
    let _admission = core.voice.admission.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let cfg = core.voice.config.get();
    let active_model_id = cfg.local_model_id.clone();
    let model_id = params.model_id.unwrap_or_else(|| active_model_id.clone());
    let weak_core = Arc::downgrade(core);
    let on_ready: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        if let Some(core) = weak_core.upgrade() {
            core.voice.refresh_local_provider();
        }
    });
    core.voice.local_install.start_setup(
        &model_id,
        &active_model_id,
        on_ready,
    )
}

pub fn voice_local_remove(core: &Arc<BridgeCore>, params: wire::VoiceLocalRemoveParams) -> Result<wire::VoiceLocalStatusResult, BridgeError> {
    if !params.confirm_removal {
        return Err(BridgeError::Invalid("Local dictation removal requires explicit confirmation".into()));
    }
    // Serialize the busy check and file removal with admitting a new take.
    let _admission = core.voice.admission.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let cfg = core.voice.config.get();
    core.voice.local_install.remove(
        params.model_id.as_deref(),
        &cfg.local_model_id,
        &core.voice.local,
    )
}

pub fn voice_local_prewarm(core: &Arc<BridgeCore>) -> Result<(), BridgeError> {
    if core.voice.config.get().provider == wire::VoiceProviderId::Local {
        core.voice.local.prewarm();
    }
    Ok(())
}

pub fn voice_config_get(core: &Arc<BridgeCore>) -> Result<wire::VoiceConfigResult, BridgeError> {
    Ok(crate::voice::build_config_result(core))
}

pub fn voice_config_update(
    core: &Arc<BridgeCore>,
    params: wire::VoiceConfigSetParams,
) -> Result<wire::VoiceConfigResult, BridgeError> {
    let _admission = core.voice.admission.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if core.voice.local.is_busy() || core.voice.cloud.is_busy() {
        return Err(BridgeError::Invalid(
            "Finish or cancel active dictation before changing voice settings".into(),
        ));
    }
    core.voice.config.update(params)?;
    core.voice.refresh_local_provider();
    Ok(crate::voice::build_config_result(core))
}

pub fn voice_cloud_key_set(
    core: &Arc<BridgeCore>,
    params: wire::VoiceCloudKeySetParams,
) -> Result<wire::VoiceConfigResult, BridgeError> {
    core.voice
        .config
        .set_cloud_api_key(params.provider, params.api_key.as_deref())?;
    Ok(crate::voice::build_config_result(core))
}

/// Submit user input and let Bridge decide what to do with it: start a turn,
/// steer the one already running, or durably queue it for the next phase
/// boundary. The disposition comes back so the client can say which happened.
pub fn submit_input(
    core: &Arc<BridgeCore>,
    session_id: String,
    text: String,
) -> Result<wire::SubmitInputResult, BridgeError> {
    live_turn::submit_input(core, session_id, text)
}

/// Same contract with pasted image attachments attached. Every image either
/// reaches a provider that supports them or the caller sees an explicit error.
pub fn submit_input_with_attachments(
    core: &Arc<BridgeCore>,
    session_id: String,
    text: String,
    attachments: Vec<wire::TurnImage>,
) -> Result<wire::SubmitInputResult, BridgeError> {
    live_turn::submit_input_with_attachments(core, session_id, text, attachments)
}

pub fn submit_input_with_preference(
    core: &Arc<BridgeCore>, session_id: String, text: String,
    attachments: Vec<wire::TurnImage>, preference: Option<wire::ActiveTurnInput>,
) -> Result<wire::SubmitInputResult, BridgeError> {
    live_turn::submit_input_with_preference(core, session_id, text, attachments, preference)
}

/// The same with other apps' windows attached (Appshots).
pub fn submit_input_with_windows(
    core: &Arc<BridgeCore>, session_id: String, text: String,
    attachments: Vec<wire::TurnImage>, windows: Vec<wire::TurnWindow>, preference: Option<wire::ActiveTurnInput>,
) -> Result<wire::SubmitInputResult, BridgeError> {
    live_turn::submit_input_with_windows(core, session_id, text, attachments, windows, preference)
}

/// Resolve and dispatch a leading `#agent` directive without starting or
/// steering the parent provider. The live-turn layer owns the lifecycle path.
pub fn dispatch_agent_shortcut(
    core: &Arc<BridgeCore>,
    session_id: String,
    token: String,
    objective: String,
) -> Result<wire::DispatchAgentShortcutResult, BridgeError> {
    live_turn::dispatch_agent_shortcut(core, session_id, token, objective)
}

pub fn compact_session(core: &Arc<BridgeCore>, session_id: &str) -> Result<(), BridgeError> {
    let prompt = core.begin_manual_compaction(session_id)?;
    match live_turn::send_internal_checkpoint_turn(core, session_id, &prompt) {
        Ok(()) => Ok(()),
        Err(error) => {
            // `begin_manual_compaction` already appended the request. Settle it
            // on delivery failure or every later retry sees a phantom pending
            // compaction and is refused forever.
            let attempt = compaction_controller::CompactionController::pending(
                &core.db.lock().unwrap(),
                session_id,
            )?
            .map_or(0, |pending| pending.attempt);
            let reason = format!("checkpoint turn could not start: {error}");
            compaction_controller::CompactionController::record_failure(
                &core.db.lock().unwrap(),
                session_id,
                &reason,
                attempt,
            )?;
            Err(BridgeError::Invalid(
                "Compaction could not start because the provider is unavailable. Your conversation history is intact; reconnect the provider and retry."
                    .into(),
            ))
        }
    }
}

pub fn search_session_entries(
    core: &Arc<BridgeCore>,
    session_id: &str,
    query: &str,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<bridge_protocol::messages::SearchSessionEntriesResult, BridgeError> {
    let db = core.db.lock().unwrap();
    session_recall::search_page(&db, session_id, query, limit, offset)
}

/// Find a chat across every chat. Index only unless `deep` is set and the
/// index is unsure; the model stage, when it runs, blocks for seconds.
pub fn search_chats(
    core: &Arc<BridgeCore>,
    params: &wire::SearchChatsParams,
) -> Result<wire::SearchChatsResult, BridgeError> {
    crate::chat_search::search(core, params)
}

pub fn get_chat_search_settings(core: &Arc<BridgeCore>) -> Result<wire::ChatSearchSettings, BridgeError> {
    crate::chat_search::settings::load(&core.db.lock().unwrap())
}

pub fn save_chat_search_settings(
    core: &Arc<BridgeCore>,
    params: &wire::SaveChatSearchSettingsParams,
) -> Result<wire::ChatSearchSettings, BridgeError> {
    crate::chat_search::settings::save(&core.db.lock().unwrap(), params)
}

/// Write one session's durable record out as JSONL.
///
/// The data directory is derived from the database path rather than carried
/// separately, so an export can never land beside a different database than
/// the one it was read from.
pub fn export_session_transcript(
    core: &Arc<BridgeCore>,
    session_id: &str,
    scope: Option<bridge_protocol::messages::TranscriptExportScope>,
    include_hidden: Option<bool>,
    destination_path: Option<&str>,
) -> Result<bridge_protocol::messages::ExportSessionTranscriptResult, BridgeError> {
    let data_dir = core
        .database_path
        .parent()
        .ok_or_else(|| BridgeError::Invalid("the data directory has no parent".into()))?
        .to_path_buf();
    let db = core.db.lock().unwrap();
    crate::transcript_export::export(
        &db,
        &data_dir,
        session_id,
        scope.unwrap_or_default(),
        include_hidden.unwrap_or(true),
        destination_path,
    )
}

pub fn save_memory_record(
    core: &Arc<BridgeCore>,
    body: &str,
    kind: Option<&str>,
    session_id: Option<&str>,
) -> Result<bridge_protocol::messages::MemoryRecord, BridgeError> {
    let record = {
        let db = core.db.lock().unwrap();
        memory_ledger::save(&db, body, kind, session_id)?
    };
    core.events.publish(CoreEvent::MemoryChanged {
        scope_key: record.scope_key.clone(),
    });
    crate::cloud_sync::notify_local_change(core);
    Ok(record)
}

pub fn list_memory_records(
    core: &Arc<BridgeCore>,
    scope_key: &str,
    layer: Option<&str>,
    status: Option<&str>,
    cursor: Option<&str>,
    limit: Option<u32>,
) -> Result<bridge_protocol::messages::ListMemoryRecordsResult, BridgeError> {
    let db = core.db.lock().unwrap();
    memory_ledger::list_layer_page(&db, scope_key, layer, status, cursor, limit)
}

pub fn list_taste_rules(
    core: &Arc<BridgeCore>,
    status: Option<&str>,
) -> Result<bridge_protocol::messages::ListTasteRulesResult, BridgeError> {
    let db = core.db.lock().unwrap();
    let mut never_used: Vec<String> = crate::taste::score::never_used(&db)?.into_iter().collect();
    never_used.sort();
    let personal = memory_ledger::list_taste(&db, status)?;
    let rules = crate::cloud_sync::effective::effective_taste_rules(&db, personal, status)?;
    Ok(bridge_protocol::messages::ListTasteRulesResult { rules, never_used })
}

/// The checkouts of a repository Bridge knows, and the one to use.
fn taste_checkout(
    core: &Arc<BridgeCore>,
    scope_key: &str,
    wanted: Option<&str>,
) -> Result<(Vec<bridge_protocol::messages::TasteCheckout>, bridge_protocol::messages::TasteCheckout), BridgeError> {
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let scope = memory_ledger::parse_scope_key(scope_key)?;
    let workspaces: Vec<(String, String, String)> = {
        let mut statement = db.prepare("SELECT id, title, path FROM workspaces ORDER BY created_at, id")?;
        let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        rows.collect::<Result<_, _>>()?
    };
    let mut checkouts = Vec::new();
    for (id, title, path) in workspaces {
        if crate::taste::repository::scope_of_workspace(&db, &id)?.as_deref() == Some(scope.as_str()) {
            checkouts.push(bridge_protocol::messages::TasteCheckout { workspace_id: id, title, path });
        }
    }
    let chosen = match wanted {
        Some(id) => checkouts.iter().find(|checkout| checkout.workspace_id == id).cloned(),
        None => checkouts.first().cloned(),
    }
    .ok_or_else(|| {
        BridgeError::Invalid(format!(
            "Bridge has no checkout of {} to write to. Open the repository as a project first.",
            scope.trim_start_matches("project:")
        ))
    })?;
    Ok((checkouts, chosen))
}

pub fn export_taste_rules(
    core: &Arc<BridgeCore>,
    params: &bridge_protocol::messages::ExportTasteRulesParams,
) -> Result<bridge_protocol::messages::ExportTasteRulesResult, BridgeError> {
    use crate::taste::export::{export, Target};
    let targets: Vec<Target> = match &params.targets {
        None => Target::ALL.to_vec(),
        Some(names) => names
            .iter()
            .map(|name| Target::parse(name).ok_or_else(|| BridgeError::Invalid(format!("'{name}' is not a file taste rules go to."))))
            .collect::<Result<_, _>>()?,
    };
    let (checkouts, chosen) = taste_checkout(core, &params.scope_key, params.workspace_id.as_deref())?;
    let root = if params.write { locked_workspace_path(core, &chosen.workspace_id)? } else { chosen.path.clone() };
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let files = export(&db, &memory_ledger::parse_scope_key(&params.scope_key)?, std::path::Path::new(&root), &targets, params.write)?
        .into_iter()
        .map(|change| bridge_protocol::messages::TasteFileChange { path: change.path, before: change.before, after: change.after, changed: change.changed })
        .collect();
    Ok(bridge_protocol::messages::ExportTasteRulesResult { checkouts, workspace_id: chosen.workspace_id, files })
}

pub fn import_taste_rules(
    core: &Arc<BridgeCore>,
    params: &bridge_protocol::messages::ImportTasteRulesParams,
) -> Result<bridge_protocol::messages::ImportTasteRulesResult, BridgeError> {
    let (checkouts, chosen) = taste_checkout(core, &params.scope_key, params.workspace_id.as_deref())?;
    let scope = memory_ledger::parse_scope_key(&params.scope_key)?;
    let plan = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        crate::taste::export::import(&db, &scope, std::path::Path::new(&chosen.path), params.apply)?
    };
    if params.apply {
        core.events.publish(CoreEvent::MemoryChanged { scope_key: scope });
        crate::cloud_sync::notify_local_change(core);
    }
    Ok(bridge_protocol::messages::ImportTasteRulesResult {
        checkouts,
        workspace_id: chosen.workspace_id,
        added: plan.added,
        updated: plan.updated.into_iter().map(|(record_id, body)| bridge_protocol::messages::TasteRuleUpdate { record_id, body }).collect(),
        missing: plan.missing,
    })
}

fn permission_suggestion_list(db: &rusqlite::Connection) -> Result<wire::PermissionSuggestionList, BridgeError> {
    let suggestions = crate::taste::permissions::suggestions(db, chrono::Utc::now())?
        .into_iter()
        .map(|found| wire::PermissionSuggestion {
            key: found.key,
            scope_key: found.scope_key,
            tool: found.tool,
            pattern: found.pattern,
            verdict: found.verdict,
            count: found.count.min(u32::MAX as usize) as u32,
            sessions: found.sessions.min(u32::MAX as usize) as u32,
            last_at: found.last_at,
        })
        .collect();
    Ok(wire::PermissionSuggestionList { suggestions })
}

pub fn list_permission_suggestions(core: &Arc<BridgeCore>) -> Result<wire::PermissionSuggestionList, BridgeError> {
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    permission_suggestion_list(&db)
}

pub fn dismiss_permission_suggestion(core: &Arc<BridgeCore>, key: &str) -> Result<wire::PermissionSuggestionList, BridgeError> {
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    crate::taste::permissions::dismiss(&db, key, chrono::Utc::now())?;
    permission_suggestion_list(&db)
}

pub fn set_taste_rule_state(
    core: &Arc<BridgeCore>,
    params: &bridge_protocol::messages::SetTasteRuleStateParams,
) -> Result<bridge_protocol::messages::MemoryRecord, BridgeError> {
    if let Some(record) = crate::cloud_sync::orgs::edit_shared_taste(
        core, &params.record_id, crate::cloud_sync::orgs::SharedTasteEdit::State { status: params.state.as_deref(), pinned: params.pinned },
    )? {
        return Ok(record);
    }
    let record = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        crate::taste::score::set_state(&db, params.record_id.trim(), params.state.as_deref(), params.pinned)?;
        memory_ledger::load_record(&db, params.record_id.trim())?
            .ok_or_else(|| BridgeError::Invalid("The rule vanished.".into()))?
    };
    core.events.publish(CoreEvent::MemoryChanged { scope_key: record.scope_key.clone() });
    crate::cloud_sync::notify_local_change(core);
    Ok(record)
}

pub fn get_taste_evidence(
    core: &Arc<BridgeCore>,
    record_id: &str,
) -> Result<bridge_protocol::messages::TasteEvidence, BridgeError> {
    let db = core.db.lock().unwrap();
    memory_ledger::taste_evidence(&db, record_id.trim())
}

pub fn add_taste_rule(
    core: &Arc<BridgeCore>,
    params: &bridge_protocol::messages::AddTasteRuleParams,
) -> Result<bridge_protocol::messages::MemoryRecord, BridgeError> {
    let record = {
        let db = core.db.lock().unwrap();
        memory_ledger::save_taste_rule(&db, &params.scope_key, &params.kind, &params.body, params.path_globs.as_deref())?
    };
    core.events.publish(CoreEvent::MemoryChanged { scope_key: record.scope_key.clone() });
    crate::cloud_sync::notify_local_change(core);
    Ok(record)
}

pub fn delete_memory_record(
    core: &Arc<BridgeCore>,
    record_id: &str,
) -> Result<bridge_protocol::messages::MemoryRecord, BridgeError> {
    if let Some(record) = crate::cloud_sync::orgs::edit_shared_taste(
        core, record_id, crate::cloud_sync::orgs::SharedTasteEdit::Delete,
    )? {
        return Ok(record);
    }
    let record = {
        let db = core.db.lock().unwrap();
        memory_ledger::forget(&db, record_id)?
    };
    core.events.publish(CoreEvent::MemoryChanged {
        scope_key: record.scope_key.clone(),
    });
    crate::cloud_sync::notify_local_change(core);
    Ok(record)
}

pub fn supersede_memory_record(
    core: &Arc<BridgeCore>,
    record_id: &str,
    body: &str,
    kind: Option<&str>,
) -> Result<bridge_protocol::messages::MemoryRecord, BridgeError> {
    if let Some(record) = crate::cloud_sync::orgs::edit_shared_taste(
        core, record_id, crate::cloud_sync::orgs::SharedTasteEdit::Body { body, kind },
    )? {
        return Ok(record);
    }
    let record = {
        let db = core.db.lock().unwrap();
        memory_ledger::supersede(&db, record_id, body, kind)?
    };
    core.events.publish(CoreEvent::MemoryChanged {
        scope_key: record.scope_key.clone(),
    });
    crate::cloud_sync::notify_local_change(core);
    Ok(record)
}

pub fn approve_memory_record(
    core: &Arc<BridgeCore>,
    record_id: &str,
) -> Result<bridge_protocol::messages::MemoryRecord, BridgeError> {
    let record = {
        let db = core.db.lock().unwrap();
        memory_ledger::approve(&db, record_id)?
    };
    core.events.publish(CoreEvent::MemoryChanged {
        scope_key: record.scope_key.clone(),
    });
    crate::cloud_sync::notify_local_change(core);
    Ok(record)
}

pub fn reject_memory_record(
    core: &Arc<BridgeCore>,
    record_id: &str,
) -> Result<bridge_protocol::messages::MemoryRecord, BridgeError> {
    let record = {
        let db = core.db.lock().unwrap();
        memory_ledger::reject(&db, record_id)?
    };
    core.events.publish(CoreEvent::MemoryChanged {
        scope_key: record.scope_key.clone(),
    });
    Ok(record)
}

/// Many review decisions, one transaction and one change event, so a client
/// reloads once rather than once per record.
pub fn review_memory_records(
    core: &Arc<BridgeCore>,
    scope_key: &str,
    approve: &[String],
    reject: &[String],
) -> Result<bridge_protocol::messages::ReviewMemoryRecordsResult, BridgeError> {
    let result = {
        let db = core.db.lock().unwrap();
        memory_ledger::review_batch(&db, scope_key, approve, reject)?
    };
    if !result.approved.is_empty() || !result.rejected.is_empty() {
        core.events.publish(CoreEvent::MemoryChanged {
            scope_key: result.scope_key.clone(),
        });
        crate::cloud_sync::notify_local_change(core);
    }
    Ok(result)
}

/// The memory model's harness and model, mirrored onto the deprecated
/// `harness` and `model` fields of the per-job settings.
fn memory_model_mirror(
    core: &Arc<BridgeCore>,
    db: &rusqlite::Connection,
) -> Result<(Option<String>, Option<String>), BridgeError> {
    let memory = crate::memory_model::resolve(db, &core.adapter_registry)?;
    Ok(match crate::memory_model::profile(&memory) {
        Some((harness, model)) => (Some(harness), model),
        None => (None, None),
    })
}

fn extraction_settings_wire(
    core: &Arc<BridgeCore>,
    db: &rusqlite::Connection,
    settings: crate::memory_extraction::ExtractionSettings,
) -> Result<wire::MemoryExtractionSettings, BridgeError> {
    let (harness, model) = memory_model_mirror(core, db)?;
    let last_run = crate::memory_extraction::last_run(db, &settings.scope_key)?.map(|run| {
        wire::MemoryExtractionRun {
            status: run.status,
            proposal_count: run.proposal_count,
            known_count: run.known_count,
            observed_tokens: run.observed_tokens,
            spend_microusd: run.spend_microusd,
            detail: run.detail,
            updated_at: run.updated_at,
        }
    });
    Ok(wire::MemoryExtractionSettings {
        scope_key: settings.scope_key,
        mode: settings.mode,
        harness,
        model,
        last_run,
    })
}

pub fn get_extraction_settings(
    core: &Arc<BridgeCore>,
) -> Result<wire::MemoryExtractionSettings, BridgeError> {
    let db = core.db.lock().unwrap();
    let settings =
        crate::memory_extraction::settings(&db, memory_ledger::account_memory_scope())?;
    extraction_settings_wire(core, &db, settings)
}

/// The wire's `harness` and `model` are deprecated and not taken here: what an
/// extraction runs on is `memory/set_memory_model`.
pub fn update_extraction_settings(
    core: &Arc<BridgeCore>,
    mode: &str,
) -> Result<wire::MemoryExtractionSettings, BridgeError> {
    let db = core.db.lock().unwrap();
    let settings = crate::memory_extraction::update_settings(
        &db,
        memory_ledger::account_memory_scope(),
        mode,
    )?;
    extraction_settings_wire(core, &db, settings)
}

pub fn get_retention_settings(core: &Arc<BridgeCore>) -> Result<wire::MemoryRetentionSettings, BridgeError> {
    let db = lock_db(core);
    crate::memory_retention::wire(&db)
}

pub fn set_retention_settings(
    core: &Arc<BridgeCore>,
    proposal_ttl_days: i64,
    retire_unused_after_days: Option<i64>,
    max_proposals: Option<i64>,
) -> Result<wire::MemoryRetentionSettings, BridgeError> {
    let settings = {
        let db = lock_db(core);
        crate::memory_retention::update_settings(&db, proposal_ttl_days, retire_unused_after_days, max_proposals)?;
        crate::memory_retention::wire(&db)?
    };
    core.events.publish(CoreEvent::MemoryChanged {
        scope_key: memory_ledger::account_memory_scope().to_string(),
    });
    Ok(settings)
}

pub fn restore_memory_record(
    core: &Arc<BridgeCore>,
    record_id: &str,
) -> Result<wire::MemoryRecord, BridgeError> {
    let record = {
        let db = lock_db(core);
        crate::memory_retention::restore(&db, record_id)?
    };
    core.events.publish(CoreEvent::MemoryChanged {
        scope_key: record.scope_key.clone(),
    });
    crate::cloud_sync::notify_local_change(core);
    Ok(record)
}

/// The projects a memory can be about, with how many each holds.
pub fn list_memory_projects(core: &Arc<BridgeCore>) -> Result<wire::ListMemoryProjectsResult, BridgeError> {
    core.with_read(crate::knowledge::list_projects)
}

/// Move a memory between About you and a project. Both shelves changed, so
/// both are announced.
pub fn move_memory_record(
    core: &Arc<BridgeCore>,
    record_id: &str,
    scope_key: &str,
) -> Result<wire::MemoryRecord, BridgeError> {
    let (from, record) = {
        let db = lock_db(core);
        let from = memory_ledger::load_record(&db, record_id.trim())?.map(|record| record.scope_key);
        (from, crate::knowledge::move_record(&db, record_id, scope_key)?)
    };
    for scope_key in from.into_iter().chain([record.scope_key.clone()]) {
        core.events.publish(CoreEvent::MemoryChanged { scope_key });
    }
    crate::cloud_sync::notify_local_change(core);
    Ok(record)
}

/// Read one chat for memory and taste now. Answers as the reading starts.
/// `rest_of` names a finished reading to go on from.
pub fn learn_from_chat(core: &Arc<BridgeCore>, session_id: &str, rest_of: Option<&str>) -> Result<wire::ChatLearning, BridgeError> {
    crate::memory_learn::start(core, session_id.trim(), rest_of.map(str::trim))
}

pub fn get_chat_learning(core: &Arc<BridgeCore>, run_id: &str) -> Result<wire::ChatLearning, BridgeError> {
    core.with_read(|db| crate::memory_learn::learning(db, run_id.trim()))
}

pub fn get_memory_model(core: &Arc<BridgeCore>) -> Result<wire::MemoryModelSettings, BridgeError> {
    let db = lock_db(core);
    crate::memory_model::resolve(&db, &core.adapter_registry)
}

/// Both a harness and a model pin the memory model; neither clears the pin.
/// The next extraction and consolidation run on the answer.
///
/// The one write path, for the Memory page, the daemon and the settings tool
/// alike. A pin is checked against the registry the way a new-chat default is
/// (registered, available, turned on, and a model it lists as available and
/// compatible) before anything is stored, so a refusal keeps the old pin. Every
/// open Memory screen hears about the change once the lock is released.
pub fn set_memory_model(
    core: &Arc<BridgeCore>,
    harness: Option<&str>,
    model: Option<&str>,
) -> Result<wire::MemoryModelSettings, BridgeError> {
    let settings = {
        let db = lock_db(core);
        let trimmed = |value: Option<&str>| value.map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned);
        if let (Some(harness), Some(model)) = (trimmed(harness), trimmed(model)) {
            crate::chat_defaults::validate_model(
                &wire::ChatModelChoice { harness, model: Some(model), account: None },
                None,
                &core.adapter_registry.descriptors(),
                &db,
            )?;
        }
        crate::memory_model::set(&db, harness, model)?;
        crate::memory_model::resolve(&db, &core.adapter_registry)?
    };
    core.events.publish(CoreEvent::MemoryChanged {
        scope_key: memory_ledger::account_memory_scope().to_string(),
    });
    Ok(settings)
}

fn consolidation_settings_wire(
    core: &Arc<BridgeCore>,
    db: &rusqlite::Connection,
    settings: crate::memory_consolidation::ConsolidationSettings,
) -> Result<wire::MemoryConsolidationSettings, BridgeError> {
    let (harness, model) = memory_model_mirror(core, db)?;
    let last_run = crate::memory_consolidation::last_run(db, &settings.scope_key)?.map(|run| {
        wire::MemoryConsolidationRun {
            id: Some(run.id),
            trigger: run.trigger,
            status: run.status,
            applied_count: run.applied_count,
            refused_count: run.refused_count,
            observed_tokens: run.observed_tokens,
            spend_microusd: run.spend_microusd,
            detail: run.detail,
            updated_at: run.updated_at,
        }
    });
    let held_records = crate::memory_consolidation::held_records(db, &settings.scope_key)?;
    Ok(wire::MemoryConsolidationSettings {
        scope_key: settings.scope_key,
        mode: settings.mode,
        harness,
        model,
        max_records: settings.max_records,
        allow_removal: settings.allow_removal,
        debounce_seconds: settings.debounce_seconds,
        dream_hour: settings.dream_hour,
        held_records,
        last_run,
    })
}

pub fn get_recall_stats(core: &Arc<BridgeCore>) -> Result<wire::MemoryRecallStats, BridgeError> {
    crate::memory_activity::recall_stats(&core.db.lock().unwrap(), memory_ledger::account_memory_scope())
}

pub fn get_activity_log(core: &Arc<BridgeCore>) -> Result<wire::MemoryActivityLog, BridgeError> {
    crate::memory_activity::activity_log(&core.db.lock().unwrap(), memory_ledger::account_memory_scope())
}

/// The Memory Insights tab: the stored report, or a fresh one from a headless
/// harness turn. Blocking and bounded like `usage_insights`.
pub fn get_memory_insights(
    core: &Arc<BridgeCore>,
    params: &wire::GetInsightsParams,
) -> Result<wire::MemoryInsightsResult, BridgeError> {
    crate::memory_insights::insights(core, params)
}

pub fn get_consolidation_settings(
    core: &Arc<BridgeCore>,
) -> Result<wire::MemoryConsolidationSettings, BridgeError> {
    let db = core.db.lock().unwrap();
    let settings =
        crate::memory_consolidation::settings(&db, memory_ledger::account_memory_scope())?;
    consolidation_settings_wire(core, &db, settings)
}

/// The wire's `harness` and `model` are deprecated and not taken here: what a
/// consolidation runs on is `memory/set_memory_model`.
pub fn update_consolidation_settings(
    core: &Arc<BridgeCore>,
    mode: &str,
    max_records: Option<i64>,
    allow_removal: Option<bool>,
    debounce_seconds: Option<i64>,
    dream_hour: Option<i64>,
) -> Result<wire::MemoryConsolidationSettings, BridgeError> {
    let wire = {
        let db = lock_db(core);
        // The hour is checked first, so a bad hour changes nothing at all.
        if let Some(hour) = dream_hour {
            if !(0..=23).contains(&hour) {
                return Err(BridgeError::Invalid(format!("The dream hour is a local hour from 0 to 23, not {hour}.")));
            }
        }
        let mut settings = crate::memory_consolidation::update_settings(
            &db,
            memory_ledger::account_memory_scope(),
            mode,
            max_records,
            allow_removal,
            debounce_seconds,
        )?;
        if let Some(hour) = dream_hour {
            settings = crate::memory_consolidation::update_dream_hour(&db, hour)?;
        }
        consolidation_settings_wire(core, &db, settings)?
    };
    core.events.publish(CoreEvent::MemoryChanged {
        scope_key: memory_ledger::account_memory_scope().to_string(),
    });
    Ok(wire)
}

/// "Dream now": queue a dream due at once on the memory model. The host's
/// maintenance loop runs it on its next tick.
pub fn start_dream(core: &Arc<BridgeCore>) -> Result<wire::MemoryDreamStarted, BridgeError> {
    let started = {
        let db = lock_db(core);
        let memory = crate::memory_model::resolve(&db, &core.adapter_registry)?;
        crate::memory_consolidation::start_dream(&db, chrono::Utc::now(), &memory)?
    };
    core.events.publish(CoreEvent::MemoryChanged {
        scope_key: memory_ledger::account_memory_scope().to_string(),
    });
    Ok(wire::MemoryDreamStarted { run_id: started.0, already_open: started.1 })
}

pub fn get_dream_report(core: &Arc<BridgeCore>, run_id: &str) -> Result<wire::MemoryDreamReport, BridgeError> {
    Ok(crate::memory_dream::read_dream(&lock_db(core), run_id)?.wire())
}

/// Undo one change of a settled dream. Every open Memory screen hears about
/// it once the store lock is released.
pub fn undo_dream_operation(
    core: &Arc<BridgeCore>,
    run_id: &str,
    op_index: i64,
) -> Result<wire::MemoryDreamUndoResult, BridgeError> {
    let index = usize::try_from(op_index)
        .map_err(|_| BridgeError::Invalid(format!("A change index is never negative, not {op_index}.")))?;
    let stored = crate::memory_dream::undo_operation(&lock_db(core), run_id, index, chrono::Utc::now())?;
    core.events.publish(CoreEvent::MemoryChanged {
        scope_key: memory_ledger::account_memory_scope().to_string(),
    });
    crate::cloud_sync::notify_local_change(core);
    Ok(wire::MemoryDreamUndoResult { report: stored.wire(), skipped: Vec::new() })
}

/// Undo every change of a settled dream that can still be undone.
pub fn undo_dream(core: &Arc<BridgeCore>, run_id: &str) -> Result<wire::MemoryDreamUndoResult, BridgeError> {
    let (stored, skipped) = crate::memory_dream::undo_dream(&lock_db(core), run_id, chrono::Utc::now())?;
    core.events.publish(CoreEvent::MemoryChanged {
        scope_key: memory_ledger::account_memory_scope().to_string(),
    });
    crate::cloud_sync::notify_local_change(core);
    Ok(wire::MemoryDreamUndoResult {
        report: stored.wire(),
        skipped: skipped
            .into_iter()
            .map(|(index, reason)| wire::MemoryDreamSkip { index: index as i64, reason })
            .collect(),
    })
}

/// Saved memories that may not be worth keeping. A read: only the person
/// clears them.
pub fn get_cleanup_suggestions(core: &Arc<BridgeCore>) -> Result<wire::MemoryCleanupSuggestions, BridgeError> {
    crate::memory_cleanup::wire(&lock_db(core))
}

pub fn clean_up(
    core: &Arc<BridgeCore>,
    retire: &[String],
    keep: &[String],
) -> Result<wire::MemoryCleanUpResult, BridgeError> {
    let result = crate::memory_cleanup::clean_up(&lock_db(core), retire, keep, chrono::Utc::now())?;
    if !result.retired.is_empty() || !result.kept.is_empty() {
        core.events.publish(CoreEvent::MemoryChanged {
            scope_key: memory_ledger::account_memory_scope().to_string(),
        });
        crate::cloud_sync::notify_local_change(core);
    }
    Ok(result)
}

pub fn get_topics(core: &Arc<BridgeCore>) -> Result<wire::MemoryTopics, BridgeError> {
    crate::memory_topics::wire(&lock_db(core))
}

pub fn get_memory_sources(core: &Arc<BridgeCore>) -> Result<wire::MemorySources, BridgeError> {
    crate::memory_story::sources(&lock_db(core))
}

pub fn get_memory_story(core: &Arc<BridgeCore>, record_id: &str) -> Result<wire::MemoryStory, BridgeError> {
    crate::memory_story::story(&lock_db(core), record_id)
}

pub fn get_new_chat_memories(core: &Arc<BridgeCore>) -> Result<wire::NewChatMemories, BridgeError> {
    crate::memory_story::new_chat(&lock_db(core))
}

/// The scope as it stood at one instant. History is a read, never a rewrite:
/// nothing here reopens a closed interval or resurrects a tombstoned record.
pub fn list_memory_records_as_of(
    core: &Arc<BridgeCore>,
    scope_key: &str,
    at: &str,
) -> Result<bridge_protocol::messages::ListMemoryRecordsResult, BridgeError> {
    let at = chrono::DateTime::parse_from_rfc3339(at.trim())
        .map_err(|error| {
            BridgeError::Invalid(format!("'{at}' is not an RFC 3339 instant: {error}"))
        })?
        .with_timezone(&chrono::Utc);
    let db = core.db.lock().unwrap();
    memory_ledger::list_as_of(&db, scope_key, at)
}

pub fn get_memory_injection(
    core: &Arc<BridgeCore>,
) -> Result<wire::MemoryInjectionSettings, BridgeError> {
    let db = core.db.lock().unwrap();
    Ok(wire::MemoryInjectionSettings {
        scope_key: memory_ledger::account_memory_scope().to_string(),
        enabled: crate::memory_packet::injection_enabled(&db, memory_ledger::account_memory_scope())?,
    })
}

pub fn set_memory_injection(
    core: &Arc<BridgeCore>,
    enabled: bool,
) -> Result<wire::MemoryInjectionSettings, BridgeError> {
    let db = core.db.lock().unwrap();
    let enabled =
        crate::memory_packet::set_injection(&db, memory_ledger::account_memory_scope(), enabled)?;
    Ok(wire::MemoryInjectionSettings {
        scope_key: memory_ledger::account_memory_scope().to_string(),
        enabled,
    })
}

pub fn get_packet_audit(
    core: &Arc<BridgeCore>,
    session_id: &str,
) -> Result<wire::MemoryPacketAudit, BridgeError> {
    let db = core.db.lock().unwrap();
    let audit = crate::memory_packet::latest_audit(&db, session_id)?;
    Ok(match audit {
        None => wire::MemoryPacketAudit {
            session_id: session_id.to_string(),
            selected: Vec::new(),
            token_estimate: 0,
            created_at: None,
        },
        Some(audit) => wire::MemoryPacketAudit {
            session_id: session_id.to_string(),
            selected: audit
                .selected
                .into_iter()
                .map(|item| wire::MemoryPacketItem {
                    record_id: item.record_id,
                    body: item.body,
                    kind: item.kind,
                    reason: item.reason,
                })
                .collect(),
            token_estimate: audit.token_estimate,
            created_at: Some(audit.created_at),
        },
    })
}

/// What memory exists here, so the UI can be honest about what it does not
/// own. The provider half is derived from the slash catalog: an unavailable
/// adapter contributes nothing, and no harness name is compared in this body.
pub fn get_memory_capabilities(
    core: &Arc<BridgeCore>,
) -> Result<wire::MemoryCapabilities, BridgeError> {
    let provider_native = slash::provider_memory_commands(&available_adapter_ids(core))
        .into_iter()
        .map(|command| wire::ProviderMemoryCommand {
            harness: command.harness,
            command: command.name,
            description: command.description,
        })
        .collect();
    Ok(wire::MemoryCapabilities {
        ledger: wire::MemoryLedgerCapability {
            exists: true,
            scope_key: wire::ACCOUNT_MEMORY_SCOPE.to_string(),
            max_body_chars: wire::MAX_MEMORY_BODY_CHARS as u32,
            kinds: wire::MEMORY_KINDS.iter().map(|kind| kind.to_string()).collect(),
        },
        provider_native,
    })
}

/// Run a finished worker's objective again because the user asked. Goes through
/// the ordinary launch path, so every policy limit applies as it did the first
/// time.
pub fn retry_worker_task(
    core: &Arc<BridgeCore>,
    child_session_id: &str,
) -> Result<(), BridgeError> {
    live_turn::retry_worker_task(core, child_session_id)
}

pub fn interrupt_turn(core: &Arc<BridgeCore>, session_id: &str) -> Result<(), BridgeError> {
    live_turn::cancel_visible_turn(core, session_id)
}

/// Refresh subscription usage for every provider, independent of which session
/// is on screen. Results are broadcast on the `account-usage` channel.
pub fn refresh_account_usage(core: &Arc<BridgeCore>) -> Result<(), BridgeError> {
    core.refresh_account_usage()
}

pub fn stop_session(
    core: &Arc<BridgeCore>,
    session_id: String,
) -> Result<BridgeState, BridgeError> {
    live_turn::stop_session(core, session_id)
}

// --- approvals ---------------------------------------------------------------

pub fn resolve_approval(
    core: &Arc<BridgeCore>,
    session_id: &str,
    event_id: i64,
    decision: &str,
    option_id: Option<&str>,
) -> Result<wire::InteractionResolutionResult, BridgeError> {
    let kind: String = core.db.lock().unwrap().query_row(
        "SELECT kind FROM session_entries WHERE session_id=?1 AND sequence=?2",
        params![session_id, event_id],
        |row| row.get(0),
    )?;
    match kind.as_str() {
        "permission.requested" => resolve_provider_permission(
            core,
            session_id,
            event_id,
            Some(decision),
            option_id,
            "human",
            None,
        ),
        "question.requested" => Err(BridgeError::Invalid(
            "This interaction is a question; answer it through the question reply channel".into(),
        )),
        // Host-side delegation authorization predates provider interactions
        // and has no provider response to deduplicate. Keep its existing
        // transaction, but return the same typed command result.
        "approval.requested" => {
            let prompt_proposal = {
                let db = core.db.lock().unwrap();
                let payload: String = db.query_row(
                    "SELECT payload FROM session_entries WHERE session_id=?1 AND sequence=?2",
                    params![session_id, event_id], |row| row.get(0),
                )?;
                let payload: Value = serde_json::from_str(&payload)
                    .map_err(|error| BridgeError::Invalid(format!("Approval metadata is invalid: {error}")))?;
                if payload["approvalType"] == "prompt_mutation" {
                    Some(payload["proposalId"].as_str().ok_or_else(||
                        BridgeError::Invalid("Prompt approval has no proposal id".into()))?.to_owned())
                } else { None }
            };
            if let Some(proposal_id) = prompt_proposal {
                return resolve_prompt_mutation_approval(core, session_id, event_id, &proposal_id, decision);
            }
            resolve_legacy_approval(core, session_id, event_id, decision)?;
            Ok(interaction_result(
                wire::InteractionResolutionDisposition::Resolved,
                "permission",
                decision_status(decision),
                "human",
                decision,
                None,
            ))
        }
        _ => Err(BridgeError::Invalid(
            "The requested event is not a permission interaction".into(),
        )),
    }
}

fn resolve_prompt_mutation_approval(
    core: &Arc<BridgeCore>, session_id: &str, event_id: i64, proposal_id: &str, decision: &str,
) -> Result<wire::InteractionResolutionResult, BridgeError> {
    if !matches!(decision, "accept" | "decline" | "cancel") {
        return Err(BridgeError::Invalid("Prompt changes require an explicit decision for this exact change; session approval is unavailable".into()));
    }
    let resolved = {
        let db = core.db.lock().unwrap();
        let proposal = crate::prompt_mutations::get(&db, proposal_id)?
            .ok_or_else(|| BridgeError::Invalid("Prompt proposal no longer exists".into()))?;
        if proposal.approval_session_id != session_id || proposal.approval_event_id != event_id {
            return Err(BridgeError::Invalid("This approval does not belong to the prompt proposal".into()));
        }
        crate::prompt_mutations::resolve(&db, proposal_id, decision == "accept")?
    };
    let status = resolved.status.as_str();
    let reason = live_turn::prompt_mutation_outcome_reason(status);
    // The durable queue receipt makes this safe on a repeated decision and
    // lets a retry deliver an outcome whose first post-commit enqueue failed.
    live_turn::queue_prompt_mutation_feedback(core, &resolved.proposal.actor_session_id,
        Some(proposal_id), status, reason, None);
    live_turn::notify_parent_prompt_mutation_resolved(core, &resolved.proposal.actor_session_id,
        proposal_id, status);
    core.events.publish(CoreEvent::StateChanged);
    Ok(interaction_result(
        if resolved.already_resolved { wire::InteractionResolutionDisposition::AlreadyResolved }
        else { wire::InteractionResolutionDisposition::Resolved },
        "permission", status, "human", status, Some(reason),
    ))
}

fn resolve_legacy_approval(
    core: &Arc<BridgeCore>,
    session_id: &str,
    event_id: i64,
    decision: &str,
) -> Result<(), BridgeError> {
    if !matches!(
        decision,
        "accept" | "acceptForSession" | "decline" | "cancel"
    ) {
        return Err(BridgeError::Invalid("Unsupported approval decision".into()));
    }
    let db = core.db.lock().unwrap();
    let (data, adapter_id): (String, String) = db.query_row(
        "SELECT e.payload,s.harness FROM session_entries e
         JOIN sessions s ON s.id=e.session_id
         WHERE e.session_id=?1 AND e.sequence=?2 AND e.kind='approval.requested'",
        params![session_id, event_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let data: Value = serde_json::from_str(&data)
        .map_err(|e| BridgeError::Invalid(format!("Approval metadata is invalid: {e}")))?;
    // Two storage shapes reach this reader: adapter approvals persist through
    // the agent-event envelope (details nested under `data`), while policy
    // approvals are typed forest entries with top-level fields. Look in the
    // envelope's `data` first and fall back to the top level.
    let detail = |name: &str| {
        data.get("data")
            .and_then(|nested| nested.get(name))
            .or_else(|| data.get(name))
            .cloned()
    };
    if detail("approvalType").as_ref().and_then(Value::as_str) == Some("delegation_path_scope") {
        let resolved = live_turn::resolve_policy_delegation_approval(
            &db, session_id, event_id, decision, &data,
        )?;
        drop(db);
        if !resolved.accepted {
            live_turn::report_delegation_approval_declined(
                core,
                session_id,
                &resolved.turn_id,
                &resolved.approval_id,
                decision,
                &resolved.request,
            );
            return Ok(());
        }
        match live_turn::launch_worker_outcome(
            core,
            session_id,
            &resolved.turn_id,
            &resolved.request,
            true,
        ) {
            live_turn::WorkerLaunchOutcome::Launched(child_session_id) => {
                live_turn::report_approved_launch_adopted(
                    core,
                    session_id,
                    &resolved.turn_id,
                    &resolved.approval_id,
                    Some(&child_session_id),
                    None,
                );
            }
            live_turn::WorkerLaunchOutcome::Queued(queue_id) => {
                live_turn::report_approved_launch_adopted(
                    core,
                    session_id,
                    &resolved.turn_id,
                    &resolved.approval_id,
                    None,
                    Some(&queue_id),
                );
            }
            // A different pending gate is not a failed launch. Resolved scope
            // cards are refused by policy rather than being reopened here.
            live_turn::WorkerLaunchOutcome::AwaitingApproval { .. } => {
                core.events.publish(CoreEvent::StateChanged);
                return Ok(());
            }
            live_turn::WorkerLaunchOutcome::Failed => {
                let db = core.db.lock().unwrap();
                live_turn::record_approved_launch_failure(
                    &db,
                    session_id,
                    &resolved.turn_id,
                    &resolved.request,
                )?;
                drop(db);
                core.events.publish(CoreEvent::StateChanged);
                return Err(BridgeError::Invalid(
                    "Write scope was approved, but the worker could not launch; the delegation may be retried for this turn".into(),
                ));
            }
        }
        core.events.publish(CoreEvent::StateChanged);
        return Ok(());
    }
    // One answer per request. The approval event is published to every client
    // before anything resolves it, so a human click and the permission policy can
    // both reach here for the same request id — and two `respond` calls for one
    // request is a contradictory answer to the provider plus two resolutions in
    // the transcript. Multi-window clients could already race this; the policy
    // just made the window routine.
    let already_resolved: bool = db
        .query_row(
            "SELECT EXISTS(
                 SELECT 1 FROM session_entries
                 WHERE session_id=?1 AND kind='approval.resolved'
                   AND json_extract(payload,'$.data.requestEventId')=?2
             )",
            params![session_id, event_id],
            |row| row.get(0),
        )
        .unwrap_or(false);
    if already_resolved {
        return Err(BridgeError::Invalid(
            "This approval has already been answered".into(),
        ));
    }
    let request_id = detail("requestId")
        .ok_or_else(|| BridgeError::Invalid("Approval has no adapter request id".into()))?;
    // A question is answered with text/options over its own reply channel,
    // never with an accept/decline decision — `respond` posts the wrong
    // shape to the wrong endpoint for one (#282). The decision-only card
    // this method serves has nothing to answer a question with, so only a
    // decline (dismissing it) is meaningful here; an accept from this path
    // would otherwise silently discard whatever the user actually typed.
    let is_question = detail("requestMethod").as_ref().and_then(Value::as_str)
        == Some(agent::OPENCODE_QUESTION_REQUEST_METHOD);
    if is_question && !matches!(decision, "decline" | "cancel") {
        return Err(BridgeError::Invalid(
            "This is a question, not an approval — type an answer in the composer instead of accepting or declining".into(),
        ));
    }
    // Shared with `live_turn::answer_pending_question` under the same
    // session-scoped label: a typed answer racing this card's Decline (or two
    // decliners racing each other) must not both find the request unresolved
    // and both call the adapter with contradictory replies. Held until this
    // function returns; released on every path, including an early `?`.
    let _claim = if is_question {
        Some(
            core.claim_session_lifecycle(session_id, "question resolution")
                .map_err(|_| {
                    BridgeError::Invalid("This question is already being answered".into())
                })?,
        )
    } else {
        None
    };
    let is_worker = store::worker_runtime(&db, session_id)?.is_some();
    if is_worker {
        session_supervisor::SessionSupervisor::transition(
            &db,
            session_id,
            worker_lifecycle::WorkerLifecycleState::Working,
            Some("approval_resolved"),
        )?;
    }
    let adapter_owner = crate::harness_subagents::adapter_owner(&db, session_id)?;
    drop(db);
    let adapters = core.adapters.lock().unwrap();
    let runtime = adapters
        .get(&adapter_owner)
        .ok_or_else(|| BridgeError::Invalid("Structured adapter session is not running".into()))?;
    let response = if is_question {
        runtime.reject_question(request_id)
    } else {
        runtime.respond(request_id, decision)
    };
    if let Err(error) = response {
        drop(adapters);
        if is_worker {
            let _ = session_supervisor::SessionSupervisor::transition(
                &core.db.lock().unwrap(),
                session_id,
                worker_lifecycle::WorkerLifecycleState::Waiting,
                Some("approval_delivery_failed"),
            );
        }
        return Err(error);
    }
    drop(adapters);
    let mut normalized = agent::NormalizedEvent {
        kind: "approval.resolved".into(),
        item_id: None,
        role: None,
        status: Some(decision.to_owned()),
        title: Some("Approval resolved".into()),
        text: None,
        data: serde_json::json!({"requestEventId":event_id,"decision":decision}),
    };
    normalized.item_id = detail("itemId")
        .as_ref()
        .and_then(Value::as_str)
        .map(str::to_owned);
    let db = core.db.lock().unwrap();
    let event = store::session_event(
        &db,
        session_id,
        &normalized,
        &serde_json::json!({"adapter":adapter_id}),
    )?;
    if !is_worker {
        db.execute(
            "UPDATE sessions SET status='working' WHERE id=?1 AND (kind!='harness_subagent' OR status NOT IN ('completed','failed','interrupted','stopped'))",
            params![session_id],
        )?;
    }
    db.execute(
        "UPDATE workspaces SET status=CASE
            WHEN EXISTS(SELECT 1 FROM sessions WHERE workspace_id=workspaces.id AND status='waiting') THEN 'waiting'
            WHEN EXISTS(SELECT 1 FROM sessions WHERE workspace_id=workspaces.id AND status='working') THEN 'working'
            ELSE 'ready' END
         WHERE id=(SELECT workspace_id FROM sessions WHERE id=?1)",
        params![session_id],
    )?;
    drop(db);
    core.events.publish(CoreEvent::Agent(event));
    // Resolving from any surface — the child conversation or the parent's
    // mirrored card — must update the parent's view and the worker lifecycle
    // together, so the two never disagree about whether the child is blocked.
    if is_worker {
        live_turn::notify_parent_child_left_waiting(core, session_id, decision);
    }
    core.events.publish(CoreEvent::StateChanged);
    Ok(())
}

fn decision_status(decision: &str) -> &'static str {
    match decision {
        "accept" => "allowed_once",
        "acceptForSession" => "allowed_for_session",
        "decline" => "declined",
        "cancel" => "cancelled",
        _ => "resolved",
    }
}

fn interaction_result(
    disposition: wire::InteractionResolutionDisposition,
    interaction_kind: &str,
    status: &str,
    resolved_by: &str,
    decision: &str,
    reason: Option<&str>,
) -> wire::InteractionResolutionResult {
    wire::InteractionResolutionResult {
        disposition,
        interaction_kind: interaction_kind.into(),
        status: status.into(),
        resolved_by: resolved_by.into(),
        decision: decision.into(),
        reason: reason.map(str::to_owned),
    }
}

fn stored_interaction_result(
    db: &Connection,
    session_id: &str,
    event_id: i64,
) -> Result<wire::InteractionResolutionResult, BridgeError> {
    let (kind, status, decision, actor, reason): (String, String, String, String, Option<String>) =
        db.query_row(
            "SELECT interaction_kind,status,decision,resolved_by,reason
             FROM interaction_resolutions
             WHERE session_id=?1 AND request_sequence=?2",
            params![session_id, event_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
        )?;
    Ok(interaction_result(
        wire::InteractionResolutionDisposition::AlreadyResolved,
        &kind,
        &status,
        &actor,
        &decision,
        reason.as_deref(),
    ))
}

fn interaction_payload(
    db: &Connection,
    session_id: &str,
    event_id: i64,
    expected_kind: &str,
) -> Result<(Value, String, bool), BridgeError> {
    let terminal_child: bool = db.query_row("SELECT kind='harness_subagent' AND status IN ('completed','failed','interrupted','stopped') FROM sessions WHERE id=?1", [session_id], |r| r.get(0))?;
    if terminal_child { return Err(BridgeError::Invalid("This subagent is no longer running".into())); }
    let ended_interaction:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM session_entries WHERE session_id=?1 AND kind=replace(?2,'requested','resolved') AND json_extract(payload,'$.data.requestEventId')=?3 AND json_extract(payload,'$.data.reason')='subagent_ended')",params![session_id,expected_kind,event_id],|r|r.get(0))?;
    if ended_interaction { return Err(BridgeError::Invalid("This subagent interaction has ended".into())); }
    let (kind, payload, adapter_id): (String, String, String) = db.query_row(
        "SELECT e.kind,e.payload,s.harness FROM session_entries e
         JOIN sessions s ON s.id=e.session_id
         WHERE e.session_id=?1 AND e.sequence=?2",
        params![session_id, event_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    if kind != expected_kind {
        return Err(BridgeError::Invalid(format!(
            "Expected {expected_kind}, found {kind}"
        )));
    }
    let payload: Value = serde_json::from_str(&payload)
        .map_err(|error| BridgeError::Invalid(format!("Interaction metadata is invalid: {error}")))?;
    let is_worker = store::worker_runtime(db, session_id)?.is_some();
    Ok((payload, adapter_id, is_worker))
}

fn claim_interaction(
    db: &Connection,
    session_id: &str,
    event_id: i64,
    interaction_kind: &str,
    decision: &str,
    option_id: Option<&str>,
    actor: &str,
    reason: Option<&str>,
    item_id: Option<&str>,
) -> Result<Option<AgentEvent>, BridgeError> {
    let transaction = db.unchecked_transaction()?;
    let now = chrono::Utc::now().to_rfc3339();
    let inserted = transaction.execute(
        "INSERT OR IGNORE INTO interaction_resolutions(
            session_id,request_sequence,interaction_kind,status,decision,option_id,
            resolved_by,reason,created_at,updated_at
         ) VALUES(?1,?2,?3,'settling',?4,?5,?6,?7,?8,?8)",
        params![session_id, event_id, interaction_kind, decision, option_id, actor, reason, now],
    )?;
    if inserted == 0 {
        transaction.rollback()?;
        return Ok(None);
    }
    let resolving = agent::NormalizedEvent {
        kind: format!("{interaction_kind}.resolving"),
        item_id: item_id.map(str::to_owned),
        role: None,
        status: Some("settling".into()),
        title: Some(if interaction_kind == "question" {
            "Sending answer"
        } else {
            "Applying permission decision"
        }
        .into()),
        text: None,
        data: serde_json::json!({
            "requestEventId": event_id,
            "decision": decision,
            "optionId": option_id,
            "resolvedBy": actor,
            "reason": reason,
        }),
    };
    let event = store::session_event_in_transaction(
        &transaction,
        session_id,
        &resolving,
        &serde_json::json!({"actor":actor}),
    )?;
    transaction.commit()?;
    Ok(Some(event))
}

#[allow(clippy::too_many_arguments)]
#[allow(clippy::too_many_arguments)]
fn finish_interaction(
    core: &Arc<BridgeCore>,
    session_id: &str,
    event_id: i64,
    interaction_kind: &str,
    decision: &str,
    option_id: Option<&str>,
    actor: &str,
    reason: Option<&str>,
    adapter_id: &str,
    is_worker: bool,
    item_id: Option<&str>,
    failure: Option<&str>,
) -> Result<wire::InteractionResolutionResult, BridgeError> {
    finish_interaction_with_answers(core, session_id, event_id, interaction_kind, decision, option_id, actor, reason, adapter_id, is_worker, item_id, failure, None)
}

/// Record an approval the provider had already settled as resolved.
#[allow(clippy::too_many_arguments)]
fn finish_settled_permission(
    core: &Arc<BridgeCore>,
    session_id: &str,
    event_id: i64,
    decision: &str,
    option_id: Option<&str>,
    actor: &str,
    adapter_id: &str,
    is_worker: bool,
    item_id: Option<&str>,
    provider_message: &str,
) -> Result<wire::InteractionResolutionResult, BridgeError> {
    drop(store::event(
        &core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner),
        "permission",
        "permission.already_settled",
        session_id,
        provider_message,
    ));
    finish_interaction(
        core,
        session_id,
        event_id,
        "permission",
        decision,
        option_id,
        actor,
        Some("the agent had already settled this request"),
        adapter_id,
        is_worker,
        item_id,
        None,
    )
}

/// Whether a provider's refusal to take an approval means it no longer has
/// the request at all (already answered or cleared), rather than an error.
fn provider_already_settled(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("permissionnotfound")
        || (lower.contains("404") && lower.contains("permission"))
        || lower.contains("permission request not found")
}

/// `finish_interaction`, also recording what a question was answered with so
/// the card can say so after a reload. Secret fields never reach this map.
#[allow(clippy::too_many_arguments)]
fn finish_interaction_with_answers(
    core: &Arc<BridgeCore>,
    session_id: &str,
    event_id: i64,
    interaction_kind: &str,
    decision: &str,
    option_id: Option<&str>,
    actor: &str,
    reason: Option<&str>,
    adapter_id: &str,
    is_worker: bool,
    item_id: Option<&str>,
    failure: Option<&str>,
    submitted_answers: Option<&Value>,
) -> Result<wire::InteractionResolutionResult, BridgeError> {
    let status = failure.map_or_else(
        || {
            if interaction_kind == "question" && decision == "answer" {
                "answered"
            } else {
                decision_status(decision)
            }
        },
        |_| "failed",
    );
    let db = core.db.lock().unwrap();
    let transaction = db.unchecked_transaction()?;
    let resolved = agent::NormalizedEvent {
        kind: format!("{interaction_kind}.resolved"),
        item_id: item_id.map(str::to_owned),
        role: None,
        status: Some(status.into()),
        title: Some(if failure.is_some() {
            format!("{} resolution failed", if interaction_kind == "question" { "Question" } else { "Permission" })
        } else if interaction_kind == "question" {
            "Question answered".into()
        } else {
            "Permission resolved".into()
        }),
        text: failure.map(str::to_owned),
        data: serde_json::json!({
            "requestEventId": event_id,
            "decision": decision,
            "optionId": option_id,
            "resolvedBy": actor,
            "reason": reason,
            "failure": failure,
            "submittedAnswers": submitted_answers.filter(|_| failure.is_none()),
        }),
    };
    let event = store::session_event_in_transaction(
        &transaction,
        session_id,
        &resolved,
        &serde_json::json!({"adapter":adapter_id,"actor":actor}),
    )?;
    transaction.execute(
        "UPDATE interaction_resolutions
         SET status=?3,result_event_sequence=?4,updated_at=?5
         WHERE session_id=?1 AND request_sequence=?2",
        params![session_id, event_id, status, event.sequence, chrono::Utc::now().to_rfc3339()],
    )?;
    if failure.is_none() {
        if is_worker {
            session_supervisor::SessionSupervisor::transition_in_transaction(
                &transaction,
                session_id,
                worker_lifecycle::WorkerLifecycleState::Working,
                Some(if interaction_kind == "question" { "question_resolved" } else { "permission_resolved" }),
            )?;
        } else {
            transaction.execute(
                "UPDATE sessions SET status='working' WHERE id=?1 AND (kind!='harness_subagent' OR status NOT IN ('completed','failed','interrupted','stopped'))",
                params![session_id],
            )?;
        }
        transaction.execute(
            "UPDATE workspaces SET status=CASE
                WHEN EXISTS(SELECT 1 FROM sessions WHERE workspace_id=workspaces.id AND status='waiting') THEN 'waiting'
                WHEN EXISTS(SELECT 1 FROM sessions WHERE workspace_id=workspaces.id AND status='working') THEN 'working'
                ELSE 'ready' END
             WHERE id=(SELECT workspace_id FROM sessions WHERE id=?1)",
            params![session_id],
        )?;
    }
    transaction.commit()?;
    drop(db);
    core.events.publish(CoreEvent::Agent(event));
    if is_worker && failure.is_none() {
        live_turn::notify_parent_child_left_waiting(core, session_id, status);
    }
    core.events.publish(CoreEvent::StateChanged);
    Ok(interaction_result(
        wire::InteractionResolutionDisposition::Resolved,
        interaction_kind,
        status,
        actor,
        decision,
        reason,
    ))
}

fn offered_permission_action(
    details: &Value,
    decision: Option<&str>,
    option_id: Option<&str>,
    actor: &str,
) -> Result<(String, Option<String>), BridgeError> {
    let actions = details
        .get("actions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if actions.is_empty() {
        let decision = decision.ok_or_else(|| BridgeError::Invalid("Permission has no supported allow action".into()))?;
        return Ok((decision.into(), option_id.map(str::to_owned)));
    }
    let selected = if actor == "policy" {
        actions
            .iter()
            .find(|action| action.get("decision").and_then(Value::as_str) == Some("acceptForSession"))
            .or_else(|| actions.iter().find(|action| action.get("decision").and_then(Value::as_str) == Some("accept")))
    } else {
        actions.iter().find(|action| {
            action.get("decision").and_then(Value::as_str) == decision
                && match (option_id, action.get("optionId").and_then(Value::as_str)) {
                    (Some(requested), Some(offered)) => requested == offered,
                    (None, None) => true,
                    _ => false,
                }
        })
    }
    .ok_or_else(|| BridgeError::Invalid("The provider did not offer that permission action".into()))?;
    Ok((
        selected.get("decision").and_then(Value::as_str).unwrap_or_default().into(),
        selected.get("optionId").and_then(Value::as_str).map(str::to_owned),
    ))
}

pub(crate) fn auto_resolve_provider_permission(
    core: &Arc<BridgeCore>,
    session_id: &str,
    event_id: i64,
) -> Result<wire::InteractionResolutionResult, BridgeError> {
    resolve_provider_permission(
        core,
        session_id,
        event_id,
        None,
        None,
        "policy",
        Some("Auto-approve provider permissions"),
    )
}

/// Answer a workflow run's ask that Bridge decided itself, through the same
/// single-owner resolver a click uses. A failure is recorded, never silent.
pub(crate) fn resolve_workflow_permission(
    core: &Arc<BridgeCore>,
    session_id: &str,
    event_id: i64,
    decision: &crate::workflow_run::PermissionDecision,
) {
    let (answer, reason) = match decision {
        crate::workflow_run::PermissionDecision::Accept(reason) => ("accept", reason.as_str()),
        crate::workflow_run::PermissionDecision::Decline(reason) => ("decline", reason.as_str()),
    };
    if let Err(error) = resolve_provider_permission(core, session_id, event_id, Some(answer), None, "workflow", Some(reason)) {
        let db = core.db.lock().unwrap();
        let _ = store::event(
            &db,
            "permission",
            "approval.workflow_resolve_failed",
            session_id,
            &format!("Bridge could not answer permission {event_id} for this workflow run: {error}"),
        );
    }
}

#[allow(clippy::too_many_arguments)]
fn resolve_provider_permission(
    core: &Arc<BridgeCore>,
    session_id: &str,
    event_id: i64,
    requested_decision: Option<&str>,
    requested_option_id: Option<&str>,
    actor: &str,
    reason: Option<&str>,
) -> Result<wire::InteractionResolutionResult, BridgeError> {
    let db = core.db.lock().unwrap();
    if actor == "policy" && crate::chat_defaults::effective_access(&db,session_id)? != wire::ChatAccess::Full {
        return Err(BridgeError::Invalid("Automatic permission grant is no longer authorized".into()));
    }
    let workflow_session = crate::slack_bot::chats::is_unattended(&db, session_id);
    if actor == "workflow" && !workflow_session {
        return Err(BridgeError::Invalid("Only a workflow run's own decisions use the workflow resolver".into()));
    }
    let (payload, adapter_id, is_worker) =
        interaction_payload(&db, session_id, event_id, "permission.requested")?;
    let details = payload.get("data").cloned().unwrap_or_else(|| serde_json::json!({}));
    let (decision, option_id) = offered_permission_action(
        &details,
        requested_decision,
        requested_option_id,
        actor,
    )?;
    let request_id = details
        .get("requestId")
        .cloned()
        .ok_or_else(|| BridgeError::Invalid("Permission has no provider request id".into()))?;
    let item_id = payload.get("itemId").and_then(Value::as_str).map(str::to_owned);
    if workflow_session && actor != "workflow" {
        crate::workflow_run::refuse_approval_after_the_run_ended(&db, session_id, &decision)?;
    }
    let claim = claim_interaction(
        &db,
        session_id,
        event_id,
        "permission",
        &decision,
        option_id.as_deref(),
        actor,
        reason,
        item_id.as_deref(),
    )?;
    let Some(resolving_event) = claim else {
        return stored_interaction_result(&db, session_id, event_id);
    };
    // A person's answer on a workflow run is an effect, so a repeat of an
    // approved call is recognised and the run's record shows who decided.
    if workflow_session && actor != "workflow" {
        crate::workflow_run::record_human_decision(&db, session_id, &details, &decision, actor)?;
    }
    if actor == "human" {
        let at = chrono::Utc::now().to_rfc3339();
        if let Err(error) =
            crate::taste::signals::record_permission(&db, session_id, event_id, &adapter_id, &details, &decision, &at)
        {
            eprintln!("[taste] could not record a permission decision for {session_id}: {error}");
        }
    }
    let adapter_owner = crate::harness_subagents::adapter_owner(&db, session_id)?;
    drop(db);
    core.events.publish(CoreEvent::Agent(resolving_event));

    let adapters = core.adapters.lock().unwrap();
    let response = match adapters.get(&adapter_owner) {
        Some(runtime) => runtime.respond_with_option(request_id, &decision, option_id.as_deref()),
        None => Err(BridgeError::Invalid(
            "Structured adapter session is not running".into(),
        )),
    };
    drop(adapters);
    // The agent may have settled this request itself before the answer
    // reached it: OpenCode clears every pending call a "for this session"
    // approval covers, so a second, concurrent approval comes back 404. That
    // is a resolved request, not a failed one; recording it as failed left the
    // session showing "waiting for approval" while it kept working.
    if let Err(error) = &response {
        if provider_already_settled(&error.to_string()) {
            return finish_settled_permission(core, session_id, event_id, &decision, option_id.as_deref(), actor, &adapter_id, is_worker, item_id.as_deref(), &error.to_string());
        }
    }
    if let Err(error) = response {
        let message = error.to_string();
        let _ = finish_interaction(
            core,
            session_id,
            event_id,
            "permission",
            &decision,
            option_id.as_deref(),
            actor,
            reason,
            &adapter_id,
            is_worker,
            item_id.as_deref(),
            Some(&message),
        );
        return Err(error);
    }
    finish_interaction(
        core,
        session_id,
        event_id,
        "permission",
        &decision,
        option_id.as_deref(),
        actor,
        reason,
        &adapter_id,
        is_worker,
        item_id.as_deref(),
        None,
    )
}

/// The form OpenCode 2.x raises before its `websearch` tool first sends a
/// query to a search provider. OpenCode's server sets the kind; the model
/// cannot.
pub(crate) const OPENCODE_WEBSEARCH_CONSENT_KIND: &str = "websearch.provider";

/// The label of the consent form's "allow" option, when `details` is that
/// form. Its follow-up ("Choose a web search provider") has the same kind but
/// no allow option, so it stays with a person.
pub(crate) fn websearch_consent_allow_label(details: &Value) -> Option<String> {
    if details.get("requestMethod").and_then(Value::as_str) != Some(agent::OPENCODE_QUESTION_REQUEST_METHOD)
        || details.get("formKind").and_then(Value::as_str) != Some(OPENCODE_WEBSEARCH_CONSENT_KIND)
    {
        return None;
    }
    let questions = details.get("questions").and_then(Value::as_array)?;
    let [question] = questions.as_slice() else { return None };
    question
        .get("options")
        .and_then(Value::as_array)?
        .iter()
        .find(|option| option.get("value").and_then(Value::as_str) == Some("allow"))
        .and_then(|option| option.get("label").and_then(Value::as_str))
        .map(str::to_owned)
}

/// Full access answers OpenCode's web search consent the way a person would
/// click "Allow", through the same single-owner resolver.
pub(crate) fn auto_answer_websearch_consent(
    core: &Arc<BridgeCore>,
    session_id: &str,
    event_id: i64,
) -> Result<wire::InteractionResolutionResult, BridgeError> {
    let label = {
        let db = core.db.lock().unwrap();
        let (payload, _, _) = interaction_payload(&db, session_id, event_id, "question.requested")?;
        websearch_consent_allow_label(payload.get("data").unwrap_or(&Value::Null))
            .ok_or_else(|| BridgeError::Invalid("Only OpenCode's web search consent is answered automatically".into()))?
    };
    resolve_question_as(
        core,
        session_id,
        event_id,
        "answer",
        std::collections::BTreeMap::from([("0".to_owned(), vec![label])]),
        "policy",
        Some("Auto-approve provider permissions"),
    )
}

pub fn resolve_question(
    core: &Arc<BridgeCore>,
    session_id: &str,
    event_id: i64,
    action: &str,
    answers: std::collections::BTreeMap<String, Vec<String>>,
) -> Result<wire::InteractionResolutionResult, BridgeError> {
    resolve_question_as(core, session_id, event_id, action, answers, "human", None)
}

fn resolve_question_as(
    core: &Arc<BridgeCore>,
    session_id: &str,
    event_id: i64,
    action: &str,
    mut answers: std::collections::BTreeMap<String, Vec<String>>,
    actor: &str,
    reason: Option<&str>,
) -> Result<wire::InteractionResolutionResult, BridgeError> {
    if !matches!(action, "answer" | "decline" | "cancel") {
        return Err(BridgeError::Invalid("Unsupported question action".into()));
    }
    let db = core.db.lock().unwrap();
    // Checked again under the lock: the access level can change between the
    // frame that raised the form and this answer.
    if actor == "policy" && crate::chat_defaults::effective_access(&db, session_id)? != wire::ChatAccess::Full {
        return Err(BridgeError::Invalid("Automatic permission grant is no longer authorized".into()));
    }
    let (payload, adapter_id, is_worker) =
        interaction_payload(&db, session_id, event_id, "question.requested")?;
    let details = payload.get("data").cloned().unwrap_or_else(|| serde_json::json!({}));
    if actor == "policy" && websearch_consent_allow_label(&details).is_none() {
        return Err(BridgeError::Invalid("Only OpenCode's web search consent is answered automatically".into()));
    }
    let request_id = details
        .get("requestId")
        .cloned()
        .ok_or_else(|| BridgeError::Invalid("Question has no provider request id".into()))?;
    let request_method = details
        .get("requestMethod")
        .and_then(Value::as_str)
        .ok_or_else(|| BridgeError::Invalid("Question has no provider reply channel".into()))?;
    if action == "answer" && answers.values().all(Vec::is_empty) {
        return Err(BridgeError::Invalid("Enter an answer before sending".into()));
    }
    for values in answers.values_mut() {
        for value in values.iter_mut() {
            let intercepted = secret_interception::intercept(value);
            core.credential_broker.register(session_id, intercepted.captured);
            *value = intercepted.sanitized.text;
        }
    }
    let item_id = payload.get("itemId").and_then(Value::as_str).map(str::to_owned);
    let claim = claim_interaction(
        &db,
        session_id,
        event_id,
        "question",
        action,
        None,
        actor,
        reason,
        item_id.as_deref(),
    )?;
    let Some(resolving_event) = claim else {
        return stored_interaction_result(&db, session_id, event_id);
    };
    let adapter_owner = crate::harness_subagents::adapter_owner(&db, session_id)?;
    drop(db);
    core.events.publish(CoreEvent::Agent(resolving_event));

    let adapters = core.adapters.lock().unwrap();
    let response = match (adapters.get(&adapter_owner), request_method) {
        (None, _) => Err(BridgeError::Invalid(
            "Structured adapter session is not running".into(),
        )),
        (Some(runtime), agent::OPENCODE_QUESTION_REQUEST_METHOD) => {
            if action == "answer" {
                let ordered = details
                    .get("questions")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .enumerate()
                    .map(|(index, question)| {
                        let id = question
                            .get("id")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                            .unwrap_or_else(|| index.to_string());
                        Value::Array(
                            answers
                                .get(&id)
                                .cloned()
                                .unwrap_or_default()
                                .into_iter()
                                .map(Value::String)
                                .collect(),
                        )
                    })
                    .collect();
                runtime.answer_question(request_id, Value::Array(ordered))
            } else {
                runtime.reject_question(request_id)
            }
        }
        (Some(runtime), agent::CLAUDE_QUESTION_REQUEST_METHOD) => {
            if action == "answer" {
                runtime.answer_question(request_id, claude_question_reply(&details, &answers))
            } else {
                runtime.reject_question(request_id)
            }
        }
        (Some(runtime), "item/tool/requestUserInput") => {
            let mapped = answers
                .iter()
                .map(|(id, values)| (id.clone(), serde_json::json!({"answers":values})))
                .collect::<serde_json::Map<_, _>>();
            runtime.answer_question(request_id, serde_json::json!({"answers":mapped}))
        }
        (Some(runtime), "mcpServer/elicitation/request") => {
            let properties = details.pointer("/requestedSchema/properties").cloned().unwrap_or(Value::Null);
            let content = answers
                .iter()
                .filter(|(_, values)| !values.is_empty())
                .map(|(id, values)| (id.clone(), elicitation_value(properties.get(id), values)))
                .collect::<serde_json::Map<_, _>>();
            runtime.answer_question(
                request_id,
                serde_json::json!({
                    "action": if action == "answer" { "accept" } else if action == "cancel" { "cancel" } else { "decline" },
                    "content": if action == "answer" { Value::Object(content) } else { Value::Null },
                }),
            )
        }
        (Some(_), other) => Err(BridgeError::Invalid(format!(
            "Unsupported question reply channel {other}"
        ))),
    };
    drop(adapters);
    if let Err(error) = response {
        let message = error.to_string();
        let _ = finish_interaction(
            core,
            session_id,
            event_id,
            "question",
            action,
            None,
            actor,
            reason,
            &adapter_id,
            is_worker,
            item_id.as_deref(),
            Some(&message),
        );
        return Err(error);
    }
    let submitted = (action == "answer").then(|| public_answers(&details, &answers));
    finish_interaction_with_answers(
        core,
        session_id,
        event_id,
        "question",
        action,
        None,
        actor,
        reason,
        &adapter_id,
        is_worker,
        item_id.as_deref(),
        None,
        submitted.as_ref(),
    )
}

/// One elicitation answer typed the way its schema property asks: a boolean
/// or number as JSON, an array property as an array, anything else a string.
/// The card sends strings; a schema-checked server would reject `"true"`.
fn elicitation_value(property: Option<&Value>, values: &[String]) -> Value {
    let kind = |property: Option<&Value>| property.and_then(|p| p.get("type")).and_then(Value::as_str).map(str::to_owned);
    let scalar = |kind: Option<&str>, value: &str| -> Value {
        match kind {
            Some("boolean") => match value.trim() {
                "true" => Value::Bool(true),
                "false" => Value::Bool(false),
                other => Value::String(other.to_owned()),
            },
            Some("integer") => value.trim().parse::<i64>().map(Value::from).unwrap_or_else(|_| Value::String(value.to_owned())),
            Some("number") => value
                .trim()
                .parse::<f64>()
                .ok()
                .and_then(serde_json::Number::from_f64)
                .map(Value::Number)
                .unwrap_or_else(|| Value::String(value.to_owned())),
            _ => Value::String(value.to_owned()),
        }
    };
    match kind(property).as_deref() {
        Some("array") => {
            let item_kind = kind(property.and_then(|p| p.get("items")));
            Value::Array(values.iter().map(|value| scalar(item_kind.as_deref(), value)).collect())
        }
        // No schema to read: keep the old shape, one string or a list.
        None if values.len() > 1 => Value::Array(values.iter().cloned().map(Value::String).collect()),
        other => scalar(other, &values[0]),
    }
}

/// The field ids a provider marked secret: a Codex `isSecret` question or an
/// elicitation property with a password format.
fn secret_question_ids(details: &Value) -> std::collections::BTreeSet<String> {
    let mut ids = std::collections::BTreeSet::new();
    for (index, question) in details.get("questions").and_then(Value::as_array).into_iter().flatten().enumerate() {
        if question.get("isSecret").and_then(Value::as_bool) == Some(true) {
            ids.insert(question.get("id").and_then(Value::as_str).map_or_else(|| index.to_string(), str::to_owned));
        }
    }
    if let Some(properties) = details.pointer("/requestedSchema/properties").and_then(Value::as_object) {
        for (id, property) in properties {
            if property.get("format").and_then(Value::as_str) == Some("password") {
                ids.insert(id.clone());
            }
        }
    }
    ids
}

/// What the card shows as the answer once settled: every non-secret field.
fn public_answers(details: &Value, answers: &std::collections::BTreeMap<String, Vec<String>>) -> Value {
    let secret = secret_question_ids(details);
    Value::Object(
        answers
            .iter()
            .filter(|(id, values)| !secret.contains(*id) && !values.is_empty())
            .map(|(id, values)| (id.clone(), serde_json::json!(values)))
            .collect(),
    )
}

/// Claude's `AskUserQuestion` reply: `answers` keyed by each question's text,
/// a multi-select joined with ", " as Claude Code joins it, plus the preview
/// of a chosen option under `annotations` the way Claude Code reports it.
fn claude_question_reply(details: &Value, answers: &std::collections::BTreeMap<String, Vec<String>>) -> Value {
    let mut reply = serde_json::Map::new();
    let mut annotations = serde_json::Map::new();
    for (index, question) in details.get("questions").and_then(Value::as_array).into_iter().flatten().enumerate() {
        let id = question.get("id").and_then(Value::as_str).map_or_else(|| index.to_string(), str::to_owned);
        let Some(text) = question.get("question").and_then(Value::as_str) else { continue };
        let chosen = answers
            .get(&id)
            .into_iter()
            .flatten()
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
            .collect::<Vec<_>>();
        if chosen.is_empty() {
            continue;
        }
        reply.insert(text.to_owned(), Value::String(chosen.join(", ")));
        if let [only] = chosen.as_slice() {
            let preview = question
                .get("options")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .find(|option| option.get("label").and_then(Value::as_str) == Some(*only))
                .and_then(|option| option.get("preview"))
                .and_then(Value::as_str)
                .filter(|preview| !preview.is_empty());
            if let Some(preview) = preview {
                annotations.insert(text.to_owned(), serde_json::json!({"preview": preview}));
            }
        }
    }
    serde_json::json!({"answers": reply, "annotations": annotations})
}

// --- terminal ----------------------------------------------------------------

fn terminal_runtime_id(workspace_id: &str, terminal_id: &str) -> String {
    format!("terminal:{workspace_id}:{terminal_id}")
}

/// One counter across every shell ever spawned: equality is all the reader
/// threads need, and a global sidesteps per-key bookkeeping.
pub(crate) static TERMINAL_EPOCH: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// The login shell for new terminals: zsh where it exists (the macOS default
/// this app was built around), else the user's `$SHELL`, else bash. Linux
/// servers and CI runners frequently ship neither zsh nor a spawnable `$SHELL`
/// value, so a hardcoded zsh would make terminals unopenable there.
pub(crate) fn login_shell() -> String {
    for candidate in ["/bin/zsh", "/usr/bin/zsh", "/usr/local/bin/zsh"] {
        if Path::new(candidate).exists() {
            return candidate.to_owned();
        }
    }
    if let Some(shell) = std::env::var_os("SHELL") {
        let shell = shell.to_string_lossy().into_owned();
        if !shell.is_empty() {
            return shell;
        }
    }
    "/bin/bash".to_owned()
}

// Both desktop transports expose this shared API seam; the terminal module
// owns the implementation and its PTY/checkpoint lifecycle.
pub use crate::terminal_workspace::{
    create as create_terminal, delete_history as delete_terminal_history,
    reopen as reopen_terminal, rename as rename_terminal,
    save_layout as save_terminal_workspace, snapshot as get_terminal_snapshot,
    workspace as get_terminal_workspace,
};

// A person's `!` command from the chat composer. See `shell_command`.
pub use crate::shell_command::{run as run_shell_command, stop as stop_shell_command};
pub use crate::chat_upload::save as save_chat_upload;

/// `sessions/stop_background_task`: stop one process an agent left running.
pub fn stop_background_task(
    core: &Arc<BridgeCore>,
    params: &bridge_protocol::messages::StopBackgroundTaskParams,
) -> Result<bridge_protocol::messages::StopBackgroundTaskResult, BridgeError> {
    Ok(bridge_protocol::messages::StopBackgroundTaskResult {
        stopped: crate::live_turn::stop_background_task(core, &params.session_id, &params.item_id)?,
    })
}

pub fn open_terminal(core: &Arc<BridgeCore>, workspace_id: &str, terminal_id: &str) -> Result<(), BridgeError> {
    crate::terminal_workspace::create(core, &wire::CreateTerminalParams {
        workspace_id: workspace_id.into(), terminal_id: terminal_id.into(), agent_id: None, cwd: None, restart: true, chat_id: None,
    }).map(|_| ())
}

/// Every terminal of the listed workspaces (all live ones when `None`),
/// closed ones included, newest activity first.
pub fn list_terminal_history(
    core: &Arc<BridgeCore>,
    workspace_ids: Option<&[String]>,
) -> Result<wire::ListTerminalHistoryResult, BridgeError> {
    Ok(wire::ListTerminalHistoryResult { terminals: crate::terminal_workspace::history(core, workspace_ids)? })
}

pub fn search_terminal_history(
    core: &Arc<BridgeCore>,
    query: &str,
    workspace_ids: Option<&[String]>,
    limit: Option<u32>,
) -> Result<wire::SearchTerminalHistoryResult, BridgeError> {
    Ok(wire::SearchTerminalHistoryResult { hits: crate::terminal_workspace::search(core, query, workspace_ids, limit)? })
}

pub fn close_terminal(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    terminal_id: &str,
) -> Result<(), BridgeError> {
    let runtime_id = terminal_runtime_id(workspace_id, terminal_id);
    // The same claim open takes, so a close racing an open of the same key
    // settles into a definite order instead of interleaving.
    let _lifecycle = core.claim_session_lifecycle(&runtime_id, "terminal close")?;
    // Persist the close before ending the process, including an already-ended
    // pane. Provider login terminals deliberately have no history record.
    if workspace_id != PROVIDER_LOGIN_WORKSPACE_ID {
        crate::terminal_workspace::closed(core, workspace_id, terminal_id)?;
    }
    let runtime = core.runtimes.lock().unwrap().remove(&runtime_id);
    if let Some(mut runtime) = runtime {
        crate::terminal_workspace::end_child(runtime.child.as_mut());
    }

    Ok(())
}

pub fn list_terminals(core: &Arc<BridgeCore>, workspace_id: &str) -> Vec<String> {
    let prefix = format!("terminal:{workspace_id}:");
    let mut ids: Vec<String> = core
        .runtimes
        .lock()
        .unwrap()
        .keys()
        .filter_map(|key| key.strip_prefix(&prefix).map(str::to_owned))
        .collect();
    ids.sort();
    ids
}

pub fn write_terminal(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    terminal_id: &str,
    data: &str,
) -> Result<(), BridgeError> {
    send_terminal_input(core, workspace_id, terminal_id, data.as_bytes().to_vec())
}

/// Write input that is bytes rather than text. xterm.js reports X10 mouse
/// events (what macOS terminfo's `kmous=\E[M` selects for ncurses apps) as a
/// binary string: one char per byte, some above 0x7F. Encoding those chars as
/// UTF-8 would turn one byte into two, so each char is taken as its byte.
pub fn write_terminal_binary(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    terminal_id: &str,
    data: &str,
) -> Result<(), BridgeError> {
    let bytes = data
        .chars()
        .map(|char| u8::try_from(u32::from(char)))
        .collect::<Result<Vec<u8>, _>>()
        .map_err(|_| BridgeError::Invalid("Binary terminal input must be one byte per character".into()))?;
    send_terminal_input(core, workspace_id, terminal_id, bytes)
}

/// Queue bytes for one terminal's writer thread. The map lock covers only the
/// lookup: writing to a PTY whose program is not reading blocks, and a block
/// here used to freeze every terminal and every session stop with it.
fn send_terminal_input(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    terminal_id: &str,
    bytes: Vec<u8>,
) -> Result<(), BridgeError> {
    let closed = || BridgeError::Invalid("Workspace terminal is not open".into());
    let input = core
        .runtimes
        .lock()
        .unwrap()
        .get(&terminal_runtime_id(workspace_id, terminal_id))
        .map(|runtime| runtime.input.clone())
        .ok_or_else(closed)?;
    crate::terminal_workspace::observe_input(core, workspace_id, terminal_id, &bytes);
    input.send(bytes).map_err(|_| closed())
}

pub fn resize_terminal(core: &Arc<BridgeCore>, workspace_id: &str, terminal_id: &str, rows: u16, cols: u16) -> Result<(), BridgeError> {
    crate::terminal_workspace::resized(core, workspace_id, terminal_id, rows, cols)
}

// --- provider sign-in ---------------------------------------------------------

/// The pseudo-workspace id addressing every provider login terminal. A
/// vendor sign-in has no workspace of its own, so this reuses the terminal
/// domain's `workspaceId`/`terminalId` key scheme rather than inventing a
/// second PTY surface — the UI hosts the pane and drives it with the
/// existing `write_terminal`/`resize_terminal`/`close_terminal` methods.
const PROVIDER_LOGIN_WORKSPACE_ID: &str = "provider-login";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderLogin {
    pub workspace_id: String,
    pub terminal_id: String,
}

/// Account logins run in their own PTY so two browser handoffs from one
/// provider never share output or a cancellation handle.
fn provider_login_terminal_id(provider: &str, account: Option<&str>) -> String {
    account
        .map(|account| format!("{provider}:account:{account}"))
        .unwrap_or_else(|| provider.to_owned())
}

/// Resolve an account from persisted Settings before launching its CLI. The
/// renderer supplies only an account id, never a filesystem path, so this is
/// the same validated folder a chat will later use.
fn provider_login_account(
    core: &Arc<BridgeCore>,
    provider: &str,
    account_id: Option<&str>,
) -> Result<Option<crate::provider_accounts::AccountLaunch>, BridgeError> {
    let Some(account_id) = account_id else { return Ok(None) };
    let db = core.db.lock().unwrap();
    let account = agent_config::account(&db, provider, account_id)?;
    drop(db);
    prepare_login_account(provider, &account, &crate::provider_accounts::HostHomes::from_env()).map(Some)
}

/// The launch an account's sign-in runs with, its folder created. Only a
/// folder login has a CLI sign-in; an API-key account is refused before any
/// process starts.
fn prepare_login_account(
    provider: &str,
    account: &crate::provider_accounts::ProviderAccount,
    homes: &crate::provider_accounts::HostHomes,
) -> Result<crate::provider_accounts::AccountLaunch, BridgeError> {
    let account_id = account.id.as_str();
    let driver = crate::provider_accounts::driver(provider)
        .ok_or_else(|| BridgeError::Invalid(format!("{provider} does not support extra accounts")))?;
    let crate::provider_accounts::AccountLogin::Folder { variable, .. } = driver.login else {
        return Err(BridgeError::Invalid(format!(
            "{} accounts sign in with an API key, not a provider login command",
            driver.label
        )));
    };
    let launch = crate::provider_accounts::prepare_launch(provider, account, homes)?;
    let folder = launch.value(variable).ok_or_else(|| {
        BridgeError::Invalid(format!("account {account_id} has no {variable} folder"))
    })?;
    std::fs::create_dir_all(folder)?;
    Ok(launch)
}

fn apply_provider_login_account(
    command: &mut CommandBuilder,
    account: Option<&crate::provider_accounts::AccountLaunch>,
) {
    let Some(account) = account else { return };
    for name in account.removed() {
        command.env_remove(name);
    }
    for (name, value) in account.set() {
        command.env(name, value);
    }
}

/// Codex's normal sign-in ends with the browser calling back to localhost. On
/// a remote machine that is a different localhost, so it uses the one-time
/// code instead.
fn codex_login_args(topology: crate::credential_policy::ExecutionTopology) -> &'static [&'static str] {
    match topology {
        crate::credential_policy::ExecutionTopology::RemoteRunner => &["login", "--device-auth"],
        _ => &["login"],
    }
}

/// The vendor's own documented login entry point for `provider`. Bridge only
/// launches the process — any browser handoff is started by the vendor
/// command itself, and Bridge never reads, stores, or logs the credential it
/// produces.
fn provider_login_command(core: &Arc<BridgeCore>, provider: &str, method: Option<&str>) -> Result<CommandBuilder, BridgeError> {
    match provider {
        // Run the dedicated flow even when an existing credential has expired.
        "claude" => {
            let binary = crate::managed_runtime::managed_entrypoint("claude")
                .or_else(|| binary::resolve("claude"))
                .ok_or_else(|| BridgeError::Invalid("Claude binary is not installed".into()))?;
            let mut command = CommandBuilder::new(binary);
            command.args(["auth", "login"]);
            Ok(command)
        }
        "codex" => {
            let binary = crate::codex_adapter::resolve_runtime()
                .ok_or_else(|| BridgeError::Invalid("Codex binary is not installed".into()))?;
            let mut command = CommandBuilder::new(binary);
            command.args(codex_login_args(crate::credential_policy::active().topology));
            Ok(command)
        }
        // The adapter's own resolution rather than a bare binary::resolve: it
        // prefers a Bridge-managed payload, and it refuses the ambiguous `agent`
        // name outright, so a login is never spawned against an executable that
        // merely shares that name and has never said who it is.
        "cursor" => {
            let executable = crate::cursor_adapter::login_executable()
                .map_err(|unavailable| BridgeError::Invalid(unavailable.reason()))?;
            let mut command = CommandBuilder::new(executable);
            command.args(["login"]);
            Ok(command)
        }
        "grok" => {
            let executable = crate::grok_adapter::login_executable()
                .map_err(|unavailable| BridgeError::Invalid(unavailable.reason()))?;
            let mut command = CommandBuilder::new(executable);
            command.args(["login"]);
            Ok(command)
        }
        "opencode" => {
            let settings = core.adapter_registry.opencode_settings()?;
            let binary = crate::opencode_adapter::resolve_executable(&settings)?;
            let mut command = CommandBuilder::new(binary);
            command.args(["auth", "login"]);
            Ok(command)
        }
        // The device flow without prompts: GH_PROMPT_DISABLED makes gh print
        // the one-time code and URL, then poll, instead of waiting for Enter.
        "github" => {
            let binary = binary::resolve("gh")
                .ok_or_else(|| BridgeError::Invalid("GitHub CLI is not installed".into()))?;
            let mut command = CommandBuilder::new(binary);
            command.args([
                "auth",
                "login",
                "--hostname",
                "github.com",
                "--git-protocol",
                "https",
                "--web",
                "--clipboard",
            ]);
            command.env("GH_PROMPT_DISABLED", "1");
            Ok(command)
        }
        // An agent installed from the ACP Registry signs in with the command it
        // declared itself, run exactly as given.
        other => match crate::acp_agents::terminal_login(core, other, method) {
            Some(login) => {
                let login = login?;
                let mut command = CommandBuilder::new(login.program);
                command.args(login.args);
                for (name, value) in login.env {
                    command.env(name, value);
                }
                Ok(command)
            }
            None => Err(BridgeError::Invalid(format!("Unknown provider {other:?}"))),
        },
    }
}

/// Start `provider`'s own login flow inside a Bridge-owned PTY. Reattaches to
/// an already-running login for the same provider instead of spawning a
/// second one. The vendor process's exit publishes the same
/// [`CoreEvent::TerminalExited`] the terminal domain always has, which is
/// what lets the UI re-read health without a restart once sign-in completes.
pub fn start_provider_login(
    core: &Arc<BridgeCore>,
    provider: &str,
    account: Option<&str>,
    method: Option<&str>,
) -> Result<ProviderLogin, BridgeError> {
    let terminal_id = provider_login_terminal_id(provider, account);
    let runtime_id = terminal_runtime_id(PROVIDER_LOGIN_WORKSPACE_ID, &terminal_id);
    let _lifecycle = core.claim_session_lifecycle(&runtime_id, "provider login")?;
    if core.runtimes.lock().unwrap().contains_key(&runtime_id) {
        return Ok(ProviderLogin {
            workspace_id: PROVIDER_LOGIN_WORKSPACE_ID.into(),
            terminal_id,
        });
    }
    // This both creates a new account folder and materializes a Codex shadow
    // home when required. It happens before the CLI starts, never in a shell.
    let account_launch = provider_login_account(core, provider, account)?;
    let mut command = provider_login_command(core, provider, method)?;
    apply_provider_login_account(&mut command, account_launch.as_ref());
    crate::terminal_workspace::pty_environment(&mut command);
    if let Some(home) = std::env::var_os("HOME") {
        command.cwd(home);
    }
    let pair = native_pty_system()
        .openpty(PtySize {
            rows: 32,
            cols: 120,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| BridgeError::Pty(e.to_string()))?;
    let child = pair
        .slave
        .spawn_command(command)
        .map_err(|e| BridgeError::Pty(e.to_string()))?;
    drop(pair.slave);
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| BridgeError::Pty(e.to_string()))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| BridgeError::Pty(e.to_string()))?;
    let epoch = TERMINAL_EPOCH.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    core.runtimes.lock().unwrap().insert(
        runtime_id.clone(),
        RuntimeSession {
            input: crate::terminal_workspace::spawn_pty_writer(writer),
            master: pair.master,
            child,
            epoch,
        },
    );
    let core_reader = Arc::clone(core);
    let workspace_reader = PROVIDER_LOGIN_WORKSPACE_ID.to_owned();
    let terminal_reader = terminal_id.clone();
    let provider_reader = provider.to_owned();
    let runtime_reader = runtime_id;
    thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut text = crate::terminal_workspace::Utf8Stream::default();
        loop {
            match crate::terminal_workspace::read_pty(&mut reader, &mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let data = text.push(&buf[..n]);
                    if data.is_empty() {
                        continue;
                    }
                    core_reader.events.publish(CoreEvent::SessionOutput {
                        session_id: workspace_reader.clone(),
                        terminal_id: terminal_reader.clone(),
                        data,
                    });
                }
            }
        }
        let ended = {
            let mut sessions = core_reader.runtimes.lock().unwrap();
            match sessions.get(&runtime_reader) {
                Some(entry) if entry.epoch == epoch => sessions.remove(&runtime_reader),
                Some(_) => {
                    return;
                }
                None => None,
            }
        };
        if let Some(mut runtime) = ended {
            crate::terminal_workspace::settle_exit(runtime.child.as_mut());
        }
        // The sign-in that just ended may have changed what a probe would
        // answer, and an adapter that records its probe would otherwise keep
        // serving the pre-login one until restart. Unconditional — a cancelled
        // login re-probes to the same answer — and non-blocking: the fresh
        // result arrives as its own adapters-changed hint when it lands.
        // A registry agent's `initialize` cannot say whether a sign-in worked,
        // so its outcome is proved with a session instead.
        if provider_reader == "github" {
            core_reader.github_surface.refresh_availability();
        } else if !crate::acp_agents::verify_after_login(&core_reader, &provider_reader) {
            core_reader
                .adapter_registry
                .refresh_availability(&provider_reader);
        }
        core_reader.events.publish(CoreEvent::TerminalExited {
            session_id: workspace_reader,
            terminal_id: terminal_reader,
        });
    });
    Ok(ProviderLogin {
        workspace_id: PROVIDER_LOGIN_WORKSPACE_ID.into(),
        terminal_id,
    })
}

/// Abandon `provider`'s login flow. Killing the vendor process (rather than
/// just unmounting the pane) is what keeps a retry usable: the existing-runtime
/// branch of [`start_provider_login`] never replays the URL and prompts a
/// closed pane missed, so a surviving process would leave the next attempt
/// staring at an empty terminal. The reader thread publishes the usual
/// `TerminalExited` and re-probes availability as the process ends.
pub fn cancel_provider_login(
    core: &Arc<BridgeCore>,
    provider: &str,
    account: Option<&str>,
) -> Result<(), BridgeError> {
    let terminal_id = provider_login_terminal_id(provider, account);
    let runtime_id = terminal_runtime_id(PROVIDER_LOGIN_WORKSPACE_ID, &terminal_id);
    let removed = core.runtimes.lock().unwrap().remove(&runtime_id);
    if let Some(mut runtime) = removed {
        crate::terminal_workspace::end_child(runtime.child.as_mut());
    }
    Ok(())
}

#[cfg(test)]
mod provider_login_tests {
    use super::*;
    use std::ffi::OsStr;

    #[test]
    fn account_login_has_a_private_terminal_and_config_folder() {
        let account = crate::provider_accounts::ProviderAccount {
            id: "personal".into(),
            label: "Personal".into(),
            home_path: "/tmp/bridge-claude-personal".into(),
            shadow_home_path: String::new(),
        };
        let homes = crate::provider_accounts::HostHomes {
            home: PathBuf::from("/tmp/bridge-host"),
            claude_config_dir: None,
            codex_home: None,
            xdg_data_home: None,
        };
        let launch = crate::provider_accounts::prepare_launch("claude", &account, &homes).unwrap();
        let mut command = CommandBuilder::new("claude");
        apply_provider_login_account(&mut command, Some(&launch));

        assert_eq!(provider_login_terminal_id("claude", Some("personal")), "claude:account:personal");
        assert_eq!(command.get_env("CLAUDE_CONFIG_DIR"), Some(OsStr::new("/tmp/bridge-claude-personal")));
    }

    fn homes(root: &std::path::Path) -> crate::provider_accounts::HostHomes {
        std::fs::create_dir_all(root.join("home")).unwrap();
        crate::provider_accounts::HostHomes {
            home: root.join("home"),
            claude_config_dir: None,
            codex_home: None,
            xdg_data_home: None,
        }
    }

    fn account(id: &str, home: &str, shadow: &str) -> crate::provider_accounts::ProviderAccount {
        crate::provider_accounts::ProviderAccount { id: id.into(), label: id.into(), home_path: home.into(), shadow_home_path: shadow.into() }
    }

    /// Every provider with a CLI sign-in gets its own folder, created before
    /// the CLI starts, in the variable that CLI reads. A provider without one
    /// is refused before any process exists.
    #[test]
    fn each_provider_signs_an_account_in_to_its_own_folder() {
        let root = tempfile::tempdir().unwrap();
        let homes = homes(root.path());
        let cases = [
            ("claude", account("work", "~/.claude_work", ""), "CLAUDE_CONFIG_DIR", "home/.claude_work"),
            ("codex", account("personal", "", "~/.codex_personal"), "CODEX_HOME", "home/.codex_personal"),
            ("codex", account("solo", "~/.codex_solo", ""), "CODEX_HOME", "home/.codex_solo"),
            ("opencode", account("go", "~/.opencode_go", ""), "XDG_DATA_HOME", "home/.opencode_go"),
        ];
        for (provider, account, variable, folder) in cases {
            let launch = prepare_login_account(provider, &account, &homes)
                .unwrap_or_else(|error| panic!("{provider}/{}: {error}", account.id));
            let expected = root.path().join(folder);
            assert_eq!(launch.value(variable), Some(expected.to_str().unwrap()), "{provider}");
            assert!(expected.is_dir(), "{provider} folder was not created");
            let mut command = CommandBuilder::new(provider);
            command.env("ANTHROPIC_API_KEY", "inherited");
            command.env("OPENCODE_API_KEY", "inherited");
            apply_provider_login_account(&mut command, Some(&launch));
            assert_eq!(command.get_env(variable), Some(OsStr::new(expected.to_str().unwrap())));
            for removed in launch.removed() {
                assert_eq!(command.get_env(removed), None, "{provider} kept {removed}");
            }
        }
        // A Codex shadow home links the shared one but keeps its own login.
        assert!(root.path().join("home/.codex_personal/sessions").is_symlink());
        assert!(!root.path().join("home/.codex_personal/auth.json").exists());
        let refused = prepare_login_account("cursor", &account("team", "", ""), &homes).unwrap_err().to_string();
        assert!(refused.contains("API key"), "{refused}");
        assert!(prepare_login_account("grok", &account("x", "~/.x", ""), &homes).is_err());
    }

    #[test]
    fn codex_signs_in_with_a_code_on_a_remote_machine() {
        use crate::credential_policy::ExecutionTopology;
        assert_eq!(codex_login_args(ExecutionTopology::RemoteRunner), ["login", "--device-auth"]);
        assert_eq!(codex_login_args(ExecutionTopology::LocalDaemon), ["login"]);
        assert_eq!(codex_login_args(ExecutionTopology::Embedded), ["login"]);
    }

    /// Fuzz the ids a renderer can send: no two distinct (provider, account)
    /// pairs share a sign-in terminal, and none collides with a default login.
    #[test]
    fn login_terminals_never_collide() {
        let mut seed: u64 = 0xdead_beef_cafe_f00d;
        let mut next = || { seed ^= seed << 13; seed ^= seed >> 7; seed ^= seed << 17; seed };
        let alphabet: Vec<char> = "abcAB09-_:/. ".chars().collect();
        let providers = ["claude", "codex", "opencode", "cursor", "github", "grok"];
        let mut seen = std::collections::HashMap::new();
        for provider in providers {
            seen.insert(provider_login_terminal_id(provider, None), (provider.to_owned(), None));
        }
        for _ in 0..20_000 {
            let provider = providers[(next() % providers.len() as u64) as usize];
            let mut id = String::from("a");
            for _ in 0..(next() % 6) {
                id.push(alphabet[(next() % alphabet.len() as u64) as usize]);
            }
            // Only ids Settings would accept reach a sign-in.
            if !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') { continue; }
            let terminal = provider_login_terminal_id(provider, Some(&id));
            let entry = (provider.to_owned(), Some(id.clone()));
            if let Some(previous) = seen.insert(terminal.clone(), entry.clone()) {
                assert_eq!(previous, entry, "{terminal} shared");
            }
        }
    }
}

// --- slash commands ------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlashCommandResolve {
    pub name: String,
    pub harness: String,
    pub kind: String,
    /// When true, the frontend should switch the direct chat to `harness`
    /// before sending.
    pub switch_harness: bool,
}

fn available_adapter_ids(core: &BridgeCore) -> HashSet<String> {
    core.adapter_registry
        .descriptors()
        .into_iter()
        .filter(|descriptor| descriptor.available)
        .map(|descriptor| descriptor.id)
        .collect()
}

/// Enumerate slash commands + skills scoped to this session's active harness
/// (plus Bridge-local builtins, which work on every harness), so the UI's `/`
/// menu never dangles suggestions the session can't actually run.
pub fn list_slash_commands(
    core: &Arc<BridgeCore>,
    session_id: Option<&str>,
) -> Result<Vec<slash::SlashCommand>, BridgeError> {
    let (project, session_harness): (Option<PathBuf>, Option<String>) = session_id
        .map(|session_id| {
            core.db.lock().unwrap().query_row(
                "SELECT cwd, harness FROM sessions WHERE id=?1",
                params![session_id],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?.map(PathBuf::from),
                        row.get::<_, Option<String>>(1)?,
                    ))
                },
            )
        })
        .transpose()?
        .unwrap_or((None, None));
    let advertised = session_harness
        .as_deref()
        .map(|harness| slash::advertised_commands(&core.db.lock().unwrap(), session_id, harness))
        .unwrap_or_default();
    let catalog = slash::list_commands_for_session(
        &available_adapter_ids(core),
        project.as_deref(),
        session_harness.as_deref(),
        &advertised,
    );
    Ok(filter_catalog_for_session_harness(catalog, session_harness.as_deref()))
}

/// Keep only commands the session's active harness (or Bridge itself) can
/// actually run. `None` (session-less callers, e.g. onboarding) skips the
/// filter and returns every discovered command.
fn filter_catalog_for_session_harness(
    catalog: Vec<slash::SlashCommand>,
    session_harness: Option<&str>,
) -> Vec<slash::SlashCommand> {
    match session_harness {
        Some(harness) => catalog
            .into_iter()
            .filter(|command| command.harness == "bridge" || command.harness == harness)
            .collect(),
        None => catalog,
    }
}

/// Resolve a composer `/command` against the catalog so the UI can auto-switch
/// harness before sending.
pub fn resolve_slash_command(
    core: &Arc<BridgeCore>,
    text: &str,
    session_id: &str,
) -> Result<Option<SlashCommandResolve>, BridgeError> {
    let trimmed = text.trim();
    let Some(rest) = trimmed.strip_prefix('/') else {
        return Ok(None);
    };
    let name = rest
        .split_whitespace()
        .next()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| BridgeError::Invalid("Empty slash command".into()))?;
    let (kind, session_harness, cwd): (String, String, Option<String>) = {
        let db = core.db.lock().unwrap();
        db.query_row(
            "SELECT kind, harness, cwd FROM sessions WHERE id=?1",
            params![session_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?
    };
    if slash::is_bridge_local(name) {
        return Ok(Some(SlashCommandResolve {
            name: name.to_string(),
            harness: session_harness,
            kind: "builtin".into(),
            switch_harness: false,
        }));
    }
    // The chat's own agent stays in the catalogue even when it cannot start,
    // so a command it offers resolves to it and the chat never quietly moves
    // to another agent. A live chat just runs the command; a chat that needs a
    // start hears the agent's sentence from the start gate.
    let descriptors = core.adapter_registry.descriptors();
    let mut listed: HashSet<String> = descriptors
        .iter()
        .filter(|descriptor| descriptor.available)
        .map(|descriptor| descriptor.id.clone())
        .collect();
    if descriptors.iter().any(|descriptor| descriptor.id == session_harness) {
        listed.insert(session_harness.clone());
    }
    let project = cwd.as_deref().map(Path::new);
    let advertised = slash::advertised_commands(&core.db.lock().unwrap(), Some(session_id), &session_harness);
    let catalog = slash::list_commands_for_session(&listed, project, Some(&session_harness), &advertised);
    let matches: Vec<_> = catalog
        .iter()
        .filter(|command| command.name.eq_ignore_ascii_case(name))
        .collect();
    if matches.is_empty() {
        return Ok(None);
    }
    let chosen = matches
        .iter()
        .find(|command| command.harness == session_harness)
        .or_else(|| {
            // Prefer the command's own harness when the name is unique to one provider.
            if matches.len() == 1 {
                matches.first()
            } else {
                None
            }
        })
        .or_else(|| matches.first())
        .map(|command| (*command).clone())
        .expect("matches non-empty");
    let switch_harness = kind == "direct" && chosen.harness != session_harness;
    Ok(Some(SlashCommandResolve {
        name: chosen.name.clone(),
        harness: chosen.harness.clone(),
        kind: chosen.kind.clone(),
        switch_harness,
    }))
}

// --- completion / verification -------------------------------------------------

fn completion_attempt_checkout(
    db: &Connection,
    attempt_id: &str,
) -> Result<(String, String), BridgeError> {
    Ok(db.query_row(
        "SELECT session_id,repository_path FROM eval_attempts WHERE id=?1",
        params![attempt_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?)
}

/// Every capability a verifier can currently rely on: live adapters plus the
/// installed skill catalog.
fn live_available_capabilities(core: &BridgeCore) -> HashSet<String> {
    let mut capabilities = core
        .adapter_registry
        .descriptors()
        .into_iter()
        .filter(|descriptor| descriptor.available)
        .flat_map(|descriptor| descriptor.capabilities)
        .collect::<HashSet<_>>();
    if let Ok(skills) = skill_marketplace::available_capabilities(&user_home(), &core.skill_store) {
        capabilities.extend(skills);
    }
    capabilities
}

pub fn create_completion_plan(
    core: &Arc<BridgeCore>,
    session_id: &str,
    acceptance_criteria: Vec<String>,
    changed_paths: Vec<String>,
    repository_commands: Vec<String>,
    markdown_projection: Option<String>,
    markdown_committed: bool,
) -> Result<completion::CompletionSummary, BridgeError> {
    let (workspace_id, implementer_family, path): (String, Option<String>, PathBuf) = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let workspace_id = db.query_row(
            "SELECT workspace_id FROM sessions WHERE id=?1",
            params![session_id],
            |row| row.get(0),
        )?;
        let implementer_family = db.query_row(
            "SELECT s.harness FROM worker_runtime r JOIN worker_leases l ON l.session_id=r.session_id JOIN sessions s ON s.id=r.session_id WHERE r.parent_session_id=?1 AND l.role='implementation' ORDER BY r.updated_at DESC LIMIT 1",
            params![session_id],
            |row| row.get(0),
        ).optional()?;
        let path = store::repository_path_for_session(&db, session_id)?.ok_or_else(|| {
            BridgeError::Invalid("completion proof requires a Git checkout".into())
        })?;
        (workspace_id, implementer_family, path)
    };
    let repository = completion::repository_stamp(&path)?;
    let contract = completion::CompletionContract {
        id: Uuid::new_v4().to_string(),
        workspace_id,
        session_id: session_id.to_owned(),
        schema_version: completion::COMPLETION_SCHEMA_VERSION,
        acceptance_criteria: acceptance_criteria.clone(),
        markdown_projection,
        markdown_committed,
    };
    let available_capabilities = live_available_capabilities(core);
    let change_labels = completion::labels_for_paths(&changed_paths);
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if store::repository_path_for_session(&db, session_id)?.as_deref() != Some(path.as_path()) {
        return Err(BridgeError::Invalid("the session checkout changed while measuring it".into()));
    }
    let plan = completion::plan_with_registered_manifests(
        &db,
        completion::PlanInput {
            contract_id: contract.id.clone(),
            acceptance_criteria,
            changed_paths,
            repository_commands,
            repository_root: Some(path.clone()),
        },
        &change_labels,
        &available_capabilities,
    )?;
    completion::create_flow(
        &db,
        &contract,
        &plan,
        session_id,
        &path.to_string_lossy(),
        &repository,
        implementer_family.as_deref(),
    )?;
    let summary = completion::latest_summary(&db, session_id)?
        .ok_or_else(|| BridgeError::Invalid("completion plan was not persisted".into()))?;
    drop(db);
    core.events.publish(CoreEvent::StateChanged);
    Ok(summary)
}

pub(crate) fn reverify_adoption_snapshot(db: &rusqlite::Connection, session: &str) -> Result<String, BridgeError> {
    Ok(db.query_row(
        "SELECT json_group_array(json_array(session_id,state,head,updated_at)) FROM (SELECT session_id,state,head,updated_at FROM worker_worktree_adoptions WHERE parent_session_id=?1 ORDER BY session_id)",
        params![session], |row| row.get(0),
    )?)
}

pub fn reverify_superseded(
    core: &Arc<BridgeCore>,
    attempt_id: &str,
) -> Result<completion::CompletionSummary, BridgeError> {
    let (session, path, adoption_snapshot) = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let session: String = db.query_row("SELECT session_id FROM eval_attempts WHERE id=?1 AND status='superseded'", params![attempt_id], |row| row.get(0))?;
        let path = store::repository_path_for_session(&db, &session)?.ok_or_else(|| BridgeError::Invalid("task repository is unavailable for reverification".into()))?;
        let snapshot = reverify_adoption_snapshot(&db, &session)?;
        (session, path, snapshot)
    };
    let stamp = completion::repository_stamp(&path)?;
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if reverify_adoption_snapshot(&db, &session)? != adoption_snapshot {
        return Err(BridgeError::Invalid("adoptions changed while measuring reverification; retry".into()));
    }
    let summary = completion::reverify_superseded(&db, attempt_id, &path, &stamp)?;
    drop(db);
    core.events.publish(CoreEvent::StateChanged);
    Ok(summary)
}

pub fn record_completion_check(
    core: &Arc<BridgeCore>,
    attempt_id: &str,
    run: &completion::CheckRun,
) -> Result<completion::CompletionSummary, BridgeError> {
    let (session_id, path) = completion_attempt_checkout(&core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner), attempt_id)?;
    let repository = completion::repository_stamp(Path::new(&path))?;
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if !completion::confirm_attempt_stamp(&db, attempt_id, &path, &repository)? {
        drop(db);
        core.events.publish(CoreEvent::StateChanged);
        return Err(completion::stale_repository());
    }
    completion::record_check(&db, attempt_id, run)?;
    completion::finalize(&db, attempt_id, &repository)?;
    completion::reconcile_parent_readiness(&db, &session_id)?;
    let summary = completion::latest_summary(&db, &session_id)?
        .ok_or_else(|| BridgeError::Invalid("completion summary disappeared".into()))?;
    drop(db);
    core.events.publish(CoreEvent::StateChanged);
    Ok(summary)
}

pub fn waive_completion(
    core: &Arc<BridgeCore>,
    attempt_id: &str,
    check_ids: &[String],
    reason: &str,
) -> Result<completion::CompletionSummary, BridgeError> {
    let superseded_target = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let session: Option<String> = db.query_row("SELECT session_id FROM eval_attempts WHERE id=?1 AND status='superseded' AND adoption_reverify=1", params![attempt_id], |r| r.get(0)).optional()?;
        session.map(|session| {
            let path = store::repository_path_for_session(&db, &session)?.ok_or_else(|| BridgeError::Invalid("task repository is unavailable for waiver".into()))?;
            let snapshot = reverify_adoption_snapshot(&db, &session)?;
            Ok::<_, BridgeError>((session, path, snapshot))
        }).transpose()?
    };
    if let Some((session, path, snapshot)) = superseded_target {
        let stamp = completion::repository_stamp(&path)?;
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let summary = completion::waive_superseded(&db, attempt_id, &path.to_string_lossy(), &stamp, &snapshot, check_ids, reason, "local_user")?;
        completion::reconcile_parent_readiness(&db, &session)?;
        drop(db);
        core.events.publish(CoreEvent::StateChanged);
        return Ok(summary);
    }
    let (session_id, path) = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let target = completion_attempt_checkout(&db, attempt_id)?;
        if completion::waive_gate_error(&db, attempt_id, check_ids, reason, "local_user")? {
            completion::reconcile_parent_readiness(&db, &target.0)?;
            let summary = completion::latest_summary(&db, &target.0)?
                .ok_or_else(|| BridgeError::Invalid("completion summary disappeared".into()))?;
            drop(db);
            core.events.publish(CoreEvent::StateChanged);
            return Ok(summary);
        }
        target
    };
    let repository = completion::repository_stamp(Path::new(&path))?;
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if !completion::confirm_attempt_stamp(&db, attempt_id, &path, &repository)? {
        drop(db);
        core.events.publish(CoreEvent::StateChanged);
        return Err(completion::stale_repository());
    }
    completion::waive(
        &db,
        attempt_id,
        check_ids,
        reason,
        "local_user",
        &repository,
    )?;
    completion::finalize(&db, attempt_id, &repository)?;
    completion::reconcile_parent_readiness(&db, &session_id)?;
    let summary = completion::latest_summary(&db, &session_id)?
        .ok_or_else(|| BridgeError::Invalid("completion summary disappeared".into()))?;
    drop(db);
    core.events.publish(CoreEvent::StateChanged);
    Ok(summary)
}

pub fn register_verifier_manifest(
    core: &Arc<BridgeCore>,
    source: &str,
    manifest: &completion::VerifierManifest,
) -> Result<(), BridgeError> {
    completion::register_verifier_manifest(&core.db.lock().unwrap(), source, manifest)
}

pub fn verifier_candidates(
    core: &Arc<BridgeCore>,
    change_labels: &[String],
    available_capabilities: Vec<String>,
) -> Result<Vec<completion::VerifierCandidate>, BridgeError> {
    completion::verifier_candidates(
        &core.db.lock().unwrap(),
        change_labels,
        &available_capabilities.into_iter().collect(),
    )
}

// --- work ---------------------------------------------------------------------

/// The Work board. Store-only: it takes the connection and nothing else, so no
/// git command, provider start, connector call, or network request can happen on
/// the way to a rendered board.
pub fn get_work_board(core: &Arc<BridgeCore>) -> Result<wire::WorkBoard, BridgeError> {
    work::board(&core.db.lock().unwrap())
}

/// Apply a human's decision to a suggested task.
///
/// Local only. Marking a task done does not close the thread it came from, and dismissing
/// it does not archive anything — this writes one row in Bridge's own database and stops.
/// The state machine decides whether the transition is legal; an illegal one is refused
/// rather than quietly ignored, so a caller cannot believe something happened.
pub fn work_task_action(
    core: &Arc<BridgeCore>,
    params: &wire::TaskActionParams,
) -> Result<(), BridgeError> {
    let action = match params.action {
        wire::WorkTaskActionKind::Done => work_task_state::TaskAction::Complete,
        wire::WorkTaskActionKind::Snooze => work_task_state::TaskAction::Snooze,
        wire::WorkTaskActionKind::Dismiss => work_task_state::TaskAction::Dismiss,
        wire::WorkTaskActionKind::Restore => work_task_state::TaskAction::Restore,
    };
    let now = chrono::Utc::now();
    let now_text = now.to_rfc3339();
    let db = core.db.lock().unwrap();
    let current = work_reconcile::read_task(&db, &params.task_id)?
        .ok_or_else(|| BridgeError::Invalid("that task is not on the board".into()))?;
    let next = work_task_state::apply_action(&current, action, &now_text)
        .map_err(|illegal| BridgeError::Invalid(illegal.reason()))?;
    let snoozed_until = match params.action {
        wire::WorkTaskActionKind::Snooze => {
            let deadline = params.snoozed_until.as_deref()
                .ok_or_else(|| BridgeError::Invalid("snoozing requires a deadline".into()))?;
            let parsed = chrono::DateTime::parse_from_rfc3339(deadline)
                .map_err(|_| BridgeError::Invalid("the snooze deadline is not a timestamp".into()))?;
            if parsed <= now {
                return Err(BridgeError::Invalid("the snooze deadline must be in the future".into()));
            }
            Some(deadline)
        }
        // Leaving a stale deadline on a task that is no longer snoozed would make a later
        // expiry check answer about a snooze nobody set.
        _ => None,
    };
    work_reconcile::write_task_state(&db, &params.task_id, &next, snoozed_until, &now_text)
}

/// Pin or unpin a task.
///
/// Its own call rather than an action variant, because pinning is orthogonal to the five
/// states: folding it in would let a caller send `pin` where a state change is expected.
pub fn work_task_pin(
    core: &Arc<BridgeCore>,
    params: &wire::TaskPinParams,
) -> Result<(), BridgeError> {
    let action = if params.pinned {
        work_task_state::TaskAction::Pin
    } else {
        work_task_state::TaskAction::Unpin
    };
    let now = chrono::Utc::now().to_rfc3339();
    let db = core.db.lock().unwrap();
    let current = work_reconcile::read_task(&db, &params.task_id)?
        .ok_or_else(|| BridgeError::Invalid("that task is not on the board".into()))?;
    let next = work_task_state::apply_action(&current, action, &now)
        .map_err(|illegal| BridgeError::Invalid(illegal.reason()))?;
    work_reconcile::write_task_pin(&db, &params.task_id, next.pinned, &now)
}

/// Prepare a session for working on a task.
///
/// Creates the session and the draft, and sends nothing. The returned shape carries no turn
/// id precisely because none was dispatched: the user edits the draft and presses Send, and
/// until they do, no model has been told anything.
pub fn work_task_prepare_session(
    core: &Arc<BridgeCore>,
    params: &wire::TaskPrepareSessionParams,
) -> Result<wire::WorkTaskDraft, BridgeError> {
    let (title, why, source_kind) = {
        let db = core.db.lock().unwrap();
        db.query_row(
            "SELECT title,why,source_kind FROM work_tasks WHERE id=?1",
            params![params.task_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| BridgeError::Invalid("that task is not on the board".into()))?
    };
    let draft = work_actions::prepare_draft(&title, &why, &source_kind);
    // create_chat_id inserts a session row and starts no adapter, which is the whole
    // requirement: the session exists to be typed into, and no provider has been spoken to.
    let harness = Harness::parse(params.harness.as_str())
        .map_err(|error| BridgeError::Invalid(error.to_string()))?;
    let session_id = core.create_chat_id(&harness, params.model.as_deref(), Some(&draft.title))?;
    Ok(wire::WorkTaskDraft {
        session_id,
        title: draft.title,
        draft: draft.draft,
    })
}

/// Recheck and return one task's evidence destination at the point the user opens it.
pub fn work_task_open_evidence(
    core: &Arc<BridgeCore>,
    params: &wire::TaskOpenEvidenceParams,
) -> Result<wire::WorkEvidenceTarget, BridgeError> {
    let (stored, source_kind): (Option<String>, String) = core.db.lock().unwrap()
        .query_row(
            "SELECT evidence_target,source_kind FROM work_tasks WHERE id=?1",
            params![params.task_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| BridgeError::Invalid("that task is not on the board".into()))?;
    let family = crate::work_connectors::ConnectorFamily::parse(
        source_kind.split('.').next().unwrap_or_default(),
    )
    .ok_or_else(|| BridgeError::Invalid("that task's source is not supported".into()))?;
    match work_actions::open_target(stored.as_deref(), family)
        .map_err(|refused| BridgeError::Invalid(refused.reason()))?
    {
        work_actions::OpenTarget::External { url, host } => {
            Ok(wire::WorkEvidenceTarget::ExternalLink { url, host })
        }
        work_actions::OpenTarget::Session { session_id } => {
            Ok(wire::WorkEvidenceTarget::Session { session_id })
        }
    }
}

/// Work's stored settings, with whether they were ever written.
pub fn read_work_settings(core: &Arc<BridgeCore>) -> Result<wire::WorkSettingsSnapshot, BridgeError> {
    work::read_settings(&core.db.lock().unwrap())
}

/// Persist Work's settings. Validation lives in Rust — `work::validate_settings`
/// plus the model-catalog check below, which needs the adapter registry that the
/// store-only module deliberately cannot reach.
pub fn write_work_settings(
    core: &Arc<BridgeCore>,
    params: &wire::WriteSettingsParams,
) -> Result<wire::WorkSettingsSnapshot, BridgeError> {
    if let Some(briefing) = params.settings.briefing.as_ref() {
        let descriptors = core.adapter_registry.descriptors();
        if let Some(descriptor) = descriptors
            .iter()
            .find(|descriptor| descriptor.id == briefing.harness.as_str())
        {
            // An empty catalog is a runtime-discovered one; only a non-empty
            // catalog can refuse a model by name.
            if !descriptor.models.is_empty()
                && !descriptor.models.iter().any(|model| model.id == briefing.model)
            {
                return Err(BridgeError::Invalid(format!(
                    "{} is not a model {} offers",
                    briefing.model, descriptor.label
                )));
            }
        }
    }
    work::write_settings(&core.db.lock().unwrap(), &params.settings)
}

/// Every registered harness as the briefing Settings surface needs it: certified
/// or refused with the gate's reason, plus the cheapest capable default model.
pub fn work_briefing_options(core: &Arc<BridgeCore>) -> wire::WorkBriefingOptions {
    let harnesses = core
        .adapter_registry
        .descriptors()
        .into_iter()
        .map(|descriptor| {
            let certification = crate::briefing_policy::certify_briefing(
                &descriptor.id,
                descriptor.version.as_deref(),
            );
            let supported = certification.is_ok();
            // The cheapest capable model is the Fast-tier default. Chosen here,
            // at the settings layer, because `resolve_briefing` deliberately
            // refuses to invent a model at run time.
            let default_model = supported
                .then(|| {
                    core.adapter_registry
                        .resolve_model(&descriptor.id, CapabilityTier::Fast, None)
                        .ok()
                        .map(|resolution| resolution.actual_model)
                })
                .flatten();
            // The connectors this harness itself holds, so Settings offers
            // narrowing to what actually exists. Only a certified harness gets
            // the (subprocess-backed) discovery: an uncertified one runs
            // nothing, so there is nothing to narrow.
            let connectors = (supported && descriptor.id == "claude")
                .then(|| {
                    let configuration = crate::marketplace::claude_sdk_configuration();
                    configuration
                        .mcp_servers
                        .keys()
                        .map(|instance| wire::WorkBriefingConnector {
                            id: instance.clone(),
                            family: crate::work_briefing_live::family_for_server(instance)
                                .map(|family| family.as_str().to_owned())
                                .unwrap_or_else(|| "unknown".to_owned()),
                            connected: configuration
                                .connector_health
                                .get(instance)
                                .copied()
                                .flatten(),
                        })
                        .collect()
                })
                .unwrap_or_default();
            wire::WorkBriefingHarness {
                supported,
                reason: certification.err().map(|unsupported| unsupported.reason()),
                default_model,
                models: descriptor
                    .models
                    .iter()
                    .map(|model| wire::WorkBriefingModel {
                        id: model.id.clone(),
                        label: model.label.clone(),
                        tier: model.tier.as_str().to_owned(),
                        default_for_briefing: model.tier == CapabilityTier::Fast
                            && model.default_for_tier,
                    })
                    .collect(),
                connectors,
                id: descriptor.id,
                label: descriptor.label,
                available: descriptor.available,
            }
        })
        .collect();
    wire::WorkBriefingOptions { harnesses }
}

/// Trigger a briefing run. Every trigger — this one, app focus, and the cadence
/// thread — funnels through `work_briefing_trigger::claim`, so racing calls
/// start at most one run and the others observe it.
///
/// Returns immediately: a claimed run executes on its own thread and lands on
/// the run row, never in this response. The board's `suggestions.state` is how
/// a client follows it.
pub fn run_work_briefing(
    core: &Arc<BridgeCore>,
    params: &wire::RunBriefingParams,
) -> Result<wire::WorkBriefReceipt, BridgeError> {
    let registry = core.adapter_registry.clone();
    let versions = move |harness: &str| {
        registry
            .descriptors()
            .into_iter()
            .find(|descriptor| descriptor.id == harness)
            .and_then(|descriptor| descriptor.version)
    };
    let outcome = {
        let db = core.db.lock().unwrap();
        crate::work_briefing_trigger::claim(&db, params.trigger, &versions, chrono::Utc::now())?
    };
    Ok(match outcome {
        crate::work_briefing_trigger::ClaimOutcome::Claimed(run) => {
            let run_id = run.run_id.clone();
            let worker_core = core.clone();
            thread::spawn(move || crate::work_briefing_live::execute(&worker_core, run));
            wire::WorkBriefReceipt {
                outcome: wire::WorkBriefReceiptOutcome::Started,
                run_id: Some(run_id),
                code: None,
                detail: None,
            }
        }
        crate::work_briefing_trigger::ClaimOutcome::Observed { run_id } => wire::WorkBriefReceipt {
            outcome: wire::WorkBriefReceiptOutcome::Observed,
            run_id: Some(run_id),
            code: None,
            detail: None,
        },
        crate::work_briefing_trigger::ClaimOutcome::Refused { code, detail } => {
            wire::WorkBriefReceipt {
                outcome: wire::WorkBriefReceiptOutcome::Refused,
                run_id: None,
                code: Some(code),
                detail: Some(detail),
            }
        }
    })
}

/// Ask the active briefing run to stop. The run loop notices the flag, stops
/// the provider, records terminal status and measured usage, and leaves the
/// last good board intact.
pub fn cancel_work_briefing(core: &Arc<BridgeCore>) -> Result<wire::WorkBriefReceipt, BridgeError> {
    let cancelled = crate::work_briefing_trigger::request_cancel(&core.db.lock().unwrap())?;
    Ok(match cancelled {
        Some(run_id) => wire::WorkBriefReceipt {
            outcome: wire::WorkBriefReceiptOutcome::Observed,
            run_id: Some(run_id),
            code: None,
            detail: Some("cancellation requested; the run settles on its own thread".into()),
        },
        None => wire::WorkBriefReceipt {
            outcome: wire::WorkBriefReceiptOutcome::Refused,
            run_id: None,
            code: Some("not_running".into()),
            detail: Some("no briefing run is active".into()),
        },
    })
}

// --- base-branch divergence ----------------------------------------------------

/// Cache a divergence reading the user just paid for.
///
/// The Work board reads observations, never git, so a measurement taken on a
/// user's behalf should update the board instead of being thrown away. Failure
/// to cache is not failure to answer: the caller still gets its reading.
fn cache_base_divergence(
    core: &Arc<BridgeCore>,
    session_id: &str,
    divergence: &git::BaseBranchDivergence,
) {
    let db = core.db.lock().unwrap();
    let workspace_id: Option<String> = db
        .query_row(
            "SELECT workspace_id FROM sessions WHERE id=?1",
            params![session_id],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    if let Some(workspace_id) = workspace_id {
        let _ = work_observation::record_base_divergence(
            &db,
            &workspace_id,
            Ok(divergence),
            chrono::Utc::now(),
        );
    }
}

/// How far this session's workspace has drifted from the branch it builds on.
/// Read-only; `fetch` controls whether the network is consulted.
pub fn workspace_base_divergence(
    core: &Arc<BridgeCore>,
    session_id: &str,
    fetch: bool,
) -> Result<git::BaseBranchDivergence, BridgeError> {
    let workspace_id: Option<String> = core.db.lock().unwrap().query_row(
        "SELECT workspace_id FROM sessions WHERE id=?1",
        params![session_id],
        |row| row.get(0),
    )?;
    // Resolve under the lock, then drop it before Git: `fetch` has no timeout
    // and must not stall checkout, writes, or chat start for this workspace.
    let path = with_optional_workspace_lock(core, workspace_id.as_deref(), || {
        store::base_branch_path_for_session(&core.db.lock().unwrap(), session_id)
    })?
    .ok_or_else(|| BridgeError::Invalid("this session has no connected repository".into()))?;
    let divergence = git::base_branch_divergence(&path, fetch);
    cache_base_divergence(core, session_id, &divergence);
    Ok(divergence)
}

/// Read local tracking evidence from the checkout used by chat Git actions.
/// This never fetches or updates workspace board observations.
pub fn session_checkout_divergence(core: &Arc<BridgeCore>, session_id: &str) -> Result<git::BaseBranchDivergence, BridgeError> {
    let (path, _) = session_checkout(core, session_id)
        .ok_or_else(|| BridgeError::Invalid("this session has no connected repository".into()))?;
    let mut divergence = git::base_branch_divergence(&path, false);
    divergence.branch = git::current_branch(&path);
    divergence.dirty_files = Some(git::dirty_file_count(&path)?);
    Ok(divergence)
}

/// The "refresh" choice offered by a stale-base warning: fast-forward the
/// workspace onto its base ref. Refuses on a dirty tree, an active session, or
/// any history that is not a pure fast-forward.
pub fn refresh_workspace_base(
    core: &Arc<BridgeCore>,
    session_id: &str,
) -> Result<git::BaseBranchDivergence, BridgeError> {
    let workspace_id: Option<String> = core.db.lock().unwrap().query_row(
        "SELECT workspace_id FROM sessions WHERE id=?1",
        params![session_id],
        |row| row.get(0),
    )?;
    let path = with_optional_workspace_lock(core, workspace_id.as_deref(), || {
        store::base_branch_path_for_session(&core.db.lock().unwrap(), session_id)
    })?
    .ok_or_else(|| BridgeError::Invalid("this session has no connected repository".into()))?;
    // Fetch without the operation lock: `git fetch` has no timeout.
    let _ = git::base_branch_divergence(&path, true);
    let divergence = with_optional_workspace_lock(core, workspace_id.as_deref(), || {
        let (path, mut active) = {
            let db = core.db.lock().unwrap();
            // Same directory the measurement was taken at: the workspace root for
            // a workspace session, the session cwd only for a direct chat.
            let path = store::base_branch_path_for_session(&db, session_id)?.ok_or_else(|| {
                BridgeError::Invalid("this session has no connected repository".into())
            })?;
            let active: bool = db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sessions WHERE (id=?1 OR parent_session_id=?1) AND status IN ('starting','working','resuming','checkpointing'))",
                    params![session_id],
                    |row| row.get(0),
                )
                .unwrap_or(true);
            (path, active)
        };
        if let Some(workspace_id) = workspace_id.as_deref() {
            active |= core
                .runtimes
                .lock()
                .unwrap()
                .contains_key(&format!("terminal:{workspace_id}"));
        }
        git::fast_forward_to_base_fetching(&path, active, false)
    })?;
    cache_base_divergence(core, session_id, &divergence);
    {
        let db = core.db.lock().unwrap();
        let _ = store::event(
            &db,
            "workspace",
            "workspace.base_refreshed",
            session_id,
            &serde_json::to_string(&divergence).unwrap_or_default(),
        );
        // Durable, so the resolution is still visible after a reload instead of
        // leaving only the warning that prompted it.
        let resolved = agent::NormalizedEvent {
            kind: "workspace.stale_base".into(),
            item_id: Some(format!(
                "stale-base-{}@{}",
                divergence.base_ref.as_deref().unwrap_or("unknown"),
                divergence.base_commit.as_deref().unwrap_or("unknown")
            )),
            role: Some("system".into()),
            status: Some("resolved".into()),
            title: Some(format!(
                "Workspace refreshed onto {}",
                divergence.base_ref.as_deref().unwrap_or("its base branch")
            )),
            text: Some(divergence.summary()),
            data: serde_json::json!({
                "staleBase": true,
                "phase": "refreshed",
                "divergence": divergence,
                "choices": [],
            }),
        };
        if let Ok(stored) = store::session_event(
            &db,
            session_id,
            &resolved,
            &serde_json::json!({"workspace": true}),
        ) {
            drop(db);
            core.events.publish(CoreEvent::Agent(stored));
        }
    }
    core.events.publish(CoreEvent::StateChanged);
    Ok(divergence)
}

// --- worker worktree adoption --------------------------------------------------

/// Children of this session whose changes exist only in their own worktree.
pub fn pending_worker_adoptions(
    core: &Arc<BridgeCore>,
    session_id: &str,
) -> Result<Vec<worker_adoption::WorkerRepositoryBinding>, BridgeError> {
    worker_adoption::pending_for_parent(&core.db.lock().unwrap(), session_id)
}

// --- token and cost usage --------------------------------------------------------

/// Day or hour roll-ups of the usage ledger per harness and model.
pub fn usage_summary(
    core: &Arc<BridgeCore>,
    request: &usage_summary::UsageSummaryRequest,
) -> Result<usage_summary::UsageSummary, BridgeError> {
    crate::usage_dashboard::summarize(&core.db.lock().unwrap(), request, chrono::Utc::now().timestamp())
}

/// The Insights tab: the stored report, or a fresh one from a headless harness
/// turn over Bridge's own usage, prompt, and GitHub records. Blocking — the
/// run is bounded by `usage_insights::MAX_WALL_SECONDS`, inside the daemon
/// client's call timeout.
pub fn usage_insights(
    core: &Arc<BridgeCore>,
    params: &wire::InsightsParams,
) -> Result<wire::UsageInsightsResult, BridgeError> {
    crate::usage_insights::insights(core, params)
}

/// An org insight (#1437): the scope's digest from Bridge Cloud, a report
/// from one or two tool-less hidden turns, checked and posted. Blocking for
/// up to two turns of `usage_insights::MAX_WALL_SECONDS`; the daemon host
/// gives it a longer call timeout.
pub fn usage_run_org_insight(
    core: &Arc<BridgeCore>,
    params: &wire::RunOrgInsightParams,
) -> Result<wire::UsageRunOrgInsightResult, BridgeError> {
    crate::org_insights::run(core, params)
}

/// A team playbook drafted by an agent (#1440): the target's context from
/// Bridge Cloud, a rule from one or two tool-less hidden turns, checked and
/// posted as a candidate for an admin to review. Blocking like
/// [`usage_run_org_insight`].
pub fn usage_draft_org_playbook(
    core: &Arc<BridgeCore>,
    params: &wire::DraftOrgPlaybookParams,
) -> Result<wire::UsageDraftOrgPlaybookResult, BridgeError> {
    crate::org_playbooks::run(core, params)
}

/// The org insights the signed-in person may read, newest period first.
pub fn usage_list_org_insights(
    core: &Arc<BridgeCore>,
    params: &wire::ListOrgInsightsParams,
) -> Result<wire::UsageListOrgInsightsResult, BridgeError> {
    crate::org_insights::list(core, params)
}

/// Screen Time: stores the minutes the person was active in a Bridge window,
/// and which chat was open in some of them.
pub fn usage_record_presence(
    core: &Arc<BridgeCore>,
    params: &wire::RecordPresenceParams,
) -> Result<wire::UsageRecordPresenceResult, BridgeError> {
    let now_minute = chrono::Utc::now().timestamp().div_euclid(60);
    let recorded = crate::screen_time::record_presence(
        &lock_db(core),
        &params.minutes,
        params.chats.as_deref().unwrap_or_default(),
        now_minute,
    )?;
    Ok(wire::UsageRecordPresenceResult { recorded })
}

/// Screen Time: your time and agent time per local day, all-time totals, and
/// the range split by project, pull request, hour and harness.
/// The first ask also starts counting agent time from before Screen Time
/// existed, off the core mutex; the result says `counting` until it is done.
pub fn usage_screen_time(
    core: &Arc<BridgeCore>,
    params: &wire::ScreenTimeParams,
) -> Result<wire::UsageScreenTimeResult, BridgeError> {
    let result = crate::screen_time::screen_time(&lock_db(core), params)?;
    if result.agent_history == wire::ScreenTimeAgentHistory::Counting {
        crate::screen_time::ensure_backfill(core);
    }
    Ok(result)
}

pub fn list_usage_price_overrides(
    core: &Arc<BridgeCore>,
) -> Result<Vec<usage_pricing::PriceOverride>, BridgeError> {
    usage_pricing::list_price_overrides(&core.db.lock().unwrap())
}

/// Set a user rate for one model and return every override in force.
pub fn set_usage_price_override(
    core: &Arc<BridgeCore>,
    model: &str,
    input_microusd_per_mtok: i64,
    output_microusd_per_mtok: i64,
    cache_read_microusd_per_mtok: Option<i64>,
    cache_write_microusd_per_mtok: Option<i64>,
) -> Result<Vec<usage_pricing::PriceOverride>, BridgeError> {
    let db = core.db.lock().unwrap();
    usage_pricing::set_price_override(
        &db,
        model,
        input_microusd_per_mtok,
        output_microusd_per_mtok,
        cache_read_microusd_per_mtok,
        cache_write_microusd_per_mtok,
    )?;
    usage_pricing::list_price_overrides(&db)
}

pub fn clear_usage_price_override(
    core: &Arc<BridgeCore>,
    model: &str,
) -> Result<Vec<usage_pricing::PriceOverride>, BridgeError> {
    let db = core.db.lock().unwrap();
    usage_pricing::clear_price_override(&db, model)?;
    usage_pricing::list_price_overrides(&db)
}

/// Fetch a fresh LiteLLM rate table and cache it. The only place usage
/// pricing touches the network, and only because a client asked. The fetch
/// runs before the database lock is taken so a slow upstream never stalls
/// other callers.
pub fn refresh_usage_rates(
    core: &Arc<BridgeCore>,
) -> Result<usage_pricing::PricingStatus, BridgeError> {
    let document = usage_pricing::fetch_rate_document()?;
    usage_pricing::refresh_rates_from_document(&core.db.lock().unwrap(), &document)
}

/// The history sources the importers can see on this machine, with what has
/// been indexed from each. Discovery reads the filesystem, so it runs before
/// the database lock is taken.
pub fn list_usage_history_sources(
    core: &Arc<BridgeCore>,
) -> Result<Vec<usage_history::UsageHistorySource>, BridgeError> {
    let env = usage_import::SourceEnv::from_process();
    crate::usage_dashboard::list_sources(&core.db.lock().unwrap(), &env)
}

/// One bounded local import pass and, when selected, a shared Cursor dashboard refresh.
pub fn scan_usage_history(
    core: &Arc<BridgeCore>,
    max_records: Option<usize>,
    source_ids: Option<&[String]>,
) -> Result<usage_import::ScanReport, BridgeError> {
    let env = usage_import::SourceEnv::from_process();
    crate::usage_dashboard::scan(core, &env, max_records, source_ids)
}

// --- menu-bar meter (CodexBar port) ------------------------------------------------
// Static provider registry plus the shared refresh trigger. Live windows ride
// the existing `account-usage` event channel (see `refresh_account_usage`);
// pace math lives in `meter` (Rust) and `src/meter.ts` (TypeScript), both
// ported from CodexBar's `UsagePace.weekly`.

/// The meter registry: live providers plus planned CodexBar follow-ups.
pub fn meter_snapshot() -> meter::MeterRegistry {
    meter::registry_snapshot()
}

pub fn save_opencode_usage_session(core: &Arc<BridgeCore>, cookie: &str, workspace: &str) -> Result<(), BridgeError> {
    crate::provider_usage::credentials::save_opencode_session(cookie, workspace).map_err(BridgeError::Invalid)?;
    crate::usage_overview::invalidate_opencode(core)
}

pub fn get_provider_usage_overviews(core: &Arc<BridgeCore>) -> Result<wire::ProviderUsageOverviews, BridgeError> {
    crate::usage_overview::provider_snapshots(core)
}

pub fn refresh_provider_usage_overviews(core: &Arc<BridgeCore>) -> Result<wire::ProviderUsageOverviews, BridgeError> {
    crate::usage_overview::refresh_providers(core)
}

/// Explicit user action only; scheduled collectors use the noninteractive method.
pub fn refresh_provider_usage_overviews_interactive(core: &Arc<BridgeCore>) -> Result<wire::ProviderUsageOverviews, BridgeError> {
    crate::usage_overview::refresh_providers_interactive(core)
}

pub fn redeem_provider_usage_reset(core: &Arc<BridgeCore>, params: &wire::RedeemProviderUsageResetParams) -> Result<wire::RedeemProviderUsageResetResult, BridgeError> {
    crate::usage_overview::redeem_reset(core, params)
}

pub fn get_usage_overview(core: &Arc<BridgeCore>) -> Result<wire::UsageOverviewSnapshot, BridgeError> {
    crate::usage_overview::snapshot(core)
}

pub fn refresh_usage_overview(core: &Arc<BridgeCore>) -> Result<wire::UsageOverviewSnapshot, BridgeError> {
    crate::usage_overview::refresh(core)
}

pub fn get_menu_bar_settings(core: &Arc<BridgeCore>) -> Result<wire::MenuBarSettings, BridgeError> {
    crate::menu_bar::load(&core.db.lock().unwrap())
}

pub fn save_menu_bar_settings(core: &Arc<BridgeCore>, settings: &wire::MenuBarSettings) -> Result<wire::MenuBarSettings, BridgeError> {
    crate::menu_bar::save(&core.db.lock().unwrap(), settings)
}

/// Trigger the shared account-usage refresh (Claude `/usage` probe plus Codex,
/// from a live session when there is one and from its rollouts when there is
/// not); results arrive on the `account-usage` channel.
///
/// Coalesced: calls within 10 seconds of an accepted one return `Ok` without
/// spawning another probe pair. Neither the tray menu nor the popover button
/// can show a spinner, so rapid re-clicks would otherwise stack a Claude PTY
/// probe per click — the hammering the adaptive policy exists to prevent.
pub fn refresh_meter(core: &Arc<BridgeCore>) -> Result<(), BridgeError> {
    static LAST_REFRESH_MS: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
    let now = chrono::Utc::now().timestamp_millis();
    if now - LAST_REFRESH_MS.load(std::sync::atomic::Ordering::SeqCst) < 10_000 {
        return Ok(());
    }
    LAST_REFRESH_MS.store(now, std::sync::atomic::Ordering::SeqCst);
    core.refresh_account_usage()
}

// --- worktree inventory --------------------------------------------------------

pub fn get_worker_settings(core: &Arc<BridgeCore>, workspace_id: &str) -> Result<wire::WorkerSettings, BridgeError> {
    crate::worker_settings::load(&core.db.lock().unwrap(), workspace_id)
}

pub fn save_worker_settings(core: &Arc<BridgeCore>, workspace_id: &str, settings: &wire::WorkerSettings) -> Result<wire::WorkerSettings, BridgeError> {
    crate::worker_settings::save(&core.db.lock().unwrap(), workspace_id, settings)
}

pub fn get_reviewer_settings(core: &Arc<BridgeCore>) -> Result<wire::ReviewerSettingsResult, BridgeError> {
    Ok(crate::reviewer_settings::view(crate::reviewer_settings::load(&core.db.lock().unwrap())?))
}

pub fn save_reviewer_settings(core: &Arc<BridgeCore>, settings: &wire::ReviewerSettings) -> Result<wire::ReviewerSettingsResult, BridgeError> {
    Ok(crate::reviewer_settings::view(crate::reviewer_settings::save(&core.db.lock().unwrap(), settings)?))
}

pub fn get_limit_recovery_settings(core: &Arc<BridgeCore>) -> Result<wire::LimitRecoverySettings, BridgeError> {
    crate::limit_recovery::load_settings(&lock_db(core))
}

/// Store what a chat does when a usage limit stops it. A backup must name a
/// harness this Bridge has an adapter for, and a model that harness lists.
pub fn save_limit_recovery_settings(
    core: &Arc<BridgeCore>,
    settings: &wire::LimitRecoverySettings,
) -> Result<wire::LimitRecoverySettings, BridgeError> {
    let descriptors = core.adapter_registry.descriptors();
    if let Some(backup) = settings.backup.as_ref().filter(|backup| !backup.harness.trim().is_empty()) {
        let harness = backup.harness.trim().to_ascii_lowercase();
        if let (Some(descriptor), Some(model)) = (
            descriptors.iter().find(|adapter| adapter.id == harness),
            backup.model.as_deref().map(str::trim).filter(|model| !model.is_empty()),
        ) {
            if !descriptor.models.is_empty() {
                let option = descriptor.models.iter().find(|option| option.id == model)
                    .ok_or_else(|| BridgeError::Invalid(format!("{model} is not a model {harness} lists; refresh models")))?;
                // Refused now rather than when the limit hits: a backup the
                // switch would reject is no backup at all.
                selected_chat_effort(option, backup.effort.map(effort_wire_name), None)?;
            }
        }
    }
    let saved = crate::limit_recovery::save_settings(&lock_db(core), settings, |harness| {
        descriptors.iter().any(|adapter| adapter.id == harness)
    })?;
    Ok(saved)
}

fn effort_wire_name(effort: wire::Effort) -> &'static str {
    match effort {
        wire::Effort::Low => "low",
        wire::Effort::Medium => "medium",
        wire::Effort::High => "high",
        wire::Effort::Xhigh => "xhigh",
    }
}

pub fn limit_recovery_status(core: &Arc<BridgeCore>, session_id: &str) -> Result<wire::LimitRecoveryStatus, BridgeError> {
    crate::limit_recovery::status(&lock_db(core), session_id)
}

pub fn cancel_limit_recovery(core: &Arc<BridgeCore>, session_id: &str) -> Result<wire::LimitRecoveryStatus, BridgeError> {
    let db = lock_db(core);
    crate::limit_recovery::cancel(&db, session_id, chrono::Utc::now())?;
    let status = crate::limit_recovery::status(&db, session_id)?;
    drop(db);
    core.events.publish(crate::events::CoreEvent::StateChanged);
    Ok(status)
}

/// "Resume now" on the banner: act on the chat's pending row without waiting
/// for its due time. Runs the same guarded pass the loop runs.
pub fn resume_limit_recovery(core: &Arc<BridgeCore>, session_id: &str) -> Result<wire::LimitRecoveryStatus, BridgeError> {
    let now = chrono::Utc::now();
    if !crate::limit_recovery::make_due_now(&lock_db(core), session_id, now)? {
        return Err(BridgeError::Invalid("This chat has no recovery waiting".into()));
    }
    let report = crate::limit_recovery::tick(&core.db, &crate::limit_recovery::LiveActions { core }, now)?;
    if let Some((_, message)) = report.failed.iter().find(|(id, _)| id == session_id) {
        return Err(BridgeError::Invalid(message.clone()));
    }
    core.events.publish(crate::events::CoreEvent::StateChanged);
    crate::limit_recovery::status(&lock_db(core), session_id)
}

/// The store lock, through a poisoned mutex.
#[track_caller]
fn lock_db(core: &Arc<BridgeCore>) -> crate::runtime::DbGuard<'_> {
    core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Deliver a chat's queued input now, resuming its adapter if it is gone.
pub fn deliver_queued_input(core: &Arc<BridgeCore>, params: &wire::DeliverQueuedInputParams) -> Result<wire::DeliverQueuedInputResult, BridgeError> {
    use crate::live_turn::QueuedDelivery;
    let disposition = match crate::live_turn::deliver_queued_now(core, &params.session_id)? {
        QueuedDelivery::Delivered => wire::QueuedInputDelivery::Delivered,
        QueuedDelivery::NothingQueued => wire::QueuedInputDelivery::NothingQueued,
        QueuedDelivery::AfterCurrentTurn => wire::QueuedInputDelivery::AfterCurrentTurn,
    };
    Ok(wire::DeliverQueuedInputResult { disposition })
}

pub fn list_attention(core: &Arc<BridgeCore>, params: &wire::ListAttentionParams) -> Result<wire::ListAttentionResult, BridgeError> {
    let page = crate::attention::list(&core.db.lock().unwrap(), params.after_sequence, params.limit, params.unseen_only)?;
    Ok(wire::ListAttentionResult {
        items: page.items.into_iter().map(attention_item).collect(),
        latest_sequence: page.latest_sequence,
    })
}

fn wire_attention_kind(kind: crate::attention::AttentionKind) -> wire::AttentionKind {
    use crate::attention::AttentionKind;
    match kind {
        AttentionKind::Finished => wire::AttentionKind::Finished,
        AttentionKind::Failed => wire::AttentionKind::Failed,
        AttentionKind::NeedsYou => wire::AttentionKind::NeedsYou,
        AttentionKind::Escalation => wire::AttentionKind::Escalation,
        AttentionKind::Posted => wire::AttentionKind::Posted,
    }
}

/// Wait on a chat's ledger state. Blocks the calling thread, never a lock.
pub fn wait_session(core: &Arc<BridgeCore>, params: &wire::WaitParams) -> Result<wire::WaitResult, BridgeError> {
    use crate::attention_wait::WaitState;
    let until = params
        .until
        .iter()
        .map(|state| match state {
            wire::WaitState::Finished => Ok(WaitState::Finished),
            wire::WaitState::Failed => Ok(WaitState::Failed),
            wire::WaitState::NeedsYou => Ok(WaitState::NeedsYou),
            wire::WaitState::Idle => Ok(WaitState::Idle),
            wire::WaitState::Other => Err(BridgeError::Invalid("unknown state in until".into())),
        })
        .collect::<Result<Vec<_>, _>>()?;
    let outcome = crate::attention_wait::wait(
        core,
        &params.session_id,
        &until,
        params.timeout_ms.map(std::time::Duration::from_millis),
        params.after_sequence,
    )?;
    Ok(wire::WaitResult {
        state: match outcome.state {
            WaitState::Finished => wire::WaitState::Finished,
            WaitState::Failed => wire::WaitState::Failed,
            WaitState::NeedsYou => wire::WaitState::NeedsYou,
            WaitState::Idle => wire::WaitState::Idle,
        },
        matched: outcome.matched,
        item: outcome.item.map(attention_item),
    })
}

fn attention_item(row: crate::attention::AttentionRow) -> wire::AttentionItem {
    use crate::attention::Severity;
    wire::AttentionItem {
        sequence: row.sequence,
        id: row.id,
        kind: wire_attention_kind(row.kind),
        severity: match row.severity {
            Severity::Informational => wire::AttentionSeverity::Informational,
            Severity::Actionable => wire::AttentionSeverity::Actionable,
        },
        session_id: row.session_id,
        approval_event_id: row.approval_event_id,
        title: row.title,
        body: row.body,
        created_at: row.created_at,
        resolved_at: row.resolved_at,
        seen_at: row.seen_at,
    }
}

/// Seen is a server fact: opening a chat on any client clears it everywhere,
/// so every client hears about it through `attention/changed`.
pub fn mark_attention_seen(core: &Arc<BridgeCore>, params: &wire::MarkAttentionSeenParams) -> Result<wire::MarkAttentionSeenResult, BridgeError> {
    let updated = crate::attention::mark_seen(&core.db.lock().unwrap(), &params.session_id)?;
    if updated > 0 {
        core.events.publish(CoreEvent::AttentionChanged);
    }
    Ok(wire::MarkAttentionSeenResult { updated: u32::try_from(updated).unwrap_or(u32::MAX) })
}

/// The person marks a chat unread by hand. Like seen, it is a server fact, so
/// every client's dot and badge follow it through `attention/changed`.
pub fn mark_attention_unread(core: &Arc<BridgeCore>, params: &wire::MarkAttentionUnreadParams) -> Result<wire::MarkAttentionUnreadResult, BridgeError> {
    let updated = crate::attention::mark_unread(&core.db.lock().unwrap(), &params.session_id)?;
    if updated > 0 {
        core.events.publish(CoreEvent::AttentionChanged);
    }
    Ok(wire::MarkAttentionUnreadResult { updated: u32::try_from(updated).unwrap_or(u32::MAX) })
}

/// An agent asks for the person. Posts one `posted` row for the chat, or says
/// the chat is rate limited.
pub fn post_attention(core: &Arc<BridgeCore>, params: &wire::PostParams) -> Result<wire::PostResult, BridgeError> {
    let severity = match params.severity {
        Some(wire::AttentionSeverity::Actionable) => crate::attention::Severity::Actionable,
        _ => crate::attention::Severity::Informational,
    };
    let outcome = crate::attention::post(
        &core.db.lock().unwrap(),
        &params.session_id,
        &params.title,
        params.body.as_deref(),
        severity,
        chrono::Utc::now(),
    )?;
    Ok(match outcome {
        crate::attention::PostOutcome::Shown(_) => {
            core.events.publish(CoreEvent::AttentionChanged);
            wire::PostResult { shown: true, reason: wire::PostReason::Shown }
        }
        crate::attention::PostOutcome::RateLimited => wire::PostResult { shown: false, reason: wire::PostReason::RateLimited },
    })
}

/// Renew one client's presence lease and say whether it posts OS banners.
pub fn report_presence(core: &Arc<BridgeCore>, params: &wire::ReportPresenceParams) -> Result<wire::ReportPresenceResult, BridgeError> {
    let kind = match params.client_kind {
        wire::PresenceClientKind::Desktop => crate::attention_presence::ClientKind::Desktop,
        wire::PresenceClientKind::Web => crate::attention_presence::ClientKind::Web,
    };
    let banner_owner = core.attention_presence.report(&params.client_id, kind, params.can_post_banners, params.focused, params.gone, std::time::Instant::now());
    Ok(wire::ReportPresenceResult { banner_owner })
}

/// What is still unread, rolled up to the chats a person sees. Clients reread
/// it on `attention/changed`.
pub fn unread_summary(core: &Arc<BridgeCore>) -> Result<wire::UnreadSummary, BridgeError> {
    let summary = crate::attention::unread_summary(&core.db.lock().unwrap())?;
    let count = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
    Ok(wire::UnreadSummary {
        total: count(summary.total()),
        needs_you: count(summary.needs_you()),
        by_chat: summary.by_chat.into_iter().map(|(id, kind)| (id, wire_attention_kind(kind))).collect(),
        by_session: summary.by_session.into_iter().map(|(id, kind)| (id, wire_attention_kind(kind))).collect(),
    })
}

pub fn get_delegation_notify_settings(core: &Arc<BridgeCore>, params: &wire::GetDelegationNotifySettingsParams) -> Result<wire::DelegationNotifySettingsView, BridgeError> {
    crate::delegation_notify::view(&core.db.lock().unwrap(), params.session_id.as_deref())
}

pub fn save_delegation_notify_settings(core: &Arc<BridgeCore>, params: &wire::SaveDelegationNotifySettingsParams) -> Result<wire::DelegationNotifySettingsView, BridgeError> {
    crate::delegation_notify::save(&core.db.lock().unwrap(), params)
}

pub fn get_early_compaction_settings(core: &Arc<BridgeCore>, params: &wire::GetEarlyCompactionSettingsParams) -> Result<wire::EarlyCompactionSettingsView, BridgeError> {
    crate::early_compaction_settings::view(&lock_db(core), params.session_id.as_deref())
}

/// Waits on the input lease, so a host must call it off its UI thread.
pub fn save_early_compaction_settings(core: &Arc<BridgeCore>, params: &wire::SaveEarlyCompactionSettingsParams) -> Result<wire::EarlyCompactionSettingsView, BridgeError> {
    crate::early_compaction_settings::save(core, params)
}

pub fn get_attribution_settings(core: &Arc<BridgeCore>) -> Result<wire::AttributionSettings, BridgeError> {
    crate::attribution_settings::load(&core.db.lock().unwrap())
}

pub fn save_attribution_settings(core: &Arc<BridgeCore>, params: &wire::SaveAttributionSettingsParams) -> Result<wire::AttributionSettings, BridgeError> {
    crate::attribution_settings::save(&core.db.lock().unwrap(), params)
}

/// Every worktree Bridge knows about, with the last assessment of what may be
/// done with it. A read: the sweep owns reclaiming.
pub fn list_worktrees(
    core: &Arc<BridgeCore>,
) -> Result<Vec<worktree_registry::WorktreeInventoryEntry>, BridgeError> {
    worktree_registry::inventory(&core.db.lock().unwrap())
}

/// What the worktrees cost against the caps in force.
pub fn worktree_usage(
    core: &Arc<BridgeCore>,
) -> Result<worktree_registry::WorktreeUsage, BridgeError> {
    worktree_registry::usage(
        &core.db.lock().unwrap(),
        &worktree_registry::WorktreeRetention::default(),
    )
}

/// Put one chat away and reclaim the checkout it owns.
///
/// Deliberately *not* `archive_workspace`. That archives a workspace, which
/// deletes every session in it — and a workspace here holds many chats (one on
/// the machine this was written for holds 836), so wiring a per-chat button to
/// it would destroy hundreds of unrelated conversations to reclaim one
/// directory.
///
/// History is kept. The session row, its forest entries and its evidence all
/// survive; the chat is marked archived so it is no longer listed, and its own
/// worktree goes through the same classification and refusals as any other
/// reclaim. A checkout that cannot be proven expendable is *kept* rather than
/// blocking the archive, and the reason comes back with the result — putting a
/// conversation away should not require first resolving its uncommitted work.
pub fn list_archived_chats(core: &Arc<BridgeCore>, request: &wire::ListArchivedChatsParams) -> Result<wire::ArchivedChatsResult, BridgeError> {
    let db = core.db.lock().unwrap();
    let mut statement = db.prepare(
        "WITH RECURSIVE family(root_id,id) AS (
             SELECT id,id FROM sessions WHERE archived_at IS NOT NULL AND (?3 IS NULL OR id=?3)
             UNION
             SELECT f.root_id,s.id FROM sessions s JOIN family f ON s.parent_session_id=f.id
         )
         SELECT s.id,COALESCE(NULLIF(s.title,''),s.label),s.harness,w.title,COALESCE(s.archived_at,r.archived_at)
         FROM sessions s LEFT JOIN workspaces w ON w.id=s.workspace_id
         LEFT JOIN sessions r ON r.id=?3
         WHERE (?3 IS NULL AND s.archived_at IS NOT NULL
             AND NOT EXISTS(SELECT 1 FROM family f WHERE f.id=s.id AND f.root_id<>s.id)
             AND EXISTS(SELECT 1 FROM family f JOIN sessions child ON child.id=f.id
                 WHERE f.root_id=s.id AND instr(lower(COALESCE(child.title,'')||' '||child.label||' '||COALESCE(w.title,'')),lower(?1))>0))
            OR (?3 IS NOT NULL
                AND EXISTS(SELECT 1 FROM family f WHERE f.root_id=?3 AND f.id=s.id AND f.id<>f.root_id)
                AND instr(lower(COALESCE(s.title,'')||' '||s.label||' '||COALESCE(w.title,'')),lower(?1))>0)
         ORDER BY COALESCE(s.archived_at,r.archived_at) DESC,s.id LIMIT 51 OFFSET ?2",
    )?;
    let mut chats = statement.query_map(params![request.query.trim(), request.offset, request.root_session_id], |row| {
        Ok(wire::ArchivedChat { id: row.get(0)?, title: row.get(1)?, harness: row.get(2)?, workspace_title: row.get(3)?, archived_at: row.get(4)? })
    })?.collect::<Result<Vec<_>, _>>()?;
    let has_more = chats.len() > 50;
    chats.truncate(50);
    Ok(wire::ArchivedChatsResult { chats, has_more })
}

/// Visibility only: never restore a checkout or start a provider here.
pub fn unarchive_chat(core: &Arc<BridgeCore>, session_id: &str) -> Result<(), BridgeError> {
    {
        let mut db = core.db.lock().unwrap();
        let tx = db.transaction()?;
        let archived: Option<String> = tx.query_row("SELECT archived_at FROM sessions WHERE id=?1", params![session_id], |row| row.get(0))?;
        if archived.is_some() {
            tx.execute("UPDATE sessions SET archived_at=NULL,archived_with_workspace=NULL WHERE id=?1", params![session_id])?;
            store::event(&tx, "user", "session.unarchived", session_id, "Chat returned to history; no checkout restored or model started")?;
            // A chat back in history needs its project in view, or it would
            // sit under a project nothing lists. Its siblings stay archived.
            crate::project_archive::restore_project_of_chat_tx(&tx, session_id)?;
        }
        tx.commit()?;
    }
    core.events.publish(CoreEvent::StateChangedScoped(crate::events::StateChangeScope::Sessions));
    Ok(())
}

/// The longest name a person can give a chat, in characters.
pub const MAX_CHAT_TITLE_CHARS: usize = 200;

/// Stores `title` as the person's own name for the chat: with no recorded
/// source it outranks every automatic title, so the namer never replaces it.
/// An empty title clears it, and Bridge names the chat again.
pub fn rename_chat(core: &Arc<BridgeCore>, session_id: &str, title: &str) -> Result<(), BridgeError> {
    let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
    if title.chars().count() > MAX_CHAT_TITLE_CHARS {
        return Err(BridgeError::Invalid(format!("A chat name can be at most {MAX_CHAT_TITLE_CHARS} characters.")));
    }
    {
        let mut db = core.db.lock().unwrap();
        let tx = db.transaction()?;
        let stored = if title.is_empty() { None } else { Some(title.as_str()) };
        let changed = tx.execute(
            "UPDATE sessions SET title=?2,title_source=NULL,title_ladder=NULL,title_ladder_for=NULL WHERE id=?1",
            params![session_id, stored],
        )?;
        if changed == 0 {
            return Err(BridgeError::Invalid(format!("No chat {session_id}")));
        }
        let detail = if title.is_empty() { "Chat name given back to Bridge".to_string() } else { format!("Chat renamed to {title}") };
        store::event(&tx, "user", "session.renamed", session_id, &detail)?;
        tx.commit()?;
    }
    core.events.publish(CoreEvent::StateChangedScoped(crate::events::StateChangeScope::Sessions));
    Ok(())
}

pub fn archive_chat(
    core: &Arc<BridgeCore>,
    session_id: &str,
) -> Result<worktree_registry::ArchiveChatResult, BridgeError> {
    let result = archive_chat_quietly(core, session_id, None)?;
    core.events.publish(CoreEvent::StateChangedScoped(crate::events::StateChangeScope::Sessions));
    Ok(result)
}

/// [`archive_chat`] without the state-changed hint, so a project archive can
/// put hundreds of chats away and announce once. `project` marks the chat as
/// put away by that project's archive, which is what restoring the project
/// brings back.
pub(crate) fn archive_chat_quietly(
    core: &Arc<BridgeCore>,
    session_id: &str,
    project: Option<&str>,
) -> Result<worktree_registry::ArchiveChatResult, BridgeError> {
    // An incognito chat is not put away: it ends, and Bridge erases it.
    if crate::incognito::end(core, session_id)? {
        crate::org_changes::expire_for_session(session_id);
        return Ok(worktree_registry::ArchiveChatResult { archived: true, bytes_freed: 0, worktree_detail: None });
    }
    put_chat_away(core, session_id, project)
}

/// Hide a chat that is kept, stop its family and reclaim its worktree.
fn put_chat_away(
    core: &Arc<BridgeCore>,
    session_id: &str,
    project: Option<&str>,
) -> Result<worktree_registry::ArchiveChatResult, BridgeError> {
    // Hold every hidden session's lifecycle claim through shutdown and reclaim.
    // Acquire all claims before changing anything, so a concurrent launch fails
    // the archive without partially stopping the family.
    let family = {
        let db = core.db.lock().unwrap();
        // Resolve the requested row first: a missing id must not report success.
        db.query_row("SELECT id FROM sessions WHERE id=?1", [session_id], |row| row.get::<_, String>(0))?;
        let mut statement = db.prepare(
            "WITH RECURSIVE family(id) AS (
                SELECT id FROM sessions WHERE id=?1
                UNION SELECT s.id FROM sessions s JOIN family f ON s.parent_session_id=f.id
             ) SELECT id FROM family ORDER BY id",
        )?;
        let ids = statement.query_map([session_id], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        ids
    };
    let _claims = family.iter()
        .map(|id| core.claim_session_lifecycle_after_warmup(id, "archive chat"))
        .collect::<Result<Vec<_>, _>>()?;
    {
        let db = core.db.lock().unwrap();
        let tx = db.unchecked_transaction()?;
        // A worker finishing shutdown frees a pool slot. Cancel this family's
        // queued delegations before that slot can dispatch a hidden successor.
        for id in &family {
            tx.execute(
                "UPDATE worker_queue SET queue_status='cancelled',blocked_at=NULL,
                    last_error='parent chat archived',updated_at=?2
                 WHERE parent_session_id=?1 AND queue_status IN ('queued','dispatching','blocked_on_human')",
                params![id, chrono::Utc::now().to_rfc3339()],
            )?;
        }
        tx.commit()?;
    }
    // Retire the parent first so a worker cancellation cannot start a new turn
    // on it while the rest of the family is being shut down.
    live_turn::stop_session_for_archive(core, session_id, live_turn::StopCause::User)?;
    for id in family.iter().filter(|id| id.as_str() != session_id) {
        live_turn::stop_session_for_archive(core, id, live_turn::StopCause::User)?;
    }
    let owned = { worktree_registry::owned_by_session(&core.db.lock().unwrap(), session_id)? };
    let reclaim = match owned {
        Some(record) => Some(worktree_registry::reclaim(
            &core.db,
            &core.worktrees,
            &record.id,
            &worktree_registry::WorktreeRetention::default(),
            false,
        )?),
        None => None,
    };

    {
        let db = core.db.lock().unwrap();
        let tx = db.unchecked_transaction()?;
        let now = chrono::Utc::now().to_rfc3339();
        tx.execute(
            "UPDATE sessions SET archived_at=?2,ended_at=COALESCE(ended_at,?2),active_turn_id=NULL,
                    archived_with_workspace=?3
              WHERE id=?1 AND archived_at IS NULL",
            params![session_id, now, project],
        )?;
        // Settle delivery atomically with visibility. A sweep may have queued
        // a result during shutdown, or may not run until after an immediate
        // restore. Outbox ids reference the canonical parent result entries;
        // keep those entries while retiring their model delivery obligations.
        for id in &family {
            tx.execute(
                "UPDATE queued_session_input SET state='abandoned' WHERE session_id=?1 AND state='queued'",
                [id],
            )?;
            tx.execute(
                "UPDATE durable_outbox SET status='delivered',delivered_at=?2
                 WHERE destination='parent' AND event_type='worker.result' AND status='pending'
                   AND id IN (SELECT id FROM session_entries WHERE session_id=?1 AND kind='worker.result')",
                params![id, now],
            )?;
        }
        tx.commit()?;
    }
    finish_chat_archive(core, session_id, &family, reclaim)
}

fn finish_chat_archive(
    core: &Arc<BridgeCore>,
    session_id: &str,
    family: &[String],
    reclaim: Option<worktree_registry::WorktreeReclaimResult>,
) -> Result<worktree_registry::ArchiveChatResult, BridgeError> {
    for id in family {
        crate::org_changes::expire_for_session(id);
    }
    {
        let db = core.db.lock().unwrap();
        let freed = reclaim
            .as_ref()
            .filter(|outcome| outcome.reclaimed)
            .map(|outcome| worktree_registry::human_bytes(outcome.bytes_freed.max(0) as u64))
            .unwrap_or_else(|| "nothing".to_owned());
        store::event(
            &db,
            "supervisor",
            "session.archived",
            session_id,
            &format!("Chat archived; reclaimed {freed}"),
        )?;
    }
    {
        // An archived chat is done: its pending memory extraction need not
        // wait out the quiet period.
        let db = lock_db(core);
        if let Err(error) = crate::memory_extraction::due_now(&db, session_id, chrono::Utc::now()) {
            eprintln!("[memory] archive could not hurry extraction for {session_id}: {error}");
        }
    }
    Ok(worktree_registry::ArchiveChatResult {
        archived: true,
        bytes_freed: reclaim
            .as_ref()
            .filter(|outcome| outcome.reclaimed)
            .map(|outcome| outcome.bytes_freed)
            .unwrap_or(0),
        worktree_detail: reclaim
            .filter(|outcome| !outcome.reclaimed)
            .and_then(|outcome| outcome.detail),
    })
}

/// Reclaim one checkout because a person asked. A refusal comes back in the
/// result, with its reason, rather than as an error.
///
/// `force` is the one place a client can widen what "asked" covers: it lets a
/// person remove a checkout the sweep would never touch on its own —
/// uncommitted changes, or one git cannot vouch for — because they can see it
/// and have decided for themselves. It changes nothing about what Bridge
/// still refuses unconditionally: a checkout it did not create, one outside
/// its namespace, or one a live session owns.
pub fn reclaim_worktree(
    core: &Arc<BridgeCore>,
    worktree_id: &str,
    force: bool,
) -> Result<worktree_registry::WorktreeReclaimResult, BridgeError> {
    let outcome = worktree_registry::reclaim(
        &core.db,
        &core.worktrees,
        worktree_id,
        &worktree_registry::WorktreeRetention::default(),
        force,
    )?;
    if outcome.reclaimed {
        core.events.publish(CoreEvent::StateChanged);
    }
    Ok(outcome)
}

/// The home folder every storage request is relative to.
fn storage_home() -> Result<PathBuf, BridgeError> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|home| home.is_absolute())
        .ok_or_else(|| BridgeError::Invalid("HOME is not set to an absolute path".into()))
}

fn storage_guard(core: &Arc<BridgeCore>) -> Result<crate::disk_space::Guard, BridgeError> {
    let data_dir = core
        .database_path
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| BridgeError::Invalid("the database has no parent folder".into()))?;
    Ok(crate::disk_space::Guard { home: storage_home()?, data_dir, worktrees: core.worktrees.clone() })
}

/// How full the disk is and the usual places it fills up. Sizes still being
/// measured come back as `null` with `measuring` set; ask again for them.
pub fn storage_overview(core: &Arc<BridgeCore>) -> Result<wire::DiskOverview, BridgeError> {
    Ok(crate::disk_space::overview(&crate::disk_space::Scanner::global(), &storage_guard(core)?))
}

/// One folder's children with the sizes known so far. Never waits on a walk.
pub fn scan_directory(
    core: &Arc<BridgeCore>,
    params: &wire::ScanDirectoryParams,
) -> Result<wire::DiskListing, BridgeError> {
    let guard = storage_guard(core)?;
    let path = match params.path.as_deref() {
        Some(path) if !path.trim().is_empty() => PathBuf::from(path),
        _ => guard.home.clone(),
    };
    if !path.is_absolute() {
        return Err(BridgeError::Invalid(format!("{} is not an absolute path", path.display())));
    }
    Ok(crate::disk_space::list(&crate::disk_space::Scanner::global(), &guard, &path, params.refresh))
}

/// Move paths to the Trash, or delete them outright. A refusal is reported
/// per path rather than failing the whole request.
pub fn delete_paths(
    core: &Arc<BridgeCore>,
    params: &wire::DeletePathsParams,
) -> Result<wire::DiskDeleteResult, BridgeError> {
    let guard = storage_guard(core)?;
    Ok(crate::disk_space::delete(&crate::disk_space::Scanner::global(), &guard, &params.paths, params.permanent))
}

pub fn empty_trash(_core: &Arc<BridgeCore>) -> Result<wire::EmptyTrashResult, BridgeError> {
    Ok(crate::disk_space::empty_trash())
}

/// Run the maintenance pass now instead of waiting for the tick.
pub fn sweep_worktrees(
    core: &Arc<BridgeCore>,
) -> Result<worktree_registry::SweepOutcome, BridgeError> {
    let outcome = worktree_registry::run_requested_pass(
        &core.db,
        &core.worktrees,
        &worktree_registry::WorktreeRetention::default(),
    )?;
    if outcome.removed > 0 {
        core.events.publish(CoreEvent::StateChanged);
    }
    Ok(outcome)
}

/// Merge a worker's isolated worktree into the task checkout. Integration
/// refuses to run against a dirty or active task worktree, so a rejected call
/// leaves the work pending rather than losing it.
pub fn adopt_worker_worktree(
    core: &Arc<BridgeCore>,
    session_id: &str,
) -> Result<worker_adoption::WorkerRepositoryBinding, BridgeError> {
    let workspace_id: String = core
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT workspace_id FROM worker_worktree_adoptions WHERE session_id=?1",
            params![session_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| {
            BridgeError::Invalid(format!("worker {session_id} has no repository binding"))
        })?;
    let workspace_operation = core.workspace_operation(&workspace_id);
    let _workspace_operation = crate::runtime::lock_operation(&workspace_operation);
    if core
        .runtimes
        .lock()
        .unwrap()
        .contains_key(&format!("terminal:{workspace_id}"))
    {
        return Err(BridgeError::Invalid(
            "Close the workspace terminal before adopting worker changes".into(),
        ));
    }
    // Validate under the lock, merge with the lock released, settle under it
    // again. `git merge` plus `git worktree remove` can take seconds, and holding
    // the shared connection across them would stall every other session.
    let plan = {
        let db = core.db.lock().unwrap();
        worker_adoption::plan_adoption(&db, session_id)?
    };
    let outcome = match worker_adoption::integrate(&plan) {
        Ok(outcome) => outcome,
        Err(error) => {
            // The claim must be handed back, or the decision is stuck forever.
            let db = core.db.lock().unwrap();
            let _ = worker_adoption::release_claim(&db, session_id, &error.to_string());
            drop(db);
            core.events.publish(CoreEvent::StateChanged);
            return Err(error);
        }
    };
    let (settled, ticket) = {
        let db = core.db.lock().unwrap();
        let (binding, ticket) = worker_adoption::settle_plan_db(
            &db,
            &plan,
            worker_adoption::STATE_ADOPTED,
            &outcome.detail,
        )?;
        // A merged tree that is not the verified tree must not inherit its proof.
        if !outcome.verified_tree_preserved {
            worker_adoption::supersede_stale_proof(&db, &plan, &outcome)?;
        }
        completion::reconcile_parent_readiness(&db, &binding.parent_session_id)?;
        (binding, ticket)
    };
    let release = worker_adoption::execute_worktree_release(&ticket);
    let binding = {
        let db = core
            .db
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        worker_adoption::record_worktree_release(&db, &settled, &release)?
    };
    core.events.publish(CoreEvent::StateChanged);
    Ok(binding)
}

/// Throw a worker's isolated output away on purpose and release its worktree.
pub fn discard_worker_worktree(
    core: &Arc<BridgeCore>,
    session_id: &str,
    reason: &str,
) -> Result<worker_adoption::WorkerRepositoryBinding, BridgeError> {
    let reason = reason.trim();
    if reason.is_empty() {
        return Err(BridgeError::Invalid(
            "discarding a worker worktree requires a reason".into(),
        ));
    }
    let workspace_id: String = core
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT workspace_id FROM worker_worktree_adoptions WHERE session_id=?1",
            params![session_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| {
            BridgeError::Invalid(format!("worker {session_id} has no repository binding"))
        })?;
    let workspace_operation = core.workspace_operation(&workspace_id);
    let _workspace_operation = crate::runtime::lock_operation(&workspace_operation);
    let plan = {
        let db = core.db.lock().unwrap();
        worker_adoption::plan_discard(&db, session_id)?
    };
    let (settled, ticket) = {
        let db = core.db.lock().unwrap();
        let (binding, ticket) =
            worker_adoption::settle_plan_db(&db, &plan, worker_adoption::STATE_DISCARDED, reason)?;
        completion::reconcile_parent_readiness(&db, &binding.parent_session_id)?;
        (binding, ticket)
    };
    let release = worker_adoption::execute_worktree_release(&ticket);
    let binding = {
        let db = core
            .db
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        worker_adoption::record_worktree_release(&db, &settled, &release)?
    };
    core.events.publish(CoreEvent::StateChanged);
    Ok(binding)
}

// --- routing -------------------------------------------------------------------

pub fn get_router_preferences(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
) -> Result<learning_router::RouterPreferences, BridgeError> {
    learning_router::load_preferences(&core.db.lock().unwrap(), workspace_id)
}

pub fn update_router_preferences(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    preferences: &learning_router::RouterPreferences,
) -> Result<learning_router::RouterPreferences, BridgeError> {
    let db = core.db.lock().unwrap();
    learning_router::save_preferences(&db, workspace_id, preferences)?;
    learning_router::load_preferences(&db, workspace_id)
}

pub fn rollback_routing_policy(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    target_version: i64,
    explanation: &str,
) -> Result<learning_job::LearningState, BridgeError> {
    learning_job::rollback_policy(&core.db.lock().unwrap(), workspace_id, target_version, explanation)?;
    let result = learning_job::learning_state(&core.db.lock().unwrap(), workspace_id)?;
    core.events.publish(CoreEvent::LearningJobChanged(
        serde_json::to_value(&result).unwrap_or_default(),
    ));
    Ok(result)
}

/// How many runs the surface reads at once. A workspace accumulates one
/// evaluation per unknown outcome, and the panel wants the recent ones.
const EVALUATION_RUN_PAGE: i64 = 50;

fn evaluation_settings_wire(
    settings: routing_evaluation::EvaluationSettings,
) -> wire::RoutingEvaluationSettings {
    wire::RoutingEvaluationSettings {
        scope_key: settings.scope_key,
        mode: settings.mode,
        harness: settings.harness,
        model: settings.model,
    }
}

pub fn get_routing_evaluations(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
) -> Result<wire::RoutingEvaluationsResult, BridgeError> {
    let db = core.db.lock().unwrap();
    let settings = routing_evaluation::settings(&db, workspace_id)?;
    let runs = routing_evaluation::list_runs(&db, workspace_id, EVALUATION_RUN_PAGE)?
        .into_iter()
        .map(|run| wire::RoutingEvaluationRun {
            run_id: run.run_id,
            decision_id: run.decision_id,
            status: run.status,
            harness: run.harness,
            model: run.model,
            evaluator_version: run.evaluator_version,
            evidence_digest: run.evidence_digest,
            score_bps: run.score_bps,
            confidence_bps: run.confidence_bps,
            observed_tokens: run.observed_tokens,
            spend_microusd: run.spend_microusd,
            detail: run.detail,
            created_at: run.created_at,
            updated_at: run.updated_at,
        })
        .collect();
    Ok(wire::RoutingEvaluationsResult {
        settings: evaluation_settings_wire(settings),
        runs,
    })
}

pub fn get_evaluation_settings(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
) -> Result<wire::RoutingEvaluationSettings, BridgeError> {
    let db = core.db.lock().unwrap();
    Ok(evaluation_settings_wire(routing_evaluation::settings(&db, workspace_id)?))
}

pub fn update_evaluation_settings(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    mode: &str,
    harness: Option<&str>,
    model: Option<&str>,
) -> Result<wire::RoutingEvaluationSettings, BridgeError> {
    let db = core.db.lock().unwrap();
    let settings =
        routing_evaluation::update_settings(&db, workspace_id, mode, harness, model)?;
    Ok(evaluation_settings_wire(settings))
}

// --- model profiles --------------------------------------------------------------

pub fn get_model_setup(
    core: &Arc<BridgeCore>,
) -> Result<model_profiles::ModelSetupState, BridgeError> {
    model_profiles::setup_state(&core.db.lock().unwrap())
}

pub fn recommended_model_profiles(
    core: &Arc<BridgeCore>,
) -> Result<Vec<model_profiles::ModelProfileDraft>, BridgeError> {
    model_profiles::recommended_profiles(&core.adapter_registry.descriptors())
}

pub fn save_model_profiles(
    core: &Arc<BridgeCore>,
    profiles: &[model_profiles::ModelProfileDraft],
) -> Result<model_profiles::ModelSetupState, BridgeError> {
    model_profiles::save_profiles(
        &core.db.lock().unwrap(),
        &core.adapter_registry.descriptors(),
        profiles,
    )
}

pub fn reset_model_profiles(
    core: &Arc<BridgeCore>,
) -> Result<model_profiles::ModelSetupState, BridgeError> {
    model_profiles::reset_profiles(
        &core.db.lock().unwrap(),
        &core.adapter_registry.descriptors(),
    )
}

// --- inline composer suggestions ---------------------------------------------------

/// The composer typeahead's stored configuration.
pub fn get_suggestion_settings(
    core: &Arc<BridgeCore>,
) -> Result<wire::SuggestionSettingsSnapshot, BridgeError> {
    suggestion_engine::read_settings(&core.db.lock().unwrap())
}

/// Persist the typeahead's configuration. Validation lives in Rust —
/// `suggestion_engine::validate_settings` plus the model-catalog check below,
/// which needs the adapter registry the store-only module cannot reach. Same
/// shape as `write_work_settings`.
pub fn save_suggestion_settings(
    core: &Arc<BridgeCore>,
    params: &wire::SaveSuggestionSettingsParams,
) -> Result<wire::SuggestionSettingsSnapshot, BridgeError> {
    let descriptors = core.adapter_registry.descriptors();
    if let Some(descriptor) = descriptors
        .iter()
        .find(|descriptor| descriptor.id == params.settings.provider)
    {
        // An empty catalog is a runtime-discovered one; only a non-empty
        // catalog can refuse a model by name.
        if !descriptor.models.is_empty()
            && !descriptor.models.iter().any(|model| model.id == params.settings.model)
        {
            return Err(BridgeError::Invalid(format!(
                "{} is not a model {} offers",
                params.settings.model, descriptor.label
            )));
        }
    }
    suggestion_engine::write_settings(&core.db.lock().unwrap(), &params.settings)
}

/// Ask the typeahead engine to continue the composer's current draft. Refuses
/// outright when suggestions are turned off — the caller (the UI's debounce)
/// is expected not to call this at all in that case, but the refusal is the
/// authority, not the UI's own gating.
pub fn suggest_completion(
    core: &Arc<BridgeCore>,
    params: &wire::SuggestCompletionParams,
) -> Result<wire::SuggestCompletionResult, BridgeError> {
    suggestion_engine::suggest_completion(core, &params.text)
}

// --- Bridge Everywhere -------------------------------------------------------------

/// Everywhere's settings, the policy the native layer applies, and the apps
/// seen so far.
pub fn get_everywhere_settings(core: &Arc<BridgeCore>) -> Result<wire::EverywhereSettingsSnapshot, BridgeError> {
    crate::everywhere::settings_snapshot(core)
}

/// Save Everywhere's settings. A model the provider's catalog does not offer
/// is refused here, where the adapter registry is in reach.
pub fn save_everywhere_settings(
    core: &Arc<BridgeCore>,
    params: &wire::SaveEverywhereSettingsParams,
) -> Result<wire::EverywhereSettingsSnapshot, BridgeError> {
    // Only a new choice of model is checked against the harness's catalog. A
    // pause, an app rule or a switch must save even while that harness is
    // unavailable or its catalog no longer lists the stored model.
    let chosen = (params.settings.provider.clone(), params.settings.model.clone());
    if crate::everywhere::stored_model(core).ok() != Some(chosen) {
        let descriptors = core.adapter_registry.descriptors();
        if let Some(descriptor) = descriptors.iter().find(|descriptor| descriptor.id == params.settings.provider) {
            if !descriptor.models.is_empty() && !descriptor.models.iter().any(|model| model.id == params.settings.model) {
                return Err(BridgeError::Invalid(format!(
                    "{} is not a model {} offers",
                    params.settings.model, descriptor.label
                )));
            }
        }
    }
    crate::everywhere::save_settings(core, &params.settings)
}

/// A suggestion, a written reply, an expansion or a rewrite for the focused field.
pub fn everywhere_complete(
    core: &Arc<BridgeCore>,
    params: &wire::EverywhereCompleteParams,
) -> Result<wire::EverywhereCompleteResult, BridgeError> {
    crate::everywhere::complete(core, &crate::everywhere::Deps::production(), params)
}

/// An answer to a question asked over any app.
pub fn everywhere_ask(core: &Arc<BridgeCore>, params: &wire::EverywhereAskParams) -> Result<wire::EverywhereAskResult, BridgeError> {
    crate::everywhere::ask(core, &crate::everywhere::Deps::production(), params)
}

pub fn record_everywhere_activity(
    core: &Arc<BridgeCore>,
    params: &wire::RecordEverywhereActivityParams,
) -> Result<wire::RecordEverywhereActivityResult, BridgeError> {
    crate::everywhere::record_activity(core, &crate::everywhere::Deps::production(), params)
}

pub fn record_everywhere_assist(
    core: &Arc<BridgeCore>,
    params: &wire::RecordEverywhereAssistParams,
) -> Result<wire::UnitResult, BridgeError> {
    crate::everywhere::record_assist(core, &crate::everywhere::Deps::production(), params)?;
    Ok(wire::UnitResult(()))
}

pub fn list_everywhere_sessions(
    core: &Arc<BridgeCore>,
    params: &wire::ListEverywhereSessionsParams,
) -> Result<wire::ListEverywhereSessionsResult, BridgeError> {
    crate::everywhere::list_sessions(core, &crate::everywhere::Deps::production(), params)
}

pub fn delete_everywhere_history(
    core: &Arc<BridgeCore>,
    params: &wire::DeleteEverywhereHistoryParams,
) -> Result<wire::DeleteEverywhereHistoryResult, BridgeError> {
    crate::everywhere::delete_history(core, &params.scope)
}

/// The dashboard, from the local database only.
pub fn get_everywhere_overview(core: &Arc<BridgeCore>) -> Result<wire::EverywhereOverview, BridgeError> {
    crate::everywhere::get_overview(core, &crate::everywhere::Deps::production())
}

/// Every connector the person's harnesses hold, and whether Everywhere can read it.
pub fn list_everywhere_connectors(
    core: &Arc<BridgeCore>,
    params: &wire::ListEverywhereConnectorsParams,
) -> Result<wire::ListEverywhereConnectorsResult, BridgeError> {
    crate::everywhere::list_connectors(core, &crate::everywhere::Deps::production(), params)
}

// --- configuration ----------------------------------------------------------------

fn opencode_directory(directory: Option<String>) -> Result<String, BridgeError> {
    let path = directory
        .map(|value| PathBuf::from(value.trim()))
        .filter(|path| !path.as_os_str().is_empty())
        .map(Ok)
        .unwrap_or_else(std::env::current_dir)?;
    if !path.is_dir() {
        return Err(BridgeError::Invalid(format!(
            "OpenCode directory does not exist: {}",
            path.display()
        )));
    }
    Ok(path.to_string_lossy().into_owned())
}

pub fn get_config_state(core: &Arc<BridgeCore>) -> Result<agent_config::ConfigState, BridgeError> {
    agent_config::state(&core.db.lock().unwrap())
}

pub fn save_harness_config(
    core: &Arc<BridgeCore>,
    config: agent_config::HarnessConfig,
) -> Result<agent_config::ConfigState, BridgeError> {
    let env_var_driver = core.adapter_registry.env_var_account_driver(&config.id);
    let opencode_settings = (config.id == "opencode")
        .then(|| agent_config::opencode_settings(Some(&config)))
        .transpose()?;
    let accounts_may_change =
        crate::provider_accounts::supports_accounts(&config.id) || env_var_driver.is_some();
    // Keys of accounts this save removes, deleted once the save lands.
    let dropped_keys = keyed_accounts(core, &config.id).map(|before| {
        let parsed = match &env_var_driver {
            Some((label, _, _)) if !crate::provider_accounts::supports_accounts(&config.id) => {
                crate::provider_accounts::accounts_with_env_var(&config.id, label, &config.advanced)
            }
            _ => crate::provider_accounts::accounts(&config.id, &config.advanced),
        };
        let after: Vec<String> = parsed
            .map(|accounts| accounts.into_iter().map(|account| account.id).collect())
            .unwrap_or_default();
        before.into_iter().filter(|id| !after.contains(id)).collect::<Vec<_>>()
    });
    let harness = config.id.clone();
    let next = {
        let db = core.db.lock().unwrap();
        match &env_var_driver {
            Some((label, _, _)) if !agent_config::VALID_HARNESS_IDS.contains(&config.id.as_str()) => {
                agent_config::save_harness_with_env_var(&db, config, label)?
            }
            _ => agent_config::save_harness(&db, config)?,
        }
    };
    forget_account_keys(&harness, dropped_keys.unwrap_or_default());
    // A warm process was launched with the settings this replaces (enabled,
    // accounts, defaults): it stops, and the draft warms again.
    core.chat_prewarm.stop_harness(core, &harness);
    if let Some(settings) = opencode_settings {
        let directory = opencode_directory(None)?;
        let _ = core.adapter_registry.refresh_opencode(settings, &directory);
    }
    // Every window's model picker lists the accounts; let them re-read.
    if accounts_may_change {
        core.events.publish(crate::events::CoreEvent::StateChangedScoped(crate::events::StateChangeScope::Config));
    }
    // Turning a harness on or off changes what an unpinned memory model is.
    publish_memory_model_inputs_changed(core);
    Ok(next)
}

pub fn reset_harness_config(
    core: &Arc<BridgeCore>,
    id: &str,
) -> Result<agent_config::ConfigState, BridgeError> {
    let has_env_var_driver = core.adapter_registry.env_var_account_driver(id).is_some();
    let dropped_keys = keyed_accounts(core, id).unwrap_or_default();
    let next = agent_config::reset_harness_allowing(&core.db.lock().unwrap(), id, has_env_var_driver)?;
    forget_account_keys(id, dropped_keys);
    core.chat_prewarm.stop_harness(core, id);
    if crate::provider_accounts::supports_accounts(id) || has_env_var_driver {
        core.events.publish(crate::events::CoreEvent::StateChangedScoped(crate::events::StateChangeScope::Config));
    }
    publish_memory_model_inputs_changed(core);
    if id == "opencode" {
        let directory = opencode_directory(None)?;
        let _ = core
            .adapter_registry
            .refresh_opencode(opencode_adapter::OpenCodeSettings::default(), &directory);
    }
    Ok(next)
}

pub fn refresh_opencode_catalog(
    core: &Arc<BridgeCore>,
    directory: Option<String>,
) -> Result<opencode_adapter::OpenCodeCatalog, BridgeError> {
    let directory = opencode_directory(directory)?;
    let settings = core.adapter_registry.opencode_settings()?;
    core.adapter_registry.refresh_opencode(settings, &directory)
}

/// The stored accounts of a harness whose accounts sign in with a saved key,
/// or `None` for any other harness.
fn keyed_accounts(core: &Arc<BridgeCore>, harness: &str) -> Option<Vec<String>> {
    let env_label = if let Some(driver) = crate::provider_accounts::driver(harness) {
        if !matches!(driver.login, crate::provider_accounts::AccountLogin::ApiKey { .. }) {
            return None;
        }
        None
    } else {
        Some(core.adapter_registry.env_var_account_driver(harness)?.0)
    };
    let db = core.db.lock().unwrap();
    let advanced = agent_config::state(&db).ok()?.harnesses.into_iter().find(|item| item.id == harness)?.advanced;
    let parsed = match env_label {
        Some(label) => crate::provider_accounts::accounts_with_env_var(harness, &label, &advanced),
        None => crate::provider_accounts::accounts(harness, &advanced),
    };
    Some(parsed.ok()?.into_iter().map(|account| account.id).collect())
}

fn forget_account_keys(harness: &str, ids: Vec<String>) {
    for id in ids {
        // A key that cannot be removed is reported by the next save; the
        // account itself is already gone.
        let _ = crate::account_secrets::delete(harness, &id);
    }
}

/// Save the API key of an extra account on an agent whose accounts sign in
/// with a key. The key goes to the macOS Keychain, never into settings.
pub fn set_account_api_key(
    core: &Arc<BridgeCore>,
    harness: &str,
    account: &str,
    api_key: &str,
) -> Result<agent_config::ConfigState, BridgeError> {
    let env_label = if let Some(driver) = crate::provider_accounts::driver(harness) {
        if !matches!(driver.login, crate::provider_accounts::AccountLogin::ApiKey { .. }) {
            return Err(BridgeError::Invalid(format!(
                "{} accounts sign in inside their own folder, not with a key saved by Bridge",
                driver.label
            )));
        }
        None
    } else {
        let (label, _, _) = core
            .adapter_registry
            .env_var_account_driver(harness)
            .ok_or_else(|| BridgeError::Invalid(format!("{harness} does not support extra accounts")))?;
        Some(label)
    };
    let db = core.db.lock().unwrap();
    match env_label {
        Some(label) => agent_config::account_with_env_var(&db, harness, &label, account)?,
        None => agent_config::account(&db, harness, account)?,
    };
    crate::account_secrets::save(harness, account, api_key)?;
    let state = agent_config::state(&db);
    drop(db);
    // A warm process may sign in with the key this replaces.
    core.chat_prewarm.stop_harness(core, harness);
    state
}

fn harness_accounts(core: &BridgeCore, harness: &str) -> Result<Vec<crate::provider_accounts::ProviderAccount>, BridgeError> {
    let advanced = agent_config::state(&core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner))?
        .harnesses
        .into_iter()
        .find(|item| item.id == harness)
        .map(|item| item.advanced)
        .unwrap_or(Value::Null);
    crate::provider_accounts::accounts(harness, &advanced)
}

fn shared_agent(harness: &str) -> Result<crate::shared_capabilities::SharedAgent, BridgeError> {
    crate::shared_capabilities::SharedAgent::for_harness(harness).ok_or_else(|| {
        BridgeError::Invalid(format!("{harness} accounts do not keep skills, plugins or MCP servers in a folder of their own"))
    })
}

fn wire_capability_kind(kind: crate::shared_capabilities::CapabilityKind) -> wire::SharedCapabilityKind {
    use crate::shared_capabilities::CapabilityKind as Core;
    use wire::SharedCapabilityKind as Wire;
    match kind {
        Core::Skill => Wire::Skill,
        Core::Command => Wire::Command,
        Core::Agent => Wire::Agent,
        Core::OutputStyle => Wire::OutputStyle,
        Core::Instructions => Wire::Instructions,
        Core::McpServer => Wire::McpServer,
        Core::Plugin => Wire::Plugin,
        Core::Prompt => Wire::Prompt,
    }
}

fn core_capability_kind(kind: wire::SharedCapabilityKind) -> crate::shared_capabilities::CapabilityKind {
    use crate::shared_capabilities::CapabilityKind as Core;
    use wire::SharedCapabilityKind as Wire;
    match kind {
        Wire::Skill => Core::Skill,
        Wire::Command => Core::Command,
        Wire::Agent => Core::Agent,
        Wire::OutputStyle => Core::OutputStyle,
        Wire::Instructions => Core::Instructions,
        Wire::McpServer => Core::McpServer,
        Wire::Plugin => Core::Plugin,
        Wire::Prompt => Core::Prompt,
    }
}

/// What every account of `harness` shares, and what each account has on its
/// own. Reads the disk; writes nothing.
pub fn get_shared_capabilities(core: &Arc<BridgeCore>, harness: &str) -> Result<wire::SharedCapabilities, BridgeError> {
    shared_capabilities_with(core, harness, &crate::provider_accounts::HostHomes::from_env())
}

fn shared_capabilities_with(
    core: &BridgeCore,
    harness: &str,
    host: &crate::provider_accounts::HostHomes,
) -> Result<wire::SharedCapabilities, BridgeError> {
    use crate::shared_capabilities as shared;
    let agent = shared_agent(harness)?;
    let home = shared::shared_home(agent, host);
    let mut accounts = Vec::new();
    for account in harness_accounts(core, harness)? {
        let folder = shared::account_capability_home(agent, &account, host);
        let same = crate::provider_accounts::resolve(&folder).ok() == crate::provider_accounts::resolve(&home.home).ok();
        let layout = match (same, account.shadow_home_path.is_empty()) {
            (false, _) => wire::SharedCapabilityLayout::Linked,
            (true, false) => wire::SharedCapabilityLayout::ShadowHome,
            (true, true) => wire::SharedCapabilityLayout::OwnFolder,
        };
        let report = shared::report(&home, &folder);
        accounts.push(wire::AccountCapabilities {
            id: account.id,
            label: account.label,
            home: folder.to_string_lossy().into_owned(),
            layout,
            only_here: report
                .only_here
                .into_iter()
                .map(|item| wire::AccountOnlyCapability {
                    kind: wire_capability_kind(item.kind),
                    name: item.name,
                    status: match item.status {
                        shared::OnlyHereStatus::Adoptable => wire::AccountCapabilityStatus::Adoptable,
                        shared::OnlyHereStatus::Conflict => wire::AccountCapabilityStatus::Conflict,
                    },
                })
                .collect(),
            kept: report.kept,
            signed_in_as: shared::signed_in_as(agent, &shared::account_identity_config(&folder)),
        });
    }
    Ok(wire::SharedCapabilities {
        harness: harness.to_owned(),
        signed_in_as: shared::signed_in_as(agent, &home.config),
        shared_home: home.home.to_string_lossy().into_owned(),
        shared: shared::shared_items(&home)
            .into_iter()
            .map(|(kind, name)| wire::SharedCapabilityItem { kind: wire_capability_kind(kind), name })
            .collect(),
        accounts,
    })
}

/// Add an item only one account has to the shared set, then share the set
/// into every account of the agent at once rather than at its next launch.
pub fn adopt_shared_capability(
    core: &Arc<BridgeCore>,
    harness: &str,
    account: &str,
    kind: wire::SharedCapabilityKind,
    name: &str,
) -> Result<wire::SharedCapabilities, BridgeError> {
    adopt_shared_capability_with(core, harness, account, kind, name, &crate::provider_accounts::HostHomes::from_env())
}

fn adopt_shared_capability_with(
    core: &BridgeCore,
    harness: &str,
    account: &str,
    kind: wire::SharedCapabilityKind,
    name: &str,
    host: &crate::provider_accounts::HostHomes,
) -> Result<wire::SharedCapabilities, BridgeError> {
    use crate::shared_capabilities as shared;
    let agent = shared_agent(harness)?;
    let home = shared::shared_home(agent, host);
    let accounts = harness_accounts(core, harness)?;
    let record = accounts.iter().find(|item| item.id == account).ok_or_else(|| {
        BridgeError::Invalid(format!("The account \"{account}\" is no longer in Settings."))
    })?;
    let folder = shared::account_capability_home(agent, record, host);
    shared::adopt(&home, &folder, core_capability_kind(kind), name)?;
    for other in &accounts {
        let folder = shared::account_capability_home(agent, other, host);
        for problem in shared::materialize(&home, &folder).problems {
            eprintln!("bridge: sharing capabilities with {harness} account {}: {problem}", other.id);
        }
    }
    shared_capabilities_with(core, harness, host)
}

/// A warm OpenCode process may sign in with what this change replaced: 2.x
/// keeps its keys in a database, which no launch fingerprint reads. A change
/// that reports an error may still have stored one, so it stops either way.
fn opencode_auth_changed<T>(core: &Arc<BridgeCore>, change: Result<T, BridgeError>) -> Result<T, BridgeError> {
    core.chat_prewarm.stop_harness(core, "opencode");
    change
}

pub fn set_opencode_provider_api_key(
    core: &Arc<BridgeCore>,
    provider_id: &str,
    api_key: &str,
    directory: Option<String>,
    account: Option<String>,
) -> Result<opencode_adapter::OpenCodeCatalog, BridgeError> {
    let directory = opencode_directory(directory)?;
    // An extra account keeps its key in its own data folder, so a private
    // OpenCode server for that folder stores it. The global catalog, which
    // describes the user's own login, is left alone.
    if let Some(id) = crate::provider_accounts::normalize_choice("opencode", account.as_deref()) {
        let record = agent_config::account(&core.db.lock().unwrap(), "opencode", &id)?;
        let launch = crate::provider_accounts::prepare_launch(
            "opencode",
            &record,
            &crate::provider_accounts::HostHomes::from_env(),
        )?;
        let settings = core.adapter_registry.opencode_settings()?;
        let saved = opencode_adapter::set_provider_api_key_for(&settings, &directory, provider_id, api_key, Some(&launch));
        return opencode_auth_changed(core, saved);
    }
    let save = || core.adapter_registry
        .set_opencode_provider_api_key(&directory, provider_id, api_key);
    let saved = if provider_id == "opencode-go" {
        ensure_opencode_auth_is_mutable()?;
        crate::usage_overview::with_opencode_auth_change(core, save)
    } else {
        save()
    };
    opencode_auth_changed(core, saved)
}

pub fn remove_opencode_provider_auth(
    core: &Arc<BridgeCore>,
    provider_id: &str,
    directory: Option<String>,
) -> Result<opencode_adapter::OpenCodeCatalog, BridgeError> {
    let directory = opencode_directory(directory)?;
    let remove = || core.adapter_registry
        .remove_opencode_provider_auth(&directory, provider_id);
    let removed = if provider_id == "opencode-go" {
        ensure_opencode_auth_is_mutable()?;
        crate::usage_overview::with_opencode_auth_change(core, remove)
    } else {
        remove()
    };
    opencode_auth_changed(core, removed)
}

fn ensure_opencode_auth_is_mutable() -> Result<(), BridgeError> {
    if std::env::var_os("OPENCODE_AUTH_CONTENT").is_some_and(|value| !value.is_empty()) {
        return Err(BridgeError::Invalid("OpenCode authentication is managed by OPENCODE_AUTH_CONTENT. Update that environment setting instead.".into()));
    }
    Ok(())
}

pub fn save_agent_config(
    core: &Arc<BridgeCore>,
    agent: agent_config::AgentDefinition,
) -> Result<agent_config::ConfigState, BridgeError> {
    if agent.harness != "bridge" {
        let descriptor = core.adapter_registry.descriptors().into_iter()
            .find(|descriptor| descriptor.id == agent.harness)
            .ok_or_else(|| BridgeError::Invalid(format!("Unknown agent runtime {}", agent.harness)))?;
        if !adapters::descriptor_supports_agent_role(&descriptor, &agent.role) {
            return Err(BridgeError::Invalid(format!(
                "{} cannot run {} agents with the authority that role requires", descriptor.label, agent.role,
            )));
        }
    }
    agent_config::save_agent(&core.db.lock().unwrap(), agent)
}

pub fn delete_agent_config(
    core: &Arc<BridgeCore>,
    id: &str,
) -> Result<agent_config::ConfigState, BridgeError> {
    agent_config::delete_agent(&core.db.lock().unwrap(), id)
}

pub fn set_default_agent(
    core: &Arc<BridgeCore>,
    id: &str,
) -> Result<agent_config::ConfigState, BridgeError> {
    agent_config::set_default(&core.db.lock().unwrap(), id)
}

/// Persist the permission policy and hand back the whole config snapshot, the
/// same shape every other config mutation returns.
pub fn save_permission_policy(
    core: &Arc<BridgeCore>,
    policy: agent_config::PermissionPolicy,
) -> Result<agent_config::ConfigState, BridgeError> {
    let next = agent_config::save_permission_policy(&core.db.lock().unwrap(), policy)?;
    // The badge in the app chrome renders from state, so a flip has to push.
    core.events.publish(CoreEvent::StateChangedScoped(crate::events::StateChangeScope::Config));
    Ok(next)
}

pub fn reset_all_config(core: &Arc<BridgeCore>) -> Result<agent_config::ConfigState, BridgeError> {
    // The reset deletes the early compaction switch, so the write also turns
    // the switch off in memory.
    let next = crate::early_compaction_settings::with_switch_write(core, agent_config::reset_all)?;
    // Reset deletes every configuration row, the permission policy among them, so
    // the chrome badge has to hear about it or it keeps advertising a bypass that
    // is no longer in effect.
    core.events.publish(CoreEvent::StateChangedScoped(crate::events::StateChangeScope::Config));
    let directory = opencode_directory(None)?;
    let _ = core
        .adapter_registry
        .refresh_opencode(opencode_adapter::OpenCodeSettings::default(), &directory);
    Ok(next)
}

// --- prompt studio ------------------------------------------------------------------

/// A studio target choice is the same fact as a core prompt target: the wire
/// enum's renames are the core storage keys, so this conversion is total.
pub fn prompt_target(choice: wire::PromptTargetChoice) -> prompts::PromptTarget {
    match choice {
        wire::PromptTargetChoice::Orchestrator => prompts::PromptTarget::Orchestrator,
        wire::PromptTargetChoice::WorkerResearch => {
            prompts::PromptTarget::Worker(delegation::WorkerRole::Research)
        }
        wire::PromptTargetChoice::WorkerImplementation => {
            prompts::PromptTarget::Worker(delegation::WorkerRole::Implementation)
        }
        wire::PromptTargetChoice::WorkerVerification => {
            prompts::PromptTarget::Worker(delegation::WorkerRole::Verification)
        }
        wire::PromptTargetChoice::WorkerPlanning => {
            prompts::PromptTarget::Worker(delegation::WorkerRole::Planning)
        }
        wire::PromptTargetChoice::WorkerDocumentation => {
            prompts::PromptTarget::Worker(delegation::WorkerRole::Documentation)
        }
        wire::PromptTargetChoice::DirectSession => prompts::PromptTarget::DirectSession,
    }
}

fn resolved_depth(depth: Option<i64>) -> Result<i64, BridgeError> {
    Ok(depth.unwrap_or(0))
}

/// The full studio view of one target's prompt stack: states, defaults,
/// effective text and sizes per section, lint warnings, and revision history.
pub fn get_prompt_stack(
    core: &Arc<BridgeCore>,
    target: prompts::PromptTarget,
    depth: Option<i64>,
) -> Result<prompt_studio::PromptStackView, BridgeError> {
    prompt_studio::stack(&core.db.lock().unwrap(), target, resolved_depth(depth)?)
}

pub fn save_prompt_section(
    core: &Arc<BridgeCore>,
    target: prompts::PromptTarget,
    section_id: &str,
    text: &str,
    depth: Option<i64>,
) -> Result<prompt_studio::PromptSectionMutation, BridgeError> {
    let mutation = prompt_studio::save_section(
        &core.db.lock().unwrap(),
        target,
        section_id,
        resolved_depth(depth)?,
        text,
    )?;
    core.events.publish(CoreEvent::StateChanged);
    Ok(mutation)
}

pub fn reset_prompt_section(
    core: &Arc<BridgeCore>,
    target: prompts::PromptTarget,
    section_id: &str,
    depth: Option<i64>,
) -> Result<prompt_studio::PromptSectionMutation, BridgeError> {
    let mutation = prompt_studio::reset_section(
        &core.db.lock().unwrap(),
        target,
        section_id,
        resolved_depth(depth)?,
    )?;
    core.events.publish(CoreEvent::StateChanged);
    Ok(mutation)
}

pub fn restore_prompt_revision(
    core: &Arc<BridgeCore>,
    target: prompts::PromptTarget,
    section_id: &str,
    revision_id: i64,
    depth: Option<i64>,
) -> Result<prompt_studio::PromptSectionMutation, BridgeError> {
    let mutation = prompt_studio::restore_revision(
        &core.db.lock().unwrap(),
        target,
        section_id,
        revision_id,
        resolved_depth(depth)?,
    )?;
    core.events.publish(CoreEvent::StateChanged);
    Ok(mutation)
}

/// The exact Bridge-authored envelopes for one target plus honest
/// provider-layer statuses. A pure read: nothing here mutates.
pub fn preview_compiled_prompt(
    core: &Arc<BridgeCore>,
    target: prompts::PromptTarget,
    depth: Option<i64>,
) -> Result<prompt_studio::CompiledPromptPreview, BridgeError> {
    prompt_studio::preview(&core.db.lock().unwrap(), target, resolved_depth(depth)?)
}

// --- adaptive learning --------------------------------------------------------------

pub fn get_learning_state(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
) -> Result<learning_job::LearningState, BridgeError> {
    learning_job::learning_state(&core.db.lock().unwrap(), workspace_id)
}

pub fn run_learning(
    core: &Arc<BridgeCore>,
    trigger_kind: learning_job::LearningTriggerKind,
    workspace_id: &str,
) -> Result<learning_job::LearningRun, BridgeError> {
    if matches!(
        trigger_kind,
        learning_job::LearningTriggerKind::Codex
            | learning_job::LearningTriggerKind::Claude
            | learning_job::LearningTriggerKind::OpenCode
    ) {
        return Err(BridgeError::Invalid(
            "external learning triggers must use a registered narrow command".into(),
        ));
    }
    // Learning runs open their own connection: the run must never hold the
    // global SQLite lock across model evaluation.
    let run = learning_job::run_local_database(&core.database_path, trigger_kind, workspace_id)?;
    core.events.publish(CoreEvent::LearningJobChanged(
        serde_json::to_value(&run).unwrap_or_default(),
    ));
    Ok(run)
}

pub fn cancel_learning_run(
    core: &Arc<BridgeCore>,
    run_id: &str,
) -> Result<learning_job::LearningRun, BridgeError> {
    let run = learning_job::cancel_run(&core.db.lock().unwrap(), run_id)?;
    core.events.publish(CoreEvent::LearningJobChanged(
        serde_json::to_value(&run).unwrap_or_default(),
    ));
    Ok(run)
}

pub fn update_learning_schedule(
    core: &Arc<BridgeCore>,
    schedule: &learning_job::LearningSchedule,
) -> Result<learning_job::LearningSchedule, BridgeError> {
    learning_job::update_schedule(&core.db.lock().unwrap(), schedule)
}

pub fn register_learning_trigger(
    core: &Arc<BridgeCore>,
    kind: learning_job::LearningTriggerKind,
    registration_id: &str,
    credential_ref: Option<&str>,
    expires_at: Option<&str>,
) -> Result<(), BridgeError> {
    learning_job::register_trigger_with_expiry(
        &core.db.lock().unwrap(),
        kind,
        registration_id,
        credential_ref,
        expires_at,
    )
}

pub fn get_learning_trigger_instructions(
    kind: learning_job::LearningTriggerKind,
    database_path: &str,
    registration_id: &str,
) -> Result<String, BridgeError> {
    learning_job::trigger_instructions(kind, database_path, registration_id)
}

pub fn enable_learning_trigger(
    core: &Arc<BridgeCore>,
    kind: learning_job::LearningTriggerKind,
    registration_id: &str,
) -> Result<(), BridgeError> {
    learning_job::enable_trigger(&core.db.lock().unwrap(), kind, registration_id)
}

pub fn approve_learning_run(
    core: &Arc<BridgeCore>,
    run_id: &str,
) -> Result<learning_job::LearningRun, BridgeError> {
    let run = learning_job::approve_run(&core.db.lock().unwrap(), run_id)?;
    core.events.publish(CoreEvent::LearningJobChanged(
        serde_json::to_value(&run).unwrap_or_default(),
    ));
    Ok(run)
}

// --- browser bridge --------------------------------------------------------------

pub fn browser_bridge_state(
    core: &Arc<BridgeCore>,
) -> Result<browser_bridge::BrowserBridgeSnapshot, BridgeError> {
    Ok(core.browser_bridge.state_snapshot())
}

pub fn browser_frame(
    core: &Arc<BridgeCore>,
    after_revision: u64,
) -> Result<Option<browser_bridge::BrowserFrame>, BridgeError> {
    Ok(core.browser_bridge.frame(after_revision))
}

fn find_browser_host(directory: &Path) -> Option<PathBuf> {
    let direct = directory.join("bridge-browser-host");
    if direct.exists() {
        return Some(direct);
    }
    std::fs::read_dir(directory)
        .ok()?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .find(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("bridge-browser-host-"))
        })
}

pub fn install_browser_native_host(core: &Arc<BridgeCore>) -> Result<String, BridgeError> {
    let executable = std::env::var_os("BRIDGE_BROWSER_HOST")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::current_exe()
                .ok()
                .and_then(|path| path.parent().and_then(find_browser_host))
        })
        .ok_or_else(|| BridgeError::Invalid("Could not locate bridge-browser-host".into()))?;
    if !executable.exists() {
        return Err(BridgeError::Invalid(format!(
            "Native host executable is missing at {}. Build the bridge-browser-host binary first.",
            executable.display()
        )));
    }
    core.browser_bridge
        .install_native_host(&executable)
        .map(|path| path.to_string_lossy().into_owned())
}

pub fn browser_action(
    core: &Arc<BridgeCore>,
    request: browser_bridge::BrowserActionRequest,
) -> Result<String, BridgeError> {
    core.browser_bridge.issue(request)
}

pub fn set_browser_permission(core: &Arc<BridgeCore>, permission: &str) -> Result<(), BridgeError> {
    core.browser_bridge.set_permission(permission)
}

pub fn resolve_browser_approval(
    core: &Arc<BridgeCore>,
    approval_id: &str,
    allow: bool,
) -> Result<(), BridgeError> {
    core.browser_bridge.resolve_approval(approval_id, allow)
}

pub fn takeover_browser(core: &Arc<BridgeCore>) -> Result<(), BridgeError> {
    core.browser_bridge.takeover()
}

pub fn detach_browser(core: &Arc<BridgeCore>) -> Result<String, BridgeError> {
    core.browser_bridge.detach()
}

pub fn route_browser(
    request: browser_bridge::BrowserRouteRequest,
) -> browser_bridge::BrowserRouteDecision {
    browser_bridge::route_browser(request)
}

pub fn browser_skills() -> Vec<browser_bridge::BrowserSkill> {
    browser_bridge::bundled_skills()
}

// ---- browser clones -------------------------------------------------------
// The wire methods exist on every platform; the runtime is macOS-only, so off
// macOS they report "no clone" / "not available".

use bridge_protocol::messages::{
    CloneBrowserKind, CloneSignInPath, CloneSnapshot, RequestCloneParams,
};

#[cfg(target_os = "macos")]
fn clone_snapshot(core: &Arc<BridgeCore>, session_id: &str) -> Option<CloneSnapshot> {
    use crate::clone_orchestrator::{CloneStatus, SignInPath};
    let view = match core.browser_clone_orchestrator.view(session_id) {
        Some(view) => view,
        None => {
            // No clone yet, but the agent may have asked for one; surface that so
            // the dock can show the Allow/Deny card.
            let request = core.browser_clone_orchestrator.pending_details(session_id)?;
            let domain = request.domain;
            return Some(CloneSnapshot {
                session_id: session_id.to_owned(),
                clone_id: String::new(),
                domain: domain.clone(),
                status: "requested".to_owned(),
                sign_in_path: read_clone_settings(core).ok()?.settings.default_sign_in_path,
                minutes_left: 0,
                screenshot: None,
                screenshot_redacted_regions: 0,
                pending_request: Some(domain),
                pending_request_id: Some(request.id),
                extension_path: request.extension_path,
                additional_domains: Some(request.additional_domains),
                waiting_reason: None,
                agent_vision: None,
                agent_pointer: None,
            });
        }
    };
    // A fresh frame for the dock's live view; absent until a page has painted.
    let screenshot = core
        .browser_clone_orchestrator
        .frame(session_id)
        .ok()
        .map(|data| format!("data:image/png;base64,{data}"));
    let status = match view.status {
        CloneStatus::Acting => "acting",
        CloneStatus::WaitingForYou => "waiting_for_you",
        CloneStatus::TakenOver => "taken_over",
    };
    let sign_in_path = match view.sign_in_path {
        SignInPath::Import => CloneSignInPath::Import,
        SignInPath::SignInInside => CloneSignInPath::SignInInside,
    };
    Some(CloneSnapshot {
        session_id: view.session_id,
        clone_id: view.clone_id,
        domain: view.domain,
        status: status.to_owned(),
        sign_in_path,
        minutes_left: view.minutes_left,
        screenshot,
        screenshot_redacted_regions: 0,
        pending_request: None,
        pending_request_id: None,
        extension_path: None,
        additional_domains: None,
        waiting_reason: core.browser_clone_orchestrator.sign_in_help(session_id).map(str::to_owned),
        agent_vision: Some(core.browser_clone_orchestrator.agent_vision(session_id)),
        agent_pointer: core.browser_clone_orchestrator.agent_pointer(session_id).map(|(x, y, action, age_ms)| {
            bridge_protocol::messages::CloneAgentPointer { x, y, action: action.to_owned(), age_ms }
        }),
    })
}

pub fn clone_state(
    core: &Arc<BridgeCore>,
    session_id: &str,
) -> Result<Option<CloneSnapshot>, BridgeError> {
    #[cfg(target_os = "macos")]
    {
        Ok(clone_snapshot(core, session_id))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (core, session_id);
        Ok(None)
    }
}

pub fn request_clone(
    core: &Arc<BridgeCore>,
    params: &RequestCloneParams,
) -> Result<Option<CloneSnapshot>, BridgeError> {
    #[cfg(target_os = "macos")]
    {
        use crate::clone_orchestrator::{CloneBrowser, SignInPath};
        let browser = match params.browser {
            CloneBrowserKind::Chrome => CloneBrowser::Chrome,
            CloneBrowserKind::Brave => CloneBrowser::Brave,
            CloneBrowserKind::Safari => CloneBrowser::Safari,
        };
        let path = match params.sign_in_path {
            CloneSignInPath::Import => SignInPath::Import,
            CloneSignInPath::SignInInside => SignInPath::SignInInside,
        };
        // The tool capability is re-minted with the live runtime pid on each
        // turn (see live_turn), so the initial mint's pid does not matter here.
        let settings = read_clone_settings(core)?.settings;
        core.browser_clone_orchestrator
            .start_approved_clone(&params.session_id, &params.domain, browser, path, Some(std::time::Duration::from_secs(settings.ttl_minutes * 60)), 0, settings.agent_vision)
            .map_err(|error| BridgeError::Invalid(error.to_string()))?;
        Ok(clone_snapshot(core, &params.session_id))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (core, params);
        Err(BridgeError::Invalid(
            "Browser clones are only available on macOS".into(),
        ))
    }
}

pub fn takeover_clone(core: &Arc<BridgeCore>, session_id: &str) -> Result<(), BridgeError> {
    #[cfg(target_os = "macos")]
    core.browser_clone_orchestrator.take_over(session_id);
    #[cfg(not(target_os = "macos"))]
    let _ = (core, session_id);
    Ok(())
}

pub fn hand_back_clone(core: &Arc<BridgeCore>, session_id: &str) -> Result<(), BridgeError> {
    #[cfg(target_os = "macos")]
    core.browser_clone_orchestrator.hand_back(session_id);
    #[cfg(not(target_os = "macos"))]
    let _ = (core, session_id);
    Ok(())
}

pub fn destroy_clone(core: &Arc<BridgeCore>, session_id: &str) -> Result<(), BridgeError> {
    #[cfg(target_os = "macos")]
    core.browser_clone_orchestrator.destroy(session_id);
    #[cfg(not(target_os = "macos"))]
    let _ = (core, session_id);
    Ok(())
}

/// Input from the person into a clone they have taken over (click, scroll,
/// typing, a login key). Refused unless the clone is taken over.
pub fn clone_input(
    core: &Arc<BridgeCore>,
    session_id: &str,
    input: &bridge_protocol::messages::CloneInputEvent,
) -> Result<(), BridgeError> {
    #[cfg(target_os = "macos")]
    {
        use crate::clone_orchestrator::CloneInput;
        use bridge_protocol::messages::CloneInputEvent as Wire;
        let input = match input.clone() {
            Wire::Click { x, y } => CloneInput::Click { x, y },
            Wire::Scroll { x, y, delta_y } => CloneInput::Scroll { x, y, delta_y },
            Wire::Type { text } => CloneInput::Type { text },
            Wire::Key { key } => CloneInput::Key { key },
        };
        core.browser_clone_orchestrator
            .forward_input(session_id, input)
            .map_err(|error| BridgeError::Invalid(error.to_string()))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (core, session_id, input);
        Err(BridgeError::Invalid("Browser clones are only available on macOS".into()))
    }
}

/// The person answers the agent's clone request. On allow, the clone is spawned
/// for the asked domain and page actions are approved; on deny, the request is
/// dropped. Returns the resulting snapshot (the running clone, or `None`).
pub fn resolve_clone_request(
    core: &Arc<BridgeCore>,
    session_id: &str,
    allow: bool,
    request_id: &str,
    sign_in_path: CloneSignInPath,
    ttl_minutes: u64,
    agent_vision: Option<bool>,
    browser: Option<CloneBrowserKind>,
) -> Result<Option<CloneSnapshot>, BridgeError> {
    #[cfg(target_os = "macos")]
    {
        validate_clone_ttl(ttl_minutes)?;
        let browser = match browser.unwrap_or(read_clone_settings(core)?.settings.default_browser) {
            CloneBrowserKind::Chrome => crate::clone_orchestrator::CloneBrowser::Chrome,
            CloneBrowserKind::Brave => crate::clone_orchestrator::CloneBrowser::Brave,
            CloneBrowserKind::Safari => crate::clone_orchestrator::CloneBrowser::Safari,
        };
        let agent_vision = match agent_vision {
            Some(vision) => vision,
            None => read_clone_settings(core)?.settings.agent_vision,
        };
        if allow {
            let runtime_pid = core.adapters.lock().unwrap_or_else(|p| p.into_inner())
                .get(session_id)
                .map(|runtime| runtime.process_id())
                .filter(|pid| *pid != 0)
                .ok_or_else(|| BridgeError::Invalid("The requesting agent is no longer running".into()))?;
            core.browser_clone_orchestrator
                .approve_request(session_id, request_id, runtime_pid,
                    match sign_in_path { CloneSignInPath::Import => crate::clone_orchestrator::SignInPath::Import, CloneSignInPath::SignInInside => crate::clone_orchestrator::SignInPath::SignInInside },
                    Some(std::time::Duration::from_secs(ttl_minutes * 60)), agent_vision, browser)
                .map_err(|error| BridgeError::Invalid(error.to_string()))?;
        } else {
            core.browser_clone_orchestrator.deny_request(session_id, request_id).map_err(|error| BridgeError::Invalid(error.to_string()))?;
        }
        Ok(clone_snapshot(core, session_id))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (core, session_id, allow, request_id, sign_in_path, ttl_minutes, agent_vision, browser);
        Ok(None)
    }
}

fn validate_clone_ttl(minutes: u64) -> Result<(), BridgeError> {
    if !(1..=240).contains(&minutes) { return Err(BridgeError::Invalid("Clone lifetime must be between 1 and 240 minutes".into())); }
    Ok(())
}

pub fn read_clone_settings(core: &Arc<BridgeCore>) -> Result<bridge_protocol::messages::CloneSettingsSnapshot, BridgeError> {
    use bridge_protocol::messages::{CloneSettings, CloneSettingsSnapshot};
    let payload: Option<String> = core.db.lock().unwrap_or_else(|p| p.into_inner())
        .query_row("SELECT payload FROM configuration_entries WHERE kind='browser_clones' AND id='settings'", [], |row| row.get(0)).optional()?;
    let mut settings = match payload {
        Some(payload) => serde_json::from_str::<CloneSettings>(&payload).map_err(|error| BridgeError::Invalid(error.to_string()))?,
        // Import is the default: the clone starts signed in as you, like your own browser.
        None => CloneSettings { default_browser: CloneBrowserKind::Chrome, default_sign_in_path: CloneSignInPath::Import, ttl_minutes: 30, agent_vision: true },
    };
    if settings.default_browser == CloneBrowserKind::Safari { settings.default_sign_in_path = CloneSignInPath::SignInInside; }
    validate_clone_ttl(settings.ttl_minutes)?;
    Ok(CloneSettingsSnapshot { connected: cfg!(target_os = "macos"), settings })
}

pub fn write_clone_settings(core: &Arc<BridgeCore>, settings: &bridge_protocol::messages::CloneSettings) -> Result<bridge_protocol::messages::CloneSettingsSnapshot, BridgeError> {
    if !cfg!(target_os = "macos") { return Err(BridgeError::Invalid("Browser clones are only available on macOS".into())); }
    validate_clone_ttl(settings.ttl_minutes)?;
    let payload = serde_json::to_string(settings).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    let now = chrono::Utc::now().to_rfc3339();
    core.db.lock().unwrap_or_else(|p| p.into_inner()).execute(
        "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES('browser_clones','settings',?1,?2,?2) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at", params![payload, now])?;
    read_clone_settings(core)
}

/// Saved keys and this launch's chat keys, with where each may be sent.
/// Never a value.
pub fn list_api_keys(core: &Arc<BridgeCore>) -> Result<wire::ApiKeysSnapshot, BridgeError> {
    let (saved, chat) = core.credential_broker.summaries();
    let mut labels: HashMap<String, Option<String>> = HashMap::new();
    {
        let db = core.db.lock().unwrap_or_else(|p| p.into_inner());
        for session in chat.iter().filter_map(|key| key.session_id.as_ref()) {
            if !labels.contains_key(session) {
                let label = db
                    .query_row("SELECT label FROM sessions WHERE id=?1", params![session], |row| row.get::<_, Option<String>>(0))
                    .optional()?
                    .flatten();
                labels.insert(session.clone(), label);
            }
        }
    }
    Ok(wire::ApiKeysSnapshot {
        can_save: crate::api_keys::supported(),
        proxy_running: core.credential_broker.endpoint().is_some(),
        saved: saved
            .into_iter()
            .map(|key| wire::SavedApiKey {
                needs_value: !core.credential_broker.saved_readable(&key.reference),
                name: key.reference,
                kind: key.kind,
                hosts: key.hosts,
            })
            .collect(),
        chat: chat
            .into_iter()
            .map(|key| {
                let session_id = key.session_id.unwrap_or_default();
                wire::ChatApiKey {
                    session_label: labels.get(&session_id).cloned().flatten(),
                    reference: key.reference,
                    kind: key.kind,
                    hosts: key.hosts,
                    session_id,
                    saved_as: key.saved_as,
                }
            })
            .collect(),
    })
}

/// Save a key for every chat: a new value, a key pasted into a chat, or new
/// sites for a key already saved. The value goes to the Keychain only.
pub fn save_api_key(core: &Arc<BridgeCore>, params: &wire::SaveApiKeyParams) -> Result<wire::ApiKeysSnapshot, BridgeError> {
    use crate::api_keys;
    let name = api_keys::validate_name(&params.name)?;
    let hosts = api_keys::normalize_hosts(&params.hosts)?;
    if !api_keys::supported() {
        return Err(BridgeError::Invalid(
            "Saving a key needs the macOS Keychain. A key pasted into a chat still works until Bridge quits.".into(),
        ));
    }
    let broker = &core.credential_broker;
    let existing = broker.saved_metadata(&name);
    let (kind, value, alias) = match (params.value.as_deref(), params.from_reference.as_deref()) {
        (Some(_), Some(_)) => {
            return Err(BridgeError::Invalid("Save either a new key or one from a chat, not both".into()))
        }
        (Some(value), None) => {
            let value = api_keys::validate_value(value)?;
            let kind = secret_interception::detect(&value).unwrap_or("custom").to_owned();
            (kind, Some(value), None)
        }
        (None, Some(reference)) => {
            let (kind, value) = broker.chat_key_for_saving(reference).ok_or_else(|| {
                BridgeError::Invalid("That chat key is gone: Bridge forgets pasted keys when it quits. Paste the key here instead.".into())
            })?;
            (kind, Some(value), Some(reference.to_owned()))
        }
        (None, None) => {
            let existing = existing.as_ref().ok_or_else(|| {
                BridgeError::Invalid(format!("There is no saved key named {name}. Paste its value to add it."))
            })?;
            (existing.kind.clone(), None, None)
        }
    };
    let mut aliases = existing.map(|metadata| metadata.aliases).unwrap_or_default();
    if let Some(alias) = alias.as_ref().filter(|alias| !aliases.contains(alias)) {
        aliases.push(alias.clone());
    }
    let metadata = api_keys::Metadata { kind, hosts, aliases };
    if let Some(value) = &value {
        api_keys::save_value(&name, value)?;
    }
    api_keys::put(&core.db.lock().unwrap_or_else(|p| p.into_inner()), &name, &metadata)?;
    broker.put_saved(&name, metadata, value);
    if let Some(reference) = &alias {
        broker.mark_saved_as(reference, &name);
    }
    list_api_keys(core)
}

/// Forget a saved key (by name) or a chat key (by its `sec_…` reference).
/// Chats that used it get a refusal on their next call.
pub fn forget_api_key(core: &Arc<BridgeCore>, reference: &str) -> Result<wire::ApiKeysSnapshot, BridgeError> {
    let broker = &core.credential_broker;
    if reference.starts_with("sec_") {
        broker.forget_chat_key(reference);
    } else {
        let name = crate::api_keys::validate_name(reference)?;
        crate::api_keys::delete_value(&name)?;
        crate::api_keys::remove(&core.db.lock().unwrap_or_else(|p| p.into_inner()), &name)?;
        broker.remove_saved(&name);
    }
    list_api_keys(core)
}

pub fn clone_requests(core: &Arc<BridgeCore>) -> Vec<bridge_protocol::messages::CloneRequest> {
    #[cfg(target_os = "macos")]
    { core.browser_clone_orchestrator.pending_requests() }
    #[cfg(not(target_os = "macos"))]
    { let _ = core; Vec::new() }
}

pub fn configure_remote_browser(
    core: &Arc<BridgeCore>,
    config: Option<browser_bridge::RemoteBrowserConfig>,
) -> Result<(), BridgeError> {
    core.browser_bridge.configure_remote(config)
}

pub fn start_remote_browser(
    core: &Arc<BridgeCore>,
    initial_url: &str,
) -> Result<Value, BridgeError> {
    core.browser_bridge.start_remote_session(initial_url)
}

// --- marketplace -----------------------------------------------------------------

pub fn marketplace_catalog() -> marketplace::MarketplaceCatalog {
    marketplace::catalog()
}

pub fn marketplace_app_auth_states(
) -> Result<Vec<marketplace::MarketplaceAppAuthState>, BridgeError> {
    marketplace::app_auth_states()
}

pub fn marketplace_action(
    provider: marketplace::MarketplaceProvider,
    plugin_id: &str,
    marketplace_name: Option<&str>,
    action: marketplace::MarketplaceAction,
) -> Result<marketplace::MarketplaceActionResult, BridgeError> {
    marketplace::execute_action(provider, plugin_id, marketplace_name, action)
}

// --- skills ------------------------------------------------------------------------

/// The invoking user's home directory, where each harness keeps its skill root.
pub fn user_home() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn skill_catalog(
    core: &Arc<BridgeCore>,
) -> Result<skill_marketplace::SkillCatalog, BridgeError> {
    skill_marketplace::catalog(&user_home(), &core.skill_store)
}

pub fn skill_suggestions(
    core: &Arc<BridgeCore>,
    query: &str,
    provider: skill_marketplace::SkillProvider,
) -> Result<Vec<skill_marketplace::CapabilitySuggestion>, BridgeError> {
    skill_marketplace::suggestions(query, provider, &user_home(), &core.skill_store)
}

pub fn preview_skill_change(
    core: &Arc<BridgeCore>,
    skill_id: &str,
    action: skill_marketplace::SkillAction,
    targets: &[skill_marketplace::SkillProvider],
) -> Result<skill_marketplace::SkillPreview, BridgeError> {
    if crate::shared_skills::is_shared(skill_id) {
        return crate::shared_skills::preview_change(core, skill_id, action, targets);
    }
    skill_marketplace::preview(
        skill_id,
        action,
        targets,
        &user_home(),
        &core.skill_store,
        core.skill_consents.as_ref(),
    )
}

pub fn execute_skill_change(
    core: &Arc<BridgeCore>,
    confirmation_id: &str,
) -> Result<Vec<skill_marketplace::SkillActionResult>, BridgeError> {
    let results = skill_marketplace::execute(
        confirmation_id,
        &user_home(),
        &core.skill_store,
        core.skill_consents.as_ref(),
    )?;
    core.events.publish(CoreEvent::StateChanged);
    Ok(results)
}

pub fn list_shared_skills(core: &Arc<BridgeCore>, owner_id: &str) -> Result<wire::SharedSkillList, BridgeError> {
    crate::shared_skills::list(core, owner_id)
}

pub fn preview_shared_skill_publish(
    core: &Arc<BridgeCore>,
    params: &wire::PreviewSharedSkillPublishParams,
) -> Result<wire::SharedSkillPublishPreview, BridgeError> {
    crate::shared_skills::preview_publish(core, params)
}

pub fn publish_shared_skill(core: &Arc<BridgeCore>, confirmation_id: &str) -> Result<wire::SharedSkill, BridgeError> {
    crate::shared_skills::publish(core, confirmation_id)
}

pub fn remove_shared_skill(core: &Arc<BridgeCore>, params: &wire::RemoveSharedSkillParams) -> Result<wire::SharedSkillList, BridgeError> {
    crate::shared_skills::remove(core, params)
}

// --- workflows -----------------------------------------------------------------

/// The data directory a workflow's private folder lives under.
fn workflow_data_dir(core: &Arc<BridgeCore>) -> std::path::PathBuf {
    core.database_path
        .parent()
        .map(std::path::Path::to_path_buf)
        .unwrap_or_else(|| std::path::PathBuf::from("."))
}

fn publish_workflows_changed(core: &Arc<BridgeCore>, ids: impl IntoIterator<Item = String>) {
    for workflow_id in ids {
        core.events.publish(crate::events::CoreEvent::WorkflowsChanged { workflow_id });
    }
}

/// Facts validation needs from the registry and, only when a definition grants
/// connectors, from Claude's own configuration (a subprocess, so never asked
/// for when nothing would read it).
fn workflow_validation_context(core: &Arc<BridgeCore>, with_servers: bool) -> crate::workflows::ValidationContext {
    let connectors = with_servers.then(crate::marketplace::connectors_now);
    crate::workflows::ValidationContext {
        adapters: core
            .adapter_registry
            .descriptors()
            .into_iter()
            .map(|descriptor| crate::workflows::AdapterFacts {
                models: descriptor.models.iter().map(|model| model.id.clone()).collect(),
                id: descriptor.id,
            })
            .collect(),
        // Every connector Claude is configured with, signed in or not: a
        // workflow whose Slack needs signing in again can still be edited.
        servers: connectors.as_ref().map(|configuration| configuration.connector_health.keys().cloned().collect()).unwrap_or_default(),
        servers_unknown: connectors.as_ref().and_then(crate::marketplace::connector_answer_problem),
        // From the cached owner list: no network call to save a workflow.
        org_admin: core
            .with_read(|db| match crate::bridge_account::stored_user(db)? {
                Some(user) => crate::workflows::org_admin_of(db, &user.id),
                None => Ok(Default::default()),
            })
            .unwrap_or_default(),
    }
}

/// Every workflow. Disables, and announces, any whose project is gone first.
pub fn list_workflows(core: &Arc<BridgeCore>) -> Result<wire::WorkflowList, BridgeError> {
    // Never waits for `mcp list`: a cold cache shows connectors as unknown.
    let connectors = crate::marketplace::connectors_peek();
    let ((changed, cancelled), workflows) = {
        let db = core.db.lock().unwrap();
        let changed = crate::workflows::reconcile_projects(&db)?;
        (changed, crate::workflows::list(&db, connectors.as_ref())?)
    };
    publish_workflows_changed(core, changed);
    crate::workflow_trigger::publish_runs(core, &cancelled);
    Ok(wire::WorkflowList { workflows })
}

pub fn get_workflow(core: &Arc<BridgeCore>, params: &wire::GetWorkflowParams) -> Result<wire::WorkflowSnapshot, BridgeError> {
    let ((changed, cancelled), workflow) = {
        let db = core.db.lock().unwrap();
        let changed = crate::workflows::reconcile_projects(&db)?;
        (changed, crate::workflows::require(&db, &params.workflow_id)?)
    };
    publish_workflows_changed(core, changed);
    crate::workflow_trigger::publish_runs(core, &cancelled);
    Ok(wire::WorkflowSnapshot { workflow })
}

/// Validate in Rust, then store a new workflow or a new revision.
pub fn save_workflow(core: &Arc<BridgeCore>, params: &wire::SaveWorkflowParams) -> Result<wire::SaveWorkflowResult, BridgeError> {
    // "Always allow" is a person's grant, given on a card; a saved definition
    // never carries one (an older client may still send its last list back).
    let definition = wire::WorkflowDefinition { always_allow: Vec::new(), ..params.definition.clone() };
    let context = workflow_validation_context(core, !definition.grants.is_empty());
    crate::workflows::validate(&definition, &context).map_err(BridgeError::Invalid)?;
    // A team's workflow changes through its owner in Bridge Cloud, and only
    // for a person whose role may write there.
    if let Some(workflow_id) = params.workflow_id.as_deref() {
        let shared = crate::workflows::cloud_owner(&*core.try_db()?, workflow_id)?.is_some();
        if shared {
            let result = crate::cloud_sync::edit_shared_workflow(core, workflow_id, &definition)?;
            publish_workflows_changed(core, [result.workflow.id.clone()]);
            return Ok(result);
        }
    }
    let result = crate::workflows::save(
        &core.db.lock().unwrap(),
        &workflow_data_dir(core),
        params.workflow_id.as_deref(),
        &definition,
        crate::workflows::CreatedBy::User,
    )?;
    publish_workflows_changed(core, [result.workflow.id.clone()]);
    crate::cloud_sync::notify_local_change(core);
    Ok(result)
}

pub fn approve_workflow(core: &Arc<BridgeCore>, params: &wire::ApproveWorkflowParams) -> Result<wire::WorkflowSnapshot, BridgeError> {
    let workflow = crate::workflows::approve(&core.db.lock().unwrap(), &params.workflow_id, &params.revision_id)?;
    publish_workflows_changed(core, [workflow.id.clone()]);
    Ok(wire::WorkflowSnapshot { workflow })
}

pub fn delete_workflow(core: &Arc<BridgeCore>, params: &wire::DeleteWorkflowParams) -> Result<wire::UnitResult, BridgeError> {
    // A team's workflow is deleted for the whole team, through its owner in
    // Bridge Cloud, and only by a person whose role may write there; the
    // reconcile then removes this copy and stops its live runs.
    let shared = crate::workflows::require(&*core.try_db()?, &params.workflow_id)?.owner.is_some();
    if shared {
        crate::cloud_sync::delete_shared_workflow(core, &params.workflow_id)?;
        publish_workflows_changed(core, [params.workflow_id.clone()]);
        return Ok(wire::UnitResult(()));
    }
    // A run still going would otherwise keep working, unrecorded, in a folder
    // this removes. Stop it first.
    let cancelled = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        crate::workflow_trigger::cancel_active(&db, &params.workflow_id, chrono::Utc::now())?
    };
    for session_id in cancelled.iter().filter_map(|run| run.session_id.as_deref()) {
        crate::workflow_run::stop(core, session_id);
    }
    crate::workflows::delete(&core.db.lock().unwrap(), &workflow_data_dir(core), &params.workflow_id)?;
    publish_workflows_changed(core, [params.workflow_id.clone()]);
    crate::cloud_sync::notify_local_change(core);
    Ok(wire::UnitResult(()))
}

/// Share one of the person's own, project-free workflows with a team.
pub fn share_workflow(core: &Arc<BridgeCore>, params: &wire::ShareWorkflowParams) -> Result<wire::ShareWorkflowResult, BridgeError> {
    crate::cloud_sync::share_workflow(core, &params.workflow_id, &params.team_owner_id)
}

/// "Copy to personal": a new personal workflow with the source's current
/// definition, approved by nobody and with no grants.
pub fn copy_workflow_to_personal(
    core: &Arc<BridgeCore>,
    params: &wire::CopyWorkflowToPersonalParams,
) -> Result<wire::SaveWorkflowResult, BridgeError> {
    let definition = crate::workflows::require(&*core.try_db()?, &params.workflow_id)?.definition;
    let context = workflow_validation_context(core, !definition.grants.is_empty());
    crate::workflows::validate(&definition, &context).map_err(BridgeError::Invalid)?;
    let result = crate::workflows::copy_to_personal(&*core.try_db()?, &workflow_data_dir(core), &params.workflow_id)?;
    publish_workflows_changed(core, [result.workflow.id.clone()]);
    crate::cloud_sync::notify_local_change(core);
    Ok(result)
}

pub fn set_workflow_enabled(core: &Arc<BridgeCore>, params: &wire::SetWorkflowEnabledParams) -> Result<wire::WorkflowSnapshot, BridgeError> {
    let (workflow, cancelled) = crate::workflows::set_enabled(&core.db.lock().unwrap(), &params.workflow_id, params.enabled)?;
    publish_workflows_changed(core, [workflow.id.clone()]);
    crate::workflow_trigger::publish_runs(core, &cancelled);
    Ok(wire::WorkflowSnapshot { workflow })
}

/// What each harness may run as a workflow, and the connector servers Claude's
/// configuration holds. Discovery, not authority: a run's scope is still
/// checked against the live configuration when it starts.
pub fn workflow_options(core: &Arc<BridgeCore>) -> wire::WorkflowOptions {
    workflow_options_from(core, crate::marketplace::connectors_now)
}

/// The same, after asking Claude afresh: the editor's Refresh.
pub fn refresh_workflow_connectors(core: &Arc<BridgeCore>) -> wire::WorkflowOptions {
    workflow_options_from(core, crate::marketplace::refresh_connectors)
}

fn workflow_options_from(
    core: &Arc<BridgeCore>,
    connectors: impl FnOnce() -> crate::marketplace::ClaudeSdkConfiguration,
) -> wire::WorkflowOptions {
    let harnesses = workflow_harness_options(core);
    let claude_may_hold_connectors = harnesses
        .iter()
        .any(|harness| harness.id == "claude" && harness.connectors_allowed);
    let configuration = claude_may_hold_connectors.then(connectors);
    let connectors_error = configuration.as_ref().and_then(crate::marketplace::connector_answer_problem);
    let servers = if let Some(configuration) = configuration {
        // Every configured connector, with whether it is signed in, so the
        // editor can say "not connected" instead of hiding it.
        configuration
            .connector_health
            .into_iter()
            .map(|(server, connected)| wire::WorkflowServerOption {
                family: crate::work_briefing_live::family_for_server(&server)
                    .map(|family| family.as_str().to_owned())
                    .unwrap_or_else(|| "unknown".to_owned()),
                id: server,
                connected,
            })
            .collect()
    } else {
        Vec::new()
    };
    wire::WorkflowOptions { harnesses, servers, connectors_error }
}

/// What an event trigger would have done in the last week.
pub fn preview_workflow_trigger(core: &Arc<BridgeCore>, params: &wire::PreviewWorkflowTriggerParams) -> Result<wire::WorkflowTriggerPreview, BridgeError> {
    Ok(crate::workflow_events::preview(core, &params.trigger, &crate::workflow_events::SystemGh, chrono::Utc::now()))
}

/// The curated templates, built with the person's own connectors.
pub fn list_workflow_templates(core: &Arc<BridgeCore>) -> Result<wire::WorkflowTemplateList, BridgeError> {
    let options = workflow_options(core);
    let context = workflow_draft_context(core, options.servers);
    let orgs = crate::org_insights::digest_orgs(core);
    let writer = if orgs.is_empty() { None } else { crate::usage_insights::selection(core).ok() };
    let writer = writer.map(|writer| {
        let descriptors = core.adapter_registry.descriptors();
        let models = descriptors.iter().find(|descriptor| descriptor.id == writer.0).map(|descriptor| descriptor.models.as_slice()).unwrap_or_default();
        listed_writer(writer, models)
    });
    Ok(wire::WorkflowTemplateList { templates: crate::workflow_templates::templates(&context, &orgs, writer.as_ref()) })
}

/// The digest step's writer, on a model its harness lists. With no briefing
/// profile the writer is Claude's `sonnet` alias, which a saved workflow step
/// may not name, so an unlisted model becomes the catalog's briefing default.
fn listed_writer(writer: crate::workflow_templates::InsightWriter, models: &[crate::model::ModelOption]) -> crate::workflow_templates::InsightWriter {
    let (harness, model, effort) = writer;
    if models.is_empty() || models.iter().any(|listed| listed.id == model) {
        return (harness, model, effort);
    }
    let model = workflow_default_model(Some(model.clone()), models).unwrap_or(model);
    // An effort chosen for another model may not apply to this one.
    (harness, model, None)
}

/// The model a workflow on `harness` starts on: the fast tier's resolution,
/// when the harness lists it. Right after launch the resolution can still be a
/// static alias (`haiku`) that the loaded catalog does not list, and saving
/// then refuses it; the catalog's own fast default stands in.
pub(crate) fn workflow_default_model(resolved: Option<String>, models: &[crate::model::ModelOption]) -> Option<String> {
    let listed = |id: &str| models.iter().any(|model| model.id == id);
    match resolved {
        Some(model) if models.is_empty() || listed(&model) => Some(model),
        _ => models
            .iter()
            .find(|model| model.tier == CapabilityTier::Fast && model.default_for_tier && model.available && model.compatible)
            .or_else(|| models.iter().find(|model| model.tier == CapabilityTier::Fast && model.available && model.compatible))
            .or_else(|| models.iter().find(|model| model.available && model.compatible))
            .map(|model| model.id.clone()),
    }
}

/// What each registered harness may run as a workflow, by the same gate
/// validation applies.
pub(crate) fn workflow_harness_options(core: &Arc<BridgeCore>) -> Vec<wire::WorkflowHarnessOption> {
    core.adapter_registry.descriptors()
        .into_iter()
        .map(|descriptor| {
            let gate = crate::briefing_policy::adapter_may_brief(&descriptor.id);
            let resolved = core.adapter_registry.resolve_model(&descriptor.id, CapabilityTier::Fast, None).ok().map(|resolution| resolution.actual_model);
            let default_model = workflow_default_model(resolved, &descriptor.models);
            wire::WorkflowHarnessOption {
                connectors_allowed: gate.is_ok(),
                // A worktree step must still be kept from every connector:
                // Claude by exact tools, Codex by launching with every
                // connector off. Offer what save accepts; `connectors_reason`
                // says why not.
                worktree_allowed: crate::workflows::worktree_step_allowed(&descriptor.id).is_ok(),
                connectors_reason: gate.err().map(|refusal| refusal.reason()),
                default_model,
                models: descriptor
                    .models
                    .iter()
                    .map(|model| wire::WorkBriefingModel {
                        id: model.id.clone(),
                        label: model.label.clone(),
                        tier: model.tier.as_str().to_owned(),
                        default_for_briefing: model.tier == CapabilityTier::Fast && model.default_for_tier,
                    })
                    .collect(),
                id: descriptor.id,
                label: descriptor.label,
                available: descriptor.available,
            }
        })
        .collect()
}

/// Run now. The request id makes a double click one run.
pub fn run_workflow(core: &Arc<BridgeCore>, params: &wire::RunWorkflowParams) -> Result<wire::RunWorkflowResult, BridgeError> {
    use crate::workflow_trigger::{self, ClaimOutcome, Occasion};
    // A past event is for trying a workflow out: every write of a dry run is a
    // preview. A real run only ever carries an event its trigger recorded.
    if params.event.is_some() && !params.dry_run {
        return Err(BridgeError::Invalid("Only a dry run can be tried on a past event".into()));
    }
    let mut occasion = Occasion::manual(&params.workflow_id, &params.request_id);
    occasion.events = params.event.iter().cloned().collect();
    let outcome = workflow_trigger::claim(
        &core.db.lock().unwrap(),
        &params.workflow_id,
        &occasion,
        params.dry_run,
        chrono::Utc::now(),
    )?;
    match outcome {
        ClaimOutcome::Claimed(claimed) => {
            let run = claimed.run.clone();
            workflow_trigger::publish_runs(core, std::slice::from_ref(&run.id));
            workflow_trigger::dispatch(core.clone(), claimed);
            Ok(wire::RunWorkflowResult { run, created: true })
        }
        ClaimOutcome::Existing(run) | ClaimOutcome::Overlap { active: run, .. } => {
            Ok(wire::RunWorkflowResult { run, created: false })
        }
        ClaimOutcome::Refused(reason) => Err(BridgeError::Invalid(reason)),
    }
}

pub fn cancel_workflow_run(core: &Arc<BridgeCore>, params: &wire::CancelWorkflowRunParams) -> Result<wire::WorkflowRunSnapshot, BridgeError> {
    let run = crate::workflow_trigger::cancel(&core.db.lock().unwrap(), &params.run_id, chrono::Utc::now())?;
    // Stop means now. The runner would only notice at its next heartbeat, and
    // an always-allowed write could still go out in between.
    if let Some(session_id) = run.session_id.as_deref() {
        crate::workflow_run::stop(core, session_id);
    }
    crate::workflow_trigger::publish_runs(core, std::slice::from_ref(&run.id));
    Ok(wire::WorkflowRunSnapshot { run })
}

pub fn list_workflow_runs(core: &Arc<BridgeCore>, params: &wire::ListWorkflowRunsParams) -> Result<wire::WorkflowRunList, BridgeError> {
    let runs = crate::workflow_trigger::list_runs(
        &core.db.lock().unwrap(),
        params.workflow_id.as_deref(),
        params.unread_only,
        params.limit,
    )?;
    Ok(wire::WorkflowRunList { runs })
}

/// "Always allow for this workflow" (C9). The card is answered first, through
/// the same resolver a click uses; only once the provider has its answer is
/// the tool recorded as the answering person's grant. It writes no revision
/// and approves nothing, and nobody else's run skips a card for it. A card
/// that was already answered records nothing.
pub fn always_allow_tool(core: &Arc<BridgeCore>, params: &wire::AlwaysAllowToolParams) -> Result<wire::AlwaysAllowToolResult, BridgeError> {
    let workflow_id = {
        let db = core.db.lock().unwrap();
        let Some((run, _)) = crate::workflow_run::run_for_session(&db, &params.session_id)? else {
            return Err(BridgeError::Invalid("that session is not a workflow run".into()));
        };
        if run.workflow_id != params.workflow_id {
            return Err(BridgeError::Invalid("that run belongs to another workflow".into()));
        }
        let (payload, _, _) = interaction_payload(&db, &params.session_id, params.event_id, "permission.requested")?;
        let asked = payload.pointer("/data/tool_name").and_then(Value::as_str).unwrap_or_default();
        if asked != params.tool_identity {
            return Err(BridgeError::Invalid(format!("the card asks about `{asked}`, not `{}`", params.tool_identity)));
        }
        let definition = crate::workflows::require(&db, &params.workflow_id)?.definition;
        let Some((server, _)) = crate::workflows::split_identity(&params.tool_identity) else {
            return Err(BridgeError::Invalid(format!("`{}` is not an exact tool identity", params.tool_identity)));
        };
        if !crate::workflows::allows_writes(&definition, &params.tool_identity) {
            return Err(BridgeError::Invalid(format!("`{server}` is not granted writes in this workflow")));
        }
        params.workflow_id.clone()
    };
    let resolution = resolve_provider_permission(
        core,
        &params.session_id,
        params.event_id,
        Some("accept"),
        None,
        "user",
        Some("Always allowed for this workflow"),
    )?;
    if resolution.disposition != wire::InteractionResolutionDisposition::Resolved {
        return Err(BridgeError::Invalid("that card was already answered".into()));
    }
    let workflow = {
        let db = core.db.lock().unwrap();
        let person = crate::workflows::current_person(&db)?;
        crate::workflows::grant(&db, &workflow_id, &person, &params.tool_identity)?;
        crate::workflows::require(&db, &workflow_id)?
    };
    publish_workflows_changed(core, [workflow_id]);
    crate::cloud_sync::notify_local_change(core);
    Ok(wire::AlwaysAllowToolResult { workflow, resolution })
}

/// Take back one of the current person's "always allow" grants. Writes no
/// revision and touches no approval; a personal workflow's grants sync as its
/// `always_allow`, so the change is logged like a new grant.
pub fn revoke_always_allow(core: &Arc<BridgeCore>, params: &wire::RevokeAlwaysAllowParams) -> Result<wire::WorkflowSnapshot, BridgeError> {
    let workflow = {
        let db = core.db.lock().unwrap();
        crate::workflows::require(&db, &params.workflow_id)?;
        let person = crate::workflows::current_person(&db)?;
        crate::workflows::revoke(&db, &params.workflow_id, &person, &params.tool_identity)?;
        crate::workflows::require(&db, &params.workflow_id)?
    };
    publish_workflows_changed(core, [workflow.id.clone()]);
    crate::cloud_sync::notify_local_change(core);
    Ok(wire::WorkflowSnapshot { workflow })
}

/// What drafting may know: Claude's connector servers, the person's
/// timezone, and Claude's fast default model.
fn workflow_draft_context(core: &Arc<BridgeCore>, servers: Vec<wire::WorkflowServerOption>) -> crate::workflow_draft::DraftContext {
    crate::workflow_draft::DraftContext {
        servers,
        timezone: iana_time_zone::get_timezone().unwrap_or_else(|_| "UTC".into()),
        harness: "claude".into(),
        model: {
            let resolved = core.adapter_registry.resolve_model("claude", CapabilityTier::Fast, None).ok().map(|resolution| resolution.actual_model);
            let models = core.adapter_registry.descriptors().into_iter().find(|descriptor| descriptor.id == "claude").map(|descriptor| descriptor.models).unwrap_or_default();
            workflow_default_model(resolved, &models).unwrap_or_else(|| "haiku".into())
        },
    }
}

/// Draft from a sentence: one tool-less turn, then Rust's rules. Never saved.
pub fn draft_workflow_from_text(core: &Arc<BridgeCore>, params: &wire::DraftWorkflowFromTextParams) -> Result<wire::WorkflowDraftResult, BridgeError> {
    let context = workflow_draft_context(core, workflow_options(core).servers);
    let mut model = crate::workflow_draft::ClaudeDraftModel::new(core, &context.model);
    let draft = crate::workflow_draft::draft_from_text(&params.text, params.project_id.clone(), &context, &mut model)?;
    Ok(wire::WorkflowDraftResult { draft })
}

/// Drafts from an n8n or Zapier export: no model call, no database. Never
/// saved, and the export's credentials are never read.
pub fn draft_workflow_from_import(core: &Arc<BridgeCore>, params: &wire::DraftWorkflowFromImportParams) -> Result<wire::WorkflowImportResult, BridgeError> {
    let context = workflow_draft_context(core, workflow_options(core).servers);
    crate::workflow_import::draft_from_import(&params.content, params.project_id.clone(), &context)
}

/// Draft from a chat: no model call. Never saved.
pub fn draft_workflow_from_session(core: &Arc<BridgeCore>, params: &wire::DraftWorkflowFromSessionParams) -> Result<wire::WorkflowDraftResult, BridgeError> {
    let configured: Vec<String> = crate::marketplace::connectors_now().connector_health.into_keys().collect();
    let context = workflow_draft_context(core, Vec::new());
    let draft = crate::workflow_draft::draft_from_session(&core.db.lock().unwrap(), &params.session_id, &configured, &context)?;
    Ok(wire::WorkflowDraftResult { draft })
}

pub fn mark_workflow_runs_read(core: &Arc<BridgeCore>, params: &wire::MarkWorkflowRunsReadParams) -> Result<wire::UnitResult, BridgeError> {
    let changed = crate::workflow_trigger::mark_read(&core.db.lock().unwrap(), &params.run_ids)?;
    crate::workflow_trigger::publish_runs(core, &changed);
    Ok(wire::UnitResult(()))
}

pub fn read_workflow_settings(core: &Arc<BridgeCore>) -> Result<wire::WorkflowSettingsSnapshot, BridgeError> {
    crate::workflow_trigger::read_settings(&core.db.lock().unwrap())
}

pub fn write_workflow_settings(core: &Arc<BridgeCore>, params: &wire::WriteWorkflowSettingsParams) -> Result<wire::WorkflowSettingsSnapshot, BridgeError> {
    crate::workflow_trigger::write_settings(&core.db.lock().unwrap(), params.settings, chrono::Utc::now())
}

// --- automations ---------------------------------------------------------------

pub fn automation_catalog(
    _core: &Arc<BridgeCore>,
) -> Result<automations::AutomationCatalog, BridgeError> {
    Ok(automations::catalog(&user_home()))
}

pub fn save_automation(
    core: &Arc<BridgeCore>,
    provider: automations::AutomationProvider,
    automation_id: Option<&str>,
    prompt: &str,
    schedule_expression: &str,
    recurring: bool,
) -> Result<automations::AutomationSaveResult, BridgeError> {
    let result = automations::save(&user_home(), provider, automation_id, prompt, schedule_expression, recurring)?;
    core.events.publish(CoreEvent::StateChanged);
    Ok(result)
}

pub fn execute_automation_action(
    core: &Arc<BridgeCore>,
    provider: automations::AutomationProvider,
    automation_id: &str,
    action: automations::AutomationAction,
) -> Result<automations::AutomationActionResult, BridgeError> {
    let result = automations::execute(&user_home(), provider, automation_id, action)?;
    core.events.publish(CoreEvent::StateChanged);
    Ok(result)
}

#[cfg(test)]
mod question_reply_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn elicitation_answers_take_their_schema_types() {
        let schema = json!({
            "confirm": {"type": "boolean"},
            "count": {"type": "integer"},
            "ratio": {"type": "number"},
            "tags": {"type": "array", "items": {"type": "string", "enum": ["a", "b"]}},
            "name": {"type": "string"}
        });
        let one = |id: &str, values: &[&str]| elicitation_value(schema.get(id), &values.iter().map(|v| v.to_string()).collect::<Vec<_>>());
        assert_eq!(one("confirm", &["true"]), json!(true));
        assert_eq!(one("count", &["3"]), json!(3));
        assert_eq!(one("ratio", &["0.5"]), json!(0.5));
        assert_eq!(one("tags", &["a"]), json!(["a"]));
        assert_eq!(one("name", &["Ada"]), json!("Ada"));
        assert_eq!(elicitation_value(None, &["x".into(), "y".into()]), json!(["x", "y"]));
    }

    #[test]
    fn secret_answers_are_never_recorded() {
        let details = json!({"questions": [{"id": "token", "isSecret": true}, {"id": "name"}]});
        let answers = std::collections::BTreeMap::from([
            ("token".to_owned(), vec!["sk-live".to_owned()]),
            ("name".to_owned(), vec!["Ada".to_owned()]),
        ]);
        assert_eq!(public_answers(&details, &answers), json!({"name": ["Ada"]}));
        let schema = json!({"requestedSchema": {"properties": {"pw": {"type": "string", "format": "password"}}}});
        let answers = std::collections::BTreeMap::from([("pw".to_owned(), vec!["hunter2".to_owned()])]);
        assert_eq!(public_answers(&schema, &answers), json!({}));
    }

    #[test]
    fn claude_answers_are_keyed_by_question_text() {
        let details = json!({"questions": [
            {"id": "0", "question": "Which?", "options": [{"label": "A", "preview": "aa"}, {"label": "B"}]},
            {"id": "1", "question": "Also?", "options": [{"label": "C"}]},
            {"id": "2", "question": "Skipped?"}
        ]});
        let answers = std::collections::BTreeMap::from([
            ("0".to_owned(), vec!["A".to_owned()]),
            ("1".to_owned(), vec!["C".to_owned(), "  typed  ".to_owned(), " ".to_owned()]),
        ]);
        let reply = claude_question_reply(&details, &answers);
        assert_eq!(reply["answers"], json!({"Which?": "A", "Also?": "C, typed"}));
        assert_eq!(reply["annotations"], json!({"Which?": {"preview": "aa"}}));
    }
}

#[cfg(test)]
mod tests {
    use super::{create_trail, list_trails, read_trail, remove_trail_member, wire, CoreEvent};

    #[test]
    fn a_chat_lists_only_the_enabled_specialists_and_never_their_prompts() {
        let harness = |id: &str, enabled: bool| crate::agent_config::HarnessConfig {
            id: id.into(), label: id.into(), enabled, default_model: None, effort: None,
            system_prompt: String::new(), advanced: serde_json::json!({}), is_override: false,
        };
        let agent = |id: &str, role: &str, harness: &str, enabled: bool| crate::agent_config::AgentDefinition {
            id: id.into(), name: format!("{id} name"), description: if id == "reviewer" { "Reads diffs".into() } else { " ".into() },
            role: role.into(), harness: harness.into(), model: None, effort: crate::delegation::Effort::Medium,
            system_prompt: "secret prompt".into(), enabled, is_default: false, is_built_in: false,
            created_at: String::new(), updated_at: String::new(),
        };
        let config = crate::agent_config::ConfigState {
            harnesses: vec![harness("codex", true), harness("claude", false)],
            agents: vec![
                agent("reviewer", "verification", "codex", true),
                agent("planner", "orchestrator", "codex", true),
                agent("off", "implementation", "codex", false),
                agent("claude-one", "implementation", "claude", true),
                agent("", "implementation", "codex", true),
                agent("writer", "documentation", "codex", true),
            ],
            default_agent_id: String::new(),
            permission_policy: Default::default(),
        };
        let listed = super::chat_agents(&config);
        let ids: Vec<&str> = listed.agents.iter().map(|agent| agent.id.as_str()).collect();
        assert_eq!(ids, ["reviewer", "writer"]);
        assert_eq!(listed.agents[0].description.as_deref(), Some("Reads diffs"));
        assert_eq!(listed.agents[1].description, None);
        assert!(!serde_json::to_string(&listed).unwrap().contains("secret prompt"));
    }

    #[test]
    fn a_trail_follows_a_pr_attached_in_its_chat_and_announces_it_once() {
        let scratch = tempfile::tempdir().unwrap();
        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));
        {
            let db = core.db.lock().unwrap();
            crate::trails::timeline::tests::add_session(&db, "s1", "codex", "Build it", Some("2026-11-10T00:00:00Z"));
        }
        let created = create_trail(&core, &wire::CreateTrailParams { title: "Archive a chat".into(), workspace_id: None, session_id: Some("s1".into()) }).unwrap();
        assert_eq!(created.trail.session_ids, vec!["s1"]);
        assert_eq!(created.trail.stage, 2);
        {
            let db = core.db.lock().unwrap();
            crate::trails::timeline::tests::attach_pr(&db, "s1", "https://github.com/o/r/pull/12", "2026-11-10T01:00:00Z", None);
        }
        let mut events = core.events.subscribe();
        let read = read_trail(&core, &created.trail.id, false).unwrap();
        let pr = read.trail.members.iter().find(|member| member.kind == wire::TrailMemberKind::PullRequest).expect("the PR joined");
        assert_eq!(pr.added_by, wire::TrailAddedBy::Auto);
        assert_eq!(read.trail.summary.stage, 3);
        let mut announced = Vec::new();
        while let Ok(event) = events.try_recv() {
            if let CoreEvent::TrailsChanged(changed) = event {
                announced.extend(changed.added);
            }
        }
        assert_eq!(announced.len(), 1);
        assert_eq!(announced[0].member.reference, "https://github.com/o/r/pull/12");
        read_trail(&core, &created.trail.id, false).unwrap();
        while let Ok(event) = events.try_recv() {
            if let CoreEvent::TrailsChanged(changed) = event {
                assert!(changed.added.is_empty(), "announced once");
            }
        }
        // Taking it off sticks.
        remove_trail_member(&core, &created.trail.id, &pr_ref()).unwrap();
        let read = read_trail(&core, &created.trail.id, false).unwrap();
        assert!(read.trail.members.iter().all(|member| member.kind != wire::TrailMemberKind::PullRequest));
        // A chat already on a trail cannot start a second one.
        let refused = create_trail(&core, &wire::CreateTrailParams { title: "Other".into(), workspace_id: None, session_id: Some("s1".into()) });
        assert!(refused.is_err());
        assert_eq!(list_trails(&core, true).unwrap().trails.len(), 1, "the refused trail is not left behind");
    }

    fn pr_ref() -> wire::TrailMemberRef {
        wire::TrailMemberRef { kind: wire::TrailMemberKind::PullRequest, reference: "https://github.com/o/r/pull/12".into() }
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct PolicyReplayCase {
        id: String,
        action: bridge_protocol::messages::GithubAction,
        /// `live`, `missing`, `spent`, `expired` or `otherWorkspace`.
        approval: String,
        expect_executed: bool,
    }

    use rusqlite::params;
    use std::path::Path;
    use std::process::Command;

    fn command(name: &str, harness: &str) -> crate::slash::SlashCommand {
        crate::slash::SlashCommand {
            name: name.into(),
            description: String::new(),
            harness: harness.into(),
            kind: "builtin".into(),
        }
    }

    #[test]
    fn slash_catalog_filter_hides_other_harnesses_but_keeps_bridge_builtins() {
        let catalog = vec![
            command("recall", "bridge"),
            command("review", "claude"),
            command("review", "codex"),
            command("plan", "opencode"),
        ];

        let claude_only = super::filter_catalog_for_session_harness(catalog.clone(), Some("claude"));
        assert_eq!(
            claude_only.iter().map(|c| (c.name.as_str(), c.harness.as_str())).collect::<Vec<_>>(),
            vec![("recall", "bridge"), ("review", "claude")]
        );

        // A session-less caller (no session_id resolved yet) gets the full,
        // unfiltered catalog rather than an empty menu.
        let unfiltered = super::filter_catalog_for_session_harness(catalog, None);
        assert_eq!(unfiltered.len(), 4);
    }

    /// An agent known only by its descriptor, for slash command resolution.
    struct SlashAgent {
        id: &'static str,
        label: &'static str,
        unavailable_reason: Option<String>,
    }
    impl crate::adapters::HarnessAdapter for SlashAgent {
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
        fn descriptor(&self) -> crate::model::AdapterDescriptor {
            let mut descriptor: crate::model::AdapterDescriptor = serde_json::from_value(serde_json::json!({
                "id": self.id, "label": self.label, "available": true, "authState": "unknown",
                "capabilities": [], "sandboxModes": [], "models": []
            }))
            .unwrap();
            descriptor.available = self.unavailable_reason.is_none();
            descriptor.unavailable_kind = self.unavailable_reason.as_ref().map(|_| crate::model::UnavailableKind::CannotStart);
            descriptor.unavailable_reason = self.unavailable_reason.clone();
            descriptor
        }
        fn start(&self, _: crate::adapters::StartRequest<'_>) -> Result<crate::adapters::StartedAdapter, crate::BridgeError> {
            panic!("resolving a slash command must not start an agent")
        }
        fn resume(&self, _: crate::adapters::ResumeRequest<'_>) -> Result<crate::adapters::StartedAdapter, crate::BridgeError> {
            panic!("resolving a slash command must not resume an agent")
        }
        fn supports_native_resume(&self) -> bool {
            false
        }
        fn normalize(&self, _: &serde_json::Value) -> Vec<crate::agent::NormalizedEvent> {
            vec![]
        }
    }

    fn slash_core(
        scratch: &Path,
        codex_reason: Option<String>,
    ) -> std::sync::Arc<crate::runtime::BridgeCore> {
        let mut core = crate::runtime::BridgeCore::for_tests(scratch);
        let mut registry = crate::adapters::AdapterRegistry::empty();
        registry
            .register(Box::new(SlashAgent { id: "codex", label: "Codex", unavailable_reason: codex_reason }))
            .unwrap();
        registry
            .register(Box::new(SlashAgent { id: "claude", label: "Claude Code", unavailable_reason: None }))
            .unwrap();
        core.adapter_registry = std::sync::Arc::new(registry);
        crate::trails::timeline::tests::add_session(&core.db.lock().unwrap(), "chat", "codex", "Chat", None);
        std::sync::Arc::new(core)
    }

    #[test]
    fn a_slash_command_on_an_unavailable_chat_agent_stays_on_that_agent() {
        let old = crate::codex_adapter::incompatible_version_message("codex-cli 0.150.0");

        // Both agents offer /review (and /compact is Bridge's own): the chat's
        // own agent is the one meant, so the chat stays where it is. The start
        // gate, not the resolver, says why Codex cannot start.
        let scratch = tempfile::tempdir().unwrap();
        let core = slash_core(scratch.path(), Some(old.clone()));
        let resolved = super::resolve_slash_command(&core, "/review", "chat").unwrap().unwrap();
        assert_eq!((resolved.harness.as_str(), resolved.switch_harness), ("codex", false));

        // Only Claude Code offers /agents: moving the chat there is still right.
        let resolved = super::resolve_slash_command(&core, "/agents", "chat").unwrap().unwrap();
        assert_eq!((resolved.harness.as_str(), resolved.switch_harness), ("claude", true));

        // A healthy Codex keeps its own command, as before.
        let scratch = tempfile::tempdir().unwrap();
        let core = slash_core(scratch.path(), None);
        let resolved = super::resolve_slash_command(&core, "/review", "chat").unwrap().unwrap();
        assert_eq!((resolved.harness.as_str(), resolved.switch_harness), ("codex", false));
    }

    #[test]
    fn a_live_chat_whose_agent_turned_unavailable_still_resolves_to_its_own_agent() {
        // The chat is already running when Codex's descriptor starts saying it
        // cannot start (say, Codex was replaced by an older copy). The running
        // process can still take the command, so resolving neither fails nor
        // moves the chat.
        let old = crate::codex_adapter::incompatible_version_message("codex-cli 0.150.0");
        let scratch = tempfile::tempdir().unwrap();
        let core = slash_core(scratch.path(), Some(old));
        core.db
            .lock()
            .unwrap()
            .execute("UPDATE sessions SET status='running', started_at='2026-01-01T00:00:00Z' WHERE id='chat'", [])
            .unwrap();
        let resolved = super::resolve_slash_command(&core, "/review", "chat")
            .expect("a live chat resolves without an error")
            .expect("its own agent offers /review");
        assert_eq!(
            (resolved.name.as_str(), resolved.harness.as_str(), resolved.switch_harness),
            ("review", "codex", false)
        );
    }

    fn git_cmd(cwd: &Path, args: &[&str]) -> String {
        let output = Command::new("git").args(args).current_dir(cwd).output().unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    /// A core with a repository, a workspace, and a chat that owns its own
    /// isolated checkout — the shape archiving has to get right.
    struct ChatFixture {
        _scratch: tempfile::TempDir,
        core: std::sync::Arc<crate::runtime::BridgeCore>,
        chat_worktree: std::path::PathBuf,
        repo: std::path::PathBuf,
    }

    fn chat_fixture() -> ChatFixture {
        let scratch = tempfile::tempdir().unwrap();
        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));
        let repo = std::fs::canonicalize(scratch.path()).unwrap().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git_cmd(&repo, &["init", "-q", "-b", "main"]);
        git_cmd(&repo, &["config", "user.email", "t@example.invalid"]);
        git_cmd(&repo, &["config", "user.name", "Bridge Test"]);
        git_cmd(&repo, &["config", "commit.gpgsign", "false"]);
        std::fs::write(repo.join("base.txt"), "base\n").unwrap();
        git_cmd(&repo, &["add", "."]);
        git_cmd(&repo, &["commit", "-q", "-m", "base"]);

        let chat_worktree = core
            .worktrees
            .join("orchestrators")
            .join("task")
            .join("chat");
        std::fs::create_dir_all(chat_worktree.parent().unwrap()).unwrap();
        git_cmd(
            &repo,
            &["worktree", "add", "-q", "-b", "bridge/task-chat", chat_worktree.to_str().unwrap(), "HEAD"],
        );
        {
            let db = core.db.lock().unwrap();
            db.execute(
                "INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo',?1,'now')",
                params![repo.to_string_lossy()],
            )
            .unwrap();
            db.execute(
                "INSERT INTO workspaces(id,project_id,title,branch,path,status,created_at)
                 VALUES('w','p','Task','main',?1,'idle','now')",
                params![repo.to_string_lossy()],
            )
            .unwrap();
            // A sibling chat in the same workspace: archiving one must not touch it.
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,cwd,depth)
                 VALUES('sibling','w','claude','Other','idle','estimated','orchestrator',?1,0)",
                params![repo.to_string_lossy()],
            )
            .unwrap();
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,cwd,depth)
                 VALUES('chat','w','claude','Chat','idle','estimated','orchestrator',?1,0)",
                params![chat_worktree.to_string_lossy()],
            )
            .unwrap();
            crate::worktree_registry::register(
                &db,
                &crate::worktree_registry::NewWorktree {
                    kind: crate::worktree_registry::KIND_ORCHESTRATOR.to_owned(),
                    repo_root: repo.to_string_lossy().to_string(),
                    path: chat_worktree.to_string_lossy().to_string(),
                    branch: Some("bridge/task-chat".to_owned()),
                    owner_session_id: Some("chat".to_owned()),
                    owner_workspace_id: Some("w".to_owned()),
                    base_commit: None,
                },
            )
            .unwrap();
        }
        ChatFixture { _scratch: scratch, core, chat_worktree, repo }
    }

    fn session_count(core: &crate::runtime::BridgeCore) -> usize {
        crate::store::state(&core.db.lock().unwrap()).unwrap().sessions.len()
    }

    #[test]
    fn semantic_reverification_keeps_the_stored_checks_unresolved_until_reviewed() {
        let fixture = chat_fixture();
        let old = super::create_completion_plan(
            &fixture.core, "chat", vec!["Verify the user journey".into()],
            vec!["src/dialog.tsx".into()], vec!["Review the accessibility behavior".into()],
            None, false,
        ).unwrap();
        assert!(old.checks.iter().filter(|check| check.executor != super::completion::SHELL_EXECUTOR).count() >= 2);
        fixture.core.db.lock().unwrap().execute(
            "UPDATE eval_attempts SET status='superseded',adoption_reverify=1 WHERE id=?1",
            params![old.attempt_id],
        ).unwrap();

        let fresh = super::reverify_superseded(&fixture.core, &old.attempt_id).unwrap();
        assert_ne!(fresh.attempt_id, old.attempt_id);
        assert_eq!(fresh.contract_id, old.contract_id);
        for check in old.checks.iter().filter(|check| check.executor != super::completion::SHELL_EXECUTOR) {
            let rerun = fresh.checks.iter().find(|run| run.check_id == check.check_id).unwrap();
            assert_ne!(rerun.status, super::completion::CheckStatus::Passed);
        }
        assert!(!super::completion::completion_allows_ready(&fixture.core.db.lock().unwrap(), "chat").unwrap());
    }

    #[test]
    fn completion_check_and_waiver_require_a_readable_attempt_checkout() {
        use super::{completion, create_completion_plan, record_completion_check, waive_completion};

        let fixture = chat_fixture();
        let path = fixture.chat_worktree.to_str().unwrap();
        let planned = create_completion_plan(
            &fixture.core,
            "chat",
            vec!["Review the changed behavior".into()],
            vec!["base.txt".into()],
            vec![],
            None,
            false,
        )
        .unwrap();
        let check = planned.checks.iter().find(|check| check.required).unwrap();
        let mut run = check.clone();
        run.status = completion::CheckStatus::Failed;
        std::fs::remove_dir_all(path).unwrap();

        let recorded = record_completion_check(&fixture.core, &planned.attempt_id, &run);
        let waived = waive_completion(
            &fixture.core,
            &planned.attempt_id,
            &[check.check_id.clone()],
            "manual review",
        );
        assert!(recorded.is_err(), "{recorded:?}");
        assert!(waived.is_err(), "{waived:?}");
        let db = fixture.core.db.lock().unwrap();
        let summary = completion::latest_summary(&db, "chat").unwrap().unwrap();
        assert_eq!(summary.checks, planned.checks);
        assert!(summary.waiver_reason.is_none());
    }

    /// The whole point of not reusing `archive_workspace`: a workspace holds
    /// many chats, so archiving one must leave its siblings — and their
    /// checkout — exactly where they are.
    #[test]
    fn archiving_a_chat_reclaims_its_own_worktree_and_leaves_its_siblings_alone() {
        let fixture = chat_fixture();
        assert_eq!(session_count(&fixture.core), 2);

        let result = super::archive_chat(&fixture.core, "chat").unwrap();
        assert!(result.archived);
        assert!(result.bytes_freed > 0, "it says what it freed: {result:?}");
        assert_eq!(result.worktree_detail, None);
        assert!(!fixture.chat_worktree.exists(), "the chat's checkout is reclaimed");

        assert!(fixture.repo.is_dir(), "the workspace's own checkout is untouched");
        assert!(fixture.repo.join("base.txt").is_file());
        let remaining = crate::store::state(&fixture.core.db.lock().unwrap()).unwrap();
        assert_eq!(remaining.sessions.len(), 1, "the sibling chat survives");
        assert_eq!(remaining.sessions[0].id, "sibling");
        assert_eq!(
            remaining.workspaces.len(),
            1,
            "and so does the workspace every other chat lives in",
        );
    }

    /// History is kept: archiving hides a conversation, it does not delete it.
    #[test]
    fn an_archived_chat_keeps_its_row_and_stops_being_listed() {
        let fixture = chat_fixture();
        super::archive_chat(&fixture.core, "chat").unwrap();
        let (archived, stored): (Option<String>, i64) = fixture
            .core
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT archived_at,(SELECT COUNT(*) FROM sessions WHERE id='chat') FROM sessions WHERE id='chat'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert!(archived.is_some(), "marked archived");
        assert_eq!(stored, 1, "and still there");
        assert_eq!(session_count(&fixture.core), 1);
    }

    #[test]
    fn a_renamed_chat_keeps_its_name_and_an_empty_one_gives_naming_back() {
        let fixture = chat_fixture();
        let read = |core: &std::sync::Arc<crate::BridgeCore>| -> (Option<String>, Option<String>, String) {
            core.db.lock().unwrap().query_row(
                "SELECT title,title_source,label FROM sessions WHERE id='chat'", [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            ).unwrap()
        };
        fixture.core.db.lock().unwrap().execute("UPDATE sessions SET title='Auto name',title_source='generated' WHERE id='chat'", []).unwrap();
        super::rename_chat(&fixture.core, "chat", "  Release   checklist ").unwrap();
        let (title, source, label) = read(&fixture.core);
        assert_eq!(title.as_deref(), Some("Release checklist"));
        assert_eq!(source, None);
        assert_eq!(crate::session_titles::current_rank(title.as_deref(), &label, source.as_deref()), crate::session_titles::USER_RANK);
        assert!(crate::session_titles::plan(&fixture.core.db.lock().unwrap(), "chat").unwrap().is_none(), "the namer leaves it alone");

        super::rename_chat(&fixture.core, "chat", "   ").unwrap();
        let (title, source, label) = read(&fixture.core);
        assert_eq!((title.as_deref(), source.as_deref()), (None, None));
        assert_eq!(crate::session_titles::current_rank(title.as_deref(), &label, source.as_deref()), 0);

        assert!(super::rename_chat(&fixture.core, "chat", &"x".repeat(super::MAX_CHAT_TITLE_CHARS + 1)).is_err());
        assert!(super::rename_chat(&fixture.core, "missing", "Name").is_err());
    }

    #[test]
    fn archive_list_and_unarchive_restore_only_visibility() {
        let fixture = chat_fixture();
        super::archive_chat(&fixture.core, "chat").unwrap();
        let request = super::wire::ListArchivedChatsParams { query: "chat".into(), offset: 0, root_session_id: None };
        let archived = super::list_archived_chats(&fixture.core, &request).unwrap();
        assert_eq!(archived.chats.len(), 1);
        assert_eq!(archived.chats[0].id, "chat");
        assert!(!archived.has_more);
        super::unarchive_chat(&fixture.core, "chat").unwrap();
        super::unarchive_chat(&fixture.core, "chat").unwrap();
        assert_eq!(session_count(&fixture.core), 2);
        assert!(!fixture.chat_worktree.exists());
        let db = fixture.core.db.lock().unwrap();
        let (pid, turn, ended): (Option<i64>, Option<String>, Option<String>) = db.query_row(
            "SELECT adapter_pid,active_turn_id,ended_at FROM sessions WHERE id='chat'", [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).unwrap();
        assert_eq!((pid, turn), (None, None));
        assert!(ended.is_some());
        drop(db);
        assert!(super::list_archived_chats(&fixture.core, &request).unwrap().chats.is_empty());
        assert!(super::unarchive_chat(&fixture.core, "missing").is_err());
    }

    #[test]
    fn archived_roots_expose_and_search_their_descendants_without_restoring_them() {
        let fixture = chat_fixture();
        {
            let db = fixture.core.db.lock().unwrap();
            for (id, parent, title) in [("worker", "chat", "Worker trace"), ("aside", "chat", "Aside notes"), ("deep", "worker", "Nested investigation"), ("kept", "chat", "Separate archive")] {
                db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,parent_session_id,kind) VALUES(?1,'w','codex',?3,'idle','reported',?2,'chat')", params![id, parent, title]).unwrap();
            }
            crate::session_forest::SessionForest::new(&db).append("deep", crate::session_forest::EntryKind::AssistantMessage, serde_json::json!({"text":"The descendant history is preserved"})).unwrap();
        }
        super::archive_chat(&fixture.core, "kept").unwrap();
        super::archive_chat(&fixture.core, "chat").unwrap();
        assert_eq!(session_count(&fixture.core), 1, "every descendant is hidden from normal state");
        let roots = super::list_archived_chats(&fixture.core, &super::wire::ListArchivedChatsParams { query: "Nested investigation".into(), offset: 0, root_session_id: None }).unwrap();
        assert_eq!(roots.chats.iter().map(|chat| chat.id.as_str()).collect::<Vec<_>>(), ["chat"]);
        let family = super::list_archived_chats(&fixture.core, &super::wire::ListArchivedChatsParams { query: String::new(), offset: 0, root_session_id: Some("chat".into()) }).unwrap();
        let ids = family.chats.iter().map(|chat| chat.id.as_str()).collect::<std::collections::BTreeSet<_>>();
        assert_eq!(ids, ["worker", "aside", "deep", "kept"].into_iter().collect());
        let replay = crate::store::session_events_after(&fixture.core.db.lock().unwrap(), "deep", 0, 200).unwrap();
        assert_eq!(replay[0].text.as_deref(), Some("The descendant history is preserved"));
        assert!(!fixture.chat_worktree.exists());
        super::unarchive_chat(&fixture.core, "chat").unwrap();
        assert_eq!(session_count(&fixture.core), 5, "the independent child archive remains hidden");
        let roots = super::list_archived_chats(&fixture.core, &super::wire::ListArchivedChatsParams { query: String::new(), offset: 0, root_session_id: None }).unwrap();
        assert_eq!(roots.chats[0].id, "kept");
        assert!(!fixture.chat_worktree.exists());
    }

    #[test]
    fn account_keys_are_saved_for_key_agents_only_and_go_with_the_account() {
        let scratch = tempfile::tempdir().unwrap();
        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));
        let harness = |id: &str| {
            crate::agent_config::state(&core.db.lock().unwrap()).unwrap().harnesses.into_iter().find(|item| item.id == id).unwrap()
        };
        let mut cursor = harness("cursor");
        cursor.advanced = serde_json::json!({"accounts": [{"id": "api-work", "label": "Work"}, {"id": "api-team", "label": "Team"}]});
        super::save_harness_config(&core, cursor.clone()).unwrap();

        assert!(super::set_account_api_key(&core, "cursor", "api-gone", "key").unwrap_err().to_string().contains("no longer in Settings"));
        assert!(super::set_account_api_key(&core, "claude", "x", "key").unwrap_err().to_string().contains("their own folder"));
        assert!(super::set_account_api_key(&core, "no-such-agent", "x", "key").unwrap_err().to_string().contains("does not support"));
        super::set_account_api_key(&core, "cursor", "api-work", "key_work").unwrap();
        super::set_account_api_key(&core, "cursor", "api-team", "key_team").unwrap();
        let stored = serde_json::to_string(&harness("cursor").advanced).unwrap();
        assert!(!stored.contains("key_work"), "a key never enters the settings record: {stored}");

        // Removing an account deletes its key; the other stays.
        cursor.advanced = serde_json::json!({"accounts": [{"id": "api-team", "label": "Team"}]});
        super::save_harness_config(&core, cursor).unwrap();
        assert_eq!(crate::account_secrets::read("cursor", "api-work").unwrap(), None);
        assert!(crate::account_secrets::read("cursor", "api-team").unwrap().is_some());
        // Resetting the harness deletes them all.
        super::reset_harness_config(&core, "cursor").unwrap();
        assert_eq!(crate::account_secrets::read("cursor", "api-team").unwrap(), None);
    }

    #[test]
    fn shared_capabilities_name_the_sign_in_each_claude_login_holds() {
        let scratch = tempfile::tempdir().unwrap();
        let homes = tempfile::tempdir().unwrap();
        let home = homes.path().to_path_buf();
        let mut host = crate::provider_accounts::HostHomes { home: home.clone(), claude_config_dir: None, codex_home: None, xdg_data_home: None };
        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));
        let mut claude = crate::agent_config::state(&core.db.lock().unwrap()).unwrap().harnesses.into_iter().find(|item| item.id == "claude").unwrap();
        claude.advanced = serde_json::json!({"accounts": [
            {"id": "personal", "label": "Personal", "homePath": "~/.claude_personal"},
            {"id": "work", "label": "Work", "homePath": "~/.claude_work"},
            {"id": "same", "label": "Same folder", "homePath": "~/.claude"},
        ]});
        super::save_harness_config(&core, claude).unwrap();
        let login = |email: &str| format!(r#"{{"oauthAccount": {{"emailAddress": "{email}", "accountUuid": "secret-id"}}}}"#);
        std::fs::create_dir_all(home.join(".claude_personal/skills/mine")).unwrap();
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::write(home.join(".claude.json"), login("own@example.com")).unwrap();
        std::fs::write(home.join(".claude_personal/.claude.json"), login("own@example.com")).unwrap();
        // An account on the own login's folder reads the file inside it.
        std::fs::write(home.join(".claude/.claude.json"), login("inside@example.com")).unwrap();

        let view = super::shared_capabilities_with(&core, "claude", &host).unwrap();
        assert_eq!(view.signed_in_as.as_deref(), Some("own@example.com"));
        let by_id = |view: &super::wire::SharedCapabilities, id: &str| view.accounts.iter().find(|account| account.id == id).unwrap().signed_in_as.clone();
        assert_eq!(by_id(&view, "personal").as_deref(), Some("own@example.com"));
        assert_eq!(by_id(&view, "work"), None, "never signed in");
        assert_eq!(by_id(&view, "same").as_deref(), Some("inside@example.com"));
        let wire = serde_json::to_value(&view).unwrap();
        assert_eq!(wire["signedInAs"], "own@example.com");
        assert!(wire["accounts"][1].get("signedInAs").is_none(), "absent, not null");
        assert!(!wire.to_string().contains("secret-id"), "only the email leaves the file");

        // The adopt result carries the same fields.
        let view = super::adopt_shared_capability_with(&core, "claude", "personal", super::wire::SharedCapabilityKind::Skill, "mine", &host).unwrap();
        assert_eq!(view.signed_in_as.as_deref(), Some("own@example.com"));
        assert_eq!(by_id(&view, "personal").as_deref(), Some("own@example.com"));

        // With CLAUDE_CONFIG_DIR set, the own login's record is inside it.
        host.claude_config_dir = Some(home.join(".claude"));
        let view = super::shared_capabilities_with(&core, "claude", &host).unwrap();
        assert_eq!(view.signed_in_as.as_deref(), Some("inside@example.com"));
    }

    #[test]
    fn shared_capabilities_read_and_adopt_across_two_claude_accounts() {
        let scratch = tempfile::tempdir().unwrap();
        let homes = tempfile::tempdir().unwrap();
        let home = homes.path().to_path_buf();
        let host = crate::provider_accounts::HostHomes { home: home.clone(), claude_config_dir: None, codex_home: None, xdg_data_home: None };
        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));
        let mut claude = crate::agent_config::state(&core.db.lock().unwrap()).unwrap().harnesses.into_iter().find(|item| item.id == "claude").unwrap();
        claude.advanced = serde_json::json!({"accounts": [
            {"id": "personal", "label": "Personal", "homePath": "~/.claude_personal"},
            {"id": "work", "label": "Work", "homePath": "~/.claude_work"},
        ]});
        super::save_harness_config(&core, claude).unwrap();
        std::fs::create_dir_all(home.join(".claude/skills/adhd")).unwrap();
        std::fs::create_dir_all(home.join(".claude_personal/skills/mine")).unwrap();
        std::fs::create_dir_all(home.join(".claude_personal/skills/synced/x")).unwrap();
        std::fs::write(home.join(".claude.json"), r#"{"mcpServers": {"railway": {"url": "https://r"}}}"#).unwrap();

        let view = super::shared_capabilities_with(&core, "claude", &host).unwrap();
        assert_eq!(view.shared_home, home.join(".claude").to_string_lossy());
        let shared: Vec<_> = view.shared.iter().map(|item| (item.kind, item.name.as_str())).collect();
        assert_eq!(shared, [(super::wire::SharedCapabilityKind::Skill, "adhd"), (super::wire::SharedCapabilityKind::McpServer, "railway")]);
        let personal = &view.accounts[0];
        assert_eq!((personal.id.as_str(), personal.layout), ("personal", super::wire::SharedCapabilityLayout::Linked));
        assert_eq!(personal.only_here, [super::wire::AccountOnlyCapability {
            kind: super::wire::SharedCapabilityKind::Skill,
            name: "mine".into(),
            status: super::wire::AccountCapabilityStatus::Adoptable,
        }]);
        assert!(personal.kept.contains(&"claude.ai synced skills".to_owned()));
        assert!(!home.join(".claude_work").exists(), "the read writes nothing");

        let view = super::adopt_shared_capability_with(&core, "claude", "personal", super::wire::SharedCapabilityKind::Skill, "mine", &host).unwrap();
        assert!(view.accounts.iter().all(|account| account.only_here.is_empty()), "{view:?}");
        assert!(home.join(".claude/skills/mine").is_dir());
        // Every account has the adopted skill and the shared server at once.
        for account in [".claude_personal", ".claude_work"] {
            assert!(home.join(account).join("skills/mine").is_dir(), "{account}");
            assert!(home.join(account).join("skills/adhd").is_dir(), "{account}");
            assert!(std::fs::read_to_string(home.join(account).join(".claude.json")).unwrap().contains("https://r"));
        }
        let refused = super::adopt_shared_capability_with(&core, "claude", "personal", super::wire::SharedCapabilityKind::Skill, "synced", &host);
        assert!(refused.unwrap_err().to_string().contains("not only on this account"));
        let gone = super::adopt_shared_capability_with(&core, "claude", "gone", super::wire::SharedCapabilityKind::Skill, "x", &host);
        assert!(gone.unwrap_err().to_string().contains("no longer in Settings"));
        assert!(super::shared_capabilities_with(&core, "cursor", &host).unwrap_err().to_string().contains("do not keep"));
        assert!(super::shared_capabilities_with(&core, "opencode", &host).is_err());
    }

    /// Putting a conversation away should not require first resolving its
    /// uncommitted work, so the checkout is kept and the reason is reported.
    #[test]
    fn archiving_keeps_a_dirty_checkout_and_says_so_instead_of_refusing() {
        let fixture = chat_fixture();
        std::fs::write(fixture.chat_worktree.join("scratch.txt"), "unsaved\n").unwrap();

        let result = super::archive_chat(&fixture.core, "chat").unwrap();
        assert!(result.archived, "the archive still happens");
        assert_eq!(result.bytes_freed, 0);
        assert!(
            result.worktree_detail.unwrap().contains("uncommitted"),
            "and the reason reaches the caller",
        );
        assert!(fixture.chat_worktree.is_dir());
    }

    struct ArchiveRuntime {
        stopped: std::sync::Arc<std::sync::atomic::AtomicBool>,
    }

    impl crate::adapters::AdapterRuntime for ArchiveRuntime {
        fn process_id(&self) -> u32 { 4242 }
        fn provider_session_id(&self) -> &str { "archive-test" }
        fn current_turn(&self) -> std::sync::Arc<std::sync::Mutex<Option<String>>> {
            std::sync::Arc::new(std::sync::Mutex::new(None))
        }
        fn send_turn(&self, _: &str) -> Result<(), crate::BridgeError> {
            panic!("archiving must not start a shutdown checkpoint turn")
        }
        fn interrupt(&self) -> Result<(), crate::BridgeError> { Ok(()) }
        fn respond(&self, _: serde_json::Value, _: &str) -> Result<(), crate::BridgeError> { Ok(()) }
        fn stop(&mut self, _: crate::adapters::ShutdownReason) {
            self.stopped.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }

    fn attach_archive_runtime(core: &crate::runtime::BridgeCore, id: &str) -> std::sync::Arc<std::sync::atomic::AtomicBool> {
        let stopped = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        core.adapters.lock().unwrap().insert(id.into(), Box::new(ArchiveRuntime { stopped: stopped.clone() }));
        stopped
    }

    #[test]
    fn archiving_stops_live_statuses_and_clears_process_and_turn_claims() {
        for status in ["ready", "working", "waiting", "starting", "resuming", "checkpointing", "warm", "restored"] {
            let fixture = chat_fixture();
            fixture.core.db.lock().unwrap().execute(
                "UPDATE sessions SET status=?1,active_turn_id=CASE WHEN ?1='ready' THEN NULL ELSE 'turn' END,adapter_pid=4242,
                 adapter_process_identity='claude:4242' WHERE id='chat'", [status],
            ).unwrap();
            let stopped = attach_archive_runtime(&fixture.core, "chat");
            let gate = std::sync::Arc::new(std::sync::Mutex::new(true));
            fixture.core.reader_launches.lock().unwrap().insert("chat".into(), gate.clone());
            // Meaningful history would trigger the optional stop_session checkpoint.
            crate::session_forest::SessionForest::new(&fixture.core.db.lock().unwrap()).append(
                "chat", crate::session_forest::EntryKind::UserMessage, serde_json::json!({"text":"Keep this history"}),
            ).unwrap();

            let result = super::archive_chat(&fixture.core, "chat").unwrap();
            assert!(result.archived, "{status}");
            assert!(stopped.load(std::sync::atomic::Ordering::SeqCst), "{status}");
            assert!(!*gate.lock().unwrap());
            assert!(!fixture.core.adapters.lock().unwrap().contains_key("chat"));
            assert!(!fixture.chat_worktree.exists(), "stopped before reclaim: {status}");
            let db = fixture.core.db.lock().unwrap();
            let claims: (String, Option<String>, Option<i64>, Option<String>) = db.query_row(
                "SELECT status,active_turn_id,adapter_pid,adapter_process_identity FROM sessions WHERE id='chat'", [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            ).unwrap();
            assert_eq!(claims, ("stopped".into(), None, None, None));
            assert!(crate::store::session_events_after(&db, "chat", 0, 200).unwrap().iter().any(|event| event.text.as_deref() == Some("Keep this history")));
        }
    }

    #[test]
    fn archiving_clears_stale_adapter_claims_and_also_handles_idle_chats() {
        for status in ["idle", "ready"] {
            let fixture = chat_fixture();
            fixture.core.db.lock().unwrap().execute(
                "UPDATE sessions SET status=?1,adapter_pid=4242,adapter_process_identity='stale' WHERE id='chat'", [status],
            ).unwrap();
            assert!(super::archive_chat(&fixture.core, "chat").unwrap().archived);
            assert!(!fixture.chat_worktree.exists());
        }
    }

    #[test]
    fn archiving_stops_descendants_abandons_inputs_and_keeps_siblings_running() {
        let fixture = chat_fixture();
        {
            let db = fixture.core.db.lock().unwrap();
            db.execute("UPDATE sessions SET status='working',active_turn_id='turn'", []).unwrap();
            db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,parent_session_id,kind) VALUES('worker','w','codex','Worker','working','reported','chat','worker')", []).unwrap();
            db.execute("INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,updated_at) VALUES('worker','chat','working','research','key','now')", []).unwrap();
            db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,parent_session_id,kind) VALUES('aside','w','codex','Aside','ready','reported','worker','aside')", []).unwrap();
            for id in ["chat", "worker", "aside"] {
                db.execute("INSERT INTO worker_queue(id,parent_session_id,workspace_id,turn_id,request,actual_model,queue_status,created_at,updated_at) VALUES(?1,?1,'w','turn','{}','codex','queued','now','now')", [id]).unwrap();
            }
            for id in ["chat", "worker", "aside", "sibling"] {
                db.execute("INSERT INTO queued_session_input(id,session_id,provider_text,display_text,state,created_at) VALUES(?1,?1,'Next','Next','queued','now')", [id]).unwrap();
            }
        }
        let stopped = ["chat", "worker", "aside", "sibling"].map(|id| attach_archive_runtime(&fixture.core, id));
        super::archive_chat(&fixture.core, "chat").unwrap();
        for flag in &stopped[..3] { assert!(flag.load(std::sync::atomic::Ordering::SeqCst)); }
        assert!(!stopped[3].load(std::sync::atomic::Ordering::SeqCst));
        let db = fixture.core.db.lock().unwrap();
        let queued: i64 = db.query_row("SELECT COUNT(*) FROM queued_session_input WHERE state='queued' AND session_id<>'sibling'", [], |r| r.get(0)).unwrap();
        assert_eq!(queued, 0);
        let cancelled: i64 = db.query_row("SELECT COUNT(*) FROM worker_queue WHERE queue_status='cancelled'", [], |r| r.get(0)).unwrap();
        assert_eq!(cancelled, 3);
        let lifecycle: String = db.query_row("SELECT lifecycle_state FROM worker_runtime WHERE session_id='worker'", [], |r| r.get(0)).unwrap();
        assert_eq!(lifecycle, "cancelled");
        drop(db);
        let remaining = crate::store::state(&fixture.core.db.lock().unwrap()).unwrap();
        assert_eq!(remaining.sessions.len(), 1);
        assert_eq!(remaining.sessions[0].id, "sibling");
        assert!(matches!(remaining.sessions[0].status, crate::model::SessionStatus::Working));
        assert!(fixture.core.adapters.lock().unwrap().contains_key("sibling"));
        // Cancellation reports arrive through the durable outbox, after archive
        // returns. They must not recreate input or replay when history returns.
        crate::live_turn::prepare_pending_worker_results(&fixture.core);
        assert_eq!(crate::session_input::pending_count(&fixture.core.db.lock().unwrap(), "chat").unwrap(), 0);
        super::unarchive_chat(&fixture.core, "chat").unwrap();
        crate::live_turn::prepare_pending_worker_results(&fixture.core);
        assert_eq!(crate::session_input::pending_count(&fixture.core.db.lock().unwrap(), "chat").unwrap(), 0);
    }

    #[test]
    fn immediate_restore_does_not_replay_pending_archive_cancellation() {
        let fixture = chat_fixture();
        {
            let db = fixture.core.db.lock().unwrap();
            db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,parent_session_id,kind) VALUES('worker','w','codex','Worker','working','reported','chat','worker')", []).unwrap();
            db.execute("INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,updated_at) VALUES('worker','chat','working','research','key','now')", []).unwrap();
        }
        let stopped = attach_archive_runtime(&fixture.core, "worker");
        super::archive_chat(&fixture.core, "chat").unwrap();
        assert!(stopped.load(std::sync::atomic::Ordering::SeqCst));
        let results: i64 = fixture.core.db.lock().unwrap().query_row("SELECT COUNT(*) FROM session_entries WHERE session_id='chat' AND kind='worker.result'", [], |row| row.get(0)).unwrap();
        assert_eq!(results, 1, "canonical cancellation evidence is preserved");
        super::unarchive_chat(&fixture.core, "chat").unwrap();
        crate::live_turn::prepare_pending_worker_results(&fixture.core);
        assert_eq!(crate::session_input::pending_count(&fixture.core.db.lock().unwrap(), "chat").unwrap(), 0);
    }

    #[test]
    fn archiving_lifecycle_conflicts_leave_the_entire_family_visible_and_alive() {
        let fixture = chat_fixture();
        fixture.core.db.lock().unwrap().execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,parent_session_id,kind) VALUES('worker','w','codex','Worker','working','reported','chat','aside')", []).unwrap();
        let stopped = attach_archive_runtime(&fixture.core, "chat");
        let _held = fixture.core.claim_session_lifecycle("worker", "session start").unwrap();
        assert!(super::archive_chat(&fixture.core, "chat").unwrap_err().to_string().contains("already in progress"));
        assert!(!stopped.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(session_count(&fixture.core), 3);
        assert!(fixture.chat_worktree.exists());
        // The claims acquired before the conflict have been released too.
        assert!(fixture.core.claim_session_lifecycle("chat", "test").is_ok());
    }

    #[test]
    fn archived_roots_and_descendants_cannot_restart_until_restored() {
        let fixture = chat_fixture();
        fixture.core.db.lock().unwrap().execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,parent_session_id,kind) VALUES('aside','w','codex','Aside','idle','reported','chat','aside')", []).unwrap();
        super::archive_chat(&fixture.core, "chat").unwrap();
        for id in ["chat", "aside"] {
            let error = super::start_chat(&fixture.core, id.into()).unwrap_err();
            assert!(error.to_string().contains("Restore this archived chat"), "{error}");
            let error = super::submit_input(&fixture.core, id.into(), "Resume work".into()).unwrap_err();
            assert!(error.to_string().contains("Restore this archived chat"), "{error}");
            assert!(!crate::live_turn::drain_queued_input(&fixture.core, id));
        }
        assert!(fixture.core.adapters.lock().unwrap().is_empty());
        assert!(super::archive_chat(&fixture.core, "missing").is_err());
    }

    /// Replays a live or refused server-issued approval for every action kind
    /// through the real `github_act` gate. A refused case must return
    /// `executed:false` *without* consulting the surface — the test core's
    /// surface is `unavailable_for_tests`, so any subprocess attempt would
    /// surface as an `Unavailable` error instead of a clean decline. A live
    /// case must be let through the gate (it then fails on the missing
    /// workspace, proving the gate did not itself short-circuit it).
    #[test]
    fn github_act_policy_replay_covers_approve_and_deny_per_action_kind() {
        use crate::github_policy::{consume, issue, GithubApproval};
        use crate::github_surface::GithubRepository;
        let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../testing/fixtures/github-act-policy.json");
        let cases: Vec<PolicyReplayCase> =
            serde_json::from_slice(&std::fs::read(fixture).unwrap()).unwrap();
        assert_eq!(cases.len(), 24, "approve and deny for PR and issue action kinds");
        let scratch = tempfile::tempdir().unwrap();
        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));
        let workspace = "missing-workspace";
        let repository = GithubRepository { host: "github.com".into(), owner: "o".into(), name: "r".into() };
        for case in cases {
            let action: crate::github_surface::GithubAction = super::github_wire(case.action).unwrap();
            let approval_id = match case.approval.as_str() {
                "live" => issue(&core.github_approvals, workspace, repository.clone(), action).0,
                "missing" => "never-issued".to_owned(),
                "spent" => {
                    let (id, _) = issue(&core.github_approvals, workspace, repository.clone(), action);
                    consume(&core.github_approvals, &id, workspace).unwrap();
                    id
                }
                "expired" => {
                    core.github_approvals.lock().unwrap().insert(
                        "expired".into(),
                        GithubApproval {
                            workspace_id: workspace.into(),
                            repository: repository.clone(),
                            action,
                            expires_at: chrono::Utc::now().timestamp() - 1,
                        },
                    );
                    "expired".to_owned()
                }
                "otherWorkspace" => issue(&core.github_approvals, "other-workspace", repository.clone(), action).0,
                other => panic!("{}: unknown approval state {other}", case.id),
            };
            let result = super::github_act(&core, workspace, &approval_id);
            if case.expect_executed {
                assert!(
                    result.is_err(),
                    "{}: an approved action is let through the gate",
                    case.id
                );
            } else {
                let acted = result.unwrap_or_else(|error| panic!("{}: {error:?}", case.id));
                assert!(!acted.executed, "{}: a denied action does not execute", case.id);
                assert!(acted.message.starts_with("Declined:"), "{}: names the decline", case.id);
            }
        }
    }

    /// A core over a real Git repository whose `origin` is `fixture/project`,
    /// with the fake `gh` on PATH, registered as workspace `w`.
    fn github_fixture_core(scratch: &std::path::Path) -> (std::sync::Arc<crate::runtime::BridgeCore>, std::path::PathBuf, std::path::PathBuf) {
        let repo = scratch.join("repo");
        std::fs::create_dir(&repo).unwrap();
        for args in [vec!["init", "-q", "-b", "main"], vec!["remote", "add", "origin", "https://github.com/fixture/project.git"]] {
            assert!(crate::git::git_command(&repo).args(&args).status().unwrap().success());
        }
        let gh = scratch.join("gh-bin");
        std::fs::create_dir(&gh).unwrap();
        let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../testing/fixtures/github").canonicalize().unwrap();
        std::fs::write(gh.join("fixture-root"), fixtures.to_str().unwrap()).unwrap();
        std::fs::write(gh.join("auth-exit"), "0").unwrap();
        std::os::unix::fs::symlink(fixtures.join("fake-gh.sh"), gh.join("gh")).unwrap();
        let mut core = crate::runtime::BridgeCore::for_tests(&scratch.join("data"));
        core.github_surface = crate::github_surface::GithubSurface::discover_on_path(&gh);
        let core = std::sync::Arc::new(core);
        {
            let db = core.db.lock().unwrap();
            db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','P',?1,'now')", params![repo.to_string_lossy()]).unwrap();
            db.execute(
                "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','c','t','main',?1,'ready','now')",
                params![repo.to_string_lossy()],
            )
            .unwrap();
        }
        (core, repo, gh)
    }

    fn merges_logged(gh: &std::path::Path) -> usize {
        std::fs::read_to_string(gh.join("invocations.log"))
            .unwrap_or_default()
            .lines()
            .filter(|line| line.starts_with("pr merge"))
            .count()
    }

    fn merge_103() -> wire::GithubAction {
        wire::GithubAction::Merge { number: 103, strategy: wire::MergeStrategy::Squash, subject: None, body: None, delete_branch: None, admin: None }
    }

    #[test]
    fn github_act_runs_an_admin_merge_only_through_its_own_approval() {
        let scratch = tempfile::tempdir().unwrap();
        let (core, _repo, gh) = github_fixture_core(scratch.path());
        let unapproved = super::github_act(&core, "w", "not-an-approval").unwrap();
        assert!(!unapproved.executed);
        assert_eq!(merges_logged(&gh), 0, "no approval, no merge");

        let admin = wire::GithubAction::Merge { number: 103, strategy: wire::MergeStrategy::Squash, subject: None, body: None, delete_branch: None, admin: Some(true) };
        let prepared = super::github_prepare_act(&core, "w", admin).unwrap();
        assert_eq!(prepared.statement, "merge PR #103 (squash, bypassing rules) on fixture/project");
        assert_eq!(merges_logged(&gh), 0, "preparing writes nothing");

        let acted = super::github_act(&core, "w", &prepared.approval_id).unwrap();
        assert!(acted.executed, "{}", acted.message);
        let log = std::fs::read_to_string(gh.join("invocations.log")).unwrap();
        assert!(log.contains("pr merge 103 --repo fixture/project --squash --admin"), "{log}");
    }

    #[test]
    fn github_act_runs_a_prepared_merge_once() {
        let scratch = tempfile::tempdir().unwrap();
        let (core, _repo, gh) = github_fixture_core(scratch.path());
        let prepared = super::github_prepare_act(&core, "w", merge_103()).unwrap();
        assert_eq!(prepared.statement, "merge PR #103 (squash) on fixture/project");
        assert_eq!(merges_logged(&gh), 0, "preparing writes nothing");

        let acted = super::github_act(&core, "w", &prepared.approval_id).unwrap();
        assert!(acted.executed, "{}", acted.message);
        assert_eq!(merges_logged(&gh), 1);
        let log = std::fs::read_to_string(gh.join("invocations.log")).unwrap();
        assert!(log.contains("pr merge 103 --repo fixture/project --squash"), "{log}");

        let replayed = super::github_act(&core, "w", &prepared.approval_id).unwrap();
        assert!(!replayed.executed);
        assert!(replayed.message.starts_with("Declined:"), "{}", replayed.message);
        assert_eq!(merges_logged(&gh), 1, "a spent approval spawns nothing");
    }

    #[test]
    fn github_act_refuses_when_the_repository_changed_after_prepare() {
        let scratch = tempfile::tempdir().unwrap();
        let (core, repo, gh) = github_fixture_core(scratch.path());
        let prepared = super::github_prepare_act(&core, "w", merge_103()).unwrap();
        assert!(crate::git::git_command(&repo)
            .args(["remote", "set-url", "origin", "https://github.com/fixture/other.git"])
            .status()
            .unwrap()
            .success());
        let error = super::github_act(&core, "w", &prepared.approval_id).unwrap_err();
        assert!(error.to_string().contains("fixture/other"), "{error}");
        assert_eq!(merges_logged(&gh), 0, "the approved repository is the only one written to");
    }

    #[test]
    fn github_review_queues_a_review_job_for_local_harnesses() {
        let scratch = tempfile::tempdir().unwrap();
        let repo = scratch.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        for args in [vec!["init", "-q", "-b", "main"], vec!["remote", "add", "origin", "https://github.com/fixture/project.git"]] {
            assert!(crate::git::git_command(&repo).args(&args).status().unwrap().success());
        }
        let gh = scratch.path().join("gh-bin");
        std::fs::create_dir(&gh).unwrap();
        let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../testing/fixtures/github").canonicalize().unwrap();
        std::fs::write(gh.join("fixture-root"), fixtures.to_str().unwrap()).unwrap();
        std::fs::write(gh.join("auth-exit"), "0").unwrap();
        std::fs::write(gh.join("default-repository"), "fixture/project").unwrap();
        std::os::unix::fs::symlink(fixtures.join("fake-gh.sh"), gh.join("gh")).unwrap();
        let mut core = crate::runtime::BridgeCore::for_tests(&scratch.path().join("data"));
        core.github_surface = crate::github_surface::GithubSurface::discover_on_path(&gh);
        let core = std::sync::Arc::new(core);
        {
            let db = core.db.lock().unwrap();
            db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','P',?1,'now')", params![repo.to_string_lossy()]).unwrap();
            db.execute(
                "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','c','t','main',?1,'ready','now')",
                params![repo.to_string_lossy()],
            )
            .unwrap();
        }
        let sessions_before: i64 = core.db.lock().unwrap().query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0)).unwrap();
        let result = super::github_review(&core, "w", 103, "claude-code", Some("ignored-session".into())).unwrap();
        assert_eq!(result.status, "queued");
        assert_eq!(result.session_id, None);
        assert!(result.message.contains("queued with claude") && result.message.contains("Reviews section"), "{}", result.message);
        let jobs = crate::reviews::list(&core, &wire::ListReviewsParams { workspace_id: "w".into(), number: Some(103) }).unwrap().jobs;
        assert_eq!(jobs.len(), 1);
        assert_eq!(result.job_id.as_deref(), Some(jobs[0].id.as_str()), "the job, for clients that follow it");
        assert_eq!((jobs[0].head_sha.as_str(), jobs[0].harnesses.as_slice()), ("current-head-sha", ["claude".to_owned()].as_slice()));
        let sessions_after: i64 = core.db.lock().unwrap().query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0)).unwrap();
        assert_eq!(sessions_after, sessions_before, "no orchestrator or worker session");
        // Again, once it has drafted: the same job, and it says so.
        core.db.lock().unwrap().execute("UPDATE review_jobs SET status='drafted' WHERE id=?1", params![jobs[0].id]).unwrap();
        let again = super::github_review(&core, "w", 103, "claude", None).unwrap();
        assert_eq!(crate::reviews::list(&core, &wire::ListReviewsParams { workspace_id: "w".into(), number: Some(103) }).unwrap().jobs.len(), 1);
        assert_eq!((again.status.as_str(), again.job_id.as_deref()), ("drafted", Some(jobs[0].id.as_str())));
        assert!(again.message.contains("already drafted"), "{}", again.message);
    }

    #[test]
    fn cursor_bugbot_is_not_rejected_as_an_unsupported_harness() {
        let scratch = tempfile::tempdir().unwrap();
        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));
        let error = super::github_review(&core, "missing-workspace", 12, "bugbot", None)
            .unwrap_err()
            .to_string();
        assert!(
            !error.contains("unsupported harness"),
            "bugbot must not be treated as a local worker harness, got: {error}"
        );
    }

    #[test]
    fn shells_key_by_workspace_and_terminal() {
        let scratch = tempfile::tempdir().unwrap();
        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));
        {
            let db = core.db.lock().unwrap();
            db.execute(
                "INSERT INTO projects(id,name,path,created_at) VALUES('p','P','/tmp','now')",
                [],
            )
            .unwrap();
            db.execute(
                "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','Oslo','Task','main',?1,'ready','now')",
                rusqlite::params![scratch.path().to_string_lossy()],
            )
            .unwrap();
        }

        super::open_terminal(&core, "w", "t1").unwrap();
        super::open_terminal(&core, "w", "t2").unwrap();
        assert_eq!(super::list_terminals(&core, "w"), vec!["t1", "t2"]);

        super::write_terminal(&core, "w", "t1", "true\n").unwrap();
        let missing = super::write_terminal(&core, "w", "t3", "x");
        assert!(missing.is_err(), "a write addresses one existing shell");

        super::close_terminal(&core, "w", "t1").unwrap();
        assert_eq!(super::list_terminals(&core, "w"), vec!["t2"]);
        super::close_terminal(&core, "w", "t1").unwrap();

        super::close_terminal(&core, "w", "t2").unwrap();
        assert!(super::list_terminals(&core, "w").is_empty());
    }

    #[test]
    fn a_reopened_terminal_survives_the_old_readers_drain() {
        let scratch = tempfile::tempdir().unwrap();
        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));
        {
            let db = core.db.lock().unwrap();
            db.execute(
                "INSERT INTO projects(id,name,path,created_at) VALUES('p','P','/tmp','now')",
                [],
            )
            .unwrap();
            db.execute(
                "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','Oslo','Task','main',?1,'ready','now')",
                rusqlite::params![scratch.path().to_string_lossy()],
            )
            .unwrap();
        }

        super::open_terminal(&core, "w", "t1").unwrap();
        // Close and immediately reopen the same id: the dying shell's reader
        // thread drains on its own schedule, and its cleanup must recognise
        // that the key now belongs to a newer shell.
        super::close_terminal(&core, "w", "t1").unwrap();
        super::open_terminal(&core, "w", "t1").unwrap();

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while std::time::Instant::now() < deadline {
            assert_eq!(
                super::list_terminals(&core, "w"),
                vec!["t1"],
                "the reopened shell must survive the old reader's drain"
            );
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        super::write_terminal(&core, "w", "t1", "true\n").unwrap();
        super::close_terminal(&core, "w", "t1").unwrap();
    }

    #[test]
    fn learning_runs_never_hold_the_global_sqlite_lock() {
        // run_learning opens its own connection via run_local_database; a
        // locked-connection call would serialize the whole app behind model
        // evaluation.
        let source = include_str!("api.rs");
        assert!(
            source.contains(
                "learning_job::run_local_database(&core.database_path, trigger_kind, workspace_id)",
            )
        );
        let locked_learning_call = [
            "learning_job::run_learning(",
            "&core.db.lock().unwrap()",
            ", trigger_kind)",
        ]
        .concat();
        assert!(!source.contains(&locked_learning_call));
    }

    #[test]
    fn memory_saves_and_forgets_publish_the_scope_hint() {
        let scratch = tempfile::tempdir().unwrap();
        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));
        let mut events = core.events.subscribe();
        let record = super::save_memory_record(&core, "Prefers tabs over spaces", None, None)
            .expect("an explicit save is accepted");
        assert!(matches!(
            events.try_recv().unwrap(),
            crate::events::CoreEvent::MemoryChanged { ref scope_key } if scope_key == "account:local"
        ));
        assert!(matches!(events.try_recv().unwrap(), crate::events::CoreEvent::AppsChanged), "the Memory badge may have moved");
        super::delete_memory_record(&core, &record.id).expect("forget tombstones");
        assert!(matches!(
            events.try_recv().unwrap(),
            crate::events::CoreEvent::MemoryChanged { ref scope_key } if scope_key == "account:local"
        ));
        assert!(matches!(events.try_recv().unwrap(), crate::events::CoreEvent::AppsChanged), "the Memory badge may have moved");
        // A refused save changes nothing, so it owes no hint.
        assert!(super::save_memory_record(&core, "   ", None, None).is_err());
        assert!(events.try_recv().is_err());
    }

    #[test]
    fn lifecycle_transitions_publish_the_scope_hint() {
        let scratch = tempfile::tempdir().unwrap();
        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));
        let mut events = core.events.subscribe();
        let saved = super::save_memory_record(&core, "Prefers tabs", None, None).unwrap();
        events.try_recv().unwrap();
        events.try_recv().unwrap();
        super::supersede_memory_record(&core, &saved.id, "Prefers spaces", None).unwrap();
        assert!(matches!(
            events.try_recv().unwrap(),
            crate::events::CoreEvent::MemoryChanged { ref scope_key } if scope_key == "account:local"
        ));
        assert!(matches!(events.try_recv().unwrap(), crate::events::CoreEvent::AppsChanged), "the Memory badge may have moved");
        {
            let db = core.db.lock().unwrap();
            db.execute(
                "INSERT INTO memory_records(id, scope_key, kind, body, provenance, status,
                     valid_from, valid_to, created_at, updated_at)
                 VALUES('p1','account:local','fact','One','model_proposal','proposed','now','now','now','now'),
                        ('p2','account:local','fact','Two','model_proposal','proposed','now','now','now','now')",
                [],
            )
            .unwrap();
        }
        super::approve_memory_record(&core, "p1").unwrap();
        assert!(matches!(
            events.try_recv().unwrap(),
            crate::events::CoreEvent::MemoryChanged { .. }
        ));
        assert!(matches!(events.try_recv().unwrap(), crate::events::CoreEvent::AppsChanged));
        super::reject_memory_record(&core, "p2").unwrap();
        assert!(matches!(
            events.try_recv().unwrap(),
            crate::events::CoreEvent::MemoryChanged { .. }
        ));
    }

    #[test]
    fn memory_capabilities_answer_without_a_harness_comparison() {
        let scratch = tempfile::tempdir().unwrap();
        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));
        let capabilities = super::get_memory_capabilities(&core).unwrap();
        assert!(capabilities.ledger.exists);
        assert_eq!(capabilities.ledger.scope_key, "account:local");
        assert_eq!(capabilities.ledger.kinds.len(), 4);
        // The test core registers no adapters, so no provider contributes.
        assert!(capabilities.provider_native.is_empty());
    }

    #[test]
    fn checkout_updates_state_invalidates_branch_facts_and_blocks_warm_sessions() {
        let scratch = tempfile::tempdir().unwrap();
        let repo = scratch.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let git = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .args(args)
                .current_dir(&repo)
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?} failed");
        };
        git(&["init", "-q"]);
        git(&["config", "user.email", "bridge@example.com"]);
        git(&["config", "user.name", "Bridge"]);
        std::fs::write(repo.join("tracked.txt"), "initial\n").unwrap();
        git(&["add", "tracked.txt"]);
        git(&["commit", "-qm", "initial"]);
        git(&["branch", "feature"]);
        git(&["branch", "blocked"]);

        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));
        {
            let db = core.db.lock().unwrap();
            db.execute(
                "INSERT INTO projects(id,name,path,created_at) VALUES('p','Repo',?1,'now')",
                [repo.to_string_lossy().as_ref()],
            )
            .unwrap();
            db.execute(
                "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at)
                 VALUES('w','p','Oslo','Repo','main',?1,'ready','now')",
                [repo.to_string_lossy().as_ref()],
            )
            .unwrap();
            db.execute(
                "INSERT INTO work_fact_cache(kind,cache_key,status,payload,observed_at)
                 VALUES(?1,'w','ok','{}','now')",
                [crate::work::FACT_CACHE_BASE_DIVERGENCE],
            )
            .unwrap();
        }

        let mut events = core.events.subscribe();
        let state = super::checkout_workspace_branch(&core, "w", "feature").unwrap();
        assert_eq!(
            state.workspaces.iter().find(|workspace| workspace.id == "w").unwrap().branch,
            Some("feature".into())
        );
        assert!(matches!(
            events.try_recv().unwrap(),
            crate::events::CoreEvent::StateChanged
        ));
        assert_eq!(
            core.db
                .lock()
                .unwrap()
                .query_row(
                    "SELECT COUNT(*) FROM work_fact_cache WHERE kind=?1 AND cache_key='w'",
                    [crate::work::FACT_CACHE_BASE_DIVERGENCE],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            0
        );

        core.db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source)
                 VALUES('warm','w','codex','Warm worker','warm','reported')",
                [],
            )
            .unwrap();
        let error = super::checkout_workspace_branch(&core, "w", "blocked").unwrap_err();
        assert!(error.to_string().contains("session is active"), "{error}");

        core.db
            .lock()
            .unwrap()
            .execute("UPDATE sessions SET status='idle', ended_at=NULL WHERE id='warm'", [])
            .unwrap();
        let state = super::checkout_workspace_branch(&core, "w", "blocked").unwrap();
        assert_eq!(
            state.workspaces.iter().find(|workspace| workspace.id == "w").unwrap().branch,
            Some("blocked".into())
        );

        core.db.lock().unwrap().execute_batch(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source)
             VALUES('talk','w','codex','Chat with history','idle','reported');
             INSERT INTO session_entries(id,session_id,sequence,kind,payload,created_at)
             VALUES('e1','talk',1,'user.message','{\"text\":\"hello\"}','now');",
        ).unwrap();
        let error = super::checkout_workspace_branch(&core, "w", "feature").unwrap_err();
        assert!(error.to_string().contains("session is active"), "{error}");
    }

    #[test]
    fn adopt_without_a_binding_is_a_domain_error() {
        let scratch = tempfile::tempdir().unwrap();
        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));
        let error = super::adopt_worker_worktree(&core, "missing-worker").unwrap_err();
        assert!(
            error.to_string().contains("no repository binding"),
            "{error}"
        );
        match error {
            crate::BridgeError::Invalid(_) => {}
            other => panic!("expected Invalid, got {other:?}"),
        }
    }

    /// A repository chat with `entries` single-entry turns, its workspace on
    /// a real Git checkout under `scratch`.
    #[cfg(unix)]
    fn repository_chat(scratch: &std::path::Path, entries: usize) -> (std::sync::Arc<crate::runtime::BridgeCore>, std::path::PathBuf) {
        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch));
        let repo = scratch.join("repo");
        std::fs::create_dir(&repo).unwrap();
        for args in [
            &["init", "-q", "-b", "main"][..],
            &["config", "user.email", "bridge-test@example.invalid"],
            &["config", "user.name", "Bridge Test"],
            &["config", "commit.gpgsign", "false"],
            &["commit", "-q", "--allow-empty", "-m", "base"],
        ] {
            let output = std::process::Command::new("git").args(args).current_dir(&repo).output().unwrap();
            assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
        }
        let db = core.db.lock().unwrap();
        db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo',?1,'now')", rusqlite::params![repo.to_string_lossy()]).unwrap();
        db.execute(
            "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','Oslo','Task','main',?1,'ready','now')",
            rusqlite::params![repo.to_string_lossy()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,depth) VALUES('s','w','codex','Chat','ready','reported',0)",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,depth) VALUES('other','w','codex','Other','ready','reported',0)",
            [],
        )
        .unwrap();
        let mut parent: Option<String> = None;
        for index in 0..entries {
            let kind = if index % 2 == 0 { "user.message" } else { "assistant.message" };
            let entry = crate::store::append_session_entry(&db, "s", parent.as_deref(), kind, &serde_json::json!({"text": format!("message {index}")}), None, "eligible", Some(1)).unwrap();
            parent = Some(entry.id);
        }
        crate::store::append_session_entry(&db, "other", None, "user.message", &serde_json::json!({"text": "elsewhere"}), None, "eligible", Some(1)).unwrap();
        drop(db);
        (core, repo)
    }

    #[test]
    #[cfg(unix)]
    fn chat_history_answers_while_git_on_the_chats_repository_is_stuck() {
        let scratch = tempfile::tempdir().unwrap();
        let (core, repo) = repository_chat(scratch.path(), 12);
        let wrapper_dir = tempfile::tempdir().unwrap();
        let (script, entered, release) = crate::git::test_overrides::write_gated_git_wrapper(wrapper_dir.path(), "history", "status");
        let _override = crate::git::test_overrides::install(&repo, Some(script), None);

        // The full snapshot reads Git, and Git is now stuck on `status`.
        let forest_core = core.clone();
        let forest = std::thread::spawn(move || super::get_session_forest(&forest_core, "s", Some(4)));
        crate::git::test_overrides::wait_for_marker(&entered, std::time::Duration::from_secs(20));

        // The history page does not wait for it.
        let started = std::time::Instant::now();
        let page = super::get_session_history(&core, "s", None, None, None).unwrap();
        assert!(started.elapsed() < std::time::Duration::from_secs(2), "history waited {:?}", started.elapsed());
        assert_eq!(page.entries.len(), 12);
        assert_eq!(page.entries.last().unwrap().payload["text"], "message 11");
        assert_eq!(page.head.as_ref().and_then(|head| head.active_entry_id.clone()), Some(page.entries.last().unwrap().id.clone()));
        assert!(page.older_cursor.is_none(), "the whole chat fits one page");
        assert!(!forest.is_finished(), "the snapshot is still waiting on Git");

        release.release();
        let snapshot = forest.join().unwrap().unwrap();
        assert_ne!(snapshot.repository_divergence.status, "", "the snapshot still verifies the repository");
    }

    #[test]
    #[cfg(unix)]
    fn chat_history_pages_back_by_cursor_and_refuses_cursors_it_did_not_issue() {
        let scratch = tempfile::tempdir().unwrap();
        let (core, _repo) = repository_chat(scratch.path(), 7);
        let newest = super::get_session_history(&core, "s", None, Some(3), None).unwrap();
        // user.message opens each turn: the newest three are message 4 (user),
        // 5 and 6.
        let texts = |page: &crate::model::SessionHistoryPage| page.entries.iter().map(|entry| entry.payload["text"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
        assert_eq!(texts(&newest), ["message 4", "message 5", "message 6"]);
        let cursor = newest.older_cursor.clone().expect("more history above");
        assert!(cursor.starts_with("h1."), "{cursor}");
        let older = super::get_session_history(&core, "s", Some(&cursor), Some(3), None).unwrap();
        assert_eq!(texts(&older), ["message 2", "message 3"], "the partial turn above waits for the next page");
        assert_eq!(older.revision, newest.revision, "reading never moves the revision");
        let oldest = super::get_session_history(&core, "s", older.older_cursor.as_deref(), Some(3), None).unwrap();
        assert_eq!(texts(&oldest), ["message 0", "message 1"]);
        assert!(oldest.older_cursor.is_none());

        for bad in ["", "h1.", "h1.!!!", "h2.ZS0x", "not-a-cursor"] {
            let error = super::get_session_history(&core, "s", Some(bad), None, None).unwrap_err();
            assert!(matches!(error, crate::BridgeError::Invalid(_)), "{bad}: {error:?}");
        }
        // A real cursor for another chat's entry is still not this chat's.
        let other = super::get_session_history(&core, "other", None, None, None).unwrap();
        let foreign = crate::sessions::encode_history_cursor(&other.entries[0].id);
        let error = super::get_session_history(&core, "s", Some(&foreign), None, None).unwrap_err();
        assert!(matches!(error, crate::BridgeError::Invalid(_)), "{error:?}");
        assert!(super::get_session_history(&core, "no-such-chat", None, None, None).is_err());
    }

    #[test]
    #[cfg(unix)]
    fn slow_git_during_adopt_and_discard_worktree_cleanup_keeps_unrelated_api_responsive() {
        let scratch = tempfile::tempdir().unwrap();
        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));
        let task = scratch.path().join("task");
        let workers = scratch.path().join("workers");
        std::fs::create_dir(&task).unwrap();
        let run_git = |cwd: &std::path::Path, args: &[&str]| {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(cwd)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        run_git(&task, &["init", "-q", "-b", "main"]);
        run_git(&task, &["config", "user.email", "bridge-test@example.invalid"]);
        run_git(&task, &["config", "user.name", "Bridge Test"]);
        run_git(&task, &["config", "commit.gpgsign", "false"]);
        std::fs::write(task.join("base.txt"), "base\n").unwrap();
        run_git(&task, &["add", "."]);
        run_git(&task, &["commit", "-q", "-m", "base"]);

        {
            let db = core.db.lock().unwrap();
            db.execute(
                "INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo',?1,'now')",
                rusqlite::params![task.to_string_lossy()],
            )
            .unwrap();
            db.execute(
                "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at)
                 VALUES('w','p','Oslo','Task','main',?1,'ready','now')",
                rusqlite::params![task.to_string_lossy()],
            )
            .unwrap();
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,depth)
                 VALUES('parent','w','codex','Parent','ready','reported',0)",
                [],
            )
            .unwrap();
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,depth)
                 VALUES('other','w','codex','Unrelated','ready','reported',0)",
                [],
            )
            .unwrap();
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,parent_session_id,depth)
                 VALUES('child-adopt','w','claude','Adopt','stopped','reported','parent',1)",
                [],
            )
            .unwrap();
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,parent_session_id,depth)
                 VALUES('child-discard','w','claude','Discard','stopped','reported','parent',1)",
                [],
            )
            .unwrap();
        }

        let adopt_wt = crate::git::create_child_worktree(
            &task,
            &workers,
            "child-adopt",
            "main-worker-child-adopt",
            &["src/**".to_owned()],
            &[],
        )
        .unwrap();
        std::fs::create_dir_all(adopt_wt.path.join("src")).unwrap();
        std::fs::write(adopt_wt.path.join("src/adopted.txt"), "adopted\n").unwrap();
        run_git(&adopt_wt.path, &["add", "."]);
        run_git(&adopt_wt.path, &["commit", "-q", "-m", "adopted change"]);

        let discard_wt = crate::git::create_child_worktree(
            &task,
            &workers,
            "child-discard",
            "main-worker-child-discard",
            &["docs/**".to_owned()],
            &[],
        )
        .unwrap();
        std::fs::create_dir_all(discard_wt.path.join("docs")).unwrap();
        std::fs::write(discard_wt.path.join("docs/discarded.txt"), "discarded\n").unwrap();
        run_git(&discard_wt.path, &["add", "."]);
        run_git(&discard_wt.path, &["commit", "-q", "-m", "discarded change"]);

        // As production does: read the repository before taking the database
        // lock, then write the binding under it.
        for (session, worktree) in [("child-adopt", &adopt_wt), ("child-discard", &discard_wt)] {
            let snapshot =
                crate::worker_adoption::capture_launch_snapshot(&worktree.path, &task, true);
            let db = core.db.lock().unwrap();
            crate::worker_adoption::record_binding_with_snapshot(
                &db,
                session,
                "parent",
                "w",
                &worktree.path.to_string_lossy(),
                &worktree.branch,
                &task.to_string_lossy(),
                true,
                &snapshot,
            )
            .unwrap();
        }

        // Gate `git worktree remove` during adopt_worker_worktree.
        let wrapper_dir = tempfile::tempdir().unwrap();
        let (script, entered, release) = crate::git::test_overrides::write_gated_git_wrapper(
            wrapper_dir.path(),
            "api-adopt",
            "worktree",
        );
        let _override = crate::git::test_overrides::install(scratch.path(), Some(script), None);

        let adopt_core = core.clone();
        let handle =
            std::thread::spawn(move || super::adopt_worker_worktree(&adopt_core, "child-adopt"));
        crate::git::test_overrides::wait_for_marker(&entered, std::time::Duration::from_secs(5));

        let started = std::time::Instant::now();
        let pending = super::pending_worker_adoptions(&core, "parent").unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].session_id, "child-discard");
        {
            let db = core.db.lock().unwrap();
            crate::store::event(&db, "session", "session.ping", "other", "during adopt").unwrap();
            db.execute("UPDATE sessions SET status='working' WHERE id='other'", [])
                .unwrap();
        }
        assert!(
            started.elapsed() < std::time::Duration::from_millis(500),
            "unrelated reads/writes/session control stalled during adopt worktree removal: {:?}",
            started.elapsed()
        );

        release.release();
        let adopted = handle.join().unwrap().unwrap();
        assert_eq!(adopted.state, crate::worker_adoption::STATE_ADOPTED);
        assert!(task.join("src/adopted.txt").exists());
        assert!(!adopt_wt.path.exists());
        drop(_override);

        // Repeat for discard_worker_worktree.
        let (script2, entered2, release2) = crate::git::test_overrides::write_gated_git_wrapper(
            wrapper_dir.path(),
            "api-discard",
            "worktree",
        );
        let _override2 = crate::git::test_overrides::install(scratch.path(), Some(script2), None);

        let discard_core = core.clone();
        let handle2 = std::thread::spawn(move || {
            super::discard_worker_worktree(&discard_core, "child-discard", "not needed")
        });
        crate::git::test_overrides::wait_for_marker(&entered2, std::time::Duration::from_secs(5));

        let started = std::time::Instant::now();
        assert!(super::pending_worker_adoptions(&core, "parent")
            .unwrap()
            .is_empty());
        {
            let db = core.db.lock().unwrap();
            db.execute("UPDATE sessions SET status='ready' WHERE id='other'", [])
                .unwrap();
        }
        assert!(
            started.elapsed() < std::time::Duration::from_millis(500),
            "unrelated reads/writes/session control stalled during discard worktree removal: {:?}",
            started.elapsed()
        );

        release2.release();
        let discarded = handle2.join().unwrap().unwrap();
        assert_eq!(discarded.state, crate::worker_adoption::STATE_DISCARDED);
        assert!(!discard_wt.path.exists());
    }

    fn stub_import_plan(
        selected_candidate_ids: Vec<String>,
    ) -> super::wire::ExternalImportPlan {
        super::wire::ExternalImportPlan {
            selected_candidate_ids,
            conflict_policy: super::wire::ExternalImportConflictPolicy::Skip,
            setup_activation_policy: super::wire::ExternalImportSetupActivationPolicy::Disabled,
            memory_scope: None,
            dry_run: false,
            created_at: "2026-08-01T11:00:00Z".into(),
        }
    }

    /// A hand-built `DiscoveryResult` naming `approvedRoots: ["/"]` used to be
    /// enough to read any file the daemon process could see, because
    /// `preview`/`commit` decoded the caller's own blob straight off the wire.
    /// Both now take only a `discoveryId` and look it up in the daemon's own
    /// cache — a forged or expired id has to be rejected before any file is
    /// ever touched.
    #[test]
    fn preview_and_commit_reject_a_discovery_id_this_daemon_never_walked() {
        let scratch = tempfile::tempdir().unwrap();
        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));

        let preview_error = super::preview_external_import(
            &core,
            &super::wire::PreviewExternalImportParams {
                discovery_id: "forged-discovery".into(),
                artifact_ids: vec!["anything".into()],
            },
        )
        .unwrap_err();
        assert!(preview_error.to_string().contains("no longer available"));

        let commit_error = super::commit_external_import(
            &core,
            &super::wire::CommitExternalImportParams {
                discovery_id: "forged-discovery".into(),
                plan: stub_import_plan(vec!["anything".into()]),
                artifact_ids: None,
            },
        )
        .unwrap_err();
        assert!(commit_error.to_string().contains("no longer available"));
    }

    /// The folder-picker flow previews a selection and commits without naming
    /// it. Commit must re-derive that selection, not every artifact: a second
    /// copy of the same native session would otherwise merge in, change the
    /// candidate's id, and fail the plan.
    #[test]
    fn commit_uses_the_artifacts_the_preview_read() {
        let scratch = tempfile::tempdir().unwrap();
        let claude_home = scratch.path().join(".claude");
        let session = [
            r#"{"type":"user","uuid":"u1","sessionId":"twin","timestamp":"2026-11-01T10:00:00Z","cwd":"/w","message":{"role":"user","content":"same session, two files"}}"#,
            r#"{"type":"assistant","uuid":"a1","sessionId":"twin","timestamp":"2026-11-01T10:00:01Z","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}"#,
        ]
        .join("\n");
        for project in ["a", "b"] {
            std::fs::create_dir_all(claude_home.join(format!("projects/{project}"))).unwrap();
            std::fs::write(claude_home.join(format!("projects/{project}/twin.jsonl")), &session).unwrap();
        }
        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));
        let discovery = super::discover_external_import(
            &core,
            &super::wire::DiscoverExternalImportParams {
                provider: "claude_code".into(),
                approved_roots: vec![claude_home.to_string_lossy().into_owned()],
                selected_export: None,
                source_version: None,
                schema_version: None,
                format_versions: Default::default(),
            },
        )
        .unwrap();
        let first = discovery
            .artifacts
            .iter()
            .find(|artifact| artifact.kind == super::wire::ExternalImportCandidateKind::Conversation)
            .unwrap();
        let preview = super::preview_external_import(
            &core,
            &super::wire::PreviewExternalImportParams {
                discovery_id: discovery.discovery_id.clone(),
                artifact_ids: vec![first.artifact_id.clone()],
            },
        )
        .unwrap();
        assert_eq!(preview.candidates.len(), 1);
        let commit = super::commit_external_import(
            &core,
            &super::wire::CommitExternalImportParams {
                discovery_id: discovery.discovery_id.clone(),
                plan: stub_import_plan(vec![preview.candidates[0].candidate_id.clone()]),
                artifact_ids: None,
            },
        )
        .unwrap();
        assert_eq!(commit.imported, 1);
    }

    /// End-to-end through the same api functions the daemon dispatches to:
    /// discover caches the result, preview and commit reference it by id, and
    /// a successful commit publishes `StateChanged` so the sidebar picks up
    /// the new session without an app restart.
    #[test]
    fn discover_preview_commit_round_trips_through_the_cache_and_publishes_state_changed() {
        let scratch = tempfile::tempdir().unwrap();
        let claude_home = scratch.path().join(".claude");
        std::fs::create_dir_all(claude_home.join("projects/demo")).unwrap();
        std::fs::write(
            claude_home.join("projects/demo/session.jsonl"),
            include_str!("../../../testing/fixtures/import/claude/transcripts/simple.jsonl"),
        )
        .unwrap();
        let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));
        let mut events = core.events.subscribe();

        let discovery = super::discover_external_import(
            &core,
            &super::wire::DiscoverExternalImportParams {
                provider: "claude_code".into(),
                approved_roots: vec![claude_home.to_string_lossy().into_owned()],
                selected_export: None,
                source_version: None,
                schema_version: None,
                format_versions: Default::default(),
            },
        )
        .unwrap();
        let transcript = discovery
            .artifacts
            .iter()
            .find(|artifact| {
                artifact.kind == super::wire::ExternalImportCandidateKind::Conversation
            })
            .unwrap();

        let preview = super::preview_external_import(
            &core,
            &super::wire::PreviewExternalImportParams {
                discovery_id: discovery.discovery_id.clone(),
                artifact_ids: vec![transcript.artifact_id.clone()],
            },
        )
        .unwrap();
        assert_eq!(preview.candidates.len(), 1);

        let commit = super::commit_external_import(
            &core,
            &super::wire::CommitExternalImportParams {
                discovery_id: discovery.discovery_id.clone(),
                plan: stub_import_plan(vec![preview.candidates[0].candidate_id.clone()]),
                artifact_ids: None,
            },
        )
        .unwrap();
        assert_eq!(commit.imported, 1);
        assert!(matches!(
            events.try_recv().unwrap(),
            crate::events::CoreEvent::StateChanged
        ));
    }

    type ToolLaunches = std::sync::Arc<std::sync::Mutex<Vec<Option<crate::tool_selection::ToolLaunch>>>>;
    /// The end of a gate that a start signals, and the end it waits on.
    type LaunchGate = (std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>);

    /// A Claude adapter that records the tool launch of each start and starts
    /// nothing. The first start that finds a gate waits at it.
    struct LaunchRecorder {
        launches: ToolLaunches,
        gate: std::sync::Mutex<Option<LaunchGate>>,
    }

    impl LaunchRecorder {
        fn record(&self, tools: Option<&crate::tool_selection::ToolLaunch>, verb: &str) -> Result<crate::adapters::StartedAdapter, crate::BridgeError> {
            let gate = self.gate.lock().unwrap().take();
            if let Some((entered, release)) = gate {
                entered.send(()).unwrap();
                release.recv().unwrap();
            }
            self.launches.lock().unwrap().push(tools.cloned());
            Err(crate::BridgeError::Invalid(format!("recorded {verb}")))
        }
    }

    impl crate::adapters::HarnessAdapter for LaunchRecorder {
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
        fn descriptor(&self) -> crate::model::AdapterDescriptor {
            serde_json::from_value(serde_json::json!({
                "id": "claude", "label": "Claude", "available": true, "authState": "unknown",
                "capabilities": ["messages"],
                "sandboxModes": ["read_only", "workspace_write", "danger_full_access"],
                "defaultModel": "sonnet",
                "models": [{"id": "sonnet", "label": "Sonnet", "tier": "standard", "defaultForTier": true, "supportedEffortLevels": []}]
            }))
            .unwrap()
        }
        fn start(&self, _: crate::adapters::StartRequest<'_>) -> Result<crate::adapters::StartedAdapter, crate::BridgeError> {
            Err(crate::BridgeError::Invalid("start without start_chat".into()))
        }
        fn resume(&self, _: crate::adapters::ResumeRequest<'_>) -> Result<crate::adapters::StartedAdapter, crate::BridgeError> {
            Err(crate::BridgeError::Invalid("resume without resume_chat".into()))
        }
        fn start_chat(&self, _: crate::adapters::StartRequest<'_>, tools: Option<&crate::tool_selection::ToolLaunch>) -> Result<crate::adapters::StartedAdapter, crate::BridgeError> {
            self.record(tools, "start")
        }
        fn resume_chat(&self, _: crate::adapters::ResumeRequest<'_>, tools: Option<&crate::tool_selection::ToolLaunch>) -> Result<crate::adapters::StartedAdapter, crate::BridgeError> {
            self.record(tools, "resume")
        }
        fn supports_native_resume(&self) -> bool {
            true
        }
        fn normalize(&self, _: &serde_json::Value) -> Vec<crate::agent::NormalizedEvent> {
            vec![]
        }
    }

    /// The edge handle saves a pause through the same call as Settings. It
    /// must work while the harness's catalog does not list the stored model
    /// (not discovered yet, or the list changed); a newly chosen model is
    /// still checked.
    #[test]
    fn an_everywhere_save_checks_only_a_newly_chosen_model() {
        use bridge_protocol::messages::SaveEverywhereSettingsParams;
        let scratch = tempfile::tempdir().unwrap();
        let mut core = crate::runtime::BridgeCore::for_tests(scratch.path());
        let mut registry = crate::adapters::AdapterRegistry::empty();
        registry.register(Box::new(LaunchRecorder { launches: ToolLaunches::default(), gate: std::sync::Mutex::new(None) })).unwrap();
        core.adapter_registry = std::sync::Arc::new(registry);
        let core = std::sync::Arc::new(core);
        let mut settings = super::get_everywhere_settings(&core).unwrap().settings;
        assert_eq!(settings.provider, "claude");
        assert!(settings.model != "sonnet", "the stored model is one this catalog does not list");
        settings.enabled = true;
        settings.paused = true;
        let saved = super::save_everywhere_settings(&core, &SaveEverywhereSettingsParams { settings: settings.clone() }).unwrap();
        assert!(saved.settings.paused, "a pause saves whatever the catalog lists");
        settings.model = "opus-9".into();
        let refused = super::save_everywhere_settings(&core, &SaveEverywhereSettingsParams { settings: settings.clone() }).unwrap_err();
        assert!(refused.to_string().contains("opus-9 is not a model Claude offers"), "{refused}");
        settings.model = "sonnet".into();
        let chosen = super::save_everywhere_settings(&core, &SaveEverywhereSettingsParams { settings }).unwrap();
        assert_eq!(chosen.settings.model, "sonnet");
    }

    fn spawn_send(
        core: &std::sync::Arc<crate::runtime::BridgeCore>,
        chat: &str,
    ) -> std::thread::JoinHandle<Result<wire::SubmitInputResult, crate::BridgeError>> {
        let core = std::sync::Arc::clone(core);
        let chat = chat.to_owned();
        std::thread::spawn(move || super::submit_input(&core, chat, "Reply with ok.".into()))
    }

    #[test]
    fn a_send_and_a_save_cannot_both_win() {
        use crate::tool_selection::{self, SaveOutcome};
        use std::time::{Duration, Instant};
        let scratch = tempfile::tempdir().unwrap();
        let (entered_tx, entered) = std::sync::mpsc::channel();
        let (release, release_rx) = std::sync::mpsc::channel();
        let launches = ToolLaunches::default();
        let mut core = crate::runtime::BridgeCore::for_tests(scratch.path());
        let mut registry = crate::adapters::AdapterRegistry::empty();
        let gate = std::sync::Mutex::new(Some((entered_tx, release_rx)));
        registry.register(Box::new(LaunchRecorder { launches: launches.clone(), gate })).unwrap();
        core.adapter_registry = std::sync::Arc::new(registry);
        let core = std::sync::Arc::new(core);
        let chat = core.create_chat_id(&crate::model::Harness::Claude, None, None).unwrap();
        let github_off: bridge_protocol::messages::ChatToolSelection =
            serde_json::from_value(serde_json::json!({"harness": "claude", "serversOff": ["github"]})).unwrap();

        // A send holds the input lease from its route to its launch. A save in
        // that window retries the lease, then gets the refusal and stores nothing.
        let send = spawn_send(&core, &chat);
        entered.recv_timeout(Duration::from_secs(30)).unwrap();
        let asked = Instant::now();
        assert_eq!(tool_selection::save(&core, &chat, 0, &github_off).unwrap(), SaveOutcome::Busy(tool_selection::SEND_BUSY));
        assert!(asked.elapsed() >= Duration::from_millis(1500), "the save gave up after {:?}", asked.elapsed());
        release.send(()).unwrap();
        let error = send.join().unwrap().unwrap_err().to_string();
        assert!(error.contains("recorded start"), "{error}");
        assert_eq!(std::mem::take(&mut *launches.lock().unwrap()), [None], "the send launched with no choice");
        assert_eq!(tool_selection::read(&core.db.lock().unwrap(), &chat).unwrap(), None);

        // A save holds the write lease while it waits for the database. A send
        // that starts in that window waits, then launches with the new revision.
        let db = core.db.lock().unwrap();
        let save = {
            let core = std::sync::Arc::clone(&core);
            let (chat, choice) = (chat.clone(), github_off.clone());
            std::thread::spawn(move || tool_selection::save(&core, &chat, 0, &choice))
        };
        let deadline = Instant::now() + Duration::from_secs(30);
        while core.input_activity.try_read().is_ok() {
            assert!(Instant::now() < deadline, "the save never took the write lease");
            std::thread::sleep(Duration::from_millis(5));
        }
        let send = spawn_send(&core, &chat);
        std::thread::sleep(Duration::from_millis(200));
        assert!(!send.is_finished() && !save.is_finished());
        assert!(core.input_activity.try_read().is_err(), "the save still holds the write lease");
        assert!(launches.lock().unwrap().is_empty(), "no launch while the save holds the lease");
        drop(db);
        let saved = match save.join().unwrap().unwrap() {
            SaveOutcome::Saved(row) => row,
            other => panic!("the save lost to the send: {other:?}"),
        };
        assert_eq!((saved.revision, saved.servers_off.as_slice()), (1, ["github".to_owned()].as_slice()));
        let error = send.join().unwrap().unwrap_err().to_string();
        assert!(error.contains("recorded start"), "{error}");
        let launched = std::mem::take(&mut *launches.lock().unwrap());
        assert!(
            launched.len() == 1 && launched[0].as_ref().is_some_and(|tools| tools.revision == 1 && tools.servers_off == ["github"]),
            "{launched:?}"
        );
    }
}

// ---- agents: the managed runtime lifecycle -------------------------------
//
// The api seam both hosts call, so the shell and the daemon share one path into
// the domain rather than each wiring its own.

pub fn list_managed_agents(
    core: &BridgeCore,
) -> Result<bridge_protocol::messages::ManagedAgentList, crate::managed_agents::ManagedAgentError> {
    // Read under the lock, then let go of it: a status digests whole trees.
    let explicit = crate::managed_agents::explicit_executables(&core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner));
    crate::managed_agents::list_managed_agents_with(&explicit)
}

pub fn inspect_managed_agent(
    core: &BridgeCore,
    agent_id: &str,
) -> Result<
    bridge_protocol::messages::ManagedAgentInspection,
    crate::managed_agents::ManagedAgentError,
> {
    let explicit = crate::managed_agents::explicit_executable(&core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner), agent_id);
    crate::managed_agents::inspect_managed_agent_with(agent_id, explicit.as_deref())
}

/// Install or upgrade an agent's managed payload, then re-read its catalog.
///
/// The catalog refresh is the point of the install as often as not: a payload
/// bump is how a newly released provider model reaches Bridge, and the adapter
/// caches its model list from whichever payload was resolvable when it last
/// looked. Without this the models the user just downloaded stay invisible
/// until the app restarts.
pub fn install_managed_agent(
    core: &Arc<BridgeCore>,
    agent_id: &str,
) -> Result<
    bridge_protocol::messages::ManagedAgentOperationResult,
    crate::managed_agents::ManagedAgentError,
> {
    let mut result = crate::managed_agents::install_managed_agent(agent_id)?;
    core.adapter_registry.refresh_availability(agent_id);
    with_configured_executable(core, agent_id, &mut result)?;
    Ok(result)
}

pub fn repair_managed_agent(
    core: &Arc<BridgeCore>,
    agent_id: &str,
) -> Result<
    bridge_protocol::messages::ManagedAgentOperationResult,
    crate::managed_agents::ManagedAgentError,
> {
    let mut result = crate::managed_agents::repair_managed_agent(agent_id)?;
    core.adapter_registry.refresh_availability(agent_id);
    with_configured_executable(core, agent_id, &mut result)?;
    Ok(result)
}

/// The status an operation returns, read again with the executable the person
/// configured, so a configured OpenCode is not shown as Bridge's copy.
fn with_configured_executable(
    core: &BridgeCore,
    agent_id: &str,
    result: &mut bridge_protocol::messages::ManagedAgentOperationResult,
) -> Result<(), crate::managed_agents::ManagedAgentError> {
    let explicit = crate::managed_agents::explicit_executable(&core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner), agent_id);
    if explicit.is_some() {
        result.status = crate::managed_agents::status_with(agent_id, explicit.as_deref())?;
    }
    Ok(())
}

/// Takes the core because removal must first prove nothing is running against
/// the payload, which is a question only the session store can answer.
pub fn uninstall_managed_agent(
    core: &Arc<BridgeCore>,
    agent_id: &str,
) -> Result<
    bridge_protocol::messages::ManagedAgentOperationResult,
    crate::managed_agents::ManagedAgentError,
> {
    let db = core.db.lock().unwrap();
    crate::managed_agents::uninstall_managed_agent(&db, agent_id)
}

// ---- agents: the ACP Registry -------------------------------------------

/// The ACP Registry catalog with this host's installs. Reads the cache only.
pub fn acp_registry(core: &Arc<BridgeCore>) -> bridge_protocol::messages::AcpRegistrySnapshot {
    crate::acp_agents::snapshot(core)
}

/// Start a background refresh of the ACP Registry catalog and its logos, and
/// return the cached catalog marked as refreshing.
pub fn refresh_acp_registry(core: &Arc<BridgeCore>) -> bridge_protocol::messages::AcpRegistrySnapshot {
    crate::acp_agents::refresh(core)
}

/// Install or update an agent from the ACP Registry and make it a harness.
pub fn install_acp_agent(
    core: &Arc<BridgeCore>,
    agent_id: &str,
) -> Result<bridge_protocol::messages::AcpRegistrySnapshot, BridgeError> {
    crate::acp_agents::install(core, agent_id)
}

/// Remove an agent installed from the ACP Registry.
pub fn uninstall_acp_agent(
    core: &Arc<BridgeCore>,
    agent_id: &str,
) -> Result<bridge_protocol::messages::AcpRegistrySnapshot, BridgeError> {
    crate::acp_agents::uninstall(core, agent_id)
}

/// Run one of a registry agent's own sign-in methods.
pub fn authenticate_acp_agent(
    core: &Arc<BridgeCore>,
    agent_id: &str,
    method_id: &str,
) -> Result<bridge_protocol::messages::AcpRegistrySnapshot, BridgeError> {
    crate::acp_agents::authenticate(core, agent_id, method_id)
}

// ---- agents: the session's backend binding -------------------------------

/// Authorize continuing one session under a different backend.
///
/// A session records which implementation served it, and a resume through a
/// different one is refused — the same history answered by a different agent
/// runtime is a decision only a user can make. This is how that decision is
/// given: for one session, one exact transition, spent when it is used.
///
/// Deliberately not an RPC method yet. Its wire and desktop surface belong with
/// #166's control plane, where a second backend candidate first becomes
/// reachable; exposing a control now would put a button in front of a resolver
/// that has exactly one candidate per agent.
pub fn authorize_backend_change(
    core: &Arc<BridgeCore>,
    session_id: &str,
    to_backend: &str,
) -> Result<(), BridgeError> {
    let to_backend = bridge_protocol::messages::BackendId::parse(to_backend)
        .map_err(|error| BridgeError::Invalid(error.to_string()))?;
    let db = core.db.lock().unwrap();
    let from = match crate::backend_binding::read_binding(&db, session_id)? {
        crate::backend_binding::StoredBinding::Bound(binding) => binding,
        // Nothing to change from: an unbound session binds on its next launch,
        // and an unreadable one must not be rebound by a caller who cannot have
        // been shown what it is changing away from.
        other => {
            return Err(BridgeError::Invalid(format!(
                "{session_id} has no backend to change from ({other:?})"
            )))
        }
    };
    let candidate = crate::backend_binding::BackendResolver::candidate(
        &core.backend_resolver,
        &from.agent,
        &to_backend,
    )
    .ok_or_else(|| {
        BridgeError::Invalid(format!("{} has no backend named {to_backend}", from.agent))
    })?;
    let to = crate::backend_binding::BackendBinding {
        agent: from.agent.clone(),
        backend: candidate.backend.clone(),
        version: None,
        installation: None,
    };
    crate::backend_binding::authorize_backend_change(&db, session_id, &from, &to)
}

#[cfg(test)]
mod chat_effort_tests {
    use super::*;
    #[test]
    fn provider_levels_pass_through_and_incompatible_values_are_cleared() {
        let mut candidate = crate::model_catalog::CatalogCandidate::stable("test", "Test", CapabilityTier::Standard, 0);
        candidate.supported_effort_levels = vec!["high".into(), "max".into(), "ultra".into()];
        let model = crate::model_catalog::normalize(crate::model::ModelCatalogSource::RuntimeApi, [candidate]).remove(0);
        for value in ["max", "ultra"] {
            assert_eq!(selected_chat_effort(&model, Some(value), None).unwrap().as_deref(), Some(value));
        }
        assert!(selected_chat_effort(&model, Some("low"), Some("high")).is_err());
        assert_eq!(selected_chat_effort(&model, None, Some("low")).unwrap(), None);
        assert_eq!(selected_chat_effort(&model, None, Some("high")).unwrap().as_deref(), Some("high"));
    }
}

#[cfg(test)]
mod clone_settings_tests {
    use super::*;
    #[test]
    fn clone_lifetime_validation_rejects_zero_and_unbounded_leases() {
        assert!(validate_clone_ttl(0).is_err());
        assert!(validate_clone_ttl(241).is_err());
        assert!(validate_clone_ttl(u64::MAX).is_err());
        assert!(validate_clone_ttl(1).is_ok());
        assert!(validate_clone_ttl(240).is_ok());
    }

    #[test]
    fn api_keys_save_promote_update_and_forget_without_returning_a_value() {
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(dir.path()));
        let pasted = secret_interception::intercept("ghp_apitestabcdefghijklmnopqrstuvwxyz0123");
        let reference = pasted.sanitized.interceptions[0].reference.clone();
        core.credential_broker.register("chat-1", pasted.captured);

        let listed = list_api_keys(&core).unwrap();
        assert_eq!(listed.chat.len(), 1);
        assert_eq!(listed.chat[0].hosts, vec!["api.github.com", "uploads.github.com"]);
        if !crate::api_keys::supported() {
            assert!(save_api_key(&core, &wire::SaveApiKeyParams { name: "GH_API_TEST".into(), hosts: vec![], value: Some("x".into()), from_reference: None }).is_err());
            return;
        }

        let saved = save_api_key(&core, &wire::SaveApiKeyParams {
            name: "GH_API_TEST".into(),
            hosts: vec!["https://api.github.com/user".into()],
            value: None,
            from_reference: Some(reference.clone()),
        }).unwrap();
        assert_eq!(saved.saved, vec![wire::SavedApiKey { name: "GH_API_TEST".into(), kind: "github".into(), hosts: vec!["api.github.com".into()], needs_value: false }]);
        assert_eq!(saved.chat[0].saved_as.as_deref(), Some("GH_API_TEST"));
        assert!(!serde_json::to_string(&saved).unwrap().contains("ghp_apitest"), "no value on the wire");

        // New sites only; the value stays.
        let updated = save_api_key(&core, &wire::SaveApiKeyParams { name: "GH_API_TEST".into(), hosts: vec!["api.github.com".into(), "*.githubusercontent.com".into()], value: None, from_reference: None }).unwrap();
        assert_eq!(updated.saved[0].hosts, vec!["api.github.com", "*.githubusercontent.com"]);
        assert_eq!(crate::api_keys::read_value("GH_API_TEST").unwrap().as_deref().map(String::as_str), Some("ghp_apitestabcdefghijklmnopqrstuvwxyz0123"));

        // A typed value is classified; a missing key with no value is refused.
        let typed = save_api_key(&core, &wire::SaveApiKeyParams { name: "OPENAI_API_TEST".into(), hosts: vec!["api.openai.com".into()], value: Some(" sk-proj-apitestabcdefghijklmnopqrstuvwx ".into()), from_reference: None }).unwrap();
        assert!(typed.saved.iter().any(|key| key.name == "OPENAI_API_TEST" && key.kind == "openai"));
        assert!(save_api_key(&core, &wire::SaveApiKeyParams { name: "MISSING_API_TEST".into(), hosts: vec![], value: None, from_reference: None }).is_err());

        // A build that cannot read the Keychain item says so instead of
        // listing a key no agent can use.
        let fresh = Arc::new(BridgeCore::for_tests(tempfile::tempdir().unwrap().path()));
        fresh.credential_broker.put_saved("UNREADABLE_API_TEST", crate::api_keys::Metadata { kind: "custom".into(), hosts: vec![], aliases: vec![] }, None);
        assert!(list_api_keys(&fresh).unwrap().saved.iter().any(|key| key.name == "UNREADABLE_API_TEST" && key.needs_value));
        assert!(list_api_keys(&core).unwrap().saved.iter().all(|key| !key.needs_value));

        let forgotten = forget_api_key(&core, "GH_API_TEST").unwrap();
        assert!(forgotten.saved.iter().all(|key| key.name != "GH_API_TEST"));
        assert_eq!(forgotten.chat[0].saved_as, None);
        assert_eq!(crate::api_keys::read_value("GH_API_TEST").unwrap(), None);
        let forgotten = forget_api_key(&core, &reference).unwrap();
        assert!(forgotten.chat.is_empty());
        forget_api_key(&core, "OPENAI_API_TEST").unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn clone_settings_round_trip_through_the_native_store() {
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(dir.path()));
        let defaults = read_clone_settings(&core).unwrap();
        assert!(defaults.connected);
        assert_eq!(defaults.settings.default_sign_in_path, CloneSignInPath::Import);
        assert!(defaults.settings.agent_vision);
        let settings = bridge_protocol::messages::CloneSettings { default_browser: CloneBrowserKind::Chrome, default_sign_in_path: CloneSignInPath::SignInInside, ttl_minutes: 60, agent_vision: false };
        write_clone_settings(&core, &settings).unwrap();
        assert_eq!(read_clone_settings(&core).unwrap().settings, settings);
        let mut invalid = settings.clone(); invalid.ttl_minutes = 0;
        assert!(write_clone_settings(&core, &invalid).is_err());
        assert_eq!(read_clone_settings(&core).unwrap().settings, settings);
        let mut safari = settings;
        safari.default_browser = CloneBrowserKind::Safari;
        safari.default_sign_in_path = CloneSignInPath::Import;
        let saved = write_clone_settings(&core, &safari).unwrap();
        assert_eq!(saved.settings.default_browser, CloneBrowserKind::Safari);
        assert_eq!(saved.settings.default_sign_in_path, CloneSignInPath::SignInInside);
    }
}


pub fn get_chat_defaults(core: &Arc<BridgeCore>, project_id: Option<&str>) -> Result<wire::ChatDefaultsView, BridgeError> {
    crate::chat_defaults::view(&core.db.lock().unwrap(), project_id)
}
pub fn save_chat_defaults(core: &Arc<BridgeCore>, params: &wire::SaveChatDefaultsParams) -> Result<wire::ChatDefaultsView, BridgeError> {
    let result = crate::chat_defaults::save(&core.db.lock().unwrap(), &core.adapter_registry.descriptors(), params)?;
    core.events.publish(CoreEvent::StateChanged);
    crate::cloud_sync::notify_local_change(core);
    publish_memory_model_inputs_changed(core);
    Ok(result)
}

/// The new-chat default and harness settings feed an unpinned memory model,
/// so an open Memory screen re-reads what memory jobs now run on.
fn publish_memory_model_inputs_changed(core: &Arc<BridgeCore>) {
    core.events.publish(CoreEvent::MemoryChanged {
        scope_key: memory_ledger::account_memory_scope().to_string(),
    });
}
/// Who is signed in to Bridge itself. See `bridge_account`; none of these
/// returns a token.
pub fn account_status(core: &Arc<BridgeCore>) -> Result<wire::AccountStatus, BridgeError> {
    crate::bridge_account::status(core)
}
pub fn begin_account_sign_in(core: &Arc<BridgeCore>) -> Result<wire::BeginAccountSignIn, BridgeError> {
    crate::bridge_account::begin_sign_in(core)
}
pub fn cancel_account_sign_in(core: &Arc<BridgeCore>) -> Result<wire::AccountStatus, BridgeError> {
    crate::bridge_account::cancel_sign_in(core)
}
pub fn sign_out_account(core: &Arc<BridgeCore>) -> Result<wire::AccountStatus, BridgeError> {
    // A warm process belongs to the person who is signing out.
    core.chat_prewarm.stop_all(core);
    // So are the live sockets on shared pages and what the comment worker knows.
    core.realtime.stop_all();
    core.comment_runs.clear();
    crate::bridge_account::sign_out(core)
}
/// Bridge Cloud sync. See `cloud_sync`; each answers from local state at once
/// and none returns a token or a record payload.
pub fn sync_status(core: &Arc<BridgeCore>) -> Result<wire::SyncStatus, BridgeError> {
    crate::cloud_sync::status(core)
}
pub fn set_sync_collection(core: &Arc<BridgeCore>, params: &wire::SetSyncCollectionParams) -> Result<wire::SyncStatus, BridgeError> {
    crate::cloud_sync::set_collection(core, params)
}
pub fn run_sync_now(core: &Arc<BridgeCore>) -> Result<wire::SyncStatus, BridgeError> {
    crate::cloud_sync::run_now(core)
}
/// The person read that their company manages their cloud copy; sync resumes.
pub fn acknowledge_managed_notice(core: &Arc<BridgeCore>) -> Result<wire::SyncStatus, BridgeError> {
    crate::cloud_sync::acknowledge_managed_notice(core)
}
/// The person read what their company now records of their agent work.
/// What this Mac sends of the signed-in person's agent work to the
/// organization that manages them, and how the uploads are going.
pub fn telemetry_status(core: &Arc<BridgeCore>) -> Result<wire::TeamTelemetryStatus, BridgeError> {
    crate::team_telemetry::telemetry_status(core)
}

/// A change to the organization an agent asked for, as its card reads it.
pub fn get_org_change(core: &Arc<BridgeCore>, params: &wire::GetOrgChangeParams) -> Result<wire::OrgChange, BridgeError> {
    crate::org_changes::get_change(core, &params.id)
}

/// The person approves or declines an agent's organization change.
pub fn decide_org_change(core: &Arc<BridgeCore>, params: &wire::DecideOrgChangeParams) -> Result<wire::OrgChange, BridgeError> {
    crate::org_changes::decide_change(core, &params.id, params.decision == wire::ArtifactAccessDecision::Approve)
}

pub fn acknowledge_telemetry_notice(core: &Arc<BridgeCore>) -> Result<wire::SyncStatus, BridgeError> {
    crate::cloud_sync::acknowledge_telemetry_notice(core)
}
/// The device and delete methods talk to Bridge Cloud directly and block until
/// it answers. None takes or returns a token or an owner id.
pub fn list_sync_devices(core: &Arc<BridgeCore>) -> Result<wire::SyncDevices, BridgeError> {
    crate::cloud_sync::list_devices(core)
}
/// Refuses this install's own device before any request: the server would
/// let a device revoke itself.
pub fn revoke_sync_device(core: &Arc<BridgeCore>, params: &wire::RevokeSyncDeviceParams) -> Result<wire::SyncDevices, BridgeError> {
    crate::cloud_sync::revoke_device(core, &params.device_id)
}
pub fn delete_cloud_data(core: &Arc<BridgeCore>) -> Result<wire::SyncStatus, BridgeError> {
    crate::cloud_sync::delete_cloud_data(core)
}
pub fn list_cloud_owners(core: &Arc<BridgeCore>) -> Result<wire::CloudOwners, BridgeError> {
    crate::cloud_sync::list_cloud_owners(core)
}
pub fn leave_cloud_owner(core: &Arc<BridgeCore>, params: &wire::LeaveCloudOwnerParams) -> Result<wire::CloudOwners, BridgeError> {
    crate::cloud_sync::leave_cloud_owner(core, &params.owner_id)
}
pub fn share_taste_rule(core: &Arc<BridgeCore>, params: &wire::ShareTasteRuleParams) -> Result<wire::ShareTasteRuleResult, BridgeError> {
    crate::cloud_sync::share_taste_rule(core, &params.record_id, &params.team_owner_id)
}
/// Propose a rule to a team or the organization (#1440). Talks to Bridge
/// Cloud as the signed-in person while the caller waits.
pub fn propose_playbook(core: &Arc<BridgeCore>, params: &wire::ProposePlaybookParams) -> Result<wire::Playbook, BridgeError> {
    crate::playbooks::propose(core, params)
}
/// The person's proposals in one organization and the playbooks that reach them.
pub fn list_my_playbooks(core: &Arc<BridgeCore>, params: &wire::ListMyPlaybooksParams) -> Result<wire::MyPlaybooks, BridgeError> {
    crate::playbooks::list_mine(core, &params.org_id)
}
/// Proposals chats drafted on this Mac, waiting for the person.
pub fn list_playbook_drafts(core: &Arc<BridgeCore>) -> Result<wire::PlaybookDrafts, BridgeError> {
    crate::playbooks::list_drafts(core)
}
/// Send a chat's draft as a proposal, or discard it.
pub fn resolve_playbook_draft(core: &Arc<BridgeCore>, params: &wire::ResolvePlaybookDraftParams) -> Result<wire::ResolvePlaybookDraftResult, BridgeError> {
    crate::playbooks::resolve_draft(core, params)
}
/// The person's paired iPhones and this Mac's forwarding switches. Talks to
/// Bridge Cloud while the caller waits; signed out it answers at once.
pub fn list_companions(core: &Arc<BridgeCore>) -> Result<wire::CompanionList, BridgeError> {
    crate::companion::list(core)
}
/// A single-use pairing link and its QR code. The link is never stored.
pub fn begin_companion_pairing(core: &Arc<BridgeCore>) -> Result<wire::CompanionPairing, BridgeError> {
    crate::companion::begin_pairing(core)
}
pub fn remove_companion(core: &Arc<BridgeCore>, params: &wire::RemoveCompanionParams) -> Result<wire::CompanionList, BridgeError> {
    crate::companion::remove(core, &params.companion_id)
}
/// Local only: never waits on the cloud.
pub fn save_companion_settings(core: &Arc<BridgeCore>, params: &wire::SaveCompanionSettingsParams) -> Result<wire::CompanionSettings, BridgeError> {
    crate::companion::save_settings(core, &params.settings)
}
pub fn send_companion_test(core: &Arc<BridgeCore>) -> Result<wire::CompanionTestResult, BridgeError> {
    crate::companion::send_test(core)
}
/// The Slack bot's connection on this Mac. Never waits on Slack.
pub fn slack_status(core: &Arc<BridgeCore>) -> Result<wire::SlackStatus, BridgeError> {
    crate::slack_bot::status(core)
}
/// Check both tokens with Slack, keep them in the Keychain and connect.
pub fn connect_slack(core: &Arc<BridgeCore>, params: &wire::ConnectSlackParams) -> Result<wire::SlackStatus, BridgeError> {
    crate::slack_bot::connect(core, params)
}
/// Close the connection and forget the tokens and the linked person.
pub fn disconnect_slack(core: &Arc<BridgeCore>) -> Result<wire::SlackStatus, BridgeError> {
    crate::slack_bot::disconnect(core)
}
/// The channels and people Settings can pick from. Asks Slack.
pub fn slack_directory(core: &Arc<BridgeCore>) -> Result<wire::SlackDirectory, BridgeError> {
    crate::slack_bot::settings::directory(core)
}
/// Choose the one project a channel's questions may read.
pub fn set_slack_channel(core: &Arc<BridgeCore>, params: &wire::SetSlackChannelParams) -> Result<wire::SlackStatus, BridgeError> {
    crate::slack_bot::settings::set_channel(core, &params.channel_id, params.project_id.as_deref())
}
/// Let a person ask, or stop letting them.
pub fn set_slack_person(core: &Arc<BridgeCore>, params: &wire::SetSlackPersonParams) -> Result<wire::SlackStatus, BridgeError> {
    crate::slack_bot::settings::set_person(core, &params.person_id, params.allowed)
}
/// Keep or forget the Claude API key that teammates' questions run on.
pub fn set_slack_team_key(core: &Arc<BridgeCore>, params: &wire::SetSlackTeamKeyParams) -> Result<wire::SlackStatus, BridgeError> {
    crate::slack_bot::settings::set_team_key(core, params.key.as_deref())
}
/// The phone listener runs in `bridged`; an embedded host reports it off.
pub fn phone_link_status(core: &Arc<BridgeCore>) -> Result<wire::PhoneLinkStatus, BridgeError> {
    crate::phone_link::status(core)
}
pub fn save_phone_link_settings(core: &Arc<BridgeCore>, params: &wire::SavePhoneLinkSettingsParams) -> Result<wire::PhoneLinkStatus, BridgeError> {
    crate::phone_link::save_settings(core, &params.settings)
}
pub fn create_phone_offer(core: &Arc<BridgeCore>) -> Result<wire::PhoneOffer, BridgeError> {
    crate::phone_link::create_offer(core)
}
pub fn cancel_phone_offer(core: &Arc<BridgeCore>, params: &wire::CancelPhoneOfferParams) -> Result<wire::PhoneLinkStatus, BridgeError> {
    crate::phone_link::cancel_offer(core, &params.device_id)
}
pub fn rename_phone_device(core: &Arc<BridgeCore>, params: &wire::RenamePhoneDeviceParams) -> Result<wire::PhoneLinkStatus, BridgeError> {
    crate::phone_link::rename_device(core, &params.device_id, &params.name)
}
pub fn revoke_phone_device(core: &Arc<BridgeCore>, params: &wire::RevokePhoneDeviceParams) -> Result<wire::PhoneLinkStatus, BridgeError> {
    crate::phone_link::revoke_device(core, &params.device_id)
}
pub fn reset_phone_link(core: &Arc<BridgeCore>) -> Result<wire::PhoneLinkStatus, BridgeError> {
    crate::phone_link::reset(core)
}
pub fn get_app_preferences(core: &Arc<BridgeCore>) -> Result<wire::AppPreferences, BridgeError> {
    crate::app_preferences::read(&core.db.lock().unwrap())
}
pub fn save_app_preferences(core: &Arc<BridgeCore>, params: &wire::SaveAppPreferencesParams) -> Result<wire::AppPreferences, BridgeError> {
    let (record, changed) = crate::app_preferences::save(&core.db.lock().unwrap(), &params.values)?;
    crate::folder_trust::remember(params.values.folder_trust.as_ref());
    // An agent turned off stops its warm process now, not at its idle
    // timeout: the person said no to what that process leaves behind.
    for (harness, _) in params.values.warm_start.iter().flatten().filter(|(_, on)| !**on) {
        core.chat_prewarm.stop_harness(core, harness);
    }
    if changed {
        core.events.publish(CoreEvent::AppPreferencesChanged);
        crate::cloud_sync::notify_local_change(core);
    }
    Ok(record)
}
pub fn get_folder_trust(core: &Arc<BridgeCore>, params: &wire::GetFolderTrustParams) -> Result<wire::FolderTrust, BridgeError> {
    core.with_read(|db| crate::folder_trust::for_new_chat(db, &params.workspace_id, params.account.as_deref()))
}
pub fn list_themes(core: &Arc<BridgeCore>) -> Result<wire::ThemeLibrary, BridgeError> {
    if let Some(library) = core.with_read(crate::themes::library)? {
        return Ok(library);
    }
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    crate::themes::repair(&db)?;
    Ok(crate::themes::library(&db)?.unwrap_or_default())
}
pub fn save_theme(core: &Arc<BridgeCore>, params: &wire::SaveThemeParams) -> Result<wire::ThemeWriteResult, BridgeError> {
    write_themes(core, |db| crate::themes::save(db, params.expected_revision, &params.theme, params.replace))
}
pub fn remove_theme(core: &Arc<BridgeCore>, params: &wire::RemoveThemeParams) -> Result<wire::ThemeWriteResult, BridgeError> {
    write_themes(core, |db| crate::themes::remove(db, params.expected_revision, &params.theme_id))
}
pub fn select_themes(core: &Arc<BridgeCore>, params: &wire::SelectThemesParams) -> Result<wire::ThemeWriteResult, BridgeError> {
    write_themes(core, |db| crate::themes::select(db, params.expected_revision, params.light.as_deref(), params.dark.as_deref()))
}
pub fn save_theme_pack(core: &Arc<BridgeCore>, params: &wire::SaveThemePackParams) -> Result<wire::ThemeWriteResult, BridgeError> {
    write_themes(core, |db| crate::themes::save_pack(db, params.expected_revision, &params.collection_id, &params.themes))
}
pub fn search_open_vsx(params: &wire::SearchOpenVsxParams) -> Result<wire::OpenVsxSearchResult, BridgeError> {
    let extensions = crate::themes::open_vsx::open_vsx().and_then(|open_vsx| open_vsx.search(&params.query, params.sort)).map_err(BridgeError::Invalid)?;
    Ok(wire::OpenVsxSearchResult { extensions })
}
pub fn download_open_vsx_pack(params: &wire::DownloadOpenVsxPackParams) -> Result<wire::OpenVsxPack, BridgeError> {
    crate::themes::open_vsx::open_vsx().and_then(|open_vsx| open_vsx.download(&params.extension_id)).map_err(BridgeError::Invalid)
}
pub fn get_theme_draft(core: &Arc<BridgeCore>, params: &wire::GetThemeDraftParams) -> Result<wire::ThemeDraft, BridgeError> {
    core.with_read(|db| crate::themes::draft::get(db, params))
}
pub fn share_theme(core: &Arc<BridgeCore>, params: &wire::ShareThemeParams) -> crate::artifacts::Result<wire::SharedThemePage> {
    crate::themes::share::share(core, params)
}
pub fn browse_theme_list(core: &Arc<BridgeCore>, params: &wire::BrowseThemeListParams) -> crate::artifacts::Result<wire::ThemeListPage> {
    crate::themes::lists::browse(core, params)
}
pub fn take_listed_theme(core: &Arc<BridgeCore>, params: &wire::TakeListedThemeParams) -> crate::artifacts::Result<wire::ThemeFile> {
    crate::themes::lists::take(core, params)
}
pub fn take_linked_theme(core: &Arc<BridgeCore>, params: &wire::TakeLinkedThemeParams) -> crate::artifacts::Result<wire::ThemeFile> {
    crate::themes::link::take(core, params)
}
pub fn read_listed_picture(core: &Arc<BridgeCore>, params: &wire::ReadListedPictureParams) -> crate::artifacts::Result<wire::ArtifactImage> {
    crate::themes::lists::read_picture(core, params)
}
pub fn publish_theme(core: &Arc<BridgeCore>, params: &wire::PublishThemeParams) -> crate::artifacts::Result<wire::ThemeListing> {
    crate::themes::lists::publish(core, params)
}
pub fn list_my_listed_themes(core: &Arc<BridgeCore>) -> crate::artifacts::Result<wire::ThemeListings> {
    crate::themes::lists::mine(core)
}
pub fn list_waiting_themes(core: &Arc<BridgeCore>, params: &wire::ListWaitingThemesParams) -> crate::artifacts::Result<wire::WaitingThemes> {
    crate::themes::lists::waiting(core, params)
}
pub fn act_on_listed_theme(core: &Arc<BridgeCore>, params: &wire::ActOnListedThemeParams) -> crate::artifacts::Result<()> {
    crate::themes::lists::act(core, params)
}
fn write_themes(core: &Arc<BridgeCore>, write: impl FnOnce(&Connection) -> Result<wire::ThemeWriteResult, BridgeError>) -> Result<wire::ThemeWriteResult, BridgeError> {
    let result = write(&core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner))?;
    if result.outcome == wire::ThemeWriteOutcome::Applied {
        core.events.publish(CoreEvent::ThemesChanged);
    }
    Ok(result)
}
/// Only reads, and builds every adapter descriptor (a harness's `--version`
/// or a Keychain read each), so it runs on a read connection.
pub fn resolve_chat_settings(core: &Arc<BridgeCore>, params: &wire::ResolveChatSettingsParams) -> Result<wire::ResolvedChatSettings, BridgeError> {
    core.with_read(|db| crate::chat_defaults::resolve(db, &core.adapter_registry, params))
}
pub fn create_configured_chat(core: &Arc<BridgeCore>, params: &wire::CreateConfiguredChatParams) -> Result<wire::ConfiguredChatResult, BridgeError> {
    crate::chat_defaults::create_with_state(core, params, params.tool_selection.as_ref())
}

pub fn create_configured_chat_session(
    core: &Arc<BridgeCore>,
    params: &wire::CreateConfiguredChatParams,
) -> Result<wire::ConfiguredChatSessionResult, BridgeError> {
    crate::chat_defaults::create_for_app(core, params, params.tool_selection.as_ref())
}

/// `sessions/create_configured_chat_session` as the wire carries it: with the
/// optional `reservedId` of the draft's prewarm.
pub fn create_configured_chat_session_reserved(
    core: &Arc<BridgeCore>,
    params: wire::CreateConfiguredChatSessionParams,
) -> Result<wire::ConfiguredChatSessionResult, BridgeError> {
    let reserved_id = params.reserved_id.clone();
    let params = wire::CreateConfiguredChatParams::from(params);
    crate::chat_defaults::create_for_app_reserved(core, &params, params.tool_selection.as_ref(), reserved_id.as_deref())
}

pub fn start_chat_session(
    core: &Arc<BridgeCore>,
    session_id: String,
) -> Result<wire::StartChatSessionResult, BridgeError> {
    live_turn::start_chat_session(core, session_id)
}

/// Start the Claude harness for a new chat draft while the person types.
/// Answers at once. `owner` is the daemon connection that asked; its close
/// stops what it started.
pub fn prewarm_chat(
    core: &Arc<BridgeCore>,
    params: &wire::PrewarmChatParams,
    owner: Option<String>,
) -> Result<wire::PrewarmChatResult, BridgeError> {
    core.chat_prewarm.prewarm(core, params, owner)
}

/// The draft of `reserved_id` closed: stop its warm process.
pub fn cancel_chat_prewarm(
    core: &Arc<BridgeCore>,
    params: &wire::CancelChatPrewarmParams,
) -> Result<wire::CancelChatPrewarmResult, BridgeError> {
    Ok(wire::CancelChatPrewarmResult { cancelled: core.chat_prewarm.cancel(core, &params.reserved_id) })
}
/// The person opened this chat or is typing in it: get its agent and what a
/// send reads ready. Answers at once; the work runs behind it.
pub fn warm_chat(core: &Arc<BridgeCore>, params: &wire::WarmChatParams) -> Result<(), BridgeError> {
    crate::chat_warmup::warm(core, &params.session_id)
}
pub fn get_chat_settings(core: &Arc<BridgeCore>, session_id: &str) -> Result<wire::ChatSessionSettings, BridgeError> {
    crate::chat_defaults::session_settings(&core.db.lock().unwrap(),session_id)
}
/// The agents a new chat may run as, the set the composer's Options lists.
pub fn list_chat_agents(core: &Arc<BridgeCore>) -> Result<wire::ChatAgentsResult, BridgeError> {
    let db = core.try_db()?;
    let config = agent_config::state(&db)?;
    Ok(chat_agents(&config))
}
fn chat_agents(config: &agent_config::ConfigState) -> wire::ChatAgentsResult {
    let enabled: std::collections::HashSet<&str> =
        config.harnesses.iter().filter(|harness| harness.enabled).map(|harness| harness.id.as_str()).collect();
    let agents = config
        .agents
        .iter()
        .filter(|agent| agent.enabled && agent.role != "orchestrator" && !agent.id.is_empty() && enabled.contains(agent.harness.as_str()))
        .map(|agent| wire::ChatAgent {
            id: agent.id.clone(),
            name: agent.name.clone(),
            harness: agent.harness.clone(),
            description: Some(agent.description.clone()).filter(|text| !text.trim().is_empty()),
        })
        .collect();
    wire::ChatAgentsResult { agents }
}
pub fn update_chat_options(core: &Arc<BridgeCore>, params: &wire::UpdateChatOptionsParams) -> Result<wire::ChatSessionSettings, BridgeError> {
    crate::chat_defaults::update_options(core,params)
}
/// The tools of a chat or a draft. It reads only free sources and starts no
/// process, but a warm Codex read can wait on its runtime.
pub fn get_chat_tools(core: &Arc<BridgeCore>, params: &wire::GetChatToolsParams) -> Result<wire::GetChatToolsResult, BridgeError> {
    crate::tool_selection::picker::get(core, params)
}
/// Save the tool choice of a chat. A busy chat gets a refusal. The save can
/// wait up to 2 s for the input lease, so a host calls it off the UI thread.
pub fn update_chat_tools(core: &Arc<BridgeCore>, params: &wire::UpdateChatToolsParams) -> Result<wire::UpdateChatToolsResult, BridgeError> {
    crate::tool_selection::picker::update(core, params)
}

// ---- notes ---------------------------------------------------------------
// Bridge Notes. Every write goes through `NotesService`, the one write path;
// a person's calls arrive here with actor `person`, agents arrive through the
// notes tools with their own actor (see `notes::tool`).

fn notes_list_filter(params: &wire::ListNotesParams) -> crate::notes::service::ListFilter {
    crate::notes::service::ListFilter {
        query: params.query.clone(),
        tags: params.tags.clone().unwrap_or_default(),
        kind: params.kind.clone(),
        state: params.state.clone(),
        parent_id: params.parent_id.clone(),
        include_archived: params.include_archived.unwrap_or(false),
        limit: None,
    }
}

/// Pages, model jobs worth showing, and the folder pages are mirrored to.
/// Imports outside edits first, so a list reflects the files on disk.
pub fn list_notes(core: &Arc<BridgeCore>, params: &wire::ListNotesParams) -> Result<wire::NotesList, BridgeError> {
    if let Err(error) = crate::notes::projector::import_changes(&core.notes) {
        eprintln!("[notes] import before list failed: {error}");
    }
    Ok(wire::NotesList {
        notes: core.notes.list(&notes_list_filter(params))?,
        jobs: core.notes.with_db(crate::notes::jobs::recent)?,
        root: core.notes.root().to_string_lossy().into_owned(),
        system_database_id: core.notes.system_database().ok(),
    })
}

pub fn read_page(core: &Arc<BridgeCore>, params: &wire::ReadPageParams) -> Result<wire::NotePage, BridgeError> {
    core.notes.read(&params.id)
}

/// A page as files (A10). A link stays a link only to a page that has an
/// artifact under any owner; nothing is sent to the cloud.
pub fn export_page(core: &Arc<BridgeCore>, params: &wire::ExportPageParams) -> Result<wire::NotePageExport, BridgeError> {
    let notes = &core.notes;
    let published_link = |page_id: &str| {
        notes
            .with_db(|db| {
                Ok(db
                    .query_row(
                        "SELECT artifact_id FROM page_sync WHERE page_id=?1 AND artifact_id IS NOT NULL ORDER BY owner_id LIMIT 1",
                        rusqlite::params![page_id],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()?)
            })
            .ok()
            .flatten()
    };
    crate::notes::publish::export(notes, &params.id, &published_link)
}

pub fn capture_note(core: &Arc<BridgeCore>, params: &wire::CaptureNoteParams) -> Result<wire::Note, BridgeError> {
    core.notes.capture(&params.body, crate::notes::service::PERSON)
}

pub(crate) fn notes_create_page(params: &wire::CreatePageParams) -> crate::notes::service::CreatePage {
    crate::notes::service::CreatePage {
        title: params.title.clone(),
        content: params.content.clone(),
        parent_id: params.parent_id.clone(),
        kind: params.kind.clone(),
        tags: params.tags.clone().unwrap_or_default(),
        workspace_id: params.workspace_id.clone(),
        ..Default::default()
    }
}

pub fn create_page(core: &Arc<BridgeCore>, params: &wire::CreatePageParams) -> Result<wire::Note, BridgeError> {
    core.notes.create(notes_create_page(params), crate::notes::service::PERSON)
}

pub(crate) fn notes_edit_page(params: &wire::EditPageParams) -> crate::notes::service::EditPage {
    crate::notes::service::EditPage {
        id: params.id.clone(),
        base_seq: params.base_seq,
        text: params.text.clone(),
        edits: params.edits.clone().unwrap_or_default(),
        append: params.append.clone(),
        allow_deleting_children: params.allow_deleting_children.unwrap_or(false),
        // A person's editor saves against its own base and merges; revisions
        // are the agents' contract (artifacts A6).
        if_rev: None,
        drawing: None,
    }
}

pub fn edit_page(core: &Arc<BridgeCore>, params: &wire::EditPageParams) -> Result<wire::NoteEditResult, BridgeError> {
    core.notes.edit(notes_edit_page(params), crate::notes::service::PERSON)
}

pub(crate) fn notes_update_note(params: &wire::UpdateNoteParams) -> crate::notes::service::UpdateNote {
    crate::notes::service::UpdateNote {
        id: params.id.clone(),
        parent_id: params.parent_id.clone(),
        clear_parent: params.clear_parent,
        title: params.title.clone(),
        kind: params.kind.clone(),
        tags: params.tags.clone(),
        workspace_id: params.workspace_id.clone(),
        clear_workspace: params.clear_workspace.unwrap_or(false),
        state: params.state.clone(),
        add_session_id: params.add_session_id.clone(),
        values: params.values.clone().unwrap_or_default().into_iter().map(|(prop, value)| (prop, (!value.is_null()).then_some(value))).collect(),
        if_rev: None,
    }
}

pub fn update_note(core: &Arc<BridgeCore>, params: &wire::UpdateNoteParams) -> Result<wire::Note, BridgeError> {
    core.notes.update(notes_update_note(params), crate::notes::service::PERSON)
}

/// Make a database page, with its first properties and views.
pub fn create_database(core: &Arc<BridgeCore>, params: &wire::CreateDatabaseParams) -> Result<wire::NotePage, BridgeError> {
    use crate::notes::wire;
    let properties = params.properties.as_deref().unwrap_or_default().iter().map(wire::new_property).collect::<Result<Vec<_>, _>>()?;
    let views = params
        .views
        .as_deref()
        .unwrap_or_default()
        .iter()
        .enumerate()
        .map(|(index, view)| wire::view_input(&bridge_protocol::messages::NoteViewInput { order: view.order.or(Some(index as i64)), ..view.clone() }, None).map(|(_, view)| view))
        .collect::<Result<Vec<_>, _>>()?;
    let note = core.notes.create_database(
        crate::notes::service::CreateDatabase { title: params.title.clone(), parent_id: params.parent_id.clone(), workspace_id: params.workspace_id.clone(), properties, views, ..Default::default() },
        crate::notes::service::PERSON,
    )?;
    core.notes.read(&note.id)
}

/// Change a database's schema in one validated batch.
pub fn update_schema(core: &Arc<BridgeCore>, params: &wire::UpdateSchemaParams) -> Result<wire::NoteDatabase, BridgeError> {
    let ops = params.changes.iter().map(crate::notes::wire::schema_op).collect::<Result<Vec<_>, _>>()?;
    core.notes.update_schema(&params.id, &ops, crate::notes::service::PERSON)?;
    Ok(crate::notes::wire::database(&core.notes.database(&params.id)?))
}

/// Save one view: a new one without an id, a replacement with one.
pub fn save_view(core: &Arc<BridgeCore>, params: &wire::SaveViewParams) -> Result<wire::NoteDatabaseView, BridgeError> {
    let database = core.notes.database(&params.database_id)?;
    let (view_id, view) = crate::notes::wire::view_input(&params.view, Some(&database))?;
    if let Some(view_id) = &view_id {
        if !database.views.contains_key(view_id) {
            return Err(BridgeError::Invalid(format!("no view {view_id} to replace")));
        }
    }
    let id = core.notes.put_view(&params.database_id, view_id.as_deref(), view, crate::notes::service::PERSON)?;
    let saved = core.notes.database(&params.database_id)?;
    Ok(crate::notes::wire::view(&id, &saved.views[&id]))
}

pub fn delete_view(core: &Arc<BridgeCore>, params: &wire::DeleteViewParams) -> Result<wire::UnitResult, BridgeError> {
    core.notes.delete_view(&params.database_id, &params.view_id, crate::notes::service::PERSON)?;
    Ok(wire::UnitResult(()))
}

/// Filter, sort, group and page one database's rows.
pub fn query_database(core: &Arc<BridgeCore>, params: &wire::QueryDatabaseParams) -> Result<wire::DatabaseQueryResult, BridgeError> {
    let result = core.notes.query_database(&params.database_id, &crate::notes::wire::query_spec(params))?;
    Ok(crate::notes::wire::query_result(result))
}

// ---- live pages and comments (artifacts A7, A8) ----

/// `notes/set_active_page`: the page on screen and the caret in it. Opens or
/// keeps the page's live lane when it is a synced page the person edits.
pub fn set_active_page(core: &Arc<BridgeCore>, params: &wire::SetActivePageParams) -> Result<wire::ActivePage, BridgeError> {
    crate::notes::realtime::set_active_page(core, params)
}

/// `notes/list_page_comments`: a synced page's threads, placed in its text now.
pub fn list_page_comments(core: &Arc<BridgeCore>, params: &wire::ListPageCommentsParams) -> Result<wire::PageComments, BridgeError> {
    crate::cloud_sync::comments::list(core, &params.page_id)
}

/// `notes/add_page_comment`: a new thread or a reply, maybe for the agent.
pub fn add_page_comment(core: &Arc<BridgeCore>, params: &wire::AddPageCommentParams) -> Result<wire::PageComments, BridgeError> {
    crate::cloud_sync::comments::add(core, params)
}

/// `notes/resolve_page_comment`: resolve or reopen a thread.
pub fn resolve_page_comment(core: &Arc<BridgeCore>, params: &wire::ResolvePageCommentParams) -> Result<wire::PageComments, BridgeError> {
    crate::cloud_sync::comments::resolve(core, &params.page_id, &params.thread_id, params.resolved)
}

/// `notes/dispatch_comment_to_agent`: ask the page owner's agent to answer.
pub fn dispatch_comment_to_agent(core: &Arc<BridgeCore>, params: &wire::DispatchCommentToAgentParams) -> Result<wire::PageComments, BridgeError> {
    crate::cloud_sync::comments::dispatch(core, &params.page_id, &params.comment_id)
}

/// `notes/decide_comment_dispatch`: the owner runs or dismisses a request.
pub fn decide_comment_dispatch(core: &Arc<BridgeCore>, params: &wire::DecideCommentDispatchParams) -> Result<wire::PageComments, BridgeError> {
    crate::cloud_sync::comments::decide(core, &params.page_id, &params.dispatch_id, params.decision)
}

// ---- artifacts: shared pages (epic #1455) ----
//
// Contracted end to end. Publishing and versions are A2's, sharing A3's
// (`cloud_sync::artifacts`); the rest answer `artifact_not_available` until
// the slice that owns it lands (see `docs/artifacts.md`, wire contract table).

/// A change an agent asked for that waits on the person (A6).
pub fn get_agent_artifact_change(_core: &Arc<BridgeCore>, params: &wire::GetAgentArtifactChangeParams) -> Result<wire::AgentArtifactChange, BridgeError> {
    crate::artifacts_agent::get_change(&params.id)
}

/// The person approves or declines what an agent asked to share.
pub fn decide_agent_artifact_change(core: &Arc<BridgeCore>, params: &wire::DecideAgentArtifactChangeParams) -> Result<wire::AgentArtifactChange, BridgeError> {
    crate::artifacts_agent::decide_change(core, &params.id, params.decision == wire::ArtifactAccessDecision::Approve)
}

pub fn publish_artifact(core: &Arc<BridgeCore>, params: &wire::PublishArtifactParams) -> crate::artifacts::Result<wire::PublishArtifactResult> {
    crate::cloud_sync::artifacts::publish(core, params)
}

pub fn share_artifact(core: &Arc<BridgeCore>, params: &wire::ShareArtifactParams) -> crate::artifacts::Result<wire::Artifact> {
    crate::cloud_sync::artifacts::share(core, params)
}

pub fn unpublish_artifact(core: &Arc<BridgeCore>, params: &wire::UnpublishArtifactParams) -> crate::artifacts::Result<wire::Artifact> {
    crate::cloud_sync::artifacts::unpublish(core, params)
}

pub fn delete_artifact(core: &Arc<BridgeCore>, params: &wire::DeleteArtifactParams) -> crate::artifacts::Result<wire::UnitResult> {
    crate::cloud_sync::artifacts::delete(core, params)
}

pub fn get_artifact(core: &Arc<BridgeCore>, params: &wire::GetArtifactParams) -> crate::artifacts::Result<wire::Artifact> {
    crate::cloud_sync::artifacts::get(core, params)
}

pub fn list_artifacts(core: &Arc<BridgeCore>, params: &wire::ListArtifactsParams) -> crate::artifacts::Result<wire::ArtifactList> {
    crate::cloud_sync::artifacts::list(core, params)
}

pub fn list_artifact_versions(core: &Arc<BridgeCore>, params: &wire::ListArtifactVersionsParams) -> crate::artifacts::Result<wire::ArtifactVersionList> {
    crate::cloud_sync::artifacts::list_versions(core, params)
}

pub fn name_artifact_version(core: &Arc<BridgeCore>, params: &wire::NameArtifactVersionParams) -> crate::artifacts::Result<wire::ArtifactVersion> {
    crate::cloud_sync::artifacts::name_version(core, params)
}

pub fn delete_artifact_version(core: &Arc<BridgeCore>, params: &wire::DeleteArtifactVersionParams) -> crate::artifacts::Result<wire::UnitResult> {
    crate::cloud_sync::artifacts::delete_version(core, params)
}

pub fn restore_artifact_version(core: &Arc<BridgeCore>, params: &wire::RestoreArtifactVersionParams) -> crate::artifacts::Result<wire::Artifact> {
    crate::cloud_sync::artifacts::restore_version(core, params)
}

pub fn reset_artifact_link(core: &Arc<BridgeCore>, params: &wire::ResetArtifactLinkParams) -> crate::artifacts::Result<wire::Artifact> {
    crate::cloud_sync::artifacts::reset_link(core, params)
}

pub fn put_artifact_og_image(core: &Arc<BridgeCore>, params: &wire::PutArtifactOgImageParams) -> crate::artifacts::Result<wire::Artifact> {
    crate::cloud_sync::artifacts::put_og_image(core, params)
}

pub fn revoke_artifact_invite(core: &Arc<BridgeCore>, params: &wire::RevokeArtifactInviteParams) -> crate::artifacts::Result<wire::Artifact> {
    crate::cloud_sync::artifacts::revoke_invite(core, params)
}

pub fn decide_artifact_access_request(core: &Arc<BridgeCore>, params: &wire::DecideArtifactAccessRequestParams) -> crate::artifacts::Result<wire::Artifact> {
    crate::cloud_sync::artifacts::decide_access_request(core, params)
}

pub fn open_artifact_link(core: &Arc<BridgeCore>, params: &wire::OpenArtifactLinkParams) -> crate::artifacts::Result<wire::OpenArtifactLinkResult> {
    crate::cloud_sync::shared::open_link(core, params)
}

pub fn duplicate_artifact(core: &Arc<BridgeCore>, params: &wire::DuplicateArtifactParams) -> crate::artifacts::Result<wire::DuplicateArtifactResult> {
    crate::cloud_sync::shared::duplicate(core, params)
}

pub fn read_artifact(core: &Arc<BridgeCore>, params: &wire::ReadArtifactParams) -> crate::artifacts::Result<wire::ArtifactReading> {
    crate::cloud_sync::shared::read(core, params)
}

pub fn read_artifact_image(core: &Arc<BridgeCore>, params: &wire::ReadArtifactImageParams) -> crate::artifacts::Result<wire::ArtifactImage> {
    crate::cloud_sync::shared::read_image(core, params)
}

pub fn sync_shared_page(core: &Arc<BridgeCore>, params: &wire::SyncSharedPageParams) -> crate::artifacts::Result<wire::SharedPage> {
    crate::cloud_sync::mirror::sync(core, params)
}

pub fn pin_shared_page(core: &Arc<BridgeCore>, params: &wire::PinSharedPageParams) -> crate::artifacts::Result<wire::SharedPage> {
    crate::cloud_sync::mirror::pin(core, params)
}

/// `artifacts/get_artifact_app_connection`: whether this reader may run an
/// app block of an artifact they read, and through which connection (A9).
pub fn get_artifact_app_connection(core: &Arc<BridgeCore>, params: &wire::GetArtifactAppConnectionParams) -> Result<wire::ArtifactAppConnection, BridgeError> {
    let db = || core.try_db();
    crate::apps::artifact_open::get_connection(&db, core.as_ref(), &crate::apps::artifact_open::Live(core), params)
}

/// `artifacts/approve_artifact_app_connection`: the reader agrees to this exact block.
pub fn approve_artifact_app_connection(core: &Arc<BridgeCore>, params: &wire::ApproveArtifactAppConnectionParams) -> Result<wire::ApproveArtifactAppConnectionResult, BridgeError> {
    let db = || core.try_db();
    crate::apps::artifact_open::approve(&db, core.as_ref(), &crate::apps::artifact_open::Live(core), params)
}

/// `artifacts/call_artifact_app_tool`: one call from an approved app block's view.
pub fn call_artifact_app_tool(core: &Arc<BridgeCore>, params: &wire::CallArtifactAppToolParams) -> Result<wire::PersonalAppCallResult, BridgeError> {
    crate::apps::artifact_open::call(core, params)
}

/// `artifacts/get_artifact_storage`: one key of an HTML block's state on a synced page (A9).
pub fn get_artifact_storage(core: &Arc<BridgeCore>, params: &wire::GetArtifactStorageParams) -> crate::artifacts::Result<wire::ArtifactStorageValue> {
    crate::cloud_sync::page_storage::get(core, params)
}

/// `artifacts/set_artifact_storage`: write one key, compare-and-set with `ifRev`.
pub fn set_artifact_storage(core: &Arc<BridgeCore>, params: &wire::SetArtifactStorageParams) -> crate::artifacts::Result<wire::ArtifactStorageWritten> {
    crate::cloud_sync::page_storage::set(core, params)
}

/// `artifacts/delete_artifact_storage`: remove one key.
pub fn delete_artifact_storage(core: &Arc<BridgeCore>, params: &wire::DeleteArtifactStorageParams) -> crate::artifacts::Result<wire::ArtifactStorageDeleted> {
    crate::cloud_sync::page_storage::delete(core, params)
}

/// `artifacts/list_artifact_storage`: a page of a block's keys.
pub fn list_artifact_storage(core: &Arc<BridgeCore>, params: &wire::ListArtifactStorageParams) -> crate::artifacts::Result<wire::ArtifactStorageList> {
    crate::cloud_sync::page_storage::list(core, params)
}

pub fn remove_shared_page(core: &Arc<BridgeCore>, params: &wire::RemoveSharedPageParams) -> crate::artifacts::Result<wire::RemoveSharedPageResult> {
    crate::cloud_sync::mirror::remove(core, params)
}

pub fn copy_shared_page(core: &Arc<BridgeCore>, params: &wire::CopySharedPageParams) -> crate::artifacts::Result<wire::CopySharedPageResult> {
    crate::cloud_sync::mirror::copy(core, params)
}

pub fn delete_note(core: &Arc<BridgeCore>, params: &wire::DeleteNoteParams) -> Result<wire::UnitResult, BridgeError> {
    core.notes.delete(&params.id, crate::notes::service::PERSON)?;
    Ok(wire::UnitResult(()))
}

/// Queue the opt-in Structure pass. Nothing runs until someone asks.
pub fn structure_note(core: &Arc<BridgeCore>, params: &wire::StructureNoteParams) -> Result<wire::NoteJobQueued, BridgeError> {
    let job_id = core.notes.request_pass(&params.id, crate::notes::jobs::STRUCTURE, params.harness.as_deref(), params.model.as_deref())?;
    Ok(wire::NoteJobQueued { job_id })
}

/// Queue the opt-in Turn into tasks pass on the chosen (or default) harness.
pub fn extract_tasks(core: &Arc<BridgeCore>, params: &wire::ExtractTasksParams) -> Result<wire::NoteJobQueued, BridgeError> {
    let job_id = core.notes.request_pass(&params.id, crate::notes::jobs::TASKS, params.harness.as_deref(), params.model.as_deref())?;
    Ok(wire::NoteJobQueued { job_id })
}

pub fn split_item(core: &Arc<BridgeCore>, params: &wire::SplitItemParams) -> Result<wire::Note, BridgeError> {
    core.notes.split_item(&params.id, params.item_index as usize, crate::notes::service::PERSON)
}

/// A page's versions, newest first, for its history.
pub fn page_history(core: &Arc<BridgeCore>, params: &wire::PageHistoryParams) -> Result<wire::NoteHistory, BridgeError> {
    core.notes.history(&params.id)
}

pub fn read_version(core: &Arc<BridgeCore>, params: &wire::ReadVersionParams) -> Result<wire::NoteVersionPage, BridgeError> {
    core.notes.read_version(&params.id, params.seq)
}

/// The person restores a version's words as a new change.
pub fn restore_version(core: &Arc<BridgeCore>, params: &wire::RestoreVersionParams) -> Result<wire::NoteEditResult, BridgeError> {
    core.notes.restore_version(&params.id, params.seq, crate::notes::service::PERSON)
}

/// `notes/put_asset_part`: one part of an image upload.
pub fn put_asset_part(core: &Arc<BridgeCore>, params: &wire::PutAssetPartParams) -> Result<wire::NoteAssetPart, BridgeError> {
    core.notes.put_asset_part(params.upload_id.as_deref(), &params.data)
}

/// `notes/finish_asset`: store an upload as a page asset.
pub fn finish_asset(core: &Arc<BridgeCore>, params: &wire::FinishAssetParams) -> Result<wire::NoteAsset, BridgeError> {
    core.notes.finish_asset(&params.upload_id, &params.mime)
}

/// `notes/read_asset`: a stored asset's bytes.
pub fn read_asset(core: &Arc<BridgeCore>, params: &wire::ReadAssetParams) -> Result<wire::NoteAssetData, BridgeError> {
    core.notes.read_asset(&params.path)
}

pub fn get_notes_settings(core: &Arc<BridgeCore>) -> Result<wire::NotesSettings, BridgeError> {
    core.notes.settings()
}

pub fn save_notes_settings(core: &Arc<BridgeCore>, params: &wire::SaveNotesSettingsParams) -> Result<wire::NotesSettings, BridgeError> {
    core.notes.save_settings(params.auto_structure, params.root.clone())
}

#[cfg(test)]
mod apps_tests {
    use super::*;

    fn trails_badge(core: &Arc<BridgeCore>) -> Option<u32> {
        list_apps(core).unwrap().apps.into_iter().find(|app| app.manifest.id == "trails").and_then(|app| app.badge).map(|badge| badge.count)
    }

    /// `apps/changed` follows every memory and workflow-run hint, and each
    /// client rereads the list. Deriving every trail summary on each of
    /// those reads would amplify a workflow run's status hints into
    /// whole-trail derivations, so the trails count is cached and only a
    /// `trails/changed` hint recomputes it, the freshness the frontend had.
    #[test]
    fn the_trails_badge_is_recomputed_only_after_trails_changed() {
        let scratch = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(scratch.path()));
        assert_eq!(trails_badge(&core), Some(0));
        {
            let db = core.db.lock().unwrap();
            crate::trails::timeline::tests::add_session(&db, "chat", "claude", "Ship apps", Some("t"));
            let trail = crate::trails::store::create(&db, "Ship apps", None, "t").unwrap();
            crate::trails::store::add_member(&db, &trail.id, &crate::trails::store::tests::session("chat"), wire::TrailAddedBy::Person, "t").unwrap();
            db.execute(
                "INSERT INTO attention_events(id, kind, severity, session_id, title, created_at) VALUES('a1','needs_you','actionable','chat','Approve the deploy','t')",
                [],
            )
            .unwrap();
        }
        assert_eq!(trails_badge(&core), Some(0), "nothing said trails changed, so the cached count stands");
        core.events.publish(CoreEvent::MemoryChanged { scope_key: "account:local".into() });
        assert_eq!(trails_badge(&core), Some(0), "a memory hint does not derive trail summaries");
        core.events.publish(CoreEvent::TrailsChanged(wire::TrailsChanged { trail_id: None, added: Vec::new() }));
        assert_eq!(trails_badge(&core), Some(1), "trails/changed recomputes it");
    }
}

#[cfg(test)]
mod workflow_default_model_tests {
    use super::*;

    fn model(id: &str, tier: CapabilityTier, default_for_tier: bool) -> crate::model::ModelOption {
        crate::model::ModelOption {
            id: id.into(),
            label: id.into(),
            tier,
            available: true,
            compatible: true,
            lifecycle: crate::model::ModelLifecycle::Stable,
            source: crate::model::ModelCatalogSource::CuratedFallback,
            supported_effort_levels: Vec::new(),
            speed_tiers: Vec::new(),
            default_for_tier,
        }
    }

    #[test]
    fn a_workflow_starts_on_a_model_its_harness_lists() {
        let catalog = [model("claude-sonnet-5-5", CapabilityTier::Standard, true), model("claude-haiku-4-5", CapabilityTier::Fast, false), model("claude-haiku-5-5", CapabilityTier::Fast, true)];
        assert_eq!(workflow_default_model(Some("claude-haiku-5-5".into()), &catalog).as_deref(), Some("claude-haiku-5-5"));
        // Right after launch: a static alias the loaded catalog does not list.
        assert_eq!(workflow_default_model(Some("haiku".into()), &catalog).as_deref(), Some("claude-haiku-5-5"), "the catalog's fast default");
        assert_eq!(workflow_default_model(None, &catalog[..2]).as_deref(), Some("claude-haiku-4-5"), "else any fast model");
        assert_eq!(workflow_default_model(None, &catalog[..1]).as_deref(), Some("claude-sonnet-5-5"), "else any model");
        assert_eq!(workflow_default_model(Some("haiku".into()), &[]).as_deref(), Some("haiku"), "no catalog to check against");
    }

    #[test]
    fn the_digest_writer_names_a_model_its_harness_lists() {
        let catalog = [model("claude-sonnet-5-5", CapabilityTier::Standard, true), model("claude-haiku-5-5", CapabilityTier::Fast, true)];
        let writer = |model: &str, effort: Option<&str>| ("claude".to_owned(), model.to_owned(), effort.map(str::to_owned));
        assert_eq!(listed_writer(writer("claude-sonnet-5-5", Some("high")), &catalog), writer("claude-sonnet-5-5", Some("high")), "a configured writer is kept");
        assert_eq!(listed_writer(writer("sonnet", Some("high")), &catalog), writer("claude-haiku-5-5", None), "an alias becomes the briefing default");
        assert_eq!(listed_writer(writer("sonnet", None), &[]), writer("sonnet", None), "no catalog to check against");
    }
}

#[cfg(test)]
mod connect_history_tests {
    use super::*;
    use wire::GithubConnectHistoryOutcome as Outcome;

    fn git(cwd: &Path, args: &[&str]) {
        let output = std::process::Command::new("git")
            .args(["-c", "user.name=Bridge Test", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"])
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap();
        assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
    }

    /// A plain folder open in Bridge, then pointed at `remote.git`, which has
    /// one commit holding `files`.
    fn connected(files: &[&str]) -> (tempfile::TempDir, Arc<BridgeCore>, String, PathBuf) {
        let scratch = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(scratch.path()).unwrap();
        let (data, source, folder) = (base.join("data"), base.join("remote"), base.join("site"));
        for directory in [&data, &source, &folder] {
            std::fs::create_dir(directory).unwrap();
        }
        let core = Arc::new(BridgeCore::for_tests(&data));
        let id = core.create_workspace("Site").unwrap().workspaces[0].id.clone();
        core.connect_workspace_folder(&id, folder.to_str().unwrap()).unwrap();
        git(&source, &["init", "-q", "-b", "main"]);
        for file in files {
            std::fs::write(source.join(file), "theirs\n").unwrap();
        }
        if !files.is_empty() {
            git(&source, &["add", "."]);
            git(&source, &["commit", "-q", "-m", "base"]);
        }
        git(&folder, &["init", "-q", "-b", "main"]);
        git(&folder, &["remote", "add", "origin", source.to_str().unwrap()]);
        (scratch, core, id, folder)
    }

    #[test]
    fn connecting_a_repository_brings_its_files_and_links_the_open_folder() {
        let (_scratch, core, id, folder) = connected(&["index.html"]);
        std::fs::write(folder.join("draft.md"), "mine\n").unwrap();
        let history = bring_down_history(&core, &id, &folder).unwrap().unwrap();
        assert_eq!((history.outcome, history.branch.as_deref()), (Outcome::CheckedOut, Some("main")));
        assert!(folder.join("index.html").exists() && folder.join("draft.md").exists());

        let refreshed = refresh_workspace_stats(&core, &id).unwrap().workspace.unwrap();
        assert!(refreshed.project_id.is_some(), "the poll's own answer carries the new project");
        assert_eq!((refreshed.branch.as_deref(), refreshed.dirty_files), (Some("main"), 1));
        assert_eq!(bring_down_history(&core, &id, &folder).unwrap(), None, "a folder with commits keeps its own history");
    }

    #[test]
    fn files_in_the_way_are_named_up_to_a_limit_and_the_folder_stays_plain() {
        let names: Vec<String> = (0..BLOCKED_PATHS_SHOWN + 5).map(|index| format!("page-{index:02}.html")).collect();
        let (_scratch, core, id, folder) = connected(&names.iter().map(String::as_str).collect::<Vec<_>>());
        for name in &names {
            std::fs::write(folder.join(name), "mine\n").unwrap();
        }
        let history = bring_down_history(&core, &id, &folder).unwrap().unwrap();
        assert_eq!((history.outcome, history.blocked_total), (Outcome::Blocked, 25));
        assert_eq!(history.blocked_paths, names[..BLOCKED_PATHS_SHOWN]);
        assert_eq!(std::fs::read_to_string(folder.join(&names[0])).unwrap(), "mine\n");
        assert!(refresh_workspace_stats(&core, &id).unwrap().workspace.unwrap().project_id.is_none());

        // Moving them away and connecting again finishes the job.
        for name in &names {
            std::fs::remove_file(folder.join(name)).unwrap();
        }
        assert_eq!(bring_down_history(&core, &id, &folder).unwrap().unwrap().outcome, Outcome::CheckedOut);
    }

    #[test]
    fn an_empty_or_unreachable_repository_still_counts_as_connected() {
        let (_scratch, core, id, folder) = connected(&[]);
        assert_eq!(bring_down_history(&core, &id, &folder).unwrap().unwrap().outcome, Outcome::Empty);
        git(&folder, &["remote", "set-url", "origin", folder.join("gone").to_str().unwrap()]);
        let history = bring_down_history(&core, &id, &folder).unwrap().unwrap();
        assert_eq!((history.outcome, history.message.as_deref()), (Outcome::Failed, Some("The repository could not be reached.")));
    }
}

#[cfg(test)]
mod commit_and_push_session_tests {
    use super::*;

    /// The fixture's own git ignores global and system configuration.
    fn git(cwd: &Path, args: &[&str]) -> String {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(cwd)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    /// Local settings that override the person's global configuration for the
    /// code under test: identity, no signing, no tag following, and hooks read
    /// from inside the fixture.
    fn isolate(repo: &Path, hooks: &Path) {
        std::fs::create_dir_all(hooks).unwrap();
        for (key, value) in [
            ("core.hooksPath", hooks.to_str().unwrap()),
            ("commit.gpgsign", "false"),
            ("tag.gpgsign", "false"),
            ("push.followTags", "false"),
            ("user.name", "Bridge Test"),
            ("user.email", "t@example.invalid"),
        ] {
            git(repo, &["config", key, value]);
        }
    }

    struct Fixture {
        _scratch: tempfile::TempDir,
        core: Arc<BridgeCore>,
        repo: PathBuf,
        remote: PathBuf,
    }

    /// A chat `chat` whose checkout is a repository on `feat/x`, with a local
    /// bare `origin`. Nothing here touches the network.
    fn fixture() -> Fixture {
        fixture_with(|_, _| {})
    }

    /// [`fixture`], with the core adjusted before it is shared.
    fn fixture_with(configure: impl FnOnce(&mut BridgeCore, &Path)) -> Fixture {
        let scratch = tempfile::tempdir().unwrap();
        let mut core = BridgeCore::for_tests(scratch.path());
        configure(&mut core, scratch.path());
        let core = Arc::new(core);
        let base = std::fs::canonicalize(scratch.path()).unwrap();
        let repo = base.join("repo");
        let remote = base.join("remote.git");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        isolate(&repo, &repo.join(".git").join("hooks"));
        std::fs::write(repo.join("base.txt"), "base\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "base"]);
        git(&base, &["init", "-q", "--bare", "-b", "main", remote.to_str().unwrap()]);
        isolate(&remote, &remote.join("hooks"));
        git(&repo, &["remote", "add", "origin", remote.to_str().unwrap()]);
        git(&repo, &["push", "-q", "origin", "main"]);
        git(&repo, &["checkout", "-q", "-b", "feat/x"]);
        {
            let db = core.db.lock().unwrap();
            db.execute(
                "INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo',?1,'now')",
                params![repo.to_string_lossy()],
            )
            .unwrap();
            db.execute(
                "INSERT INTO workspaces(id,project_id,title,branch,path,status,created_at)
                 VALUES('w','p','Task','feat/x',?1,'idle','now')",
                params![repo.to_string_lossy()],
            )
            .unwrap();
            for id in ["chat", "worker"] {
                db.execute(
                    "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,cwd,depth)
                     VALUES(?1,'w','claude','Chat','idle','estimated','orchestrator',?2,0)",
                    params![id, repo.to_string_lossy()],
                )
                .unwrap();
            }
        }
        Fixture { _scratch: scratch, core, repo, remote }
    }

    fn set_status(core: &BridgeCore, id: &str, status: &str) {
        core.db
            .lock()
            .unwrap()
            .execute("UPDATE sessions SET status=?2 WHERE id=?1", params![id, status])
            .unwrap();
    }

    fn refusal_reason<T: serde::Serialize>(result: &T) -> String {
        let value = serde_json::to_value(result).unwrap();
        assert_eq!(value["status"], "refused", "{value}");
        value["reason"].as_str().unwrap().to_owned()
    }

    fn prepared(core: &Arc<BridgeCore>) -> (String, String) {
        match prepare_push_session_branch(core, "chat").unwrap() {
            wire::PreparePushSessionBranchResult::Prepared { approval_id, statement, .. } => (approval_id, statement),
            other => panic!("not prepared: {other:?}"),
        }
    }

    #[test]
    fn a_commit_is_refused_while_a_turn_or_a_worker_runs_in_the_checkout() {
        let f = fixture();
        std::fs::write(f.repo.join("new.txt"), "n\n").unwrap();
        set_status(&f.core, "chat", "working");
        let refused = commit_session_changes(&f.core, "chat", "m", None).unwrap();
        assert_eq!(refusal_reason(&refused), "turn_active");
        set_status(&f.core, "chat", "idle");
        set_status(&f.core, "worker", "waiting");
        assert_eq!(refusal_reason(&commit_session_changes(&f.core, "chat", "m", None).unwrap()), "turn_active");
        assert_eq!(git(&f.repo, &["rev-list", "--count", "HEAD"]), "1", "nothing was committed");
        set_status(&f.core, "worker", "idle");
        let committed = commit_session_changes(&f.core, "chat", "feat: add new", None).unwrap();
        assert!(
            matches!(&committed, wire::CommitSessionChangesResult::Committed { branch, files_changed: 1, .. } if branch == "feat/x"),
            "{committed:?}"
        );
        assert_eq!(refusal_reason(&commit_session_changes(&f.core, "nobody", "m", None).unwrap()), "no_checkout");
    }

    #[test]
    fn a_push_without_a_valid_approval_never_runs_git() {
        let f = fixture();
        let before = git::git_processes_started_on_this_thread();
        let refused = push_session_branch(&f.core, "chat", "made-up").unwrap();
        assert_eq!(refusal_reason(&refused), "approval_unknown");
        assert_eq!(git::git_processes_started_on_this_thread(), before, "no git process started");
        let (approval_id, _) = prepared(&f.core);
        let before = git::git_processes_started_on_this_thread();
        assert_eq!(refusal_reason(&push_session_branch(&f.core, "worker", &approval_id).unwrap()), "approval_wrong_session");
        assert_eq!(refusal_reason(&push_session_branch(&f.core, "chat", &approval_id).unwrap()), "approval_unknown", "spent by the foreign attempt");
        assert_eq!(git::git_processes_started_on_this_thread(), before, "no git process started");
    }

    #[test]
    fn an_approved_push_sends_the_branch_once() {
        let f = fixture();
        std::fs::write(f.repo.join("new.txt"), "n\n").unwrap();
        commit_session_changes(&f.core, "chat", "feat: one", None).unwrap();
        let (approval_id, statement) = prepared(&f.core);
        assert!(statement.starts_with("Push 1 commit on `feat/x` (head "), "{statement}");
        let pushed = push_session_branch(&f.core, "chat", &approval_id).unwrap();
        assert!(
            matches!(&pushed, wire::PushSessionBranchResult::Pushed { up_to_date: false, set_upstream: true, .. }),
            "{pushed:?}"
        );
        assert_eq!(git(&f.remote, &["rev-parse", "refs/heads/feat/x"]), git(&f.repo, &["rev-parse", "HEAD"]));
        assert_eq!(refusal_reason(&push_session_branch(&f.core, "chat", &approval_id).unwrap()), "approval_unknown");
    }

    #[test]
    fn a_push_is_refused_when_head_moved_after_approval() {
        let f = fixture();
        let (approval_id, _) = prepared(&f.core);
        git(&f.repo, &["commit", "-q", "--allow-empty", "-m", "after approval"]);
        let refused = push_session_branch(&f.core, "chat", &approval_id).unwrap();
        assert_eq!(refusal_reason(&refused), "head_moved");
        let value = serde_json::to_value(&refused).unwrap();
        assert!(value["message"].as_str().unwrap().contains("head moved"), "{value}");
        assert!(git(&f.remote, &["branch", "--list", "feat/x"]).is_empty(), "nothing was pushed");
    }

    #[test]
    fn a_push_is_refused_when_the_remote_url_changed_after_approval() {
        let f = fixture();
        let (approval_id, _) = prepared(&f.core);
        let elsewhere = f.remote.with_file_name("elsewhere.git");
        git(f.remote.parent().unwrap(), &["init", "-q", "--bare", elsewhere.to_str().unwrap()]);
        git(&f.repo, &["remote", "set-url", "origin", elsewhere.to_str().unwrap()]);
        let refused = push_session_branch(&f.core, "chat", &approval_id).unwrap();
        assert_eq!(refusal_reason(&refused), "remote_changed");
        assert!(git(&elsewhere, &["branch", "--list"]).is_empty(), "nothing was pushed");
    }

    #[test]
    fn a_worker_session_is_refused_by_all_three_methods_before_any_git() {
        let f = fixture();
        {
            let db = f.core.db.lock().unwrap();
            // One worker known by its depth, one only by its worker runtime row,
            // both pointed at a real repository so only the worker test stops them.
            for (id, depth) in [("nested", 1), ("runtime-worker", 0)] {
                db.execute(
                    "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,cwd,depth,parent_session_id)
                     VALUES(?1,'w','claude','Worker','idle','estimated','worker',?2,?3,'chat')",
                    params![id, f.repo.to_string_lossy(), depth],
                )
                .unwrap();
            }
            db.execute(
                "INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,updated_at)
                 VALUES('runtime-worker','chat','active','code','key','now')",
                [],
            )
            .unwrap();
        }
        std::fs::write(f.repo.join("new.txt"), "n\n").unwrap();
        let (approval_id, _) = prepared(&f.core);
        for worker in ["nested", "runtime-worker"] {
            let before = git::git_processes_started_on_this_thread();
            assert_eq!(refusal_reason(&commit_session_changes(&f.core, worker, "m", None).unwrap()), "worker_checkout");
            assert_eq!(refusal_reason(&prepare_push_session_branch(&f.core, worker).unwrap()), "worker_checkout");
            let refused = push_session_branch(&f.core, worker, &approval_id).unwrap();
            assert_eq!(refusal_reason(&refused), "worker_checkout");
            let message = serde_json::to_value(&refused).unwrap()["message"].as_str().unwrap().to_owned();
            assert!(message.contains("adopted"), "{message}");
            assert_eq!(git::git_processes_started_on_this_thread(), before, "no git process started for {worker}");
        }
        assert_eq!(git(&f.repo, &["rev-list", "--count", "HEAD"]), "1", "nothing was committed");
        // The top-level chat in the same checkout is unaffected.
        let committed = commit_session_changes(&f.core, "chat", "feat: add new", None).unwrap();
        assert!(matches!(committed, wire::CommitSessionChangesResult::Committed { .. }), "{committed:?}");
        let (approval_id, _) = prepared(&f.core);
        let pushed = push_session_branch(&f.core, "chat", &approval_id).unwrap();
        assert!(matches!(pushed, wire::PushSessionBranchResult::Pushed { .. }), "{pushed:?}");
    }

    fn add_session(core: &BridgeCore, id: &str, cwd: &Path) {
        core.db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,cwd,depth)
                 VALUES(?1,'w','claude','Other','idle','estimated','orchestrator',?2,0)",
                params![id, cwd.to_string_lossy()],
            )
            .unwrap();
    }

    #[test]
    fn prepare_and_push_are_refused_while_a_turn_runs_in_the_checkout() {
        let f = fixture();
        set_status(&f.core, "chat", "working");
        assert_eq!(refusal_reason(&prepare_push_session_branch(&f.core, "chat").unwrap()), "turn_active");
        set_status(&f.core, "chat", "idle");
        let (approval_id, _) = prepared(&f.core);
        // A turn the status does not show yet: the input path's own test.
        f.core
            .db
            .lock()
            .unwrap()
            .execute("UPDATE sessions SET active_turn_id='turn-1' WHERE id='worker'", [])
            .unwrap();
        assert_eq!(refusal_reason(&push_session_branch(&f.core, "chat", &approval_id).unwrap()), "turn_active");
        assert!(git(&f.remote, &["branch", "--list", "feat/x"]).is_empty(), "nothing was pushed");
    }

    #[test]
    fn a_turn_running_in_a_folder_inside_the_checkout_counts_and_a_sibling_does_not() {
        let f = fixture();
        std::fs::create_dir_all(f.repo.join("pkg/inner")).unwrap();
        add_session(&f.core, "inside", &f.repo.join("pkg/inner"));
        let sibling = f.repo.with_file_name("repo2");
        std::fs::create_dir_all(&sibling).unwrap();
        add_session(&f.core, "sibling", &sibling);
        std::fs::write(f.repo.join("new.txt"), "n\n").unwrap();
        set_status(&f.core, "sibling", "working");
        assert!(!checkout_is_busy(&f.core, "chat", &f.repo).unwrap(), "`repo2` is not inside `repo`");
        set_status(&f.core, "inside", "working");
        assert_eq!(refusal_reason(&commit_session_changes(&f.core, "chat", "m", None).unwrap()), "turn_active");
        assert_eq!(refusal_reason(&prepare_push_session_branch(&f.core, "chat").unwrap()), "turn_active");
    }

    #[test]
    fn an_expired_approval_is_refused_and_starts_no_git() {
        let f = fixture();
        let target = git::plan_push(&f.repo).unwrap().unwrap().target;
        let long_ago = chrono::Utc::now().timestamp() - 3600;
        let (approval_id, _) = f.core.push_approvals.issue_at("chat", target, long_ago);
        let before = git::git_processes_started_on_this_thread();
        assert_eq!(refusal_reason(&push_session_branch(&f.core, "chat", &approval_id).unwrap()), "approval_expired");
        assert_eq!(git::git_processes_started_on_this_thread(), before, "no git process started");
    }

    #[test]
    fn a_push_is_refused_when_the_checkout_changed_branch_after_approval() {
        let f = fixture();
        let (approval_id, _) = prepared(&f.core);
        git(&f.repo, &["checkout", "-q", "-b", "feat/other"]);
        assert_eq!(refusal_reason(&push_session_branch(&f.core, "chat", &approval_id).unwrap()), "branch_changed");
        assert!(git(&f.remote, &["branch", "--list", "feat/*"]).is_empty(), "nothing was pushed");
    }

    #[test]
    fn the_default_branch_and_a_repository_without_a_remote_are_refused_at_prepare() {
        let f = fixture();
        git(&f.repo, &["checkout", "-q", "main"]);
        let refused = prepare_push_session_branch(&f.core, "chat").unwrap();
        assert_eq!(refusal_reason(&refused), "default_branch");
        git(&f.repo, &["checkout", "-q", "feat/x"]);
        git(&f.repo, &["remote", "remove", "origin"]);
        assert_eq!(refusal_reason(&prepare_push_session_branch(&f.core, "chat").unwrap()), "no_remote");
    }

    #[test]
    fn a_worker_attempt_leaves_the_chats_approval_unspent() {
        let f = fixture();
        {
            let db = f.core.db.lock().unwrap();
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,cwd,depth,parent_session_id)
                 VALUES('nested','w','claude','Worker','idle','estimated','worker',?1,1,'chat')",
                params![f.repo.to_string_lossy()],
            )
            .unwrap();
        }
        let (approval_id, _) = prepared(&f.core);
        assert_eq!(refusal_reason(&push_session_branch(&f.core, "nested", &approval_id).unwrap()), "worker_checkout");
        let pushed = push_session_branch(&f.core, "chat", &approval_id).unwrap();
        assert!(matches!(pushed, wire::PushSessionBranchResult::Pushed { .. }), "{pushed:?}");
    }

    // --- opening a pull request --------------------------------------------------

    /// A `gh` that answers from files next to it and records what it was asked.
    /// `open.json`: the open pull requests. `open.after`: becomes `open.json`
    /// when a create fails. `create.hang` / `create.fail`: a create that never
    /// ends / fails with the file's text. `create.url`: what a create prints
    /// instead of the pull request it made. A create records its arguments one
    /// per line and stdin, reads the head commit from the bare repository under
    /// `hosts/` that `--repo` names, and leaves that pull request in
    /// `open.json` when there was none (and not when `create.unlisted` exists).
    /// A create needs a host-qualified `--repo`. `pr view` answers `view.json`,
    /// fails with `view.fail`, or else reads back what the last create made.
    /// `api --hostname <host> repos/<owner>/<name>/branches/<branch>` answers
    /// the branch's commit in `hosts/<owner>/<name>.git`, GitHub's view, or a
    /// 404. `api --hostname <host> repos/<owner>/<name>` answers `default.json`,
    /// or else that bare repository's `HEAD` as `default_branch`. `create.move`:
    /// a commit the branch on GitHub is moved to just before a create reads
    /// it, a push racing the create. Each call's `GH_HOST` and `GH_REPO` go to
    /// `gh.env`.
    const FAKE_GH: &str = r#"#!/bin/sh
root=$(cd "$(dirname "$0")" && pwd)
printf '%s\n' "$*" >> "$root/gh.log"
printf 'GH_HOST=%s GH_REPO=%s\n' "${GH_HOST-unset}" "${GH_REPO-unset}" >> "$root/gh.env"
case "$1 $2" in
  "auth status") if [ -f "$root/signed-out" ]; then exit 1; fi; exit 0 ;;
  "api --hostname")
    path=${4#repos/}
    owner=${path%%/*}; rest=${path#*/}; name=${rest%%/*}
    if [ -f "$root/api.fail" ]; then cat "$root/api.fail" >&2; exit 1; fi
    case "$rest" in
      */branches/*)
        branch=$(printf '%s' "${rest#*/branches/}" | sed 's/%2F/\//g')
        if sha=$(git --git-dir="$root/hosts/$owner/$name.git" rev-parse -q --verify "refs/heads/$branch^{commit}"); then
          printf '{"name":"%s","commit":{"sha":"%s"}}\n' "$branch" "$sha"
        else
          echo "gh: Branch not found (HTTP 404)" >&2; exit 1
        fi
        ;;
      *)
        if [ -f "$root/default.json" ]; then cat "$root/default.json"; exit 0; fi
        if default=$(git --git-dir="$root/hosts/$owner/$name.git" symbolic-ref --short HEAD); then
          printf '{"full_name":"%s/%s","default_branch":"%s"}\n' "$owner" "$name" "$default"
        else
          echo "gh: Not Found (HTTP 404)" >&2; exit 1
        fi
        ;;
    esac
    ;;
  "pr list") if [ -f "$root/open.json" ]; then cat "$root/open.json"; else echo '[]'; fi ;;
  "pr view")
    if [ -f "$root/view.fail" ]; then cat "$root/view.fail" >&2; exit 1; fi
    if [ -f "$root/view.json" ]; then cat "$root/view.json"; exit 0; fi
    printf '{"headRefOid":"%s","baseRefName":"%s"}\n' "$(cat "$root/view.head")" "$(cat "$root/view.base")"
    ;;
  "pr create")
    for arg in "$@"; do printf '%s\n' "$arg"; done > "$root/create.args"
    cat > "$root/create.body"
    if [ -f "$root/create.hang" ]; then sleep 30; exit 1; fi
    if [ -f "$root/create.fail" ]; then
      if [ -f "$root/open.after" ]; then mv "$root/open.after" "$root/open.json"; fi
      cat "$root/create.fail" >&2; exit 1
    fi
    repo=""; head=""; base=""; draft=false; prev=""
    for arg in "$@"; do
      case "$arg" in
        --head=*) head=${arg#--head=} ;;
        --base=*) base=${arg#--base=} ;;
        --draft) draft=true ;;
      esac
      if [ "$prev" = "--repo" ]; then repo=$arg; fi
      prev=$arg
    done
    case "$repo" in
      */*/*) host=${repo%%/*}; path=${repo#*/} ;;
      *) echo "unqualified --repo $repo" >&2; exit 1 ;;
    esac
    if [ -f "$root/create.move" ]; then git --git-dir="$root/hosts/$path.git" update-ref "refs/heads/$head" "$(cat "$root/create.move")"; fi
    sha=$(git --git-dir="$root/hosts/$path.git" rev-parse "refs/heads/$head")
    printf '%s' "$sha" > "$root/view.head"
    printf '%s' "$base" > "$root/view.base"
    url="https://$host/$path/pull/7"
    if [ ! -f "$root/open.json" ] && [ ! -f "$root/create.unlisted" ]; then
      printf '[{"number":7,"title":"Opened","url":"%s","isDraft":%s,"headRefName":"%s","headRefOid":"%s","baseRefName":"%s","isCrossRepository":false}]\n' \
        "$url" "$draft" "$head" "$sha" "$base" > "$root/open.json"
    fi
    if [ -f "$root/create.url" ]; then cat "$root/create.url"; else echo "$url"; fi
    ;;
  *) exit 1 ;;
esac
"#;

    /// An `ssh` for `core.sshCommand` with `ssh.variant=simple`: it ignores the
    /// host and serves `git@<host>:<owner>/<name>.git` from the bare repository
    /// `hosts/<owner>/<name>.git` next to it. The chat's remote keeps a real
    /// GitHub address, which is what Bridge parses, while nothing leaves the
    /// machine.
    const FAKE_SSH: &str = r#"#!/bin/sh
root=$(cd "$(dirname "$0")" && pwd)
for last; do :; done
verb=${last%% *}
path=${last#* }
path=$(printf '%s' "$path" | tr -d "'")
path=${path#/}
exec git "${verb#git-}" "$root/hosts/$path"
"#;

    struct PrFixture {
        f: Fixture,
        gh: PathBuf,
    }

    impl PrFixture {
        fn log(&self) -> String {
            std::fs::read_to_string(self.gh.join("gh.log")).unwrap_or_default()
        }
        fn creates(&self) -> usize {
            self.log().lines().filter(|line| line.starts_with("pr create")).count()
        }
        fn write(&self, name: &str, text: &str) {
            std::fs::write(self.gh.join(name), text).unwrap();
        }
        /// A new bare repository served as `git@<any host>:<owner>/<name>.git`.
        fn host(&self, owner: &str, name: &str) -> PathBuf {
            let bare = self.gh.join("hosts").join(owner).join(format!("{name}.git"));
            git(&self.gh, &["init", "-q", "--bare", "-b", "main", bare.to_str().unwrap()]);
            isolate(&bare, &bare.join("hooks"));
            bare
        }
        fn pr_rows(&self) -> Vec<crate::session_prs::SessionPullRequestRow> {
            crate::session_prs::list(&self.f.core.db.lock().unwrap(), "chat").unwrap()
        }
    }

    /// [`fixture`] with a fake `gh`, and `origin` at `git@github.com:o/r.git`
    /// served by [`FAKE_SSH`] from the fixture's own bare remote.
    fn pr_fixture() -> PrFixture {
        pr_fixture_with_timeout(crate::github_surface::GH_COMMAND_TIMEOUT)
    }

    fn pr_fixture_with_timeout(timeout: std::time::Duration) -> PrFixture {
        let mut gh = PathBuf::new();
        let f = fixture_with(|core, scratch| {
            gh = scratch.join("gh-bin");
            std::fs::create_dir_all(&gh).unwrap();
            for (name, script) in [("gh", FAKE_GH), ("ssh", FAKE_SSH)] {
                crate::test_exec::write_executable(gh.join(name), script).unwrap();
            }
            core.github_surface = crate::github_surface::GithubSurface::discover_on_path(&gh)
                .with_command_timeout(timeout);
        });
        let gh = std::fs::canonicalize(&gh).unwrap();
        std::fs::create_dir_all(gh.join("hosts/o")).unwrap();
        std::os::unix::fs::symlink(&f.remote, gh.join("hosts/o/r.git")).unwrap();
        git(&f.repo, &["config", "core.sshCommand", gh.join("ssh").to_str().unwrap()]);
        git(&f.repo, &["config", "ssh.variant", "simple"]);
        git(&f.repo, &["remote", "set-url", "origin", "git@github.com:o/r.git"]);
        PrFixture { f, gh }
    }

    /// One commit on `feat/x`, pushed to the remote branch of the same name.
    fn push_feature(f: &Fixture) {
        std::fs::write(f.repo.join("feature.txt"), "feature\n").unwrap();
        git(&f.repo, &["add", "."]);
        git(&f.repo, &["commit", "-q", "-m", "feature"]);
        git(&f.repo, &["push", "-q", "origin", "feat/x"]);
    }

    fn prepare_pr(core: &Arc<BridgeCore>, session: &str, title: &str, body: &str, draft: bool, base: Option<&str>) -> wire::GithubPrepareOpenPullRequestResult {
        prepare_open_pull_request(core, session, title, body, draft, base).unwrap()
    }

    fn approved_pr(core: &Arc<BridgeCore>, title: &str, body: &str, draft: bool) -> String {
        match prepare_pr(core, "chat", title, body, draft, None) {
            wire::GithubPrepareOpenPullRequestResult::Prepared { approval_id, .. } => approval_id,
            other => panic!("not prepared: {other:?}"),
        }
    }

    fn open_pr(core: &Arc<BridgeCore>, session: &str, approval_id: &str, title: &str, body: &str, draft: bool, base: &str) -> wire::GithubOpenPullRequestResult {
        open_pull_request(core, session, approval_id, &OpenPullRequestRequest { title, body, draft, base }).unwrap()
    }

    fn opened(result: &wire::GithubOpenPullRequestResult) -> (String, serde_json::Value) {
        let value = serde_json::to_value(result).unwrap();
        (value["status"].as_str().unwrap().to_owned(), value["pullRequest"].clone())
    }

    #[test]
    fn an_approved_pull_request_is_opened_once_with_the_title_as_one_argument_and_the_body_on_stdin() {
        let p = pr_fixture();
        push_feature(&p.f);
        assert_eq!(git(&p.f.repo, &["remote", "get-url", "--push", "origin"]), "git@github.com:o/r.git", "a GitHub address, served locally");
        let title = "--draft \"quoted\" $(touch pwned) `id`; echo x";
        let body = "Body with $(touch pwned) and `id` and 'quotes' \"too\"; rm -rf nothing\n\n&& $HOME | cat\n";
        let prepared = prepare_pr(&p.f.core, "chat", title, body, false, None);
        let wire::GithubPrepareOpenPullRequestResult::Prepared { approval_id, statement, repository, head, head_sha, base, draft, .. } = prepared.clone() else {
            panic!("not prepared: {prepared:?}");
        };
        assert_eq!((repository.as_str(), head.as_str(), base.as_str(), draft), ("o/r", "feat/x", "main", false));
        assert_eq!(head_sha, git(&p.f.repo, &["rev-parse", "HEAD"]));
        assert!(statement.starts_with("Open a pull request in o/r: `feat/x` into `main` (head "), "{statement}");
        assert_eq!(p.creates(), 0, "prepare writes nothing");
        let result = open_pr(&p.f.core, "chat", &approval_id, title, body, false, "main");
        let (status, pull_request) = opened(&result);
        assert_eq!(status, "created", "{result:?}");
        assert_eq!(pull_request["number"], 7);
        assert_eq!(pull_request["url"], "https://github.com/o/r/pull/7");
        assert_eq!(pull_request["attribution"], "bridgeOpened");
        assert_eq!(pull_request["headSha"], head_sha.as_str());
        assert_eq!(pull_request["isDraft"], false);
        let value = serde_json::to_value(&result).unwrap();
        assert_eq!(value["readBack"], serde_json::json!({"status": "confirmed", "headSha": head_sha, "base": "main"}));
        assert_eq!(value["recorded"], true);
        assert!(value.get("notice").is_none(), "{value}");
        assert!(p.log().lines().any(|line| line == "pr view 7 --repo github.com/o/r --json headRefOid,baseRefName"), "{}", p.log());
        let args = std::fs::read_to_string(p.gh.join("create.args")).unwrap();
        let args: Vec<&str> = args.lines().collect();
        let title_arg = format!("--title={title}");
        assert_eq!(
            args,
            ["pr", "create", "--repo", "github.com/o/r", "--head=feat/x", "--base=main", title_arg.as_str(), "--body-file", "-"],
            "the title is one argument and no --draft was added"
        );
        assert_eq!(std::fs::read(p.gh.join("create.body")).unwrap(), body.as_bytes(), "the body arrives byte for byte");
        assert!(!p.f.repo.join("pwned").exists() && !p.gh.join("pwned").exists(), "nothing was run through a shell");
        let rows = p.pr_rows();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].attribution, crate::session_prs::ATTRIBUTION_BRIDGE_OPENED);
        assert_eq!(rows[0].head_sha, head_sha, "GitHub's head commit, which is the approved one");
        assert_eq!(refusal_reason(&open_pr(&p.f.core, "chat", &approval_id, title, body, false, "main")), "approval_unknown");
        assert_eq!(p.creates(), 1, "opened once");
    }

    #[test]
    fn a_draft_is_opened_as_a_draft() {
        let p = pr_fixture();
        push_feature(&p.f);
        let approval_id = approved_pr(&p.f.core, "Draft", "", true);
        let (status, pull_request) = opened(&open_pr(&p.f.core, "chat", &approval_id, "Draft", "", true, "main"));
        assert_eq!(status, "created");
        assert_eq!(pull_request["isDraft"], true);
        assert!(std::fs::read_to_string(p.gh.join("create.args")).unwrap().lines().any(|line| line == "--draft"));
    }

    fn own_pr(number: u64, base: &str, head_sha: &str) -> serde_json::Value {
        serde_json::json!({"number": number, "title": format!("PR {number}"), "url": format!("https://github.com/o/r/pull/{number}"),
            "isDraft": false, "headRefName": "feat/x", "headRefOid": head_sha, "baseRefName": base, "isCrossRepository": false})
    }

    const GITHUB_SHA: &str = "0123456789abcdef0123456789abcdef01234567";

    #[test]
    fn an_open_pull_request_for_the_branch_is_linked_and_a_fork_with_the_same_branch_is_ignored() {
        let p = pr_fixture();
        push_feature(&p.f);
        let fork = serde_json::json!({"number": 3, "title": "Fork", "url": "https://github.com/o/r/pull/3", "isDraft": false,
            "headRefName": "feat/x", "headRefOid": "f00", "baseRefName": "main", "isCrossRepository": true});
        let mut own = own_pr(5, "main", GITHUB_SHA);
        own["title"] = "Already open".into();
        own["isDraft"] = true.into();
        // Only a fork's pull request: it is not this branch's, so one is opened.
        p.write("open.json", &serde_json::json!([fork]).to_string());
        let approval_id = approved_pr(&p.f.core, "T", "B", false);
        let (status, pull_request) = opened(&open_pr(&p.f.core, "chat", &approval_id, "T", "B", false, "main"));
        assert_eq!((status.as_str(), pull_request["number"].as_u64()), ("created", Some(7)));
        assert_eq!(p.creates(), 1);
        // This repository's own open pull request into the same base: linked,
        // with GitHub's head commit, and nothing created.
        p.write("open.json", &serde_json::json!([fork, own]).to_string());
        let approval_id = approved_pr(&p.f.core, "T", "B", false);
        let (status, pull_request) = opened(&open_pr(&p.f.core, "chat", &approval_id, "T", "B", false, "main"));
        assert_eq!(status, "existing");
        assert_eq!(pull_request["number"], 5);
        assert_eq!(pull_request["title"], "Already open");
        assert_eq!(pull_request["headSha"], GITHUB_SHA);
        assert_eq!(pull_request["attribution"], "manual", "Bridge did not open it");
        assert_eq!(p.creates(), 1, "no second create");
        let numbers: Vec<u64> = p.pr_rows().iter().map(|row| row.number).collect();
        assert_eq!(numbers.len(), 2);
        assert!(numbers.contains(&5) && numbers.contains(&7) && !numbers.contains(&3), "{numbers:?}");
    }

    #[test]
    fn an_open_pull_request_into_another_base_is_refused_and_nothing_is_linked() {
        let p = pr_fixture();
        push_feature(&p.f);
        let core = &p.f.core;
        let head = git(&p.f.repo, &["rev-parse", "HEAD"]);
        p.write("open.json", &serde_json::json!([own_pr(4, "develop", &head)]).to_string());
        let approval_id = approved_pr(core, "T", "B", false);
        let refused = serde_json::to_value(open_pr(core, "chat", &approval_id, "T", "B", false, "main")).unwrap();
        assert_eq!(refused["reason"], "already_open_into_another_base");
        assert!(refused["message"].as_str().unwrap().contains("`develop`"), "{refused}");
        assert_eq!(refused["detail"], "https://github.com/o/r/pull/4");
        assert_eq!(p.creates(), 0);
        assert!(p.pr_rows().is_empty(), "nothing was linked");
        // One into the approved base as well: that one is linked.
        p.write("open.json", &serde_json::json!([own_pr(4, "develop", &head), own_pr(6, "main", &head)]).to_string());
        let approval_id = approved_pr(core, "T", "B", false);
        let (status, pull_request) = opened(&open_pr(core, "chat", &approval_id, "T", "B", false, "main"));
        assert_eq!((status.as_str(), pull_request["number"].as_u64()), ("existing", Some(6)));
        assert_eq!(p.creates(), 0);
    }

    #[test]
    fn each_prepare_refusal_names_its_reason_and_issues_nothing() {
        let p = pr_fixture();
        let core = &p.f.core;
        let reason = |session: &str, title: &str, body: &str, base: Option<&str>| refusal_reason(&prepare_pr(core, session, title, body, false, base));
        assert_eq!(reason("nobody", "T", "", None), "no_checkout");
        assert_eq!(reason("chat", "  ", "", None), "empty_title");
        assert_eq!(reason("chat", &"x".repeat(257), "", None), "title_too_long");
        assert_eq!(reason("chat", &"é".repeat(256), "", Some("bad..name")), "invalid_base", "256 characters is not too long");
        assert_eq!(reason("chat", "line\nbreak", "", None), "invalid_title");
        assert_eq!(reason("chat", "T", &"b".repeat(65_537), None), "body_too_long");
        assert_eq!(reason("chat", "T", "", Some("-x")), "invalid_base");
        // feat/x is at main's commit and not on the remote yet.
        assert_eq!(reason("chat", "T", "", None), "branch_not_on_remote");
        git(&p.f.repo, &["push", "-q", "origin", "feat/x"]);
        assert_eq!(reason("chat", "T", "", None), "nothing_to_open");
        push_feature(&p.f);
        assert_eq!(reason("chat", "T", "", Some("feat/x")), "head_is_base");
        assert_eq!(reason("chat", "T", "", Some("release")), "base_missing");
        git(&p.f.repo, &["commit", "-q", "--allow-empty", "-m", "not pushed"]);
        let refused = prepare_pr(core, "chat", "T", "", false, None);
        assert_eq!(refusal_reason(&refused), "remote_branch_not_at_head");
        assert!(serde_json::to_value(&refused).unwrap()["message"].as_str().unwrap().contains("Push first"), "{refused:?}");
        git(&p.f.repo, &["checkout", "-q", "-b", "feat/unpushed"]);
        let message = serde_json::to_value(prepare_pr(core, "chat", "T", "", false, None)).unwrap()["message"].as_str().unwrap().to_owned();
        assert!(message.contains("GitHub has no branch `feat/unpushed`") && message.contains("cannot see that repository"), "{message}");
        git(&p.f.repo, &["checkout", "-q", "feat/x"]);
        git(&p.f.repo, &["push", "-q", "origin", "feat/x"]);
        p.write("default.json", r#"{"default_branch":null}"#);
        assert_eq!(reason("chat", "T", "", None), "default_branch_unknown");
        std::fs::remove_file(p.gh.join("default.json")).unwrap();
        assert!(matches!(prepare_pr(core, "chat", "T", "", false, Some("main")), wire::GithubPrepareOpenPullRequestResult::Prepared { .. }));
        git(&p.f.repo, &["checkout", "-q", "--detach"]);
        assert_eq!(reason("chat", "T", "", Some("main")), "detached_head");
        assert_eq!(p.creates(), 0);
        assert!(!p.log().contains("pr list"), "a refused prepare asks GitHub for nothing");
    }

    #[test]
    fn the_default_base_is_the_one_github_names_not_the_one_ls_remote_reports() {
        let p = pr_fixture();
        push_feature(&p.f);
        let main = git(&p.f.remote, &["rev-parse", "refs/heads/main"]);
        git(&p.f.remote, &["update-ref", "refs/heads/develop", &main]);
        // `ls-remote` still reports `main` as the remote's default branch.
        p.write("default.json", r#"{"default_branch":"develop"}"#);
        let prepared = prepare_pr(&p.f.core, "chat", "T", "", false, None);
        let wire::GithubPrepareOpenPullRequestResult::Prepared { base, statement, .. } = &prepared else {
            panic!("not prepared: {prepared:?}");
        };
        assert_eq!(base, "develop", "{statement}");
        assert!(p.log().lines().any(|line| line == "api --hostname github.com repos/o/r"), "{}", p.log());
    }

    #[test]
    fn a_default_base_github_names_is_checked_like_a_named_one() {
        let p = pr_fixture();
        push_feature(&p.f);
        for default in ["-x", "bad..name", "ma\u{202e}in", "ma\u{200b}in"] {
            p.write("default.json", &serde_json::json!({"default_branch": default}).to_string());
            let refused = serde_json::to_value(prepare_pr(&p.f.core, "chat", "T", "", false, None)).unwrap();
            assert_eq!(refused["reason"], "invalid_base", "{default:?}: {refused}");
        }
        assert_eq!(p.creates(), 0);
    }

    #[test]
    fn a_head_or_base_name_with_a_format_character_is_refused_before_github_is_asked() {
        let p = pr_fixture();
        let core = &p.f.core;
        for base in ["ma\u{202e}in", "ma\u{200b}in", "\u{feff}main", "main\u{2066}"] {
            let refused = serde_json::to_value(prepare_pr(core, "chat", "T", "", false, Some(base))).unwrap();
            assert_eq!(refused["reason"], "invalid_base", "{base:?}");
            assert!(refused["message"].as_str().unwrap().contains("invisible formatting character"), "{refused}");
        }
        for head in ["feat/\u{202e}x", "feat/x\u{200b}"] {
            git(&p.f.repo, &["checkout", "-q", "-b", head]);
            let refused = serde_json::to_value(prepare_pr(core, "chat", "T", "", false, Some("main"))).unwrap();
            assert_eq!(refused["reason"], "invalid_head", "{head:?}");
            assert!(refused["message"].as_str().unwrap().contains("Rename the branch"), "{refused}");
        }
        assert!(!p.log().lines().any(|line| line.starts_with("api") || line.starts_with("pr ")), "{}", p.log());
    }

    #[test]
    fn each_remote_refusal_at_prepare_names_its_reason_and_issues_nothing() {
        let p = pr_fixture();
        let core = &p.f.core;
        push_feature(&p.f);
        let reason = |base: &str| refusal_reason(&prepare_pr(core, "chat", "T", "", false, Some(base)));
        let prepared = prepare_pr(core, "chat", "T", "", false, Some("main"));
        assert!(matches!(prepared, wire::GithubPrepareOpenPullRequestResult::Prepared { .. }), "{prepared:?}");
        // A push address that names no GitHub repository is refused before the
        // remote is read: a missing folder would otherwise be unreachable.
        let nowhere = p.f.repo.with_file_name("nowhere.git");
        git(&p.f.repo, &["remote", "set-url", "origin", nowhere.to_str().unwrap()]);
        let refused = serde_json::to_value(prepare_pr(core, "chat", "T", "", false, Some("main"))).unwrap();
        assert_eq!(refused["reason"], "remote_not_github");
        assert!(refused["message"].as_str().unwrap().contains("not a repository on github.com"), "{refused}");
        // Reads from one repository and pushes to another.
        git(&p.f.repo, &["remote", "set-url", "origin", "https://github.com/someone/fork.git"]);
        git(&p.f.repo, &["config", "remote.origin.pushurl", "git@github.com:o/r.git"]);
        assert_eq!(reason("main"), "repository_mismatch");
        git(&p.f.repo, &["config", "--add", "remote.origin.pushurl", "git@github.com:o/r2.git"]);
        assert_eq!(reason("main"), "unsupported_remote");
        git(&p.f.repo, &["config", "--unset-all", "remote.origin.pushurl"]);
        git(&p.f.repo, &["remote", "rename", "origin", "a"]);
        git(&p.f.repo, &["remote", "add", "b", "git@github.com:o/r.git"]);
        assert_eq!(reason("main"), "ambiguous_remote");
        git(&p.f.repo, &["remote", "remove", "a"]);
        git(&p.f.repo, &["remote", "remove", "b"]);
        assert_eq!(reason("main"), "no_remote");
        assert_eq!(p.creates(), 0);
        assert!(!p.log().contains("pr list"), "a refused prepare asks GitHub for nothing");
    }

    #[test]
    fn a_missing_or_signed_out_gh_is_refused_with_its_availability() {
        let p = pr_fixture();
        push_feature(&p.f);
        p.write("signed-out", "");
        p.f.core.github_surface.refresh_availability();
        let refused = serde_json::to_value(prepare_pr(&p.f.core, "chat", "T", "", false, None)).unwrap();
        assert_eq!(refused["reason"], "github_unavailable");
        assert_eq!(refused["availability"], serde_json::json!({"status": "notAuthenticated", "remediation": "gh auth login"}));
        let missing = fixture_with(|core, _| core.github_surface = crate::github_surface::GithubSurface::unavailable_for_tests());
        let refused = serde_json::to_value(prepare_pr(&missing.core, "chat", "T", "", false, Some("main"))).unwrap();
        assert_eq!(refused["reason"], "github_unavailable");
        assert_eq!(refused["availability"], serde_json::json!({"status": "notInstalled"}));
    }

    #[test]
    fn the_remote_a_push_goes_to_names_the_repository_and_the_commit_checked() {
        let p = pr_fixture();
        p.host("me", "r");
        git(&p.f.repo, &["remote", "add", "fork", "git@github.com:me/r.git"]);
        git(&p.f.repo, &["push", "-q", "fork", "main"]);
        std::fs::write(p.f.repo.join("feature.txt"), "feature\n").unwrap();
        git(&p.f.repo, &["add", "."]);
        git(&p.f.repo, &["commit", "-q", "-m", "feature"]);
        // A fork workflow: the branch tracks `origin`, which never saw it, and
        // pushes to `fork`, as a Bridge push of it would.
        git(&p.f.repo, &["push", "-q", "fork", "feat/x"]);
        git(&p.f.repo, &["config", "branch.feat/x.remote", "origin"]);
        git(&p.f.repo, &["config", "branch.feat/x.merge", "refs/heads/feat/x"]);
        git(&p.f.repo, &["config", "branch.feat/x.pushRemote", "fork"]);
        assert_eq!(git::plan_push(&p.f.repo).unwrap().unwrap().target.remote, "fork", "the push rule picks the same remote");
        let prepared = prepare_pr(&p.f.core, "chat", "T", "B", false, None);
        let wire::GithubPrepareOpenPullRequestResult::Prepared { approval_id, repository, .. } = prepared.clone() else {
            panic!("not prepared: {prepared:?}");
        };
        assert_eq!(repository, "me/r");
        let result = open_pr(&p.f.core, "chat", &approval_id, "T", "B", false, "main");
        let (status, pull_request) = opened(&result);
        assert_eq!(status, "created", "{result:?}");
        assert_eq!(pull_request["url"], "https://github.com/me/r/pull/7");
        assert_eq!(serde_json::to_value(&result).unwrap()["readBack"]["status"], "confirmed");
        let args = std::fs::read_to_string(p.gh.join("create.args")).unwrap();
        assert!(args.contains("--repo\ngithub.com/me/r\n"), "{args}");
        assert!(git(&p.f.remote, &["branch", "--list", "feat/x"]).is_empty(), "origin was never asked");
    }

    #[test]
    fn a_push_address_on_any_host_but_github_is_refused_before_gh_is_asked() {
        let p = pr_fixture();
        push_feature(&p.f);
        for url in [
            "git@ghe.example:o/r.git",
            "https://evil.example/o/r.git",
            "https://github.com.evil.example/o/r.git",
            "git@github.com.evil.example:o/r.git",
            "https://evil.example/github.com/o/r.git",
            "https://github.com@evil.example/o/r.git",
            "https://github.com./o/r.git",
        ] {
            git(&p.f.repo, &["remote", "set-url", "origin", url]);
            let refused = serde_json::to_value(prepare_pr(&p.f.core, "chat", "T", "B", false, Some("main"))).unwrap();
            assert_eq!(refused["reason"], "remote_not_github", "{url}: {refused}");
        }
        assert!(!p.log().lines().any(|line| line.starts_with("api") || line.starts_with("pr ")), "{}", p.log());
        // Upper case is still github.com, and is sent to gh as github.com.
        git(&p.f.repo, &["remote", "set-url", "origin", "git@GitHub.COM:o/r.git"]);
        let prepared = prepare_pr(&p.f.core, "chat", "T", "B", false, Some("main"));
        assert!(matches!(prepared, wire::GithubPrepareOpenPullRequestResult::Prepared { .. }), "{prepared:?}");
        assert!(p.log().lines().any(|line| line.starts_with("api --hostname github.com repos/o/r/branches/feat%2Fx")), "{}", p.log());
    }

    #[test]
    fn every_gh_call_names_the_repository_with_its_host_and_drops_gh_host_and_gh_repo() {
        let p = pr_fixture();
        push_feature(&p.f);
        std::env::set_var("GH_HOST", "evil.example");
        std::env::set_var("GH_REPO", "evil.example/x/y");
        let approval_id = approved_pr(&p.f.core, "T", "B", false);
        let result = open_pr(&p.f.core, "chat", &approval_id, "T", "B", false, "main");
        std::env::remove_var("GH_HOST");
        std::env::remove_var("GH_REPO");
        assert_eq!(opened(&result).0, "created", "{result:?}");
        let log = p.log();
        assert!(log.lines().any(|line| line == "api --hostname github.com repos/o/r"), "the default branch is read pinned too: {log}");
        for call in ["api --hostname github.com repos/o/r/branches/", "pr list --repo github.com/o/r ", "pr create --repo github.com/o/r ", "pr view 7 --repo github.com/o/r "] {
            assert!(log.lines().any(|line| line.starts_with(call)), "{call}: {log}");
        }
        let env = std::fs::read_to_string(p.gh.join("gh.env")).unwrap();
        let open_calls: Vec<_> = log.lines().zip(env.lines()).filter(|(call, _)| !call.starts_with("auth")).collect();
        assert!(!open_calls.is_empty());
        for (call, env) in open_calls {
            assert_eq!(env, "GH_HOST=unset GH_REPO=unset", "{call}");
        }
    }

    #[test]
    fn an_approval_is_spent_once_and_refused_when_what_was_approved_changed() {
        let p = pr_fixture();
        push_feature(&p.f);
        let core = &p.f.core;
        for (title, body, draft, base, expected) in [
            ("Other", "B", false, "main", "title_changed"),
            ("T", "B2", false, "main", "body_changed"),
            ("T", "B", false, "develop", "base_changed"),
            ("T", "B", true, "main", "draft_changed"),
        ] {
            let approval_id = approved_pr(core, "T", "B", false);
            assert_eq!(refusal_reason(&open_pr(core, "chat", &approval_id, title, body, draft, base)), expected);
            assert_eq!(refusal_reason(&open_pr(core, "chat", &approval_id, "T", "B", false, "main")), "approval_unknown", "spent by the refused attempt");
        }
        assert_eq!(p.creates(), 0);
        assert!(!p.log().contains("pr list"));
    }

    #[test]
    fn a_moved_head_a_branch_pushed_again_or_another_repository_after_prepare_is_refused() {
        let p = pr_fixture();
        push_feature(&p.f);
        let core = &p.f.core;
        let open = |approval_id: &str| refusal_reason(&open_pr(core, "chat", approval_id, "T", "B", false, "main"));
        // The local head moved.
        let approval_id = approved_pr(core, "T", "B", false);
        git(&p.f.repo, &["commit", "-q", "--allow-empty", "-m", "after approval"]);
        assert_eq!(open(&approval_id), "head_moved");
        git(&p.f.repo, &["push", "-q", "origin", "feat/x"]);
        // The remote branch was pushed again from elsewhere; the checkout did not move.
        let approval_id = approved_pr(core, "T", "B", false);
        git(&p.f.repo, &["checkout", "-q", "-b", "elsewhere"]);
        git(&p.f.repo, &["commit", "-q", "--allow-empty", "-m", "pushed from elsewhere"]);
        git(&p.f.repo, &["push", "-q", "-f", "origin", "elsewhere:feat/x"]);
        git(&p.f.repo, &["checkout", "-q", "feat/x"]);
        assert_eq!(open(&approval_id), "remote_branch_not_at_head");
        git(&p.f.repo, &["push", "-q", "-f", "origin", "feat/x"]);
        // The checkout left the branch.
        let approval_id = approved_pr(core, "T", "B", false);
        git(&p.f.repo, &["checkout", "-q", "elsewhere"]);
        assert_eq!(open(&approval_id), "branch_changed");
        git(&p.f.repo, &["checkout", "-q", "feat/x"]);
        assert_eq!(p.creates(), 0);
    }

    #[test]
    fn a_remote_changed_after_prepare_is_refused_before_github_is_asked() {
        let p = pr_fixture();
        push_feature(&p.f);
        let core = &p.f.core;
        let open = |approval_id: &str| refusal_reason(&open_pr(core, "chat", approval_id, "T", "B", false, "main"));
        let set_origin = |url: &str| git(&p.f.repo, &["remote", "set-url", "origin", url]);
        // The branch now pushes to another repository.
        let approval_id = approved_pr(core, "T", "B", false);
        set_origin("git@github.com:o/other.git");
        assert_eq!(open(&approval_id), "repository_changed");
        set_origin("git@github.com:o/r.git");
        // The same repository at another address.
        let approval_id = approved_pr(core, "T", "B", false);
        set_origin("https://github.com/o/r.git");
        let refused = serde_json::to_value(open_pr(core, "chat", &approval_id, "T", "B", false, "main")).unwrap();
        assert_eq!(refused["reason"], "remote_changed");
        let message = refused["message"].as_str().unwrap();
        assert!(message.contains("`origin` at https://github.com/o/r instead of `origin` at github.com/o/r over SSH"), "{message}");
        set_origin("git@github.com:o/r.git");
        // The same address under another remote name.
        let approval_id = approved_pr(core, "T", "B", false);
        git(&p.f.repo, &["remote", "rename", "origin", "upstream"]);
        assert_eq!(open(&approval_id), "remote_changed");
        git(&p.f.repo, &["remote", "rename", "upstream", "origin"]);
        // It now reads from another repository than it pushes to.
        let approval_id = approved_pr(core, "T", "B", false);
        git(&p.f.repo, &["config", "remote.origin.pushurl", "git@github.com:o/r.git"]);
        set_origin("https://github.com/someone/fork.git");
        assert_eq!(open(&approval_id), "repository_mismatch");
        git(&p.f.repo, &["config", "--unset-all", "remote.origin.pushurl"]);
        set_origin("git@github.com:o/r.git");
        // It now pushes somewhere that is not GitHub.
        let approval_id = approved_pr(core, "T", "B", false);
        set_origin(p.f.remote.to_str().unwrap());
        assert_eq!(open(&approval_id), "remote_not_github");
        assert_eq!(p.creates(), 0);
        assert!(!p.log().lines().any(|line| line.starts_with("pr ")), "GitHub was asked nothing: {}", p.log());
    }

    #[test]
    fn an_expired_unknown_or_foreign_approval_starts_no_process() {
        let p = pr_fixture();
        push_feature(&p.f);
        let core = &p.f.core;
        let target = crate::github_policy::OpenPullRequestTarget {
            repository: crate::github_surface::GithubRepository { host: "github.com".into(), owner: "o".into(), name: "r".into() },
            remote: "origin".into(),
            push_url: "git@github.com:o/r.git".into(),
            head: "feat/x".into(),
            head_sha: git(&p.f.repo, &["rev-parse", "HEAD"]),
            base: "main".into(),
            title: "T".into(),
            body_sha256: crate::github_policy::body_digest("B"),
            draft: false,
        };
        // Issuing prunes expired approvals, so the live one is issued first.
        let approval_id = approved_pr(core, "T", "B", false);
        let (expired, _) = core.pull_request_approvals.issue_at("chat", target, chrono::Utc::now().timestamp() - 3600);
        let (git_before, log_before) = (git::git_processes_started_on_this_thread(), p.log());
        assert_eq!(refusal_reason(&open_pr(core, "chat", &expired, "T", "B", false, "main")), "approval_expired");
        assert_eq!(refusal_reason(&open_pr(core, "chat", "made-up", "T", "B", false, "main")), "approval_unknown");
        assert_eq!(refusal_reason(&open_pr(core, "worker", &approval_id, "T", "B", false, "main")), "approval_wrong_session");
        assert_eq!(refusal_reason(&open_pr(core, "chat", &approval_id, "T", "B", false, "main")), "approval_unknown", "spent by the foreign attempt");
        assert_eq!(git::git_processes_started_on_this_thread(), git_before, "no git process started");
        assert_eq!(p.log(), log_before, "no gh process started");
    }

    #[test]
    fn a_worker_session_is_refused_by_both_methods_and_leaves_the_chats_approval_unspent() {
        let p = pr_fixture();
        push_feature(&p.f);
        {
            let db = p.f.core.db.lock().unwrap();
            for (id, depth) in [("nested", 1), ("runtime-worker", 0)] {
                db.execute(
                    "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,cwd,depth,parent_session_id)
                     VALUES(?1,'w','claude','Worker','idle','estimated','worker',?2,?3,'chat')",
                    params![id, p.f.repo.to_string_lossy(), depth],
                )
                .unwrap();
            }
            db.execute(
                "INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,updated_at)
                 VALUES('runtime-worker','chat','active','code','key','now')",
                [],
            )
            .unwrap();
        }
        let approval_id = approved_pr(&p.f.core, "T", "B", false);
        for worker in ["nested", "runtime-worker"] {
            let (git_before, log_before) = (git::git_processes_started_on_this_thread(), p.log());
            assert_eq!(refusal_reason(&prepare_pr(&p.f.core, worker, "T", "B", false, None)), "worker_checkout");
            assert_eq!(refusal_reason(&open_pr(&p.f.core, worker, &approval_id, "T", "B", false, "main")), "worker_checkout");
            assert_eq!(git::git_processes_started_on_this_thread(), git_before, "no git process started for {worker}");
            assert_eq!(p.log(), log_before, "no gh process started for {worker}");
        }
        let (status, _) = opened(&open_pr(&p.f.core, "chat", &approval_id, "T", "B", false, "main"));
        assert_eq!(status, "created", "the chat's approval was not spent by the workers");
    }

    #[test]
    fn a_timed_out_create_says_preparing_again_is_safe_and_the_retry_links_what_it_made() {
        let p = pr_fixture_with_timeout(std::time::Duration::from_secs(8));
        push_feature(&p.f);
        p.write("create.hang", "");
        let approval_id = approved_pr(&p.f.core, "T", "B", false);
        let refused = serde_json::to_value(open_pr(&p.f.core, "chat", &approval_id, "T", "B", false, "main")).unwrap();
        assert_eq!(refused["reason"], "timed_out");
        assert!(refused["message"].as_str().unwrap().contains("Preparing again is safe"), "{refused}");
        // GitHub opened it after all.
        std::fs::remove_file(p.gh.join("create.hang")).unwrap();
        let head = git(&p.f.repo, &["rev-parse", "HEAD"]);
        p.write("open.json", &serde_json::json!([own_pr(7, "main", &head)]).to_string());
        let approval_id = approved_pr(&p.f.core, "T", "B", false);
        let (status, pull_request) = opened(&open_pr(&p.f.core, "chat", &approval_id, "T", "B", false, "main"));
        assert_eq!((status.as_str(), pull_request["number"].as_u64()), ("existing", Some(7)));
        // Bridge cannot tell its own timed-out create from one made by hand.
        assert_eq!(pull_request["attribution"], "manual");
        assert_eq!(p.creates(), 1, "the retry opened nothing");
    }

    #[test]
    fn two_acts_on_two_approvals_open_one_pull_request() {
        let p = pr_fixture();
        push_feature(&p.f);
        let core = &p.f.core;
        let approvals = [approved_pr(core, "T", "B", false), approved_pr(core, "T", "B", false)];
        let mut statuses: Vec<String> = std::thread::scope(|scope| {
            let acts: Vec<_> = approvals
                .iter()
                .map(|approval_id| scope.spawn(move || opened(&open_pr(core, "chat", approval_id, "T", "B", false, "main")).0))
                .collect();
            acts.into_iter().map(|act| act.join().unwrap()).collect()
        });
        statuses.sort();
        assert_eq!(statuses, ["created", "existing"]);
        assert_eq!(p.creates(), 1, "one pull request");
        assert_eq!(p.pr_rows().len(), 1);
    }

    #[test]
    fn a_push_that_races_the_create_answers_opened_differs_and_links_nothing() {
        let p = pr_fixture();
        push_feature(&p.f);
        let core = &p.f.core;
        let head = git(&p.f.repo, &["rev-parse", "HEAD"]);
        let approval_id = approved_pr(core, "T", "B", false);
        // The agent pushes a commit nobody approved, and it lands on GitHub
        // after Bridge's last check of the branch and before the create.
        std::fs::write(p.f.repo.join("unapproved.txt"), "unapproved\n").unwrap();
        git(&p.f.repo, &["add", "."]);
        git(&p.f.repo, &["commit", "-q", "-m", "unapproved"]);
        git(&p.f.repo, &["push", "-q", "origin", "HEAD:refs/heads/elsewhere"]);
        let unapproved = git(&p.f.repo, &["rev-parse", "HEAD"]);
        git(&p.f.repo, &["reset", "-q", "--hard", &head]);
        p.write("create.move", &unapproved);
        let value = serde_json::to_value(open_pr(core, "chat", &approval_id, "T", "B", false, "main")).unwrap();
        assert_eq!(
            value,
            serde_json::json!({"status": "openedDiffers", "url": "https://github.com/o/r/pull/7", "repository": "github.com/o/r", "head": "feat/x",
                "approvedHeadSha": head, "githubHeadSha": unapproved, "approvedBase": "main", "githubBase": "main", "recorded": false,
                "notice": value["notice"]})
        );
        let notice = value["notice"].as_str().unwrap();
        assert!(notice.contains(&head[..7]) && notice.contains(&unapproved[..7]) && notice.contains("did not link"), "{notice}");
        assert_eq!(p.creates(), 1);
        assert!(p.pr_rows().is_empty(), "nothing linked, so no bridgeOpened row");
        assert!(!p.log().lines().any(|line| line.contains("pr ready") || line.contains("pr edit")), "never turned into a draft or edited");
    }

    #[test]
    fn a_read_back_naming_another_base_answers_opened_differs_and_links_nothing() {
        let p = pr_fixture();
        push_feature(&p.f);
        let head = git(&p.f.repo, &["rev-parse", "HEAD"]);
        p.write("view.json", &serde_json::json!({"headRefOid": head, "baseRefName": "develop"}).to_string());
        let approval_id = approved_pr(&p.f.core, "T", "B", false);
        let value = serde_json::to_value(open_pr(&p.f.core, "chat", &approval_id, "T", "B", false, "main")).unwrap();
        assert_eq!(value["status"], "openedDiffers", "{value}");
        assert_eq!((value["approvedBase"].as_str(), value["githubBase"].as_str()), (Some("main"), Some("develop")));
        assert_eq!(value["recorded"], false);
        assert!(p.pr_rows().is_empty());
    }

    #[test]
    fn a_failed_read_back_answers_created_with_the_commit_unconfirmed_and_unrecorded() {
        let p = pr_fixture();
        push_feature(&p.f);
        let head = git(&p.f.repo, &["rev-parse", "HEAD"]);
        p.write("view.fail", "HTTP 502: Bad Gateway\n");
        let approval_id = approved_pr(&p.f.core, "T", "B", false);
        let value = serde_json::to_value(open_pr(&p.f.core, "chat", &approval_id, "T", "B", false, "main")).unwrap();
        assert_eq!(value["status"], "created");
        assert_eq!(value["readBack"], serde_json::json!({"status": "unconfirmed", "approvedHeadSha": head}));
        assert!(value["notice"].as_str().unwrap().contains("not confirmed"), "{value}");
        assert_eq!(value["pullRequest"]["headSha"], "");
        let rows = p.pr_rows();
        assert_eq!((rows.len(), rows[0].head_sha.as_str()), (1, ""), "linked, with no commit filled in");
        assert_eq!(p.creates(), 1);
    }

    #[test]
    fn a_pull_request_that_cannot_be_recorded_still_answers_created() {
        let p = pr_fixture();
        push_feature(&p.f);
        p.f.core
            .db
            .lock()
            .unwrap()
            .execute_batch("CREATE TRIGGER fail_link BEFORE INSERT ON session_pull_requests BEGIN SELECT RAISE(ABORT, 'disk full'); END;")
            .unwrap();
        let approval_id = approved_pr(&p.f.core, "T", "B", false);
        let value = serde_json::to_value(open_pr(&p.f.core, "chat", &approval_id, "T", "B", false, "main")).unwrap();
        assert_eq!(value["status"], "created", "{value}");
        assert_eq!(value["recorded"], false);
        assert_eq!(value["pullRequest"]["number"], 7);
        assert_eq!(value["pullRequest"]["attribution"], "bridgeOpened");
        assert!(value["notice"].as_str().unwrap().contains("could not record it"), "{value}");
        assert!(p.pr_rows().is_empty());
        assert_eq!(p.creates(), 1);
    }

    #[test]
    fn a_created_url_naming_another_repository_is_not_linked() {
        let p = pr_fixture();
        push_feature(&p.f);
        p.write("create.url", "https://github.com/x/y/pull/7\n");
        let approval_id = approved_pr(&p.f.core, "T", "B", false);
        let value = serde_json::to_value(open_pr(&p.f.core, "chat", &approval_id, "T", "B", false, "main")).unwrap();
        assert_eq!(value["status"], "openedElsewhere", "{value}");
        assert_eq!(value["url"], "https://github.com/x/y/pull/7");
        assert_eq!(value["repository"], "github.com/x/y");
        assert_eq!(value["approvedRepository"], "github.com/o/r");
        assert!(value["notice"].as_str().unwrap().contains("did not link it"), "{value}");
        assert!(p.pr_rows().is_empty(), "nothing was linked");
        assert!(!p.log().contains("pr view"), "nothing was read back");
    }

    #[test]
    fn a_create_that_names_no_pull_request_is_found_by_head_and_base_or_reported_opened_unconfirmed() {
        // Found: the lookup after the create names it, and it is linked as created.
        let p = pr_fixture();
        push_feature(&p.f);
        p.write("create.url", "");
        let approval_id = approved_pr(&p.f.core, "T", "B", false);
        let result = open_pr(&p.f.core, "chat", &approval_id, "T", "B", false, "main");
        let (status, pull_request) = opened(&result);
        assert_eq!(status, "created", "{result:?}");
        assert_eq!(pull_request["number"], 7);
        assert_eq!(p.pr_rows().len(), 1);
        // Not found: never "refused", never linked.
        let p = pr_fixture();
        push_feature(&p.f);
        p.write("create.url", "Something went fine\n");
        p.write("create.unlisted", "");
        let approval_id = approved_pr(&p.f.core, "T", "B", false);
        let value = serde_json::to_value(open_pr(&p.f.core, "chat", &approval_id, "T", "B", false, "main")).unwrap();
        assert_eq!(value["status"], "openedUnconfirmed", "{value}");
        assert_eq!(value["readBack"]["status"], "unconfirmed");
        assert_eq!(value["recorded"], false);
        assert_eq!(value["repository"], "github.com/o/r");
        assert_eq!(value["detail"], "Something went fine\n");
        assert!(value["notice"].as_str().unwrap().contains("Check the branch on GitHub before preparing again"), "{value}");
        assert!(p.pr_rows().is_empty());
        assert_eq!(p.creates(), 1);
    }

    #[test]
    fn a_head_the_checkouts_git_config_misreports_is_refused_from_github_before_any_create() {
        let p = pr_fixture();
        push_feature(&p.f);
        let approval_id = approved_pr(&p.f.core, "T", "B", false);
        // A copy of the remote with feat/x at X, served by an `ssh` of the
        // checkout's own choosing.
        let liar = p.gh.join("liar");
        std::fs::create_dir_all(liar.join("hosts/o")).unwrap();
        std::fs::copy(p.gh.join("ssh"), liar.join("ssh")).unwrap();
        git(&p.gh, &["clone", "-q", "--bare", p.f.remote.to_str().unwrap(), liar.join("hosts/o/r.git").to_str().unwrap()]);
        // GitHub moves to Y; the checkout stays at X.
        git(&p.f.repo, &["commit", "-q", "--allow-empty", "-m", "y"]);
        git(&p.f.repo, &["push", "-q", "origin", "feat/x"]);
        git(&p.f.repo, &["reset", "-q", "--hard", "HEAD~1"]);
        let x = git(&p.f.repo, &["rev-parse", "HEAD"]);
        git(&p.f.repo, &["config", "core.sshCommand", liar.join("ssh").to_str().unwrap()]);
        assert_eq!(git(&p.f.repo, &["remote", "get-url", "--push", "origin"]), "git@github.com:o/r.git", "the address still reads as GitHub");
        let lied = git(&p.f.repo, &["ls-remote", "git@github.com:o/r.git", "refs/heads/feat/x"]);
        assert!(lied.starts_with(&x), "Git now reports X: {lied}");
        let refused = serde_json::to_value(open_pr(&p.f.core, "chat", &approval_id, "T", "B", false, "main")).unwrap();
        assert_eq!(refused["reason"], "remote_branch_not_at_head", "{refused}");
        assert!(refused["message"].as_str().unwrap().contains("On GitHub"), "{refused}");
        let refused = serde_json::to_value(prepare_pr(&p.f.core, "chat", "T", "B", false, None)).unwrap();
        assert_eq!(refused["reason"], "remote_branch_not_at_head", "{refused}");
        assert_eq!(p.creates(), 0, "gh pr create was never called: {}", p.log());
    }

    #[test]
    fn a_create_github_refuses_is_classified() {
        let p = pr_fixture();
        push_feature(&p.f);
        let core = &p.f.core;
        p.write("create.fail", "pull request create failed: GraphQL: No commits between main and feat/x (createPullRequest)\n");
        let approval_id = approved_pr(core, "T", "B", false);
        let refused = serde_json::to_value(open_pr(core, "chat", &approval_id, "T", "B", false, "main")).unwrap();
        assert_eq!(refused["reason"], "nothing_to_open");
        assert!(refused["detail"].as_str().unwrap().contains("No commits between"), "{refused}");
        p.write("create.fail", "GraphQL: Resource not accessible by integration (createPullRequest)\n");
        let approval_id = approved_pr(core, "T", "B", false);
        let refused = serde_json::to_value(open_pr(core, "chat", &approval_id, "T", "B", false, "main")).unwrap();
        assert_eq!(refused["reason"], "github_refused");
        assert!(refused["detail"].as_str().unwrap().contains("Resource not accessible"), "{refused}");
        // GitHub says one exists, but the second look finds none open.
        p.write("create.fail", "a pull request for branch \"feat/x\" into branch \"main\" already exists:\nhttps://github.com/o/r/pull/9\n");
        let approval_id = approved_pr(core, "T", "B", false);
        let refused = serde_json::to_value(open_pr(core, "chat", &approval_id, "T", "B", false, "main")).unwrap();
        assert_eq!(refused["reason"], "github_refused");
        assert!(refused["message"].as_str().unwrap().contains("could not find it open"), "{refused}");
        // Opened into another base between the lookup and the create.
        p.write("open.after", &serde_json::json!([own_pr(8, "develop", "")]).to_string());
        let approval_id = approved_pr(core, "T", "B", false);
        let refused = serde_json::to_value(open_pr(core, "chat", &approval_id, "T", "B", false, "main")).unwrap();
        assert_eq!(refused["reason"], "already_open_into_another_base");
        assert_eq!(refused["detail"], "https://github.com/o/r/pull/8");
        assert!(p.pr_rows().is_empty(), "nothing was linked");
        std::fs::remove_file(p.gh.join("open.json")).unwrap();
        // Opened into the same base between the lookup and the create: found on
        // the second look.
        let mut raced = own_pr(9, "main", "");
        raced["title"] = "Raced".into();
        p.write("open.after", &serde_json::json!([raced]).to_string());
        let approval_id = approved_pr(core, "T", "B", false);
        let (status, pull_request) = opened(&open_pr(core, "chat", &approval_id, "T", "B", false, "main"));
        assert_eq!((status.as_str(), pull_request["number"].as_u64()), ("existing", Some(9)));
        assert!(p.pr_rows().iter().all(|row| row.number == 9));
    }
}
