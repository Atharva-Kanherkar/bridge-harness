//! Project lifecycle scripts from other ADEs, mapped to inert Bridge `script`
//! setup candidates with a readable variable diff.
//!
//! Supported project script files:
//! - Conductor: `conductor.json`, `.conductor/settings.toml`
//! - T3 Code: `t3.json`, `projection_projects.scripts_json`
//! - Orca: `orca.yaml`
//! - Superset: `.paradev/config.json`, `.paradev/config.local.json`, legacy
//!   `.superset/config.json` (plus `.paradev/config.toml` / `.superset/config.toml`)
//!
//! Bridge never runs imported scripts here; they land in
//! `import_setup_candidates` with `activation_state = 'disabled'` until a
//! Bridge worktree recipe runtime exists.

use super::{Scripts, Tool};
use crate::external_import::{
    commit_import, CandidateKind, ConflictPolicy, ImportCommit, ImportPlan,
    NormalizedImportCandidate, SetupActivationPolicy,
};
use crate::import_bundle::{
    self, BundleProject, BundleSetup, BundleSource, TransferBundle,
};
use crate::BridgeError;
use chrono::Utc;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

/// Maximum project script config file size Bridge will read (256 KiB).
const MAX_SCRIPT_FILE_BYTES: usize = 256 * 1024;

/// A single environment variable rewrite from another tool's convention to Bridge's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VariableMapping {
    pub from: String,
    pub to: String,
    pub description: String,
}

/// An environment variable that has no Bridge equivalent and was left untouched.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnmappedVariable {
    pub name: String,
    pub reason: String,
}

/// One script phase (`setup`, `run`, or `archive`) after variable mapping.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MappedScript {
    pub phase: String,
    pub original: String,
    pub mapped: String,
    pub diff: String,
    pub mappings: Vec<VariableMapping>,
    pub unmapped: Vec<UnmappedVariable>,
    pub warnings: Vec<String>,
}

/// A parsed project script file on disk (or from a tool database).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectScriptSource {
    pub tool: &'static str,
    pub repo_root: PathBuf,
    pub source_ref: String,
    pub source_label: String,
    pub scripts: Scripts,
}

/// Known environment variable rewrites across ADEs.
const VARIABLE_MAP: &[(&str, &str, &str)] = &[
    ("CONDUCTOR_ROOT_PATH", "BRIDGE_PROJECT_ROOT", "Bridge project root"),
    ("CONDUCTOR_WORKSPACE_PATH", "BRIDGE_WORKSPACE_PATH", "Bridge workspace path"),
    ("CONDUCTOR_WORKSPACE_NAME", "BRIDGE_WORKSPACE_NAME", "Bridge workspace name"),
    ("CONDUCTOR_DEFAULT_BRANCH", "BRIDGE_DEFAULT_BRANCH", "Bridge default branch"),
    ("SUPERSET_ROOT_PATH", "BRIDGE_PROJECT_ROOT", "Bridge project root"),
    ("SUPERSET_WORKSPACE_PATH", "BRIDGE_WORKSPACE_PATH", "Bridge workspace path"),
    ("SUPERSET_WORKTREE_PATH", "BRIDGE_WORKSPACE_PATH", "Bridge workspace path"),
    ("SUPERSET_WORKSPACE_NAME", "BRIDGE_WORKSPACE_NAME", "Bridge workspace name"),
    ("PARADEV_ROOT_PATH", "BRIDGE_PROJECT_ROOT", "Bridge project root"),
    ("PARADEV_WORKSPACE_PATH", "BRIDGE_WORKSPACE_PATH", "Bridge workspace path"),
    ("PARADEV_WORKSPACE_NAME", "BRIDGE_WORKSPACE_NAME", "Bridge workspace name"),
    ("ORCA_ROOT_PATH", "BRIDGE_PROJECT_ROOT", "Bridge project root"),
    ("ORCA_WORKSPACE_PATH", "BRIDGE_WORKSPACE_PATH", "Bridge workspace path"),
    ("ORCA_WORKTREE_PATH", "BRIDGE_WORKSPACE_PATH", "Bridge workspace path"),
    ("ORCA_WORKSPACE_NAME", "BRIDGE_WORKSPACE_NAME", "Bridge workspace name"),
    // T3 Code sets these two and no others (`projectScriptRuntimeEnv`).
    ("T3CODE_PROJECT_ROOT", "BRIDGE_PROJECT_ROOT", "Bridge project root"),
    ("T3CODE_WORKTREE_PATH", "BRIDGE_WORKSPACE_PATH", "Bridge workspace path"),
];

/// Variables with no Bridge equivalent today. Kept verbatim and called out clearly.
const UNMAPPED_VARIABLES: &[(&str, &str)] = &[
    (
        "CONDUCTOR_PORT",
        "CONDUCTOR_PORT has no Bridge equivalent (port allocation is not supported yet)",
    ),
    (
        "SUPERSET_PORT",
        "SUPERSET_PORT has no Bridge equivalent (port allocation is not supported yet)",
    ),
    (
        "PARADEV_PORT",
        "PARADEV_PORT has no Bridge equivalent (port allocation is not supported yet)",
    ),
];

fn is_ident_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// Replace whole identifier occurrences of `from` with `to` (handling `$VAR`,
/// `${VAR}`, `${VAR:-default}`, and bare env references without touching
/// longer identifiers like `CONDUCTOR_ROOT_PATH_EXTRA`).
fn replace_var_token(input: &str, from: &str, to: &str) -> (String, bool) {
    let bytes = input.as_bytes();
    let needle = from.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut index = 0;
    let mut changed = false;
    while index < bytes.len() {
        if bytes[index..].starts_with(needle) {
            let before_ok = index == 0 || !is_ident_char(bytes[index - 1]);
            let after_index = index + needle.len();
            let after_ok = after_index == bytes.len() || !is_ident_char(bytes[after_index]);
            if before_ok && after_ok {
                out.push_str(to);
                index = after_index;
                changed = true;
                continue;
            }
        }
        let Some(ch) = input[index..].chars().next() else {
            break;
        };
        out.push(ch);
        index += ch.len_utf8();
    }
    (out, changed)
}

fn contains_var_token(input: &str, name: &str) -> bool {
    let bytes = input.as_bytes();
    let needle = name.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index..].starts_with(needle) {
            let before_ok = index == 0 || !is_ident_char(bytes[index - 1]);
            let after_index = index + needle.len();
            let after_ok = after_index == bytes.len() || !is_ident_char(bytes[after_index]);
            if before_ok && after_ok {
                return true;
            }
        }
        let Some(ch) = input[index..].chars().next() else {
            break;
        };
        index += ch.len_utf8();
    }
    false
}

/// Render a readable line-by-line diff between `original` and `mapped`,
/// appending explicit notes for any unmapped variables (such as `CONDUCTOR_PORT`).
fn render_diff(source_label: &str, original: &str, mapped: &str, warnings: &[String]) -> String {
    let mut out = vec![
        format!("--- {source_label} (original)"),
        format!("+++ {source_label} (Bridge)"),
    ];
    let orig_lines: Vec<&str> = original.lines().collect();
    let mapped_lines: Vec<&str> = mapped.lines().collect();
    let len = orig_lines.len().max(mapped_lines.len());
    for i in 0..len {
        let old = orig_lines.get(i).copied();
        let new = mapped_lines.get(i).copied();
        match (old, new) {
            (Some(a), Some(b)) if a == b => out.push(format!("  {a}")),
            (Some(a), Some(b)) => {
                out.push(format!("- {a}"));
                out.push(format!("+ {b}"));
            }
            (Some(a), None) => out.push(format!("- {a}")),
            (None, Some(b)) => out.push(format!("+ {b}")),
            (None, None) => {}
        }
    }
    for warning in warnings {
        out.push(format!("# note: {warning}"));
    }
    out.join("\n")
}

/// Map tool-specific environment variables in one script phase and produce a
/// readable diff plus warnings for variables with no Bridge equivalent.
pub fn map_script_variables(phase: &str, source_label: &str, raw: &str) -> MappedScript {
    let mut current = raw.to_owned();
    let mut mappings = Vec::new();
    for &(from, to, description) in VARIABLE_MAP {
        let (next, changed) = replace_var_token(&current, from, to);
        if changed {
            current = next;
            mappings.push(VariableMapping {
                from: from.to_owned(),
                to: to.to_owned(),
                description: description.to_owned(),
            });
        }
    }
    let mut unmapped = Vec::new();
    let mut warnings = Vec::new();
    for &(name, reason) in UNMAPPED_VARIABLES {
        if contains_var_token(&current, name) {
            unmapped.push(UnmappedVariable {
                name: name.to_owned(),
                reason: reason.to_owned(),
            });
            warnings.push(reason.to_owned());
        }
    }
    let diff = render_diff(source_label, raw, &current, &warnings);
    MappedScript {
        phase: phase.to_owned(),
        original: raw.to_owned(),
        mapped: current,
        diff,
        mappings,
        unmapped,
        warnings,
    }
}

fn read_small_file(path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    (raw.len() <= MAX_SCRIPT_FILE_BYTES).then_some(raw)
}

fn join_json_script(value: Option<&Value>) -> Option<String> {
    let lines: Vec<&str> = match value? {
        Value::String(text) => vec![text.as_str()],
        Value::Array(items) => items.iter().filter_map(Value::as_str).collect(),
        _ => Vec::new(),
    };
    let lines: Vec<&str> = lines.into_iter().map(str::trim).filter(|line| !line.is_empty()).collect();
    (!lines.is_empty()).then(|| lines.join("\n"))
}

fn string_value(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

/// Merge two script sets; non-empty fields in `overlay` win over `base`.
pub fn merge_scripts(base: Option<Scripts>, overlay: Option<Scripts>) -> Option<Scripts> {
    let (base, overlay) = match (base, overlay) {
        (None, None) => return None,
        (Some(base), None) => return (!base.is_empty()).then_some(base),
        (None, Some(overlay)) => return (!overlay.is_empty()).then_some(overlay),
        (Some(base), Some(overlay)) => (base, overlay),
    };
    let merged = Scripts {
        setup: overlay.setup.or(base.setup),
        run: overlay.run.or(base.run),
        run_mode: overlay.run_mode.or(base.run_mode),
        archive: overlay.archive.or(base.archive),
    };
    (!merged.is_empty()).then_some(merged)
}

/// Parse Conductor's `conductor.json` (`scripts.{setup,run,archive}` or
/// top-level `setup`/`run`/`archive`, plus `runScriptMode`).
pub fn parse_conductor_json(raw: &str) -> Option<Scripts> {
    let value: Value = serde_json::from_str(raw).ok()?;
    let block = value.get("scripts").filter(|v| v.is_object()).unwrap_or(&value);
    let scripts = Scripts {
        setup: join_json_script(block.get("setup")),
        run: join_json_script(block.get("run")),
        run_mode: string_value(value.get("runScriptMode"))
            .or_else(|| string_value(block.get("runScriptMode")))
            .or_else(|| string_value(value.get("run_script_mode"))),
        archive: join_json_script(block.get("archive")),
    };
    (!scripts.is_empty()).then_some(scripts)
}

/// Parse Conductor's `.conductor/settings.toml` (`[scripts]` or top-level
/// `setup`, `run`, `archive`, `run_script_mode` / `runScriptMode`).
pub fn parse_conductor_settings_toml(raw: &str) -> Option<Scripts> {
    let parsed: toml::Value = toml::from_str(raw).ok()?;
    let value = serde_json::to_value(parsed).ok()?;
    let block = value.get("scripts").filter(|v| v.is_object()).unwrap_or(&value);
    let scripts = Scripts {
        setup: join_json_script(block.get("setup")),
        run: join_json_script(block.get("run")),
        run_mode: string_value(value.get("run_script_mode"))
            .or_else(|| string_value(value.get("runScriptMode")))
            .or_else(|| string_value(block.get("run_script_mode")))
            .or_else(|| string_value(block.get("runScriptMode"))),
        archive: join_json_script(block.get("archive")),
    };
    (!scripts.is_empty()).then_some(scripts)
}

/// Parse T3 Code's `t3.json` or `projection_projects.scripts_json`.
///
/// Accepts:
/// - `{"scripts": [{"command": "...", "runOnWorktreeCreate": true}, ...]}`
/// - a bare JSON array `[{"command": "...", "runOnWorktreeCreate": true}, ...]`
/// - `{"scripts": {"setup": "...", "run": "...", "archive": "..."}}`
pub fn parse_t3_json(raw: &str) -> Option<Scripts> {
    let value: Value = serde_json::from_str(raw).ok()?;
    if value.is_array() {
        return crate::t3code_import::store::scripts_of(&value);
    }
    if let Some(scripts_field) = value.get("scripts") {
        if scripts_field.is_array() {
            return crate::t3code_import::store::scripts_of(scripts_field);
        }
        if scripts_field.is_object() {
            let scripts = Scripts {
                setup: join_json_script(scripts_field.get("setup")),
                run: join_json_script(scripts_field.get("run")),
                run_mode: None,
                archive: join_json_script(scripts_field.get("archive")),
            };
            return (!scripts.is_empty()).then_some(scripts);
        }
    }
    let scripts = Scripts {
        setup: join_json_script(value.get("setup")),
        run: join_json_script(value.get("run")),
        run_mode: None,
        archive: join_json_script(value.get("archive")),
    };
    (!scripts.is_empty()).then_some(scripts)
}

/// Parse Orca's `orca.yaml` (`scripts:` block with `setup`, `run`, `archive`).
pub fn parse_orca_yaml(raw: &str) -> Option<Scripts> {
    let mut scripts = crate::orca_import::store::yaml_scripts(raw).unwrap_or_default();
    // Also capture `scripts.run` if present (Orca's primary config uses setup & archive).
    if scripts.run.is_none() {
        let lines: Vec<&str> = raw.lines().collect();
        if let Some(start) = lines.iter().position(|line| line.trim_end() == "scripts:") {
            let indent = |line: &str| line.len() - line.trim_start().len();
            let mut index = start + 1;
            while index < lines.len() {
                let line = lines[index];
                if line.trim().is_empty() || line.trim_start().starts_with('#') {
                    index += 1;
                    continue;
                }
                let key_indent = indent(line);
                if key_indent == 0 {
                    break;
                }
                if let Some((key, value)) = line.trim().split_once(':') {
                    let value = value.trim();
                    index += 1;
                    if key.trim() == "run" {
                        let text = if let Some(style) = value.chars().next().filter(|first| *first == '|' || *first == '>') {
                            let mut block = Vec::new();
                            let mut block_indent = None;
                            while index < lines.len() {
                                let next = lines[index];
                                if next.trim().is_empty() {
                                    block.push(String::new());
                                    index += 1;
                                    continue;
                                }
                                let next_indent = indent(next);
                                if next_indent <= key_indent {
                                    break;
                                }
                                let at = *block_indent.get_or_insert(next_indent);
                                block.push(next.get(at.min(next.len())..).unwrap_or_default().to_owned());
                                index += 1;
                            }
                            while block.last().is_some_and(String::is_empty) {
                                block.pop();
                            }
                            if style == '>' { block.join(" ") } else { block.join("\n") }
                        } else {
                            value
                                .strip_prefix('"')
                                .and_then(|rest| rest.strip_suffix('"'))
                                .or_else(|| value.strip_prefix('\'').and_then(|rest| rest.strip_suffix('\'')))
                                .unwrap_or(value)
                                .to_owned()
                        };
                        let text = text.trim().to_owned();
                        if !text.is_empty() {
                            scripts.run = Some(text);
                        }
                        break;
                    }
                } else {
                    index += 1;
                }
            }
        }
    }
    (!scripts.is_empty()).then_some(scripts)
}

/// Parse Superset's `.paradev/config.json`, `.paradev/config.local.json`, or
/// legacy `.superset/config.json` (`setup`, `run`, `teardown` arrays or strings).
pub fn parse_superset_json(raw: &str) -> Option<Scripts> {
    crate::superset_import::store::json_scripts(raw)
}

/// Discover every known project script file in `repo_root`, optionally filtered
/// to one `tool`. Never executes any file; reads UTF-8 config files only.
pub fn discover_project_script_files(
    repo_root: &Path,
    tool: Option<Tool>,
) -> Vec<ProjectScriptSource> {
    let mut out = Vec::new();
    let want = |t: Tool| tool.is_none_or(|only| only == t);

    if want(Tool::Conductor) {
        let conductor_json = repo_root.join("conductor.json");
        if let Some(scripts) = read_small_file(&conductor_json).and_then(|raw| parse_conductor_json(&raw)) {
            out.push(ProjectScriptSource {
                tool: Tool::Conductor.id(),
                repo_root: repo_root.to_path_buf(),
                source_ref: conductor_json.to_string_lossy().into_owned(),
                source_label: "conductor.json".into(),
                scripts,
            });
        }
        let conductor_toml = repo_root.join(".conductor/settings.toml");
        if let Some(scripts) = read_small_file(&conductor_toml).and_then(|raw| parse_conductor_settings_toml(&raw)) {
            out.push(ProjectScriptSource {
                tool: Tool::Conductor.id(),
                repo_root: repo_root.to_path_buf(),
                source_ref: conductor_toml.to_string_lossy().into_owned(),
                source_label: ".conductor/settings.toml".into(),
                scripts,
            });
        }
    }

    if want(Tool::T3Code) {
        let t3_json = repo_root.join("t3.json");
        if let Some(scripts) = read_small_file(&t3_json).and_then(|raw| parse_t3_json(&raw)) {
            out.push(ProjectScriptSource {
                tool: Tool::T3Code.id(),
                repo_root: repo_root.to_path_buf(),
                source_ref: t3_json.to_string_lossy().into_owned(),
                source_label: "t3.json".into(),
                scripts,
            });
        }
    }

    if want(Tool::Orca) {
        let orca_yaml = repo_root.join("orca.yaml");
        if let Some(scripts) = read_small_file(&orca_yaml).and_then(|raw| parse_orca_yaml(&raw)) {
            out.push(ProjectScriptSource {
                tool: Tool::Orca.id(),
                repo_root: repo_root.to_path_buf(),
                source_ref: orca_yaml.to_string_lossy().into_owned(),
                source_label: "orca.yaml".into(),
                scripts,
            });
        }
    }

    if want(Tool::Superset) {
        // Check `.paradev/config.json`, `.paradev/config.local.json`, and
        // legacy `.superset/config.json` (plus `.paradev/config.toml` / `.superset/config.toml`).
        let paradev_json = repo_root.join(".paradev/config.json");
        if let Some(scripts) = read_small_file(&paradev_json).and_then(|raw| parse_superset_json(&raw)) {
            out.push(ProjectScriptSource {
                tool: Tool::Superset.id(),
                repo_root: repo_root.to_path_buf(),
                source_ref: paradev_json.to_string_lossy().into_owned(),
                source_label: ".paradev/config.json".into(),
                scripts,
            });
        }
        let paradev_local = repo_root.join(".paradev/config.local.json");
        if let Some(scripts) = read_small_file(&paradev_local).and_then(|raw| parse_superset_json(&raw)) {
            out.push(ProjectScriptSource {
                tool: Tool::Superset.id(),
                repo_root: repo_root.to_path_buf(),
                source_ref: paradev_local.to_string_lossy().into_owned(),
                source_label: ".paradev/config.local.json".into(),
                scripts,
            });
        }
        let superset_json = repo_root.join(".superset/config.json");
        if let Some(scripts) = read_small_file(&superset_json).and_then(|raw| parse_superset_json(&raw)) {
            out.push(ProjectScriptSource {
                tool: Tool::Superset.id(),
                repo_root: repo_root.to_path_buf(),
                source_ref: superset_json.to_string_lossy().into_owned(),
                source_label: ".superset/config.json".into(),
                scripts,
            });
        }
        for (dir, label) in [(".paradev", ".paradev/config.toml"), (".superset", ".superset/config.toml")] {
            let path = repo_root.join(dir).join("config.toml");
            if let Some(scripts) = read_small_file(&path).and_then(|raw| crate::superset_import::store::toml_scripts(&raw)) {
                out.push(ProjectScriptSource {
                    tool: Tool::Superset.id(),
                    repo_root: repo_root.to_path_buf(),
                    source_ref: path.to_string_lossy().into_owned(),
                    source_label: label.into(),
                    scripts,
                });
            }
        }
    }

    out
}

/// Map every non-empty phase of `scripts` (`setup`, `run`, `archive`) into
/// [`MappedScript`] entries with variable rewrites and readable diffs.
pub fn map_scripts(source_label: &str, scripts: &Scripts) -> Vec<MappedScript> {
    let mut out = Vec::new();
    for (phase, raw) in [
        ("setup", scripts.setup.as_deref()),
        ("run", scripts.run.as_deref()),
        ("archive", scripts.archive.as_deref()),
    ] {
        if let Some(raw) = raw.map(str::trim).filter(|raw| !raw.is_empty()) {
            out.push(map_script_variables(phase, source_label, raw));
        }
    }
    out
}

/// Convert a [`ProjectScriptSource`] into inert `CandidateKind::Script`
/// [`BundleSetup`] items, one per phase (`setup`, `run`, `archive`), carrying
/// the mapped script, variable mappings, unmapped variable warnings, and diff.
pub fn to_bundle_setups(
    source: &ProjectScriptSource,
    project_key: &str,
) -> Vec<BundleSetup> {
    map_scripts(&source.source_label, &source.scripts)
        .into_iter()
        .map(|mapped| {
            let phase = mapped.phase.clone();
            BundleSetup {
                key: format!("{}:{}:{}:{phase}", source.tool, project_key, source.source_label),
                kind: CandidateKind::Script,
                scope: "project".into(),
                project_key: Some(project_key.to_owned()),
                name: format!("{} ({phase})", source.source_label),
                body: Some(mapped.mapped.clone()),
                config: Some(json!({
                    "tool": source.tool,
                    "phase": phase,
                    "sourceFile": source.source_label,
                    "original": mapped.original,
                    "mapped": mapped.mapped,
                    "diff": mapped.diff,
                    "variableMappings": mapped.mappings,
                    "unmappedVariables": mapped.unmapped,
                    "warnings": mapped.warnings,
                    "runMode": source.scripts.run_mode,
                    "inert": true,
                })),
                source_ref: format!("{}#{phase}", source.source_ref),
                source_label: source.source_label.clone(),
                warnings: Vec::new(),
            }
        })
        .collect()
}

/// Build a [`TransferBundle`] of inert `CandidateKind::Script` setup candidates
/// for one tool's project script sources.
pub fn build_script_bundle(tool: &str, sources: &[ProjectScriptSource]) -> TransferBundle {
    let now = Utc::now().to_rfc3339();
    let mut roots: BTreeSet<String> = BTreeSet::new();
    let mut projects_by_key: BTreeMap<String, BundleProject> = BTreeMap::new();
    let mut bundle = TransferBundle::new(BundleSource {
        tool: tool.to_owned(),
        tool_version: None,
        schema_version: Some("worktree-scripts-v1".into()),
        adapter_version: "1".into(),
        roots: Vec::new(),
        detected_at: now,
    });

    for source in sources {
        let root_str = source.repo_root.to_string_lossy().into_owned();
        roots.insert(root_str.clone());
        let project_key = import_bundle::normalize_path(&root_str);
        projects_by_key.entry(project_key.clone()).or_insert_with(|| {
            let name = source
                .repo_root
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("Repository")
                .to_owned();
            BundleProject {
                key: project_key.clone(),
                name,
                repo_root: root_str,
                remote_url: None,
            }
        });
        bundle.setup.extend(to_bundle_setups(source, &project_key));
    }
    bundle.source.roots = roots.into_iter().collect();
    bundle.projects = projects_by_key.into_values().collect();
    bundle
}

/// Lower and commit project script sources through the I0 writer
/// (`external_import::commit_import`) as disabled (`inert`) `script` setup
/// candidates. Idempotent under `ConflictPolicy::Skip`.
pub fn commit_project_scripts(
    db: &Connection,
    sources: &[ProjectScriptSource],
) -> Result<Option<ImportCommit>, BridgeError> {
    if sources.is_empty() {
        return Ok(None);
    }
    let mut by_tool: BTreeMap<&'static str, Vec<ProjectScriptSource>> = BTreeMap::new();
    for source in sources {
        by_tool.entry(source.tool).or_default().push(source.clone());
    }
    let bundles: Vec<TransferBundle> = by_tool
        .into_iter()
        .map(|(tool, tool_sources)| build_script_bundle(tool, &tool_sources))
        .collect();
    let resolved = import_bundle::resolve(bundles)?;
    let lowered = import_bundle::lower(&resolved);
    if lowered.candidates.is_empty() {
        return Ok(None);
    }
    let normalized: Vec<NormalizedImportCandidate> = lowered
        .candidates
        .into_iter()
        .map(|candidate| NormalizedImportCandidate {
            deterministic_bridge_id: candidate.candidate_id.clone(),
            candidate,
        })
        .collect();
    let plan = ImportPlan {
        selected_candidate_ids: normalized
            .iter()
            .map(|item| item.candidate.candidate_id.clone())
            .collect(),
        conflict_policy: ConflictPolicy::Skip,
        setup_activation_policy: SetupActivationPolicy::Disabled,
        memory_scope: None,
        dry_run: false,
        created_at: Utc::now().to_rfc3339(),
    };
    commit_import(db, &normalized, &plan).map(Some)
}
