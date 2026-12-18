use std::collections::HashMap;
use std::sync::Mutex;

use chrono::Utc;
use uuid::Uuid;

use crate::github_surface::{
    review_label, strategy_label, GithubAction, GithubRepository, LabelOperation, StateOperation,
};

pub const GITHUB_APPROVAL_TTL_SECONDS: i64 = 120;

pub const GITHUB_APPROVAL_CAPACITY: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GithubApproval {
    pub workspace_id: String,
    pub repository: GithubRepository,
    pub action: GithubAction,
    pub expires_at: i64,
}

pub type GithubApprovals = Mutex<HashMap<String, GithubApproval>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalRefusal {
    Unknown,
    Expired,
    WrongWorkspace,
}

impl ApprovalRefusal {
    pub fn reason(self) -> &'static str {
        match self {
            ApprovalRefusal::Unknown => "the approval is missing or was already used",
            ApprovalRefusal::Expired => "the approval expired; confirm the action again",
            ApprovalRefusal::WrongWorkspace => "the approval was issued for another workspace",
        }
    }
}

pub fn issue(
    store: &GithubApprovals,
    workspace_id: &str,
    repository: GithubRepository,
    action: GithubAction,
) -> (String, i64) {
    issue_at(store, workspace_id, repository, action, Utc::now().timestamp())
}

fn issue_at(
    store: &GithubApprovals,
    workspace_id: &str,
    repository: GithubRepository,
    action: GithubAction,
    now: i64,
) -> (String, i64) {
    let id = Uuid::new_v4().to_string();
    let expires_at = now + GITHUB_APPROVAL_TTL_SECONDS;
    let mut approvals = store.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    approvals.retain(|_, approval| approval.expires_at > now);
    while approvals.len() >= GITHUB_APPROVAL_CAPACITY {
        let Some(oldest) = approvals
            .iter()
            .min_by_key(|(_, approval)| approval.expires_at)
            .map(|(id, _)| id.clone())
        else {
            break;
        };
        approvals.remove(&oldest);
    }
    approvals.insert(
        id.clone(),
        GithubApproval {
            workspace_id: workspace_id.to_owned(),
            repository,
            action,
            expires_at,
        },
    );
    (id, expires_at)
}

pub fn consume(
    store: &GithubApprovals,
    approval_id: &str,
    workspace_id: &str,
) -> Result<GithubApproval, ApprovalRefusal> {
    consume_at(store, approval_id, workspace_id, Utc::now().timestamp())
}

fn consume_at(
    store: &GithubApprovals,
    approval_id: &str,
    workspace_id: &str,
    now: i64,
) -> Result<GithubApproval, ApprovalRefusal> {
    let approval = store
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(approval_id)
        .ok_or(ApprovalRefusal::Unknown)?;
    if approval.expires_at <= now {
        return Err(ApprovalRefusal::Expired);
    }
    if approval.workspace_id != workspace_id {
        return Err(ApprovalRefusal::WrongWorkspace);
    }
    Ok(approval)
}

pub fn summary(action: &GithubAction) -> String {
    let number = action.number();
    match action {
        GithubAction::Merge { strategy, admin: Some(true), .. } => {
            format!("merge PR #{number} ({}, bypassing rules)", strategy_label(*strategy))
        }
        GithubAction::Merge { strategy, .. } => {
            format!("merge PR #{number} ({})", strategy_label(*strategy))
        }
        GithubAction::Review { event, .. } => {
            format!("submit {} on PR #{number}", review_label(*event))
        }
        GithubAction::Reply { .. } => format!("reply to a review comment on PR #{number}"),
        GithubAction::Rerun { .. } => format!("re-run failed checks on PR #{number}"),
        GithubAction::Label { target, label, operation, .. } => format!(
            "{} label {label:?} {} {} #{number}",
            match operation { LabelOperation::Add => "add", LabelOperation::Remove => "remove" },
            match operation { LabelOperation::Add => "to", LabelOperation::Remove => "from" },
            target.label(),
        ),
        GithubAction::Comment { target, .. } => {
            format!("post a comment on {} #{number}", target.label())
        }
        GithubAction::SetState { target, operation, .. } => format!(
            "{} {} #{number}",
            match operation { StateOperation::Close => "close", StateOperation::Reopen => "reopen" },
            target.label(),
        ),
        GithubAction::Ready { .. } => format!("mark PR #{number} ready for review"),
        GithubAction::RestoreBranch { branch, .. } => format!("restore branch {branch}"),
        GithubAction::ResolveThread { resolved, .. } => format!(
            "{} a review conversation on PR #{number}",
            if *resolved { "resolve" } else { "reopen" },
        ),
        GithubAction::ReviewComment { path, line, .. } => {
            format!("comment on {path}:{line} in PR #{number}")
        }
    }
}

pub fn describe(action: &GithubAction, repository: &str) -> String {
    format!("{} on {repository}", summary(action))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenPullRequestTarget {
    pub repository: GithubRepository,
    pub remote: String,
    pub push_url: String,
    pub head: String,
    pub head_sha: String,
    pub base: String,
    pub title: String,
    pub body_sha256: String,
    pub draft: bool,
}

pub fn body_digest(body: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(body.as_bytes()))
}

pub fn describe_open_pull_request(
    repository: &str,
    head: &str,
    head_sha: &str,
    base: &str,
    title: &str,
    draft: bool,
) -> String {
    let short = head_sha.get(..7).unwrap_or(head_sha);
    format!(
        "Open a {}pull request in {repository}: `{head}` into `{base}` (head {short}), titled {title:?}.",
        if draft { "draft " } else { "" },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github_surface::{GithubTarget, MergeStrategy, ReviewEvent, StateOperation};

    fn repository() -> GithubRepository {
        GithubRepository { host: "github.com".into(), owner: "o".into(), name: "r".into() }
    }

    #[test]
    fn the_open_pull_request_statement_names_repository_branches_head_and_title() {
        assert_eq!(
            describe_open_pull_request("o/r", "feat/x", "1a2b3c4d5e6f", "main", "Add the thing", false),
            "Open a pull request in o/r: `feat/x` into `main` (head 1a2b3c4), titled \"Add the thing\"."
        );
        assert_eq!(
            describe_open_pull_request("ghe.example/o/r", "feat/x", "1a2b3c4d5e6f", "develop", "Say \"hi\"", true),
            "Open a draft pull request in ghe.example/o/r: `feat/x` into `develop` (head 1a2b3c4), titled \"Say \\\"hi\\\"\"."
        );
    }

    #[test]
    fn an_issued_approval_is_consumed_once() {
        let store = GithubApprovals::default();
        let action = GithubAction::Rerun { number: 104 };
        let (id, expires_at) = issue_at(&store, "w", repository(), action.clone(), 1_000);
        assert_eq!(expires_at, 1_000 + GITHUB_APPROVAL_TTL_SECONDS);
        let approval = consume_at(&store, &id, "w", 1_001).unwrap();
        assert_eq!(approval.action, action, "the stored action is what runs");
        assert_eq!(approval.repository, repository());
        assert_eq!(consume_at(&store, &id, "w", 1_002), Err(ApprovalRefusal::Unknown));
    }

    #[test]
    fn an_expired_approval_is_refused() {
        let store = GithubApprovals::default();
        let (id, expires_at) = issue_at(&store, "w", repository(), GithubAction::Ready { number: 1 }, 1_000);
        assert_eq!(consume_at(&store, &id, "w", expires_at), Err(ApprovalRefusal::Expired));
        assert_eq!(consume_at(&store, &id, "w", 1_001), Err(ApprovalRefusal::Unknown), "spent by the refusal");
    }

    #[test]
    fn an_approval_from_another_workspace_is_refused_and_spent() {
        let store = GithubApprovals::default();
        let (id, _) = issue_at(&store, "w", repository(), GithubAction::Ready { number: 1 }, 1_000);
        assert_eq!(consume_at(&store, &id, "other", 1_001), Err(ApprovalRefusal::WrongWorkspace));
        assert_eq!(consume_at(&store, &id, "w", 1_001), Err(ApprovalRefusal::Unknown));
    }

    #[test]
    fn an_unknown_approval_is_refused() {
        let store = GithubApprovals::default();
        assert_eq!(consume(&store, "made-up", "w"), Err(ApprovalRefusal::Unknown));
    }

    #[test]
    fn the_store_is_bounded_and_drops_the_oldest_approval() {
        let store = GithubApprovals::default();
        let (first, _) = issue_at(&store, "w", repository(), GithubAction::Ready { number: 1 }, 1_000);
        let mut last = String::new();
        for _ in 0..GITHUB_APPROVAL_CAPACITY {
            last = issue_at(&store, "w", repository(), GithubAction::Ready { number: 2 }, 1_001).0;
        }
        assert_eq!(store.lock().unwrap().len(), GITHUB_APPROVAL_CAPACITY);
        assert_eq!(consume_at(&store, &first, "w", 1_002), Err(ApprovalRefusal::Unknown));
        assert!(consume_at(&store, &last, "w", 1_002).is_ok());
    }

    #[test]
    fn issuing_sweeps_expired_approvals() {
        let store = GithubApprovals::default();
        issue_at(&store, "w", repository(), GithubAction::Ready { number: 1 }, 1_000);
        issue_at(&store, "w", repository(), GithubAction::Ready { number: 2 }, 1_000 + GITHUB_APPROVAL_TTL_SECONDS);
        assert_eq!(store.lock().unwrap().len(), 1);
    }

    #[test]
    fn describe_states_the_exact_operation_and_target() {
        let merge = GithubAction::Merge {
            number: 328,
            strategy: MergeStrategy::Squash,
            subject: None,
            body: None,
            delete_branch: None,
            admin: None,
        };
        assert_eq!(describe(&merge, "owner/repo"), "merge PR #328 (squash) on owner/repo");
        let not_admin = GithubAction::Merge {
            number: 328,
            strategy: MergeStrategy::Squash,
            subject: None,
            body: None,
            delete_branch: None,
            admin: Some(false),
        };
        assert_eq!(describe(&not_admin, "owner/repo"), "merge PR #328 (squash) on owner/repo");
        let admin = GithubAction::Merge {
            number: 328,
            strategy: MergeStrategy::Rebase,
            subject: None,
            body: None,
            delete_branch: None,
            admin: Some(true),
        };
        assert_eq!(describe(&admin, "owner/repo"), "merge PR #328 (rebase, bypassing rules) on owner/repo");

        let approve = GithubAction::Review {
            number: 341,
            event: ReviewEvent::Approve,
            body: String::new(),
        };
        assert_eq!(describe(&approve, "owner/repo"), "submit approval on PR #341 on owner/repo");

        let reply = GithubAction::Reply {
            number: 341,
            comment_id: 7,
            body: "thanks".into(),
        };
        assert_eq!(describe(&reply, "owner/repo"), "reply to a review comment on PR #341 on owner/repo");

        let rerun = GithubAction::Rerun { number: 104 };
        assert_eq!(describe(&rerun, "owner/repo"), "re-run failed checks on PR #104 on owner/repo");

        let label = GithubAction::Label {
            target: GithubTarget::Issue,
            number: 9,
            label: "bug".into(),
            operation: LabelOperation::Add,
        };
        assert_eq!(describe(&label, "owner/repo"), "add label \"bug\" to issue #9 on owner/repo");

        let comment = GithubAction::Comment {
            target: GithubTarget::PullRequest,
            number: 341,
            body: "looks good".into(),
        };
        assert_eq!(describe(&comment, "owner/repo"), "post a comment on PR #341 on owner/repo");

        let close = GithubAction::SetState {
            target: GithubTarget::Issue,
            number: 9,
            operation: StateOperation::Close,
        };
        assert_eq!(describe(&close, "owner/repo"), "close issue #9 on owner/repo");

        let reopen = GithubAction::SetState {
            target: GithubTarget::PullRequest,
            number: 341,
            operation: StateOperation::Reopen,
        };
        assert_eq!(describe(&reopen, "owner/repo"), "reopen PR #341 on owner/repo");

        let ready = GithubAction::Ready { number: 341 };
        assert_eq!(describe(&ready, "owner/repo"), "mark PR #341 ready for review on owner/repo");

        let restore = GithubAction::RestoreBranch {
            number: 341,
            branch: "feat/safe".into(),
        };
        assert_eq!(describe(&restore, "owner/repo"), "restore branch feat/safe on owner/repo");
    }

    #[test]
    fn describe_names_a_conversation_and_a_line_comment() {
        let resolve = GithubAction::ResolveThread { number: 341, thread_id: "PRRT_1".into(), resolved: true };
        assert_eq!(describe(&resolve, "owner/repo"), "resolve a review conversation on PR #341 on owner/repo");
        let reopen = GithubAction::ResolveThread { number: 341, thread_id: "PRRT_1".into(), resolved: false };
        assert_eq!(summary(&reopen), "reopen a review conversation on PR #341");
        let line = GithubAction::ReviewComment {
            number: 341,
            path: "src/lib.rs".into(),
            line: 12,
            side: crate::github_surface::DiffSide::Right,
            body: "why".into(),
        };
        assert_eq!(summary(&line), "comment on src/lib.rs:12 in PR #341");
    }
}
