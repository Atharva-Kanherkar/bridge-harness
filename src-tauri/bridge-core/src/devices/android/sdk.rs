//! Finding the Android SDK. Looked up per call, so an install or a changed
//! setting works without a restart.

use std::path::{Path, PathBuf};

use crate::devices::{DeviceError, DeviceErrorCode, Result};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AndroidSdk {
    /// `None` when only a standalone adb was found.
    pub root: Option<PathBuf>,
    pub adb: PathBuf,
    /// `None` without the SDK emulator package: phones work, AVDs do not.
    pub emulator: Option<PathBuf>,
}

pub fn discover() -> Result<AndroidSdk> {
    let env = |key: &str| std::env::var_os(key).filter(|value| !value.is_empty()).map(PathBuf::from);
    let mut roots: Vec<PathBuf> = [env("ANDROID_HOME"), env("ANDROID_SDK_ROOT")].into_iter().flatten().collect();
    if let Some(home) = env("HOME") {
        roots.push(default_root(&home, cfg!(target_os = "macos")));
    }
    discover_in(&roots, &|path| path.is_file(), || which::which("adb").ok())
        .ok_or_else(|| DeviceError::new(DeviceErrorCode::SdkMissing, "Android SDK not found. Install Android Studio, or set ANDROID_HOME to your SDK."))
}

fn default_root(home: &Path, macos: bool) -> PathBuf {
    if macos { home.join("Library/Android/sdk") } else { home.join("Android/Sdk") }
}

/// A full SDK wins over an earlier adb-only root, so AVDs stay available.
fn discover_in(roots: &[PathBuf], exists: &dyn Fn(&Path) -> bool, adb_on_path: impl FnOnce() -> Option<PathBuf>) -> Option<AndroidSdk> {
    let mut adb_only = None;
    for root in roots {
        let adb = root.join("platform-tools/adb");
        if !exists(&adb) {
            continue;
        }
        let emulator = root.join("emulator/emulator");
        let full = exists(&emulator);
        let found = AndroidSdk { root: Some(root.clone()), adb, emulator: full.then_some(emulator) };
        if full {
            return Some(found);
        }
        adb_only.get_or_insert(found);
    }
    adb_only.or_else(|| adb_on_path().map(|adb| AndroidSdk { root: None, adb, emulator: None }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn find(files: &[&str], path_adb: Option<&str>) -> Option<AndroidSdk> {
        discover_in(&["/a".into(), "/b".into()], &|path| files.iter().any(|file| Path::new(file) == path), || path_adb.map(PathBuf::from))
    }

    #[test]
    fn a_full_sdk_wins_over_an_earlier_adb_only_root() {
        let sdk = find(&["/a/platform-tools/adb", "/b/platform-tools/adb", "/b/emulator/emulator"], None).unwrap();
        assert_eq!(sdk.root, Some("/b".into()));
        assert_eq!(sdk.emulator, Some("/b/emulator/emulator".into()));
    }

    #[test]
    fn adb_alone_is_enough_for_phones() {
        let rooted = find(&["/a/platform-tools/adb"], Some("/usr/bin/adb")).unwrap();
        assert_eq!((rooted.root, rooted.emulator), (Some("/a".into()), None));
        let standalone = find(&[], Some("/usr/bin/adb")).unwrap();
        assert_eq!((standalone.root, standalone.adb), (None, "/usr/bin/adb".into()));
        assert_eq!(find(&[], None), None);
    }
}
