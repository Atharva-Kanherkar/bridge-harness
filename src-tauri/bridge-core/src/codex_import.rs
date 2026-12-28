//! Codex chats, memories and setup into Bridge: rollouts, memories
//! (`memories/`, `memories_1.sqlite`) and setup (`AGENTS.md`, `rules/`,
//! `prompts/`, `skills/`, `config.toml`) under a Codex home (`CODEX_HOME`,
//! else `~/.codex`), emitted into the shared transfer bundle.
//!
//! `auth.json`, `logs_*.sqlite`, `mcp-oauth-locks/` and other secret-bearing
//! private stores are never read.

pub mod memories;
pub mod rollout;
pub mod setup;

use crate::external_import::{
    canonicalize_approved_path, content_hash, deterministic_identity, source_now,
    validate_schema_version, CandidateKind, DiscoveredArtifact, DiscoveryRequest, DiscoveryResult,
    DiscoverySelection, ExternalHarnessImporter, FixtureFormat, FixtureManifest, ImportCandidate,
    ImportDiagnostic, NormalizedImportCandidate, RedactionSummary, SchemaGate,
    SourceClassification, Stability, ValidationResult,
};
use crate::import_bundle::{self, BundleEntryKind, BundleSource, ImportedFrom, TransferBundle};
use crate::BridgeError;
use chrono::{DateTime, Utc};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

/// The bundle tool id, as detection and the Import page name it.
pub const PROVIDER: &str = "codex";
pub const ADAPTER_VERSION: &str = "1";
pub const ROLLOUT_GATE: &str = "codex-rollout-v1";
pub use memories::MEMORY_GATE;
pub use setup::CONFIG_GATE;
const MAX_DISCOVERY_DEPTH: usize = 6;

#[derive(Debug, Default, Clone, Copy)]
pub struct CodexImporter;

fn supported_format_versions() -> BTreeMap<String, String> {
    BTreeMap::from([
        (ROLLOUT_GATE.to_owned(), ROLLOUT_GATE.to_owned()),
        (MEMORY_GATE.to_owned(), MEMORY_GATE.to_owned()),
        (CONFIG_GATE.to_owned(), CONFIG_GATE.to_owned()),
    ])
}

/// The Codex home this daemon's Codex uses: `CODEX_HOME`, else `~/.codex`.
pub fn machine_codex_homes() -> Vec<PathBuf> {
    let home = std::env::var_os("CODEX_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".codex")));
    existing_folders(home.into_iter(), Path::is_dir)
}

/// Each folder that exists and passes `keep`, by its real path, once.
pub(crate) fn existing_folders(
    candidates: impl Iterator<Item = PathBuf>,
    keep: impl Fn(&Path) -> bool,
) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    for candidate in candidates {
        if let Ok(real) = candidate.canonicalize() {
            if keep(&real) && !out.contains(&real) {
                out.push(real);
            }
        }
    }
    out
}

/// A Codex home: one this machine uses, or a folder laid out like one.
fn is_codex_home(root: &Path, known: &[PathBuf]) -> bool {
    known.iter().any(|home| home == root)
        || root.file_name().and_then(|name| name.to_str()) == Some(".codex")
        || root.join("sessions").is_dir()
        || root.join("archived_sessions").is_dir()
        || root.join(memories::MEMORIES_DB_FILE).is_file()
        || root.join("memories").is_dir()
}

fn is_rollout(path: &Path) -> bool {
    path.extension().and_then(|ext| ext.to_str()) == Some("jsonl")
        && path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("rollout-"))
}

fn is_archived(path: &Path) -> bool {
    path.components()
        .any(|part| part.as_os_str() == "archived_sessions")
}

fn is_rule_file(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|ext| ext.to_str()),
        Some("rules" | "md")
    )
}

fn is_markdown_file(path: &Path) -> bool {
    path.extension().and_then(|ext| ext.to_str()) == Some("md")
}

/// A file with something in it: an empty `AGENTS.md` is nothing to import,
/// not a failed import.
fn has_content(path: &Path) -> bool {
    fs::metadata(path).is_ok_and(|metadata| metadata.is_file() && metadata.len() > 0)
}

fn is_hidden(name: &std::ffi::OsStr) -> bool {
    name.to_str().is_some_and(|name| name.starts_with('.'))
}

fn is_skill_file(path: &Path) -> bool {
    path.file_name().and_then(|name| name.to_str()) == Some("SKILL.md")
}

/// The home a rollout belongs to: the folder above `sessions` or
/// `archived_sessions`.
fn home_of(path: &Path) -> Option<PathBuf> {
    path.ancestors()
        .find(|ancestor| {
            matches!(
                ancestor.file_name().and_then(|name| name.to_str()),
                Some("sessions" | "archived_sessions")
            )
        })
        .and_then(Path::parent)
        .map(Path::to_path_buf)
}

fn collect_rollouts(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > MAX_DISCOVERY_DEPTH {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            collect_rollouts(&path, depth + 1, out);
        } else if kind.is_file() && is_rollout(&path) {
            out.push(path);
        }
    }
}

fn collect_matching_files(
    dir: &Path,
    approved: &[PathBuf],
    include: fn(&Path) -> bool,
    depth: usize,
    out: &mut Vec<PathBuf>,
    diagnostics: &mut Vec<ImportDiagnostic>,
) {
    if depth > MAX_DISCOVERY_DEPTH || !dir.exists() {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    // Hidden entries are Codex's own, not the person's: `skills/.system`
    // holds the skills Codex installs for itself.
    let mut children: Vec<PathBuf> = entries
        .flatten()
        .filter(|entry| !is_hidden(&entry.file_name()))
        .map(|entry| entry.path())
        .collect();
    children.sort();
    for path in children {
        let canonical = match canonicalize_approved_path(approved, &path) {
            Ok(canonical) => canonical,
            Err(_) => {
                diagnostics.push(unsupported_diagnostic(
                    "source_outside_approved_root",
                    "A symlink or nested source resolved outside the approved Codex folders",
                    safe_label(&path, approved),
                ));
                continue;
            }
        };
        if canonical.is_dir() {
            collect_matching_files(&canonical, approved, include, depth + 1, out, diagnostics);
        } else if has_content(&canonical) && include(&canonical) {
            out.push(canonical);
        }
    }
}

fn safe_label(path: &Path, approved: &[PathBuf]) -> Option<String> {
    for root in approved {
        if let Ok(relative) = path.strip_prefix(root) {
            let text = relative.to_string_lossy().replace('\\', "/");
            if !text.is_empty() {
                return Some(text);
            }
        }
    }
    path.file_name()
        .and_then(|name| name.to_str())
        .map(str::to_owned)
}

#[allow(clippy::too_many_arguments)]
fn push_typed_artifact(
    path: &Path,
    approved: &[PathBuf],
    label: String,
    kind: CandidateKind,
    classification: SourceClassification,
    stability: Stability,
    required_schema_gate: Option<&str>,
    artifacts: &mut Vec<DiscoveredArtifact>,
) -> Result<(), BridgeError> {
    let canonical = canonicalize_approved_path(approved, path)?;
    let metadata = fs::metadata(&canonical)?;
    artifacts.push(DiscoveredArtifact {
        artifact_id: deterministic_identity(
            PROVIDER,
            &canonical.to_string_lossy(),
            Some(&label),
            &metadata.len().to_string(),
            &kind,
        ),
        canonical_source_ref: canonical.to_string_lossy().into_owned(),
        source_label: label,
        kind,
        classification,
        stability,
        estimated_bytes: metadata.len(),
        modified_at: metadata
            .modified()
            .ok()
            .map(|time| DateTime::<Utc>::from(time).to_rfc3339()),
        required_schema_gate: required_schema_gate.map(str::to_owned),
        title: None,
        project_path: None,
        started_at: None,
    });
    Ok(())
}

fn push_artifact(
    path: &Path,
    approved: &[PathBuf],
    artifacts: &mut Vec<DiscoveredArtifact>,
) -> Result<(), BridgeError> {
    let canonical = canonicalize_approved_path(approved, path)?;
    let label = label_for(&canonical);
    push_typed_artifact(
        &canonical,
        approved,
        label,
        CandidateKind::Conversation,
        SourceClassification::VersionGatedPrivate,
        Stability::VersionGated,
        Some(ROLLOUT_GATE),
        artifacts,
    )
}

/// `sessions/2026/11/17/rollout-….jsonl`, never a full path.
fn label_for(path: &Path) -> String {
    let parts: Vec<String> = path
        .components()
        .rev()
        .take(5)
        .map(|part| part.as_os_str().to_string_lossy().into_owned())
        .collect();
    let start = parts
        .iter()
        .position(|part| part == "sessions" || part == "archived_sessions");
    let keep = start.map_or(1, |index| index + 1);
    parts.into_iter().take(keep).rev().collect::<Vec<_>>().join("/")
}

/// Every rollout under the approved Codex homes, sorted.
fn rollouts_under(roots: &[PathBuf], known: &[PathBuf]) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    for root in roots.iter().filter(|root| is_codex_home(root, known)) {
        collect_rollouts(&root.join("sessions"), 0, &mut paths);
        collect_rollouts(&root.join("archived_sessions"), 0, &mut paths);
    }
    paths.sort();
    paths.dedup();
    paths
}

fn has_goals_or_automations(root: &Path) -> bool {
    if root.join("automations").exists() {
        return true;
    }
    fs::read_dir(root).ok().is_some_and(|entries| {
        entries.flatten().any(|entry| {
            entry.file_name().to_str().is_some_and(|name| {
                name.starts_with("goals_") && name.ends_with(".sqlite")
            })
        })
    })
}

/// Setup under a Codex home. A project's own `AGENTS.md` stays with its
/// repository, where the agent already reads it: only the home's is global.
fn discover_setup_under(
    root: &Path,
    approved: &[PathBuf],
    artifacts: &mut Vec<DiscoveredArtifact>,
    diagnostics: &mut Vec<ImportDiagnostic>,
) -> Result<(), BridgeError> {
    let agents_md = root.join("AGENTS.md");
    if has_content(&agents_md) {
        let label = safe_label(&agents_md, approved).unwrap_or_else(|| "AGENTS.md".into());
        push_typed_artifact(
            &agents_md,
            approved,
            label,
            CandidateKind::Instruction,
            SourceClassification::Documented,
            Stability::Stable,
            None,
            artifacts,
        )?;
    }
    let config_toml = root.join("config.toml");
    if has_content(&config_toml) {
        let label = safe_label(&config_toml, approved).unwrap_or_else(|| "config.toml".into());
        push_typed_artifact(
            &config_toml,
            approved,
            label,
            CandidateKind::Preference,
            SourceClassification::Documented,
            Stability::Stable,
            Some(CONFIG_GATE),
            artifacts,
        )?;
    }
    type SetupFolder = (&'static str, CandidateKind, fn(&Path) -> bool);
    let folders: [SetupFolder; 3] = [
        ("rules", CandidateKind::Rule, is_rule_file),
        ("prompts", CandidateKind::Prompt, is_markdown_file),
        ("skills", CandidateKind::Skill, is_skill_file),
    ];
    for (folder, kind, predicate) in folders {
        let mut files = Vec::new();
        collect_matching_files(
            &root.join(folder),
            approved,
            predicate,
            0,
            &mut files,
            diagnostics,
        );
        for file in files {
            let label = safe_label(&file, approved).unwrap_or_else(|| folder.to_owned());
            push_typed_artifact(
                &file,
                approved,
                label,
                kind.clone(),
                SourceClassification::Documented,
                Stability::Stable,
                None,
                artifacts,
            )?;
        }
    }
    Ok(())
}

fn discover_memories_under(
    root: &Path,
    approved: &[PathBuf],
    artifacts: &mut Vec<DiscoveredArtifact>,
    diagnostics: &mut Vec<ImportDiagnostic>,
) -> Result<(), BridgeError> {
    let mut markdown = Vec::new();
    collect_matching_files(
        &root.join("memories"),
        approved,
        is_markdown_file,
        0,
        &mut markdown,
        diagnostics,
    );
    for file in markdown {
        let label = safe_label(&file, approved).unwrap_or_else(|| "memories".into());
        push_typed_artifact(
            &file,
            approved,
            label,
            CandidateKind::Memory,
            SourceClassification::VersionGatedPrivate,
            Stability::VersionGated,
            Some(MEMORY_GATE),
            artifacts,
        )?;
    }
    let sqlite = root.join(memories::MEMORIES_DB_FILE);
    if sqlite.is_file() {
        let label = safe_label(&sqlite, approved)
            .unwrap_or_else(|| memories::MEMORIES_DB_FILE.to_owned());
        push_typed_artifact(
            &sqlite,
            approved,
            label,
            CandidateKind::Memory,
            SourceClassification::VersionGatedPrivate,
            Stability::VersionGated,
            Some(MEMORY_GATE),
            artifacts,
        )?;
    }
    Ok(())
}

impl CodexImporter {
    pub fn discover_with_homes(
        &self,
        request: &DiscoveryRequest,
        known: &[PathBuf],
    ) -> Result<DiscoveryResult, BridgeError> {
        if request.provider != PROVIDER {
            return Err(BridgeError::Invalid(format!(
                "Codex importer cannot discover provider '{}'",
                request.provider
            )));
        }
        let roots = canonical_roots(&request.approved_roots)?;
        if roots.is_empty() {
            return Err(BridgeError::Invalid(
                "Choose a Codex folder before discovery".into(),
            ));
        }
        let mut artifacts = Vec::new();
        let mut diagnostics = Vec::new();
        for path in rollouts_under(&roots, known) {
            push_artifact(&path, &roots, &mut artifacts)?;
        }
        for root in roots.iter().filter(|root| is_codex_home(root, known)) {
            discover_setup_under(root, &roots, &mut artifacts, &mut diagnostics)?;
            discover_memories_under(root, &roots, &mut artifacts, &mut diagnostics)?;
            if has_goals_or_automations(root) {
                diagnostics.push(ImportDiagnostic {
                    code: "codex_automations_not_imported".into(),
                    severity: "info".into(),
                    classification: SourceClassification::Documented,
                    message: "Codex automations and goals are not imported".into(),
                    recovery: None,
                    source_label: None,
                });
            }
        }
        artifacts.sort_by(|left, right| {
            left.kind
                .as_str()
                .cmp(right.kind.as_str())
                .then_with(|| left.canonical_source_ref.cmp(&right.canonical_source_ref))
        });
        artifacts.dedup_by(|left, right| {
            left.canonical_source_ref == right.canonical_source_ref && left.kind == right.kind
        });
        let mut result = discovery(&roots, artifacts, request.source_version.clone());
        result.diagnostics = diagnostics;
        Ok(result)
    }
}

fn canonical_roots(roots: &[String]) -> Result<Vec<PathBuf>, BridgeError> {
    let mut out = Vec::new();
    for root in roots {
        let path = Path::new(root).canonicalize().map_err(|error| {
            BridgeError::Invalid(format!("Approved Codex folder is unavailable: {error}"))
        })?;
        if !path.is_dir() {
            return Err(BridgeError::Invalid(
                "Approved Codex folders must be directories".into(),
            ));
        }
        out.push(path);
    }
    out.sort();
    out.dedup();
    Ok(out)
}

fn discovery(
    roots: &[PathBuf],
    artifacts: Vec<DiscoveredArtifact>,
    source_version: Option<String>,
) -> DiscoveryResult {
    DiscoveryResult {
        discovery_id: format!("disc_{}", uuid::Uuid::new_v4().simple()),
        provider: PROVIDER.into(),
        approved_roots: roots
            .iter()
            .map(|root| root.to_string_lossy().into_owned())
            .collect(),
        source_version,
        format_versions: supported_format_versions(),
        artifacts,
        diagnostics: Vec::new(),
        discovered_at: Utc::now().to_rfc3339(),
    }
}

fn check_gate(discovery: &DiscoveryResult, gate_name: &str) -> Result<(), BridgeError> {
    let gate = validate_schema_version(
        &SchemaGate {
            format: gate_name.into(),
            allowed_versions: vec![gate_name.into()],
        },
        discovery.format_versions.get(gate_name).map(String::as_str),
    );
    if !gate.accepted {
        return Err(BridgeError::Invalid(gate.diagnostics[0].message.clone()));
    }
    Ok(())
}

impl ExternalHarnessImporter for CodexImporter {
    fn discover(&self, request: &DiscoveryRequest) -> Result<DiscoveryResult, BridgeError> {
        self.discover_with_homes(request, &machine_codex_homes())
    }

    fn preview(
        &self,
        discovery: &DiscoveryResult,
        selection: &DiscoverySelection,
    ) -> Result<Vec<ImportCandidate>, BridgeError> {
        if discovery.provider != PROVIDER {
            return Err(BridgeError::Invalid(
                "Discovery result belongs to another provider".into(),
            ));
        }
        let approved: Vec<PathBuf> = discovery.approved_roots.iter().map(PathBuf::from).collect();
        let selected: HashSet<&str> = selection.artifact_ids.iter().map(String::as_str).collect();
        let mut conversations = Vec::new();
        let mut memory_artifacts = Vec::new();
        let mut setup_artifacts = Vec::new();
        for artifact in discovery
            .artifacts
            .iter()
            .filter(|artifact| selected.contains(artifact.artifact_id.as_str()))
        {
            match artifact.kind {
                CandidateKind::Conversation => conversations.push(artifact),
                CandidateKind::Memory => memory_artifacts.push(artifact),
                CandidateKind::Instruction
                | CandidateKind::Rule
                | CandidateKind::Prompt
                | CandidateKind::Skill
                | CandidateKind::Preference => setup_artifacts.push(artifact),
                _ => {}
            }
        }
        let mut out = Vec::new();
        if !conversations.is_empty() {
            check_gate(discovery, ROLLOUT_GATE)?;
            out.extend(preview_rollouts(&approved, &conversations, discovery)?);
        }
        if !memory_artifacts.is_empty() {
            check_gate(discovery, MEMORY_GATE)?;
            out.extend(preview_memories(&approved, &memory_artifacts, discovery)?);
        }
        if !setup_artifacts.is_empty() {
            out.extend(preview_setup(&approved, &setup_artifacts, discovery)?);
        }
        Ok(out)
    }

    fn validate(&self, candidate: &ImportCandidate, schema_gate: &SchemaGate) -> ValidationResult {
        if candidate.source.provider != PROVIDER {
            return ValidationResult {
                accepted: false,
                diagnostics: vec![unsupported_diagnostic(
                    "provider_mismatch",
                    "Candidate does not belong to Codex",
                    None,
                )],
            };
        }
        if matches!(candidate.stability, Stability::VersionGated) {
            return validate_schema_version(schema_gate, candidate.source.schema_version.as_deref());
        }
        ValidationResult {
            accepted: candidate.redaction_summary.safely_representable,
            diagnostics: candidate.diagnostics.clone(),
        }
    }

    fn normalize(&self, candidate: ImportCandidate) -> Result<NormalizedImportCandidate, BridgeError> {
        if candidate.source.provider != PROVIDER
            || !candidate.redaction_summary.safely_representable
        {
            return Err(BridgeError::Invalid(
                "Codex candidate is not safe to normalize".into(),
            ));
        }
        let deterministic_bridge_id = deterministic_identity(
            PROVIDER,
            &candidate.source.canonical_source_ref,
            candidate.source_native_id.as_deref(),
            &candidate.content_hash,
            &candidate.kind,
        );
        Ok(NormalizedImportCandidate {
            candidate,
            deterministic_bridge_id,
        })
    }

    fn fixture_manifest(&self) -> FixtureManifest {
        FixtureManifest {
            provider: PROVIDER.into(),
            adapter_version: ADAPTER_VERSION.into(),
            formats: vec![
                FixtureFormat {
                    source: "Codex rollout JSONL (sessions/, archived_sessions/)".into(),
                    classification: SourceClassification::VersionGatedPrivate,
                    versions: vec![ROLLOUT_GATE.into()],
                },
                FixtureFormat {
                    source: "Codex memories (memories/, memories_1.sqlite)".into(),
                    classification: SourceClassification::VersionGatedPrivate,
                    versions: vec![MEMORY_GATE.into()],
                },
                FixtureFormat {
                    source: "Codex setup (AGENTS.md, rules/, prompts/, skills/, config.toml)".into(),
                    classification: SourceClassification::Documented,
                    versions: vec!["markdown".into(), CONFIG_GATE.into()],
                },
            ],
        }
    }
}

/// A Codex thread that is Codex's copy of another agent's session.
#[derive(Debug, Clone)]
struct ExternalCopy {
    source_path: String,
    /// When Codex made the copy, in Unix seconds.
    imported_at: Option<i64>,
}

/// Codex threads that are themselves imports of another agent's session
/// (`external_agent_session_imports.json`), by thread id.
fn external_imports(home: &Path) -> HashMap<String, ExternalCopy> {
    let Ok(text) = fs::read_to_string(home.join("external_agent_session_imports.json")) else {
        return HashMap::new();
    };
    let Ok(value) = serde_json::from_str::<Value>(&text) else {
        return HashMap::new();
    };
    value
        .get("records")
        .and_then(Value::as_array)
        .map(|records| {
            records
                .iter()
                .filter_map(|record| {
                    let imported_at = record.get("imported_at").and_then(Value::as_i64).map(|at| {
                        // Seconds today; read milliseconds too should that change.
                        if at > 100_000_000_000 { at / 1000 } else { at }
                    });
                    Some((
                        record.get("imported_thread_id")?.as_str()?.to_owned(),
                        ExternalCopy {
                            source_path: record.get("source_path")?.as_str()?.to_owned(),
                            imported_at,
                        },
                    ))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// How long after `imported_at` Codex may still be writing the copy itself.
const COPY_WRITE_GRACE_SECS: i64 = 10;

/// Whether someone typed into a copy after Codex made it. Codex replays the
/// original's user turns into the copy as user messages, all stamped as it
/// writes them, so only a user message later than that counts. A message
/// without a readable time counts, so a continuation is never taken for an
/// untouched copy.
fn continued_after_copy(parsed: &rollout::ParsedRollout, imported_at: Option<i64>) -> bool {
    let Some(imported_at) = imported_at else {
        return parsed.typed_messages > 0;
    };
    let cutoff = imported_at + COPY_WRITE_GRACE_SECS;
    parsed.chat.entries.iter().any(|entry| {
        entry.kind == BundleEntryKind::UserMessage
            && DateTime::parse_from_rfc3339(&entry.at).map_or(true, |at| at.timestamp() > cutoff)
    })
}

fn bundle_source(discovery: &DiscoveryResult, schema_version: Option<&str>) -> BundleSource {
    BundleSource {
        tool: PROVIDER.into(),
        tool_version: discovery.source_version.clone(),
        schema_version: schema_version.map(str::to_owned),
        adapter_version: ADAPTER_VERSION.into(),
        roots: discovery.approved_roots.clone(),
        detected_at: discovery.discovered_at.clone(),
    }
}

/// Read every selected rollout into one bundle and lower it to candidates.
/// A rollout that cannot be read becomes a diagnostic-only candidate.
fn preview_rollouts(
    approved: &[PathBuf],
    artifacts: &[&DiscoveredArtifact],
    discovery: &DiscoveryResult,
) -> Result<Vec<ImportCandidate>, BridgeError> {
    let mut out = Vec::new();
    if artifacts.is_empty() {
        return Ok(out);
    }
    let mut bundle = TransferBundle::new(bundle_source(discovery, Some(ROLLOUT_GATE)));
    let mut titles: HashMap<PathBuf, HashMap<String, String>> = HashMap::new();
    let mut imports: HashMap<PathBuf, HashMap<String, ExternalCopy>> = HashMap::new();
    let mut skipped: HashMap<String, Vec<ImportDiagnostic>> = HashMap::new();
    let mut copies = 0u32;
    for artifact in artifacts {
        let read = canonicalize_approved_path(approved, Path::new(&artifact.canonical_source_ref))
            .and_then(|path| {
                let home = home_of(&path).unwrap_or_else(|| path.clone());
                let titles = titles
                    .entry(home.clone())
                    .or_insert_with(|| rollout::read_titles(&home));
                let parsed = rollout::read_rollout(&rollout::RolloutSource {
                    path: &path,
                    home: &home,
                    titles,
                    archived: is_archived(&path),
                    label: artifact.source_label.clone(),
                })
                .map_err(|error| BridgeError::Invalid(format!("Rollout could not be read: {error}")))?;
                Ok((home, parsed))
            });
        let (home, mut parsed) = match read {
            Ok(read) => read,
            Err(error) => {
                out.push(unsupported_candidate(artifact, discovery, &error.to_string()));
                continue;
            }
        };
        let copied_from = parsed.meta.thread_id.as_ref().and_then(|id| {
            imports
                .entry(home.clone())
                .or_insert_with(|| external_imports(&home))
                .get(id)
                .cloned()
        });
        if let Some(copy) = copied_from {
            let continued = continued_after_copy(&parsed, copy.imported_at);
            // A copy of another agent's session that nobody typed into here:
            // the conversation comes over from its own tool.
            if !continued && Path::new(&copy.source_path).is_file() {
                copies += 1;
                continue;
            }
            parsed.chat.imported_from = Some(ImportedFrom {
                source_ref: copy.source_path,
                continued,
            });
        }
        if parsed.chat.entries.is_empty() {
            out.push(unsupported_candidate(
                artifact,
                discovery,
                "1 chat: no messages Bridge can show",
            ));
            continue;
        }
        skipped.insert(parsed.chat.source_ref.clone(), skipped_diagnostics(&parsed));
        bundle.chats.push(parsed.chat);
    }
    let lowered = import_bundle::lower(&import_bundle::resolve(vec![bundle])?);
    for mut candidate in lowered.candidates {
        if let Some(diagnostics) = skipped.remove(&candidate.source.canonical_source_ref) {
            candidate.diagnostics.extend(diagnostics);
        }
        out.push(candidate);
    }
    if copies > 0 {
        if let Some(first) = out
            .iter_mut()
            .find(|candidate| candidate.kind != CandidateKind::Unsupported)
        {
            first.diagnostics.push(ImportDiagnostic {
                code: "excluded_copies".into(),
                severity: "info".into(),
                classification: SourceClassification::Documented,
                message: format!(
                    "{copies} Codex copies of another tool's chat, which come over from that tool"
                ),
                recovery: None,
                source_label: None,
            });
        }
    }
    Ok(out)
}

/// Each memory once, from where Codex keeps it: `MEMORY.md` for what Codex
/// has merged, `memories_1.sqlite` for what it has not yet, and neither of the
/// views Codex derives from them (its queue files, `memory_summary.md`) when
/// their source comes over too. Read sources first so a source that fails
/// leaves its views in.
fn preview_memories(
    approved: &[PathBuf],
    artifacts: &[&DiscoveredArtifact],
    discovery: &DiscoveryResult,
) -> Result<Vec<ImportCandidate>, BridgeError> {
    use memories::MemoryFile;
    let mut out = Vec::new();
    let mut bundle = TransferBundle::new(bundle_source(discovery, Some(MEMORY_GATE)));
    let mut files = Vec::new();
    for artifact in artifacts {
        match canonicalize_approved_path(approved, Path::new(&artifact.canonical_source_ref)) {
            Ok(path) => files.push((artifact, path)),
            Err(error) => out.push(unsupported_candidate(artifact, discovery, &error.to_string())),
        }
    }
    let is_database = |path: &Path| path.file_name().and_then(|name| name.to_str()) == Some(memories::MEMORIES_DB_FILE);
    // MEMORY.md, then the database, then every other file.
    files.sort_by_key(|(_, path)| match memories::memory_file(path) {
        Some((_, MemoryFile::Merged)) => 0,
        _ if is_database(path) => 1,
        _ => 2,
    });
    let mut merged_homes: HashSet<PathBuf> = HashSet::new();
    let mut row_homes: HashSet<PathBuf> = HashSet::new();
    let mut left_out = 0u32;
    for (artifact, path) in files {
        let read = if is_database(&path) {
            let home = path.parent().map(Path::to_path_buf).unwrap_or_default();
            memories::read_sqlite_memories(&path, merged_homes.contains(&home)).map(|read| {
                left_out += read.merged;
                row_homes.insert(home);
                read.memories
            })
        } else {
            match memories::memory_file(&path) {
                Some((home, MemoryFile::Digest)) if merged_homes.contains(&home) => {
                    left_out += 1;
                    continue;
                }
                Some((home, MemoryFile::Queue)) if row_homes.contains(&home) => {
                    left_out += 1;
                    continue;
                }
                place => memories::read_markdown_memory(&path, &artifact.source_label).inspect(|_| {
                    if let Some((home, MemoryFile::Merged)) = place {
                        merged_homes.insert(home);
                    }
                }),
            }
        };
        match read {
            Ok(memories) => bundle.memories.extend(memories),
            Err(error) => out.push(unsupported_candidate(artifact, discovery, &error.to_string())),
        }
    }
    if !bundle.memories.is_empty() {
        let lowered = import_bundle::lower(&import_bundle::resolve(vec![bundle])?);
        out.extend(lowered.candidates);
    }
    if left_out > 0 {
        if let Some(first) = out.iter_mut().find(|candidate| candidate.kind == CandidateKind::Memory) {
            first.diagnostics.push(ImportDiagnostic {
                code: "codex_memory_copies_left_out".into(),
                severity: "info".into(),
                classification: SourceClassification::Documented,
                message: format!(
                    "{left_out} Codex memory copies left out: MEMORY.md or memories_1.sqlite already holds them"
                ),
                recovery: None,
                source_label: None,
            });
        }
    }
    Ok(out)
}

fn preview_setup(
    approved: &[PathBuf],
    artifacts: &[&DiscoveredArtifact],
    discovery: &DiscoveryResult,
) -> Result<Vec<ImportCandidate>, BridgeError> {
    let mut out = Vec::new();
    let mut bundle = TransferBundle::new(bundle_source(discovery, Some(CONFIG_GATE)));
    for artifact in artifacts {
        let path =
            match canonicalize_approved_path(approved, Path::new(&artifact.canonical_source_ref)) {
                Ok(path) => path,
                Err(error) => {
                    out.push(unsupported_candidate(artifact, discovery, &error.to_string()));
                    continue;
                }
            };
        if artifact.kind == CandidateKind::Preference {
            check_gate(discovery, CONFIG_GATE)?;
            match setup::read_config(&path) {
                Ok(parsed) => {
                    bundle.setup.extend(parsed.setup);
                    bundle.preferences.extend(parsed.preferences);
                }
                Err(error) => {
                    out.push(unsupported_candidate(artifact, discovery, &error.to_string()));
                }
            }
        } else {
            match setup::read_text_setup(&path, artifact.kind.clone(), "global", &artifact.source_label)
            {
                Ok(item) => bundle.setup.push(item),
                Err(error) => {
                    out.push(unsupported_candidate(artifact, discovery, &error.to_string()));
                }
            }
        }
    }
    if !bundle.setup.is_empty() || !bundle.preferences.is_empty() {
        let lowered = import_bundle::lower(&import_bundle::resolve(vec![bundle])?);
        out.extend(lowered.candidates);
    }
    Ok(out)
}

fn skipped_diagnostics(parsed: &rollout::ParsedRollout) -> Vec<ImportDiagnostic> {
    parsed
        .skipped
        .iter()
        .map(|(reason, count)| ImportDiagnostic {
            code: "transcript_record_skipped".into(),
            severity: "info".into(),
            classification: SourceClassification::Documented,
            message: format!("Skipped {count} '{reason}' record(s) Bridge has no place for"),
            recovery: None,
            source_label: Some(parsed.chat.source_label.clone()),
        })
        .collect()
}

fn unsupported_diagnostic(
    code: &str,
    message: &str,
    source_label: impl Into<Option<String>>,
) -> ImportDiagnostic {
    ImportDiagnostic {
        code: code.into(),
        severity: "warning".into(),
        classification: SourceClassification::UnsupportedPrivate,
        message: message.into(),
        recovery: Some("Choose a supported Codex source".into()),
        source_label: source_label.into(),
    }
}

fn unsupported_candidate(
    artifact: &DiscoveredArtifact,
    discovery: &DiscoveryResult,
    reason: &str,
) -> ImportCandidate {
    let schema_version = artifact
        .required_schema_gate
        .as_deref()
        .and_then(|gate| discovery.format_versions.get(gate))
        .cloned()
        .or_else(|| discovery.format_versions.get(ROLLOUT_GATE).cloned());
    let source = source_now(
        PROVIDER,
        ADAPTER_VERSION,
        Path::new(&artifact.canonical_source_ref),
        discovery.source_version.clone(),
        schema_version,
    );
    ImportCandidate {
        candidate_id: deterministic_identity(
            PROVIDER,
            &source.canonical_source_ref,
            Some("unsupported"),
            &content_hash(&Value::String(reason.to_owned())),
            &CandidateKind::Unsupported,
        ),
        source,
        source_native_id: None,
        kind: CandidateKind::Unsupported,
        title: artifact.source_label.clone(),
        created_at: artifact.modified_at.clone(),
        updated_at: artifact.modified_at.clone(),
        project_hint: None,
        content_hash: content_hash(&Value::Null),
        stability: Stability::Unavailable,
        confidence_bps: 0,
        selected_by_default: false,
        redaction_summary: RedactionSummary {
            safely_representable: false,
            ..RedactionSummary::default()
        },
        diagnostics: vec![unsupported_diagnostic(
            "artifact_preview_failed",
            reason,
            Some(artifact.source_label.clone()),
        )],
        normalized_payload: Value::Object(Map::new()),
    }
}

/// What the background import reads from Codex homes: setup first, then every
/// rollout in a fixed order, from listings and first lines only. Threads that
/// ran in the OS temp folder are background runs: counted, and left out.
/// Codex's memories are excluded from the scope-less background job, as with
/// Claude Code; they import when an explicit memory scope is chosen.
pub fn job_work(roots: &[PathBuf]) -> Result<crate::claude_import::JobWork, BridgeError> {
    let mut artifacts = Vec::new();
    let mut diagnostics = Vec::new();
    for root in roots {
        discover_setup_under(root, roots, &mut artifacts, &mut diagnostics)?;
    }
    let mut left_out = 0u64;
    for path in rollouts_under(roots, roots) {
        let background = rollout::read_meta(&path)
            .and_then(|meta| meta.cwd)
            .is_some_and(|cwd| is_temp_folder(&cwd));
        if background {
            left_out += 1;
            continue;
        }
        push_artifact(&path, roots, &mut artifacts)?;
    }
    artifacts.sort_by_cached_key(job_key);
    artifacts.dedup_by(|left, right| {
        left.canonical_source_ref == right.canonical_source_ref && left.kind == right.kind
    });
    Ok(crate::claude_import::JobWork {
        roots: roots.to_vec(),
        artifacts,
        left_out,
    })
}

/// The OS temp folder, where Bridge runs probes and background work.
pub fn is_temp_folder(cwd: &str) -> bool {
    ["/private/var/folders/", "/var/folders/", "/private/tmp/", "/tmp/"]
        .iter()
        .any(|prefix| format!("{cwd}/").starts_with(prefix))
        || std::env::temp_dir()
            .to_str()
            .is_some_and(|temp| cwd.starts_with(temp.trim_end_matches('/')))
}

/// The id at the end of a rollout's file name, `rollout-<time>-<uuid>.jsonl`.
pub fn rollout_thread_id(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_str()?;
    // A UUID is 36 characters.
    let start = stem.len().checked_sub(36)?;
    stem.is_char_boundary(start).then_some(())?;
    stem[..start].ends_with('-').then(|| stem[start..].to_owned())
}

/// The job's work for named threads only (T3 Code knows its threads' Codex
/// ids): the rollouts whose file name ends with one of them. Only those are
/// opened. Background runs are left out as in [`job_work`], unless
/// `temporary` asks for them too.
pub fn job_work_for_threads(
    roots: &[PathBuf],
    threads: &HashSet<&str>,
    temporary: bool,
) -> Result<crate::claude_import::JobWork, BridgeError> {
    let mut artifacts = Vec::new();
    let mut left_out = 0u64;
    for path in rollouts_under(roots, roots) {
        if !rollout_thread_id(&path).is_some_and(|id| threads.contains(id.as_str())) {
            continue;
        }
        if !temporary
            && rollout::read_meta(&path)
                .and_then(|meta| meta.cwd)
                .is_some_and(|cwd| is_temp_folder(&cwd))
        {
            left_out += 1;
            continue;
        }
        push_artifact(&path, roots, &mut artifacts)?;
    }
    artifacts.sort_by_cached_key(job_key);
    Ok(crate::claude_import::JobWork {
        roots: roots.to_vec(),
        artifacts,
        left_out,
    })
}

/// [`job_work_for_threads`] for every rollout whose thread ran in a folder
/// `wanted` accepts, instead of by id. Each rollout's first record is read to
/// learn its folder. `wanted` decides alone which folders count: temporary
/// ones included.
pub fn job_work_in_folders(roots: &[PathBuf], wanted: &dyn Fn(&str) -> bool) -> Result<crate::claude_import::JobWork, BridgeError> {
    let mut artifacts = Vec::new();
    for path in rollouts_under(roots, roots) {
        if transcript_folder(&path).is_some_and(|cwd| wanted(&cwd)) {
            push_artifact(&path, roots, &mut artifacts)?;
        }
    }
    artifacts.sort_by_cached_key(job_key);
    Ok(crate::claude_import::JobWork { roots: roots.to_vec(), artifacts, left_out: 0 })
}

/// The order a job reads in, and its resume cursor: setup first (`0:...`),
/// then rollouts by path (`1:...`, which is by date).
pub fn job_key(artifact: &DiscoveredArtifact) -> String {
    let rank = u8::from(artifact.kind == CandidateKind::Conversation);
    format!("{rank}:{}", artifact.canonical_source_ref)
}

pub fn job_discovery(roots: &[PathBuf], artifacts: Vec<DiscoveredArtifact>) -> DiscoveryResult {
    discovery(roots, artifacts, None)
}

/// The folder a rollout's thread ran in, from its first record.
pub fn transcript_folder(path: &Path) -> Option<String> {
    rollout::read_meta(path).and_then(|meta| meta.cwd)
}

/// Every rollout under one Codex home, sorted.
pub(crate) fn list_rollouts(home: &Path) -> Vec<PathBuf> {
    rollouts_under(&[home.to_path_buf()], &[home.to_path_buf()])
}

/// Count setup files and memory files under a Codex home from listings only.
pub(crate) fn count_non_chat_items(root: &Path) -> (u64, u64) {
    let mut setup_count = ["AGENTS.md", "config.toml"]
        .iter()
        .filter(|name| has_content(&root.join(name)))
        .count() as u64;
    setup_count += count_files_matching(&root.join("rules"), is_rule_file, 0);
    setup_count += count_files_matching(&root.join("prompts"), is_markdown_file, 0);
    setup_count += count_files_matching(&root.join("skills"), is_skill_file, 0);
    let folder = root.join("memories");
    let mut memories_count = count_files_matching(&folder, is_markdown_file, 0);
    // The views Codex derives from another memory source it keeps.
    if folder.join("MEMORY.md").is_file() && folder.join("memory_summary.md").is_file() {
        memories_count -= 1;
    }
    if root.join(memories::MEMORIES_DB_FILE).is_file() {
        memories_count += 1;
        memories_count -= u64::from(folder.join("raw_memories.md").is_file());
        memories_count -= count_files_matching(&folder.join("rollout_summaries"), is_markdown_file, 0);
    }
    (setup_count, memories_count)
}

fn count_files_matching(dir: &Path, predicate: fn(&Path) -> bool, depth: usize) -> u64 {
    if depth > MAX_DISCOVERY_DEPTH {
        return 0;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut count = 0u64;
    for entry in entries.flatten().filter(|entry| !is_hidden(&entry.file_name())) {
        let path = entry.path();
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            count += count_files_matching(&path, predicate, depth + 1);
        } else if kind.is_file() && has_content(&path) && predicate(&path) {
            count += 1;
        }
    }
    count
}

/// Where Codex keeps a thread's rollout under a home, if it still does.
pub fn find_rollout(home: &Path, thread_id: &str) -> Option<PathBuf> {
    let mut paths = Vec::new();
    collect_rollouts(&home.join("sessions"), 0, &mut paths);
    collect_rollouts(&home.join("archived_sessions"), 0, &mut paths);
    paths.into_iter().find(|path| {
        path.file_stem()
            .and_then(|stem| stem.to_str())
            .is_some_and(|stem| stem.ends_with(thread_id))
    })
}

#[cfg(test)]
#[path = "codex_import/tests.rs"]
mod tests;
