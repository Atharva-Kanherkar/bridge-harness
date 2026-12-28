//! Whether a project folder's own Claude Code files may load.
//!
//! A folder's `.claude` settings can run commands and widen permissions, so
//! they and its `CLAUDE.md` load only where someone said so: in Claude Code's
//! own trust dialog, or in Bridge (`folderTrust` in the app preferences). The
//! sidecar's `trust.mjs` reads Claude Code's record at launch; this module
//! holds Bridge's, and says when a new chat has to ask.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, PoisonError, RwLock};

use bridge_protocol::messages::FolderTrust;
use rusqlite::{Connection, OptionalExtension};

use crate::provider_accounts::HostHomes;
use crate::BridgeError;

/// What a folder can hold that Claude Code loads only once it is trusted.
const PROJECT_FILES: &[&str] = &[
    "CLAUDE.md",
    "CLAUDE.local.md",
    ".claude/CLAUDE.md",
    ".claude/rules",
    ".claude/settings.json",
    ".claude/settings.local.json",
    ".claude/skills",
    ".claude/commands",
    ".claude/agents",
    ".mcp.json",
];

fn answers() -> &'static RwLock<BTreeMap<String, bool>> {
    static ANSWERS: OnceLock<RwLock<BTreeMap<String, bool>>> = OnceLock::new();
    ANSWERS.get_or_init(Default::default)
}

/// Put the person's saved answers where a launch reads them.
pub(crate) fn remember(saved: Option<&BTreeMap<String, bool>>) {
    if let Some(saved) = saved {
        answers()
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .extend(saved.iter().map(|(folder, trusted)| (folder.clone(), *trusted)));
    }
}

/// Whether the person trusted `cwd` in Bridge.
pub(crate) fn trusted_in_bridge(cwd: &Path) -> bool {
    answer(cwd, &answers().read().unwrap_or_else(PoisonError::into_inner)) == Some(true)
}

/// The answer that covers `cwd`: the nearest one at or above it, or above the
/// main checkout it is a linked worktree of.
fn answer(cwd: &Path, answers: &BTreeMap<String, bool>) -> Option<bool> {
    let found: Vec<bool> = places(cwd)
        .iter()
        .filter_map(|place| place.ancestors().find_map(|dir| answers.get(dir.to_string_lossy().as_ref()).copied()))
        .collect();
    (!found.is_empty()).then(|| found.contains(&true))
}

/// The paths a folder is known by: as given, with links resolved, and the main
/// checkout of either.
fn places(cwd: &Path) -> Vec<PathBuf> {
    if !cwd.is_absolute() {
        return Vec::new();
    }
    let mut places = vec![cwd.to_path_buf()];
    places.extend(cwd.canonicalize().ok().filter(|real| real != cwd));
    let mains: Vec<PathBuf> = places.iter().filter_map(|place| main_checkout(place)).collect();
    places.extend(mains);
    places
}

/// The main checkout `dir` is a linked worktree of. Read from the files Git
/// keeps on both sides, so a folder cannot claim a checkout that does not
/// list it.
fn main_checkout(dir: &Path) -> Option<PathBuf> {
    let root = dir.ancestors().find(|folder| folder.join(".git").exists())?;
    let pointer = std::fs::read_to_string(root.join(".git")).ok()?;
    let git_dir = root.join(pointer.lines().find_map(|line| line.strip_prefix("gitdir:"))?.trim());
    let listed = std::fs::read_to_string(git_dir.join("gitdir")).ok()?;
    if git_dir.join(listed.trim()).canonicalize().ok()? != root.join(".git").canonicalize().ok()? {
        return None;
    }
    let common = std::fs::read_to_string(git_dir.join("commondir")).ok()?;
    let common = git_dir.join(common.trim()).canonicalize().ok()?;
    (common.file_name()? == ".git").then(|| common.parent().map(Path::to_path_buf))?
}

/// Whether Claude Code's own record in `config_file` trusts `cwd`.
fn trusted_in_claude(cwd: &Path, config_file: &Path) -> bool {
    let Some(config) = std::fs::read(config_file).ok().and_then(|text| serde_json::from_slice::<serde_json::Value>(&text).ok()) else {
        return false;
    };
    places(cwd).iter().any(|place| {
        place
            .ancestors()
            .any(|dir| config["projects"][dir.to_string_lossy().as_ref()]["hasTrustDialogAccepted"] == true)
    })
}

/// What a new Claude chat in `folder` has to ask about: nothing when the
/// folder holds none of these files, or someone already answered.
fn ask(folder: &Path, config_file: &Path, home: &Path, answers: &BTreeMap<String, bool>) -> FolderTrust {
    let files: Vec<String> =
        PROJECT_FILES.iter().filter(|file| folder.join(file).exists()).map(|file| (*file).to_owned()).collect();
    // The home folder's `.claude` is the person's own, and it always loads.
    if files.is_empty() || folder == home || answer(folder, answers).is_some() || trusted_in_claude(folder, config_file) {
        return FolderTrust::default();
    }
    FolderTrust { folder: Some(folder.to_string_lossy().into_owned()), files }
}

/// The question for a new Claude chat in `workspace_id`, signed in with
/// `account`.
pub fn for_new_chat(db: &Connection, workspace_id: &str, account: Option<&str>) -> Result<FolderTrust, BridgeError> {
    let folder: Option<String> = db
        .query_row("SELECT path FROM workspaces WHERE id=?1", [workspace_id], |row| row.get(0))
        .optional()?
        .flatten();
    let Some(folder) = folder else { return Ok(FolderTrust::default()) };
    let host = HostHomes::from_env();
    let account = account.map(|id| crate::agent_config::account(db, "claude", id)).transpose()?;
    let config_file = match &account {
        Some(account) => crate::shared_capabilities::account_identity_config(&crate::provider_accounts::claude_home(Some(account), &host)),
        None => crate::shared_capabilities::shared_home(crate::shared_capabilities::SharedAgent::Claude, &host).config,
    };
    let answers = crate::app_preferences::read(db)?.values.folder_trust.unwrap_or_default();
    Ok(ask(Path::new(&folder), &config_file, &host.home, &answers))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch {
        _dir: tempfile::TempDir,
        root: PathBuf,
        config: PathBuf,
    }

    fn scratch() -> Scratch {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let config = root.join(".claude.json");
        Scratch { _dir: dir, config, root }
    }

    impl Scratch {
        fn project(&self, name: &str, files: &[&str]) -> PathBuf {
            let project = self.root.join(name);
            std::fs::create_dir_all(&project).unwrap();
            for file in files {
                let path = project.join(file);
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(path, "x").unwrap();
            }
            project
        }

        fn ask(&self, folder: &Path, answers: &[(&Path, bool)]) -> FolderTrust {
            ask(folder, &self.config, &self.root.join("home"), &saved(answers))
        }
    }

    fn saved(answers: &[(&Path, bool)]) -> BTreeMap<String, bool> {
        answers.iter().map(|(folder, trusted)| (folder.to_string_lossy().into_owned(), *trusted)).collect()
    }

    fn git(cwd: &Path, args: &[&str]) {
        let done = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap();
        assert!(done.status.success(), "{}", String::from_utf8_lossy(&done.stderr));
    }

    #[test]
    fn a_new_chat_asks_only_about_an_unanswered_folder_with_project_files() {
        let at = scratch();
        let project = at.project("project", &["CLAUDE.md", ".claude/settings.json"]);
        let asked = at.ask(&project, &[]);
        assert_eq!(asked.folder.as_deref(), project.to_str());
        assert_eq!(asked.files, ["CLAUDE.md", ".claude/settings.json"]);

        assert_eq!(at.ask(&at.project("plain", &["README.md"]), &[]), FolderTrust::default(), "nothing is held back");
        assert_eq!(at.ask(&project, &[(&project, true)]), FolderTrust::default(), "said yes");
        assert_eq!(at.ask(&project, &[(&project, false)]), FolderTrust::default(), "said no");
        assert_eq!(at.ask(&at.project("home", &["CLAUDE.md"]), &[]), FolderTrust::default(), "the home folder");

        let projects = serde_json::json!({"projects": {(project.to_str().unwrap()): {"hasTrustDialogAccepted": true}}});
        std::fs::write(&at.config, projects.to_string()).unwrap();
        assert_eq!(at.ask(&project, &[]), FolderTrust::default(), "trusted in Claude Code");
        assert!(at.ask(&at.project("project-evil", &["CLAUDE.md"]), &[]).folder.is_some(), "a shared name prefix is not trust");
        std::fs::write(&at.config, "{not json").unwrap();
        assert!(at.ask(&project, &[]).folder.is_some(), "an unreadable record trusts nothing");
    }

    #[test]
    fn the_nearest_answer_covers_a_folder() {
        let at = scratch();
        let project = at.project("project", &[]);
        let inner = at.project("project/vendor/theirs", &[]);
        let answers = saved(&[(&project, true), (&project.join("vendor"), false)]);
        assert_eq!(answer(&project, &answers), Some(true));
        assert_eq!(answer(&at.project("project/src", &[]), &answers), Some(true));
        assert_eq!(answer(&inner, &answers), Some(false));
        assert_eq!(answer(&at.project("project-evil", &[]), &answers), None);
        assert_eq!(answer(Path::new("project"), &answers), None, "a relative path is nobody's");
    }

    #[test]
    fn a_linked_worktree_follows_its_checkout_and_a_forged_one_does_not() {
        let at = scratch();
        let project = at.project("project", &["CLAUDE.md"]);
        git(&project, &["init", "-q"]);
        git(&project, &["add", "-A"]);
        git(&project, &["commit", "-qm", "init"]);
        let worktree = at.root.join("data").join("task");
        git(&project, &["worktree", "add", "-q", "-b", "task", worktree.to_str().unwrap()]);
        let answers = saved(&[(&project, true)]);
        assert_eq!(answer(&worktree, &answers), Some(true));

        let forged = at.project("forged", &["CLAUDE.md"]);
        std::fs::copy(worktree.join(".git"), forged.join(".git")).unwrap();
        assert_eq!(answer(&forged, &answers), None, "the checkout does not list this folder");
    }

    #[test]
    fn a_launch_reads_the_saved_answer() {
        let at = scratch();
        let project = at.project("project", &["CLAUDE.md"]);
        assert!(!trusted_in_bridge(&project));
        remember(Some(&saved(&[(&project, true)])));
        assert!(trusted_in_bridge(&project));
        remember(Some(&saved(&[(&project, false)])));
        assert!(!trusted_in_bridge(&project), "a later no wins");
    }
}
