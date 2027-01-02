//! Keep talking to an imported chat (#1061).
//!
//! An imported chat is history and never changes. Continuing it makes a new
//! ordinary chat that branches from the imported head (the session fork, with
//! the history copied under new ids). When Claude Code still has the session
//! and Bridge signs in where it lives, the new chat carries that Claude Code
//! session id, so its first start resumes it natively and the next reply
//! continues the same session. Otherwise the new chat starts fresh, seeded
//! with the copied history through the checkpoint path, and says why.

use crate::import_job::{harness_of, import_native_session, Source};
use crate::model::RestorationMode;
use crate::provider_accounts::{self, HostHomes};
use crate::runtime::BridgeCore;
use crate::BridgeError;
use rusqlite::{params, Connection, OptionalExtension};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const NATIVE: &str = "native";
pub const HISTORY: &str = "history";
/// The agent forks its own session on the new chat's first start.
pub const FORK: &str = "fork";

/// How an imported chat would continue, decided before the first send.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    /// `native`, `fork` or `history`.
    pub mode: &'static str,
    /// Why it cannot continue natively, for the person.
    pub reason: Option<String>,
    /// The native session the new chat resumes or forks, and the account it
    /// signs in with (`None`: the user's own login).
    pub native: Option<(String, Option<String>)>,
}

impl Plan {
    fn history(reason: &str) -> Self {
        Self { mode: HISTORY, reason: Some(reason.into()), native: None }
    }
}

/// One place Bridge can sign in to Claude Code: an account (`None` is the
/// user's own login) and its config folder.
pub type ClaudeHome = (Option<String>, PathBuf);

/// Claude Code files a session under its project folder, named after the
/// working directory with every character that is not a letter or a digit
/// written as `-`.
fn project_folder(cwd: &str) -> String {
    cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

/// Where Claude Code keeps `session` for `cwd` under a config folder.
fn transcript_path(home: &Path, cwd: &str, session: &str) -> PathBuf {
    home.join("projects").join(project_folder(cwd)).join(format!("{session}.jsonl"))
}

/// Where Bridge signs in to each tool it can resume natively.
#[derive(Debug, Clone, Default)]
pub struct SignInHomes {
    pub claude: Vec<ClaudeHome>,
    pub codex: Vec<ClaudeHome>,
    /// OpenCode's data folders (`<data home>/opencode`): the user's own,
    /// then each OpenCode account's.
    pub opencode: Vec<ClaudeHome>,
}

impl SignInHomes {
    pub fn claude_only(homes: &[ClaudeHome]) -> Self {
        Self { claude: homes.to_vec(), ..Self::default() }
    }
}

/// A tool whose sessions Bridge resumes natively: what to call it, and
/// whether a home still holds a session for a folder.
struct Resumable {
    label: &'static str,
    still_has: fn(home: &Path, cwd: &str, session: &str) -> bool,
    /// Whether the place the chat was imported from still holds it.
    at_source: fn(source_ref: &str, session: &str) -> bool,
}

fn source_file_exists(source_ref: &str, _session: &str) -> bool {
    Path::new(source_ref).is_file()
}

const CLAUDE: Resumable = Resumable {
    label: "Claude Code",
    still_has: |home, cwd, session| transcript_path(home, cwd, session).is_file(),
    at_source: source_file_exists,
};

const CODEX: Resumable = Resumable {
    label: "Codex",
    // A Codex thread's rollout is filed by date, not by folder.
    still_has: |home, _cwd, session| crate::codex_import::find_rollout(home, session).is_some(),
    at_source: source_file_exists,
};

const OPENCODE: Resumable = Resumable {
    label: "OpenCode",
    // A session is a row in the store under the data folder.
    still_has: |home, _cwd, session| crate::opencode_import::still_has(home, session),
    at_source: |source_ref, session| {
        crate::opencode_import::parse_source_ref(source_ref)
            .is_some_and(|(store, _)| crate::opencode_import::store_has(&store, session))
    },
};

/// One harness's accounts from Settings.
fn accounts_of(db: &Connection, harness: &str) -> Result<Vec<provider_accounts::ProviderAccount>, BridgeError> {
    let advanced = crate::agent_config::state(db)?
        .harnesses
        .into_iter()
        .find(|item| item.id == harness)
        .map(|item| item.advanced);
    match advanced {
        Some(advanced) => provider_accounts::accounts(harness, &advanced),
        None => Ok(Vec::new()),
    }
}

/// Where Bridge signs in to each tool: your own folder first, then each
/// account in Settings. The import reads these folders, and a continuation
/// resumes in whichever still holds the session.
pub fn sign_in_homes(db: &Connection) -> Result<SignInHomes, BridgeError> {
    sign_in_homes_with(db, &HostHomes::from_env())
}

/// Your own folder for each tool, without accounts.
pub fn own_homes(host: &HostHomes) -> SignInHomes {
    let own_data = host.xdg_data_home.clone().unwrap_or_else(|| host.home.join(".local/share"));
    SignInHomes {
        claude: vec![(None, provider_accounts::claude_home(None, host))],
        codex: vec![(None, provider_accounts::codex_home_layout(None, host).shared_home_path)],
        opencode: vec![(None, crate::opencode_import::data_folder(&own_data))],
    }
}

pub fn sign_in_homes_with(db: &Connection, host: &HostHomes) -> Result<SignInHomes, BridgeError> {
    let mut homes = own_homes(host);
    // Claude: the account's config folder.
    for account in accounts_of(db, "claude")? {
        let home = provider_accounts::claude_home(Some(&account), host);
        homes.claude.push((Some(account.id), home));
    }
    // Codex: the account's shared home holds its threads. An account with
    // only a login overlay shares your own home, threads included.
    for account in accounts_of(db, "codex")? {
        let home = provider_accounts::codex_home_layout(Some(&account), host).shared_home_path;
        homes.codex.push((Some(account.id), home));
    }
    // OpenCode: the account's data home keeps its own store in `opencode/`.
    for account in accounts_of(db, "opencode")? {
        if account.home_path.is_empty() {
            continue;
        }
        let data_home = provider_accounts::expand_home_path(&account.home_path, &host.home);
        homes.opencode.push((Some(account.id), crate::opencode_import::data_folder(&data_home)));
    }
    Ok(homes)
}

/// The folders of one tool's homes, for reading.
pub fn folders(homes: &[ClaudeHome]) -> Vec<PathBuf> {
    homes.iter().map(|(_, folder)| folder.clone()).collect()
}

pub fn plan(core: &BridgeCore, imported_id: &str) -> Result<Plan, BridgeError> {
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let homes = sign_in_homes(&db)?;
    plan_in(&db, imported_id, &homes)
}

/// Decide how `imported_id` continues, against the given sign-in homes.
pub fn plan_in(db: &Connection, imported_id: &str, homes: &SignInHomes) -> Result<Plan, BridgeError> {
    plan_as(db, imported_id, homes, NATIVE)
}

/// [`plan_in`], with `mode` ([`NATIVE`] or [`FORK`]) for a session the agent
/// still has. Forks never write to their source, so any number may share one.
fn plan_as(db: &Connection, imported_id: &str, homes: &SignInHomes, mode: &'static str) -> Result<Plan, BridgeError> {
    let (kind, harness, cwd, parent): (String, String, Option<String>, Option<String>) = db
        .query_row(
            "SELECT kind, harness, cwd, parent_session_id FROM sessions WHERE id=?1",
            params![imported_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?
        .ok_or_else(|| BridgeError::Invalid("That chat does not exist".into()))?;
    if kind != "imported" {
        return Err(BridgeError::Invalid("Only an imported chat continues this way".into()));
    }
    let (tool, homes) = match harness.as_str() {
        "claude" => (CLAUDE, &homes.claude),
        "codex" => (CODEX, &homes.codex),
        "opencode" => (OPENCODE, &homes.opencode),
        _ => return Ok(Plan::history("Bridge continues only Claude Code, Codex and OpenCode sessions natively so far.")),
    };
    let label = tool.label;
    if parent.is_some() {
        return Ok(Plan::history("A subagent's run cannot be resumed on its own."));
    }
    let native: Option<String> = db
        .query_row(
            "SELECT native_key FROM import_native_sessions WHERE session_id=?1 AND native_key LIKE ?2 LIMIT 1",
            params![imported_id, format!("{harness}:%")],
            |row| row.get(0),
        )
        .optional()?;
    let prefix = format!("{harness}:");
    let Some(session) = native.and_then(|key| key.strip_prefix(&prefix).map(str::to_owned)) else {
        return Ok(Plan::history(&format!("Bridge did not record which {label} session this was.")));
    };
    let held: Option<String> = db
        .query_row(
            "SELECT id FROM sessions s WHERE provider_session_id=?1 AND id<>?2
             AND NOT EXISTS(SELECT 1 FROM session_heads h WHERE h.session_id=s.id AND h.restoration_mode='native_fork') LIMIT 1",
            params![session, imported_id],
            |row| row.get(0),
        )
        .optional()?;
    if held.is_some() && mode == NATIVE {
        return Ok(Plan::history(&format!("Another Bridge chat already continues this {label} session.")));
    }
    let Some(cwd) = cwd.filter(|cwd| Path::new(cwd).is_dir()) else {
        return Ok(Plan::history("This chat's folder no longer exists."));
    };
    if let Some((account, _)) = homes
        .iter()
        .find(|(_, home)| (tool.still_has)(home, &cwd, &session))
    {
        return Ok(Plan { mode, reason: None, native: Some((session, account.clone())) });
    }
    // Still on disk where it was imported from, but in a folder Bridge does
    // not sign in with: resuming there would start under another login.
    let source: Option<String> = db
        .query_row(
            "SELECT canonical_source_ref FROM imported_record_provenance WHERE bridge_id=?1 AND destination_kind='session'",
            params![imported_id],
            |row| row.get(0),
        )
        .optional()?;
    if source.is_some_and(|source| (tool.at_source)(&source, &session)) {
        return Ok(Plan::history(&format!("{label} keeps this session in a folder Bridge does not sign in with.")));
    }
    Ok(Plan::history(&format!("{label} no longer has this session.")))
}

/// Continue `imported_id` in a new chat; returns its id and how it continues.
pub fn continue_chat(core: &Arc<BridgeCore>, imported_id: &str) -> Result<(String, Plan), BridgeError> {
    let plan = plan(core, imported_id)?;
    let id = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        continue_in(&db, imported_id, &plan)?
    };
    core.events.publish(crate::events::CoreEvent::StateChanged);
    Ok((id, plan))
}

pub(crate) fn continue_in(db: &Connection, imported_id: &str, plan: &Plan) -> Result<String, BridgeError> {
    let (head, title): (Option<String>, Option<String>) = db
        .query_row(
            "SELECT (SELECT active_entry_id FROM session_heads WHERE session_id=s.id), s.title FROM sessions s WHERE s.id=?1",
            params![imported_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| BridgeError::Invalid("That chat does not exist".into()))?;
    let head = head.ok_or_else(|| BridgeError::Invalid("This imported chat has no history to continue".into()))?;
    let id = crate::sessions::fork_session_records(db, imported_id, &head, title.as_deref(), None, None, "shared", None)?;
    if let Some((session, account)) = &plan.native {
        let transaction = db.unchecked_transaction()?;
        let restoration = if plan.mode == FORK { RestorationMode::NativeFork } else { RestorationMode::Native };
        // The head first: it tells the record of Bridge's own sessions that
        // a pending fork only names the session it copies.
        transaction.execute(
            "UPDATE session_heads SET native_provider_session_id=?2, restoration_mode=?3, resume_eligibility='native' WHERE session_id=?1",
            params![id, session, restoration.as_str()],
        )?;
        transaction.execute(
            "UPDATE sessions SET provider_session_id=?2, account=?3, continuation_fidelity='native' WHERE id=?1",
            params![id, session, account],
        )?;
        transaction.commit()?;
    }
    Ok(id)
}

/// Longest native session id Bridge looks up. Claude Code and Codex use
/// UUIDs, OpenCode `ses_` and about 26 characters.
const MAX_NATIVE_ID: usize = 128;

/// Whether `id` can be a native session id. It arrives from a command line
/// and is compared with file names, so nothing path-like passes.
pub fn is_native_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_NATIVE_ID
        && !id.starts_with('-')
        && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// Continue the chat `session` of an agent, named by its native id, in a
/// Bridge chat that copies it. The original is only read. Returns the chat
/// that already copies it when nothing was said there since.
pub fn continue_native(core: &Arc<BridgeCore>, harness: &str, session: &str) -> Result<(String, Plan), BridgeError> {
    let homes = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        sign_in_homes(&db)?
    };
    continue_native_in(core, harness, session, &homes, &|source| source.machine_roots(core))
}

fn continue_native_in(
    core: &Arc<BridgeCore>,
    harness: &str,
    session: &str,
    homes: &SignInHomes,
    agent_roots: &dyn Fn(Source) -> Vec<PathBuf>,
) -> Result<(String, Plan), BridgeError> {
    let source = [Source::Claude, Source::Codex, Source::OpenCode]
        .into_iter()
        .find(|source| harness_of(*source) == Some(harness))
        .ok_or_else(|| BridgeError::Invalid(format!("Bridge cannot continue a chat from '{harness}' yet")))?;
    if !is_native_session_id(session) {
        return Err(BridgeError::Invalid("That is not a chat id Bridge knows how to look up".into()));
    }
    let key = format!("{harness}:{session}");
    let own = bridge_chat_running(&core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner), &key)?;
    if let Some(own) = own {
        crate::api::unarchive_chat(core, &own)?;
        return Ok((own, Plan { mode: NATIVE, reason: None, native: None }));
    }
    let known = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if !crate::agent_config::is_harness_enabled(&db, harness) {
            return Err(BridgeError::Invalid(format!(
                "{} is turned off in Bridge. Turn it on in Settings, Coding agents, then try again.",
                source.label()
            )));
        }
        imported_from(&db, &key)?
    };
    import_native_session(core, source, session, agent_roots)?;
    let (id, plan) = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let imported = imported_from(&db, &key)?
            .ok_or_else(|| BridgeError::Invalid("There is nothing to continue in this chat yet. Send it a message first, then try again.".into()))?;
        let plan = plan_as(&db, &imported, homes, FORK)?;
        let id = match copy_of(&db, &imported)?.map_or_else(|| copy_before_command(&db, &imported), |copy| Ok(Some(copy)))? {
            Some(existing) => existing,
            None => continue_in(&db, &imported, &plan)?,
        };
        if known.as_ref() != Some(&imported) {
            shelve(&db, &imported)?;
        }
        crate::chat_defaults::adopt_default_access(&db, &core.adapter_registry, &id)?;
        (id, plan)
    };
    core.events.publish(crate::events::CoreEvent::StateChanged);
    Ok((id, plan))
}

/// The newest import of a native session.
fn imported_from(db: &Connection, native_key: &str) -> Result<Option<String>, BridgeError> {
    Ok(db
        .query_row("SELECT session_id FROM import_native_sessions WHERE native_key=?1", params![native_key], |row| row.get(0))
        .optional()?)
}

/// Archive an import made only to be copied, with its subagents: the copy
/// holds the same history, and two rows with one name invite a reply in the
/// wrong one. An import the person made themselves is not shelved.
fn shelve(db: &Connection, imported_id: &str) -> Result<(), BridgeError> {
    db.execute(
        "WITH RECURSIVE family(id) AS (
            SELECT ?1 UNION SELECT s.id FROM sessions s JOIN family ON s.parent_session_id=family.id)
         UPDATE sessions SET archived_at=?2 WHERE kind='imported' AND archived_at IS NULL AND id IN (SELECT id FROM family)",
        params![imported_id, chrono::Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

/// The Bridge chat that ran this native session itself, archived or not: the
/// session is that chat, so there is nothing to copy.
fn bridge_chat_running(db: &Connection, native_key: &str) -> Result<Option<String>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT s.id FROM bridge_native_sessions b JOIN sessions s ON s.id=b.session_id WHERE b.native_key=?1",
            params![native_key],
            |row| row.get(0),
        )
        .optional()?)
}

/// The newest open chat that continues all of `imported_id` with the same
/// agent. A fork from an earlier message, or to another agent, is not a copy.
fn copy_of(db: &Connection, imported_id: &str) -> Result<Option<String>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT s.id FROM sessions s
             JOIN sessions imported ON imported.id=s.fork_parent_session_id
             JOIN session_heads head ON head.session_id=imported.id
             WHERE imported.id=?1 AND s.kind='direct' AND s.archived_at IS NULL
                AND s.harness=imported.harness AND s.fork_parent_entry_id=head.active_entry_id
             ORDER BY s.rowid DESC LIMIT 1",
            params![imported_id],
            |row| row.get(0),
        )
        .optional()?)
}

/// `$bridge`, or the link Codex writes when the skill is picked from its menu.
pub fn is_codex_command(prompt: &str) -> bool {
    let prompt = prompt.trim();
    prompt == "$bridge"
        || prompt
            .strip_prefix("[$bridge](")
            .and_then(|rest| rest.strip_suffix(')'))
            .is_some_and(|path| !path.contains([')', '\n']))
}

/// The newest open copy of an earlier import of this Codex chat, when all the
/// chat did since was run the command. Until its hook is trusted, `$bridge` is
/// a message like any other, so asking for the copy again makes the chat grow.
fn copy_before_command(db: &Connection, imported_id: &str) -> Result<Option<String>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT s.id, earlier.id FROM sessions s
         JOIN sessions earlier ON earlier.id=s.fork_parent_session_id AND earlier.kind='imported' AND earlier.harness='codex'
         JOIN session_heads head ON head.session_id=earlier.id
         JOIN imported_record_provenance was ON was.bridge_id=earlier.id AND was.destination_kind='session'
         JOIN imported_record_provenance now ON now.canonical_source_ref=was.canonical_source_ref AND now.destination_kind='session'
         WHERE now.bridge_id=?1 AND earlier.id<>?1 AND s.kind='direct' AND s.archived_at IS NULL
            AND s.harness='codex' AND s.fork_parent_entry_id=head.active_entry_id
         ORDER BY s.rowid DESC",
    )?;
    let copies = statement
        .query_map(params![imported_id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<Vec<(String, String)>, _>>()?;
    if copies.is_empty() {
        return Ok(None);
    }
    let now = said_in(db, imported_id)?;
    for (copy, earlier) in copies {
        if only_ran_command_since(&said_in(db, &earlier)?, &now) {
            return Ok(Some(copy));
        }
    }
    Ok(None)
}

/// One entry of an imported chat: the agent's id for it, and the words when
/// the person wrote it.
type Said = (Option<String>, Option<String>);

fn said_in(db: &Connection, imported_id: &str) -> Result<Vec<Said>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT provider_event_id, CASE WHEN kind='user.message' THEN COALESCE(json_extract(payload,'$.text'),'') END
         FROM session_entries WHERE session_id=?1 ORDER BY sequence",
    )?;
    let said = statement.query_map(params![imported_id], |row| Ok((row.get(0)?, row.get(1)?)))?.collect::<Result<_, _>>()?;
    Ok(said)
}

/// Whether `now` is `before` and then only turns that began with the command.
fn only_ran_command_since(before: &[Said], now: &[Said]) -> bool {
    let same_start = now.len() >= before.len() && before.iter().zip(now).all(|(before, now)| before == now);
    let in_command = |at: usize| now[..=at].iter().rev().find_map(|(_, words)| words.as_deref()).is_some_and(is_codex_command);
    same_start && (before.len()..now.len()).all(in_command)
}

/// What the next launch of a Claude Code copy has to do.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ClaudeCopy {
    /// Copy this session: the original, still on disk.
    Fork(String),
    /// Start from Bridge's history: the original is gone.
    History,
}

/// Claude Code is given the id of a copy before it has made it, and makes it
/// with the first turn. A copy whose process ended before that has an id with
/// nothing behind it, so it must be copied again and not resumed. `None` for
/// every chat that is not such a copy.
pub(crate) fn unmade_claude_copy(db: &Connection, session_id: &str) -> Result<Option<ClaudeCopy>, BridgeError> {
    let copy: Option<(String, String, String)> = db
        .query_row(
            "SELECT s.provider_session_id, h.restoration_mode, p.canonical_source_ref
             FROM sessions s
             JOIN session_heads h ON h.session_id=s.id
             JOIN sessions imported ON imported.id=s.fork_parent_session_id AND imported.kind='imported' AND imported.harness='claude'
             JOIN session_heads head ON head.session_id=imported.id AND head.active_entry_id=s.fork_parent_entry_id
             JOIN imported_record_provenance p ON p.bridge_id=imported.id AND p.destination_kind='session'
             WHERE s.id=?1 AND s.harness='claude' AND s.provider_session_id IS NOT NULL
                AND h.restoration_mode IN ('native_fork','native','hot') LIMIT 1",
            params![session_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((named, mode, source_ref)) = copy else { return Ok(None) };
    let source_file = Path::new(&source_ref);
    let Some(source) = source_file.file_stem().and_then(|stem| stem.to_str()).filter(|id| is_native_session_id(id)) else {
        return Ok(None);
    };
    if mode != RestorationMode::NativeFork.as_str() {
        let made: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM session_entries WHERE session_id=?1 AND kind='session.started'
                AND json_extract(payload,'$.data.subtype')='init' AND json_extract(payload,'$.data.session_id')=?2)",
            params![session_id, named],
            |row| row.get(0),
        )?;
        if named == source || made {
            return Ok(None);
        }
    }
    Ok(Some(if source_file.is_file() { ClaudeCopy::Fork(source.to_owned()) } else { ClaudeCopy::History }))
}

#[cfg(test)]
#[path = "import_continue/tests.rs"]
mod tests;
