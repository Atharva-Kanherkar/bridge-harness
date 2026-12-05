//! The local evidence vault: scrubbed verifier artifacts, encrypted at rest
//! outside the repository.
//!
//! Each object is `<root>/<owner>/<sha256>.bin`, where `<owner>` is a hash
//! of the owner id and `<sha256>` the digest of the scrubbed plaintext. The
//! file is `BEV1`, a random 96-bit nonce, then AES-256-GCM ciphertext and
//! tag, with the digest as associated data, so a file moved to another
//! digest's name fails to open. The key is 32 random bytes in a 0600 file
//! next to the database, as the attestation key. Same bytes, same object.
//!
//! The rows (`factory_evidence`) say which task and commit an object belongs
//! to and when it expires; nothing is ever written to a git branch.

use std::io::Write;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Duration, Utc};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use ring::rand::{SecureRandom, SystemRandom};
use rusqlite::Connection;

use bridge_protocol::messages::{FactoryEvidence, FactoryEvidenceKind, FactoryRun};

use super::canonical::sha256_hex;
use super::evidence_scrub::{ScrubError, Scrubber, Shape};
use super::key_file;
use super::store::{self, FactoryError, OwnerScope};

/// The vault key's file, next to the database.
pub const KEY_FILE: &str = "factory-evidence.key";
/// The vault's directory, next to the database.
pub const VAULT_DIR: &str = "factory-evidence";
/// The largest artifact stored, before and after scrubbing.
pub const MAX_ARTIFACT_BYTES: usize = 25 * 1024 * 1024;
const MAGIC: &[u8; 4] = b"BEV1";
const MAX_NAME_CHARS: usize = 200;

/// How a kind's bytes are scrubbed and the content types it may carry.
pub fn kind_rules(kind: FactoryEvidenceKind) -> (Shape, &'static [&'static str]) {
    const TEXT: &[&str] = &["text/plain", "application/json"];
    match kind {
        FactoryEvidenceKind::Log => (Shape::Text, TEXT),
        FactoryEvidenceKind::Junit | FactoryEvidenceKind::Sast => (Shape::Text, &["application/xml", "text/xml", "application/json", "text/plain"]),
        FactoryEvidenceKind::Trace | FactoryEvidenceKind::Har => (Shape::Text, &["application/json"]),
        FactoryEvidenceKind::Cast => (Shape::Text, &["application/x-asciicast", "application/json"]),
        FactoryEvidenceKind::Screenshot => (Shape::Binary, &["image/png", "image/jpeg"]),
        FactoryEvidenceKind::Video => (Shape::Binary, &["video/webm", "video/mp4"]),
        FactoryEvidenceKind::Archive => (Shape::Archive, &["application/zip"]),
    }
}

/// An artifact to store.
pub struct PutArtifact<'a> {
    pub run: &'a FactoryRun,
    pub retention_days: u32,
    pub task_id: &'a str,
    pub commit_sha: &'a str,
    pub kind: FactoryEvidenceKind,
    pub name: &'a str,
    pub content_type: &'a str,
    pub bytes: &'a [u8],
    pub actor: &'a str,
}

pub struct LocalEncryptedVault {
    root: PathBuf,
    key_path: PathBuf,
}

impl LocalEncryptedVault {
    pub fn new(root: impl Into<PathBuf>, key_path: impl Into<PathBuf>) -> Self {
        Self { root: root.into(), key_path: key_path.into() }
    }

    /// The vault next to `database`, as the app and `bridged` keep it.
    pub fn beside(database: &Path) -> Self {
        Self::new(database.with_file_name(VAULT_DIR), database.with_file_name(KEY_FILE))
    }

    fn key(&self, create: bool) -> Result<LessSafeKey, FactoryError> {
        let bytes = if create {
            key_file::load_or_create(&self.key_path, "evidence vault key").map_err(|error| FactoryError::Invalid(error.to_string()))?
        } else {
            key_file::load(&self.key_path, "evidence vault key")
                .map_err(|error| FactoryError::Invalid(error.to_string()))?
                .ok_or_else(|| FactoryError::Invalid("The evidence vault key is missing, so stored artifacts cannot be read.".into()))?
        };
        let unbound = UnboundKey::new(&AES_256_GCM, bytes.as_ref()).map_err(|_| FactoryError::Invalid("The evidence vault key is unusable.".into()))?;
        Ok(LessSafeKey::new(unbound))
    }

    fn object_path(&self, owner_id: &str, sha256: &str) -> PathBuf {
        self.root.join(&sha256_hex(owner_id.as_bytes())[..32]).join(format!("{sha256}.bin"))
    }

    /// Scrub, encrypt and record an artifact. The digest is of the
    /// scrubbed bytes; the same bytes on the same commit are one row.
    pub fn put_scrubbed(&self, db: &Connection, scrubber: &Scrubber, put: &PutArtifact<'_>, now: DateTime<Utc>) -> Result<FactoryEvidence, FactoryError> {
        let (shape, types) = kind_rules(put.kind);
        if !types.contains(&put.content_type) {
            return Err(FactoryError::Invalid(format!("A {} artifact cannot be {}.", put.kind, put.content_type)));
        }
        if put.bytes.len() > MAX_ARTIFACT_BYTES {
            return Err(FactoryError::Invalid("The artifact is larger than 25 MiB.".into()));
        }
        let name: String = put.name.chars().filter(|c| !c.is_control()).take(MAX_NAME_CHARS).collect();
        let name = name.trim();
        if name.is_empty() {
            return Err(FactoryError::Invalid("An artifact needs a name.".into()));
        }
        let scrubbed = scrubber.scrub(shape, put.bytes).map_err(|error| match error {
            ScrubError::Unscrubbed(kind) => FactoryError::EvidenceUnscrubbed(kind),
            other => FactoryError::Invalid(other.to_string()),
        })?;
        if scrubbed.bytes.len() > MAX_ARTIFACT_BYTES {
            return Err(FactoryError::Invalid("The artifact is larger than 25 MiB.".into()));
        }
        let sha256 = sha256_hex(&scrubbed.bytes);
        self.write_object(&put.run.owner_id, &sha256, &scrubbed.bytes)?;
        let days = i64::from(put.retention_days.max(1));
        let new = store::NewEvidence {
            task_id: put.task_id,
            commit_sha: put.commit_sha,
            kind: put.kind,
            name,
            content_type: put.content_type,
            sha256: &sha256,
            size: scrubbed.bytes.len() as u64,
            redactions: &scrubbed.redactions,
            expires_at: now + Duration::days(days),
        };
        let tx = store::begin(db)?;
        let row = store::insert_evidence(&tx, put.run, &new, put.actor, now)?;
        tx.commit()?;
        Ok(row)
    }

    /// Write the object unless a good copy is already there. Written to a
    /// temporary name and renamed, so a reader never sees half a file.
    fn write_object(&self, owner_id: &str, sha256: &str, plain: &[u8]) -> Result<(), FactoryError> {
        let path = self.object_path(owner_id, sha256);
        if path.exists() && self.open_object(&path, sha256).is_ok() {
            return Ok(());
        }
        let key = self.key(true)?;
        let mut nonce_bytes = [0u8; NONCE_LEN];
        SystemRandom::new().fill(&mut nonce_bytes).map_err(|_| FactoryError::Invalid("The system random source failed.".into()))?;
        let mut sealed = plain.to_vec();
        key.seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce_bytes), Aad::from(sha256.as_bytes()), &mut sealed)
            .map_err(|_| FactoryError::Invalid("The artifact could not be encrypted.".into()))?;
        let dir = path.parent().ok_or_else(|| FactoryError::Invalid("The vault path has no directory.".into()))?;
        create_private_dir(dir)?;
        let temp = dir.join(format!(".{sha256}.{}.tmp", store::new_id()));
        let written = (|| -> std::io::Result<()> {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            let mut file = options.open(&temp)?;
            file.write_all(MAGIC)?;
            file.write_all(&nonce_bytes)?;
            file.write_all(&sealed)?;
            file.sync_all()?;
            std::fs::rename(&temp, &path)
        })();
        if let Err(error) = written {
            // Best effort: a leftover temp file holds only ciphertext.
            std::fs::remove_file(&temp).ok();
            return Err(FactoryError::Invalid(format!("The artifact could not be written: {error}")));
        }
        Ok(())
    }

    fn open_object(&self, path: &Path, sha256: &str) -> Result<Vec<u8>, FactoryError> {
        let tampered = || FactoryError::Invalid("The stored artifact failed its integrity check.".into());
        let data = std::fs::read(path).map_err(|error| match error.kind() {
            std::io::ErrorKind::NotFound => FactoryError::NotFound { what: "artifact file" },
            _ => FactoryError::Invalid(format!("The artifact could not be read: {error}")),
        })?;
        if data.len() < MAGIC.len() + NONCE_LEN || &data[..MAGIC.len()] != MAGIC {
            return Err(tampered());
        }
        let nonce: [u8; NONCE_LEN] = data[MAGIC.len()..MAGIC.len() + NONCE_LEN].try_into().map_err(|_| tampered())?;
        let mut sealed = data[MAGIC.len() + NONCE_LEN..].to_vec();
        let plain = self
            .key(false)?
            .open_in_place(Nonce::assume_unique_for_key(nonce), Aad::from(sha256.as_bytes()), &mut sealed)
            .map_err(|_| tampered())?
            .to_vec();
        if sha256_hex(&plain) != sha256 {
            return Err(tampered());
        }
        Ok(plain)
    }

    /// An artifact and its scrubbed bytes, for its owner. An expired one
    /// answers `evidence_expired` even before the purge has run.
    pub fn read(&self, db: &Connection, scope: &OwnerScope, id: &str, now: DateTime<Utc>) -> Result<(FactoryEvidence, Vec<u8>), FactoryError> {
        let row = store::get_evidence(db, scope, id)?.ok_or(FactoryError::NotFound { what: "artifact" })?;
        if expired(&row, now) {
            return Err(FactoryError::EvidenceExpired);
        }
        let bytes = self.open_object(&self.object_path(&scope.owner_id, &row.sha256), &row.sha256)?;
        Ok((row, bytes))
    }

    /// The bytes of an artifact by id, whoever owns it: for the upload
    /// worker, which already holds the outbox row's scope.
    pub fn read_for_upload(&self, db: &Connection, id: &str) -> Result<(FactoryEvidence, OwnerScope, Vec<u8>), FactoryError> {
        let scope = store::evidence_scope(db, id)?.ok_or(FactoryError::NotFound { what: "artifact" })?;
        let row = store::get_evidence(db, &scope, id)?.ok_or(FactoryError::NotFound { what: "artifact" })?;
        let bytes = self.open_object(&self.object_path(&scope.owner_id, &row.sha256), &row.sha256)?;
        Ok((row, scope, bytes))
    }

    /// Delete rows past their expiry, and each file no other row of its
    /// owner still uses. Returns how many rows went.
    pub fn purge_expired(&self, db: &Connection, now: DateTime<Utc>) -> Result<usize, FactoryError> {
        let expired = store::expired_evidence(db, now)?;
        for item in &expired {
            if !store::delete_evidence(db, &item.id, now)? {
                let path = self.object_path(&item.owner_id, &item.sha256);
                if let Err(error) = std::fs::remove_file(&path) {
                    if error.kind() != std::io::ErrorKind::NotFound {
                        return Err(FactoryError::Invalid(format!("An expired artifact could not be deleted: {error}")));
                    }
                }
            }
        }
        Ok(expired.len())
    }
}

fn expired(row: &FactoryEvidence, now: DateTime<Utc>) -> bool {
    DateTime::parse_from_rfc3339(&row.expires_at).map_or(true, |at| at.with_timezone(&Utc) <= now)
}

fn create_private_dir(dir: &Path) -> Result<(), FactoryError> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir).map_err(|error| FactoryError::Invalid(format!("The evidence vault could not be created: {error}")))
}

#[cfg(test)]
#[path = "evidence_vault_tests.rs"]
mod tests;
