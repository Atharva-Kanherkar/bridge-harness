use serde::{Deserialize, Serialize};
use std::path::Path;

pub const TCC_PROTECTED_FOLDERS: [&str; 3] = ["Desktop", "Documents", "Downloads"];

pub const TCC_WARNING_ID: &str = "macos-tcc-protected-path";
pub const ADHOC_WARNING_ID: &str = "macos-adhoc-signature";

const README_SECTION: &str = "\u{201c}macOS file access prompts\u{201d} in README.md";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthWarning {
    pub id: String,
    pub title: String,
    pub detail: String,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SigningIdentity {
    Stable,
    AdHoc,
    Unsigned,
    Unknown,
}

pub fn tcc_protected_folder(path: &Path, home: &Path) -> Option<&'static str> {
    TCC_PROTECTED_FOLDERS
        .into_iter()
        .find(|folder| path.starts_with(home.join(folder)))
}

pub fn signing_identity(codesign_output: &str) -> SigningIdentity {
    if codesign_output.contains("code object is not signed at all") {
        return SigningIdentity::Unsigned;
    }
    let lines: Vec<&str> = codesign_output.lines().map(str::trim).collect();
    if lines.iter().any(|line| {
        *line == "Signature=adhoc"
            || (line.starts_with("CodeDirectory") && line.contains("(adhoc"))
    }) {
        return SigningIdentity::AdHoc;
    }
    if lines.iter().any(|line| {
        line.starts_with("Authority=")
            || (line.strip_prefix("TeamIdentifier=")
                .is_some_and(|team| !team.is_empty() && team != "not set"))
    }) {
        return SigningIdentity::Stable;
    }
    SigningIdentity::Unknown
}

pub fn macos_warnings(
    registered_paths: impl IntoIterator<Item = String>,
    home: Option<&Path>,
    signing: SigningIdentity,
) -> Vec<HealthWarning> {
    let mut warnings = Vec::new();
    if let Some(home) = home {
        let mut offending: Vec<String> = registered_paths
            .into_iter()
            .filter(|path| tcc_protected_folder(Path::new(path), home).is_some())
            .collect();
        offending.sort();
        offending.dedup();
        if !offending.is_empty() {
            warnings.push(HealthWarning {
                id: TCC_WARNING_ID.into(),
                title: "Project folders sit inside macOS-protected locations".into(),
                detail: format!(
                    "These registered folders are inside ~/Desktop, ~/Documents, or ~/Downloads, \
                     which macOS gates behind per-app file-access consent. Bridge and the agent \
                     processes it launches can each trigger repeated \u{201c}would like to \
                     access\u{201d} permission prompts, and a denied prompt becomes silent \
                     file-access failures. Move the folders somewhere unprotected such as ~/Code, \
                     or grant Bridge Full Disk Access \u{2014} see {README_SECTION}."
                ),
                paths: offending,
            });
        }
    }
    if matches!(signing, SigningIdentity::AdHoc | SigningIdentity::Unsigned) {
        warnings.push(HealthWarning {
            id: ADHOC_WARNING_ID.into(),
            title: "This build is ad-hoc signed \u{2014} file-access grants reset on every rebuild"
                .into(),
            detail: format!(
                "The running Bridge binary has no stable code-signing identity (codesign reports \
                 an ad-hoc or missing signature). macOS keys Desktop, Documents, and Downloads \
                 access grants to that identity, so every rebuild invalidates them and the \
                 permission prompts come back. Sign development builds with a stable identity, or \
                 expect to re-approve access after each rebuild \u{2014} see {README_SECTION}."
            ),
            paths: Vec::new(),
        });
    }
    warnings
}

pub fn macos_environment_warnings(core: &crate::BridgeCore) -> Vec<HealthWarning> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = core;
        Vec::new()
    }
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var_os("HOME").map(std::path::PathBuf::from);
        macos_warnings(
            registered_paths(core),
            home.as_deref(),
            current_exe_signing_identity(),
        )
    }
}

#[cfg(target_os = "macos")]
fn registered_paths(core: &crate::BridgeCore) -> Vec<String> {
    core.state_snapshot()
        .map(|state| {
            state
                .projects
                .into_iter()
                .map(|project| project.path)
                .chain(state.workspaces.into_iter().filter_map(|workspace| workspace.path))
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(target_os = "macos")]
fn current_exe_signing_identity() -> SigningIdentity {
    let Ok(exe) = std::env::current_exe() else {
        return SigningIdentity::Unknown;
    };
    let Ok(output) = std::process::Command::new("/usr/bin/codesign")
        .args(["--display", "--verbose"])
        .arg(&exe)
        .output()
    else {
        return SigningIdentity::Unknown;
    };
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    signing_identity(&text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn home() -> PathBuf {
        PathBuf::from("/Users/dev")
    }

    #[test]
    fn a_path_under_a_protected_folder_is_detected_and_names_the_folder() {
        for (path, folder) in [
            ("/Users/dev/Desktop/app", "Desktop"),
            ("/Users/dev/Documents/repos/bridge", "Documents"),
            ("/Users/dev/Downloads", "Downloads"),
        ] {
            assert_eq!(tcc_protected_folder(Path::new(path), &home()), Some(folder), "{path}");
        }
    }

    #[test]
    fn similar_names_siblings_and_relative_paths_are_not_protected() {
        for path in [
            "/Users/dev/DesktopBackup/app",
            "/Users/dev/Code/Documents",
            "/Users/dev",
            "/Users/other/Documents/app",
            "Documents/app",
        ] {
            assert_eq!(tcc_protected_folder(Path::new(path), &home()), None, "{path}");
        }
    }

    #[test]
    fn codesign_output_classifies_every_identity_shape() {
        let adhoc = "Executable=/tmp/bridge\nIdentifier=bridge\n\
                     CodeDirectory v=20400 size=568 flags=0x2(adhoc) hashes=12+0 location=embedded\n\
                     Signature=adhoc\nTeamIdentifier=not set\n";
        assert_eq!(signing_identity(adhoc), SigningIdentity::AdHoc);

        let linker = "CodeDirectory v=20400 size=568 flags=0x20002(adhoc,linker-signed) \
                      hashes=12+0 location=embedded\nSignature=adhoc\nTeamIdentifier=not set\n";
        assert_eq!(signing_identity(linker), SigningIdentity::AdHoc);

        let developer_id = "Executable=/Applications/Bridge.app/Contents/MacOS/Bridge\n\
                            CodeDirectory v=34816 size=1980 flags=0x10000(runtime) hashes=50+7 location=embedded\n\
                            Signature size=8968\nAuthority=Developer ID Application: Example Corp (ABCDE12345)\n\
                            TeamIdentifier=ABCDE12345\n";
        assert_eq!(signing_identity(developer_id), SigningIdentity::Stable);

        let team_only = "CodeDirectory v=34816 size=1980 flags=0x10000(runtime)\n\
                         Signature size=8968\nTeamIdentifier=ABCDE12345\n";
        assert_eq!(signing_identity(team_only), SigningIdentity::Stable);

        let unsigned = "/tmp/bridge: code object is not signed at all";
        assert_eq!(signing_identity(unsigned), SigningIdentity::Unsigned);

        assert_eq!(signing_identity(""), SigningIdentity::Unknown);
        assert_eq!(signing_identity("some unexpected output"), SigningIdentity::Unknown);
    }

    #[test]
    fn offending_paths_aggregate_into_one_sorted_deduplicated_warning() {
        let warnings = macos_warnings(
            [
                "/Users/dev/Documents/b".to_owned(),
                "/Users/dev/Code/safe".to_owned(),
                "/Users/dev/Desktop/a".to_owned(),
                "/Users/dev/Documents/b".to_owned(),
            ],
            Some(&home()),
            SigningIdentity::Stable,
        );
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0].id, TCC_WARNING_ID);
        assert_eq!(warnings[0].paths, ["/Users/dev/Desktop/a", "/Users/dev/Documents/b"]);
    }

    #[test]
    fn adhoc_and_unsigned_warn_while_stable_and_unknown_stay_silent() {
        for signing in [SigningIdentity::AdHoc, SigningIdentity::Unsigned] {
            let warnings = macos_warnings([], Some(&home()), signing);
            assert_eq!(warnings.len(), 1, "{signing:?}");
            assert_eq!(warnings[0].id, ADHOC_WARNING_ID);
            assert!(warnings[0].paths.is_empty());
        }
        for signing in [SigningIdentity::Stable, SigningIdentity::Unknown] {
            assert!(macos_warnings([], Some(&home()), signing).is_empty(), "{signing:?}");
        }
    }

    #[test]
    fn both_warnings_explain_the_prompt_symptom_and_point_at_the_readme() {
        let warnings = macos_warnings(
            ["/Users/dev/Downloads/repo".to_owned()],
            Some(&home()),
            SigningIdentity::AdHoc,
        );
        assert_eq!(
            warnings.iter().map(|warning| warning.id.as_str()).collect::<Vec<_>>(),
            [TCC_WARNING_ID, ADHOC_WARNING_ID],
            "deterministic order: paths first"
        );
        for warning in &warnings {
            assert!(warning.detail.contains("prompt"), "{}: names the symptom", warning.id);
            assert!(
                warning.detail.contains("macOS file access prompts")
                    && warning.detail.contains("README.md"),
                "{}: points at the README section",
                warning.id
            );
        }
    }

    #[test]
    fn no_home_and_clean_facts_produce_no_warnings() {
        assert!(macos_warnings(
            ["/Users/dev/Documents/app".to_owned()],
            None,
            SigningIdentity::Stable
        )
        .is_empty());
        assert!(macos_warnings([], Some(&home()), SigningIdentity::Stable).is_empty());
    }
}
