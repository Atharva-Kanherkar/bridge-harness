//! Randomized plan-then-commit: transcripts change between the plan and the
//! save (appends, half-written lines, rewrites, truncation, removal) and
//! another scan or an importer reset may land in between. Whatever happens,
//! the planned save must leave the store exactly as one fully locked scan
//! would have, either of the transcripts the plan read or of the ones on disk
//! when the writer saves; with nothing in between, the former.
//!
//! The default suite runs a few dozen cases. A longer run:
//! `BRIDGE_USAGE_PLAN_SECS=900 cargo test -p bridge-core --lib plan_property -- --nocapture`.

use super::*;
use proptest::prelude::*;
use rusqlite::params;
use proptest::test_runner::{Config, TestCaseError, TestRunner};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};

/// Files 0..3 are Claude transcripts, 3..5 Codex rollouts.
const FILES: u8 = 5;

#[derive(Debug, Clone)]
enum FileOp {
    Append { file: u8, lines: u8 },
    /// A line cut short, as a writer leaves it mid-append.
    Partial { file: u8, cut: u8 },
    Rewrite { file: u8, lines: u8, reuse: bool },
    Truncate { file: u8, keep_pct: u8 },
    Delete { file: u8 },
    Touch { file: u8 },
}

#[derive(Debug, Clone)]
enum Between {
    Nothing,
    LockedScan { budget: usize },
    ImporterReset,
}

#[derive(Debug, Clone)]
struct Step {
    codex: bool,
    before: Vec<FileOp>,
    budget: usize,
    after_plan: Vec<FileOp>,
    between: Between,
}

fn file_op() -> impl Strategy<Value = FileOp> {
    let file = 0..FILES;
    prop_oneof![
        4 => (file.clone(), 1u8..6).prop_map(|(file, lines)| FileOp::Append { file, lines }),
        2 => (file.clone(), 1u8..100).prop_map(|(file, cut)| FileOp::Partial { file, cut }),
        1 => (file.clone(), 0u8..6, any::<bool>()).prop_map(|(file, lines, reuse)| FileOp::Rewrite { file, lines, reuse }),
        1 => (file.clone(), 0u8..100).prop_map(|(file, keep_pct)| FileOp::Truncate { file, keep_pct }),
        1 => file.clone().prop_map(|file| FileOp::Delete { file }),
        1 => file.prop_map(|file| FileOp::Touch { file }),
    ]
}

fn step() -> impl Strategy<Value = Step> {
    let between = prop_oneof![
        3 => Just(Between::Nothing),
        2 => (1usize..8).prop_map(|budget| Between::LockedScan { budget }),
        1 => Just(Between::ImporterReset),
    ];
    (
        any::<bool>(),
        proptest::collection::vec(file_op(), 0..5),
        1usize..10,
        proptest::collection::vec(file_op(), 0..4),
        between,
    )
        .prop_map(|(codex, before, budget, after_plan, between)| Step { codex, before, budget, after_plan, between })
}

/// The transcripts on disk and what a writer still owes each of them.
struct Files {
    env: SourceEnv,
    next_id: usize,
    clock: u64,
    pending: HashMap<u8, String>,
}

impl Files {
    fn path(&self, file: u8) -> PathBuf {
        if file < 3 {
            self.env.claude_projects_dir().join(format!("-Users-x-proj/c{file}.jsonl"))
        } else {
            self.env.codex_sessions_dir().join(format!("2026/05/27/rollout-2026-05-27T12-39-0{file}-s{file}.jsonl"))
        }
    }

    fn line(&mut self, file: u8, id: usize) -> String {
        if file < 3 {
            assistant_line(
                &format!("s{file}"),
                &format!("msg_{id}"),
                &format!("req_{id}"),
                "claude-sonnet-5",
                &format!("2026-08-24T11:{:02}:03.000Z", id % 60),
                id as i64 + 1,
                100,
                1000,
                50,
                "",
            )
        } else {
            token_count(&format!("2026-05-27T12:{:02}:00.000Z", id % 60), id as i64 + 1, 0, 7, 0)
        }
    }

    fn header(file: u8) -> Vec<String> {
        if file < 3 {
            vec![]
        } else {
            vec![
                session_meta("2026-05-27T12:00:00.000Z", &format!("s{file}"), ""),
                turn_context("2026-05-27T12:00:00.001Z", "gpt-5.5"),
            ]
        }
    }

    fn fresh(&mut self) -> usize {
        self.next_id += 1;
        self.next_id
    }

    fn write(&self, file: u8, text: &str, append: bool) {
        let path = self.path(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut handle = fs::OpenOptions::new().create(true).write(true).append(append).truncate(!append).open(&path).unwrap();
        handle.write_all(text.as_bytes()).unwrap();
    }

    fn tick(&mut self, file: u8) {
        // Every change gets a distinct mtime, so the stat prefilter sees it.
        self.clock += 1;
        let path = self.path(file);
        if let Ok(handle) = fs::File::options().write(true).open(&path) {
            let at = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_800_000_000 + self.clock);
            handle.set_modified(at).unwrap();
        }
    }

    fn apply(&mut self, op: &FileOp) {
        let file = match op {
            FileOp::Append { file, .. }
            | FileOp::Partial { file, .. }
            | FileOp::Rewrite { file, .. }
            | FileOp::Truncate { file, .. }
            | FileOp::Delete { file }
            | FileOp::Touch { file } => *file,
        };
        let exists = self.path(file).exists();
        match op {
            FileOp::Append { lines, .. } => {
                let mut text = self.pending.remove(&file).unwrap_or_default();
                if !exists {
                    text.clear();
                    for line in Self::header(file) {
                        text.push_str(&line);
                        text.push('\n');
                    }
                }
                for _ in 0..*lines {
                    let id = self.fresh();
                    text.push_str(&self.line(file, id));
                    text.push('\n');
                }
                self.write(file, &text, true);
            }
            FileOp::Partial { cut, .. } => {
                let mut text = String::new();
                if !exists {
                    self.pending.remove(&file);
                    for line in Self::header(file) {
                        text.push_str(&line);
                        text.push('\n');
                    }
                }
                if let Some(rest) = self.pending.remove(&file) {
                    text.push_str(&rest);
                }
                let id = self.fresh();
                let line = format!("{}\n", self.line(file, id));
                let at = (line.len() * usize::from(*cut) / 100).clamp(1, line.len() - 1);
                text.push_str(&line[..at]);
                self.pending.insert(file, line[at..].to_owned());
                self.write(file, &text, true);
            }
            FileOp::Rewrite { lines, reuse, .. } => {
                self.pending.remove(&file);
                let mut text = String::new();
                for line in Self::header(file) {
                    text.push_str(&line);
                    text.push('\n');
                }
                for index in 0..usize::from(*lines) {
                    let id = if *reuse { index + 1 } else { self.fresh() };
                    text.push_str(&self.line(file, id));
                    text.push('\n');
                }
                self.write(file, &text, false);
            }
            FileOp::Truncate { keep_pct, .. } => {
                self.pending.remove(&file);
                if exists {
                    let path = self.path(file);
                    let length = fs::metadata(&path).unwrap().len();
                    let handle = fs::File::options().write(true).open(&path).unwrap();
                    handle.set_len(length * u64::from(*keep_pct) / 100).unwrap();
                }
            }
            FileOp::Delete { .. } => {
                self.pending.remove(&file);
                let _ = fs::remove_file(self.path(file));
            }
            FileOp::Touch { .. } => {}
        }
        self.tick(file);
    }
}

fn copy_tree(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_tree(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), &target).unwrap();
        }
    }
}

/// The store as it is now, opened as a separate file.
fn snapshot(db: &Connection, dir: &Path, name: &str) -> Connection {
    let path = dir.join(name);
    let _ = fs::remove_file(&path);
    db.execute("VACUUM INTO ?1", params![path.to_string_lossy()]).unwrap();
    Connection::open(&path).unwrap()
}

type Outcome = (AnalyticsScanResult, Vec<String>);

static COMMITS: AtomicUsize = AtomicUsize::new(0);
static STALE: AtomicUsize = AtomicUsize::new(0);

fn run_case(steps: Vec<Step>) -> Result<(), TestCaseError> {
    let t = twin();
    let env = t.planned.env.clone();
    let db = &t.planned.db;
    let scratch = tempfile::tempdir().unwrap();
    let mut files = Files { env: env.clone(), next_id: 0, clock: 0, pending: HashMap::new() };
    for (index, step) in steps.iter().enumerate() {
        for op in &step.before {
            files.apply(op);
        }
        let agent = if step.codex { "codex" } else { "claude" };
        let request = request_for(&env, agent, step.budget);
        let root = request.source.location.clone();
        let listing = list_source_files(&request.source).unwrap();
        let plan = plan_listed(&t.reader, &request, Some(&listing));
        prop_assert!(plan.is_some(), "step {index}: a JSONL source plans");
        // A source an older importer wrote is wiped inside the save, before
        // the plan is checked: that plan is redone whatever happens after it.
        let written_by_older_importer = db
            .query_row(
                "SELECT COUNT(*) FROM agent_usage_sources WHERE id=?1 AND importer_version<>?2",
                params![source_id_for(&request.source), IMPORTER_VERSION],
                |row| row.get::<_, i64>(0),
            )
            .unwrap()
            > 0;

        // The transcripts exactly as the plan read them.
        let frozen = scratch.path().join(format!("frozen-{index}"));
        if root.exists() {
            copy_tree(&root, &frozen);
        }
        let frozen_listing: Vec<_> = listing
            .iter()
            .map(|(relative, path, size, mtime)| {
                (relative.clone(), frozen.join(path.strip_prefix(&root).unwrap()), *size, *mtime)
            })
            .collect();

        for op in &step.after_plan {
            files.apply(op);
        }
        match step.between {
            Between::Nothing => {}
            Between::LockedScan { budget } => {
                let other = request_for(&env, agent, budget);
                let listed = list_source_files(&other.source);
                scan_listed(db, &other, &env, listed).unwrap();
            }
            Between::ImporterReset => {
                db.execute("UPDATE agent_usage_sources SET importer_version='0'", []).unwrap();
            }
        }

        // One locked scan of what the plan read, and one of what is on disk.
        let read = snapshot(db, scratch.path(), "read.db");
        let read_result = scan_listed(&read, &request, &env, Some(frozen_listing)).unwrap();
        let as_read: Outcome = (read_result, imported(&read));
        let now = snapshot(db, scratch.path(), "now.db");
        let now_result = scan_listed(&now, &request, &env, Some(listing.clone())).unwrap();
        let as_now: Outcome = (now_result, imported(&now));

        let result = scan_planned(db, &request, &env, Some(listing), plan).unwrap();
        let got: Outcome = (result, imported(db));
        COMMITS.fetch_add(1, Ordering::Relaxed);
        if got != as_read {
            STALE.fetch_add(1, Ordering::Relaxed);
        }
        match step.between {
            Between::Nothing if !written_by_older_importer => {
                prop_assert_eq!(&got, &as_read, "step {}: an undisturbed plan saves what it read", index)
            }
            _ => prop_assert!(
                got == as_read || got == as_now,
                "step {index}: the save matches neither locked scan\n got {got:#?}\n as read {as_read:#?}\n as now {as_now:#?}"
            ),
        }
        // No observation is ever saved twice.
        prop_assert_eq!(
            count(db, "SELECT COUNT(*) FROM agent_usage_observations"),
            count(db, "SELECT COUNT(DISTINCT source_id || '|' || native_record_id) FROM agent_usage_observations")
        );
    }
    Ok(())
}

#[test]
fn a_plan_saves_what_one_locked_scan_would() {
    let seconds: Option<u64> = std::env::var("BRIDGE_USAGE_PLAN_SECS").ok().and_then(|v| v.parse().ok());
    let started = std::time::Instant::now();
    let mut cases = 0_u32;
    loop {
        let chunk = if seconds.is_some() { 64 } else { 24 };
        let mut runner = TestRunner::new(Config { cases: chunk, failure_persistence: None, ..Config::default() });
        let result = runner.run(&proptest::collection::vec(step(), 1..8), run_case);
        cases += chunk;
        if let Err(error) = result {
            panic!("{error}");
        }
        match seconds {
            Some(limit) if started.elapsed().as_secs() < limit => continue,
            _ => break,
        }
    }
    eprintln!(
        "BRIDGE_USAGE_PLAN cases={cases} commits={} saved_as_now={} seconds={:.1}",
        COMMITS.load(Ordering::Relaxed),
        STALE.load(Ordering::Relaxed),
        started.elapsed().as_secs_f64()
    );
}

#[test]
fn a_plan_for_one_agent_is_never_saved_for_another() {
    let t = twin();
    let env = t.planned.env.clone();
    let mut files = Files { env: env.clone(), next_id: 0, clock: 0, pending: HashMap::new() };
    files.apply(&FileOp::Append { file: 0, lines: 3 });
    files.apply(&FileOp::Append { file: 3, lines: 2 });
    let claude = request_for(&env, "claude", 100);
    let codex = request_for(&env, "codex", 100);
    let claude_plan = plan_listed(&t.reader, &claude, list_source_files(&claude.source).as_deref());
    assert!(claude_plan.is_some());
    let planned = scan_planned(&t.planned.db, &codex, &env, list_source_files(&codex.source), claude_plan).unwrap();
    let locked = scan_listed(&t.locked.db, &codex, &env, list_source_files(&codex.source)).unwrap();
    assert_eq!(planned, locked);
    assert_eq!(planned.records_imported, 2);
    assert_eq!(imported(&t.planned.db), imported(&t.locked.db));
}

#[test]
fn a_plan_of_a_source_an_older_importer_wrote_is_redone_under_the_lock() {
    // Found by the randomized run: the reset lands before the plan, and the
    // save wipes the source before it checks the plan, so the plan of the
    // partly read transcript is thrown away and the deleted file is read now.
    let steps = vec![
        Step { codex: false, before: vec![FileOp::Append { file: 0, lines: 1 }], budget: 1, after_plan: vec![], between: Between::Nothing },
        Step { codex: true, before: vec![], budget: 1, after_plan: vec![], between: Between::ImporterReset },
        Step { codex: false, before: vec![], budget: 1, after_plan: vec![FileOp::Delete { file: 0 }], between: Between::Nothing },
    ];
    run_case(steps).unwrap();
}
