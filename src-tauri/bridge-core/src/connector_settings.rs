use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::BridgeError;

const SETTINGS_KIND: &str = "connectors";
const SETTINGS_ID: &str = "settings";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ConnectorSettings {
    pub include_read_mentions: bool,
}

pub fn read(db: &Connection) -> ConnectorSettings {
    let payload: Option<String> = db
        .query_row(
            "SELECT payload FROM configuration_entries WHERE kind=?1 AND id=?2",
            rusqlite::params![SETTINGS_KIND, SETTINGS_ID],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    payload
        .and_then(|payload| serde_json::from_str(&payload).ok())
        .unwrap_or_default()
}

pub fn write(db: &Connection, settings: ConnectorSettings) -> Result<ConnectorSettings, BridgeError> {
    let payload = serde_json::to_string(&settings)
        .map_err(|error| BridgeError::Invalid(format!("inbox settings are not storable: {error}")))?;
    let now = chrono::Utc::now().to_rfc3339();
    db.execute(
        "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?4)
         ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",
        rusqlite::params![SETTINGS_KIND, SETTINGS_ID, payload, now],
    )?;
    Ok(settings)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        crate::store::open(std::path::Path::new(":memory:")).unwrap()
    }

    #[test]
    fn settings_default_to_off_when_nothing_was_ever_written() {
        assert_eq!(read(&db()), ConnectorSettings { include_read_mentions: false });
    }

    #[test]
    fn settings_round_trip_and_a_rewrite_is_an_upsert() {
        let db = db();
        write(&db, ConnectorSettings { include_read_mentions: true }).unwrap();
        assert!(read(&db).include_read_mentions);

        write(&db, ConnectorSettings { include_read_mentions: false }).unwrap();
        assert!(!read(&db).include_read_mentions);

        let rows: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM configuration_entries WHERE kind=?1 AND id=?2",
                rusqlite::params![SETTINGS_KIND, SETTINGS_ID],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(rows, 1, "a rewrite replaces rather than accumulating");
    }

    #[test]
    fn a_payload_this_version_cannot_read_is_off_rather_than_an_error() {
        let db = db();
        let now = chrono::Utc::now().to_rfc3339();
        db.execute(
            "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at)
             VALUES(?1,?2,'{not json',?3,?3)",
            rusqlite::params![SETTINGS_KIND, SETTINGS_ID, now],
        )
        .unwrap();

        assert!(!read(&db).include_read_mentions);
    }

    #[test]
    fn an_unknown_field_does_not_discard_the_fields_this_version_knows() {
        let db = db();
        let now = chrono::Utc::now().to_rfc3339();
        db.execute(
            "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at)
             VALUES(?1,?2,'{\"includeReadMentions\":true,\"somethingNewer\":3}',?3,?3)",
            rusqlite::params![SETTINGS_KIND, SETTINGS_ID, now],
        )
        .unwrap();

        assert!(read(&db).include_read_mentions);
    }
}
