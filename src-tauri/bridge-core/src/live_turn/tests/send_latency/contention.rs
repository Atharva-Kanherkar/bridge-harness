use super::*;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

const ROUNDS: usize = 30;
const LINES_PER_PASS: usize = 50;

const ADDED_P95_BOUND: Duration = Duration::from_millis(40);

const HOLD_BOUND: Duration = Duration::from_millis(20);

fn p(samples: &[Duration], percent: usize) -> Duration {
    let mut sorted = samples.to_vec();
    sorted.sort_unstable();
    sorted[(sorted.len() * percent).div_ceil(100) - 1]
}

fn ms(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1000.0
}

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
        file.set_modified(std::time::SystemTime::now() + Duration::from_secs(self.written as u64))?;
        Ok(())
    }

    fn scan(&self, core: &BridgeCore) -> TestResult<usize> {
        let report = crate::usage_history::scan_history(core, &self.env, None, Some(&self.ids))?;
        Ok(report.records_imported)
    }
}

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

#[test]
#[ignore = "timed hold bounds, run with --release --ignored --nocapture --test-threads=1"]
fn fixed_holders_hold_the_writer_briefly() -> TestResult {
    let fixture = Fixture::with_read_pool(SMALL, true)?;
    let core = &fixture.core;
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
