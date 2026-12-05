//! Signed provenance attestations, bound to one commit.
//!
//! The format is the standard one, so any in-toto or DSSE tooling can read
//! it: an in-toto Statement v1 (subject: the repository at
//! `{"gitCommit": sha}`) carrying Bridge's predicate, inside a DSSE envelope
//! signed with Ed25519 over the DSSE pre-authentication encoding. Both specs
//! are Apache-2.0; the encoding below follows the DSSE `protocol.md` text:
//!
//! ```text
//! PAE(type, body) = "DSSEv1" SP LEN(type) SP type SP LEN(body) SP body
//! ```
//!
//! The payload is the statement's canonical JSON, so the same statement
//! always signs the same bytes. The key is this Bridge's own: 32 random
//! bytes in `factory-attestation.key` next to the database, mode 0600.

use std::collections::BTreeMap;
use std::io::Write;
use std::path::Path;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use super::canonical::{canonical_json_of, sha256_hex};
use crate::BridgeError;

pub const PAYLOAD_TYPE: &str = "application/vnd.in-toto+json";
pub const STATEMENT_TYPE: &str = "https://in-toto.io/Statement/v1";
pub const PREDICATE_TYPE: &str = "https://bridge.dev/factory/attestation/v1";
pub const SCHEMA_VERSION: u32 = 1;
pub const KEY_FILE: &str = "factory-attestation.key";

/// One check as the attestation records it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AttestedCheck {
    pub dimension: String,
    pub name: String,
    pub kind: String,
    pub status: String,
    /// SHA-256 of the check's stored result.
    pub digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_family: Option<String>,
}

/// Bridge's predicate: what was verified, where, under which policy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Predicate {
    pub schema_version: u32,
    #[serde(default)]
    pub org_id: Option<String>,
    pub owner_id: String,
    pub run_id: String,
    pub task_id: String,
    pub repo: String,
    pub base_sha: String,
    pub commit_sha: String,
    #[serde(default)]
    pub blueprint_sha256: Option<String>,
    #[serde(default)]
    pub factory_config_sha256: Option<String>,
    pub policy_hash: String,
    #[serde(default)]
    pub runner_id: Option<String>,
    #[serde(default)]
    pub sandbox_digest: Option<String>,
    pub checks: Vec<AttestedCheck>,
    #[serde(default)]
    pub holdout_digest: Option<String>,
    pub evidence_digests: Vec<String>,
    /// Signals a person accepted, such as `test_mutation`.
    pub signals: Vec<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Subject {
    pub name: String,
    pub digest: BTreeMap<String, String>,
}

/// An in-toto Statement v1.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Statement {
    #[serde(rename = "_type")]
    pub statement_type: String,
    pub subject: Vec<Subject>,
    pub predicate_type: String,
    pub predicate: Predicate,
}

impl Statement {
    pub fn new(predicate: Predicate) -> Self {
        let subject = Subject {
            name: format!("git+https://github.com/{}", predicate.repo),
            digest: BTreeMap::from([("gitCommit".to_owned(), predicate.commit_sha.clone())]),
        };
        Self { statement_type: STATEMENT_TYPE.into(), subject: vec![subject], predicate_type: PREDICATE_TYPE.into(), predicate }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EnvelopeSignature {
    pub keyid: String,
    pub sig: String,
}

/// A DSSE envelope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Envelope {
    pub payload: String,
    pub payload_type: String,
    pub signatures: Vec<EnvelopeSignature>,
}

/// The DSSE pre-authentication encoding.
pub fn pae(payload_type: &str, payload: &[u8]) -> Vec<u8> {
    let mut out = format!("DSSEv1 {} {} {} ", payload_type.len(), payload_type, payload.len()).into_bytes();
    out.extend_from_slice(payload);
    out
}

/// This Bridge's attestation signing key.
pub struct AttestationKey {
    signing: SigningKey,
}

impl AttestationKey {
    pub fn from_bytes(bytes: &[u8; 32]) -> Self {
        Self { signing: SigningKey::from_bytes(bytes) }
    }

    /// Read the key at `path`, or create it (mode 0600) when there is none.
    /// Two processes racing to create it agree: the loser reads the
    /// winner's file.
    pub fn load_or_create(path: &Path) -> Result<Self, BridgeError> {
        if let Some(key) = Self::read(path)? {
            return Ok(key);
        }
        let mut bytes = Zeroizing::new([0u8; 32]);
        SystemRandom::new().fill(bytes.as_mut()).map_err(|_| BridgeError::Invalid("The system random source failed.".into()))?;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        match options.open(path) {
            Ok(mut file) => {
                file.write_all(bytes.as_ref()).and_then(|()| file.sync_all()).map_err(|error| BridgeError::Invalid(format!("The attestation key could not be written: {error}")))?;
                Ok(Self::from_bytes(&bytes))
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                Self::read(path)?.ok_or_else(|| BridgeError::Invalid("The attestation key vanished while it was created.".into()))
            }
            Err(error) => Err(BridgeError::Invalid(format!("The attestation key could not be created: {error}"))),
        }
    }

    /// Read the key at `path`; `None` when this Bridge has signed nothing yet.
    pub fn load(path: &Path) -> Result<Option<Self>, BridgeError> {
        Self::read(path)
    }

    fn read(path: &Path) -> Result<Option<Self>, BridgeError> {
        match std::fs::read(path) {
            Ok(bytes) => {
                let bytes = Zeroizing::new(bytes);
                let array: [u8; 32] = bytes.as_slice().try_into().map_err(|_| BridgeError::Invalid("The attestation key file is not 32 bytes.".into()))?;
                Ok(Some(Self::from_bytes(&array)))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(BridgeError::Invalid(format!("The attestation key could not be read: {error}"))),
        }
    }

    pub fn verifying_key(&self) -> VerifyingKey {
        self.signing.verifying_key()
    }

    /// SHA-256 of the public key.
    pub fn key_id(&self) -> String {
        key_id(&self.verifying_key())
    }
}

pub fn key_id(key: &VerifyingKey) -> String {
    sha256_hex(key.as_bytes())
}

/// A signed statement, ready to store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Signed {
    pub envelope_json: String,
    pub payload_sha256: String,
    /// Base64 signature, as in the envelope.
    pub signature: String,
    pub key_id: String,
}

pub fn sign(statement: &Statement, key: &AttestationKey) -> Result<Signed, BridgeError> {
    let payload = canonical_json_of(statement)?;
    let signature = key.signing.sign(&pae(PAYLOAD_TYPE, payload.as_bytes()));
    let sig = BASE64.encode(signature.to_bytes());
    let key_id = key.key_id();
    let envelope = Envelope {
        payload: BASE64.encode(payload.as_bytes()),
        payload_type: PAYLOAD_TYPE.into(),
        signatures: vec![EnvelopeSignature { keyid: key_id.clone(), sig: sig.clone() }],
    };
    Ok(Signed { envelope_json: canonical_json_of(&envelope)?, payload_sha256: sha256_hex(payload.as_bytes()), signature: sig, key_id })
}

/// Check an envelope against `key` and the commit it must attest. Returns
/// the statement only when everything holds.
pub fn verify(envelope_json: &str, key: &VerifyingKey, commit_sha: &str) -> Result<Statement, String> {
    let envelope: Envelope = serde_json::from_str(envelope_json).map_err(|error| format!("The envelope is not valid: {error}"))?;
    if envelope.payload_type != PAYLOAD_TYPE {
        return Err(format!("The payload type is {}, not {PAYLOAD_TYPE}.", envelope.payload_type));
    }
    let payload = BASE64.decode(envelope.payload.as_bytes()).map_err(|_| "The payload is not base64.".to_string())?;
    let wanted = key_id(key);
    let entry = envelope.signatures.iter().find(|entry| entry.keyid == wanted).ok_or("No signature from this Bridge's key.")?;
    let raw = BASE64.decode(entry.sig.as_bytes()).map_err(|_| "The signature is not base64.".to_string())?;
    let signature = Signature::from_slice(&raw).map_err(|_| "The signature is not an Ed25519 signature.".to_string())?;
    key.verify_strict(&pae(PAYLOAD_TYPE, &payload), &signature).map_err(|_| "The signature does not match the payload.".to_string())?;
    let statement: Statement = serde_json::from_slice(&payload).map_err(|error| format!("The statement is not valid: {error}"))?;
    if statement.statement_type != STATEMENT_TYPE || statement.predicate_type != PREDICATE_TYPE {
        return Err("The statement or predicate type is not Bridge's.".into());
    }
    let subject_commit = statement.subject.first().and_then(|subject| subject.digest.get("gitCommit"));
    if subject_commit.map(String::as_str) != Some(commit_sha) || statement.predicate.commit_sha != commit_sha {
        return Err(format!("The statement does not attest commit {commit_sha}."));
    }
    Ok(statement)
}

/// The statement inside an envelope as plain JSON, signed or not, for
/// showing what an attestation claims.
pub fn decode_statement(envelope_json: &str) -> Option<serde_json::Value> {
    let envelope: Envelope = serde_json::from_str(envelope_json).ok()?;
    let payload = BASE64.decode(envelope.payload.as_bytes()).ok()?;
    serde_json::from_slice(&payload).ok()
}

/// SHA-256 of the payload inside an envelope, for comparing with the stored
/// digest.
pub fn payload_digest(envelope_json: &str) -> Option<String> {
    let envelope: Envelope = serde_json::from_str(envelope_json).ok()?;
    let payload = BASE64.decode(envelope.payload.as_bytes()).ok()?;
    Some(sha256_hex(&payload))
}

#[cfg(test)]
#[path = "attestation_tests.rs"]
mod tests;
