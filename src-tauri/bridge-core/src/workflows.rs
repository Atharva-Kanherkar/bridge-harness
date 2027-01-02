//! Workflows: saved, approved, repeatable jobs on the user's own harness.
//!
//! This module owns the definition, its revisions and its approval. Nothing
//! here starts a run; triggering and running live in their own modules and
//! read what is stored here.
//!
//! Three rules carry the safety story and are enforced in Rust, never in a
//! client:
//!
//! * **Revisions are immutable.** An edit inserts a revision; nothing on one
//!   is updated after. (`approved_at` was, before approvals moved to
//!   `workflow_approvals`; it stays readable and is no longer written.)
//! * **Approval and "always allow" are per person.** A person approves a
//!   revision for themselves (`workflow_approvals`), and allows a tool for
//!   themselves (`workflow_grants`). The person is the signed-in Bridge
//!   account, or [`LOCAL_PERSON`] when signed out. A definition's own
//!   `always_allow` is no longer written and never decides a call.
//! * **Widening clears approval.** A revision that lets the workflow touch more
//!   (a new server, read or write turned on, a worktree, another harness,
//!   another project) waits for each person again; a narrowing one keeps each
//!   person's own approval.
//! * **No project means no project row.** A workflow without a project runs in
//!   `<data_dir>/workflows/<id>/`, a folder Bridge owns. `projects.path` is a
//!   real repository and stays one.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use bridge_protocol::messages as wire;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use uuid::Uuid;

use crate::workflow_schedule::Schedule;
use crate::BridgeError;

/// The version of the stored definition JSON.
pub const DEFINITION_SCHEMA_VERSION: i64 = 1;
pub const MAX_NAME_CHARS: usize = 80;
pub const MAX_INSTRUCTIONS_CHARS: usize = 20_000;
pub const MAX_EXPECTED_RESULT_CHARS: usize = 2_000;
/// The most steps one workflow runs.
pub const MAX_STEPS: usize = 5;
/// Why Bridge disabled a workflow whose project row or folder is gone.
pub const DISABLED_PROJECT_REMOVED: &str = "project_removed";
/// Why Bridge left a workflow turned off when it arrived from Bridge Cloud sync.
pub const DISABLED_SYNCED: &str = "synced";

/// The person on a signed-out Mac.
pub const LOCAL_PERSON: &str = "local";

/// Why an edit to a team or organization workflow was refused: this person's
/// role may not write to its owner. Stable text; clients may match on it.
pub const SHARED_READ_ONLY: &str =
    "This workflow is shared by a team and is read-only for you. Copy it to personal to change it.";
/// Why deleting a team or organization workflow here was refused.
pub const SHARED_NOT_DELETABLE: &str =
    "This workflow is shared by a team, so it cannot be deleted here. Turn it off, or leave the team.";

/// Who wrote a revision. Stored, so an approval can be traced to its origin.
/// (`always_allow` revisions exist in older stores; "always allow" is a grant
/// now and writes no revision.)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CreatedBy {
    User,
    DraftFromText,
    DraftFromSession,
}

impl CreatedBy {
    fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::DraftFromText => "draft_from_text",
            Self::DraftFromSession => "draft_from_session",
        }
    }
}

/// The person approving, allowing and answering on this Mac: the signed-in
/// Bridge account's WorkOS id; when signed out, the last person who signed in
/// here (signing out loses nothing); [`LOCAL_PERSON`] if nobody ever has.
pub fn current_person(db: &Connection) -> Result<String, BridgeError> {
    Ok(crate::bridge_account::acting_person_id(db)?.unwrap_or_else(|| LOCAL_PERSON.to_owned()))
}

/// Migration 128: approvals per `(revision, person)`, "always allow" grants
/// per `(workflow, person, tool)`, the person on each effect, and the owner
/// column a shared workflow will carry. Existing approvals and the current
/// revision's `always_allow` become the signed-in person's (or `local`'s), so
/// an upgrade keeps every workflow approved and every grant in force.
pub fn install_people(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS workflow_approvals (
            revision_id TEXT NOT NULL,
            person_id TEXT NOT NULL,
            approved_at TEXT NOT NULL,
            PRIMARY KEY (revision_id, person_id)
        );
        CREATE TABLE IF NOT EXISTS workflow_grants (
            workflow_id TEXT NOT NULL,
            person_id TEXT NOT NULL,
            tool_identity TEXT NOT NULL,
            granted_at TEXT NOT NULL,
            PRIMARY KEY (workflow_id, person_id, tool_identity)
        );",
    )?;
    crate::store::add_column_if_missing(transaction, "workflow_run_effects", "decided_by_person", "TEXT")?;
    crate::store::add_column_if_missing(transaction, "workflows", "cloud_owner_id", "TEXT")?;

    let person = current_person(transaction)?;
    transaction.execute(
        "INSERT OR IGNORE INTO workflow_approvals(revision_id, person_id, approved_at)
         SELECT id, ?1, approved_at FROM workflow_revisions WHERE approved_at IS NOT NULL",
        params![person],
    )?;
    // The definition is read as raw bytes: one stored as a blob, or as text
    // that is not UTF-8, must not fail the upgrade either.
    let current: Vec<(String, Vec<u8>)> = {
        let mut statement = transaction.prepare(
            "SELECT w.id, r.definition FROM workflows w JOIN workflow_revisions r ON r.id = w.current_revision_id",
        )?;
        let rows = statement
            .query_map([], |row| {
                let definition = row.get_ref(1)?.as_bytes_or_null().ok().flatten().map(<[u8]>::to_vec).unwrap_or_default();
                Ok((row.get(0)?, definition))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    let stamp = now();
    for (workflow_id, definition) in current {
        // Read loosely: a revision this version cannot parse keeps no grant
        // rather than failing the upgrade.
        let identities = serde_json::from_slice::<serde_json::Value>(&definition)
            .ok()
            .and_then(|value| value.get("alwaysAllow").cloned())
            .and_then(|value| serde_json::from_value::<Vec<String>>(value).ok())
            .unwrap_or_default();
        for identity in identities {
            transaction.execute(
                "INSERT OR IGNORE INTO workflow_grants(workflow_id, person_id, tool_identity, granted_at) VALUES(?1,?2,?3,?4)",
                params![workflow_id, person, identity, stamp],
            )?;
        }
    }
    Ok(())
}

/// Does `person` approve `revision_id`?
pub fn approved_by(db: &Connection, revision_id: &str, person: &str) -> Result<bool, BridgeError> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM workflow_approvals WHERE revision_id=?1 AND person_id=?2)",
        params![revision_id, person],
        |row| row.get(0),
    )?)
}

/// The tools `person` always allows for `workflow_id`, sorted.
pub fn grants_of(db: &Connection, workflow_id: &str, person: &str) -> Result<Vec<String>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT tool_identity FROM workflow_grants WHERE workflow_id=?1 AND person_id=?2 ORDER BY tool_identity",
    )?;
    let rows = statement
        .query_map(params![workflow_id, person], |row| row.get(0))?
        .collect::<Result<Vec<String>, _>>()?;
    Ok(rows)
}

/// Does `person` always allow `identity` for `workflow_id`?
pub fn has_grant(db: &Connection, workflow_id: &str, person: &str, identity: &str) -> Result<bool, BridgeError> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM workflow_grants WHERE workflow_id=?1 AND person_id=?2 AND tool_identity=?3)",
        params![workflow_id, person, identity],
        |row| row.get(0),
    )?)
}

/// Record that `person` always allows `identity` for `workflow_id`. Grants
/// nothing else: no approval, no revision. Returns whether it was new.
pub fn grant(db: &Connection, workflow_id: &str, person: &str, identity: &str) -> Result<bool, BridgeError> {
    let inserted = db.execute(
        "INSERT OR IGNORE INTO workflow_grants(workflow_id, person_id, tool_identity, granted_at) VALUES(?1,?2,?3,?4)",
        params![workflow_id, person, identity, now()],
    )?;
    Ok(inserted > 0)
}

/// Make `person`'s grants for `workflow_id` exactly `identities` (personal
/// sync: every copy belongs to the same person). Reports whether any tool was
/// added, which the caller treats as widening: a pull is not the person acting
/// here, so it never grants without their approval on this Mac.
pub(crate) fn replace_grants(db: &Connection, workflow_id: &str, person: &str, identities: &[String]) -> Result<GrantChange, BridgeError> {
    let current: BTreeSet<String> = grants_of(db, workflow_id, person)?.into_iter().collect();
    let wanted: BTreeSet<String> = identities.iter().cloned().collect();
    let mut change = GrantChange::default();
    for gone in current.difference(&wanted) {
        revoke(db, workflow_id, person, gone)?;
        change.removed = true;
    }
    for identity in wanted.difference(&current) {
        grant(db, workflow_id, person, identity)?;
        change.added = true;
    }
    Ok(change)
}

/// What [`replace_grants`] changed.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct GrantChange {
    pub added: bool,
    pub removed: bool,
}

/// Take back `person`'s "always allow" for `identity` on `workflow_id`.
/// Returns whether there was one.
pub fn revoke(db: &Connection, workflow_id: &str, person: &str, identity: &str) -> Result<bool, BridgeError> {
    let deleted = db.execute(
        "DELETE FROM workflow_grants WHERE workflow_id=?1 AND person_id=?2 AND tool_identity=?3",
        params![workflow_id, person, identity],
    )?;
    Ok(deleted > 0)
}

/// Does `definition` let `identity` write at all? Only an exact tool identity
/// on a server it grants writes ("ask"); a grant for any other tool means
/// nothing and is never kept.
pub fn allows_writes(definition: &wire::WorkflowDefinition, identity: &str) -> bool {
    grants_allow_writes(&definition.grants, identity)
}

fn grants_allow_writes(grants: &[wire::WorkflowGrant], identity: &str) -> bool {
    split_identity(identity).is_some_and(|(server, _)| {
        grants
            .iter()
            .any(|grant| wire_server_name(&grant.server) == server && grant.write == wire::WorkflowWriteAccess::Ask)
    })
}

/// The tools in `identities` that `definition` still lets write, each once,
/// in their order: what a pushed or pulled `always_allow` may carry.
pub(crate) fn writable_grants(definition: &wire::WorkflowDefinition, identities: &[String]) -> Vec<String> {
    writable_under(&definition.grants, identities)
}

/// [`writable_grants`] against connector grants alone.
pub(crate) fn writable_under(grants: &[wire::WorkflowGrant], identities: &[String]) -> Vec<String> {
    let mut seen = BTreeSet::new();
    identities
        .iter()
        .filter(|identity| grants_allow_writes(grants, identity) && seen.insert(identity.as_str()))
        .cloned()
        .collect()
}

/// Delete every person's grant on `workflow_id` for a tool `definition` no
/// longer lets write: a revision that takes a connector's write away takes
/// its "always allow" with it.
fn prune_grants(db: &Connection, workflow_id: &str, definition: &wire::WorkflowDefinition) -> Result<(), BridgeError> {
    let held: Vec<(String, String)> = {
        let mut statement = db.prepare("SELECT person_id, tool_identity FROM workflow_grants WHERE workflow_id=?1")?;
        let rows = statement
            .query_map(params![workflow_id], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    for (person, identity) in held {
        if !allows_writes(definition, &identity) {
            revoke(db, workflow_id, &person, &identity)?;
        }
    }
    Ok(())
}

/// Does `person` approve `workflow_id`'s current revision? A grant skips a
/// card only then, so one that arrived by sync waits for their approval here.
pub fn approves_current(db: &Connection, workflow_id: &str, person: &str) -> Result<bool, BridgeError> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM workflows w JOIN workflow_approvals a ON a.revision_id = w.current_revision_id
                       WHERE w.id=?1 AND a.person_id=?2)",
        params![workflow_id, person],
        |row| row.get(0),
    )?)
}

/// Lapse `person`'s approval of `revision_id`, and nobody else's.
fn lapse_approval(db: &Connection, revision_id: &str, person: &str) -> Result<(), BridgeError> {
    db.execute(
        "DELETE FROM workflow_approvals WHERE revision_id=?1 AND person_id=?2",
        params![revision_id, person],
    )?;
    Ok(())
}

/// `local`'s approvals and grants, given before anyone ever signed in on this
/// Mac, become the account's that signs in. Another person's rows are never
/// claimed: a second person signing in starts with none of their own.
pub fn claim_local(db: &Connection, person: &str) -> Result<(), BridgeError> {
    if person == LOCAL_PERSON {
        return Ok(());
    }
    db.execute(
        "INSERT OR IGNORE INTO workflow_approvals(revision_id, person_id, approved_at)
         SELECT revision_id, ?1, approved_at FROM workflow_approvals WHERE person_id=?2",
        params![person, LOCAL_PERSON],
    )?;
    db.execute("DELETE FROM workflow_approvals WHERE person_id=?1", params![LOCAL_PERSON])?;
    db.execute(
        "INSERT OR IGNORE INTO workflow_grants(workflow_id, person_id, tool_identity, granted_at)
         SELECT workflow_id, ?1, tool_identity, granted_at FROM workflow_grants WHERE person_id=?2",
        params![person, LOCAL_PERSON],
    )?;
    db.execute("DELETE FROM workflow_grants WHERE person_id=?1", params![LOCAL_PERSON])?;
    Ok(())
}

/// Copy every person's approval of `from` onto `to`: a revision that does not
/// widen keeps each person's own approval.
fn carry_approvals(db: &Connection, from: &str, to: &str) -> Result<(), BridgeError> {
    db.execute(
        "INSERT OR IGNORE INTO workflow_approvals(revision_id, person_id, approved_at)
         SELECT ?2, person_id, approved_at FROM workflow_approvals WHERE revision_id=?1",
        params![from, to],
    )?;
    Ok(())
}

/// A definition as stored from now on: "always allow" lives in grants.
fn without_always_allow(definition: &wire::WorkflowDefinition) -> wire::WorkflowDefinition {
    wire::WorkflowDefinition { always_allow: Vec::new(), ..definition.clone() }
}

/// Installs the workflow tables. Runs as one schema migration.
pub fn install_store(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS workflows (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            project_id TEXT,
            enabled INTEGER NOT NULL DEFAULT 1,
            disabled_reason TEXT,
            current_revision_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_workflows_project ON workflows(project_id);
        CREATE TABLE IF NOT EXISTS workflow_revisions (
            id TEXT PRIMARY KEY,
            workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
            revision INTEGER NOT NULL,
            schema_version INTEGER NOT NULL,
            definition TEXT NOT NULL,
            digest TEXT NOT NULL,
            approved_at TEXT,
            created_by TEXT NOT NULL
                CHECK (created_by IN ('user','draft_from_text','draft_from_session','always_allow')),
            created_at TEXT NOT NULL,
            UNIQUE(workflow_id, revision)
        );
        CREATE TABLE IF NOT EXISTS workflow_runs (
            id TEXT PRIMARY KEY,
            workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
            revision_id TEXT NOT NULL,
            trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('manual','schedule','catch_up')),
            occasion TEXT NOT NULL,
            idempotency_key TEXT NOT NULL UNIQUE,
            missed_slots INTEGER NOT NULL DEFAULT 0,
            dry_run INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL CHECK (status IN (
                'queued','waiting_quota','running','waiting_approval',
                'succeeded','unverified','failed','cancelled','skipped')),
            failure_code TEXT,
            summary TEXT,
            session_id TEXT,
            lease_owner TEXT,
            lease_expires_at TEXT,
            quota_unknown INTEGER NOT NULL DEFAULT 0,
            cost_microusd INTEGER,
            tokens INTEGER,
            unread INTEGER NOT NULL DEFAULT 1,
            scheduled_for TEXT,
            started_at TEXT,
            finished_at TEXT,
            created_at TEXT NOT NULL,
            CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL))
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_runs_one_active ON workflow_runs(workflow_id)
            WHERE status IN ('queued','waiting_quota','running','waiting_approval');
        CREATE INDEX IF NOT EXISTS idx_workflow_runs_recent ON workflow_runs(workflow_id, created_at);
        CREATE TABLE IF NOT EXISTS workflow_run_effects (
            id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
            effect_key TEXT NOT NULL UNIQUE,
            tool_identity TEXT NOT NULL,
            arguments_digest TEXT NOT NULL,
            decision TEXT NOT NULL CHECK (decision IN (
                'previewed','approved','always_allowed','declined','executed','failed')),
            preview TEXT,
            decided_by TEXT,
            created_at TEXT NOT NULL,
            executed_at TEXT
        );",
    )?;
    Ok(())
}

/// The private folder a workflow with no project runs in.
pub fn workflow_home(data_dir: &Path, workflow_id: &str) -> PathBuf {
    data_dir.join("workflows").join(workflow_id)
}

// --- validation ---------------------------------------------------------------

/// What one registered adapter offers, as validation needs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdapterFacts {
    pub id: String,
    /// Empty when the catalog is discovered at run time; then any non-empty
    /// model name is accepted.
    pub models: Vec<String>,
}

/// Everything validation needs that is not in the definition. Built by the
/// API layer from the adapter registry and the harness's configuration, so the
/// rules here stay pure and testable without spawning anything.
#[derive(Debug, Clone, Default)]
pub struct ValidationContext {
    pub adapters: Vec<AdapterFacts>,
    /// Connector servers the harness's own configuration holds.
    pub servers: BTreeSet<String>,
    /// Why `servers` cannot be trusted right now (the probe failed), if so.
    pub servers_unknown: Option<String>,
    /// The organizations the signed-in person administers, from the cached
    /// owner list: what an action step may write insights for.
    pub org_admin: BTreeMap<String, OrgAdmin>,
}

/// What a person administers in one organization.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrgAdmin {
    /// An org owner or org admin: the organization and everything in it.
    Org,
    /// A team admin of these teams (owner ids) only.
    Teams(BTreeSet<String>),
}

/// The organizations `person_id` administers, from the cached owner list. A
/// team admin administers every team under theirs too, as Bridge Cloud reads
/// a subtree.
pub fn org_admin_of(db: &Connection, person_id: &str) -> Result<BTreeMap<String, OrgAdmin>, BridgeError> {
    let owners = crate::cloud_sync::store::list_owners(db, person_id)?;
    let mut admin = BTreeMap::new();
    for owner in owners.iter().cloned() {
        match (owner.kind.as_str(), owner.role.as_str()) {
            // An organization's owner id is not its organization id.
            ("org", "org_owner" | "org_admin") => {
                let Some(org_id) = owner.org_id else { continue };
                admin.insert(org_id, OrgAdmin::Org);
            }
            ("team", "team_admin") => {
                let Some(org_id) = owner.org_id else { continue };
                match admin.entry(org_id).or_insert_with(|| OrgAdmin::Teams(BTreeSet::new())) {
                    OrgAdmin::Teams(teams) => {
                        teams.insert(owner.owner_id);
                    }
                    OrgAdmin::Org => {}
                }
            }
            _ => {}
        }
    }
    let parent: BTreeMap<&str, &str> =
        owners.iter().filter(|owner| owner.kind == "team").filter_map(|owner| Some((owner.owner_id.as_str(), owner.parent_owner_id.as_deref()?))).collect();
    for teams in admin.values_mut() {
        let OrgAdmin::Teams(teams) = teams else { continue };
        let under: Vec<String> = parent
            .keys()
            .filter(|team| {
                // Up the cached tree, bounded so a cycle cannot loop.
                let mut at = **team;
                (0..=parent.len()).any(|_| {
                    let found = teams.contains(at);
                    at = parent.get(at).copied().unwrap_or(at);
                    found
                })
            })
            .map(|team| (*team).to_owned())
            .collect();
        teams.extend(under);
    }
    Ok(admin)
}

/// Does this definition need an adapter that enforces exact tool identities?
/// Every workflow must deny ungranted connectors, including worktree runs.
pub fn needs_identity_enforcement(_definition: &wire::WorkflowDefinition) -> bool {
    true
}

/// The granted servers step `index` may use: its own list, or every grant.
pub fn step_servers(definition: &wire::WorkflowDefinition, index: usize) -> Vec<String> {
    match definition.steps.get(index).and_then(|step| step.servers.as_ref()) {
        Some(servers) => servers.clone(),
        None => definition.grants.iter().map(|grant| grant.server.clone()).collect(),
    }
}

/// Which files step `index` works on: its own choice, or the workflow's.
pub fn step_files(definition: &wire::WorkflowDefinition, index: usize) -> wire::WorkflowFiles {
    definition.steps.get(index).and_then(|step| step.files).unwrap_or(definition.files)
}

/// May `harness` run a worktree step? Claude enforces exact identities; Codex
/// launches a workflow step with every connector turned off and checks it
/// (`tool_selection::ToolLaunch::connectors_off`). No other adapter can yet.
pub fn worktree_step_allowed(harness: &str) -> Result<(), String> {
    if harness == "codex" {
        return Ok(());
    }
    crate::briefing_policy::adapter_may_brief(harness).map(|_| ()).map_err(|refusal| refusal.reason())
}

/// May `harness` run a step that uses connectors, or no files at all? Only an
/// adapter that enforces exact tool identities.
pub fn connector_step_allowed(harness: &str) -> Result<(), String> {
    crate::briefing_policy::adapter_may_brief(harness).map(|_| ()).map_err(|refusal| refusal.reason())
}

/// One step's agent, model and instructions. `label` names the step in a
/// multi-step workflow ("Step 2: "), and is empty in a single-step one.
fn validate_step(step: &wire::WorkflowStep, label: &str, context: &ValidationContext) -> Result<(), String> {
    let harness = step.harness.as_str();
    let Some(adapter) = context.adapters.iter().find(|adapter| adapter.id == harness) else {
        return Err(format!("{label}`{harness}` is not a registered agent"));
    };
    let model = step.model.trim();
    if model.is_empty() {
        return Err(format!("{label}Choose a model for the workflow's agent"));
    }
    if !adapter.models.is_empty() && !adapter.models.iter().any(|known| known == model) {
        return Err(format!("{label}`{model}` is not a model `{harness}` offers"));
    }
    if step.effort.as_deref().is_some_and(|effort| effort.trim().is_empty()) {
        return Err(format!("{label}An effort, when set, cannot be empty"));
    }
    if let Some(action) = &step.action {
        // Empty, so an older build that ignores the action refuses the step.
        if !step.instructions.is_empty() {
            return Err(format!("{label}A step that writes an organization insight takes no instructions"));
        }
        return validate_action(action, label, context);
    }
    let instructions = step.instructions.trim();
    if instructions.is_empty() {
        return Err(format!("{label}Tell the workflow what to do"));
    }
    if instructions.chars().count() > MAX_INSTRUCTIONS_CHARS {
        return Err(format!("{label}Instructions are at most {MAX_INSTRUCTIONS_CHARS} characters"));
    }
    Ok(())
}

/// An action step writes only what its person administers (W2). Bridge
/// Cloud checks again when the step runs.
fn validate_action(action: &wire::WorkflowStepAction, label: &str, context: &ValidationContext) -> Result<(), String> {
    let wire::WorkflowStepAction::OrgInsight { org_id, scope } = action;
    // Every role: an id Bridge Cloud would refuse is refused here.
    crate::org_insights::scope_key(scope, String::new).map_err(|reason| format!("{label}{reason}"))?;
    let Some(admin) = context.org_admin.get(org_id) else {
        return Err(format!("{label}You do not administer that organization, so this step cannot write its insights"));
    };
    match (scope, admin) {
        (_, OrgAdmin::Org) | (wire::OrgInsightScope::Person { .. }, OrgAdmin::Teams(_)) => Ok(()),
        (wire::OrgInsightScope::Team { team_id }, OrgAdmin::Teams(teams)) if teams.contains(team_id) => Ok(()),
        (wire::OrgInsightScope::Team { .. }, OrgAdmin::Teams(_)) => Err(format!("{label}You do not administer that team")),
        (wire::OrgInsightScope::Org, OrgAdmin::Teams(_)) => {
            Err(format!("{label}Only the organization's owners and admins can write its organization insight"))
        }
    }
}

/// What each step may touch: its servers are grants, a worktree step has no
/// connectors, and its agent can be held to what it was given.
fn validate_step_authority(definition: &wire::WorkflowDefinition) -> Result<(), String> {
    let single = definition.steps.len() == 1;
    let granted: BTreeSet<&str> = definition.grants.iter().map(|grant| grant.server.as_str()).collect();
    let mut used = BTreeSet::new();
    let mut any_worktree = false;
    for (index, step) in definition.steps.iter().enumerate() {
        let label = if single { String::new() } else { format!("Step {}: ", index + 1) };
        let harness = step.harness.as_str();
        if let Some(servers) = &step.servers {
            let mut seen = BTreeSet::new();
            for server in servers {
                if !granted.contains(server.as_str()) {
                    return Err(format!("{label}it uses `{server}`, which the workflow does not grant"));
                }
                if !seen.insert(server.as_str()) {
                    return Err(format!("{label}`{server}` is listed twice"));
                }
            }
        }
        let servers = step_servers(definition, index);
        used.extend(servers.clone());
        let files = step_files(definition, index);
        if step.action.is_some() {
            if !definition.grants.is_empty() {
                return Err("A workflow that writes an organization insight grants no connectors".into());
            }
            if files == wire::WorkflowFiles::Worktree {
                return Err(format!("{label}a step that writes an organization insight uses no files"));
            }
            // Nor does any other step: the workflow keeps no worktree at all.
            if definition.files == wire::WorkflowFiles::Worktree || definition.steps.iter().any(|other| other.files == Some(wire::WorkflowFiles::Worktree)) {
                return Err("A workflow that writes an organization insight uses no worktree".into());
            }
        }
        if files == wire::WorkflowFiles::Worktree {
            any_worktree = true;
            if !servers.is_empty() {
                return Err(if single {
                    "A worktree workflow uses no connectors for now; remove the connectors or turn file access off".into()
                } else {
                    format!("{label}a step that works in the worktree uses no connectors for now")
                });
            }
            if needs_identity_enforcement(definition) {
                worktree_step_allowed(harness).map_err(|reason| format!("{label}`{harness}` cannot run this workflow: {reason}"))?;
            }
        } else if needs_identity_enforcement(definition) {
            connector_step_allowed(harness).map_err(|reason| format!("{label}`{harness}` cannot run this workflow: {reason}"))?;
        }
    }
    if let Some(unused) = granted.iter().find(|server| !used.contains(**server)) {
        return Err(format!("`{unused}` is granted, but no step uses it"));
    }
    if definition.files == wire::WorkflowFiles::Worktree && !any_worktree {
        return Err("No step works in the worktree; turn file access off".into());
    }
    if definition.files == wire::WorkflowFiles::None && any_worktree {
        return Err("A step works in the worktree; turn file access on for the workflow".into());
    }
    Ok(())
}

/// The authority. A client may pre-empt an obvious mistake; this decides.
pub fn validate(definition: &wire::WorkflowDefinition, context: &ValidationContext) -> Result<(), String> {
    let name = definition.name.trim();
    if name.is_empty() {
        return Err("A workflow needs a name".into());
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(format!("A workflow name is at most {MAX_NAME_CHARS} characters"));
    }

    if definition.steps.is_empty() {
        return Err("A workflow needs at least one step".into());
    }
    if definition.steps.len() > MAX_STEPS {
        return Err(format!("A workflow has at most {MAX_STEPS} steps; this one has {}", definition.steps.len()));
    }
    let single = definition.steps.len() == 1;
    for (index, step) in definition.steps.iter().enumerate() {
        let label = if single { String::new() } else { format!("Step {}: ", index + 1) };
        validate_step(step, &label, context)?;
    }

    if definition.files == wire::WorkflowFiles::Worktree && definition.project_id.is_none() {
        return Err("A worktree needs a project; choose one or turn file access off".into());
    }

    if let wire::WorkflowTrigger::Schedule { cron, timezone } = &definition.trigger {
        Schedule::parse(cron, timezone)?;
    }
    if let Some(event) = crate::workflow_events::EventTrigger::of(&definition.trigger) {
        crate::workflow_events::validate(&event)?;
    }
    validate_budget(&definition.budget)?;

    let mut servers = BTreeSet::new();
    let mut wire_names = BTreeSet::new();
    for grant in &definition.grants {
        let server = grant.server.trim();
        if server.is_empty() || server != grant.server {
            return Err("A connector grant needs a server id with no surrounding spaces".into());
        }
        if !servers.insert(server) {
            return Err(format!("`{server}` is granted twice"));
        }
        if !grant.read && grant.write == wire::WorkflowWriteAccess::Never {
            return Err(format!("The grant for `{server}` allows nothing; remove it instead"));
        }
        if let Some(problem) = &context.servers_unknown {
            return Err(format!("Bridge could not check Claude's connectors just now ({problem}). Try again in a moment."));
        }
        if !context.servers.contains(server) {
            return Err(format!("`{server}` is not a connector Claude is configured with"));
        }
        // Tools are matched by the server's name inside `mcp__<server>__<tool>`.
        // Two servers that spell the same there would share one grant.
        if !wire_names.insert(wire_server_name(server)) {
            return Err(format!("`{server}` has the same tool prefix as another granted connector; grant one of them"));
        }
    }

    let mut always = BTreeSet::new();
    for identity in &definition.always_allow {
        let Some((server, _tool)) = split_identity(identity) else {
            return Err(format!("`{identity}` is not an exact tool identity (mcp__<server>__<tool>)"));
        };
        let writable = definition
            .grants
            .iter()
            .any(|grant| wire_server_name(&grant.server) == server && grant.write == wire::WorkflowWriteAccess::Ask);
        if !writable {
            return Err(format!("`{identity}` is always allowed, but `{server}` is not granted writes"));
        }
        if !always.insert(identity.as_str()) {
            return Err(format!("`{identity}` is always allowed twice"));
        }
    }

    if definition.expected_result.chars().count() > MAX_EXPECTED_RESULT_CHARS {
        return Err(format!("The expected result is at most {MAX_EXPECTED_RESULT_CHARS} characters"));
    }
    validate_step_authority(definition)
}

const MIN_WALL_SECONDS: i64 = 60;
const MAX_WALL_SECONDS: i64 = 3600;
const MAX_TURNS_CEILING: i64 = 64;
const MAX_TOOL_CALLS_CEILING: i64 = 256;

/// Hard bounds on what one unattended run may be given.
pub(crate) fn validate_budget(budget: &wire::RunLimits) -> Result<(), String> {
    if !(MIN_WALL_SECONDS..=MAX_WALL_SECONDS).contains(&budget.max_wall_seconds) {
        return Err(format!("A run's time limit is between {MIN_WALL_SECONDS} and {MAX_WALL_SECONDS} seconds"));
    }
    if !(1..=MAX_TURNS_CEILING).contains(&budget.max_turns) {
        return Err(format!("A run's turn limit is between 1 and {MAX_TURNS_CEILING}"));
    }
    if !(1..=MAX_TOOL_CALLS_CEILING).contains(&budget.max_tool_calls) {
        return Err(format!("A run's tool-call limit is between 1 and {MAX_TOOL_CALLS_CEILING}"));
    }
    if budget.max_output_tokens.is_some_and(|tokens| tokens <= 0) {
        return Err("A token ceiling, when set, is positive".into());
    }
    if budget.cost_ceiling_microusd.is_some_and(|cost| cost <= 0) {
        return Err("A cost ceiling, when set, is positive".into());
    }
    Ok(())
}

/// The server segment a harness uses in tool names for a configured server:
/// anything outside `[A-Za-z0-9_-]` becomes `_` (`claude.ai Slack` is
/// `claude_ai_Slack` in `mcp__claude_ai_Slack__slack_read_thread`).
pub fn wire_server_name(server: &str) -> String {
    server
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect()
}

/// Split `mcp__<server>__<tool>`, the form the harness names connector tools.
///
/// Any non-empty tool name, including `getJiraIssue`: an identity is matched
/// exactly, so its case changes nothing about what it admits. Whether a name
/// is a read is [`tool_class`]'s question, and that fails closed.
pub fn split_identity(identity: &str) -> Option<(&str, &str)> {
    let rest = identity.strip_prefix("mcp__")?;
    let (server, tool) = rest.split_once("__")?;
    (!server.is_empty() && !tool.is_empty()).then_some((server, tool))
}

/// Whether a tool call reads or may change something.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolClass {
    Read,
    Write,
}

/// Classify a tool by name with the briefing read-verb vocabulary. Anything
/// that is not recognisably a read is a write: fail closed.
pub fn tool_class(identity: &str) -> ToolClass {
    match split_identity(identity) {
        Some((_, tool)) if crate::briefing_policy::is_read_tool_name(tool) => ToolClass::Read,
        _ => ToolClass::Write,
    }
}

/// Does `next` let the workflow touch anything `previous` did not?
pub fn widens(previous: &wire::WorkflowDefinition, next: &wire::WorkflowDefinition) -> bool {
    if previous.project_id != next.project_id {
        return true;
    }
    // Another agent anywhere, or a step added or removed: a new agent run
    // with the workflow's authority.
    let agents = |definition: &wire::WorkflowDefinition| definition.steps.iter().map(|step| step.harness.clone()).collect::<Vec<_>>();
    if agents(previous) != agents(next) {
        return true;
    }
    if previous.files == wire::WorkflowFiles::None && next.files == wire::WorkflowFiles::Worktree {
        return true;
    }
    // Each step keeps to what it had: a step that gains a server, or moves
    // into the worktree, touches more.
    for index in 0..next.steps.len() {
        let before: BTreeSet<String> = step_servers(previous, index).into_iter().collect();
        if step_servers(next, index).iter().any(|server| !before.contains(server)) {
            return true;
        }
        if step_files(previous, index) == wire::WorkflowFiles::None && step_files(next, index) == wire::WorkflowFiles::Worktree {
            return true;
        }
    }
    // An event trigger starts runs from what other people write: turning one
    // on, or pointing it at another event, repository, channel or sender,
    // needs a person's approval. A batch schedule only changes when it runs.
    let listens = |definition: &wire::WorkflowDefinition| {
        crate::workflow_events::EventTrigger::of(&definition.trigger)
            .map(|event| (event.event, event.repo.map(str::to_lowercase), event.channel.map(str::to_lowercase), event.from.map(str::to_lowercase)))
    };
    if let Some(next_listens) = listens(next) {
        if listens(previous).as_ref() != Some(&next_listens) {
            return true;
        }
    }
    let grant_widens = next.grants.iter().any(|grant| {
        match previous.grants.iter().find(|old| old.server == grant.server) {
            None => true,
            Some(old) => {
                (grant.read && !old.read)
                    || (grant.write == wire::WorkflowWriteAccess::Ask && old.write == wire::WorkflowWriteAccess::Never)
            }
        }
    });
    // "Always allow" is a person's grant, not part of the definition: it
    // never widens a revision.
    grant_widens
}

// --- connectors and cost -------------------------------------------------------------

/// Each granted connector's state, from Claude's cached configuration.
/// `None` means Bridge has not been able to ask yet.
pub fn connector_states(
    definition: &wire::WorkflowDefinition,
    configuration: Option<&crate::marketplace::ClaudeSdkConfiguration>,
) -> Vec<wire::WorkflowConnectorStatus> {
    // A probe that failed lists nothing: absent is not missing, it is unknown,
    // and an unknown account connector must not fail a run before it starts (R5).
    let configuration = configuration.filter(|configuration| crate::marketplace::connector_answer_problem(configuration).is_none());
    definition
        .grants
        .iter()
        .map(|grant| wire::WorkflowConnectorStatus {
            server: grant.server.clone(),
            state: match configuration.map(|configuration| configuration.connector_health.get(&grant.server)) {
                None => wire::WorkflowConnectorState::Unknown,
                Some(None) => wire::WorkflowConnectorState::Missing,
                Some(Some(Some(true))) => wire::WorkflowConnectorState::Connected,
                Some(Some(Some(false))) => wire::WorkflowConnectorState::NeedsSignIn,
                Some(Some(None)) => wire::WorkflowConnectorState::Unknown,
            },
        })
        .collect()
}

/// The display name of a connector key: `claude.ai Slack` is `Slack`.
pub fn connector_label(server: &str) -> &str {
    server.strip_prefix("claude.ai ").unwrap_or(server)
}

/// Whether `server` is one of the account's connectors, which the Claude
/// sidecar waits for before a run's first turn.
pub fn is_account_connector(server: &str) -> bool {
    server.starts_with("claude.ai ")
}

/// Why a run cannot reach a granted connector: Claude already says so, or
/// Bridge cannot tell and nothing later would.
///
/// `None` lets the run start. An account connector that is not known yet
/// proceeds, because the sidecar waits for it and ends the run itself when it
/// never connects. It waits for no other server, so an unknown one would be
/// left out of the run in silence.
pub fn unavailable_summary(
    definition: &wire::WorkflowDefinition,
    configuration: Option<&crate::marketplace::ClaudeSdkConfiguration>,
) -> Option<String> {
    let states = connector_states(definition, configuration);
    let blocked: Vec<String> = states
        .iter()
        .filter_map(|status| match status.state {
            wire::WorkflowConnectorState::NeedsSignIn => Some(format!("{} needs you to sign in again", connector_label(&status.server))),
            wire::WorkflowConnectorState::Missing => Some(format!("{} is no longer connected", connector_label(&status.server))),
            _ => None,
        })
        .collect();
    if !blocked.is_empty() {
        return Some(format!("{} in Claude. Reconnect it, then run again.", blocked.join(", and ")));
    }
    let unchecked: Vec<&str> = states
        .iter()
        .filter(|status| status.state == wire::WorkflowConnectorState::Unknown && !is_account_connector(&status.server))
        .map(|status| status.server.as_str())
        .collect();
    if unchecked.is_empty() {
        return None;
    }
    let problem = configuration
        .and_then(crate::marketplace::connector_answer_problem)
        .map(|problem| format!(" ({problem})"))
        .unwrap_or_default();
    Some(format!("Bridge could not check {} on this machine{problem}, so the run did not start.", unchecked.join(" and ")))
}

/// How many recent runs the average cost is taken over.
const COST_SAMPLE: i64 = 10;

/// The mean cost of a workflow's last finished, non-dry runs with a known
/// cost, and that mean times its expected runs in the next 30 days.
pub fn cost_estimates(db: &Connection, workflow: &wire::Workflow, now: chrono::DateTime<Utc>) -> Result<(Option<i64>, Option<i64>), BridgeError> {
    let average: Option<f64> = db.query_row(
        "SELECT AVG(cost_microusd) FROM (SELECT cost_microusd FROM workflow_runs
           WHERE workflow_id=?1 AND dry_run=0 AND cost_microusd IS NOT NULL
             AND status IN ('succeeded','unverified','failed','cancelled')
           ORDER BY created_at DESC LIMIT ?2)",
        params![workflow.id, COST_SAMPLE],
        |row| row.get(0),
    )?;
    let Some(average) = average else { return Ok((None, None)) };
    let runs = match &workflow.definition.trigger {
        wire::WorkflowTrigger::Schedule { cron, timezone } => Schedule::parse(cron, timezone)
            .map(|schedule| schedule.fires_between(now, now + chrono::Duration::days(30), 10_000).len() as f64)
            .unwrap_or(0.0),
        _ => db.query_row(
            "SELECT COUNT(*) FROM workflow_runs WHERE workflow_id=?1 AND dry_run=0 AND status<>'skipped' AND created_at >= ?2",
            params![workflow.id, crate::workflow_trigger::stamp(now - chrono::Duration::days(30))],
            |row| row.get::<_, i64>(0),
        )? as f64,
    };
    Ok((Some(average.round() as i64), Some((average * runs).round() as i64)))
}

// --- store ---------------------------------------------------------------------

fn now() -> String {
    Utc::now().to_rfc3339()
}

/// Canonical SHA-256 digest of a workflow definition.
pub fn definition_digest(definition: &wire::WorkflowDefinition) -> Result<String, BridgeError> {
    let value = serde_json::to_value(definition).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    Ok(crate::usage_import::sha256_hex(&crate::connector_family::canonical_json(&value)))
}

fn project_exists(db: &Connection, project_id: &str) -> Result<bool, BridgeError> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?1)",
        params![project_id],
        |row| row.get(0),
    )?)
}

fn project_path(db: &Connection, project_id: &str) -> Result<Option<PathBuf>, BridgeError> {
    let path: Option<String> = db
        .query_row("SELECT path FROM projects WHERE id=?1", params![project_id], |row| row.get(0))
        .optional()?;
    Ok(path.map(PathBuf::from))
}

fn taken_repo_file_paths(db: &Connection, project_id: &str, exclude_workflow_id: &str) -> Result<BTreeSet<String>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT repo_file_path FROM workflows
         WHERE project_id=?1 AND id<>?2 AND repo_file_path IS NOT NULL",
    )?;
    let paths = statement
        .query_map(params![project_id, exclude_workflow_id], |row| row.get::<_, String>(0))?
        .collect::<Result<BTreeSet<_>, _>>()?;
    Ok(paths)
}

/// Best effort: the workflow change already happened, so a file that cannot be
/// removed is reported in the log rather than failing it.
fn remove_exported_file(workflow_id: &str, root: &Path, relative: &str) {
    if let Err(error) = crate::workflow_repo_file::remove_file(root, relative) {
        eprintln!("[bridge] workflow {workflow_id} left {relative} in {}: {error}", root.display());
    }
}

/// The checkout and relative path of the file a project workflow exported, if
/// it has one. Read before the row changes, removed after.
fn exported_file(db: &Connection, workflow_id: &str) -> Result<Option<(PathBuf, String)>, BridgeError> {
    let row: Option<(Option<String>, Option<String>)> = db
        .query_row(
            "SELECT project_id, repo_file_path FROM workflows WHERE id=?1",
            params![workflow_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((Some(project_id), Some(relative))) = row else {
        return Ok(None);
    };
    Ok(project_path(db, &project_id)?.map(|root| (root, relative)))
}

fn export_repo_file_after_save(
    db: &Connection,
    workflow_id: &str,
    old_project_id: Option<&str>,
    old_repo_file_path: Option<&str>,
    definition: &wire::WorkflowDefinition,
) -> Result<(), BridgeError> {
    let remove_old = |old_pid: &str, old_rel: &str| {
        if let Ok(Some(old_root)) = project_path(db, old_pid) {
            remove_exported_file(workflow_id, &old_root, old_rel);
        }
    };

    let Some(new_pid) = definition.project_id.as_deref() else {
        if let (Some(old_pid), Some(old_rel)) = (old_project_id, old_repo_file_path) {
            remove_old(old_pid, old_rel);
        }
        db.execute(
            "UPDATE workflows SET repo_file_path=NULL, repo_file_error=NULL WHERE id=?1",
            params![workflow_id],
        )?;
        return Ok(());
    };

    let same_project = old_project_id == Some(new_pid);
    if !same_project {
        if let (Some(old_pid), Some(old_rel)) = (old_project_id, old_repo_file_path) {
            remove_old(old_pid, old_rel);
        }
    }

    let Some(root) = project_path(db, new_pid)? else {
        let kept_path = same_project.then_some(old_repo_file_path).flatten();
        db.execute(
            "UPDATE workflows SET repo_file_path=?2, repo_file_error=?3 WHERE id=?1",
            params![workflow_id, kept_path, format!("project {new_pid} has no checkout path")],
        )?;
        return Ok(());
    };

    let existing_valid = same_project
        .then_some(old_repo_file_path)
        .flatten()
        .filter(|rel| crate::workflow_repo_file::validate_relative_path(rel).is_ok());

    let (target_rel, reused_existing) = match existing_valid {
        Some(rel) => (rel.to_owned(), true),
        None => {
            let taken = taken_repo_file_paths(db, new_pid, workflow_id)?;
            (crate::workflow_repo_file::choose_relative_path(&root, workflow_id, &definition.name, &taken), false)
        }
    };

    let outcome = crate::workflow_repo_file::render(definition)
        .and_then(|rendered| crate::workflow_repo_file::write_file(&root, &target_rel, &rendered));

    match outcome {
        Ok(_) => {
            db.execute(
                "UPDATE workflows SET repo_file_path=?2, repo_file_error=NULL WHERE id=?1",
                params![workflow_id, target_rel],
            )?;
        }
        Err(error) => {
            let stored_path = reused_existing.then_some(target_rel.as_str());
            db.execute(
                "UPDATE workflows SET repo_file_path=?2, repo_file_error=?3 WHERE id=?1",
                params![workflow_id, stored_path, error.to_string()],
            )?;
        }
    }
    Ok(())
}

struct Row {
    id: String,
    enabled: bool,
    disabled_reason: Option<String>,
    revision_id: String,
    revision: i64,
    approved_at: Option<String>,
    definition: String,
    created_at: String,
    updated_at: String,
    repo_file_path: Option<String>,
    repo_file_error: Option<String>,
    cloud_owner_id: Option<String>,
}

/// `?1` is the current person: `approved_at` is theirs.
const SELECT_WORKFLOW: &str = "SELECT w.id, w.enabled, w.disabled_reason, r.id, r.revision, a.approved_at,
        r.definition, w.created_at, w.updated_at, w.repo_file_path, w.repo_file_error, w.cloud_owner_id
     FROM workflows w JOIN workflow_revisions r ON r.id = w.current_revision_id
     LEFT JOIN workflow_approvals a ON a.revision_id = r.id AND a.person_id = ?1";

/// Whether the workflow `w` is there for whoever uses this Mac now: a
/// personal one always; a team's or organization's only while someone is
/// signed in and their cached owner list (`sync_owners`, from their last
/// `/v1/me`) holds its owner. Signed out, or with another person signed in,
/// a shared copy cannot be read, run or copied, though its rows stay.
pub(crate) const VISIBLE: &str = "(w.cloud_owner_id IS NULL OR EXISTS(
        SELECT 1 FROM sync_owners o JOIN bridge_account b ON b.id = 1 AND o.person_id = b.user_id
        WHERE o.owner_id = w.cloud_owner_id))";

fn read_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Row> {
    Ok(Row {
        id: row.get(0)?,
        enabled: row.get(1)?,
        disabled_reason: row.get(2)?,
        revision_id: row.get(3)?,
        revision: row.get(4)?,
        approved_at: row.get(5)?,
        definition: row.get(6)?,
        created_at: row.get(7)?,
        updated_at: row.get(8)?,
        repo_file_path: row.get(9)?,
        repo_file_error: row.get(10)?,
        cloud_owner_id: row.get(11)?,
    })
}

/// The team or organization a shared workflow comes from, named as this
/// person's last `/v1/me` listed it; the mirrored record's kind and the bare
/// id when that list no longer has it.
fn owner_of(db: &Connection, person: &str, owner_id: &str) -> Result<wire::WorkflowOwner, BridgeError> {
    if let Some(owner) = crate::cloud_sync::store::owner_by_id(db, person, owner_id)? {
        return Ok(wire::WorkflowOwner { id: owner.owner_id, kind: owner.kind, name: owner.name });
    }
    let kind: Option<String> = db
        .query_row(
            "SELECT owner_kind FROM sync_shared_records WHERE owner_id=?1 LIMIT 1",
            params![owner_id],
            |row| row.get(0),
        )
        .optional()?;
    // Never the bare id as a name: the badge reads "Team" or "Org" alone.
    Ok(wire::WorkflowOwner { id: owner_id.to_owned(), kind: kind.unwrap_or_else(|| "team".into()), name: String::new() })
}

/// Who owns a workflow, and whether `person` may not change its definition:
/// their own they always may; a shared one only when their role may write to
/// its owner.
fn ownership(db: &Connection, person: &str, cloud_owner_id: Option<&str>) -> Result<(Option<wire::WorkflowOwner>, bool), BridgeError> {
    match cloud_owner_id {
        None => Ok((None, false)),
        Some(owner_id) => {
            let writable = crate::cloud_sync::store::can_write_owner(db, person, owner_id)?;
            Ok((Some(owner_of(db, person, owner_id)?), !writable))
        }
    }
}

/// The team or organization owner of a shared workflow, `None` for a personal
/// one or one that does not exist.
pub fn cloud_owner(db: &Connection, workflow_id: &str) -> Result<Option<String>, BridgeError> {
    Ok(db
        .query_row("SELECT cloud_owner_id FROM workflows WHERE id=?1", params![workflow_id], |row| row.get(0))
        .optional()?
        .flatten())
}

fn into_workflow(db: &Connection, person: &str, row: Row) -> Result<wire::Workflow, BridgeError> {
    let definition: wire::WorkflowDefinition = serde_json::from_str(&row.definition)
        .map_err(|error| BridgeError::Invalid(format!("stored workflow {} is unreadable: {error}", row.id)))?;
    let approved = row.approved_at.is_some();
    let my_always_allow = grants_of(db, &row.id, person)?;
    let (owner, read_only) = ownership(db, person, row.cloud_owner_id.as_deref())?;
    Ok(wire::Workflow {
        id: row.id,
        enabled: row.enabled,
        disabled_reason: row.disabled_reason,
        revision_id: row.revision_id,
        revision: row.revision,
        approved,
        approved_at: row.approved_at,
        definition,
        created_at: row.created_at,
        updated_at: row.updated_at,
        repo_file_path: row.repo_file_path,
        repo_file_error: row.repo_file_error,
        approved_by_me: Some(approved),
        my_always_allow: Some(my_always_allow),
        owner,
        read_only: Some(read_only),
    })
}

/// One workflow at its current revision, as the current person sees it, or `None`.
pub fn get(db: &Connection, workflow_id: &str) -> Result<Option<wire::Workflow>, BridgeError> {
    let person = current_person(db)?;
    get_for(db, workflow_id, &person)
}

/// One workflow at its current revision, as `person` sees it, or `None`,
/// also when it is a shared copy that is not [`VISIBLE`] now.
pub fn get_for(db: &Connection, workflow_id: &str, person: &str) -> Result<Option<wire::Workflow>, BridgeError> {
    let row = db
        .query_row(&format!("{SELECT_WORKFLOW} WHERE w.id=?2 AND {VISIBLE}"), params![person, workflow_id], read_row)
        .optional()?;
    row.map(|row| into_workflow(db, person, row)).transpose()
}

/// One stored workflow as the current person sees it, visible now or not:
/// for sync, which keeps every copy whoever is signed in.
fn get_stored(db: &Connection, workflow_id: &str) -> Result<Option<wire::Workflow>, BridgeError> {
    let person = current_person(db)?;
    let row = db
        .query_row(&format!("{SELECT_WORKFLOW} WHERE w.id=?2"), params![person, workflow_id], read_row)
        .optional()?;
    row.map(|row| into_workflow(db, &person, row)).transpose()
}

/// One workflow, or a refusal that names it.
pub fn require(db: &Connection, workflow_id: &str) -> Result<wire::Workflow, BridgeError> {
    get(db, workflow_id)?.ok_or_else(|| BridgeError::Invalid(format!("workflow {workflow_id} does not exist")))
}

/// Every workflow, most recently changed first. `configuration` is Claude's
/// cached connector answer, when there is one.
pub fn list(
    db: &Connection,
    configuration: Option<&crate::marketplace::ClaudeSdkConfiguration>,
) -> Result<Vec<wire::WorkflowSummary>, BridgeError> {
    let now = Utc::now();
    let person = current_person(db)?;
    let mut statement = db.prepare(&format!("{SELECT_WORKFLOW} WHERE {VISIBLE} ORDER BY w.updated_at DESC, w.id"))?;
    let rows = statement.query_map(params![person], read_row)?.collect::<Result<Vec<_>, _>>()?;
    rows.into_iter()
        .map(|row| {
            let workflow = into_workflow(db, &person, row)?;
            let next_run_at = crate::workflow_trigger::next_run_at(db, &workflow, now)?;
            let last_run = crate::workflow_trigger::latest_run(db, &workflow.id)?;
            let connectors = connector_states(&workflow.definition, configuration);
            let (average_run_cost_microusd, monthly_cost_estimate_microusd) = cost_estimates(db, &workflow, now)?;
            let step = workflow.definition.steps.first().cloned();
            Ok(wire::WorkflowSummary {
                id: workflow.id,
                name: workflow.definition.name.clone(),
                project_id: workflow.definition.project_id.clone(),
                enabled: workflow.enabled,
                disabled_reason: workflow.disabled_reason,
                approved: workflow.approved,
                trigger: workflow.definition.trigger.clone(),
                harness: step
                    .as_ref()
                    .map(|step| step.harness.clone())
                    .ok_or_else(|| BridgeError::Invalid("stored workflow has no step".into()))?,
                model: step.map(|step| step.model).unwrap_or_default(),
                files: workflow.definition.files,
                updated_at: workflow.updated_at,
                next_run_at,
                last_run,
                connectors,
                average_run_cost_microusd,
                monthly_cost_estimate_microusd,
                repo_file_path: workflow.repo_file_path,
                repo_file_error: workflow.repo_file_error,
                owner: workflow.owner,
                read_only: workflow.read_only,
            })
        })
        .collect()
}

/// Save a validated definition: create a workflow, or add a revision to one.
///
/// Validation is the caller's job (it needs the adapter registry); this checks
/// only what the database knows, the project.
pub fn save(
    db: &Connection,
    data_dir: &Path,
    workflow_id: Option<&str>,
    definition: &wire::WorkflowDefinition,
    created_by: CreatedBy,
) -> Result<wire::SaveWorkflowResult, BridgeError> {
    if let Some(project_id) = definition.project_id.as_deref() {
        if !project_exists(db, project_id)? {
            return Err(BridgeError::Invalid(format!("project {project_id} does not exist")));
        }
    }
    // "Always allow" is a person's grant now; a definition never carries one.
    let stored = without_always_allow(definition);
    let definition = &stored;
    let stamp = now();
    let digest = definition_digest(definition)?;
    let json = serde_json::to_string(definition).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    let revision_id = Uuid::new_v4().to_string();
    let transaction = db.unchecked_transaction()?;

    // `carry_from`: the revision whose approvals, every person's, this one keeps.
    let (id, revision, carry_from, old_project_id, old_repo_file_path) = match workflow_id {
        None => (Uuid::new_v4().to_string(), 1, None, None, None),
        Some(id) => {
            let current = require(&transaction, id)?;
            // A shared definition changes only through its owner in Bridge
            // Cloud (`cloud_sync::edit_shared_workflow`), never here.
            if current.owner.is_some() {
                return Err(BridgeError::Invalid(SHARED_READ_ONLY.into()));
            }
            // Narrowing or rewording carries each person's approval; widening
            // carries nobody's.
            let carry_from = (!widens(&current.definition, definition)).then(|| current.revision_id.clone());
            (
                id.to_owned(),
                current.revision + 1,
                carry_from,
                current.definition.project_id,
                current.repo_file_path,
            )
        }
    };

    if revision == 1 {
        transaction.execute(
            "INSERT INTO workflows(id,name,project_id,enabled,disabled_reason,current_revision_id,created_at,updated_at)
             VALUES(?1,?2,?3,1,NULL,?4,?5,?5)",
            params![id, definition.name.trim(), definition.project_id, revision_id, stamp],
        )?;
    }
    transaction.execute(
        "INSERT INTO workflow_revisions(id,workflow_id,revision,schema_version,definition,digest,approved_at,created_by,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,NULL,?7,?8)",
        params![revision_id, id, revision, DEFINITION_SCHEMA_VERSION, json, digest, created_by.as_str(), stamp],
    )?;
    if let Some(from) = carry_from.as_deref() {
        carry_approvals(&transaction, from, &revision_id)?;
    }
    if revision > 1 {
        prune_grants(&transaction, &id, definition)?;
        transaction.execute(
            "UPDATE workflows SET name=?2, project_id=?3, current_revision_id=?4, updated_at=?5 WHERE id=?1",
            params![id, definition.name.trim(), definition.project_id, revision_id, stamp],
        )?;
    }
    transaction.commit()?;

    let home = workflow_home(data_dir, &id);
    if definition.project_id.is_none() {
        std::fs::create_dir_all(&home)
            .map_err(|error| BridgeError::Invalid(format!("could not create the workflow's folder: {error}")))?;
    } else if home.exists() {
        let _ = std::fs::remove_dir_all(&home);
    }

    export_repo_file_after_save(
        db,
        &id,
        old_project_id.as_deref(),
        old_repo_file_path.as_deref(),
        definition,
    )?;

    let workflow = require(db, &id)?;
    Ok(wire::SaveWorkflowResult { needs_approval: !workflow.approved, workflow })
}

/// Approve the current revision for the current person. A stale revision id
/// is refused: the person approved something that is no longer what would run.
pub fn approve(db: &Connection, workflow_id: &str, revision_id: &str) -> Result<wire::Workflow, BridgeError> {
    let person = current_person(db)?;
    approve_as(db, workflow_id, revision_id, &person)?;
    require(db, workflow_id)
}

/// Approve the current revision for `person`, and for nobody else.
pub fn approve_as(db: &Connection, workflow_id: &str, revision_id: &str, person: &str) -> Result<(), BridgeError> {
    let workflow = require(db, workflow_id)?;
    if workflow.revision_id != revision_id {
        return Err(BridgeError::Invalid(format!(
            "workflow {workflow_id} changed since revision {revision_id}; review revision {} instead",
            workflow.revision
        )));
    }
    db.execute(
        "INSERT OR IGNORE INTO workflow_approvals(revision_id, person_id, approved_at) VALUES(?1,?2,?3)",
        params![revision_id, person, now()],
    )?;
    Ok(())
}

/// Turn a workflow on or off. Turning on a workflow whose project is still
/// missing is refused; if the project came back, its reason is cleared.
/// Returns the workflow and the quota-waiting run ids cancelled by disabling.
pub fn set_enabled(db: &Connection, workflow_id: &str, enabled: bool) -> Result<(wire::Workflow, Vec<String>), BridgeError> {
    let workflow = require(db, workflow_id)?;
    if enabled {
        if let Some(project_id) = workflow.definition.project_id.as_deref() {
            if !project_present(db, project_id)? {
                return Err(BridgeError::Invalid(format!(
                    "workflow {workflow_id} stays off: its project is gone"
                )));
            }
        }
    }
    let transaction = db.unchecked_transaction()?;
    transaction.execute(
        "UPDATE workflows SET enabled=?2, disabled_reason=NULL, updated_at=?3 WHERE id=?1",
        params![workflow_id, enabled, now()],
    )?;
    let cancelled = crate::workflow_trigger::cancel_disabled_waiting(&transaction, Some(workflow_id), chrono::Utc::now())?;
    let workflow = require(&transaction, workflow_id)?;
    transaction.commit()?;
    Ok((workflow, cancelled))
}

/// Delete a workflow, its revisions, runs and effects, and its folder.
pub fn delete(db: &Connection, data_dir: &Path, workflow_id: &str) -> Result<(), BridgeError> {
    if require(db, workflow_id)?.owner.is_some() {
        return Err(BridgeError::Invalid(SHARED_NOT_DELETABLE.into()));
    }
    let exported = exported_file(db, workflow_id)?;
    let transaction = db.unchecked_transaction()?;
    transaction.execute(
        "DELETE FROM workflow_run_effects WHERE run_id IN (SELECT id FROM workflow_runs WHERE workflow_id=?1)",
        params![workflow_id],
    )?;
    transaction.execute("DELETE FROM workflow_runs WHERE workflow_id=?1", params![workflow_id])?;
    forget_people(&transaction, workflow_id)?;
    transaction.execute("DELETE FROM workflow_revisions WHERE workflow_id=?1", params![workflow_id])?;
    transaction.execute("DELETE FROM workflows WHERE id=?1", params![workflow_id])?;
    transaction.commit()?;
    let home = workflow_home(data_dir, workflow_id);
    if home.exists() {
        std::fs::remove_dir_all(&home)
            .map_err(|error| BridgeError::Invalid(format!("deleted, but its folder remains: {error}")))?;
    }
    if let Some((root, rel)) = exported {
        remove_exported_file(workflow_id, &root, &rel);
    }
    Ok(())
}

/// Every person's approvals of a workflow's revisions, and their grants.
fn forget_people(db: &Connection, workflow_id: &str) -> Result<(), BridgeError> {
    db.execute(
        "DELETE FROM workflow_approvals WHERE revision_id IN (SELECT id FROM workflow_revisions WHERE workflow_id=?1)",
        params![workflow_id],
    )?;
    db.execute("DELETE FROM workflow_grants WHERE workflow_id=?1", params![workflow_id])?;
    Ok(())
}

/// Is the project's row present and its folder still on disk?
fn project_present(db: &Connection, project_id: &str) -> Result<bool, BridgeError> {
    let path: Option<String> = db
        .query_row("SELECT path FROM projects WHERE id=?1", params![project_id], |row| row.get(0))
        .optional()?;
    Ok(path.is_some_and(|path| Path::new(&path).is_dir()))
}

/// Disable every enabled, project-bound workflow whose project is gone, and
/// return the changed workflow ids and cancelled quota-waiting run ids.
/// Bridge has no project-removal path, so this runs
/// whenever workflows are read or claimed.
pub fn reconcile_projects(db: &Connection) -> Result<(Vec<String>, Vec<String>), BridgeError> {
    let mut statement = db.prepare(
        "SELECT id, project_id FROM workflows WHERE project_id IS NOT NULL AND enabled=1",
    )?;
    let candidates = statement
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut changed = Vec::new();
    for (id, project_id) in candidates {
        if !project_present(db, &project_id)? {
            db.execute(
                "UPDATE workflows SET enabled=0, disabled_reason=?2, updated_at=?3 WHERE id=?1",
                params![id, DISABLED_PROJECT_REMOVED, now()],
            )?;
            changed.push(id);
        }
    }
    let cancelled = crate::workflow_trigger::cancel_disabled_waiting(db, None, chrono::Utc::now())?;
    Ok((changed, cancelled))
}

// --- sync helpers --------------------------------------------------------------

/// Every personal workflow id on this device, in deterministic order, for
/// the initial personal sync gather. Shared workflows belong to their owner.
pub(crate) fn workflow_ids(db: &Connection) -> Result<Vec<String>, BridgeError> {
    let mut statement = db.prepare("SELECT id FROM workflows WHERE cloud_owner_id IS NULL ORDER BY id")?;
    let ids = statement.query_map([], |row| row.get(0))?.collect::<Result<Vec<String>, _>>()?;
    Ok(ids)
}

/// Every shared workflow on this device, as `(id, owner id)`.
pub(crate) fn shared_workflow_ids(db: &Connection) -> Result<Vec<(String, String)>, BridgeError> {
    let mut statement =
        db.prepare("SELECT id, cloud_owner_id FROM workflows WHERE cloud_owner_id IS NOT NULL ORDER BY id")?;
    let ids = statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<Vec<(String, String)>, _>>()?;
    Ok(ids)
}

/// What applying a pulled workflow definition did locally.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ApplyWorkflowOutcome {
    Created,
    Updated,
    Unchanged,
    /// A workflow with this id exists here under another owner (personal
    /// against shared, or another team): nothing was written.
    Foreign,
}

/// Save a workflow's current definition as a new personal workflow: "Copy to
/// personal" for a shared one. Approved by nobody, with no grants, whatever
/// the source had. Validation is the caller's job, as for [`save`].
pub fn copy_to_personal(db: &Connection, data_dir: &Path, workflow_id: &str) -> Result<wire::SaveWorkflowResult, BridgeError> {
    let source = require(db, workflow_id)?;
    save(db, data_dir, None, &without_always_allow(&source.definition), CreatedBy::User)
}

/// Apply a validated, portable workflow definition pulled from Bridge Cloud.
///
/// A workflow new to this device arrives disabled (`enabled = 0`,
/// `disabled_reason = "synced"`) and approved by nobody, so its schedule,
/// event and manual triggers stay off until the person enables and approves
/// it here. Updating an existing workflow inserts the next immutable revision
/// and keeps each person's approval only when the new revision does not widen
/// authority.
///
/// The payload's `always_allow` is the person's own grants (personal sync:
/// every copy belongs to the same person), so it replaces the current
/// person's grants and is not stored in the definition. A tool it adds lapses
/// that person's approval here: sync never grants without them acting on
/// this Mac.
pub(crate) fn apply_synced_workflow(
    tx: &Transaction<'_>,
    workflow_id: &str,
    definition: &wire::WorkflowDefinition,
    at: &str,
) -> Result<ApplyWorkflowOutcome, BridgeError> {
    let person = current_person(tx)?;
    apply_pulled(tx, workflow_id, None, Some(&person), definition, at)
}

/// Apply a validated definition mirrored from a team or organization owner.
/// Like a personal pull, it arrives off and approved by nobody, an update adds
/// a revision, and a widening one lapses each person's approval while a
/// narrowing one keeps it. Unlike one, it carries no grants: a payload's
/// `always_allow` is ignored, so sharing can never hand out a permission.
pub(crate) fn apply_shared_workflow(
    tx: &Transaction<'_>,
    workflow_id: &str,
    owner_id: &str,
    definition: &wire::WorkflowDefinition,
    at: &str,
) -> Result<ApplyWorkflowOutcome, BridgeError> {
    apply_pulled(tx, workflow_id, Some(owner_id), None, definition, at)
}

/// `owner_id` is the shared owner (`None` for the person's own workflow);
/// `grants_for` is the person whose grants the payload's `always_allow`
/// replaces (personal sync only).
fn apply_pulled(
    tx: &Transaction<'_>,
    workflow_id: &str,
    owner_id: Option<&str>,
    grants_for: Option<&str>,
    definition: &wire::WorkflowDefinition,
    at: &str,
) -> Result<ApplyWorkflowOutcome, BridgeError> {
    let present: Option<Option<String>> = tx
        .query_row("SELECT cloud_owner_id FROM workflows WHERE id=?1", params![workflow_id], |row| row.get(0))
        .optional()?;
    if present.is_some_and(|current| current.as_deref() != owner_id) {
        return Ok(ApplyWorkflowOutcome::Foreign);
    }
    // Only tools this definition lets write: a stale entry from an older
    // build is dropped, never stored as a grant.
    let grants = writable_grants(definition, &definition.always_allow);
    let stored = without_always_allow(definition);
    let definition = &stored;
    let digest = definition_digest(definition)?;
    let json = serde_json::to_string(definition).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    let revision_id = Uuid::new_v4().to_string();
    let trimmed_name = definition.name.trim();

    match get_stored(tx, workflow_id)? {
        None => {
            tx.execute(
                "INSERT INTO workflows(id,name,project_id,enabled,disabled_reason,current_revision_id,created_at,updated_at,cloud_owner_id)
                 VALUES(?1,?2,NULL,0,?3,?4,?5,?5,?6)",
                params![workflow_id, trimmed_name, DISABLED_SYNCED, revision_id, at, owner_id],
            )?;
            tx.execute(
                "INSERT INTO workflow_revisions(id,workflow_id,revision,schema_version,definition,digest,approved_at,created_by,created_at)
                 VALUES(?1,?2,1,?3,?4,?5,NULL,?6,?7)",
                params![revision_id, workflow_id, DEFINITION_SCHEMA_VERSION, json, digest, CreatedBy::User.as_str(), at],
            )?;
            if let Some(person) = grants_for {
                replace_grants(tx, workflow_id, person, &grants)?;
            }
            Ok(ApplyWorkflowOutcome::Created)
        }
        Some(current) => {
            // A pulled list removes this person's grants freely. One that
            // adds a tool is widening: the pull is not the person acting
            // here, so their approval on this Mac lapses and the grant skips
            // no card until they approve again (`approves_current`).
            let change = match grants_for {
                Some(person) => replace_grants(tx, workflow_id, person, &grants)?,
                None => GrantChange::default(),
            };
            let lapse_for = grants_for.filter(|_| change.added);
            if without_always_allow(&current.definition) == *definition {
                if let Some(person) = lapse_for {
                    lapse_approval(tx, &current.revision_id, person)?;
                }
                let changed = change.added || change.removed;
                return Ok(if changed { ApplyWorkflowOutcome::Updated } else { ApplyWorkflowOutcome::Unchanged });
            }
            let carry = !widens(&current.definition, definition);
            let exported = exported_file(tx, workflow_id)?;
            let disabled_reason = if !current.enabled && current.disabled_reason.as_deref() == Some(DISABLED_PROJECT_REMOVED) {
                Some(DISABLED_SYNCED)
            } else {
                current.disabled_reason.as_deref()
            };
            tx.execute(
                "INSERT INTO workflow_revisions(id,workflow_id,revision,schema_version,definition,digest,approved_at,created_by,created_at)
                 VALUES(?1,?2,?3,?4,?5,?6,NULL,?7,?8)",
                params![
                    revision_id,
                    workflow_id,
                    current.revision + 1,
                    DEFINITION_SCHEMA_VERSION,
                    json,
                    digest,
                    CreatedBy::User.as_str(),
                    at,
                ],
            )?;
            if carry {
                carry_approvals(tx, &current.revision_id, &revision_id)?;
            }
            if let Some(person) = lapse_for {
                lapse_approval(tx, &revision_id, person)?;
            }
            // Every person's grant for a tool this revision no longer lets
            // write goes with it.
            prune_grants(tx, workflow_id, definition)?;
            // Synced workflows carry no project, so a repo file it exported
            // while bound to one goes with the binding.
            tx.execute(
                "UPDATE workflows SET name=?2, project_id=NULL, disabled_reason=?3, current_revision_id=?4, updated_at=?5,
                    repo_file_path=NULL, repo_file_error=NULL
                 WHERE id=?1",
                params![workflow_id, trimmed_name, disabled_reason, revision_id, at],
            )?;
            if let Some((root, rel)) = exported {
                remove_exported_file(workflow_id, &root, &rel);
            }
            Ok(ApplyWorkflowOutcome::Updated)
        }
    }
}

/// Remove a workflow in response to a cloud tombstone inside `tx`. Returns
/// `None` if the workflow did not exist locally, or `Some(active_session_ids)`
/// for any in-flight runs whose sessions the caller should stop after commit.
///
/// `owner_id` is the owner the removal comes from (`None` for the person's
/// own): a personal tombstone never removes a shared workflow, nor one owner's
/// removal another's.
pub(crate) fn delete_synced_workflow(
    tx: &Transaction<'_>,
    workflow_id: &str,
    owner_id: Option<&str>,
) -> Result<Option<Vec<String>>, BridgeError> {
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM workflows WHERE id=?1 AND cloud_owner_id IS ?2)",
        params![workflow_id, owner_id],
        |row| row.get(0),
    )?;
    if !exists {
        return Ok(None);
    }
    let exported = exported_file(tx, workflow_id)?;
    let active_sessions: Vec<String> = {
        let mut statement = tx.prepare(
            "SELECT session_id FROM workflow_runs
             WHERE workflow_id=?1
               AND status IN ('queued','waiting_quota','running','waiting_approval')
               AND session_id IS NOT NULL",
        )?;
        let sessions = statement.query_map(params![workflow_id], |row| row.get(0))?.collect::<Result<Vec<_>, _>>()?;
        sessions
    };
    tx.execute(
        "DELETE FROM workflow_run_effects WHERE run_id IN (SELECT id FROM workflow_runs WHERE workflow_id=?1)",
        params![workflow_id],
    )?;
    tx.execute(
        "DELETE FROM workflow_run_steps WHERE run_id IN (SELECT id FROM workflow_runs WHERE workflow_id=?1)",
        params![workflow_id],
    )?;
    tx.execute("DELETE FROM workflow_runs WHERE workflow_id=?1", params![workflow_id])?;
    tx.execute("DELETE FROM workflow_events WHERE workflow_id=?1", params![workflow_id])?;
    tx.execute("DELETE FROM workflow_event_sources WHERE workflow_id=?1", params![workflow_id])?;
    forget_people(tx, workflow_id)?;
    tx.execute("DELETE FROM workflow_revisions WHERE workflow_id=?1", params![workflow_id])?;
    tx.execute("DELETE FROM workflows WHERE id=?1", params![workflow_id])?;
    if let Some((root, rel)) = exported {
        remove_exported_file(workflow_id, &root, &rel);
    }
    Ok(Some(active_sessions))
}

/// A test core with stub Claude and Codex adapters, shared by the workflow
/// slices' tests. Stubs never start a provider.
#[cfg(test)]
pub(crate) mod test_support {
    use std::sync::Arc;

    use serde_json::{json, Value};

    use crate::adapters;
    use crate::model::AdapterDescriptor;
    use crate::runtime::BridgeCore;
    use crate::BridgeError;

    pub(crate) struct StubAdapter {
        pub id: &'static str,
    }

    impl adapters::HarnessAdapter for StubAdapter {
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
        fn descriptor(&self) -> AdapterDescriptor {
            serde_json::from_value(json!({
                "id": self.id, "label": self.id, "available": true, "authState": "unknown",
                "capabilities": [], "sandboxModes": ["read_only", "workspace_write"],
                "defaultModel": "sonnet",
                "models": [
                    {"id": "sonnet", "label": "Sonnet", "tier": "standard", "defaultForTier": true, "supportedEffortLevels": []},
                    {"id": "haiku", "label": "Haiku", "tier": "fast", "defaultForTier": true, "supportedEffortLevels": []}
                ]
            }))
            .unwrap()
        }
        fn start(&self, _: adapters::StartRequest<'_>) -> Result<adapters::StartedAdapter, BridgeError> {
            panic!("workflow store tests must not start a provider")
        }
        fn resume(&self, _: adapters::ResumeRequest<'_>) -> Result<adapters::StartedAdapter, BridgeError> {
            panic!("workflow store tests must not resume a provider")
        }
        fn supports_native_resume(&self) -> bool {
            false
        }
        fn normalize(&self, _: &Value) -> Vec<crate::agent::NormalizedEvent> {
            vec![]
        }
    }

    /// A valid no-project, read-only Slack workflow on a weekday schedule.
    pub(crate) fn definition() -> bridge_protocol::messages::WorkflowDefinition {
        use bridge_protocol::messages as wire;
        wire::WorkflowDefinition {
            name: "Morning brief".into(),
            project_id: None,
            steps: vec![wire::WorkflowStep {
                harness: wire::HarnessId::parse("claude").unwrap(),
                model: "haiku".into(),
                effort: None,
                instructions: "Summarise my Slack mentions.".into(),
                servers: None,
                files: None,
                action: None,
            }],
            trigger: wire::WorkflowTrigger::Schedule { cron: "0 9 * * 1-5".into(), timezone: "UTC".into() },
            grants: vec![wire::WorkflowGrant { server: "claude_ai_Slack".into(), read: true, write: wire::WorkflowWriteAccess::Never }],
            always_allow: vec![],
            files: wire::WorkflowFiles::None,
            budget: wire::RunLimits {
                max_wall_seconds: 600,
                max_turns: 24,
                max_tool_calls: 64,
                max_output_tokens: None,
                cost_ceiling_microusd: None,
            },
            expected_result: String::new(),
            notify: wire::WorkflowNotify::default(),
        }
    }

    /// The weekly org digest: one action step, no connectors, no files.
    pub(crate) fn org_digest(org_id: &str) -> bridge_protocol::messages::WorkflowDefinition {
        use bridge_protocol::messages as wire;
        let mut definition = definition();
        definition.name = "Weekly org digest".into();
        definition.grants.clear();
        definition.steps[0].instructions = String::new();
        definition.steps[0].action = Some(wire::WorkflowStepAction::OrgInsight { org_id: org_id.into(), scope: wire::OrgInsightScope::Org });
        definition
    }

    /// Three steps on a project: Claude reads Slack, Codex works in the
    /// worktree with no connectors, Claude sends through Gmail.
    pub(crate) fn three_steps() -> bridge_protocol::messages::WorkflowDefinition {
        use bridge_protocol::messages as wire;
        let step = |harness: &str, model: &str, instructions: &str, servers: &[&str], files: wire::WorkflowFiles| wire::WorkflowStep {
            harness: wire::HarnessId::parse(harness).unwrap(),
            model: model.into(),
            effort: None,
            instructions: instructions.into(),
            servers: Some(servers.iter().map(|server| (*server).to_owned()).collect()),
            files: Some(files),
            action: None,
        };
        wire::WorkflowDefinition {
            name: "Fix what Slack asks".into(),
            project_id: Some("project-1".into()),
            steps: vec![
                step("claude", "haiku", "Read today's bug reports in Slack.", &["claude_ai_Slack"], wire::WorkflowFiles::None),
                step("codex", "gpt-5.5", "Fix the bugs the reports describe.", &[], wire::WorkflowFiles::Worktree),
                step("claude", "sonnet", "Email the reporters what changed.", &["claude_ai_Gmail"], wire::WorkflowFiles::None),
            ],
            trigger: wire::WorkflowTrigger::Manual,
            grants: vec![
                wire::WorkflowGrant { server: "claude_ai_Slack".into(), read: true, write: wire::WorkflowWriteAccess::Never },
                wire::WorkflowGrant { server: "claude_ai_Gmail".into(), read: true, write: wire::WorkflowWriteAccess::Ask },
            ],
            always_allow: vec!["mcp__claude_ai_Gmail__send_email".into()],
            files: wire::WorkflowFiles::Worktree,
            ..definition()
        }
    }

    /// Save and approve `definition` as the current person, returning the
    /// stored workflow. Its `always_allow` becomes that person's grants, as
    /// if they had pressed "Always allow" on each tool's card.
    pub(crate) fn save_approved(
        db: &rusqlite::Connection,
        data_dir: &std::path::Path,
        definition: &bridge_protocol::messages::WorkflowDefinition,
    ) -> bridge_protocol::messages::Workflow {
        let saved = super::save(db, data_dir, None, definition, super::CreatedBy::User).unwrap().workflow;
        let person = super::current_person(db).unwrap();
        for identity in &definition.always_allow {
            super::grant(db, &saved.id, &person, identity).unwrap();
        }
        super::approve(db, &saved.id, &saved.revision_id).unwrap()
    }

    /// A core whose registry holds stub `claude` and `codex` adapters.
    pub(crate) fn core() -> (tempfile::TempDir, Arc<BridgeCore>) {
        let dir = tempfile::tempdir().unwrap();
        let mut core = BridgeCore::for_tests(dir.path());
        let mut registry = adapters::AdapterRegistry::empty();
        registry.register(Box::new(StubAdapter { id: "claude" })).unwrap();
        registry.register(Box::new(StubAdapter { id: "codex" })).unwrap();
        core.adapter_registry = Arc::new(registry);
        (dir, Arc::new(core))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn db() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let connection = crate::store::open(&dir.path().join("bridge.db")).unwrap();
        (dir, connection)
    }

    fn limits() -> wire::RunLimits {
        wire::RunLimits {
            max_wall_seconds: 600,
            max_turns: 24,
            max_tool_calls: 64,
            max_output_tokens: None,
            cost_ceiling_microusd: Some(500_000),
        }
    }

    pub(crate) fn definition() -> wire::WorkflowDefinition {
        wire::WorkflowDefinition {
            name: "Morning brief".into(),
            project_id: None,
            steps: vec![wire::WorkflowStep {
                harness: wire::HarnessId::parse("claude").unwrap(),
                model: "haiku".into(),
                effort: None,
                instructions: "Summarise my Slack mentions.".into(),
                servers: None,
                files: None,
                action: None,
            }],
            trigger: wire::WorkflowTrigger::Schedule { cron: "0 9 * * 1-5".into(), timezone: "Asia/Kolkata".into() },
            grants: vec![wire::WorkflowGrant {
                server: "claude_ai_Slack".into(),
                read: true,
                write: wire::WorkflowWriteAccess::Never,
            }],
            always_allow: vec![],
            files: wire::WorkflowFiles::None,
            budget: limits(),
            expected_result: "Five lines or fewer.".into(),
            notify: wire::WorkflowNotify::default(),
        }
    }

    fn context() -> ValidationContext {
        ValidationContext {
            adapters: vec![
                AdapterFacts { id: "claude".into(), models: vec!["haiku".into(), "sonnet".into()] },
                AdapterFacts { id: "codex".into(), models: vec![] },
                AdapterFacts { id: "opencode".into(), models: vec![] },
            ],
            servers: BTreeSet::from(["claude_ai_Slack".to_owned(), "claude_ai_Linear".to_owned()]),
            servers_unknown: None,
            org_admin: BTreeMap::new(),
        }
    }

    #[test]
    fn a_failed_connector_probe_asks_to_try_again_rather_than_refusing_the_connector() {
        let mut context = context();
        context.servers.clear();
        context.servers_unknown = Some("Claude mcp discovery timed-out".into());
        let error = validate(&definition(), &context).unwrap_err();
        assert!(error.contains("could not check Claude's connectors just now") && error.contains("Try again"), "{error}");
        let mut none = definition();
        none.grants.clear();
        assert_eq!(validate(&none, &context), Ok(()), "a workflow with no connectors does not need the answer");
    }

    fn add_project(db: &Connection, dir: &Path) -> String {
        let path = dir.join("repo");
        std::fs::create_dir_all(&path).unwrap();
        db.execute(
            "INSERT INTO projects(id,name,path,created_at) VALUES('p1','repo',?1,?2)",
            params![path.to_string_lossy(), now()],
        )
        .unwrap();
        "p1".into()
    }

    #[test]
    fn migration_installs_the_workflow_tables() {
        let (_dir, db) = db();
        for table in ["workflows", "workflow_revisions", "workflow_runs", "workflow_run_effects"] {
            let present: bool = db
                .query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)", params![table], |row| row.get(0))
                .unwrap();
            assert!(present, "{table}");
        }
    }

    #[test]
    fn saves_and_reads_back_with_and_without_a_project() {
        let (dir, db) = db();
        let saved = save(&db, dir.path(), None, &definition(), CreatedBy::User).unwrap();
        assert!(saved.needs_approval);
        assert_eq!(saved.workflow.definition, definition());
        assert_eq!(get(&db, &saved.workflow.id).unwrap().unwrap(), saved.workflow);

        let project = add_project(&db, dir.path());
        let mut bound = definition();
        bound.project_id = Some(project.clone());
        let saved = save(&db, dir.path(), None, &bound, CreatedBy::User).unwrap();
        assert_eq!(saved.workflow.definition.project_id, Some(project));
        assert_eq!(list(&db, None).unwrap().len(), 2);
    }

    #[test]
    fn an_edit_creates_a_new_immutable_revision() {
        let (dir, db) = db();
        let first = save(&db, dir.path(), None, &definition(), CreatedBy::User).unwrap().workflow;
        let mut edited = definition();
        edited.name = "Morning brief v2".into();
        let second = save(&db, dir.path(), Some(&first.id), &edited, CreatedBy::User).unwrap().workflow;
        assert_eq!(second.revision, 2);
        assert_ne!(second.revision_id, first.revision_id);
        let stored: String = db
            .query_row("SELECT definition FROM workflow_revisions WHERE id=?1", params![first.revision_id], |row| row.get(0))
            .unwrap();
        assert_eq!(serde_json::from_str::<wire::WorkflowDefinition>(&stored).unwrap(), definition());
    }

    #[test]
    fn widening_grants_clears_approval_and_narrowing_keeps_it() {
        let (dir, db) = db();
        let mut wide = definition();
        wide.grants[0].write = wire::WorkflowWriteAccess::Ask;
        let created = save(&db, dir.path(), None, &wide, CreatedBy::User).unwrap().workflow;
        let approved = approve(&db, &created.id, &created.revision_id).unwrap();
        assert!(approved.approved);

        // Narrow: write off. Approval carries.
        let narrowed = save(&db, dir.path(), Some(&created.id), &definition(), CreatedBy::User).unwrap();
        assert!(!narrowed.needs_approval);
        assert!(narrowed.workflow.approved);

        // Each widening clears it.
        let widenings: Vec<Box<dyn Fn(&mut wire::WorkflowDefinition)>> = vec![
            Box::new(|d| d.grants.push(wire::WorkflowGrant { server: "claude_ai_Linear".into(), read: true, write: wire::WorkflowWriteAccess::Never })),
            Box::new(|d| d.grants[0].write = wire::WorkflowWriteAccess::Ask),
            Box::new(|d| d.steps[0].harness = wire::HarnessId::parse("codex").unwrap()),
        ];
        for widen in widenings {
            let current = require(&db, &created.id).unwrap();
            approve(&db, &created.id, &current.revision_id).unwrap();
            let mut next = definition();
            widen(&mut next);
            let result = save(&db, dir.path(), Some(&created.id), &next, CreatedBy::User).unwrap();
            assert!(result.needs_approval, "{next:?}");
            save(&db, dir.path(), Some(&created.id), &definition(), CreatedBy::User).unwrap();
        }

        // A definition's `always_allow` neither widens nor is stored: an
        // older client sending its last list back keeps the approval.
        let mut writable = definition();
        writable.grants[0].write = wire::WorkflowWriteAccess::Ask;
        let current = save(&db, dir.path(), Some(&created.id), &writable, CreatedBy::User).unwrap().workflow;
        approve(&db, &created.id, &current.revision_id).unwrap();
        let mut always = writable.clone();
        always.always_allow = vec!["mcp__claude_ai_Slack__slack_send_message".into()];
        let result = save(&db, dir.path(), Some(&created.id), &always, CreatedBy::User).unwrap();
        assert!(!result.needs_approval);
        assert!(result.workflow.definition.always_allow.is_empty(), "a definition never stores always_allow");
        assert_eq!(result.workflow.my_always_allow, Some(vec![]), "and saving one grants nothing");
    }

    #[test]
    fn always_allow_never_approves_an_edit_still_waiting_for_review() {
        let (dir, db) = db();
        let mut writable = definition();
        writable.grants[0].write = wire::WorkflowWriteAccess::Ask;
        let created = save(&db, dir.path(), None, &writable, CreatedBy::User).unwrap().workflow;
        approve(&db, &created.id, &created.revision_id).unwrap();

        // An edit that reaches a new connector, saved while a run of the
        // approved revision is still asking about a write.
        let mut widened = writable.clone();
        widened.grants.push(wire::WorkflowGrant { server: "claude_ai_Linear".into(), read: true, write: wire::WorkflowWriteAccess::Ask });
        assert!(save(&db, dir.path(), Some(&created.id), &widened, CreatedBy::User).unwrap().needs_approval);

        // "Always allow" on that run's card records the person's grant and
        // nothing else: the new connector still waits for a person.
        let person = current_person(&db).unwrap();
        assert!(grant(&db, &created.id, &person, "mcp__claude_ai_Slack__slack_send_message").unwrap());
        let after = require(&db, &created.id).unwrap();
        assert!(!after.approved, "a grant must not approve the pending edit");
        assert_eq!(after.approved_by_me, Some(false));
        assert_eq!(after.my_always_allow, Some(vec!["mcp__claude_ai_Slack__slack_send_message".to_owned()]));
        assert!(after.definition.always_allow.is_empty());
    }

    fn approvers(db: &Connection, revision_id: &str) -> Vec<String> {
        let mut statement = db
            .prepare("SELECT person_id FROM workflow_approvals WHERE revision_id=?1 ORDER BY person_id")
            .unwrap();
        statement.query_map(params![revision_id], |row| row.get(0)).unwrap().map(Result::unwrap).collect()
    }

    fn sign_in(db: &Connection, person: &str) {
        db.execute(
            "INSERT INTO bridge_account(id, user_id, email, name, signed_in_at) VALUES(1, ?1, 'p@example.com', 'P', 'now')
             ON CONFLICT(id) DO UPDATE SET user_id=excluded.user_id",
            params![person],
        )
        .unwrap();
    }

    /// Contract test 3: a widening revision lapses each person's approval
    /// separately; a narrowing one keeps each person's own.
    #[test]
    fn widening_lapses_each_persons_approval_and_narrowing_keeps_each() {
        let (dir, db) = db();
        let created = save(&db, dir.path(), None, &definition(), CreatedBy::User).unwrap().workflow;
        approve_as(&db, &created.id, &created.revision_id, "person-a").unwrap();
        approve_as(&db, &created.id, &created.revision_id, "person-b").unwrap();
        assert_eq!(approvers(&db, &created.revision_id), ["person-a", "person-b"]);

        // Approval belongs to whoever looks: a third person has none.
        sign_in(&db, "person-a");
        assert!(require(&db, &created.id).unwrap().approved);
        assert_eq!(require(&db, &created.id).unwrap().approved_by_me, Some(true));
        sign_in(&db, "person-c");
        assert!(!require(&db, &created.id).unwrap().approved);
        assert!(!approved_by(&db, &created.revision_id, "person-c").unwrap());

        // Narrowing (rewording) keeps both, each with their own stamp.
        let mut reworded = definition();
        reworded.steps[0].instructions = "Say it shorter.".into();
        let narrowed = save(&db, dir.path(), Some(&created.id), &reworded, CreatedBy::User).unwrap().workflow;
        assert_eq!(approvers(&db, &narrowed.revision_id), ["person-a", "person-b"]);

        // Widening lapses both; each approves again on their own.
        let mut wide = reworded.clone();
        wide.grants[0].write = wire::WorkflowWriteAccess::Ask;
        let widened = save(&db, dir.path(), Some(&created.id), &wide, CreatedBy::User).unwrap().workflow;
        assert!(approvers(&db, &widened.revision_id).is_empty());
        approve_as(&db, &created.id, &widened.revision_id, "person-a").unwrap();
        sign_in(&db, "person-a");
        assert!(require(&db, &created.id).unwrap().approved);
        sign_in(&db, "person-b");
        assert!(!require(&db, &created.id).unwrap().approved, "A's approval is not B's");

        // A stale revision is refused for anyone.
        assert!(approve_as(&db, &created.id, &created.revision_id, "person-b").is_err());

        // `approved_at` on the revision is no longer written.
        let legacy: Option<String> = db
            .query_row("SELECT approved_at FROM workflow_revisions WHERE id=?1", params![widened.revision_id], |row| row.get(0))
            .unwrap();
        assert!(legacy.is_none());
    }

    const SLACK_SEND: &str = "mcp__claude_ai_Slack__slack_send_message";
    const SLACK_DELETE: &str = "mcp__claude_ai_Slack__slack_delete_message";
    const LINEAR_SAVE: &str = "mcp__claude_ai_Linear__save_issue";

    /// Slack and Linear, both granted writes ("ask").
    fn writable_definition() -> wire::WorkflowDefinition {
        let mut writable = definition();
        writable.grants[0].write = wire::WorkflowWriteAccess::Ask;
        writable.grants.push(wire::WorkflowGrant { server: "claude_ai_Linear".into(), read: true, write: wire::WorkflowWriteAccess::Ask });
        writable
    }

    fn pull(db: &mut Connection, id: &str, definition: &wire::WorkflowDefinition) -> ApplyWorkflowOutcome {
        let tx = db.transaction().unwrap();
        let outcome = apply_synced_workflow(&tx, id, definition, "now").unwrap();
        tx.commit().unwrap();
        outcome
    }

    /// Contract test 13: a pulled personal record never grants silently. A
    /// tool it adds is stored but lapses this person's approval here, and
    /// skips no card until they approve again; nobody else's approval moves.
    #[test]
    fn a_pulled_grant_lapses_the_persons_approval_and_waits_for_it() {
        let (dir, mut db) = db();
        sign_in(&db, "ada");
        let created = save(&db, dir.path(), None, &writable_definition(), CreatedBy::User).unwrap().workflow;
        approve_as(&db, &created.id, &created.revision_id, "ada").unwrap();
        approve_as(&db, &created.id, &created.revision_id, "ben").unwrap();
        grant(&db, &created.id, "ada", SLACK_SEND).unwrap();
        assert!(approves_current(&db, &created.id, "ada").unwrap());

        // The same definition, with two more tools in `always_allow`.
        let mut pulled = writable_definition();
        pulled.always_allow = vec![SLACK_SEND.into(), SLACK_DELETE.into(), LINEAR_SAVE.into()];
        assert_eq!(pull(&mut db, &created.id, &pulled), ApplyWorkflowOutcome::Updated);
        let after = require(&db, &created.id).unwrap();
        assert_eq!(after.revision_id, created.revision_id, "no revision for a grant");
        assert_eq!(after.my_always_allow, Some(vec![LINEAR_SAVE.to_owned(), SLACK_DELETE.to_owned(), SLACK_SEND.to_owned()]));
        assert!(!after.approved, "a pulled grant waits for the person's approval here");
        assert!(!approves_current(&db, &created.id, "ada").unwrap());
        assert_eq!(approvers(&db, &created.revision_id), ["ben"], "nobody else's approval moves");

        // Approving here is the person acting: the grants count from then on.
        approve_as(&db, &created.id, &created.revision_id, "ada").unwrap();
        assert!(approves_current(&db, &created.id, "ada").unwrap());

        // The same list again changes nothing and lapses nothing.
        assert_eq!(pull(&mut db, &created.id, &pulled), ApplyWorkflowOutcome::Unchanged);
        assert!(require(&db, &created.id).unwrap().approved);
    }

    /// A pulled revision that also adds a grant: the new revision is not
    /// approved for the person even when it narrows, and others keep theirs.
    #[test]
    fn a_pulled_revision_with_a_new_grant_lapses_only_that_persons_approval() {
        let (dir, mut db) = db();
        sign_in(&db, "ada");
        let created = save(&db, dir.path(), None, &writable_definition(), CreatedBy::User).unwrap().workflow;
        approve_as(&db, &created.id, &created.revision_id, "ada").unwrap();
        approve_as(&db, &created.id, &created.revision_id, "ben").unwrap();
        let mut pulled = writable_definition();
        pulled.steps[0].instructions = "Say it shorter.".into();
        pulled.always_allow = vec![SLACK_SEND.into()];
        assert_eq!(pull(&mut db, &created.id, &pulled), ApplyWorkflowOutcome::Updated);
        let after = require(&db, &created.id).unwrap();
        assert_ne!(after.revision_id, created.revision_id);
        assert_eq!(approvers(&db, &after.revision_id), ["ben"]);
        assert_eq!(after.my_always_allow, Some(vec![SLACK_SEND.to_owned()]));

        // A rewording pull that adds nothing keeps the person's approval.
        approve_as(&db, &created.id, &after.revision_id, "ada").unwrap();
        let mut again = pulled.clone();
        again.steps[0].instructions = "Shorter still.".into();
        assert_eq!(pull(&mut db, &created.id, &again), ApplyWorkflowOutcome::Updated);
        let kept = require(&db, &created.id).unwrap();
        assert_eq!(approvers(&db, &kept.revision_id), ["ada", "ben"]);
    }

    /// A pulled list removes grants freely, approval kept.
    #[test]
    fn a_pulled_list_removes_grants_and_keeps_approval() {
        let (dir, mut db) = db();
        sign_in(&db, "ada");
        let created = save(&db, dir.path(), None, &writable_definition(), CreatedBy::User).unwrap().workflow;
        approve_as(&db, &created.id, &created.revision_id, "ada").unwrap();
        grant(&db, &created.id, "ada", SLACK_SEND).unwrap();
        grant(&db, &created.id, "ada", LINEAR_SAVE).unwrap();
        grant(&db, &created.id, "ben", SLACK_SEND).unwrap();
        let mut pulled = writable_definition();
        pulled.always_allow = vec![LINEAR_SAVE.into()];
        assert_eq!(pull(&mut db, &created.id, &pulled), ApplyWorkflowOutcome::Updated);
        let after = require(&db, &created.id).unwrap();
        assert_eq!(after.my_always_allow, Some(vec![LINEAR_SAVE.to_owned()]));
        assert!(after.approved, "removing a grant never needs approval");
        assert_eq!(grants_of(&db, &created.id, "ben").unwrap(), [SLACK_SEND], "only the person's own list");
    }

    /// A pulled `always_allow` entry the definition does not let write is
    /// never stored, even when the caller did not filter it.
    #[test]
    fn a_pulled_grant_without_write_is_never_stored() {
        let (dir, mut db) = db();
        sign_in(&db, "ada");
        let created = save(&db, dir.path(), None, &definition(), CreatedBy::User).unwrap().workflow;
        let mut pulled = definition();
        pulled.always_allow = vec![SLACK_SEND.into()];
        assert_eq!(pull(&mut db, &created.id, &pulled), ApplyWorkflowOutcome::Unchanged);
        assert_eq!(require(&db, &created.id).unwrap().my_always_allow, Some(vec![]));
        // And a new workflow's list is filtered the same way.
        let tx = db.transaction().unwrap();
        let mut fresh = writable_definition();
        fresh.always_allow = vec![SLACK_SEND.into(), "mcp__claude_ai_Gmail__send_email".into(), SLACK_SEND.into()];
        assert_eq!(apply_synced_workflow(&tx, "wf-new", &fresh, "now").unwrap(), ApplyWorkflowOutcome::Created);
        tx.commit().unwrap();
        assert_eq!(grants_of(&db, "wf-new", "ada").unwrap(), [SLACK_SEND]);
    }

    /// Contract test 14: a saved revision that takes a tool's write away
    /// deletes every person's grant for it, and keeps the rest.
    #[test]
    fn saving_a_revision_without_write_deletes_everyones_grants_for_it() {
        let (dir, db) = db();
        let created = save(&db, dir.path(), None, &writable_definition(), CreatedBy::User).unwrap().workflow;
        for person in ["ada", "ben"] {
            grant(&db, &created.id, person, SLACK_SEND).unwrap();
            grant(&db, &created.id, person, LINEAR_SAVE).unwrap();
        }
        // A rewording keeps every grant.
        let mut reworded = writable_definition();
        reworded.steps[0].instructions = "Say it shorter.".into();
        save(&db, dir.path(), Some(&created.id), &reworded, CreatedBy::User).unwrap();
        assert_eq!(grants_of(&db, &created.id, "ada").unwrap().len(), 2);

        // Slack write set to "never": its grants go, Linear's stay.
        let mut no_slack_write = reworded.clone();
        no_slack_write.grants[0].write = wire::WorkflowWriteAccess::Never;
        save(&db, dir.path(), Some(&created.id), &no_slack_write, CreatedBy::User).unwrap();
        for person in ["ada", "ben"] {
            assert_eq!(grants_of(&db, &created.id, person).unwrap(), [LINEAR_SAVE], "{person}");
        }
        // Linear removed altogether: nothing left. Turning write back on
        // brings no old grant back.
        let mut slack_only = no_slack_write.clone();
        slack_only.grants.truncate(1);
        save(&db, dir.path(), Some(&created.id), &slack_only, CreatedBy::User).unwrap();
        let mut writable_again = slack_only.clone();
        writable_again.grants[0].write = wire::WorkflowWriteAccess::Ask;
        save(&db, dir.path(), Some(&created.id), &writable_again, CreatedBy::User).unwrap();
        for person in ["ada", "ben"] {
            assert!(grants_of(&db, &created.id, person).unwrap().is_empty(), "{person}");
        }
    }

    /// The same for a pulled revision, personal or a team's.
    #[test]
    fn a_pulled_revision_without_write_deletes_everyones_grants_for_it() {
        let (dir, mut db) = db();
        sign_in(&db, "ada");
        let created = save(&db, dir.path(), None, &writable_definition(), CreatedBy::User).unwrap().workflow;
        grant(&db, &created.id, "ada", SLACK_SEND).unwrap();
        grant(&db, &created.id, "ben", SLACK_SEND).unwrap();
        grant(&db, &created.id, "ben", LINEAR_SAVE).unwrap();
        let mut pulled = writable_definition();
        pulled.grants[0].write = wire::WorkflowWriteAccess::Never;
        pulled.always_allow = vec![];
        assert_eq!(pull(&mut db, &created.id, &pulled), ApplyWorkflowOutcome::Updated);
        assert!(grants_of(&db, &created.id, "ada").unwrap().is_empty());
        assert_eq!(grants_of(&db, &created.id, "ben").unwrap(), [LINEAR_SAVE]);

        // A team's revision: members' grants on this Mac go the same way.
        let tx = db.transaction().unwrap();
        assert_eq!(apply_shared_workflow(&tx, "wf-team", "own_team", &writable_definition(), "now").unwrap(), ApplyWorkflowOutcome::Created);
        tx.commit().unwrap();
        grant(&db, "wf-team", "ada", SLACK_SEND).unwrap();
        grant(&db, "wf-team", "ben", LINEAR_SAVE).unwrap();
        let mut narrowed = writable_definition();
        narrowed.grants[1].write = wire::WorkflowWriteAccess::Never;
        let tx = db.transaction().unwrap();
        assert_eq!(apply_shared_workflow(&tx, "wf-team", "own_team", &narrowed, "now").unwrap(), ApplyWorkflowOutcome::Updated);
        tx.commit().unwrap();
        assert_eq!(grants_of(&db, "wf-team", "ada").unwrap(), [SLACK_SEND]);
        assert!(grants_of(&db, "wf-team", "ben").unwrap().is_empty());
    }

    #[test]
    fn revoking_takes_back_only_that_persons_grant() {
        let (dir, db) = db();
        let created = save(&db, dir.path(), None, &writable_definition(), CreatedBy::User).unwrap().workflow;
        grant(&db, &created.id, "ada", SLACK_SEND).unwrap();
        grant(&db, &created.id, "ben", SLACK_SEND).unwrap();
        assert!(revoke(&db, &created.id, "ada", SLACK_SEND).unwrap());
        assert!(!revoke(&db, &created.id, "ada", SLACK_SEND).unwrap(), "a second revoke finds nothing");
        assert!(!has_grant(&db, &created.id, "ada", SLACK_SEND).unwrap());
        assert!(has_grant(&db, &created.id, "ben", SLACK_SEND).unwrap());
    }

    #[test]
    fn writable_grants_keep_each_writable_tool_once_in_order() {
        let mut def = writable_definition();
        def.grants[1].write = wire::WorkflowWriteAccess::Never;
        let identities = vec![
            SLACK_DELETE.to_owned(),
            LINEAR_SAVE.to_owned(),
            "not an identity".to_owned(),
            SLACK_SEND.to_owned(),
            SLACK_DELETE.to_owned(),
            "mcp__claude_ai_Gmail__send_email".to_owned(),
        ];
        assert_eq!(writable_grants(&def, &identities), [SLACK_DELETE, SLACK_SEND]);
        assert!(allows_writes(&def, SLACK_SEND));
        assert!(!allows_writes(&def, LINEAR_SAVE));
        assert!(!allows_writes(&def, "mcp__claude_ai_Slack"));
    }

    /// Contract test 11: migration 128 keeps existing workflows approved and
    /// their always-allowed tools granted, for the signed-in person.
    #[test]
    fn migration_127_backfills_approvals_and_grants_for_the_signed_in_person() {
        for signed_in in [Some("user_01SIGNED"), None] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("bridge.db");
            let db = crate::store::open(&path).unwrap();
            if let Some(person) = signed_in {
                sign_in(&db, person);
            }
            let mut writable = definition();
            writable.grants[0].write = wire::WorkflowWriteAccess::Ask;
            let approved = save(&db, dir.path(), None, &writable, CreatedBy::User).unwrap().workflow;
            let pending = save(&db, dir.path(), None, &definition(), CreatedBy::User).unwrap().workflow;
            // An older store: approval on the revision, grants in the definition.
            let mut legacy = writable.clone();
            legacy.always_allow = vec!["mcp__claude_ai_Slack__slack_send_message".into()];
            db.execute_batch(
                "DROP TABLE IF EXISTS bridge_last_person;
                 DROP TRIGGER IF EXISTS sync_log_workflow_grant_insert;
                 DROP TRIGGER IF EXISTS sync_log_workflow_grant_delete;
                 DROP TRIGGER IF EXISTS sync_log_workflow_insert;
                 DROP TRIGGER IF EXISTS sync_log_workflow_update;
                 DROP TRIGGER IF EXISTS sync_log_workflow_delete;
                 DROP TABLE workflow_approvals;
                 DROP TABLE workflow_grants;
                 ALTER TABLE workflow_run_effects DROP COLUMN decided_by_person;
                 ALTER TABLE workflows DROP COLUMN cloud_owner_id;
                 DELETE FROM schema_version WHERE version>=128;",
            )
            .unwrap();
            db.execute(
                "UPDATE workflow_revisions SET approved_at='2026-01-02T03:04:05Z', definition=?2 WHERE id=?1",
                params![approved.revision_id, serde_json::to_string(&legacy).unwrap()],
            )
            .unwrap();
            drop(db);

            let db = crate::store::open(&path).unwrap();
            let person = signed_in.unwrap_or(LOCAL_PERSON);
            assert_eq!(current_person(&db).unwrap(), person);
            let kept = require(&db, &approved.id).unwrap();
            assert!(kept.approved, "an approved workflow stays approved");
            assert_eq!(kept.approved_at.as_deref(), Some("2026-01-02T03:04:05Z"), "with its original stamp");
            assert_eq!(approvers(&db, &approved.revision_id), [person]);
            assert_eq!(kept.my_always_allow, Some(vec!["mcp__claude_ai_Slack__slack_send_message".to_owned()]));
            assert!(!require(&db, &pending.id).unwrap().approved, "an unapproved one stays unapproved");
            assert_eq!(require(&db, &pending.id).unwrap().my_always_allow, Some(vec![]));
            for (table, column) in [("workflow_run_effects", "decided_by_person"), ("workflows", "cloud_owner_id")] {
                let present: bool = db
                    .query_row(
                        &format!("SELECT EXISTS(SELECT 1 FROM pragma_table_info('{table}') WHERE name=?1)"),
                        params![column],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert!(present, "{table}.{column}");
            }
            let owner: Option<String> = db
                .query_row("SELECT cloud_owner_id FROM workflows WHERE id=?1", params![approved.id], |row| row.get(0))
                .unwrap();
            assert!(owner.is_none(), "every existing workflow is personal");
        }
    }

    /// Found by fuzzing: a current revision whose definition is a blob, or
    /// text that is not UTF-8, failed migration 128 and so the whole upgrade.
    /// The backfill reads it as bytes; anything it cannot read as a list of
    /// strings grants nothing.
    #[test]
    fn migration_127_survives_any_stored_always_allow() {
        enum Stored {
            Text(&'static str),
            Blob(&'static [u8]),
            RawText(&'static [u8]),
        }
        let cases: [(Stored, &[&str]); 7] = [
            (Stored::Blob(br#"{"alwaysAllow":["mcp__a__b"]}"#), &["mcp__a__b"]),
            (Stored::RawText(b"{\"alwaysAllow\":[\"mcp__a__\xffb\"]}"), &[]),
            (Stored::RawText(br#"{"alwaysAllow":["mcp__a__b"]}"#), &["mcp__a__b"]),
            (Stored::Text(r#"{"alwaysAllow":["mcp__a__b",1]}"#), &[]),
            (Stored::Text(r#"{"alwaysAllow":42}"#), &[]),
            (Stored::Text(r#"{"alwaysAllow":["x","x",""]}"#), &["", "x"]),
            (Stored::Text("not json"), &[]),
        ];
        for (stored, expected) in cases {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("bridge.db");
            let db = crate::store::open(&path).unwrap();
            let saved = save(&db, dir.path(), None, &definition(), CreatedBy::User).unwrap().workflow;
            db.execute_batch(
                "DROP TABLE IF EXISTS bridge_last_person;
                 DROP TRIGGER IF EXISTS sync_log_workflow_grant_insert;
                 DROP TRIGGER IF EXISTS sync_log_workflow_grant_delete;
                 DROP TRIGGER IF EXISTS sync_log_workflow_insert;
                 DROP TRIGGER IF EXISTS sync_log_workflow_update;
                 DROP TRIGGER IF EXISTS sync_log_workflow_delete;
                 DROP TABLE workflow_approvals;
                 DROP TABLE workflow_grants;
                 ALTER TABLE workflow_run_effects DROP COLUMN decided_by_person;
                 ALTER TABLE workflows DROP COLUMN cloud_owner_id;
                 DELETE FROM schema_version WHERE version>=128;",
            )
            .unwrap();
            let update = "UPDATE workflow_revisions SET definition=?2 WHERE id=?1";
            match stored {
                Stored::Text(text) => db.execute(update, params![saved.revision_id, text]),
                Stored::Blob(bytes) => db.execute(update, params![saved.revision_id, bytes]),
                Stored::RawText(bytes) => db.execute(
                    "UPDATE workflow_revisions SET definition=CAST(?2 AS TEXT) WHERE id=?1",
                    params![saved.revision_id, bytes],
                ),
            }
            .unwrap();
            drop(db);

            let db = crate::store::open(&path).expect("the upgrade never fails on a stored definition");
            assert_eq!(grants_of(&db, &saved.id, LOCAL_PERSON).unwrap(), expected);
        }
    }

    #[test]
    fn signing_in_claims_what_was_approved_and_allowed_signed_out() {
        let (dir, db) = db();
        let created = save(&db, dir.path(), None, &definition(), CreatedBy::User).unwrap().workflow;
        assert_eq!(current_person(&db).unwrap(), LOCAL_PERSON);
        approve(&db, &created.id, &created.revision_id).unwrap();
        grant(&db, &created.id, LOCAL_PERSON, "mcp__claude_ai_Slack__slack_send_message").unwrap();
        claim_local(&db, "user_01X").unwrap();
        assert!(approved_by(&db, &created.revision_id, "user_01X").unwrap());
        assert!(!approved_by(&db, &created.revision_id, LOCAL_PERSON).unwrap());
        assert_eq!(grants_of(&db, &created.id, "user_01X").unwrap(), ["mcp__claude_ai_Slack__slack_send_message"]);
        assert!(grants_of(&db, &created.id, LOCAL_PERSON).unwrap().is_empty());
        // Claiming as `local` is a no-op.
        claim_local(&db, LOCAL_PERSON).unwrap();
        assert!(approved_by(&db, &created.revision_id, "user_01X").unwrap());
    }

    #[test]
    fn a_grant_is_new_once_and_only_for_its_person_and_tool() {
        let (dir, db) = db();
        let created = save(&db, dir.path(), None, &definition(), CreatedBy::User).unwrap().workflow;
        let send = "mcp__claude_ai_Slack__slack_send_message";
        assert!(grant(&db, &created.id, "person-a", send).unwrap(), "the first grant is new");
        assert!(!grant(&db, &created.id, "person-a", send).unwrap(), "the same grant again is not");
        assert!(grant(&db, &created.id, "person-b", send).unwrap(), "another person's is their own");
        assert!(grant(&db, &created.id, "person-a", "mcp__claude_ai_Slack__slack_delete_message").unwrap());
        assert!(!has_grant(&db, &created.id, "person-c", send).unwrap());
        assert_eq!(grants_of(&db, &created.id, "person-a").unwrap().len(), 2);
    }

    /// An older client sends its last `alwaysAllow` back on save. Save drops
    /// it before validation, so a list the definition could not carry (here,
    /// a tool on a server with no write grant) neither refuses the save nor
    /// grants anything.
    #[test]
    fn saving_through_the_api_drops_a_stale_always_allow_before_validating() {
        let (_scratch, core) = test_support::core();
        let mut candidate = definition();
        // No connector grants, so validation never asks Claude's configuration.
        candidate.grants.clear();
        candidate.always_allow = vec!["mcp__claude_ai_Slack__slack_send_message".into()];
        let saved = crate::api::save_workflow(&core, &wire::SaveWorkflowParams { workflow_id: None, definition: candidate })
            .expect("a stale always_allow is dropped, not refused")
            .workflow;
        assert!(saved.definition.always_allow.is_empty());
        assert_eq!(saved.my_always_allow, Some(vec![]));
    }

    #[test]
    fn deleting_a_workflow_forgets_its_approvals_and_grants() {
        let (dir, db) = db();
        let created = save(&db, dir.path(), None, &definition(), CreatedBy::User).unwrap().workflow;
        approve(&db, &created.id, &created.revision_id).unwrap();
        grant(&db, &created.id, LOCAL_PERSON, "mcp__claude_ai_Slack__slack_send_message").unwrap();
        delete(&db, dir.path(), &created.id).unwrap();
        let left: i64 = db
            .query_row("SELECT (SELECT COUNT(*) FROM workflow_approvals) + (SELECT COUNT(*) FROM workflow_grants)", [], |row| row.get(0))
            .unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn two_granted_servers_with_one_tool_prefix_are_refused() {
        let mut context = context();
        context.servers.insert("claude.ai Slack".to_owned());
        let mut twins = definition();
        twins.grants.push(wire::WorkflowGrant { server: "claude.ai Slack".into(), read: true, write: wire::WorkflowWriteAccess::Ask });
        let refusal = validate(&twins, &context).unwrap_err();
        assert!(refusal.contains("same tool prefix"), "{refusal}");
    }

    #[test]
    fn widening_covers_project_files_and_never_always_allow() {
        let base = definition();
        let mut project = base.clone();
        project.project_id = Some("p".into());
        assert!(widens(&base, &project));
        let mut files = project.clone();
        files.files = wire::WorkflowFiles::Worktree;
        assert!(widens(&project, &files));
        // "Always allow" is a person's grant: it never widens a revision.
        let mut always = base.clone();
        always.always_allow.push("mcp__claude_ai_Slack__slack_send_message".into());
        assert!(!widens(&base, &always));
        let mut reworded = base.clone();
        reworded.steps[0].instructions = "Say it shorter.".into();
        reworded.steps[0].model = "sonnet".into();
        assert!(!widens(&base, &reworded));
    }

    #[test]
    fn approving_a_stale_revision_is_refused() {
        let (dir, db) = db();
        let first = save(&db, dir.path(), None, &definition(), CreatedBy::User).unwrap().workflow;
        let mut edited = definition();
        edited.name = "Renamed".into();
        save(&db, dir.path(), Some(&first.id), &edited, CreatedBy::User).unwrap();
        let error = approve(&db, &first.id, &first.revision_id).unwrap_err().to_string();
        assert!(error.contains("changed since"), "{error}");
    }

    #[test]
    fn a_no_project_home_is_created_once_and_removed_on_delete() {
        let (dir, db) = db();
        let saved = save(&db, dir.path(), None, &definition(), CreatedBy::User).unwrap().workflow;
        let home = workflow_home(dir.path(), &saved.id);
        assert!(home.is_dir());
        std::fs::write(home.join("notes.md"), "kept").unwrap();
        save(&db, dir.path(), Some(&saved.id), &definition(), CreatedBy::User).unwrap();
        assert!(home.join("notes.md").exists(), "a second save keeps the same folder");
        let homes = std::fs::read_dir(dir.path().join("workflows")).unwrap().count();
        assert_eq!(homes, 1);
        delete(&db, dir.path(), &saved.id).unwrap();
        assert!(!home.exists());
        assert!(get(&db, &saved.id).unwrap().is_none());
    }

    #[test]
    fn a_no_project_workflow_never_creates_a_project_row() {
        let (dir, db) = db();
        let before: i64 = db.query_row("SELECT COUNT(*) FROM projects", [], |row| row.get(0)).unwrap();
        let saved = save(&db, dir.path(), None, &definition(), CreatedBy::User).unwrap().workflow;
        save(&db, dir.path(), Some(&saved.id), &definition(), CreatedBy::User).unwrap();
        let after: i64 = db.query_row("SELECT COUNT(*) FROM projects", [], |row| row.get(0)).unwrap();
        assert_eq!(before, after);
    }

    #[test]
    fn a_workflow_whose_project_folder_is_gone_is_disabled_with_a_reason() {
        let (dir, db) = db();
        let project = add_project(&db, dir.path());
        let mut bound = definition();
        bound.project_id = Some(project);
        let saved = save(&db, dir.path(), None, &bound, CreatedBy::User).unwrap().workflow;
        assert!(reconcile_projects(&db).unwrap().0.is_empty());

        std::fs::remove_dir_all(dir.path().join("repo")).unwrap();
        assert_eq!(reconcile_projects(&db).unwrap().0, vec![saved.id.clone()]);
        let disabled = require(&db, &saved.id).unwrap();
        assert!(!disabled.enabled);
        assert_eq!(disabled.disabled_reason.as_deref(), Some(DISABLED_PROJECT_REMOVED));
        assert!(reconcile_projects(&db).unwrap().0.is_empty(), "already disabled is not changed again");
    }

    #[test]
    fn re_enabling_a_project_removed_workflow_is_refused() {
        let (dir, db) = db();
        let project = add_project(&db, dir.path());
        let mut bound = definition();
        bound.project_id = Some(project);
        let saved = save(&db, dir.path(), None, &bound, CreatedBy::User).unwrap().workflow;
        std::fs::remove_dir_all(dir.path().join("repo")).unwrap();
        reconcile_projects(&db).unwrap();
        assert!(set_enabled(&db, &saved.id, true).unwrap_err().to_string().contains("project is gone"));

        std::fs::create_dir_all(dir.path().join("repo")).unwrap();
        let (enabled, _) = set_enabled(&db, &saved.id, true).unwrap();
        assert!(enabled.enabled);
        assert_eq!(enabled.disabled_reason, None);
    }

    #[test]
    fn each_invalid_definition_is_refused_with_its_reason() {
        let ok = definition();
        assert_eq!(validate(&ok, &context()), Ok(()));
        let cases: Vec<(&str, Box<dyn Fn(&mut wire::WorkflowDefinition)>)> = vec![
            ("needs a name", Box::new(|d| d.name = "  ".into())),
            ("at most 80", Box::new(|d| d.name = "x".repeat(81))),
            ("at most 5 steps", Box::new(|d| { let step = d.steps[0].clone(); d.steps = vec![step; 6]; })),
            ("at least one step", Box::new(|d| d.steps.clear())),
            ("not a registered agent", Box::new(|d| d.steps[0].harness = wire::HarnessId::parse("nope").unwrap())),
            ("Choose a model", Box::new(|d| d.steps[0].model = " ".into())),
            ("not a model", Box::new(|d| d.steps[0].model = "opus-9".into())),
            ("what to do", Box::new(|d| d.steps[0].instructions = "".into())),
            ("needs a project", Box::new(|d| d.files = wire::WorkflowFiles::Worktree)),
            ("uses no connectors", Box::new(|d| { d.project_id = Some("p".into()); d.files = wire::WorkflowFiles::Worktree; })),
            ("cannot run this workflow", Box::new(|d| d.steps[0].harness = wire::HarnessId::parse("codex").unwrap())),
            ("cannot run this workflow", Box::new(|d| d.steps[0].harness = wire::HarnessId::parse("opencode").unwrap())),
            ("five", Box::new(|d| d.trigger = wire::WorkflowTrigger::Schedule { cron: "0 9 * *".into(), timezone: "UTC".into() })),
            ("15 minutes", Box::new(|d| d.trigger = wire::WorkflowTrigger::Schedule { cron: "*/5 * * * *".into(), timezone: "UTC".into() })),
            ("IANA", Box::new(|d| d.trigger = wire::WorkflowTrigger::Schedule { cron: "0 9 * * *".into(), timezone: "Nowhere".into() })),
            ("time limit", Box::new(|d| d.budget.max_wall_seconds = 10)),
            ("turn limit", Box::new(|d| d.budget.max_turns = 0)),
            ("tool-call limit", Box::new(|d| d.budget.max_tool_calls = 1000)),
            ("cost ceiling", Box::new(|d| d.budget.cost_ceiling_microusd = Some(0))),
            ("granted twice", Box::new(|d| { let grant = d.grants[0].clone(); d.grants.push(grant); })),
            ("allows nothing", Box::new(|d| d.grants[0].read = false)),
            ("not a connector", Box::new(|d| d.grants[0].server = "claude_ai_Gmail".into())),
            ("exact tool identity", Box::new(|d| d.always_allow = vec!["slack_send_message".into()])),
            ("not granted writes", Box::new(|d| d.always_allow = vec!["mcp__claude_ai_Slack__slack_send_message".into()])),
            ("expected result", Box::new(|d| d.expected_result = "x".repeat(2001))),
        ];
        for (needle, change) in cases {
            let mut candidate = definition();
            change(&mut candidate);
            let error = validate(&candidate, &context()).unwrap_err();
            assert!(error.contains(needle), "expected `{needle}`, got `{error}`");
        }
    }

    #[test]
    fn worktree_jobs_run_on_claude_or_codex_and_nothing_else() {
        let mut job = definition();
        job.project_id = Some("p".into());
        job.files = wire::WorkflowFiles::Worktree;
        job.grants.clear();
        job.steps[0].harness = wire::HarnessId::parse("opencode").unwrap();
        job.steps[0].model = "test-model".into();
        assert!(validate(&job, &context()).unwrap_err().contains("cannot run this workflow"));
        assert!(crate::workflow_run::policy_for_definition(&job).is_err(), "saved legacy definitions must fail closed too");
        // Codex launches a worktree step with every connector off, so it may
        // run one, with no Claude policy to carry.
        job.steps[0].harness = wire::HarnessId::parse("codex").unwrap();
        assert_eq!(validate(&job, &context()), Ok(()));
        assert!(crate::workflow_run::policy_for_definition(&job).unwrap().is_none());
        job.steps[0].harness = wire::HarnessId::parse("claude").unwrap();
        job.steps[0].model = "haiku".into();
        assert_eq!(validate(&job, &context()), Ok(()));
        assert!(crate::workflow_run::policy_for_definition(&job).unwrap().is_some());
    }

    fn multi_context() -> ValidationContext {
        let mut context = context();
        context.servers.insert("claude_ai_Gmail".to_owned());
        context
    }

    #[test]
    fn a_workflow_of_several_steps_is_checked_step_by_step() {
        let ok = test_support::three_steps();
        assert_eq!(validate(&ok, &multi_context()), Ok(()));
        let cases: Vec<(&str, Box<dyn Fn(&mut wire::WorkflowDefinition)>)> = vec![
            ("Step 2: Choose a model", Box::new(|d| d.steps[1].model = " ".into())),
            ("Step 3: Tell the workflow what to do", Box::new(|d| d.steps[2].instructions = " ".into())),
            ("Step 1: `nope` is not a registered agent", Box::new(|d| d.steps[0].harness = wire::HarnessId::parse("nope").unwrap())),
            ("Step 1: it uses `claude_ai_Linear`, which the workflow does not grant", Box::new(|d| d.steps[0].servers = Some(vec!["claude_ai_Linear".into()]))),
            ("Step 3: `claude_ai_Gmail` is listed twice", Box::new(|d| d.steps[2].servers = Some(vec!["claude_ai_Gmail".into(), "claude_ai_Gmail".into()]))),
            ("`claude_ai_Gmail` is granted, but no step uses it", Box::new(|d| d.steps[2].servers = Some(vec!["claude_ai_Slack".into()]))),
            ("Step 2: a step that works in the worktree uses no connectors", Box::new(|d| d.steps[1].servers = Some(vec!["claude_ai_Slack".into()]))),
            ("Step 2: a step that works in the worktree uses no connectors", Box::new(|d| d.steps[1].servers = None)),
            ("Step 1: `codex` cannot run this workflow", Box::new(|d| d.steps[0].harness = wire::HarnessId::parse("codex").unwrap())),
            ("Step 2: `opencode` cannot run this workflow", Box::new(|d| d.steps[1].harness = wire::HarnessId::parse("opencode").unwrap())),
            ("No step works in the worktree", Box::new(|d| {
                d.steps[1].harness = wire::HarnessId::parse("claude").unwrap();
                d.steps[1].model = "haiku".into();
                d.steps[1].files = Some(wire::WorkflowFiles::None);
            })),
            ("turn file access on", Box::new(|d| d.files = wire::WorkflowFiles::None)),
            ("A worktree needs a project", Box::new(|d| d.project_id = None)),
        ];
        for (needle, change) in cases {
            let mut candidate = test_support::three_steps();
            change(&mut candidate);
            let error = validate(&candidate, &multi_context()).unwrap_err();
            assert!(error.contains(needle), "expected `{needle}`, got `{error}`");
        }
        // Codex at step 2 may work in the worktree: no connectors, no policy.
        let mut codex_last = test_support::three_steps();
        codex_last.steps.swap(1, 2);
        assert_eq!(validate(&codex_last, &multi_context()), Ok(()));
    }

    #[test]
    fn a_single_step_keeps_its_own_messages() {
        let mut job = definition();
        job.project_id = Some("p".into());
        job.files = wire::WorkflowFiles::Worktree;
        let error = validate(&job, &context()).unwrap_err();
        assert_eq!(error, "A worktree workflow uses no connectors for now; remove the connectors or turn file access off");
        job.files = wire::WorkflowFiles::None;
        job.steps[0].model = " ".into();
        assert_eq!(validate(&job, &context()).unwrap_err(), "Choose a model for the workflow's agent", "no step label with one step");
    }

    #[test]
    fn a_step_that_touches_more_clears_approval_and_rewording_does_not() {
        let before = test_support::three_steps();
        let widening: Vec<(&str, Box<dyn Fn(&mut wire::WorkflowDefinition)>)> = vec![
            ("another agent at step 3", Box::new(|d| d.steps[2].harness = wire::HarnessId::parse("codex").unwrap())),
            ("a step added", Box::new(|d| { let step = d.steps[0].clone(); d.steps.push(step); })),
            ("a step removed", Box::new(|d| { d.steps.pop(); })),
            ("steps swapped", Box::new(|d| d.steps.swap(0, 1))),
            ("step 1 gains Gmail", Box::new(|d| d.steps[0].servers = Some(vec!["claude_ai_Slack".into(), "claude_ai_Gmail".into()]))),
            ("step 1 gains every grant", Box::new(|d| d.steps[0].servers = None)),
            ("step 3 moves into the worktree", Box::new(|d| { d.steps[2].servers = Some(vec![]); d.steps[2].files = Some(wire::WorkflowFiles::Worktree); })),
        ];
        for (label, change) in widening {
            let mut after = before.clone();
            change(&mut after);
            assert!(widens(&before, &after), "{label} must clear approval");
        }
        let keeping: Vec<(&str, Box<dyn Fn(&mut wire::WorkflowDefinition)>)> = vec![
            ("reworded", Box::new(|d| d.steps[1].instructions = "Fix only the login bug.".into())),
            ("another model", Box::new(|d| d.steps[2].model = "haiku".into())),
            ("step 1 drops Slack", Box::new(|d| d.steps[0].servers = Some(vec![]))),
            ("step 2 leaves the worktree", Box::new(|d| d.steps[1].files = Some(wire::WorkflowFiles::None))),
        ];
        for (label, change) in keeping {
            let mut after = before.clone();
            change(&mut after);
            assert!(!widens(&before, &after), "{label} must keep approval");
        }
    }

    #[test]
    fn a_phase_one_definition_reads_back_byte_for_byte() {
        let stored = serde_json::to_value(definition()).unwrap();
        assert!(stored["steps"][0].get("servers").is_none() && stored["steps"][0].get("files").is_none());
        let reread: wire::WorkflowDefinition = serde_json::from_value(stored.clone()).unwrap();
        assert_eq!(serde_json::to_value(&reread).unwrap(), stored);
        assert_eq!(definition_digest(&reread).unwrap(), definition_digest(&definition()).unwrap());
    }

    #[test]
    fn codex_never_runs_a_step_with_connectors_or_without_files() {
        let mut job = definition();
        job.steps[0].harness = wire::HarnessId::parse("codex").unwrap();
        job.steps[0].model = "test-model".into();
        assert!(validate(&job, &context()).unwrap_err().contains("cannot run this workflow"), "with a connector");
        job.grants.clear();
        assert!(validate(&job, &context()).unwrap_err().contains("cannot run this workflow"), "with no files at all");
        assert!(crate::workflow_run::policy_for_definition(&job).is_err());
    }

    #[test]
    fn options_offer_worktree_jobs_only_where_validation_accepts_them() {
        let (_scratch, core) = test_support::core();
        let options = crate::api::workflow_harness_options(&core);
        let claude = options.iter().find(|harness| harness.id == "claude").unwrap();
        assert!(claude.connectors_allowed && claude.worktree_allowed);
        let codex = options.iter().find(|harness| harness.id == "codex").unwrap();
        assert!(codex.worktree_allowed && !codex.connectors_allowed, "Codex is offered for worktree steps only");
        assert!(codex.connectors_reason.as_deref().is_some_and(|reason| !reason.is_empty()), "with the gate's reason");
        let mut job = definition();
        job.project_id = Some("p".into());
        job.files = wire::WorkflowFiles::Worktree;
        job.grants.clear();
        for harness in &options {
            job.steps[0].harness = wire::HarnessId::parse(&harness.id).unwrap();
            job.steps[0].model = harness.models.first().map(|model| model.id.clone()).unwrap_or_else(|| "m".into());
            let context = ValidationContext { adapters: vec![AdapterFacts { id: harness.id.clone(), models: vec![] }], servers: BTreeSet::new(), servers_unknown: None, org_admin: BTreeMap::new() };
            assert_eq!(validate(&job, &context).is_ok(), harness.worktree_allowed, "{}", harness.id);
        }
    }

    fn health(entries: &[(&str, Option<bool>)]) -> crate::marketplace::ClaudeSdkConfiguration {
        crate::marketplace::ClaudeSdkConfiguration {
            connector_health: entries.iter().map(|(name, state)| ((*name).to_owned(), *state)).collect(),
            ..Default::default()
        }
    }

    #[test]
    fn each_granted_connector_reports_its_state_and_a_blocked_one_names_itself() {
        let mut two = definition();
        two.grants[0].server = "claude.ai Slack".into();
        two.grants.push(wire::WorkflowGrant { server: "claude.ai Linear".into(), read: true, write: wire::WorkflowWriteAccess::Never });
        use wire::WorkflowConnectorState as S;
        let states = |configuration: Option<&crate::marketplace::ClaudeSdkConfiguration>| -> Vec<S> {
            connector_states(&two, configuration).into_iter().map(|status| status.state).collect()
        };
        assert_eq!(states(None), vec![S::Unknown, S::Unknown], "not asked yet is unknown, never blocked");
        assert_eq!(states(Some(&health(&[("claude.ai Slack", Some(true)), ("claude.ai Linear", Some(true))]))), vec![S::Connected, S::Connected]);
        let signed_out = health(&[("claude.ai Slack", Some(false))]);
        assert_eq!(states(Some(&signed_out)), vec![S::NeedsSignIn, S::Missing]);
        let summary = unavailable_summary(&two, Some(&signed_out)).unwrap();
        assert!(summary.contains("Slack needs you to sign in again"), "{summary}");
        assert!(summary.contains("Linear is no longer connected"), "{summary}");
        assert_eq!(unavailable_summary(&two, None), None);
        assert_eq!(unavailable_summary(&two, Some(&health(&[("claude.ai Slack", None), ("claude.ai Linear", Some(true))]))), None, "no verdict lets it start");
        assert_eq!(connector_label("claude.ai Slack"), "Slack");
    }

    #[test]
    fn an_unchecked_connector_stops_the_run_only_when_the_sidecar_will_not_wait_for_it() {
        let granting = |servers: &[&str]| {
            let mut granted = definition();
            granted.grants = servers
                .iter()
                .map(|server| wire::WorkflowGrant { server: (*server).into(), read: true, write: wire::WorkflowWriteAccess::Never })
                .collect();
            granted
        };
        let failed = crate::marketplace::ClaudeSdkConfiguration {
            diagnostics: vec![crate::marketplace::CapabilityDiscoveryDiagnostic {
                stage: "runtime".into(),
                status: "unavailable".into(),
                message: "Claude CLI is not installed".into(),
            }],
            ..Default::default()
        };

        let mixed = granting(&["claude.ai Slack", "Local Echo"]);
        assert_eq!(
            unavailable_summary(&mixed, None).as_deref(),
            Some("Bridge could not check Local Echo on this machine, so the run did not start."),
        );
        assert_eq!(
            unavailable_summary(&mixed, Some(&failed)).as_deref(),
            Some("Bridge could not check Local Echo on this machine (Claude CLI is not installed), so the run did not start."),
        );
        for servers in [&["claude.ai Slack"][..], &[]] {
            assert_eq!(unavailable_summary(&granting(servers), None), None, "{servers:?}");
            assert_eq!(unavailable_summary(&granting(servers), Some(&failed)), None, "{servers:?}");
        }
        // A usable answer decides on its own.
        let missing = unavailable_summary(&mixed, Some(&health(&[("claude.ai Slack", Some(true))]))).unwrap();
        assert!(missing.contains("Local Echo is no longer connected"), "{missing}");
        assert_eq!(unavailable_summary(&mixed, Some(&health(&[("claude.ai Slack", Some(true)), ("Local Echo", Some(true))]))), None);
    }

    #[test]
    fn cost_estimates_follow_the_last_runs_and_the_expected_runs() {
        let (dir, db) = db();
        let saved = save(&db, dir.path(), None, &definition(), CreatedBy::User).unwrap().workflow;
        let now = chrono::DateTime::parse_from_rfc3339("2026-11-24T00:00:00Z").unwrap().with_timezone(&Utc);
        assert_eq!(cost_estimates(&db, &saved, now).unwrap(), (None, None), "no runs, no estimate");
        let insert = |id: &str, cost: Option<i64>, status: &str, dry: bool, created: &str| {
            db.execute(
                "INSERT INTO workflow_runs(id,workflow_id,revision_id,trigger_kind,occasion,idempotency_key,status,dry_run,cost_microusd,created_at)
                 VALUES(?1,?2,?3,'manual',?1,?1,?4,?5,?6,?7)",
                params![id, saved.id, saved.revision_id, status, dry, cost, created],
            ).unwrap();
        };
        insert("a", Some(10_000), "succeeded", false, "2026-11-20T00:00:00Z");
        insert("b", Some(20_000), "failed", false, "2026-11-21T00:00:00Z");
        insert("c", Some(900_000), "succeeded", true, "2026-11-22T00:00:00Z");
        insert("d", None, "succeeded", false, "2026-11-23T00:00:00Z");
        let (average, monthly) = cost_estimates(&db, &saved, now).unwrap();
        assert_eq!(average, Some(15_000), "dry runs and unknown costs are left out");
        // Weekdays at 09:00 in Kolkata: 21 or 22 fires in the next 30 days.
        let monthly = monthly.unwrap();
        assert!((21 * 15_000..=22 * 15_000).contains(&monthly), "{monthly}");
        let mut manual = definition();
        manual.trigger = wire::WorkflowTrigger::Manual;
        let manual = save(&db, dir.path(), Some(&saved.id), &manual, CreatedBy::User).unwrap().workflow;
        assert_eq!(cost_estimates(&db, &manual, now).unwrap(), (Some(15_000), Some(3 * 15_000)), "on demand: the real runs of the last 30 days, not the dry one");
    }

    #[test]
    fn listening_for_an_event_or_another_event_needs_approval_again() {
        let event = |kind, repo: Option<&str>| wire::WorkflowTrigger::Event { event: kind, repo: repo.map(str::to_owned), channel: None, from: None, batch: None };
        let mut scheduled = definition();
        let mut listening = definition();
        listening.trigger = event(wire::WorkflowEventKind::SlackMention, None);
        assert!(widens(&scheduled, &listening), "turning an event trigger on");
        let mut other = listening.clone();
        other.trigger = event(wire::WorkflowEventKind::SlackDirectMessage, None);
        assert!(widens(&listening, &other), "another event");
        let mut batched = listening.clone();
        if let wire::WorkflowTrigger::Event { batch, .. } = &mut batched.trigger {
            *batch = Some(wire::WorkflowBatch { cron: "0 9 * * *".into(), timezone: "UTC".into() });
        }
        assert!(!widens(&listening, &batched), "batching only changes when it runs");
        scheduled.trigger = wire::WorkflowTrigger::Manual;
        assert!(!widens(&listening, &scheduled), "turning it off narrows");
    }

    #[test]
    fn every_mutation_publishes_workflows_changed() {
        let (_scratch, core) = test_support::core();
        let mut events = core.events.subscribe();
        let mut candidate = definition();
        // No connector grants, so validation never asks Claude's configuration.
        candidate.grants.clear();

        let saved = crate::api::save_workflow(&core, &wire::SaveWorkflowParams { workflow_id: None, definition: candidate })
            .unwrap()
            .workflow;
        let id = saved.id.clone();
        crate::api::approve_workflow(&core, &wire::ApproveWorkflowParams { workflow_id: id.clone(), revision_id: saved.revision_id })
            .unwrap();
        crate::api::set_workflow_enabled(&core, &wire::SetWorkflowEnabledParams { workflow_id: id.clone(), enabled: false }).unwrap();
        crate::api::delete_workflow(&core, &wire::DeleteWorkflowParams { workflow_id: id.clone() }).unwrap();

        let mut published = 0;
        while let Ok(event) = events.try_recv() {
            if let crate::events::CoreEvent::WorkflowsChanged { workflow_id } = event {
                assert_eq!(workflow_id, id);
                published += 1;
            }
        }
        assert_eq!(published, 4, "save, approve, disable and delete each publish once");
        // A client that lagged through all of it still learns to refetch.
        assert!(events.reconciliation_events().iter().any(|event| matches!(
            event,
            crate::events::CoreEvent::WorkflowsChanged { workflow_id } if *workflow_id == id
        )));
    }

    #[test]
    fn always_allow_matches_a_configured_server_by_its_wire_name() {
        let mut spaced = definition();
        spaced.grants = vec![wire::WorkflowGrant { server: "claude.ai Slack".into(), read: true, write: wire::WorkflowWriteAccess::Ask }];
        spaced.always_allow = vec!["mcp__claude_ai_Slack__slack_send_message".into()];
        let mut context = context();
        context.servers.insert("claude.ai Slack".into());
        assert_eq!(validate(&spaced, &context), Ok(()));
        assert_eq!(wire_server_name("claude.ai Slack"), "claude_ai_Slack");
        assert_eq!(wire_server_name("linear-prod_2"), "linear-prod_2");
    }

    #[test]
    fn a_camel_case_connector_tool_is_an_exact_identity_and_a_write() {
        let mut atlassian = definition();
        atlassian.grants = vec![wire::WorkflowGrant { server: "claude.ai Atlassian".into(), read: true, write: wire::WorkflowWriteAccess::Ask }];
        atlassian.always_allow = vec!["mcp__claude_ai_Atlassian__createJiraIssue".into()];
        let mut context = context();
        context.servers.insert("claude.ai Atlassian".into());
        assert_eq!(validate(&atlassian, &context), Ok(()), "Always allow can record a camelCase tool");
        assert_eq!(split_identity("mcp__claude_ai_Atlassian__getJiraIssue"), Some(("claude_ai_Atlassian", "getJiraIssue")));
        // Its words are never read as a verb: it asks like any write.
        assert_eq!(tool_class("mcp__claude_ai_Atlassian__getJiraIssue"), ToolClass::Write);
        assert_eq!(split_identity("mcp__claude_ai_Atlassian__"), None);
        assert_eq!(split_identity("getJiraIssue"), None);
    }

    #[test]
    fn tool_class_fails_closed_to_write() {
        assert_eq!(tool_class("mcp__claude_ai_Slack__slack_read_thread"), ToolClass::Read);
        assert_eq!(tool_class("mcp__claude_ai_Linear__list_issues"), ToolClass::Read);
        assert_eq!(tool_class("mcp__claude_ai_Slack__slack_send_message"), ToolClass::Write);
        // A read verb next to a mutation word is a write.
        assert_eq!(tool_class("mcp__claude_ai_Slack__get_or_create_channel"), ToolClass::Write);
        // An unknown verb, a built-in, or a malformed name is a write.
        assert_eq!(tool_class("mcp__claude_ai_Slack__slack_frobnicate"), ToolClass::Write);
        assert_eq!(tool_class("Bash"), ToolClass::Write);
        assert_eq!(tool_class("mcp__claude_ai_Slack__Slack_Read"), ToolClass::Write);
    }

    #[test]
    fn saving_a_project_workflow_exports_a_round_tripping_toml_file_and_keeps_path_stable() {
        let dir = tempfile::tempdir().unwrap();
        let repo = tempfile::tempdir().unwrap();
        let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
        db.execute(
            "INSERT INTO projects(id,name,path,created_at) VALUES('p1','App',?1,'now')",
            params![repo.path().to_string_lossy().as_ref()],
        )
        .unwrap();

        let mut def = definition();
        def.name = "Daily PR Triage".into();
        def.project_id = Some("p1".into());
        let saved = save(&db, dir.path(), None, &def, CreatedBy::User).unwrap().workflow;
        assert_eq!(saved.repo_file_path.as_deref(), Some(".bridge/workflows/daily-pr-triage.toml"));
        assert_eq!(saved.repo_file_error, None);

        let full = repo.path().join(".bridge/workflows/daily-pr-triage.toml");
        let text = std::fs::read_to_string(&full).unwrap();
        let parsed = crate::workflow_repo_file::parse(&text, "p1").unwrap();
        assert_eq!(parsed, def);
        assert_eq!(definition_digest(&parsed).unwrap(), definition_digest(&def).unwrap());

        // Renaming and editing updates the same file and keeps the assigned path stable.
        def.name = "Morning PR Triage".into();
        def.steps[0].instructions = "Updated instructions.".into();
        let updated = save(&db, dir.path(), Some(&saved.id), &def, CreatedBy::User).unwrap().workflow;
        assert_eq!(updated.repo_file_path.as_deref(), Some(".bridge/workflows/daily-pr-triage.toml"));
        assert_eq!(updated.repo_file_error, None);
        let updated_text = std::fs::read_to_string(&full).unwrap();
        assert_eq!(crate::workflow_repo_file::parse(&updated_text, "p1").unwrap(), def);

        // List summary carries repo_file_path too.
        let summaries = list(&db, None).unwrap();
        assert_eq!(summaries[0].repo_file_path.as_deref(), Some(".bridge/workflows/daily-pr-triage.toml"));
        assert_eq!(summaries[0].repo_file_error, None);

        // A second workflow with the same name gets a distinct file even if
        // the first workflow's file was removed from disk (DB taken-path guard).
        std::fs::remove_file(&full).unwrap();
        let mut second_def = definition();
        second_def.name = "Daily PR Triage".into();
        second_def.project_id = Some("p1".into());
        let second = save(&db, dir.path(), None, &second_def, CreatedBy::User).unwrap().workflow;
        let second_path = second.repo_file_path.clone().unwrap();
        assert_ne!(second_path, ".bridge/workflows/daily-pr-triage.toml");
        assert!(repo.path().join(&second_path).is_file());
        // Re-saving the first workflow restores its original path without touching the second.
        save(&db, dir.path(), Some(&saved.id), &def, CreatedBy::User).unwrap();
        assert_eq!(std::fs::read_to_string(&full).unwrap(), updated_text);
    }

    #[test]
    fn no_project_workflows_stay_database_only_and_moves_or_deletes_clean_up() {
        let dir = tempfile::tempdir().unwrap();
        let repo_a = tempfile::tempdir().unwrap();
        let repo_b = tempfile::tempdir().unwrap();
        let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
        db.execute(
            "INSERT INTO projects(id,name,path,created_at) VALUES('a','A',?1,'now'),('b','B',?2,'now')",
            params![repo_a.path().to_string_lossy().as_ref(), repo_b.path().to_string_lossy().as_ref()],
        )
        .unwrap();

        // Start as no-project: no file anywhere.
        let mut def = definition();
        def.name = "Release Notes".into();
        let saved = save(&db, dir.path(), None, &def, CreatedBy::User).unwrap().workflow;
        assert_eq!(saved.repo_file_path, None);
        assert_eq!(saved.repo_file_error, None);

        // Move to project A -> exported in A.
        def.project_id = Some("a".into());
        let in_a = save(&db, dir.path(), Some(&saved.id), &def, CreatedBy::User).unwrap().workflow;
        let path_a = in_a.repo_file_path.clone().unwrap();
        assert!(repo_a.path().join(&path_a).is_file());

        // Move to project B -> removed from A, exported in B.
        def.project_id = Some("b".into());
        let in_b = save(&db, dir.path(), Some(&saved.id), &def, CreatedBy::User).unwrap().workflow;
        let path_b = in_b.repo_file_path.clone().unwrap();
        assert!(!repo_a.path().join(&path_a).exists());
        assert!(repo_b.path().join(&path_b).is_file());

        // Manual deletion of file on disk leaves workflow intact; next save re-exports it.
        std::fs::remove_file(repo_b.path().join(&path_b)).unwrap();
        assert!(get(&db, &saved.id).unwrap().is_some());
        save(&db, dir.path(), Some(&saved.id), &def, CreatedBy::User).unwrap();
        assert!(repo_b.path().join(&path_b).is_file());

        // Move to no-project -> removed from B, metadata cleared.
        def.project_id = None;
        let detached = save(&db, dir.path(), Some(&saved.id), &def, CreatedBy::User).unwrap().workflow;
        assert!(!repo_b.path().join(&path_b).exists());
        assert_eq!(detached.repo_file_path, None);
        assert_eq!(detached.repo_file_error, None);

        // Re-attach to A and delete -> file removed from A.
        def.project_id = Some("a".into());
        let back_in_a = save(&db, dir.path(), Some(&saved.id), &def, CreatedBy::User).unwrap().workflow;
        let final_path = back_in_a.repo_file_path.clone().unwrap();
        assert!(repo_a.path().join(&final_path).is_file());
        delete(&db, dir.path(), &saved.id).unwrap();
        assert!(!repo_a.path().join(&final_path).exists());
    }

    #[test]
    fn a_synced_update_or_tombstone_removes_the_exported_repo_file() {
        let dir = tempfile::tempdir().unwrap();
        let repo = tempfile::tempdir().unwrap();
        let mut db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
        db.execute(
            "INSERT INTO projects(id,name,path,created_at) VALUES('p1','App',?1,'now')",
            params![repo.path().to_string_lossy().as_ref()],
        )
        .unwrap();
        let mut def = definition();
        def.project_id = Some("p1".into());

        // A pulled update detaches the workflow from its project.
        let saved = save(&db, dir.path(), None, &def, CreatedBy::User).unwrap().workflow;
        let exported = repo.path().join(saved.repo_file_path.as_deref().unwrap());
        assert!(exported.is_file());
        let mut pulled = def.clone();
        pulled.project_id = None;
        pulled.expected_result = "Synced from another Mac.".into();
        let tx = db.transaction().unwrap();
        assert_eq!(apply_synced_workflow(&tx, &saved.id, &pulled, "now").unwrap(), ApplyWorkflowOutcome::Updated);
        tx.commit().unwrap();
        let synced = get(&db, &saved.id).unwrap().unwrap();
        assert_eq!(synced.repo_file_path, None);
        assert_eq!(synced.repo_file_error, None);
        assert!(!exported.exists(), "the detached workflow's repo file is removed");

        // A tombstone deletes the workflow and its repo file.
        let saved = save(&db, dir.path(), None, &def, CreatedBy::User).unwrap().workflow;
        let exported = repo.path().join(saved.repo_file_path.as_deref().unwrap());
        assert!(exported.is_file());
        let tx = db.transaction().unwrap();
        assert!(delete_synced_workflow(&tx, &saved.id, None).unwrap().is_some());
        tx.commit().unwrap();
        assert!(!exported.exists(), "a tombstoned workflow's repo file is removed");
    }

    #[test]
    fn export_failure_records_error_without_blocking_save_and_clears_on_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let missing_repo = dir.path().join("does-not-exist");
        let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
        db.execute(
            "INSERT INTO projects(id,name,path,created_at) VALUES('p1','Missing',?1,'now')",
            params![missing_repo.to_string_lossy().as_ref()],
        )
        .unwrap();

        let mut def = definition();
        def.project_id = Some("p1".into());
        let saved = save(&db, dir.path(), None, &def, CreatedBy::User).unwrap().workflow;
        assert_eq!(saved.repo_file_path, None, "never claim a path that was not written");
        assert!(saved.repo_file_error.is_some());

        // Once the checkout exists, saving again exports and clears the error.
        std::fs::create_dir_all(&missing_repo).unwrap();
        let recovered = save(&db, dir.path(), Some(&saved.id), &def, CreatedBy::User).unwrap().workflow;
        assert_eq!(recovered.repo_file_path.as_deref(), Some(".bridge/workflows/morning-brief.toml"));
        assert_eq!(recovered.repo_file_error, None);
        let exported = missing_repo.join(".bridge/workflows/morning-brief.toml");
        assert!(exported.is_file());

        // If a later save fails on the same project (target replaced by a dir),
        // the previously assigned repo_file_path is kept while repo_file_error reports the problem.
        std::fs::remove_file(&exported).unwrap();
        std::fs::create_dir(&exported).unwrap();
        let broken = save(&db, dir.path(), Some(&saved.id), &def, CreatedBy::User).unwrap().workflow;
        assert_eq!(broken.repo_file_path.as_deref(), Some(".bridge/workflows/morning-brief.toml"));
        assert!(broken.repo_file_error.is_some());
    }

    #[test]
    fn action_step_validation() {
        use test_support::org_digest;
        let mut context = context();
        let digest = org_digest("org_a");
        assert_eq!(
            validate(&digest, &context).unwrap_err(),
            "You do not administer that organization, so this step cannot write its insights"
        );
        context.org_admin.insert("org_a".into(), OrgAdmin::Org);
        assert_eq!(validate(&digest, &context), Ok(()), "an org admin's digest, with empty instructions");

        let mut worded = digest.clone();
        worded.steps[0].instructions = "Also email me.".into();
        assert_eq!(validate(&worded, &context).unwrap_err(), "A step that writes an organization insight takes no instructions");
        let mut granted = digest.clone();
        granted.grants.push(wire::WorkflowGrant { server: "claude_ai_Slack".into(), read: true, write: wire::WorkflowWriteAccess::Never });
        assert_eq!(validate(&granted, &context).unwrap_err(), "A workflow that writes an organization insight grants no connectors");
        let mut filed = digest.clone();
        filed.project_id = Some("p".into());
        filed.files = wire::WorkflowFiles::Worktree;
        assert_eq!(validate(&filed, &context).unwrap_err(), "a step that writes an organization insight uses no files");
        // Nor may another step keep a worktree for the workflow.
        let mut mixed = digest.clone();
        mixed.project_id = Some("p".into());
        mixed.files = wire::WorkflowFiles::Worktree;
        mixed.steps[0].files = Some(wire::WorkflowFiles::None);
        let mut worker = definition().steps[0].clone();
        worker.files = Some(wire::WorkflowFiles::Worktree);
        mixed.steps.push(worker);
        assert_eq!(validate(&mixed, &context).unwrap_err(), "A workflow that writes an organization insight uses no worktree");
        // Ids Bridge Cloud would refuse, for an org admin too.
        let with_scope = |scope: wire::OrgInsightScope| {
            let mut definition = digest.clone();
            definition.steps[0].action = Some(wire::WorkflowStepAction::OrgInsight { org_id: "org_a".into(), scope });
            definition
        };
        for scope in [
            wire::OrgInsightScope::Team { team_id: "../x".into() },
            wire::OrgInsightScope::Team { team_id: "a b".into() },
            wire::OrgInsightScope::Person { person_id: Some("a b".into()) },
            wire::OrgInsightScope::Person { person_id: Some("u".repeat(256)) },
        ] {
            assert_eq!(validate(&with_scope(scope.clone()), &context).unwrap_err(), "That is not a team or person id.", "{scope:?}");
        }

        // A team admin writes their teams' and people's insights, never the org's.
        context.org_admin.insert("org_a".into(), OrgAdmin::Teams(BTreeSet::from(["team_1".to_owned()])));
        assert_eq!(validate(&digest, &context).unwrap_err(), "Only the organization's owners and admins can write its organization insight");
        let scoped = |scope: wire::OrgInsightScope| {
            let mut definition = digest.clone();
            definition.steps[0].action = Some(wire::WorkflowStepAction::OrgInsight { org_id: "org_a".into(), scope });
            definition
        };
        assert_eq!(validate(&scoped(wire::OrgInsightScope::Team { team_id: "team_1".into() }), &context), Ok(()));
        assert_eq!(validate(&scoped(wire::OrgInsightScope::Team { team_id: "team_2".into() }), &context).unwrap_err(), "You do not administer that team");
        assert_eq!(validate(&scoped(wire::OrgInsightScope::Person { person_id: Some("p_1".into()) }), &context), Ok(()));
        assert_eq!(validate(&scoped(wire::OrgInsightScope::Person { person_id: Some("a/b".into()) }), &context).unwrap_err(), "That is not a team or person id.");

        // An agent step keeps every existing rule.
        let mut agent = definition();
        agent.steps[0].instructions = " ".into();
        assert_eq!(validate(&agent, &context).unwrap_err(), "Tell the workflow what to do");
    }

    #[test]
    fn org_admin_comes_from_the_cached_owner_list() {
        let (_dir, core) = test_support::core();
        let db = core.db.lock().unwrap();
        let row = |id: &str, kind: &str, org: Option<&str>, role: &str| crate::cloud_sync::store::CloudOwnerRow {
            owner_id: id.into(),
            kind: kind.into(),
            name: id.into(),
            org_id: org.map(str::to_owned),
            parent_owner_id: None,
            role: role.into(),
            workos_organization_id: None,
        };
        let tx = db.unchecked_transaction().unwrap();
        crate::cloud_sync::store::replace_owners(&tx, "ana", &[
            row("own_org_a", "org", Some("org_a"), "org_admin"),
            row("own_org_b", "org", Some("org_b"), "member"),
            row("team_1", "team", Some("org_b"), "team_admin"),
            row("team_2", "team", Some("org_b"), "member"),
            row("own_org_c", "org", Some("org_c"), "member"),
            row("team_3", "team", Some("org_a"), "team_admin"),
            // Under team_1, two deep, and under a team ana only belongs to.
            crate::cloud_sync::store::CloudOwnerRow { parent_owner_id: Some("team_1".into()), ..row("team_4", "team", Some("org_b"), "member") },
            crate::cloud_sync::store::CloudOwnerRow { parent_owner_id: Some("team_4".into()), ..row("team_5", "team", Some("org_b"), "member") },
            crate::cloud_sync::store::CloudOwnerRow { parent_owner_id: Some("team_2".into()), ..row("team_6", "team", Some("org_b"), "member") },
        ], Utc::now()).unwrap();
        tx.commit().unwrap();
        let admin = org_admin_of(&db, "ana").unwrap();
        assert_eq!(admin.get("org_a"), Some(&OrgAdmin::Org), "an org admin who is also a team admin administers the org");
        assert_eq!(admin.get("own_org_a"), None, "keyed by organization id, not owner id");
        assert_eq!(
            admin.get("org_b"),
            Some(&OrgAdmin::Teams(BTreeSet::from(["team_1".to_owned(), "team_4".to_owned(), "team_5".to_owned()]))),
            "a team admin's subtree, and nothing beside it"
        );
        assert_eq!(admin.get("org_c"), None, "a member administers nothing");
        assert!(org_admin_of(&db, "bea").unwrap().is_empty());
    }
}
