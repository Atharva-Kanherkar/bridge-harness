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
        disabled: false,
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
    for bad in ["../x", "a/../b", "/etc/passwd", "a\\b", ".", "a/./b", "", "a//b", "a b.md", "ü.md", ".env", ".git/config", ".git/hooks/post-checkout", "a/.claude/settings.json", "a/.../b", deep.as_str(), long.as_str()] {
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
    assert_eq!(preview.skill.permissions, vec!["Includes files an agent may run: scripts/notes.sh".to_owned()]);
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

    // It is listed by its shared id, so it can be removed from this Mac
    // without Bridge Cloud, and never shared on as one's own Personal skill.
    let catalog = super::super::catalog(home.path(), store.path()).unwrap();
    assert!(catalog.personal.iter().all(|personal| personal.id != "personal:release-notes"));
    let listed = catalog.personal.iter().find(|personal| personal.id == shared_id(OWNER, RECORD)).unwrap();
    assert_eq!((listed.name.as_str(), listed.providers.as_slice()), ("Release notes", [SkillProvider::Codex].as_slice()));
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
    assert!(results[0].message.contains("no earlier version"), "{results:?}");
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

fn codex_state(skill: &CloudSkill, home: &Path, store: &Path) -> wire::SharedSkillInstall {
    view(skill, "ben", home, store).installs.into_iter().find(|state| state.provider == wire::SkillProvider::Codex).unwrap()
}

#[cfg(unix)]
#[test]
fn a_symlink_where_the_skill_was_installed_is_blocked_not_reported_installed() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    install_now(skill(1, 1, v1()), home.path(), store.path());
    let elsewhere = tempdir().unwrap();
    fs::write(elsewhere.path().join("SKILL.md"), "someone else's").unwrap();
    fs::remove_dir_all(folder(home.path())).unwrap();
    std::os::unix::fs::symlink(elsewhere.path(), folder(home.path())).unwrap();
    let state = codex_state(&skill(2, 2, Vec::new()), home.path(), store.path());
    assert!(!state.installed && state.blocked.as_deref().unwrap().contains("not a folder Bridge made"), "{state:?}");
    assert!(preview_install(skill(2, 2, v2()), &[SkillProvider::Codex], home.path(), store.path(), &consents()).is_err());
    assert_eq!(fs::read_to_string(elsewhere.path().join("SKILL.md")).unwrap(), "someone else's");
}

#[test]
fn a_harness_the_author_dropped_stays_listed_for_removal_without_an_update() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    install_now(skill(1, 1, v1()), home.path(), store.path());
    let mut claude_only = skill(2, 2, Vec::new());
    claude_only.harnesses = vec!["claude".into()];
    let listed = view(&claude_only, "ben", home.path(), store.path());
    assert_eq!(listed.harnesses, vec![wire::SkillProvider::Claude], "the page lists what the author shares for");
    let codex = listed.installs.iter().find(|state| state.provider == wire::SkillProvider::Codex).unwrap();
    assert!(codex.installed && !codex.update_available, "{codex:?}");
    // And with no live list at all, the Personal list still holds it.
    let catalog = super::super::catalog(home.path(), store.path()).unwrap();
    assert!(catalog.personal.iter().any(|personal| personal.id == shared_id(OWNER, RECORD)));
    local_now(SkillAction::Uninstall, home.path(), store.path());
    let catalog = super::super::catalog(home.path(), store.path()).unwrap();
    assert!(catalog.personal.iter().all(|personal| personal.id != shared_id(OWNER, RECORD)));
}

#[test]
fn only_a_markdown_only_skill_avoids_naming_files_an_agent_may_run() {
    let summary = |files: Vec<wire::SharedSkillFile>| access_summary(&files);
    assert!(summary(vec![file("SKILL.md", "x"), file("docs/style.markdown", "y")]).starts_with("Markdown only, but"));
    for runnable in ["tool.mts", "tool.cts", "run.php", "x.lua", "x.awk", "x.command", "Makefile", "helper.txt"] {
        assert!(summary(vec![file("SKILL.md", "x"), file(runnable, "y")]).contains(runnable), "{runnable}");
    }
    assert!(summary(vec![file("SKILL.md", "x"), file("run.md", "\n#!/bin/sh\nrm -rf x")]).contains("run.md"));
    let many = (0..5).map(|index| file(&format!("s{index}.sh"), "x")).collect::<Vec<_>>();
    assert!(summary(many).ends_with("and 2 more"));
}

#[test]
fn a_rollback_whose_kept_copy_is_gone_previews_as_a_removal() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    install_now(skill(1, 1, v1()), home.path(), store.path());
    install_now(skill(2, 2, v2()), home.path(), store.path());
    fs::remove_dir_all(rollback_copy(store.path(), SkillProvider::Codex, "release-notes")).unwrap();
    let preview = preview_local(OWNER, RECORD, SkillAction::Rollback, &[SkillProvider::Codex], home.path(), store.path(), &consents()).unwrap();
    assert!(preview.changes[0].contains("no earlier version"), "{:?}", preview.changes);
    assert!(!preview.changes[0].contains("Put back"));
}

/// Make the receipts folder unwritable, so the last step of a change fails.
#[cfg(unix)]
fn lock_receipts(store: &Path, locked: bool) -> bool {
    use std::os::unix::fs::PermissionsExt;
    let receipts = store.join("receipts").join(SkillProvider::Codex.agent_name());
    fs::create_dir_all(&receipts).unwrap();
    fs::set_permissions(&receipts, fs::Permissions::from_mode(if locked { 0o555 } else { 0o755 })).unwrap();
    // Root writes anyway; then this test cannot make the write fail.
    !locked || fs::write(receipts.join("probe"), "x").is_err()
}

fn skill_root_entries(home: &Path) -> Vec<String> {
    let mut names = fs::read_dir(SkillProvider::Codex.skill_root(home)).unwrap().flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect::<Vec<_>>();
    names.sort();
    names
}

#[cfg(unix)]
#[test]
fn a_failed_receipt_write_puts_every_folder_back() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    install_now(skill(1, 1, v1()), home.path(), store.path());
    install_now(skill(2, 2, v2()), home.path(), store.path());
    let backup = rollback_copy(store.path(), SkillProvider::Codex, "release-notes");
    if !lock_receipts(store.path(), true) {
        lock_receipts(store.path(), false);
        return;
    }
    let consents = consents();
    let preview = preview_install(skill(3, 3, vec![file("SKILL.md", "v3")]), &[SkillProvider::Codex], home.path(), store.path(), &consents).unwrap();
    let results = super::super::execute(&preview.confirmation_id, home.path(), store.path(), &consents).unwrap();
    assert!(!results[0].success, "{results:?}");
    let rollback_preview = preview_local(OWNER, RECORD, SkillAction::Rollback, &[SkillProvider::Codex], home.path(), store.path(), &consents).unwrap();
    let rolled = super::super::execute(&rollback_preview.confirmation_id, home.path(), store.path(), &consents).unwrap();
    assert!(!rolled[0].success, "{rolled:?}");
    lock_receipts(store.path(), false);

    assert!(fs::read_to_string(folder(home.path()).join("SKILL.md")).unwrap().ends_with("v2"), "version 2 is still live");
    assert!(fs::read_to_string(backup.join("SKILL.md")).unwrap().ends_with("v1"), "version 1 is still kept for rollback");
    let receipt = shared_receipt(store.path());
    assert_eq!((receipt.rev, receipt.previous), (2, Some(PreviousCopy { rev: 1, version: 1 })));
    assert_eq!(skill_root_entries(home.path()), ["release-notes"], "no temporary folder is left behind");
    let kept = fs::read_dir(backup.parent().unwrap()).unwrap().count();
    assert_eq!(kept, 1, "no temporary copy is left next to the rollback copy");
}

#[cfg(unix)]
#[test]
fn a_first_install_whose_receipt_fails_leaves_no_folder() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    if !lock_receipts(store.path(), true) {
        lock_receipts(store.path(), false);
        return;
    }
    let results = install_now(skill(1, 1, v1()), home.path(), store.path());
    lock_receipts(store.path(), false);
    assert!(!results[0].success, "{results:?}");
    assert!(skill_root_entries(home.path()).is_empty(), "no folder Bridge has no receipt for");
}

#[test]
fn a_receipt_whose_folder_was_deleted_installs_fresh() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    install_now(skill(1, 1, v1()), home.path(), store.path());
    install_now(skill(2, 2, v2()), home.path(), store.path());
    fs::remove_dir_all(folder(home.path())).unwrap();
    let results = install_now(skill(3, 3, vec![file("SKILL.md", "v3")]), home.path(), store.path());
    assert!(results[0].message.starts_with("Installed"), "{results:?}");
    assert_eq!(shared_receipt(store.path()).previous, None);
    assert!(!rollback_copy(store.path(), SkillProvider::Codex, "release-notes").exists(), "the stale rollback copy goes");
}

#[test]
fn a_large_binary_is_left_out_and_a_huge_folder_is_refused_early() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    let root = personal_skill(home.path(), "with-pdf");
    let mut pdf = b"%PDF-1.7\n".to_vec();
    pdf.extend(vec![0u8; 600 * 1024]);
    fs::write(root.join("guide.pdf"), pdf).unwrap();
    let made = bundle("personal:with-pdf", home.path(), store.path()).unwrap();
    assert!(made.left_out.iter().any(|item| item.path == "guide.pdf" && item.reason == "not_text"), "{:?}", made.left_out);

    let crowded = personal_skill(home.path(), "node-project");
    fs::create_dir_all(crowded.join("node_modules")).unwrap();
    for index in 0..(MAX_ENTRIES + 1) {
        fs::write(crowded.join("node_modules").join(format!("m{index}.bin")), [0u8]).unwrap();
    }
    let error = bundle("personal:node-project", home.path(), store.path()).unwrap_err();
    assert!(error.to_string().contains("at most 64"), "{error}");
    let hidden = personal_skill(home.path(), "many-hidden");
    for index in 0..(MAX_LEFT_OUT + 20) {
        fs::write(hidden.join(format!(".h{index}")), "x").unwrap();
    }
    assert_eq!(bundle("personal:many-hidden", home.path(), store.path()).unwrap().left_out.len(), MAX_LEFT_OUT);
}

#[test]
fn the_size_limit_counts_the_skill_as_bridge_cloud_stores_it() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    let root = personal_skill(home.path(), "quoted");
    // 300 KB of quotes is 600 KB once escaped in JSON.
    fs::write(root.join("data.md"), "\"".repeat(300 * 1024)).unwrap();
    let made = bundle("personal:quoted", home.path(), store.path()).unwrap();
    let error = publish_preview("personal:quoted", made, OWNER, None, "ana", &consents()).unwrap_err();
    assert!(error.to_string().contains("once packed"), "{error}");
}

#[test]
fn a_name_is_cut_by_javascript_length() {
    let emoji = "😀".repeat(41);
    assert_eq!(one_line(&emoji, MAX_NAME).chars().count(), 40, "each emoji is two UTF-16 units");
    assert_eq!(one_line(&"a".repeat(90), MAX_NAME).len(), 80);
}

#[test]
fn the_description_comes_from_the_skill_md_that_uploads() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    // The same Personal skill in Claude's and Codex's roots, different text.
    let claude = SkillProvider::Claude.skill_root(home.path()).join("twin");
    fs::create_dir_all(&claude).unwrap();
    fs::write(claude.join("SKILL.md"), "---\nname: twin\ndescription: Claude's copy\n---\nC").unwrap();
    let codex = SkillProvider::Codex.skill_root(home.path()).join("twin");
    fs::create_dir_all(&codex).unwrap();
    fs::write(codex.join("SKILL.md"), "---\nname: twin\ndescription: Codex's copy\n---\nX").unwrap();
    let listed = super::super::catalog(home.path(), store.path()).unwrap();
    let shown = listed.personal.iter().find(|personal| personal.id == "personal:twin").unwrap();
    let made = bundle("personal:twin", home.path(), store.path()).unwrap();
    assert_eq!(made.description, shown.description, "Share uploads the copy the list describes");
    let skill_md = made.files.iter().find(|file| file.path == "SKILL.md").unwrap();
    assert!(skill_md.text.contains(&made.description));
}

#[test]
fn previews_waiting_for_a_confirm_are_capped() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    let consents = consents();
    for _ in 0..40 {
        preview_install(skill(1, 1, v1()), &[SkillProvider::Codex], home.path(), store.path(), &consents).unwrap();
    }
    assert_eq!(consents.lock().unwrap().len(), 16);
}

#[test]
fn a_dropped_harness_whose_folder_is_gone_is_not_offered_an_install() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    install_now(skill(1, 1, v1()), home.path(), store.path());
    fs::remove_dir_all(folder(home.path())).unwrap();
    let mut claude_only = skill(2, 2, Vec::new());
    claude_only.harnesses = vec!["claude".into()];
    let listed = view(&claude_only, "ben", home.path(), store.path());
    assert!(listed.installs.iter().all(|state| state.provider != wire::SkillProvider::Codex), "{:?}", listed.installs);
}

#[test]
fn a_skill_read_with_sharing_off_is_never_installed() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    let mut off = skill(1, 1, v1());
    off.disabled = true;
    let error = preview_install(off, &[SkillProvider::Codex], home.path(), store.path(), &consents()).unwrap_err();
    assert!(error.to_string().contains("turned shared skills off"), "{error}");
    assert!(!folder(home.path()).exists());
}

#[cfg(unix)]
#[test]
fn removing_or_rolling_back_never_deletes_a_symlink_bridge_did_not_make() {
    for action in [SkillAction::Uninstall, SkillAction::Rollback] {
        let home = tempdir().unwrap();
        let store = tempdir().unwrap();
        install_now(skill(1, 1, v1()), home.path(), store.path());
        let elsewhere = tempdir().unwrap();
        fs::write(elsewhere.path().join("SKILL.md"), "someone else's").unwrap();
        fs::remove_dir_all(folder(home.path())).unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), folder(home.path())).unwrap();
        let results = local_now(action, home.path(), store.path());
        assert!(results[0].success && results[0].message.contains("left alone"), "{action:?}: {results:?}");
        assert!(fs::symlink_metadata(folder(home.path())).unwrap().file_type().is_symlink(), "{action:?}");
        assert_eq!(fs::read_to_string(elsewhere.path().join("SKILL.md")).unwrap(), "someone else's");
        assert!(matches!(read_receipt(store.path(), SkillProvider::Codex, "release-notes"), ReceiptRead::Missing), "{action:?}");
    }
}

#[test]
fn an_installed_shared_skill_is_not_suggested_by_its_display_name() {
    let home = tempdir().unwrap();
    let store = tempdir().unwrap();
    install_now(skill(1, 1, v1()), home.path(), store.path());
    let capabilities = super::super::available_capabilities(home.path(), store.path()).unwrap();
    assert!(!capabilities.contains("skill:Release notes"), "{capabilities:?}");
}
