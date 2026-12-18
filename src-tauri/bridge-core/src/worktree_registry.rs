use crate::{diagnostics, git, store, BridgeError};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const KIND_ORCHESTRATOR: &str = "orchestrator";
pub const KIND_DIRECT: &str = "direct";
pub const KIND_WORKER: &str = "worker";
pub const KIND_GITHUB: &str = "github";
pub const KIND_REVIEW: &str = "review";
const REVIEW_IDLE_TTL: Duration = Duration::from_secs(60 * 60);
pub const KIND_EXTERNAL: &str = "external";

pub const STATE_ACTIVE: &str = "active";
pub const STATE_IDLE: &str = "idle";
pub const STATE_ORPHANED: &str = "orphaned";
pub const STATE_UNVERIFIABLE: &str = "unverifiable";
pub const STATE_EXTERNAL: &str = "external";
pub const STATE_REMOVED: &str = "removed";

const KIND_DIRECTORIES: &[(&str, &str)] = &[
    ("orchestrators", KIND_ORCHESTRATOR),
    ("direct", KIND_DIRECT),
    ("workers", KIND_WORKER),
    ("github", KIND_GITHUB),
    ("reviews", KIND_REVIEW),
];

fn kind_depth(kind: &str) -> usize {
    match kind {
        KIND_GITHUB | KIND_REVIEW => 1,
        _ => 2,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeRecord {
    pub id: String,
    pub kind: String,
    pub repo_root: String,
    pub path: String,
    pub branch: Option<String>,
    pub owner_session_id: Option<String>,
    pub owner_workspace_id: Option<String>,
    pub base_commit: Option<String>,
    pub state: String,
    pub disposition: Option<String>,
    pub retained_reason: Option<String>,
    pub assessed_at: Option<String>,
    pub size_bytes: Option<i64>,
    pub size_measured_at: Option<String>,
    pub created_at: String,
    pub last_used_at: String,
}

impl WorktreeRecord {
    fn as_path(&self) -> &Path {
        Path::new(&self.path)
    }

    fn is_candidate(&self) -> bool {
        self.kind != KIND_EXTERNAL
            && !matches!(self.state.as_str(), STATE_EXTERNAL | STATE_REMOVED)
            && canonical_key(self.as_path()) != canonical_key(Path::new(&self.repo_root))
    }

    fn idle_seconds(&self) -> i64 {
        chrono::DateTime::parse_from_rfc3339(&self.last_used_at)
            .map(|used| {
                Utc::now()
                    .signed_duration_since(used.with_timezone(&Utc))
                    .num_seconds()
            })
            .unwrap_or(0)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewWorktree {
    pub kind: String,
    pub repo_root: String,
    pub path: String,
    pub branch: Option<String>,
    pub owner_session_id: Option<String>,
    pub owner_workspace_id: Option<String>,
    pub base_commit: Option<String>,
}

const COLUMNS: &str = "id,kind,repo_root,path,branch,owner_session_id,owner_workspace_id,\
     base_commit,state,disposition,retained_reason,assessed_at,size_bytes,size_measured_at,\
     created_at,last_used_at";

pub fn canonical_key(path: &Path) -> String {
    if let Ok(resolved) = std::fs::canonicalize(path) {
        return resolved.to_string_lossy().into_owned();
    }
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) => std::fs::canonicalize(parent)
            .map(|resolved| resolved.join(name).to_string_lossy().into_owned())
            .unwrap_or_else(|_| path.to_string_lossy().into_owned()),
        _ => path.to_string_lossy().into_owned(),
    }
}

fn map_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<WorktreeRecord> {
    Ok(WorktreeRecord {
        id: row.get(0)?,
        kind: row.get(1)?,
        repo_root: row.get(2)?,
        path: row.get(3)?,
        branch: row.get(4)?,
        owner_session_id: row.get(5)?,
        owner_workspace_id: row.get(6)?,
        base_commit: row.get(7)?,
        state: row.get(8)?,
        disposition: row.get(9)?,
        retained_reason: row.get(10)?,
        assessed_at: row.get(11)?,
        size_bytes: row.get(12)?,
        size_measured_at: row.get(13)?,
        created_at: row.get(14)?,
        last_used_at: row.get(15)?,
    })
}

pub fn register(db: &Connection, new: &NewWorktree) -> Result<String, BridgeError> {
    let now = Utc::now().to_rfc3339();
    let path = canonical_key(Path::new(&new.path));
    let repo_root = canonical_key(Path::new(&new.repo_root));
    let existing: Option<String> = db
        .query_row(
            "SELECT id FROM worktrees WHERE path=?1",
            params![path],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = existing {
        db.execute(
            "UPDATE worktrees SET kind=?2,repo_root=?3,branch=?4,
                 owner_session_id=COALESCE(?5,owner_session_id),
                 owner_workspace_id=COALESCE(?6,owner_workspace_id),
                 base_commit=COALESCE(?7,base_commit),
                 state=?8,retained_reason=NULL,last_used_at=?9
             WHERE id=?1",
            params![
                id,
                new.kind,
                repo_root,
                new.branch,
                new.owner_session_id,
                new.owner_workspace_id,
                new.base_commit,
                STATE_ACTIVE,
                now,
            ],
        )?;
        return Ok(id);
    }
    let id = uuid::Uuid::new_v4().to_string();
    db.execute(
        &format!(
            "INSERT INTO worktrees({COLUMNS}) \
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,NULL,NULL,NULL,NULL,NULL,?10,?11)"
        ),
        params![
            id,
            new.kind,
            repo_root,
            path,
            new.branch,
            new.owner_session_id,
            new.owner_workspace_id,
            new.base_commit,
            STATE_ACTIVE,
            now,
            now,
        ],
    )?;
    Ok(id)
}

pub fn register_external(
    db: &Connection,
    repo_root: &Path,
    path: &Path,
    branch: Option<&str>,
    owner_workspace_id: Option<&str>,
    reason: &str,
) -> Result<String, BridgeError> {
    let now = Utc::now().to_rfc3339();
    let path_key = canonical_key(path);
    let repo_key = canonical_key(repo_root);
    let existing: Option<String> = db
        .query_row(
            "SELECT id FROM worktrees WHERE path=?1",
            params![path_key],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = existing {
        db.execute(
            "UPDATE worktrees SET kind=?2,repo_root=?3,branch=COALESCE(?4,branch),
                 owner_workspace_id=COALESCE(?5,owner_workspace_id),
                 state=?6,retained_reason=?7,last_used_at=?8
             WHERE id=?1",
            params![
                id,
                KIND_EXTERNAL,
                repo_key,
                branch,
                owner_workspace_id,
                STATE_EXTERNAL,
                reason,
                now,
            ],
        )?;
        return Ok(id);
    }
    let id = uuid::Uuid::new_v4().to_string();
    db.execute(
        &format!(
            "INSERT INTO worktrees({COLUMNS}) \
             VALUES(?1,?2,?3,?4,?5,NULL,?6,NULL,?7,NULL,?8,NULL,NULL,NULL,?9,?10)"
        ),
        params![
            id,
            KIND_EXTERNAL,
            repo_key,
            path_key,
            branch,
            owner_workspace_id,
            STATE_EXTERNAL,
            reason,
            now,
            now,
        ],
    )?;
    Ok(id)
}

pub(crate) fn detach_external_workspace(
    db: &Connection,
    workspace_id: &str,
) -> Result<(), BridgeError> {
    let exists: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='worktrees')",
        [],
        |row| row.get(0),
    )?;
    if exists {
        db.execute(
            "UPDATE worktrees SET owner_workspace_id=NULL WHERE owner_workspace_id=?1 AND kind=?2",
            params![workspace_id, KIND_EXTERNAL],
        )?;
    }
    Ok(())
}

pub fn mark_removed(db: &Connection, path: &Path, reason: &str) -> Result<(), BridgeError> {
    db.execute(
        "UPDATE worktrees SET state=?2,retained_reason=?3 WHERE path=?1",
        params![canonical_key(path), STATE_REMOVED, reason],
    )?;
    Ok(())
}

fn record_assessment(
    db: &Connection,
    id: &str,
    disposition: &Disposition,
) -> Result<(), BridgeError> {
    db.execute(
        "UPDATE worktrees SET disposition=?2,retained_reason=?3,assessed_at=?4 WHERE id=?1",
        params![
            id,
            disposition.label(),
            disposition.reason(),
            Utc::now().to_rfc3339()
        ],
    )?;
    Ok(())
}

fn set_retained_reason(db: &Connection, id: &str, reason: &str) -> Result<(), BridgeError> {
    db.execute(
        "UPDATE worktrees SET retained_reason=?2 WHERE id=?1",
        params![id, reason],
    )?;
    Ok(())
}

fn record_size(db: &Connection, id: &str, bytes: u64) -> Result<(), BridgeError> {
    db.execute(
        "UPDATE worktrees SET size_bytes=?2,size_measured_at=?3 WHERE id=?1",
        params![id, bytes as i64, Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

pub fn refresh_last_used(db: &Connection) -> Result<(), BridgeError> {
    db.execute(
        "WITH latest AS (
             SELECT e.entity_id AS session_id, MAX(e.created_at) AS used
               FROM events e
              WHERE e.entity_id IN (SELECT owner_session_id FROM worktrees
                                     WHERE owner_session_id IS NOT NULL)
              GROUP BY e.entity_id
         )
         UPDATE worktrees
            SET last_used_at=(SELECT used FROM latest
                               WHERE latest.session_id=worktrees.owner_session_id)
          WHERE owner_session_id IS NOT NULL
            AND EXISTS(SELECT 1 FROM latest
                        WHERE latest.session_id=worktrees.owner_session_id
                          AND latest.used>worktrees.last_used_at)",
        [],
    )?;
    Ok(())
}

fn settle_idle_states(db: &Connection) -> Result<(), BridgeError> {
    db.execute(
        &format!(
            "UPDATE worktrees SET state=?1
              WHERE state=?2
                AND kind<>?3
                AND NOT EXISTS(
                    SELECT 1 FROM worker_runtime r LEFT JOIN sessions s ON s.id=r.session_id
                     WHERE r.worktree_path=worktrees.path
                       AND (COALESCE(s.status,'') IN ({LIVE_STATES})
                            OR COALESCE(r.lifecycle_state,'') IN ({LIVE_STATES})))
                AND NOT EXISTS(
                    SELECT 1 FROM sessions
                     WHERE cwd=worktrees.path AND status IN ({LIVE_STATES}))"
        ),
        params![STATE_IDLE, STATE_ACTIVE, KIND_EXTERNAL],
    )?;
    Ok(())
}

pub fn records(db: &Connection) -> Result<Vec<WorktreeRecord>, BridgeError> {
    let mut statement =
        db.prepare(&format!("SELECT {COLUMNS} FROM worktrees ORDER BY created_at DESC, path"))?;
    let rows = statement.query_map([], map_record)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(BridgeError::from)
}

fn candidates(db: &Connection) -> Result<Vec<WorktreeRecord>, BridgeError> {
    Ok(records(db)?
        .into_iter()
        .filter(WorktreeRecord::is_candidate)
        .collect())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PushedUnmergedPolicy {
    Retain,
    Delete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WorktreeRetention {
    pub max_total_bytes: u64,
    pub max_per_repo: usize,
    pub worker_idle_ttl: Duration,
    pub orchestrator_idle_ttl: Duration,
    pub github_idle_ttl: Duration,
    pub pushed_unmerged: PushedUnmergedPolicy,
}

impl Default for WorktreeRetention {
    fn default() -> Self {
        Self {
            max_total_bytes: 10 * 1024 * 1024 * 1024,
            max_per_repo: 12,
            worker_idle_ttl: Duration::from_secs(24 * 60 * 60),
            orchestrator_idle_ttl: Duration::from_secs(7 * 24 * 60 * 60),
            github_idle_ttl: Duration::from_secs(7 * 24 * 60 * 60),
            pushed_unmerged: PushedUnmergedPolicy::Retain,
        }
    }
}

impl WorktreeRetention {
    fn idle_ttl(&self, kind: &str) -> Duration {
        match kind {
            KIND_WORKER => self.worker_idle_ttl,
            KIND_GITHUB => self.github_idle_ttl,
            KIND_REVIEW => REVIEW_IDLE_TTL,
            _ => self.orchestrator_idle_ttl,
        }
    }

    fn is_past_ttl(&self, record: &WorktreeRecord) -> bool {
        record.idle_seconds() >= self.idle_ttl(&record.kind).as_secs() as i64
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Disposition {
    Reclaimable,
    PushedUnmerged,
    AtRisk(String),
    Retained(String),
    Unverifiable(String),
}

impl Disposition {
    pub fn reason(&self) -> Option<&str> {
        match self {
            Disposition::AtRisk(reason)
            | Disposition::Retained(reason)
            | Disposition::Unverifiable(reason) => Some(reason),
            _ => None,
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            Disposition::Reclaimable => "reclaimable",
            Disposition::PushedUnmerged => "pushed_unmerged",
            Disposition::AtRisk(_) => "at_risk",
            Disposition::Retained(_) => "retained",
            Disposition::Unverifiable(_) => "unverifiable",
        }
    }
}

const LIVE_STATES: &str = "'starting','working','resuming','checkpointing','waiting','warm','restored'";

fn live_users(db: &Connection, path: &str) -> Result<Vec<String>, BridgeError> {
    let mut statement = db.prepare(&format!(
        "SELECT session_id FROM (
             SELECT r.session_id AS session_id FROM worker_runtime r
               LEFT JOIN sessions s ON s.id=r.session_id
              WHERE r.worktree_path=?1
                AND (COALESCE(s.status,'') IN ({LIVE_STATES})
                     OR COALESCE(r.lifecycle_state,'') IN ({LIVE_STATES})
                     OR s.adapter_pid IS NOT NULL)
             UNION
             SELECT id AS session_id FROM sessions
              WHERE cwd=?1 AND (status IN ({LIVE_STATES}) OR adapter_pid IS NOT NULL)
         ) ORDER BY session_id"
    ))?;
    let rows = statement.query_map(params![path], |row| row.get::<_, String>(0))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(BridgeError::from)
}

fn unadopted_binding(db: &Connection, path: &str) -> Result<bool, BridgeError> {
    Ok(db
        .query_row(
            "SELECT 1 FROM worker_worktree_adoptions
              WHERE worktree_path=?1 AND state='pending_adoption' LIMIT 1",
            params![path],
            |_| Ok(true),
        )
        .optional()?
        .unwrap_or(false))
}

#[derive(Debug, Clone)]
struct ClassificationFacts {
    live_users: Vec<String>,
    unadopted: bool,
    adopted_external: bool,
}

fn is_adopted_external(db: &Connection, record: &WorktreeRecord) -> Result<bool, BridgeError> {
    if record.kind == KIND_EXTERNAL || record.state == STATE_EXTERNAL {
        return Ok(true);
    }
    if crate::import_worktrees::is_external_path(db, record.as_path())? {
        return Ok(true);
    }
    if let Some(workspace_id) = record.owner_workspace_id.as_deref() {
        if crate::import_worktrees::is_external(db, workspace_id)? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn classification_facts(
    db: &Connection,
    record: &WorktreeRecord,
) -> Result<ClassificationFacts, BridgeError> {
    let mut users = live_users(db, &record.path)?;
    if record.kind == KIND_REVIEW {
        if let Some(job) = crate::reviews::store::live_job_for_worktree(db, &record.path)? {
            users.push(format!("review {job}"));
        }
    }
    Ok(ClassificationFacts {
        live_users: users,
        unadopted: unadopted_binding(db, &record.path)?,
        adopted_external: is_adopted_external(db, record)?,
    })
}

fn classify_with(record: &WorktreeRecord, facts: &ClassificationFacts) -> Disposition {
    let disposition = classify_contents(record, facts);
    if facts.unadopted && matches!(disposition, Disposition::AtRisk(_) | Disposition::Unverifiable(_)) {
        return Disposition::Retained(
            "a worker's output here has not been adopted or discarded yet".into(),
        );
    }
    disposition
}

fn classify_contents(record: &WorktreeRecord, facts: &ClassificationFacts) -> Disposition {
    if record.kind == KIND_EXTERNAL || record.state == STATE_EXTERNAL || facts.adopted_external {
        return Disposition::Retained(
            "this checkout is owned externally and is never reclaimed by Bridge".into(),
        );
    }
    let path = record.as_path();
    if !path.is_dir() {
        return Disposition::Reclaimable;
    }
    if !facts.live_users.is_empty() {
        return Disposition::Retained(format!(
            "{} is still running in it",
            facts.live_users.join(", ")
        ));
    }

    let divergence = git::base_branch_divergence(path, false);
    let Some(head) = divergence.head.clone().or_else(|| git::head_commit(path)) else {
        return Disposition::Unverifiable(
            "git cannot read this checkout, so its contents cannot be verified".into(),
        );
    };
    if divergence.dirty {
        return Disposition::AtRisk("uncommitted changes".into());
    }

    let ahead = match record.base_commit.as_deref() {
        Some(base) => match git::commits_ahead_of(path, base) {
            Ok(count) => count,
            Err(_) => {
                return Disposition::AtRisk(
                    "the commit this checkout was cut from is no longer readable".into(),
                )
            }
        },
        None => {
            if divergence.base_ref.is_none() {
                return Disposition::AtRisk(
                    "no base commit or branch is available to compare against".into(),
                );
            }
            divergence.ahead
        }
    };

    if facts.unadopted && ahead > 0 {
        return Disposition::Retained(
            "a worker's output here has not been adopted or discarded yet".into(),
        );
    }
    if ahead == 0 {
        return Disposition::Reclaimable;
    }
    match git::remote_refs_contain(path, &head) {
        Ok(true) => Disposition::PushedUnmerged,
        Ok(false) => Disposition::AtRisk(format!(
            "{ahead} commit(s) exist only in this checkout"
        )),
        Err(_) => Disposition::AtRisk(format!(
            "{ahead} commit(s) here could not be found on any remote"
        )),
    }
}

pub fn classify(db: &crate::runtime::DbLock, record: &WorktreeRecord) -> Result<Disposition, BridgeError> {
    let facts = {
        let db = db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        classification_facts(&db, record)?
    };
    Ok(classify_with(record, &facts))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInventoryEntry {
    pub id: String,
    pub kind: String,
    pub repo_root: String,
    pub path: String,
    pub branch: Option<String>,
    pub owner_session_id: Option<String>,
    pub owner_workspace_id: Option<String>,
    pub state: String,
    pub disposition: Option<String>,
    pub retained_reason: Option<String>,
    pub assessed_at: Option<String>,
    pub size_bytes: Option<i64>,
    pub size_measured_at: Option<String>,
    pub created_at: String,
    pub last_used_at: String,
    pub idle_seconds: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRepositoryUsage {
    pub repo_root: String,
    pub count: i64,
    pub size_bytes: i64,
    pub reclaimable_bytes: i64,
    pub over_budget: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeUsage {
    pub total_count: i64,
    pub total_bytes: i64,
    pub reclaimable_count: i64,
    pub reclaimable_bytes: i64,
    pub retained_count: i64,
    pub max_total_bytes: i64,
    pub max_per_repo: i64,
    pub worker_idle_ttl_seconds: i64,
    pub orchestrator_idle_ttl_seconds: i64,
    pub github_idle_ttl_seconds: i64,
    pub repositories: Vec<WorktreeRepositoryUsage>,
}

fn entry(record: WorktreeRecord) -> WorktreeInventoryEntry {
    let idle_seconds = record.idle_seconds();
    WorktreeInventoryEntry {
        id: record.id,
        kind: record.kind,
        repo_root: record.repo_root,
        path: record.path,
        branch: record.branch,
        owner_session_id: record.owner_session_id,
        owner_workspace_id: record.owner_workspace_id,
        state: record.state,
        disposition: record.disposition,
        retained_reason: record.retained_reason,
        assessed_at: record.assessed_at,
        size_bytes: record.size_bytes,
        size_measured_at: record.size_measured_at,
        created_at: record.created_at,
        last_used_at: record.last_used_at,
        idle_seconds,
    }
}

pub fn inventory(db: &Connection) -> Result<Vec<WorktreeInventoryEntry>, BridgeError> {
    Ok(records(db)?
        .into_iter()
        .filter(|record| record.state != STATE_REMOVED)
        .map(entry)
        .collect())
}

pub fn usage(
    db: &Connection,
    retention: &WorktreeRetention,
) -> Result<WorktreeUsage, BridgeError> {
    let rows = records(db)?
        .into_iter()
        .filter(|record| record.state != STATE_REMOVED)
        .collect::<Vec<_>>();
    let reclaimable = |record: &WorktreeRecord| {
        matches!(record.disposition.as_deref(), Some("reclaimable"))
            || (retention.pushed_unmerged == PushedUnmergedPolicy::Delete
                && matches!(record.disposition.as_deref(), Some("pushed_unmerged")))
    };
    let mut repositories: HashMap<String, WorktreeRepositoryUsage> = HashMap::new();
    let mut managed: HashMap<String, (u64, usize)> = HashMap::new();
    let mut total = WorktreeUsage {
        total_count: 0,
        total_bytes: 0,
        reclaimable_count: 0,
        reclaimable_bytes: 0,
        retained_count: 0,
        max_total_bytes: retention.max_total_bytes as i64,
        max_per_repo: retention.max_per_repo as i64,
        worker_idle_ttl_seconds: retention.worker_idle_ttl.as_secs() as i64,
        orchestrator_idle_ttl_seconds: retention.orchestrator_idle_ttl.as_secs() as i64,
        github_idle_ttl_seconds: retention.github_idle_ttl.as_secs() as i64,
        repositories: Vec::new(),
    };
    for record in rows {
        let bytes = record.size_bytes.unwrap_or(0).max(0);
        let counts_against_cap = record.state != STATE_EXTERNAL;
        total.total_count += 1;
        total.total_bytes += bytes;
        if counts_against_cap && reclaimable(&record) {
            total.reclaimable_count += 1;
            total.reclaimable_bytes += bytes;
        } else if counts_against_cap {
            total.retained_count += 1;
        }
        let rollup = repositories
            .entry(record.repo_root.clone())
            .or_insert_with(|| WorktreeRepositoryUsage {
                repo_root: record.repo_root.clone(),
                count: 0,
                size_bytes: 0,
                reclaimable_bytes: 0,
                over_budget: false,
            });
        rollup.size_bytes += bytes;
        if counts_against_cap && reclaimable(&record) {
            rollup.reclaimable_bytes += bytes;
        }
        rollup.count += 1;
        if counts_against_cap {
            let budget = managed.entry(record.repo_root.clone()).or_default();
            budget.0 += bytes as u64;
            budget.1 += 1;
        }
    }
    let mut repositories = repositories.into_values().collect::<Vec<_>>();
    for rollup in &mut repositories {
        let (bytes, count) = managed.get(&rollup.repo_root).copied().unwrap_or_default();
        rollup.over_budget = bytes >= retention.max_total_bytes
            || count >= retention.max_per_repo;
    }
    repositories.sort_by(|left, right| {
        right
            .size_bytes
            .cmp(&left.size_bytes)
            .then_with(|| left.repo_root.cmp(&right.repo_root))
    });
    total.repositories = repositories;
    Ok(total)
}

pub fn record_containing(db: &Connection, path: &Path) -> Option<WorktreeRecord> {
    let keys = [nearest_key(path), canonical_key(path)];
    records(db)
        .ok()?
        .into_iter()
        .filter(|row| {
            let root = row.path.trim_end_matches(std::path::MAIN_SEPARATOR);
            keys.iter().any(|key| {
                key == root
                    || key
                        .strip_prefix(root)
                        .is_some_and(|rest| rest.starts_with(std::path::MAIN_SEPARATOR))
            })
        })
        .max_by_key(|row| row.path.len())
}

fn nearest_key(path: &Path) -> String {
    let mut existing = path;
    let mut missing = Vec::new();
    loop {
        if let Ok(resolved) = std::fs::canonicalize(existing) {
            let mut key = resolved;
            for part in missing.iter().rev() {
                key.push(part);
            }
            return key.to_string_lossy().into_owned();
        }
        match (existing.parent(), existing.file_name()) {
            (Some(parent), Some(name)) => {
                missing.push(name.to_owned());
                existing = parent;
            }
            _ => return path.to_string_lossy().into_owned(),
        }
    }
}

pub fn restore_if_reclaimed(db: &crate::runtime::DbLock, path: &Path) -> bool {
    if path.is_dir() {
        return false;
    }
    let key = canonical_key(path);
    let Some(record) = ({
        let db = db.lock().unwrap();
        records(&db)
            .ok()
            .and_then(|rows| rows.into_iter().find(|row| row.path == key))
    }) else {
        return false;
    };
    if record.state == STATE_EXTERNAL || record.kind == KIND_EXTERNAL {
        return false;
    }
    let (Some(branch), repo) = (record.branch.as_deref(), PathBuf::from(&record.repo_root)) else {
        return false;
    };
    if branch.is_empty() || !repo.is_dir() {
        return false;
    }
    if git::create_worktree_on_branch(&repo, path, branch, "origin").is_err() {
        return false;
    }
    let db = db.lock().unwrap();
    let _ = register(
        &db,
        &NewWorktree {
            kind: record.kind.clone(),
            repo_root: record.repo_root.clone(),
            path: record.path.clone(),
            branch: Some(branch.to_owned()),
            owner_session_id: record.owner_session_id.clone(),
            owner_workspace_id: record.owner_workspace_id.clone(),
            base_commit: None,
        },
    );
    let _ = store::event(
        &db,
        "worktree",
        "worktree.restored",
        &record.path,
        &format!("Restored reclaimed {} worktree on branch {branch}", record.kind),
    );
    true
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ReconcileOutcome {
    pub pruned_registrations: usize,
    pub marked_removed: usize,
    pub adopted_orphans: usize,
    pub unverifiable: usize,
    pub external: usize,
}

impl ReconcileOutcome {
    pub fn is_quiet(&self) -> bool {
        self.pruned_registrations == 0
            && self.marked_removed == 0
            && self.adopted_orphans == 0
            && self.unverifiable == 0
    }
}

pub fn reconcile(
    db: &crate::runtime::DbLock,
    namespace_root: &Path,
) -> Result<ReconcileOutcome, BridgeError> {
    let mut outcome = ReconcileOutcome::default();
    let known = records(&db.lock().unwrap())?
        .into_iter()
        .filter(|record| record.state != STATE_REMOVED)
        .collect::<Vec<_>>();

    let mut repos: Vec<PathBuf> = {
        let db = db.lock().unwrap();
        let mut statement = db.prepare(
            "SELECT path FROM projects WHERE COALESCE(path,'')<>''
             UNION
             SELECT path FROM workspaces WHERE COALESCE(path,'')<>''",
        )?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        rows.filter_map(Result::ok).map(PathBuf::from).collect()
    };

    for record in &known {
        let repo = PathBuf::from(&record.repo_root);
        if !repos.contains(&repo) {
            repos.push(repo);
        }
        if !matches!(record.as_path().try_exists(), Ok(false)) {
            continue;
        }
        db.lock()
            .unwrap()
            .execute(
                "UPDATE worktrees SET state=?2,retained_reason=?3 WHERE id=?1",
                params![record.id, STATE_REMOVED, "the directory is gone"],
            )
            .map(|_| ())?;
        outcome.marked_removed += 1;
    }

    let mut recorded: HashMap<String, ()> = known
        .iter()
        .map(|record| (canonical_key(record.as_path()), ()))
        .collect();
    for (directory, kind) in KIND_DIRECTORIES {
        let root = namespace_root.join(directory);
        for path in directories_at_depth(&root, kind_depth(kind)) {
            let path_text = canonical_key(&path);
            if recorded.contains_key(&path_text) {
                continue;
            }
            let readable = git::main_worktree_root(&path);
            let repo_root = readable
                .clone()
                .or_else(|| git::linked_worktree_repo_root(&path));
            let readable = readable.is_some();
            let adopted_repo_root = repo_root
                .as_ref()
                .map(|root| root.to_string_lossy().to_string());
            let new = NewWorktree {
                kind: (*kind).to_owned(),
                repo_root: repo_root
                    .map(|root| root.to_string_lossy().to_string())
                    .unwrap_or_default(),
                path: path_text.clone(),
                branch: git::current_branch(&path),
                owner_session_id: None,
                owner_workspace_id: None,
                base_commit: None,
            };
            let (state, reason) = if readable {
                (STATE_ORPHANED, "found on disk with no Bridge record")
            } else {
                (
                    STATE_UNVERIFIABLE,
                    "found on disk, but git cannot read it; nothing about it can be verified",
                )
            };
            {
                let db = db.lock().unwrap();
                let id = register(&db, &new)?;
                db.execute(
                    "UPDATE worktrees SET state=?2,retained_reason=?3 WHERE id=?1",
                    params![id, state, reason],
                )?;
            }
            if let Some(root) = adopted_repo_root.filter(|_| readable) {
                let root = PathBuf::from(root);
                if root.is_dir() && !repos.contains(&root) {
                    repos.push(root);
                }
            }
            recorded.insert(path_text, ());
            outcome.adopted_orphans += 1;
            if !readable {
                outcome.unverifiable += 1;
            }
        }
    }

    for repo in repos {
        if !repo.is_dir() {
            continue;
        }
        let entries = match git::list_worktrees(&repo) {
            Ok(entries) => entries,
            Err(error) => {
                store::event(&db.lock().unwrap(), "storage", "worktree.observation_failed", &repo.to_string_lossy(), &error.to_string())?;
                continue;
            }
        };
        let mut prunable = 0usize;
        let canonical_repo = canonical_key(&repo);
        let canonical_namespace = canonical_key(namespace_root);
        for entry in entries {
            if entry.bare || canonical_key(&entry.path) == canonical_repo {
                continue;
            }
            if entry.prunable || !entry.path.is_dir() {
                prunable += 1;
                continue;
            }
            let path_text = canonical_key(&entry.path);
            if recorded.contains_key(&path_text) {
                continue;
            }
            if path_text.starts_with(&canonical_namespace) {
                continue;
            }
            let db = db.lock().unwrap();
            let _ = register_external(
                &db,
                &repo,
                Path::new(&path_text),
                entry.branch.as_deref(),
                None,
                "outside Bridge's worktree namespace; reported but never reclaimed",
            )?;
            drop(db);
            recorded.insert(path_text, ());
            outcome.external += 1;
        }
        if prunable > 0 && git::prune_worktrees(&repo).is_ok() {
            outcome.pruned_registrations += prunable;
        }
    }

    Ok(outcome)
}

fn directories_at_depth(root: &Path, depth: usize) -> Vec<PathBuf> {
    let mut level = vec![root.to_path_buf()];
    for _ in 0..depth {
        let mut next = Vec::new();
        for directory in level {
            let Ok(entries) = std::fs::read_dir(&directory) else {
                continue;
            };
            for entry in entries.flatten() {
                let Ok(metadata) = entry.path().symlink_metadata() else {
                    continue;
                };
                if metadata.is_dir() {
                    next.push(entry.path());
                }
            }
        }
        level = next;
    }
    level
}

fn inside_namespace(path: &Path, namespace_root: &Path) -> bool {
    Path::new(&canonical_key(path)).starts_with(canonical_key(namespace_root))
}

const SIZE_WALK_ENTRY_LIMIT: usize = 400_000;

pub fn directory_size(path: &Path) -> (u64, bool) {
    let path = path.to_path_buf();
    let timeout = Duration::from_secs(5);
    let deadline = std::time::Instant::now() + timeout;
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || { let _ = sender.send(directory_size_until(&path, deadline)); });
    receiver.recv_timeout(timeout).unwrap_or((0, false))
}

fn directory_size_until(path: &Path, deadline: std::time::Instant) -> (u64, bool) {
    let mut total = 0u64;
    let mut complete = true;
    let mut visited = 0usize;
    let mut stack = vec![path.to_path_buf()];
    while let Some(directory) = stack.pop() {
        if std::time::Instant::now() >= deadline { return (total, false); }
        let Ok(entries) = std::fs::read_dir(&directory) else {
            complete = false;
            continue;
        };
        for entry in entries {
            if std::time::Instant::now() >= deadline { return (total, false); }
            let Ok(entry) = entry else { complete = false; continue; };
            visited += 1;
            if visited > SIZE_WALK_ENTRY_LIMIT {
                return (total, false);
            }
            let Ok(metadata) = entry.metadata() else {
                complete = false;
                continue;
            };
            if metadata.is_dir() {
                stack.push(entry.path());
            } else if metadata.is_file() {
                total += metadata.len();
            }
        }
    }
    (total, complete)
}

pub fn repo_usage(db: &Connection, repo_root: &str) -> Result<(u64, usize), BridgeError> {
    let mut statement = db.prepare(&format!(
        "SELECT {COLUMNS} FROM worktrees WHERE repo_root=?1 AND state NOT IN (?2,?3)"
    ))?;
    let rows = statement.query_map(
        params![
            canonical_key(Path::new(repo_root)),
            STATE_REMOVED,
            STATE_EXTERNAL
        ],
        map_record,
    )?;
    let mut bytes = 0u64;
    let mut count = 0usize;
    for record in rows {
        let record = record?;
        bytes += record.size_bytes.unwrap_or(0).max(0) as u64;
        count += 1;
    }
    Ok((bytes, count))
}

pub fn over_capacity(
    db: &Connection,
    repo_root: &str,
    retention: &WorktreeRetention,
) -> Result<Option<String>, BridgeError> {
    let (bytes, count) = repo_usage(db, repo_root)?;
    if count >= retention.max_per_repo {
        return Ok(Some(format!(
            "this repository already has {count} Bridge worktrees (limit {}); reclaim one first",
            retention.max_per_repo
        )));
    }
    if bytes >= retention.max_total_bytes {
        return Ok(Some(format!(
            "Bridge worktrees for this repository use {} (limit {}); reclaim one first",
            human_bytes(bytes),
            human_bytes(retention.max_total_bytes)
        )));
    }
    Ok(None)
}

pub fn has_capacity(
    db: &Connection,
    repo_root: &str,
    retention: &WorktreeRetention,
) -> Result<bool, BridgeError> {
    Ok(over_capacity(db, repo_root, retention)?.is_none())
}

pub fn human_bytes(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KiB", "MiB", "GiB", "TiB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} B")
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepOutcome {
    pub removed: usize,
    pub removed_bytes: u64,
    pub retained: usize,
    pub retained_bytes: u64,
    pub over_budget_bytes: u64,
    pub skipped: usize,
    pub measurements_truncated: usize,
}

impl SweepOutcome {
    pub fn is_quiet(&self) -> bool {
        self.removed == 0
            && self.skipped == 0
            && self.over_budget_bytes == 0
            && self.measurements_truncated == 0
    }
}

struct Assessed {
    record: WorktreeRecord,
    disposition: Disposition,
    bytes: u64,
    measured: bool,
}

fn is_removable(disposition: &Disposition, retention: &WorktreeRetention, force: bool) -> bool {
    match disposition {
        Disposition::Reclaimable => true,
        Disposition::PushedUnmerged => {
            retention.pushed_unmerged == PushedUnmergedPolicy::Delete
        }
        Disposition::AtRisk(_) | Disposition::Unverifiable(_) => force,
        Disposition::Retained(_) => false,
    }
}

pub fn sweep(
    db: &crate::runtime::DbLock,
    namespace_root: &Path,
    retention: &WorktreeRetention,
) -> Result<SweepOutcome, BridgeError> {
    let mut outcome = SweepOutcome::default();

    let assessable = {
        let db = db.lock().unwrap();
        refresh_last_used(&db)?;
        settle_idle_states(&db)?;
        let mut facts = Vec::new();
        for record in candidates(&db)? {
            if !inside_namespace(record.as_path(), namespace_root) || is_adopted_external(&db, &record)? {
                continue;
            }
            let record_facts = classification_facts(&db, &record)?;
            facts.push((record, record_facts));
        }
        facts
    };

    let mut assessed: Vec<Assessed> = Vec::new();
    for (record, facts) in assessable {
        let disposition = classify_with(&record, &facts);
        let measured = record.as_path().is_dir();
        let (bytes, complete) = if measured {
            directory_size(record.as_path())
        } else {
            (0, true)
        };
        if !complete {
            outcome.measurements_truncated += 1;
        }
        assessed.push(Assessed {
            record,
            disposition,
            bytes,
            measured,
        });
    }

    {
        let db = db.lock().unwrap();
        for item in &assessed {
            if item.measured {
                record_size(&db, &item.record.id, item.bytes)?;
            }
            record_assessment(&db, &item.record.id, &item.disposition)?;
        }
    }

    let mut by_repo: HashMap<String, Vec<Assessed>> = HashMap::new();
    for item in assessed {
        by_repo
            .entry(item.record.repo_root.clone())
            .or_default()
            .push(item);
    }

    for (_repo, mut items) in by_repo {
        items.sort_by_key(|item| std::cmp::Reverse(item.record.idle_seconds()));

        let removable = |item: &Assessed| is_removable(&item.disposition, retention, false);

        let mut live_bytes: u64 = items.iter().map(|item| item.bytes).sum();
        let mut live_count = items.len();
        let mut planned: Vec<usize> = Vec::new();
        for (index, item) in items.iter().enumerate() {
            if removable(item) && retention.is_past_ttl(&item.record) {
                planned.push(index);
                live_bytes = live_bytes.saturating_sub(item.bytes);
                live_count -= 1;
            }
        }
        for (index, item) in items.iter().enumerate() {
            if live_bytes < retention.max_total_bytes && live_count < retention.max_per_repo {
                break;
            }
            if planned.contains(&index) || !removable(item) {
                continue;
            }
            planned.push(index);
            live_bytes = live_bytes.saturating_sub(item.bytes);
            live_count -= 1;
        }

        let mut removed: Vec<usize> = Vec::new();
        for index in &planned {
            let item = &items[*index];
            match remove_recorded_worktree(db, namespace_root, &item.record, item.bytes, retention, false) {
                Ok(true) => {
                    outcome.removed += 1;
                    outcome.removed_bytes += item.bytes;
                    removed.push(*index);
                }
                Ok(false) | Err(_) => outcome.skipped += 1,
            }
        }

        let mut surviving_bytes = 0u64;
        for (index, item) in items.iter().enumerate() {
            if removed.contains(&index) {
                continue;
            }
            outcome.retained += 1;
            outcome.retained_bytes += item.bytes;
            surviving_bytes += item.bytes;
        }
        outcome.over_budget_bytes += surviving_bytes.saturating_sub(retention.max_total_bytes);
    }

    Ok(outcome)
}

fn remove_recorded_worktree(
    db: &crate::runtime::DbLock,
    namespace_root: &Path,
    record: &WorktreeRecord,
    bytes: u64,
    retention: &WorktreeRetention,
    force: bool,
) -> Result<bool, BridgeError> {
    let path = record.as_path();
    if !path.is_dir() {
        let db = db.lock().unwrap();
        mark_removed(&db, path, "the directory was already gone")?;
        return Ok(true);
    }
    if !inside_namespace(path, namespace_root) {
        let db = db.lock().unwrap();
        let reason = "outside Bridge's worktree namespace".to_owned();
        set_retained_reason(&db, &record.id, &reason)?;
        let _ = store::event(&db, "worktree", "worktree.retained", &record.path, &reason);
        return Ok(false);
    }

    let (fresh, facts) = {
        let db = db.lock().unwrap();
        let fresh = records(&db)?
            .into_iter()
            .find(|row| row.id == record.id)
            .unwrap_or_else(|| record.clone());
        let facts = classification_facts(&db, &fresh)?;
        (fresh, facts)
    };
    let disposition = classify_with(&fresh, &facts);
    if !is_removable(&disposition, retention, force) {
        let reason = disposition
            .reason()
            .map(str::to_owned)
            .unwrap_or_else(|| format!("no longer {}", disposition.label()));
        let db = db.lock().unwrap();
        record_assessment(&db, &record.id, &disposition)?;
        let _ = store::event(&db, "worktree", "worktree.retained", &record.path, &reason);
        return Ok(false);
    }

    let repo = PathBuf::from(&record.repo_root);
    let head = git::head_commit(path).unwrap_or_else(|| "unknown".to_owned());
    let removal = if force {
        remove_selected_checkout(namespace_root, &fresh)
    } else {
        git::safe_remove_worker_worktree(&repo, path, false)
    };
    if let Err(error) = removal {
        let db = db.lock().unwrap();
        set_retained_reason(&db, &record.id, &error.to_string())?;
        let _ = store::event(
            &db,
            "worktree",
            "worktree.retained",
            &record.path,
            &error.to_string(),
        );
        return Ok(false);
    }
    if path.is_dir() {
        return Ok(false);
    }
    let settled_bindings = {
        let db = db.lock().unwrap();
        let settled = settle_empty_binding(&db, &record.path)?;
        mark_removed(&db, path, disposition.label())?;
        let _ = store::event(
            &db,
            "worktree",
            "worktree.reclaimed",
            &record.path,
            &format!(
                "Reclaimed {} worktree {} (branch {}, head {}, {}) — freed {}",
                record.kind,
                record.path,
                record.branch.as_deref().unwrap_or("detached"),
                head,
                disposition.label(),
                human_bytes(bytes),
            ),
        );
        settled
    };
    for row in settled_bindings {
        let outcome = crate::worker_adoption::delete_worker_branch(&row);
        if !matches!(outcome, crate::worker_adoption::BranchReleaseOutcome::Skipped) {
            let db = db
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            crate::worker_adoption::record_branch_release(&db, &row.session_id, &outcome);
        }
    }
    Ok(true)
}

fn remove_selected_checkout(namespace_root: &Path, record: &WorktreeRecord) -> Result<(), BridgeError> {
    let path = record.as_path();
    let repo = Path::new(&record.repo_root);
    let refuse = || BridgeError::Invalid(
        "cannot delete this unregistered directory: it is not a verified Bridge checkout location".into(),
    );
    if !record.is_candidate() || !inside_namespace(path, namespace_root) {
        return Err(refuse());
    }
    let registered = git::list_worktrees(repo)?;
    if registered.iter().any(|entry| canonical_key(&entry.path) == canonical_key(path)) {
        return git::force_remove_worker_worktree(repo, path, false);
    }

    let namespace = PathBuf::from(canonical_key(namespace_root));
    let relative = path.strip_prefix(&namespace).map_err(|_| refuse())?;
    let components = relative.components().collect::<Vec<_>>();
    let Some((directory, _)) = KIND_DIRECTORIES.iter().find(|(_, kind)| *kind == record.kind) else {
        return Err(refuse());
    };
    if components.len() != kind_depth(&record.kind) + 1
        || components.first().map(|part| part.as_os_str()) != Some(std::ffi::OsStr::new(directory)) {
        return Err(refuse());
    }
    let mut current = namespace;
    for component in components {
        if !matches!(component, std::path::Component::Normal(_)) {
            return Err(refuse());
        }
        current.push(component);
        if !std::fs::symlink_metadata(&current)?.file_type().is_dir() {
            return Err(refuse());
        }
    }
    match std::fs::symlink_metadata(path.join(".git")) {
        Ok(metadata) if !metadata.file_type().is_file() => return Err(refuse()),
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
        _ => {}
    }
    if git::list_worktrees(path).is_ok() {
        return Err(refuse());
    }
    std::fs::remove_dir_all(path)?;
    Ok(())
}

fn settle_empty_binding(
    db: &Connection,
    canonical_path: &str,
) -> Result<Vec<crate::worker_adoption::WorkerRepositoryBinding>, BridgeError> {
    let pending = {
        let mut statement = db.prepare(
            "SELECT session_id,worktree_path FROM worker_worktree_adoptions
              WHERE state='pending_adoption'",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let mut settled = Vec::new();
    for (session_id, recorded) in pending {
        if canonical_key(Path::new(&recorded)) != canonical_path {
            continue;
        }
        crate::worker_adoption::settle(
            db,
            &session_id,
            crate::worker_adoption::STATE_EMPTY,
            "the worktree held nothing to adopt and was reclaimed",
        )?;
        if let Ok(Some(row)) = crate::worker_adoption::binding(db, &session_id) {
            settled.push(row);
        }
    }
    Ok(settled)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeReclaimResult {
    pub reclaimed: bool,
    pub bytes_freed: i64,
    pub disposition: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveChatResult {
    pub archived: bool,
    pub bytes_freed: i64,
    pub worktree_detail: Option<String>,
}

pub fn reclaim(
    db: &crate::runtime::DbLock,
    namespace_root: &Path,
    worktree_id: &str,
    retention: &WorktreeRetention,
    force: bool,
) -> Result<WorktreeReclaimResult, BridgeError> {
    let (record, external) = {
        let db = db.lock().unwrap();
        let record = records(&db)?
            .into_iter()
            .find(|row| row.id == worktree_id)
            .ok_or_else(|| BridgeError::Invalid(format!("no worktree {worktree_id} is recorded")))?;
        let external = is_adopted_external(&db, &record)?;
        (record, external)
    };
    if external || !record.is_candidate() {
        return Ok(WorktreeReclaimResult {
            reclaimed: false,
            bytes_freed: 0,
            disposition: STATE_EXTERNAL.to_owned(),
            detail: Some(
                "this checkout is not one Bridge created, so Bridge will not remove it".into(),
            ),
        });
    }
    if !inside_namespace(record.as_path(), namespace_root) {
        return Ok(WorktreeReclaimResult {
            reclaimed: false,
            bytes_freed: 0,
            disposition: STATE_EXTERNAL.to_owned(),
            detail: Some("this checkout sits outside Bridge's worktree namespace".into()),
        });
    }

    let explicit = WorktreeRetention {
        pushed_unmerged: PushedUnmergedPolicy::Delete,
        ..*retention
    };
    let facts = { classification_facts(&db.lock().unwrap(), &record)? };
    let disposition = classify_with(&record, &facts);
    if !is_removable(&disposition, &explicit, force) {
        let detail = disposition
            .reason()
            .map(str::to_owned)
            .unwrap_or_else(|| format!("this checkout is {}", disposition.label()));
        {
            let db = db.lock().unwrap();
            record_assessment(&db, &record.id, &disposition)?;
        }
        return Ok(WorktreeReclaimResult {
            reclaimed: false,
            bytes_freed: 0,
            disposition: disposition.label().to_owned(),
            detail: Some(detail),
        });
    }

    let bytes = if record.as_path().is_dir() {
        directory_size(record.as_path()).0
    } else {
        0
    };
    let reclaimed = remove_recorded_worktree(db, namespace_root, &record, bytes, &explicit, force)?;
    let detail = if reclaimed {
        None
    } else {
        let db = db.lock().unwrap();
        records(&db)?
            .into_iter()
            .find(|row| row.id == worktree_id)
            .and_then(|row| row.retained_reason)
    };
    Ok(WorktreeReclaimResult {
        reclaimed,
        bytes_freed: if reclaimed { bytes as i64 } else { 0 },
        disposition: disposition.label().to_owned(),
        detail,
    })
}

pub fn owned_by_session(db: &Connection, session_id: &str) -> Result<Option<WorktreeRecord>, BridgeError> {
    for row in records(db)? {
        if row.owner_session_id.as_deref() == Some(session_id)
            && row.is_candidate()
            && !is_adopted_external(db, &row)?
        {
            return Ok(Some(row));
        }
    }
    Ok(None)
}

pub fn run_requested_pass(
    db: &crate::runtime::DbLock,
    namespace_root: &Path,
    retention: &WorktreeRetention,
) -> Result<SweepOutcome, BridgeError> {
    reconcile(db, namespace_root)?;
    sweep(db, namespace_root, retention)
}

pub fn run_maintenance_pass(
    db: &crate::runtime::DbLock,
    namespace_root: &Path,
    retention: &WorktreeRetention,
) {
    match reconcile(db, namespace_root) {
        Ok(outcome) if outcome.is_quiet() => {}
        Ok(outcome) => diagnostics::record(&format!(
            "bridge: worktree reconcile pruned_registrations={} marked_removed={} \
             adopted_orphans={} unverifiable={} external={}",
            outcome.pruned_registrations,
            outcome.marked_removed,
            outcome.adopted_orphans,
            outcome.unverifiable,
            outcome.external,
        )),
        Err(error) => diagnostics::record(&format!("bridge: worktree reconcile failed: {error}")),
    }
    match sweep(db, namespace_root, retention) {
        Ok(outcome) if outcome.is_quiet() => {}
        Ok(outcome) => diagnostics::record(&format!(
            "bridge: worktree sweep removed={} removed_bytes={} retained={} \
             retained_bytes={} over_budget_bytes={} skipped={} measurements_truncated={}",
            outcome.removed,
            outcome.removed_bytes,
            outcome.retained,
            outcome.retained_bytes,
            outcome.over_budget_bytes,
            outcome.skipped,
            outcome.measurements_truncated,
        )),
        Err(error) => diagnostics::record(&format!("bridge: worktree sweep failed: {error}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    use std::process::Command;

    #[test]
    fn an_expired_measurement_is_reported_as_incomplete() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("file"), "content").unwrap();
        assert_eq!(directory_size_until(root.path(), std::time::Instant::now()), (0, false));
        assert_eq!(directory_size(root.path()), (7, true));
        assert!(!directory_size(&root.path().join("missing")).1);
    }

    #[test]
    fn the_checkout_holding_a_path_is_found_even_when_its_folders_are_gone() {
        let dir = tempfile::tempdir().unwrap();
        let db = store::open(Path::new(":memory:")).unwrap();
        let outer = dir.path().join("worktrees").join("task");
        let inner = outer.join("vendor").join("nested");
        std::fs::create_dir_all(&inner).unwrap();
        for (path, branch) in [(&outer, "bridge/task"), (&inner, "bridge/nested")] {
            register(
                &db,
                &NewWorktree {
                    kind: KIND_DIRECT.into(),
                    repo_root: dir.path().join("repo").to_string_lossy().into_owned(),
                    path: path.to_string_lossy().into_owned(),
                    branch: Some(branch.into()),
                    owner_session_id: None,
                    owner_workspace_id: None,
                    base_commit: None,
                },
            )
            .unwrap();
        }
        std::fs::remove_dir_all(dir.path().join("worktrees")).unwrap();
        let branch_of = |path: &Path| record_containing(&db, path).and_then(|record| record.branch);

        assert_eq!(branch_of(&outer).as_deref(), Some("bridge/task"));
        assert_eq!(branch_of(&outer.join("src").join("lib")).as_deref(), Some("bridge/task"));
        assert_eq!(branch_of(&inner.join("src")).as_deref(), Some("bridge/nested"), "the nearest checkout wins");
        assert_eq!(branch_of(&dir.path().join("worktrees").join("task-other")), None, "a shared prefix is not a parent");
        assert_eq!(branch_of(&dir.path().join("elsewhere")), None);
    }

    fn git_cmd(cwd: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    struct Fixture {
        _dir: tempfile::TempDir,
        db: crate::runtime::DbLock,
        repo: PathBuf,
        namespace: PathBuf,
        origin: PathBuf,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let origin = dir.path().join("origin.git");
        std::fs::create_dir(&repo).unwrap();
        let repo = std::fs::canonicalize(&repo).unwrap();
        git_cmd(&repo, &["init", "-q", "-b", "main"]);
        git_cmd(&repo, &["config", "user.email", "t@example.invalid"]);
        git_cmd(&repo, &["config", "user.name", "Bridge Test"]);
        git_cmd(&repo, &["config", "commit.gpgsign", "false"]);
        std::fs::write(repo.join("base.txt"), "base\n").unwrap();
        git_cmd(&repo, &["add", "."]);
        git_cmd(&repo, &["commit", "-q", "-m", "base"]);
        git_cmd(&repo, &["init", "-q", "--bare", origin.to_str().unwrap()]);
        git_cmd(&repo, &["remote", "add", "origin", origin.to_str().unwrap()]);
        git_cmd(&repo, &["push", "-q", "origin", "main"]);
        let db = store::open(Path::new(":memory:")).unwrap();
        db.execute(
            "INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo',?1,'now')",
            params![repo.to_string_lossy()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at)
             VALUES('w','p','Oslo','Task','main',?1,'ready','now')",
            params![repo.to_string_lossy()],
        )
        .unwrap();
        let namespace = std::fs::canonicalize(dir.path()).unwrap().join("worktrees");
        Fixture {
            _dir: dir,
            db: crate::runtime::DbLock::new(db),
            repo,
            namespace,
            origin,
        }
    }

    fn worker_worktree(fixture: &Fixture, name: &str, branch: &str) -> PathBuf {
        let path = fixture
            .namespace
            .join("workers")
            .join("task")
            .join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let base = git_cmd(&fixture.repo, &["rev-parse", "HEAD"]);
        git_cmd(
            &fixture.repo,
            &["worktree", "add", "-q", "-b", branch, path.to_str().unwrap(), "HEAD"],
        );
        register(
            &fixture.db.lock().unwrap(),
            &NewWorktree {
                kind: KIND_WORKER.to_owned(),
                repo_root: fixture.repo.to_string_lossy().to_string(),
                path: path.to_string_lossy().to_string(),
                branch: Some(branch.to_owned()),
                owner_session_id: None,
                owner_workspace_id: Some("w".to_owned()),
                base_commit: Some(base),
            },
        )
        .unwrap();
        path
    }

    fn record(fixture: &Fixture, path: &Path) -> WorktreeRecord {
        records(&fixture.db.lock().unwrap())
            .unwrap()
            .into_iter()
            .find(|record| record.path == canonical_key(path))
            .expect("a row for the path")
    }

    fn commit_in(worktree: &Path, name: &str) {
        std::fs::write(worktree.join(name), "change\n").unwrap();
        git_cmd(worktree, &["add", "."]);
        git_cmd(worktree, &["commit", "-q", "-m", name]);
    }

    #[test]
    fn a_live_review_checkout_is_retained_and_an_idle_one_is_reclaimable() {
        let fixture = fixture();
        let path = fixture.namespace.join("reviews").join("pr-7-abcdef012345-1");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let head = git_cmd(&fixture.repo, &["rev-parse", "HEAD"]);
        git_cmd(&fixture.repo, &["worktree", "add", "-q", "--detach", path.to_str().unwrap(), &head]);
        register(
            &fixture.db.lock().unwrap(),
            &NewWorktree {
                kind: KIND_REVIEW.to_owned(),
                repo_root: fixture.repo.to_string_lossy().to_string(),
                path: path.to_string_lossy().to_string(),
                branch: None,
                owner_session_id: None,
                owner_workspace_id: Some("w".to_owned()),
                base_commit: Some(head),
            },
        )
        .unwrap();
        let job = {
            let db = fixture.db.lock().unwrap();
            let (job, _) = crate::reviews::store::insert(
                &db,
                &crate::reviews::store::NewJob {
                    workspace_id: "w".into(),
                    repo_host: Some("github.com".into()),
                    repo_owner: "o".into(),
                    repo_name: "r".into(),
                    number: 7,
                    head_sha: "h".into(),
                    base_sha: None,
                    incremental_from_sha: None,
                    trigger: Default::default(),
                    post_mode: Default::default(),
                    harnesses: vec!["claude".into()],
                    retry_of: None,
                    publication_key: None,
                },
                Utc::now(),
            )
            .unwrap();
            db.execute(
                "UPDATE review_jobs SET status='reviewing', worktree_path=?2 WHERE id=?1",
                params![job.id, canonical_key(&path)],
            )
            .unwrap();
            job
        };
        let row = record(&fixture, &path);
        let live = classify(&fixture.db, &row).unwrap();
        assert!(
            matches!(&live, Disposition::Retained(reason) if reason.contains(&format!("review {}", job.id))),
            "{live:?}"
        );
        fixture
            .db
            .lock()
            .unwrap()
            .execute("UPDATE review_jobs SET status='failed' WHERE id=?1", params![job.id])
            .unwrap();
        let idle = classify(&fixture.db, &row).unwrap();
        assert_eq!(idle, Disposition::Reclaimable, "a finished review's clean checkout may go");
        assert_eq!(WorktreeRetention::default().idle_ttl(KIND_REVIEW), REVIEW_IDLE_TTL);
        assert_eq!(kind_depth(KIND_REVIEW), 1);
    }

    fn age(fixture: &Fixture, path: &Path, seconds: i64) {
        let when = (Utc::now() - chrono::Duration::seconds(seconds)).to_rfc3339();
        fixture
            .db
            .lock()
            .unwrap()
            .execute(
                "UPDATE worktrees SET last_used_at=?2 WHERE path=?1",
                params![canonical_key(path), when],
            )
            .unwrap();
    }

    fn classify_path(fixture: &Fixture, path: &Path) -> Disposition {
        let record = record(fixture, path);
        classify(&fixture.db, &record).unwrap()
    }

    #[test]
    fn registering_a_worker_worktree_records_its_owner_and_repo() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        let record = record(&fixture, &path);
        assert_eq!(record.kind, KIND_WORKER);
        assert_eq!(record.repo_root, fixture.repo.to_string_lossy());
        assert_eq!(record.branch.as_deref(), Some("bridge/task-worker-child"));
        assert_eq!(record.owner_workspace_id.as_deref(), Some("w"));
        assert!(record.base_commit.is_some(), "the base commit is recorded");
        assert_eq!(record.state, STATE_ACTIVE);
    }

    #[test]
    fn re_registering_the_same_path_updates_rather_than_duplicates() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        let first = record(&fixture, &path);
        register(
            &fixture.db.lock().unwrap(),
            &NewWorktree {
                kind: KIND_WORKER.to_owned(),
                repo_root: fixture.repo.to_string_lossy().to_string(),
                path: path.to_string_lossy().to_string(),
                branch: Some("bridge/task-worker-child".to_owned()),
                owner_session_id: Some("child".to_owned()),
                owner_workspace_id: None,
                base_commit: None,
            },
        )
        .unwrap();
        let rows = records(&fixture.db.lock().unwrap()).unwrap();
        assert_eq!(rows.len(), 1, "one row per path");
        assert_eq!(rows[0].id, first.id, "the same row is updated");
        assert_eq!(rows[0].owner_session_id.as_deref(), Some("child"));
        assert_eq!(
            rows[0].base_commit, first.base_commit,
            "a later registration without a base commit does not erase the recorded one",
        );
    }

    #[test]
    fn a_row_naming_its_own_repository_is_never_a_candidate() {
        let fixture = fixture();
        let repo = fixture.repo.to_string_lossy().to_string();
        register(
            &fixture.db.lock().unwrap(),
            &NewWorktree {
                kind: KIND_WORKER.to_owned(),
                repo_root: repo.clone(),
                path: repo.clone(),
                branch: Some("main".to_owned()),
                owner_session_id: None,
                owner_workspace_id: Some("w".to_owned()),
                base_commit: None,
            },
        )
        .unwrap();
        age(&fixture, &fixture.repo, 400 * 24 * 60 * 60);

        let outcome = sweep(
            &fixture.db,
            &fixture.namespace,
            &WorktreeRetention {
                max_total_bytes: 1,
                max_per_repo: 0,
                ..WorktreeRetention::default()
            },
        )
        .unwrap();
        assert_eq!(outcome.removed, 0, "the repository itself is off the table");
        assert!(fixture.repo.is_dir());
        assert!(
            fixture.repo.join("base.txt").is_file(),
            "the user's checkout is untouched",
        );
    }

    #[test]
    fn reconcile_marks_a_row_removed_and_prunes_the_registration_when_the_directory_is_gone() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        std::fs::remove_dir_all(&path).unwrap();
        let outcome = reconcile(&fixture.db, &fixture.namespace).unwrap();
        assert_eq!(outcome.marked_removed, 1);
        assert_eq!(outcome.pruned_registrations, 1);
        assert_eq!(record(&fixture, &path).state, STATE_REMOVED);
        assert!(
            git::list_worktrees(&fixture.repo)
                .unwrap()
                .iter()
                .all(|entry| entry.path != path),
            "git no longer reports the registration",
        );
    }

    #[test]
    fn reconcile_adopts_an_untracked_directory_under_the_namespace_root() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        fixture
            .db
            .lock()
            .unwrap()
            .execute("DELETE FROM worktrees", [])
            .unwrap();
        let outcome = reconcile(&fixture.db, &fixture.namespace).unwrap();
        assert_eq!(outcome.adopted_orphans, 1);
        assert_eq!(outcome.unverifiable, 0);
        let adopted = record(&fixture, &path);
        assert_eq!(adopted.state, STATE_ORPHANED);
        assert_eq!(adopted.kind, KIND_WORKER);
        assert_eq!(adopted.repo_root, fixture.repo.to_string_lossy());
        assert_eq!(adopted.branch.as_deref(), Some("bridge/task-worker-child"));
    }

    #[test]
    fn reconcile_adopts_an_orchestrator_checkout_at_its_own_depth() {
        let fixture = fixture();
        let path = fixture
            .namespace
            .join("orchestrators")
            .join("task")
            .join("session-7");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        git_cmd(
            &fixture.repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "bridge/task-session7",
                path.to_str().unwrap(),
                "HEAD",
            ],
        );

        let outcome = reconcile(&fixture.db, &fixture.namespace).unwrap();
        assert_eq!(outcome.adopted_orphans, 1);
        assert_eq!(outcome.external, 0, "it is Bridge's own checkout");
        let adopted = record(&fixture, &path);
        assert_eq!(adopted.kind, KIND_ORCHESTRATOR);
        assert_eq!(adopted.state, STATE_ORPHANED);
        assert!(
            records(&fixture.db.lock().unwrap())
                .unwrap()
                .iter()
                .all(|row| row.path != canonical_key(path.parent().unwrap())),
            "the workspace grouping directory is not itself a worktree",
        );
    }

    #[test]
    fn reconcile_records_a_directory_git_cannot_read_as_unverifiable() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        fixture
            .db
            .lock()
            .unwrap()
            .execute("DELETE FROM worktrees", [])
            .unwrap();
        let admin = fixture
            .repo
            .join(".git")
            .join("worktrees")
            .join("child");
        std::fs::remove_dir_all(&admin).unwrap();

        let outcome = reconcile(&fixture.db, &fixture.namespace).unwrap();
        assert_eq!(outcome.unverifiable, 1);
        let adopted = record(&fixture, &path);
        assert_eq!(adopted.state, STATE_UNVERIFIABLE);
        assert!(path.is_dir(), "the directory is reported, never removed");
        assert_eq!(
            adopted.repo_root,
            fixture.repo.to_string_lossy(),
            "the .git pointer still names the repository, so it stays attributable",
        );

        assert!(matches!(
            classify_path(&fixture, &path),
            Disposition::Unverifiable(_)
        ));
        let swept = sweep(&fixture.db, &fixture.namespace, &WorktreeRetention::default()).unwrap();
        assert_eq!(swept.removed, 0, "an unverifiable checkout is never swept");
        assert!(path.is_dir());
    }

    #[test]
    fn reconcile_leaves_external_worktrees_alone() {
        let fixture = fixture();
        worker_worktree(&fixture, "child", "bridge/task-worker-child");
        let outside = fixture._dir.path().join("hand-made");
        git_cmd(
            &fixture.repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "chore/hand-made",
                outside.to_str().unwrap(),
                "HEAD",
            ],
        );
        let outcome = reconcile(&fixture.db, &fixture.namespace).unwrap();
        assert_eq!(outcome.external, 1);
        let external = record(&fixture, &outside);
        assert_eq!(external.state, STATE_EXTERNAL);
        assert_eq!(external.kind, KIND_EXTERNAL, "not miscast as Bridge's own");

        let swept = sweep(&fixture.db, &fixture.namespace, &WorktreeRetention::default()).unwrap();
        assert_eq!(swept.removed, 0);
        assert!(outside.is_dir(), "someone else's worktree is never removed");
    }

    #[test]
    fn reconcile_is_idempotent() {
        let fixture = fixture();
        worker_worktree(&fixture, "child", "bridge/task-worker-child");
        reconcile(&fixture.db, &fixture.namespace).unwrap();
        let before = records(&fixture.db.lock().unwrap()).unwrap();
        let second = reconcile(&fixture.db, &fixture.namespace).unwrap();
        assert!(second.is_quiet(), "a settled inventory reports nothing: {second:?}");
        assert_eq!(before, records(&fixture.db.lock().unwrap()).unwrap());
    }

    #[test]
    fn a_clean_worktree_with_no_commits_past_base_is_reclaimable() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        assert_eq!(classify_path(&fixture, &path), Disposition::Reclaimable);
    }

    #[test]
    fn a_dirty_worktree_is_at_risk() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        std::fs::write(path.join("scratch.txt"), "unsaved\n").unwrap();
        let disposition = classify_path(&fixture, &path);
        assert!(
            matches!(&disposition, Disposition::AtRisk(reason) if reason.contains("uncommitted")),
            "{disposition:?}",
        );
    }

    #[test]
    fn a_worktree_with_local_only_commits_is_at_risk() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        commit_in(&path, "only-here.txt");
        let disposition = classify_path(&fixture, &path);
        assert!(
            matches!(&disposition, Disposition::AtRisk(reason) if reason.contains("only in this checkout")),
            "{disposition:?}",
        );
    }

    #[test]
    fn a_clean_worktree_whose_commits_are_pushed_is_pushed_unmerged() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        commit_in(&path, "shared.txt");
        git_cmd(&path, &["push", "-q", "origin", "bridge/task-worker-child"]);
        assert_eq!(classify_path(&fixture, &path), Disposition::PushedUnmerged);
        assert!(fixture.origin.is_dir());
    }

    #[test]
    fn a_worktree_a_live_session_runs_in_is_retained() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        fixture
            .db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,cwd,depth)
                 VALUES('live','w','codex','Live','working','reported',?1,0)",
                params![path.to_string_lossy()],
            )
            .unwrap();
        let disposition = classify_path(&fixture, &path);
        assert!(
            matches!(&disposition, Disposition::Retained(reason) if reason.contains("live")),
            "{disposition:?}",
        );
    }

    #[test]
    fn a_worktree_a_live_worker_is_bound_to_is_retained() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        let db = fixture.db.lock().unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,depth)
             VALUES('parent','w','codex','Parent','ready','reported',0)",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,depth)
             VALUES('verifier','w','claude','Verifier','working','reported',1)",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO worker_runtime(
                session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,
                worktree_path,updated_at)
             VALUES('verifier','parent','working','verification','claude',?1,'now')",
            params![path.to_string_lossy()],
        )
        .unwrap();
        drop(db);
        let disposition = classify_path(&fixture, &path);
        assert!(
            matches!(&disposition, Disposition::Retained(reason) if reason.contains("verifier")),
            "{disposition:?}",
        );
    }

    #[test]
    fn a_pending_adoption_worktree_with_real_changes_is_retained() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        commit_in(&path, "worker-output.txt");
        record_pending_adoption(&fixture, &path, "bridge/task-worker-child");
        let disposition = classify_path(&fixture, &path);
        assert!(
            matches!(&disposition, Disposition::Retained(reason) if reason.contains("adopted")),
            "{disposition:?}",
        );
    }

    #[test]
    fn a_pending_adoption_worktree_with_an_empty_diff_is_reclaimable() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        record_pending_adoption(&fixture, &path, "bridge/task-worker-child");
        assert_eq!(
            classify_path(&fixture, &path),
            Disposition::Reclaimable,
            "there is nothing here for anyone to adopt",
        );
    }

    fn record_pending_adoption(fixture: &Fixture, path: &Path, branch: &str) {
        let db = fixture.db.lock().unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,depth)
             VALUES('child','w','claude','Worker','stopped','reported',1)",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO worker_worktree_adoptions(
                session_id,parent_session_id,workspace_id,worktree_path,worktree_branch,
                task_worktree_path,state,base_branch,created_at,updated_at)
             VALUES('child','child','w',?1,?3,?2,'pending_adoption','main','now','now')",
            params![path.to_string_lossy(), fixture.repo.to_string_lossy(), branch],
        )
        .unwrap();
    }

    #[test]
    fn recent_activity_on_the_owning_session_keeps_its_checkout_alive() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        {
            let db = fixture.db.lock().unwrap();
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,depth)
                 VALUES('child','w','claude','Worker','completed','reported',1)",
                [],
            )
            .unwrap();
            db.execute(
                "UPDATE worktrees SET owner_session_id='child' WHERE path=?1",
                params![canonical_key(&path)],
            )
            .unwrap();
            store::event(&db, "supervisor", "session.turn", "child", "worked just now").unwrap();
        }
        age(&fixture, &path, 30 * 24 * 60 * 60);

        let outcome = sweep(&fixture.db, &fixture.namespace, &WorktreeRetention::default()).unwrap();
        assert_eq!(outcome.removed, 0, "the session's own activity is newer");
        assert!(path.is_dir());
        assert!(
            record(&fixture, &path).idle_seconds() < 60,
            "idleness is measured from the last recorded activity",
        );
    }

    #[test]
    fn the_sweep_reclaims_a_reclaimable_worktree_past_its_ttl() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        age(&fixture, &path, 2 * 24 * 60 * 60);
        let outcome = sweep(&fixture.db, &fixture.namespace, &WorktreeRetention::default()).unwrap();
        assert_eq!(outcome.removed, 1);
        assert!(!path.exists());
        assert_eq!(record(&fixture, &path).state, STATE_REMOVED);
    }

    #[test]
    fn the_sweep_leaves_a_reclaimable_worktree_inside_its_ttl() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        let outcome = sweep(&fixture.db, &fixture.namespace, &WorktreeRetention::default()).unwrap();
        assert_eq!(outcome.removed, 0);
        assert!(path.is_dir());
        assert_eq!(
            record(&fixture, &path).disposition.as_deref(),
            Some("reclaimable"),
            "the assessment is recorded even when the TTL is not reached",
        );
    }

    #[test]
    fn the_sweep_never_removes_an_at_risk_worktree_however_old() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        std::fs::write(path.join("scratch.txt"), "unsaved\n").unwrap();
        age(&fixture, &path, 400 * 24 * 60 * 60);
        let outcome = sweep(&fixture.db, &fixture.namespace, &WorktreeRetention::default()).unwrap();
        assert_eq!(outcome.removed, 0);
        assert_eq!(outcome.retained, 1);
        assert!(path.is_dir());
        let row = record(&fixture, &path);
        assert_eq!(row.disposition.as_deref(), Some("at_risk"));
        assert!(row.retained_reason.unwrap().contains("uncommitted"));
    }

    #[test]
    fn a_repository_exactly_at_its_count_cap_frees_one_slot_oldest_first() {
        let fixture = fixture();
        let oldest = worker_worktree(&fixture, "oldest", "bridge/task-worker-oldest");
        let middle = worker_worktree(&fixture, "middle", "bridge/task-worker-middle");
        let newest = worker_worktree(&fixture, "newest", "bridge/task-worker-newest");
        age(&fixture, &oldest, 900);
        age(&fixture, &middle, 600);
        age(&fixture, &newest, 60);
        let repo = fixture.repo.to_string_lossy().to_string();
        let retention = WorktreeRetention {
            max_per_repo: 3,
            ..WorktreeRetention::default()
        };
        assert!(
            !has_capacity(&fixture.db.lock().unwrap(), &repo, &retention).unwrap(),
            "the gate refuses at the cap, which is what the sweep has to clear",
        );

        let outcome = sweep(&fixture.db, &fixture.namespace, &retention).unwrap();
        assert_eq!(outcome.removed, 1, "only as many as the cap requires");
        assert!(!oldest.exists(), "the least recently used goes first");
        assert!(middle.is_dir());
        assert!(newest.is_dir());
        assert!(
            has_capacity(&fixture.db.lock().unwrap(), &repo, &retention).unwrap(),
            "the queued delegation can now proceed",
        );
    }

    #[test]
    fn exceeding_the_byte_cap_evicts_reclaimable_worktrees_inside_their_ttl() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        age(&fixture, &path, 30);
        let retention = WorktreeRetention {
            max_total_bytes: 1,
            ..WorktreeRetention::default()
        };
        let outcome = sweep(&fixture.db, &fixture.namespace, &retention).unwrap();
        assert_eq!(outcome.removed, 1);
        assert!(!path.exists());
    }

    #[test]
    fn a_cap_breach_only_at_risk_worktrees_could_satisfy_is_reported_not_forced() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        std::fs::write(path.join("scratch.txt"), "unsaved\n").unwrap();
        let retention = WorktreeRetention {
            max_total_bytes: 1,
            ..WorktreeRetention::default()
        };
        let outcome = sweep(&fixture.db, &fixture.namespace, &retention).unwrap();
        assert_eq!(outcome.removed, 0, "a cap never overrides safety");
        assert!(path.is_dir());
        assert!(
            outcome.over_budget_bytes > 0,
            "the breach is reported instead: {outcome:?}",
        );
    }

    #[test]
    fn the_pushed_unmerged_policy_is_honored() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        commit_in(&path, "shared.txt");
        git_cmd(&path, &["push", "-q", "origin", "bridge/task-worker-child"]);
        age(&fixture, &path, 2 * 24 * 60 * 60);

        let retained = sweep(&fixture.db, &fixture.namespace, &WorktreeRetention::default()).unwrap();
        assert_eq!(retained.removed, 0, "retain is the default");
        assert!(path.is_dir());

        let outcome = sweep(
            &fixture.db,
            &fixture.namespace,
            &WorktreeRetention {
                pushed_unmerged: PushedUnmergedPolicy::Delete,
                ..WorktreeRetention::default()
            },
        )
        .unwrap();
        assert_eq!(outcome.removed, 1);
        assert!(!path.exists());
        assert_eq!(
            git_cmd(&fixture.repo, &["branch", "--list", "--format=%(refname:short)", "bridge/task-worker-child"]),
            "bridge/task-worker-child",
            "the branch ref survives; only the checkout is reclaimed",
        );
    }

    #[test]
    fn a_removal_that_fails_does_not_stall_the_rest_of_the_sweep() {
        let fixture = fixture();
        let broken = worker_worktree(&fixture, "broken", "bridge/task-worker-broken");
        let healthy = worker_worktree(&fixture, "healthy", "bridge/task-worker-healthy");
        age(&fixture, &broken, 2 * 24 * 60 * 60);
        age(&fixture, &healthy, 2 * 24 * 60 * 60);
        fixture
            .db
            .lock()
            .unwrap()
            .execute(
                "UPDATE worktrees SET repo_root='/nonexistent/repo' WHERE path=?1",
                params![canonical_key(&broken)],
            )
            .unwrap();

        let outcome = sweep(&fixture.db, &fixture.namespace, &WorktreeRetention::default()).unwrap();
        assert_eq!(outcome.skipped, 1);
        assert_eq!(outcome.removed, 1);
        assert!(broken.is_dir(), "the refusal leaves it in place");
        assert!(!healthy.exists(), "the rest of the sweep still ran");
        let retained = record(&fixture, &broken).retained_reason.unwrap();
        assert!(!retained.is_empty(), "the refusal is recorded");
        assert_eq!(
            outcome.retained, 1,
            "a checkout that survived a refused removal is retained, not written off",
        );

        let breached = sweep(
            &fixture.db,
            &fixture.namespace,
            &WorktreeRetention {
                max_total_bytes: 1,
                ..WorktreeRetention::default()
            },
        )
        .unwrap();
        assert!(
            breached.over_budget_bytes > 0,
            "the refused checkout still owes its bytes: {breached:?}",
        );
    }

    #[test]
    fn every_reclaim_writes_an_audit_event_naming_what_it_freed() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        age(&fixture, &path, 2 * 24 * 60 * 60);
        sweep(&fixture.db, &fixture.namespace, &WorktreeRetention::default()).unwrap();
        let body: String = fixture
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT body FROM events WHERE kind='worktree.reclaimed' AND entity_id=?1",
                params![canonical_key(&path)],
                |row| row.get(0),
            )
            .unwrap();
        assert!(body.contains("bridge/task-worker-child"), "{body}");
        assert!(body.contains("reclaimable"), "{body}");
        assert!(body.contains("freed"), "{body}");
    }

    #[test]
    fn a_ready_chat_holding_a_live_adapter_keeps_its_checkout() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "chat", "bridge/task-chat");
        {
            let db = fixture.db.lock().unwrap();
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,cwd,depth,adapter_pid,adapter_process_identity)
                 VALUES('chat','w','claude','Chat','ready','reported',?1,0,4242,'claude:4242')",
                params![canonical_key(&path)],
            )
            .unwrap();
        }
        age(&fixture, &path, 400 * 24 * 60 * 60);

        let disposition = classify_path(&fixture, &path);
        assert!(
            matches!(&disposition, Disposition::Retained(reason) if reason.contains("chat")),
            "{disposition:?}",
        );
        let outcome = sweep(&fixture.db, &fixture.namespace, &WorktreeRetention::default()).unwrap();
        assert_eq!(outcome.removed, 0);
        assert!(path.is_dir(), "the live adapter keeps its working directory");
    }

    #[test]
    fn a_ready_session_with_no_process_claim_does_not_pin_its_checkout() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "chat", "bridge/task-chat");
        {
            let db = fixture.db.lock().unwrap();
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,cwd,depth)
                 VALUES('chat','w','claude','Chat','ready','reported',?1,0)",
                params![canonical_key(&path)],
            )
            .unwrap();
        }
        age(&fixture, &path, 400 * 24 * 60 * 60);
        assert_eq!(classify_path(&fixture, &path), Disposition::Reclaimable);
    }

    #[test]
    fn a_reclaimed_checkout_is_restored_from_its_recorded_branch() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "chat", "bridge/task-chat");
        age(&fixture, &path, 2 * 24 * 60 * 60);
        assert_eq!(
            sweep(&fixture.db, &fixture.namespace, &WorktreeRetention::default())
                .unwrap()
                .removed,
            1,
        );
        assert!(!path.exists());

        assert!(restore_if_reclaimed(&fixture.db, &path));
        assert!(path.is_dir(), "the checkout is back");
        assert_eq!(git::current_branch(&path).as_deref(), Some("bridge/task-chat"));
        assert!(
            path.join("base.txt").is_file(),
            "and it is the project, not an empty directory",
        );
        assert_eq!(record(&fixture, &path).state, STATE_ACTIVE);
        assert!(
            !restore_if_reclaimed(&fixture.db, &path),
            "restoring an existing checkout is a no-op",
        );
    }

    #[test]
    fn restore_never_recreates_a_checkout_bridge_did_not_cut() {
        let fixture = fixture();
        let outside = fixture._dir.path().join("hand-made");
        git_cmd(
            &fixture.repo,
            &["worktree", "add", "-q", "-b", "chore/hand-made", outside.to_str().unwrap(), "HEAD"],
        );
        reconcile(&fixture.db, &fixture.namespace).unwrap();
        std::fs::remove_dir_all(&outside).unwrap();
        assert!(!restore_if_reclaimed(&fixture.db, &outside));
        assert!(!outside.exists());
    }

    #[test]
    fn the_removal_path_re_decides_before_deleting() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        let planned = record(&fixture, &path);
        assert_eq!(classify_path(&fixture, &path), Disposition::Reclaimable);

        commit_in(&path, "arrived-after-the-scan.txt");

        let removed = remove_recorded_worktree(
            &fixture.db,
            &fixture.namespace,
            &planned,
            0,
            &WorktreeRetention::default(),
            false,
        )
        .unwrap();
        assert!(!removed, "a stale plan does not authorize a deletion");
        assert!(path.is_dir());
        assert_eq!(
            std::fs::read_to_string(path.join("arrived-after-the-scan.txt")).unwrap(),
            "change\n",
            "the commit that arrived late is still there",
        );
    }

    #[test]
    fn a_new_measurement_replaces_a_stale_larger_one() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        fixture
            .db
            .lock()
            .unwrap()
            .execute(
                "UPDATE worktrees SET size_bytes=?2 WHERE path=?1",
                params![canonical_key(&path), 11 * 1024 * 1024 * 1024i64],
            )
            .unwrap();
        let repo = fixture.repo.to_string_lossy().to_string();
        assert!(
            !has_capacity(
                &fixture.db.lock().unwrap(),
                &repo,
                &WorktreeRetention::default()
            )
            .unwrap(),
            "the stale size alone exhausts the byte budget",
        );

        sweep(&fixture.db, &fixture.namespace, &WorktreeRetention::default()).unwrap();
        let measured = record(&fixture, &path).size_bytes.unwrap();
        assert!(
            measured < 11 * 1024 * 1024 * 1024,
            "the freed space is reflected: {measured}",
        );
        assert!(
            has_capacity(
                &fixture.db.lock().unwrap(),
                &repo,
                &WorktreeRetention::default()
            )
            .unwrap(),
            "and creation is allowed again",
        );
    }

    #[test]
    fn reclaiming_an_empty_unadopted_checkout_settles_its_binding() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "main-worker-child");
        record_pending_adoption(&fixture, &path, "main-worker-child");
        age(&fixture, &path, 2 * 24 * 60 * 60);

        let outcome = sweep(&fixture.db, &fixture.namespace, &WorktreeRetention::default()).unwrap();
        assert_eq!(outcome.removed, 1);
        let state: String = fixture
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT state FROM worker_worktree_adoptions WHERE session_id='child'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            state, "empty",
            "no pending decision is left pointing at a deleted directory",
        );
        assert_eq!(
            git_cmd(&fixture.repo, &["branch", "--list", "--format=%(refname:short)", "main-worker-child"]),
            "",
            "and the scratch ref goes with it, as settlement would have done",
        );
    }

    #[test]
    fn a_symlink_in_a_layout_slot_is_never_adopted_or_reclaimed() {
        let fixture = fixture();
        let outside = fixture._dir.path().join("someone-elses");
        git_cmd(
            &fixture.repo,
            &["worktree", "add", "-q", "-b", "chore/theirs", outside.to_str().unwrap(), "HEAD"],
        );
        let slot = fixture.namespace.join("github").join("pr-1-theirs");
        std::fs::create_dir_all(slot.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&outside, &slot).unwrap();

        reconcile(&fixture.db, &fixture.namespace).unwrap();
        let rows = records(&fixture.db.lock().unwrap()).unwrap();
        assert!(
            rows.iter().all(|row| row.state != STATE_ORPHANED),
            "the symlink is not adopted as a Bridge checkout: {rows:?}",
        );
        for row in &rows {
            if canonical_key(Path::new(&row.path)) == canonical_key(&outside) {
                assert_eq!(row.state, STATE_EXTERNAL, "and if seen at all, it is external");
            }
        }

        let outcome = sweep(&fixture.db, &fixture.namespace, &WorktreeRetention::default()).unwrap();
        assert_eq!(outcome.removed, 0);
        assert!(outside.is_dir(), "somebody else's worktree survives");
        assert!(outside.join("base.txt").is_file());
    }

    #[test]
    fn reclaim_refuses_a_checkout_bridge_did_not_create() {
        let fixture = fixture();
        let outside = fixture._dir.path().join("hand-made");
        git_cmd(
            &fixture.repo,
            &["worktree", "add", "-q", "-b", "chore/hand-made", outside.to_str().unwrap(), "HEAD"],
        );
        reconcile(&fixture.db, &fixture.namespace).unwrap();
        let id = record(&fixture, &outside).id;

        let outcome = reclaim(
            &fixture.db,
            &fixture.namespace,
            &id,
            &WorktreeRetention::default(),
            false,
        )
        .unwrap();
        assert!(!outcome.reclaimed);
        assert!(
            outcome.detail.unwrap().contains("not one Bridge created"),
            "the refusal says why",
        );
        assert!(outside.is_dir());
        assert!(!reclaim(&fixture.db, &fixture.namespace, &id, &WorktreeRetention::default(), true).unwrap().reclaimed);
        assert!(outside.join("base.txt").exists());
    }

    #[test]
    fn reclaim_refuses_work_that_exists_nowhere_else_and_says_why() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        commit_in(&path, "only-here.txt");
        let id = record(&fixture, &path).id;

        let outcome = reclaim(
            &fixture.db,
            &fixture.namespace,
            &id,
            &WorktreeRetention::default(),
            false,
        )
        .unwrap();
        assert!(!outcome.reclaimed);
        assert_eq!(outcome.disposition, "at_risk");
        assert!(
            outcome.detail.unwrap().contains("only in this checkout"),
            "and it is a result, not an error",
        );
        assert!(path.is_dir());
    }

    #[test]
    fn an_explicit_reclaim_may_take_pushed_work_the_sweep_retains() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        commit_in(&path, "shared.txt");
        git_cmd(&path, &["push", "-q", "origin", "bridge/task-worker-child"]);
        age(&fixture, &path, 2 * 24 * 60 * 60);
        let id = record(&fixture, &path).id;

        assert_eq!(
            sweep(&fixture.db, &fixture.namespace, &WorktreeRetention::default())
                .unwrap()
                .removed,
            0,
            "the unattended sweep leaves it alone",
        );
        let outcome = reclaim(
            &fixture.db,
            &fixture.namespace,
            &id,
            &WorktreeRetention::default(),
            false,
        )
        .unwrap();
        assert!(outcome.reclaimed, "{outcome:?}");
        assert!(outcome.bytes_freed > 0);
        assert!(!path.exists());
    }

    #[test]
    fn reclaiming_an_unrecorded_id_is_an_error_not_a_silent_success() {
        let fixture = fixture();
        let error = reclaim(
            &fixture.db,
            &fixture.namespace,
            "no-such-id",
            &WorktreeRetention::default(),
            false,
        )
        .unwrap_err();
        assert!(matches!(error, BridgeError::Invalid(_)), "{error:?}");
    }

    #[test]
    fn a_requested_pass_reconciles_before_it_sweeps() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        fixture
            .db
            .lock()
            .unwrap()
            .execute("DELETE FROM worktrees", [])
            .unwrap();

        run_requested_pass(&fixture.db, &fixture.namespace, &WorktreeRetention::default()).unwrap();
        assert_eq!(
            record(&fixture, &path).state,
            STATE_ORPHANED,
            "the pass adopted it before deciding anything about it",
        );
    }

    #[test]
    fn confirmed_delete_removes_a_checkout_with_missing_git_registration() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        std::fs::remove_dir_all(fixture.repo.join(".git/worktrees/child")).unwrap();
        let id = record(&fixture, &path).id;
        let retention = WorktreeRetention::default();
        assert!(!reclaim(&fixture.db, &fixture.namespace, &id, &retention, false).unwrap().reclaimed);
        assert_eq!(sweep(&fixture.db, &fixture.namespace, &retention).unwrap().removed, 0);
        let result = reclaim(&fixture.db, &fixture.namespace, &id, &retention, true).unwrap();
        assert!(result.reclaimed, "{result:?}");
        assert!(result.bytes_freed > 0);
        assert!(!path.exists());
        assert_eq!(record(&fixture, &path).state, STATE_REMOVED);
        let db = fixture.db.lock().unwrap();
        assert!(inventory(&db).unwrap().is_empty());
        assert_eq!(usage(&db, &retention).unwrap().total_bytes, 0);
        let events: i64 = db.query_row("SELECT count(*) FROM events WHERE kind='worktree.reclaimed'", [], |row| row.get(0)).unwrap();
        assert_eq!(events, 1);
    }

    #[test]
    fn confirmed_delete_still_removes_registered_dirty_worktrees() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        std::fs::write(path.join("unsaved.txt"), "work").unwrap();
        let result = reclaim(&fixture.db, &fixture.namespace, &record(&fixture, &path).id, &WorktreeRetention::default(), true).unwrap();
        assert!(result.reclaimed, "{result:?}");
        assert!(!path.exists());
    }

    #[test]
    fn confirmed_delete_retains_dirty_and_unreadable_pending_worker_output() {
        for unreadable in [false, true] {
            let fixture = fixture();
            let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
            record_pending_adoption(&fixture, &path, "bridge/task-worker-child");
            std::fs::write(path.join("worker-output.txt"), "work").unwrap();
            if unreadable {
                std::fs::remove_dir_all(fixture.repo.join(".git/worktrees/child")).unwrap();
            }
            let result = reclaim(&fixture.db, &fixture.namespace, &record(&fixture, &path).id, &WorktreeRetention::default(), true).unwrap();
            assert!(!result.reclaimed, "{result:?}");
            assert_eq!(result.disposition, "retained");
            assert!(path.join("worker-output.txt").exists());
        }
    }

    #[test]
    fn confirmed_delete_retains_an_unregistered_checkout_with_a_live_session() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        std::fs::remove_dir_all(fixture.repo.join(".git/worktrees/child")).unwrap();
        fixture.db.lock().unwrap().execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,cwd,depth) VALUES('live','w','codex','Live','working','reported',?1,0)",
            params![path.to_string_lossy()],
        ).unwrap();
        let result = reclaim(&fixture.db, &fixture.namespace, &record(&fixture, &path).id, &WorktreeRetention::default(), true).unwrap();
        assert!(!result.reclaimed);
        assert!(path.exists());
    }

    #[test]
    fn reconcile_forgets_missing_external_checkouts_without_repeated_observations() {
        let fixture = fixture();
        let path = fixture._dir.path().join("external");
        git_cmd(&fixture.repo, &["worktree", "add", "-q", "-b", "external", path.to_str().unwrap()]);
        reconcile(&fixture.db, &fixture.namespace).unwrap();
        assert!(reconcile(&fixture.db, &fixture.namespace).unwrap().is_quiet());
        git_cmd(&fixture.repo, &["worktree", "remove", path.to_str().unwrap()]);
        assert_eq!(reconcile(&fixture.db, &fixture.namespace).unwrap().marked_removed, 1);
        assert!(inventory(&fixture.db.lock().unwrap()).unwrap().is_empty());
        assert!(reconcile(&fixture.db, &fixture.namespace).unwrap().is_quiet());
    }

    #[test]
    fn usage_counts_external_checkouts_but_does_not_charge_their_budget() {
        let fixture = fixture();
        let owned = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        let outside = fixture._dir.path().join("external");
        git_cmd(&fixture.repo, &["worktree", "add", "-q", "-b", "external", outside.to_str().unwrap()]);
        reconcile(&fixture.db, &fixture.namespace).unwrap();
        let owned_id = record(&fixture, &owned).id;
        let external_id = record(&fixture, &outside).id;
        let db = fixture.db.lock().unwrap();
        record_size(&db, &owned_id, 1).unwrap();
        record_size(&db, &external_id, 100).unwrap();
        let retention = WorktreeRetention { max_per_repo: 2, max_total_bytes: 50, ..WorktreeRetention::default() };
        let usage = usage(&db, &retention).unwrap();
        assert_eq!(usage.total_count, 2);
        assert_eq!(usage.repositories[0].count, 2);
        assert_eq!(usage.repositories[0].size_bytes, usage.total_bytes);
        assert!(!usage.repositories[0].over_budget);
        assert!(has_capacity(&db, fixture.repo.to_str().unwrap(), &retention).unwrap());
    }

    #[test]
    fn orphan_fallback_refuses_namespace_groups_standalone_repos_and_symlinks() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        let original = record(&fixture, &path);
        std::fs::remove_dir_all(fixture.repo.join(".git/worktrees/child")).unwrap();
        for forbidden in [&fixture.namespace, path.parent().unwrap()] {
            let mut row = original.clone();
            row.path = forbidden.to_string_lossy().into_owned();
            assert!(remove_selected_checkout(&fixture.namespace, &row).is_err());
            assert!(path.join("base.txt").exists());
        }
        let outside = fixture._dir.path().join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("keep.txt"), "keep").unwrap();
        let symlink = path.parent().unwrap().join("link");
        std::os::unix::fs::symlink(&outside, &symlink).unwrap();
        let mut row = original.clone();
        row.path = symlink.to_string_lossy().into_owned();
        assert!(remove_selected_checkout(&fixture.namespace, &row).is_err());
        assert!(outside.join("keep.txt").exists());
        let bare = path.parent().unwrap().join("standalone.git");
        git_cmd(&fixture.repo, &["init", "-q", "--bare", bare.to_str().unwrap()]);
        row.path = bare.to_string_lossy().into_owned();
        assert!(remove_selected_checkout(&fixture.namespace, &row).is_err());
        assert!(bare.join("HEAD").exists());
        std::fs::remove_file(path.join(".git")).unwrap();
        git_cmd(&path, &["init", "-q", "-b", "main"]);
        assert!(remove_selected_checkout(&fixture.namespace, &original).is_err());
        assert!(path.join("base.txt").exists());
    }

    #[test]
    fn orphan_fallback_does_not_follow_a_symlinked_parent_inside_the_namespace() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        let mut row = record(&fixture, &path);
        std::fs::remove_dir_all(fixture.repo.join(".git/worktrees/child")).unwrap();
        let alias = fixture.namespace.join("workers/alias");
        std::os::unix::fs::symlink(path.parent().unwrap(), &alias).unwrap();
        row.path = alias.join("child").to_string_lossy().into_owned();
        assert!(remove_selected_checkout(&fixture.namespace, &row).is_err());
        assert!(path.join("base.txt").exists());
    }

    #[test]
    fn confirmed_delete_does_not_fall_back_after_a_registered_worktree_error() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        git_cmd(&fixture.repo, &["worktree", "lock", path.to_str().unwrap()]);
        let result = reclaim(&fixture.db, &fixture.namespace, &record(&fixture, &path).id, &WorktreeRetention::default(), true).unwrap();
        assert!(!result.reclaimed);
        assert!(result.detail.unwrap().contains("locked"));
        assert!(path.join("base.txt").exists());
    }

    #[test]
    fn capacity_refuses_once_the_count_cap_is_reached() {
        let fixture = fixture();
        worker_worktree(&fixture, "child", "bridge/task-worker-child");
        let repo = fixture.repo.to_string_lossy().to_string();
        let retention = WorktreeRetention {
            max_per_repo: 1,
            ..WorktreeRetention::default()
        };
        let db = fixture.db.lock().unwrap();
        assert!(!has_capacity(&db, &repo, &retention).unwrap());
        let reason = over_capacity(&db, &repo, &retention).unwrap().unwrap();
        assert!(reason.contains("limit 1"), "{reason}");
        assert!(
            has_capacity(&db, &repo, &WorktreeRetention::default()).unwrap(),
            "the default budget still has room",
        );
    }

    #[test]
    fn usage_reports_totals_against_the_caps_in_force() {
        let fixture = fixture();
        let path = worker_worktree(&fixture, "child", "bridge/task-worker-child");
        age(&fixture, &path, 30);
        sweep(&fixture.db, &fixture.namespace, &WorktreeRetention::default()).unwrap();
        let usage = usage(&fixture.db.lock().unwrap(), &WorktreeRetention::default()).unwrap();
        assert_eq!(usage.total_count, 1);
        assert_eq!(usage.reclaimable_count, 1);
        assert!(usage.total_bytes > 0, "the sweep measured it");
        assert_eq!(usage.max_per_repo, 12);
        assert_eq!(usage.repositories.len(), 1);
        assert!(!usage.repositories[0].over_budget);
    }

    #[test]
    fn human_bytes_reads_as_a_size() {
        assert_eq!(human_bytes(512), "512 B");
        assert_eq!(human_bytes(2 * 1024 * 1024 * 1024), "2.0 GiB");
    }
}
