//! Keeping pull request reads inside GitHub's rate limits.
//!
//! GitHub gives one account 5,000 GraphQL points an hour, shared by Bridge,
//! every agent and the person's own `gh`. Three rules keep Bridge's share
//! small and its pull requests readable when the points are gone:
//!
//! 1. Reads are batched per repository, not per workspace: worktrees of one
//!    repository share one request.
//! 2. When GraphQL is limited, or nearly spent, reads stop using it until it
//!    resets. `gh pr view` and `gh pr checks` are GraphQL too, so falling back
//!    to them would only spend more.
//! 3. Meanwhile the same facts come from REST, which has a separate budget.

use super::*;

/// How long GraphQL rests after a limit that came without a reset time, which
/// is all `gh pr view` and `gh pr checks` print.
const GRAPHQL_PAUSE: Duration = Duration::from_secs(300);
/// GitHub can report a spent budget whose reset time has already passed, so a
/// pause never gets shorter than this.
const GRAPHQL_PAUSE_FLOOR: Duration = Duration::from_secs(60);
/// The budget resets hourly.
const GRAPHQL_PAUSE_CEILING: Duration = Duration::from_secs(3600);
/// Bridge leaves the last tenth of the budget to agents and the person.
const GRAPHQL_RESERVE_DIVISOR: u64 = 10;
/// A REST read costs up to four requests a pull request, so its answers are
/// kept longer than a GraphQL one.
const REST_CACHE_TTL: Duration = Duration::from_secs(120);
const MAX_CONCURRENT_REPOSITORIES: usize = 4;

pub(crate) type PullRequestRead = (PullRequestBrief, Vec<PullRequestCheck>);

/// One check as any transport reports it, with what decides whether a newer
/// run replaced it.
pub(super) struct ReportedCheck {
    pub check: PullRequestCheck,
    /// RFC 3339 in UTC, or empty when GitHub names no start.
    pub started_at: String,
    pub event: String,
    pub is_status: bool,
}

/// The newest run of each check, newest first: what `gh pr checks` reports.
/// GitHub also lists the runs a re-run or a second push superseded, and
/// counting those shows a cancelled or failed check that has since passed.
/// Ties are broken by name so every transport gives the same order, because
/// the poller compares check lists to decide what is news.
pub(super) fn latest_checks(mut reported: Vec<ReportedCheck>) -> Vec<PullRequestCheck> {
    for entry in &mut reported {
        // `gh` prints Go's zero time where the API has null.
        if entry.started_at.starts_with("0001-") {
            entry.started_at.clear();
        }
    }
    reported.sort_by(|a, b| {
        b.started_at
            .cmp(&a.started_at)
            .then_with(|| a.check.workflow.cmp(&b.check.workflow))
            .then_with(|| a.check.name.cmp(&b.check.name))
            .then_with(|| b.check.log_url.cmp(&a.check.log_url))
    });
    let mut seen = std::collections::HashSet::new();
    reported.retain(|entry| {
        seen.insert((entry.is_status, entry.check.name.clone(), entry.check.workflow.clone(), entry.event.clone()))
    });
    reported.into_iter().map(|entry| entry.check).collect()
}

/// Whether GitHub refused this read because a budget is spent.
pub(crate) fn is_rate_limited(error: &GithubSurfaceError) -> bool {
    match error {
        GithubSurfaceError::RateLimited { .. } => true,
        GithubSurfaceError::CommandFailed { stderr, .. } => stderr.to_ascii_lowercase().contains("rate limit"),
        _ => false,
    }
}

/// The budget headers of one GraphQL response.
pub(super) struct GraphqlBudget {
    limit: Option<u64>,
    remaining: Option<u64>,
    reset: Option<u64>,
    retry_after: Option<u64>,
}

impl GraphqlBudget {
    pub(super) fn of(headers: &reqwest::header::HeaderMap) -> Self {
        let number = |name: &str| headers.get(name)?.to_str().ok()?.trim().parse::<u64>().ok();
        Self {
            limit: number("x-ratelimit-limit"),
            remaining: number("x-ratelimit-remaining"),
            reset: number("x-ratelimit-reset"),
            retry_after: number("retry-after"),
        }
    }

    /// Whether a refused request (403 or 429) was refused for its rate.
    pub(super) fn explains_refusal(&self) -> bool {
        self.retry_after.is_some() || self.remaining == Some(0)
    }

    pub(super) fn nearly_spent(&self) -> bool {
        matches!((self.remaining, self.limit), (Some(remaining), Some(limit)) if remaining < limit / GRAPHQL_RESERVE_DIVISOR)
    }

    pub(super) fn pause(&self, now: u64) -> Duration {
        self.retry_after
            .or_else(|| self.reset.map(|reset| reset.saturating_sub(now)))
            .map_or(GRAPHQL_PAUSE, Duration::from_secs)
            .clamp(GRAPHQL_PAUSE_FLOOR, GRAPHQL_PAUSE_CEILING)
    }
}

/// What a GraphQL reply's `errors` say about the data beside them.
pub(super) enum GraphqlErrors {
    RateLimited,
    /// Not tied to one pull request, so nothing in the reply can be trusted.
    Whole,
    /// Aliases (`pr_12`) whose data is missing something. A null check rollup
    /// from a refused field looks exactly like a pull request without checks.
    Aliases(BTreeSet<String>),
}

pub(super) fn graphql_errors(body: &serde_json::Value) -> GraphqlErrors {
    let text = |error: &serde_json::Value, key: &str| error.get(key).and_then(serde_json::Value::as_str).unwrap_or_default().to_ascii_lowercase();
    let mut aliases = BTreeSet::new();
    let mut whole = false;
    for error in body.get("errors").and_then(serde_json::Value::as_array).into_iter().flatten() {
        if text(error, "type").starts_with("rate_limit") || text(error, "message").contains("rate limit") {
            return GraphqlErrors::RateLimited;
        }
        match error.pointer("/path/1").and_then(serde_json::Value::as_str) {
            Some(alias) => {
                aliases.insert(alias.to_owned());
            }
            None => whole = true,
        }
    }
    if whole { GraphqlErrors::Whole } else { GraphqlErrors::Aliases(aliases) }
}

#[derive(Debug, Deserialize)]
struct RestPullRequest {
    number: u64,
    title: String,
    state: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    merged: bool,
    /// Null while GitHub is still working it out.
    #[serde(default)]
    mergeable: Option<bool>,
    html_url: String,
    head: RestHead,
}

#[derive(Debug, Deserialize)]
struct RestHead {
    #[serde(rename = "ref")]
    branch: String,
    sha: String,
}

#[derive(Debug, Deserialize)]
struct RestCheckRuns {
    check_runs: Vec<RestCheckRun>,
}

#[derive(Debug, Deserialize)]
struct RestCheckRun {
    name: String,
    status: String,
    conclusion: Option<String>,
    started_at: Option<String>,
    details_url: Option<String>,
    check_suite: Option<RestCheckSuite>,
}

#[derive(Debug, Deserialize)]
struct RestCheckSuite {
    id: u64,
}

#[derive(Debug, Deserialize)]
struct RestWorkflowRuns {
    workflow_runs: Vec<RestWorkflowRun>,
}

#[derive(Debug, Deserialize)]
struct RestWorkflowRun {
    check_suite_id: Option<u64>,
    name: Option<String>,
    event: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RestStatuses {
    statuses: Vec<RestStatus>,
}

#[derive(Debug, Deserialize)]
struct RestStatus {
    context: String,
    state: String,
    target_url: Option<String>,
}

impl GithubSurface {
    /// Whether GraphQL reads of this host are resting.
    pub(super) fn graphql_limited(&self, host: &str) -> bool {
        self.graphql_paused
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&host.to_ascii_lowercase())
            .is_some_and(|until| Instant::now() < *until)
    }

    /// [`Self::graphql_limited`] for the repository a workspace belongs to.
    pub(crate) fn is_graphql_limited(&self, workspace: &Path) -> bool {
        self.resolve_repository(workspace).is_ok_and(|repository| self.graphql_limited(&repository.host))
    }

    pub(super) fn pause_graphql(&self, host: &str, pause: Duration) {
        eprintln!("github: GraphQL budget for {host} is spent or nearly spent, reading pull requests over REST for {}s", pause.as_secs());
        self.graphql_paused
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(host.to_ascii_lowercase(), Instant::now() + pause);
    }

    /// A cached brief or check list, kept longer while REST serves them.
    pub(super) fn cached_pull_request(&self, repository: &GithubRepository, resource: Resource) -> Option<CachedResource> {
        let ttl = if self.graphql_limited(&repository.host) { self.cache_ttl.max(REST_CACHE_TTL) } else { self.cache_ttl };
        self.cached_within(&CacheKey { repository: repository.selector(), resource }, ttl)
    }

    /// Read a pull request through `gh`'s GraphQL commands, or through REST
    /// while GraphQL is limited. The first refusal starts the pause and is
    /// answered from REST too, so a limit is never what the reader sees
    /// unless REST fails as well.
    pub(super) fn graphql_or_rest<T>(
        &self,
        repository: &GithubRepository,
        graphql: impl FnOnce() -> Result<T, GithubSurfaceError>,
        rest: impl FnOnce() -> Result<T, GithubSurfaceError>,
    ) -> Result<T, GithubSurfaceError> {
        if self.graphql_limited(&repository.host) {
            return rest();
        }
        match graphql() {
            Err(error) if is_rate_limited(&error) => {
                self.pause_graphql(&repository.host, GRAPHQL_PAUSE);
                rest().map_err(|_| error)
            }
            result => result,
        }
    }

    /// Briefs and checks for pull requests across many workspaces, one batch
    /// per repository however many worktrees it has. What a batch could not
    /// answer is left out, for [`Self::pr_brief`] and [`Self::pr_checks`].
    pub(crate) fn batch_pull_requests(&self, targets: &[(PathBuf, u64)]) -> HashMap<(PathBuf, u64), PullRequestRead> {
        struct Job<'a> {
            repository: GithubRepository,
            targets: Vec<&'a (PathBuf, u64)>,
        }
        let mut repositories: HashMap<&Path, Option<GithubRepository>> = HashMap::new();
        let mut jobs: HashMap<String, Job<'_>> = HashMap::new();
        for target in targets {
            let repository = repositories
                .entry(target.0.as_path())
                .or_insert_with(|| self.resolve_repository(&target.0).ok());
            if let Some(repository) = repository {
                jobs.entry(repository.qualified_selector())
                    .or_insert_with(|| Job { repository: repository.clone(), targets: Vec::new() })
                    .targets
                    .push(target);
            }
        }
        let jobs: Vec<Job<'_>> = jobs.into_values().collect();
        let next = std::sync::atomic::AtomicUsize::new(0);
        let results = Mutex::new(HashMap::new());
        std::thread::scope(|scope| {
            for _ in 0..jobs.len().min(MAX_CONCURRENT_REPOSITORIES) {
                scope.spawn(|| {
                    while let Some(job) = jobs.get(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)) {
                        let Some((workspace, _)) = job.targets.first() else { continue };
                        let numbers: Vec<u64> = job.targets.iter().map(|(_, number)| *number).collect();
                        let Ok(batch) = self.pr_briefs_and_checks(workspace, &job.repository, &numbers) else { continue };
                        let mut results = results.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                        for target in &job.targets {
                            if let Some(read) = batch.get(&target.1) {
                                results.insert((*target).clone(), read.clone());
                            }
                        }
                    }
                });
            }
        });
        results.into_inner().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn rest(&self, workspace: &Path, operation: &'static str, repository: &GithubRepository, endpoint: &str, paginate: bool) -> Result<Vec<u8>, GithubSurfaceError> {
        let mut args: Vec<String> = vec!["api".into(), "--hostname".into(), repository.host.clone()];
        if paginate {
            args.extend(["--paginate".into(), "--slurp".into()]);
        }
        args.push(format!("repos/{}/{}/{endpoint}", repository.owner, repository.name));
        self.run_gh(workspace, operation, &args, false)
    }

    pub(super) fn pr_brief_over_rest(&self, workspace: &Path, repository: &GithubRepository, number: u64) -> Result<PullRequestBrief, GithubSurfaceError> {
        let bytes = self.rest(workspace, "pr brief", repository, &format!("pulls/{number}"), false)?;
        let raw: RestPullRequest = parse_json("pull-request brief", &bytes)?;
        if raw.number != number {
            return Err(malformed("pull-request brief", format!("asked for #{number}, got #{}", raw.number)));
        }
        Ok(PullRequestBrief {
            number: raw.number,
            title: raw.title,
            state: if raw.merged { PullRequestState::Merged } else { parse_pull_request_state(&raw.state.to_ascii_uppercase())? },
            is_draft: raw.draft,
            head_branch: raw.head.branch,
            head_sha: raw.head.sha,
            url: raw.html_url,
            mergeability: match raw.mergeable {
                Some(true) => Mergeability::Mergeable,
                Some(false) => Mergeability::Conflicting,
                None => Mergeability::Unknown,
            },
            repository: repository.clone(),
        })
    }

    pub(super) fn pr_checks_over_rest(&self, workspace: &Path, repository: &GithubRepository, number: u64) -> Result<Vec<PullRequestCheck>, GithubSurfaceError> {
        const OPERATION: &str = "pull-request checks";
        // REST lists checks by commit, and the brief is usually just read.
        let sha = self.pr_brief_in(workspace, repository, number)?.head_sha;
        let runs: Vec<RestCheckRuns> = parse_json(OPERATION, &self.rest(workspace, "pr checks", repository, &format!("commits/{sha}/check-runs?per_page=100"), true)?)?;
        let runs: Vec<RestCheckRun> = runs.into_iter().flat_map(|page| page.check_runs).collect();
        let statuses: Vec<RestStatuses> = parse_json(OPERATION, &self.rest(workspace, "pr checks", repository, &format!("commits/{sha}/status?per_page=100"), true)?)?;
        // A check run names its suite, not the workflow the other transports
        // report; without it every check would look changed.
        let mut workflows = HashMap::new();
        if !runs.is_empty() {
            let pages: Vec<RestWorkflowRuns> = parse_json(OPERATION, &self.rest(workspace, "pr checks", repository, &format!("actions/runs?head_sha={sha}&per_page=100"), true)?)?;
            for run in pages.into_iter().flat_map(|page| page.workflow_runs) {
                if let Some(suite) = run.check_suite_id {
                    workflows.insert(suite, (run.name.unwrap_or_default(), run.event.unwrap_or_default()));
                }
            }
        }
        let mut reported = Vec::with_capacity(runs.len());
        for run in runs {
            let (status, conclusion) = normalize_status_and_conclusion(&run.status.to_ascii_uppercase(), run.conclusion.map(|value| value.to_ascii_uppercase()).as_deref())?;
            let (workflow, event) = run.check_suite.and_then(|suite| workflows.get(&suite.id).cloned()).unwrap_or_default();
            reported.push(ReportedCheck {
                check: PullRequestCheck { name: run.name, status, conclusion, log_url: run.details_url.unwrap_or_default(), workflow },
                started_at: run.started_at.unwrap_or_default(),
                event,
                is_status: false,
            });
        }
        for entry in statuses.into_iter().flat_map(|page| page.statuses) {
            let (status, conclusion) = normalize_check_state(&entry.state.to_ascii_uppercase(), "")?;
            reported.push(ReportedCheck {
                check: PullRequestCheck { name: entry.context, status, conclusion, log_url: entry.target_url.unwrap_or_default(), workflow: String::new() },
                started_at: String::new(),
                event: String::new(),
                is_status: true,
            });
        }
        Ok(latest_checks(reported))
    }
}

#[cfg(test)]
#[path = "budget_tests.rs"]
mod tests;
