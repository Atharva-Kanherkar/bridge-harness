//! `/bridge` in other agents, from the app's side: which app the command
//! starts, `bridge-deck --bridge-command add|remove|status`, and keeping the
//! command up to date each time Bridge opens.

use bridge_core::capability_projection::{CapabilityEnvironment, CapabilityHarness};
use bridge_core::continue_command::{self, Places, State};
use std::io;
use std::path::{Path, PathBuf};

/// The file that starts this copy of Bridge.
pub fn program() -> io::Result<PathBuf> {
    let running = std::env::current_exe()?;
    let variable = |name| std::env::var_os(name).map(PathBuf::from);
    Ok(own_appimage(&running, variable("APPDIR"), variable("APPIMAGE")).unwrap_or(running))
}

/// The AppImage `running` came out of. Another app's AppImage leaves the same
/// variables to everything started from it.
fn own_appimage(running: &Path, unpacked: Option<PathBuf>, appimage: Option<PathBuf>) -> Option<PathBuf> {
    appimage.filter(|_| unpacked.is_some_and(|unpacked| running.starts_with(unpacked)))
}

/// Whether `program` will still be there tomorrow. On a Mac that means an
/// Applications folder: Bridge also runs from the disk image it came in, and
/// macOS runs a fresh download from a folder it throws away.
fn is_settled(program: &Path, home: &Path, mac: bool) -> bool {
    !mac || [Path::new("/Applications"), &home.join("Applications")].iter().any(|folder| program.starts_with(folder))
}

fn places(data_dir: PathBuf) -> Result<Places, String> {
    let home = std::env::var_os("HOME").map(PathBuf::from).ok_or("Bridge can't find your home folder.")?;
    let app = program().map_err(|error| format!("Bridge can't find itself: {error}"))?;
    Ok(Places { home, environment: CapabilityEnvironment::from_process(), data_dir, app })
}

/// `places`, when its app may be what the command starts.
fn settled(places: Places) -> Result<Places, String> {
    if is_settled(&places.app, &places.home, cfg!(target_os = "macos")) {
        Ok(places)
    } else {
        Err("Move Bridge to your Applications folder first, then open it from there.".into())
    }
}

/// Bring the command up to date off the main thread. A development build
/// leaves it pointing at the installed app.
pub fn refresh_in_background(data_dir: PathBuf) {
    if cfg!(debug_assertions) {
        return;
    }
    std::thread::spawn(move || {
        match places(data_dir).and_then(settled).and_then(|places| continue_command::refresh(&places)) {
            Ok(agents) => {
                for (harness, state) in agents {
                    if let State::Blocked(reason) = state {
                        eprintln!("/bridge in {}: {reason}", label(harness));
                    }
                }
            }
            Err(reason) => eprintln!("/bridge: {reason}"),
        }
    });
}

fn label(harness: CapabilityHarness) -> &'static str {
    match harness {
        CapabilityHarness::Claude => "Claude Code",
        CapabilityHarness::Codex => "Codex",
        CapabilityHarness::OpenCode => "OpenCode",
    }
}

fn line(harness: CapabilityHarness, state: &State) -> String {
    let said = match (state, harness) {
        (State::Installed, CapabilityHarness::Codex) => "ready. Type $bridge. Codex asks about a new hook when it next starts: trust it once.",
        (State::Installed, _) => "ready. Type /bridge.",
        (State::Outdated, _) => "needs an update. Run --bridge-command add.",
        (State::Missing, _) => "off.",
        (State::Blocked(reason), _) => reason,
    };
    format!("{}: {said}", label(harness))
}

/// `bridge-deck --bridge-command add|remove|status`. Edits files and exits.
pub fn run_cli(action: &str) -> i32 {
    let done = crate::default_data_dir().ok_or_else(|| "Bridge can't find its data folder.".to_owned()).and_then(places).and_then(|places| match action {
        "add" => settled(places).and_then(|places| continue_command::turn_on(&places)),
        "remove" => continue_command::turn_off(&places),
        "status" => continue_command::overview(&places),
        _ => Err("Use --bridge-command add, remove or status.".into()),
    });
    match done {
        Ok(agents) if agents.is_empty() => println!("Bridge found no Claude Code, Codex or OpenCode on this computer."),
        Ok(agents) => {
            for (harness, state) in &agents {
                println!("{}", line(*harness, state));
            }
            return i32::from(agents.iter().any(|(_, state)| matches!(state, State::Blocked(_))));
        }
        Err(reason) => {
            eprintln!("{reason}");
            return 1;
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mac_app_counts_as_installed_only_from_an_applications_folder() {
        let home = Path::new("/Users/sam");
        let settled = |path: &str| is_settled(Path::new(path), home, true);
        assert!(settled("/Applications/Bridge.app/Contents/MacOS/bridge-deck"));
        assert!(settled("/Users/sam/Applications/Bridge.app/Contents/MacOS/bridge-deck"));
        assert!(!settled("/Volumes/Bridge/Bridge.app/Contents/MacOS/bridge-deck"));
        assert!(!settled("/private/var/folders/x/AppTranslocation/1/d/Bridge.app/Contents/MacOS/bridge-deck"));
        assert!(!settled("/ApplicationsOld/Bridge.app/Contents/MacOS/bridge-deck"));
        assert!(is_settled(Path::new("/usr/bin/bridge-deck"), home, false));
    }

    #[test]
    fn an_appimage_counts_only_when_this_copy_came_out_of_it() {
        let path = |path: &str| Some(PathBuf::from(path));
        let bridge = Path::new("/tmp/.mount_Bridge/usr/bin/bridge-deck");
        assert_eq!(own_appimage(bridge, path("/tmp/.mount_Bridge"), path("/home/sam/Bridge.AppImage")), path("/home/sam/Bridge.AppImage"));
        assert_eq!(own_appimage(Path::new("/usr/bin/bridge-deck"), path("/tmp/.mount_Editor"), path("/home/sam/Editor.AppImage")), None);
        assert_eq!(own_appimage(bridge, None, path("/home/sam/Editor.AppImage")), None);
    }

    #[test]
    fn each_line_says_what_to_type_or_what_is_wrong() {
        assert_eq!(line(CapabilityHarness::Claude, &State::Installed), "Claude Code: ready. Type /bridge.");
        assert!(line(CapabilityHarness::Codex, &State::Installed).contains("$bridge"));
        assert_eq!(line(CapabilityHarness::OpenCode, &State::Blocked("why".into())), "OpenCode: why");
    }
}
