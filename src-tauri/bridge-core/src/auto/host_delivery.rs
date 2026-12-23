//! Best-effort host-side draft PR delivery for completed local Auto runs.
//!
//! When an Auto run finishes cleanly inside its isolated git worktree with
//! commits ahead of base and the agent has not already opened a pull request,
//! Bridge pushes the non-protected branch (without force) and opens a draft PR
//! carrying host-observed commit and command verification proof. Failures never
//! fail the already-completed run.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use rusqlite::{params, OptionalExtension};

use crate::auto_run::{is_protected_branch, record_pr_delivery_update};
use crate::git::git_command;
use crate::github_surface::{
    Mergeability, PullRequestBrief, PullRequestCreate, PullRequestState,
};
use crate::model::AgentEvent;
use crate::runtime::BridgeCore;
use crate::{session_prs, store};

/// Inputs captured from the `auto.run_completed` event before spawning.
struct FinalizeRequest {
    session_id: String,
    run_id: String,
    commands_passed: u64,
    commands_failed: u64,
}

/// Session and worktree context loaded under a brief DB lock.
struct WorktreeTarget {
    workspace_id: String,
    path: PathBuf,
    branch: String,
    base_commit: Option<String>,
    title_hint: Option<String>,
    goal_hint: Option<String>,
}

/// Spawn a quiet background thread to link or open a draft PR for a completed
/// host Auto run if none is linked yet. Skipped in unit tests so fake-adapter
/// runs never invoke `git` or `gh` asynchronously.
pub fn spawn_if_completed(core: &Arc<BridgeCore>, session_id: &str, event: &AgentEvent) {
    if cfg!(test) {
        return;
    }
    if event.status.as_deref() != Some("completed") {
        return;
    }
    if event.data.get("prUrl").and_then(|v| v.as_str()).is_some() {
        return;
    }
    let Some(run_id) = event.data.get("runId").and_then(|v| v.as_str()) else {
        return;
    };
    let req = FinalizeRequest {
        session_id: session_id.to_owned(),
        run_id: run_id.to_owned(),
        commands_passed: event
            .data
            .get("commandsPassed")
            .and_then(|v| v.as_u64())
            .unwrap_or(0),
        commands_failed: event
            .data
            .get("commandsFailed")
            .and_then(|v| v.as_u64())
            .unwrap_or(0),
    };
    const PENDING_PR_DETECTION_TIMEOUT: Duration = Duration::from_secs(5);
    let core = Arc::clone(core);
    std::thread::spawn(move || {
        if !session_prs::wait_for_pending_detection(&req.session_id, PENDING_PR_DETECTION_TIMEOUT) {
            eprintln!(
                "bridge: timed out after {}s waiting for pending PR detection for session {}",
                PENDING_PR_DETECTION_TIMEOUT.as_secs(),
                req.session_id
            );
        }
        finalize_run(&core, &req);
    });
}

fn load_target(core: &Arc<BridgeCore>, session_id: &str) -> Option<WorktreeTarget> {
    let db = core.try_db().ok()?;
    if !session_prs::list(&db, session_id).ok()?.is_empty() {
        return None;
    }
    let record = crate::worktree_registry::owned_by_session(&db, session_id).ok()??;
    let workspace_id = record.owner_workspace_id?;
    let branch = record.branch.filter(|b| !b.trim().is_empty())?;
    if is_protected_branch(&branch) {
        return None;
    }
    let title_hint: Option<String> = db
        .query_row(
            "SELECT title FROM sessions WHERE id=?1",
            params![session_id],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten()
        .filter(|value: &String| !value.trim().is_empty());
    let goal_hint: Option<String> = db
        .query_row(
            "SELECT json_extract(payload, '$.text') FROM session_entries
             WHERE session_id=?1 AND kind='message.completed'
               AND json_extract(payload, '$.role')='user'
             ORDER BY sequence ASC LIMIT 1",
            params![session_id],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten()
        .filter(|value: &String| !value.trim().is_empty());
    Some(WorktreeTarget {
        workspace_id,
        path: PathBuf::from(record.path),
        branch,
        base_commit: record.base_commit,
        title_hint,
        goal_hint,
    })
}

pub(super) fn git_stdout(cwd: &Path, args: &[&str]) -> Option<String> {
    let output = git_command(cwd).args(args).output().ok()?;
    if !output.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

pub(super) fn default_base_branch(cwd: &Path) -> String {
    if let Some(head_ref) = git_stdout(cwd, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
    {
        if let Some(stripped) = head_ref.strip_prefix("origin/") {
            if !stripped.is_empty() {
                return stripped.to_owned();
            }
        }
    }
    for candidate in ["main", "master"] {
        if git_stdout(cwd, &["rev-parse", "--verify", &format!("refs/remotes/origin/{candidate}")])
            .is_some()
        {
            return candidate.to_owned();
        }
    }
    "main".to_owned()
}

fn commits_ahead(cwd: &Path, base_ref: &str) -> (u64, Vec<String>) {
    let range = format!("{base_ref}..HEAD");
    let Some(log) = git_stdout(cwd, &["log", "--oneline", &range]) else {
        return (0, Vec::new());
    };
    let lines: Vec<String> = log
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect();
    (lines.len() as u64, lines)
}

/// Build a concise, attribution-free PR title from session metadata or git HEAD.
pub fn derive_pr_title(
    title_hint: Option<&str>,
    goal_hint: Option<&str>,
    head_subject: Option<&str>,
    branch: &str,
) -> String {
    let raw = head_subject
        .or(title_hint)
        .or(goal_hint)
        .map(|value| value.lines().next().unwrap_or(value).trim())
        .filter(|value| !value.is_empty())
        .unwrap_or(branch);
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    const MAX_LEN: usize = 72;
    if collapsed.chars().count() <= MAX_LEN {
        collapsed
    } else {
        let cut: String = collapsed.chars().take(MAX_LEN - 1).collect();
        format!("{cut}…")
    }
}

/// Build a concise, attribution-free draft PR body carrying real host-observed
/// commits and command verification counts.
pub fn build_draft_pr_body(
    goal: Option<&str>,
    commits: &[String],
    commands_passed: u64,
    commands_failed: u64,
) -> String {
    let mut body = String::from("## Summary\n\n");
    if let Some(goal_text) = goal.map(str::trim).filter(|s| !s.is_empty()) {
        body.push_str(goal_text);
        body.push_str("\n\n");
    }
    if !commits.is_empty() {
        body.push_str("### Commits\n");
        for line in commits.iter().take(20) {
            body.push_str(&format!("- `{line}`\n"));
        }
        if commits.len() > 20 {
            body.push_str(&format!("- _…and {} more_\n", commits.len() - 20));
        }
        body.push('\n');
    }
    body.push_str("## Verification\n\n");
    if commands_passed == 0 && commands_failed == 0 {
        body.push_str("- No completed shell commands were recorded during this run.\n");
    } else {
        body.push_str(&format!(
            "- Recorded commands: **{commands_passed}** exited 0, **{commands_failed}** non-zero.\n"
        ));
    }
    body
}

struct PushContext<'a> {
    req: &'a FinalizeRequest,
    target: &'a WorktreeTarget,
    repository: &'a crate::github_surface::GithubRepository,
    current_branch: &'a str,
    base_branch: &'a str,
    head_sha: &'a str,
    commits_count: u64,
    commits: &'a [String],
}

fn finalize_run(core: &Arc<BridgeCore>, req: &FinalizeRequest) {
    let Some(target) = load_target(core, &req.session_id) else {
        return;
    };
    if !target.path.is_dir() {
        return;
    }
    let Some(current_branch) = git_stdout(&target.path, &["rev-parse", "--abbrev-ref", "HEAD"])
    else {
        return;
    };
    if current_branch == "HEAD" || is_protected_branch(&current_branch) {
        return;
    }
    let base_branch = default_base_branch(&target.path);
    let base_ref = target
        .base_commit
        .clone()
        .unwrap_or_else(|| format!("origin/{base_branch}"));
    let (commits_count, commits) = commits_ahead(&target.path, &base_ref);
    if commits_count == 0 || git_stdout(&target.path, &["remote", "get-url", "origin"]).is_none() {
        return;
    }
    let push_ok = git_command(&target.path)
        .args(["push", "-u", "origin", &current_branch])
        .output()
        .is_ok_and(|out| out.status.success());
    if !push_ok {
        log_delivery_note(core, &req.session_id, "auto.pr_push_skipped", &current_branch);
        return;
    }
    let Ok(repository) = core.github_surface.resolve_repository(&target.path) else {
        return;
    };
    let head_sha = git_stdout(&target.path, &["rev-parse", "HEAD"]).unwrap_or_default();
    let ctx = PushContext {
        req,
        target: &target,
        repository: &repository,
        current_branch: &current_branch,
        base_branch: &base_branch,
        head_sha: &head_sha,
        commits_count,
        commits: &commits,
    };
    if !try_link_existing_pr(core, &ctx) {
        open_draft_pr(core, &ctx);
    }
}

fn try_link_existing_pr(core: &Arc<BridgeCore>, ctx: &PushContext<'_>) -> bool {
    let Ok(existing) = core.github_surface.open_pull_requests_for_head(
        &ctx.target.path,
        ctx.repository,
        ctx.current_branch,
    ) else {
        return false;
    };
    let Some(found) = existing.into_iter().next() else {
        return false;
    };
    let brief = PullRequestBrief {
        number: found.number,
        title: found.title,
        state: PullRequestState::Open,
        is_draft: found.is_draft,
        head_branch: found.head_branch,
        head_sha: if found.head_sha.is_empty() {
            ctx.head_sha.to_owned()
        } else {
            found.head_sha
        },
        url: found.url,
        mergeability: Mergeability::Unknown,
        repository: ctx.repository.clone(),
    };
    link_and_record(core, ctx, &brief, false);
    true
}

fn open_draft_pr(core: &Arc<BridgeCore>, ctx: &PushContext<'_>) {
    let head_subject = git_stdout(&ctx.target.path, &["log", "-1", "--pretty=%s"]);
    let title = derive_pr_title(
        ctx.target.title_hint.as_deref(),
        ctx.target.goal_hint.as_deref(),
        head_subject.as_deref(),
        &ctx.target.branch,
    );
    let body = build_draft_pr_body(
        ctx.target.goal_hint.as_deref(),
        ctx.commits,
        ctx.req.commands_passed,
        ctx.req.commands_failed,
    );
    let create = PullRequestCreate {
        head: ctx.current_branch,
        base: ctx.base_branch,
        title: &title,
        body: &body,
        draft: true,
    };
    let Ok(Ok(printed)) = core
        .github_surface
        .create_pull_request(&ctx.target.path, ctx.repository, &create)
    else {
        log_delivery_note(core, &ctx.req.session_id, "auto.pr_create_skipped", ctx.current_branch);
        return;
    };
    let Some(parsed) = session_prs::parse_pull_request_url(&printed) else {
        return;
    };
    let pr_url = format!(
        "https://{}/{}/{}/pull/{}",
        parsed.host, parsed.owner, parsed.name, parsed.number
    );
    let brief = PullRequestBrief {
        number: parsed.number,
        title,
        state: PullRequestState::Open,
        is_draft: true,
        head_branch: ctx.current_branch.to_owned(),
        head_sha: ctx.head_sha.to_owned(),
        url: pr_url,
        mergeability: Mergeability::Unknown,
        repository: ctx.repository.clone(),
    };
    link_and_record(core, ctx, &brief, true);
}

fn link_and_record(
    core: &Arc<BridgeCore>,
    ctx: &PushContext<'_>,
    brief: &PullRequestBrief,
    opened_here: bool,
) {
    session_prs::link_opened(
        core,
        &ctx.req.session_id,
        &ctx.target.workspace_id,
        &ctx.target.path,
        brief,
        opened_here,
    )
    .ok();
    record_pr_delivery_update(
        core,
        &ctx.req.session_id,
        &ctx.req.run_id,
        ctx.current_branch,
        ctx.commits_count,
        brief.number,
        &brief.url,
        ctx.req.commands_passed,
        ctx.req.commands_failed,
    );
}

fn log_delivery_note(core: &Arc<BridgeCore>, session_id: &str, kind: &str, branch: &str) {
    if let Ok(db) = core.try_db() {
        store::event(&db, "auto", kind, session_id, &format!("branch={branch}")).ok();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derive_pr_title_prefers_head_subject_and_truncates() {
        assert_eq!(
            derive_pr_title(Some("Chat"), Some("Goal"), Some("feat: add toggle"), "bridge/a"),
            "feat: add toggle"
        );
        let long = "feat: ".to_owned() + &"x".repeat(100);
        let titled = derive_pr_title(None, None, Some(&long), "bridge/a");
        assert_eq!(titled.chars().count(), 72);
        assert!(titled.ends_with('…'));
    }

    #[test]
    fn build_draft_pr_body_reports_host_observed_counts_without_attribution() {
        let body = build_draft_pr_body(
            Some("Add dark mode"),
            &["abc1234 feat: add dark tokens".to_owned()],
            4,
            1,
        );
        assert!(body.contains("Add dark mode"));
        assert!(body.contains("`abc1234 feat: add dark tokens`"));
        assert!(body.contains("**4** exited 0, **1** non-zero"));
        assert!(!body.to_ascii_lowercase().contains("co-authored-by"));
        assert!(!body.to_ascii_lowercase().contains("generated-by"));
    }
}
