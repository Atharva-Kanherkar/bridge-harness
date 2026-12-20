use bridge_core::managed_agents::{self, ManagedAgentError};
use bridge_core::managed_payload::{ManagedPayloadStatus, ManagedPayloadStore};
use bridge_core::managed_runtime;

static MANAGED_ROOT: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn exclusive_managed_root(root: std::path::PathBuf) -> std::sync::MutexGuard<'static, ()> {
    let guard = MANAGED_ROOT
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    managed_runtime::register_managed_root(root);
    guard
}
use rusqlite::Connection;
use std::path::{Path, PathBuf};
use std::time::Instant;

fn empty_sessions_db() -> Connection {
    let db = Connection::open_in_memory().expect("in-memory db");
    db.execute_batch(
        "CREATE TABLE sessions (id TEXT PRIMARY KEY, harness TEXT, adapter_pid INTEGER, \
         adapter_process_identity TEXT);",
    )
    .expect("sessions schema");
    db
}

fn status_of(agent_id: &str) -> ManagedPayloadStatus {
    let root = managed_runtime::managed_root().expect("a managed root is registered");
    ManagedPayloadStore::new(root)
        .status(agent_id)
        .expect("status is readable")
}

fn tree_size(path: &Path) -> (u64, usize) {
    fn walk(path: &Path, bytes: &mut u64, files: &mut usize) {
        let Ok(entries) = std::fs::read_dir(path) else {
            return;
        };
        for entry in entries.flatten() {
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            if metadata.is_dir() {
                walk(&entry.path(), bytes, files);
            } else {
                *bytes += metadata.len();
                *files += 1;
            }
        }
    }
    let mut bytes = 0;
    let mut files = 0;
    walk(path, &mut bytes, &mut files);
    (bytes, files)
}

fn prove(agent_id: &str, user_owned: &Path) {
    let db = empty_sessions_db();
    println!("\n=== {agent_id} ===");

    assert!(
        matches!(status_of(agent_id), ManagedPayloadStatus::NotInstalled),
        "{agent_id} must start with no managed payload"
    );
    let before = std::fs::read(user_owned).ok();

    let started = Instant::now();
    let installed = managed_agents::install_managed_agent(agent_id)
        .unwrap_or_else(|error| panic!("{agent_id} install failed: {error}"));
    let install_time = started.elapsed();
    println!("  install: {:?} -> {:?}", install_time, installed.outcome);

    let ManagedPayloadStatus::Installed {
        receipt,
        entrypoint,
    } = status_of(agent_id)
    else {
        panic!("{agent_id} is not installed after a successful install");
    };
    let root = managed_runtime::managed_root().unwrap();
    let installation = root.join(&receipt.owned_paths[0]);
    let (bytes, files) = tree_size(&installation);
    println!(
        "  payload: {} MB across {files} files",
        bytes / (1024 * 1024)
    );
    println!(
        "  version: {} platform: {}",
        receipt.version, receipt.platform
    );
    println!("  entrypoint: {}", entrypoint.display());

    assert!(entrypoint.is_file(), "{agent_id} entrypoint is not a file");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&entrypoint).unwrap().permissions().mode();
        assert!(mode & 0o111 != 0, "{agent_id} entrypoint is not executable");
    }
    assert_eq!(
        symlinks_under(&installation),
        Vec::<PathBuf>::new(),
        "{agent_id} payload still contains symlinks"
    );

    assert!(
        matches!(status_of(agent_id), ManagedPayloadStatus::Installed { .. }),
        "{agent_id} status is not stable across reads"
    );

    let again = managed_agents::install_managed_agent(agent_id).expect("second install");
    println!("  reinstall-when-current: {:?}", again.outcome);

    let removed = managed_agents::uninstall_managed_agent(&db, agent_id)
        .unwrap_or_else(|error| panic!("{agent_id} uninstall failed: {error}"));
    println!("  uninstall: {:?}", removed.outcome);
    assert!(
        matches!(status_of(agent_id), ManagedPayloadStatus::NotInstalled),
        "{agent_id} still reports installed after uninstall"
    );
    assert!(
        !installation.exists(),
        "{agent_id} payload survived uninstall"
    );

    assert_eq!(
        std::fs::read(user_owned).ok(),
        before,
        "{agent_id} uninstall modified the user's own runtime at {}",
        user_owned.display()
    );

    let reinstalled = managed_agents::install_managed_agent(agent_id)
        .unwrap_or_else(|error| panic!("{agent_id} reinstall failed: {error}"));
    println!("  reinstall-after-removal: {:?}", reinstalled.outcome);
    assert!(matches!(
        status_of(agent_id),
        ManagedPayloadStatus::Installed { .. }
    ));

    managed_agents::uninstall_managed_agent(&db, agent_id).expect("final cleanup");
}

fn symlinks_under(path: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    fn walk(path: &Path, found: &mut Vec<PathBuf>) {
        let Ok(entries) = std::fs::read_dir(path) else {
            return;
        };
        for entry in entries.flatten() {
            let Ok(metadata) = std::fs::symlink_metadata(entry.path()) else {
                continue;
            };
            if metadata.file_type().is_symlink() {
                found.push(entry.path());
            } else if metadata.is_dir() {
                walk(&entry.path(), found);
            }
        }
    }
    walk(path, &mut found);
    found
}

#[test]
#[ignore = "fetches real vendor closures from npm; needs network, npm, and several minutes"]
fn the_full_lifecycle_holds_against_real_vendor_payloads() {
    let fixture = tempfile::tempdir().expect("temp managed root");
    let _root = exclusive_managed_root(fixture.path().join("managed-runtimes"));

    let user_owned = fixture.path().join("user-owned-runtime");
    std::fs::write(&user_owned, b"the user's own binary").expect("write user runtime");

    let recipes = managed_runtime::builtin_recipes();
    assert_eq!(recipes.len(), 3, "all three agents must have a recipe here");
    for (agent_id, _) in recipes {
        prove(agent_id, &user_owned);
    }

    println!("\nall three agents completed install -> uninstall -> reinstall");
}

#[test]
#[ignore = "fetches a real vendor closure from npm; needs network, npm, and several minutes"]
fn a_live_process_blocks_removal_of_a_real_payload() {
    let fixture = tempfile::tempdir().expect("temp managed root");
    let _root = exclusive_managed_root(fixture.path().join("managed-runtimes"));

    let agent_id = "opencode";
    managed_agents::install_managed_agent(agent_id).expect("install for the busy check");
    let ManagedPayloadStatus::Installed { receipt, .. } = status_of(agent_id) else {
        panic!("expected an installed payload");
    };
    let installation = managed_runtime::managed_root()
        .unwrap()
        .join(&receipt.owned_paths[0]);

    let db = empty_sessions_db();
    let pid = std::process::id();
    db.execute(
        "INSERT INTO sessions(id,harness,adapter_pid,adapter_process_identity) VALUES('s1',?1,?2,?3)",
        rusqlite::params![
            agent_id,
            i64::from(pid),
            bridge_core::adapters::process_identity(pid)
        ],
    )
    .expect("insert live session");

    let refused = managed_agents::uninstall_managed_agent(&db, agent_id)
        .expect_err("removal must be refused while a process is live");
    assert!(
        matches!(refused, ManagedAgentError::Busy { .. }),
        "expected a busy refusal, got {refused}"
    );
    assert!(
        installation.is_dir(),
        "the payload must survive a refused removal"
    );
    println!("live process refused removal: {refused}");

    db.execute("DELETE FROM sessions", [])
        .expect("clear sessions");
    managed_agents::uninstall_managed_agent(&db, agent_id).expect("removal after the process ends");
    assert!(!installation.exists());
}

#[test]
#[ignore = "network, npm, and several hundred megabytes"]
fn keeper_moves_codex_from_its_pin_to_npm_latest() {
    use bridge_core::agent_updates;
    let scratch = tempfile::tempdir().expect("scratch");
    let _root = exclusive_managed_root(scratch.path().join("managed"));

    managed_agents::install_managed_agent("codex").expect("the pin installs");
    let pinned = managed_agents::managed_version("codex").expect("a managed codex");
    assert_eq!(Some(pinned.as_str()), agent_updates::pinned_version("codex").as_deref());

    let latest = agent_updates::fetch_latest("@openai/codex").expect("npm answers");
    let target = agent_updates::target_version(agent_updates::VersionWindow::SameMajor, &pinned, Some(&latest));
    eprintln!("codex pin {pinned}, npm latest {latest}, target {target}");
    if target == pinned {
        eprintln!("npm has nothing newer than the pin; nothing to move to");
        return;
    }
    let started = Instant::now();
    managed_agents::install_version("codex", &target).expect("the keeper installs the newer release");
    eprintln!("codex {target} resolved, checked and promoted in {:.1}s", started.elapsed().as_secs_f64());

    assert_eq!(managed_agents::managed_version("codex").as_deref(), Some(target.as_str()));
    let entrypoint = managed_runtime::managed_entrypoint("codex").expect("the promoted entrypoint");
    let reported = std::process::Command::new(&entrypoint).arg("--version").output().expect("it runs");
    let reported = String::from_utf8_lossy(&reported.stdout);
    assert!(reported.contains(&target), "the promoted binary reports {reported:?}");

    let again = managed_agents::install_version("codex", &target).expect("converges");
    eprintln!("second pass: {again:?}");
}

#[test]
#[ignore = "network, npm, node, and several hundred megabytes"]
fn keeper_installs_the_newest_claude_sdk_inside_its_minor() {
    use bridge_core::agent_updates;
    let scratch = tempfile::tempdir().expect("scratch");
    let _root = exclusive_managed_root(scratch.path().join("managed"));

    let pinned = agent_updates::pinned_version("claude").expect("a claude pin");
    let latest = agent_updates::fetch_latest("@anthropic-ai/claude-agent-sdk").expect("npm answers");
    let target = agent_updates::target_version(agent_updates::VersionWindow::SameMinor, &pinned, Some(&latest));
    eprintln!("claude sdk pin {pinned}, npm latest {latest}, target {target}");
    let started = Instant::now();
    managed_agents::install_version("claude", &target).expect("the SDK closure installs and loads");
    eprintln!("claude {target} installed and checked in {:.1}s", started.elapsed().as_secs_f64());
    assert_eq!(managed_agents::managed_version("claude").as_deref(), Some(target.as_str()));
}
