//! Artifacts: notes pages shared with people, teams, an organization or the
//! web (epic #1455, design in `docs/artifacts.md`).
//!
//! This is the contract slice. Every `artifacts/*` method is wired end to end
//! through `api`, `bridged` and the Tauri shell, and every one answers
//! [`ArtifactError::NotAvailable`] until the slice that owns its behavior
//! lands. The error keeps its own protocol code (3100 to 3104) and carries a
//! typed [`wire::ArtifactErrorDetail`] so a client branches on data, never on
//! message text.

use std::error::Error;
use std::fmt;

use bridge_protocol::messages as wire;

use crate::BridgeError;

/// Why an artifact operation was refused.
#[derive(Debug)]
pub enum ArtifactError {
    /// This build, or this Bridge Cloud, cannot do it yet.
    NotAvailable { method: &'static str },
    /// The write was based on an older revision of the shared page.
    Stale { current_rev: u64 },
    /// A per-owner quota refused it.
    QuotaExceeded { resource: wire::ArtifactQuotaResource, limit: u64, used: u64 },
    /// The organization's policy refused it. `reason` is a stable code.
    PolicyRefused { reason: String },
    /// An organization admin took the artifact down.
    TakedownActive { reason: String },
    /// An interactive block's `ifRev` no longer matched (A9).
    StorageConflict { current_rev: u64, current_value: Option<String> },
    /// The page keeps no block state: it is not synced with Bridge Cloud.
    PageNotSynced,
    /// A runtime failure underneath, keeping its own code.
    Runtime(BridgeError),
}

impl ArtifactError {
    /// The typed detail a client reads from the error's `data`. `None` for a
    /// runtime failure, which is not an artifact condition.
    pub fn detail(&self) -> Option<wire::ArtifactErrorDetail> {
        Some(match self {
            Self::NotAvailable { .. } => wire::ArtifactErrorDetail::NotAvailable,
            Self::Stale { current_rev } => wire::ArtifactErrorDetail::Stale { current_rev: *current_rev },
            Self::QuotaExceeded { resource, limit, used } => {
                wire::ArtifactErrorDetail::QuotaExceeded { resource: *resource, limit: *limit, used: *used }
            }
            Self::PolicyRefused { reason } => wire::ArtifactErrorDetail::PolicyRefused { reason: reason.clone() },
            Self::TakedownActive { reason } => wire::ArtifactErrorDetail::TakedownActive { reason: reason.clone() },
            Self::StorageConflict { current_rev, current_value } => {
                wire::ArtifactErrorDetail::StorageConflict { current_rev: *current_rev, current_value: current_value.clone() }
            }
            Self::PageNotSynced => wire::ArtifactErrorDetail::NotAvailable,
            Self::Runtime(_) => return None,
        })
    }
}

/// Bytes in the largest unit that reads as at least one, promoting at rounded unit boundaries.
pub(crate) fn size_text(bytes: u64) -> String {
    if bytes < 1024 {
        return if bytes == 1 { "1 byte".to_owned() } else { format!("{bytes} bytes") };
    }
    let units = ["KB", "MB", "GB"];
    let mut value = bytes as f64 / 1024.0;
    let mut index = 0;
    while index + 1 < units.len() && (value * 10.0).round() >= 10_240.0 {
        value /= 1024.0;
        index += 1;
    }
    let tenths = (value * 10.0).round() as u64;
    if tenths.is_multiple_of(10) {
        format!("{} {}", tenths / 10, units[index])
    } else {
        format!("{:.1} {}", tenths as f64 / 10.0, units[index])
    }
}

impl fmt::Display for ArtifactError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotAvailable { method } => {
                write!(formatter, "Shared pages are not available in this version of Bridge yet ({method}).")
            }
            Self::Stale { current_rev } => write!(
                formatter,
                "This shared page changed since it was read (now at revision {current_rev}). Read it again and retry."
            ),
            Self::QuotaExceeded { resource: wire::ArtifactQuotaResource::Artifacts, limit, .. } => {
                write!(formatter, "Shared pages are at their limit of {limit}. Delete one to share another.")
            }
            Self::QuotaExceeded { resource: wire::ArtifactQuotaResource::TotalBytes, limit, used } => write!(
                formatter,
                "Storage for shared pages is full ({} of {}). Delete shared pages or old versions to make room.",
                size_text(*used),
                size_text(*limit)
            ),
            Self::QuotaExceeded { resource: wire::ArtifactQuotaResource::PendingUploads, .. } => {
                write!(formatter, "Too many images are still uploading. Wait a few minutes and try again.")
            }
            Self::QuotaExceeded { resource, limit, used } => {
                let resource = serde_json::to_value(resource).ok().and_then(|value| value.as_str().map(str::to_owned));
                write!(formatter, "The {} quota is full ({used} of {limit}).", resource.unwrap_or_default().replace('_', " "))
            }
            Self::PolicyRefused { reason } => match reason.as_str() {
                "policy_artifacts_off" => write!(formatter, "Your organization has turned off publishing and sharing pages."),
                "policy_audience_public_link" => write!(formatter, "Your organization does not allow public links to pages."),
                "policy_audience_team" => write!(formatter, "Your organization does not allow sharing pages with teams."),
                "policy_audience_organization" => {
                    write!(formatter, "Your organization does not allow sharing pages with the whole organization.")
                }
                "policy_audience_people" => write!(formatter, "Your organization does not allow sharing pages with individual people."),
                "policy_people_outside_org" => {
                    write!(formatter, "Your organization does not allow sharing pages with people outside it.")
                }
                "storage_write_refused" => {
                    write!(formatter, "Only people who can comment on this page can change what everyone sees in its blocks.")
                }
                _ => write!(formatter, "Your organization's policy does not allow this for shared pages ({reason})."),
            },
            Self::TakedownActive { reason } => {
                write!(formatter, "An organization admin took this page down: {reason}")
            }
            Self::StorageConflict { current_rev, .. } => {
                write!(formatter, "This block's value changed since it was read (now at revision {current_rev}).")
            }
            Self::PageNotSynced => write!(
                formatter,
                "Blocks keep their state on pages synced with Bridge Cloud. Turn on Notes sync for this page's space first."
            ),
            Self::Runtime(error) => write!(formatter, "{error}"),
        }
    }
}

impl Error for ArtifactError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Runtime(error) => Some(error),
            _ => None,
        }
    }
}

impl From<BridgeError> for ArtifactError {
    fn from(error: BridgeError) -> Self {
        Self::Runtime(error)
    }
}

impl From<&ArtifactError> for bridge_protocol::ErrorCode {
    /// Exhaustive on purpose: a new condition fails to compile here until the
    /// protocol assigns it a stable code.
    fn from(error: &ArtifactError) -> Self {
        use bridge_protocol::ErrorCode;
        match error {
            ArtifactError::NotAvailable { .. } => ErrorCode::ArtifactNotAvailable,
            ArtifactError::Stale { .. } => ErrorCode::ArtifactStale,
            ArtifactError::QuotaExceeded { .. } => ErrorCode::ArtifactQuotaExceeded,
            ArtifactError::PolicyRefused { .. } => ErrorCode::ArtifactPolicyRefused,
            ArtifactError::TakedownActive { .. } => ErrorCode::ArtifactTakedownActive,
            ArtifactError::StorageConflict { .. } => ErrorCode::ArtifactStale,
            ArtifactError::PageNotSynced => ErrorCode::ArtifactNotAvailable,
            ArtifactError::Runtime(error) => ErrorCode::from(error),
        }
    }
}

/// Tauri serializes a command error by `Serialize`: the code, its name, the
/// message and the typed detail travel together, the same shape `bridged`
/// puts in a JSON-RPC error.
impl serde::Serialize for ArtifactError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let code = bridge_protocol::ErrorCode::from(self);
        let mut state = serializer.serialize_struct("ArtifactError", 4)?;
        state.serialize_field("code", &code.code())?;
        state.serialize_field("kind", code.name())?;
        state.serialize_field("message", &self.to_string())?;
        state.serialize_field("data", &self.detail())?;
        state.end()
    }
}

pub type Result<T> = std::result::Result<T, ArtifactError>;

/// The answer of a method whose slice has not landed.
pub fn not_available<T>(method: bridge_protocol::MethodName) -> Result<T> {
    Err(ArtifactError::NotAvailable { method: method.as_str() })
}

#[cfg(test)]
mod tests {
    use super::*;
    use bridge_protocol::ErrorCode;
    use serde_json::json;

    #[test]
    fn every_condition_keeps_its_own_code_and_detail() {
        let cases = [
            (ArtifactError::NotAvailable { method: "artifacts/get_artifact" }, 3100, json!({"kind": "not_available"})),
            (ArtifactError::Stale { current_rev: 9 }, 3101, json!({"kind": "stale", "currentRev": 9})),
            (
                ArtifactError::QuotaExceeded { resource: wire::ArtifactQuotaResource::Artifacts, limit: 100, used: 100 },
                3102,
                json!({"kind": "quota_exceeded", "resource": "artifacts", "limit": 100, "used": 100}),
            ),
            (
                ArtifactError::PolicyRefused { reason: "public_link_disabled".into() },
                3103,
                json!({"kind": "policy_refused", "reason": "public_link_disabled"}),
            ),
            (
                ArtifactError::TakedownActive { reason: "phishing".into() },
                3104,
                json!({"kind": "takedown_active", "reason": "phishing"}),
            ),
            (
                ArtifactError::StorageConflict { current_rev: 4, current_value: Some("7".into()) },
                3101,
                json!({"kind": "storage_conflict", "currentRev": 4, "currentValue": "7"}),
            ),
            (
                ArtifactError::StorageConflict { current_rev: 0, current_value: None },
                3101,
                json!({"kind": "storage_conflict", "currentRev": 0, "currentValue": null}),
            ),
            (ArtifactError::PageNotSynced, 3100, json!({"kind": "not_available"})),
            (
                ArtifactError::QuotaExceeded { resource: wire::ArtifactQuotaResource::PersonalBytes, limit: 524_288, used: 524_000 },
                3102,
                json!({"kind": "quota_exceeded", "resource": "personal_bytes", "limit": 524_288, "used": 524_000}),
            ),
        ];
        for (error, code, detail) in cases {
            assert_eq!(ErrorCode::from(&error).code(), code, "{error}");
            assert_eq!(serde_json::to_value(error.detail()).unwrap(), detail);
            let serialized = serde_json::to_value(&error).unwrap();
            assert_eq!(serialized["code"], code);
            assert_eq!(serialized["data"], detail);
            assert_eq!(serialized["message"], error.to_string());
        }
    }

    #[test]
    fn a_runtime_failure_keeps_the_runtime_code_and_no_detail() {
        let error = ArtifactError::from(BridgeError::Invalid("bad id".into()));
        assert_eq!(ErrorCode::from(&error), ErrorCode::Invalid);
        assert_eq!(error.detail(), None);
        assert_eq!(serde_json::to_value(&error).unwrap()["data"], serde_json::Value::Null);
        assert!(error.source().is_some());
    }

    #[test]
    fn messages_name_the_condition_in_plain_words() {
        let quota = ArtifactError::QuotaExceeded { resource: wire::ArtifactQuotaResource::StorageKeys, limit: 10, used: 12 };
        assert_eq!(quota.to_string(), "The storage keys quota is full (12 of 10).");
        let bytes = ArtifactError::QuotaExceeded { resource: wire::ArtifactQuotaResource::TotalBytes, limit: 512 << 20, used: (512 << 20) - (1 << 19) };
        assert_eq!(bytes.to_string(), "Storage for shared pages is full (511.5 MB of 512 MB). Delete shared pages or old versions to make room.");
        let pages = ArtifactError::QuotaExceeded { resource: wire::ArtifactQuotaResource::Artifacts, limit: 200, used: 200 };
        assert_eq!(pages.to_string(), "Shared pages are at their limit of 200. Delete one to share another.");
        assert_eq!(size_text(5 << 30), "5 GB");
        assert_eq!(size_text(100), "100 bytes");
        assert_eq!(size_text(1), "1 byte");
        assert_eq!(size_text((1 << 20) - 1), "1 MB");
        assert_eq!(size_text((512 << 20) - 1), "512 MB");
        let missing = not_available::<()>(bridge_protocol::MethodName::ShareArtifact).unwrap_err();
        assert!(missing.to_string().contains("artifacts/share_artifact"), "{missing}");
        let outside = ArtifactError::PolicyRefused { reason: "policy_people_outside_org".into() };
        assert_eq!(outside.to_string(), "Your organization does not allow sharing pages with people outside it.");
        let unknown = ArtifactError::PolicyRefused { reason: "policy_new_rule".into() };
        assert!(unknown.to_string().contains("policy_new_rule"), "{unknown}");
    }
}
