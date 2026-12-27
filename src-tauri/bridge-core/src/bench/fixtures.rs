//! Shared test data.

#[cfg(test)]
use bridge_protocol::messages::{self as wire, BenchFamily, BenchModel, BenchOutcomeSource, BenchPhase, BenchTier, BenchVerdict};
use rusqlite::{params, Connection};

use super::store::{OriginalUsage, Task};

pub fn seed_chat(db: &Connection, session: &str) {
    db.execute_batch(
        "INSERT OR IGNORE INTO projects(id,name,path,created_at) VALUES('p','p','/repo','now');
         INSERT OR IGNORE INTO workspaces(id,project_id,city,title,branch,path,status,created_at)
         VALUES('w','p','Kyoto','w','main','/repo','idle','now');",
    )
    .unwrap();
    db.execute(
        "INSERT INTO sessions(id,workspace_id,harness,label,status,started_at,kind) VALUES(?1,'w','claude','Chat','idle','now','direct')",
        params![session],
    )
    .unwrap();
}

pub fn task(id: &str, session: &str) -> Task {
    Task {
        id: id.into(),
        session_id: session.into(),
        workspace_id: "w".into(),
        repository: "/repo".into(),
        title: "Fix the parser".into(),
        family: BenchFamily::Fix,
        source: BenchOutcomeSource::PullRequest,
        pull_request: Some(7),
        start_commit: "a".repeat(40),
        reference_commit: "b".repeat(40),
        reference_paths: Vec::new(),
        messages: vec!["Fix the parser".into(), "Also handle tabs".into()],
        original: Some(BenchModel { harness: "claude".into(), model: "claude-opus-5-5".into() }),
        original_usage: Some(OriginalUsage { input: 10, cache_read: 1_000, cache_write: 200, output: 90 }),
        original_wall_ms: Some(60_000),
        changed_files: 2,
        accepted_at: Some("2026-12-01T00:00:00Z".into()),
    }
}

/// A result as the store would return it.
pub fn result(id: &str, verdict: Option<BenchVerdict>, tier: Option<BenchTier>, cost: u64) -> wire::BenchResult {
    wire::BenchResult {
        task: task(id, "s").to_wire(),
        phase: match verdict {
            None => BenchPhase::Queued,
            Some(BenchVerdict::InfraError) => BenchPhase::Failed,
            Some(_) => BenchPhase::Done,
        },
        verdict,
        tier,
        tiers: Vec::new(),
        corrective_turns: 1,
        outside_lookups: 0,
        tokens_in: 100,
        tokens_out: 10,
        cost_microusd: cost,
        wall_ms: 1_000,
        repository_head: None,
        dirty_digest: None,
        error: None,
    }
}

/// A scratch repository with one commit on `main`.
pub struct Repo {
    dir: tempfile::TempDir,
    clock: std::cell::Cell<i64>,
}

impl Repo {
    pub fn new() -> Self {
        let repo = Self { dir: tempfile::tempdir().unwrap(), clock: std::cell::Cell::new(1_790_000_000) };
        repo.git(&["init", "-q", "-b", "main"]);
        repo.write("README.md", "hello\n");
        repo.commit("chore: start");
        repo
    }

    pub fn path(&self) -> std::path::PathBuf {
        self.dir.path().canonicalize().unwrap()
    }

    pub fn write(&self, path: &str, text: &str) {
        let path = self.dir.path().join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    /// Move the commit clock on, in seconds.
    pub fn wait(&self, seconds: i64) {
        self.clock.set(self.clock.get() + seconds);
    }

    pub fn now(&self) -> chrono::DateTime<chrono::Utc> {
        chrono::DateTime::from_timestamp(self.clock.get(), 0).unwrap()
    }

    pub fn git(&self, args: &[&str]) -> String {
        let at = format!("{} +0000", self.clock.get());
        let output = std::process::Command::new("git")
            .current_dir(self.dir.path())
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

    /// Commit everything, a minute after the last commit.
    pub fn commit(&self, subject: &str) -> String {
        self.wait(60);
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "--allow-empty", "-m", subject]);
        self.git(&["rev-parse", "HEAD"])
    }

    /// Squash `branch` onto main the way GitHub does. Returns the commit.
    pub fn squash(&self, branch: &str, subject: &str) -> String {
        self.git(&["checkout", "-q", "main"]);
        self.git(&["merge", "-q", "--squash", branch]);
        self.commit(subject)
    }
}

// Scripted models.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use super::session::{Harnesses, ReplayStart};
use crate::agent::NormalizedEvent;
use crate::model::{AdapterDescriptor, AuthState};
use crate::reviews::session::{Next, Session};

pub fn event(kind: &str, data: Value) -> NormalizedEvent {
    NormalizedEvent { kind: kind.into(), item_id: None, role: None, status: None, title: None, text: None, data }
}

pub fn says(text: &str) -> NormalizedEvent {
    NormalizedEvent { role: Some("assistant".into()), item_id: Some("m".into()), text: Some(text.into()), ..event("message.completed", json!({})) }
}

/// One Codex usage report.
pub fn used(input: u64, output: u64) -> NormalizedEvent {
    event("usage.updated", json!({"usage": {"input_tokens": input, "output_tokens": output}}))
}

/// What a scripted agent does with a message: work in its folder, then
/// report. The number counts its turns from 0.
pub type Act = dyn Fn(&Path, usize, &str) -> Vec<NormalizedEvent> + Send + Sync;
/// What an advisor answers. Told its instructions, its turn and the message.
pub type Advise = dyn Fn(&str, usize, &str) -> String + Send + Sync;

pub struct Scripted {
    pub act: Arc<Act>,
    pub advise: Arc<Advise>,
    /// Every message an agent or an advisor was sent.
    pub heard: Arc<Mutex<Vec<String>>>,
    /// Folders agents worked in.
    pub folders: Arc<Mutex<Vec<PathBuf>>>,
    /// `true` once per session that was told to stop.
    pub stopped: Arc<Mutex<Vec<bool>>>,
    pub installed: Vec<AdapterDescriptor>,
}

impl Scripted {
    pub fn new(act: impl Fn(&Path, usize, &str) -> Vec<NormalizedEvent> + Send + Sync + 'static, advise: impl Fn(&str, usize, &str) -> String + Send + Sync + 'static) -> Self {
        Self {
            act: Arc::new(act),
            advise: Arc::new(advise),
            heard: Arc::default(),
            folders: Arc::default(),
            stopped: Arc::default(),
            installed: vec![installed("claude", "claude-opus-5-5"), installed("codex", "gpt-5.1-codex")],
        }
    }

    pub fn heard(&self) -> Vec<String> {
        self.heard.lock().unwrap().clone()
    }
}

/// An advisor that has nothing to add and accepts everything.
pub fn agreeable(instructions: &str, _turn: usize, _message: &str) -> String {
    if instructions.starts_with("You compare") {
        json!({"verdict": "accept", "reasons": ["It does what was asked."]}).to_string()
    } else {
        json!({"action": "done"}).to_string()
    }
}

pub fn installed(id: &str, model: &str) -> AdapterDescriptor {
    AdapterDescriptor {
        id: id.into(),
        label: id.into(),
        available: true,
        auth_state: AuthState::SignedIn,
        version: None,
        capabilities: Vec::new(),
        sandbox_modes: Vec::new(),
        unavailable_reason: None,
        unavailable_kind: None,
        models: vec![serde_json::from_value(json!({"id": model, "label": model, "tier": "standard", "defaultForTier": true})).unwrap()],
        default_model: Some(model.into()),
        model_catalog: Default::default(),
    }
}

struct Playing {
    reply: Box<dyn FnMut(&str) -> Vec<NormalizedEvent> + Send>,
    waiting: VecDeque<NormalizedEvent>,
    heard: Arc<Mutex<Vec<String>>>,
    stopped: Arc<Mutex<Vec<bool>>>,
}

impl Session for Playing {
    fn send_turn(&mut self, text: &str) -> Result<(), String> {
        self.heard.lock().unwrap().push(text.to_owned());
        self.waiting = (self.reply)(text).into();
        Ok(())
    }

    /// One event at a time, and nothing once they run out: an agent that
    /// never reports `turn.completed` is still at work.
    fn next(&mut self, wait: Duration) -> Next {
        match self.waiting.pop_front() {
            Some(event) if event.kind == "process.ended" => Next::Ended,
            Some(event) => Next::Events(vec![event]),
            None => {
                std::thread::sleep(wait.min(Duration::from_millis(5)));
                Next::Idle
            }
        }
    }

    fn decline(&mut self, _: Value) -> Result<(), String> {
        Ok(())
    }

    fn allow(&mut self, _: Value) -> Result<(), String> {
        Ok(())
    }

    fn reject_question(&mut self, _: Value, _: Option<&str>) -> Result<(), String> {
        Ok(())
    }

    fn stop(&mut self, completed: bool) {
        self.stopped.lock().unwrap().push(completed);
    }
}

impl Harnesses for Scripted {
    fn descriptors(&self) -> Vec<AdapterDescriptor> {
        self.installed.clone()
    }

    fn replay(&self, start: &ReplayStart<'_>) -> Result<Box<dyn Session>, String> {
        let (act, folder) = (self.act.clone(), start.cwd.to_path_buf());
        self.folders.lock().unwrap().push(folder.clone());
        let mut turn = 0;
        let reply = move |text: &str| {
            turn += 1;
            act(&folder, turn - 1, text)
        };
        Ok(Box::new(Playing { reply: Box::new(reply), waiting: VecDeque::new(), heard: self.heard.clone(), stopped: self.stopped.clone() }))
    }

    fn advisor(&self, _model: &BenchModel, _cwd: &Path, instructions: &str) -> Result<Box<dyn Session>, String> {
        let (advise, instructions) = (self.advise.clone(), instructions.to_owned());
        let mut turn = 0;
        let reply = move |text: &str| {
            turn += 1;
            vec![says(&advise(&instructions, turn - 1, text)), used(1_000, 100), event("turn.completed", json!({}))]
        };
        Ok(Box::new(Playing { reply: Box::new(reply), waiting: VecDeque::new(), heard: self.heard.clone(), stopped: self.stopped.clone() }))
    }
}

/// Whether this machine can isolate a replay. CI images without Landlock
/// cannot, and Bridge refuses to benchmark there. A run that must not skip the
/// tests that ask, such as the macOS CI job, sets `BRIDGE_REQUIRE_SANDBOX=1`.
pub fn can_isolate() -> bool {
    let root = tempfile::tempdir().unwrap();
    let isolated = crate::worker_sandbox::ReadOnlySandbox::replay(&root.path().join("probe"), &[])
        .and_then(|sandbox| crate::worker_sandbox::command(Path::new("/bin/sh"), Some(&sandbox)))
        .is_ok_and(|mut command| command.args(["-c", "exit 0"]).status().is_ok_and(|status| status.success()));
    assert!(
        isolated || std::env::var("BRIDGE_REQUIRE_SANDBOX").as_deref() != Ok("1"),
        "BRIDGE_REQUIRE_SANDBOX=1, but the OS sandbox does not work here, so this test would pass without running"
    );
    isolated
}

/// A task that starts at `start` and was accepted as `reference`.
pub fn task_in(repo: &Repo, start: &str, reference: &str, messages: &[&str]) -> Task {
    Task {
        repository: repo.path().to_string_lossy().into_owned(),
        start_commit: start.into(),
        reference_commit: reference.into(),
        messages: messages.iter().map(|message| (*message).to_owned()).collect(),
        ..task("t", "s")
    }
}

/// A repository where `double(2)` is wrong, and the accepted fix with its
/// test. Returns the repository, the start and the fix.
pub fn broken_double() -> (Repo, String, String) {
    let repo = Repo::new();
    repo.write("package.json", "{\"name\":\"demo\",\"type\":\"module\",\"scripts\":{\"test\":\"node --test\"}}\n");
    repo.write("double.js", "export const double = (n) => n + 1;\n");
    repo.write("keep.test.js", "import test from 'node:test';\ntest('holds', () => {});\n");
    let start = repo.commit("feat: double");
    repo.git(&["checkout", "-q", "-b", "fix"]);
    repo.write("double.js", "export const double = (n) => n * 2;\n");
    repo.write(
        "double.test.js",
        "import test from 'node:test';\nimport assert from 'node:assert';\nimport { double } from './double.js';\ntest('doubles', () => assert.equal(double(3), 6));\n",
    );
    let fix = repo.commit("fix: double");
    repo.git(&["checkout", "-q", "main"]);
    (repo, start, fix)
}
