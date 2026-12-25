//! The `workflow` collection: portable workflow definitions and triggers, so a
//! second Mac starts with the same repeatable jobs.
//!
//! Only the current revision's definition travels, with the person's own
//! "always allow" grants as its `always_allow` (personal sync: every copy
//! belongs to the same person; a pulled list replaces this person's grants
//! here). Runs, effects, run steps, events, ingress items, approvals, and
//! local enablement stay on the Mac that owns them. Any definition tied to a local project or containing an absolute
//! path, local project/workspace id, credential reference/secret, or connector
//! account id is refused before queueing with a visible reason rather than
//! stripped and sent. Pulled workflows arrive disabled with their triggers off
//! until the person enables and approves them on this device.

use super::collection::{Applied, Collection, LocalChange, LocalChanges, LocalRefusal, PulledRecord};
use super::store;
use crate::events::CoreEvent;
use crate::runtime::BridgeCore;
use crate::workflow_schedule::Schedule;
use crate::workflows::{self, ApplyWorkflowOutcome};
use crate::BridgeError;
use bridge_protocol::messages as wire;
use chrono::Utc;
use regex::Regex;
use rusqlite::{Connection, Transaction};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

pub(crate) const NAME: &str = "workflow";
pub(crate) const SCHEMA_VERSION: u32 = 1;
const ACCOUNT: &str = "account";
const MAX_MODEL_CHARS: usize = 200;
const MAX_EFFORT_CHARS: usize = 64;
const MIN_LOCAL_ID_MATCH_LEN: usize = 8;
const REFUSED: &str = "A workflow from another device could not be used by this version of Bridge, so it was not applied.";

#[derive(Default)]
pub(crate) struct Workflows {
    /// Workflows created or updated on the page being applied.
    touched: Mutex<BTreeSet<String>>,
    /// Workflows removed by tombstones on the page being applied.
    deleted: Mutex<BTreeSet<String>>,
    /// Active run sessions to stop after a tombstone commits.
    stop_sessions: Mutex<Vec<String>>,
}

impl Workflows {
    fn mark_touched(&self, id: &str) {
        self.deleted.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(id);
        self.touched.lock().unwrap_or_else(std::sync::PoisonError::into_inner).insert(id.to_owned());
    }

    fn mark_deleted(&self, id: &str, active_sessions: Vec<String>) {
        self.touched.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(id);
        self.deleted.lock().unwrap_or_else(std::sync::PoisonError::into_inner).insert(id.to_owned());
        if !active_sessions.is_empty() {
            self.stop_sessions
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .extend(active_sessions);
        }
    }
}

/// Local project/workspace identifiers and paths present on this Mac, loaded
/// once per gather pass so definitions naming them are refused before queueing.
#[derive(Default)]
struct LocalDeviceRefs {
    ids: Vec<String>,
    paths: Vec<String>,
}

fn load_local_device_refs(db: &Connection) -> Result<LocalDeviceRefs, BridgeError> {
    let mut refs = LocalDeviceRefs::default();
    for query in [
        "SELECT id, path FROM projects",
        "SELECT id, path FROM workspaces",
    ] {
        let mut statement = db.prepare(query)?;
        let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
        for row in rows {
            let (id, path) = row?;
            if id.len() >= MIN_LOCAL_ID_MATCH_LEN {
                refs.ids.push(id);
            }
            if path.len() >= 2 {
                refs.paths.push(path);
            }
        }
    }
    Ok(refs)
}

// --- portability / refusal checks -------------------------------------------

static URL_SCHEME_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r#"(?i)\b(?:https?|mailto|slack|linear|notion|github)://[^\s"'`)\]}]+"#).ok()
});
static FILE_URI_RE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?i)\bfile://").ok());
static HOME_PATH_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r#"(?:^|[\s"'`(\[{=,:])~/[^\s"'`)\]}]+"#).ok());
static UNIX_ROOT_PATH_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r#"(?:^|[\s"'`(\[{=,:])/(?:Users|home|tmp|var|etc|opt|usr|bin|sbin|Applications|Library|Volumes|private|System|dev|mnt|srv|root|proc|run|nix|workspace|workspaces)(?:/[^\s"'`)\]}]*)?(?:$|[\s"'`)\]},;:.])"#,
    )
    .ok()
});
static MULTI_SEGMENT_POSIX_PATH_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r#"(?:^|[\s"'`(\[{=,:])/[A-Za-z0-9._-]+/[A-Za-z0-9._~/-]+"#).ok());
static WINDOWS_DRIVE_PATH_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r#"(?:^|[\s"'`(\[{=,:])[A-Za-z]:[/\\][^\s"'`)\]}]+"#).ok());
static WINDOWS_UNC_PATH_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r#"(?:^|[\s"'`(\[{=,:])\\\\[A-Za-z0-9._-]+\\[^\s"'`)\]}]+"#).ok());
static LOCAL_ID_ASSIGNMENT_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r#"(?i)\b(?:project_id|projectId|workspace_id|workspaceId|session_id|sessionId)\s*[:=]\s*["']?[A-Za-z0-9._:-]+"#)
        .ok()
});
static LOCAL_SCOPE_TOKEN_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?i)\bworkspace:[A-Za-z0-9._:-]+").ok());
static CREDENTIAL_REF_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r#"(?:\bsec_[A-Za-z0-9_-]{6,}\b|(?i:\b(?:credential_id|credentialId|secret_ref|secretRef|secret_id|secretId)\s*[:=]\s*["']?[A-Za-z0-9._:-]+)|\$\{?[A-Z0-9_]*(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET|PASSWORD|PRIVATE_KEY|TOKEN|CREDENTIAL)[A-Z0-9_]*\}?)"#,
    )
    .ok()
});
static CONNECTOR_ACCOUNT_REF_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r#"(?:(?i:\b(?:connector_account_id|connectorAccountId|account_id|accountId|account_identity|accountIdentity|installation_id|installationId|team_id|teamId|org_id|orgId|tenant_id|tenantId)\s*[:=]\s*["']?[A-Za-z0-9._/@:-]+)|\b(?:acct|conn|conacct|inst|oauth)_[A-Za-z0-9_-]{4,}\b|\bT[A-Z0-9]{4,}/[UW][A-Z0-9]{4,}\b)"#,
    )
    .ok()
});
static UUID_TOKEN_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b").ok()
});

fn re_is_match(re: &LazyLock<Option<Regex>>, text: &str) -> bool {
    re.as_ref().is_some_and(|compiled| compiled.is_match(text))
}

fn contains_token(haystack: &str, needle: &str) -> bool {
    let mut start = 0;
    let step = needle.chars().next().map_or(1, char::len_utf8);
    while let Some(offset) = haystack[start..].find(needle) {
        let begin = start + offset;
        let end = begin + needle.len();
        let left_ok = haystack[..begin]
            .chars()
            .next_back()
            .is_none_or(|ch| !ch.is_ascii_alphanumeric() && ch != '_');
        let right_ok = haystack[end..]
            .chars()
            .next()
            .is_none_or(|ch| !ch.is_ascii_alphanumeric() && ch != '_');
        if left_ok && right_ok {
            return true;
        }
        start = begin + step;
    }
    false
}

/// Whether `text` names an absolute local path (home, root, drive, UNC, or
/// `file:` URI). Shared with the memory collection.
pub(super) fn has_absolute_path(text: &str) -> bool {
    if re_is_match(&FILE_URI_RE, text) {
        return true;
    }
    let without_urls = URL_SCHEME_RE
        .as_ref()
        .map_or_else(|| std::borrow::Cow::Borrowed(text), |re| re.replace_all(text, " "));
    re_is_match(&HOME_PATH_RE, &without_urls)
        || re_is_match(&UNIX_ROOT_PATH_RE, &without_urls)
        || re_is_match(&MULTI_SEGMENT_POSIX_PATH_RE, &without_urls)
        || re_is_match(&WINDOWS_DRIVE_PATH_RE, &without_urls)
        || re_is_match(&WINDOWS_UNC_PATH_RE, &without_urls)
}

fn has_local_project_or_workspace_id(text: &str, local: Option<&LocalDeviceRefs>) -> bool {
    if re_is_match(&LOCAL_ID_ASSIGNMENT_RE, text) || re_is_match(&LOCAL_SCOPE_TOKEN_RE, text) {
        return true;
    }
    if let Some(local) = local {
        if local.ids.iter().any(|id| contains_token(text, id)) {
            return true;
        }
    }
    false
}

fn has_local_device_path(text: &str, local: Option<&LocalDeviceRefs>) -> bool {
    local.is_some_and(|local| local.paths.iter().any(|path| text.contains(path.as_str())))
}

fn has_credential_reference(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    if lower.contains("[secret:")
        || lower.contains("/credential-proxy/")
        || lower.contains("bridge_proxy_pass")
        || lower.contains("x-bridge-proxy-auth")
        || lower.contains("keychain://")
        || lower.contains("op://")
        || lower.contains("vault://")
        || re_is_match(&CREDENTIAL_REF_RE, text)
    {
        return true;
    }
    let sanitized = crate::secret_interception::sanitize(text);
    !sanitized.interceptions.is_empty() || sanitized.text != text
}

fn has_connector_account_id(text: &str) -> bool {
    re_is_match(&CONNECTOR_ACCOUNT_REF_RE, text)
}

fn server_has_account_id(server: &str) -> bool {
    server.contains('@')
        || re_is_match(&UUID_TOKEN_RE, server)
        || re_is_match(&CONNECTOR_ACCOUNT_REF_RE, server)
}

/// Every free-text field in a workflow definition inspected for local paths,
/// project/workspace ids, credentials, and connector account ids.
fn definition_text_fields(definition: &wire::WorkflowDefinition) -> Vec<&str> {
    let mut fields = vec![definition.name.as_str(), definition.expected_result.as_str()];
    for step in &definition.steps {
        fields.push(step.instructions.as_str());
        fields.push(step.model.as_str());
        if let Some(effort) = step.effort.as_deref() {
            fields.push(effort);
        }
        if let Some(servers) = &step.servers {
            for server in servers {
                fields.push(server.as_str());
            }
        }
    }
    for grant in &definition.grants {
        fields.push(grant.server.as_str());
    }
    for identity in &definition.always_allow {
        fields.push(identity.as_str());
    }
    if let wire::WorkflowTrigger::Event { repo, channel, from, .. } = &definition.trigger {
        if let Some(repo) = repo.as_deref() {
            fields.push(repo);
        }
        if let Some(channel) = channel.as_deref() {
            fields.push(channel);
        }
        if let Some(from) = from.as_deref() {
            fields.push(from);
        }
    }
    fields
}

/// Why `definition` cannot sync as a portable workflow, or `None` if clean.
/// Never strips and sends: any non-portable field refuses the whole workflow
/// with a plain-word reason naming it.
pub(crate) fn portability_refusal(definition: &wire::WorkflowDefinition) -> Option<String> {
    portability_refusal_with(definition, None)
}

fn portability_refusal_with(definition: &wire::WorkflowDefinition, local: Option<&LocalDeviceRefs>) -> Option<String> {
    let label = match definition.name.trim() {
        "" => "Unnamed workflow",
        name => name,
    };
    if definition.project_id.is_some()
        || definition.files == wire::WorkflowFiles::Worktree
        || definition.steps.iter().any(|step| step.files == Some(wire::WorkflowFiles::Worktree))
    {
        return Some(format!("Workflow \"{label}\" was not synced: it is tied to a local project."));
    }
    if definition.chain.is_some() {
        return Some(format!("Workflow \"{label}\" was not synced: it starts another workflow on this Mac."));
    }
    let fields = definition_text_fields(definition);
    if fields.iter().any(|text| has_credential_reference(text)) {
        return Some(format!("Workflow \"{label}\" was not synced: it contains a credential or secret reference."));
    }
    if fields.iter().any(|text| has_absolute_path(text) || has_local_device_path(text, local)) {
        return Some(format!("Workflow \"{label}\" was not synced: it contains a local file path."));
    }
    if fields.iter().any(|text| has_local_project_or_workspace_id(text, local)) {
        return Some(format!("Workflow \"{label}\" was not synced: it references a local project or workspace id."));
    }
    let server_account = definition.grants.iter().any(|grant| server_has_account_id(&grant.server))
        || definition
            .steps
            .iter()
            .filter_map(|step| step.servers.as_ref())
            .flatten()
            .any(|server| server_has_account_id(server));
    if server_account || fields.iter().any(|text| has_connector_account_id(text)) {
        return Some(format!("Workflow \"{label}\" was not synced: it contains a connector account id."));
    }
    None
}

// --- wire format -------------------------------------------------------------

fn step_payload(step: &wire::WorkflowStep) -> Value {
    let mut payload = json!({
        "harness": step.harness.as_str(),
        "model": step.model.trim(),
        "effort": step.effort.as_deref().map(str::trim),
        "instructions": step.instructions,
        "servers": step.servers,
        "files": step.files.map(|_| "none"),
    });
    // Only an action step carries the key, so every other workflow's payload
    // is byte-for-byte what older builds wrote.
    if let Some(action) = &step.action {
        payload["action"] = action_payload(action);
    }
    payload
}

fn action_payload(action: &wire::WorkflowStepAction) -> Value {
    match action {
        wire::WorkflowStepAction::OrgInsight { org_id, scope } => json!({
            "kind": "org_insight",
            "org_id": org_id,
            "scope": match scope {
                wire::OrgInsightScope::Org => json!({ "kind": "org" }),
                wire::OrgInsightScope::Team { team_id } => json!({ "kind": "team", "team_id": team_id }),
                wire::OrgInsightScope::Person { person_id } => json!({ "kind": "person", "person_id": person_id }),
            },
        }),
    }
}

fn trigger_payload(trigger: &wire::WorkflowTrigger) -> Value {
    match trigger {
        wire::WorkflowTrigger::Manual => json!({ "kind": "manual" }),
        wire::WorkflowTrigger::Schedule { cron, timezone } => json!({
            "kind": "schedule",
            "cron": cron,
            "timezone": timezone,
        }),
        wire::WorkflowTrigger::Event { event, repo, channel, from, batch } => json!({
            "kind": "event",
            "event": event,
            "repo": repo,
            "channel": channel,
            "from": from,
            "batch": batch.as_ref().map(|batch| json!({ "cron": batch.cron, "timezone": batch.timezone })),
        }),
    }
}

fn grant_payload(grant: &wire::WorkflowGrant) -> Value {
    json!({
        "server": grant.server,
        "read": grant.read,
        "write": grant.write,
    })
}

pub(crate) fn fuzz_payload(definition: &wire::WorkflowDefinition) -> Value {
    workflow_payload(definition)
}

fn workflow_payload(definition: &wire::WorkflowDefinition) -> Value {
    let steps: Vec<Value> = definition.steps.iter().map(step_payload).collect();
    let grants: Vec<Value> = definition.grants.iter().map(grant_payload).collect();
    json!({
        "name": definition.name.trim(),
        "expected_result": definition.expected_result,
        "steps": steps,
        "trigger": trigger_payload(&definition.trigger),
        "grants": grants,
        "always_allow": definition.always_allow,
        "files": "none",
        "budget": {
            "max_wall_seconds": definition.budget.max_wall_seconds,
            "max_turns": definition.budget.max_turns,
            "max_tool_calls": definition.budget.max_tool_calls,
            "max_output_tokens": definition.budget.max_output_tokens,
            "cost_ceiling_microusd": definition.budget.cost_ceiling_microusd,
        },
        "notify": {
            "on_success": definition.notify.on_success,
        },
    })
}

/// Pulled workflow payload. Unknown extra fields from newer Bridge versions
/// are ignored so a newer Mac's workflow still applies here.
#[derive(Deserialize)]
struct WireWorkflow {
    name: String,
    #[serde(default)]
    expected_result: String,
    steps: Vec<WireStep>,
    trigger: WireTrigger,
    #[serde(default)]
    grants: Vec<WireGrant>,
    #[serde(default)]
    always_allow: Vec<String>,
    #[serde(default = "default_files")]
    files: wire::WorkflowFiles,
    budget: WireBudget,
    #[serde(default)]
    notify: WireNotify,
}

fn default_files() -> wire::WorkflowFiles {
    wire::WorkflowFiles::None
}

#[derive(Deserialize)]
struct WireStep {
    harness: String,
    model: String,
    #[serde(default)]
    effort: Option<String>,
    instructions: String,
    #[serde(default)]
    servers: Option<Vec<String>>,
    #[serde(default)]
    files: Option<wire::WorkflowFiles>,
    /// An action kind this build does not know fails the whole record, which
    /// is then refused (skipped) rather than run as something else.
    #[serde(default)]
    action: Option<WireAction>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum WireAction {
    OrgInsight { org_id: String, scope: WireScope },
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum WireScope {
    Org,
    Team { team_id: String },
    Person {
        #[serde(default)]
        person_id: Option<String>,
    },
}

/// An action as Bridge Cloud and the validator read its ids: organization
/// and team ids are path segments, a person id is a WorkOS user id.
fn parse_action(raw: WireAction) -> Option<wire::WorkflowStepAction> {
    use crate::cloud_sync::insights::segment;
    match raw {
        WireAction::OrgInsight { org_id, scope } => {
            segment(&org_id)?;
            let scope = match scope {
                WireScope::Org => wire::OrgInsightScope::Org,
                WireScope::Team { team_id } => {
                    segment(&team_id)?;
                    wire::OrgInsightScope::Team { team_id }
                }
                WireScope::Person { person_id } => {
                    if person_id.as_deref().is_some_and(|person| !crate::org_insights::valid_person_id(person)) {
                        return None;
                    }
                    wire::OrgInsightScope::Person { person_id }
                }
            };
            Some(wire::WorkflowStepAction::OrgInsight { org_id, scope })
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum WireTrigger {
    Manual,
    Schedule {
        cron: String,
        timezone: String,
    },
    Event {
        event: wire::WorkflowEventKind,
        #[serde(default)]
        repo: Option<String>,
        #[serde(default)]
        channel: Option<String>,
        #[serde(default)]
        from: Option<String>,
        #[serde(default)]
        batch: Option<WireBatch>,
    },
}

#[derive(Deserialize)]
struct WireBatch {
    cron: String,
    timezone: String,
}

#[derive(Deserialize)]
struct WireGrant {
    server: String,
    read: bool,
    write: wire::WorkflowWriteAccess,
}

#[derive(Deserialize)]
struct WireBudget {
    max_wall_seconds: i64,
    max_turns: i64,
    max_tool_calls: i64,
    #[serde(default)]
    max_output_tokens: Option<i64>,
    #[serde(default)]
    cost_ceiling_microusd: Option<i64>,
}

#[derive(Default, Deserialize)]
struct WireNotify {
    #[serde(default)]
    on_success: bool,
}

fn printable(text: &str, max: usize) -> bool {
    !text.is_empty() && text.chars().count() <= max && !text.chars().any(char::is_control)
}

fn parse_steps(raw_steps: Vec<WireStep>) -> Option<Vec<wire::WorkflowStep>> {
    if raw_steps.is_empty() || raw_steps.len() > workflows::MAX_STEPS {
        return None;
    }
    let mut steps = Vec::with_capacity(raw_steps.len());
    for raw in raw_steps {
        let harness = wire::HarnessId::parse(&raw.harness).ok()?;
        let model = raw.model.trim().to_owned();
        if !printable(&model, MAX_MODEL_CHARS) {
            return None;
        }
        let effort = match raw.effort {
            Some(effort) => {
                let trimmed = effort.trim().to_owned();
                if !printable(&trimmed, MAX_EFFORT_CHARS) {
                    return None;
                }
                Some(trimmed)
            }
            None => None,
        };
        let action = match raw.action {
            Some(action) => Some(parse_action(action)?),
            None => None,
        };
        // An action step has no instructions, which is what makes an older
        // build (that ignores `action`) refuse it instead of running it.
        let instructions_trimmed = raw.instructions.trim();
        if action.is_some() {
            if !raw.instructions.is_empty() || raw.servers.as_ref().is_some_and(|servers| !servers.is_empty()) {
                return None;
            }
        } else if instructions_trimmed.is_empty() || instructions_trimmed.chars().count() > workflows::MAX_INSTRUCTIONS_CHARS {
            return None;
        }
        if raw.files.is_some_and(|files| files != wire::WorkflowFiles::None) {
            return None;
        }
        steps.push(wire::WorkflowStep {
            harness,
            model,
            effort,
            instructions: raw.instructions,
            servers: raw.servers,
            files: raw.files,
            action,
        });
    }
    Some(steps)
}

fn validate_grants_and_steps(
    grants: &[wire::WorkflowGrant],
    always_allow: &[String],
    steps: &[wire::WorkflowStep],
) -> bool {
    if !grants.is_empty() && steps.iter().any(|step| step.action.is_some()) {
        return false;
    }
    let mut servers = BTreeSet::new();
    let mut wire_names = BTreeSet::new();
    for grant in grants {
        let trimmed = grant.server.trim();
        if trimmed.is_empty() || trimmed != grant.server || trimmed.chars().any(char::is_control) {
            return false;
        }
        if !servers.insert(grant.server.as_str()) {
            return false;
        }
        if !grant.read && grant.write == wire::WorkflowWriteAccess::Never {
            return false;
        }
        if !wire_names.insert(workflows::wire_server_name(&grant.server)) {
            return false;
        }
    }
    let mut used = BTreeSet::new();
    for step in steps {
        match &step.servers {
            Some(step_servers) => {
                let mut seen = BTreeSet::new();
                for server in step_servers {
                    if !servers.contains(server.as_str()) || !seen.insert(server.as_str()) {
                        return false;
                    }
                    used.insert(server.as_str());
                }
            }
            None => {
                for server in &servers {
                    used.insert(*server);
                }
            }
        }
    }
    if servers.iter().any(|server| !used.contains(*server)) {
        return false;
    }
    let mut seen_allow = BTreeSet::new();
    for identity in always_allow {
        let Some((server, _tool)) = workflows::split_identity(identity) else {
            return false;
        };
        let writable = grants
            .iter()
            .any(|grant| workflows::wire_server_name(&grant.server) == server && grant.write == wire::WorkflowWriteAccess::Ask);
        if !writable || !seen_allow.insert(identity.as_str()) {
            return false;
        }
    }
    true
}

/// Parse and validate a pulled workflow payload. Returns `None` if the payload
/// is malformed, out of bounds, or fails any portability check.
pub(crate) fn parse_workflow(scope_key: &str, payload: &Value) -> Option<wire::WorkflowDefinition> {
    if scope_key != ACCOUNT {
        return None;
    }
    let raw: WireWorkflow = serde_json::from_value(payload.clone()).ok()?;
    let name = raw.name.trim().to_owned();
    if !printable(&name, workflows::MAX_NAME_CHARS) {
        return None;
    }
    if raw.files != wire::WorkflowFiles::None {
        return None;
    }
    if raw.expected_result.chars().count() > workflows::MAX_EXPECTED_RESULT_CHARS {
        return None;
    }
    let steps = parse_steps(raw.steps)?;
    let trigger = match raw.trigger {
        WireTrigger::Manual => wire::WorkflowTrigger::Manual,
        WireTrigger::Schedule { cron, timezone } => {
            Schedule::parse(&cron, &timezone).ok()?;
            wire::WorkflowTrigger::Schedule { cron, timezone }
        }
        WireTrigger::Event { event, repo, channel, from, batch } => {
            let trigger = wire::WorkflowTrigger::Event {
                event,
                repo,
                channel,
                from,
                batch: batch.map(|batch| wire::WorkflowBatch { cron: batch.cron, timezone: batch.timezone }),
            };
            let event_trigger = crate::workflow_events::EventTrigger::of(&trigger)?;
            crate::workflow_events::validate(&event_trigger).ok()?;
            trigger
        }
    };
    let grants: Vec<wire::WorkflowGrant> = raw
        .grants
        .into_iter()
        .map(|grant| wire::WorkflowGrant { server: grant.server, read: grant.read, write: grant.write })
        .collect();
    // An `always_allow` entry for a tool the definition does not let write
    // (or one named twice) is dropped, not a reason to refuse the record: a
    // stale record from an older build must not wedge sync.
    let always_allow = workflows::writable_under(&grants, &raw.always_allow);
    if !validate_grants_and_steps(&grants, &always_allow, &steps) {
        return None;
    }
    let budget = wire::WorkBriefLimits {
        max_wall_seconds: raw.budget.max_wall_seconds,
        max_turns: raw.budget.max_turns,
        max_tool_calls: raw.budget.max_tool_calls,
        max_output_tokens: raw.budget.max_output_tokens,
        cost_ceiling_microusd: raw.budget.cost_ceiling_microusd,
    };
    workflows::validate_budget(&budget).ok()?;
    let definition = wire::WorkflowDefinition {
        chain: None,
        name,
        project_id: None,
        steps,
        trigger,
        grants,
        always_allow,
        files: wire::WorkflowFiles::None,
        budget,
        expected_result: raw.expected_result,
        notify: wire::WorkflowNotify { on_success: raw.notify.on_success },
    };
    if portability_refusal(&definition).is_some() {
        return None;
    }
    Some(definition)
}

fn now() -> String {
    Utc::now().to_rfc3339()
}

impl Collection for Workflows {
    fn name(&self) -> &'static str {
        NAME
    }

    fn schema_version(&self) -> u32 {
        SCHEMA_VERSION
    }

    fn changes_since(&self, db: &Connection, watermark: Option<&str>) -> Result<LocalChanges, BridgeError> {
        let (ids, top) = match watermark.and_then(|mark| mark.parse::<i64>().ok()) {
            Some(after) => store::local_changes(db, NAME, after)?,
            None => (workflows::workflow_ids(db)?, store::latest_change(db, NAME)?),
        };
        let local_refs = if ids.is_empty() {
            LocalDeviceRefs::default()
        } else {
            load_local_device_refs(db)?
        };
        let mut changes = Vec::new();
        let mut refused = Vec::new();
        for id in ids {
            match workflows::get(db, &id)? {
                // A team's or organization's workflow belongs to its owner:
                // never gathered as the person's own.
                Some(workflow) if workflow.owner.is_some() => {}
                Some(workflow) => {
                    // Personal sync carries the person's own grants as
                    // `always_allow`: every copy belongs to the same person.
                    // The stored definition's own list is never sent, nor a
                    // grant for a tool the definition no longer lets write,
                    // which another Mac would have to drop.
                    let definition = wire::WorkflowDefinition {
                        always_allow: workflows::writable_grants(
                            &workflow.definition,
                            &workflow.my_always_allow.clone().unwrap_or_default(),
                        ),
                        ..workflow.definition
                    };
                    if let Some(reason) = portability_refusal_with(&definition, Some(&local_refs)) {
                        refused.push(LocalRefusal { record_id: id, reason });
                    } else {
                        changes.push(LocalChange {
                            record_id: id,
                            scope_key: ACCOUNT.into(),
                            payload: Some(workflow_payload(&definition)),
                        });
                    }
                }
                None => {
                    changes.push(LocalChange {
                        record_id: id,
                        scope_key: ACCOUNT.into(),
                        payload: None,
                    });
                }
            }
        }
        Ok(LocalChanges { changes, refused, watermark: Some(top.to_string()) })
    }

    fn apply_record(&self, tx: &Transaction<'_>, record: &PulledRecord<'_>) -> Result<Applied, BridgeError> {
        let Some(definition) = parse_workflow(record.scope_key, record.payload) else {
            return Ok(Applied::Refused(REFUSED.into()));
        };
        match workflows::apply_synced_workflow(tx, record.record_id, &definition, &now())? {
            ApplyWorkflowOutcome::Created | ApplyWorkflowOutcome::Updated => {
                self.mark_touched(record.record_id);
                Ok(Applied::Done)
            }
            ApplyWorkflowOutcome::Unchanged => Ok(Applied::Done),
            ApplyWorkflowOutcome::Foreign => Ok(Applied::Refused(REFUSED.into())),
        }
    }

    fn apply_tombstone(&self, tx: &Transaction<'_>, record_id: &str) -> Result<Applied, BridgeError> {
        if let Some(active_sessions) = workflows::delete_synced_workflow(tx, record_id, None)? {
            self.mark_deleted(record_id, active_sessions);
        }
        Ok(Applied::Done)
    }

    fn applied(&self, core: &BridgeCore) {
        SharedChanges {
            stop_sessions: std::mem::take(&mut *self.stop_sessions.lock().unwrap_or_else(std::sync::PoisonError::into_inner)),
            touched: std::mem::take(&mut *self.touched.lock().unwrap_or_else(std::sync::PoisonError::into_inner)),
            deleted: std::mem::take(&mut *self.deleted.lock().unwrap_or_else(std::sync::PoisonError::into_inner)),
        }
        .finish(core);
    }
}

/// What a pass over local workflows changed, for the work that must wait for
/// the transaction to commit: stopping live runs, the private folders, and
/// telling clients.
#[derive(Debug, Default)]
pub(crate) struct SharedChanges {
    pub touched: BTreeSet<String>,
    pub deleted: BTreeSet<String>,
    pub stop_sessions: Vec<String>,
}

impl SharedChanges {
    /// Run after commit, with the database lock released: stopping a run
    /// needs it.
    pub(crate) fn finish(self, core: &BridgeCore) {
        for session_id in self.stop_sessions {
            crate::workflow_run::stop_process(core, &session_id);
        }
        let data_dir = core
            .database_path
            .parent()
            .map_or_else(|| PathBuf::from("."), Path::to_path_buf);
        for workflow_id in self.touched {
            if let Err(err) = std::fs::create_dir_all(workflows::workflow_home(&data_dir, &workflow_id)) {
                eprintln!("bridge cloud sync: failed to create workflow home for {workflow_id}: {err}");
            }
            core.events.publish(CoreEvent::WorkflowsChanged { workflow_id });
        }
        for workflow_id in self.deleted {
            let home = workflows::workflow_home(&data_dir, &workflow_id);
            if home.exists() {
                if let Err(err) = std::fs::remove_dir_all(&home) {
                    eprintln!("bridge cloud sync: failed to remove workflow home for {workflow_id}: {err}");
                }
            }
            core.events.publish(CoreEvent::WorkflowsChanged { workflow_id });
        }
    }
}

// --- team and organization workflows -------------------------------------------

/// Make the local shared workflows match the `workflow` records mirrored from
/// team and organization owners (`sync_shared_records`), inside `tx`.
///
/// Each mirrored record is a local workflow with the record's id and
/// `cloud_owner_id` set: it arrives off and approved by nobody, with no
/// grants, and an update adds a revision (a widening one lapses each person's
/// approval). A local shared workflow whose record is gone (a tombstone, or
/// its owner forgotten) is deleted with its runs, and its live runs are
/// returned to stop. Personal workflows are never touched, and a record whose
/// id is taken here by another owner is left alone.
pub(crate) fn reconcile_shared(tx: &Transaction<'_>) -> Result<SharedChanges, BridgeError> {
    let mirrored: Vec<(String, String, String, String)> = {
        let mut statement = tx.prepare(
            "SELECT owner_id, record_id, scope_key, payload FROM sync_shared_records WHERE collection = ?1 ORDER BY owner_id, record_id",
        )?;
        let rows = statement
            .query_map([NAME], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    let mut changes = SharedChanges::default();
    let mut wanted: BTreeSet<(String, String)> = BTreeSet::new();
    let at = now();
    for (owner_id, record_id, scope_key, payload) in mirrored {
        wanted.insert((owner_id.clone(), record_id.clone()));
        let Ok(payload) = serde_json::from_str::<Value>(&payload) else { continue };
        // A record this build cannot use keeps whatever copy is here.
        let Some(definition) = parse_workflow(&scope_key, &payload) else { continue };
        let definition = wire::WorkflowDefinition { always_allow: Vec::new(), ..definition };
        match workflows::apply_shared_workflow(tx, &record_id, &owner_id, &definition, &at)? {
            ApplyWorkflowOutcome::Created | ApplyWorkflowOutcome::Updated => {
                changes.touched.insert(record_id);
            }
            ApplyWorkflowOutcome::Unchanged | ApplyWorkflowOutcome::Foreign => {}
        }
    }
    for (workflow_id, owner_id) in workflows::shared_workflow_ids(tx)? {
        if wanted.contains(&(owner_id.clone(), workflow_id.clone())) {
            continue;
        }
        if let Some(sessions) = workflows::delete_synced_workflow(tx, &workflow_id, Some(&owner_id))? {
            changes.stop_sessions.extend(sessions);
            changes.touched.remove(&workflow_id);
            changes.deleted.insert(workflow_id);
        }
    }
    Ok(changes)
}

/// The personal record a workflow syncs as (with the person's own grants, as
/// personal sync sends it), or why it cannot leave this Mac. Sharing copies
/// this record into the team; Bridge Cloud drops its grants on the way.
pub(crate) fn shareable(db: &Connection, workflow: &wire::Workflow) -> Result<Result<Value, String>, BridgeError> {
    let definition = wire::WorkflowDefinition {
        always_allow: workflows::writable_grants(&workflow.definition, &workflow.my_always_allow.clone().unwrap_or_default()),
        ..workflow.definition.clone()
    };
    let refs = load_local_device_refs(db)?;
    Ok(match portability_refusal_with(&definition, Some(&refs)) {
        Some(reason) => Err(reason.replace("was not synced", "cannot be shared")),
        None => Ok(workflow_payload(&definition)),
    })
}

/// A shared workflow's payload after an edit by a writer: the new definition
/// with no grants, keeping the record's `shared_from` provenance.
pub(crate) fn shared_edit_payload(
    db: &Connection,
    definition: &wire::WorkflowDefinition,
    previous: &Value,
) -> Result<Result<Value, String>, BridgeError> {
    let definition = wire::WorkflowDefinition { always_allow: Vec::new(), ..definition.clone() };
    let refs = load_local_device_refs(db)?;
    if let Some(reason) = portability_refusal_with(&definition, Some(&refs)) {
        return Ok(Err(reason.replace("was not synced", "cannot be shared")));
    }
    let mut payload = workflow_payload(&definition);
    if let (Some(object), Some(from)) = (payload.as_object_mut(), previous.get("shared_from")) {
        object.insert("shared_from".into(), from.clone());
    }
    if let Some(object) = payload.as_object_mut() {
        object.remove("always_allow");
    }
    Ok(Ok(payload))
}

/// Whether two team payloads hold the same definition, read the way a pull
/// reads them, grants and provenance aside. One this build cannot read is
/// never the same.
pub(crate) fn same_shared_definition(scope_key: &str, next: &Value, mirrored: &Value) -> bool {
    let read = |payload: &Value| {
        parse_workflow(scope_key, payload).map(|definition| workflow_payload(&wire::WorkflowDefinition { always_allow: Vec::new(), ..definition }))
    };
    matches!((read(next), read(mirrored)), (Some(next), Some(mirrored)) if next == mirrored)
}

#[cfg(test)]
mod regex_tests {
    use super::*;

    #[test]
    fn portability_regexes_compile() {
        assert!(URL_SCHEME_RE.is_some());
        assert!(FILE_URI_RE.is_some());
        assert!(HOME_PATH_RE.is_some());
        assert!(UNIX_ROOT_PATH_RE.is_some());
        assert!(MULTI_SEGMENT_POSIX_PATH_RE.is_some());
        assert!(WINDOWS_DRIVE_PATH_RE.is_some());
        assert!(WINDOWS_UNC_PATH_RE.is_some());
        assert!(LOCAL_ID_ASSIGNMENT_RE.is_some());
        assert!(LOCAL_SCOPE_TOKEN_RE.is_some());
        assert!(CREDENTIAL_REF_RE.is_some());
        assert!(CONNECTOR_ACCOUNT_REF_RE.is_some());
        assert!(UUID_TOKEN_RE.is_some());
    }

    #[test]
    fn synced_action_ids_are_read_as_the_validator_reads_them() {
        let insight = |org: &str, scope: WireScope| parse_action(WireAction::OrgInsight { org_id: org.into(), scope });
        let person = |id: &str| WireScope::Person { person_id: Some(id.into()) };
        assert!(insight("org_a", WireScope::Team { team_id: "own_team-1".into() }).is_some());
        assert!(insight("org_a", person(&"u".repeat(255))).is_some(), "a person id up to 255 characters");
        assert!(insight("org_a", person(&"u".repeat(256))).is_none());
        assert!(insight("org a", WireScope::Org).is_none());
        assert!(insight("../org", WireScope::Org).is_none());
        assert!(insight("org_a", WireScope::Team { team_id: "../x".into() }).is_none());
        assert!(insight("org_a", WireScope::Team { team_id: "a b".into() }).is_none());
        assert!(insight("org_a", person("a/b")).is_none());
    }
}
