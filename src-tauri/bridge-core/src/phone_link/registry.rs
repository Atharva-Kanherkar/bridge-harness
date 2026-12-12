//! Paired phones. A row is made by a pairing offer and holds only the
//! ticket's hash; the phone's first sign-in redeems it and stores the phone's
//! public device key. Every later sign-in proves that key. No secret of any
//! kind is stored here.

use crate::BridgeError;
use bridge_phone_link::{
    ticket_matches, verify_device_proof, verify_registration, AuthRequest, Bytes32, RejectCode,
};
use rusqlite::{params, Connection, OptionalExtension, Transaction};

/// Revoked rows are kept this long, so the list of what happened stays
/// explainable for a while, then deleted.
pub(crate) const KEEP_REVOKED_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// A phone's name as the Mac lists it.
pub(crate) const MAX_NAME_CHARS: usize = 64;

pub(crate) fn install(tx: &Transaction<'_>) -> Result<(), BridgeError> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS phone_devices(
            device_id TEXT PRIMARY KEY,
            name TEXT,
            device_key BLOB CHECK(device_key IS NULL OR length(device_key)=32),
            ticket_hash BLOB NOT NULL CHECK(length(ticket_hash)=32),
            ticket_expires_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            paired_at INTEGER,
            last_seen_at INTEGER,
            revoked_at INTEGER,
            CHECK((paired_at IS NULL) = (device_key IS NULL))
        );",
    )?;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Device {
    pub device_id: String,
    pub name: String,
    pub paired_at: i64,
    pub last_seen_at: Option<i64>,
}

/// Why a sign-in failed: a refusal the phone is told, or a fault on this Mac
/// it is not.
#[derive(Debug)]
pub enum SignInError {
    Rejected(RejectCode),
    Failed(BridgeError),
}

impl From<rusqlite::Error> for SignInError {
    fn from(error: rusqlite::Error) -> Self {
        SignInError::Failed(error.into())
    }
}

/// A new offer's row. The previous offer's row, if nobody redeemed it, goes:
/// one live offer at a time, so a QR code left on screen stops working the
/// moment a new one is made.
pub(crate) fn insert_offer(db: &Connection, device_id: &str, ticket_hash: &Bytes32, expires_at: i64, now: i64) -> Result<(), BridgeError> {
    db.execute("DELETE FROM phone_devices WHERE paired_at IS NULL", [])?;
    db.execute(
        "INSERT INTO phone_devices(device_id,ticket_hash,ticket_expires_at,created_at) VALUES(?1,?2,?3,?4)",
        params![device_id, &ticket_hash[..], expires_at, now],
    )?;
    Ok(())
}

struct Row {
    device_key: Option<Vec<u8>>,
    ticket_hash: Vec<u8>,
    ticket_expires_at: i64,
    revoked: bool,
}

fn row(db: &Connection, device_id: &str) -> Result<Option<Row>, rusqlite::Error> {
    db.query_row(
        "SELECT device_key,ticket_hash,ticket_expires_at,revoked_at IS NOT NULL FROM phone_devices WHERE device_id=?1",
        params![device_id],
        |row| Ok(Row { device_key: row.get(0)?, ticket_hash: row.get(1)?, ticket_expires_at: row.get(2)?, revoked: row.get(3)? }),
    )
    .optional()
}

/// Check a sign-in against the registry and, for a first sign-in, record the
/// phone. The ticket is matched before anything else about it is said, so
/// only its holder learns it expired or was used. `Ok` is the device id.
pub(crate) fn sign_in(db: &Connection, request: &AuthRequest, transcript_hash: &Bytes32, now: i64) -> Result<String, SignInError> {
    let reject = |code| Err(SignInError::Rejected(code));
    let Some(row) = row(db, request.device_id())? else { return reject(RejectCode::UnknownDevice) };
    if row.revoked {
        return reject(RejectCode::Revoked);
    }
    match request {
        AuthRequest::Ticket { device_id, ticket, device_key, device_name, proof, .. } => {
            let Ok(stored) = <Bytes32>::try_from(row.ticket_hash.as_slice()) else { return reject(RejectCode::BadProof) };
            if !ticket_matches(&stored, ticket) {
                return reject(RejectCode::BadProof);
            }
            if row.device_key.is_some() {
                return reject(RejectCode::TicketUsed);
            }
            if now > row.ticket_expires_at {
                return reject(RejectCode::TicketExpired);
            }
            if verify_registration(transcript_hash, device_key, proof).is_err() {
                return reject(RejectCode::BadProof);
            }
            // The `paired_at IS NULL` guard makes the redeem single-use even
            // if two sign-ins raced past the read above.
            let changed = db.execute(
                "UPDATE phone_devices SET device_key=?2,name=?3,paired_at=?4,last_seen_at=?4
                 WHERE device_id=?1 AND paired_at IS NULL AND revoked_at IS NULL",
                params![device_id, &device_key[..], clean_name(device_name), now],
            )?;
            if changed != 1 {
                return reject(RejectCode::TicketUsed);
            }
            Ok(device_id.clone())
        }
        AuthRequest::DeviceKey { device_id, proof, .. } => {
            let Some(key) = row.device_key.as_deref().and_then(|key| <Bytes32>::try_from(key).ok()) else {
                // An offer nobody redeemed has no key to prove.
                return reject(RejectCode::UnknownDevice);
            };
            if verify_device_proof(transcript_hash, &key, proof).is_err() {
                return reject(RejectCode::BadProof);
            }
            db.execute("UPDATE phone_devices SET last_seen_at=?2 WHERE device_id=?1", params![device_id, now])?;
            Ok(device_id.clone())
        }
    }
}

/// Paired and not revoked.
pub(crate) fn is_active(db: &Connection, device_id: &str) -> Result<bool, BridgeError> {
    Ok(db
        .query_row(
            "SELECT 1 FROM phone_devices WHERE device_id=?1 AND paired_at IS NOT NULL AND revoked_at IS NULL",
            params![device_id],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

/// Paired, unrevoked phones, newest first.
pub(crate) fn list(db: &Connection) -> Result<Vec<Device>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT device_id,COALESCE(name,''),paired_at,last_seen_at FROM phone_devices
         WHERE paired_at IS NOT NULL AND revoked_at IS NULL ORDER BY paired_at DESC, device_id",
    )?;
    let devices = statement
        .query_map([], |row| Ok(Device { device_id: row.get(0)?, name: row.get(1)?, paired_at: row.get(2)?, last_seen_at: row.get(3)? }))?
        .collect::<Result<_, _>>()?;
    Ok(devices)
}

/// The offer for `device_id`, if nobody redeemed it yet. Anything else (a
/// paired phone, an offer already gone) is left alone.
pub(crate) fn cancel_offer(db: &Connection, device_id: &str) -> Result<(), BridgeError> {
    db.execute("DELETE FROM phone_devices WHERE device_id=?1 AND paired_at IS NULL", params![device_id])?;
    Ok(())
}

/// Every offer nobody redeemed, for a link turned off: a code on screen, or a
/// photo of one, must not work the moment the link comes back on.
pub(crate) fn cancel_offers(db: &Connection) -> Result<(), BridgeError> {
    db.execute("DELETE FROM phone_devices WHERE paired_at IS NULL", [])?;
    Ok(())
}

pub(crate) fn rename(db: &Connection, device_id: &str, name: &str) -> Result<(), BridgeError> {
    let name = clean_name(name);
    if name.is_empty() {
        return Err(BridgeError::Invalid("Give the phone a name.".into()));
    }
    let changed = db.execute(
        "UPDATE phone_devices SET name=?2 WHERE device_id=?1 AND paired_at IS NOT NULL AND revoked_at IS NULL",
        params![device_id, name],
    )?;
    if changed == 0 {
        return Err(not_paired());
    }
    Ok(())
}

pub(crate) fn revoke(db: &Connection, device_id: &str, now: i64) -> Result<(), BridgeError> {
    let changed = db.execute(
        "UPDATE phone_devices SET revoked_at=?2 WHERE device_id=?1 AND paired_at IS NOT NULL AND revoked_at IS NULL",
        params![device_id, now],
    )?;
    if changed == 0 {
        return Err(not_paired());
    }
    Ok(())
}

/// Every phone and offer, for a new host key: none of them could sign in
/// against it anyway.
pub(crate) fn clear(db: &Connection) -> Result<(), BridgeError> {
    db.execute("DELETE FROM phone_devices", [])?;
    Ok(())
}

/// Revoked rows past their keep, and offers that expired unredeemed.
pub(crate) fn purge(db: &Connection, now: i64) -> Result<(), BridgeError> {
    db.execute(
        "DELETE FROM phone_devices WHERE (revoked_at IS NOT NULL AND revoked_at < ?1)
            OR (paired_at IS NULL AND ticket_expires_at < ?2)",
        params![now.saturating_sub(KEEP_REVOKED_MS), now],
    )?;
    Ok(())
}

/// Trimmed, control characters dropped, capped.
pub(crate) fn clean_name(name: &str) -> String {
    name.chars().filter(|ch| !ch.is_control()).collect::<String>().trim().chars().take(MAX_NAME_CHARS).collect::<String>().trim_end().to_owned()
}

fn not_paired() -> BridgeError {
    BridgeError::Invalid("That phone is no longer paired with this Mac.".into())
}
