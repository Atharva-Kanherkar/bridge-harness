//! Safe task-branch push and draft PR delivery/update for Auto sandbox runs.
//!
//! Only `<head>:refs/heads/<branch>` is pushed (validated as a [`TaskBranch`],
//! never `main` or another non-task ref), adding `--force-with-lease` against
//! the prior recorded head when resuming a branch. Git runs with hooks disabled,
//! `push.followTags=false`, `protocol.allow=never`, only the target transport
//! enabled, and credentials injected via `GIT_CONFIG_*` `http.extraHeader`
//! (never argv). Agent-written text (commit subjects, summaries) is wrapped
//! in inert code spans so `@mentions` or closing keywords cannot trigger
//! GitHub actions. Branches modifying `.github/workflows/` are refused unless
//! the caller sets `allow_workflow_changes = true`.

use std::path::Path;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde::Serialize;
use serde_json::{json, Value};
use zeroize::Zeroizing;

use super::evidence::HostEvidenceManifest;
use super::toolchain::{ToolchainFlag, ToolchainLedger};
use crate::factory::git_tokens::{RepoSlug, TaskBranch};
use crate::factory::sandbox::{run_process, ExportedBranch, Redactor};

const PUSH_TIMEOUT: Duration = Duration::from_secs(300);
const GIT_TIMEOUT: Duration = Duration::from_secs(60);
const API_TIMEOUT: Duration = Duration::from_secs(30);
pub const GITHUB_API: &str = "https://api.github.com";
/// GitHub refuses longer titles.
pub const MAX_TITLE_CHARS: usize = 256;
/// GitHub refuses bodies past 65 536 characters; leave headroom.
pub const MAX_BODY_BYTES: usize = 60_000;
/// Maximum characters rendered for one agent-written commit subject.
pub const MAX_SUBJECT_CHARS: usize = 120;
/// Maximum commits listed individually before summarizing the rest.
pub const MAX_LISTED_COMMITS: usize = 50;
/// Maximum toolchain flags listed individually in the PR body.
pub const MAX_LISTED_FLAGS: usize = 30;
/// Directory whose edits trigger workflow-change refusal by default.
const WORKFLOW_DIR: &str = ".github/workflows";

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DeliveryError {
    #[error("{message}")]
    Invalid { code: &'static str, message: String },
    #[error("git push failed: {0}")]
    Push(String),
    #[error("GitHub refused the pull request ({status}): {message}")]
    Api { status: u16, message: String },
    #[error("GitHub could not be reached: {0}")]
    Transport(String),
}

impl DeliveryError {
    fn invalid(code: &'static str, message: impl Into<String>) -> Self {
        Self::Invalid {
            code,
            message: message.into(),
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            Self::Invalid { code, .. } => code,
            Self::Push(_) => "push_failed",
            Self::Api { .. } => "github_refused",
            Self::Transport(_) => "github_unreachable",
        }
    }
}

/// Destination repository and sole allowed git transport protocol.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushTarget {
    url: String,
    protocol: &'static str,
}

impl PushTarget {
    /// Repository on github.com over `https`.
    pub fn github(slug: &RepoSlug) -> Self {
        Self {
            url: format!("https://github.com/{}/{}.git", slug.owner(), slug.name()),
            protocol: "https",
        }
    }

    /// Local bare repository over `file`, used in unit tests.
    #[cfg(test)]
    pub(crate) fn local(path: &Path) -> Self {
        Self {
            url: path.to_string_lossy().to_string(),
            protocol: "file",
        }
    }
}

/// Pull request metadata produced by Bridge for an Auto sandbox run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequestDraft {
    pub title: String,
    pub body: String,
    /// Target branch name (for example `main`).
    pub base: String,
    /// Permit pushing changes under `.github/workflows/`.
    pub allow_workflow_changes: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRef {
    pub number: u64,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeliveredPullRequest {
    pub number: u64,
    pub url: String,
    pub branch: String,
    pub head: String,
    /// `true` when a new pull request was opened.
    pub created: bool,
    /// `true` when an existing pull request was updated in place.
    pub updated: bool,
}

/// Parameters for opening a new pull request.
#[derive(Debug, Clone, Copy)]
pub struct NewPull<'a> {
    pub title: &'a str,
    pub body: &'a str,
    pub head: &'a str,
    pub base: &'a str,
}

/// Result of calling [`GithubPulls::create`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Created {
    Opened(PullRef),
    /// An open pull request already exists for this head branch.
    AlreadyOpen,
}

/// Pull request API abstraction; unit tests substitute a fake.
pub trait GithubPulls: Send + Sync {
    fn create(
        &self,
        slug: &RepoSlug,
        token: &str,
        pull: &NewPull<'_>,
    ) -> Result<Created, DeliveryError>;
    fn find_open(
        &self,
        slug: &RepoSlug,
        token: &str,
        branch: &str,
    ) -> Result<Option<PullRef>, DeliveryError>;
    /// Returns `true` when pull request `number` is currently in `open` state.
    fn is_open(
        &self,
        slug: &RepoSlug,
        token: &str,
        number: u64,
    ) -> Result<bool, DeliveryError>;
    fn update(
        &self,
        slug: &RepoSlug,
        token: &str,
        number: u64,
        title: &str,
        body: &str,
    ) -> Result<PullRef, DeliveryError>;
}

/// GitHub REST API implementation of [`GithubPulls`].
pub struct GithubRest {
    http: reqwest::blocking::Client,
    api: String,
}

impl GithubRest {
    pub fn new() -> Result<Self, DeliveryError> {
        Self::with_api(GITHUB_API.into())
    }

    pub fn with_api(api: String) -> Result<Self, DeliveryError> {
        let http = reqwest::blocking::Client::builder()
            .timeout(API_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| DeliveryError::Transport(error.to_string()))?;
        Ok(Self {
            http,
            api: api.trim_end_matches('/').to_string(),
        })
    }

    fn request(
        &self,
        method: reqwest::Method,
        path: &str,
        token: &str,
    ) -> reqwest::blocking::RequestBuilder {
        self.http
            .request(method, format!("{}{path}", self.api))
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .header("User-Agent", "bridge-auto")
            .bearer_auth(token)
    }

    fn post_pull(
        &self,
        slug: &RepoSlug,
        token: &str,
        pull: &NewPull<'_>,
        draft: bool,
    ) -> Result<(u16, Value), DeliveryError> {
        let response = self
            .request(
                reqwest::Method::POST,
                &format!("/repos/{}/{}/pulls", slug.owner(), slug.name()),
                token,
            )
            .json(&json!({
                "title": pull.title,
                "body": pull.body,
                "head": pull.head,
                "base": pull.base,
                "draft": draft,
                "maintainer_can_modify": false,
            }))
            .send()
            .map_err(|error| DeliveryError::Transport(error.without_url().to_string()))?;
        let status = response.status().as_u16();
        let body = response.json::<Value>().unwrap_or(Value::Null);
        Ok((status, body))
    }
}

fn api_message(body: &Value) -> String {
    let mut parts: Vec<String> = body
        .get("message")
        .and_then(Value::as_str)
        .map(str::to_string)
        .into_iter()
        .collect();
    if let Some(errors) = body.get("errors").and_then(Value::as_array) {
        parts.extend(
            errors
                .iter()
                .filter_map(|error| error.get("message").and_then(Value::as_str))
                .map(str::to_string),
        );
    }
    let text = if parts.is_empty() {
        "no message".to_string()
    } else {
        parts.join("; ")
    };
    text.chars().take(300).collect()
}

fn pull_ref(body: &Value) -> Option<PullRef> {
    Some(PullRef {
        number: body.get("number")?.as_u64()?,
        url: body.get("html_url")?.as_str()?.to_string(),
    })
}

fn query_value(text: &str) -> String {
    text.bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || b"-_.~".contains(&byte) {
                char::from(byte).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}

impl GithubPulls for GithubRest {
    fn create(
        &self,
        slug: &RepoSlug,
        token: &str,
        pull: &NewPull<'_>,
    ) -> Result<Created, DeliveryError> {
        let (mut status, mut body) = self.post_pull(slug, token, pull, true)?;
        // Private repositories on free plans reject draft PRs with 422.
        if status == 422 && api_message(&body).to_ascii_lowercase().contains("draft") {
            (status, body) = self.post_pull(slug, token, pull, false)?;
        }
        match status {
            201 => pull_ref(&body)
                .map(Created::Opened)
                .ok_or_else(|| DeliveryError::Api {
                    status,
                    message: "no number or html_url".into(),
                }),
            422 if api_message(&body).to_ascii_lowercase().contains("already exists") => {
                Ok(Created::AlreadyOpen)
            }
            _ => Err(DeliveryError::Api {
                status,
                message: api_message(&body),
            }),
        }
    }

    fn find_open(
        &self,
        slug: &RepoSlug,
        token: &str,
        branch: &str,
    ) -> Result<Option<PullRef>, DeliveryError> {
        let head_param = query_value(&format!("{}:{branch}", slug.owner()));
        let response = self
            .request(
                reqwest::Method::GET,
                &format!(
                    "/repos/{}/{}/pulls?state=open&head={head_param}",
                    slug.owner(),
                    slug.name()
                ),
                token,
            )
            .send()
            .map_err(|error| DeliveryError::Transport(error.without_url().to_string()))?;
        let status = response.status().as_u16();
        let body = response.json::<Value>().unwrap_or(Value::Null);
        if status != 200 {
            return Err(DeliveryError::Api {
                status,
                message: api_message(&body),
            });
        }
        Ok(body
            .as_array()
            .and_then(|pulls| pulls.first())
            .and_then(pull_ref))
    }

    fn is_open(
        &self,
        slug: &RepoSlug,
        token: &str,
        number: u64,
    ) -> Result<bool, DeliveryError> {
        let response = self
            .request(
                reqwest::Method::GET,
                &format!("/repos/{}/{}/pulls/{number}", slug.owner(), slug.name()),
                token,
            )
            .send()
            .map_err(|error| DeliveryError::Transport(error.without_url().to_string()))?;
        let status = response.status().as_u16();
        if status == 404 {
            return Ok(false);
        }
        let body = response.json::<Value>().unwrap_or(Value::Null);
        if status != 200 {
            return Err(DeliveryError::Api {
                status,
                message: api_message(&body),
            });
        }
        Ok(body.get("state").and_then(Value::as_str) == Some("open"))
    }

    fn update(
        &self,
        slug: &RepoSlug,
        token: &str,
        number: u64,
        title: &str,
        body: &str,
    ) -> Result<PullRef, DeliveryError> {
        let response = self
            .request(
                reqwest::Method::PATCH,
                &format!("/repos/{}/{}/pulls/{number}", slug.owner(), slug.name()),
                token,
            )
            .json(&json!({
                "title": title,
                "body": body,
            }))
            .send()
            .map_err(|error| DeliveryError::Transport(error.without_url().to_string()))?;
        let status = response.status().as_u16();
        let value = response.json::<Value>().unwrap_or(Value::Null);
        if status != 200 {
            return Err(DeliveryError::Api {
                status,
                message: api_message(&value),
            });
        }
        pull_ref(&value).ok_or_else(|| DeliveryError::Api {
            status,
            message: "no number or html_url".into(),
        })
    }
}

fn is_object_id(text: &str) -> bool {
    matches!(text.len(), 40 | 64)
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Sanitizes a goal title into a single-line GitHub pull request title.
pub fn pr_title(goal_title: &str) -> String {
    let line: String = goal_title
        .lines()
        .next()
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control())
        .collect();
    let line = line.trim();
    let line = if line.is_empty() {
        "Bridge Auto run"
    } else {
        line
    };
    line.chars().take(MAX_TITLE_CHARS).collect()
}

/// Formats untrusted text as a single-line inert code span with backticks and
/// control characters stripped so GitHub never expands mentions or links.
pub fn code_span(text: &str, max: usize) -> String {
    let line: String = text
        .lines()
        .next()
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control() && *c != '`')
        .collect();
    let line = line.trim();
    if line.is_empty() {
        return "`(empty)`".into();
    }
    let mut kept: String = line.chars().take(max).collect();
    if line.chars().count() > max {
        kept.push_str("...");
    }
    format!("`{kept}`")
}

fn short_digest(id: &str) -> String {
    id.chars().take(12).collect()
}

fn enum_label(value: &impl Serialize) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| "other".to_string())
}

fn truncate_utf8_bytes(mut text: String, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text;
    }
    let suffix = "\n\n_(truncated to fit GitHub pull request body limit)_\n";
    let budget = max_bytes.saturating_sub(suffix.len());
    let mut cut = budget.min(text.len());
    while cut > 0 && !text.is_char_boundary(cut) {
        cut -= 1;
    }
    text.truncate(cut);
    text.push_str(suffix);
    text
}

fn render_evidence_section(body: &mut String, manifest: &HostEvidenceManifest) {
    body.push_str("\n## Evidence (reported by agent)\n\n");
    if manifest.items.is_empty() {
        body.push_str("- No evidence items requested or provided (`not_provided`).\n");
        return;
    }
    for item in &manifest.items {
        let kind = enum_label(&item.kind);
        let status_label = if item.request_id == "toolchain-ledger" {
            "recorded".to_string()
        } else {
            match item.status.as_str() {
                "passed" => "reported passed".to_string(),
                "failed" => "reported failed".to_string(),
                "not_run" => "reported not_run".to_string(),
                other => other.to_string(),
            }
        };
        body.push_str(&format!(
            "- {} (`{}`): `{status_label}`",
            code_span(&item.request_id, 120),
            kind,
        ));
        if let Some(summary) = item.summary.as_deref().filter(|s| !s.trim().is_empty()) {
            body.push_str(&format!(" - {}", code_span(summary, 200)));
        }
        if let Some(note) = item.note.as_deref().filter(|s| !s.trim().is_empty()) {
            body.push_str(&format!(" ({})", code_span(note, 180)));
        }
        body.push('\n');
        for file in &item.files {
            body.push_str(&format!(
                "  - file: {} (`sha256:{}`, {} bytes)\n",
                code_span(&file.path, 200),
                short_digest(&file.sha256),
                file.bytes
            ));
        }
    }
}

fn render_deliverables_section(body: &mut String, manifest: &HostEvidenceManifest) {
    let off_git: Vec<_> = manifest.deliverables.iter().filter(|d| !d.in_git).collect();
    if off_git.is_empty() {
        return;
    }
    body.push_str("\n## Non-git deliverables (host-hashed)\n\n");
    for deliv in off_git {
        let kind = enum_label(&deliv.kind);
        body.push_str(&format!("- {} (`{}`)", code_span(&deliv.id, 120), kind));
        if let Some(path) = deliv.path.as_deref() {
            body.push_str(&format!(" path {}", code_span(path, 200)));
        }
        match (deliv.sha256.as_deref(), deliv.bytes) {
            (Some(digest), Some(bytes)) => {
                body.push_str(&format!(": `sha256:{digest}` ({bytes} bytes)"));
            }
            _ => {
                body.push_str(": `not_provided`");
            }
        }
        if let Some(note) = deliv.note.as_deref().filter(|s| !s.trim().is_empty()) {
            body.push_str(&format!(" ({})", code_span(note, 160)));
        }
        body.push('\n');
    }
}

fn render_toolchain_section(body: &mut String, ledger: &ToolchainLedger) {
    body.push_str("\n## Toolchain ledger\n\n");
    body.push_str(&format!(
        "- {} installed or updated package{}, digest `{}`\n",
        ledger.entries.len(),
        if ledger.entries.len() == 1 { "" } else { "s" },
        short_digest(&ledger.digest),
    ));
    let mut flagged = 0usize;
    let mut total_flags = 0usize;
    for entry in &ledger.entries {
        for flag in &entry.flags {
            total_flags += 1;
            if flagged >= MAX_LISTED_FLAGS {
                continue;
            }
            flagged += 1;
            let label = match flag {
                ToolchainFlag::RecentlyPublished { published_days_ago } => {
                    format!("`recently_published` ({published_days_ago}d ago)")
                }
                ToolchainFlag::RegistryUnknown => "`registry_unknown` (404)".to_string(),
                ToolchainFlag::RawUrlInstall { url } => {
                    format!("`raw_url_install` ({})", code_span(url, 160))
                }
                ToolchainFlag::PipedShellInstall { command } => {
                    format!("`piped_shell_install` ({})", code_span(command, 160))
                }
            };
            body.push_str(&format!(
                "- flag (informational): `{}` {} {}: {label}\n",
                entry.manager.as_str(),
                code_span(&entry.name, 100),
                code_span(&entry.version, 60),
            ));
        }
    }
    if total_flags > flagged {
        body.push_str(&format!(
            "- and {} more informational flags\n",
            total_flags - flagged
        ));
    }
}

/// Renders a pull request body summarizing an Auto sandbox run.
///
/// Evidence is explicitly labeled as **reported by agent** (collected,
/// scrubbed, and SHA-256 hashed on the host, never Bridge-verified). All
/// agent-authored strings go through [`code_span`].
pub fn render_evidence_pr_body(
    goal_title: &str,
    sandbox_digest: &str,
    exported: &ExportedBranch,
    commits: &[(String, String)],
    manifest: &HostEvidenceManifest,
    ledger: &ToolchainLedger,
) -> String {
    let mut body = format!(
        "Opened by Bridge Auto from an isolated sandbox run.\n\
        Evidence below is **reported by agent** (collected, scrubbed, and SHA-256 hashed by Bridge on the host; not Bridge-verified).\n\n\
        - Goal: {}\n\
        - Sandbox: {}\n\
        - Branch: {}\n\
        - Base: `{}`, head: `{}`, {} commit{}\n\
        - Toolchain ledger digest: `{}`\n",
        code_span(goal_title, MAX_TITLE_CHARS),
        code_span(sandbox_digest, 200),
        code_span(&exported.branch, 255),
        short_digest(&exported.base),
        short_digest(&exported.head),
        exported.commits,
        if exported.commits == 1 { "" } else { "s" },
        short_digest(&ledger.digest),
    );

    render_evidence_section(&mut body, manifest);
    render_deliverables_section(&mut body, manifest);
    render_toolchain_section(&mut body, ledger);

    if !manifest.notes.is_empty() {
        body.push_str("\n## Notes\n\n");
        for note in manifest.notes.iter().take(20) {
            body.push_str(&format!("- {}\n", code_span(note, 240)));
        }
    }

    body.push_str("\n## Commits (as the agent wrote them)\n\n");
    for (id, subject) in commits.iter().take(MAX_LISTED_COMMITS) {
        body.push_str(&format!(
            "- `{}` {}\n",
            short_digest(id),
            code_span(subject, MAX_SUBJECT_CHARS)
        ));
    }
    if commits.len() > MAX_LISTED_COMMITS {
        body.push_str(&format!(
            "- and {} more\n",
            commits.len() - MAX_LISTED_COMMITS
        ));
    }

    truncate_utf8_bytes(body, MAX_BODY_BYTES)
}

fn git_in(repo: &Path) -> std::process::Command {
    let mut command = crate::git::git_command(repo);
    command
        .args(["-c", "credential.helper=", "-c", "core.hooksPath=/dev/null"])
        .env_clear()
        .env(
            "PATH",
            std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into()),
        )
        .env("HOME", std::env::temp_dir())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_TERMINAL_PROMPT", "0");
    command
}

fn git_text(repo: &Path, args: &[&str]) -> Result<String, DeliveryError> {
    let mut command = git_in(repo);
    command.args(args);
    let out = run_process(command, None, GIT_TIMEOUT, 1024 * 1024)
        .map_err(|error| DeliveryError::Push(format!("git could not run: {error}")))?;
    if !out.success() {
        return Err(DeliveryError::Push(format!(
            "git {} failed: {}",
            args.first().unwrap_or(&""),
            out.stderr_text()
        )));
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

/// Returns `(commit_sha, subject)` pairs on the exported branch past its base,
/// oldest first.
pub fn commit_subjects(
    repo: &Path,
    exported: &ExportedBranch,
) -> Result<Vec<(String, String)>, DeliveryError> {
    let range = format!("{}..{}", exported.base, exported.head);
    let text = git_text(repo, &["log", "--reverse", "--format=%H%x00%s", &range])?;
    Ok(text
        .lines()
        .filter_map(|line| line.split_once('\0'))
        .map(|(id, subject)| (id.to_string(), subject.to_string()))
        .collect())
}

/// Paths under `.github/workflows/` changed between `exported.base` and
/// `exported.head`.
pub fn workflow_changes(
    repo: &Path,
    exported: &ExportedBranch,
) -> Result<Vec<String>, DeliveryError> {
    let text = git_text(
        repo,
        &[
            "diff",
            "--no-renames",
            "--no-ext-diff",
            "--name-only",
            "-z",
            &exported.base,
            &exported.head,
            "--",
        ],
    )?;
    Ok(text
        .split('\0')
        .filter(|path| {
            *path == WORKFLOW_DIR
                || path
                    .strip_prefix(WORKFLOW_DIR)
                    .is_some_and(|rest| rest.starts_with('/'))
        })
        .map(str::to_string)
        .collect())
}

fn validate(
    exported: &ExportedBranch,
    draft: &PullRequestDraft,
    token: &str,
) -> Result<TaskBranch, DeliveryError> {
    if exported.commits == 0 {
        return Err(DeliveryError::invalid(
            "nothing_to_deliver",
            "The task branch has no commits past its base.",
        ));
    }
    let branch = TaskBranch::new(&exported.branch)
        .map_err(|error| DeliveryError::invalid("invalid_branch", error.to_string()))?;
    if !is_object_id(&exported.head)
        || !is_object_id(&exported.base)
        || exported.head == exported.base
    {
        return Err(DeliveryError::invalid(
            "invalid_commit",
            "The exported head and base must be distinct commit ids.",
        ));
    }
    let base_ok = !draft.base.is_empty()
        && draft.base.len() <= 255
        && !draft.base.starts_with('-')
        && draft.base != exported.branch
        && draft
            .base
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_./".contains(&b))
        && !draft.base.contains("..")
        && !draft.base.ends_with('/')
        && !draft.base.ends_with(".lock");
    if !base_ok {
        return Err(DeliveryError::invalid(
            "invalid_base",
            format!("`{}` cannot be the base branch.", draft.base),
        ));
    }
    let title_ok = !draft.title.trim().is_empty()
        && draft.title.chars().count() <= MAX_TITLE_CHARS
        && !draft.title.chars().any(char::is_control);
    if !title_ok || draft.body.len() > MAX_BODY_BYTES {
        return Err(DeliveryError::invalid(
            "invalid_draft",
            "The title must be one line of at most 256 characters and the body at most 60 000 bytes.",
        ));
    }
    if token.is_empty() || !token.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(DeliveryError::invalid(
            "invalid_token",
            "The GitHub token is empty or not printable ASCII.",
        ));
    }
    Ok(branch)
}

fn push_task_branch(
    repo: &Path,
    branch: &TaskBranch,
    head: &str,
    expected_remote_head: Option<&str>,
    token: &str,
    target: &PushTarget,
    redactor: &Redactor,
) -> Result<(), DeliveryError> {
    let scrub = |text: String| redactor.text(&text).0;
    let refname = format!("refs/heads/{}", branch.as_str());
    let header = Zeroizing::new(format!(
        "Authorization: Basic {}",
        STANDARD.encode(format!("x-access-token:{token}"))
    ));
    let refspec = format!("{head}:{refname}");
    let mut command = git_in(repo);
    command
        .args([
            "-c",
            "push.followTags=false",
            "-c",
            "protocol.allow=never",
            "-c",
        ])
        .arg(format!("protocol.{}.allow=always", target.protocol))
        .args(["push", "--porcelain", "--no-verify", "--no-signed"]);
    if let Some(expected) = expected_remote_head.filter(|sha| is_object_id(sha)) {
        command.arg(format!("--force-with-lease={refname}:{expected}"));
    }
    command
        .args([&target.url, &refspec])
        .env("GIT_CONFIG_COUNT", "1")
        .env("GIT_CONFIG_KEY_0", "http.extraHeader")
        .env("GIT_CONFIG_VALUE_0", header.as_str());
    let pushed = run_process(command, None, PUSH_TIMEOUT, 1024 * 1024)
        .map_err(|error| DeliveryError::Push(scrub(format!("git could not run: {error}"))))?;
    if !pushed.success() {
        let detail = if pushed.timed_out {
            "timed out".to_string()
        } else {
            pushed.stderr_text()
        };
        return Err(DeliveryError::Push(scrub(detail)));
    }
    Ok(())
}

/// Pushes `<head>:refs/heads/<task-branch>` to `target` (using
/// `--force-with-lease=<ref>:<expected_remote_head>` when updating a prior run,
/// or a non-forced push for a fresh branch so remote commits written by humans
/// are never clobbered), then opens a new draft pull request or updates an
/// existing *open* pull request. If `existing_pr_number` is closed or merged,
/// opens a fresh pull request instead of mutating historical state.
///
/// Never pushes to `main`/default branches and never auto-merges.
#[allow(clippy::too_many_arguments)]
pub fn deliver_or_update(
    repo: &Path,
    slug: &RepoSlug,
    exported: &ExportedBranch,
    draft: &PullRequestDraft,
    existing_pr_number: Option<u64>,
    expected_remote_head: Option<&str>,
    token: &str,
    target: &PushTarget,
    pulls: &dyn GithubPulls,
) -> Result<DeliveredPullRequest, DeliveryError> {
    let branch = validate(exported, draft, token)?;
    let redactor = Redactor::new([token.to_string()]);
    let refname = format!("refs/heads/{}", branch.as_str());

    let local = git_text(
        repo,
        &["rev-parse", "--verify", "--quiet", "--end-of-options", &refname],
    )
    .unwrap_or_default();
    if local.trim() != exported.head {
        return Err(DeliveryError::invalid(
            "branch_moved",
            format!("{} no longer points at the exported head.", branch.as_str()),
        ));
    }
    if !draft.allow_workflow_changes {
        let changed = workflow_changes(repo, exported)?;
        if !changed.is_empty() {
            let listed: Vec<String> = changed.iter().take(5).map(|p| code_span(p, 200)).collect();
            return Err(DeliveryError::invalid(
                "workflow_change",
                format!(
                    "The branch changes GitHub workflows ({}), which would run with the repository's secrets once pushed.",
                    listed.join(", ")
                ),
            ));
        }
    }

    push_task_branch(repo, &branch, &exported.head, expected_remote_head, token, target, &redactor)?;

    let scrubbed = |error: DeliveryError| match error {
        DeliveryError::Api { status, message } => DeliveryError::Api {
            status,
            message: redactor.text(&message).0,
        },
        DeliveryError::Transport(message) => DeliveryError::Transport(redactor.text(&message).0),
        other => other,
    };

    if let Some(number) = existing_pr_number {
        if pulls.is_open(slug, token, number).map_err(scrubbed)? {
            let found = pulls
                .update(slug, token, number, &draft.title, &draft.body)
                .map_err(scrubbed)?;
            return Ok(DeliveredPullRequest {
                number: found.number,
                url: found.url,
                branch: branch.as_str().to_string(),
                head: exported.head.clone(),
                created: false,
                updated: true,
            });
        }
    }

    let pull = NewPull {
        title: &draft.title,
        body: &draft.body,
        head: branch.as_str(),
        base: &draft.base,
    };
    let (found, created, updated) = match pulls.create(slug, token, &pull).map_err(scrubbed)? {
        Created::Opened(found) => (found, true, false),
        Created::AlreadyOpen => {
            let open = pulls
                .find_open(slug, token, branch.as_str())
                .map_err(scrubbed)?
                .ok_or_else(|| DeliveryError::Api {
                    status: 422,
                    message: "GitHub says a pull request exists but lists none open".into(),
                })?;
            let refreshed = pulls
                .update(slug, token, open.number, &draft.title, &draft.body)
                .map_err(scrubbed)?;
            (refreshed, false, true)
        }
    };
    Ok(DeliveredPullRequest {
        number: found.number,
        url: found.url,
        branch: branch.as_str().to_string(),
        head: exported.head.clone(),
        created,
        updated,
    })
}
