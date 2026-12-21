//! Team and organization skills over Bridge Cloud (#1483 Part B): list an
//! owner's shared skills, share a Personal skill, remove one, and read one
//! with its files for an install preview. Every call goes out as the
//! signed-in person; the cloud decides who may do what. What happens to the
//! files on this Mac is `skill_marketplace::shared`.

use std::path::Path;
use std::sync::Arc;

use bridge_protocol::messages as wire;
use reqwest::Method;
use serde_json::Value;

use crate::cloud_sync::client::Refusal;
use crate::cloud_sync::insights::{segment, with_signed_in};
use crate::runtime::BridgeCore;
use crate::skill_marketplace::{
    self,
    shared::{self, CloudSkill},
    SkillAction, SkillPreview, SkillProvider,
};
use crate::BridgeError;

const NOT_SET_UP: &str = "Bridge Cloud is not set up in this version of Bridge, so shared skills are not available.";
const SIGN_IN: &str = "Sign in to Bridge to see your team's skills.";
const NOT_A_MEMBER: &str = "You are not a member of that team or organization.";
const NOT_AN_OWNER: &str = "Choose a team or organization you belong to.";
const SIGNED_IN_AS_SOMEONE_ELSE: &str = "Someone else signed in to Bridge since this preview. Preview the share again.";
pub(crate) const TURNED_OFF: &str = "Your organization turned shared skills off.";

fn refusal_message(refusal: &Refusal) -> String {
    match (refusal.status, refusal.code.as_str()) {
        (403, "policy_collections_allowed") => TURNED_OFF.into(),
        (403, "role_required") => "Only the person who shared it or an admin can do that.".into(),
        (404, "skill_not_found") => "That skill was removed from its page.".into(),
        (404, _) => NOT_A_MEMBER.into(),
        (409, "stale") => "The skill changed in Bridge Cloud since your preview. Preview it again.".into(),
        (409, "slug_taken") => "A teammate already shared a skill with that name here. Rename your skill's folder to share yours.".into(),
        (409, "too_many_skills") => "This page already holds 200 skills. Remove one before sharing another.".into(),
        (413, _) | (_, "payload_too_large") => "This skill is larger than 512 KB, so it cannot be shared.".into(),
        (400, "not_shared_owner") => "Skills can be shared only with a team or organization.".into(),
        (400, "slug_immutable") => "A shared skill's folder name cannot change. Remove it and share it again.".into(),
        (400, code) if !code.is_empty() => format!("Bridge Cloud refused the skill ({code})."),
        (status, _) => format!("Bridge Cloud could not answer ({status}). Try again in a moment."),
    }
}

fn owner_segment(owner_id: &str) -> Result<&str, BridgeError> {
    segment(owner_id).ok_or_else(|| BridgeError::Invalid(NOT_AN_OWNER.into()))
}

fn skills_path(owner_id: &str) -> Result<String, BridgeError> {
    Ok(format!("/v1/owners/{}/skills", owner_segment(owner_id)?))
}

fn skill_path(owner_id: &str, record_id: &str) -> Result<String, BridgeError> {
    let record = segment(record_id).ok_or_else(|| BridgeError::Invalid("That shared skill does not exist.".into()))?;
    Ok(format!("{}/{record}", skills_path(owner_id)?))
}

fn parse_skill(value: &Value) -> Result<CloudSkill, BridgeError> {
    serde_json::from_value(value.clone()).map_err(|_| BridgeError::Invalid("Bridge Cloud answered with a skill this Bridge cannot read.".into()))
}

/// An owner's live skills as one person sees them.
struct Listed {
    me: String,
    skills: Vec<CloudSkill>,
    /// The organization turned shared skills off. A member then gets a 403;
    /// an admin still gets the list, to remove skills, with `disabled` set.
    disabled: bool,
}

fn fetch_list(core: &Arc<BridgeCore>, owner_id: &str) -> Result<Listed, BridgeError> {
    let path = skills_path(owner_id)?;
    let (me, answer) = with_signed_in(core, NOT_SET_UP, SIGN_IN, |cloud| (cloud.person_id(), cloud.json(Method::GET, &path, None)))
        .map_err(BridgeError::Invalid)?;
    match answer.map_err(BridgeError::Invalid)? {
        Ok(body) => {
            let skills = body["skills"]
                .as_array()
                .ok_or_else(|| BridgeError::Invalid("Bridge Cloud answered without a list of skills.".into()))?
                .iter()
                .map(parse_skill)
                .collect::<Result<Vec<_>, _>>()?;
            Ok(Listed { me, skills, disabled: body["disabled"].as_bool().unwrap_or(false) })
        }
        Err(refusal) if refusal.status == 403 && refusal.code == "policy_collections_allowed" => {
            Ok(Listed { me, skills: Vec::new(), disabled: true })
        }
        Err(refusal) => Err(BridgeError::Invalid(refusal_message(&refusal))),
    }
}

/// One skill with its files.
fn fetch_one(core: &Arc<BridgeCore>, owner_id: &str, record_id: &str) -> Result<CloudSkill, BridgeError> {
    let path = skill_path(owner_id, record_id)?;
    let answer = with_signed_in(core, NOT_SET_UP, SIGN_IN, |cloud| cloud.json(Method::GET, &path, None)).map_err(BridgeError::Invalid)?;
    match answer.map_err(BridgeError::Invalid)? {
        Ok(body) => {
            let mut skill = parse_skill(&body["skill"])?;
            skill.disabled = body["disabled"].as_bool().unwrap_or(false);
            Ok(skill)
        }
        Err(refusal) => Err(BridgeError::Invalid(refusal_message(&refusal))),
    }
}

pub fn list(core: &Arc<BridgeCore>, owner_id: &str) -> Result<wire::SharedSkillList, BridgeError> {
    list_in(core, owner_id, &crate::api::user_home())
}

pub(crate) fn list_in(core: &Arc<BridgeCore>, owner_id: &str, home: &Path) -> Result<wire::SharedSkillList, BridgeError> {
    let listed = fetch_list(core, owner_id)?;
    Ok(wire::SharedSkillList {
        owner_id: owner_id.to_owned(),
        disabled: listed.disabled,
        skills: listed.skills.iter().map(|skill| shared::view(skill, &listed.me, home, &core.skill_store)).collect(),
    })
}

pub fn preview_publish(core: &Arc<BridgeCore>, params: &wire::PreviewSharedSkillPublishParams) -> Result<wire::SharedSkillPublishPreview, BridgeError> {
    preview_publish_in(core, params, &crate::api::user_home())
}

pub(crate) fn preview_publish_in(
    core: &Arc<BridgeCore>,
    params: &wire::PreviewSharedSkillPublishParams,
    home: &Path,
) -> Result<wire::SharedSkillPublishPreview, BridgeError> {
    owner_segment(&params.owner_id)?;
    let bundle = shared::bundle(&params.skill_id, home, &core.skill_store)?;
    let listed = fetch_list(core, &params.owner_id)?;
    if listed.disabled {
        return Err(BridgeError::Invalid(TURNED_OFF.into()));
    }
    let existing = listed.skills.iter().find(|skill| skill.slug == bundle.slug);
    shared::publish_preview(&params.skill_id, bundle, &params.owner_id, existing, &listed.me, core.skill_consents.as_ref())
}

pub fn publish(core: &Arc<BridgeCore>, confirmation_id: &str) -> Result<wire::SharedSkill, BridgeError> {
    publish_in(core, confirmation_id, &crate::api::user_home())
}

pub(crate) fn publish_in(core: &Arc<BridgeCore>, confirmation_id: &str, home: &Path) -> Result<wire::SharedSkill, BridgeError> {
    let plan = shared::take_publish(core.skill_consents.as_ref(), confirmation_id)?;
    let (method, path, body) = match &plan.update {
        Some((record_id, rev)) => {
            let mut body = plan.body.clone();
            body["base_rev"] = Value::from(*rev);
            (Method::PUT, skill_path(&plan.owner_id, record_id)?, body)
        }
        None => (Method::POST, skills_path(&plan.owner_id)?, plan.body.clone()),
    };
    // The bundle goes out only as the person who previewed it.
    let (me, answer) = with_signed_in(core, NOT_SET_UP, SIGN_IN, |cloud| {
        let me = cloud.person_id();
        let answer = (me == plan.person_id).then(|| cloud.json(method, &path, Some(&body)));
        (me, answer)
    })
    .map_err(BridgeError::Invalid)?;
    let answer = answer.ok_or_else(|| BridgeError::Invalid(SIGNED_IN_AS_SOMEONE_ELSE.into()))?;
    let skill = match answer.map_err(BridgeError::Invalid)? {
        Ok(created) => parse_skill(&created["skill"])?,
        Err(refusal) => return Err(BridgeError::Invalid(refusal_message(&refusal))),
    };
    Ok(shared::view(&skill, &me, home, &core.skill_store))
}

pub fn remove(core: &Arc<BridgeCore>, params: &wire::RemoveSharedSkillParams) -> Result<wire::SharedSkillList, BridgeError> {
    remove_in(core, params, &crate::api::user_home())
}

pub(crate) fn remove_in(core: &Arc<BridgeCore>, params: &wire::RemoveSharedSkillParams, home: &Path) -> Result<wire::SharedSkillList, BridgeError> {
    let path = skill_path(&params.owner_id, &params.record_id)?;
    let answer = with_signed_in(core, NOT_SET_UP, SIGN_IN, |cloud| cloud.json(Method::DELETE, &path, None)).map_err(BridgeError::Invalid)?;
    if let Err(refusal) = answer.map_err(BridgeError::Invalid)? {
        return Err(BridgeError::Invalid(refusal_message(&refusal)));
    }
    list_in(core, &params.owner_id, home)
}

/// `skills/preview_skill_change` for a `shared:` id. An install reads the
/// skill with its files from the cloud; rollback and removal read only this
/// Mac's receipts.
pub fn preview_change(
    core: &Arc<BridgeCore>,
    skill_id: &str,
    action: SkillAction,
    targets: &[SkillProvider],
) -> Result<SkillPreview, BridgeError> {
    preview_change_in(core, skill_id, action, targets, &crate::api::user_home())
}

pub(crate) fn preview_change_in(
    core: &Arc<BridgeCore>,
    skill_id: &str,
    action: SkillAction,
    targets: &[SkillProvider],
    home: &Path,
) -> Result<SkillPreview, BridgeError> {
    let (owner_id, record_id) =
        shared::parse_shared_id(skill_id).ok_or_else(|| BridgeError::Invalid("That shared skill does not exist.".into()))?;
    let consents = core.skill_consents.as_ref();
    match action {
        SkillAction::Install => {
            let skill = fetch_one(core, &owner_id, &record_id)?;
            if skill.owner_id != owner_id || skill.id != record_id {
                return Err(BridgeError::Invalid("Bridge Cloud answered with a different skill.".into()));
            }
            shared::preview_install(skill, targets, home, &core.skill_store, consents)
        }
        _ => shared::preview_local(&owner_id, &record_id, action, targets, home, &core.skill_store, consents),
    }
}

/// Whether `skill_id` names a shared skill rather than a community one.
pub fn is_shared(skill_id: &str) -> bool {
    skill_id.starts_with(skill_marketplace::shared::SHARED_PREFIX)
}
