//! Exporting project workflows as repository files (`.bridge/workflows/<slug>.toml`).
//!
//! Phase 2b is export-only: Bridge writes the file into the project's main
//! checkout whenever a project-bound workflow is saved, and removes it when
//! the workflow leaves that project or is deleted. No-project workflows stay
//! database-only.
//!
//! Two-way repo-to-Bridge sync is deferred to Phase 3, so the strict parser
//! here exists to guarantee lossless round-trips today and reject unknown
//! fields or unsupported schema versions before any future sync consumes it.

use std::collections::BTreeSet;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};

use bridge_protocol::messages as wire;
use rusqlite::{params, Transaction};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::BridgeError;

/// Current on-disk TOML schema version.
pub const REPO_FILE_SCHEMA_VERSION: u32 = 1;
/// Repository-relative folder holding exported workflow files.
pub const REPO_WORKFLOWS_DIR: &str = ".bridge/workflows";
/// Maximum length of the name-derived slug before collision suffixes.
pub const MAX_SLUG_LEN: usize = 64;

const HEADER: &str = "# Exported by Bridge. Edit this workflow in Bridge; edits here are not read back yet.\n";

/// Adds the repository-file tracking columns to `workflows`. Idempotent.
pub fn install_store(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    for (column, definition) in [("repo_file_path", "TEXT"), ("repo_file_error", "TEXT")] {
        let present: bool = transaction.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('workflows') WHERE name=?1)",
            params![column],
            |row| row.get(0),
        )?;
        if !present {
            transaction.execute(&format!("ALTER TABLE workflows ADD COLUMN {column} {definition}"), [])?;
        }
    }
    Ok(())
}

// --- TOML schema --------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RepoWorkflowFile {
    schema_version: u32,
    name: String,
    files: wire::WorkflowFiles,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    expected_result: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    always_allow: Vec<String>,
    trigger: RepoTrigger,
    budget: RepoBudget,
    #[serde(default, skip_serializing_if = "is_default_notify")]
    notify: RepoNotify,
    steps: Vec<RepoStep>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    grants: Vec<RepoGrant>,
}

fn is_default_notify(notify: &RepoNotify) -> bool {
    !notify.on_success
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum RepoTrigger {
    Manual,
    Schedule {
        cron: String,
        timezone: String,
    },
    Event {
        event: wire::WorkflowEventKind,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        repo: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        channel: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        batch: Option<RepoBatch>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RepoBatch {
    cron: String,
    timezone: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RepoBudget {
    max_wall_seconds: i64,
    max_turns: i64,
    max_tool_calls: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    max_output_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cost_ceiling_microusd: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RepoNotify {
    #[serde(default)]
    on_success: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RepoStep {
    harness: wire::HarnessId,
    model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
    instructions: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    servers: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    files: Option<wire::WorkflowFiles>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RepoGrant {
    server: String,
    read: bool,
    write: wire::WorkflowWriteAccess,
}

impl From<&wire::WorkflowTrigger> for RepoTrigger {
    fn from(trigger: &wire::WorkflowTrigger) -> Self {
        match trigger {
            wire::WorkflowTrigger::Manual => Self::Manual,
            wire::WorkflowTrigger::Schedule { cron, timezone } => Self::Schedule {
                cron: cron.clone(),
                timezone: timezone.clone(),
            },
            wire::WorkflowTrigger::Event { event, repo, channel, from, batch } => Self::Event {
                event: *event,
                repo: repo.clone(),
                channel: channel.clone(),
                from: from.clone(),
                batch: batch.as_ref().map(|batch| RepoBatch {
                    cron: batch.cron.clone(),
                    timezone: batch.timezone.clone(),
                }),
            },
        }
    }
}

impl From<RepoTrigger> for wire::WorkflowTrigger {
    fn from(trigger: RepoTrigger) -> Self {
        match trigger {
            RepoTrigger::Manual => Self::Manual,
            RepoTrigger::Schedule { cron, timezone } => Self::Schedule { cron, timezone },
            RepoTrigger::Event { event, repo, channel, from, batch } => Self::Event {
                event,
                repo,
                channel,
                from,
                batch: batch.map(|batch| wire::WorkflowBatch {
                    cron: batch.cron,
                    timezone: batch.timezone,
                }),
            },
        }
    }
}

/// Render a project-bound workflow definition to its deterministic TOML file.
pub fn render(definition: &wire::WorkflowDefinition) -> Result<String, BridgeError> {
    if definition.project_id.is_none() {
        return Err(BridgeError::Invalid(
            "only project workflows can be exported to a repository file".into(),
        ));
    }
    // A chain names a workflow by an id this Mac gave it, which means nothing
    // in another checkout. Refusing keeps the file from losing the chain
    // quietly and importing the loss back.
    if definition.chain.is_some() {
        return Err(BridgeError::Invalid(
            "a workflow that starts another cannot be exported to a repository file".into(),
        ));
    }
    let file = RepoWorkflowFile {
        schema_version: REPO_FILE_SCHEMA_VERSION,
        name: definition.name.clone(),
        files: definition.files,
        expected_result: definition.expected_result.clone(),
        always_allow: definition.always_allow.clone(),
        trigger: RepoTrigger::from(&definition.trigger),
        budget: RepoBudget {
            max_wall_seconds: definition.budget.max_wall_seconds,
            max_turns: definition.budget.max_turns,
            max_tool_calls: definition.budget.max_tool_calls,
            max_output_tokens: definition.budget.max_output_tokens,
            cost_ceiling_microusd: definition.budget.cost_ceiling_microusd,
        },
        notify: RepoNotify {
            on_success: definition.notify.on_success,
        },
        steps: definition
            .steps
            .iter()
            .map(|step| RepoStep {
                harness: step.harness.clone(),
                model: step.model.clone(),
                effort: step.effort.clone(),
                instructions: step.instructions.clone(),
                servers: step.servers.clone(),
                files: step.files,
            })
            .collect(),
        grants: definition
            .grants
            .iter()
            .map(|grant| RepoGrant {
                server: grant.server.clone(),
                read: grant.read,
                write: grant.write,
            })
            .collect(),
    };
    let body = toml::to_string_pretty(&file)
        .map_err(|error| BridgeError::Invalid(format!("could not format workflow file: {error}")))?;
    Ok(format!("{HEADER}{body}"))
}

/// Parse a repository workflow file strictly for `project_id`.
///
/// Unknown fields and unsupported schema versions are refused.
pub fn parse(text: &str, project_id: &str) -> Result<wire::WorkflowDefinition, BridgeError> {
    if project_id.trim().is_empty() {
        return Err(BridgeError::Invalid("a repository workflow file requires a project id".into()));
    }
    let file: RepoWorkflowFile = toml::from_str(text)
        .map_err(|error| BridgeError::Invalid(format!("could not read workflow file: {error}")))?;
    if file.schema_version != REPO_FILE_SCHEMA_VERSION {
        return Err(BridgeError::Invalid(format!(
            "unsupported workflow file schema_version {} (expected {REPO_FILE_SCHEMA_VERSION})",
            file.schema_version
        )));
    }
    Ok(wire::WorkflowDefinition {
        chain: None,
        name: file.name,
        project_id: Some(project_id.to_owned()),
        steps: file
            .steps
            .into_iter()
            .map(|step| wire::WorkflowStep {
                harness: step.harness,
                model: step.model,
                effort: step.effort,
                instructions: step.instructions,
                servers: step.servers,
                files: step.files,
                action: None,
            })
            .collect(),
        trigger: wire::WorkflowTrigger::from(file.trigger),
        grants: file
            .grants
            .into_iter()
            .map(|grant| wire::WorkflowGrant {
                server: grant.server,
                read: grant.read,
                write: grant.write,
            })
            .collect(),
        always_allow: file.always_allow,
        files: file.files,
        budget: wire::WorkBriefLimits {
            max_wall_seconds: file.budget.max_wall_seconds,
            max_turns: file.budget.max_turns,
            max_tool_calls: file.budget.max_tool_calls,
            max_output_tokens: file.budget.max_output_tokens,
            cost_ceiling_microusd: file.budget.cost_ceiling_microusd,
        },
        expected_result: file.expected_result,
        notify: wire::WorkflowNotify {
            on_success: file.notify.on_success,
        },
    })
}

// --- naming and path safety ---------------------------------------------------

/// ASCII-lowercase slug for a workflow filename (`[a-z0-9-]`, max 64 chars).
pub fn slug_for_name(name: &str) -> String {
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !slug.is_empty() && !last_dash {
            slug.push('-');
            last_dash = true;
        }
    }
    if slug.len() > MAX_SLUG_LEN {
        slug.truncate(MAX_SLUG_LEN);
    }
    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        "workflow".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn short_id(workflow_id: &str) -> String {
    let id: String = workflow_id
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|ch| ch.to_ascii_lowercase())
        .take(8)
        .collect();
    if id.is_empty() { "id".to_owned() } else { id }
}

/// Choose a repository-relative `.bridge/workflows/<slug>.toml` path that does
/// not collide with `taken` paths or any existing entry on disk.
pub fn choose_relative_path(
    project_root: &Path,
    workflow_id: &str,
    name: &str,
    taken: &BTreeSet<String>,
) -> String {
    let base = slug_for_name(name);
    let available = |candidate: &str| {
        !taken.contains(candidate) && fs::symlink_metadata(project_root.join(candidate)).is_err()
    };
    let primary = format!("{REPO_WORKFLOWS_DIR}/{base}.toml");
    if available(&primary) {
        return primary;
    }
    let suffix = short_id(workflow_id);
    let disambiguated = format!("{REPO_WORKFLOWS_DIR}/{base}-{suffix}.toml");
    if available(&disambiguated) {
        return disambiguated;
    }
    for n in 2_u32.. {
        let candidate = format!("{REPO_WORKFLOWS_DIR}/{base}-{suffix}-{n}.toml");
        if available(&candidate) {
            return candidate;
        }
    }
    unreachable!("u32 range is effectively unbounded for workflow filenames")
}

/// Ensure `relative` is strictly `.bridge/workflows/<safe-name>.toml`.
pub fn validate_relative_path(relative: &str) -> Result<&str, BridgeError> {
    let parts: Vec<Component<'_>> = Path::new(relative).components().collect();
    let [Component::Normal(dot_bridge), Component::Normal(workflows), Component::Normal(file)] = parts.as_slice() else {
        return Err(BridgeError::Invalid(format!(
            "workflow file path `{relative}` must live directly under {REPO_WORKFLOWS_DIR}/"
        )));
    };
    let Some(file_str) = file.to_str() else {
        return Err(BridgeError::Invalid("workflow file name must be valid UTF-8".into()));
    };
    let Some(stem) = file_str.strip_suffix(".toml") else {
        return Err(BridgeError::Invalid(format!("workflow file `{relative}` must end with .toml")));
    };
    let valid_stem = !stem.is_empty()
        && !stem.starts_with('.')
        && stem.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_');
    if *dot_bridge != ".bridge"
        || *workflows != "workflows"
        || !valid_stem
        || relative != format!("{REPO_WORKFLOWS_DIR}/{file_str}")
    {
        return Err(BridgeError::Invalid(format!(
            "workflow file path `{relative}` is not a valid {REPO_WORKFLOWS_DIR}/<slug>.toml path"
        )));
    }
    Ok(file_str)
}

fn check_real_directory(path: &Path) -> Result<bool, BridgeError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(BridgeError::Invalid(format!(
                    "refusing to follow symlink at {}",
                    path.display()
                )));
            }
            if !meta.is_dir() {
                return Err(BridgeError::Invalid(format!(
                    "{} exists and is not a directory",
                    path.display()
                )));
            }
            Ok(true)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(BridgeError::Invalid(format!("could not inspect {}: {error}", path.display()))),
    }
}

fn ensure_safe_workflows_dir(project_root: &Path) -> Result<PathBuf, BridgeError> {
    let root_meta = fs::metadata(project_root)
        .map_err(|error| BridgeError::Invalid(format!("project folder {} is unavailable: {error}", project_root.display())))?;
    if !root_meta.is_dir() {
        return Err(BridgeError::Invalid(format!(
            "project path {} is not a directory",
            project_root.display()
        )));
    }

    let dot_bridge = project_root.join(".bridge");
    if !check_real_directory(&dot_bridge)? {
        fs::create_dir(&dot_bridge)
            .map_err(|error| BridgeError::Invalid(format!("could not create {}: {error}", dot_bridge.display())))?;
    }

    let workflows_dir = dot_bridge.join("workflows");
    if !check_real_directory(&workflows_dir)? {
        fs::create_dir(&workflows_dir)
            .map_err(|error| BridgeError::Invalid(format!("could not create {}: {error}", workflows_dir.display())))?;
    }

    let canon_root = fs::canonicalize(project_root)
        .map_err(|error| BridgeError::Invalid(format!("could not resolve {}: {error}", project_root.display())))?;
    let canon_dir = fs::canonicalize(&workflows_dir)
        .map_err(|error| BridgeError::Invalid(format!("could not resolve {}: {error}", workflows_dir.display())))?;
    if !canon_dir.starts_with(&canon_root) {
        return Err(BridgeError::Invalid(format!(
            "{} resolves outside the project checkout",
            workflows_dir.display()
        )));
    }
    Ok(workflows_dir)
}

/// Atomically write `content` to `<project_root>/<relative_path>`.
///
/// Returns `Ok(true)` when the file was written, or `Ok(false)` when the
/// existing file already had the exact same bytes.
pub fn write_file(project_root: &Path, relative_path: &str, content: &str) -> Result<bool, BridgeError> {
    let filename = validate_relative_path(relative_path)?;
    let workflows_dir = ensure_safe_workflows_dir(project_root)?;
    let destination = workflows_dir.join(filename);

    match fs::symlink_metadata(&destination) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(BridgeError::Invalid(format!(
                    "refusing to write through symlink at {}",
                    destination.display()
                )));
            }
            if !meta.is_file() {
                return Err(BridgeError::Invalid(format!(
                    "refusing to overwrite non-file at {}",
                    destination.display()
                )));
            }
            if let Ok(existing) = fs::read(&destination) {
                if existing == content.as_bytes() {
                    return Ok(false);
                }
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(BridgeError::Invalid(format!(
                "could not inspect {}: {error}",
                destination.display()
            )));
        }
    }

    let temp = workflows_dir.join(format!(".{filename}.bridge-tmp-{}", Uuid::new_v4()));
    let write_result = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .and_then(|mut file| {
            file.write_all(content.as_bytes())?;
            file.sync_all()
        })
        .map_err(|error| BridgeError::Invalid(format!("could not write {}: {error}", temp.display())))
        .and_then(|()| {
            fs::rename(&temp, &destination)
                .map_err(|error| BridgeError::Invalid(format!("could not replace {}: {error}", destination.display())))
        });

    if let Err(error) = write_result {
        // Best effort: a leftover temp file is hidden and never read back.
        fs::remove_file(&temp).ok();
        return Err(error);
    }
    Ok(true)
}

/// Safely remove an exported file from `<project_root>/<relative_path>`.
///
/// Returns `Ok(true)` when removed and `Ok(false)` when already absent.
/// Refuses symlinks and invalid paths.
pub fn remove_file(project_root: &Path, relative_path: &str) -> Result<bool, BridgeError> {
    let filename = validate_relative_path(relative_path)?;
    if !project_root.is_dir() {
        return Ok(false);
    }
    let dot_bridge = project_root.join(".bridge");
    if !check_real_directory(&dot_bridge)? {
        return Ok(false);
    }
    let workflows_dir = dot_bridge.join("workflows");
    if !check_real_directory(&workflows_dir)? {
        return Ok(false);
    }
    let canon_root = fs::canonicalize(project_root)
        .map_err(|error| BridgeError::Invalid(format!("could not resolve {}: {error}", project_root.display())))?;
    let canon_dir = fs::canonicalize(&workflows_dir)
        .map_err(|error| BridgeError::Invalid(format!("could not resolve {}: {error}", workflows_dir.display())))?;
    if !canon_dir.starts_with(&canon_root) {
        return Err(BridgeError::Invalid(format!(
            "{} resolves outside the project checkout",
            workflows_dir.display()
        )));
    }
    let destination = workflows_dir.join(filename);
    match fs::symlink_metadata(&destination) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(BridgeError::Invalid(format!(
                    "refusing to remove symlink at {}",
                    destination.display()
                )));
            }
            if !meta.is_file() {
                return Err(BridgeError::Invalid(format!(
                    "refusing to remove non-file at {}",
                    destination.display()
                )));
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => {
            return Err(BridgeError::Invalid(format!(
                "could not inspect {}: {error}",
                destination.display()
            )));
        }
    }
    fs::remove_file(&destination)
        .map_err(|error| BridgeError::Invalid(format!("could not remove {}: {error}", destination.display())))?;
    // Prune the folders only when empty; `remove_dir` refuses otherwise.
    fs::remove_dir(&workflows_dir).ok();
    fs::remove_dir(&dot_bridge).ok();
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn sample_project_definition() -> wire::WorkflowDefinition {
        wire::WorkflowDefinition {
            chain: None,
            name: "Daily PR Triage".into(),
            project_id: Some("proj-1".into()),
            steps: vec![
                wire::WorkflowStep {
                    harness: wire::HarnessId::parse("claude").unwrap(),
                    model: "sonnet".into(),
                    effort: Some("high".into()),
                    instructions: "Read open PRs.\nSummarise blockers.".into(),
                    servers: Some(vec!["claude_ai_Slack".into()]),
                    files: Some(wire::WorkflowFiles::None),
                    action: None,
                },
                wire::WorkflowStep {
                    harness: wire::HarnessId::parse("codex").unwrap(),
                    model: "gpt-5.5".into(),
                    effort: None,
                    instructions: "Run tests in the worktree.".into(),
                    servers: Some(vec![]),
                    files: Some(wire::WorkflowFiles::Worktree),
                    action: None,
                },
            ],
            trigger: wire::WorkflowTrigger::Event {
                event: wire::WorkflowEventKind::GithubPullRequestOpened,
                repo: Some("acme/app".into()),
                channel: None,
                from: Some("octocat".into()),
                batch: Some(wire::WorkflowBatch {
                    cron: "0 9 * * 1-5".into(),
                    timezone: "UTC".into(),
                }),
            },
            grants: vec![wire::WorkflowGrant {
                server: "claude_ai_Slack".into(),
                read: true,
                write: wire::WorkflowWriteAccess::Ask,
            }],
            always_allow: vec!["mcp__claude_ai_Slack__slack_send_message".into()],
            files: wire::WorkflowFiles::Worktree,
            budget: wire::WorkBriefLimits {
                max_wall_seconds: 900,
                max_turns: 20,
                max_tool_calls: 50,
                max_output_tokens: Some(8_000),
                cost_ceiling_microusd: Some(250_000),
            },
            expected_result: "A bulleted summary.".into(),
            notify: wire::WorkflowNotify { on_success: true },
        }
    }

    #[test]
    fn render_and_parse_round_trip_identically_with_same_digest() {
        let definition = sample_project_definition();
        let toml = render(&definition).unwrap();
        assert!(toml.starts_with(HEADER));
        assert!(!toml.contains("project_id"), "machine-local project_id must not appear in repo files");
        let parsed = parse(&toml, "proj-1").unwrap();
        assert_eq!(parsed, definition);
        assert_eq!(
            crate::workflows::definition_digest(&parsed).unwrap(),
            crate::workflows::definition_digest(&definition).unwrap()
        );
    }

    #[test]
    fn render_and_parse_preserve_optional_absent_and_empty_step_servers() {
        let mut definition = sample_project_definition();
        definition.trigger = wire::WorkflowTrigger::Manual;
        definition.grants.clear();
        definition.always_allow.clear();
        definition.expected_result.clear();
        definition.notify = wire::WorkflowNotify { on_success: false };
        definition.budget.max_output_tokens = None;
        definition.budget.cost_ceiling_microusd = None;
        definition.steps = vec![
            wire::WorkflowStep {
                harness: wire::HarnessId::parse("claude").unwrap(),
                model: "haiku".into(),
                effort: None,
                instructions: "Single line.".into(),
                servers: None,
                files: None,
                action: None,
            },
            wire::WorkflowStep {
                harness: wire::HarnessId::parse("codex").unwrap(),
                model: "gpt-5.5".into(),
                effort: None,
                instructions: "Worktree step.".into(),
                servers: Some(vec![]),
                files: Some(wire::WorkflowFiles::Worktree),
                action: None,
            },
        ];
        let toml = render(&definition).unwrap();
        let parsed = parse(&toml, "proj-1").unwrap();
        assert_eq!(parsed, definition);
        assert_eq!(parsed.steps[0].servers, None);
        assert_eq!(parsed.steps[1].servers, Some(vec![]));
        assert!(!toml.contains("[notify]"), "default notify is omitted");
        assert!(!toml.contains("always_allow"), "empty always_allow is omitted");
    }

    #[test]
    fn render_refuses_no_project_workflow() {
        let mut definition = sample_project_definition();
        definition.project_id = None;
        let error = render(&definition).unwrap_err();
        assert!(error.to_string().contains("project"));
    }

    #[test]
    fn parse_refuses_unknown_fields_bad_schema_version_and_empty_project_id() {
        let definition = sample_project_definition();
        let valid = render(&definition).unwrap();

        let with_unknown_top = format!("{valid}\nsurprise = true\n");
        assert!(parse(&with_unknown_top, "proj-1").is_err());

        let with_project_id = format!("{valid}\nproject_id = \"proj-1\"\n");
        assert!(parse(&with_project_id, "proj-1").is_err());

        let bad_version = valid.replace("schema_version = 1", "schema_version = 99");
        let err = parse(&bad_version, "proj-1").unwrap_err().to_string();
        assert!(err.contains("schema_version"), "unexpected error: {err}");

        assert!(parse(&valid, "   ").is_err());
        assert!(parse("not = [valid toml", "proj-1").is_err());
    }

    #[test]
    fn slug_for_name_normalises_punctuation_unicode_and_length() {
        assert_eq!(slug_for_name("Daily PR Triage"), "daily-pr-triage");
        assert_eq!(slug_for_name("  Fix: CI / Flakes!!  "), "fix-ci-flakes");
        assert_eq!(slug_for_name("🚀 日本語"), "workflow");
        let long = "a".repeat(100);
        assert_eq!(slug_for_name(&long).len(), MAX_SLUG_LEN);
        let dash_at_boundary = format!("{} b", "a".repeat(MAX_SLUG_LEN - 1));
        assert!(!slug_for_name(&dash_at_boundary).ends_with('-'));
    }

    #[test]
    fn choose_relative_path_avoids_db_and_disk_collisions() {
        let dir = tempfile::tempdir().unwrap();
        let taken = BTreeSet::new();
        let first = choose_relative_path(dir.path(), "11112222-aaaa", "Daily Triage", &taken);
        assert_eq!(first, ".bridge/workflows/daily-triage.toml");

        let taken = BTreeSet::from([first.clone()]);
        let second = choose_relative_path(dir.path(), "33334444-bbbb", "Daily Triage", &taken);
        assert_eq!(second, ".bridge/workflows/daily-triage-33334444.toml");

        // Non-alphanumeric workflow id falls back cleanly to "id".
        let fallback_id = choose_relative_path(dir.path(), "---", "Daily Triage", &taken);
        assert_eq!(fallback_id, ".bridge/workflows/daily-triage-id.toml");

        // Pre-existing untracked file on disk also triggers disambiguation.
        write_file(dir.path(), &first, "unrelated").unwrap();
        let on_disk = choose_relative_path(dir.path(), "55556666-cccc", "Daily Triage", &BTreeSet::new());
        assert_eq!(on_disk, ".bridge/workflows/daily-triage-55556666.toml");

        // Collision on both primary and short-id falls back to numeric suffix.
        let both_taken = BTreeSet::from([first, ".bridge/workflows/daily-triage-55556666.toml".into()]);
        let numbered = choose_relative_path(dir.path(), "55556666-cccc", "Daily Triage", &both_taken);
        assert_eq!(numbered, ".bridge/workflows/daily-triage-55556666-2.toml");
    }

    #[test]
    fn validate_relative_path_rejects_escapes_and_non_toml() {
        assert_eq!(validate_relative_path(".bridge/workflows/a-b_1.toml").unwrap(), "a-b_1.toml");
        assert_eq!(validate_relative_path(".bridge/workflows/abc.toml").unwrap(), "abc.toml");
        assert_eq!(validate_relative_path(".bridge/workflows/0123.toml").unwrap(), "0123.toml");
        assert_eq!(validate_relative_path(".bridge/workflows/a_b.toml").unwrap(), "a_b.toml");
        assert_eq!(validate_relative_path(".bridge/workflows/a-b.toml").unwrap(), "a-b.toml");
        for bad in [
            "../evil.toml",
            ".bridge/workflows/../evil.toml",
            ".bridge/workflows/sub/a.toml",
            ".bridge/workflows/.hidden.toml",
            ".bridge/workflows/.toml",
            ".bridge/workflows/a.yaml",
            ".bridge/workflows/Upper.toml",
            ".bridge/workflows/a b.toml",
            ".other/workflows/a.toml",
            ".bridge/other/a.toml",
            "/abs/.bridge/workflows/a.toml",
            ".bridge//workflows/a.toml",
        ] {
            assert!(validate_relative_path(bad).is_err(), "expected refusal for {bad}");
        }
    }

    #[test]
    fn write_is_atomic_skips_identical_content_and_remove_cleans_empty_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let path = ".bridge/workflows/triage.toml";
        let content = render(&sample_project_definition()).unwrap();

        assert!(write_file(dir.path(), path, &content).unwrap(), "first write writes");
        assert!(!write_file(dir.path(), path, &content).unwrap(), "identical content skips rewrite");
        assert_eq!(fs::read_to_string(dir.path().join(path)).unwrap(), content);

        let updated = format!("{content}\n");
        assert!(write_file(dir.path(), path, &updated).unwrap(), "changed content rewrites");
        assert_eq!(fs::read_to_string(dir.path().join(path)).unwrap(), updated);

        assert!(remove_file(dir.path(), path).unwrap());
        assert!(!dir.path().join(path).exists());
        assert!(!dir.path().join(".bridge").exists(), "empty .bridge dirs are cleaned up");
        assert!(!remove_file(dir.path(), path).unwrap(), "second remove is a no-op");

        // Missing root, missing .bridge/workflows, and missing file all return Ok(false).
        assert!(!remove_file(&dir.path().join("no-such-root"), path).unwrap());
        fs::create_dir(dir.path().join(".bridge")).unwrap();
        assert!(!remove_file(dir.path(), path).unwrap());
        fs::create_dir(dir.path().join(".bridge/workflows")).unwrap();
        assert!(!remove_file(dir.path(), path).unwrap());
    }

    #[test]
    fn non_directory_parents_and_directory_targets_are_refused() {
        // File at .bridge
        let repo1 = tempfile::tempdir().unwrap();
        fs::write(repo1.path().join(".bridge"), "not a dir").unwrap();
        assert!(write_file(repo1.path(), ".bridge/workflows/a.toml", "x").is_err());
        assert!(remove_file(repo1.path(), ".bridge/workflows/a.toml").is_err());

        // File at .bridge/workflows
        let repo2 = tempfile::tempdir().unwrap();
        fs::create_dir(repo2.path().join(".bridge")).unwrap();
        fs::write(repo2.path().join(".bridge/workflows"), "not a dir").unwrap();
        assert!(write_file(repo2.path(), ".bridge/workflows/a.toml", "x").is_err());
        assert!(remove_file(repo2.path(), ".bridge/workflows/a.toml").is_err());

        // Directory at target .toml path
        let repo3 = tempfile::tempdir().unwrap();
        fs::create_dir_all(repo3.path().join(".bridge/workflows/a.toml")).unwrap();
        assert!(write_file(repo3.path(), ".bridge/workflows/a.toml", "x").is_err());
        assert!(remove_file(repo3.path(), ".bridge/workflows/a.toml").is_err());

        // Non-directory project root
        let repo4 = tempfile::tempdir().unwrap();
        let file_root = repo4.path().join("not-a-dir");
        fs::write(&file_root, "plain file").unwrap();
        assert!(write_file(&file_root, ".bridge/workflows/a.toml", "x").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_at_any_segment_are_refused_for_write_and_remove() {
        use std::os::unix::fs::symlink;

        let outside = tempfile::tempdir().unwrap();
        let secret = outside.path().join("secret.toml");
        fs::write(&secret, "keep me").unwrap();

        // 1. Symlink at .bridge
        let repo1 = tempfile::tempdir().unwrap();
        symlink(outside.path(), repo1.path().join(".bridge")).unwrap();
        assert!(write_file(repo1.path(), ".bridge/workflows/a.toml", "x").is_err());
        assert!(remove_file(repo1.path(), ".bridge/workflows/a.toml").is_err());

        // 2. Symlink at .bridge/workflows
        let repo2 = tempfile::tempdir().unwrap();
        fs::create_dir(repo2.path().join(".bridge")).unwrap();
        symlink(outside.path(), repo2.path().join(".bridge/workflows")).unwrap();
        assert!(write_file(repo2.path(), ".bridge/workflows/a.toml", "x").is_err());
        assert!(remove_file(repo2.path(), ".bridge/workflows/a.toml").is_err());

        // 3. Symlink at target file
        let repo3 = tempfile::tempdir().unwrap();
        fs::create_dir_all(repo3.path().join(".bridge/workflows")).unwrap();
        symlink(&secret, repo3.path().join(".bridge/workflows/a.toml")).unwrap();
        assert!(write_file(repo3.path(), ".bridge/workflows/a.toml", "overwrite").is_err());
        assert!(remove_file(repo3.path(), ".bridge/workflows/a.toml").is_err());
        assert_eq!(fs::read_to_string(&secret).unwrap(), "keep me");
    }

    fn arb_files() -> impl Strategy<Value = wire::WorkflowFiles> {
        prop_oneof![Just(wire::WorkflowFiles::None), Just(wire::WorkflowFiles::Worktree)]
    }

    fn arb_trigger() -> impl Strategy<Value = wire::WorkflowTrigger> {
        let opt_text = prop::option::of("[A-Za-z0-9_./ -]{1,24}");
        let event_kind = prop_oneof![
            Just(wire::WorkflowEventKind::SlackMention),
            Just(wire::WorkflowEventKind::SlackDirectMessage),
            Just(wire::WorkflowEventKind::SlackThreadReply),
            Just(wire::WorkflowEventKind::GithubPullRequestOpened),
            Just(wire::WorkflowEventKind::GithubIssueOpened),
            Just(wire::WorkflowEventKind::GithubReviewRequested),
            Just(wire::WorkflowEventKind::GmailMessageReceived),
            Just(wire::WorkflowEventKind::LinearIssueAssigned),
            Just(wire::WorkflowEventKind::NotionPageCreated),
        ];
        prop_oneof![
            Just(wire::WorkflowTrigger::Manual),
            Just(wire::WorkflowTrigger::Schedule {
                cron: "0 9 * * 1-5".into(),
                timezone: "UTC".into(),
            }),
            (event_kind, opt_text.clone(), opt_text.clone(), opt_text, any::<bool>()).prop_map(
                |(event, repo, channel, from, batched)| wire::WorkflowTrigger::Event {
                    event,
                    repo,
                    channel,
                    from,
                    batch: batched.then(|| wire::WorkflowBatch {
                        cron: "0 9 * * 1-5".into(),
                        timezone: "UTC".into(),
                    }),
                },
            ),
        ]
    }

    proptest! {
        #[test]
        fn prop_slug_always_produces_a_valid_relative_path(name in ".*") {
            let slug = slug_for_name(&name);
            prop_assert!(!slug.is_empty());
            prop_assert!(slug.len() <= MAX_SLUG_LEN);
            let rel = format!("{REPO_WORKFLOWS_DIR}/{slug}.toml");
            prop_assert!(validate_relative_path(&rel).is_ok());
        }

        #[test]
        fn prop_arbitrary_project_definitions_round_trip_losslessly(
            name in "[A-Za-z0-9 _:/-]{1,40}",
            instructions in "[\\x20-\\x7E\\n]{1,120}",
            expected_result in "[\\x20-\\x7E]{0,60}",
            trigger in arb_trigger(),
            files in arb_files(),
            step_servers in prop::option::of(prop::collection::vec("[a-zA-Z0-9_.-]{1,16}", 0..3)),
            step_files in prop::option::of(arb_files()),
            effort in prop::option::of(prop_oneof![Just("low".to_owned()), Just("high".to_owned())]),
            max_output_tokens in prop::option::of(1_i64..100_000),
            cost_ceiling_microusd in prop::option::of(1_i64..10_000_000),
            on_success in any::<bool>(),
            write_ask in any::<bool>(),
        ) {
            let definition = wire::WorkflowDefinition {
                chain: None,
                name,
                project_id: Some("proj-prop".into()),
                steps: vec![wire::WorkflowStep {
                    harness: wire::HarnessId::parse("claude").unwrap(),
                    model: "sonnet".into(),
                    effort,
                    instructions,
                    servers: step_servers,
                    files: step_files,
                    action: None,
                }],
                trigger,
                grants: vec![wire::WorkflowGrant {
                    server: "claude_ai_Slack".into(),
                    read: true,
                    write: if write_ask { wire::WorkflowWriteAccess::Ask } else { wire::WorkflowWriteAccess::Never },
                }],
                always_allow: if write_ask { vec!["mcp__claude_ai_Slack__post".into()] } else { vec![] },
                files,
                budget: wire::WorkBriefLimits {
                    max_wall_seconds: 600,
                    max_turns: 24,
                    max_tool_calls: 64,
                    max_output_tokens,
                    cost_ceiling_microusd,
                },
                expected_result,
                notify: wire::WorkflowNotify { on_success },
            };
            let rendered = render(&definition).unwrap();
            let parsed = parse(&rendered, "proj-prop").unwrap();
            prop_assert_eq!(parsed, definition);
        }

        #[test]
        fn prop_parse_never_panics_on_arbitrary_input(text in ".*") {
            parse(&text, "proj-1").ok();
        }
    }
}
