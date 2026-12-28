//! Whether the phone listener is on, and its port. One record in
//! `configuration_entries` on this Mac; it never syncs, because letting phones
//! in is a choice made per Mac.

use crate::cached_sql::CachedSql;
use crate::BridgeError;
use bridge_protocol::messages::PhoneLinkSettings;
use rusqlite::{params, Connection, OptionalExtension};

const KIND: &str = "phone_link";
const ID: &str = "settings";

/// The port the listener asks for first. Busy while no phone is paired, it
/// takes any free one and saves it; busy with phones paired, it waits.
pub const DEFAULT_PORT: u16 = 4319;

pub(crate) fn load(db: &Connection) -> Result<PhoneLinkSettings, BridgeError> {
    let payload: Option<String> = db
        .cached_row("SELECT payload FROM configuration_entries WHERE kind=?1 AND id=?2", params![KIND, ID], |row| row.get(0))
        .optional()?;
    // A record this build cannot read (written by a newer one) reads as off,
    // never as on with a port nobody chose.
    Ok(payload.and_then(|payload| serde_json::from_str(&payload).ok()).unwrap_or_else(defaults))
}

pub(crate) fn save(db: &Connection, settings: &PhoneLinkSettings) -> Result<PhoneLinkSettings, BridgeError> {
    if settings.port != 0 && settings.port < 1024 {
        return Err(BridgeError::Invalid(
            "Pick a port from 1024 to 65535, or 0 to let Bridge choose one.".into(),
        ));
    }
    let payload = serde_json::to_string(settings).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    db.execute(
        "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES(?1,?2,?3,?4,?4)
         ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",
        params![KIND, ID, payload, chrono::Utc::now().to_rfc3339()],
    )?;
    Ok(settings.clone())
}

pub(crate) fn defaults() -> PhoneLinkSettings {
    PhoneLinkSettings { enabled: false, port: DEFAULT_PORT }
}
