//! The branch a task may push, and the GitHub token that lets it.
//!
//! A task gets one repository and one branch under `factory/`. GitHub App
//! installation tokens can be limited to a repository but not to a branch, so
//! the token stays in Bridge: the git gateway adds it to calls it forwarded
//! after checking every ref a push updates (see `git_gateway`). The sandbox
//! never holds it, which is also why a crash cannot leak one: an unrevoked
//! token is in no file and expires on its own within the hour.

use std::collections::BTreeSet;
use std::time::Duration as StdDuration;

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use chrono::{DateTime, Duration, Utc};
use ring::rand::SystemRandom;
use ring::signature::{RsaKeyPair, RSA_PKCS1_SHA256};
use serde_json::{json, Value};
use zeroize::Zeroizing;

use super::blueprint::is_valid_repo;

/// Every task branch lives under this prefix, so no grant can name `main`.
pub const TASK_BRANCH_PREFIX: &str = "factory/";
const MAX_BRANCH_CHARS: usize = 200;
pub const GITHUB_API: &str = "https://api.github.com";
pub const APP_ID_ENV: &str = "BRIDGE_FACTORY_GITHUB_APP_ID";
pub const INSTALLATION_ID_ENV: &str = "BRIDGE_FACTORY_GITHUB_INSTALLATION_ID";
pub const APP_KEY_FILE_ENV: &str = "BRIDGE_FACTORY_GITHUB_APP_KEY_FILE";
const HTTP_TIMEOUT: StdDuration = StdDuration::from_secs(20);

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum GitScopeError {
    #[error("`{branch}` cannot be a task branch: {reason}.")]
    InvalidBranch { branch: String, reason: &'static str },
    #[error("`{repo}` is not an owner/name GitHub repository.")]
    InvalidRepo { repo: String },
}

impl GitScopeError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidBranch { .. } => "invalid_branch",
            Self::InvalidRepo { .. } => "invalid_repo",
        }
    }
}

/// A branch a task may push: under `factory/` and a valid git ref name.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TaskBranch(String);

impl TaskBranch {
    pub fn new(branch: &str) -> Result<Self, GitScopeError> {
        let invalid = |reason| GitScopeError::InvalidBranch { branch: branch.to_string(), reason };
        if !branch.starts_with(TASK_BRANCH_PREFIX) || branch.len() == TASK_BRANCH_PREFIX.len() {
            return Err(invalid("task branches live under `factory/`"));
        }
        if branch.len() > MAX_BRANCH_CHARS {
            return Err(invalid("it is longer than 200 characters"));
        }
        if branch.bytes().any(|b| b.is_ascii_control() || b == b' ' || b == 0x7f || b"~^:?*[\\".contains(&b)) {
            return Err(invalid("it contains a space, control character or one of ~^:?*[\\"));
        }
        if branch.contains("..") || branch.contains("@{") || branch.contains("//") || branch == "@" {
            return Err(invalid("it contains `..`, `@{` or `//`"));
        }
        if branch.ends_with('/') || branch.ends_with('.') || branch.ends_with(".lock") {
            return Err(invalid("it ends with `/`, `.` or `.lock`"));
        }
        if branch.split('/').any(|part| part.starts_with('.') || part.ends_with(".lock")) {
            return Err(invalid("a component starts with `.` or ends with `.lock`"));
        }
        if !branch.is_ascii() {
            return Err(invalid("it is not ASCII"));
        }
        Ok(Self(branch.to_string()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// `refs/heads/<branch>`, the only ref a push may update.
    pub fn full_ref(&self) -> String {
        format!("refs/heads/{}", self.0)
    }
}

/// One GitHub repository, `owner/name`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RepoSlug {
    owner: String,
    name: String,
}

impl RepoSlug {
    pub fn parse(repo: &str) -> Result<Self, GitScopeError> {
        let invalid = || GitScopeError::InvalidRepo { repo: repo.to_string() };
        if !is_valid_repo(repo) {
            return Err(invalid());
        }
        let (owner, name) = repo.split_once('/').ok_or_else(invalid)?;
        Ok(Self { owner: owner.to_string(), name: name.to_string() })
    }

    pub fn owner(&self) -> &str {
        &self.owner
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    /// GitHub treats repository names case-insensitively.
    pub fn same_as(&self, owner: &str, name: &str) -> bool {
        self.owner.eq_ignore_ascii_case(owner) && self.name.eq_ignore_ascii_case(name)
    }
}

impl std::fmt::Display for RepoSlug {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}/{}", self.owner, self.name)
    }
}

/// An installation token for one repository. The value never prints and is
/// wiped on drop.
pub struct EphemeralToken {
    value: Zeroizing<String>,
    pub repo: RepoSlug,
    pub expires_at: DateTime<Utc>,
}

impl EphemeralToken {
    pub fn new(value: String, repo: RepoSlug, expires_at: DateTime<Utc>) -> Self {
        Self { value: Zeroizing::new(value), repo, expires_at }
    }

    /// The raw value, for the one header that carries it and for scrubbing.
    pub fn expose(&self) -> &str {
        &self.value
    }

    /// `Basic base64(x-access-token:<token>)`, the form git over HTTPS takes.
    pub fn basic_auth(&self) -> Zeroizing<String> {
        Zeroizing::new(format!("Basic {}", STANDARD.encode(format!("x-access-token:{}", self.value.as_str()))))
    }
}

impl std::fmt::Debug for EphemeralToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EphemeralToken")
            .field("repo", &self.repo)
            .field("expires_at", &self.expires_at)
            .field("value", &"<redacted>")
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TokenError {
    #[error("No GitHub App is configured for Factory tasks.")]
    NotConfigured,
    #[error("The GitHub App configuration is not usable: {0}")]
    Config(String),
    #[error("GitHub refused the token request ({status}): {message}")]
    Refused { status: u16, message: String },
    #[error("GitHub could not be reached: {0}")]
    Transport(String),
    #[error("GitHub answered with something that is not a token: {0}")]
    Response(String),
}

impl TokenError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotConfigured => "github_app_not_configured",
            Self::Config(_) => "github_app_config",
            Self::Refused { .. } => "github_token_refused",
            Self::Transport(_) => "github_unreachable",
            Self::Response(_) => "github_bad_response",
        }
    }
}

/// Mints and revokes ephemeral tokens. The real one is [`GithubAppMinter`];
/// tests use a fake.
pub trait TokenMinter: Send + Sync {
    fn mint(&self, repo: &RepoSlug) -> Result<EphemeralToken, TokenError>;
    fn revoke(&self, token: &EphemeralToken) -> Result<(), TokenError>;
}

/// Where the app's identity comes from.
pub struct GithubAppConfig {
    pub app_id: String,
    pub installation_id: u64,
    pub key_pem: Zeroizing<String>,
    pub api_base: String,
}

impl GithubAppConfig {
    /// From `BRIDGE_FACTORY_GITHUB_APP_ID`, `..._INSTALLATION_ID` and
    /// `..._APP_KEY_FILE`. `None` when none is set; an error when some are.
    pub fn from_env(read: impl Fn(&str) -> Option<String>) -> Option<Result<Self, TokenError>> {
        let read = |key: &str| read(key).map(|value| value.trim().to_string()).filter(|value| !value.is_empty());
        let (app_id, installation, key_file) = (read(APP_ID_ENV), read(INSTALLATION_ID_ENV), read(APP_KEY_FILE_ENV));
        if app_id.is_none() && installation.is_none() && key_file.is_none() {
            return None;
        }
        Some((|| {
            let missing = |name: &str| TokenError::Config(format!("{name} is not set"));
            let app_id = app_id.ok_or_else(|| missing(APP_ID_ENV))?;
            if !app_id.bytes().all(|b| b.is_ascii_alphanumeric()) {
                return Err(TokenError::Config(format!("{APP_ID_ENV} must be the app id or client id")));
            }
            let installation_id = installation
                .ok_or_else(|| missing(INSTALLATION_ID_ENV))?
                .parse::<u64>()
                .map_err(|_| TokenError::Config(format!("{INSTALLATION_ID_ENV} must be a number")))?;
            let path = key_file.ok_or_else(|| missing(APP_KEY_FILE_ENV))?;
            let key_pem = std::fs::read_to_string(&path)
                .map_err(|error| TokenError::Config(format!("{APP_KEY_FILE_ENV} cannot be read: {error}")))?;
            Ok(Self { app_id, installation_id, key_pem: Zeroizing::new(key_pem), api_base: GITHUB_API.to_string() })
        })())
    }
}

/// Load an RSA private key from PEM: PKCS#1 (`RSA PRIVATE KEY`, what GitHub
/// hands out) or PKCS#8 (`PRIVATE KEY`).
pub fn load_rsa_key(pem: &str) -> Result<RsaKeyPair, TokenError> {
    let block = |label: &str| {
        let begin = format!("-----BEGIN {label}-----");
        let end = format!("-----END {label}-----");
        let start = pem.find(&begin)? + begin.len();
        let stop = start + pem[start..].find(&end)?;
        Some(pem[start..stop].chars().filter(|c| !c.is_whitespace()).collect::<String>())
    };
    let bad = |what: &str| TokenError::Config(format!("the private key {what}"));
    if let Some(body) = block("RSA PRIVATE KEY") {
        let der = Zeroizing::new(STANDARD.decode(body).map_err(|_| bad("is not valid base64"))?);
        return RsaKeyPair::from_der(&der).map_err(|error| bad(&format!("is not a usable RSA key ({error})")));
    }
    if let Some(body) = block("PRIVATE KEY") {
        let der = Zeroizing::new(STANDARD.decode(body).map_err(|_| bad("is not valid base64"))?);
        return RsaKeyPair::from_pkcs8(&der).map_err(|error| bad(&format!("is not a usable RSA key ({error})")));
    }
    Err(bad("is not a PEM RSA private key"))
}

/// Mints installation tokens as a GitHub App.
pub struct GithubAppMinter {
    app_id: String,
    installation_id: u64,
    key: RsaKeyPair,
    api_base: String,
    http: reqwest::blocking::Client,
    clock: fn() -> DateTime<Utc>,
}

impl GithubAppMinter {
    pub fn new(config: GithubAppConfig) -> Result<Self, TokenError> {
        let key = load_rsa_key(&config.key_pem)?;
        let http = reqwest::blocking::Client::builder()
            .timeout(HTTP_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| TokenError::Transport(error.to_string()))?;
        Ok(Self {
            app_id: config.app_id,
            installation_id: config.installation_id,
            key,
            api_base: config.api_base.trim_end_matches('/').to_string(),
            http,
            clock: Utc::now,
        })
    }

    /// The app's RS256 JWT: issued 60 s in the past (clock drift), valid
    /// for 9 minutes (GitHub's limit is 10).
    pub fn app_jwt(&self, now: DateTime<Utc>) -> Result<String, TokenError> {
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"RS256","typ":"JWT"}"#);
        let claims = json!({
            "iat": (now - Duration::seconds(60)).timestamp(),
            "exp": (now + Duration::minutes(9)).timestamp(),
            "iss": self.app_id,
        });
        let claims = URL_SAFE_NO_PAD.encode(claims.to_string());
        let signing_input = format!("{header}.{claims}");
        let mut signature = vec![0; self.key.public().modulus_len()];
        self.key
            .sign(&RSA_PKCS1_SHA256, &SystemRandom::new(), signing_input.as_bytes(), &mut signature)
            .map_err(|_| TokenError::Config("the private key could not sign".into()))?;
        Ok(format!("{signing_input}.{}", URL_SAFE_NO_PAD.encode(signature)))
    }

    fn request(&self, method: reqwest::Method, path: &str, authorization: &str) -> reqwest::blocking::RequestBuilder {
        self.http
            .request(method, format!("{}{path}", self.api_base))
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .header("User-Agent", "bridge-factory")
            .header("Authorization", authorization)
    }
}

fn refusal(response: reqwest::blocking::Response) -> TokenError {
    let status = response.status().as_u16();
    let message = response
        .json::<Value>()
        .ok()
        .and_then(|body| body.get("message").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| "no message".into());
    TokenError::Refused { status, message: message.chars().take(300).collect() }
}

impl GithubAppMinter {
    /// A token for `repo` with only `permissions`.
    fn mint_with(&self, repo: &RepoSlug, permissions: Value) -> Result<EphemeralToken, TokenError> {
        let jwt = Zeroizing::new(self.app_jwt((self.clock)())?);
        let response = self
            .request(
                reqwest::Method::POST,
                &format!("/app/installations/{}/access_tokens", self.installation_id),
                &format!("Bearer {}", jwt.as_str()),
            )
            .json(&json!({"repositories": [repo.name()], "permissions": permissions}))
            .send()
            .map_err(|error| TokenError::Transport(error.without_url().to_string()))?;
        if !response.status().is_success() {
            return Err(refusal(response));
        }
        let body: Value = response.json().map_err(|error| TokenError::Response(error.to_string()))?;
        let token = body.get("token").and_then(Value::as_str).filter(|token| !token.is_empty());
        let expires_at = body
            .get("expires_at")
            .and_then(Value::as_str)
            .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
            .map(|at| at.with_timezone(&Utc));
        match (token, expires_at) {
            (Some(token), Some(expires_at)) => Ok(EphemeralToken::new(token.to_string(), repo.clone(), expires_at)),
            _ => Err(TokenError::Response("no token and expires_at".into())),
        }
    }

    /// Point pull request `number` in `repo` at `base`, with a token that
    /// may only write pull requests, revoked as soon as the call returns.
    pub fn retarget_pull_request(&self, repo: &RepoSlug, number: u64, base: &str) -> Result<(), TokenError> {
        let token = self.mint_with(repo, json!({"pull_requests": "write", "metadata": "read"}))?;
        let authorization = Zeroizing::new(format!("Bearer {}", token.expose()));
        let sent = self
            .request(reqwest::Method::PATCH, &format!("/repos/{}/{}/pulls/{number}", repo.owner(), repo.name()), &authorization)
            .json(&json!({"base": base}))
            .send();
        let revoked = self.revoke(&token);
        let response = sent.map_err(|error| TokenError::Transport(error.without_url().to_string()))?;
        if !response.status().is_success() {
            return Err(refusal(response));
        }
        revoked
    }
}

/// One GitHub check run on a commit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckRunState {
    pub name: String,
    /// `queued`, `in_progress` or `completed`.
    pub status: String,
    /// Set once completed: `success`, `failure`, `neutral`, `skipped`, ...
    pub conclusion: Option<String>,
}

/// One legacy commit status on a commit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitStatusState {
    pub context: String,
    /// `pending`, `success`, `failure` or `error`.
    pub state: String,
}

/// What CI reported on a commit, through both GitHub APIs.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CommitChecks {
    pub runs: Vec<CheckRunState>,
    pub statuses: Vec<CommitStatusState>,
}

impl GithubAppMinter {
    fn get_json(&self, path: &str, authorization: &str) -> Result<Value, TokenError> {
        let response = self.request(reqwest::Method::GET, path, authorization).send().map_err(|error| TokenError::Transport(error.without_url().to_string()))?;
        if !response.status().is_success() {
            return Err(refusal(response));
        }
        response.json().map_err(|error| TokenError::Response(error.to_string()))
    }

    /// The check runs and commit statuses on `sha`, read with a token that
    /// may only read them, revoked as soon as both calls return.
    pub fn commit_checks(&self, repo: &RepoSlug, sha: &str) -> Result<CommitChecks, TokenError> {
        let token = self.mint_with(repo, json!({"checks": "read", "statuses": "read", "metadata": "read"}))?;
        let authorization = Zeroizing::new(format!("Bearer {}", token.expose()));
        let prefix = format!("/repos/{}/{}/commits/{sha}", repo.owner(), repo.name());
        let runs = self.get_json(&format!("{prefix}/check-runs?per_page=100"), &authorization);
        let statuses = runs.as_ref().ok().map(|_| self.get_json(&format!("{prefix}/status?per_page=100"), &authorization));
        let revoked = self.revoke(&token);
        let runs = runs?;
        let statuses = statuses.unwrap_or_else(|| Ok(Value::Null))?;
        revoked?;
        let text = |value: &Value, key: &str| value.get(key).and_then(Value::as_str).unwrap_or_default().to_string();
        Ok(CommitChecks {
            runs: runs
                .get("check_runs")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|run| CheckRunState {
                    name: text(run, "name"),
                    status: text(run, "status"),
                    conclusion: run.get("conclusion").and_then(Value::as_str).map(str::to_string),
                })
                .collect(),
            statuses: statuses
                .get("statuses")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|status| CommitStatusState { context: text(status, "context"), state: text(status, "state") })
                .collect(),
        })
    }
}

/// What GitHub did with a request to queue a pull request for merging.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MergeQueue {
    Queued,
    /// The pull request on GitHub is not the one Bridge checked: nothing was
    /// queued. `code` is `not_open`, `head_moved`, `paths_changed` or
    /// `too_many_files`.
    Refused { code: &'static str, message: String },
}

/// What GitHub did with a request to revert a merged pull request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Revert {
    /// The revert pull request, opened now or by an earlier attempt.
    Opened { number: u64, url: String },
    /// `not_merged`: there is nothing to revert.
    Refused { code: &'static str, message: String },
}

/// GitHub lists at most this many files of a pull request.
const MAX_PULL_FILES: usize = 3000;
const FILES_PAGE: usize = 100;

impl GithubAppMinter {
    fn graphql(&self, query: &str, variables: Value, authorization: &str) -> Result<Value, TokenError> {
        // `/graphql` on api.github.com; `/api/graphql` beside Enterprise
        // Server's `/api/v3`.
        let url = match self.api_base.strip_suffix("/api/v3") {
            Some(host) => format!("{host}/api/graphql"),
            None => format!("{}/graphql", self.api_base),
        };
        let response = self
            .http
            .post(url)
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", "bridge-factory")
            .header("Authorization", authorization)
            .json(&json!({"query": query, "variables": variables}))
            .send()
            .map_err(|error| TokenError::Transport(error.without_url().to_string()))?;
        if !response.status().is_success() {
            return Err(refusal(response));
        }
        let body: Value = response.json().map_err(|error| TokenError::Response(error.to_string()))?;
        // GraphQL answers 200 with `errors` when it refuses.
        if let Some(error) = body.get("errors").and_then(Value::as_array).and_then(|errors| errors.first()) {
            let message = error.get("message").and_then(Value::as_str).unwrap_or("no message");
            return Err(TokenError::Refused { status: 200, message: message.chars().take(300).collect() });
        }
        Ok(body.get("data").cloned().unwrap_or(Value::Null))
    }

    /// Every path the pull request touches, renames counted under both
    /// names. `None` past what GitHub lists.
    fn pull_files(&self, repo: &RepoSlug, number: u64, authorization: &str) -> Result<Option<BTreeSet<String>>, TokenError> {
        let mut paths = BTreeSet::new();
        for page in 1..=MAX_PULL_FILES / FILES_PAGE {
            let path = format!("/repos/{}/{}/pulls/{number}/files?per_page={FILES_PAGE}&page={page}", repo.owner(), repo.name());
            let files = self.get_json(&path, authorization)?;
            let files = files.as_array().cloned().unwrap_or_default();
            for file in &files {
                for key in ["filename", "previous_filename"] {
                    if let Some(name) = file.get(key).and_then(Value::as_str) {
                        paths.insert(name.to_owned());
                    }
                }
            }
            if files.len() < FILES_PAGE {
                return Ok(Some(paths));
            }
        }
        Ok(None)
    }

    /// Queue pull request `number` for merging at `head_sha`
    /// (`enqueuePullRequest` with `expectedHeadOid`, so GitHub refuses a
    /// head pushed since), only if it is open at that head and touches no
    /// path outside `checked`. The token may write contents and pull
    /// requests, and is revoked as soon as the calls return.
    pub fn enqueue_pull_request(&self, repo: &RepoSlug, number: u64, head_sha: &str, checked: &[String]) -> Result<MergeQueue, TokenError> {
        let token = self.mint_with(repo, json!({"contents": "write", "pull_requests": "write", "metadata": "read"}))?;
        let authorization = Zeroizing::new(format!("Bearer {}", token.expose()));
        let outcome = self.enqueue_with(repo, number, head_sha, checked, &authorization);
        let revoked = self.revoke(&token);
        let outcome = outcome?;
        revoked?;
        Ok(outcome)
    }

    fn enqueue_with(&self, repo: &RepoSlug, number: u64, head_sha: &str, checked: &[String], authorization: &str) -> Result<MergeQueue, TokenError> {
        let pull = self.get_json(&format!("/repos/{}/{}/pulls/{number}", repo.owner(), repo.name()), authorization)?;
        if pull.get("state").and_then(Value::as_str) != Some("open") {
            return Ok(MergeQueue::Refused { code: "not_open", message: format!("Pull request #{number} is not open.") });
        }
        let head = pull.pointer("/head/sha").and_then(Value::as_str).unwrap_or_default();
        if head != head_sha {
            return Ok(MergeQueue::Refused { code: "head_moved", message: format!("Pull request #{number} is at {head}, not the checked {head_sha}.") });
        }
        let Some(files) = self.pull_files(repo, number, authorization)? else {
            return Ok(MergeQueue::Refused { code: "too_many_files", message: format!("Pull request #{number} touches more files than GitHub lists.") });
        };
        let checked: BTreeSet<&str> = checked.iter().map(String::as_str).collect();
        let unchecked: Vec<&str> = files.iter().map(String::as_str).filter(|path| !checked.contains(path)).take(5).collect();
        if !unchecked.is_empty() {
            return Ok(MergeQueue::Refused { code: "paths_changed", message: format!("Pull request #{number} touches paths the check did not cover: {}.", unchecked.join(", ")) });
        }
        let node_id = pull.get("node_id").and_then(Value::as_str).ok_or_else(|| TokenError::Response("the pull request has no node_id".into()))?;
        self.graphql(
            "mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) { enqueuePullRequest(input: {pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid}) { mergeQueueEntry { id } } }",
            json!({"pullRequestId": node_id, "expectedHeadOid": head_sha}),
            authorization,
        )?;
        Ok(MergeQueue::Queued)
    }

    /// Open a pull request reverting merged pull request `number`
    /// (`revertPullRequest`, GitHub's Revert button), with `body`. A retry
    /// finds the one an earlier attempt opened by `marker` in its body.
    pub fn revert_pull_request(&self, repo: &RepoSlug, number: u64, marker: &str, title: &str, body: &str) -> Result<Revert, TokenError> {
        let token = self.mint_with(repo, json!({"contents": "write", "pull_requests": "write", "metadata": "read"}))?;
        let authorization = Zeroizing::new(format!("Bearer {}", token.expose()));
        let outcome = self.revert_with(repo, number, marker, title, body, &authorization);
        let revoked = self.revoke(&token);
        let outcome = outcome?;
        revoked?;
        Ok(outcome)
    }

    fn revert_with(&self, repo: &RepoSlug, number: u64, marker: &str, title: &str, body: &str, authorization: &str) -> Result<Revert, TokenError> {
        let prefix = format!("/repos/{}/{}/pulls", repo.owner(), repo.name());
        let pull = self.get_json(&format!("{prefix}/{number}"), authorization)?;
        if pull.get("merged").and_then(Value::as_bool) != Some(true) {
            return Ok(Revert::Refused { code: "not_merged", message: format!("Pull request #{number} is not merged.") });
        }
        let recent = self.get_json(&format!("{prefix}?state=all&sort=created&direction=desc&per_page=100"), authorization)?;
        let earlier = recent.as_array().into_iter().flatten().find(|pull| pull.get("body").and_then(Value::as_str).is_some_and(|text| text.contains(marker)));
        if let Some(earlier) = earlier {
            if let (Some(number), Some(url)) = (earlier.get("number").and_then(Value::as_u64), earlier.get("html_url").and_then(Value::as_str)) {
                return Ok(Revert::Opened { number, url: url.to_owned() });
            }
        }
        let node_id = pull.get("node_id").and_then(Value::as_str).ok_or_else(|| TokenError::Response("the pull request has no node_id".into()))?;
        let data = self.graphql(
            "mutation($pullRequestId: ID!, $title: String!, $body: String!) { revertPullRequest(input: {pullRequestId: $pullRequestId, title: $title, body: $body, draft: false}) { revertPullRequest { number url } } }",
            json!({"pullRequestId": node_id, "title": title, "body": body}),
            authorization,
        )?;
        let opened = data.pointer("/revertPullRequest/revertPullRequest").cloned().unwrap_or(Value::Null);
        match (opened.get("number").and_then(Value::as_u64), opened.get("url").and_then(Value::as_str)) {
            (Some(number), Some(url)) => Ok(Revert::Opened { number, url: url.to_owned() }),
            _ => Err(TokenError::Response("GitHub opened no revert pull request".into())),
        }
    }
}

impl GithubAppMinter {
    /// Send `body` as JSON; a status in `tolerated` answers `None` (the
    /// thing exists already, from an earlier attempt).
    fn send_json(&self, method: reqwest::Method, path: &str, authorization: &str, body: &Value, tolerated: &[u16]) -> Result<Option<Value>, TokenError> {
        let response = self.request(method, path, authorization).json(body).send().map_err(|error| TokenError::Transport(error.without_url().to_string()))?;
        if tolerated.contains(&response.status().as_u16()) {
            return Ok(None);
        }
        if !response.status().is_success() {
            return Err(refusal(response));
        }
        response.json().map(Some).map_err(|error| TokenError::Response(error.to_string()))
    }

    /// Open a pull request adding one file at `path` on a new `branch` from
    /// the default branch. A retry finds the pull request an earlier attempt
    /// opened, and reuses a branch or file it made. Returns its number and URL.
    #[allow(clippy::too_many_arguments)]
    pub fn open_file_pull_request(&self, repo: &RepoSlug, branch: &str, path: &str, content: &str, title: &str, body: &str) -> Result<(u64, String), TokenError> {
        let token = self.mint_with(repo, json!({"contents": "write", "pull_requests": "write", "metadata": "read"}))?;
        let authorization = Zeroizing::new(format!("Bearer {}", token.expose()));
        let opened = self.file_pull_request_with(repo, branch, path, content, title, body, &authorization);
        let revoked = self.revoke(&token);
        let opened = opened?;
        revoked?;
        Ok(opened)
    }

    #[allow(clippy::too_many_arguments)]
    fn file_pull_request_with(&self, repo: &RepoSlug, branch: &str, path: &str, content: &str, title: &str, body: &str, authorization: &str) -> Result<(u64, String), TokenError> {
        let prefix = format!("/repos/{}/{}", repo.owner(), repo.name());
        let pull = |value: &Value| match (value.get("number").and_then(Value::as_u64), value.get("html_url").and_then(Value::as_str)) {
            (Some(number), Some(url)) => Some((number, url.to_owned())),
            _ => None,
        };
        let earlier = self.get_json(&format!("{prefix}/pulls?state=all&head={}:{branch}&per_page=1", repo.owner()), authorization)?;
        if let Some(found) = earlier.as_array().and_then(|pulls| pulls.first()).and_then(pull) {
            return Ok(found);
        }
        let base = self.get_json(&prefix, authorization)?;
        let base = base.get("default_branch").and_then(Value::as_str).ok_or_else(|| TokenError::Response("the repository has no default branch".into()))?.to_owned();
        let head = self.get_json(&format!("{prefix}/git/ref/heads/{base}"), authorization)?;
        let head = head.pointer("/object/sha").and_then(Value::as_str).ok_or_else(|| TokenError::Response("the default branch has no head".into()))?.to_owned();
        self.send_json(reqwest::Method::POST, &format!("{prefix}/git/refs"), authorization, &json!({"ref": format!("refs/heads/{branch}"), "sha": head}), &[422])?;
        let encoded = STANDARD.encode(content.as_bytes());
        self.send_json(reqwest::Method::PUT, &format!("{prefix}/contents/{path}"), authorization, &json!({"message": title, "content": encoded, "branch": branch}), &[422])?;
        let opened = self
            .send_json(reqwest::Method::POST, &format!("{prefix}/pulls"), authorization, &json!({"title": title, "head": branch, "base": base, "body": body}), &[])?
            .unwrap_or(Value::Null);
        pull(&opened).ok_or_else(|| TokenError::Response("GitHub opened no pull request".into()))
    }
}

impl TokenMinter for GithubAppMinter {
    fn mint(&self, repo: &RepoSlug) -> Result<EphemeralToken, TokenError> {
        self.mint_with(repo, json!({"contents": "write", "metadata": "read"}))
    }

    fn revoke(&self, token: &EphemeralToken) -> Result<(), TokenError> {
        let authorization = Zeroizing::new(format!("Bearer {}", token.expose()));
        let response = self
            .request(reqwest::Method::DELETE, "/installation/token", &authorization)
            .send()
            .map_err(|error| TokenError::Transport(error.without_url().to_string()))?;
        // 401 means it already expired or was revoked: the goal is met.
        if response.status().is_success() || response.status().as_u16() == 401 {
            Ok(())
        } else {
            Err(refusal(response))
        }
    }
}

#[cfg(test)]
#[path = "git_tokens_tests.rs"]
mod tests;
