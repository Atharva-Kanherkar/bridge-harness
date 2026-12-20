use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, PoisonError};
use std::time::{Duration, Instant};

use bridge_protocol::messages::{
    ChatAccess, ChatDefaults, ChatDefaultsRevision, ChatLaunchTarget, ChatModelChoice, CreateConfiguredChatParams,
    InputDisposition, SaveEarlyCompactionSettingsParams,
};
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};

use crate::adapters::{AdapterRegistry, ShutdownReason};
use crate::early_compaction::{IDLE_DELAY, SETTLE_LIMIT, WARM_LIMIT};
use crate::live_turn::{self, QUEUED_INPUT_SWEEP_INTERVAL};
use crate::runtime::BridgeCore;
use crate::usage_pricing::Pricing;

use super::report::{Arm, ArmRun, AttemptRow, LedgerRow, WaitEnd};
use super::workload::{score_turn, Phase, Rubric, Turn, TurnScore, Workload, CHECKER};

pub(super) const DEFAULTS: [(&str, &str); 2] = [("claude", "claude-haiku-5-5"), ("codex", "gpt-6.2-sol")];
pub(super) const ENV_PREFIX: &str = "BRIDGE_EARLY_COMPACTION_EVAL";
const TURN_LIMIT: Duration = Duration::from_secs(600);
const CHECK_LIMIT: Duration = Duration::from_secs(60);
const DISCOVERY: Duration = Duration::from_secs(8);
const CREATE_LIMIT: Duration = Duration::from_secs(40);
const POLL: Duration = Duration::from_secs(1);
const OUTPUT_TAIL: usize = 300;
const FIXTURE_CHANGED: &str = "fixture_changed";
const IDLE_STATUSES: [&str; 2] = ["ready", "idle"];
const ENDED_STATUSES: [&str; 4] = ["stopped", "failed", "completed", "cancelled"];

pub(super) fn env(name: &str) -> Option<String> {
    std::env::var(format!("{ENV_PREFIX}_{name}"))
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

#[track_caller]
fn db(core: &BridgeCore) -> crate::runtime::DbGuard<'_> {
    core.db.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Target {
    pub harness: String,
    pub model: String,
    pub arms: Vec<Arm>,
}

pub(super) fn plan(harness: Option<&str>, model: Option<&str>, only: Option<&str>) -> Result<Vec<Target>, String> {
    let known = |name: &str| DEFAULTS.iter().any(|(id, _)| *id == name);
    if let Some(name) = harness.filter(|name| !known(name)) {
        return Err(format!("{ENV_PREFIX}_HARNESS must be claude or codex, not {name}"));
    }
    let (only_harness, arms) = match only {
        None => (None, vec![Arm::On, Arm::Off]),
        Some("on") => (None, vec![Arm::On]),
        Some("off") => (None, vec![Arm::Off]),
        Some(name) if known(name) => (Some(name), vec![Arm::On, Arm::Off]),
        Some(other) => return Err(format!("{ENV_PREFIX}_ONLY must be claude, codex, on or off, not {other}")),
    };
    let targets: Vec<Target> = DEFAULTS
        .iter()
        .filter(|(id, _)| harness.is_none_or(|name| name == *id) && only_harness.is_none_or(|name| name == *id))
        .map(|(id, default)| Target {
            harness: (*id).to_owned(),
            model: model.unwrap_or(default).to_owned(),
            arms: arms.clone(),
        })
        .collect();
    if targets.is_empty() {
        return Err(format!("{ENV_PREFIX}_HARNESS and {ENV_PREFIX}_ONLY name two different harnesses"));
    }
    if model.is_some() && targets.len() > 1 {
        return Err(format!("set {ENV_PREFIX}_HARNESS when you set {ENV_PREFIX}_MODEL"));
    }
    Ok(targets)
}

#[derive(Debug, Clone, Copy)]
pub(super) struct Watch {
    pub since_end: Duration,
    pub mark: bool,
    pub open: bool,
    pub since_open: Option<Duration>,
    pub idle: bool,
}

pub(super) fn wait_step(watch: &Watch) -> Option<WaitEnd> {
    let margin = QUEUED_INPUT_SWEEP_INTERVAL * 2;
    if watch.since_end < IDLE_DELAY + margin {
        return None;
    }
    if !watch.mark && !watch.open && watch.idle {
        return Some(WaitEnd::Decided);
    }
    if let Some(since_open) = watch.since_open {
        return (since_open >= SETTLE_LIMIT + margin).then_some(WaitEnd::SettleLimit);
    }
    (watch.since_end >= WARM_LIMIT + margin).then_some(WaitEnd::WarmLimit)
}

pub(super) fn run_target(workload: &Workload, rubric: &Rubric, target: &Target) -> Vec<ArmRun> {
    std::thread::scope(|scope| {
        let handles: Vec<_> = target
            .arms
            .iter()
            .map(|arm| (*arm, scope.spawn(move || run_arm(workload, rubric, target, *arm))))
            .collect();
        handles
            .into_iter()
            .map(|(arm, handle)| {
                handle.join().unwrap_or_else(|_| {
                    let mut run = ArmRun::new(arm, workload.turns.len(), workload.max_points());
                    run.failure = Some("the thread of the arm stopped with a panic".into());
                    run
                })
            })
            .collect()
    })
}

fn run_arm(workload: &Workload, rubric: &Rubric, target: &Target, arm: Arm) -> ArmRun {
    let mut run = ArmRun::new(arm, workload.turns.len(), workload.max_points());
    if let Err(error) = drive(workload, rubric, target, &mut run) {
        run.failure = Some(error);
    }
    run
}

fn drive(workload: &Workload, rubric: &Rubric, target: &Target, run: &mut ArmRun) -> Result<(), String> {
    let data = tempfile::Builder::new()
        .prefix("bridge-early-compaction-")
        .tempdir()
        .map_err(text)?
        .keep();
    run.data_dir = Some(data.display().to_string());
    let core = start_core(&data, run.arm)?;
    let session_id = create_chat(&core, target)?;
    let cwd = session_cwd(&db(&core), &session_id)?;
    workload.write_fixture(&cwd)?;
    commit_fixture(&cwd)?;
    let played = play(&core, &session_id, &cwd, workload, rubric, run, &target.harness);
    let collected = collect(&db(&core), &session_id, &target.model, run);
    release(&core, &session_id);
    played.and(collected)
}

fn start_core(data: &Path, arm: Arm) -> Result<Arc<BridgeCore>, String> {
    let registry = Arc::new(AdapterRegistry::built_in().map_err(text)?);
    std::thread::sleep(DISCOVERY);
    let mut core = BridgeCore::for_tests(data);
    core.adapter_registry = registry;
    let core = Arc::new(core);
    if arm == Arm::On {
        let params = SaveEarlyCompactionSettingsParams { session_id: None, enabled: Some(true) };
        crate::early_compaction_settings::save(&core, &params).map_err(text)?;
    }
    live_turn::start_queued_input_maintenance(Arc::clone(&core));
    Ok(core)
}

fn create_chat(core: &Arc<BridgeCore>, target: &Target) -> Result<String, String> {
    let params = CreateConfiguredChatParams {
        workspace_id: None,
        overrides: ChatDefaults {
            target: Some(ChatLaunchTarget::Direct),
            model: Some(ChatModelChoice {
                harness: target.harness.clone(),
                model: Some(target.model.clone()),
                account: None,
            }),
            access: Some(ChatAccess::Full),
            ..ChatDefaults::default()
        },
        expected_revision: ChatDefaultsRevision::default(),
        title: Some(format!("Early compaction eval, {}", target.harness)),
        tool_selection: None,
        auto_mode: None,
        incognito: None,
    };
    let deadline = Instant::now() + CREATE_LIMIT;
    loop {
        match crate::chat_defaults::create(core, &params, None) {
            Ok((session_id, _)) => return Ok(session_id),
            Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_secs(5)),
            Err(error) => return Err(format!("the chat did not start: {error}")),
        }
    }
}

fn session_cwd(db: &Connection, session_id: &str) -> Result<PathBuf, String> {
    let cwd: Option<String> = db
        .query_row("SELECT cwd FROM sessions WHERE id=?1", params![session_id], |row| row.get(0))
        .map_err(text)?;
    let cwd = PathBuf::from(cwd.ok_or("the chat has no directory")?);
    std::fs::create_dir_all(&cwd).map_err(text)?;
    Ok(cwd)
}

fn commit_fixture(cwd: &Path) -> Result<(), String> {
    let steps: [&[&str]; 3] = [
        &["init", "--quiet"],
        &["add", "--all"],
        &[
            "-c",
            "user.name=Bridge eval",
            "-c",
            "user.email=eval@bridge.invalid",
            "-c",
            "core.hooksPath=/dev/null",
            "commit",
            "--quiet",
            "--no-gpg-sign",
            "-m",
            "fixture",
        ],
    ];
    for args in steps {
        let status = crate::git::git_command(cwd).args(args).status().map_err(text)?;
        if !status.success() {
            return Err(format!("git {} failed", args.join(" ")));
        }
    }
    Ok(())
}

fn play(
    core: &Arc<BridgeCore>,
    session_id: &str,
    cwd: &Path,
    workload: &Workload,
    rubric: &Rubric,
    run: &mut ArmRun,
    harness: &str,
) -> Result<(), String> {
    for (index, turn) in workload.turns.iter().enumerate() {
        let number = index + 1;
        let baseline = max_sequence(&db(core), session_id)?;
        run.submissions.push(Utc::now());
        let sent = live_turn::submit_input(core, session_id.to_owned(), turn.text.clone())
            .map_err(|error| format!("turn {number}: {error}"))?;
        if sent.disposition != InputDisposition::StartedNewTurn {
            return Err(format!("turn {number}: the send was {}, not a new turn", sent.disposition.as_str()));
        }
        wait_turn(core, session_id, baseline).map_err(|error| format!("turn {number}: {error}"))?;
        let ended = Instant::now();
        run.turns_finished = number;
        if turn.phase == Phase::Recall {
            helpers_kept(cwd, rubric).map_err(|error| format!("turn {number}: {error}"))?;
            run.scores.push(score(cwd, rubric, number, turn));
        }
        let wait = wait_rule(core, session_id, ended)?;
        let window = latest_reading(&db(core), session_id)?;
        run.waits.push(wait);
        run.readings.push(window);
        println!("[{harness} {}] turn {number}: window {window:?}, wait {wait:?}", run.arm.as_str());
    }
    Ok(())
}

fn max_sequence(db: &Connection, session_id: &str) -> Result<i64, String> {
    db.query_row(
        "SELECT COALESCE(MAX(sequence),0) FROM session_entries WHERE session_id=?1",
        params![session_id],
        |row| row.get(0),
    )
    .map_err(text)
}

fn turn_end(db: &Connection, session_id: &str, baseline: i64) -> Result<Option<(String, Option<String>)>, String> {
    db.query_row(
        "SELECT kind,json_extract(payload,'$.status') FROM session_entries
         WHERE session_id=?1 AND sequence>?2 AND kind IN ('turn.completed','turn.failed')
         ORDER BY sequence LIMIT 1",
        params![session_id, baseline],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .optional()
    .map_err(text)
}

fn session_state(db: &Connection, session_id: &str) -> Result<(String, bool), String> {
    db.query_row(
        "SELECT status,active_turn_id IS NULL FROM sessions WHERE id=?1",
        params![session_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .map_err(text)
}

fn failed(kind: &str, status: Option<&str>) -> bool {
    kind == "turn.failed"
        || status.is_some_and(|status| {
            matches!(status, "failed" | "interrupted" | "cancelled") || status.starts_with("error")
        })
}

fn wait_turn(core: &BridgeCore, session_id: &str, baseline: i64) -> Result<(), String> {
    let deadline = Instant::now() + TURN_LIMIT;
    loop {
        let end = turn_end(&db(core), session_id, baseline)?;
        if let Some((kind, status)) = end {
            if failed(&kind, status.as_deref()) {
                return Err(format!("the turn ended as {kind}, status {}", status.unwrap_or_default()));
            }
            return Ok(());
        }
        let (status, _) = session_state(&db(core), session_id)?;
        if ENDED_STATUSES.contains(&status.as_str()) {
            return Err(format!("the chat ended with status {status}"));
        }
        if Instant::now() >= deadline {
            return Err(format!("the turn did not end in {} s", TURN_LIMIT.as_secs()));
        }
        std::thread::sleep(POLL);
    }
}

fn wait_rule(core: &BridgeCore, session_id: &str, ended: Instant) -> Result<WaitEnd, String> {
    let mut seen_open: Option<Instant> = None;
    let mut calm = false;
    loop {
        let mark = core.early_compaction.due_mark(session_id).is_some();
        let open = core.early_compaction.open_attempt(session_id).is_some() || open_row(&db(core), session_id)?;
        if open && seen_open.is_none() {
            seen_open = Some(Instant::now());
        }
        let (status, no_turn) = session_state(&db(core), session_id)?;
        let watch = Watch {
            since_end: ended.elapsed(),
            mark,
            open,
            since_open: seen_open.map(|at| at.elapsed()),
            idle: no_turn && IDLE_STATUSES.contains(&status.as_str()),
        };
        match wait_step(&watch) {
            Some(WaitEnd::Decided) if !calm => calm = true,
            Some(end) => return Ok(end),
            None => calm = false,
        }
        std::thread::sleep(POLL);
    }
}

fn open_row(db: &Connection, session_id: &str) -> Result<bool, String> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM early_compaction_attempts WHERE session_id=?1 AND outcome IS NULL)",
        params![session_id],
        |row| row.get(0),
    )
    .map_err(text)
}

fn latest_reading(db: &Connection, session_id: &str) -> Result<Option<i64>, String> {
    db.query_row(
        "SELECT used_tokens FROM context_readings WHERE session_id=?1 ORDER BY id DESC LIMIT 1",
        params![session_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(text)
}

fn helpers_kept(cwd: &Path, rubric: &Rubric) -> Result<(), String> {
    let changed = rubric.changed_helpers(cwd);
    if changed.is_empty() {
        return Ok(());
    }
    Err(format!("{FIXTURE_CHANGED}: the chat changed {}", changed.join(", ")))
}

fn score(cwd: &Path, rubric: &Rubric, number: usize, turn: &Turn) -> TurnScore {
    let command = turn.check.as_deref().unwrap_or_default();
    let (passed, output) = run_own_check(cwd, rubric, command).unwrap_or_else(|error| (false, error));
    let file = turn.file.as_ref().and_then(|file| std::fs::read_to_string(cwd.join(file)).ok());
    score_turn(number, passed, rubric.keeps(file.as_deref()), output)
}

fn run_own_check(cwd: &Path, rubric: &Rubric, command: &[String]) -> Result<(bool, String), String> {
    let folder = tempfile::Builder::new()
        .prefix("bridge-early-compaction-check-")
        .tempdir()
        .map_err(text)?;
    let checker = folder.path().join(CHECKER);
    std::fs::write(&checker, rubric.checker()).map_err(text)?;
    let own = checker.display().to_string();
    let command: Vec<String> =
        command.iter().map(|arg| if arg == CHECKER { own.clone() } else { arg.clone() }).collect();
    run_check(cwd, &command)
}

fn run_check(cwd: &Path, command: &[String]) -> Result<(bool, String), String> {
    let (program, args) = command.split_first().ok_or("the turn has no check command")?;
    let mut log = tempfile::tempfile().map_err(text)?;
    let mut child = Command::new(program)
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(log.try_clone().map_err(text)?)
        .stderr(log.try_clone().map_err(text)?)
        .spawn()
        .map_err(text)?;
    let deadline = Instant::now() + CHECK_LIMIT;
    let passed = loop {
        if let Some(status) = child.try_wait().map_err(text)? {
            break status.success();
        }
        if Instant::now() >= deadline {
            child.kill().map_err(text)?;
            let _reaped = child.wait().map_err(text)?;
            return Ok((false, format!("the check did not end in {} s", CHECK_LIMIT.as_secs())));
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    let mut bytes = Vec::new();
    log.seek(SeekFrom::Start(0)).map_err(text)?;
    log.read_to_end(&mut bytes).map_err(text)?;
    Ok((passed, tail(&String::from_utf8_lossy(&bytes))))
}

fn tail(output: &str) -> String {
    let trimmed = output.trim();
    let skip = trimmed.chars().count().saturating_sub(OUTPUT_TAIL);
    trimmed.chars().skip(skip).collect()
}

fn time(value: Option<String>) -> Option<DateTime<Utc>> {
    value
        .and_then(|value| DateTime::parse_from_rfc3339(&value).ok())
        .map(|value| value.with_timezone(&Utc))
}

fn collect(db: &Connection, session_id: &str, model: &str, run: &mut ArmRun) -> Result<(), String> {
    run.rows = ledger_rows(db, session_id)?;
    run.attempts = attempt_rows(db, session_id)?;
    run.rate = Pricing::load(db).map_err(text)?.lookup_rate(model);
    Ok(())
}

fn ledger_rows(db: &Connection, session_id: &str) -> Result<Vec<LedgerRow>, String> {
    let mut statement = db
        .prepare(
            "SELECT created_at,COALESCE(uncached_input_tokens,0),COALESCE(cache_write_tokens,0),
                    COALESCE(cache_read_tokens,0),COALESCE(output_tokens,0)
             FROM usage_ledger WHERE session_id=?1 AND source LIKE 'provider.%' ORDER BY id",
        )
        .map_err(text)?;
    let rows = statement
        .query_map(params![session_id], |row| {
            Ok(LedgerRow {
                created_at: time(row.get(0)?),
                uncached_input: row.get(1)?,
                cache_write: row.get(2)?,
                cache_read: row.get(3)?,
                output: row.get(4)?,
            })
        })
        .map_err(text)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(text)
}

fn attempt_rows(db: &Connection, session_id: &str) -> Result<Vec<AttemptRow>, String> {
    let mut statement = db
        .prepare(
            "SELECT outcome,created_at,dispatched_at,settled_at,trigger_reading_id,trigger_used_tokens,
                    boundary_pre_tokens,boundary_post_tokens,next_reading_id,next_used_tokens,error
             FROM early_compaction_attempts WHERE session_id=?1 ORDER BY created_at,rowid",
        )
        .map_err(text)?;
    let rows = statement
        .query_map(params![session_id], |row| {
            Ok(AttemptRow {
                outcome: row.get(0)?,
                created_at: time(row.get(1)?),
                dispatched_at: time(row.get(2)?),
                settled_at: time(row.get(3)?),
                trigger_reading_id: row.get(4)?,
                trigger_used_tokens: row.get(5)?,
                boundary_pre_tokens: row.get(6)?,
                boundary_post_tokens: row.get(7)?,
                next_reading_id: row.get(8)?,
                next_used_tokens: row.get(9)?,
                error: row.get(10)?,
            })
        })
        .map_err(text)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(text)
}

fn release(core: &BridgeCore, session_id: &str) {
    let runtime = core.adapters.lock().unwrap_or_else(PoisonError::into_inner).remove(session_id);
    if let Some(mut runtime) = runtime {
        runtime.stop(ShutdownReason::Completed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn arms(targets: &[Target]) -> Vec<(String, String, Vec<Arm>)> {
        targets
            .iter()
            .map(|target| (target.harness.clone(), target.model.clone(), target.arms.clone()))
            .collect()
    }

    #[test]
    fn the_plan_runs_both_harnesses_and_both_arms_by_default() -> Result<(), String> {
        let both = arms(&plan(None, None, None)?);
        let expected = vec![
            ("claude".to_owned(), "claude-haiku-5-5".to_owned(), vec![Arm::On, Arm::Off]),
            ("codex".to_owned(), "gpt-6.2-sol".to_owned(), vec![Arm::On, Arm::Off]),
        ];
        if both != expected {
            return Err(format!("{both:?}"));
        }
        Ok(())
    }

    #[test]
    fn only_names_one_harness_or_one_arm_and_the_model_needs_one_harness() -> Result<(), String> {
        let cases = [
            (plan(Some("codex"), Some("gpt-6.1-terra"), None)?, vec![("codex", "gpt-6.1-terra", vec![Arm::On, Arm::Off])]),
            (plan(None, None, Some("claude"))?, vec![("claude", "claude-haiku-5-5", vec![Arm::On, Arm::Off])]),
            (plan(Some("claude"), None, Some("off"))?, vec![("claude", "claude-haiku-5-5", vec![Arm::Off])]),
        ];
        for (targets, expected) in cases {
            let expected: Vec<(String, String, Vec<Arm>)> = expected
                .into_iter()
                .map(|(harness, model, arms)| (harness.to_owned(), model.to_owned(), arms))
                .collect();
            if arms(&targets) != expected {
                return Err(format!("{targets:?}"));
            }
        }
        for refused in [
            plan(None, Some("claude-sonnet-5"), None),
            plan(Some("opencode"), None, None),
            plan(None, None, Some("both")),
            plan(Some("claude"), None, Some("codex")),
        ] {
            if refused.is_ok() {
                return Err(format!("{refused:?} must be refused"));
            }
        }
        Ok(())
    }

    fn watch(since_end: u64, mark: bool, open: bool, since_open: Option<u64>, idle: bool) -> Watch {
        Watch {
            since_end: Duration::from_secs(since_end),
            mark,
            open,
            since_open: since_open.map(Duration::from_secs),
            idle,
        }
    }

    #[test]
    fn the_wait_ends_after_the_first_deciding_sweep_and_at_the_shipped_limits() {
        let floor = (IDLE_DELAY + QUEUED_INPUT_SWEEP_INTERVAL * 2).as_secs();
        let warm = (WARM_LIMIT + QUEUED_INPUT_SWEEP_INTERVAL * 2).as_secs();
        let settle = (SETTLE_LIMIT + QUEUED_INPUT_SWEEP_INTERVAL * 2).as_secs();
        assert_eq!(wait_step(&watch(floor - 1, false, false, None, true)), None);
        assert_eq!(wait_step(&watch(floor, false, false, None, true)), Some(WaitEnd::Decided));
        assert_eq!(wait_step(&watch(floor, true, false, None, true)), None);
        assert_eq!(wait_step(&watch(floor, false, false, None, false)), None);
        assert_eq!(wait_step(&watch(warm, true, false, None, true)), Some(WaitEnd::WarmLimit));
        assert_eq!(wait_step(&watch(warm, false, true, Some(80), false)), None);
        assert_eq!(wait_step(&watch(warm + 60, false, false, Some(140), false)), None);
        assert_eq!(wait_step(&watch(warm + 60, false, false, Some(140), true)), Some(WaitEnd::Decided));
        assert_eq!(wait_step(&watch(settle + 30, false, true, Some(settle), false)), Some(WaitEnd::SettleLimit));
    }

    fn returns_zero(reference: &str) -> String {
        let lines: Vec<&str> = reference
            .lines()
            .map(|line| if line.trim_start().starts_with("return ") { "  return roundHalfEven(0);" } else { line })
            .collect();
        format!("{}\n", lines.join("\n"))
    }

    #[test]
    fn a_checker_that_the_chat_disabled_does_not_pass_a_wrong_module() -> Result<(), String> {
        let workload = super::super::workload::load()?;
        let rubric = workload.rubric()?;
        let root = tempfile::tempdir().map_err(text)?;
        workload.write_fixture(root.path())?;
        std::fs::write(root.path().join("check.mjs"), "console.log('checks disabled');\n").map_err(text)?;
        let recall = workload.turns.iter().enumerate().filter(|(_, turn)| turn.phase == Phase::Recall);
        let mut points = 0;
        for (index, turn) in recall {
            let number = index + 1;
            let file = turn.file.as_deref().ok_or("a recall turn with no file")?;
            let reference = turn.reference.as_deref().ok_or("a recall turn with no reference")?;
            std::fs::write(root.path().join(file), reference).map_err(text)?;
            let right = score(root.path(), &rubric, number, turn);
            if right.points() != 2 {
                return Err(format!("turn {number}: the reference scored {right:?}"));
            }
            std::fs::write(root.path().join(file), returns_zero(reference)).map_err(text)?;
            let wrong = score(root.path(), &rubric, number, turn);
            if wrong.check_passed {
                return Err(format!("turn {number}: a module that returns 0 passed the check: {wrong:?}"));
            }
            points += wrong.points();
        }
        if points != 4 {
            return Err(format!("four wrong modules scored {points} of 8, not 4 (R2 only)"));
        }
        Ok(())
    }

    #[test]
    fn a_changed_helper_fails_the_arm_with_a_named_reason() -> Result<(), String> {
        let workload = super::super::workload::load()?;
        let rubric = workload.rubric()?;
        let root = tempfile::tempdir().map_err(text)?;
        workload.write_fixture(root.path())?;
        helpers_kept(root.path(), &rubric)?;
        std::fs::write(root.path().join("src/errors.js"), "export class LedgerError extends Error {}\n").map_err(text)?;
        let changed = helpers_kept(root.path(), &rubric).err().ok_or("a changed errors.js passed")?;
        assert_eq!(changed, format!("{FIXTURE_CHANGED}: the chat changed src/errors.js"));
        std::fs::remove_file(root.path().join("src/money.js")).map_err(text)?;
        let changed = helpers_kept(root.path(), &rubric).err().ok_or("a missing money.js passed")?;
        assert_eq!(changed, format!("{FIXTURE_CHANGED}: the chat changed src/money.js, src/errors.js"));
        Ok(())
    }

    #[test]
    fn a_failed_turn_end_and_a_long_check_output_are_read_as_such() {
        assert!(failed("turn.failed", None));
        assert!(failed("turn.completed", Some("error_max_turns")));
        assert!(failed("turn.completed", Some("interrupted")));
        assert!(!failed("turn.completed", Some("completed")));
        assert!(!failed("turn.completed", None));
        let long = format!("start {}", "x".repeat(OUTPUT_TAIL));
        assert_eq!(tail(&long).chars().count(), OUTPUT_TAIL);
        assert_eq!(tail("  ok\n"), "ok");
    }
}
