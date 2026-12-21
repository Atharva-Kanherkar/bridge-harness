//! Shared skills (#1483) against the fake cloud: Ana shares a Personal skill
//! with her team, Ben lists and installs it from the cloud copy, Ana updates
//! and removes it. Each Mac has its own temporary HOME.

use super::*;
use crate::shared_skills;
use crate::skill_marketplace::{self, SkillAction, SkillProvider};
use bridge_protocol::messages as wire;
use crate::BridgeError;
use std::path::Path;

const TEAM: &str = "own_team_eng";

struct Mac {
    _dir: tempfile::TempDir,
    home: tempfile::TempDir,
    core: Arc<BridgeCore>,
}

impl Mac {
    fn new(cloud: &FakeCloud, person: &str, token: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(dir.path()));
        core.db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO bridge_account(id, user_id, email, name, signed_in_at) VALUES(1, ?1, ?1 || '@example.org', ?1, 'now')",
                [person],
            )
            .unwrap();
        core.sync.set_access(crate::cloud_sync::CloudAccess {
            config: Some(cloud.config.clone()),
            auth: Arc::new(FakeAuth::with(token)),
            account_available: true,
        });
        Self { _dir: dir, home: tempfile::tempdir().unwrap(), core }
    }

    fn home(&self) -> &Path {
        self.home.path()
    }

    /// A Personal skill in Codex's root.
    fn personal(&self, folder: &str, body: &str) {
        let root = self.home().join(".agents/skills").join(folder);
        std::fs::create_dir_all(root.join("scripts")).unwrap();
        std::fs::write(root.join("SKILL.md"), format!("---\nname: {folder}\ndescription: Release steps\n---\n{body}")).unwrap();
        std::fs::write(root.join("scripts/run.sh"), "echo run\n").unwrap();
        std::fs::write(root.join(".DS_Store"), [0u8, 1]).unwrap();
    }

    fn share(&self, folder: &str) -> Result<wire::SharedSkill, BridgeError> {
        let preview = shared_skills::preview_publish_in(
            &self.core,
            &wire::PreviewSharedSkillPublishParams { skill_id: format!("personal:{folder}"), owner_id: TEAM.into() },
            self.home(),
        )?;
        shared_skills::publish_in(&self.core, &preview.confirmation_id, self.home())
    }

    fn list(&self) -> wire::SharedSkillList {
        shared_skills::list_in(&self.core, TEAM, self.home()).unwrap()
    }

    fn change(&self, id: &str, action: SkillAction) -> Result<Vec<skill_marketplace::SkillActionResult>, BridgeError> {
        let preview = shared_skills::preview_change_in(&self.core, id, action, &[SkillProvider::Codex], self.home())?;
        let confirmation = serde_json::to_value(&preview).unwrap()["confirmationId"].as_str().unwrap().to_owned();
        skill_marketplace::execute(&confirmation, self.home(), &self.core.skill_store, self.core.skill_consents.as_ref())
    }

    fn installed(&self, slug: &str) -> Option<String> {
        std::fs::read_to_string(self.home().join(".agents/skills").join(slug).join("SKILL.md")).ok()
    }
}

fn succeeded(results: &[skill_marketplace::SkillActionResult]) -> bool {
    serde_json::to_value(results).unwrap().as_array().unwrap().iter().all(|result| result["success"] == true)
}

fn cloud() -> FakeCloud {
    let cloud = cloud_with(&[("ana", "tok_a"), ("ben", "tok_b"), ("cy", "tok_c")]);
    cloud.with(|state| state.team_owners = vec![TEAM.into()]);
    cloud
}

#[test]
fn a_shared_skill_goes_up_with_exactly_the_previewed_files() {
    let cloud = cloud();
    let ana = Mac::new(&cloud, "ana", "tok_a");
    ana.personal("release-notes", "v1");
    let made = ana.share("release-notes").unwrap();
    assert!(made.mine);
    assert_eq!((made.slug.as_str(), made.version, made.file_count), ("release-notes", 1, 2));
    let stored = cloud.with(|state| state.shared_skills[0].clone());
    let paths: Vec<&str> = stored["files"].as_array().unwrap().iter().map(|file| file["path"].as_str().unwrap()).collect();
    assert_eq!(paths, ["SKILL.md", "scripts/run.sh"], "hidden files stay on the Mac");
    let keys = cloud.with(|state| state.requests.iter().filter(|line| line.starts_with("POST /v1/owners/")).count());
    assert_eq!(keys, 1);

    // Sharing again updates her own copy at the revision she read.
    ana.personal("release-notes", "v2");
    let updated = ana.share("release-notes").unwrap();
    assert_eq!((updated.version, updated.rev), (2, 2));
    assert!(cloud.with(|state| state.shared_skills[0]["files"][0]["text"].as_str().unwrap().ends_with("v2")));
    assert_eq!(cloud.with(|state| state.shared_skills.len()), 1);
}

#[test]
fn a_teammate_lists_installs_and_is_offered_an_update() {
    let cloud = cloud();
    let ana = Mac::new(&cloud, "ana", "tok_a");
    let ben = Mac::new(&cloud, "ben", "tok_b");
    ana.personal("release-notes", "v1");
    let made = ana.share("release-notes").unwrap();

    let listed = ben.list();
    assert!(!listed.disabled);
    let skill = &listed.skills[0];
    assert!(!skill.mine);
    assert_eq!(skill.author_name.as_deref(), Some("Ana"));
    assert!(skill.installs.iter().all(|state| !state.installed));

    let results = ben.change(&made.id, SkillAction::Install).unwrap();
    assert!(succeeded(&results), "{results:?}");
    assert!(ben.installed("release-notes").unwrap().ends_with("v1"));
    assert!(!ben.home().join(".agents/skills/release-notes/.DS_Store").exists());

    ana.personal("release-notes", "v2");
    ana.share("release-notes").unwrap();
    let codex = ben.list().skills[0].installs.iter().find(|state| state.provider == wire::SkillProvider::Codex).cloned().unwrap();
    assert!(codex.update_available && codex.installed_version == Some(1), "{codex:?}");
    assert!(ben.installed("release-notes").unwrap().ends_with("v1"), "nothing updates on its own");
    ben.change(&made.id, SkillAction::Install).unwrap();
    assert!(ben.installed("release-notes").unwrap().ends_with("v2"));
}

#[test]
fn a_teammates_name_is_refused_before_anything_uploads() {
    let cloud = cloud();
    let ana = Mac::new(&cloud, "ana", "tok_a");
    let ben = Mac::new(&cloud, "ben", "tok_b");
    ana.personal("release-notes", "ana's");
    ana.share("release-notes").unwrap();
    ben.personal("release-notes", "ben's");
    let error = ben.share("release-notes").unwrap_err();
    assert!(error.to_string().contains("Ana already shared"), "{error}");
    assert_eq!(cloud.with(|state| state.requests.iter().filter(|line| line.starts_with("POST /v1/owners/")).count()), 1);
}

#[test]
fn policy_off_lists_as_turned_off_and_refuses_sharing() {
    let cloud = cloud();
    let ana = Mac::new(&cloud, "ana", "tok_a");
    cloud.with(|state| {
        state.skills_off.insert(TEAM.into());
    });
    let listed = ana.list();
    assert!(listed.disabled && listed.skills.is_empty());
    ana.personal("release-notes", "v1");
    assert_eq!(ana.share("release-notes").unwrap_err().to_string(), shared_skills::TURNED_OFF);
}

#[test]
fn removing_from_the_page_leaves_installs_that_remove_offline() {
    let cloud = cloud();
    let ana = Mac::new(&cloud, "ana", "tok_a");
    let ben = Mac::new(&cloud, "ben", "tok_b");
    ana.personal("release-notes", "v1");
    let made = ana.share("release-notes").unwrap();
    ben.change(&made.id, SkillAction::Install).unwrap();

    let refused = shared_skills::remove_in(&ben.core, &wire::RemoveSharedSkillParams { owner_id: TEAM.into(), record_id: made.record_id.clone() }, ben.home());
    assert!(refused.unwrap_err().to_string().contains("person who shared it"));
    let left = shared_skills::remove_in(&ana.core, &wire::RemoveSharedSkillParams { owner_id: TEAM.into(), record_id: made.record_id.clone() }, ana.home()).unwrap();
    assert!(left.skills.is_empty());

    // Ben's copy stays until he removes it, which needs no cloud.
    assert!(ben.installed("release-notes").is_some());
    cloud.with(|state| state.fail_with = Some(500));
    let results = ben.change(&made.id, SkillAction::Uninstall).unwrap();
    assert!(succeeded(&results), "{results:?}");
    assert!(ben.installed("release-notes").is_none());
}

#[test]
fn someone_outside_the_team_hears_they_are_not_a_member() {
    let cloud = cloud();
    let cy = Mac::new(&cloud, "cy", "tok_c");
    let error = shared_skills::list_in(&cy.core, "own_team_other", cy.home()).unwrap_err();
    assert!(error.to_string().contains("not a member"), "{error}");
    let error = shared_skills::list_in(&cy.core, "../x", cy.home()).unwrap_err();
    assert!(error.to_string().contains("Choose a team"), "{error}");
}

#[test]
fn a_share_goes_out_only_as_the_person_who_previewed_it() {
    let cloud = cloud();
    let ana = Mac::new(&cloud, "ana", "tok_a");
    ana.personal("release-notes", "v1");
    let preview = shared_skills::preview_publish_in(
        &ana.core,
        &wire::PreviewSharedSkillPublishParams { skill_id: "personal:release-notes".into(), owner_id: TEAM.into() },
        ana.home(),
    )
    .unwrap();
    // Ana signs out and Ben signs in on the same Mac before Confirm.
    ana.core.db.lock().unwrap().execute("UPDATE bridge_account SET user_id = 'ben', email = 'ben@example.org', name = 'ben'", []).unwrap();
    ana.core.sync.set_access(crate::cloud_sync::CloudAccess {
        config: Some(cloud.config.clone()),
        auth: Arc::new(FakeAuth::with("tok_b")),
        account_available: true,
    });
    let error = shared_skills::publish_in(&ana.core, &preview.confirmation_id, ana.home()).unwrap_err();
    assert!(error.to_string().contains("Someone else signed in"), "{error}");
    cloud.with(|state| assert!(state.shared_skills.is_empty(), "nothing uploaded"));
}

#[test]
fn an_admin_sees_skills_turned_off_and_is_not_offered_a_share() {
    let cloud = cloud();
    let ana = Mac::new(&cloud, "ana", "tok_a");
    ana.personal("release-notes", "v1");
    ana.share("release-notes").unwrap();
    cloud.with(|state| {
        state.skills_off.insert(TEAM.into());
        state.team_admins.insert(("ana".into(), TEAM.into()));
    });
    let listed = ana.list();
    assert!(listed.disabled && listed.skills.len() == 1, "{listed:?}");
    ana.personal("second", "v1");
    assert_eq!(ana.share("second").unwrap_err().to_string(), shared_skills::TURNED_OFF);
}
