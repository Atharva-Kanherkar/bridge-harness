//! The agent keeper's readers of untrusted input: npm's `latest` document, the
//! lockfile npm resolves for an update, a `--version` line, and the version
//! window. None of them may panic, and each answer must hold its promise:
//!
//! - an accepted `latest` is an exact release, never a prerelease or a range;
//! - an accepted closure pins every package to a SHA-512 from
//!   registry.npmjs.org, names exactly the release asked for, and for Codex
//!   and OpenCode holds only the vendor's packages;
//! - a target is never below the pin and never outside the agent's window;
//! - a version read from a line is a full `x.y.z` that the line contains.
#![no_main]

use bridge_core::agent_updates::{
    check_closure, first_version, parse_latest, parse_release, target_version, upstream_for, VersionWindow,
};
use libfuzzer_sys::fuzz_target;
use serde_json::Value;

const AGENTS: [&str; 3] = ["claude", "codex", "opencode"];

fn vendor_names(agent: &str) -> Option<&'static [&'static str]> {
    match agent {
        "codex" => Some(&["@openai/codex"]),
        "opencode" => Some(&["opencode"]),
        _ => None,
    }
}

fn vendor_owns(names: &[&str], package: &str) -> bool {
    names.iter().any(|name| package == *name || package.strip_prefix(name).is_some_and(|rest| rest.starts_with('-')))
}

fuzz_target!(|data: &[u8]| {
    let Some((&selector, rest)) = data.split_first() else { return };
    let text = String::from_utf8_lossy(rest);
    match selector % 4 {
        0 => {
            if let Ok(version) = parse_latest(rest) {
                let parsed = parse_release(&version).expect("an accepted latest is an exact release");
                assert!(parsed.pre.is_empty() && parsed.build.is_empty());
                assert_eq!(parsed.to_string(), version);
            }
        }
        1 => {
            let agent_id = AGENTS[usize::from(selector / 4) % AGENTS.len()];
            let agent = upstream_for(agent_id).unwrap();
            // The release asked for rides in the first line; the lockfile is the rest.
            let (version, lockfile) = text.split_once('\n').unwrap_or(("1.0.0", &text));
            if check_closure(agent, version, lockfile).is_ok() {
                let value: Value = serde_json::from_str(lockfile).expect("an accepted lockfile is JSON");
                let packages = value["packages"].as_object().expect("it lists packages");
                assert_eq!(packages[&format!("node_modules/{}", agent.package)]["version"].as_str(), Some(version));
                for (path, entry) in packages.iter().filter(|(path, _)| !path.is_empty()) {
                    assert!(path.starts_with("node_modules/"), "{path}");
                    assert!(
                        entry["integrity"]
                            .as_str()
                            .is_some_and(|value| value.strip_prefix("sha512-").is_some_and(|d| !d.is_empty())),
                        "{path}"
                    );
                    let resolved = entry["resolved"].as_str().expect("resolved URL");
                    let rest = resolved.strip_prefix("https://registry.npmjs.org/").expect("registry URL");
                    let (resolved_pkg, tarball) = rest.split_once("/-/").expect("tarball path");
                    assert!(!resolved_pkg.is_empty() && !tarball.is_empty() && !tarball.contains('/'));
                    assert_ne!(entry["link"].as_bool(), Some(true), "{path}");
                    assert_ne!(entry["inBundle"].as_bool(), Some(true), "{path}");
                    assert_ne!(entry["bundled"].as_bool(), Some(true), "{path}");
                    if let Some(names) = vendor_names(agent_id) {
                        let name = path.rsplit_once("node_modules/").map_or(path.as_str(), |(_, name)| name);
                        assert!(vendor_owns(names, name), "{name} is not the vendor's");
                        assert!(vendor_owns(names, resolved_pkg), "{resolved_pkg} is not the vendor's");
                        if let Some(alias) = entry.get("name") {
                            assert!(alias.as_str().is_some_and(|a| vendor_owns(names, a)), "{path} aliases {alias}");
                        }
                    }
                }
            }
        }
        2 => {
            let window = if selector & 4 == 0 { VersionWindow::SameMinor } else { VersionWindow::SameMajor };
            let (pin, upstream) = text.split_once('\n').unwrap_or((&text, ""));
            let target = target_version(window, pin, Some(upstream));
            match (parse_release(pin), parse_release(&target)) {
                (Some(pinned), Some(chosen)) => {
                    assert!(chosen >= pinned, "{target} is below the pin {pin}");
                    assert_eq!(chosen.major, pinned.major);
                    if window == VersionWindow::SameMinor {
                        assert_eq!(chosen.minor, pinned.minor);
                    }
                    if chosen != pinned {
                        assert_eq!(parse_release(upstream).as_ref(), Some(&chosen), "a target other than the pin is the upstream release");
                    }
                }
                // A pin that is not a release is kept as it is.
                (None, _) => assert_eq!(target, pin),
                (Some(_), None) => panic!("a release pin produced {target:?}"),
            }
        }
        _ => {
            if let Some(version) = first_version(&text) {
                assert!(text.contains(&version.to_string()), "{version} is not in {text:?}");
                assert!(version.pre.is_empty() && version.build.is_empty());
            }
        }
    }
});
