//! Shared test data.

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
