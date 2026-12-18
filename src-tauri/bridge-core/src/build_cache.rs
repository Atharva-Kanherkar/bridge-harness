use crate::git;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::RwLock;

static BUILD_CACHE_ROOT: RwLock<Option<PathBuf>> = RwLock::new(None);

const REDIRECTED: &[(&str, &str)] = &[
    ("CARGO_TARGET_DIR", "cargo-target"),
    ("BUN_INSTALL_CACHE_DIR", "bun"),
    ("npm_config_cache", "npm"),
];

pub fn register_root(root: impl Into<PathBuf>) {
    *BUILD_CACHE_ROOT
        .write()
        .expect("the build cache root lock is never poisoned") = Some(root.into());
}

fn root() -> Option<PathBuf> {
    BUILD_CACHE_ROOT
        .read()
        .expect("the build cache root lock is never poisoned")
        .clone()
}

pub fn repository_cache(cwd: &Path) -> Option<PathBuf> {
    repository_cache_in(&root()?, cwd)
}

pub fn repository_cache_in(root: &Path, cwd: &Path) -> Option<PathBuf> {
    let repo = git::main_worktree_root(cwd)?;
    let name = repo
        .file_name()
        .and_then(|value| value.to_str())
        .map(git::slug)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "repository".to_owned());
    Some(root.join(format!("{name}-{}", path_digest(&repo))))
}

fn path_digest(path: &Path) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(path.to_string_lossy().as_bytes());
    format!("{:x}", hasher.finalize())[..12].to_owned()
}

pub fn env_for(cwd: &Path) -> Vec<(&'static str, PathBuf)> {
    let Some(root) = root() else {
        return Vec::new();
    };
    variables_in(&root, cwd, |key| std::env::var_os(key).is_some())
}

pub fn variables_in(
    root: &Path,
    cwd: &Path,
    already_set: impl Fn(&str) -> bool,
) -> Vec<(&'static str, PathBuf)> {
    let Some(cache) = repository_cache_in(root, cwd) else {
        return Vec::new();
    };
    REDIRECTED
        .iter()
        .filter(|(key, _)| !already_set(key))
        .map(|(key, directory)| (*key, cache.join(directory)))
        .collect()
}

pub fn apply(command: &mut Command, cwd: &Path) -> Option<PathBuf> {
    apply_in(command, &root()?, cwd, |key| std::env::var_os(key).is_some())
}

fn apply_in(command: &mut Command, root: &Path, cwd: &Path, already_set: impl Fn(&str) -> bool) -> Option<PathBuf> {
    let cache = repository_cache_in(root, cwd)?;
    let variables: Vec<_> = REDIRECTED.iter().filter(|(key, _)| !already_set(key)).collect();
    if variables.is_empty() { return None; }
    for (key, directory) in variables {
        let value = cache.join(directory);
        let _ = std::fs::create_dir_all(&value);
        command.env(key, value);
    }
    Some(cache)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command as Process;

    fn git_cmd(cwd: &Path, args: &[&str]) {
        let output = Process::new("git")
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn repo_with_worktree(base: &Path, name: &str) -> (PathBuf, PathBuf) {
        let repo = base.join(name);
        std::fs::create_dir_all(&repo).unwrap();
        let repo = std::fs::canonicalize(&repo).unwrap();
        git_cmd(&repo, &["init", "-q", "-b", "main"]);
        git_cmd(&repo, &["config", "user.email", "t@example.invalid"]);
        git_cmd(&repo, &["config", "user.name", "Bridge Test"]);
        git_cmd(&repo, &["config", "commit.gpgsign", "false"]);
        std::fs::write(repo.join("base.txt"), "base\n").unwrap();
        git_cmd(&repo, &["add", "."]);
        git_cmd(&repo, &["commit", "-q", "-m", "base"]);
        let linked = base.join(format!("{name}-worker"));
        git_cmd(
            &repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "feat/x",
                linked.to_str().unwrap(),
                "HEAD",
            ],
        );
        (repo, linked)
    }

    fn root_for(dir: &tempfile::TempDir) -> PathBuf {
        dir.path().join("build-caches")
    }

    fn nothing_set(_: &str) -> bool {
        false
    }

    #[test]
    fn the_cache_is_keyed_by_repository_not_by_checkout() {
        let dir = tempfile::tempdir().unwrap();
        let root = root_for(&dir);
        let (repo, linked) = repo_with_worktree(dir.path(), "alpha");

        let from_repo = repository_cache_in(&root, &repo).unwrap();
        let from_worktree = repository_cache_in(&root, &linked).unwrap();
        assert_eq!(
            from_repo, from_worktree,
            "every checkout of one repository shares one cache",
        );

        let (other, _) = repo_with_worktree(dir.path(), "beta");
        assert_ne!(
            repository_cache_in(&root, &other).unwrap(),
            from_repo,
            "and two repositories never share one",
        );
    }

    #[test]
    fn repositories_with_the_same_name_get_separate_caches() {
        let dir = tempfile::tempdir().unwrap();
        let root = root_for(&dir);
        let left = dir.path().join("left");
        let right = dir.path().join("right");
        std::fs::create_dir_all(&left).unwrap();
        std::fs::create_dir_all(&right).unwrap();
        let (first, _) = repo_with_worktree(&left, "harness");
        let (second, _) = repo_with_worktree(&right, "harness");
        assert_ne!(
            repository_cache_in(&root, &first).unwrap(),
            repository_cache_in(&root, &second).unwrap(),
        );
    }

    #[test]
    fn a_directory_that_is_not_a_repository_gets_no_cache() {
        let dir = tempfile::tempdir().unwrap();
        let root = root_for(&dir);
        let scratch = dir.path().join("scratch");
        std::fs::create_dir_all(&scratch).unwrap();
        assert!(repository_cache_in(&root, &scratch).is_none());
        assert!(
            variables_in(&root, &scratch, nothing_set).is_empty(),
            "and no variables are set",
        );
    }

    #[test]
    fn every_redirected_variable_points_inside_the_repository_cache() {
        let dir = tempfile::tempdir().unwrap();
        let root = root_for(&dir);
        let (repo, linked) = repo_with_worktree(dir.path(), "alpha");
        let cache = repository_cache_in(&root, &repo).unwrap();
        let variables = variables_in(&root, &linked, nothing_set);
        assert_eq!(variables.len(), REDIRECTED.len());
        for (key, value) in variables {
            assert!(
                value.starts_with(&cache),
                "{key} points outside the cache: {}",
                value.display(),
            );
            assert!(
                !value.starts_with(&linked),
                "{key} still points into the checkout, which is the whole problem",
            );
        }
    }

    #[test]
    fn an_operator_set_variable_is_never_overridden() {
        let dir = tempfile::tempdir().unwrap();
        let root = root_for(&dir);
        let (repo, _) = repo_with_worktree(dir.path(), "alpha");
        let keys: Vec<&str> = variables_in(&root, &repo, |key| key == "CARGO_TARGET_DIR")
            .into_iter()
            .map(|(key, _)| key)
            .collect();
        assert!(
            !keys.contains(&"CARGO_TARGET_DIR"),
            "Bridge must not overwrite a deliberate choice: {keys:?}",
        );
        assert!(keys.contains(&"BUN_INSTALL_CACHE_DIR"), "{keys:?}");
    }

    #[test]
    fn apply_sets_the_variables_and_creates_the_directories() {
        let dir = tempfile::tempdir().unwrap();
        let root = root_for(&dir);
        let (repo, _) = repo_with_worktree(dir.path(), "alpha");
        let mut command = Process::new("true");
        let applied = apply_in(&mut command, &root, &repo, nothing_set).expect("a cache is applied");
        assert_eq!(applied, repository_cache_in(&root, &repo).unwrap());
        for (_, directory) in REDIRECTED {
            assert!(applied.join(directory).is_dir());
        }
        let mut already_configured = Process::new("true");
        assert!(apply_in(&mut already_configured, &root, &repo, |_| true).is_none());
        assert_eq!(already_configured.get_envs().count(), 0);

        let scratch = dir.path().join("scratch");
        std::fs::create_dir_all(&scratch).unwrap();
        let mut outside = Process::new("true");
        assert!(
            apply_in(&mut outside, &root, &scratch, nothing_set).is_none(),
            "and nothing is applied outside a repository",
        );
    }
}
