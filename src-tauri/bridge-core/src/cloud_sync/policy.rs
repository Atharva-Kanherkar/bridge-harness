//! An organization's policy, as `GET /v1/me` lists it on the organization's
//! own owner, and what it means on this device.
//!
//! The cloud enforces it; the device follows it so nothing is gathered,
//! queued or sent that would only be refused, and so the Account page can
//! say why a switch is off. It governs a person's own owner only when the
//! organization manages them; a guest's own owner is never governed.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct OrgPolicy {
    /// Collections that may sync into the organization's owners; `None`
    /// allows all.
    #[serde(default)]
    pub collections_allowed: Option<Vec<String>>,
    /// `off` keeps `memory` out of a managed person's own owner.
    #[serde(default)]
    pub about_me_memory: Option<String>,
    /// `off` keeps everything out of a managed person's own owner.
    #[serde(default)]
    pub personal_sync: Option<String>,
    /// Days Factory evidence is kept (30, 90 or 365).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_retention_days: Option<u32>,
    /// The locked Factory rules, read strictly by `factory::org_policy` so a
    /// rule this build does not know refuses runs instead of being skipped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub factory: Option<serde_json::Value>,
}

impl OrgPolicy {
    /// Whether the organization lets `collection` sync into its owners.
    pub fn allows(&self, collection: &str) -> bool {
        self.collections_allowed.as_ref().is_none_or(|allowed| allowed.iter().any(|name| name == collection))
    }

    /// Whether it keeps `collection` out of the own owner of a person it manages.
    pub fn blocks_personal(&self, collection: &str) -> bool {
        self.personal_sync.as_deref() == Some("off")
            || !self.allows(collection)
            || (collection == "memory" && self.about_me_memory.as_deref() == Some("off"))
    }
}

/// Why a switch the managing organization holds off cannot be turned on.
pub(crate) fn held_by(org_name: &str) -> String {
    format!("Set by {org_name}, which manages this account.")
}

/// Why a taste rule cannot be shared into, or edited in, an organization.
pub(crate) fn taste_rules_not_allowed(org_name: &str) -> String {
    format!("{org_name} does not allow sharing taste rules.")
}

#[cfg(test)]
mod tests {
    use super::OrgPolicy;

    fn policy(json: serde_json::Value) -> OrgPolicy {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn a_missing_policy_allows_everything_and_reads_the_cloud_shape() {
        let open = OrgPolicy::default();
        assert!(open.allows("memory") && !open.blocks_personal("memory"));
        let read = policy(serde_json::json!({
            "version": 1, "collections_allowed": ["taste_rule"], "about_me_memory": "allowed",
            "personal_sync": "allowed", "share_needs_team_admin": true,
        }));
        assert!(read.allows("taste_rule") && !read.allows("memory"));
        assert!(read.blocks_personal("memory") && !read.blocks_personal("taste_rule"));
    }

    #[test]
    fn personal_sync_off_blocks_every_collection_and_about_me_memory_only_memory() {
        let off = policy(serde_json::json!({ "personal_sync": "off" }));
        assert!(off.allows("settings") && off.blocks_personal("settings"));
        let no_memory = policy(serde_json::json!({ "about_me_memory": "off" }));
        assert!(no_memory.blocks_personal("memory"));
        assert!(!no_memory.blocks_personal("taste_rule"));
        assert!(no_memory.allows("memory"), "teams still take memory");
    }
}
