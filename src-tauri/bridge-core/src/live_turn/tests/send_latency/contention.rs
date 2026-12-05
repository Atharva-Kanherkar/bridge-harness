//! The send path under background load: the maintenance work that used to
//! hold the writer for tens to hundreds of milliseconds runs in tight loops
//! beside timed sends, on a file-backed store whose read pool is real.
//!
//! The two timed tests are ignored like the latency benchmark: wall-clock
//! bounds do not hold while the rest of the suite shares the CPU. Run them
//! alone with `--release --ignored --nocapture --test-threads=1`. What does
//! not depend on the clock, that the moved reads never take the writer, runs
//! in the default suite.

use super::*;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

/// Timed rounds per mode, after the warm-up.
const ROUNDS: usize = 30;
/// Transcript lines each usage import pass finds new.
const LINES_PER_PASS: usize = 50;

/// What the background load may add to the warm send's p95 over the same
/// sends with no load. The quiet p95 is mostly work outside the database
/// (the send's repository stamp walks a dirty checkout), so the bound is on
/// what the load adds. The issue's target is 20 ms; on a developer Mac a
/// release run added about 19 ms with the pool and 72 ms without it, and a
/// debug run 15 ms and 215 ms. Three busy loops also compete for the CPU, so
/// 20 ms sits too close to the noise for CI: the bound is 40 ms, which the
/// pool clears and the writer-only path does not. The measured numbers are
/// printed on every run.
const ADDED_P95_BOUND: Duration = Duration::from_millis(40);

/// Hold bound for a fixed site on the seeded store, debug or release.
const HOLD_BOUND: Duration = Duration::from_millis(20);

fn p(samples: &[Duration], percent: usize) -> Duration {
    let mut sorted = samples.to_vec();
    sorted.sort_unstable();
    sorted[(sorted.len() * percent).div_ceil(100) - 1]
}

fn ms(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1000.0
}

/// A Claude history home whose one transcript grows on every pass.
struct History {
    env: crate::usage_import::SourceEnv,
    transcript: PathBuf,
    ids: Vec<String>,
    written: usize,
    _home: tempfile::TempDir,
}

impl History {
    fn new(initial: usize) -> TestResult<Self> {
        let home = tempfile::tempdir()?;
        let env = crate::usage_import::SourceEnv::for_home(home.path());
        let transcript = env.claude_projects_dir().join("-Users-x-proj/load.jsonl");
        std::fs::create_dir_all(transcript.parent().ok_or("no parent")?)?;
        std::fs::write(&transcript, "")?;
        let ids = crate::usage_import::discover_sources(&env)
            .iter()
            .filter(|source| source.agent == "claude")
            .map(crate::usage_import::source_id_for)
            .collect();
        let mut history = Self { env, transcript, ids, written: 0, _home: home };
        history.grow(initial)?;
        Ok(history)
    }

    fn grow(&mut self, lines: usize) -> TestResult {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new().append(true).open(&self.transcript)?;
        for index in self.written..self.written + lines {
            let line = crate::usage_import::claude::fixtures::assistant_line(
                "load",
                &format!("msg_{index}"),
                &format!("req_{index}"),
                "claude-sonnet-5",
                &format!("2026-08-24T11:{:02}:03.000Z", index % 60),
                10,
                100,
                1000,
                50,
                "",
            );
            writeln!(file, "{line}")?;
        }
        self.written += lines;
        // A coarse filesystem clock must still see the file change.
        file.set_modified(std::time::SystemTime::now() + Duration::from_secs(self.written as u64))?;
        Ok(())
    }

    fn scan(&self, core: &BridgeCore) -> TestResult<usize> {
        let report = crate::usage_history::scan_history(core, &self.env, None, Some(&self.ids))?;
        Ok(report.records_imported)
    }
}

/// One pass of every fixed holder, the way its loop runs it.
fn background_pass(core: &Arc<BridgeCore>, history: &mut History, attention: &mut i64) -> TestResult {
    crate::memory_extraction_live::claim_next(core)?;
    crate::memory_consolidation_live::schedule_and_claim(core, Utc::now())?;
    crate::memory_consolidation_live::taste_learning_due(core)?;
    let params = serde_json::from_value(json!({"workspaceId": WORKSPACE, "overrides": {}, "expectedRevision": null}))?;
    api::resolve_chat_settings(core, &params)?;
    report_terminal_queue_outcomes_pass(core);
    queued_input_maintenance_tick(core, attention);
    history.grow(LINES_PER_PASS)?;
    history.scan(core)?;
    crate::usage_overview::snapshot(core)?;
    crate::usage_overview::provider_snapshots(core)?;
    core.state_snapshot()?;
    Ok(())
}

/// The background loops, until stopped.
struct Load {
    stop: Arc<AtomicBool>,
    passes: Arc<AtomicUsize>,
    threads: Vec<std::thread::JoinHandle<Result<(), String>>>,
}

impl Load {
    fn start(core: &Arc<BridgeCore>, threads: usize) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let passes = Arc::new(AtomicUsize::new(0));
        let threads = (0..threads)
            .map(|_| {
                let (core, stop, passes) = (Arc::clone(core), Arc::clone(&stop), Arc::clone(&passes));
                std::thread::spawn(move || -> Result<(), String> {
                    let mut history = History::new(0).map_err(|error| error.to_string())?;
                    let mut attention = 0;
                    while !stop.load(Ordering::Relaxed) {
                        background_pass(&core, &mut history, &mut attention).map_err(|error| error.to_string())?;
                        passes.fetch_add(1, Ordering::Relaxed);
                    }
                    Ok(())
                })
            })
            .collect();
        Self { stop, passes, threads }
    }

    fn stop(self) -> TestResult<usize> {
        self.stop.store(true, Ordering::Relaxed);
        for thread in self.threads {
            thread.join().map_err(|_| "a background loop panicked")??;
        }
        Ok(self.passes.load(Ordering::Relaxed))
    }
}

/// Warm sends and persisted frames, `ROUNDS` of each.
fn sample(fixture: &Fixture) -> TestResult<(Vec<Duration>, Vec<Duration>)> {
    let (mut sends, mut frames) = (Vec::new(), Vec::new());
    for _ in 0..ROUNDS {
        let [_, warm_send, frame] = fixture.send_pair(|_| {})?;
        sends.push(warm_send);
        frames.push(frame);
    }
    Ok((sends, frames))
}

fn measure(read_pool: bool) -> TestResult<(Duration, Duration, Duration, usize)> {
    let fixture = Fixture::with_read_pool(SMALL, read_pool)?;
    for _ in 0..WARM_UPS {
        fixture.send_pair(|_| {})?;
    }
    let (quiet, _) = sample(&fixture)?;
    let load = Load::start(&fixture.core, 3);
    let (busy, frames) = sample(&fixture)?;
    let passes = load.stop()?;
    Ok((p(&quiet, 95), p(&busy, 95), p(&frames, 95), passes))
}

#[test]
#[ignore = "timed contention benchmark, run with --release --ignored --nocapture --test-threads=1"]
fn send_path_p95_under_background_load() -> TestResult {
    let (quiet, busy, frames, passes) = measure(true)?;
    // The same load with the pool switched off: every read and every
    // transcript parse back under the writer, close to the code before.
    let (off_quiet, off_busy, off_frames, off_passes) = measure(false)?;
    println!(
        "\nBRIDGE_CONTENTION {}",
        json!({
            "build": if cfg!(debug_assertions) { "debug" } else { "release" },
            "rounds": ROUNDS,
            "pool": {"quietSendP95Ms": ms(quiet), "busySendP95Ms": ms(busy), "busyFrameP95Ms": ms(frames), "backgroundPasses": passes},
            "poolOff": {"quietSendP95Ms": ms(off_quiet), "busySendP95Ms": ms(off_busy), "busyFrameP95Ms": ms(off_frames), "backgroundPasses": off_passes},
        })
    );
    assert!(passes >= 3, "the background loops ran ({passes} passes)");
    assert!(
        busy <= quiet + ADDED_P95_BOUND,
        "send p95 {:.2} ms under background load against {:.2} ms quiet, bound +{:.0} ms",
        ms(busy),
        ms(quiet),
        ms(ADDED_P95_BOUND)
    );
    Ok(())
}

/// The writer hold of every fixed site, on the seeded store with a real
/// pool: reads never take it, and what still writes holds it briefly.
#[test]
#[ignore = "timed hold bounds, run with --release --ignored --nocapture --test-threads=1"]
fn fixed_holders_hold_the_writer_briefly() -> TestResult {
    let fixture = Fixture::with_read_pool(SMALL, true)?;
    let core = &fixture.core;
    // The first import of a large history saves every record in one
    // transaction; that is a migration-sized write, reported, not bounded.
    let mut history = History::new(5_000)?;
    assert_eq!(history.scan(core)?, 5_000);
    let first_import = site_max(&core.db.take_site_holds(), "usage_history.rs");

    let mut attention = 0;
    for _ in 0..10 {
        background_pass(core, &mut history, &mut attention)?;
    }
    let holds = core.db.take_site_holds();
    println!(
        "\nBRIDGE_FIXED_HOLDS {}",
        json!({
            "firstImport5000Ms": ms(first_import),
            "sites": holds.iter().map(|(label, calls, max)| json!({"label": label, "calls": calls, "maxMs": ms(*max)})).collect::<Vec<_>>(),
        })
    );
    for file in ["memory_extraction_live.rs", "memory_consolidation_live.rs", "usage_history.rs", "usage_overview.rs"] {
        let max = site_max(&holds, file);
        assert!(max <= HOLD_BOUND, "{file} held the writer {:.2} ms", ms(max));
    }
    moved_reads_take_no_writer(core)
}

/// Reads that moved to the pool never take the writer at all. Untimed, so it
/// runs in the default suite.
#[test]
fn moved_reads_never_take_the_writer() -> TestResult {
    let fixture = Fixture::with_read_pool(SMALL, true)?;
    fixture.core.db.take_site_holds();
    moved_reads_take_no_writer(&fixture.core)
}

fn moved_reads_take_no_writer(core: &Arc<BridgeCore>) -> TestResult {
    let chat_settings = serde_json::from_value(json!({"workspaceId": WORKSPACE, "overrides": {}, "expectedRevision": null}))?;
    api::resolve_chat_settings(core, &chat_settings)?;
    crate::memory_consolidation_live::taste_learning_due(core)?;
    report_terminal_queue_outcomes_pass(core);
    drain_queued_input(core, "chat-0");
    assert_eq!(core.db.take_site_holds(), Vec::new(), "a read took the writer");
    Ok(())
}

fn site_max(holds: &[(String, u64, Duration)], file: &str) -> Duration {
    holds
        .iter()
        .filter(|(label, _, _)| label.split(':').next().is_some_and(|path| path.ends_with(file)))
        .map(|(_, _, max)| *max)
        .max()
        .unwrap_or_default()
}
