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
