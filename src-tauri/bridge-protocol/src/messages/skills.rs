//! The skills domain: Agent Skills installed into each harness's skill root.
//! Changes are previewed first and executed against a confirmation id, so the
//! operator approves exactly what runs.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// Whose skill root a skill is installed into. Mirrors
/// `bridge_core::skill_marketplace::SkillProvider`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum SkillProvider {
    Codex,
    Claude,
    OpenCode,
}

/// What to do to a skill. Mirrors
/// `bridge_core::skill_marketplace::SkillAction`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum SkillAction {
    Install,
    Rollback,
    Uninstall,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SkillSuggestionsParams {
    /// Free text describing the capability the operator is looking for.
    pub query: String,
    pub provider: SkillProvider,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreviewSkillChangeParams {
    pub skill_id: String,
    pub action: SkillAction,
    /// Every provider the change applies to.
    pub targets: Vec<SkillProvider>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecuteSkillChangeParams {
    /// The confirmation issued by `skills/preview_skill_change`; it expires,
    /// so an execute is always tied to a preview the operator just saw.
    pub confirmation_id: String,
}

/// The skills a team or organization owner shares in Bridge Cloud.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListSharedSkillsParams {
    pub owner_id: String,
}

/// Preview sharing one of the person's Personal skills with a team or
/// organization: exactly what would upload, and what is left out.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreviewSharedSkillPublishParams {
    /// A Personal skill's id from `skills/skill_catalog` (`personal:<name>`).
    pub skill_id: String,
    pub owner_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PublishSharedSkillParams {
    /// The confirmation `skills/preview_shared_skill_publish` issued. It is
    /// single-use and expires, and the upload is the previewed files.
    pub confirmation_id: String,
}

/// Remove a shared skill from its team or organization page. The cloud
/// allows its author and the people who can write that owner.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoveSharedSkillParams {
    pub owner_id: String,
    pub record_id: String,
}

/// One harness's copy of a shared skill on this Mac.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SharedSkillInstall {
    pub provider: SkillProvider,
    pub installed: bool,
    /// The version Bridge installed, when it did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_version: Option<u32>,
    /// The cloud holds a newer revision than the installed one. Nothing
    /// updates on its own.
    pub update_available: bool,
    pub rollback_available: bool,
    /// Why Bridge will not install it for this harness, such as a personal
    /// skill already using the folder name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked: Option<String>,
}

/// A skill shared on a team or organization page.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SharedSkill {
    /// `shared:<ownerId>:<recordId>`: the id `skills/preview_skill_change`
    /// takes to install, update, roll back or remove it on this Mac.
    pub id: String,
    pub record_id: String,
    pub owner_id: String,
    pub name: String,
    pub slug: String,
    pub description: String,
    pub harnesses: Vec<SkillProvider>,
    pub author_person_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_name: Option<String>,
    /// The signed-in person wrote it.
    pub mine: bool,
    pub version: u32,
    pub rev: u64,
    pub updated_at: String,
    pub file_count: u32,
    pub bytes: u64,
    pub installs: Vec<SharedSkillInstall>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SharedSkillList {
    pub owner_id: String,
    /// The organization's policy turned shared skills off.
    pub disabled: bool,
    pub skills: Vec<SharedSkill>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SharedSkillFileSize {
    pub path: String,
    pub bytes: u64,
}

/// A file in a Personal skill's folder that would not upload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SharedSkillLeftOut {
    pub path: String,
    /// `"hidden"`, `"symlink"`, `"not_text"` or `"unsupported_path"`.
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SharedSkillPublishPreview {
    pub confirmation_id: String,
    pub expires_at: String,
    pub owner_id: String,
    pub name: String,
    pub slug: String,
    pub description: String,
    pub harnesses: Vec<SkillProvider>,
    pub files: Vec<SharedSkillFileSize>,
    pub left_out: Vec<SharedSkillLeftOut>,
    pub bytes: u64,
    /// The version this replaces, when the person already shared this slug
    /// there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaces_version: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SharedSkillFile {
    pub path: String,
    pub text: String,
}

/// What an install preview of a shared skill shows: who wrote it and every
/// file it would write.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SharedSkillDetail {
    pub owner_id: String,
    pub record_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_name: Option<String>,
    pub version: u32,
    pub rev: u64,
    pub files: Vec<SharedSkillFile>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messages::common::round_trip;
    use serde_json::json;

    #[test]
    fn shared_skill_params_round_trip_and_stay_strict() {
        let list = ListSharedSkillsParams { owner_id: "own_team".into() };
        assert_eq!(serde_json::to_value(&list).unwrap(), json!({"ownerId": "own_team"}));
        assert_eq!(round_trip(&list), list);
        let preview = PreviewSharedSkillPublishParams { skill_id: "personal:notes".into(), owner_id: "own_team".into() };
        assert_eq!(serde_json::to_value(&preview).unwrap(), json!({"skillId": "personal:notes", "ownerId": "own_team"}));
        assert_eq!(round_trip(&preview), preview);
        let publish = PublishSharedSkillParams { confirmation_id: "c-1".into() };
        assert_eq!(round_trip(&publish), publish);
        let remove = RemoveSharedSkillParams { owner_id: "own_team".into(), record_id: "skl_1".into() };
        assert_eq!(serde_json::to_value(&remove).unwrap(), json!({"ownerId": "own_team", "recordId": "skl_1"}));
        assert_eq!(round_trip(&remove), remove);

        assert!(serde_json::from_value::<ListSharedSkillsParams>(json!({})).is_err());
        assert!(serde_json::from_value::<ListSharedSkillsParams>(json!({"ownerId": "o", "extra": 1})).is_err());
        assert!(serde_json::from_value::<PreviewSharedSkillPublishParams>(json!({"skillId": "personal:x"})).is_err());
        assert!(serde_json::from_value::<RemoveSharedSkillParams>(json!({"owner_id": "o", "record_id": "r"})).is_err());
    }

    #[test]
    fn a_shared_skill_leaves_out_what_it_does_not_have() {
        let install = SharedSkillInstall {
            provider: SkillProvider::Claude,
            installed: false,
            installed_version: None,
            update_available: false,
            rollback_available: false,
            blocked: None,
        };
        assert_eq!(
            serde_json::to_value(&install).unwrap(),
            json!({"provider": "claude", "installed": false, "updateAvailable": false, "rollbackAvailable": false})
        );
        assert_eq!(round_trip(&install), install);
    }

    #[test]
    fn skill_params_round_trip() {
        let suggestions =
            SkillSuggestionsParams { query: "pdf".into(), provider: SkillProvider::OpenCode };
        assert_eq!(
            serde_json::to_value(&suggestions).unwrap(),
            json!({"query": "pdf", "provider": "opencode"})
        );
        assert_eq!(round_trip(&suggestions), suggestions);

        let preview = PreviewSkillChangeParams {
            skill_id: "make-pdf".into(),
            action: SkillAction::Install,
            targets: vec![SkillProvider::Codex, SkillProvider::Claude],
        };
        assert_eq!(
            serde_json::to_value(&preview).unwrap(),
            json!({"skillId": "make-pdf", "action": "install", "targets": ["codex", "claude"]})
        );
        assert_eq!(round_trip(&preview), preview);

        let execute = ExecuteSkillChangeParams { confirmation_id: "c-1".into() };
        assert_eq!(
            serde_json::to_value(&execute).unwrap(),
            json!({"confirmationId": "c-1"})
        );
        assert_eq!(round_trip(&execute), execute);
    }

    #[test]
    fn skill_params_reject_incomplete_and_unknown_payloads() {
        assert!(serde_json::from_value::<SkillSuggestionsParams>(json!({})).is_err());
        assert!(serde_json::from_value::<SkillSuggestionsParams>(json!({"query": "pdf"})).is_err());
        assert!(
            serde_json::from_value::<SkillSuggestionsParams>(
                json!({"query": "pdf", "provider": "cursor"})
            )
            .is_err(),
            "unknown skill providers must be rejected"
        );
        assert!(serde_json::from_value::<PreviewSkillChangeParams>(
            json!({"skillId": "make-pdf", "action": "install"})
        )
        .is_err());
        assert!(
            serde_json::from_value::<PreviewSkillChangeParams>(
                json!({"skill_id": "make-pdf", "action": "install", "targets": []})
            )
            .is_err(),
            "wire names are camelCase"
        );
        assert!(
            serde_json::from_value::<PreviewSkillChangeParams>(
                json!({"skillId": "make-pdf", "action": "upgrade", "targets": []})
            )
            .is_err(),
            "unknown skill actions must be rejected"
        );
        assert!(serde_json::from_value::<ExecuteSkillChangeParams>(json!({})).is_err());
    }
}
