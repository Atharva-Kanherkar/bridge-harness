//! Each source turns rows Bridge already keeps into events, from its own
//! cursor. A source that has no cursor yet starts at its current end: capture
//! begins when the organization raises the level, never before.
//!
//! Every function reads through the pooled read connection and returns a
//! [`Batch`]; the caller commits it with the cursor in one transaction.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;

use bridge_protocol::messages::ProviderFailureCategory;
use chrono::{DateTime, Duration, TimeZone, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use crate::cloud_sync::EffectiveTelemetry;
use crate::credential_policy::AuthSource;
use crate::model::SessionEntry;
use crate::provider_accounts::{self, driver, AccountLogin, HostHomes, ProviderAccount};
use crate::shared_capabilities::{self, SharedAgent};
use crate::BridgeError;

use super::event::{
    parse_time, wire_harness, wire_id, Account, Approval, BillingMode, Cost, DeliveredRule, Event, Failure, Kind, Origin, PullRequest,
    Quota, Tokens, Tool, MAX_DELIVERED_RULES,
};
use super::filter::{admits, clean_text, Paths};
use super::outbox::Built;

/// Rows one source reads per pass and commits in one transaction.
pub(crate) const BATCH_ROWS: i64 = 500;
/// The provider of the models OpenCode's own plan (Go) serves.
const OPENCODE_PLAN_MODELS: &str = "opencode-go/";
/// A plan reading is sent at most this often per window, and only on change.
pub(crate) const QUOTA_EVERY: Duration = Duration::minutes(15);

/// What every source needs to know about this pass.
pub(crate) struct Pass<'a> {
    pub telemetry: &'a EffectiveTelemetry,
    /// Nothing that happened before this is sent.
    pub since: DateTime<Utc>,
    pub now: DateTime<Utc>,
}

/// One source's events and where its cursor now stands.
#[derive(Debug)]
pub(crate) struct Batch {
    pub position: String,
    pub events: Vec<Built>,
    /// More rows wait past this batch.
    pub more: bool,
}

impl Batch {
    fn start(position: String) -> Self {
        Self { position, events: Vec::new(), more: false }
    }
}

/// What a Bridge session contributes to its events.
#[derive(Debug, Clone, Default)]
pub(crate) struct SessionFacts {
    pub stored_harness: String,
    /// `None` for a shell session: it sends nothing.
    pub harness: Option<&'static str>,
    pub account: Option<Account>,
    pub repo: Option<String>,
    pub billing_mode: Option<BillingMode>,
    pub workspace: Option<String>,
    /// A chat the person opened (a top-level direct or orchestrator
    /// session), not a briefing, suggestion, subagent or workflow Bridge ran.
    /// Only these make session, presence, entry and pull request events, and
    /// only their turns carry a `session_id`. An incognito chat is not one:
    /// its usage is counted, its conversation is never sent.
    pub person_driven: bool,
}

/// Bridge sessions read once per pass, with each checkout's `origin` read
/// once per path.
pub(crate) struct Sessions {
    by_id: HashMap<String, Option<SessionFacts>>,
    repos: HashMap<String, Option<String>>,
    configured: HashMap<String, Vec<ProviderAccount>>,
    resolved_accounts: HashMap<(String, Option<String>), Account>,
    host: HostHomes,
    /// By usage cache key, whether that login is on a plan.
    on_a_plan: HashMap<String, bool>,
    /// What Claude Code runs on with the environment Bridge has.
    pub(crate) claude_login: AuthSource,
}

impl Default for Sessions {
    fn default() -> Self {
        Self::with_host(HostHomes::from_env())
    }
}

impl Sessions {
    pub(crate) fn with_host(host: HostHomes) -> Self {
        Self {
            by_id: HashMap::new(),
            repos: HashMap::new(),
            configured: HashMap::new(),
            resolved_accounts: HashMap::new(),
            host,
            on_a_plan: HashMap::new(),
            claude_login: crate::credential_policy::claude_auth_source(|name| std::env::var(name).ok()),
        }
    }

    pub(crate) fn facts(&mut self, reader: &Connection, session_id: &str) -> Result<Option<SessionFacts>, BridgeError> {
        if let Some(known) = self.by_id.get(session_id) {
            return Ok(known.clone());
        }
        let row: Option<(Option<String>, Option<String>, Option<String>, bool)> = reader
            .query_row(
                "SELECT s.harness, s.account, COALESCE(w.path, s.cwd),
                        s.parent_session_id IS NULL AND COALESCE(s.kind, 'direct') IN ('direct', 'orchestrator')
                            AND s.incognito = 0
                 FROM sessions s LEFT JOIN workspaces w ON w.id = s.workspace_id WHERE s.id = ?1",
                [session_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?;
        let facts = row.map(|(harness, account, path, person_driven)| {
            let stored = harness.unwrap_or_default();
            let wire = wire_harness(&stored);
            let repo = path.as_deref().and_then(|path| self.repo_of(path));
            let resolved_account = wire.map(|_| self.resolve_account(reader, &stored, account.as_deref()));
            let mode = self.billing_mode(reader, &stored, account.as_deref());
            SessionFacts {
                stored_harness: stored,
                harness: wire,
                account: resolved_account,
                repo,
                billing_mode: Some(mode),
                workspace: path,
                person_driven,
            }
        });
        self.by_id.insert(session_id.to_owned(), facts.clone());
        Ok(facts)
    }

    fn configured_accounts(&mut self, reader: &Connection, stored_harness: &str) -> &[ProviderAccount] {
        if !self.configured.contains_key(stored_harness) {
            self.configured.insert(stored_harness.to_owned(), load_configured_accounts(reader, stored_harness));
        }
        self.configured.get(stored_harness).map(Vec::as_slice).unwrap_or(&[])
    }

    fn resolve_account(&mut self, reader: &Connection, stored_harness: &str, account: Option<&str>) -> Account {
        let normalized = provider_accounts::normalize_choice(stored_harness, account);
        let key = (stored_harness.to_owned(), normalized.clone());
        if let Some(known) = self.resolved_accounts.get(&key) {
            return known.clone();
        }
        let record = normalized.as_deref().and_then(|id| {
            self.configured_accounts(reader, stored_harness).iter().find(|entry| entry.id == id).cloned()
        });
        let resolved = resolve_account_with(reader, stored_harness, normalized.as_deref(), record.as_ref(), &self.host);
        self.resolved_accounts.insert(key, resolved.clone());
        resolved
    }

    /// Who pays for a session on `account`: a key, a plan Bridge has read, or
    /// unknown. A plan is never assumed from a missing key.
    fn billing_mode(&mut self, reader: &Connection, stored_harness: &str, account: Option<&str>) -> BillingMode {
        let Some(id) = provider_accounts::normalize_choice(stored_harness, account) else {
            return self.own_login_billing(reader, stored_harness);
        };
        let on_api_key = if let Some(drv) = driver(stored_harness) {
            matches!(drv.login, AccountLogin::ApiKey { .. })
        } else {
            self.configured_accounts(reader, stored_harness)
                .iter()
                .find(|entry| entry.id == id)
                .is_some_and(|entry| entry.home_path.is_empty() && entry.shadow_home_path.is_empty())
        };
        if on_api_key {
            return BillingMode::ApiKey;
        }
        // An extra account launches without the inherited keys, so its login
        // is all it can run on.
        match stored_harness {
            "claude" | "codex" => self.plan_billing(reader, &crate::account_usage::cache_id(stored_harness, &id)),
            _ => BillingMode::Unknown,
        }
    }

    fn own_login_billing(&mut self, reader: &Connection, stored_harness: &str) -> BillingMode {
        match stored_harness {
            // Claude Code prefers an inherited key over the login.
            "claude" => match self.claude_login {
                AuthSource::Subscription => self.plan_billing(reader, "claude"),
                AuthSource::ApiKey => BillingMode::ApiKey,
                _ => BillingMode::Unknown,
            },
            "codex" => self.plan_billing(reader, "codex"),
            _ => BillingMode::Unknown,
        }
    }

    fn plan_billing(&mut self, reader: &Connection, cache_key: &str) -> BillingMode {
        let on_a_plan = *self
            .on_a_plan
            .entry(cache_key.to_owned())
            .or_insert_with(|| crate::usage_overview::cached_plan_for_key(reader, cache_key).is_some());
        if on_a_plan { BillingMode::Subscription } else { BillingMode::Unknown }
    }

    /// The facts of a chat the person drove with an agent; `None` for a
    /// session Bridge ran on its own, a shell, or an unknown id.
    fn person_facts(&mut self, reader: &Connection, session_id: &str) -> Result<Option<SessionFacts>, BridgeError> {
        Ok(self.facts(reader, session_id)?.filter(|facts| facts.person_driven && facts.harness.is_some()))
    }

    fn repo_of(&mut self, path: &str) -> Option<String> {
        self.repos
            .entry(path.to_owned())
            .or_insert_with(|| {
                crate::taste::repository::origin_of(Path::new(path))
                    .map(|(owner, name)| format!("{owner}/{name}").to_lowercase())
                    // A remote the server would not take as a repository
                    // counts as none, in scope checks too.
                    .filter(|repo| super::event::is_repo(repo))
            })
            .clone()
    }
}

fn load_configured_accounts(reader: &Connection, stored_harness: &str) -> Vec<ProviderAccount> {
    let payload: Option<String> = reader
        .query_row(
            "SELECT payload FROM configuration_entries WHERE kind = 'harness' AND id = ?1",
            [stored_harness],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    let Some(doc) = payload.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()) else {
        return Vec::new();
    };
    let Some(entries) = doc.get("advanced").and_then(|adv| adv.get("accounts")).and_then(Value::as_array) else {
        return Vec::new();
    };
    entries
        .iter()
        .filter_map(|entry| {
            let mut account: ProviderAccount = serde_json::from_value(entry.clone()).ok()?;
            account.id = account.id.trim().to_owned();
            account.label = account.label.trim().to_owned();
            account.home_path = account.home_path.trim().to_owned();
            account.shadow_home_path = account.shadow_home_path.trim().to_owned();
            (!account.id.is_empty()).then_some(account)
        })
        .collect()
}

fn resolve_account_with(
    reader: &Connection,
    stored_harness: &str,
    normalized_id: Option<&str>,
    record: Option<&ProviderAccount>,
    host: &HostHomes,
) -> Account {
    let cache_provider = if stored_harness == "antigravity-acp" { "antigravity" } else { stored_harness };
    if let Some(id) = normalized_id {
        let label = record
            .map(|entry| entry.label.trim())
            .filter(|label| !label.is_empty())
            .unwrap_or(id)
            .to_owned();
        let claude_email = if stored_harness == "claude" {
            record.and_then(|entry| {
                let home = provider_accounts::claude_home(Some(entry), host);
                shared_capabilities::signed_in_as(SharedAgent::Claude, &shared_capabilities::account_identity_config(&home))
            })
        } else {
            None
        };
        let email = claude_email.or_else(|| crate::usage_overview::cached_account(reader, &crate::account_usage::cache_id(cache_provider, id)));
        Account { id: Some(wire_id(id)), label: Some(label), email }
    } else {
        let claude_email = if stored_harness == "claude" {
            let shared = shared_capabilities::shared_home(SharedAgent::Claude, host);
            shared_capabilities::signed_in_as(SharedAgent::Claude, &shared.config)
        } else {
            None
        };
        let email = claude_email.or_else(|| crate::usage_overview::cached_account(reader, cache_provider));
        Account { id: Some("default".to_owned()), label: Some("Your own login".to_owned()), email }
    }
}

fn with_session(event: &mut Event, session_id: &str, facts: &SessionFacts) {
    event.origin = Some(Origin::Bridge);
    // A turn of a session Bridge ran on its own still counts as spend, but
    // never as a session of the person's.
    event.session_id = facts.person_driven.then(|| wire_id(session_id));
    event.harness = facts.harness;
    event.account.clone_from(&facts.account);
    event.repo.clone_from(&facts.repo);
}

fn integer_position(raw: Option<&str>) -> Option<i64> {
    raw.and_then(|raw| raw.parse().ok())
}

/// A cursor of a time and a row id, as JSON `["<time>", <rowid>]`.
fn pair_position(raw: Option<&str>) -> Option<(String, i64)> {
    let value: Value = serde_json::from_str(raw?).ok()?;
    Some((value.get(0)?.as_str()?.to_owned(), value.get(1)?.as_i64()?))
}

fn pair(time: &str, rowid: i64) -> String {
    serde_json::json!([time, rowid]).to_string()
}

fn after_since(pass: &Pass<'_>, at: Option<DateTime<Utc>>) -> Option<DateTime<Utc>> {
    at.filter(|at| *at >= pass.since)
}

fn usage(kind: Kind, key: &str, at: DateTime<Utc>) -> Built {
    Built { event: Event::new(kind, key, at), sanitized: false }
}

// Usage (level 1).

/// A workflow turn whose live (`.progress`) rows the ledger cursor passed
/// while it ran.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
struct OpenTurn {
    session: String,
    turn: Option<String>,
    /// When a pass first found the turn over, in epoch seconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    over_at: Option<i64>,
}

/// The ledger cursor: the last row read, and the workflow turns still open.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
struct LedgerPosition {
    id: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    open: Vec<OpenTurn>,
}

impl LedgerPosition {
    fn parse(raw: Option<&str>) -> Option<Self> {
        let raw = raw?;
        raw.parse().ok().map(|id| Self { id, open: Vec::new() }).or_else(|| serde_json::from_str(raw).ok())
    }

    fn render(&self) -> String {
        if self.open.is_empty() {
            self.id.to_string()
        } else {
            serde_json::to_string(self).unwrap_or_else(|_| self.id.to_string())
        }
    }
}

/// How long a workflow turn stays over with no final row before its live
/// rows are its spend: the final row lands right after the turn ends.
pub(crate) const PROGRESS_SETTLE: Duration = Duration::minutes(1);

const LEDGER_COLUMNS: &str = "id, session_id, turn_id, harness, account, model, serving_model, uncached_input_tokens, cache_read_tokens,
                cache_write_tokens, output_tokens, reasoning_tokens, cost_microusd, cost_source, created_at, source";

type LedgerRow = (
    i64,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    [Option<i64>; 5],
    Option<i64>,
    Option<String>,
    String,
    String,
);

fn ledger_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<LedgerRow> {
    Ok((
        row.get(0)?,
        row.get(1)?,
        row.get(2)?,
        row.get(3)?,
        row.get(4)?,
        row.get(5)?,
        row.get(6)?,
        [row.get(7)?, row.get(8)?, row.get(9)?, row.get(10)?, row.get(11)?],
        row.get(12)?,
        row.get(13)?,
        row.get(14)?,
        row.get(15)?,
    ))
}

/// `turn.usage` from Bridge's own ledger: one row per provider-reported turn.
/// A workflow writes `.progress` rows while its turn runs and replaces them
/// with a final row; when the final row reports nothing (a crash), the
/// progress rows stay as the turn's spend. So a progress row is passed while
/// its turn runs, and sent only once the turn is over and no final row came.
pub(crate) fn ledger(reader: &Connection, pass: &Pass<'_>, sessions: &mut Sessions, cursor: Option<&str>) -> Result<Batch, BridgeError> {
    let Some(mut position) = LedgerPosition::parse(cursor) else {
        let end: i64 = reader.query_row("SELECT COALESCE(MAX(id), 0) FROM usage_ledger", [], |row| row.get(0))?;
        return Ok(Batch::start(end.to_string()));
    };
    let mut statement = reader.prepare_cached(&format!(
        "SELECT {LEDGER_COLUMNS} FROM usage_ledger WHERE id > ?1 AND source LIKE 'provider.%' ORDER BY id LIMIT ?2"
    ))?;
    let rows: Vec<LedgerRow> = statement.query_map(params![position.id, BATCH_ROWS], ledger_row)?.collect::<Result<_, _>>()?;
    let more = i64::try_from(rows.len()).unwrap_or(0) >= BATCH_ROWS;
    let mut events = Vec::new();
    for row in rows {
        position.id = row.0;
        if row.11.ends_with(".progress") {
            let turn = OpenTurn { session: row.1, turn: row.2, over_at: None };
            if !position.open.iter().any(|open| open.session == turn.session && open.turn == turn.turn) {
                position.open.push(turn);
            }
            continue;
        }
        events.extend(turn_usage(reader, pass, sessions, row)?);
    }
    let mut still_open = Vec::new();
    for mut turn in std::mem::take(&mut position.open) {
        match settle(reader, pass, &mut turn)? {
            Settled::Open => still_open.push(turn),
            Settled::Gone => {}
            Settled::Spend => {
                let mut statement = reader.prepare_cached(&format!(
                    "SELECT {LEDGER_COLUMNS} FROM usage_ledger
                     WHERE session_id = ?1 AND turn_id IS ?2 AND source LIKE 'provider.%.progress' AND id <= ?3 ORDER BY id"
                ))?;
                // A row past the cursor opens the turn again when it is read.
                let rows: Vec<LedgerRow> =
                    statement.query_map(params![turn.session, turn.turn, position.id], ledger_row)?.collect::<Result<_, _>>()?;
                for row in rows {
                    events.extend(turn_usage(reader, pass, sessions, row)?);
                }
            }
        }
    }
    position.open = still_open;
    Ok(Batch { position: position.render(), events, more })
}

enum Settled {
    /// Still running, or over for less than [`PROGRESS_SETTLE`].
    Open,
    /// A final row stands for the turn, or nothing is left of it.
    Gone,
    /// Over with no final row: its progress rows are its spend.
    Spend,
}

fn settle(reader: &Connection, pass: &Pass<'_>, turn: &mut OpenTurn) -> Result<Settled, BridgeError> {
    let (finished, live): (bool, bool) = reader.query_row(
        "SELECT EXISTS(SELECT 1 FROM usage_ledger WHERE session_id = ?1 AND turn_id IS ?2
                         AND source LIKE 'provider.%' AND source NOT LIKE '%.progress'),
                EXISTS(SELECT 1 FROM usage_ledger WHERE session_id = ?1 AND turn_id IS ?2 AND source LIKE 'provider.%.progress')",
        params![turn.session, turn.turn],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if finished || !live {
        return Ok(Settled::Gone);
    }
    let running: bool = reader
        .query_row(
            "SELECT status IN ('working', 'waiting') AND (?2 IS NULL OR active_turn_id IS ?2) FROM sessions WHERE id = ?1",
            params![turn.session, turn.turn],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(false);
    let now = pass.now.timestamp();
    match (running, turn.over_at) {
        (true, _) => {
            turn.over_at = None;
            Ok(Settled::Open)
        }
        (false, None) => {
            turn.over_at = Some(now);
            Ok(Settled::Open)
        }
        (false, Some(over_at)) if now - over_at >= PROGRESS_SETTLE.num_seconds() => Ok(Settled::Spend),
        (false, Some(_)) => Ok(Settled::Open),
    }
}

/// OpenCode runs models of many providers, so there the model says who pays:
/// its own plan serves [`OPENCODE_PLAN_MODELS`].
fn turn_billing(login: BillingMode, stored_harness: &str, model: Option<&str>) -> BillingMode {
    if stored_harness == "opencode" && model.is_some_and(|model| model.starts_with(OPENCODE_PLAN_MODELS)) {
        BillingMode::Subscription
    } else {
        login
    }
}

/// One ledger row as `turn.usage`, unless it is from before capture or from
/// a shell.
fn turn_usage(reader: &Connection, pass: &Pass<'_>, sessions: &mut Sessions, row: LedgerRow) -> Result<Option<Built>, BridgeError> {
    let (id, session_id, turn_id, harness, row_account, model, serving_model, tokens, cost, cost_source, created_at, _) = row;
    let Some(at) = after_since(pass, parse_time(&created_at)) else { return Ok(None) };
    let facts = sessions.facts(reader, &session_id)?.unwrap_or_else(|| SessionFacts {
        stored_harness: harness.clone().unwrap_or_default(),
        harness: harness.as_deref().and_then(wire_harness),
        billing_mode: Some(BillingMode::Unknown),
        ..SessionFacts::default()
    });
    if facts.harness.is_none() {
        return Ok(None);
    }
    let stored_harness = if !facts.stored_harness.is_empty() {
        facts.stored_harness.as_str()
    } else {
        harness.as_deref().unwrap_or_default()
    };
    let mut built = usage(Kind::TurnUsage, &format!("ledger:{id}"), at);
    let event = &mut built.event;
    with_session(event, &session_id, &facts);
    event.turn_id = turn_id.as_deref().map(wire_id);
    event.model = model;
    event.serving_model = serving_model;
    if let Some(account_col) = row_account.as_deref() {
        let effective = (!account_col.is_empty()).then_some(account_col);
        event.account = Some(sessions.resolve_account(reader, stored_harness, effective));
        event.billing_mode = Some(sessions.billing_mode(reader, stored_harness, effective));
    } else {
        event.billing_mode = facts.billing_mode;
    }
    event.billing_mode = event.billing_mode.map(|mode| turn_billing(mode, stored_harness, event.model.as_deref()));
    event.tokens = Some(tokens_of(tokens)).filter(|tokens| !tokens.is_empty());
    event.cost = cost_of(cost, None, cost_source);
    Ok(Some(built))
}

fn tokens_of([uncached_input, cache_read, cache_write, output, reasoning]: [Option<i64>; 5]) -> Tokens {
    let count = |value: Option<i64>| value.filter(|value| *value >= 0);
    Tokens {
        uncached_input: count(uncached_input),
        cache_read: count(cache_read),
        cache_write: count(cache_write),
        output: count(output),
        reasoning: count(reasoning),
    }
}

/// A cost the provider reported is `reported_microusd`; one Bridge priced
/// from list rates is `estimated_microusd`; an unpriced turn has neither.
fn cost_of(ledger_cost: Option<i64>, calculated: Option<i64>, source: Option<String>) -> Option<Cost> {
    let ledger_cost = ledger_cost.filter(|cost| *cost >= 0);
    let mut cost = Cost::default();
    match source.as_deref() {
        Some("provider_reported") => cost.reported_microusd = ledger_cost,
        Some("model_priced") => cost.estimated_microusd = ledger_cost,
        _ => {}
    }
    if cost.estimated_microusd.is_none() {
        cost.estimated_microusd = calculated.filter(|cost| *cost >= 0);
    }
    if cost.reported_microusd.is_none() && cost.estimated_microusd.is_none() {
        return None;
    }
    cost.price_source = source.filter(|source| !source.is_empty());
    Some(cost)
}

/// `turn.usage` from transcripts of agents run outside Bridge. A turn whose
/// session Bridge ran is left to the ledger, so no turn counts twice.
///
/// The importer stores tokens but no price, so each turn is priced here as
/// the usage screen prices it (#1540): a cost the transcript reported, else
/// the model's list price from the bundled or refreshed table. A person's own
/// rate overrides are not applied to what their organization sees. A model
/// with no rate stays unpriced.
pub(crate) fn imports(reader: &Connection, pass: &Pass<'_>, cursor: Option<&str>) -> Result<Batch, BridgeError> {
    let Some(after) = integer_position(cursor) else {
        let end: i64 = reader.query_row("SELECT COALESCE(MAX(rowid), 0) FROM agent_usage_observations", [], |row| row.get(0))?;
        return Ok(Batch::start(end.to_string()));
    };
    let mut statement = reader.prepare_cached(
        "SELECT o.rowid, o.id, o.occurred_at, o.model, o.uncached_input_tokens, o.cache_read_tokens, o.cache_write_tokens,
                o.output_tokens, o.reasoning_tokens, o.reported_cost_microusd,
                s.native_session_id, COALESCE(s.agent, src.agent),
                COALESCE(s.native_session_id IN (SELECT provider_session_id FROM sessions WHERE provider_session_id IS NOT NULL), 0)
         FROM agent_usage_observations o
         JOIN agent_usage_sources src ON src.id = o.source_id
         LEFT JOIN agent_usage_sessions s ON s.id = o.session_id
         WHERE o.rowid > ?1 ORDER BY o.rowid LIMIT ?2",
    )?;
    type Row = (i64, String, String, Option<String>, [Option<i64>; 5], Option<i64>, Option<String>, String, bool);
    let rows: Vec<Row> = statement
        .query_map(params![after, BATCH_ROWS], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                [row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?, row.get(8)?],
                row.get(9)?,
                row.get(10)?,
                row.get(11)?,
                row.get(12)?,
            ))
        })?
        .collect::<Result<_, _>>()?;
    let more = i64::try_from(rows.len()).unwrap_or(0) >= BATCH_ROWS;
    // A terminal chat ran on the person's own login.
    let mut sessions = Sessions::default();
    let mut batch = Batch { position: after.to_string(), events: Vec::new(), more };
    let pricing = if rows.is_empty() { None } else { Some(crate::usage_pricing::Pricing::load_list_prices(reader)?) };
    for (rowid, id, occurred_at, model, tokens, reported, native_session, agent, ran_in_bridge) in rows {
        batch.position = rowid.to_string();
        let Some(at) = after_since(pass, parse_time(&occurred_at)) else { continue };
        if ran_in_bridge {
            continue;
        }
        let Some(harness) = wire_harness(&agent) else { continue };
        let mut built = usage(Kind::TurnUsage, &format!("import:{id}"), at);
        let event = &mut built.event;
        event.origin = Some(Origin::Import);
        event.session_id = native_session.as_deref().map(wire_id);
        event.harness = Some(harness);
        event.billing_mode = Some(turn_billing(sessions.own_login_billing(reader, &agent), &agent, model.as_deref()));
        event.model = model;
        event.cost = pricing.as_ref().and_then(|pricing| import_cost(pricing, event.model.as_deref(), tokens, reported));
        event.tokens = Some(tokens_of(tokens)).filter(|tokens| !tokens.is_empty());
        batch.events.push(built);
    }
    Ok(batch)
}

/// An imported turn's cost: what the transcript reported, else its list
/// price; none for a model with no rate.
fn import_cost(pricing: &crate::usage_pricing::Pricing, model: Option<&str>, tokens: [Option<i64>; 5], reported: Option<i64>) -> Option<Cost> {
    use crate::usage_pricing::CostSource;
    let [uncached, cache_read, cache_write, output, reasoning] = tokens;
    let usage = crate::analytics::TokenUsage {
        uncached_input_tokens: uncached,
        cache_read_tokens: cache_read,
        cache_write_tokens: cache_write,
        output_tokens: output,
        reasoning_tokens: reasoning,
        ..Default::default()
    };
    let priced = pricing.price(model, &usage, reported.filter(|cost| *cost >= 0));
    let amount = priced.cost_microusd.filter(|cost| *cost >= 0)?;
    let mut cost = Cost { price_source: Some(priced.cost_source.as_str().to_owned()), ..Cost::default() };
    match priced.cost_source {
        CostSource::ProviderReported => cost.reported_microusd = Some(amount),
        CostSource::ModelPriced => cost.estimated_microusd = Some(amount),
        CostSource::Unpriced => return None,
    }
    Some(cost)
}

/// Which session time a source follows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Edge {
    Started,
    Ended,
}

impl Edge {
    fn column(self) -> &'static str {
        match self {
            Self::Started => "started_at",
            Self::Ended => "ended_at",
        }
    }

    fn kind(self) -> Kind {
        match self {
            Self::Started => Kind::SessionStarted,
            Self::Ended => Kind::SessionEnded,
        }
    }

    /// One start per session (a resume is a duplicate); one end per distinct end.
    fn key(self, prefix: &str, session_id: &str, at: &str) -> String {
        match self {
            Self::Started => format!("{prefix}:{session_id}"),
            Self::Ended => format!("{prefix}:{session_id}:{at}"),
        }
    }
}

/// `session.started` or `session.ended` for sessions run through Bridge.
pub(crate) fn bridge_sessions(
    reader: &Connection,
    pass: &Pass<'_>,
    sessions: &mut Sessions,
    edge: Edge,
    cursor: Option<&str>,
) -> Result<Batch, BridgeError> {
    let column = match edge {
        // An agent started ahead of a message that may never come is no session.
        Edge::Started => "COALESCE(listed_at, started_at)",
        Edge::Ended => edge.column(),
    };
    let Some((after_time, after_rowid)) = pair_position(cursor) else {
        let end: Option<(String, i64)> = reader
            .query_row(
                &format!("SELECT {column}, rowid FROM sessions WHERE {column} IS NOT NULL ORDER BY {column} DESC, rowid DESC LIMIT 1"),
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let (time, rowid) = end.unwrap_or_default();
        return Ok(Batch::start(pair(&time, rowid)));
    };
    let mut statement = reader.prepare_cached(&format!(
        "SELECT rowid, id, {column} FROM sessions
         WHERE {column} IS NOT NULL AND ({column}, rowid) > (?1, ?2) ORDER BY {column}, rowid LIMIT ?3"
    ))?;
    let rows: Vec<(i64, String, String)> = statement
        .query_map(params![after_time, after_rowid, BATCH_ROWS], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect::<Result<_, _>>()?;
    let more = i64::try_from(rows.len()).unwrap_or(0) >= BATCH_ROWS;
    let mut batch = Batch { position: pair(&after_time, after_rowid), events: Vec::new(), more };
    for (rowid, session_id, time) in rows {
        batch.position = pair(&time, rowid);
        let Some(at) = after_since(pass, parse_time(&time)) else { continue };
        let Some(facts) = sessions.person_facts(reader, &session_id)? else { continue };
        if facts.harness.is_none() {
            continue;
        }
        let mut built = usage(edge.kind(), &edge.key("bridge", &session_id, &time), at);
        with_session(&mut built.event, &session_id, &facts);
        built.event.billing_mode = facts.billing_mode;
        batch.events.push(built);
    }
    Ok(batch)
}

/// `session.started` or `session.ended` for sessions found in transcripts
/// outside Bridge, unless Bridge ran them. Read in the order the importer
/// last wrote them (`updated_at`, its own clock), not by their start or end:
/// a scan finds sessions in no particular order, and moves a session's start
/// earlier or its end later as it reads more. Times are compared parsed, so
/// transcripts that write them differently still compare right.
pub(crate) fn import_sessions(reader: &Connection, pass: &Pass<'_>, edge: Edge, cursor: Option<&str>) -> Result<Batch, BridgeError> {
    let column = edge.column();
    let Some((after_time, after_rowid)) = pair_position(cursor) else {
        let end: Option<(String, i64)> = reader
            .query_row("SELECT updated_at, rowid FROM agent_usage_sessions ORDER BY updated_at DESC, rowid DESC LIMIT 1", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()?;
        let (time, rowid) = end.unwrap_or_default();
        return Ok(Batch::start(pair(&time, rowid)));
    };
    let mut statement = reader.prepare_cached(&format!(
        "SELECT s.rowid, s.native_session_id, s.agent, s.{column}, s.updated_at,
                COALESCE(s.native_session_id IN (SELECT provider_session_id FROM sessions WHERE provider_session_id IS NOT NULL), 0)
         FROM agent_usage_sessions s
         WHERE (s.updated_at, s.rowid) > (?1, ?2) ORDER BY s.updated_at, s.rowid LIMIT ?3"
    ))?;
    let rows: Vec<(i64, String, String, Option<String>, String, bool)> = statement
        .query_map(params![after_time, after_rowid, BATCH_ROWS], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?))
        })?
        .collect::<Result<_, _>>()?;
    let more = i64::try_from(rows.len()).unwrap_or(0) >= BATCH_ROWS;
    let mut batch = Batch { position: pair(&after_time, after_rowid), events: Vec::new(), more };
    for (rowid, native, agent, time, updated, ran_in_bridge) in rows {
        batch.position = pair(&updated, rowid);
        let Some(time) = time else { continue };
        let Some(at) = after_since(pass, parse_time(&time)) else { continue };
        let Some(harness) = wire_harness(&agent) else { continue };
        if ran_in_bridge {
            continue;
        }
        // A start is one event however often the session is written; each
        // new end is another.
        let at_key = parse_time(&time).map_or(time.clone(), super::event::wire_time);
        let mut built = usage(edge.kind(), &edge.key("import", &native, &at_key), at);
        built.event.session_id = Some(wire_id(&native));
        built.event.harness = Some(harness);
        built.event.origin = Some(Origin::Import);
        built.event.billing_mode = Some(BillingMode::Unknown);
        batch.events.push(built);
    }
    Ok(batch)
}

/// The last reading sent for one window.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
struct SentReading {
    used: Option<f64>,
    resets_at: Option<i64>,
    sent_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    email: Option<String>,
}

/// The contract's window for a cached window id; others are not sent.
fn quota_window(id: &str) -> Option<&'static str> {
    match id {
        "session" => Some("5h"),
        "weekly" => Some("7d"),
        "weekly-opus" | "weekly-sonnet" | "weekly-oauth" => Some("7d_model"),
        _ => None,
    }
}

/// A reset time as RFC 3339; the cache keeps epoch seconds.
fn reset_time(resets_at: i64) -> Option<String> {
    let seconds = if resets_at > 100_000_000_000 { resets_at / 1000 } else { resets_at };
    Utc.timestamp_opt(seconds, 0).single().map(super::event::wire_time).filter(|time| time.as_bytes().get(4) == Some(&b'-'))
}

/// `quota.reading` for each plan window the usage overview last read (both
/// default logins and configured extra accounts): sent when it changed, at most
/// once per window per [`QUOTA_EVERY`].
pub(crate) fn quota(reader: &Connection, pass: &Pass<'_>, cursor: Option<&str>) -> Result<Batch, BridgeError> {
    quota_with_host(reader, pass, cursor, &HostHomes::from_env())
}

pub(crate) fn quota_with_host(
    reader: &Connection,
    pass: &Pass<'_>,
    cursor: Option<&str>,
    host: &HostHomes,
) -> Result<Batch, BridgeError> {
    use bridge_protocol::messages::{MenuBarProvider, UsageMetricStatus};
    let mut sent: BTreeMap<String, SentReading> = cursor.and_then(|raw| serde_json::from_str(raw).ok()).unwrap_or_default();
    let starting = cursor.is_none();
    let now = pass.now.timestamp();
    let mut events = Vec::new();
    let mut targets: Vec<(MenuBarProvider, String, Option<ProviderAccount>)> = MenuBarProvider::ALL
        .into_iter()
        .map(|provider| (provider, provider.id().to_owned(), None))
        .collect();
    for (provider, account) in crate::account_usage::configured_in(reader) {
        let cache_id = crate::account_usage::cache_id(provider.id(), &account.id);
        targets.push((provider, cache_id, Some(account)));
    }
    for (provider, cache_key, record) in targets {
        let Some(harness) = wire_harness(provider.id()) else { continue };
        let windows = crate::usage_overview::cached_windows_for_key(reader, &cache_key, now)?;
        let plan = crate::usage_overview::cached_plan_for_key(reader, &cache_key);
        let account = resolve_account_with(reader, provider.id(), record.as_ref().map(|a| a.id.as_str()), record.as_ref(), host);
        let reading_email = account.email.as_deref().map(|value| value.trim().to_lowercase());
        for window in windows {
            let Some(contract_window) = quota_window(&window.id) else { continue };
            if window.used_percent.status != UsageMetricStatus::Current {
                continue;
            }
            let used = window.used_percent.value.filter(|value| value.is_finite() && (0.0..=1000.0).contains(value));
            let key = format!("{cache_key}:{}", window.id);
            let reading = SentReading {
                used,
                resets_at: window.resets_at,
                sent_at: now,
                account_id: account.id.clone(),
                email: reading_email.clone(),
            };
            let due = match sent.get(&key) {
                None => true,
                Some(last) => {
                    (last.used != reading.used
                        || last.resets_at != reading.resets_at
                        || last.account_id != reading.account_id
                        || last.email != reading.email)
                        && now - last.sent_at >= QUOTA_EVERY.num_seconds()
                }
            };
            if !due {
                continue;
            }
            sent.insert(key.clone(), reading);
            if starting {
                continue;
            }
            let bucket = now / QUOTA_EVERY.num_seconds();
            let mut built = usage(Kind::QuotaReading, &format!("{key}:{bucket}"), pass.now);
            built.event.harness = Some(harness);
            built.event.account = Some(account.clone());
            built.event.quota = Some(Quota {
                window: contract_window,
                used_percent: used,
                resets_at: window.resets_at.and_then(reset_time),
                plan: plan.clone(),
            });
            events.push(built);
        }
    }
    let position = serde_json::to_string(&sent).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    Ok(Batch { position, events, more: false })
}

/// `presence.minute`: the minutes the person was active in a chat, one event
/// per minute with that chat's harness, sent once the hour has ended.
pub(crate) fn presence(reader: &Connection, pass: &Pass<'_>, sessions: &mut Sessions, cursor: Option<&str>) -> Result<Batch, BridgeError> {
    let hour_start = pass.now.timestamp() / 3600 * 60;
    let Some(from) = integer_position(cursor) else {
        return Ok(Batch::start(hour_start.to_string()));
    };
    if from >= hour_start {
        return Ok(Batch::start(from.to_string()));
    }
    let mut statement = reader.prepare_cached(
        "SELECT minute, session_id FROM human_activity_chats WHERE minute >= ?1 AND minute < ?2 ORDER BY minute",
    )?;
    let rows: Vec<(i64, String)> = statement
        .query_map(params![from, hour_start], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    let mut batch = Batch::start(hour_start.to_string());
    for (minute, session_id) in rows {
        let Some(at) = after_since(pass, Utc.timestamp_opt(minute * 60, 0).single()) else { continue };
        let Some(facts) = sessions.person_facts(reader, &session_id)? else { continue };
        let Some(harness) = facts.harness else { continue };
        let mut built = usage(Kind::PresenceMinute, &format!("{minute}:{harness}"), at);
        with_session(&mut built.event, &session_id, &facts);
        batch.events.push(built);
    }
    Ok(batch)
}

// Activity, Prompts and Transcripts (levels 2 to 4), from session entries.

const TOOL_DONE: [&str; 3] = ["tool.completed", "command.completed", "file_change.completed"];

/// Entry kinds worth reading at a level.
fn entry_kinds(level: u8) -> Vec<&'static str> {
    let mut kinds = Vec::new();
    if level >= Kind::ToolCompleted.level() {
        kinds.extend(TOOL_DONE);
        kinds.push("permission.resolved");
        kinds.push("error");
    }
    if level >= Kind::Prompt.level() {
        kinds.push("user.message");
    }
    if level >= Kind::Reply.level() {
        kinds.push("assistant.message");
    }
    kinds
}

/// Tool use, approvals, failed turns, prompts, replies and tool output, from the entries
/// every harness writes, in the order `team_telemetry_entry_log` saw them
/// written. Below Activity nothing is read; the cursor still moves, so
/// raising the level never sends the past.
pub(crate) fn entries(reader: &Connection, pass: &Pass<'_>, sessions: &mut Sessions, cursor: Option<&str>) -> Result<Batch, BridgeError> {
    let end = || -> Result<i64, BridgeError> {
        Ok(reader.query_row("SELECT COALESCE(MAX(seq), 0) FROM team_telemetry_entry_log", [], |row| row.get(0))?)
    };
    let Some(after) = integer_position(cursor) else {
        return Ok(Batch::start(end()?.to_string()));
    };
    let kinds = entry_kinds(pass.telemetry.level);
    if kinds.is_empty() {
        return Ok(Batch::start(end()?.max(after).to_string()));
    }
    // The limit counts log rows, so the cursor never passes a row it did
    // not see; a log row whose entry is gone or not read is skipped.
    let mut statement = reader.prepare_cached(
        "SELECT l.seq, e.rowid, e.id, e.session_id, e.kind, e.payload, e.created_at
         FROM team_telemetry_entry_log l LEFT JOIN session_entries e ON e.id = l.entry_id
         WHERE l.seq > ?1 ORDER BY l.seq LIMIT ?2",
    )?;
    type Row = (i64, Option<i64>, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>);
    let rows: Vec<Row> = statement
        .query_map(params![after, BATCH_ROWS], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?))
        })?
        .collect::<Result<_, _>>()?;
    let more = i64::try_from(rows.len()).unwrap_or(0) >= BATCH_ROWS;
    let mut batch = Batch { position: after.to_string(), events: Vec::new(), more };
    for (seq, rowid, id, session_id, kind, payload, created_at) in rows {
        batch.position = seq.to_string();
        let (Some(rowid), Some(id), Some(session_id), Some(kind), Some(payload), Some(created_at)) =
            (rowid, id, session_id, kind, payload, created_at)
        else {
            continue;
        };
        if !kinds.contains(&kind.as_str()) {
            continue;
        }
        let Some(at) = after_since(pass, parse_time(&created_at)) else { continue };
        let Some(facts) = sessions.person_facts(reader, &session_id)? else { continue };
        let entry = SessionEntry {
            id,
            session_id,
            parent_entry_id: None,
            sequence: rowid,
            semantic_schema_version: 1,
            kind,
            payload: serde_json::from_str(&payload).unwrap_or(Value::Null),
            provider_event_id: None,
            context_visibility: String::new(),
            token_estimate: None,
            created_at,
        };
        batch.events.extend(entry_events(reader, pass, &entry, &facts, at)?);
    }
    Ok(batch)
}

fn entry_events(
    reader: &Connection,
    pass: &Pass<'_>,
    entry: &SessionEntry,
    facts: &SessionFacts,
    at: DateTime<Utc>,
) -> Result<Vec<Built>, BridgeError> {
    let allowed = |kind: Kind| admits(pass.telemetry, kind, facts.repo.as_deref());
    let base = |kind: Kind| {
        let mut event = Event::new(kind, &entry.id, at);
        with_session(&mut event, &entry.session_id, facts);
        event
    };
    let mut out = Vec::new();
    match entry.kind.as_str() {
        kind if TOOL_DONE.contains(&kind) => {
            if allowed(Kind::ToolCompleted) {
                if let Some(tool) = tool_of(reader, entry)? {
                    let mut event = base(Kind::ToolCompleted);
                    event.tool = Some(tool);
                    out.push(Built { event, sanitized: false });
                }
            }
            if allowed(Kind::ToolIo) {
                let paths = Paths::of_this_mac(facts.workspace.clone());
                if let Some(clean) = crate::tool_facts::output(&entry.payload).and_then(|text| clean_text(&text, Some(&paths))) {
                    let mut event = base(Kind::ToolIo);
                    event.text = Some(clean.text);
                    out.push(Built { event, sanitized: clean.sanitized });
                }
            }
        }
        "permission.resolved" if allowed(Kind::ApprovalDecided) => {
            if let Some(decision) = decision_of(&entry.payload) {
                let mut event = base(Kind::ApprovalDecided);
                event.approval = Some(Approval { decision });
                out.push(Built { event, sanitized: false });
            }
        }
        "error" if allowed(Kind::TurnFailed) => {
            if let Some((reason, turn)) = failure_of(&facts.stored_harness, &entry.payload) {
                let mut event = base(Kind::TurnFailed);
                // Codex and Claude can write one failure twice, as an error and
                // as the failed turn: named by the turn, it is sent once.
                if let Some(turn) = turn {
                    event.key = format!("turn:{}:{turn}", entry.session_id);
                    event.turn_id = Some(wire_id(turn));
                }
                event.failure = Some(Failure { reason });
                out.push(Built { event, sanitized: false });
            }
        }
        "user.message" | "assistant.message" => {
            let kind = if entry.kind == "user.message" { Kind::Prompt } else { Kind::Reply };
            if allowed(kind) {
                let paths = Paths::of_this_mac(facts.workspace.clone());
                if let Some(clean) = crate::restoration::entry_text(entry).and_then(|text| clean_text(text, Some(&paths))) {
                    let mut event = base(kind);
                    event.text = Some(clean.text);
                    out.push(Built { event, sanitized: clean.sanitized });
                }
            }
        }
        _ => {}
    }
    Ok(out)
}

/// A completed tool's name, kind and outcome. Claude names its tool only on
/// the started entry, found by `itemId`.
fn tool_of(reader: &Connection, entry: &SessionEntry) -> Result<Option<Tool>, BridgeError> {
    let started = started_entries(reader, entry)?;
    let index = crate::tool_facts::StartedIndex::new(started.iter());
    let Some(fact) = crate::tool_facts::fact(entry, &index) else { return Ok(None) };
    use crate::tool_facts::ToolFact;
    let (name, success) = match fact {
        ToolFact::Ran { status, .. } => {
            let failed = status.as_deref().is_some_and(|status| status != "exit 0");
            (Some("command".to_owned()), status.map(|_| !failed))
        }
        ToolFact::Edited { failed, .. } => (Some("file_change".to_owned()), Some(!failed)),
        // Never the title a harness shows: for a background shell task it is
        // the whole command line.
        ToolFact::Called { failed, .. } => (declared_name(entry, &started), Some(!failed)),
    };
    let (kind, mcp_server) = tool_kind(name.as_deref().unwrap_or_default(), &entry.payload);
    Ok(Some(Tool { name, kind, mcp_server, success }))
}

/// The tool kinds the Agent Client Protocol names (`acp_events`), the only
/// names an ACP tool that declares none is sent under.
const ACP_TOOL_KINDS: [&str; 10] = ["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"];

/// The name the harness gave the tool (`data.name` or `data.tool` of the
/// completed or started entry), only when it looks like a tool name; a
/// background shell task is `command`; an ACP tool (Cursor, Antigravity),
/// which names none, is its started entry's kind.
fn declared_name(entry: &SessionEntry, started: &[SessionEntry]) -> Option<String> {
    let declared = std::iter::once(&entry.payload)
        .chain(started.iter().map(|started| &started.payload))
        .flat_map(|payload| ["/data/name", "/data/tool"].into_iter().filter_map(|pointer| payload.pointer(pointer)))
        .filter_map(Value::as_str)
        .map(str::trim)
        .find(|name| !name.is_empty());
    if let Some(name) = declared {
        return is_tool_name(name).then(|| name.to_owned());
    }
    let background = entry.payload.get("itemId").and_then(Value::as_str).is_some_and(|item| item.starts_with("background-task:"));
    if background {
        return Some("command".to_owned());
    }
    started
        .iter()
        .filter(|started| started.kind == "tool.started")
        .filter_map(|started| started.payload.pointer("/data/kind").and_then(Value::as_str))
        .find_map(|kind| ACP_TOOL_KINDS.iter().find(|known| **known == kind))
        .map(|kind| (*kind).to_owned())
}

/// 1 to 128 of `A-Z a-z 0-9 _ . : -`: a tool or server name, never a path,
/// a command line or prose.
pub(super) fn is_tool_name(name: &str) -> bool {
    (1..=128).contains(&name.len()) && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'-'))
}

fn started_entries(reader: &Connection, entry: &SessionEntry) -> Result<Vec<SessionEntry>, BridgeError> {
    let Some(item) = entry.payload.get("itemId").and_then(Value::as_str) else { return Ok(Vec::new()) };
    let mut statement = reader.prepare_cached(
        "SELECT id, kind, payload FROM session_entries
         WHERE session_id = ?1 AND kind IN ('tool.started', 'command.started', 'file_change.started')
           AND json_extract(payload, '$.itemId') = ?2
         ORDER BY rowid LIMIT 4",
    )?;
    let rows = statement.query_map(params![entry.session_id, item], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, kind, payload) = row?;
        out.push(SessionEntry {
            id,
            session_id: entry.session_id.clone(),
            parent_entry_id: None,
            sequence: 0,
            semantic_schema_version: 1,
            kind,
            payload: serde_json::from_str(&payload).unwrap_or(Value::Null),
            provider_event_id: None,
            context_visibility: String::new(),
            token_estimate: None,
            created_at: String::new(),
        });
    }
    Ok(out)
}

/// `mcp` for an MCP tool (Claude's `mcp__<server>__<tool>`, or an entry that
/// names its server), `subagent` for a task handed to another agent, `skill`
/// for a skill; otherwise `builtin`.
pub(super) fn tool_kind(name: &str, payload: &Value) -> (&'static str, Option<String>) {
    if let Some(rest) = name.strip_prefix("mcp__") {
        let server = rest.split("__").next().filter(|server| is_tool_name(server)).map(str::to_owned);
        return ("mcp", server);
    }
    if let Some(server) = payload.pointer("/data/server").and_then(Value::as_str).map(str::trim).filter(|server| !server.is_empty()) {
        return ("mcp", is_tool_name(server).then(|| server.to_owned()));
    }
    match name {
        "Task" | "Agent" => ("subagent", None),
        "Skill" => ("skill", None),
        _ => ("builtin", None),
    }
}

/// Why a turn failed and the provider's id of it, from an `error` entry.
/// `None` for anything that did not end the person's own turn: an error the
/// provider retries, a warning, a subagent's failure, a message that was never
/// sent, and a turn someone stopped.
pub(super) fn failure_of<'a>(stored_harness: &str, payload: &'a Value) -> Option<(ProviderFailureCategory, Option<&'a str>)> {
    if payload.get("status").and_then(Value::as_str).is_some_and(|status| status != "failed") {
        return None;
    }
    let data = payload.get("data").unwrap_or(&Value::Null);
    let retried = data.get("willRetry").and_then(Value::as_bool).unwrap_or(false);
    if retried || data.get("subagent").is_some_and(|subagent| !subagent.is_null()) {
        return None;
    }
    let stamped = data.pointer("/failure/category").and_then(|category| serde_json::from_value(category.clone()).ok());
    let reason = stamped.unwrap_or_else(|| {
        crate::provider_failure::classify(stored_harness, payload.get("text").and_then(Value::as_str), data).category
    });
    if reason == ProviderFailureCategory::Aborted {
        return None;
    }
    let turn = ["/turnId", "/turn/id"].iter().find_map(|pointer| data.pointer(pointer).and_then(Value::as_str)).filter(|turn| !turn.is_empty());
    Some((reason, turn))
}

/// How a permission request was decided: `accept*` allows, `decline` and
/// `cancel` deny, and a decision Bridge's policy made is `auto`.
pub(super) fn decision_of(payload: &Value) -> Option<&'static str> {
    let data = payload.get("data")?;
    if data.get("failure").is_some_and(|failure| !failure.is_null()) {
        return None;
    }
    if data.get("resolvedBy").and_then(Value::as_str) == Some("policy") {
        return Some("auto");
    }
    match data.get("decision").and_then(Value::as_str)? {
        "accept" | "acceptForSession" => Some("allow"),
        "decline" | "cancel" => Some("deny"),
        _ => None,
    }
}

/// `pr.linked` for each pull request a session opened or was linked to, and
/// again when its state changes.
pub(crate) fn pull_requests(reader: &Connection, pass: &Pass<'_>, sessions: &mut Sessions, cursor: Option<&str>) -> Result<Batch, BridgeError> {
    const SEEN: &str = "COALESCE(fetched_at, created_at)";
    let Some((after_time, after_rowid)) = pair_position(cursor) else {
        let end: Option<(String, i64)> = reader
            .query_row(
                &format!("SELECT {SEEN}, rowid FROM session_pull_requests ORDER BY {SEEN} DESC, rowid DESC LIMIT 1"),
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let (time, rowid) = end.unwrap_or_default();
        return Ok(Batch::start(pair(&time, rowid)));
    };
    if pass.telemetry.level < Kind::PrLinked.level() {
        let end: Option<(String, i64)> = reader
            .query_row(
                &format!("SELECT {SEEN}, rowid FROM session_pull_requests ORDER BY {SEEN} DESC, rowid DESC LIMIT 1"),
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let (time, rowid) = end.unwrap_or((after_time, after_rowid));
        return Ok(Batch::start(pair(&time, rowid)));
    }
    let mut statement = reader.prepare_cached(&format!(
        "SELECT rowid, session_id, repo_owner, repo_name, number, snapshot, {SEEN} FROM session_pull_requests
         WHERE ({SEEN}, rowid) > (?1, ?2) ORDER BY {SEEN}, rowid LIMIT ?3"
    ))?;
    let rows: Vec<(i64, String, String, String, i64, Option<String>, String)> = statement
        .query_map(params![after_time, after_rowid, BATCH_ROWS], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?))
        })?
        .collect::<Result<_, _>>()?;
    let more = i64::try_from(rows.len()).unwrap_or(0) >= BATCH_ROWS;
    let mut batch = Batch { position: pair(&after_time, after_rowid), events: Vec::new(), more };
    for (rowid, session_id, owner, name, number, snapshot, seen) in rows {
        batch.position = pair(&seen, rowid);
        let Some(at) = after_since(pass, parse_time(&seen)) else { continue };
        let Some(facts) = sessions.person_facts(reader, &session_id)? else { continue };
        if facts.harness.is_none() || !admits(pass.telemetry, Kind::PrLinked, facts.repo.as_deref()) {
            continue;
        }
        let repo = format!("{owner}/{name}").to_lowercase();
        let state = snapshot
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .and_then(|snapshot| snapshot.get("state").and_then(Value::as_str).map(str::to_lowercase))
            .and_then(|state| match state.as_str() {
                "open" => Some("open"),
                "closed" => Some("closed"),
                "merged" => Some("merged"),
                _ => None,
            });
        let findings = review_findings(reader, &owner, &name, number)?;
        let mut key = format!("{session_id}:{repo}#{number}:{}", state.unwrap_or("unknown"));
        if let Some(count) = findings {
            key.push_str(&format!(":f{count}"));
        }
        let mut built = usage(Kind::PrLinked, &key, at);
        with_session(&mut built.event, &session_id, &facts);
        built.event.pr = Some(PullRequest { repo, number, state, findings });
        batch.events.push(built);
    }
    Ok(batch)
}

/// The distinct findings (by fingerprint) of the Bridge reviews that finished
/// on a pull request, leaving out dropped ones: `None` when no review finished
/// on it, so "not reviewed" never reads as "no findings".
fn review_findings(reader: &Connection, owner: &str, name: &str, number: i64) -> Result<Option<u32>, BridgeError> {
    let (jobs, findings): (i64, i64) = reader.prepare_cached(
        "SELECT COUNT(DISTINCT j.id), COUNT(DISTINCT f.fingerprint) FROM review_jobs j
         LEFT JOIN review_findings f ON f.job_id = j.id AND f.decision != 'dropped'
         WHERE j.repo_owner = ?1 COLLATE NOCASE AND j.repo_name = ?2 COLLATE NOCASE AND j.pr_number = ?3
           AND j.status IN ('drafted', 'posted')",
    )?
    .query_row(params![owner, name, number], |row| Ok((row.get(0)?, row.get(1)?)))?;
    // Bridge Cloud refuses a count above 10,000, and one refusal fails the batch.
    Ok((jobs > 0).then(|| u32::try_from(findings.clamp(0, 10_000)).unwrap_or(10_000)))
}

/// `rule.delivered` for each memory packet that carried rules the person's
/// organization or teams set (playbooks, Team Dashboard 16): which rules
/// reached which session, by id. It is what a playbook's adherence is measured
/// from; the packet's text never leaves the Mac.
/// The organization's own team and organization owners, as the signed-in
/// person's directory lists them now: an owner they have left is not one.
fn owners_of(reader: &Connection, org_id: Option<&str>) -> Result<std::collections::HashSet<String>, BridgeError> {
    let Some(org_id) = org_id else { return Ok(std::collections::HashSet::new()) };
    let Some(user) = crate::bridge_account::stored_user(reader)? else { return Ok(std::collections::HashSet::new()) };
    Ok(crate::cloud_sync::store::list_owners(reader, &user.id)?
        .into_iter()
        .filter(|owner| owner.kind != "person" && owner.org_id.as_deref() == Some(org_id))
        .map(|owner| owner.owner_id)
        .collect())
}

pub(crate) fn rule_deliveries(reader: &Connection, pass: &Pass<'_>, sessions: &mut Sessions, cursor: Option<&str>) -> Result<Batch, BridgeError> {
    let end = || -> Result<Option<(String, i64)>, BridgeError> {
        Ok(reader
            .query_row(
                "SELECT created_at, rowid FROM memory_retrieval_audits WHERE team_rules IS NOT NULL
                 ORDER BY created_at DESC, rowid DESC LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?)
    };
    let Some((after_time, after_rowid)) = pair_position(cursor) else {
        let (time, rowid) = end()?.unwrap_or_default();
        return Ok(Batch::start(pair(&time, rowid)));
    };
    if pass.telemetry.level < Kind::RuleDelivered.level() {
        let (time, rowid) = end()?.unwrap_or((after_time, after_rowid));
        return Ok(Batch::start(pair(&time, rowid)));
    }
    let mut statement = reader.prepare_cached(
        "SELECT rowid, id, recipient_session_id, team_rules, created_at FROM memory_retrieval_audits
         WHERE team_rules IS NOT NULL AND (created_at, rowid) > (?1, ?2) ORDER BY created_at, rowid LIMIT ?3",
    )?;
    let rows: Vec<(i64, String, String, String, String)> = statement
        .query_map(params![after_time, after_rowid, BATCH_ROWS], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))
        })?
        .collect::<Result<_, _>>()?;
    let more = i64::try_from(rows.len()).unwrap_or(0) >= BATCH_ROWS;
    let mut batch = Batch { position: pair(&after_time, after_rowid), events: Vec::new(), more };
    let ours = owners_of(reader, pass.telemetry.org_id.as_deref())?;
    for (rowid, audit_id, session_id, team_rules, created) in rows {
        batch.position = pair(&created, rowid);
        let Some(at) = after_since(pass, parse_time(&created)) else { continue };
        let Some(facts) = sessions.person_facts(reader, &session_id)? else { continue };
        if facts.harness.is_none() || !admits(pass.telemetry, Kind::RuleDelivered, facts.repo.as_deref()) {
            continue;
        }
        let rules: Vec<DeliveredRule> = serde_json::from_str::<Vec<Value>>(&team_rules)
            .unwrap_or_default()
            .iter()
            .filter_map(|item| {
                Some(DeliveredRule {
                    owner_id: item.get("owner_id")?.as_str()?.to_owned(),
                    record_id: item.get("record_id")?.as_str()?.to_owned(),
                })
            })
            // Only this organization's rules go to its collector: a person
            // in a second organization gets that one's rules in the same packet.
            .filter(|rule| ours.contains(&rule.owner_id))
            .take(MAX_DELIVERED_RULES)
            .collect();
        if rules.is_empty() {
            continue;
        }
        let mut built = usage(Kind::RuleDelivered, &audit_id, at);
        with_session(&mut built.event, &session_id, &facts);
        built.event.rules = Some(rules);
        batch.events.push(built);
    }
    Ok(batch)
}
