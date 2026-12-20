//! Shared skills on disk: what an install may write, receipts, update and
//! rollback, and the bundle a Personal skill shares. Every test writes under
//! a temporary HOME, into Codex's root (`~/.agents/skills`), which no
//! environment variable moves.

use super::*;
use tempfile::tempdir;

const OWNER: &str = "own_team_eng";
const RECORD: &str = "skl_00000000000000000000000000000001";

fn file(path: &str, text: &str) -> wire::SharedSkillFile {
    wire::SharedSkillFile { path: path.into(), text: text.into() }
}

fn skill(rev: u64, version: u32, files: Vec<wire::SharedSkillFile>) -> CloudSkill {
    CloudSkill {
        id: RECORD.into(),
        owner_id: OWNER.into(),
        name: "Release notes".into(),
        slug: "release-notes".into(),
        description: "Write release notes".into(),
        harnesses: vec!["codex".into(), "claude".into(), "cursor".into()],
        author_person_id: "ana".into(),
        author_name: Some("Ana".into()),
        version,
        rev,
        updated_at: "2026-12-20T00:00:00Z".into(),
        file_count: files.len() as u32,
        bytes: files.iter().map(|file| file.text.len() as u64).sum(),
        files,
    }
}

fn v1() -> Vec<wire::SharedSkillFile> {
    vec![file("SKILL.md", "---\nname: release-notes\n---\nv1"), file("scripts/notes.sh", "#!/bin/sh\necho v1\n")]
}

fn v2() -> Vec<wire::SharedSkillFile> {
    vec![file("SKILL.md", "---\nname: release-notes\n---\nv2"), file("reference/style.md", "short lines")]
}

fn consents() -> Mutex<HashMap<String, SkillConsent>> {
    Mutex::new(HashMap::new())
}

fn folder(home: &Path) -> PathBuf {
    SkillProvider::Codex.skill_root(home).join("release-notes")
}

/// Preview then execute an install, as the Skills page does.
fn install_now(skill: CloudSkill, home: &Path, store: &Path) -> Vec<SkillActionResult> {
    let consents = consents();
    let preview = preview_install(skill, &[SkillProvider::Codex], home, store, &consents).unwrap();
    super::super::execute(&preview.confirmation_id, home, store, &consents).unwrap()
}

fn local_now(action: SkillAction, home: &Path, store: &Path) -> Vec<SkillActionResult> {
    let consents = consents();
    let preview = preview_local(OWNER, RECORD, action, &[SkillProvider::Codex], home, store, &consents).unwrap();
    super::super::execute(&preview.confirmation_id, home, store, &consents).unwrap()
}

fn shared_receipt(store: &Path) -> SharedReceipt {
    match read_receipt(store, SkillProvider::Codex, "release-notes") {
        ReceiptRead::Valid(receipt) => receipt.shared.unwrap(),
        _ => panic!("no receipt"),
    }
}

#[test]
fn paths_that_could_leave_the_skill_folder_are_refused() {
    for good in ["SKILL.md", "scripts/run.sh", "a/b/c/d/e/f/g/h.md", "v1.2_notes-x.md"] {
        assert!(valid_path(good), "{good}");
    }
    let deep = "a/".repeat(8) + "x.md";
    let long = "a".repeat(201);
    for bad in ["../x", "a/../b", "/etc/passwd", "a\\b", ".", "a/./b", "", "a//b", "a b.md", "ü.md", deep.as_str(), long.as_str()] {
        assert!(!valid_path(bad), "{bad:?}");
    }
    let refused = |files: Vec<wire::SharedSkillFile>| check_files(&files).unwrap_err();
    assert!(refused(vec![file("SKILL.md", "x"), file("../escape.md", "x")]).contains("will not write"));
    assert!(refused(vec![file("SKILL.md", "x"), file("skill.md", "y")]).contains("twice"));
    assert!(refused(vec![file("SKILL.md", "x"), file("docs", "y"), file("Docs/a.md", "z")]).contains("both a file and a folder"));
    assert!(refused(vec![file("notes.md", "x")]).contains("no SKILL.md"));
    assert!(refused(vec![file("sub/SKILL.md", "x")]).contains("no SKILL.md"));
    assert!(refused(vec![file("SKILL.md", "a\0b")]).contains("not a text file"));
    assert!(refused(Vec::new()).contains("1 to 64"));
    let mut many = vec![file("SKILL.md", "x")];
    many.extend((0..64).map(|index| file(&format!("f{index}.md"), "x")));
    assert!(refused(many).contains("1 to 64"));
    assert!(refused(vec![file("SKILL.md", &"x".repeat(512 * 1024 + 1))]).contains("512 KB"));
    assert!(check_files(&[file("SKILL.md", &"x".repeat(512 * 1024))]).is_ok());
    for bad in ["", "-x", "X", "a_b", "a.b", &"a".repeat(65)] {
        assert!(!valid_slug(bad), "{bad:?}");
    }
}

#[test]
fn an_install_writes_exactly_the_previewed_files_and_a_receipt() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    let consents = consents();
    let preview = preview_install(skill(3, 2, v1()), &[SkillProvider::Codex], home.path(), store.path(), &consents).unwrap();
    let detail = preview.shared.clone().unwrap();
    assert_eq!((detail.owner_id.as_str(), detail.version, detail.files.len()), (OWNER, 2, 2));
    assert_eq!(preview.skill.risk_summary, UNREVIEWED);
    assert_eq!(preview.skill.permissions, vec!["Includes scripts an agent may run".to_owned()]);
    assert!(!folder(home.path()).exists(), "a preview writes nothing");

    let results = super::super::execute(&preview.confirmation_id, home.path(), store.path(), &consents).unwrap();
    assert!(results[0].success, "{results:?}");
    assert_eq!(fs::read_to_string(folder(home.path()).join("SKILL.md")).unwrap(), "---\nname: release-notes\n---\nv1");
    assert_eq!(fs::read_to_string(folder(home.path()).join("scripts/notes.sh")).unwrap(), "#!/bin/sh\necho v1\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(folder(home.path()).join("scripts/notes.sh")).unwrap().permissions().mode();
        assert_eq!(mode & 0o111, 0, "nothing is written executable");
    }
    let receipt = shared_receipt(store.path());
    assert_eq!((receipt.owner_id.as_str(), receipt.record_id.as_str(), receipt.rev, receipt.version), (OWNER, RECORD, 3, 2));
    let leftovers = fs::read_dir(SkillProvider::Codex.skill_root(home.path())).unwrap().count();
    assert_eq!(leftovers, 1, "no temporary folder is left behind");
    assert!(super::super::execute(&preview.confirmation_id, home.path(), store.path(), &consents).is_err(), "a confirmation is single-use");

    // It is not a Personal skill, so it cannot be shared on as one's own.
    let catalog = super::super::catalog(home.path(), store.path()).unwrap();
    assert!(catalog.personal.iter().all(|personal| personal.name != "release-notes"));
}

#[test]
fn a_folder_bridge_did_not_install_is_never_replaced() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    fs::create_dir_all(folder(home.path())).unwrap();
    fs::write(folder(home.path()).join("SKILL.md"), "mine").unwrap();
    let view = view(&skill(1, 1, Vec::new()), "ben", home.path(), store.path());
    let codex = view.installs.iter().find(|state| state.provider == wire::SkillProvider::Codex).unwrap();
    assert!(codex.blocked.as_deref().unwrap().contains("personal skill"));
    let error = preview_install(skill(1, 1, v1()), &[SkillProvider::Codex], home.path(), store.path(), &consents()).unwrap_err();
    assert!(error.to_string().contains("personal skill"), "{error}");
    assert_eq!(fs::read_to_string(folder(home.path()).join("SKILL.md")).unwrap(), "mine");

    // A community skill's receipt under that name blocks it too.
    let other = tempdir().unwrap();
    write_receipt(
        store.path(),
        SkillProvider::Codex,
        "release-notes",
        &SkillReceipt {
            skill_id: "vercel-labs/agent-skills:release-notes".into(),
            source: "vercel-labs/agent-skills".into(),
            current_ref: "abc".into(),
            previous_ref: None,
            installed_at: "now".into(),
            shared: None,
        },
    )
    .unwrap();
    let error = preview_install(skill(1, 1, v1()), &[SkillProvider::Codex], other.path(), store.path(), &consents()).unwrap_err();
    assert!(error.to_string().contains("community skill"), "{error}");

    // So does a symlink at the folder's name, which is never followed.
    let linked = tempdir().unwrap();
    let elsewhere = tempdir().unwrap();
    fs::create_dir_all(SkillProvider::Codex.skill_root(linked.path())).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(elsewhere.path(), folder(linked.path())).unwrap();
    let fresh_store = tempdir().unwrap();
    assert!(preview_install(skill(1, 1, v1()), &[SkillProvider::Codex], linked.path(), fresh_store.path(), &consents()).is_err());
    assert_eq!(fs::read_dir(elsewhere.path()).unwrap().count(), 0, "nothing was written through the link");
}

#[test]
fn a_harness_the_skill_is_not_shared_for_is_refused() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    let mut only_claude = skill(1, 1, v1());
    only_claude.harnesses = vec!["claude".into()];
    let error = preview_install(only_claude, &[SkillProvider::Codex], home.path(), store.path(), &consents()).unwrap_err();
    assert!(error.to_string().contains("not shared for Codex"), "{error}");
    let mut bad_slug = skill(1, 1, v1());
    bad_slug.slug = "../x".into();
    assert!(preview_install(bad_slug, &[SkillProvider::Codex], home.path(), store.path(), &consents()).is_err());
}

#[test]
fn an_update_is_offered_never_applied_and_kept_for_rollback() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    install_now(skill(1, 1, v1()), home.path(), store.path());
    let state = |rev: u64| {
        view(&skill(rev, 2, Vec::new()), "ben", home.path(), store.path())
            .installs
            .into_iter()
            .find(|state| state.provider == wire::SkillProvider::Codex)
            .unwrap()
    };
    assert!(!state(1).update_available);
    assert!(!state(1).rollback_available, "a first install has nothing to go back to");
    let newer = state(2);
    assert!(newer.installed && newer.update_available && newer.installed_version == Some(1), "{newer:?}");
    assert!(fs::read_to_string(folder(home.path()).join("SKILL.md")).unwrap().ends_with("v1"), "listing changes nothing");

    let results = install_now(skill(2, 2, v2()), home.path(), store.path());
    assert!(results[0].message.contains("Updated"), "{results:?}");
    assert!(fs::read_to_string(folder(home.path()).join("SKILL.md")).unwrap().ends_with("v2"));
    assert!(!folder(home.path()).join("scripts").exists(), "an update replaces the folder, it does not merge");
    assert_eq!(shared_receipt(store.path()).previous, Some(PreviousCopy { rev: 1, version: 1 }));
    assert!(!state(2).update_available);
    assert!(state(2).rollback_available, "an update keeps version 1 to go back to");

    local_now(SkillAction::Rollback, home.path(), store.path());
    assert!(fs::read_to_string(folder(home.path()).join("SKILL.md")).unwrap().ends_with("v1"));
    assert!(folder(home.path()).join("scripts/notes.sh").is_file());
    let receipt = shared_receipt(store.path());
    assert_eq!((receipt.rev, receipt.version, receipt.previous), (1, 1, Some(PreviousCopy { rev: 2, version: 2 })));
    assert!(state(2).update_available, "after a rollback the newer version is offered again");

    local_now(SkillAction::Uninstall, home.path(), store.path());
    assert!(!folder(home.path()).exists());
    assert!(!rollback_copy(store.path(), SkillProvider::Codex, "release-notes").exists());
    assert!(matches!(read_receipt(store.path(), SkillProvider::Codex, "release-notes"), ReceiptRead::Missing));
}

#[test]
fn rolling_back_a_first_install_removes_it() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    install_now(skill(1, 1, v1()), home.path(), store.path());
    let results = local_now(SkillAction::Rollback, home.path(), store.path());
    assert!(results[0].message.contains("first install"), "{results:?}");
    assert!(!folder(home.path()).exists());
}

#[test]
fn removing_needs_a_copy_bridge_installed() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    fs::create_dir_all(folder(home.path())).unwrap();
    fs::write(folder(home.path()).join("SKILL.md"), "mine").unwrap();
    let error = preview_local(OWNER, RECORD, SkillAction::Uninstall, &[SkillProvider::Codex], home.path(), store.path(), &consents()).unwrap_err();
    assert!(error.to_string().contains("did not install"), "{error}");
    assert!(folder(home.path()).join("SKILL.md").is_file());
    assert!(preview_local(OWNER, RECORD, SkillAction::Install, &[SkillProvider::Codex], home.path(), store.path(), &consents()).is_err());
}

#[test]
fn shared_ids_take_only_plain_parts() {
    assert_eq!(parse_shared_id(&shared_id(OWNER, RECORD)), Some((OWNER.into(), RECORD.into())));
    for bad in ["personal:x", "shared:", "shared:own", "shared:own:", "shared:../x:skl", "shared:own:skl/../x", "shared:own:a:b"] {
        assert!(parse_shared_id(bad).is_none(), "{bad}");
    }
}

/// A Personal skill in Codex's root with a mix of files.
fn personal_skill(home: &Path, folder: &str) -> PathBuf {
    let root = SkillProvider::Codex.skill_root(home).join(folder);
    fs::create_dir_all(root.join("scripts")).unwrap();
    fs::write(root.join("SKILL.md"), "---\nname: Ship checklist\ndescription: Steps before a release\n---\nBody").unwrap();
    fs::write(root.join("scripts/check.sh"), "#!/bin/sh\nexit 0\n").unwrap();
    fs::write(root.join(".DS_Store"), [0u8, 1, 2]).unwrap();
    fs::write(root.join("logo.png"), [0x89u8, b'P', b'N', b'G', 0, 0xff]).unwrap();
    fs::write(root.join("my notes.md"), "spaces").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink("/etc/hosts", root.join("hosts")).unwrap();
    root
}

#[test]
fn a_bundle_lists_what_uploads_and_what_is_left_out() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    personal_skill(home.path(), "Ship_Checklist");
    let made = bundle("personal:Ship_Checklist", home.path(), store.path()).unwrap();
    let bundle_of = |id: &str| bundle(id, home.path(), store.path());
    assert_eq!(made.slug, "ship-checklist");
    assert_eq!(made.name, "Ship checklist");
    assert_eq!(made.description, "Steps before a release");
    // OpenCode reads `~/.agents/skills` too.
    assert_eq!(made.harnesses, vec![SkillProvider::Codex, SkillProvider::OpenCode]);
    let paths = made.files.iter().map(|file| file.path.as_str()).collect::<Vec<_>>();
    assert_eq!(paths, ["SKILL.md", "scripts/check.sh"]);
    let left = made.left_out.iter().map(|item| (item.path.as_str(), item.reason.as_str())).collect::<Vec<_>>();
    let mut expected = vec![(".DS_Store", "hidden"), ("logo.png", "not_text"), ("my notes.md", "unsupported_path")];
    #[cfg(unix)]
    expected.insert(1, ("hosts", "symlink"));
    assert_eq!(left, expected);
    assert!(bundle_of("personal:nope").is_err());
}

#[test]
fn a_bundle_over_the_limits_is_refused() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    let root = personal_skill(home.path(), "big");
    fs::write(root.join("huge.md"), "x".repeat(512 * 1024)).unwrap();
    assert!(bundle("personal:big", home.path(), store.path()).unwrap_err().to_string().contains("512 KB"));
    let crowded = personal_skill(home.path(), "crowded");
    for index in 0..64 {
        fs::write(crowded.join(format!("f{index}.md")), "x").unwrap();
    }
    assert!(bundle("personal:crowded", home.path(), store.path()).unwrap_err().to_string().contains("at most 64"));
}

#[test]
fn folder_names_become_slugs() {
    assert_eq!(slug_of("My_Skill").as_deref(), Some("my-skill"));
    assert_eq!(slug_of("--pdf  tools--").as_deref(), Some("pdf-tools"));
    assert_eq!(slug_of("release-notes").as_deref(), Some("release-notes"));
    assert_eq!(slug_of("日本").as_deref(), None);
    assert_eq!(slug_of(&"a".repeat(70)).map(|slug| slug.len()), Some(64));
}

#[test]
fn publishing_updates_ones_own_slug_and_refuses_a_teammates() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    personal_skill(home.path(), "release-notes");
    let consents = consents();
    let made = |existing: Option<&CloudSkill>, me: &str| {
        let bundle = bundle("personal:release-notes", home.path(), store.path()).unwrap();
        publish_preview("personal:release-notes", bundle, OWNER, existing, me, &consents)
    };
    let fresh = made(None, "ana").unwrap();
    assert_eq!(fresh.replaces_version, None);
    assert_eq!(fresh.files.iter().map(|file| file.path.as_str()).collect::<Vec<_>>(), ["SKILL.md", "scripts/check.sh"]);
    assert_eq!(fresh.bytes, fresh.files.iter().map(|file| file.bytes).sum::<u64>());
    let plan = take_publish(&consents, &fresh.confirmation_id).unwrap();
    assert_eq!(plan.update, None);
    assert_eq!(plan.body["slug"], "release-notes");
    assert_eq!(plan.body["harnesses"], json!(["codex", "opencode"]));
    assert_eq!(plan.body.as_object().unwrap().len(), 5, "only the fields the cloud takes");
    assert!(take_publish(&consents, &fresh.confirmation_id).is_err(), "single-use");

    let own = skill(4, 3, Vec::new());
    let update = made(Some(&own), "ana").unwrap();
    assert_eq!(update.replaces_version, Some(3));
    assert_eq!(take_publish(&consents, &update.confirmation_id).unwrap().update, Some((RECORD.into(), 4)));

    let error = made(Some(&own), "ben").unwrap_err();
    assert!(error.to_string().contains("Ana already shared"), "{error}");

    // A publish confirmation never installs, and an install one never publishes.
    let publish = made(None, "ana").unwrap();
    let execute = super::super::execute(&publish.confirmation_id, home.path(), store.path(), &consents);
    assert!(execute.is_err());
    let install = preview_install(skill(1, 1, v1()), &[SkillProvider::Claude], home.path(), store.path(), &consents).unwrap();
    assert!(take_publish(&consents, &install.confirmation_id).is_err());
}
