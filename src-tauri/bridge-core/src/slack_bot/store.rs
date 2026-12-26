//! The connected workspace, its owner and the events already taken. The two
//! tokens are in the Keychain; no table has a column for them.

use super::event::Ask;
use crate::BridgeError;
use bridge_protocol::messages::{SlackPerson, SlackWorkspace};
use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

const KIND: &str = "slack_bot";
const CONNECTION: &str = "connection";
pub const KEYCHAIN_SERVICE: &str = "dev.bridge.deck.slack";
/// Slack repeats an event for about an hour; the ids are kept for longer.
const KEEP_EVENTS: Duration = Duration::days(2);
/// Without 0, 1, I and O, so it can be read from a screen and typed.
const CODE_ALPHABET: &[u8; 32] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Connected {
    /// Names the Keychain items, so two Bridge folders on one Mac never share tokens.
    pub id: String,
    pub workspace: SlackWorkspace,
    pub bot_user_id: String,
    pub owner: Option<SlackPerson>,
    pub link_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

pub(super) struct Tokens {
    pub app: Zeroizing<String>,
    pub bot: Zeroizing<String>,
}

pub(crate) fn install(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS slack_events (
            event_id TEXT PRIMARY KEY,
            ask TEXT NOT NULL,
            state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting','done')),
            reply_ts TEXT,
            received_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_slack_events_state ON slack_events(state, received_at);",
    )?;
    super::links::install(transaction)
}

pub(super) fn load(db: &Connection) -> Result<Option<Connected>, BridgeError> {
    let payload: Option<String> = db
        .query_row("SELECT payload FROM configuration_entries WHERE kind=?1 AND id=?2", params![KIND, CONNECTION], |row| row.get(0))
        .optional()?;
    Ok(payload.and_then(|payload| serde_json::from_str(&payload).ok()))
}

pub(super) fn save(db: &Connection, connected: &Connected) -> Result<(), BridgeError> {
    let payload = serde_json::to_string(connected).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    db.execute(
        "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES(?1,?2,?3,?4,?4)
         ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",
        params![KIND, CONNECTION, payload, Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

/// Connect to `connected` instead. Messages kept for another workspace go.
pub(super) fn replace(db: &Connection, connected: &Connected) -> Result<(), BridgeError> {
    let same = load(db)?.is_some_and(|before| before.workspace.id == connected.workspace.id);
    if !same {
        clear(db)?;
    }
    save(db, connected)
}

/// Forget the workspace, its owner and every message still waiting.
pub(super) fn clear(db: &Connection) -> Result<(), BridgeError> {
    db.execute("DELETE FROM configuration_entries WHERE kind=?1", params![KIND])?;
    db.execute("DELETE FROM slack_events", [])?;
    super::links::clear(db)
}

/// Make the sender of the code the owner. False when somebody already is, or
/// the connection changed since the message arrived.
pub(super) fn claim(db: &Connection, connection: &str, code: &str, person: &SlackPerson) -> Result<bool, BridgeError> {
    let Some(mut connected) = load(db)?.filter(|c| c.id == connection && c.owner.is_none() && c.link_code.as_deref() == Some(code)) else {
        return Ok(false);
    };
    connected.owner = Some(person.clone());
    connected.link_code = None;
    save(db, &connected)?;
    Ok(true)
}

/// Keep an event before it is acknowledged. False for one Slack repeats.
pub(super) fn take(db: &Connection, ask: &Ask, now: DateTime<Utc>) -> Result<bool, BridgeError> {
    let payload = serde_json::to_string(ask).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    let added = db.execute(
        "INSERT OR IGNORE INTO slack_events(event_id,ask,received_at) VALUES(?1,?2,?3)",
        params![ask.event_id, payload, now.to_rfc3339()],
    )?;
    Ok(added == 1)
}

/// Every message still waiting, oldest first.
pub(super) fn waiting(db: &Connection) -> Result<Vec<Ask>, BridgeError> {
    let rows: Vec<(String, String)> = db
        .prepare("SELECT event_id, ask FROM slack_events WHERE state='waiting' ORDER BY received_at, rowid")?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    let mut asks = Vec::with_capacity(rows.len());
    for (event_id, payload) in rows {
        match serde_json::from_str(&payload) {
            Ok(ask) => asks.push(ask),
            // Written by a build with another shape. It must not block the rest.
            Err(_) => finish(db, &event_id)?,
        }
    }
    Ok(asks)
}

/// The bot's own message for an event, kept so a restart replaces it instead
/// of posting a second one.
pub(super) fn reply(db: &Connection, event_id: &str) -> Result<Option<String>, BridgeError> {
    Ok(db.query_row("SELECT reply_ts FROM slack_events WHERE event_id=?1", [event_id], |row| row.get(0)).optional()?.flatten())
}

pub(super) fn set_reply(db: &Connection, event_id: &str, ts: &str) -> Result<(), BridgeError> {
    db.execute("UPDATE slack_events SET reply_ts=?2 WHERE event_id=?1", params![event_id, ts])?;
    Ok(())
}

/// The id stays, so a repeat is still known; what was written does not.
pub(super) fn finish(db: &Connection, event_id: &str) -> Result<(), BridgeError> {
    db.execute("UPDATE slack_events SET state='done', ask='' WHERE event_id=?1", params![event_id])?;
    Ok(())
}

pub(super) fn prune(db: &Connection, now: DateTime<Utc>) -> Result<(), BridgeError> {
    db.execute("DELETE FROM slack_events WHERE state='done' AND received_at<?1", params![(now - KEEP_EVENTS).to_rfc3339()])?;
    Ok(())
}

/// Eight characters, 40 bits: Slack's own limits make guessing it hopeless.
pub(super) fn new_link_code() -> String {
    let random = uuid::Uuid::new_v4().as_u128() ^ uuid::Uuid::new_v4().as_u128().rotate_left(64);
    random.to_be_bytes()[8..].iter().map(|byte| char::from(CODE_ALPHABET[usize::from(byte % 32)])).collect()
}

pub(super) fn keychain_supported() -> bool {
    cfg!(any(target_os = "macos", test))
}

fn items(connection: &str) -> (String, String) {
    (format!("{connection}.app"), format!("{connection}.bot"))
}

pub(super) fn save_tokens(connection: &str, app: &str, bot: &str) -> Result<(), BridgeError> {
    use crate::account_secrets::keychain;
    let (app_item, bot_item) = items(connection);
    keychain::save(KEYCHAIN_SERVICE, &app_item, app)?;
    keychain::save(KEYCHAIN_SERVICE, &bot_item, bot).inspect_err(|_| {
        keychain::delete(KEYCHAIN_SERVICE, &app_item).ok();
    })
}

pub(super) fn delete_tokens(connection: &str) -> Result<(), BridgeError> {
    use crate::account_secrets::keychain;
    let (app_item, bot_item) = items(connection);
    delete_team_key(connection)?;
    let app = keychain::delete(KEYCHAIN_SERVICE, &app_item);
    keychain::delete(KEYCHAIN_SERVICE, &bot_item).and(app)
}

/// Read in process, with Keychain prompts off: a rebuilt Bridge that the item
/// does not name gets nothing instead of a dialog.
#[cfg(all(target_os = "macos", not(test)))]
fn read_item(item: &str) -> Option<Zeroizing<String>> {
    static ONE_AT_A_TIME: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _turn = super::locked(&ONE_AT_A_TIME);
    // A copy of Bridge with another signature than the one that saved the item
    // makes macOS ask, and the read waits for the answer without an end.
    let _quiet = security_framework::os::macos::keychain::SecKeychain::disable_user_interaction().ok()?;
    crate::provider_usage::credentials::keychain_in_process(KEYCHAIN_SERVICE, item)
        .ok()
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .map(Zeroizing::new)
}

#[cfg(not(all(target_os = "macos", not(test))))]
fn read_item(item: &str) -> Option<Zeroizing<String>> {
    crate::account_secrets::keychain::read(KEYCHAIN_SERVICE, item).ok().flatten()
}

pub(super) fn read_tokens(connection: &str) -> Option<Tokens> {
    let (app_item, bot_item) = items(connection);
    Some(Tokens { app: read_item(&app_item)?, bot: read_item(&bot_item)? })
}

fn team_key_item(connection: &str) -> String {
    format!("{connection}.claude")
}

/// The Claude API key that teammates' questions run on. Never the person's
/// own subscription.
pub(super) fn save_team_key(connection: &str, key: &str) -> Result<(), BridgeError> {
    crate::account_secrets::keychain::save(KEYCHAIN_SERVICE, &team_key_item(connection), key)
}

pub(super) fn delete_team_key(connection: &str) -> Result<(), BridgeError> {
    crate::account_secrets::keychain::delete(KEYCHAIN_SERVICE, &team_key_item(connection))
}

pub(super) fn read_team_key(connection: &str) -> Option<Zeroizing<String>> {
    read_item(&team_key_item(connection))
}
