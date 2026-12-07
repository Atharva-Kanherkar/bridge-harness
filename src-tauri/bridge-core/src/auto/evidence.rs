//! Host-side evidence collection for unattended Auto sandbox runs.
//!
//! Bridge collects, scrubs, hashes, and records agent-provided evidence under
//! `<data_dir>/auto-artifacts/<run_id>/`. Bridge NEVER parses evidence contents
//! to judge pass/fail, NEVER fails a run because of missing/failed evidence,
//! NEVER emits `CompletionVerdict::Verified`, and NEVER mutates
//! `completion_allows_ready`.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use bridge_protocol::messages::{AutoGoalSpec, DeliverableKind, EvidenceKind};
use serde::{Deserialize, Serialize};

use super::toolchain::ToolchainLedger;
use crate::completion::{CheckRun, CheckStatus, EvalKind};
use crate::factory::canonical::{canonical_json, sha256_hex};
use crate::factory::sandbox::{
    is_contained_path, Redactor, SandboxError, SandboxHandle, SandboxProvider,
};

/// Workspace-relative path where the agent writes its evidence manifest.
pub const AGENT_MANIFEST_PATH: &str = ".bridge/evidence/manifest.json";
/// Host-written canonical manifest filename inside `<data_dir>/auto-artifacts/<run_id>/`.
pub const HOST_MANIFEST_NAME: &str = "evidence-manifest.json";
/// Host-written toolchain diff ledger filename inside the artifact bundle.
pub const TOOLCHAIN_LEDGER_NAME: &str = "toolchain-ledger.json";
/// Default streaming export ceiling (10 GiB) for oversized files (>50 MiB).
pub const DEFAULT_EXPORT_MAX_BYTES: u64 = 10 * 1024 * 1024 * 1024;
/// Default cumulative per-run byte budget across `<data_dir>/auto-artifacts/<run_id>/`.
pub const DEFAULT_RUN_ARTIFACT_BUDGET_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Subdirectory under `<data_dir>` holding Auto evidence bundles.
pub const AUTO_ARTIFACTS_DIR: &str = "auto-artifacts";
/// Fixed provenance label placed on every host evidence manifest.
pub const REPORTED_BY_AGENT: &str = "agent";

/// Status reported by the agent inside `.bridge/evidence/manifest.json`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentEvidenceStatus {
    Passed,
    Failed,
    NotRun,
}

/// One item in the agent-authored `.bridge/evidence/manifest.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentEvidenceItem {
    #[serde(alias = "requestId")]
    pub request_id: String,
    pub kind: EvidenceKind,
    #[serde(default)]
    pub paths: Vec<String>,
    #[serde(default)]
    pub summary: Option<String>,
    pub status: AgentEvidenceStatus,
    #[serde(default)]
    pub command: Option<String>,
}

/// Agent-authored evidence manifest written inside the sandbox workspace.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentEvidenceManifest {
    #[serde(default)]
    pub items: Vec<AgentEvidenceItem>,
    #[serde(default)]
    pub notes: Option<String>,
}

/// Status stored on the host-canonical `evidence-manifest.json`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostEvidenceStatus {
    Passed,
    Failed,
    NotRun,
    NotProvided,
}

impl HostEvidenceStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Passed => "passed",
            Self::Failed => "failed",
            Self::NotRun => "not_run",
            Self::NotProvided => "not_provided",
        }
    }
}

/// One host-collected, scrubbed, and SHA-256-hashed evidence file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectedEvidenceFile {
    /// Original workspace-relative path (or host ledger filename).
    pub path: String,
    /// Relative path inside `<data_dir>/auto-artifacts/<run_id>/`.
    pub stored_path: String,
    /// Host-computed SHA-256 hex digest of the stored bytes.
    pub sha256: String,
    pub bytes: u64,
    pub redactions: usize,
}

/// One evidence item recorded in `evidence-manifest.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostEvidenceItem {
    pub request_id: String,
    pub kind: EvidenceKind,
    pub status: HostEvidenceStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default)]
    pub files: Vec<CollectedEvidenceFile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Deliverable record captured in `evidence-manifest.json`. Non-git
/// deliverables (`in_git == false`) carry their host-computed digest and path
/// under `deliverables/`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostDeliverableRecord {
    pub id: String,
    pub kind: DeliverableKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub in_git: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stored_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Canonical host manifest written to
/// `<data_dir>/auto-artifacts/<run_id>/evidence-manifest.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostEvidenceManifest {
    pub run_id: String,
    pub base: String,
    pub head: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox_digest: Option<String>,
    pub ledger_digest: String,
    /// Always `"agent"` so callers distinguish agent-reported evidence from
    /// Bridge-executed verification.
    pub reported_by: String,
    pub items: Vec<HostEvidenceItem>,
    pub deliverables: Vec<HostDeliverableRecord>,
    #[serde(default)]
    pub notes: Vec<String>,
}

/// Inputs to [`collect_evidence`].
pub struct CollectEvidenceParams<'a> {
    pub data_dir: &'a Path,
    pub run_id: &'a str,
    pub harness_id: &'a str,
    pub base: &'a str,
    pub head: &'a str,
    pub goal_spec: &'a AutoGoalSpec,
    pub ledger: &'a ToolchainLedger,
    pub redactor: &'a Redactor,
    pub export_max_bytes: u64,
    /// Cumulative per-run byte cap across `<data_dir>/auto-artifacts/<run_id>/`.
    /// When `0`, defaults to [`DEFAULT_RUN_ARTIFACT_BUDGET_BYTES`].
    pub run_budget_bytes: u64,
}

/// Output of [`collect_evidence`].
#[derive(Debug, Clone)]
pub struct EvidenceCollectionResult {
    pub bundle_dir: PathBuf,
    pub manifest_path: PathBuf,
    pub manifest_sha256: String,
    pub manifest: HostEvidenceManifest,
    pub check_runs: Vec<CheckRun>,
}

fn valid_run_id(run_id: &str) -> bool {
    is_contained_path(run_id) && !run_id.contains('/')
}

/// Removes `<data_dir>/auto-artifacts/<run_id>` for each safe `run_id` that
/// exists on disk. Returns the number of directories removed. Unsafe IDs (path
/// traversal / slashes) are silently skipped.
pub fn prune_run_artifacts(data_dir: &Path, run_ids: &[String]) -> usize {
    let base = data_dir.join(AUTO_ARTIFACTS_DIR);
    let mut removed = 0usize;
    for run_id in run_ids {
        if !valid_run_id(run_id) {
            continue;
        }
        let dir = base.join(run_id);
        if dir.is_dir() && std::fs::remove_dir_all(&dir).is_ok() {
            removed += 1;
        }
    }
    removed
}

struct ArtifactBudget {
    limit: u64,
    used: u64,
}

impl ArtifactBudget {
    fn new(limit: u64) -> Self {
        Self { limit, used: 0 }
    }

    fn remaining(&self) -> u64 {
        self.limit.saturating_sub(self.used)
    }

    fn try_consume(&mut self, bytes: u64, rel: &str) -> Result<(), String> {
        let next = self.used.saturating_add(bytes);
        if next > self.limit {
            return Err(format!(
                "Skipped `{rel}`: per-run artifact byte budget ({} bytes) exceeded ({} remaining).",
                self.limit,
                self.remaining(),
            ));
        }
        self.used = next;
        Ok(())
    }
}

/// Collects `.bridge/evidence/manifest.json`, referenced evidence files, the
/// host-built [`ToolchainLedger`], and any `in_git == false` deliverables into
/// `<data_dir>/auto-artifacts/<run_id>/`.
///
/// Missing manifests, invalid JSON, missing files, path escapes, or failed
/// agent-reported statuses never fail this function: they are recorded as
/// `not_provided` (or kept as `failed`) with explanatory notes.
pub fn collect_evidence(
    provider: &dyn SandboxProvider,
    handle: &SandboxHandle,
    params: &CollectEvidenceParams<'_>,
) -> Result<EvidenceCollectionResult, SandboxError> {
    if !valid_run_id(params.run_id) {
        return Err(SandboxError::invalid(
            "invalid_run_id",
            format!("`{}` is not a safe run identifier.", params.run_id),
        ));
    }
    let export_max_bytes = if params.export_max_bytes == 0 {
        DEFAULT_EXPORT_MAX_BYTES
    } else {
        params.export_max_bytes
    };
    let run_budget_bytes = if params.run_budget_bytes == 0 {
        DEFAULT_RUN_ARTIFACT_BUDGET_BYTES
    } else {
        params.run_budget_bytes
    };
    let mut budget = ArtifactBudget::new(run_budget_bytes);

    let bundle_dir = params.data_dir.join(AUTO_ARTIFACTS_DIR).join(params.run_id);
    std::fs::create_dir_all(&bundle_dir)
        .map_err(|error| SandboxError::Runtime(format!("create {}: {error}", bundle_dir.display())))?;

    // Write the canonical host toolchain ledger first.
    let ledger_json_raw = canonical_json(&serde_json::to_value(params.ledger).unwrap_or_default());
    let (ledger_json, ledger_redactions) = params.redactor.text(&ledger_json_raw);
    let ledger_bytes = ledger_json.as_bytes();
    let ledger_path = bundle_dir.join(TOOLCHAIN_LEDGER_NAME);
    std::fs::write(&ledger_path, ledger_bytes)
        .map_err(|error| SandboxError::Runtime(format!("write {}: {error}", ledger_path.display())))?;
    budget.used = budget.used.saturating_add(ledger_bytes.len() as u64);
    let ledger_file = CollectedEvidenceFile {
        path: TOOLCHAIN_LEDGER_NAME.to_string(),
        stored_path: TOOLCHAIN_LEDGER_NAME.to_string(),
        sha256: sha256_hex(ledger_bytes),
        bytes: ledger_bytes.len() as u64,
        redactions: ledger_redactions,
    };

    let mut notes = Vec::new();
    let parsed_manifest = read_agent_manifest(provider, handle, params.redactor, &mut notes);
    let mut items = collect_manifest_items(
        provider,
        handle,
        parsed_manifest,
        &bundle_dir,
        params,
        export_max_bytes,
        &mut budget,
    );

    // Always append the toolchain ledger item recorded from VM inventory snapshots.
    let ledger_summary = format!(
        "{} toolchain package/binary change(s) recorded by VM inventory diff",
        params.ledger.entries.len()
    );
    items.push(HostEvidenceItem {
        request_id: "toolchain-ledger".to_string(),
        kind: EvidenceKind::ToolchainLedger,
        status: HostEvidenceStatus::Passed,
        summary: Some(ledger_summary),
        command: None,
        files: vec![ledger_file],
        note: None,
    });

    // Record deliverables; reuse any file already collected as evidence to avoid duplicate disk copies.
    let deliverables = collect_deliverables(
        provider,
        handle,
        &bundle_dir,
        &items,
        params,
        export_max_bytes,
        &mut budget,
    );

    let manifest = HostEvidenceManifest {
        run_id: params.run_id.to_string(),
        base: params.base.to_string(),
        head: params.head.to_string(),
        sandbox_digest: handle.sandbox_digest.clone(),
        ledger_digest: params.ledger.digest.clone(),
        reported_by: REPORTED_BY_AGENT.to_string(),
        items,
        deliverables,
        notes,
    };

    let manifest_json = canonical_json(&serde_json::to_value(&manifest).unwrap_or_default());
    let manifest_sha256 = sha256_hex(manifest_json.as_bytes());
    let manifest_path = bundle_dir.join(HOST_MANIFEST_NAME);
    std::fs::write(&manifest_path, manifest_json.as_bytes())
        .map_err(|error| SandboxError::Runtime(format!("write {}: {error}", manifest_path.display())))?;

    let check_runs = manifest_to_check_runs(&manifest, params.harness_id);

    Ok(EvidenceCollectionResult {
        bundle_dir,
        manifest_path,
        manifest_sha256,
        manifest,
        check_runs,
    })
}

fn read_agent_manifest(
    provider: &dyn SandboxProvider,
    handle: &SandboxHandle,
    redactor: &Redactor,
    notes: &mut Vec<String>,
) -> Option<AgentEvidenceManifest> {
    match provider.collect_artifacts(handle, &[AGENT_MANIFEST_PATH.to_string()]) {
        Ok(arts) => match arts.into_iter().next() {
            Some(art) => match serde_json::from_slice::<AgentEvidenceManifest>(&art.bytes) {
                Ok(manifest) => {
                    if let Some(agent_note) = manifest.notes.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        let (scrubbed, _) = redactor.text(agent_note);
                        notes.push(scrubbed);
                    }
                    Some(manifest)
                }
                Err(error) => {
                    notes.push(format!("Invalid agent evidence manifest JSON at `{AGENT_MANIFEST_PATH}`: {error}"));
                    None
                }
            },
            None => {
                notes.push(format!("Agent did not write `{AGENT_MANIFEST_PATH}`."));
                None
            }
        },
        Err(error) => {
            notes.push(format!("Could not read `{AGENT_MANIFEST_PATH}`: {error}"));
            None
        }
    }
}

fn collect_manifest_items(
    provider: &dyn SandboxProvider,
    handle: &SandboxHandle,
    parsed_manifest: Option<AgentEvidenceManifest>,
    bundle_dir: &Path,
    params: &CollectEvidenceParams<'_>,
    export_max_bytes: u64,
    budget: &mut ArtifactBudget,
) -> Vec<HostEvidenceItem> {
    let mut items = Vec::new();
    let mut addressed: BTreeSet<String> = BTreeSet::new();
    if let Some(agent_manifest) = parsed_manifest {
        for raw_item in agent_manifest.items {
            let req_id = raw_item.request_id.trim().to_string();
            if !req_id.is_empty() {
                addressed.insert(req_id.clone());
            }
            let summary = raw_item
                .summary
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| params.redactor.text(s).0);
            let command = raw_item
                .command
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| params.redactor.text(s).0);

            let mut collected_files = Vec::new();
            let mut item_notes = Vec::new();
            let mut missing_or_refused = 0usize;
            let target = FetchTarget {
                bundle_dir,
                subdir: "files",
                redactor: params.redactor,
                export_max_bytes,
            };
            for rel in &raw_item.paths {
                match fetch_workspace_file(provider, handle, rel, &target, budget) {
                    Ok(mut fetched) => collected_files.append(&mut fetched),
                    Err(reason) => {
                        missing_or_refused += 1;
                        item_notes.push(reason);
                    }
                }
            }
            let status = match raw_item.status {
                AgentEvidenceStatus::Failed => HostEvidenceStatus::Failed,
                AgentEvidenceStatus::NotRun => HostEvidenceStatus::NotRun,
                AgentEvidenceStatus::Passed if missing_or_refused > 0 => HostEvidenceStatus::NotProvided,
                AgentEvidenceStatus::Passed => HostEvidenceStatus::Passed,
            };
            items.push(HostEvidenceItem {
                request_id: if req_id.is_empty() { "unnamed".to_string() } else { req_id },
                kind: raw_item.kind,
                status,
                summary,
                command,
                files: collected_files,
                note: (!item_notes.is_empty()).then(|| item_notes.join("; ")),
            });
        }
    }
    for req in &params.goal_spec.evidence {
        if addressed.contains(&req.id) {
            continue;
        }
        items.push(HostEvidenceItem {
            request_id: req.id.clone(),
            kind: req.kinds.first().copied().unwrap_or(EvidenceKind::Other),
            status: HostEvidenceStatus::NotProvided,
            summary: Some(req.criterion.clone()),
            command: None,
            files: Vec::new(),
            note: Some("Not addressed in agent evidence manifest.".to_string()),
        });
    }
    items
}

fn collect_deliverables(
    provider: &dyn SandboxProvider,
    handle: &SandboxHandle,
    bundle_dir: &Path,
    items: &[HostEvidenceItem],
    params: &CollectEvidenceParams<'_>,
    export_max_bytes: u64,
    budget: &mut ArtifactBudget,
) -> Vec<HostDeliverableRecord> {
    let mut deliverables = Vec::with_capacity(params.goal_spec.deliverables.len());
    for deliv in &params.goal_spec.deliverables {
        if deliv.in_git {
            deliverables.push(HostDeliverableRecord {
                id: deliv.id.clone(),
                kind: deliv.kind,
                path: deliv.path.clone(),
                in_git: true,
                stored_path: None,
                sha256: None,
                bytes: None,
                note: None,
            });
            continue;
        }
        let Some(rel) = deliv.path.as_deref() else {
            deliverables.push(HostDeliverableRecord {
                id: deliv.id.clone(),
                kind: deliv.kind,
                path: None,
                in_git: false,
                stored_path: None,
                sha256: None,
                bytes: None,
                note: Some("Non-git deliverable has no workspace path.".to_string()),
            });
            continue;
        };
        if let Some(existing) = items.iter().flat_map(|item| item.files.iter()).find(|file| file.path == rel) {
            deliverables.push(HostDeliverableRecord {
                id: deliv.id.clone(),
                kind: deliv.kind,
                path: Some(rel.to_string()),
                in_git: false,
                stored_path: Some(existing.stored_path.clone()),
                sha256: Some(existing.sha256.clone()),
                bytes: Some(existing.bytes),
                note: None,
            });
            continue;
        }
        let target = FetchTarget {
            bundle_dir,
            subdir: "deliverables",
            redactor: params.redactor,
            export_max_bytes,
        };
        match fetch_workspace_file(provider, handle, rel, &target, budget) {
            Ok(fetched) if !fetched.is_empty() => {
                let first = &fetched[0];
                let note = (fetched.len() > 1)
                    .then(|| format!("Exported {} files under deliverables/{rel}", fetched.len()));
                deliverables.push(HostDeliverableRecord {
                    id: deliv.id.clone(),
                    kind: deliv.kind,
                    path: Some(rel.to_string()),
                    in_git: false,
                    stored_path: Some(first.stored_path.clone()),
                    sha256: Some(first.sha256.clone()),
                    bytes: Some(first.bytes),
                    note,
                });
            }
            Ok(_) => deliverables.push(HostDeliverableRecord {
                id: deliv.id.clone(),
                kind: deliv.kind,
                path: Some(rel.to_string()),
                in_git: false,
                stored_path: None,
                sha256: None,
                bytes: None,
                note: Some(format!("Deliverable `{rel}` was empty or missing.")),
            }),
            Err(reason) => deliverables.push(HostDeliverableRecord {
                id: deliv.id.clone(),
                kind: deliv.kind,
                path: Some(rel.to_string()),
                in_git: false,
                stored_path: None,
                sha256: None,
                bytes: None,
                note: Some(reason),
            }),
        }
    }
    deliverables
}

struct FetchTarget<'a> {
    bundle_dir: &'a Path,
    subdir: &'a str,
    redactor: &'a Redactor,
    export_max_bytes: u64,
}

fn fetch_workspace_file(
    provider: &dyn SandboxProvider,
    handle: &SandboxHandle,
    rel: &str,
    target: &FetchTarget<'_>,
    budget: &mut ArtifactBudget,
) -> Result<Vec<CollectedEvidenceFile>, String> {
    if !is_contained_path(rel) {
        return Err(format!("Refused unsafe path `{rel}` outside the workspace."));
    }
    if budget.remaining() == 0 {
        return Err(format!(
            "Skipped `{rel}`: per-run artifact byte budget ({} bytes) exhausted.",
            budget.limit
        ));
    }
    let root = target.bundle_dir.join(target.subdir);
    match provider.collect_artifacts(handle, &[rel.to_string()]) {
        Ok(artifacts) => {
            if artifacts.is_empty() {
                return Err(format!("File `{rel}` was not found in workspace."));
            }
            let mut out = Vec::with_capacity(artifacts.len());
            for art in artifacts {
                if !is_contained_path(&art.path) {
                    return Err(format!("Refused unsafe artifact path `{}`.", art.path));
                }
                let (scrubbed, extra_redactions) = target.redactor.bytes(&art.bytes);
                let bytes = scrubbed.len() as u64;
                budget.try_consume(bytes, &art.path)?;
                let dest = root.join(&art.path);
                if let Some(parent) = dest.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|error| format!("create directory for `{}`: {error}", art.path))?;
                }
                let sha256 = sha256_hex(&scrubbed);
                std::fs::write(&dest, &scrubbed)
                    .map_err(|error| format!("write `{}`: {error}", art.path))?;
                out.push(CollectedEvidenceFile {
                    stored_path: format!("{}/{}", target.subdir, art.path),
                    path: art.path,
                    sha256,
                    bytes,
                    redactions: art.redactions + extra_redactions,
                });
            }
            Ok(out)
        }
        Err(err) if err.code() == "artifact_too_large" => {
            let cap = target.export_max_bytes.min(budget.remaining());
            let dest = root.join(rel);
            let exported = match provider.export_file(handle, rel, &dest, cap) {
                Ok(exp) => exp,
                Err(export_err) => {
                    std::fs::remove_file(&dest).ok();
                    if export_err.code() == "artifact_too_large" && cap < target.export_max_bytes {
                        return Err(format!(
                            "Skipped `{rel}`: per-run artifact byte budget ({} bytes) exceeded ({} remaining).",
                            budget.limit,
                            budget.remaining(),
                        ));
                    }
                    return Err(format!("Could not export oversized file `{rel}`: {export_err}"));
                }
            };
            budget.used = budget.used.saturating_add(exported.bytes);
            Ok(vec![CollectedEvidenceFile {
                path: rel.to_string(),
                stored_path: format!("{}/{rel}", target.subdir),
                sha256: exported.sha256,
                bytes: exported.bytes,
                redactions: exported.redactions,
            }])
        }
        Err(err) => Err(format!("Could not collect `{rel}`: {err}")),
    }
}

/// Maps a host evidence manifest to non-required [`CheckRun`] rows attributed
/// to `agent:<harness_id>`. Never sets `required = true` and never produces a
/// `CompletionVerdict::Verified`.
pub fn manifest_to_check_runs(manifest: &HostEvidenceManifest, harness_id: &str) -> Vec<CheckRun> {
    let executor = format!("agent:{harness_id}");
    manifest
        .items
        .iter()
        .map(|item| {
            let kind = match item.kind {
                EvidenceKind::Video | EvidenceKind::Screenshot => EvalKind::UserTesting,
                _ if item.command.as_deref().is_some_and(|c| !c.trim().is_empty()) => {
                    EvalKind::Deterministic
                }
                _ => EvalKind::Scrutiny,
            };
            let status = match item.status {
                HostEvidenceStatus::Passed => CheckStatus::Passed,
                HostEvidenceStatus::Failed => CheckStatus::Failed,
                HostEvidenceStatus::NotRun | HostEvidenceStatus::NotProvided => CheckStatus::Skipped,
            };
            let detail = match (&item.summary, &item.note) {
                (Some(s), Some(n)) => Some(format!("{s} ({n})")),
                (Some(s), None) => Some(s.clone()),
                (None, Some(n)) => Some(n.clone()),
                (None, None) => None,
            };
            CheckRun {
                check_id: format!("auto:{}", item.request_id),
                kind,
                required: false,
                status,
                executor: executor.clone(),
                command: item.command.clone(),
                verifier_family: None,
                detail,
                output_digest: item.files.first().map(|f| f.sha256.clone()),
                artifact_refs: item.files.iter().map(|f| f.stored_path.clone()).collect(),
            }
        })
        .collect()
}

#[cfg(test)]
#[path = "evidence_tests.rs"]
mod tests;
