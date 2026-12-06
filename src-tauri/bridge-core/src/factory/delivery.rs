//! A sandboxed task's last step: its branch goes to GitHub and a draft pull
//! request opens.
//!
//! A VM provider (microsandbox, E2B) hands its branch back as a bundle that
//! [`super::sandbox::SandboxProvider::export_branch`] fetches into the local
//! repository. Delivery then pushes exactly the exported head commit to the
//! task branch on GitHub and opens a draft pull request:
//!
//! - Only `+<head>:refs/heads/<branch>` is pushed: no tags, no other refs,
//!   whatever the VM left in the repository. The local ref must still be the
//!   exported head, so nothing moved it in between.
//! - git runs with hooks off, no credential helper, no global or system
//!   config, no terminal prompt, and only `https` allowed. The token reaches
//!   it through `GIT_CONFIG_*` in its environment, never argv.
//! - Bridge writes the body. Commit subjects are written by the agent, so
//!   each goes into a code span on one line: an `@mention` or `closes #1`
//!   there neither pings anyone nor closes anything.
//! - A branch that adds, changes or removes anything under
//!   `.github/workflows/` is refused unless the caller allows it: GitHub runs
//!   a pushed branch's workflows with the repository's secrets, so a new
//!   workflow file would run agent-written code with them.
//!
//! The token is whatever the caller supplies: the person's `gh` token for a
//! solo run. A GitHub App token with pull-request permission is a follow-up.

use std::path::Path;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde_json::{json, Value};
use zeroize::Zeroizing;

use super::git_tokens::{RepoSlug, TaskBranch};
use super::sandbox::{run_process, ExportedBranch, Redactor};

const PUSH_TIMEOUT: Duration = Duration::from_secs(300);
const GIT_TIMEOUT: Duration = Duration::from_secs(60);
const API_TIMEOUT: Duration = Duration::from_secs(30);
pub const GITHUB_API: &str = "https://api.github.com";
/// GitHub refuses longer titles.
pub const MAX_TITLE_CHARS: usize = 256;
/// GitHub refuses bodies past 65 536 characters; leave room.
pub const MAX_BODY_BYTES: usize = 60_000;
/// How much of one agent-written subject the body shows.
pub const MAX_SUBJECT_CHARS: usize = 120;
/// How many commits the body lists before summarizing the rest.
pub const MAX_LISTED_COMMITS: usize = 50;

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
        Self::Invalid { code, message: message.into() }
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

/// Where the branch goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushTarget {
    url: String,
    /// The one git transport the push may use.
    protocol: &'static str,
}

impl PushTarget {
    /// The repository on github.com, over https.
    pub fn github(slug: &RepoSlug) -> Self {
        Self { url: format!("https://github.com/{}/{}.git", slug.owner(), slug.name()), protocol: "https" }
    }

    /// A local bare repository, for tests.
    #[cfg(test)]
    pub(crate) fn local(path: &Path) -> Self {
        Self { url: path.to_string_lossy().to_string(), protocol: "file" }
    }
}

/// What Bridge asks GitHub to open.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequestDraft {
    pub title: String,
    pub body: String,
    /// The branch the pull request targets, such as `main`.
    pub base: String,
    /// Push even when the branch touches `.github/workflows/`.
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
    /// `false` when one was already open for the branch.
    pub created: bool,
}

/// One pull request to open.
#[derive(Debug, Clone, Copy)]
pub struct NewPull<'a> {
    pub title: &'a str,
    pub body: &'a str,
    pub head: &'a str,
    pub base: &'a str,
}

/// What GitHub said to a create.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Created {
    Opened(PullRef),
    /// One is already open for this head.
    AlreadyOpen,
}

/// GitHub's pull request API. Tests substitute a fake.
pub trait GithubPulls: Send + Sync {
    fn create(&self, slug: &RepoSlug, token: &str, pull: &NewPull<'_>) -> Result<Created, DeliveryError>;
    fn find_open(&self, slug: &RepoSlug, token: &str, branch: &str) -> Result<Option<PullRef>, DeliveryError>;
}

/// GitHub's REST API.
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
        Ok(Self { http, api: api.trim_end_matches('/').to_string() })
    }

    fn request(&self, method: reqwest::Method, path: &str, token: &str) -> reqwest::blocking::RequestBuilder {
        self.http
            .request(method, format!("{}{path}", self.api))
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .header("User-Agent", "bridge-factory")
            .bearer_auth(token)
    }

    fn post_pull(&self, slug: &RepoSlug, token: &str, pull: &NewPull<'_>, draft: bool) -> Result<(u16, Value), DeliveryError> {
        let response = self
            .request(reqwest::Method::POST, &format!("/repos/{}/{}/pulls", slug.owner(), slug.name()), token)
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

/// GitHub's error text: `message` plus each `errors[].message`.
fn api_message(body: &Value) -> String {
    let mut parts: Vec<String> = body.get("message").and_then(Value::as_str).map(str::to_string).into_iter().collect();
    if let Some(errors) = body.get("errors").and_then(Value::as_array) {
        parts.extend(errors.iter().filter_map(|error| error.get("message").and_then(Value::as_str)).map(str::to_string));
    }
    let text = if parts.is_empty() { "no message".to_string() } else { parts.join("; ") };
    text.chars().take(300).collect()
}

fn pull_ref(body: &Value) -> Option<PullRef> {
    Some(PullRef { number: body.get("number")?.as_u64()?, url: body.get("html_url")?.as_str()?.to_string() })
}

/// Percent-encodes everything but RFC 3986 unreserved characters.
fn query_value(text: &str) -> String {
    text.bytes()
        .map(|byte| if byte.is_ascii_alphanumeric() || b"-_.~".contains(&byte) { char::from(byte).to_string() } else { format!("%{byte:02X}") })
        .collect()
}

impl GithubPulls for GithubRest {
    fn create(&self, slug: &RepoSlug, token: &str, pull: &NewPull<'_>) -> Result<Created, DeliveryError> {
        let (mut status, mut body) = self.post_pull(slug, token, pull, true)?;
        // Drafts need a paid plan on private repositories.
        if status == 422 && api_message(&body).to_ascii_lowercase().contains("draft") {
            (status, body) = self.post_pull(slug, token, pull, false)?;
        }
        match status {
            201 => pull_ref(&body).map(Created::Opened).ok_or_else(|| DeliveryError::Api { status, message: "no number or html_url".into() }),
            422 if api_message(&body).to_ascii_lowercase().contains("already exists") => Ok(Created::AlreadyOpen),
            _ => Err(DeliveryError::Api { status, message: api_message(&body) }),
        }
    }

    fn find_open(&self, slug: &RepoSlug, token: &str, branch: &str) -> Result<Option<PullRef>, DeliveryError> {
        let response = self
            .request(reqwest::Method::GET, &format!("/repos/{}/{}/pulls?state=open&head={}", slug.owner(), slug.name(), query_value(&format!("{}:{branch}", slug.owner()))), token)
            .send()
            .map_err(|error| DeliveryError::Transport(error.without_url().to_string()))?;
        let status = response.status().as_u16();
        let body = response.json::<Value>().unwrap_or(Value::Null);
        if status != 200 {
            return Err(DeliveryError::Api { status, message: api_message(&body) });
        }
        Ok(body.as_array().and_then(|pulls| pulls.first()).and_then(pull_ref))
    }
}

fn is_object_id(text: &str) -> bool {
    matches!(text.len(), 40 | 64) && text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// A one-line title GitHub accepts, from Bridge's task title.
pub fn pr_title(task_title: &str) -> String {
    let line: String = task_title.lines().next().unwrap_or("").chars().filter(|c| !c.is_control()).collect();
    let line = line.trim();
    let line = if line.is_empty() { "Bridge Factory task" } else { line };
    line.chars().take(MAX_TITLE_CHARS).collect()
}

/// `text` as one inert code span: first line only, control characters and
/// backticks dropped, at most `max` characters. GitHub links nothing inside
/// a code span, so mentions and issue references stay text.
pub fn code_span(text: &str, max: usize) -> String {
    let line: String = text.lines().next().unwrap_or("").chars().filter(|c| !c.is_control() && *c != '`').collect();
    let line = line.trim();
    if line.is_empty() {
        return "`(empty)`".into();
    }
    let mut kept: String = line.chars().take(max).collect();
    if line.chars().count() > max {
        kept.push('…');
    }
    format!("`{kept}`")
}

/// The body Bridge writes for a delivered task. Only the commit subjects
/// come from the agent, and each is a code span.
pub fn pr_body(task_title: &str, sandbox: &str, exported: &ExportedBranch, commits: &[(String, String)]) -> String {
    let short = |id: &str| id.chars().take(12).collect::<String>();
    let mut body = format!(
        "Opened by Bridge Factory from a sandboxed task.\n\n- Task: {}\n- Sandbox: {}\n- Branch: {}\n- Base: `{}`, head: `{}`, {} commit{}\n\nCommits, as the agent wrote them:\n\n",
        code_span(task_title, MAX_TITLE_CHARS),
        code_span(sandbox, 200),
        code_span(&exported.branch, 255),
        short(&exported.base),
        short(&exported.head),
        exported.commits,
        if exported.commits == 1 { "" } else { "s" },
    );
    for (id, subject) in commits.iter().take(MAX_LISTED_COMMITS) {
        body.push_str(&format!("- `{}` {}\n", short(id), code_span(subject, MAX_SUBJECT_CHARS)));
    }
    if commits.len() > MAX_LISTED_COMMITS {
        body.push_str(&format!("- and {} more\n", commits.len() - MAX_LISTED_COMMITS));
    }
    body
}

/// A git command with no user, system or hook influence.
fn git_in(repo: &Path) -> std::process::Command {
    let mut command = crate::git::git_command(repo);
    command
        .args(["-c", "credential.helper=", "-c", "core.hooksPath=/dev/null"])
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into()))
        .env("HOME", std::env::temp_dir())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_TERMINAL_PROMPT", "0");
    command
}

fn git_text(repo: &Path, args: &[&str]) -> Result<String, DeliveryError> {
    let mut command = git_in(repo);
    command.args(args);
    let out = run_process(command, None, GIT_TIMEOUT, 1024 * 1024).map_err(|error| DeliveryError::Push(format!("git could not run: {error}")))?;
    if !out.success() {
        return Err(DeliveryError::Push(format!("git {} failed: {}", args.first().unwrap_or(&""), out.stderr_text())));
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

/// The commits on the exported branch past its base, oldest first, as (id,
/// subject).
pub fn commit_subjects(repo: &Path, exported: &ExportedBranch) -> Result<Vec<(String, String)>, DeliveryError> {
    let range = format!("{}..{}", exported.base, exported.head);
    let text = git_text(repo, &["log", "--reverse", "--format=%H%x00%s", &range])?;
    Ok(text.lines().filter_map(|line| line.split_once('\0')).map(|(id, subject)| (id.to_string(), subject.to_string())).collect())
}

/// Where GitHub looks for workflows to run on a push.
const WORKFLOW_DIR: &str = ".github/workflows";

/// The paths under `.github/workflows/` that differ between the exported
/// base and head.
pub fn workflow_changes(repo: &Path, exported: &ExportedBranch) -> Result<Vec<String>, DeliveryError> {
    let text = git_text(repo, &["diff", "--no-renames", "--no-ext-diff", "--name-only", "-z", &exported.base, &exported.head, "--"])?;
    Ok(text
        .split('\0')
        .filter(|path| *path == WORKFLOW_DIR || path.strip_prefix(WORKFLOW_DIR).is_some_and(|rest| rest.starts_with('/')))
        .map(str::to_string)
        .collect())
}

/// Checks the request without touching anything.
fn validate(exported: &ExportedBranch, draft: &PullRequestDraft, token: &str) -> Result<TaskBranch, DeliveryError> {
    if exported.commits == 0 {
        return Err(DeliveryError::invalid("nothing_to_deliver", "The task branch has no commits past its base."));
    }
    let branch = TaskBranch::new(&exported.branch).map_err(|error| DeliveryError::invalid("invalid_branch", error.to_string()))?;
    if !is_object_id(&exported.head) || !is_object_id(&exported.base) || exported.head == exported.base {
        return Err(DeliveryError::invalid("invalid_commit", "The exported head and base must be distinct commit ids."));
    }
    let base_ok = !draft.base.is_empty()
        && draft.base.len() <= 255
        && !draft.base.starts_with('-')
        && draft.base != exported.branch
        && draft.base.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_./".contains(&b))
        && !draft.base.contains("..")
        && !draft.base.ends_with('/')
        && !draft.base.ends_with(".lock");
    if !base_ok {
        return Err(DeliveryError::invalid("invalid_base", format!("`{}` cannot be the base branch.", draft.base)));
    }
    let title_ok = !draft.title.trim().is_empty() && draft.title.chars().count() <= MAX_TITLE_CHARS && !draft.title.chars().any(char::is_control);
    if !title_ok || draft.body.len() > MAX_BODY_BYTES {
        return Err(DeliveryError::invalid("invalid_draft", "The title must be one line of at most 256 characters and the body at most 60 000 bytes."));
    }
    if token.is_empty() || !token.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(DeliveryError::invalid("invalid_token", "The GitHub token is empty or not printable ASCII."));
    }
    Ok(branch)
}

/// Pushes the exported head to the task branch at `target` and opens (or
/// finds) its pull request.
pub fn deliver(
    repo: &Path,
    slug: &RepoSlug,
    exported: &ExportedBranch,
    draft: &PullRequestDraft,
    token: &str,
    target: &PushTarget,
    pulls: &dyn GithubPulls,
) -> Result<DeliveredPullRequest, DeliveryError> {
    let branch = validate(exported, draft, token)?;
    let redactor = Redactor::new([token.to_string()]);
    let scrub = |text: String| redactor.text(&text).0;
    let refname = format!("refs/heads/{}", branch.as_str());

    let local = git_text(repo, &["rev-parse", "--verify", "--quiet", "--end-of-options", &refname]).unwrap_or_default();
    if local.trim() != exported.head {
        return Err(DeliveryError::invalid("branch_moved", format!("{} no longer points at the exported head.", branch.as_str())));
    }
    if !draft.allow_workflow_changes {
        let changed = workflow_changes(repo, exported)?;
        if !changed.is_empty() {
            let listed: Vec<String> = changed.iter().take(5).map(|path| code_span(path, 200)).collect();
            return Err(DeliveryError::invalid(
                "workflow_change",
                format!("The branch changes GitHub workflows ({}), which would run with the repository's secrets once pushed.", listed.join(", ")),
            ));
        }
    }

    let header = Zeroizing::new(format!("Authorization: Basic {}", STANDARD.encode(format!("x-access-token:{token}"))));
    let refspec = format!("+{}:{refname}", exported.head);
    let mut command = git_in(repo);
    command
        .args(["-c", "push.followTags=false", "-c", "protocol.allow=never", "-c"])
        .arg(format!("protocol.{}.allow=always", target.protocol))
        .args(["push", "--porcelain", "--no-verify", "--no-signed", &target.url, &refspec])
        .env("GIT_CONFIG_COUNT", "1")
        .env("GIT_CONFIG_KEY_0", "http.extraHeader")
        .env("GIT_CONFIG_VALUE_0", header.as_str());
    let pushed = run_process(command, None, PUSH_TIMEOUT, 1024 * 1024).map_err(|error| DeliveryError::Push(scrub(format!("git could not run: {error}"))))?;
    if !pushed.success() {
        let detail = if pushed.timed_out { "timed out".to_string() } else { pushed.stderr_text() };
        return Err(DeliveryError::Push(scrub(detail)));
    }

    let pull = NewPull { title: &draft.title, body: &draft.body, head: branch.as_str(), base: &draft.base };
    let scrubbed = |error: DeliveryError| match error {
        DeliveryError::Api { status, message } => DeliveryError::Api { status, message: scrub(message) },
        DeliveryError::Transport(message) => DeliveryError::Transport(scrub(message)),
        other => other,
    };
    let (found, created) = match pulls.create(slug, token, &pull).map_err(scrubbed)? {
        Created::Opened(found) => (found, true),
        Created::AlreadyOpen => {
            let found = pulls.find_open(slug, token, branch.as_str()).map_err(scrubbed)?;
            let found = found.ok_or_else(|| DeliveryError::Api { status: 422, message: "GitHub says a pull request exists but lists none open".into() })?;
            (found, false)
        }
    };
    Ok(DeliveredPullRequest { number: found.number, url: found.url, branch: branch.as_str().to_string(), head: exported.head.clone(), created })
}

#[cfg(test)]
#[path = "delivery_tests.rs"]
mod tests;
