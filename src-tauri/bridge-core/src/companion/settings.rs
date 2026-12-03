//! What reaches the phones, and the relay's own cursor. Both live in
//! `configuration_entries` on this Mac; neither syncs.

use crate::BridgeError;
use bridge_protocol::messages::{CompanionNotifyKind, CompanionSettings};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{de::DeserializeOwned, Deserialize, Serialize};

const KIND: &str = "companion";
const SETTINGS: &str = "settings";
const STATE: &str = "relay";

fn read<T: DeserializeOwned + Default>(db: &Connection, id: &str) -> Result<T, BridgeError> {
    let payload: Option<String> = db
        .query_row("SELECT payload FROM configuration_entries WHERE kind=?1 AND id=?2", params![KIND, id], |row| row.get(0))
        .optional()?;
    // A record this build cannot read (written by a newer one) falls back to
    // the defaults rather than stopping the relay or the page.
    Ok(payload.and_then(|payload| serde_json::from_str(&payload).ok()).unwrap_or_default())
}

fn write<T: Serialize>(db: &Connection, id: &str, value: &T) -> Result<(), BridgeError> {
    let payload = serde_json::to_string(value).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    db.execute(
        "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES(?1,?2,?3,?4,?4)
         ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",
        params![KIND, id, payload, chrono::Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

pub(crate) fn load(db: &Connection) -> Result<CompanionSettings, BridgeError> {
    read(db, SETTINGS)
}

/// Kinds are kept once each, in the order the page lists them.
pub(crate) fn save(db: &Connection, settings: &CompanionSettings) -> Result<CompanionSettings, BridgeError> {
    let notify_kinds: Vec<CompanionNotifyKind> =
        CompanionNotifyKind::ALL.into_iter().filter(|kind| settings.notify_kinds.contains(kind)).collect();
    let saved = CompanionSettings { notify_kinds, ..settings.clone() };
    write(db, SETTINGS, &saved)?;
    Ok(saved)
}

/// The relay's place in the attention ledger and what it last learned about
/// the person's phones.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RelayState {
    /// The last attention sequence the relay looked at. `None` until the
    /// first pass, which starts it at the ledger's end, so pairing a phone
    /// never replays history.
    pub cursor: Option<i64>,
    /// How many phones Bridge Cloud last said the person has. `None`: never
    /// asked. Zero keeps the relay from sending anything.
    pub known: Option<u32>,
    /// When `known` was last read from the cloud, as unix seconds.
    pub known_at: Option<i64>,
}

pub(crate) fn load_state(db: &Connection) -> Result<RelayState, BridgeError> {
    read(db, STATE)
}

pub(crate) fn save_state(db: &Connection, state: &RelayState) -> Result<(), BridgeError> {
    write(db, STATE, state)
}
