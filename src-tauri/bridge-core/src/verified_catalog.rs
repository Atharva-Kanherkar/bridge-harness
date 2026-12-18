use crate::{
    acp_registry::PlatformTarget,
    backend_binding::BackendKind,
    managed_runtime::{ArtifactKind, RuntimeSource},
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use bridge_protocol::messages::{AgentId, BackendId, BackendVersion};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    collections::BTreeSet,
    io::Write as _,
    path::{Path, PathBuf},
};

pub const SCHEMA_VERSION: u32 = 1;

pub const MAX_SNAPSHOT_BYTES: usize = 2 * 1024 * 1024;

const TRUSTED_KEYS: &[(&str, [u8; 32])] = &[];

#[derive(Debug, Clone, Default)]
pub struct TrustRoot {
    keys: Vec<(String, VerifyingKey)>,
}

impl TrustRoot {
    pub fn production() -> Self {
        Self::from_keys(
            TRUSTED_KEYS
                .iter()
                .map(|(id, bytes)| ((*id).to_owned(), *bytes)),
        )
        .expect("compiled-in trusted keys are valid")
    }

    pub fn from_keys(
        keys: impl IntoIterator<Item = (String, [u8; 32])>,
    ) -> Result<Self, CatalogError> {
        keys.into_iter()
            .map(|(id, bytes)| {
                VerifyingKey::from_bytes(&bytes)
                    .map(|key| (id, key))
                    .map_err(|_| CatalogError::MalformedSignature)
            })
            .collect::<Result<Vec<_>, _>>()
            .map(|keys| Self { keys })
    }

    fn key(&self, key_id: &str) -> Option<&VerifyingKey> {
        self.keys
            .iter()
            .find(|(id, _)| id == key_id)
            .map(|(_, key)| key)
    }
}

#[derive(Debug, Clone, Copy)]
pub struct SignedSnapshot<'bytes> {
    pub document: &'bytes [u8],
    pub key_id: &'bytes str,
    pub signature: &'bytes [u8],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CatalogError {
    TooLarge {
        bytes: usize,
    },
    SignatureRejected,
    UnknownKey {
        key_id: String,
    },
    MalformedSignature,
    Unreadable {
        reason: String,
    },
    UnsupportedSchema {
        found: u32,
        supported: u32,
    },
    NotNewer {
        installed: u64,
        offered: u64,
    },
    BridgeVersionUnsupported {
        required: String,
        running: String,
    },
    EntryInvalid {
        agent: String,
        reason: String,
    },
    CacheUnwritable {
        reason: String,
    },
}

impl CatalogError {
    pub const fn code(&self) -> &'static str {
        match self {
            Self::TooLarge { .. } => "snapshot_too_large",
            Self::SignatureRejected => "signature_rejected",
            Self::UnknownKey { .. } => "unknown_key",
            Self::MalformedSignature => "malformed_signature",
            Self::Unreadable { .. } => "snapshot_unreadable",
            Self::UnsupportedSchema { .. } => "unsupported_schema",
            Self::NotNewer { .. } => "snapshot_not_newer",
            Self::BridgeVersionUnsupported { .. } => "bridge_version_unsupported",
            Self::EntryInvalid { .. } => "entry_invalid",
            Self::CacheUnwritable { .. } => "cache_unwritable",
        }
    }
}

impl std::fmt::Display for CatalogError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TooLarge { bytes } => write!(
                formatter,
                "catalog snapshot is {bytes} bytes, over the {MAX_SNAPSHOT_BYTES} limit"
            ),
            Self::SignatureRejected => {
                write!(formatter, "catalog snapshot signature did not verify")
            }
            Self::UnknownKey { key_id } => write!(
                formatter,
                "catalog snapshot is signed by {key_id}, which this build does not trust"
            ),
            Self::MalformedSignature => {
                write!(
                    formatter,
                    "catalog snapshot signature is not a valid Ed25519 signature"
                )
            }
            Self::Unreadable { reason } => {
                write!(formatter, "catalog snapshot could not be read: {reason}")
            }
            Self::UnsupportedSchema { found, supported } => write!(
                formatter,
                "catalog snapshot declares schema {found}; this build reads {supported}"
            ),
            Self::NotNewer { installed, offered } => write!(
                formatter,
                "catalog snapshot generation {offered} does not follow the installed {installed}"
            ),
            Self::BridgeVersionUnsupported { required, running } => write!(
                formatter,
                "catalog snapshot requires Bridge {required}; this build is {running}"
            ),
            Self::EntryInvalid { agent, reason } => {
                write!(formatter, "catalog entry {agent} is invalid: {reason}")
            }
            Self::CacheUnwritable { reason } => {
                write!(formatter, "catalog snapshot could not be cached: {reason}")
            }
        }
    }
}

impl std::error::Error for CatalogError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VerificationStatus {
    Verified,
    Failed,
    Pending,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Verification {
    pub status: VerificationStatus,
    pub suite_version: u32,
    pub verified_at: String,
    pub evidence_ref: String,
}

impl Verification {
    pub fn verified(evidence: &crate::verification_pipeline::Evidence) -> Self {
        Self {
            status: VerificationStatus::Verified,
            suite_version: evidence.suite_version,
            verified_at: evidence.produced_at.clone(),
            evidence_ref: evidence.digest(),
        }
    }

    pub fn pending() -> Self {
        Self {
            status: VerificationStatus::Pending,
            suite_version: crate::verification_pipeline::SUITE_VERSION,
            verified_at: String::new(),
            evidence_ref: String::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VendorRequirement {
    VendorLogin,
    VendorApiKeyEnvironment,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum CatalogRecipe {
    #[serde(rename_all = "camelCase")]
    NpmClosure {
        package: String,
        version: String,
        manifest: String,
        lockfile: String,
        entrypoint: String,
    },
    #[serde(rename_all = "camelCase")]
    ReleaseArtifact {
        url: String,
        sha256: String,
        archive: ArchiveKind,
        entrypoint: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArchiveKind {
    RawBinary,
    TarGz,
}

impl CatalogRecipe {
    pub fn to_runtime_source(&self) -> RuntimeSource {
        match self {
            Self::NpmClosure {
                package,
                version,
                manifest,
                lockfile,
                entrypoint,
            } => RuntimeSource::NpmClosure {
                package: package.clone(),
                version: version.clone(),
                manifest: Cow::Owned(manifest.clone()),
                lockfile: Cow::Owned(lockfile.clone()),
                entrypoint: PathBuf::from(entrypoint),
            },
            Self::ReleaseArtifact {
                url,
                sha256,
                archive,
                entrypoint,
            } => RuntimeSource::ReleaseArtifact {
                url: url.clone(),
                sha256: sha256.clone(),
                kind: match archive {
                    ArchiveKind::RawBinary => ArtifactKind::RawBinary,
                    ArchiveKind::TarGz => ArtifactKind::TarGz,
                },
                version: sha256.get(..12).unwrap_or(sha256).to_owned(),
                entrypoint: PathBuf::from(entrypoint),
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrationConfig {
    #[serde(default)]
    pub handshake_timeout_ms: Option<u32>,
    #[serde(default)]
    pub multiplexes_sessions: bool,
    #[serde(default)]
    pub extension_methods: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerifiedEntry {
    pub agent: AgentId,
    pub label: String,
    pub vendor: String,
    pub license: String,
    pub source_url: String,
    pub version: BackendVersion,
    pub platforms: Vec<PlatformTarget>,
    pub recipe: CatalogRecipe,
    pub backend: BackendId,
    pub backend_kind: CatalogBackendKind,
    #[serde(default)]
    pub integration: IntegrationConfig,
    pub vendor_requirement: VendorRequirement,
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub blocked_versions: Vec<BackendVersion>,
    pub minimum_bridge_version: String,
    pub verification: Verification,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CatalogBackendKind {
    SdkSidecar,
    StructuredServer,
    Acp,
    StructuredCli,
}

impl From<CatalogBackendKind> for BackendKind {
    fn from(kind: CatalogBackendKind) -> Self {
        match kind {
            CatalogBackendKind::SdkSidecar => Self::SdkSidecar,
            CatalogBackendKind::StructuredServer => Self::StructuredServer,
            CatalogBackendKind::Acp => Self::Acp,
            CatalogBackendKind::StructuredCli => Self::StructuredCli,
        }
    }
}

impl VerifiedEntry {
    fn validate(&self, running_bridge_version: &str) -> Result<(), CatalogError> {
        let invalid = |reason: String| CatalogError::EntryInvalid {
            agent: self.agent.as_str().to_owned(),
            reason,
        };

        if self.verification.status != VerificationStatus::Verified {
            return Err(invalid(format!(
                "verification status is {:?}, not Verified",
                self.verification.status
            )));
        }
        if self.verification.evidence_ref.trim().is_empty() {
            return Err(invalid("verification carries no evidence reference".into()));
        }
        if self.platforms.is_empty() {
            return Err(invalid("supports no platform".into()));
        }
        if self.blocked_versions.contains(&self.version) {
            return Err(invalid(format!(
                "version {} is in its own blocked list",
                self.version
            )));
        }
        if self.capabilities.is_empty() {
            return Err(invalid(
                "declares no capability, so nothing can be checked against it".into(),
            ));
        }
        if version_is_below(running_bridge_version, &self.minimum_bridge_version) {
            return Err(invalid(format!(
                "requires Bridge {} or newer",
                self.minimum_bridge_version
            )));
        }
        self.recipe
            .to_runtime_source()
            .validate()
            .map_err(|error| invalid(error.to_string()))?;
        Ok(())
    }

    pub fn installable_here(&self) -> bool {
        PlatformTarget::current().is_some_and(|current| self.platforms.contains(&current))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogSnapshot {
    pub schema_version: u32,
    pub generation: u64,
    pub published_at: String,
    pub minimum_bridge_version: String,
    pub entries: Vec<VerifiedEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Provenance {
    pub document_sha256: String,
    pub key_id: String,
    pub generation: u64,
    pub installed_at: String,
    pub bundled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Catalog {
    snapshot: CatalogSnapshot,
    provenance: Provenance,
}

impl Catalog {
    pub fn entries(&self) -> &[VerifiedEntry] {
        &self.snapshot.entries
    }

    pub fn generation(&self) -> u64 {
        self.snapshot.generation
    }

    pub fn provenance(&self) -> &Provenance {
        &self.provenance
    }

    pub fn minimum_bridge_version(&self) -> &str {
        &self.snapshot.minimum_bridge_version
    }

    pub fn snapshot(&self) -> &CatalogSnapshot {
        &self.snapshot
    }

    pub fn would_accept(
        snapshot: &CatalogSnapshot,
        running_bridge_version: &str,
    ) -> Result<(), CatalogError> {
        validate_snapshot(snapshot, running_bridge_version)
    }

    pub fn entry(&self, agent: &AgentId) -> Option<&VerifiedEntry> {
        self.snapshot
            .entries
            .iter()
            .find(|entry| &entry.agent == agent)
    }

    pub fn bundled(running_bridge_version: &str) -> Result<Self, CatalogError> {
        let snapshot = parse_and_validate(BUNDLED_CATALOG, running_bridge_version)?;
        Ok(Self {
            provenance: Provenance {
                document_sha256: sha256_hex(BUNDLED_CATALOG),
                key_id: "bundled".into(),
                generation: snapshot.generation,
                installed_at: chrono::Utc::now().to_rfc3339(),
                bundled: true,
            },
            snapshot,
        })
    }

    pub fn install_snapshot(
        &self,
        offered: SignedSnapshot<'_>,
        trust: &TrustRoot,
        running_bridge_version: &str,
    ) -> Result<Self, CatalogError> {
        if offered.document.len() > MAX_SNAPSHOT_BYTES {
            return Err(CatalogError::TooLarge {
                bytes: offered.document.len(),
            });
        }
        verify_signature(offered, trust)?;

        let text =
            std::str::from_utf8(offered.document).map_err(|error| CatalogError::Unreadable {
                reason: error.to_string(),
            })?;
        let snapshot = parse_and_validate(text, running_bridge_version)?;
        if snapshot.generation <= self.snapshot.generation {
            return Err(CatalogError::NotNewer {
                installed: self.snapshot.generation,
                offered: snapshot.generation,
            });
        }
        Ok(Self {
            provenance: Provenance {
                document_sha256: sha256_hex(text),
                key_id: offered.key_id.to_owned(),
                generation: snapshot.generation,
                installed_at: chrono::Utc::now().to_rfc3339(),
                bundled: false,
            },
            snapshot,
        })
    }
}

#[derive(Debug, Clone)]
pub struct CatalogStore {
    root: PathBuf,
}

pub const SNAPSHOT_FILE: &str = "snapshot.json";
pub const SIGNATURE_FILE: &str = "snapshot.signature.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedSignature {
    key_id: String,
    signature: String,
    installed_at: String,
}

#[derive(Debug, Clone)]
pub struct LoadOutcome {
    pub catalog: Catalog,
    pub cache_rejected: Option<CatalogError>,
}

impl CatalogStore {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn load(
        &self,
        trust: &TrustRoot,
        running_bridge_version: &str,
    ) -> Result<LoadOutcome, CatalogError> {
        let bootstrap = Catalog::bundled(running_bridge_version)?;
        let Some(cached) = self.read_cache() else {
            return Ok(LoadOutcome {
                catalog: bootstrap,
                cache_rejected: None,
            });
        };
        let (document, sidecar, signature) = match cached {
            Ok(parts) => parts,
            Err(error) => {
                return Ok(LoadOutcome {
                    catalog: bootstrap,
                    cache_rejected: Some(error),
                })
            }
        };
        match bootstrap.install_snapshot(
            SignedSnapshot {
                document: &document,
                key_id: &sidecar.key_id,
                signature: &signature,
            },
            trust,
            running_bridge_version,
        ) {
            Ok(mut catalog) => {
                catalog.provenance.installed_at = sidecar.installed_at;
                Ok(LoadOutcome {
                    catalog,
                    cache_rejected: None,
                })
            }
            Err(error) => Ok(LoadOutcome {
                catalog: bootstrap,
                cache_rejected: Some(error),
            }),
        }
    }

    pub fn install(
        &self,
        current: &Catalog,
        offered: SignedSnapshot<'_>,
        trust: &TrustRoot,
        running_bridge_version: &str,
    ) -> Result<Catalog, CatalogError> {
        let installed = current.install_snapshot(offered, trust, running_bridge_version)?;
        self.write_cache(
            offered.document,
            &CachedSignature {
                key_id: offered.key_id.to_owned(),
                signature: BASE64.encode(offered.signature),
                installed_at: installed.provenance.installed_at.clone(),
            },
        )?;
        Ok(installed)
    }

    #[allow(clippy::type_complexity)]
    fn read_cache(&self) -> Option<Result<(Vec<u8>, CachedSignature, Vec<u8>), CatalogError>> {
        let document = std::fs::read(self.root.join(SNAPSHOT_FILE)).ok()?;
        let sidecar_bytes = std::fs::read(self.root.join(SIGNATURE_FILE)).ok()?;
        Some((|| {
            let sidecar: CachedSignature =
                serde_json::from_slice(&sidecar_bytes).map_err(|error| {
                    CatalogError::Unreadable {
                        reason: format!("cached signature is unreadable: {error}"),
                    }
                })?;
            let signature = BASE64
                .decode(sidecar.signature.as_bytes())
                .map_err(|_| CatalogError::MalformedSignature)?;
            Ok((document, sidecar, signature))
        })())
    }

    fn write_cache(&self, document: &[u8], sidecar: &CachedSignature) -> Result<(), CatalogError> {
        let unwritable = |error: std::io::Error| CatalogError::CacheUnwritable {
            reason: error.to_string(),
        };
        std::fs::create_dir_all(&self.root).map_err(unwritable)?;
        let encoded =
            serde_json::to_vec_pretty(sidecar).map_err(|error| CatalogError::CacheUnwritable {
                reason: error.to_string(),
            })?;
        write_atomic(&self.root, &self.root.join(SNAPSHOT_FILE), document).map_err(unwritable)?;
        write_atomic(&self.root, &self.root.join(SIGNATURE_FILE), &encoded).map_err(unwritable)
    }
}

fn write_atomic(parent: &Path, path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    temporary.write_all(bytes)?;
    temporary.as_file().sync_all()?;
    temporary.persist(path).map_err(|error| error.error)?;
    Ok(())
}

fn verify_signature(offered: SignedSnapshot<'_>, trust: &TrustRoot) -> Result<(), CatalogError> {
    let key = trust
        .key(offered.key_id)
        .ok_or_else(|| CatalogError::UnknownKey {
            key_id: offered.key_id.to_owned(),
        })?;
    let signature: [u8; 64] = offered
        .signature
        .try_into()
        .map_err(|_| CatalogError::MalformedSignature)?;
    key.verify(offered.document, &Signature::from_bytes(&signature))
        .map_err(|_| CatalogError::SignatureRejected)
}

fn parse_and_validate(
    text: &str,
    running_bridge_version: &str,
) -> Result<CatalogSnapshot, CatalogError> {
    let snapshot: CatalogSnapshot =
        serde_json::from_str(text).map_err(|error| CatalogError::Unreadable {
            reason: error.to_string(),
        })?;
    validate_snapshot(&snapshot, running_bridge_version)?;
    Ok(snapshot)
}

fn validate_snapshot(
    snapshot: &CatalogSnapshot,
    running_bridge_version: &str,
) -> Result<(), CatalogError> {
    if snapshot.schema_version != SCHEMA_VERSION {
        return Err(CatalogError::UnsupportedSchema {
            found: snapshot.schema_version,
            supported: SCHEMA_VERSION,
        });
    }
    if version_is_below(running_bridge_version, &snapshot.minimum_bridge_version) {
        return Err(CatalogError::BridgeVersionUnsupported {
            required: snapshot.minimum_bridge_version.clone(),
            running: running_bridge_version.to_owned(),
        });
    }
    let mut seen = BTreeSet::new();
    for entry in &snapshot.entries {
        if !seen.insert(entry.agent.clone()) {
            return Err(CatalogError::EntryInvalid {
                agent: entry.agent.as_str().to_owned(),
                reason: "appears twice in one snapshot".into(),
            });
        }
        entry.validate(running_bridge_version)?;
    }
    Ok(())
}

fn sha256_hex(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn version_is_below(running: &str, required: &str) -> bool {
    let parts = |value: &str| {
        value
            .split('.')
            .map(|part| part.parse::<u64>().unwrap_or(0))
            .collect::<Vec<_>>()
    };
    let (running, required) = (parts(running), parts(required));
    for index in 0..running.len().max(required.len()) {
        let (left, right) = (
            running.get(index).copied().unwrap_or(0),
            required.get(index).copied().unwrap_or(0),
        );
        if left != right {
            return left < right;
        }
    }
    false
}

pub const BUNDLED_CATALOG: &str = r#"{
  "schemaVersion": 1,
  "generation": 1,
  "publishedAt": "2026-08-15T00:00:00Z",
  "minimumBridgeVersion": "0.1.0",
  "entries": []
}"#;

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    const BRIDGE: &str = "0.1.0";

    fn test_key() -> SigningKey {
        SigningKey::from_bytes(&[7u8; 32])
    }

    fn trust() -> TrustRoot {
        TrustRoot::from_keys([("test-key".to_owned(), test_key().verifying_key().to_bytes())])
            .unwrap()
    }

    fn sign(document: &str) -> Vec<u8> {
        test_key().sign(document.as_bytes()).to_bytes().to_vec()
    }

    fn offered<'a>(document: &'a str, signature: &'a [u8]) -> SignedSnapshot<'a> {
        SignedSnapshot {
            document: document.as_bytes(),
            key_id: "test-key",
            signature,
        }
    }

    fn entry(agent: &str, overrides: &str) -> String {
        format!(
            r#"{{
    "agent": "{agent}",
    "label": "Example",
    "vendor": "Example Inc",
    "license": "Apache-2.0",
    "sourceUrl": "https://example.test/agent",
    "version": "1.2.3",
    "platforms": ["darwin-aarch64", "linux-x86_64"],
    "recipe": {{
      "kind": "npmClosure",
      "package": "example-agent",
      "version": "1.2.3",
      "manifest": "{{\"dependencies\":{{\"example-agent\":\"1.2.3\"}}}}",
      "lockfile": "{{\"lockfileVersion\":3,\"packages\":{{\"node_modules/example-agent\":{{\"integrity\":\"sha512-aaa\",\"version\":\"1.2.3\"}}}}}}",
      "entrypoint": "node_modules/example-agent/bin/agent"
    }},
    "backend": "{agent}.acp",
    "backendKind": "acp",
    "vendorRequirement": "vendor_login",
    "capabilities": ["messages", "streaming"],
    "minimumBridgeVersion": "0.1.0",
    "verification": {{
      "status": "verified",
      "suiteVersion": 1,
      "verifiedAt": "2026-08-15T00:00:00Z",
      "evidenceRef": "evidence-0001"
    }}{overrides}
  }}"#
        )
    }

    fn document(generation: u64, entries: &[String]) -> String {
        format!(
            r#"{{
  "schemaVersion": 1,
  "generation": {generation},
  "publishedAt": "2026-08-15T00:00:00Z",
  "minimumBridgeVersion": "0.1.0",
  "entries": [{}]
}}"#,
            entries.join(", ")
        )
    }

    fn snapshot_with(generation: u64, entry_overrides: &str) -> String {
        document(generation, &[entry("example", entry_overrides)])
    }

    fn bundled() -> Catalog {
        Catalog::bundled(BRIDGE).expect("the bundled bootstrap must load")
    }

    fn install(document: &str) -> Result<Catalog, CatalogError> {
        let signature = sign(document);
        bundled().install_snapshot(offered(document, &signature), &trust(), BRIDGE)
    }

    #[test]
    fn the_bundled_bootstrap_catalog_validates() {
        let catalog = bundled();
        assert_eq!(catalog.generation(), 1);
        assert!(catalog.provenance().bundled);
        assert_eq!(catalog.provenance().key_id, "bundled");
        assert_eq!(
            catalog.provenance().document_sha256,
            sha256_hex(BUNDLED_CATALOG),
            "provenance must digest the bytes that were actually read"
        );
        parse_and_validate(BUNDLED_CATALOG, BRIDGE)
            .expect("bootstrap must pass snapshot validation");

        assert!(
            catalog.entries().is_empty(),
            "the bootstrap must not ship a marketplace agent"
        );
    }

    #[test]
    fn a_snapshot_must_be_signed_by_a_known_key() {
        let document = snapshot_with(2, "");
        let good = sign(&document);
        assert!(
            install(&document).is_ok(),
            "a correctly signed snapshot installs"
        );

        let elsewhere = sign(&snapshot_with(3, ""));
        let error = bundled()
            .install_snapshot(offered(&document, &elsewhere), &trust(), BRIDGE)
            .unwrap_err();
        assert_eq!(error.code(), "signature_rejected");

        let error = bundled()
            .install_snapshot(
                SignedSnapshot {
                    document: document.as_bytes(),
                    key_id: "some-other-key",
                    signature: &good,
                },
                &trust(),
                BRIDGE,
            )
            .unwrap_err();
        assert_eq!(error.code(), "unknown_key");

        let error = bundled()
            .install_snapshot(offered(&document, b"short"), &trust(), BRIDGE)
            .unwrap_err();
        assert_eq!(error.code(), "malformed_signature");

        assert!(bundled().entries().is_empty());
    }

    #[test]
    fn an_empty_trust_root_refuses_every_snapshot() {
        let document = snapshot_with(2, "");
        let signature = sign(&document);
        let error = bundled()
            .install_snapshot(
                offered(&document, &signature),
                &TrustRoot::production(),
                BRIDGE,
            )
            .unwrap_err();
        assert_eq!(error.code(), "unknown_key");
    }

    #[test]
    fn signature_is_verified_over_exact_bytes_before_parsing() {
        let garbage = "}{ this is not json";
        let error = bundled()
            .install_snapshot(offered(garbage, &[0u8; 64]), &trust(), BRIDGE)
            .unwrap_err();
        assert_eq!(error.code(), "signature_rejected");

        let signature = sign(garbage);
        let error = bundled()
            .install_snapshot(offered(garbage, &signature), &trust(), BRIDGE)
            .unwrap_err();
        assert_eq!(error.code(), "snapshot_unreadable");
    }

    #[test]
    fn one_bad_entry_rejects_the_whole_snapshot() {
        let installed = install(&snapshot_with(2, "")).unwrap();

        let mut entries: Vec<String> = (0..4)
            .map(|index| entry(&format!("fresh{index}"), ""))
            .collect();
        entries
            .push(entry("broken", "").replace(r#""status": "verified""#, r#""status": "pending""#));
        let document = document(3, &entries);
        let signature = sign(&document);

        let error = installed
            .install_snapshot(offered(&document, &signature), &trust(), BRIDGE)
            .unwrap_err();
        assert_eq!(error.code(), "entry_invalid");
        assert!(error.to_string().contains("broken"), "{error}");

        assert_eq!(
            installed.generation(),
            2,
            "the refused snapshot changed nothing"
        );
        assert!(
            installed
                .entry(&AgentId::parse("fresh0").unwrap())
                .is_none(),
            "a valid entry beside the invalid one must not have loaded either"
        );
        assert!(
            installed
                .entry(&AgentId::parse("example").unwrap())
                .is_some(),
            "last-known-good must still be serving"
        );
    }

    #[test]
    fn an_unverified_entry_never_loads() {
        for status in ["pending", "failed"] {
            let document = snapshot_with(2, "").replace(
                r#""status": "verified""#,
                &format!(r#""status": "{status}""#),
            );
            let error = install(&document).unwrap_err();
            assert_eq!(error.code(), "entry_invalid", "{status} must not load");
        }
        let document = snapshot_with(2, "")
            .replace(r#""evidenceRef": "evidence-0001""#, r#""evidenceRef": """#);
        assert_eq!(install(&document).unwrap_err().code(), "entry_invalid");
    }

    #[test]
    fn a_snapshot_cannot_roll_the_catalog_back() {
        let second = snapshot_with(2, "");
        let installed = install(&second).unwrap();
        assert_eq!(installed.generation(), 2);

        let signature = sign(&second);
        let error = installed
            .install_snapshot(offered(&second, &signature), &trust(), BRIDGE)
            .unwrap_err();
        assert_eq!(error.code(), "snapshot_not_newer");

        let first = snapshot_with(1, "");
        let signature = sign(&first);
        assert_eq!(
            installed
                .install_snapshot(offered(&first, &signature), &trust(), BRIDGE)
                .unwrap_err()
                .code(),
            "snapshot_not_newer"
        );
        assert_eq!(
            installed.generation(),
            2,
            "the installed catalog is unchanged"
        );
    }

    #[test]
    fn a_snapshot_outside_this_builds_version_range_is_refused() {
        let document = snapshot_with(2, "").replace(
            r#""minimumBridgeVersion": "0.1.0",
  "entries""#,
            r#""minimumBridgeVersion": "9.0.0",
  "entries""#,
        );
        let error = install(&document).unwrap_err();
        assert_eq!(error.code(), "bridge_version_unsupported");
        assert!(
            error.to_string().contains("9.0.0"),
            "{error}: must name the range"
        );
    }

    #[test]
    fn an_entry_requiring_a_newer_bridge_is_refused_as_an_entry() {
        let document = snapshot_with(2, "").replace(
            r#""minimumBridgeVersion": "0.1.0",
    "verification""#,
            r#""minimumBridgeVersion": "9.0.0",
    "verification""#,
        );
        assert_eq!(install(&document).unwrap_err().code(), "entry_invalid");
    }

    #[test]
    fn an_unsupported_schema_is_refused_rather_than_read_leniently() {
        let document =
            snapshot_with(2, "").replace(r#""schemaVersion": 1"#, r#""schemaVersion": 2"#);
        assert_eq!(install(&document).unwrap_err().code(), "unsupported_schema");
    }

    #[test]
    fn a_duplicate_agent_in_one_snapshot_is_refused() {
        let doubled = document(2, &[entry("example", ""), entry("example", "")]);
        let error = install(&doubled).unwrap_err();
        assert_eq!(error.code(), "entry_invalid");
        assert!(error.to_string().contains("twice"), "{error}");
    }

    #[test]
    fn a_catalog_recipe_becomes_the_engines_runtime_source() {
        let document = snapshot_with(2, "");
        let catalog = install(&document).unwrap();
        let entry = catalog.entry(&AgentId::parse("example").unwrap()).unwrap();
        let source = entry.recipe.to_runtime_source();
        source
            .validate()
            .expect("a catalog recipe must satisfy the engine's own validation");
        assert_eq!(entry.version.as_str(), "1.2.3");
        assert_eq!(entry.backend.as_str(), "example.acp");
        assert_eq!(BackendKind::from(entry.backend_kind), BackendKind::Acp);

        assert_eq!(catalog.provenance().key_id, "test-key");
        assert_eq!(catalog.provenance().document_sha256, sha256_hex(&document));
        assert!(!catalog.provenance().bundled);
    }

    #[test]
    fn an_unpinned_or_insecure_recipe_is_refused_by_the_engines_own_rules() {
        let ranged = snapshot_with(2, "").replace(
            r#""package": "example-agent",
      "version": "1.2.3","#,
            r#""package": "example-agent",
      "version": "^1.2.3","#,
        );
        assert_eq!(install(&ranged).unwrap_err().code(), "entry_invalid");

        let insecure = snapshot_with(2, "").replace(
            r#""kind": "npmClosure",
      "package": "example-agent",
      "version": "1.2.3",
      "manifest": "{\"dependencies\":{\"example-agent\":\"1.2.3\"}}",
      "lockfile": "{\"lockfileVersion\":3,\"packages\":{\"node_modules/example-agent\":{\"integrity\":\"sha512-aaa\",\"version\":\"1.2.3\"}}}",
      "entrypoint": "node_modules/example-agent/bin/agent""#,
            r#""kind": "releaseArtifact",
      "url": "http://example.test/agent.tar.gz",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000000",
      "archive": "tar_gz",
      "entrypoint": "bin/agent""#,
        );
        let error = install(&insecure).unwrap_err();
        assert_eq!(error.code(), "entry_invalid");
        assert!(error.to_string().contains("https"), "{error}");
    }

    #[test]
    fn an_entry_that_blocks_its_own_version_is_refused() {
        let document = snapshot_with(
            2,
            r#",
    "blockedVersions": ["1.2.3"]"#,
        );
        assert_eq!(install(&document).unwrap_err().code(), "entry_invalid");
    }

    #[test]
    fn an_entry_with_no_platform_or_no_capability_is_refused() {
        let no_platform = snapshot_with(2, "").replace(
            r#""platforms": ["darwin-aarch64", "linux-x86_64"],"#,
            r#""platforms": [],"#,
        );
        assert_eq!(install(&no_platform).unwrap_err().code(), "entry_invalid");

        let no_capability = snapshot_with(2, "").replace(
            r#""capabilities": ["messages", "streaming"],"#,
            r#""capabilities": [],"#,
        );
        let error = install(&no_capability).unwrap_err();
        assert_eq!(error.code(), "entry_invalid");
        assert!(
            error
                .to_string()
                .contains("nothing can be checked against it"),
            "{error}"
        );
    }

    #[test]
    fn every_refusal_condition_has_its_own_code() {
        let codes = [
            CatalogError::TooLarge { bytes: 1 },
            CatalogError::SignatureRejected,
            CatalogError::UnknownKey { key_id: "k".into() },
            CatalogError::MalformedSignature,
            CatalogError::Unreadable { reason: "r".into() },
            CatalogError::UnsupportedSchema {
                found: 2,
                supported: 1,
            },
            CatalogError::NotNewer {
                installed: 2,
                offered: 1,
            },
            CatalogError::BridgeVersionUnsupported {
                required: "9".into(),
                running: "0".into(),
            },
            CatalogError::EntryInvalid {
                agent: "a".into(),
                reason: "r".into(),
            },
            CatalogError::CacheUnwritable { reason: "r".into() },
        ]
        .map(|error| error.code());
        let mut unique = codes.to_vec();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(
            unique.len(),
            codes.len(),
            "codes must be distinct: {codes:?}"
        );
    }

    #[test]
    fn an_oversized_document_is_refused_before_anything_reads_it() {
        let huge = vec![b'x'; MAX_SNAPSHOT_BYTES + 1];
        let error = bundled()
            .install_snapshot(
                SignedSnapshot {
                    document: &huge,
                    key_id: "test-key",
                    signature: &[0u8; 64],
                },
                &trust(),
                BRIDGE,
            )
            .unwrap_err();
        assert_eq!(error.code(), "snapshot_too_large");
    }

    fn module_source() -> &'static str {
        include_str!("verified_catalog.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("split always yields a first part")
    }

    #[test]
    fn upstream_registry_entries_cannot_become_verified_entries() {
        let source = module_source();
        for forbidden in [
            "RegistryAgent",
            "acp_registry::RegistryAgent",
            "from_registry",
            "impl From<crate::acp_registry",
        ] {
            assert!(
                !source.contains(forbidden),
                "{forbidden:?} appears in the catalog: upstream publication must not \
                 be able to produce a Bridge Verified entry"
            );
        }
        assert!(source.contains("acp_registry::PlatformTarget"));
    }

    fn catalog_store() -> (CatalogStore, tempfile::TempDir) {
        let directory = tempfile::tempdir().unwrap();
        (
            CatalogStore::new(directory.path().join("catalog")),
            directory,
        )
    }

    #[test]
    fn a_cached_snapshot_survives_a_restart_and_is_verified_again_on_the_way_back() {
        let (store, _guard) = catalog_store();

        let first = store.load(&trust(), BRIDGE).unwrap();
        assert!(first.catalog.provenance().bundled);
        assert!(
            first.cache_rejected.is_none(),
            "an absent cache is not a refusal"
        );

        let document = snapshot_with(2, "");
        let signature = sign(&document);
        let installed = store
            .install(
                &first.catalog,
                offered(&document, &signature),
                &trust(),
                BRIDGE,
            )
            .unwrap();
        assert_eq!(installed.generation(), 2);

        let reloaded = store.load(&trust(), BRIDGE).unwrap();
        assert!(reloaded.cache_rejected.is_none());
        assert_eq!(reloaded.catalog.generation(), 2);
        assert!(!reloaded.catalog.provenance().bundled);
        assert_eq!(
            reloaded.catalog.provenance().installed_at,
            installed.provenance().installed_at,
            "installed_at records the install, not the re-read"
        );
        assert_eq!(
            reloaded.catalog.provenance().document_sha256,
            sha256_hex(&document)
        );

        assert_eq!(
            std::fs::read(store.root().join(SNAPSHOT_FILE)).unwrap(),
            document.as_bytes(),
            "the cache must store what was verified, not a re-serialization of the parse"
        );
    }

    #[test]
    fn a_tampered_cache_loses_to_the_bootstrap_and_says_why() {
        let (store, _guard) = catalog_store();
        let document = snapshot_with(2, "");
        let signature = sign(&document);
        let bootstrap = store.load(&trust(), BRIDGE).unwrap().catalog;
        store
            .install(&bootstrap, offered(&document, &signature), &trust(), BRIDGE)
            .unwrap();

        let tampered = document.replace("evidence-0001", "evidence-0002");
        assert_ne!(tampered, document);
        std::fs::write(store.root().join(SNAPSHOT_FILE), &tampered).unwrap();

        let outcome = store.load(&trust(), BRIDGE).unwrap();
        assert!(
            outcome.catalog.provenance().bundled,
            "a tampered cache must lose to the bootstrap"
        );
        assert_eq!(
            outcome.cache_rejected.unwrap().code(),
            "signature_rejected",
            "and the refusal is reported rather than swallowed"
        );
    }

    #[test]
    fn a_torn_or_unreadable_cache_still_leaves_bridge_with_a_catalog() {
        let (store, _guard) = catalog_store();
        let document = snapshot_with(2, "");
        let signature = sign(&document);
        let bootstrap = store.load(&trust(), BRIDGE).unwrap().catalog;
        store
            .install(&bootstrap, offered(&document, &signature), &trust(), BRIDGE)
            .unwrap();
        std::fs::write(store.root().join(SIGNATURE_FILE), b"}{ truncated").unwrap();

        let outcome = store.load(&trust(), BRIDGE).unwrap();
        assert!(outcome.catalog.provenance().bundled);
        assert_eq!(
            outcome.cache_rejected.unwrap().code(),
            "snapshot_unreadable"
        );

        let (store, _guard) = catalog_store();
        std::fs::create_dir_all(store.root()).unwrap();
        std::fs::write(store.root().join(SNAPSHOT_FILE), &document).unwrap();
        let outcome = store.load(&trust(), BRIDGE).unwrap();
        assert!(
            outcome.catalog.provenance().bundled,
            "half a cache is not a cache"
        );
    }

    #[test]
    fn a_cache_this_build_no_longer_accepts_is_dropped_rather_than_served() {
        let (store, _guard) = catalog_store();
        let document = snapshot_with(2, "");
        let signature = sign(&document);
        let bootstrap = store.load(&trust(), BRIDGE).unwrap().catalog;
        store
            .install(&bootstrap, offered(&document, &signature), &trust(), BRIDGE)
            .unwrap();

        let outcome = store.load(&TrustRoot::production(), BRIDGE).unwrap();
        assert!(outcome.catalog.provenance().bundled);
        assert_eq!(outcome.cache_rejected.unwrap().code(), "unknown_key");

        let (store, _guard) = catalog_store();
        let document = snapshot_with(2, "").replace(
            r#""minimumBridgeVersion": "0.1.0",
    "verification""#,
            r#""minimumBridgeVersion": "0.5.0",
    "verification""#,
        );
        let signature = sign(&document);
        let bootstrap = store.load(&trust(), "0.9.0").unwrap().catalog;
        store
            .install(
                &bootstrap,
                offered(&document, &signature),
                &trust(),
                "0.9.0",
            )
            .unwrap();
        assert_eq!(
            store.load(&trust(), "0.9.0").unwrap().catalog.generation(),
            2
        );

        let outcome = store.load(&trust(), "0.2.0").unwrap();
        assert!(outcome.catalog.provenance().bundled);
        assert_eq!(outcome.cache_rejected.unwrap().code(), "entry_invalid");
    }

    #[test]
    fn a_refused_snapshot_never_touches_the_cache() {
        let (store, _guard) = catalog_store();
        let good = snapshot_with(2, "");
        let signature = sign(&good);
        let bootstrap = store.load(&trust(), BRIDGE).unwrap().catalog;
        let installed = store
            .install(&bootstrap, offered(&good, &signature), &trust(), BRIDGE)
            .unwrap();

        let bad = document(
            3,
            &[entry("later", "").replace(r#""status": "verified""#, r#""status": "failed""#)],
        );
        let bad_signature = sign(&bad);
        let error = store
            .install(&installed, offered(&bad, &bad_signature), &trust(), BRIDGE)
            .unwrap_err();
        assert_eq!(error.code(), "entry_invalid");

        let reloaded = store.load(&trust(), BRIDGE).unwrap();
        assert_eq!(reloaded.catalog.generation(), 2);
        assert_eq!(
            std::fs::read(store.root().join(SNAPSHOT_FILE)).unwrap(),
            good.as_bytes()
        );
    }

    #[test]
    fn no_catalog_type_can_carry_an_executable_or_a_credential() {
        let source = module_source();
        let fields: Vec<&str> = source
            .lines()
            .map(str::trim)
            .filter(|line| line.starts_with("pub ") && line.contains(':') && line.ends_with(','))
            .filter_map(|line| line.trim_start_matches("pub ").split(':').next())
            .collect();
        assert!(
            fields.len() > 15,
            "expected the catalog's fields, found {fields:?}"
        );
        for field in &fields {
            for forbidden in [
                "command",
                "argv",
                "args",
                "script",
                "shell",
                "exec",
                "interpreter",
                "binary",
                "token",
                "secret",
                "password",
                "credential",
                "api_key",
            ] {
                assert!(
                    !field.contains(forbidden),
                    "field {field:?} could carry {forbidden:?}; executable behaviour and \
                     credentials must never arrive as catalog data"
                );
            }
        }
    }
}
