//! An organization's policy, as `GET /v1/me` lists it on the organization's
//! own owner, and what it means on this device.
//!
//! The cloud enforces it; the device follows it so nothing is gathered,
//! queued or sent that would only be refused, and so the Account page can
//! say why a switch is off. It governs a person's own owner only when the
//! organization manages them; a guest's own owner is never governed.

use serde::{Deserialize, Deserializer, Serialize};

/// Agent telemetry levels: 0 Off, 1 Usage, 2 Activity, 3 Prompts, 4
/// Transcripts. Each records everything below it.
pub const TELEMETRY_OFF: u8 = 0;
pub const TELEMETRY_USAGE: u8 = 1;
pub const TELEMETRY_ACTIVITY: u8 = 2;
pub const TELEMETRY_PROMPTS: u8 = 3;
pub const TELEMETRY_TRANSCRIPTS: u8 = 4;

/// A value Bridge Cloud sent that this build cannot read is treated as
/// absent, never as a reason to fail the whole `/v1/me`.
fn lenient<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: serde::de::DeserializeOwned,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(value).ok())
}

/// Levels 2 to 4 apply only in these repositories; `None` is every one.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct TelemetryScope {
    #[serde(default)]
    pub repositories: Option<Vec<String>>,
}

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
    /// How much of a managed person's agent work the organization records.
    #[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]
    pub telemetry_level: Option<u8>,
    #[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]
    pub telemetry_scope: Option<TelemetryScope>,
    #[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]
    pub telemetry_member_visibility: Option<String>,
    #[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]
    pub telemetry_content_readers: Option<String>,
    #[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]
    pub telemetry_retention_days: Option<u32>,
}

/// What `/v1/me` says the organization records of this person, on its own
/// owner: the organization's level after their teams' ceilings, 0 for a guest.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub(crate) struct OwnerTelemetry {
    #[serde(default, deserialize_with = "lenient")]
    pub level: Option<u8>,
    #[serde(default, deserialize_with = "lenient")]
    pub repositories: Option<Vec<String>>,
}

/// What may be recorded of the signed-in person's agent work on this Mac.
/// The collector (TD3) asks [`EffectiveTelemetry::records`] before anything
/// enters its outbox.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EffectiveTelemetry {
    /// The organization that manages the person; `None` when none does.
    pub org_id: Option<String>,
    pub org_name: Option<String>,
    /// 0 (Off) to 4 (Transcripts).
    pub level: u8,
    /// `owner/name` patterns levels 2 to 4 apply in; `None` is every one.
    pub repositories: Option<Vec<String>>,
}

impl EffectiveTelemetry {
    /// Nothing is recorded.
    pub fn off() -> Self {
        Self::default()
    }

    /// The level `/v1/me` gave, never above the organization policy's own
    /// level, and Off when either is missing or unreadable.
    pub(crate) fn from_cloud(org_id: &str, org_name: &str, policy: &OrgPolicy, owner: Option<&OwnerTelemetry>) -> Self {
        let cap = policy.telemetry_level.filter(|level| *level <= TELEMETRY_TRANSCRIPTS).unwrap_or(TELEMETRY_OFF);
        let given = owner.and_then(|telemetry| telemetry.level).filter(|level| *level <= TELEMETRY_TRANSCRIPTS).unwrap_or(TELEMETRY_OFF);
        Self {
            org_id: Some(org_id.to_owned()),
            org_name: Some(org_name.to_owned()),
            level: given.min(cap),
            repositories: owner.and_then(|telemetry| telemetry.repositories.clone()),
        }
    }

    /// Whether something that needs `level` may be recorded from
    /// `repository` (`owner/name`). Usage is never limited by repository.
    pub fn records(&self, level: u8, repository: Option<&str>) -> bool {
        if level == TELEMETRY_OFF || level > self.level {
            return false;
        }
        level < TELEMETRY_ACTIVITY || repository_matches(self.repositories.as_deref(), repository)
    }
}

/// Whether `repository` (`owner/name`, any case) falls in `globs`. `None`
/// takes every repository; a missing repository is in no list. `*` matches
/// within one side of the `/`, as the cloud matches.
pub fn repository_matches(globs: Option<&[String]>, repository: Option<&str>) -> bool {
    let Some(globs) = globs else { return true };
    let Some(repository) = repository else { return false };
    let repository = repository.to_lowercase();
    let Some((owner, name)) = repository.split_once('/') else { return false };
    if name.contains('/') {
        return false;
    }
    globs.iter().any(|glob| {
        let glob = glob.to_lowercase();
        match glob.split_once('/') {
            Some((glob_owner, glob_name)) if !glob_name.contains('/') => {
                side_matches(glob_owner.as_bytes(), owner.as_bytes()) && side_matches(glob_name.as_bytes(), name.as_bytes())
            }
            _ => false,
        }
    })
}

/// `*` matches any run of bytes; everything else matches itself.
fn side_matches(pattern: &[u8], text: &[u8]) -> bool {
    let (mut p, mut t) = (0, 0);
    let mut star: Option<(usize, usize)> = None;
    while t < text.len() {
        if p < pattern.len() && pattern[p] == b'*' {
            star = Some((p, t));
            p += 1;
        } else if p < pattern.len() && pattern[p] == text[t] {
            p += 1;
            t += 1;
        } else if let Some((star_p, star_t)) = star {
            p = star_p + 1;
            t = star_t + 1;
            star = Some((star_p, star_t + 1));
        } else {
            return false;
        }
    }
    pattern[p..].iter().all(|byte| *byte == b'*')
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

/// What may be recorded of the signed-in person's agent work, as the last
/// pass learned it. Off when nobody is signed in, no organization manages
/// them, or no pass has read it yet. Reads local state only.
pub fn effective_telemetry(core: &crate::runtime::BridgeCore) -> Result<EffectiveTelemetry, crate::BridgeError> {
    let db = core.try_db()?;
    effective_telemetry_in(&db)
}

/// [`effective_telemetry`] on any connection, such as a read connection, so
/// a reader never waits for the writer.
pub(crate) fn effective_telemetry_in(db: &rusqlite::Connection) -> Result<EffectiveTelemetry, crate::BridgeError> {
    let Some(person) = crate::bridge_account::stored_user(db)? else { return Ok(EffectiveTelemetry::off()) };
    Ok(super::store::telemetry_row(db, &person.id)?.map_or_else(EffectiveTelemetry::off, |row| row.telemetry))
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
    use super::{repository_matches, EffectiveTelemetry, OrgPolicy, OwnerTelemetry};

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

    #[test]
    fn reads_the_telemetry_keys_and_treats_garbage_as_absent() {
        let read = policy(serde_json::json!({
            "telemetry_level": 3, "telemetry_scope": { "repositories": ["acme/*"] },
            "telemetry_member_visibility": "team_totals", "telemetry_content_readers": "org_admins",
            "telemetry_retention_days": 180,
        }));
        assert_eq!(read.telemetry_level, Some(3));
        assert_eq!(read.telemetry_scope.clone().and_then(|scope| scope.repositories), Some(vec!["acme/*".to_owned()]));
        assert_eq!(read.telemetry_member_visibility.as_deref(), Some("team_totals"));
        assert_eq!(read.telemetry_retention_days, Some(180));
        let garbage = policy(serde_json::json!({
            "telemetry_level": "3", "telemetry_scope": "acme/*", "telemetry_retention_days": -1, "collections_allowed": ["memory"],
        }));
        assert_eq!((garbage.telemetry_level, garbage.telemetry_scope.clone(), garbage.telemetry_retention_days), (None, None, None));
        assert!(garbage.allows("memory"), "the rest of the policy still reads");
        // What is stored locally reads back the same.
        let stored: OrgPolicy = serde_json::from_str(&serde_json::to_string(&read).unwrap()).unwrap();
        assert_eq!(stored.telemetry_level, Some(3));
    }

    #[test]
    fn repository_globs_match_like_the_cloud() {
        let globs = |list: &[&str]| list.iter().map(|glob| (*glob).to_owned()).collect::<Vec<_>>();
        let cases: &[(&[&str], Option<&str>, bool)] = &[
            (&["acme/*"], Some("Acme/API"), true),
            (&["acme/*"], Some("acme-labs/api"), false),
            (&["acme/*"], Some("acme/api/extra"), false),
            (&["*/api"], Some("anyone/api"), true),
            (&["*/api"], Some("anyone/api-v2"), false),
            (&["acme/api-*"], Some("acme/api-v2"), true),
            (&["acme/a.b"], Some("acme/aXb"), false),
            (&["acme/a.b"], Some("acme/a.b"), true),
            (&["other/*", "acme/web"], Some("acme/web"), true),
            (&["a*b*c/x"], Some("aXXbYYc/x"), true),
            (&["a*b*c/x"], Some("aXXbYY/x"), false),
            (&[], Some("acme/api"), false),
            (&["*/*"], None, false),
            (&["*/*"], Some("no-slash"), false),
        ];
        for (list, repo, expected) in cases {
            assert_eq!(repository_matches(Some(&globs(list)), *repo), *expected, "{list:?} vs {repo:?}");
        }
        assert!(repository_matches(None, Some("acme/api")));
        assert!(repository_matches(None, None));
    }

    #[test]
    fn the_effective_level_is_what_the_cloud_gave_capped_by_the_policy() {
        let at = |level: u8| policy(serde_json::json!({ "telemetry_level": level }));
        let given = |level: u8| OwnerTelemetry { level: Some(level), repositories: Some(vec!["acme/*".into()]) };
        assert_eq!(EffectiveTelemetry::from_cloud("org_1", "Acme", &at(3), Some(&given(1))).level, 1);
        assert_eq!(EffectiveTelemetry::from_cloud("org_1", "Acme", &at(1), Some(&given(4))).level, 1, "never above the policy");
        assert_eq!(EffectiveTelemetry::from_cloud("org_1", "Acme", &at(3), None).level, 0, "an older cloud sends nothing: Off");
        assert_eq!(EffectiveTelemetry::from_cloud("org_1", "Acme", &OrgPolicy::default(), Some(&given(2))).level, 0);
        assert_eq!(EffectiveTelemetry::from_cloud("org_1", "Acme", &at(9), Some(&given(9))).level, 0, "unknown levels read as Off");
    }

    #[test]
    fn records_only_up_to_the_level_and_activity_only_in_scope() {
        let scoped = EffectiveTelemetry { level: 3, repositories: Some(vec!["acme/*".into()]), ..EffectiveTelemetry::off() };
        assert!(scoped.records(1, Some("other/repo")), "usage is never scoped");
        assert!(scoped.records(1, None));
        assert!(scoped.records(3, Some("acme/api")));
        assert!(!scoped.records(2, Some("other/repo")));
        assert!(!scoped.records(2, None));
        assert!(!scoped.records(4, Some("acme/api")), "above the level");
        assert!(!scoped.records(0, Some("acme/api")));
        assert!(!EffectiveTelemetry::off().records(1, None));
    }
}
