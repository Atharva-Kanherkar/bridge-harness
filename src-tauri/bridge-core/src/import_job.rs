//! The background import behind the one Import button.
//!
//! It imports everything Bridge can bring over from a tool, in Bridge's own
//! process, so the window can close while it runs. It never builds a review
//! list: it lists file paths and sizes, then reads and commits a small batch
//! at a time, bounded by count and by bytes, so memory stays flat however many
//! transcripts there are. After every batch it saves its progress and a
//! resume cursor, and publishes `imports/progress`. A job Bridge quit in the
//! middle of resumes on the next start; chats imported earlier are recognised
//! by the importer and not imported twice.

use crate::claude_import::{self, ClaudeCodeImporter};
use crate::codex_import::{self, CodexImporter};
use crate::import_continue::{folders, SignInHomes};
use crate::provider_accounts::HostHomes;
use crate::opencode_import::{self, OpenCodeImporter};
use crate::orca_import::{self, OrcaImporter};
use crate::superset_import::{self, SupersetImporter};
use crate::t3code_import::{self, T3CodeImporter};
use crate::BridgeError;
use crate::events::CoreEvent;
use crate::external_import::{
    CandidateKind, ConflictPolicy, DiscoveredArtifact, DiscoverySelection, ExternalHarnessImporter,
    ImportCandidate, ImportCommit, ImportPlan, SetupActivationPolicy,
};
use crate::runtime::BridgeCore;
use bridge_protocol::messages as wire;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Files read and committed per batch, and the bytes a batch may hold. A
/// parsed chat takes several times its file size in memory, so the byte limit
/// is what keeps the job's memory flat. One file larger than the limit is a
/// batch of its own.
const BATCH_FILES: usize = 25;
const BATCH_BYTES: u64 = 16 * 1024 * 1024;
/// Progress events are at most this frequent; the last one always goes out.
const PROGRESS_EVERY: Duration = Duration::from_millis(250);

fn install(db: &Connection) -> Result<(), BridgeError> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS import_jobs (
            job_id TEXT PRIMARY KEY,
            status TEXT NOT NULL,
            cursor TEXT,
            state TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );",
    )?;
    Ok(())
}

fn latest(db: &Connection) -> Result<Option<(wire::ImportJob, Option<String>)>, BridgeError> {
    install(db)?;
    let row: Option<(String, Option<String>)> = db
        .query_row(
            "SELECT state, cursor FROM import_jobs ORDER BY rowid DESC LIMIT 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    row.map(|(state, cursor)| {
        serde_json::from_str(&state)
            .map(|job| (job, cursor))
            .map_err(|error| BridgeError::Invalid(format!("Saved import is unreadable: {error}")))
    })
    .transpose()
}

fn save(core: &BridgeCore, job: &wire::ImportJob, cursor: Option<&str>) -> Result<(), BridgeError> {
    let state = serde_json::to_string(job).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    install(&db)?;
    db.execute(
        "INSERT INTO import_jobs (job_id, status, cursor, state, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(job_id) DO UPDATE SET status=excluded.status, cursor=excluded.cursor,
             state=excluded.state, updated_at=excluded.updated_at",
        params![job.job_id, job.status, cursor, state, job.updated_at],
    )?;
    Ok(())
}

/// The latest import from each tool, newest first.
pub fn status_by_tool(core: &BridgeCore) -> Result<Vec<wire::ImportJob>, BridgeError> {
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    install(&db)?;
    let mut statement = db.prepare("SELECT state FROM import_jobs ORDER BY rowid DESC")?;
    let states = statement.query_map([], |row| row.get::<_, String>(0))?;
    let mut seen = HashSet::new();
    let mut jobs = Vec::new();
    for state in states {
        let Ok(job) = serde_json::from_str::<wire::ImportJob>(&state?) else { continue };
        if seen.insert(job.tool.clone()) {
            jobs.push(job);
        }
    }
    Ok(jobs)
}

/// The latest import, running or finished.
pub fn status(core: &BridgeCore) -> Result<Option<wire::ImportJob>, BridgeError> {
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    Ok(latest(&db)?.map(|(job, _)| job))
}

/// A tool the job can import from, and how it reads that tool.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Source {
    Claude,
    Codex,
    OpenCode,
    /// Workspaces, not chats: adopted in place by `conductor_import`.
    Conductor,
    /// Threads and worktrees: see [`run_t3code`]. Its own work items are the
    /// threads read from T3 Code's copy.
    T3Code,
    /// Worktrees, chats and multi-agent runs: see [`run_orca`]. Its own
    /// work items are the chats read from Orca's copy.
    Orca,
    /// Workspaces, chats, terminal agent sessions and agent configurations:
    /// see [`run_superset`]. Its own work items are the chats read from
    /// Superset's copy and its agent configurations.
    Superset,
}

impl Source {
    pub(crate) fn of(tool: &str) -> Option<Self> {
        match tool {
            claude_import::PROVIDER => Some(Self::Claude),
            codex_import::PROVIDER => Some(Self::Codex),
            opencode_import::PROVIDER => Some(Self::OpenCode),
            crate::conductor_import::PROVIDER => Some(Self::Conductor),
            t3code_import::PROVIDER => Some(Self::T3Code),
            orca_import::PROVIDER => Some(Self::Orca),
            superset_import::PROVIDER => Some(Self::Superset),
            _ => None,
        }
    }
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
            Self::OpenCode => "OpenCode",
            Self::Conductor => "Conductor",
            Self::T3Code => "T3 Code",
            Self::Orca => "Orca",
            Self::Superset => "Superset",
        }
    }
    /// The folders this machine keeps the tool's data in, and each account
    /// folder for it in Settings.
    pub(crate) fn machine_roots(self, core: &BridgeCore) -> Vec<PathBuf> {
        let host = HostHomes::from_env();
        let homes = {
            let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            crate::import_continue::sign_in_homes_with(&db, &host)
        };
        let homes = homes.unwrap_or_else(|error| {
            eprintln!("bridge: import reads only your own folders; accounts are unreadable: {error}");
            crate::import_continue::own_homes(&host)
        });
        self.roots(&host, &homes)
    }

    /// Your own folders for the tool plus its account folders: missing ones
    /// left out, one reached twice read once. Claude Code also keeps
    /// `~/.claude` when `CLAUDE_CONFIG_DIR` points elsewhere.
    pub(crate) fn roots(self, host: &HostHomes, homes: &SignInHomes) -> Vec<PathBuf> {
        match self {
            Self::Claude => claude_import::config_roots(&host.home, host.claude_config_dir.as_deref(), &folders(&homes.claude)),
            Self::Codex => codex_import::existing_folders(folders(&homes.codex).into_iter(), Path::is_dir),
            Self::OpenCode => codex_import::existing_folders(folders(&homes.opencode).into_iter(), |folder| {
                folder.join(opencode_import::STORE_FILE).is_file()
            }),
            // Conductor's folders hang off the home folder.
            Self::Conductor => {
                let paths = crate::conductor_import::Paths::for_home(&host.home);
                if paths.installed() { vec![host.home.clone()] } else { Vec::new() }
            }
            // T3 Code's base folder (`$T3CODE_HOME`, else `~/.t3`).
            Self::T3Code => {
                let paths = t3code_import::Paths::from_env(&host.home);
                if paths.installed() { vec![paths.base] } else { Vec::new() }
            }
            // Orca's data folder (`$ORCA_USER_DATA_PATH`, else
            // `~/Library/Application Support/orca`).
            Self::Orca => {
                let paths = orca_import::Paths::from_env(&host.home);
                if paths.installed() { vec![paths.base] } else { Vec::new() }
            }
            // Superset's app homes (`$SUPERSET_HOME_DIR`, else `~/.paradev`
            // and the older `~/.superset`).
            Self::Superset => {
                let paths = superset_import::Paths::from_env(&host.home);
                if paths.installed() { paths.homes } else { Vec::new() }
            }
        }
    }
    fn work(self, roots: &[PathBuf]) -> Result<claude_import::JobWork, BridgeError> {
        match self {
            Self::Claude => claude_import::job_work(roots),
            Self::Codex => codex_import::job_work(roots),
            Self::OpenCode => opencode_import::job_work(roots),
            Self::Conductor | Self::T3Code | Self::Orca | Self::Superset => Ok(claude_import::JobWork { roots: roots.to_vec(), artifacts: Vec::new(), left_out: 0 }),
        }
    }
    fn key(self, artifact: &DiscoveredArtifact) -> String {
        match self {
            Self::Claude => claude_import::job_key(artifact),
            Self::Codex => codex_import::job_key(artifact),
            Self::OpenCode => opencode_import::job_key(artifact),
            Self::Conductor | Self::T3Code | Self::Orca | Self::Superset => artifact.canonical_source_ref.clone(),
        }
    }
    /// The folder a chat ran in, for "now importing": the listing's when it
    /// has one (OpenCode's sessions are rows, not files), else read from the
    /// file.
    fn folder(self, artifact: &DiscoveredArtifact) -> Option<String> {
        if let Some(folder) = artifact.project_path.clone() {
            return Some(folder);
        }
        let path = Path::new(&artifact.canonical_source_ref);
        match self {
            Self::Claude => claude_import::transcript_folder(path),
            Self::Codex => codex_import::transcript_folder(path),
            Self::OpenCode | Self::Conductor | Self::T3Code | Self::Orca | Self::Superset => None,
        }
    }
    fn preview(self, roots: &[PathBuf], artifacts: Vec<DiscoveredArtifact>) -> Result<Vec<ImportCandidate>, BridgeError> {
        let selection = DiscoverySelection {
            artifact_ids: artifacts.iter().map(|artifact| artifact.artifact_id.clone()).collect(),
        };
        match self {
            Self::Claude => ClaudeCodeImporter.preview(&claude_import::job_discovery(roots, artifacts), &selection),
            Self::Codex => CodexImporter.preview(&codex_import::job_discovery(roots, artifacts), &selection),
            Self::OpenCode => OpenCodeImporter.preview(&opencode_import::job_discovery(roots, artifacts), &selection),
            Self::Conductor => Ok(Vec::new()),
            Self::T3Code => T3CodeImporter.preview(&t3code_import::job_discovery(roots, artifacts), &selection),
            Self::Orca => OrcaImporter.preview(&orca_import::job_discovery(roots, artifacts), &selection),
            Self::Superset => SupersetImporter.preview(&superset_import::job_discovery(roots, artifacts), &selection),
        }
    }
    fn normalize(self, candidate: ImportCandidate) -> Result<crate::external_import::NormalizedImportCandidate, BridgeError> {
        match self {
            Self::Claude => ClaudeCodeImporter.normalize(candidate),
            Self::Codex => CodexImporter.normalize(candidate),
            Self::OpenCode => OpenCodeImporter.normalize(candidate),
            Self::Conductor => Err(BridgeError::Invalid(format!("Conductor has no chats of its own to import: {}", candidate.candidate_id))),
            Self::T3Code => T3CodeImporter.normalize(candidate),
            Self::Orca => OrcaImporter.normalize(candidate),
            Self::Superset => SupersetImporter.normalize(candidate),
        }
    }
}

/// Start importing everything from `tool` in the background, and return at
/// once. While a job runs, it is returned instead of starting another.
pub fn start(core: &Arc<BridgeCore>, tool: &str) -> Result<wire::ImportJob, BridgeError> {
    let source = Source::of(tool).ok_or_else(|| BridgeError::Invalid(format!("Bridge cannot import from '{tool}' yet")))?;
    start_with_roots(core, tool, source.machine_roots(core))
}

pub(crate) fn start_with_roots(
    core: &Arc<BridgeCore>,
    tool: &str,
    roots: Vec<PathBuf>,
) -> Result<wire::ImportJob, BridgeError> {
    if core.import_job_running.swap(true, Ordering::SeqCst) {
        return status(core)?.ok_or_else(|| BridgeError::Invalid("An import is starting".into()));
    }
    let Some(source) = Source::of(tool) else {
        core.import_job_running.store(false, Ordering::SeqCst);
        return Err(BridgeError::Invalid(format!("Bridge cannot import from '{tool}' yet")));
    };
    if roots.is_empty() {
        core.import_job_running.store(false, Ordering::SeqCst);
        return Err(BridgeError::Invalid(format!("{} was not found on this Mac", source.label())));
    }
    let now = Utc::now().to_rfc3339();
    let job = wire::ImportJob {
        job_id: format!("import_job_{}", uuid::Uuid::new_v4().simple()),
        tool: tool.into(),
        status: "running".into(),
        started_at: now.clone(),
        updated_at: now,
        ..wire::ImportJob::default()
    };
    if let Err(error) = save(core, &job, None) {
        core.import_job_running.store(false, Ordering::SeqCst);
        return Err(error);
    }
    spawn(core.clone(), job.clone(), roots, None);
    Ok(job)
}

/// Remove imported runs that are not chats, then file every imported chat
/// under its project ([`crate::import_placement`]). Returns what changed.
pub(crate) fn tidy_imported_chats(core: &Arc<BridgeCore>) -> Result<(usize, crate::import_placement::Placement), BridgeError> {
    let rules = crate::import_placement::Rules::for_core(core);
    let removed = crate::import_placement::purge_background(&core.db, &rules)?.removed;
    mark_imported_runs_purged(core)?;
    let placement = crate::import_placement::place(&core.db, &rules)?;
    if removed > 0 || placement.placed > 0 {
        core.events.publish(CoreEvent::StateChanged);
    }
    Ok((removed, placement))
}

/// Names the one-time purge of imported runs in `import_maintenance`. An
/// import made before imports learned to skip runs (Bridge's own background
/// runs, slash-command probes) left them as chats, and only the next import
/// would have removed them: on one Mac that was 27,000 of 29,000 sessions,
/// sent to the app on every state read.
const IMPORTED_RUNS_PURGE: &str = "purge_imported_runs_v1";

/// How long after launch the one-time purge waits, so it never competes with
/// startup for the database.
const IMPORTED_RUNS_PURGE_DELAY: std::time::Duration = std::time::Duration::from_secs(90);

fn imported_runs_purged(core: &BridgeCore) -> Result<bool, BridgeError> {
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS import_maintenance(name TEXT PRIMARY KEY, ran_at TEXT NOT NULL);",
    )?;
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM import_maintenance WHERE name=?1)",
        params![IMPORTED_RUNS_PURGE],
        |row| row.get(0),
    )?)
}

fn mark_imported_runs_purged(core: &BridgeCore) -> Result<(), BridgeError> {
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS import_maintenance(name TEXT PRIMARY KEY, ran_at TEXT NOT NULL);",
    )?;
    db.execute(
        "INSERT OR IGNORE INTO import_maintenance(name, ran_at) VALUES(?1, ?2)",
        params![IMPORTED_RUNS_PURGE, Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

/// Remove imported runs once per database, then never again: imports since
/// skip runs, and every finished import purges them anyway. Only the purge:
/// filing chats under projects stays part of an import the person started.
/// `None` when it had already run or an import is running (it purges itself).
pub(crate) fn purge_imported_runs_once(core: &Arc<BridgeCore>) -> Result<Option<usize>, BridgeError> {
    if core.import_job_running.load(Ordering::SeqCst) || imported_runs_purged(core)? {
        return Ok(None);
    }
    let rules = crate::import_placement::Rules::for_core(core);
    let removed = crate::import_placement::purge_background(&core.db, &rules)?.removed;
    mark_imported_runs_purged(core)?;
    if removed > 0 {
        core.events.publish(CoreEvent::StateChanged);
    }
    Ok(Some(removed))
}

/// Run [`purge_imported_runs_once`] after `delay`, holding only a weak
/// reference while it waits so a host shutting down is never kept alive.
fn schedule_imported_runs_purge(core: &Arc<BridgeCore>, delay: std::time::Duration) {
    let weak = Arc::downgrade(core);
    let spawned = std::thread::Builder::new()
        .name("bridge-import-purge".into())
        .spawn(move || {
            std::thread::sleep(delay);
            let Some(core) = weak.upgrade() else { return };
            match purge_imported_runs_once(&core) {
                Ok(Some(removed)) if removed > 0 => {
                    eprintln!("bridge: removed {removed} imported runs that were not chats");
                }
                Ok(_) => {}
                Err(error) => eprintln!("bridge: could not remove imported runs: {error}"),
            }
        });
    if let Err(error) = spawned {
        eprintln!("bridge: could not schedule the imported-run purge: {error}");
    }
}

/// On startup, carry on with an import Bridge quit in the middle of.
///
/// Do not tidy earlier imports here. Even a background worker holds the
/// shared database during each purge batch, blocking host readiness and the
/// desktop's main thread on large histories. Tidying remains part of import
/// completion, rather than work every launch must wait for. The one
/// exception is the one-time purge of imported runs, which waits until well
/// after startup and then runs in short batches.
pub fn start_import_maintenance(core: Arc<BridgeCore>) {
    if let Err(error) = resume_with(&core, |source| source.machine_roots(&core)) {
        eprintln!("bridge: could not resume the import: {error}");
    }
    schedule_imported_runs_purge(&core, IMPORTED_RUNS_PURGE_DELAY);
}

#[cfg(test)]
pub(crate) fn resume_with_roots(core: &Arc<BridgeCore>, roots: Vec<PathBuf>) -> Result<bool, BridgeError> {
    resume_with(core, |_| roots.clone())
}

fn resume_with(core: &Arc<BridgeCore>, roots_for: impl Fn(Source) -> Vec<PathBuf>) -> Result<bool, BridgeError> {
    let saved = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        latest(&db)?
    };
    let Some((job, cursor)) = saved.filter(|(job, _)| job.status == "running") else {
        return Ok(false);
    };
    let Some(source) = Source::of(&job.tool) else {
        return Ok(false);
    };
    if core.import_job_running.swap(true, Ordering::SeqCst) {
        return Ok(false);
    }
    spawn(core.clone(), job, roots_for(source), cursor);
    Ok(true)
}

fn spawn(core: Arc<BridgeCore>, job: wire::ImportJob, roots: Vec<PathBuf>, cursor: Option<String>) {
    let worker = core.clone();
    let started = std::thread::Builder::new()
        .name("bridge-import".into())
        .spawn(move || run(&worker, job, &roots, cursor));
    if started.is_err() {
        core.import_job_running.store(false, Ordering::SeqCst);
    }
}

/// Run a job to the end, then record how it ended. Runs on its own thread.
pub(crate) fn run(core: &Arc<BridgeCore>, job: wire::ImportJob, roots: &[PathBuf], cursor: Option<String>) {
    run_with(core, job, roots, cursor, &|source| source.machine_roots(core));
}

/// [`run`], with the folders each agent's chats are read from (T3 Code's
/// threads are read through them) named instead of found on this machine.
pub(crate) fn run_with(
    core: &Arc<BridgeCore>,
    mut job: wire::ImportJob,
    roots: &[PathBuf],
    cursor: Option<String>,
    agent_roots: &dyn Fn(Source) -> Vec<PathBuf>,
) {
    let source = Source::of(&job.tool).unwrap_or(Source::Claude);
    // Composite imports replay from the beginning without a cursor. The store
    // deduplicates committed chats, but one-time workspace warnings cannot be replayed.
    if matches!(source, Source::T3Code | Source::Orca | Source::Superset) && job.processed > 0 {
        job = wire::ImportJob {
            job_id: job.job_id,
            tool: job.tool,
            status: job.status,
            started_at: job.started_at,
            updated_at: job.updated_at,
            warnings: job.warnings,
            ..wire::ImportJob::default()
        };
    }
    let outcome = if source == Source::Conductor {
        run_conductor(core, &mut job, roots)
    } else if source == Source::T3Code {
        run_t3code(core, &mut job, roots, agent_roots)
    } else if source == Source::Orca {
        run_orca(core, &mut job, roots, agent_roots)
    } else if source == Source::Superset {
        run_superset(core, &mut job, roots, agent_roots)
    } else {
        Runner { core, source, job: &mut job, last_publish: None }.run(roots, cursor)
    };
    let outcome = outcome.and_then(|()| tidy_imported_chats(core).map(|_| ()));
    job.status = if outcome.is_ok() { "done" } else { "failed" }.into();
    if let Err(error) = outcome {
        job.errors.push(error.to_string());
    }
    job.current_project = None;
    let now = Utc::now().to_rfc3339();
    job.updated_at = now.clone();
    job.finished_at = Some(now);
    if let Err(error) = save(core, &job, None) {
        eprintln!("bridge: could not save the finished import: {error}");
    }
    core.events.publish(CoreEvent::ImportProgress(job));
    core.import_job_running.store(false, Ordering::SeqCst);
}

/// Conductor's import: find its workspaces, adopt them in place, and say
/// what happened to each. Its chats come over with the Claude Code and Codex
/// imports.
fn run_conductor(core: &Arc<BridgeCore>, job: &mut wire::ImportJob, roots: &[PathBuf]) -> Result<(), BridgeError> {
    let Some(home) = roots.first() else {
        return Err(BridgeError::Invalid("Conductor was not found on this Mac".into()));
    };
    let discovery = crate::conductor_import::discover(&crate::conductor_import::Paths::for_home(home));
    job.total = discovery.candidates.len() as u64;
    job.updated_at = Utc::now().to_rfc3339();
    save(core, job, None)?;
    core.events.publish(CoreEvent::ImportProgress(job.clone()));
    let report = crate::import_worktrees::adopt(&core.db, discovery.candidates)?;
    job.processed = job.total;
    job.imported = report.adopted.len() as u64;
    job.already_in_bridge = report.already_in_bridge as u64;
    job.warnings.extend(report.warnings.iter().cloned());
    for (reason, count) in &report.left_out {
        if *reason == crate::import_worktrees::Reason::ArchivedInTool {
            job.left_out += *count as u64;
        } else {
            not_carried(job, reason.text(), *count as u64);
        }
    }
    if let Some(note) = discovery.note {
        not_carried(job, &format!("Conductor's names, archived state and scripts: {note}"), 1);
    }
    if report.imported_any() {
        core.events.publish(CoreEvent::StateChanged);
    }
    Ok(())
}

/// The id of the native session a listed transcript holds: the file name
/// for Claude Code, the id at the end of a Codex rollout's name, the session
/// in an OpenCode reference.
fn native_id(source: Source, artifact: &DiscoveredArtifact) -> Option<String> {
    let path = Path::new(&artifact.canonical_source_ref);
    match source {
        Source::Claude => path.file_stem().map(|stem| stem.to_string_lossy().into_owned()),
        Source::Codex => codex_import::rollout_thread_id(path),
        Source::OpenCode => opencode_import::parse_source_ref(&artifact.canonical_source_ref).map(|(_, session)| session),
        Source::Conductor | Source::T3Code | Source::Orca | Source::Superset => None,
    }
}

pub(crate) fn harness_of(source: Source) -> Option<&'static str> {
    match source {
        Source::Claude => Some("claude"),
        Source::Codex => Some("codex"),
        Source::OpenCode => Some("opencode"),
        Source::Conductor | Source::T3Code | Source::Orca | Source::Superset => None,
    }
}

/// T3 Code's import. Its worktrees are adopted first, so the chats land
/// under them. Each thread's chat is read by its agent's importer when the
/// session's file is in Bridge's folders for that agent, else from T3 Code's
/// own copy. Then T3 Code's titles and archived state go on the chats that
/// came over through an agent's import.
fn run_t3code(
    core: &Arc<BridgeCore>,
    job: &mut wire::ImportJob,
    roots: &[PathBuf],
    agent_roots: &dyn Fn(Source) -> Vec<PathBuf>,
) -> Result<(), BridgeError> {
    let Some(base) = roots.first() else {
        return Err(BridgeError::Invalid("T3 Code was not found on this Mac".into()));
    };
    let paths = t3code_import::Paths::at(base);
    let (store, store_path) = t3code_import::read(&paths).map_err(BridgeError::Invalid)?;
    let report = crate::import_worktrees::adopt(&core.db, t3code_import::worktree_candidates(&store))?;
    job.workspaces = report.adopted.len() as u64;
    job.warnings.extend(report.warnings.iter().cloned());
    for (reason, count) in &report.left_out {
        let text = match reason {
            crate::import_worktrees::Reason::ArchivedInTool => "worktrees whose threads are all archived in T3 Code",
            other => other.text(),
        };
        not_carried(job, text, *count as u64);
    }
    let mut wanted: HashMap<&'static str, HashSet<&str>> = HashMap::new();
    for native in store.threads.iter().filter(|thread| t3code_import::is_live(&store, thread)).filter_map(|thread| thread.native.as_ref()) {
        wanted.entry(native.harness).or_default().insert(native.id.as_str());
    }
    let (found, native_work) = list_native_sessions(&mut job.errors, &wanted, agent_roots, None);
    let found: HashSet<t3code_import::store::NativeSession> =
        found.into_iter().map(|(harness, id)| t3code_import::store::NativeSession { harness, id }).collect();
    let plan = t3code_import::plan_chats(&store, &found);
    // Parents before their subagents, so a batch holds both when it can.
    let mut copies: Vec<&t3code_import::store::Thread> = plan
        .copies
        .iter()
        .filter_map(|id| store.threads.iter().find(|thread| &thread.id == id))
        .collect();
    copies.sort_by_key(|thread| (thread.parent.is_some(), thread.created_at.clone(), thread.id.clone()));
    let copies: Vec<DiscoveredArtifact> = copies.into_iter().map(|thread| t3code_import::copy_artifact(&store_path, &store, thread)).collect();
    job.total = native_work.iter().map(|(_, _, artifacts)| artifacts.len() as u64).sum::<u64>() + copies.len() as u64;
    job.updated_at = Utc::now().to_rfc3339();
    save(core, job, None)?;
    core.events.publish(CoreEvent::ImportProgress(job.clone()));
    let mut runner = Runner { core, source: Source::T3Code, job, last_publish: None };
    for (source, source_roots, artifacts) in native_work {
        runner.import_all(source, &source_roots, artifacts, false)?;
    }
    runner.import_all(Source::T3Code, std::slice::from_ref(&paths.base), copies, false)?;
    let overlay = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        t3code_import::overlay(&db, &store)?
    };
    let live: Vec<&t3code_import::store::Thread> = t3code_import::chats(&store).collect();
    let pinned = live.iter().filter(|thread| thread.pinned).count() as u64;
    if pinned > 0 {
        not_carried(job, "pins: Bridge has no pinned chats yet", pinned);
    }
    let pull_requests = live.iter().map(|thread| thread.pull_requests as u64).sum::<u64>();
    if pull_requests > 0 {
        not_carried(job, "pull request links on threads", pull_requests);
    }
    if report.imported_any() || overlay.titled + overlay.archived > 0 {
        core.events.publish(CoreEvent::StateChanged);
    }
    Ok(())
}

/// The work of reading each wanted native session with its agent's own
/// importer, from the folders that agent's chats are read from, and which
/// sessions were found there. Only the named sessions' files are opened,
/// however many chats the agent holds.
type NativeWork = Vec<(Source, Vec<PathBuf>, Vec<DiscoveredArtifact>)>;

/// Claude Code and Codex sessions to read by the folder they ran in, besides
/// those named by id: `wanted` says which folders, and `prefixes` the
/// folders they are all under (Claude Code names its project folders after
/// them, so no other project folder is opened).
struct InFolders<'a> {
    prefixes: Vec<PathBuf>,
    wanted: &'a dyn Fn(&str) -> bool,
}

fn list_native_sessions(
    errors: &mut Vec<String>,
    wanted: &HashMap<&'static str, HashSet<&str>>,
    agent_roots: &dyn Fn(Source) -> Vec<PathBuf>,
    in_folders: Option<&InFolders<'_>>,
) -> (HashSet<(&'static str, String)>, NativeWork) {
    let mut found = HashSet::new();
    let mut native_work = Vec::new();
    for source in [Source::Claude, Source::Codex, Source::OpenCode] {
        let Some(harness) = harness_of(source) else { continue };
        let by_id = wanted.get(harness).filter(|wanted| !wanted.is_empty());
        let by_folder = in_folders.filter(|_| matches!(source, Source::Claude | Source::Codex));
        if by_id.is_none() && by_folder.is_none() {
            continue;
        }
        let source_roots = agent_roots(source);
        if source_roots.is_empty() {
            continue;
        }
        let mut artifacts: Vec<DiscoveredArtifact> = Vec::new();
        if let Some(wanted) = by_id {
            let listed = match source {
                Source::Claude => claude_import::job_work_for_sessions(&source_roots, wanted, false),
                Source::Codex => codex_import::job_work_for_threads(&source_roots, wanted, false),
                _ => source.work(&source_roots),
            };
            match listed {
                Ok(work) => artifacts.extend(
                    work.artifacts
                        .into_iter()
                        .filter(|artifact| artifact.kind == CandidateKind::Conversation)
                        .filter(|artifact| native_id(source, artifact).is_some_and(|id| wanted.contains(id.as_str()))),
                ),
                Err(error) => {
                    errors.push(format!("{}'s chats could not be listed: {error}", source.label()));
                    continue;
                }
            }
        }
        if let Some(in_folders) = by_folder {
            let listed = match source {
                Source::Claude => claude_import::job_work_in_folders(&source_roots, &in_folders.prefixes, in_folders.wanted),
                _ => codex_import::job_work_in_folders(&source_roots, in_folders.wanted),
            };
            match listed {
                Ok(work) => {
                    let known: HashSet<String> = artifacts.iter().map(|artifact| artifact.canonical_source_ref.clone()).collect();
                    artifacts.extend(
                        work.artifacts
                            .into_iter()
                            .filter(|artifact| artifact.kind == CandidateKind::Conversation && !known.contains(&artifact.canonical_source_ref)),
                    );
                }
                Err(error) => errors.push(format!("{}'s chats could not be listed: {error}", source.label())),
            }
            artifacts.sort_by_cached_key(|artifact| source.key(artifact));
        }
        for artifact in &artifacts {
            if let Some(id) = native_id(source, artifact) {
                found.insert((harness, id));
            }
        }
        native_work.push((source, source_roots, artifacts));
    }
    (found, native_work)
}

/// What Orca's import reads: each native session with its agent's reader,
/// and the chats only Orca's own copy is left of.
struct OrcaChatWork<'a> {
    found: HashSet<orca_import::store::NativeSession>,
    native_work: NativeWork,
    copies: Vec<&'a orca_import::store::Chat>,
}

/// List what comes over of Orca's chats, the workers of its runs, and the
/// Claude Code and Codex sessions run in `places`. The import reads this and
/// detection counts it, so the two agree.
fn orca_chat_work<'a>(
    errors: &mut Vec<String>,
    store: &'a orca_import::store::Store,
    places: &orca_import::tree::Places,
    rules: &crate::import_placement::Rules,
    agent_roots: &dyn Fn(Source) -> Vec<PathBuf>,
) -> OrcaChatWork<'a> {
    let in_a_place = |cwd: &str| -> bool {
        let cwd = Path::new(cwd.trim());
        !rules.temp_dirs.iter().any(|dir| cwd.starts_with(dir))
            && !rules.is_bridge_folder(&cwd.to_string_lossy())
            && places.place_of(cwd, &|folder: &Path| folder.join(".git").exists()).is_some()
    };
    let in_folders = (!places.is_empty()).then(|| InFolders { prefixes: places.folders(), wanted: &in_a_place });
    let live: Vec<&orca_import::store::Chat> = orca_import::chats(store).collect();
    let mut wanted: HashMap<&'static str, HashSet<&str>> = HashMap::new();
    // Account folders Orca launched agents with, read like Bridge's own.
    let mut extra: HashMap<&'static str, BTreeSet<PathBuf>> = HashMap::new();
    for chat in &live {
        if let Some(native) = &chat.native {
            wanted.entry(native.harness).or_default().insert(native.id.as_str());
        }
        if let Some((harness, root)) = orca_import::account_root(chat).filter(|(_, root)| root.is_dir()) {
            extra.entry(harness).or_default().insert(root);
        }
    }
    // Workers that ran in a terminal are not Orca chats: their own
    // transcript is the chat, when Orca captured which session it was.
    for run in store.runs.iter().flatten() {
        for worker in &run.workers {
            if let orca_import::store::Worker::Session(native) = worker {
                wanted.entry(native.harness).or_default().insert(native.id.as_str());
            }
        }
    }
    let roots_with_accounts = |source: Source| -> Vec<PathBuf> {
        let mut out = agent_roots(source);
        for root in harness_of(source).and_then(|harness| extra.get(harness)).into_iter().flatten() {
            if !out.contains(root) {
                out.push(root.clone());
            }
        }
        out
    };
    let (found, native_work) = list_native_sessions(errors, &wanted, &roots_with_accounts, in_folders.as_ref());
    let found: HashSet<orca_import::store::NativeSession> =
        found.into_iter().map(|(harness, id)| orca_import::store::NativeSession { harness, id }).collect();
    let plan = orca_import::plan_chats(store, &found);
    let copies = plan.copies.iter().filter_map(|id| live.iter().find(|chat| &chat.id == id).copied()).collect();
    OrcaChatWork { found, native_work, copies }
}

/// How many chats Orca's import brings over with `tree`'s places in Bridge.
/// A Codex subagent's thread comes over under its parent and is not counted
/// on its own, as in Codex's own count. Opens no more of a transcript than
/// the first lines that name its folder.
pub(crate) fn count_orca_chats(
    store: &orca_import::store::Store,
    tree: &orca_import::tree::Tree,
    rules: &crate::import_placement::Rules,
    agent_roots: &dyn Fn(Source) -> Vec<PathBuf>,
) -> u64 {
    let work = orca_chat_work(&mut Vec::new(), store, &orca_import::places_of(tree), rules, agent_roots);
    let subagents: HashSet<String> = work
        .native_work
        .iter()
        .filter(|(source, ..)| *source == Source::Codex)
        .flat_map(|(_, _, artifacts)| artifacts)
        .filter(|artifact| codex_import::rollout::read_meta(Path::new(&artifact.canonical_source_ref)).is_some_and(|meta| meta.parent_thread_id.is_some()))
        .filter_map(|artifact| native_id(Source::Codex, artifact))
        .collect();
    let native = work.found.iter().filter(|session| session.harness != "codex" || !subagents.contains(&session.id)).count();
    (native + work.copies.len()) as u64
}

/// Orca's import. Orca's sidebar comes first: each repository opened as a
/// project, each folder workspace as a folder, the worktrees adopted, and
/// Orca's groups and order written into the project layout, so the chats
/// land under them. Each chat is read by its agent's importer when the
/// session's file is in Bridge's folders for that agent (or the account
/// folder Orca launched it with), else from Orca's own copy; Claude Code
/// and Codex sessions run in a terminal in one of those places come too.
/// Then Orca's titles, archived state and multi-agent links go on the
/// chats, and each chat is filed under the deepest place it ran in.
fn run_orca(
    core: &Arc<BridgeCore>,
    job: &mut wire::ImportJob,
    roots: &[PathBuf],
    agent_roots: &dyn Fn(Source) -> Vec<PathBuf>,
) -> Result<(), BridgeError> {
    let Some(base) = roots.first() else {
        return Err(BridgeError::Invalid("Orca was not found on this Mac".into()));
    };
    let paths = orca_import::Paths::at(base);
    let (store, chat_path) = orca_import::read(&paths).map_err(BridgeError::Invalid)?;
    let rules = crate::import_placement::Rules::for_core(core);
    let sidebar = place_orca_sidebar(core, job, &store, &rules)?;
    let OrcaChatWork { native_work, mut copies, .. } = orca_chat_work(&mut job.errors, &store, &sidebar.places, &rules, agent_roots);
    // Coordinators before their workers, so a batch holds both when it can.
    let links = orca_import::links(&store);
    copies.sort_by_key(|chat| (links.chats.contains_key(&chat.id), chat.created_at.clone(), chat.id.clone()));
    let copies: Vec<DiscoveredArtifact> = copies.into_iter().map(|chat| orca_import::copy_artifact(&chat_path, &store, chat)).collect();
    job.total = native_work.iter().map(|(_, _, artifacts)| artifacts.len() as u64).sum::<u64>() + copies.len() as u64;
    job.updated_at = Utc::now().to_rfc3339();
    save(core, job, None)?;
    core.events.publish(CoreEvent::ImportProgress(job.clone()));
    let mut runner = Runner { core, source: Source::Orca, job, last_publish: None };
    for (source, source_roots, artifacts) in native_work {
        runner.import_all(source, &source_roots, artifacts, false)?;
    }
    runner.import_all(Source::Orca, std::slice::from_ref(&paths.base), copies, false)?;
    let overlay = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        orca_import::overlay(&db, &store)?
    };
    let mut skipped: BTreeMap<String, u64> = BTreeMap::new();
    for chat in &store.chats {
        if !chat.local {
            *skipped.entry("chats on another machine (SSH or WSL)".into()).or_default() += 1;
        } else if !orca_import::is_live(chat) {
            let agent = if chat.agent.is_empty() { "an unknown agent" } else { chat.agent.as_str() };
            *skipped.entry(format!("chats with {agent}, which Bridge does not run")).or_default() += 1;
        }
    }
    for (text, count) in skipped {
        not_carried(job, &text, count);
    }
    not_carried(job, "workers' place under their run's lead chat: a terminal led the run, or Orca kept no session for the worker", links.unlinked as u64);
    for note in &store.notes {
        not_carried(job, note, 1);
    }
    let filed = file_in_places(core, &sidebar.places)?;
    if sidebar.layout_changed {
        core.events.publish(CoreEvent::ProjectLayoutChanged);
    }
    if sidebar.state_changed || filed > 0 || overlay != orca_import::Overlay::default() {
        core.events.publish(CoreEvent::StateChanged);
    }
    Ok(())
}

/// Orca's sidebar as Bridge placed it.
struct OrcaSidebar {
    /// Where the chats go: every place Bridge holds for Orca's tree.
    places: orca_import::tree::Places,
    state_changed: bool,
    layout_changed: bool,
}

/// Open Orca's repositories and folders, adopt its worktrees, and write its
/// groups and order, counting what did not come over.
fn place_orca_sidebar(
    core: &Arc<BridgeCore>,
    job: &mut wire::ImportJob,
    store: &orca_import::store::Store,
    rules: &crate::import_placement::Rules,
) -> Result<OrcaSidebar, BridgeError> {
    use crate::import_worktrees::Opened;
    use orca_import::{layout, tree::Node};
    let tree = orca_import::tree_on_disk(store, rules);
    let deleted = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        layout::deleted(&db, &tree)?
    };
    let openings = layout::openings(&tree, &deleted);
    let results = crate::import_worktrees::open_folders(&core.db, &openings.iter().map(|(_, opening)| opening.clone()).collect::<Vec<_>>())?;
    let opened: HashMap<Node, Opened> = openings.iter().map(|(node, _)| *node).zip(results).collect();
    // A project the person deleted or archived in Bridge gets no worktrees
    // back. One with only its main checkout archived is still theirs.
    let closed: HashSet<&PathBuf> = tree
        .projects
        .iter()
        .enumerate()
        .filter(|(index, _)| opened.get(&Node::Project(*index)).is_none_or(Opened::is_closed))
        .flat_map(|(_, project)| &project.worktrees)
        .collect();
    let candidates: Vec<_> = tree.candidates.iter().filter(|candidate| !closed.contains(&candidate.path)).cloned().collect();
    let report = crate::import_worktrees::adopt(&core.db, candidates)?;
    let written = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        layout::write(&db, &tree, &deleted, &opened, &Utc::now().to_rfc3339())?
    };
    let made = |node: fn(usize) -> Node, count: usize| {
        (0..count).filter(|index| matches!(opened.get(&node(*index)), Some(Opened::Made { .. }))).count()
    };
    let folders_made = made(Node::Folder, tree.folders.len());
    job.workspaces = (report.adopted.len() + folders_made) as u64;
    job.warnings.extend(report.warnings.iter().cloned());
    for (reason, count) in &report.left_out {
        let text = match reason {
            crate::import_worktrees::Reason::ArchivedInTool => "worktrees archived in Orca",
            other => other.text(),
        };
        not_carried(job, text, *count as u64);
    }
    let left = &tree.left_out;
    not_carried(job, "worktrees of repositories no longer in Orca", left.removed_repo_worktrees);
    not_carried(job, "repositories whose folder is gone", left.gone_repos);
    not_carried(job, "repositories and folders on another machine (SSH)", left.remote);
    not_carried(job, "repositories and folders in a temporary folder or Bridge's own", left.refused);
    not_carried(job, "folders archived in Orca", left.archived_folders);
    not_carried(job, "folders that are gone", left.gone_folders);
    not_carried(job, "groups, projects and folders you deleted in Bridge", deleted.count() as u64);
    let archived = opened.values().filter(|result| result.is_closed()).count();
    not_carried(job, "projects and folders archived in Bridge", archived as u64);
    not_carried(job, "Orca's group, order and name for projects and folders you already had in a group of your own", written.kept as u64);
    not_carried(job, "steps of Orca's groups and order Bridge could not take", written.failed.len() as u64);
    // Every place Bridge holds for the tree, and whether it is a plain folder.
    let mut places: Vec<(PathBuf, bool)> = Vec::new();
    for (node, result) in &opened {
        if result.place().is_some() {
            let (path, plain) = match *node {
                Node::Project(index) => (&tree.projects[index].path, false),
                Node::Folder(index) => (&tree.folders[index].path, true),
                Node::Group(_) => continue,
            };
            places.push((path.clone(), plain));
            places.push((crate::import_worktrees::real_path(path), plain));
        }
    }
    let held = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        crate::import_worktrees::workspace_paths(&db)?
    };
    for candidate in tree.candidates.iter().filter(|candidate| !closed.contains(&candidate.path)) {
        let real = crate::import_worktrees::real_path(&candidate.path);
        if held.contains(&real) {
            places.push((candidate.path.clone(), false));
            places.push((real, false));
        }
    }
    let places = orca_import::tree::Places::new(places);
    Ok(OrcaSidebar {
        places,
        state_changed: report.imported_any() || folders_made > 0 || made(Node::Project, tree.projects.len()) > 0 || written.changed,
        layout_changed: written.changed,
    })
}

/// File every imported chat with no workspace under the deepest place it ran
/// in: its worktree or folder, else its repository's main checkout. A chat
/// inside a repository nested in a plain folder is left for placement.
fn file_in_places(core: &Arc<BridgeCore>, places: &orca_import::tree::Places) -> Result<usize, BridgeError> {
    if places.is_empty() {
        return Ok(0);
    }
    let (chats, workspaces) = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut statement = db.prepare(
            "SELECT DISTINCT cwd FROM sessions WHERE kind='imported' AND workspace_id IS NULL AND cwd IS NOT NULL AND trim(cwd) <> ''",
        )?;
        let chats: Vec<String> = statement.query_map([], |row| row.get(0))?.collect::<Result<_, _>>()?;
        let mut statement = db.prepare("SELECT id, path FROM workspaces WHERE path IS NOT NULL AND archived_at IS NULL ORDER BY created_at, id")?;
        let mut workspaces: HashMap<PathBuf, String> = HashMap::new();
        for row in statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))? {
            let (id, path) = row?;
            workspaces.entry(PathBuf::from(&path)).or_insert_with(|| id.clone());
            workspaces.entry(crate::import_worktrees::real_path(Path::new(&path))).or_insert(id);
        }
        (chats, workspaces)
    };
    // Without the lock: which place each folder is in.
    let is_repo = |folder: &Path| folder.join(".git").exists();
    let filing: Vec<(String, String)> = chats
        .into_iter()
        .filter_map(|cwd| {
            let place = places.place_of(Path::new(cwd.trim()), &is_repo)?;
            let workspace = workspaces.get(place)?;
            Some((cwd, workspace.clone()))
        })
        .collect();
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let transaction = db.unchecked_transaction()?;
    let mut filed = 0;
    for (cwd, workspace) in filing {
        filed += transaction.execute(
            "UPDATE sessions SET workspace_id=?1 WHERE kind='imported' AND workspace_id IS NULL AND cwd=?2",
            params![workspace, cwd],
        )?;
    }
    transaction.commit()?;
    Ok(filed)
}

/// Superset's import. Its worktree workspaces are adopted first, so the
/// chats land under them. Each chat and terminal agent session is read by its
/// agent's importer when the session's file is in Bridge's folders for that
/// agent (or the Claude Code folder or Codex home Superset used), else a chat
/// comes from Superset's own copy. The agent configurations you made come
/// over as inert setup. Then Superset's titles and archived state go on the
/// chats.
fn run_superset(
    core: &Arc<BridgeCore>,
    job: &mut wire::ImportJob,
    roots: &[PathBuf],
    agent_roots: &dyn Fn(Source) -> Vec<PathBuf>,
) -> Result<(), BridgeError> {
    if roots.is_empty() {
        return Err(BridgeError::Invalid("Superset was not found on this Mac".into()));
    }
    let paths = superset_import::Paths { homes: roots.to_vec() };
    let store = superset_import::read(&paths).map_err(BridgeError::Invalid)?;
    let report = crate::import_worktrees::adopt(&core.db, superset_import::worktree_candidates(&store))?;
    job.workspaces = report.adopted.len() as u64;
    job.warnings.extend(report.warnings.iter().cloned());
    for (reason, count) in &report.left_out {
        let text = match reason {
            crate::import_worktrees::Reason::ArchivedInTool => "workspaces archived in Superset",
            other => other.text(),
        };
        not_carried(job, text, *count as u64);
    }
    let natives = superset_import::wanted(&store);
    let mut wanted: HashMap<&'static str, HashSet<&str>> = HashMap::new();
    for native in &natives {
        wanted.entry(native.harness).or_default().insert(native.id.as_str());
    }
    let extra: Vec<(&'static str, PathBuf)> = superset_import::extra_roots(&store).into_iter().filter(|(_, root)| root.is_dir()).collect();
    let roots_with_extra = |source: Source| -> Vec<PathBuf> {
        let mut out = agent_roots(source);
        for (_, root) in extra.iter().filter(|(harness, _)| Some(*harness) == harness_of(source)) {
            if !out.contains(root) {
                out.push(root.clone());
            }
        }
        out
    };
    let (found, native_work) = list_native_sessions(&mut job.errors, &wanted, &roots_with_extra, None);
    let found: HashSet<superset_import::store::NativeSession> =
        found.into_iter().map(|(harness, id)| superset_import::store::NativeSession { harness, id }).collect();
    let plan = superset_import::plan_chats(&store, &found);
    let copies: HashSet<(String, String)> = plan.copies.iter().cloned().collect();
    let mut work: Vec<DiscoveredArtifact> = superset_import::chats(&store)
        .filter(|(org, chat)| copies.contains(&(org.id.clone(), chat.id.clone())))
        .filter_map(|(org, chat)| superset_import::copy_artifact(org, chat))
        .collect();
    work.extend(superset_import::own_configs(&store).map(|(org, config)| superset_import::config_artifact(org, config)));
    job.total = native_work.iter().map(|(_, _, artifacts)| artifacts.len() as u64).sum::<u64>() + work.len() as u64;
    job.updated_at = Utc::now().to_rfc3339();
    save(core, job, None)?;
    core.events.publish(CoreEvent::ImportProgress(job.clone()));
    let mut runner = Runner { core, source: Source::Superset, job, last_publish: None };
    for (source, source_roots, artifacts) in native_work {
        runner.import_all(source, &source_roots, artifacts, false)?;
    }
    runner.import_all(Source::Superset, &paths.homes, work, false)?;
    let overlay = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        superset_import::overlay(&db, &store)?
    };
    let mut skipped: BTreeMap<String, u64> = BTreeMap::new();
    for org in &store.orgs {
        for chat in &org.chats {
            if superset_import::store::harness_of_chat(&chat.harness).is_none() {
                *skipped.entry(format!("chats with {}, which Bridge does not run", chat.harness)).or_default() += 1;
            } else if !superset_import::is_live(org, chat) {
                *skipped.entry("chats in projects deleted in Superset".into()).or_default() += 1;
            }
        }
        for binding in &org.host.bindings {
            if superset_import::store::harness_of_agent(&binding.agent).is_none() {
                *skipped.entry(format!("terminal sessions with {}, which Bridge does not run", binding.agent)).or_default() += 1;
            } else if binding.native.is_none() {
                *skipped.entry("terminal agents that never reported their session".into()).or_default() += 1;
            } else if !superset_import::binding_is_live(org, binding) {
                *skipped.entry("terminal sessions in projects deleted in Superset".into()).or_default() += 1;
            }
        }
    }
    not_carried(job, "terminal sessions whose transcript is gone (Superset keeps no copy of them)", plan.gone as u64);
    not_carried(job, "workspace tags: Bridge has no tags yet", store.orgs.iter().map(|org| org.host.tags as u64).sum());
    not_carried(job, "pull request links on workspaces", store.orgs.iter().map(|org| org.host.pull_requests as u64).sum());
    for (text, count) in skipped {
        not_carried(job, &text, count);
    }
    if report.imported_any() || overlay != superset_import::Overlay::default() {
        core.events.publish(CoreEvent::StateChanged);
    }
    Ok(())
}

struct Runner<'a> {
    core: &'a Arc<BridgeCore>,
    source: Source,
    job: &'a mut wire::ImportJob,
    last_publish: Option<Instant>,
}

impl Runner<'_> {
    fn run(&mut self, roots: &[PathBuf], cursor: Option<String>) -> Result<(), BridgeError> {
        let mut work = self.source.work(roots)?;
        if self.source == Source::Claude {
            // Bridge's own runs, by their Claude Code project folder: never
            // read, counted as background runs.
            let rules = crate::import_placement::Rules::for_core(self.core);
            let before = work.artifacts.len();
            work.artifacts.retain(|artifact| {
                artifact.kind != CandidateKind::Conversation
                    || !Path::new(&artifact.canonical_source_ref)
                        .parent()
                        .and_then(Path::file_name)
                        .is_some_and(|slug| rules.is_bridge_claude_project(&slug.to_string_lossy()))
            });
            work.left_out += (before - work.artifacts.len()) as u64;
        }
        self.run_work(work, cursor)
    }

    fn run_work(&mut self, work: claude_import::JobWork, cursor: Option<String>) -> Result<(), BridgeError> {
        let remaining: Vec<DiscoveredArtifact> = work
            .artifacts
            .into_iter()
            .filter(|artifact| cursor.as_deref().is_none_or(|cursor| self.source.key(artifact).as_str() > cursor))
            .collect();
        self.job.total = self.job.processed + remaining.len() as u64;
        self.job.left_out = work.left_out;
        self.checkpoint(cursor.as_deref())?;
        self.import_all(self.source, &work.roots, remaining, true)
    }

    /// Read and commit `artifacts` with `source`'s importer, a batch at a
    /// time. With `resumable`, each batch saves the resume cursor.
    fn import_all(&mut self, source: Source, roots: &[PathBuf], artifacts: Vec<DiscoveredArtifact>, resumable: bool) -> Result<(), BridgeError> {
        for batch in batches(artifacts) {
            let Some(last) = batch.last().map(|artifact| source.key(artifact)) else {
                continue;
            };
            let files = batch.len() as u64;
            self.job.current_project = batch
                .iter()
                .find(|artifact| artifact.kind == CandidateKind::Conversation)
                .and_then(|artifact| source.folder(artifact));
            match import_batch(self.core, source, roots, batch) {
                Ok(outcome) => {
                    self.job.left_out += outcome.background;
                    add_batch(self.job, &outcome.candidates, outcome.commit.as_ref());
                    for refusal in &outcome.refusals {
                        self.job.failed += refusal.count;
                        not_carried(self.job, &refusal_text(&refusal.kind, &refusal.reason), refusal.count);
                    }
                }
                Err(error) => {
                    self.job.failed += files;
                    self.job.errors.push(format!("{files} files could not be imported: {error}"));
                }
            }
            self.job.processed += files;
            self.checkpoint(resumable.then_some(last.as_str()))?;
        }
        Ok(())
    }

    /// Save progress and the cursor, then tell the window (throttled).
    fn checkpoint(&mut self, cursor: Option<&str>) -> Result<(), BridgeError> {
        self.job.updated_at = Utc::now().to_rfc3339();
        save(self.core, self.job, cursor)?;
        if self.last_publish.is_none_or(|at| at.elapsed() >= PROGRESS_EVERY) {
            self.last_publish = Some(Instant::now());
            self.core.events.publish(CoreEvent::ImportProgress(self.job.clone()));
        }
        Ok(())
    }
}

/// Split the work into batches of at most `BATCH_FILES` files and
/// `BATCH_BYTES` bytes, in order.
pub(crate) fn batches(artifacts: Vec<DiscoveredArtifact>) -> Vec<Vec<DiscoveredArtifact>> {
    let mut out: Vec<Vec<DiscoveredArtifact>> = Vec::new();
    let mut bytes = 0u64;
    for artifact in artifacts {
        let size = artifact.estimated_bytes;
        match out.last_mut() {
            Some(batch) if batch.len() < BATCH_FILES && bytes.saturating_add(size) <= BATCH_BYTES => {
                bytes = bytes.saturating_add(size);
                batch.push(artifact);
            }
            _ => {
                bytes = size;
                out.push(vec![artifact]);
            }
        }
    }
    out
}

/// What one batch did: everything it read, what was committed, and the
/// families Bridge refused, each with why.
struct BatchOutcome {
    candidates: Vec<ImportCandidate>,
    commit: Option<ImportCommit>,
    refusals: Vec<Refusal>,
    /// Runs left out as not chats (Bridge's own, command probes).
    background: u64,
}

struct Refusal {
    kind: CandidateKind,
    reason: String,
    count: u64,
}

/// Read one batch at full fidelity and commit everything importable in it:
/// chats alongside what is already there, setup switched off.
/// Each family (a chat with its subagents, or one item) commits in its own
/// transaction, so one item Bridge refuses never costs the rest of the batch.
fn import_batch(
    core: &Arc<BridgeCore>,
    source: Source,
    roots: &[PathBuf],
    artifacts: Vec<DiscoveredArtifact>,
) -> Result<BatchOutcome, BridgeError> {
    import_batch_as(core, source, roots, artifacts, ConflictPolicy::ImportAlongside)
}

fn import_batch_as(
    core: &Arc<BridgeCore>,
    source: Source,
    roots: &[PathBuf],
    artifacts: Vec<DiscoveredArtifact>,
    conflict_policy: ConflictPolicy,
) -> Result<BatchOutcome, BridgeError> {
    // The report needs each candidate's id, kind and diagnostics, never its
    // messages: keep a copy without the payload, and move the payload on to
    // the commit instead of holding a second copy of every chat.
    let mut previewed = Vec::new();
    let mut normalized = Vec::new();
    let mut background = 0u64;
    let rules = crate::import_placement::Rules::for_core(core);
    for mut candidate in source.preview(roots, artifacts)? {
        let payload = std::mem::take(&mut candidate.normalized_payload);
        // A run Bridge made, or a command probe: not a chat.
        if candidate.kind == CandidateKind::Conversation && crate::import_placement::is_background_candidate(&payload, &rules) {
            background += 1;
            continue;
        }
        previewed.push(candidate.clone());
        if candidate.kind != CandidateKind::Unsupported {
            candidate.normalized_payload = payload;
            normalized.push(source.normalize(candidate)?);
        }
    }
    if normalized.is_empty() {
        return Ok(BatchOutcome { candidates: previewed, commit: None, refusals: Vec::new(), background });
    }
    let selected: HashSet<&str> = normalized
        .iter()
        .map(|candidate| candidate.candidate.candidate_id.as_str())
        .collect();
    let plan = ImportPlan {
        selected_candidate_ids: selected.iter().map(|id| (*id).to_owned()).collect(),
        conflict_policy,
        setup_activation_policy: SetupActivationPolicy::Disabled,
        memory_scope: None,
        dry_run: false,
        created_at: Utc::now().to_rfc3339(),
    };
    let mut commit: Option<ImportCommit> = None;
    let mut refusals = Vec::new();
    for family in crate::api::import_families(&normalized, &selected) {
        let family_plan = ImportPlan { selected_candidate_ids: family.clone(), ..plan.clone() };
        let result = {
            let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            crate::external_import::commit_import(&db, &normalized, &family_plan)
        };
        match result {
            Ok(next) => merge_commit(&mut commit, next),
            Err(error) => refusals.push(Refusal {
                kind: normalized
                    .iter()
                    .find(|candidate| candidate.candidate.candidate_id == family[0])
                    .map_or(CandidateKind::Unsupported, |candidate| candidate.candidate.kind.clone()),
                reason: error.to_string(),
                count: family.len() as u64,
            }),
        }
    }
    let Some(commit) = commit else {
        return Ok(BatchOutcome { candidates: previewed, commit: None, refusals, background });
    };
    if commit.imported > 0 {
        core.events.publish(CoreEvent::StateChanged);
    }
    Ok(BatchOutcome { candidates: previewed, commit: Some(commit), refusals, background })
}

/// Import the one chat `session` of `source`, found by its native id, and file
/// it under its project. A chat that grew since its last import comes over
/// again as a new revision. An error is written for the person.
pub(crate) fn import_native_session(
    core: &Arc<BridgeCore>,
    source: Source,
    session: &str,
    agent_roots: &dyn Fn(Source) -> Vec<PathBuf>,
) -> Result<(), BridgeError> {
    let label = source.label();
    let roots = agent_roots(source);
    let wanted = HashSet::from([session]);
    let artifacts = match source {
        Source::Claude => claude_import::job_work_for_sessions(&roots, &wanted, true),
        Source::Codex => codex_import::job_work_for_threads(&roots, &wanted, true),
        Source::OpenCode => opencode_import::job_work_for_session(&roots, session),
        _ => Err(BridgeError::Invalid(format!("Bridge cannot continue one {label} chat by its id"))),
    }?
    .artifacts;
    if artifacts.is_empty() {
        return Err(BridgeError::Invalid(format!("Bridge couldn't find this {label} chat. Send it a message first, then try again.")));
    }
    let outcome = import_batch_as(core, source, &roots, artifacts, ConflictPolicy::ImportAsNewHistoricalRevision)?;
    if let Some(refusal) = outcome.refusals.first() {
        return Err(BridgeError::Invalid(format!("Bridge couldn't bring over this {label} chat: {}", refusal.reason)));
    }
    if outcome.commit.is_none() {
        let why = match outcome.candidates.iter().flat_map(|candidate| &candidate.diagnostics).next() {
            Some(diagnostic) => diagnostic.message.clone(),
            None if outcome.background > 0 => "it was a background run, not a chat".into(),
            None => "it could not be read".into(),
        };
        return Err(BridgeError::Invalid(format!("Bridge couldn't bring over this {label} chat: {why}")));
    }
    if outcome.commit.is_some_and(|commit| commit.imported > 0) {
        crate::import_placement::place(&core.db, &crate::import_placement::Rules::for_core(core))?;
    }
    Ok(())
}

fn merge_commit(total: &mut Option<ImportCommit>, next: ImportCommit) {
    let Some(total) = total.as_mut() else {
        *total = Some(next);
        return;
    };
    total.candidate_results.extend(next.candidate_results);
    total.created_bridge_ids.extend(next.created_bridge_ids);
    total.imported += next.imported;
    total.skipped += next.skipped;
    total.changed += next.changed;
    total.conflicted += next.conflicted;
    total.rejected += next.rejected;
    total.unsupported += next.unsupported;
    total.diagnostics.extend(next.diagnostics);
}

/// Why Bridge refused an item, as a person reads it in "did not come over".
fn refusal_text(kind: &CandidateKind, reason: &str) -> String {
    let what = match kind {
        CandidateKind::Conversation => "chats",
        CandidateKind::Memory => "memories",
        _ => "setup items",
    };
    format!("{what} Bridge refused: {reason}")
}

/// Fold one batch's preview and commit into the job's report.
pub(crate) fn add_batch(job: &mut wire::ImportJob, candidates: &[ImportCandidate], commit: Option<&ImportCommit>) {
    if let Some(commit) = commit {
        job.imported += u64::from(commit.imported);
        job.already_in_bridge += u64::from(commit.skipped);
        job.changed += u64::from(commit.changed);
        job.failed += u64::from(commit.rejected + commit.conflicted);
        job.errors.extend(
            commit
                .diagnostics
                .iter()
                .filter(|diagnostic| diagnostic.severity == "error")
                .map(|diagnostic| diagnostic.message.clone()),
        );
    }
    for candidate in candidates {
        if candidate.kind == CandidateKind::Unsupported {
            job.failed += 1;
            let reason = candidate
                .diagnostics
                .first()
                .map_or("it could not be read", |diagnostic| diagnostic.message.as_str());
            not_carried(job, &format!("A chat could not be read: {reason}"), 1);
            continue;
        }
        for diagnostic in &candidate.diagnostics {
            if diagnostic.code == "transcript_record_skipped" {
                if let Some((text, count)) = skipped_record(&diagnostic.message) {
                    not_carried(job, &text, count);
                }
            } else if diagnostic.code.starts_with("excluded_") {
                let (count, text) = leading_count(&diagnostic.message);
                not_carried(job, text, count);
            } else if diagnostic.code == crate::import_flags::DROPPED_CODE {
                // The Import result shows warnings; a candidate's diagnostics alone reach no one.
                let text = format!("{}: {}", candidate.title, diagnostic.message);
                if !job.warnings.contains(&text) {
                    job.warnings.push(text);
                }
            }
        }
    }
}

/// Count `count` of what did not come over under `text`. Nothing is never
/// said ("0 × ...").
fn not_carried(job: &mut wire::ImportJob, text: &str, count: u64) {
    if count == 0 {
        return;
    }
    match job.not_carried.iter_mut().find(|item| item.text == text) {
        Some(item) => item.count += count,
        None => job.not_carried.push(wire::ImportNotCarried { text: text.into(), count }),
    }
}

/// "3 images over 5 MB" is 3 of "images over 5 MB"; no number is one.
fn leading_count(message: &str) -> (u64, &str) {
    message
        .split_once(' ')
        .and_then(|(number, rest)| number.parse().ok().map(|count| (count, rest)))
        .unwrap_or((1, message))
}

/// "Skipped 4 'content:document' records" as what a person lost, or `None`
/// when nothing was lost (a repeat the reader dropped).
fn skipped_record(message: &str) -> Option<(String, u64)> {
    let rest = message.strip_prefix("Skipped ")?;
    let (count, rest) = rest.split_once(" '")?;
    let (reason, _) = rest.split_once('\'')?;
    Some((skipped_record_text(reason)?, count.parse().ok()?))
}

fn skipped_record_text(reason: &str) -> Option<String> {
    let fixed = match reason {
        "duplicate_source_id" => return None,
        "content:document" => "documents or PDFs inside messages",
        "content:redacted_thinking" => "thinking Claude Code kept hidden",
        "tool_result_without_call" => "tool results with no matching call",
        "malformed_line" => "unreadable lines",
        "oversized_line" => "lines over 64 MB",
        "non_object_line" | "untyped_record" | "unreadable_row" => "unreadable records",
        "invalid_timestamp" => "records with an unreadable time",
        "missing_uuid" => "records without an id",
        "missing_message_payload" => "records with no message",
        "unsupported_content_shape" => "messages in a shape Bridge cannot read",
        "untyped_content_block" => "message parts in a shape Bridge cannot read",
        _ => "",
    };
    if !fixed.is_empty() {
        return Some(fixed.into());
    }
    Some(if let Some(kind) = reason.strip_prefix("record:") {
        format!("records of a kind Bridge does not know ({kind})")
    } else if let Some(kind) = reason.strip_prefix("item:") {
        format!("items of a kind Bridge does not show ({kind})")
    } else if let Some(kind) = reason.strip_prefix("event:") {
        format!("events of a kind Bridge does not know ({kind})")
    } else if let Some(kind) = reason.strip_prefix("row:") {
        format!("records of a kind Bridge does not know ({kind})")
    } else if let Some(kind) = reason.strip_prefix("part:") {
        format!("message parts of a kind Bridge does not show ({kind})")
    } else if let Some(kind) = reason.strip_prefix("system:") {
        format!("system records of a kind Bridge does not know ({kind})")
    } else if let Some(kind) = reason.strip_prefix("content:") {
        format!("message parts of a kind Bridge does not show ({kind})")
    } else {
        reason.replace('_', " ")
    })
}

#[cfg(test)]
#[path = "import_job/tests.rs"]
mod tests;
