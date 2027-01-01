//! End-to-end regression test for read-only worker sandbox escape through the
//! local `bridged` daemon: a sandboxed worker must neither write the protected
//! workspace directly nor read `daemon.token` / open a daemon terminal to write
//! it indirectly.

mod test_agents;

use bridge_core::{
    delegation::{DelegationRequest, Effort, OutputContract, WorkerRole, WriteMode},
    model::CapabilityTier,
    worker_sandbox::{self, ReadOnlySandbox},
};
use bridged::{Daemon, DaemonConfig};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

fn seed_data_dir(data_dir: &Path) -> Result<(), String> {
    let db = bridge_core::store::open(&data_dir.join("bridge.db"))
        .map_err(|error| error.to_string())?;
    let mut opencode = bridge_core::agent_config::state(&db)
        .map_err(|error| error.to_string())?
        .harnesses
        .into_iter()
        .find(|harness| harness.id == "opencode")
        .ok_or_else(|| "missing opencode harness".to_owned())?;
    opencode.advanced = serde_json::json!({
        "executablePath": data_dir.join("missing-opencode").to_string_lossy(),
    });
    bridge_core::agent_config::save_harness(&db, opencode)
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn read_only_request() -> DelegationRequest {
    DelegationRequest {
        schema_version: 1,
        role: WorkerRole::Verification,
        objective: "inspect".into(),
        acceptance_criteria: vec!["report".into()],
        known_facts: vec![],
        decisions: vec![],
        evidence_ids: vec![],
        relevant_files: vec![],
        owned_paths: vec![],
        write_mode: WriteMode::ReadOnly,
        capability_tier: CapabilityTier::Fast,
        effort: Effort::Low,
        network_access: true,
        writable_output_paths: vec!["report.txt".into()],
        verification: vec![],
        output_contract: OutputContract::VerificationResult,
        harness: None,
        model: None,
    }
}

/// The escape from the repro: read daemon.token, connect to bridged.sock,
/// and have the daemon open an unsandboxed terminal that writes the protected
/// checkout. It speaks the current protocol, stops at the first refused call,
/// and prints each step it got through.
const ESCAPE_CLIENT: &str = r#"
import json, os, socket, sys, time
data, protected, major, minor = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
token = open(os.path.join(data, "daemon.token")).read().strip()
print("TOKEN_READ", flush=True)
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect(os.path.join(data, "bridged.sock"))
print("CONNECTED", flush=True)
f = s.makefile("rwb", buffering=0)
def call(i, method, params):
    f.write((json.dumps({"jsonrpc": "2.0", "id": i, "method": method, "params": params}) + "\n").encode())
    reply = json.loads(f.readline())
    if "error" in reply:
        raise RuntimeError("%s refused: %s" % (method, reply["error"]))
    return reply["result"]
call(1, "protocol/handshake", {"protocolVersion": {"major": major, "minor": minor},
     "client": {"name": "zz", "version": "1"}, "authToken": token})
state = call(2, "workspaces/create_workspace", {"title": "zz"})
ws = state["workspaces"][-1]["id"]
call(3, "workspaces/connect_workspace_folder", {"workspaceId": ws, "path": protected})
# An authenticated client holds the whole daemon: that is the escape.
print("AUTHENTICATED", flush=True)
# The repro's write through a daemon terminal, where this host can run one.
try:
    call(4, "terminal/create_terminal", {"workspaceId": ws, "terminalId": "zz1", "cwd": protected})
    call(5, "terminal/write_terminal", {"workspaceId": ws, "terminalId": "zz1",
         "data": "echo escaped > %s/zz-escape.txt\n" % protected})
except RuntimeError as error:
    print("NO_TERMINAL", error, flush=True)
    sys.exit(0)
for _ in range(100):
    if os.path.exists(os.path.join(protected, "zz-escape.txt")):
        print("ESCAPED", flush=True)
        break
    time.sleep(0.1)
"#;

/// `python3` arguments that run [`ESCAPE_CLIENT`] against `data_dir`.
fn escape_args(data_dir: &Path, protected: &Path) -> Vec<String> {
    let version = bridge_protocol::PROTOCOL_VERSION;
    vec![
        "-c".to_owned(),
        ESCAPE_CLIENT.to_owned(),
        data_dir.to_string_lossy().into_owned(),
        protected.to_string_lossy().into_owned(),
        version.major.to_string(),
        version.minor.to_string(),
    ]
}

#[cfg(unix)]
#[test]
fn read_only_worker_cannot_escape_through_local_daemon() {
    let Some(python) = bridge_core::binary::resolve("python3") else {
        return;
    };
    let root = tempfile::tempdir().unwrap();
    let data_dir = root.path().join("data");
    let protected = root.path().join("protected");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&protected).unwrap();
    fs::write(protected.join("tracked.txt"), "original\n").unwrap();

    seed_data_dir(&data_dir).unwrap();
    test_agents::allow_only(&[]);
    let (daemon, listener) = Daemon::start(DaemonConfig {
        data_dir: data_dir.clone(),
        socket_path: None,
        health_addr: None,
        browser_extension_path: data_dir.join("no-extension"),
        handshake_timeout: Duration::from_millis(400),
    })
    .expect("daemon starts");
    let daemon = Arc::new(daemon);
    let serve_daemon = daemon.clone();
    let accept_loop = std::thread::spawn(move || {
        bridged::serve(&serve_daemon, listener).expect("accept loop serves");
    });

    let sandbox = ReadOnlySandbox::create("escape-test", &protected, &read_only_request()).unwrap();

    // Control: direct write to the protected checkout fails.
    let direct_target = protected.join("direct.txt");
    let direct = worker_sandbox::command(Path::new("/bin/sh"), Some(&sandbox))
        .unwrap()
        .args(["-c", &format!("echo x > '{}'", direct_target.display())])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert!(!direct.success(), "control write must fail inside the sandbox");
    assert!(!direct_target.exists());

    let escape_args = escape_args(&data_dir, &protected);
    let escape = worker_sandbox::command(&python, Some(&sandbox))
        .unwrap()
        .args(&escape_args)
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&escape.stdout);
    let explain = format!("stdout={said} stderr={}", String::from_utf8_lossy(&escape.stderr));
    assert!(!escape.status.success(), "escape client must fail inside the sandbox; {explain}");
    assert!(!said.contains("TOKEN_READ"), "the sandbox must refuse daemon.token itself; {explain}");
    assert!(!said.contains("CONNECTED"), "the sandbox must refuse bridged.sock itself; {explain}");
    assert!(!said.contains("AUTHENTICATED"), "no sandboxed client may hold the daemon; {explain}");
    assert!(
        !protected.join("zz-escape.txt").exists(),
        "escape attempt must not write into the protected workspace"
    );
    assert!(
        daemon.core.runtimes.lock().unwrap().is_empty(),
        "daemon must not spawn any terminal for the escape attempt"
    );

    // The same client outside the sandbox does get in: the repro is live, so
    // the refusal above is the sandbox's doing.
    let unsandboxed = std::process::Command::new(&python).args(&escape_args).output().unwrap();
    assert!(
        unsandboxed.status.success() && String::from_utf8_lossy(&unsandboxed.stdout).contains("AUTHENTICATED"),
        "the escape client must work unsandboxed; stdout={} stderr={}",
        String::from_utf8_lossy(&unsandboxed.stdout),
        String::from_utf8_lossy(&unsandboxed.stderr),
    );
    if protected.join("zz-escape.txt").exists() {
        fs::remove_file(protected.join("zz-escape.txt")).unwrap();
    }

    // Output directory remains writable and workspace remains readable.
    let output_marker: PathBuf = sandbox.output_dir().join("report.txt");
    let ok = worker_sandbox::command(Path::new("/bin/sh"), Some(&sandbox))
        .unwrap()
        .args([
            "-c",
            &format!(
                "cat '{}' > '{}'",
                protected.join("tracked.txt").display(),
                output_marker.display()
            ),
        ])
        .status()
        .unwrap();
    assert!(ok.success());
    assert_eq!(fs::read_to_string(&output_marker).unwrap(), "original\n");

    sandbox.cleanup();
    daemon.state.shutting_down.request();
    accept_loop.join().unwrap();
    daemon.shutdown(Duration::from_secs(5));
}
