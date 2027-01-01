//! The attention ledger: what a person should know about, decided once, in core.
//!
//! The desktop webview used to work this out by diffing two session-list
//! snapshots, so no other client could see the decision, a worker finishing
//! pinged the person, and a worker approval (which never moves the worker's
//! status to `waiting`) pinged nobody. Here the decision is made where history
//! is written: [`store::append_session_entry_tx`](crate::store) calls
//! [`record_in_transaction`] for every forest entry, so a row commits or rolls
//! back with the entry that caused it. Imports and forks copy history with
//! direct inserts and never pass through it, so old history raises nothing.
//!
//! Clients learn that the ledger moved from the `attention/changed` refetch
//! hint and read it with [`list`]. The hint carries no rows, for the same
//! reason `memory-changed` carries no records: a client that rebuilt state
//! from a notification would keep showing what the ledger already closed.
//!
//! Only rows for the person exist so far (`audience = 'human'`). The column is
//! there for orchestrator wait conditions, which will route worker outcomes to
//! an agent instead.

use crate::cached_sql::CachedSql;
use crate::BridgeError;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use std::collections::BTreeMap;
use uuid::Uuid;

const HUMAN: &str = "human";
pub const DEFAULT_LIST_LIMIT: u32 = 100;
pub const MAX_LIST_LIMIT: u32 = 500;

pub fn install_store(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    // AUTOINCREMENT, not a plain rowid: the sequence is every client's cursor,
    // and a reused number after a delete would hide a row from a client whose
    // cursor already passed it. Kinds are not CHECK-constrained because the
    // next slices add kinds, and SQLite cannot alter a CHECK in place.
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS attention_events(
            sequence INTEGER PRIMARY KEY AUTOINCREMENT,
            id TEXT NOT NULL UNIQUE,
            kind TEXT NOT NULL,
            severity TEXT NOT NULL,
            audience TEXT NOT NULL DEFAULT 'human',
            session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
            approval_event_id INTEGER,
            request_event_id INTEGER,
            title TEXT NOT NULL,
            body TEXT,
            created_at TEXT NOT NULL,
            resolved_at TEXT,
            seen_at TEXT,
            superseded_by INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_attention_events_session
            ON attention_events(session_id, audience, sequence);
        -- Bumped by every ledger change in the same transaction, so a watcher
        -- can tell that the committed ledger moved even when nothing was
        -- published for it (typed forest appends publish no agent event).
        CREATE TABLE IF NOT EXISTS attention_meta(
            id INTEGER PRIMARY KEY CHECK(id=1),
            revision INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO attention_meta(id,revision) VALUES(1,0);",
    )?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttentionKind {
    /// A top-level chat finished a turn.
    Finished,
    /// A top-level chat's turn ended in an error.
    Failed,
    /// Any visible chat, workers included, is waiting on a person.
    NeedsYou,
    /// Input queued for a chat whose adapter is gone, waiting past the bound.
    /// Raised by [`escalate_stranded`], not by a forest entry.
    Escalation,
    /// An agent asked for the person through [`post`]: a decision or a
    /// blocker, in its own words.
    Posted,
}

impl AttentionKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Finished => "finished",
            Self::Failed => "failed",
            Self::NeedsYou => "needs_you",
            Self::Escalation => "escalation",
            Self::Posted => "posted",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "finished" => Some(Self::Finished),
            "failed" => Some(Self::Failed),
            "needs_you" => Some(Self::NeedsYou),
            "escalation" => Some(Self::Escalation),
            "posted" => Some(Self::Posted),
            _ => None,
        }
    }

    pub const fn severity(self) -> Severity {
        match self {
            // A post says its own severity; this is the default.
            Self::Finished | Self::Posted => Severity::Informational,
            Self::Failed | Self::NeedsYou | Self::Escalation => Severity::Actionable,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Severity {
    Informational,
    Actionable,
}

impl Severity {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Informational => "informational",
            Self::Actionable => "actionable",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "informational" => Some(Self::Informational),
            "actionable" => Some(Self::Actionable),
            _ => None,
        }
    }
}

/// What a forest entry does to the ledger, judged from its kind and status
/// alone. Everything that is not [`Effect::Ignore`] is a trigger kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Effect {
    Open(AttentionKind),
    /// A request was answered; close the row it opened.
    Close,
    Ignore,
}

/// Forest kinds that ask a person for something. `delegation.requested` is not
/// one: it means the launch was queued (`RouteDecision::Queue`), and a launch
/// that needs approval is written as `approval.requested`.
const REQUEST_KINDS: &[&str] = &["approval.requested", "permission.requested", "question.requested"];

/// Forest kinds that answer one of those requests, by a person or by policy.
///
/// Not `delegation.approved` or `delegation.rejected`: `policy::record_decision`
/// writes those for ordinary routing, with no request id, so treating them as
/// answers would close a scope approval still waiting on the person. A scope
/// approval is answered by the `approval.resolved` its resolution writes.
const RESOLUTION_KINDS: &[&str] = &[
    "approval.resolved",
    "approval.settled",
    "permission.resolved",
    "permission.denied",
    "question.resolved",
    "question.rejected",
];

/// Pure and allocation-free, because the forest append runs it for every
/// streamed tool event: anything that is not a trigger kind returns here,
/// before any SQL.
pub fn effect(kind: &str, status: Option<&str>) -> Effect {
    if kind == "turn.completed" {
        return match status {
            Some("completed" | "end_turn") => Effect::Open(AttentionKind::Finished),
            Some(status) if status == "failed" || status.starts_with("error") => {
                Effect::Open(AttentionKind::Failed)
            }
            // Cancelled and interrupted turns were stopped by the person, who
            // does not need telling.
            _ => Effect::Ignore,
        };
    }
    // Not every fatal outcome has a boundary: an ACP connection close, for one,
    // persists only this. A provider that sends both raises one row; see `open`.
    if kind == "error" && status == Some("failed") {
        return Effect::Open(AttentionKind::Failed);
    }
    if REQUEST_KINDS.contains(&kind) {
        return Effect::Open(AttentionKind::NeedsYou);
    }
    if RESOLUTION_KINDS.contains(&kind) {
        return Effect::Close;
    }
    Effect::Ignore
}

/// Whether a forest entry can move the ledger. The event bus uses it to decide
/// when to send `attention/changed`, and the forest append to skip the
/// savepoint for everything else.
pub fn is_trigger(kind: &str, status: Option<&str>) -> bool {
    kind == "turn.completed" || effect(kind, status) != Effect::Ignore
}

/// The session facts classification needs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionFacts {
    pub kind: Option<String>,
    pub parent_session_id: Option<String>,
    pub title: Option<String>,
    pub label: String,
    pub harness: String,
    /// Agents this session started that are still at it.
    pub agents_working: i64,
}

impl SessionFacts {
    fn load(db: &Connection, session_id: &str) -> Result<Option<Self>, BridgeError> {
        Ok(db
            .query_row(
                "SELECT kind, parent_session_id, title, label, harness,
                        (SELECT COUNT(*) FROM sessions child WHERE child.parent_session_id=sessions.id AND child.status='working')
                 FROM sessions WHERE id=?1",
                params![session_id],
                |row| {
                    Ok(Self {
                        kind: row.get(0)?,
                        parent_session_id: row.get(1)?,
                        title: row.get(2)?,
                        label: row.get(3)?,
                        harness: row.get(4)?,
                        agents_working: row.get(5)?,
                    })
                },
            )
            .optional()?)
    }

    fn is_worker(&self) -> bool {
        self.parent_session_id.as_deref().is_some_and(|parent| !parent.is_empty())
    }
}

/// The effect after looking at who the session is. Hidden kinds (briefings,
/// suggestions, connector polls and the like) never reach a person, and a
/// worker's finished or failed turn belongs to its orchestrator, which already
/// receives a `bridge-worker-result`. A worker asking for approval still
/// reaches the person: nobody else can answer it.
pub fn classify(effect: Effect, session: Option<&SessionFacts>) -> Effect {
    let Some(session) = session else { return Effect::Ignore };
    if bridge_protocol::is_hidden_session_kind(session.kind.as_deref()) {
        return Effect::Ignore;
    }
    match effect {
        Effect::Open(AttentionKind::Finished | AttentionKind::Failed) if session.is_worker() => Effect::Ignore,
        other => other,
    }
}

/// Mirrors `PLACEHOLDER_LABELS` and `chatName` in `src/components/sidebarChats.ts`.
fn chat_name(session: &SessionFacts) -> String {
    if let Some(title) = session.title.as_deref().map(str::trim).filter(|title| !title.is_empty()) {
        return title.to_owned();
    }
    let label = session.label.trim();
    if matches!(
        label.to_ascii_lowercase().as_str(),
        "orchestrator" | "bridge orchestrator" | "new chat" | "chat" | ""
    ) {
        "New chat".to_owned()
    } else {
        label.to_owned()
    }
}

/// Mirrors `harnessLabel` in `src/utils.ts`.
fn harness_label(harness: &str) -> String {
    match harness {
        "bridge" => "Bridge".into(),
        "claude" => "Claude".into(),
        "codex" => "Codex".into(),
        "cursor" => "Cursor".into(),
        "opencode" => "OpenCode".into(),
        "pi" => "Pi".into(),
        "shell" => "Shell".into(),
        "" => "Agent".into(),
        other => {
            let mut characters = other.chars();
            characters
                .next()
                .map(|first| first.to_uppercase().chain(characters).collect())
                .unwrap_or_default()
        }
    }
}

/// Server-side copy, matching `src/attentionCopy.ts`, so every client says the
/// same thing about the same row.
pub fn copy(kind: AttentionKind, session: &SessionFacts) -> (String, String) {
    let who = format!("{} · {}", chat_name(session), harness_label(&session.harness));
    match kind {
        AttentionKind::NeedsYou => ("Bridge needs you".into(), format!("{who} is waiting for your input")),
        AttentionKind::Failed => ("Turn failed".into(), format!("{who} ended this turn with an error")),
        // The chat is not done while agents it started still run, so say so.
        AttentionKind::Finished => ("Turn completed".into(), match session.agents_working {
            0 => format!("{who} finished its turn"),
            1 => format!("{who} finished its turn. 1 agent is still working"),
            count => format!("{who} finished its turn. {count} agents are still working"),
        }),
        AttentionKind::Escalation => escalation_copy(session, 1),
        // A post carries the agent's own words; this is only a fallback.
        AttentionKind::Posted => ("Your agent asks for you".into(), format!("{who} sent you a message")),
    }
}

/// Copy for an agent's question: the banner says who is asking and what, so
/// the person can tell a question from a permission prompt before switching.
pub fn question_copy(session: &SessionFacts, payload: &serde_json::Value) -> (String, String) {
    let asked = payload
        .pointer("/data/questions/0/question")
        .and_then(serde_json::Value::as_str)
        .or_else(|| payload.get("text").and_then(serde_json::Value::as_str))
        .and_then(|text| text.lines().map(str::trim).find(|line| !line.is_empty()))
        .map(|text| {
            const LIMIT: usize = 140;
            if text.chars().count() > LIMIT {
                format!("{}…", text.chars().take(LIMIT - 1).collect::<String>().trim_end())
            } else {
                text.to_owned()
            }
        });
    let title = format!("{} has a question", harness_label(&session.harness));
    let body = match asked {
        Some(question) => format!("{}: {question}", chat_name(session)),
        None => format!("{} is waiting for your answer", chat_name(session)),
    };
    (title, body)
}

/// Copy for a stranded queue: who stopped, and how much is waiting for it.
pub fn escalation_copy(session: &SessionFacts, waiting: i64) -> (String, String) {
    let who = format!("{} · {}", chat_name(session), harness_label(&session.harness));
    let updates = if waiting == 1 { "1 update".to_owned() } else { format!("{waiting} updates") };
    ("A result is waiting".into(), format!("{who} stopped before it read {updates}"))
}

/// The request a resolution answers, when it says. Typed entries carry
/// `requestEventId` at the root; adapter events carry it under `data`.
fn answered_request(payload: &serde_json::Value) -> Option<i64> {
    payload
        .get("requestEventId")
        .or_else(|| payload.pointer("/data/requestEventId"))
        .and_then(serde_json::Value::as_i64)
        .filter(|sequence| *sequence > 0)
}

/// Apply one forest entry to the ledger, inside the caller's transaction.
/// Returns whether a row was opened or closed.
pub fn record_in_transaction(
    transaction: &Transaction<'_>,
    session_id: &str,
    kind: &str,
    payload: &serde_json::Value,
    entry_sequence: i64,
) -> Result<bool, BridgeError> {
    let status = payload.get("status").and_then(serde_json::Value::as_str);
    let effect = effect(kind, status);
    if effect == Effect::Ignore {
        return Ok(false);
    }
    // A checkpoint turn's boundary and failures are maintenance. Its own
    // requests and answers still count: they are real.
    let checkpoint = payload.pointer("/data/bridgeCheckpointTurn").and_then(serde_json::Value::as_bool) == Some(true);
    if checkpoint && matches!(effect, Effect::Open(AttentionKind::Finished | AttentionKind::Failed)) {
        return Ok(false);
    }
    let session = SessionFacts::load(transaction, session_id)?;
    let changed: Result<bool, BridgeError> = match classify(effect, session.as_ref()) {
        Effect::Ignore => Ok(false),
        Effect::Open(attention) => {
            let session = session.expect("classify ignores unknown sessions");
            Ok(open(transaction, session_id, attention, &session, kind, payload, entry_sequence)?.is_some())
        }
        Effect::Close => {
            let closed = close(transaction, session_id, kind, answered_request(payload))? > 0;
            if closed {
                raise_still_open(transaction, session_id)?;
            }
            Ok(closed)
        }
    };
    let changed = changed?;
    if changed {
        bump(transaction)?;
    }
    Ok(changed)
}

fn bump(db: &Connection) -> Result<(), BridgeError> {
    db.execute("UPDATE attention_meta SET revision=revision+1 WHERE id=1", [])?;
    Ok(())
}

/// The committed ledger's revision. It moves on every change, including
/// closes and seen stamps that leave the newest sequence where it was.
pub fn revision(db: &Connection) -> Result<i64, BridgeError> {
    Ok(db
        .cached_row("SELECT revision FROM attention_meta WHERE id=1", [], |row| row.get(0))
        .optional()?
        .unwrap_or(0))
}

fn now() -> String {
    Utc::now().to_rfc3339()
}

fn open(
    db: &Connection,
    session_id: &str,
    kind: AttentionKind,
    session: &SessionFacts,
    forest_kind: &str,
    payload: &serde_json::Value,
    entry_sequence: i64,
) -> Result<Option<i64>, BridgeError> {
    if kind == AttentionKind::Failed && newest_is_unseen_failure(db, session_id)? {
        // One failure, two frames (`error` and a failed boundary, in either
        // order): the person hears about it once.
        return Ok(None);
    }
    let (title, body) = if forest_kind == "question.requested" {
        question_copy(session, payload)
    } else {
        copy(kind, session)
    };
    let request = (kind == AttentionKind::NeedsYou).then_some(entry_sequence);
    // Only approvals and permissions are answered through resolve_approval; a
    // question has its own reply channel, so it offers no approval id.
    let approval = request.filter(|_| matches!(forest_kind, "approval.requested" | "permission.requested"));
    insert_row(db, session_id, kind, &title, &body, approval, request).map(Some)
}

fn newest_is_unseen_failure(db: &Connection, session_id: &str) -> Result<bool, BridgeError> {
    Ok(db
        .query_row(
            "SELECT kind='failed' AND seen_at IS NULL FROM attention_events
             WHERE session_id=?1 AND audience=?2 AND superseded_by IS NULL
             ORDER BY sequence DESC LIMIT 1",
            params![session_id, HUMAN],
            |row| row.get::<_, bool>(0),
        )
        .optional()?
        .unwrap_or(false))
}

fn insert_row(
    db: &Connection,
    session_id: &str,
    kind: AttentionKind,
    title: &str,
    body: &str,
    approval_event_id: Option<i64>,
    request_event_id: Option<i64>,
) -> Result<i64, BridgeError> {
    insert_row_as(db, session_id, kind, kind.severity(), title, Some(body), approval_event_id, request_event_id)
}

#[allow(clippy::too_many_arguments)]
fn insert_row_as(
    db: &Connection,
    session_id: &str,
    kind: AttentionKind,
    severity: Severity,
    title: &str,
    body: Option<&str>,
    approval_event_id: Option<i64>,
    request_event_id: Option<i64>,
) -> Result<i64, BridgeError> {
    db.execute(
        "INSERT INTO attention_events(id,kind,severity,audience,session_id,approval_event_id,request_event_id,title,body,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        params![
            Uuid::new_v4().to_string(),
            kind.as_str(),
            severity.as_str(),
            HUMAN,
            session_id,
            approval_event_id,
            request_event_id,
            title,
            body,
            now(),
        ],
    )?;
    let sequence = db.last_insert_rowid();
    // Newest per session wins. A row the person already saw stays as it was.
    db.execute(
        "UPDATE attention_events SET superseded_by=?1
         WHERE session_id=?2 AND audience=?3 AND sequence<?1 AND seen_at IS NULL AND superseded_by IS NULL",
        params![sequence, session_id, HUMAN],
    )?;
    Ok(sequence)
}

fn close(db: &Connection, session_id: &str, forest_kind: &str, request: Option<i64>) -> Result<usize, BridgeError> {
    let at = now();
    let changed = match request {
        Some(request) => db.execute(
            "UPDATE attention_events SET resolved_at=?1
             WHERE session_id=?2 AND audience=?3 AND kind='needs_you' AND resolved_at IS NULL
               AND request_event_id=?4",
            params![at, session_id, HUMAN, request],
        )?,
        // A refusal or a settle that names no request (Claude's
        // `permission.denied`, Cursor's settle) says nothing about the
        // requests that are still open, or about a Bridge approval.
        None if matches!(forest_kind, "permission.denied" | "approval.settled") => {
            let mut closed = 0;
            for row in open_rows(db, session_id)? {
                if !row.still_open(db, session_id)? {
                    closed += db.execute(
                        "UPDATE attention_events SET resolved_at=?1 WHERE sequence=?2",
                        params![at, row.sequence],
                    )?;
                }
            }
            closed
        }
        None => db.execute(
            "UPDATE attention_events SET resolved_at=?1
             WHERE session_id=?2 AND audience=?3 AND kind='needs_you' AND resolved_at IS NULL",
            params![at, session_id, HUMAN],
        )?,
    };
    Ok(changed)
}

/// One unanswered `needs_you` row.
struct OpenRow {
    sequence: i64,
    title: String,
    body: Option<String>,
    approval: Option<i64>,
    request: Option<i64>,
    seen: bool,
}

impl OpenRow {
    /// Whether what it asks for can still be answered.
    fn still_open(&self, db: &Connection, session_id: &str) -> Result<bool, BridgeError> {
        let Some(request) = self.request else { return Ok(false) };
        if crate::pending_requests::open(db, session_id)?.contains(&request) {
            return Ok(true);
        }
        // A Bridge approval outlives its turn, and only its own answer closes it.
        Ok(db.query_row(
            "SELECT EXISTS(SELECT 1 FROM session_entries WHERE session_id=?1 AND sequence=?2 AND kind='approval.requested')",
            params![session_id, request],
            |row| row.get(0),
        )?)
    }
}

/// Newest first.
fn open_rows(db: &Connection, session_id: &str) -> Result<Vec<OpenRow>, BridgeError> {
    let mut statement = db.prepare_cached(
        "SELECT sequence,title,body,approval_event_id,request_event_id,seen_at IS NOT NULL FROM attention_events
         WHERE session_id=?1 AND audience=?2 AND kind='needs_you' AND resolved_at IS NULL ORDER BY sequence DESC",
    )?;
    let rows = statement.query_map(params![session_id, HUMAN], |row| {
        Ok(OpenRow {
            sequence: row.get(0)?,
            title: row.get(1)?,
            body: row.get(2)?,
            approval: row.get(3)?,
            request: row.get(4)?,
            seen: row.get(5)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Every reader takes a session's newest row as its state. With two requests
/// open, answering the newer one would leave an answered row on top, and the
/// chat would read as waiting on nobody. The older request is raised again as
/// the newest row, so the mark, the badge and the banner follow it. So is a
/// newest row the person already saw: a seen row marks nothing.
fn raise_still_open(db: &Connection, session_id: &str) -> Result<(), BridgeError> {
    let newest: i64 = db.query_row(
        "SELECT COALESCE(MAX(sequence),0) FROM attention_events WHERE session_id=?1 AND audience=?2",
        params![session_id, HUMAN],
        |row| row.get(0),
    )?;
    for row in open_rows(db, session_id)? {
        if row.sequence == newest && !row.seen {
            return Ok(());
        }
        if row.still_open(db, session_id)? {
            let raised = insert_row(db, session_id, AttentionKind::NeedsYou, &row.title, row.body.as_deref().unwrap_or_default(), row.approval, row.request)?;
            // A row the person saw is not superseded by a newer one on its
            // own, and one request must not be listed twice.
            db.execute(
                "UPDATE attention_events SET superseded_by=?1 WHERE sequence=?2",
                params![raised, row.sequence],
            )?;
            return Ok(());
        }
    }
    Ok(())
}

/// What a chat on another computer waits for the person to do, or `None` once
/// it waits for nothing. Its requests are answered there, so there is no forest
/// entry for one here. Saying the same again changes nothing. Returns whether
/// the ledger changed.
pub fn waits_elsewhere(transaction: &Transaction<'_>, session_id: &str, need: Option<&str>) -> Result<bool, BridgeError> {
    let Some(session) = SessionFacts::load(transaction, session_id)? else { return Ok(false) };
    let body = need.map(|need| clean_post_text(&format!("{} · {} {need}", chat_name(&session), harness_label(&session.harness)), POST_BODY_MAX));
    let told: Option<String> = transaction
        .query_row(
            "SELECT body FROM attention_events
             WHERE session_id=?1 AND audience=?2 AND kind='needs_you' AND resolved_at IS NULL AND request_event_id IS NULL
             ORDER BY sequence DESC LIMIT 1",
            params![session_id, HUMAN],
            |row| row.get(0),
        )
        .optional()?;
    // A chat renamed while it waits still waits for the same thing.
    let same_need = || Some(told.as_ref()?.ends_with(&format!(" · {} {}", harness_label(&session.harness), need?)));
    if told == body || same_need() == Some(true) {
        return Ok(false);
    }
    transaction.execute(
        "UPDATE attention_events SET resolved_at=?1
         WHERE session_id=?2 AND audience=?3 AND kind='needs_you' AND resolved_at IS NULL AND request_event_id IS NULL",
        params![now(), session_id, HUMAN],
    )?;
    if let Some(body) = body {
        insert_row(transaction, session_id, AttentionKind::NeedsYou, "Bridge needs you", &body, None, None)?;
    }
    bump(transaction)?;
    Ok(true)
}

/// How long queued input may wait for a chat with no live adapter before the
/// person is told.
pub const STRANDED_AFTER: chrono::Duration = chrono::Duration::seconds(30);
/// Older leftovers are left alone, so an upgrade does not raise a storm of
/// escalations for input that went stale long ago.
pub const STRANDED_LOOKBACK: chrono::Duration = chrono::Duration::hours(24);

/// Tell the person about queued input that is waiting on a chat whose adapter
/// is gone, and close what has since been delivered. Called by the queued-input
/// sweep; never starts a provider. Returns whether the ledger changed.
///
/// One open escalation per chat: a seen but unresolved one is not raised again,
/// because the person already knows. A superseded one does not count: no
/// client shows it, and the remedy has to stay reachable. It closes once that chat has nothing
/// queued or mid-delivery, whichever route emptied it.
pub fn escalate_stranded(
    db: &Connection,
    live_adapters: &std::collections::HashSet<String>,
    now: chrono::DateTime<Utc>,
) -> Result<bool, BridgeError> {
    // One transaction, so the revision moves with exactly what it covers.
    let transaction = db.unchecked_transaction()?;
    let changed = escalate_stranded_in(&transaction, live_adapters, now)?;
    if changed {
        bump(&transaction)?;
    }
    transaction.commit()?;
    Ok(changed)
}

fn escalate_stranded_in(
    db: &Connection,
    live_adapters: &std::collections::HashSet<String>,
    now: chrono::DateTime<Utc>,
) -> Result<bool, BridgeError> {
    let at = now.to_rfc3339();
    let stranded: Vec<(String, i64)> = {
        let mut statement = db.prepare_cached(
            "SELECT q.session_id, COUNT(*) FROM queued_session_input q
             JOIN sessions s ON s.id=q.session_id
             WHERE q.state='queued' AND s.archived_at IS NULL
               AND julianday(q.created_at) <= julianday(?1)
               AND julianday(q.created_at) >= julianday(?2)
             GROUP BY q.session_id ORDER BY q.session_id",
        )?;
        let rows = statement.query_map(
            params![(now - STRANDED_AFTER).to_rfc3339(), (now - STRANDED_LOOKBACK).to_rfc3339()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        rows.collect::<Result<_, _>>()?
    };
    let mut changed = false;
    for (session_id, waiting) in stranded {
        if live_adapters.contains(&session_id) {
            continue;
        }
        let Some(session) = SessionFacts::load(db, &session_id)? else { continue };
        // A worker's stranded input belongs to its orchestrator's lifecycle:
        // the only remedy here is resuming it, which must not happen outside
        // its pool reservation and sandbox.
        if session.is_worker() || bridge_protocol::is_hidden_session_kind(session.kind.as_deref()) {
            continue;
        }
        let open: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM attention_events
             WHERE session_id=?1 AND audience=?2 AND kind='escalation' AND resolved_at IS NULL
               AND superseded_by IS NULL)",
            params![session_id, HUMAN],
            |row| row.get(0),
        )?;
        if open {
            continue;
        }
        let (title, body) = escalation_copy(&session, waiting);
        insert_row(db, &session_id, AttentionKind::Escalation, &title, &body, None, None)?;
        changed = true;
    }
    // A `claiming` row is mid-delivery, not delivered: if the write fails,
    // release() puts it back to `queued` and the card must still be there.
    let closed = db.execute(
        "UPDATE attention_events SET resolved_at=?1
         WHERE audience=?2 AND kind='escalation' AND resolved_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM queued_session_input q
                           WHERE q.session_id=attention_events.session_id AND q.state IN ('queued','claiming'))",
        params![at, HUMAN],
    )?;
    Ok(changed || closed > 0)
}

/// Posts one chat may make in [`POST_WINDOW`].
pub const POST_LIMIT: i64 = 3;
pub const POST_WINDOW: chrono::Duration = chrono::Duration::minutes(5);
pub const POST_TITLE_MAX: usize = 80;
pub const POST_BODY_MAX: usize = 240;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PostOutcome {
    /// The row's sequence.
    Shown(i64),
    RateLimited,
}

/// Strip control characters, collapse whitespace, trim, and cut to `max`
/// characters (never inside one).
pub fn clean_post_text(text: &str, max: usize) -> String {
    let spaced: String = text.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let collapsed = spaced.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(max).collect::<String>().trim_end().to_owned()
}

/// An agent asks for the person. Writes one `posted` row for the chat, or
/// refuses past [`POST_LIMIT`] posts in [`POST_WINDOW`]. Grants nothing: it is
/// text and a link to the chat.
pub fn post(
    db: &Connection,
    session_id: &str,
    title: &str,
    body: Option<&str>,
    severity: Severity,
    now: chrono::DateTime<Utc>,
) -> Result<PostOutcome, BridgeError> {
    let title = clean_post_text(title, POST_TITLE_MAX);
    if title.is_empty() {
        return Err(BridgeError::Invalid("a post needs a title".into()));
    }
    let body = body.map(|body| clean_post_text(body, POST_BODY_MAX)).filter(|body| !body.is_empty());
    let live: Option<(Option<String>, bool)> = db
        .query_row(
            "SELECT kind, archived_at IS NULL FROM sessions WHERE id=?1",
            params![session_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    match live {
        Some((kind, true)) if !bridge_protocol::is_hidden_session_kind(kind.as_deref()) => {}
        _ => return Err(BridgeError::Invalid(format!("no chat {session_id} to post for"))),
    }
    let transaction = db.unchecked_transaction()?;
    let recent: i64 = transaction.query_row(
        "SELECT COUNT(*) FROM attention_events
         WHERE session_id=?1 AND audience=?2 AND kind='posted' AND julianday(created_at) > julianday(?3)",
        params![session_id, HUMAN, (now - POST_WINDOW).to_rfc3339()],
        |row| row.get(0),
    )?;
    if recent >= POST_LIMIT {
        return Ok(PostOutcome::RateLimited);
    }
    let sequence = insert_row_as(&transaction, session_id, AttentionKind::Posted, severity, &title, body.as_deref(), None, None)?;
    bump(&transaction)?;
    transaction.commit()?;
    Ok(PostOutcome::Shown(sequence))
}

/// One ledger row as clients see it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttentionRow {
    pub sequence: i64,
    pub id: String,
    pub kind: AttentionKind,
    pub severity: Severity,
    pub session_id: Option<String>,
    pub approval_event_id: Option<i64>,
    pub title: String,
    pub body: Option<String>,
    pub created_at: String,
    pub resolved_at: Option<String>,
    pub seen_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttentionPage {
    pub items: Vec<AttentionRow>,
    pub latest_sequence: i64,
}

const ROW_COLUMNS: &str = "sequence,id,kind,severity,session_id,approval_event_id,title,body,created_at,resolved_at,seen_at";

/// One row from a `SELECT ROW_COLUMNS`, or `None` for a kind or severity this
/// build does not know (written by a newer build sharing the directory).
fn read_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Option<AttentionRow>> {
    let kind: String = row.get(2)?;
    let severity: String = row.get(3)?;
    let (Some(kind), Some(severity)) = (AttentionKind::parse(&kind), Severity::parse(&severity)) else {
        return Ok(None);
    };
    Ok(Some(AttentionRow {
        sequence: row.get(0)?,
        id: row.get(1)?,
        kind,
        severity,
        session_id: row.get(4)?,
        approval_event_id: row.get(5)?,
        title: row.get(6)?,
        body: row.get(7)?,
        created_at: row.get(8)?,
        resolved_at: row.get(9)?,
        seen_at: row.get(10)?,
    }))
}

/// The chat's request still waiting on the person, if its newest row is one.
pub fn open_request(db: &Connection, session_id: &str) -> Result<Option<AttentionRow>, BridgeError> {
    let row = db
        .query_row(
            &format!(
                "SELECT {ROW_COLUMNS} FROM attention_events
                 WHERE session_id=?1 AND audience=?2 ORDER BY sequence DESC LIMIT 1"
            ),
            params![session_id, HUMAN],
            read_row,
        )
        .optional()?
        .flatten();
    Ok(row.filter(|row| row.kind == AttentionKind::NeedsYou && row.resolved_at.is_none()))
}

/// The chat's first finished or failed turn after `after`, superseded or not:
/// a later row hiding it from clients does not undo that the turn ended.
pub fn first_turn_end_after(db: &Connection, session_id: &str, after: i64) -> Result<Option<AttentionRow>, BridgeError> {
    Ok(db
        .query_row(
            &format!(
                "SELECT {ROW_COLUMNS} FROM attention_events
                 WHERE session_id=?1 AND audience=?2 AND sequence>?3 AND kind IN ('finished','failed')
                 ORDER BY sequence ASC LIMIT 1"
            ),
            params![session_id, HUMAN, after],
            read_row,
        )
        .optional()?
        .flatten())
}

/// The person's rows after `after_sequence`, oldest first, without superseded
/// ones. `latest_sequence` lets a fresh client start its cursor without paging.
pub fn list(
    db: &Connection,
    after_sequence: Option<i64>,
    limit: Option<u32>,
    unseen_only: bool,
) -> Result<AttentionPage, BridgeError> {
    let limit = limit.unwrap_or(DEFAULT_LIST_LIMIT).clamp(1, MAX_LIST_LIMIT);
    let mut statement = db.prepare(&format!(
        "SELECT {ROW_COLUMNS} FROM attention_events
         WHERE audience=?1 AND sequence>?2 AND superseded_by IS NULL AND (?3=0 OR seen_at IS NULL)
         ORDER BY sequence ASC LIMIT ?4"
    ))?;
    let rows = statement.query_map(params![HUMAN, after_sequence.unwrap_or(0), unseen_only, limit], read_row)?;
    let mut items = Vec::new();
    for row in rows {
        // A kind this build does not know came from a newer one sharing the
        // data directory; skipping it beats failing the whole read.
        if let Some(item) = row? {
            items.push(item);
        }
    }
    Ok(AttentionPage { items, latest_sequence: latest_sequence(db)? })
}

pub fn latest_sequence(db: &Connection) -> Result<i64, BridgeError> {
    Ok(db.query_row("SELECT COALESCE(MAX(sequence),0) FROM attention_events", [], |row| row.get(0))?)
}

/// Stamp every unseen row of one session as seen. Returns how many it stamped.
pub fn mark_seen(db: &Connection, session_id: &str) -> Result<usize, BridgeError> {
    let transaction = db.unchecked_transaction()?;
    let stamped = transaction.execute(
        "UPDATE attention_events SET seen_at=?1 WHERE session_id=?2 AND audience=?3 AND seen_at IS NULL",
        params![now(), session_id, HUMAN],
    )?;
    if stamped > 0 {
        bump(&transaction)?;
    }
    transaction.commit()?;
    Ok(stamped)
}

/// The person marks a session unread by hand: clear the seen stamp on its
/// newest row, so the session reads as unread again. Only an unanswered row
/// can be: an answered request waits on nobody. No row is added, so no toast
/// or banner fires for it. Returns how many rows it changed, 0 or 1; 0 means
/// the session has nothing to mark, or is unread already.
pub fn mark_unread(db: &Connection, session_id: &str) -> Result<usize, BridgeError> {
    let transaction = db.unchecked_transaction()?;
    let changed = transaction.execute(
        "UPDATE attention_events SET seen_at=NULL
         WHERE seen_at IS NOT NULL AND resolved_at IS NULL
           AND sequence=(SELECT MAX(sequence) FROM attention_events WHERE session_id=?1 AND audience=?2)",
        params![session_id, HUMAN],
    )?;
    if changed > 0 {
        bump(&transaction)?;
    }
    transaction.commit()?;
    Ok(changed)
}

/// What is still unread, per session and rolled up to the chats a person sees.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UnreadSummary {
    /// Top-level chat -> the strongest unread kind in its tree.
    pub by_chat: BTreeMap<String, AttentionKind>,
    /// Session -> its own unread kind, workers included.
    pub by_session: BTreeMap<String, AttentionKind>,
}

impl UnreadSummary {
    /// Marked chats, so a badge matches the marked sidebar rows.
    pub fn total(&self) -> usize {
        self.by_chat.len()
    }

    /// Marked chats that wait on the person to act: a request or waiting input.
    pub fn needs_you(&self) -> usize {
        self.by_chat
            .values()
            .filter(|kind| matches!(kind, AttentionKind::NeedsYou | AttentionKind::Escalation))
            .count()
    }
}

/// How strongly a kind claims a chat's row when several of its sessions are unread.
const fn strength(kind: AttentionKind) -> u8 {
    match kind {
        AttentionKind::NeedsYou => 5,
        AttentionKind::Escalation => 4,
        AttentionKind::Posted => 3,
        AttentionKind::Failed => 2,
        AttentionKind::Finished => 1,
    }
}

/// A session is unread when its newest row is unseen and unresolved. A seen or
/// answered newest row means nothing there waits, even if an older row was
/// never seen: it was superseded. Each unread session rolls up to the
/// top-level chat above it, through sessions that still exist and are not
/// archived. Read-only.
pub fn unread_summary(db: &Connection) -> Result<UnreadSummary, BridgeError> {
    let unread: Vec<(String, String)> = {
        let mut statement = db.prepare(
            "SELECT e.session_id, e.kind FROM attention_events e
             JOIN sessions s ON s.id=e.session_id
             WHERE e.audience=?1 AND e.seen_at IS NULL AND e.resolved_at IS NULL AND s.archived_at IS NULL
               AND e.sequence=(SELECT MAX(x.sequence) FROM attention_events x
                               WHERE x.session_id=e.session_id AND x.audience=?1)
             ORDER BY e.session_id",
        )?;
        let rows = statement.query_map(params![HUMAN], |row| Ok((row.get(0)?, row.get(1)?)))?;
        rows.collect::<Result<_, _>>()?
    };
    let mut parent_of = db.prepare("SELECT parent_session_id, archived_at IS NULL FROM sessions WHERE id=?1")?;
    let mut summary = UnreadSummary::default();
    for (session_id, kind) in unread {
        let Some(kind) = AttentionKind::parse(&kind) else { continue };
        summary.by_session.insert(session_id.clone(), kind);
        // Walk up to the top-level chat. The visited set guards a corrupt cycle.
        let mut current = session_id;
        let mut visited = std::collections::HashSet::new();
        let root = loop {
            if !visited.insert(current.clone()) {
                break None;
            }
            let parent: Option<(Option<String>, bool)> = parent_of
                .query_row(params![current], |row| Ok((row.get(0)?, row.get(1)?)))
                .optional()?;
            match parent {
                Some((_, false)) | None => break None,
                Some((Some(parent), true)) if !parent.is_empty() => current = parent,
                Some((_, true)) => break Some(current),
            }
        };
        if let Some(root) = root {
            let entry = summary.by_chat.entry(root).or_insert(kind);
            if strength(kind) > strength(*entry) {
                *entry = kind;
            }
        }
    }
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn store() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "PRAGMA foreign_keys=ON;
             CREATE TABLE sessions(id TEXT PRIMARY KEY, title TEXT, label TEXT NOT NULL, harness TEXT NOT NULL,
                kind TEXT, parent_session_id TEXT, status TEXT NOT NULL DEFAULT 'ready');
             CREATE TABLE session_entries(session_id TEXT, sequence INTEGER, kind TEXT, payload TEXT);",
        )
        .unwrap();
        let transaction = db.unchecked_transaction().unwrap();
        install_store(&transaction).unwrap();
        transaction.commit().unwrap();
        db
    }

    fn session(db: &Connection, id: &str, kind: &str, parent: Option<&str>, title: Option<&str>) {
        db.execute(
            "INSERT INTO sessions(id,title,label,harness,kind,parent_session_id) VALUES(?1,?2,'Orchestrator','codex',?3,?4)",
            params![id, title, kind, parent],
        )
        .unwrap();
    }

    fn record(db: &Connection, session_id: &str, kind: &str, payload: serde_json::Value, sequence: i64) -> bool {
        let transaction = db.unchecked_transaction().unwrap();
        let changed = record_in_transaction(&transaction, session_id, kind, &payload, sequence).unwrap();
        transaction.commit().unwrap();
        changed
    }

    fn rows(db: &Connection) -> Vec<(String, String, Option<i64>, bool, bool)> {
        db.prepare(
            "SELECT session_id,kind,approval_event_id,resolved_at IS NOT NULL,superseded_by IS NOT NULL
             FROM attention_events ORDER BY sequence",
        )
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
    }

    #[test]
    fn classify_table() {
        use AttentionKind::*;
        let cases: &[(&str, Option<&str>, Effect)] = &[
            ("turn.completed", Some("completed"), Effect::Open(Finished)),
            ("turn.completed", Some("end_turn"), Effect::Open(Finished)),
            ("turn.completed", Some("failed"), Effect::Open(Failed)),
            ("turn.completed", Some("error_during_execution"), Effect::Open(Failed)),
            ("turn.completed", Some("error_sidecar"), Effect::Open(Failed)),
            ("turn.completed", Some("cancelled"), Effect::Ignore),
            ("turn.completed", Some("interrupted"), Effect::Ignore),
            ("turn.completed", None, Effect::Ignore),
            ("approval.requested", None, Effect::Open(NeedsYou)),
            ("permission.requested", Some("settling"), Effect::Open(NeedsYou)),
            ("question.requested", None, Effect::Open(NeedsYou)),
            ("delegation.requested", None, Effect::Ignore),
            ("approval.resolved", None, Effect::Close),
            ("approval.settled", Some("selected"), Effect::Close),
            ("permission.resolved", Some("allowed_for_session"), Effect::Close),
            ("permission.denied", Some("denied"), Effect::Close),
            ("question.resolved", Some("answered"), Effect::Close),
            ("question.rejected", None, Effect::Close),
            ("delegation.approved", None, Effect::Ignore),
            ("delegation.rejected", None, Effect::Ignore),
            ("error", Some("failed"), Effect::Open(Failed)),
            ("error", Some("retrying"), Effect::Ignore),
            ("error", None, Effect::Ignore),
            ("turn.started", None, Effect::Ignore),
            ("tool.completed", Some("completed"), Effect::Ignore),
            ("assistant.message", None, Effect::Ignore),
            ("session.status", Some("ready"), Effect::Ignore),
        ];
        let top = SessionFacts {
            kind: Some("orchestrator".into()),
            parent_session_id: None,
            title: None,
            label: "Orchestrator".into(),
            harness: "codex".into(),
            agents_working: 0,
        };
        let worker = SessionFacts { parent_session_id: Some("parent".into()), ..top.clone() };
        for (kind, status, expected) in cases {
            let raw = effect(kind, *status);
            assert_eq!(raw, *expected, "{kind} {status:?}");
            assert_eq!(is_trigger(kind, *status), *kind == "turn.completed" || *expected != Effect::Ignore, "{kind}");
            assert_eq!(classify(raw, Some(&top)), *expected, "top-level {kind} {status:?}");
            let for_worker = match expected {
                Effect::Open(Finished | Failed) => Effect::Ignore,
                other => *other,
            };
            assert_eq!(classify(raw, Some(&worker)), for_worker, "worker {kind} {status:?}");
        }
    }

    #[test]
    fn hidden_and_unknown_sessions_write_nothing() {
        let db = store();
        for kind in ["briefing", "suggestion", "extraction", "outcome_evaluation", "consolidation", "connector", "chat_search"] {
            session(&db, kind, kind, None, None);
            assert!(!record(&db, kind, "turn.completed", json!({"status": "completed"}), 3));
            assert!(!record(&db, kind, "permission.requested", json!({}), 4));
        }
        assert!(!record(&db, "missing", "turn.completed", json!({"status": "completed"}), 3));
        assert!(rows(&db).is_empty());
    }

    #[test]
    fn worker_finishing_writes_nothing_but_its_approval_does() {
        let db = store();
        session(&db, "parent", "orchestrator", None, None);
        session(&db, "child", "orchestrator", Some("parent"), None);
        assert!(!record(&db, "child", "turn.completed", json!({"status": "completed"}), 9));
        assert!(!record(&db, "child", "turn.completed", json!({"status": "failed"}), 10));
        assert!(record(&db, "child", "permission.requested", json!({}), 11));
        assert!(record(&db, "parent", "turn.completed", json!({"status": "completed"}), 4));
        assert_eq!(
            rows(&db),
            vec![
                ("child".into(), "needs_you".into(), Some(11), false, false),
                ("parent".into(), "finished".into(), None, false, false),
            ]
        );
    }

    #[test]
    fn newest_row_supersedes_older_unseen_rows() {
        let db = store();
        session(&db, "s", "direct", None, None);
        session(&db, "other", "direct", None, None);
        record(&db, "s", "permission.requested", json!({}), 2);
        record(&db, "other", "turn.completed", json!({"status": "completed"}), 2);
        record(&db, "s", "turn.completed", json!({"status": "completed"}), 5);
        assert_eq!(
            rows(&db),
            vec![
                ("s".into(), "needs_you".into(), Some(2), false, true),
                ("other".into(), "finished".into(), None, false, false),
                ("s".into(), "finished".into(), None, false, false),
            ]
        );
        let page = list(&db, None, None, false).unwrap();
        assert_eq!(page.items.iter().map(|row| row.kind).collect::<Vec<_>>(), vec![AttentionKind::Finished, AttentionKind::Finished]);
    }

    #[test]
    fn seen_rows_are_not_superseded() {
        let db = store();
        session(&db, "s", "direct", None, None);
        record(&db, "s", "turn.completed", json!({"status": "completed"}), 2);
        assert_eq!(mark_seen(&db, "s").unwrap(), 1);
        record(&db, "s", "turn.completed", json!({"status": "failed"}), 4);
        assert_eq!(
            rows(&db),
            vec![
                ("s".into(), "finished".into(), None, false, false),
                ("s".into(), "failed".into(), None, false, false),
            ]
        );
    }

    #[test]
    fn resolution_closes_open_needs_you_rows() {
        let db = store();
        session(&db, "a", "direct", None, None);
        session(&db, "b", "direct", None, None);
        // Typed entries carry the request at the root, adapter events under data.
        record(&db, "a", "approval.requested", json!({}), 7);
        assert!(record(&db, "a", "approval.resolved", json!({"requestEventId": 7}), 8));
        record(&db, "b", "permission.requested", json!({}), 3);
        assert!(!record(&db, "b", "permission.resolved", json!({"data": {"requestEventId": 99}}), 4));
        assert!(record(&db, "b", "permission.resolved", json!({"data": {"requestEventId": 3}}), 5));
        // No request id at all: close whatever the session still has open.
        record(&db, "b", "permission.requested", json!({}), 6);
        assert!(record(&db, "b", "permission.denied", json!({"data": {"tool_name": "Bash"}}), 7));
        assert!(!record(&db, "a", "question.resolved", json!({}), 9));
        let resolved: Vec<bool> = rows(&db).into_iter().map(|row| row.3).collect();
        assert_eq!(resolved, vec![true, true, true]);
    }

    /// Like `record`, with the entry in history too, as the forest append has it.
    fn append(db: &Connection, session_id: &str, kind: &str, payload: serde_json::Value, sequence: i64) -> bool {
        db.execute(
            "INSERT INTO session_entries(session_id,sequence,kind,payload) VALUES(?1,?2,?3,?4)",
            params![session_id, sequence, kind, payload.to_string()],
        )
        .unwrap();
        record(db, session_id, kind, payload, sequence)
    }

    #[test]
    fn answering_one_of_two_requests_keeps_the_chat_needing_you() {
        for (answered, left) in [(2, 1), (1, 2)] {
            let db = unread_store();
            append(&db, "chat", "permission.requested", json!({}), 1);
            append(&db, "chat", "permission.requested", json!({}), 2);
            // The person was looking at both cards.
            mark_seen(&db, "chat").unwrap();
            append(&db, "chat", "permission.resolved", json!({"data": {"requestEventId": answered}}), 3);
            let open = open_request(&db, "chat").unwrap().expect("the other request still waits");
            assert_eq!(open.approval_event_id, Some(left));
            assert_eq!(unread_summary(&db).unwrap().needs_you(), 1, "it is unread again, so the mark comes back");
            append(&db, "chat", "permission.resolved", json!({"data": {"requestEventId": left}}), 4);
            assert!(open_request(&db, "chat").unwrap().is_none());
            assert!(rows(&db).iter().all(|row| row.3), "one answer closes every row of its request");
        }
    }

    #[test]
    fn a_refusal_that_names_no_request_leaves_open_ones_alone() {
        let db = store();
        session(&db, "s", "direct", None, None);
        append(&db, "s", "permission.requested", json!({}), 1);
        assert!(!append(&db, "s", "permission.denied", json!({"data": {"tool_name": "Bash"}}), 2));
        assert!(open_request(&db, "s").unwrap().is_some());
    }

    #[test]
    fn a_finished_turn_says_when_its_agents_still_run() {
        let db = store();
        session(&db, "s", "direct", None, Some("Fix login"));
        for child in ["a", "b", "c"] {
            session(&db, child, "harness_subagent", Some("s"), None);
        }
        db.execute("UPDATE sessions SET status='working' WHERE id IN ('a','b')", []).unwrap();
        record(&db, "s", "turn.completed", json!({"status": "completed"}), 1);
        let body = list(&db, None, None, false).unwrap().items.remove(0).body.unwrap();
        assert_eq!(body, "Fix login · Codex finished its turn. 2 agents are still working");
    }

    #[test]
    fn routing_decisions_leave_a_pending_approval_open() {
        let db = store();
        session(&db, "parent", "orchestrator", None, None);
        // A write-scope approval for one worker is pending...
        record(&db, "parent", "approval.requested", json!({"approvalId": "scope:1"}), 7);
        // ...while the same turn routes another worker with no approval at all.
        assert!(!record(&db, "parent", "delegation.approved", json!({"requestId": "turn-1"}), 8));
        assert!(!record(&db, "parent", "delegation.rejected", json!({"requestId": "turn-1"}), 9));
        assert!(!rows(&db)[0].3, "the scope approval is still waiting on the person");
        assert!(record(&db, "parent", "approval.resolved", json!({"requestEventId": 7}), 10));
        assert!(rows(&db)[0].3);
    }

    #[test]
    fn question_rows_carry_no_approval_id() {
        let db = store();
        session(&db, "s", "direct", None, None);
        session(&db, "w", "orchestrator", Some("s"), None);
        record(&db, "s", "question.requested", json!({}), 5);
        record(&db, "w", "permission.requested", json!({}), 3);
        let approval_ids: Vec<(String, Option<i64>)> = list(&db, None, None, false)
            .unwrap()
            .items
            .into_iter()
            .map(|row| (row.session_id.unwrap(), row.approval_event_id))
            .collect();
        // A question is answered through resolve_question, never resolve_approval.
        assert_eq!(approval_ids, vec![("s".to_owned(), None), ("w".to_owned(), Some(3))]);
        // Its request id still matches the answer that closes it.
        assert!(record(&db, "s", "question.resolved", json!({"data": {"requestEventId": 5}}), 6));
        assert!(list(&db, None, None, false).unwrap().items[0].resolved_at.is_some());
    }

    #[test]
    fn a_fatal_error_without_a_boundary_raises_failed() {
        let db = store();
        session(&db, "cursor", "direct", None, None);
        session(&db, "w", "orchestrator", Some("cursor"), None);
        // An ACP connection close persists only `error` with status failed.
        assert!(record(&db, "cursor", "error", json!({"status": "failed", "text": "connection closed"}), 4));
        assert!(!record(&db, "w", "error", json!({"status": "failed"}), 2), "a worker failure is its orchestrator's");
        assert!(!record(&db, "cursor", "error", json!({"status": "retrying"}), 5));
        assert!(!record(&db, "cursor", "error", json!({"status": "warning"}), 6));
        assert_eq!(rows(&db), vec![("cursor".into(), "failed".into(), None, false, false)]);
    }

    #[test]
    fn error_and_boundary_for_one_failure_raise_one_row() {
        let db = store();
        session(&db, "a", "direct", None, None);
        session(&db, "b", "direct", None, None);
        assert!(record(&db, "a", "error", json!({"status": "failed"}), 4));
        assert!(!record(&db, "a", "turn.completed", json!({"status": "failed"}), 5), "the boundary repeats the failure");
        assert!(record(&db, "b", "turn.completed", json!({"status": "error_during_execution"}), 4));
        assert!(!record(&db, "b", "error", json!({"status": "failed"}), 5), "either order raises one row");
        assert_eq!(list(&db, None, None, false).unwrap().items.len(), 2);
        // Once seen, the next failure is news again.
        mark_seen(&db, "a").unwrap();
        assert!(record(&db, "a", "error", json!({"status": "failed"}), 9));
    }

    #[test]
    fn checkpoint_boundaries_open_nothing_but_their_requests_do() {
        let db = store();
        session(&db, "s", "direct", None, None);
        let marked = |status: &str| json!({"status": status, "data": {"bridgeCheckpointTurn": true}});
        assert!(!record(&db, "s", "turn.completed", marked("completed"), 3));
        assert!(!record(&db, "s", "error", marked("failed"), 4));
        assert!(record(&db, "s", "permission.requested", json!({"data": {"bridgeCheckpointTurn": true}}), 5));
    }

    #[test]
    fn a_question_banner_says_what_is_asked() {
        let facts = SessionFacts {
            kind: Some("direct".into()),
            parent_session_id: None,
            title: Some("Fix login".into()),
            label: "Chat".into(),
            harness: "claude".into(),
            agents_working: 0,
        };
        let payload = json!({"text": "Which database?\nWhich features?", "data": {"questions": [{"question": "Which database?"}]}});
        assert_eq!(question_copy(&facts, &payload), ("Claude has a question".into(), "Fix login: Which database?".into()));
        assert_eq!(question_copy(&facts, &json!({})).1, "Fix login is waiting for your answer");
        let long = "x".repeat(400);
        assert!(question_copy(&facts, &json!({"text": long})).1.chars().count() < 160);
    }

    #[test]
    fn copy_uses_title_label_and_harness() {
        let mut facts = SessionFacts {
            kind: Some("direct".into()),
            parent_session_id: None,
            title: Some("Fix login".into()),
            label: "Chat".into(),
            harness: "claude".into(),
            agents_working: 0,
        };
        assert_eq!(copy(AttentionKind::NeedsYou, &facts), ("Bridge needs you".into(), "Fix login · Claude is waiting for your input".into()));
        facts.title = Some("  ".into());
        assert_eq!(copy(AttentionKind::Finished, &facts).1, "New chat · Claude finished its turn");
        facts.label = "Release notes".into();
        facts.harness = "grok".into();
        assert_eq!(copy(AttentionKind::Failed, &facts), ("Turn failed".into(), "Release notes · Grok ended this turn with an error".into()));
        facts.harness = "opencode".into();
        assert_eq!(copy(AttentionKind::Finished, &facts).1, "Release notes · OpenCode finished its turn");
    }

    #[test]
    fn list_pages_ascending_and_filters_unseen() {
        let db = store();
        for id in ["a", "b", "c"] {
            session(&db, id, "direct", None, None);
            record(&db, id, "turn.completed", json!({"status": "completed"}), 2);
        }
        mark_seen(&db, "b").unwrap();
        let all = list(&db, None, None, false).unwrap();
        assert_eq!(all.latest_sequence, 3);
        assert_eq!(all.items.iter().map(|row| row.sequence).collect::<Vec<_>>(), vec![1, 2, 3]);
        assert_eq!(list(&db, Some(1), Some(1), false).unwrap().items[0].sequence, 2);
        let unseen = list(&db, None, None, true).unwrap();
        assert_eq!(unseen.items.iter().map(|row| row.session_id.clone().unwrap()).collect::<Vec<_>>(), vec!["a", "c"]);
        assert!(list(&db, Some(3), None, false).unwrap().items.is_empty());
        assert_eq!(list(&db, None, Some(0), false).unwrap().items.len(), 1, "limit clamps to at least one");
        let empty = store();
        assert_eq!(list(&empty, None, None, false).unwrap().latest_sequence, 0);
    }

    #[test]
    fn mark_seen_stamps_only_that_session() {
        let db = store();
        session(&db, "a", "direct", None, None);
        session(&db, "b", "direct", None, None);
        record(&db, "a", "turn.completed", json!({"status": "completed"}), 2);
        record(&db, "b", "turn.completed", json!({"status": "completed"}), 2);
        assert_eq!(mark_seen(&db, "a").unwrap(), 1);
        assert_eq!(mark_seen(&db, "a").unwrap(), 0);
        let page = list(&db, None, None, false).unwrap();
        assert!(page.items[0].seen_at.is_some());
        assert!(page.items[1].seen_at.is_none());
    }

    #[test]
    fn rolled_back_write_leaves_no_row() {
        let db = store();
        session(&db, "s", "direct", None, None);
        let transaction = db.unchecked_transaction().unwrap();
        assert!(record_in_transaction(&transaction, "s", "turn.completed", &json!({"status": "completed"}), 2).unwrap());
        drop(transaction);
        assert!(rows(&db).is_empty());
    }

    fn queue_store() -> Connection {
        let db = store();
        db.execute_batch(
            "ALTER TABLE sessions ADD COLUMN archived_at TEXT;
             CREATE TABLE queued_session_input(id TEXT PRIMARY KEY, sequence INTEGER, session_id TEXT NOT NULL,
                provider_text TEXT, display_text TEXT, state TEXT NOT NULL, created_at TEXT NOT NULL, delivered_at TEXT);",
        )
        .unwrap();
        db
    }

    fn queued(db: &Connection, id: &str, session_id: &str, state: &str, age: chrono::Duration, now: chrono::DateTime<Utc>) {
        db.execute(
            "INSERT INTO queued_session_input(id,sequence,session_id,provider_text,display_text,state,created_at) VALUES(?1,1,?2,'{}','worker report',?3,?4)",
            params![id, session_id, state, (now - age).to_rfc3339()],
        )
        .unwrap();
    }

    fn escalations(db: &Connection) -> Vec<(String, String, bool)> {
        db.prepare("SELECT session_id, body, resolved_at IS NOT NULL FROM attention_events WHERE kind='escalation' ORDER BY sequence")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    #[test]
    fn stranded_session_escalates_once() {
        let db = queue_store();
        let now = Utc::now();
        session(&db, "orch", "orchestrator", None, Some("Ship it"));
        queued(&db, "q1", "orch", "queued", chrono::Duration::seconds(45), now);
        queued(&db, "q2", "orch", "queued", chrono::Duration::seconds(40), now);
        let live = std::collections::HashSet::new();
        let before = revision(&db).unwrap();
        assert!(escalate_stranded(&db, &live, now).unwrap());
        assert_eq!(revision(&db).unwrap(), before + 1, "the sweep's publisher sees escalations move the ledger");
        assert!(!escalate_stranded(&db, &live, now + chrono::Duration::seconds(2)).unwrap(), "one open escalation per chat");
        assert_eq!(revision(&db).unwrap(), before + 1);
        assert_eq!(escalations(&db), vec![("orch".to_owned(), "Ship it · Codex stopped before it read 2 updates".to_owned(), false)]);
        let page = list(&db, None, None, false).unwrap();
        assert_eq!(page.items[0].kind, AttentionKind::Escalation);
        assert_eq!(page.items[0].severity, Severity::Actionable);
        assert_eq!(page.items[0].title, "A result is waiting");
    }

    #[test]
    fn live_adapter_archived_hidden_and_old_rows_do_not_escalate() {
        let db = queue_store();
        let now = Utc::now();
        session(&db, "live", "orchestrator", None, None);
        session(&db, "archived", "orchestrator", None, None);
        session(&db, "hidden", "briefing", None, None);
        session(&db, "fresh", "orchestrator", None, None);
        session(&db, "stale", "orchestrator", None, None);
        session(&db, "delivered", "orchestrator", None, None);
        db.execute("UPDATE sessions SET archived_at='2026-11-01T00:00:00+00:00' WHERE id='archived'", []).unwrap();
        for id in ["live", "archived", "hidden"] {
            queued(&db, &format!("q-{id}"), id, "queued", chrono::Duration::minutes(5), now);
        }
        queued(&db, "q-fresh", "fresh", "queued", chrono::Duration::seconds(10), now);
        queued(&db, "q-stale", "stale", "queued", chrono::Duration::hours(30), now);
        queued(&db, "q-delivered", "delivered", "delivered", chrono::Duration::minutes(5), now);
        queued(&db, "q-gone", "no-such-session", "queued", chrono::Duration::minutes(5), now);
        let live: std::collections::HashSet<String> = ["live".to_owned()].into();
        assert!(!escalate_stranded(&db, &live, now).unwrap());
        assert!(escalations(&db).is_empty());
    }

    #[test]
    fn workers_never_escalate() {
        let db = queue_store();
        let now = Utc::now();
        session(&db, "orch", "orchestrator", None, None);
        session(&db, "worker", "orchestrator", Some("orch"), None);
        queued(&db, "q1", "worker", "queued", chrono::Duration::minutes(2), now);
        assert!(!escalate_stranded(&db, &std::collections::HashSet::new(), now).unwrap());
        assert!(escalations(&db).is_empty(), "Deliver now is never offered for a worker");
    }

    #[test]
    fn a_superseded_escalation_is_raised_again() {
        let db = queue_store();
        let now = Utc::now();
        session(&db, "orch", "orchestrator", None, None);
        queued(&db, "q1", "orch", "queued", chrono::Duration::minutes(2), now);
        let live = std::collections::HashSet::new();
        escalate_stranded(&db, &live, now).unwrap();
        // A failed turn supersedes the unseen escalation; the input is still stranded.
        record(&db, "orch", "turn.completed", json!({"status": "failed"}), 4);
        assert!(escalate_stranded(&db, &live, now).unwrap(), "the remedy must stay reachable");
        let visible: Vec<AttentionKind> = list(&db, None, None, false).unwrap().items.into_iter().map(|row| row.kind).collect();
        assert_eq!(visible, vec![AttentionKind::Escalation]);
    }

    #[test]
    fn seen_escalation_is_not_raised_again() {
        let db = queue_store();
        let now = Utc::now();
        session(&db, "orch", "orchestrator", None, None);
        queued(&db, "q1", "orch", "queued", chrono::Duration::minutes(1), now);
        let live = std::collections::HashSet::new();
        escalate_stranded(&db, &live, now).unwrap();
        mark_seen(&db, "orch").unwrap();
        queued(&db, "q2", "orch", "queued", chrono::Duration::seconds(50), now);
        assert!(!escalate_stranded(&db, &live, now).unwrap());
        assert_eq!(escalations(&db).len(), 1);
    }

    #[test]
    fn escalation_closes_when_the_queue_empties() {
        let db = queue_store();
        let now = Utc::now();
        session(&db, "orch", "orchestrator", None, None);
        queued(&db, "q1", "orch", "queued", chrono::Duration::minutes(1), now);
        let live = std::collections::HashSet::new();
        escalate_stranded(&db, &live, now).unwrap();
        db.execute("UPDATE queued_session_input SET state='delivered' WHERE id='q1'", []).unwrap();
        assert!(escalate_stranded(&db, &live, now).unwrap(), "closing is a change");
        assert_eq!(escalations(&db), vec![("orch".to_owned(), "New chat · Codex stopped before it read 1 update".to_owned(), true)]);
        // A later strand raises a new one.
        queued(&db, "q2", "orch", "queued", chrono::Duration::minutes(1), now);
        assert!(escalate_stranded(&db, &live, now).unwrap());
        assert_eq!(escalations(&db).iter().filter(|row| !row.2).count(), 1);
    }

    fn unread_store() -> Connection {
        let db = queue_store();
        session(&db, "chat", "orchestrator", None, Some("Ship it"));
        session(&db, "worker", "orchestrator", Some("chat"), None);
        session(&db, "nested", "orchestrator", Some("worker"), None);
        session(&db, "other", "direct", None, None);
        db
    }

    fn raise(db: &Connection, session_id: &str, kind: AttentionKind) -> i64 {
        insert_row(db, session_id, kind, "title", "body", None, None).unwrap()
    }

    fn kinds(map: &BTreeMap<String, AttentionKind>) -> Vec<(&str, AttentionKind)> {
        map.iter().map(|(id, kind)| (id.as_str(), *kind)).collect()
    }

    #[test]
    fn unread_is_the_newest_unseen_unresolved_row() {
        let db = unread_store();
        record(&db, "chat", "turn.completed", json!({"status": "failed"}), 2);
        record(&db, "chat", "turn.completed", json!({"status": "completed"}), 3);
        record(&db, "other", "turn.completed", json!({"status": "completed"}), 4);
        let summary = unread_summary(&db).unwrap();
        assert_eq!(kinds(&summary.by_chat), vec![("chat", AttentionKind::Finished), ("other", AttentionKind::Finished)]);
        assert_eq!(kinds(&summary.by_session), kinds(&summary.by_chat));
        assert_eq!((summary.total(), summary.needs_you()), (2, 0));
    }

    #[test]
    fn seen_resolved_and_superseded_rows_are_not_unread() {
        let db = unread_store();
        record(&db, "chat", "turn.completed", json!({"status": "completed"}), 2);
        mark_seen(&db, "chat").unwrap();
        // The newest row was answered: the older unseen one it superseded does not resurface.
        record(&db, "other", "turn.completed", json!({"status": "completed"}), 3);
        record(&db, "other", "permission.requested", json!({}), 4);
        record(&db, "other", "permission.resolved", json!({"requestEventId": 4}), 5);
        let summary = unread_summary(&db).unwrap();
        assert_eq!(summary, UnreadSummary::default());
        // A newer row after a seen one is unread again.
        record(&db, "chat", "turn.completed", json!({"status": "failed"}), 6);
        assert_eq!(kinds(&unread_summary(&db).unwrap().by_chat), vec![("chat", AttentionKind::Failed)]);
    }

    #[test]
    fn a_worker_request_rolls_up_to_its_top_level_chat() {
        let db = unread_store();
        record(&db, "nested", "approval.requested", json!({}), 2);
        let summary = unread_summary(&db).unwrap();
        assert_eq!(kinds(&summary.by_chat), vec![("chat", AttentionKind::NeedsYou)]);
        assert_eq!(kinds(&summary.by_session), vec![("nested", AttentionKind::NeedsYou)]);
        assert_eq!((summary.total(), summary.needs_you()), (1, 1));
        // Opening the chat does not answer its worker's request.
        mark_seen(&db, "chat").unwrap();
        assert_eq!(unread_summary(&db).unwrap().total(), 1);
        mark_seen(&db, "nested").unwrap();
        assert_eq!(unread_summary(&db).unwrap(), UnreadSummary::default());
    }

    #[test]
    fn the_strongest_kind_wins_the_rollup() {
        let db = unread_store();
        raise(&db, "chat", AttentionKind::Finished);
        raise(&db, "worker", AttentionKind::Failed);
        assert_eq!(unread_summary(&db).unwrap().by_chat["chat"], AttentionKind::Failed);
        raise(&db, "chat", AttentionKind::Escalation);
        assert_eq!(unread_summary(&db).unwrap().by_chat["chat"], AttentionKind::Escalation);
        raise(&db, "nested", AttentionKind::NeedsYou);
        let summary = unread_summary(&db).unwrap();
        assert_eq!(summary.by_chat["chat"], AttentionKind::NeedsYou);
        assert_eq!(summary.by_session.len(), 3);
        assert_eq!((summary.total(), summary.needs_you()), (1, 1));
        // Order does not matter: a weaker kind arriving last does not demote it.
        raise(&db, "other", AttentionKind::Escalation);
        raise(&db, "chat", AttentionKind::Finished);
        let summary = unread_summary(&db).unwrap();
        assert_eq!(summary.by_chat["chat"], AttentionKind::NeedsYou);
        assert_eq!((summary.total(), summary.needs_you()), (2, 2));
    }

    #[test]
    fn archived_sessions_are_not_unread() {
        let db = unread_store();
        raise(&db, "nested", AttentionKind::NeedsYou);
        raise(&db, "other", AttentionKind::Finished);
        db.execute("UPDATE sessions SET archived_at='2026-11-01T00:00:00+00:00' WHERE id IN ('worker','other')", []).unwrap();
        let summary = unread_summary(&db).unwrap();
        assert!(summary.by_chat.is_empty(), "nothing rolls up through an archived worker: {summary:?}");
        assert_eq!(kinds(&summary.by_session), vec![("nested", AttentionKind::NeedsYou)]);
        db.execute("UPDATE sessions SET archived_at=NULL WHERE id='worker'", []).unwrap();
        db.execute("UPDATE sessions SET archived_at='2026-11-01T00:00:00+00:00' WHERE id='nested'", []).unwrap();
        assert_eq!(unread_summary(&db).unwrap(), UnreadSummary::default());
    }

    #[test]
    fn mark_unread_brings_back_the_newest_seen_row() {
        let db = unread_store();
        record(&db, "chat", "turn.completed", json!({"status": "failed"}), 2);
        record(&db, "chat", "turn.completed", json!({"status": "completed"}), 3);
        mark_seen(&db, "chat").unwrap();
        assert_eq!(unread_summary(&db).unwrap(), UnreadSummary::default());
        let before = revision(&db).unwrap();
        assert_eq!(mark_unread(&db, "chat").unwrap(), 1);
        assert!(revision(&db).unwrap() > before, "clients hear about it through attention/changed");
        // The newest row comes back, not the older failure it superseded.
        assert_eq!(kinds(&unread_summary(&db).unwrap().by_chat), vec![("chat", AttentionKind::Finished)]);
        // Already unread: nothing to change, and the revision stays.
        let unread = revision(&db).unwrap();
        assert_eq!(mark_unread(&db, "chat").unwrap(), 0);
        assert_eq!(revision(&db).unwrap(), unread);
        // Marking it seen again clears it, like any unread row.
        mark_seen(&db, "chat").unwrap();
        assert_eq!(unread_summary(&db).unwrap(), UnreadSummary::default());
    }

    #[test]
    fn mark_unread_leaves_answered_requests_and_quiet_sessions_alone() {
        let db = unread_store();
        // A session with no row has nothing to mark.
        assert_eq!(mark_unread(&db, "other").unwrap(), 0);
        // An answered request waits on nobody, even after it was seen.
        record(&db, "chat", "permission.requested", json!({}), 2);
        record(&db, "chat", "permission.resolved", json!({"requestEventId": 2}), 3);
        mark_seen(&db, "chat").unwrap();
        assert_eq!(mark_unread(&db, "chat").unwrap(), 0);
        assert_eq!(unread_summary(&db).unwrap(), UnreadSummary::default());
        // Only the named session moves.
        raise(&db, "other", AttentionKind::Finished);
        mark_seen(&db, "other").unwrap();
        raise(&db, "worker", AttentionKind::Posted);
        mark_seen(&db, "worker").unwrap();
        assert_eq!(mark_unread(&db, "other").unwrap(), 1);
        let summary = unread_summary(&db).unwrap();
        assert_eq!(kinds(&summary.by_session), vec![("other", AttentionKind::Finished)]);
    }

    #[test]
    fn unread_summary_leaves_the_revision_alone() {
        let db = unread_store();
        raise(&db, "chat", AttentionKind::Finished);
        let before = (revision(&db).unwrap(), rows(&db));
        unread_summary(&db).unwrap();
        assert_eq!((revision(&db).unwrap(), rows(&db)), before);
    }

    #[test]
    fn escalation_stays_open_while_delivery_is_claiming() {
        let db = queue_store();
        let now = Utc::now();
        session(&db, "orch", "orchestrator", None, None);
        queued(&db, "q1", "orch", "queued", chrono::Duration::minutes(1), now);
        let live = std::collections::HashSet::new();
        escalate_stranded(&db, &live, now).unwrap();
        // Deliver now has claimed the row; the provider write is in flight.
        db.execute("UPDATE queued_session_input SET state='claiming' WHERE id='q1'", []).unwrap();
        assert!(!escalate_stranded(&db, &live, now).unwrap(), "an in-flight delivery is not an empty queue");
        assert_eq!(escalations(&db).iter().filter(|row| !row.2).count(), 1);
        // The write failed and release() put it back: the card is still there.
        db.execute("UPDATE queued_session_input SET state='queued' WHERE id='q1'", []).unwrap();
        assert!(!escalate_stranded(&db, &live, now).unwrap());
        assert_eq!(escalations(&db).len(), 1, "the same escalation, not a second one");
        db.execute("UPDATE queued_session_input SET state='delivered' WHERE id='q1'", []).unwrap();
        assert!(escalate_stranded(&db, &live, now).unwrap());
        assert!(escalations(&db)[0].2, "closed once delivered");
    }

    fn post_rows(db: &Connection) -> Vec<(String, String, Option<String>)> {
        db.prepare("SELECT severity, title, body FROM attention_events WHERE kind='posted' ORDER BY sequence")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    #[test]
    fn post_sanitizes_and_truncates() {
        let db = unread_store();
        let title = format!("Pick\u{7}  a\n\tdatabase {}", "x".repeat(200));
        let body = format!("Postgres or\u{1b}[31m SQLite?  {}", "é".repeat(400));
        assert!(matches!(post(&db, "chat", &title, Some(&body), Severity::Actionable, Utc::now()).unwrap(), PostOutcome::Shown(_)));
        let rows = post_rows(&db);
        let (severity, title, body) = &rows[0];
        assert_eq!(severity, "actionable");
        assert!(title.starts_with("Pick a database xxx"), "{title}");
        assert_eq!(title.chars().count(), POST_TITLE_MAX);
        let body = body.as_deref().unwrap();
        assert!(body.starts_with("Postgres or [31m SQLite? éé"), "{body}");
        assert!(!body.chars().any(char::is_control));
        assert_eq!(body.chars().count(), POST_BODY_MAX);
        post(&db, "chat", "Done?", Some(" \n "), Severity::Informational, Utc::now()).unwrap();
        assert_eq!(post_rows(&db)[1], ("informational".to_owned(), "Done?".to_owned(), None), "a blank body is none");
    }

    #[test]
    fn post_refuses_an_empty_title() {
        let db = unread_store();
        for title in ["", "   ", "\u{0}\u{7}\n"] {
            assert!(matches!(post(&db, "chat", title, None, Severity::Informational, Utc::now()), Err(BridgeError::Invalid(_))), "{title:?}");
        }
        assert!(post_rows(&db).is_empty());
    }

    #[test]
    fn the_fourth_post_in_five_minutes_is_rate_limited() {
        let db = unread_store();
        let now = Utc::now();
        for _ in 0..POST_LIMIT {
            assert!(matches!(post(&db, "chat", "Need a decision", None, Severity::Actionable, now).unwrap(), PostOutcome::Shown(_)));
        }
        let before = revision(&db).unwrap();
        assert_eq!(post(&db, "chat", "Need a decision", None, Severity::Actionable, now).unwrap(), PostOutcome::RateLimited);
        assert_eq!(revision(&db).unwrap(), before, "a refused post writes nothing");
        assert!(matches!(post(&db, "other", "Elsewhere", None, Severity::Actionable, now).unwrap(), PostOutcome::Shown(_)), "the limit is per chat");
        // Once the window has passed, the chat may post again.
        assert!(matches!(post(&db, "chat", "Later", None, Severity::Actionable, now + POST_WINDOW + chrono::Duration::seconds(1)).unwrap(), PostOutcome::Shown(_)));
    }

    #[test]
    fn posts_need_a_live_visible_chat() {
        let db = unread_store();
        session(&db, "brief", "briefing", None, None);
        db.execute("UPDATE sessions SET archived_at='2026-11-01T00:00:00+00:00' WHERE id='other'", []).unwrap();
        for session_id in ["missing", "brief", "other"] {
            assert!(matches!(post(&db, session_id, "Hi", None, Severity::Informational, Utc::now()), Err(BridgeError::Invalid(_))), "{session_id}");
        }
    }

    #[test]
    fn a_post_counts_as_unread_below_requests() {
        let db = unread_store();
        raise(&db, "chat", AttentionKind::Failed);
        post(&db, "worker", "Which branch?", None, Severity::Actionable, Utc::now()).unwrap();
        let summary = unread_summary(&db).unwrap();
        assert_eq!(summary.by_chat["chat"], AttentionKind::Posted, "a post outranks a failure");
        assert_eq!(summary.needs_you(), 0, "needsYou still counts requests and stranded results");
        raise(&db, "nested", AttentionKind::NeedsYou);
        assert_eq!(unread_summary(&db).unwrap().by_chat["chat"], AttentionKind::NeedsYou);
        let page = list(&db, None, None, false).unwrap();
        let posted = page.items.iter().find(|row| row.kind == AttentionKind::Posted).unwrap();
        assert_eq!((posted.severity, posted.title.as_str(), posted.body.as_deref()), (Severity::Actionable, "Which branch?", None));
    }

    #[test]
    fn escalation_copy_counts_updates() {
        let facts = SessionFacts { kind: Some("orchestrator".into()), parent_session_id: None, title: Some("Ship it".into()), label: "Orchestrator".into(), harness: "claude".into(), agents_working: 0 };
        assert_eq!(escalation_copy(&facts, 1), ("A result is waiting".into(), "Ship it · Claude stopped before it read 1 update".into()));
        assert_eq!(escalation_copy(&facts, 3).1, "Ship it · Claude stopped before it read 3 updates");
    }
}
