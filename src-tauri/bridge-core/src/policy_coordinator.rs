use crate::{delegation::DelegationRequest, policy, session_forest::SessionForest, BridgeError};
use rusqlite::{params, Connection};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

pub struct WorkerRouteContext {
    pub workspace_id: String,
    pub parent_depth: i64,
    pub path: String,
    pub branch: String,
    pub outcome: policy::PolicyOutcome,
    /// Set when the decision raised or re-used a pending approval card. The
    /// launch is still live; the caller must not report it as a failure.
    pub pending_approval_id: Option<String>,
}

pub struct PolicyCoordinator;

impl PolicyCoordinator {
    pub fn decide_worker_route(
        db: &Connection,
        parent_session_id: &str,
        turn_id: &str,
        request: &DelegationRequest,
        child_worktrees_available: bool,
    ) -> Result<WorkerRouteContext, BridgeError> {
        if request.write_mode == crate::delegation::WriteMode::Full
            && crate::chat_defaults::scoped_access(db,parent_session_id)? == Some(bridge_protocol::messages::ChatAccess::Ask) {
            return Err(BridgeError::Invalid("This chat requires user approval. Change its access before requesting an unrestricted worker".into()));
        }
        let (workspace_id, parent_depth, path, branch): (String, i64, String, String) = db
            .query_row(
                "SELECT s.workspace_id,COALESCE(s.depth,0),w.path,w.branch FROM sessions s JOIN workspaces w ON w.id=s.workspace_id WHERE s.id=?1",
                params![parent_session_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?;
        // Capacity is part of the routing decision, not an afterthought: an
        // over-budget repository queues the delegation on
        // `ChildWorktreeUnavailable` instead of cutting another checkout.
        let child_worktrees_available = child_worktrees_available
            && crate::worktree_registry::has_capacity(
                db,
                &path,
                &crate::worktree_registry::WorktreeRetention::default(),
            )?;
        let budget = policy::load_request_budget(db, &workspace_id, turn_id)?;
        let owned_path_provenance = if request.write_mode == crate::delegation::WriteMode::ReadOnly
        {
            policy::OwnedPathProvenance::default()
        } else {
            let mut provenance = owned_path_provenance(db, parent_session_id, turn_id, Path::new(&path))?;
            // Full access means every approval is granted for the user, and a
            // write-scope card is an approval. An unreadable policy asks.
            provenance.full_access = crate::chat_defaults::effective_access(db, parent_session_id)
                .map(|access| access == bridge_protocol::messages::ChatAccess::Full)
                .unwrap_or(false);
            provenance
        };
        let input = policy::PolicyInput {
            workspace_id: workspace_id.clone(),
            worktree_id: workspace_id.clone(),
            parent_session_id: parent_session_id.into(),
            turn_id: turn_id.into(),
            parent_depth,
            request: request.clone(),
            owned_path_provenance,
            requested_harness: request.runtime_harness(),
            task_family: policy::role_name(request.role).into(),
            active_workers: policy::load_workers(db, &workspace_id, "active")?,
            warm_workers: policy::load_workers(db, &workspace_id, "warm")?,
            budget: budget.clone(),
            retry_count: 0,
            parent_can_execute: false,
            requires_user_approval: false,
            child_worktrees_available,
        };
        let outcome = policy::PolicyEngine::new(crate::worker_settings::policy(db, &workspace_id)?).decide(&input);
        let pending_approval_id =
            policy::record_decision(db, parent_session_id, turn_id, &input, &outcome)?;
        // Logged where provider auto-approvals are, and only when the launch
        // goes ahead: a queued route is decided again when it drains.
        if input.owned_path_provenance.full_access
            && request.write_mode != crate::delegation::WriteMode::ReadOnly
            && matches!(outcome.decision, policy::RouteDecision::SpawnWorker(_) | policy::RouteDecision::ResumeWorker { .. })
            && !policy::scope_explicitly_authorized(&request.owned_paths, &input.owned_path_provenance)
        {
            let scope = if request.owned_paths.is_empty() {
                "with no path limit".to_owned()
            } else {
                format!("within {}", request.owned_paths.join(", "))
            };
            crate::store::event(
                db,
                "permission",
                "approval.auto_allowed",
                parent_session_id,
                &format!("Full access let a worker write {scope}"),
            )?;
        }
        Ok(WorkerRouteContext {
            workspace_id,
            parent_depth,
            path,
            branch,
            outcome,
            pending_approval_id,
        })
    }
}

fn owned_path_provenance(
    db: &Connection,
    parent_session_id: &str,
    turn_id: &str,
    workspace: &Path,
) -> Result<policy::OwnedPathProvenance, BridgeError> {
    let branch = SessionForest::new(db)
        .active_branch(parent_session_id)
        .map_err(|error| BridgeError::Invalid(error.to_string()))?;
    let mut trusted_paths = Vec::new();
    let mut source_entry_ids = Vec::new();
    let mut unscoped_write_approved = false;
    let prior_write_decision = branch.iter().position(|entry| {
        entry.payload["turnId"] == turn_id
            && entry
                .payload
                .pointer("/request/writeMode")
                .and_then(serde_json::Value::as_str)
                != Some("readOnly")
            && matches!(
                entry.kind.as_str(),
                "approval.requested"
                    | "delegation.requested"
                    | "delegation.approved"
                    | "delegation.rejected"
            )
    });
    let user_entry = if let Some(index) = prior_write_decision {
        let decision = &branch[index];
        let source_ids = decision
            .payload
            .pointer("/ownedPathProvenance/sourceEntryIds")
            .and_then(serde_json::Value::as_array);
        source_ids.and_then(|ids| {
            branch.iter().find(|entry| {
                entry.kind == "user.message"
                    && ids.iter().any(|id| id.as_str() == Some(entry.id.as_str()))
            })
        }).or_else(|| branch[..index].iter().rfind(|entry| entry.kind == "user.message"))
    } else {
        branch.iter().rfind(|entry| entry.kind == "user.message")
    };
    if let Some(entry) = user_entry {
        let paths = entry
            .payload
            .get("text")
            .and_then(serde_json::Value::as_str)
            .map(|text| explicit_write_scope(text, workspace))
            .unwrap_or_default();
        if !paths.is_empty() {
            trusted_paths.extend(paths);
            source_entry_ids.push(entry.id.clone());
        }
    }
    for entry in branch.iter().filter(|entry| {
        if entry.kind != "approval.resolved"
            || entry.payload["approvalType"] != "delegation_path_scope"
            || entry.payload["turnId"] != turn_id
        {
            return false;
        }
        let accepted = matches!(
            entry
                .payload
                .get("decision")
                .and_then(serde_json::Value::as_str),
            Some("accept")
        );
        let Some(request_entry_id) = entry.payload["requestEntryId"].as_str() else {
            return false;
        };
        accepted
            && branch.iter().any(|request| {
                request.id == request_entry_id
                    && request.kind == "approval.requested"
                    && request.payload["approvalId"] == entry.payload["approvalId"]
                    && request.payload["turnId"] == turn_id
            })
    }) {
        let approved = entry.payload.get("approvedOwnedPaths").and_then(serde_json::Value::as_array);
        // Only a card that listed no paths grants an unscoped writer. Paths
        // that fail grounding below leave the list empty too, and grant nothing.
        if approved.is_some_and(Vec::is_empty) {
            unscoped_write_approved = true;
            source_entry_ids.push(entry.id.clone());
            continue;
        }
        let paths = approved
            .into_iter()
            .flatten()
            .filter_map(serde_json::Value::as_str)
            .filter_map(|path| approved_path_token(path, workspace))
            .collect::<Vec<_>>();
        if !paths.is_empty() {
            trusted_paths.extend(paths);
            source_entry_ids.push(entry.id.clone());
        }
    }
    trusted_paths.sort();
    trusted_paths.dedup();
    source_entry_ids.sort();
    source_entry_ids.dedup();
    Ok(policy::OwnedPathProvenance {
        trusted_paths,
        source_entry_ids,
        unscoped_write_approved,
        full_access: false,
    })
}

fn explicit_write_scope(text: &str, workspace: &Path) -> Vec<String> {
    if !workspace.is_dir() {
        return Vec::new();
    }
    let mut paths = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some((marker, length, can_close)) = markdown_fence_marker(trimmed) {
            match fence {
                None => fence = Some((marker, length)),
                Some((open_marker, open_length))
                    if can_close && marker == open_marker && length >= open_length =>
                {
                    fence = None;
                }
                Some(_) => {}
            }
            continue;
        }
        if fence.is_some() || trimmed.starts_with('>') {
            continue;
        }
        let prefix = "write scope:";
        let Some(scope) = trimmed
            .get(..prefix.len())
            .filter(|candidate| candidate.eq_ignore_ascii_case(prefix))
            .map(|_| trimmed[prefix.len()..].trim())
        else {
            continue;
        };
        paths.extend(
            scope
                .split([',', ';'])
                .flat_map(str::split_whitespace)
                .filter_map(|path| trusted_path_token(path, workspace)),
        );
    }
    paths.sort();
    paths.dedup();
    paths
}

fn markdown_fence_marker(line: &str) -> Option<(char, usize, bool)> {
    let marker = line.chars().next()?;
    if marker != '`' && marker != '~' {
        return None;
    }
    let length = line
        .chars()
        .take_while(|character| *character == marker)
        .count();
    if length < 3 {
        return None;
    }
    let remainder = &line[length..];
    Some((marker, length, remainder.trim().is_empty()))
}

fn trusted_path_token(token: &str, workspace: &Path) -> Option<String> {
    let token = token.trim_matches(|character: char| {
        matches!(
            character,
            '`' | '"' | '\'' | '(' | ')' | '{' | '}' | ',' | ';' | ':'
        )
    });
    let token = if token.ends_with('.')
        && (token.contains('/') || token.chars().filter(|character| *character == '.').count() > 1)
    {
        token.trim_end_matches('.')
    } else {
        token
    };
    let token = token.trim_matches('`');
    if token.is_empty() || token.contains("://") {
        return None;
    }
    let looks_like_path = token.contains('/')
        || token
            .rsplit_once('.')
            .is_some_and(|(stem, extension)| !stem.is_empty() && !extension.is_empty());
    if !looks_like_path {
        return None;
    }
    let normalized = approved_path_token(token, workspace)?;
    if !normalized.contains(['*', '?', '[']) && workspace.join(&normalized).is_dir() {
        Some(format!("{normalized}/**"))
    } else {
        Some(normalized)
    }
}

fn approved_path_token(token: &str, workspace: &Path) -> Option<String> {
    let normalized = policy::normalize_owned_pattern(token).ok()?;
    let wildcard = normalized.find(['*', '?', '[']);
    let base = wildcard
        .map(|index| normalized[..index].trim_end_matches('/'))
        .unwrap_or(normalized.as_str());
    if base.is_empty() {
        return None;
    }
    let workspace = workspace.canonicalize().ok()?;
    let resolved = workspace.join(base);
    // A scope can create an entire new directory tree. Ground it in the nearest
    // existing ancestor, but never climb past a dangling symlink or I/O error.
    let mut grounding_path = resolved.as_path();
    loop {
        match std::fs::symlink_metadata(grounding_path) {
            Ok(_) => break,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                grounding_path = grounding_path.parent()?;
            }
            Err(_) => return None,
        }
    }
    if grounding_path != resolved && !grounding_path.is_dir() {
        return None;
    }
    let grounded = grounding_path.canonicalize().ok()?;
    (grounded.starts_with(&workspace)
        && !(resolved.is_dir() && subtree_has_escaping_symlink(&resolved, &workspace)))
    .then_some(normalized)
}

fn subtree_has_escaping_symlink(root: &Path, workspace: &Path) -> bool {
    subtree_has_escaping_symlink_with_limit(root, workspace, 65_536)
}

fn subtree_has_escaping_symlink_with_limit(root: &Path, workspace: &Path, limit: usize) -> bool {
    // Build trees like target/ and node_modules/ hold far more entries than
    // any budget, so walking them fails every scope closed even without a
    // single symlink. Skip git-ignored directories and .git; a skipped entry
    // is still symlink-checked before the descent would happen.
    let ignored = git_ignored_directories(root);
    let mut pending = vec![root.to_path_buf()];
    let mut visited = 0usize;
    while let Some(directory) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(directory) else {
            return true;
        };
        for entry in entries {
            visited += 1;
            if visited > limit {
                return true;
            }
            let Ok(entry) = entry else {
                return true;
            };
            let path = entry.path();
            let Ok(metadata) = std::fs::symlink_metadata(&path) else {
                return true;
            };
            if metadata.file_type().is_symlink() {
                let Ok(target) = path.canonicalize() else {
                    return true;
                };
                if !target.starts_with(workspace) {
                    return true;
                }
                continue;
            }
            if metadata.is_dir() {
                if path.file_name().is_some_and(|name| name == ".git")
                    || path
                        .strip_prefix(root)
                        .is_ok_and(|relative| ignored.contains(relative))
                {
                    continue;
                }
                pending.push(path);
            }
        }
    }
    false
}

/// Directories under `root` that git ignores, relative to `root`. Empty when
/// `root` is not inside a repository, in which case the walk visits everything
/// as before.
fn git_ignored_directories(root: &Path) -> HashSet<PathBuf> {
    let output = crate::git::git_command(root)
        .args([
            "ls-files",
            "-z",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
        ])
        .output();
    let Ok(output) = output else {
        return HashSet::new();
    };
    if !output.status.success() {
        return HashSet::new();
    }
    String::from_utf8_lossy(&output.stdout)
        .split('\0')
        .filter_map(|entry| entry.strip_suffix('/'))
        .map(PathBuf::from)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        delegation::{
            CapabilityTier, Effort, OutputContract, WorkerRole, WriteMode, SCHEMA_VERSION,
        },
        session_forest::{EntryKind, SessionForest},
        store,
    };
    use serde_json::json;

    fn database(workspace: &Path) -> Connection {
        let db = store::open(Path::new(":memory:")).unwrap();
        db.execute(
            "INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo',?1,'now')",
            params![workspace.to_string_lossy()],
        )
        .unwrap();
        db.execute("INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','Kyoto','Task','bridge/task',?1,'idle','now')", params![workspace.to_string_lossy()]).unwrap();
        db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,depth) VALUES('parent','w','codex','Parent','working','reported',0)", []).unwrap();
        db.execute("INSERT INTO session_heads(session_id,restoration_mode,updated_at) VALUES('parent','fresh','now')", []).unwrap();
        db
    }

    fn request(paths: &[&str]) -> DelegationRequest {
        DelegationRequest {
            schema_version: SCHEMA_VERSION,
            role: WorkerRole::Implementation,
            objective: "Implement the requested change".into(),
            acceptance_criteria: vec!["Tests pass".into()],
            known_facts: Vec::new(),
            decisions: Vec::new(),
            evidence_ids: Vec::new(),
            relevant_files: vec!["src/**".into()],
            owned_paths: paths.iter().map(|path| (*path).into()).collect(),
            write_mode: WriteMode::Isolated,
            capability_tier: CapabilityTier::Standard,
            effort: Effort::Medium,
            network_access: false,
            writable_output_paths: vec![],
            verification: vec!["cargo test".into()],
            output_contract: OutputContract::ImplementationResult,
            harness: Some("codex".into()),
            model: None,
        }
    }

    /// `child_worktrees_available` used to ask only whether the namespace root
    /// had a parent directory, so `ChildWorktreeUnavailable` could never fire
    /// and no amount of accumulated worktrees ever slowed a delegation down.
    /// A repository at its cap now queues the work instead of cutting another.
    #[test]
    fn a_repository_at_its_worktree_cap_queues_instead_of_spawning() {
        let workspace = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(workspace.path().join("src/auth")).unwrap();
        std::fs::write(workspace.path().join("src/auth/session.rs"), "").unwrap();
        let db = database(workspace.path());
        SessionForest::new(&db)
            .append(
                "parent",
                EntryKind::UserMessage,
                json!({"text":"Write scope: src/auth/session.rs"}),
            )
            .unwrap();

        let repo = crate::worktree_registry::canonical_key(workspace.path());
        let cap = crate::worktree_registry::WorktreeRetention::default().max_per_repo;
        for index in 0..cap {
            crate::worktree_registry::register(
                &db,
                &crate::worktree_registry::NewWorktree {
                    kind: crate::worktree_registry::KIND_WORKER.to_owned(),
                    repo_root: repo.clone(),
                    path: format!("{repo}/.bridge-worktrees/worker-{index}"),
                    branch: Some(format!("bridge/worker-{index}")),
                    owner_session_id: None,
                    owner_workspace_id: Some("w".to_owned()),
                    base_commit: None,
                },
            )
            .unwrap();
        }

        let route = PolicyCoordinator::decide_worker_route(
            &db,
            "parent",
            "turn-cap",
            &request(&["src/auth/session.rs"]),
            true,
        )
        .unwrap();
        assert!(
            matches!(route.outcome.decision, policy::RouteDecision::Queue),
            "{:?}",
            route.outcome.decision,
        );
        assert_eq!(
            route.outcome.reason,
            policy::RouteReason::ChildWorktreeUnavailable,
        );
    }

    #[test]
    fn user_path_evidence_uses_latest_explicit_scope_and_workspace_facts() {
        let workspace = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(workspace.path().join("src/auth")).unwrap();
        std::fs::write(workspace.path().join("src/auth/session.rs"), "").unwrap();
        let db = database(workspace.path());
        let forest = SessionForest::new(&db);
        let trusted = forest
            .append(
                "parent",
                EntryKind::UserMessage,
                json!({"text":"Write scope: src/auth/session.rs"}),
            )
            .unwrap();
        let branch_point = forest
            .append(
                "parent",
                EntryKind::AssistantMessage,
                json!({"text":"I will inspect it"}),
            )
            .unwrap();
        forest
            .append(
                "parent",
                EntryKind::UserMessage,
                json!({"text":"Write scope: src/secret.rs"}),
            )
            .unwrap();
        forest.move_head("parent", Some(&branch_point.id)).unwrap();
        forest
            .append(
                "parent",
                EntryKind::AssistantMessage,
                json!({"text":"Model-authored scope: src/**"}),
            )
            .unwrap();

        let route = PolicyCoordinator::decide_worker_route(
            &db,
            "parent",
            "turn-1",
            &request(&["src/auth/session.rs"]),
            true,
        )
        .unwrap();
        assert!(matches!(
            route.outcome.decision,
            policy::RouteDecision::SpawnWorker(_)
        ));
        let decision = SessionForest::new(&db).active_branch("parent").unwrap();
        let decision = decision.last().unwrap();
        assert_eq!(
            decision.payload["ownedPathProvenance"]["trustedPaths"],
            json!(["src/auth/session.rs"])
        );
        assert_eq!(
            decision.payload["ownedPathProvenance"]["sourceEntryIds"],
            json!([trusted.id])
        );
    }

    #[test]
    fn historical_negated_and_diagnostic_paths_do_not_authorize_writes() {
        let workspace = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(workspace.path().join("src/auth")).unwrap();
        std::fs::write(workspace.path().join("src/auth/session.rs"), "").unwrap();
        let db = database(workspace.path());
        let forest = SessionForest::new(&db);
        forest
            .append(
                "parent",
                EntryKind::UserMessage,
                json!({"text":"Write scope: src/auth/session.rs"}),
            )
            .unwrap();
        forest
            .append(
                "parent",
                EntryKind::AssistantMessage,
                json!({"text":"Earlier task completed"}),
            )
            .unwrap();
        forest
            .append(
                "parent",
                EntryKind::UserMessage,
                json!({"text":"Do not modify src/auth/session.rs; explain this diagnostic only"}),
            )
            .unwrap();
        let route = PolicyCoordinator::decide_worker_route(
            &db,
            "parent",
            "turn-2",
            &request(&["src/auth/session.rs"]),
            true,
        )
        .unwrap();
        assert_eq!(
            route.outcome.reason,
            policy::RouteReason::OwnedPathProvenanceRequired
        );
    }

    #[test]
    fn new_nested_scopes_are_grounded_in_the_existing_workspace() {
        let workspace = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(workspace.path().join("src")).unwrap();
        for path in ["src/missing/deep/new.rs", "testing/new/deep/**"] {
            assert_eq!(explicit_write_scope(&format!("Write scope: {path}"), workspace.path()), vec![path]);
            assert_eq!(approved_path_token(path, workspace.path()).as_deref(), Some(path));
        }
        std::fs::write(workspace.path().join("file"), "").unwrap();
        assert!(approved_path_token("file/new/**", workspace.path()).is_none());
    }

    #[test]
    fn fenced_or_quoted_scope_examples_do_not_authorize_writes() {
        let workspace = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(workspace.path().join("src/auth")).unwrap();
        let text = "Diagnostic example:\n```text\nWrite scope: src/auth/**\n```\n> Write scope: src/auth/**";
        assert!(explicit_write_scope(text, workspace.path()).is_empty());
        let mixed = "````text\n~~~\nWrite scope: src/auth/**\n```\n````";
        assert!(explicit_write_scope(mixed, workspace.path()).is_empty());
        let info_string = "```text\n```still-code\nWrite scope: src/auth/**\n```";
        assert!(explicit_write_scope(info_string, workspace.path()).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_scope_cannot_escape_the_workspace() {
        use std::os::unix::fs::symlink;

        let workspace = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        symlink(outside.path(), workspace.path().join("external")).unwrap();
        assert!(explicit_write_scope("Write scope: external/**", workspace.path()).is_empty());
        assert!(explicit_write_scope("Write scope: external/new.rs", workspace.path()).is_empty());
        assert!(approved_path_token("external/**", workspace.path()).is_none());
        assert!(approved_path_token("external/new/deep/**", workspace.path()).is_none());
        symlink(workspace.path().join("missing"), workspace.path().join("dangling")).unwrap();
        assert!(approved_path_token("dangling/new/deep/**", workspace.path()).is_none());
        std::fs::create_dir_all(workspace.path().join("src")).unwrap();
        symlink(outside.path(), workspace.path().join("src/link")).unwrap();
        assert!(explicit_write_scope("Write scope: src/**", workspace.path()).is_empty());
        assert!(approved_path_token("src/**", workspace.path()).is_none());
        assert!(explicit_write_scope("Write scope: src", workspace.path()).is_empty());
        assert!(approved_path_token("src", workspace.path()).is_none());
        std::fs::remove_file(workspace.path().join("src/link")).unwrap();
        std::fs::create_dir_all(workspace.path().join("src/shared")).unwrap();
        symlink(
            workspace.path().join("src/shared"),
            workspace.path().join("src/internal"),
        )
        .unwrap();
        assert_eq!(
            explicit_write_scope("Write scope: src/**", workspace.path()),
            vec!["src/**"]
        );
        symlink(outside.path(), workspace.path().join("src/shared/external")).unwrap();
        assert!(explicit_write_scope("Write scope: src/**", workspace.path()).is_empty());
        std::fs::remove_file(workspace.path().join("src/shared/external")).unwrap();
        std::fs::remove_file(workspace.path().join("src/internal")).unwrap();
        assert_eq!(
            approved_path_token("src/new/**", workspace.path()),
            Some("src/new/**".into())
        );
    }

    #[test]
    fn symlink_scan_fails_closed_at_its_entry_budget() {
        let workspace = tempfile::tempdir().unwrap();
        let root = workspace.path().join("src");
        std::fs::create_dir_all(&root).unwrap();
        for name in ["a", "b", "c"] {
            std::fs::write(root.join(name), "").unwrap();
        }
        assert!(subtree_has_escaping_symlink_with_limit(
            &root,
            workspace.path(),
            2
        ));
        assert!(!subtree_has_escaping_symlink_with_limit(
            &root,
            workspace.path(),
            3
        ));
    }

    #[test]
    fn symlink_scan_skips_git_ignored_directories() {
        use std::os::unix::fs::symlink;
        let workspace = tempfile::tempdir().unwrap();
        let root = workspace.path().join("src-tauri");
        std::fs::create_dir_all(root.join("target/debug")).unwrap();
        std::fs::write(root.join("main.rs"), "").unwrap();
        std::fs::write(workspace.path().join(".gitignore"), "target/\n").unwrap();
        assert!(std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(workspace.path())
            .status()
            .unwrap()
            .success());
        for index in 0..8 {
            std::fs::write(root.join("target/debug").join(index.to_string()), "").unwrap();
        }
        // without the skip, target/ alone blows this budget and fails closed
        assert!(!subtree_has_escaping_symlink_with_limit(
            &root,
            workspace.path(),
            4
        ));
        // an escaping symlink outside the ignored tree is still caught
        let outside = tempfile::tempdir().unwrap();
        symlink(outside.path(), root.join("external")).unwrap();
        assert!(subtree_has_escaping_symlink_with_limit(
            &root,
            workspace.path(),
            4
        ));
    }

    #[test]
    fn prior_write_decision_binds_scope_to_its_originating_turn() {
        let workspace = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(workspace.path().join("src/auth")).unwrap();
        std::fs::create_dir_all(workspace.path().join("src/other")).unwrap();
        let db = database(workspace.path());
        let forest = SessionForest::new(&db);
        forest
            .append(
                "parent",
                EntryKind::UserMessage,
                json!({"text":"Write scope: src/auth/**"}),
            )
            .unwrap();
        let first = PolicyCoordinator::decide_worker_route(
            &db,
            "parent",
            "turn-a",
            &request(&["src/auth/**"]),
            true,
        )
        .unwrap();
        assert!(matches!(
            first.outcome.decision,
            policy::RouteDecision::SpawnWorker(_)
        ));
        forest
            .append(
                "parent",
                EntryKind::UserMessage,
                json!({"text":"Write scope: src/**"}),
            )
            .unwrap();
        let rechecked = PolicyCoordinator::decide_worker_route(
            &db,
            "parent",
            "turn-a",
            &request(&["src/other/**"]),
            true,
        )
        .unwrap();
        assert_eq!(
            rechecked.outcome.reason,
            policy::RouteReason::OwnedPathProvenanceRequired
        );
    }

    #[test]
    fn missing_source_ids_fall_back_only_before_the_first_write_decision() {
        let workspace = tempfile::tempdir().unwrap();
        let db = database(workspace.path());
        let forest = SessionForest::new(&db);
        let origin = forest.append("parent", EntryKind::UserMessage,
            json!({"text":"Write scope: testing/new/deep/**"})).unwrap();
        forest.append("parent", EntryKind::DelegationRejected,
            json!({"requestId":"turn-a","turnId":"turn-a","request":request(&["testing/new/deep/**"]),
                "ownedPathProvenance":{"trustedPaths":[],"sourceEntryIds":[]}})).unwrap();
        forest.append("parent", EntryKind::UserMessage,
            json!({"text":"Write scope: src/**"})).unwrap();
        let provenance = owned_path_provenance(&db, "parent", "turn-a", workspace.path()).unwrap();
        assert_eq!(provenance.trusted_paths, vec!["testing/new/deep/**"]);
        assert_eq!(provenance.source_entry_ids, vec![origin.id]);
    }

    #[test]
    fn cross_harness_approval_for_new_nested_paths_launches_once_without_reopening() {
        use crate::live_turn::{reserve_worker_launch_outcome, resolve_policy_delegation_approval, WorkerReservationOutcome};
        let workspace = tempfile::tempdir().unwrap();
        let db = database(workspace.path());
        db.execute("UPDATE sessions SET active_turn_id='turn-a' WHERE id='parent'", []).unwrap();
        let mut directive = request(&["testing/new/deep/**"]);
        directive.harness = Some("claude".into());
        let outcome = reserve_worker_launch_outcome(&db, "parent", "turn-a", &directive, "model", true, None).unwrap();
        assert!(matches!(outcome, WorkerReservationOutcome::AwaitingApproval(_)));
        assert_eq!(db.query_row("SELECT COUNT(*) FROM worker_queue", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
        let approval = SessionForest::new(&db).active_branch("parent").unwrap().pop().unwrap();
        let resolved = resolve_policy_delegation_approval(&db, "parent", approval.sequence, "accept", &approval.payload).unwrap();
        let outcome = reserve_worker_launch_outcome(&db, "parent", &resolved.turn_id, &resolved.request, "model", true, None).unwrap();
        assert!(matches!(outcome, WorkerReservationOutcome::Reserved(_)));
        assert!(resolve_policy_delegation_approval(&db, "parent", approval.sequence, "accept", &approval.payload).is_err());
        assert_eq!(db.query_row("SELECT COUNT(*) FROM sessions WHERE parent_session_id='parent'", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(
            db.query_row("SELECT title FROM sessions WHERE parent_session_id='parent'", [], |row| row.get::<_, Option<String>>(0)).unwrap(),
            Some("Implement the requested change".to_owned()),
            "a reserved worker is named after its objective"
        );
        assert_eq!(SessionForest::new(&db).active_branch("parent").unwrap().iter().filter(|entry| entry.kind == "approval.requested").count(), 1);
    }

    #[test]
    fn reserving_a_worker_writes_no_integration_outbox_row() {
        use crate::live_turn::{reserve_worker_launch_outcome, resolve_policy_delegation_approval, WorkerReservationOutcome};
        let workspace = tempfile::tempdir().unwrap();
        let db = database(workspace.path());
        db.execute("UPDATE sessions SET active_turn_id='turn-a' WHERE id='parent'", []).unwrap();
        let outcome = reserve_worker_launch_outcome(&db, "parent", "turn-a", &request(&["testing/**"]), "model", true, None).unwrap();
        let outcome = match outcome {
            WorkerReservationOutcome::AwaitingApproval(_) => {
                let approval = SessionForest::new(&db).active_branch("parent").unwrap().pop().unwrap();
                let resolved = resolve_policy_delegation_approval(&db, "parent", approval.sequence, "accept", &approval.payload).unwrap();
                reserve_worker_launch_outcome(&db, "parent", &resolved.turn_id, &resolved.request, "model", true, None).unwrap()
            }
            other => other,
        };
        assert!(matches!(outcome, WorkerReservationOutcome::Reserved(_)));
        assert_eq!(db.query_row("SELECT COUNT(*) FROM sessions WHERE parent_session_id='parent'", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM durable_outbox WHERE destination='integration'", [], |row| row.get::<_, i64>(0)).unwrap(),
            0,
            "nothing delivers integration rows, so a launch must not queue one"
        );
    }

    /// A writer that names no paths is how a harness without a read-only
    /// sandbox (OpenCode) gets launched, by the orchestrator and by the PR
    /// reviewer alike. Accepting that card used to authorize nothing, so the
    /// relaunch failed with "already resolved" and the orchestrator retried
    /// into a fresh card, every turn.
    #[test]
    fn accepting_a_writer_that_named_no_paths_launches_it() {
        use crate::live_turn::{reserve_worker_launch_outcome, resolve_policy_delegation_approval, WorkerReservationOutcome};
        let workspace = tempfile::tempdir().unwrap();
        let db = database(workspace.path());
        db.execute("UPDATE sessions SET active_turn_id='turn-a' WHERE id='parent'", []).unwrap();
        let outcome = reserve_worker_launch_outcome(&db, "parent", "turn-a", &request(&[]), "model", true, None).unwrap();
        assert!(matches!(outcome, WorkerReservationOutcome::AwaitingApproval(_)));
        let approval = SessionForest::new(&db).active_branch("parent").unwrap().pop().unwrap();
        let resolved = resolve_policy_delegation_approval(&db, "parent", approval.sequence, "accept", &approval.payload).unwrap();
        let outcome = reserve_worker_launch_outcome(&db, "parent", &resolved.turn_id, &resolved.request, "model", true, None).unwrap();
        assert!(matches!(outcome, WorkerReservationOutcome::Reserved(_)));
        // The grant is for the unscoped request that was shown, not a blank
        // cheque: a named scope in the same turn is still its own decision.
        let route = PolicyCoordinator::decide_worker_route(&db, "parent", "turn-a", &request(&["src/**"]), true).unwrap();
        assert_eq!(route.outcome.reason, policy::RouteReason::OwnedPathProvenanceRequired);
    }

    #[cfg(unix)]
    #[test]
    fn an_accepted_scope_that_fails_grounding_is_not_an_unscoped_grant() {
        let workspace = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), workspace.path().join("external")).unwrap();
        let db = database(workspace.path());
        PolicyCoordinator::decide_worker_route(&db, "parent", "turn-a", &request(&["external/**"]), true).unwrap();
        let approval = SessionForest::new(&db).active_branch("parent").unwrap().pop().unwrap();
        crate::live_turn::resolve_policy_delegation_approval(&db, "parent", approval.sequence, "accept", &approval.payload).unwrap();
        let provenance = owned_path_provenance(&db, "parent", "turn-a", workspace.path()).unwrap();
        assert!(provenance.trusted_paths.is_empty());
        assert!(!provenance.unscoped_write_approved);
    }

    #[test]
    fn full_access_authorizes_agent_proposed_write_scopes_without_a_card() {
        let workspace = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(workspace.path().join("src")).unwrap();
        let db = database(workspace.path());
        crate::agent_config::save_permission_policy(&db, crate::agent_config::PermissionPolicy {
            auto_approve_provider_permissions: true,
            ..Default::default()
        }).unwrap();
        let audited = |db: &Connection| db.query_row(
            "SELECT COUNT(*) FROM events WHERE kind='approval.auto_allowed' AND entity_id='parent'",
            [], |row| row.get::<_, i64>(0)).unwrap();
        for (turn, paths) in [("turn-a", &["src/**"][..]), ("turn-b", &[][..])] {
            let route = PolicyCoordinator::decide_worker_route(&db, "parent", turn, &request(paths), true).unwrap();
            assert!(matches!(route.outcome.decision, policy::RouteDecision::SpawnWorker(_)), "{turn}: {:?}", route.outcome);
            assert!(route.pending_approval_id.is_none());
        }
        let branch = SessionForest::new(&db).active_branch("parent").unwrap();
        assert!(branch.iter().all(|entry| entry.kind != "approval.requested"));
        // Each grant is on the auto-approval log, so it reads as Full access
        // acting rather than as a gate that silently vanished.
        assert_eq!(audited(&db), 2);
        // Full access authorizes a scope; it does not make an invalid one valid.
        let route = PolicyCoordinator::decide_worker_route(&db, "parent", "turn-c", &request(&["../outside/**"]), true).unwrap();
        assert_eq!(route.outcome.reason, policy::RouteReason::InvalidOwnedPath);
        // A scope the user declared needed no grant, so it logs nothing.
        SessionForest::new(&db).append("parent", EntryKind::UserMessage, json!({"text":"Write scope: src/**"})).unwrap();
        let route = PolicyCoordinator::decide_worker_route(&db, "parent", "turn-d", &request(&["src/**"]), true).unwrap();
        assert!(matches!(route.outcome.decision, policy::RouteDecision::SpawnWorker(_)));
        assert_eq!(audited(&db), 2);
    }

    #[test]
    fn resolved_scope_cannot_be_reoffered_as_an_actionable_approval() {
        let workspace = tempfile::tempdir().unwrap();
        let db = database(workspace.path());
        let directive = request(&["testing/new/**"]);
        PolicyCoordinator::decide_worker_route(&db, "parent", "turn-a", &directive, true).unwrap();
        let approval = SessionForest::new(&db).active_branch("parent").unwrap().pop().unwrap();
        crate::live_turn::resolve_policy_delegation_approval(&db, "parent", approval.sequence, "decline", &approval.payload).unwrap();
        let error = PolicyCoordinator::decide_worker_route(&db, "parent", "turn-a", &directive, true).err().unwrap();
        assert!(error.to_string().contains("already resolved"));
        assert_eq!(SessionForest::new(&db).active_branch("parent").unwrap().iter().filter(|entry| entry.kind == "approval.requested").count(), 1);
    }

    #[test]
    fn assistant_and_request_paths_do_not_create_provenance() {
        let workspace = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(workspace.path().join("src")).unwrap();
        let db = database(workspace.path());
        SessionForest::new(&db)
            .append(
                "parent",
                EntryKind::AssistantMessage,
                json!({"text":"I claim src/**"}),
            )
            .unwrap();
        let route = PolicyCoordinator::decide_worker_route(
            &db,
            "parent",
            "turn-1",
            &request(&["src/**"]),
            true,
        )
        .unwrap();
        assert_eq!(
            route.outcome.reason,
            policy::RouteReason::OwnedPathProvenanceRequired
        );
        assert!(matches!(
            route.outcome.decision,
            policy::RouteDecision::RequireUserApproval
        ));
        let entry = SessionForest::new(&db).active_branch("parent").unwrap();
        let entry = entry.last().unwrap();
        assert_eq!(entry.kind, "approval.requested");
        assert_eq!(entry.payload["approvalType"], "delegation_path_scope");
        assert_eq!(entry.payload["requestedOwnedPaths"], json!(["src/**"]));
    }

    /// A Bridge worker sits at depth 1, and the generic chat start no longer
    /// resets it to 0. The live coordinator, under a saved workspace policy
    /// with raised limits, rejects its read-only research request at the depth
    /// gate. The same request from the top-level parent spawns a worker.
    #[test]
    fn a_depth_one_session_cannot_delegate_reading() {
        let workspace = tempfile::tempdir().unwrap();
        let db = database(workspace.path());
        let mut settings = crate::worker_settings::load(&db, "w").unwrap();
        settings.max_concurrent_workers = 16;
        settings.max_workers_per_turn = 16;
        crate::worker_settings::save(&db, "w", &settings).unwrap();
        db.execute_batch(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,model,parent_session_id,depth) VALUES('worker','w','claude','Research','working','reported','standard','parent',1);
             INSERT INTO session_heads(session_id,restoration_mode,updated_at) VALUES('worker','fresh','now');
             INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,result_status,updated_at) VALUES('worker','parent','working','research','key','pending','now');",
        )
        .unwrap();
        let reading = DelegationRequest {
            role: WorkerRole::Research,
            objective: "Read the session store and list the callers of open".into(),
            acceptance_criteria: vec!["Name each caller with its file".into()],
            owned_paths: Vec::new(),
            write_mode: WriteMode::ReadOnly,
            verification: Vec::new(),
            output_contract: OutputContract::ResearchResult,
            harness: Some("claude".into()),
            ..request(&[])
        };

        let route = PolicyCoordinator::decide_worker_route(&db, "worker", "turn-1", &reading, true).unwrap();
        assert_eq!(route.parent_depth, 1);
        assert!(matches!(route.outcome.decision, policy::RouteDecision::Reject), "{:?}", route.outcome.decision);
        assert_eq!(route.outcome.reason, policy::RouteReason::DepthLimit);
        assert_eq!(route.pending_approval_id, None);
        let branch = SessionForest::new(&db).active_branch("worker").unwrap();
        let recorded = branch.last().unwrap();
        assert_eq!(recorded.kind, "delegation.rejected");
        assert_eq!(recorded.payload["reason"], json!("depth_limit"));

        let route = PolicyCoordinator::decide_worker_route(&db, "parent", "turn-2", &reading, true).unwrap();
        assert!(matches!(route.outcome.decision, policy::RouteDecision::SpawnWorker(_)), "{:?}", route.outcome.decision);
    }
}
