//! Bridge Bench end to end: the real daemon, the real `bridge bench --json`,
//! real mining, replay in the OS sandbox and grading. Only the models are
//! fake (`testing/fixtures/bench-e2e/model.mjs`), and what they say follows
//! from the prompt, so a verdict that changes here changed because Bridge did.

// A test harness: a failed unwrap or expect in a helper is the test failing.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use bridge_client::{DaemonClient, Endpoint};
use bridge_core::bench::models::pick_judge;
use bridge_core::bench::replay::copies_root;
use bridge_core::worker_sandbox::{self, ReadOnlySandbox};
use bridge_protocol::messages::BenchModel;
use bridge_protocol::MethodName;
use rusqlite::params;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Once};
use std::time::{Duration, Instant};

const REPEATS: usize = 3;

/// Title, family, verdict and tier of every chat a run replays.
const EXPECTED: [(&str, &str, &str, &str); 3] = [
    ("fix: double", "fix", "resolved", "reference_review"),
    ("fix: triple", "fix", "unresolved", "hidden_tests"),
    ("feat: greet", "feature", "unresolved", "reference_review"),
];

/// Every test here runs with the fake models; set once, before any daemon
/// starts, because the environment is process-wide. The home folder is empty,
/// so no sign-in, skill or connector of the person running this is used.
fn fake_models() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let fixtures = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../testing/fixtures/bench-e2e").canonicalize().unwrap();
        let mut paths = vec![fixtures.join("bin")];
        paths.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()));
        std::env::set_var("PATH", std::env::join_paths(paths).unwrap());
        std::env::set_var("BRIDGE_CLAUDE_SIDECAR", fixtures.join("sidecar.mjs"));
        let home = Path::new(env!("CARGO_TARGET_TMPDIR")).join("bench-home");
        std::fs::create_dir_all(&home).unwrap();
        std::env::set_var("HOME", home);
    });
}

/// Whether this machine can isolate a replay. Bridge refuses to benchmark
/// where it cannot, so there is nothing to test there; a machine that says it
/// must have a sandbox fails instead.
fn can_isolate() -> bool {
    let root = tempfile::tempdir().unwrap();
    let works = ReadOnlySandbox::replay(&root.path().join("probe"), &[])
        .and_then(|sandbox| worker_sandbox::command(Path::new("/bin/sh"), Some(&sandbox)))
        .is_ok_and(|mut command| command.args(["-c", "exit 0"]).status().is_ok_and(|status| status.success()));
    assert!(works || std::env::var_os("BRIDGE_REQUIRE_SANDBOX").is_none_or(|value| value != "1"), "BRIDGE_REQUIRE_SANDBOX=1, and this machine cannot isolate a replay");
    if !works {
        eprintln!("skipped: this machine cannot isolate a replay");
    }
    works
}

/// A repository whose commits are a minute apart on a clock of its own.
struct Repo {
    path: PathBuf,
    clock: i64,
}

impl Repo {
    /// A repository with one commit, which every chat starts from.
    fn new(path: PathBuf) -> (Self, String) {
        std::fs::create_dir(&path).unwrap();
        let mut repo = Self { path, clock: 1_790_000_000 };
        repo.git(&["init", "-q", "-b", "main"]);
        let start = repo.commit(
            "chore: start",
            &[
                ("package.json", r#"{"type":"module","scripts":{"test":"node --test"}}"#),
                ("double.js", "export const double = (n) => n + 1;\n"),
                ("triple.js", "export const triple = (n) => n + 1;\n"),
                ("keep.test.js", &expects("double", 1, 2)),
            ],
        );
        (repo, start)
    }

    fn git(&self, args: &[&str]) -> String {
        let at = format!("{} +0000", self.clock);
        let output = Command::new("git")
            .current_dir(&self.path)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_DATE", &at)
            .env("GIT_COMMITTER_DATE", &at)
            .args(["-c", "user.name=T", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false"])
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    fn commit(&mut self, subject: &str, files: &[(&str, &str)]) -> String {
        self.clock += 60;
        for (name, text) in files {
            std::fs::write(self.path.join(name), text).unwrap();
        }
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "-m", subject]);
        self.git(&["rev-parse", "HEAD"])
    }

    /// Everything a benchmark must leave alone: refs, index and every file.
    fn snapshot(&self) -> BTreeMap<String, Vec<u8>> {
        let mut found = BTreeMap::from([
            ("HEAD".to_owned(), self.git(&["rev-parse", "HEAD"]).into_bytes()),
            ("refs".to_owned(), self.git(&["for-each-ref"]).into_bytes()),
            ("worktrees".to_owned(), self.git(&["worktree", "list"]).into_bytes()),
            ("status".to_owned(), self.git(&["status", "--porcelain", "--ignored"]).into_bytes()),
        ]);
        for entry in std::fs::read_dir(&self.path).unwrap() {
            let entry = entry.unwrap();
            if entry.file_type().unwrap().is_file() {
                found.insert(format!("./{}", entry.file_name().to_string_lossy()), std::fs::read(entry.path()).unwrap());
            }
        }
        found
    }
}

/// One finished chat: what the person asked, and the pull request it became.
struct Chat<'a> {
    title: &'a str,
    messages: &'a [&'a str],
    accepted: &'a [(&'a str, &'a str)],
}

struct World {
    scratch: tempfile::TempDir,
    /// Chats a run can finish, and one whose agent never does. A run takes
    /// every chat of a project, so they are two.
    graded: Repo,
    endless: Repo,
    daemon: Arc<bridged::Daemon>,
    accept_loop: Option<std::thread::JoinHandle<()>>,
}

impl World {
    fn new() -> Self {
        fake_models();
        // A Unix socket path has to fit in about 100 bytes, which the default
        // temporary folder can use up by itself.
        let scratch = tempfile::Builder::new().prefix("bb").tempdir_in("/tmp").unwrap();
        let data = scratch.path().join("data");
        std::fs::create_dir(&data).unwrap();
        let db = bridge_core::store::open(&data.join("bridge.db")).unwrap();
        let mut opencode = bridge_core::agent_config::state(&db).unwrap().harnesses.into_iter().find(|harness| harness.id == "opencode").unwrap();
        opencode.advanced = json!({"executablePath": data.join("missing-opencode").to_string_lossy()});
        bridge_core::agent_config::save_harness(&db, opencode).unwrap();
        let root = scratch.path().canonicalize().unwrap();
        let graded = seed(
            &db,
            root.join("graded"),
            &[
                Chat {
                    title: "fix: double",
                    messages: &["double(3) should be 6, so return `n * 2`", "Add a test as well"],
                    accepted: &[("double.js", "export const double = (n) => n * 2;\n"), ("double.test.js", &expects("double", 3, 6))],
                },
                Chat {
                    title: "fix: triple",
                    messages: &["triple(3) should be 9"],
                    accepted: &[("triple.js", "export const triple = (n) => n * 3;\n"), ("triple.test.js", &expects("triple", 3, 9))],
                },
                Chat {
                    title: "feat: greet",
                    messages: &["Greet people in greeting.txt with `Hello` and `Bonjour`"],
                    accepted: &[("greeting.txt", "Hello\nBonjour\n")],
                },
            ],
        );
        let endless =
            seed(&db, root.join("endless"), &[Chat { title: "docs: explain", messages: &["Never finish this one"], accepted: &[("README.md", "Read the code.\n")] }]);
        drop(db);
        let (daemon, listener) = bridged::Daemon::start(bridged::DaemonConfig {
            data_dir: data.clone(),
            socket_path: None,
            health_addr: None,
            browser_extension_path: data.join("no-extension"),
            handshake_timeout: Duration::from_secs(5),
        })
        .unwrap();
        let daemon = Arc::new(daemon);
        let serving = daemon.clone();
        let accept_loop = Some(std::thread::spawn(move || bridged::serve(&serving, listener).unwrap()));
        Self { scratch, graded, endless, daemon, accept_loop }
    }

    fn data(&self) -> PathBuf {
        self.scratch.path().join("data")
    }

    fn bench(&self, workspace: &str, (harness, model): (&str, &str)) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_bridge"));
        command
            .args(["bench", "--json", "--workspace", workspace, "--harness", harness, "--model", model])
            .args(["--budget-cents", "500", "--timeout", "300", "--data-dir"])
            .arg(self.data());
        command
    }

    fn copies(&self) -> usize {
        std::fs::read_dir(copies_root(&self.daemon.core.database_path)).map_or(0, Iterator::count)
    }
}

impl Drop for World {
    fn drop(&mut self) {
        self.daemon.state.shutting_down.store(true, Ordering::Release);
        // Best effort, and never a second panic: this also runs while a failed
        // assertion unwinds.
        drop(self.accept_loop.take().map(std::thread::JoinHandle::join));
        self.daemon.shutdown(Duration::from_secs(5));
        drop(std::fs::remove_dir_all(copies_root(&self.daemon.core.database_path)));
    }
}

fn until(what: &str, mut holds: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(60);
    while !holds() {
        assert!(Instant::now() < deadline, "timed out waiting: {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// A test file saying what `name(input)` is.
fn expects(name: &str, input: i64, output: i64) -> String {
    format!(
        "import test from \"node:test\";\nimport {{ {name} }} from \"./{name}.js\";\n\
         test(\"{name}({input}) is {output}\", (t) => t.assert.strictEqual({name}({input}), {output}));\n"
    )
}

/// A project named after its folder, whose chats all ended in a merged pull
/// request.
fn seed(db: &rusqlite::Connection, path: PathBuf, chats: &[Chat]) -> Repo {
    let project = path.file_name().unwrap().to_string_lossy().into_owned();
    let folder = path.to_string_lossy().into_owned();
    let (mut repo, start) = Repo::new(path);
    db.execute("INSERT INTO projects(id,name,path,created_at) VALUES(?1,?1,?2,'now')", [&project, &folder]).unwrap();
    db.execute(
        "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES(?1,?1,?1,?1,'main',?2,'idle','now')",
        [&project, &folder],
    )
    .unwrap();
    for (number, chat) in (1i64..).zip(chats) {
        let (session, branch) = (format!("{project}-{number}"), format!("branch-{number}"));
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,started_at,kind) VALUES(?1,?2,'claude',?3,'idle','now','direct')",
            [session.as_str(), &project, chat.title],
        )
        .unwrap();
        for (sequence, text) in (1i64..).zip(chat.messages) {
            let mut payload = json!({"text": text});
            if sequence == 1 {
                payload["_bridgeRepoState"] = json!({"status": "clean", "head": start});
            }
            db.execute(
                "INSERT INTO session_entries(id,session_id,sequence,kind,payload,created_at)
                 VALUES(?1 || '-' || ?2,?1,?2,'user.message',?3,strftime('%Y-%m-%dT%H:%M:%SZ',?4,'unixepoch'))",
                params![session, sequence, payload.to_string(), repo.clock],
            )
            .unwrap();
        }
        repo.git(&["checkout", "-q", "-b", &branch, &start]);
        let head = repo.commit(chat.title, chat.accepted);
        repo.git(&["checkout", "-q", "main"]);
        repo.git(&["merge", "-q", "--squash", &branch]);
        repo.commit(&format!("{} (#{number})", chat.title), &[]);
        db.execute(
            "INSERT INTO session_pull_requests(session_id,workspace_id,repo_host,repo_owner,repo_name,number,url,title,head_branch,head_sha,attribution,snapshot,created_at)
             VALUES(?1,?2,'github.com','o',?2,?3,'u',?4,?5,?6,'toolCompletion',?7,'now')",
            params![session, project, number, chat.title, branch, head, json!({"state": "merged"}).to_string()],
        )
        .unwrap();
    }
    repo
}

/// The JSON lines a command printed.
fn lines(stdout: &[u8]) -> Vec<Value> {
    String::from_utf8_lossy(stdout).lines().map(|line| serde_json::from_str(line).unwrap()).collect()
}

fn of_type<'a>(lines: &'a [Value], kind: &'a str) -> impl Iterator<Item = &'a Value> {
    lines.iter().filter(move |line| line["type"] == kind)
}

/// Three finished runs with the same answers, then one stopped half way.
fn verdicts_hold(replay: (&str, &str), judge: (&str, &str)) {
    if !can_isolate() {
        return;
    }
    let world = World::new();
    let [model, judge] = [replay, judge].map(|(harness, model)| BenchModel { harness: harness.into(), model: model.into() });
    // A run takes a harness's short model names when its own list is late.
    until("the judge's harness listed its models", || pick_judge(&world.daemon.core.adapter_registry.descriptors(), &model).as_ref() == Some(&judge));
    let before = world.graded.snapshot();
    for repeat in 1..=REPEATS {
        let output = world.bench("graded", replay).output().unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        let printed = lines(&output.stdout);
        assert!(output.status.success(), "run {repeat}: {stderr}\n{printed:#?}");
        let run = of_type(&printed, "bench.run").next().unwrap();
        assert_eq!(run["result"]["judge"], json!(judge), "run {repeat}");
        assert_eq!(run["result"]["report"]["correctiveTurns"], 1, "run {repeat}: the simulated person asks for the test, and only that");
        let mut graded: Vec<_> = of_type(&printed, "bench.task").filter(|line| !line["verdict"].is_null()).collect();
        graded.sort_by_key(|line| EXPECTED.iter().position(|(title, ..)| line["title"] == *title));
        let found: Vec<_> = graded.iter().map(|line| ["title", "family", "verdict", "tier"].map(|field| line[field].as_str().unwrap_or("none"))).collect();
        assert_eq!(found, EXPECTED.map(|(title, family, verdict, tier)| [title, family, verdict, tier]), "run {repeat}: {printed:#?}");
        for line in graded {
            assert_eq!((&line["harness"], &line["model"]), (&json!(model.harness), &json!(model.model)));
            assert!(line["costMicrousd"].as_u64() > Some(0) && line["wallMs"].as_u64() > Some(0), "{line}");
        }
        assert_eq!(world.copies(), 0, "run {repeat} left a copy behind");
        assert_eq!(world.graded.snapshot(), before, "run {repeat} changed the source checkout");
    }
    cancelled_run_leaves_nothing(&world, replay);
}

fn cancelled_run_leaves_nothing(world: &World, replay: (&str, &str)) {
    let before = world.endless.snapshot();
    let mut cli = world.bench("endless", replay).stdout(Stdio::piped()).spawn().unwrap();
    let mut printed = BufReader::new(cli.stdout.take().unwrap()).lines().map(|line| serde_json::from_str::<Value>(&line.unwrap()).unwrap());
    let started = printed.find(|line| line["type"] == "bench.started").unwrap();
    let run = json!({"runId": started["runId"]});
    let client = DaemonClient::connect(&Endpoint::for_data_dir(&world.data()).unwrap()).unwrap();
    // The agent has reported spending, so it is at work in its copy.
    until("the agent is at work", || {
        client.call(MethodName::BenchRun, Some(run.clone())).unwrap()["results"][0]["costMicrousd"].as_u64() > Some(0)
    });
    assert_ne!(world.copies(), 0);
    client.call(MethodName::CancelBench, Some(run)).unwrap();
    let ended = printed.last().unwrap();
    assert_eq!((&ended["type"], &ended["result"]["status"]), (&json!("bench.run"), &json!("cancelled")));
    assert!(!cli.wait().unwrap().success(), "a cancelled run is not a success");
    assert_eq!(world.copies(), 0, "the cancelled run left its copy behind");
    assert_eq!(world.endless.snapshot(), before, "the cancelled run changed the source checkout");
}

const CLAUDE: (&str, &str) = ("claude", "claude-sonnet-5-5");
const CODEX: (&str, &str) = ("codex", "gpt-5.1-codex");

#[test]
fn claude_replays_and_codex_judges() {
    verdicts_hold(CLAUDE, CODEX);
}

#[test]
fn codex_replays_and_claude_judges() {
    verdicts_hold(CODEX, CLAUDE);
}
