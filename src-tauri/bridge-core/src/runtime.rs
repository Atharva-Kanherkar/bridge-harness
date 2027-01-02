//! The `BridgeCore` runtime: the application state re-homed out of the Tauri
//! shell. It owns both databases, the PTY session runtimes, harness adapters,
//! delegation bookkeeping, worktrees, credentials, and browser supervision.
//! Nothing in this module (or its API) may reference `tauri::` types — host
//! integration happens in the shell crate that embeds [`BridgeCore`].

use crate::events::{CoreEvent, EventBus};
use crate::{
    adapters, agent_config, agent_integration, backend_binding, binary, browser_bridge,
    credential_broker, delegation, model::AdapterDescriptor, session_supervisor, skill_marketplace,
    store, suggestion_engine::SuggestionEngine, verified_catalog, worker_guard, worker_sandbox,
    BridgeError,
};
use portable_pty::{Child, MasterPty};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    ops::{Deref, DerefMut},
    panic::Location,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard, PoisonError, TryLockError},
    thread,
    time::{Duration, Instant},
};

/// The Bridge version the catalog is read against. The workspace pins one
/// version for every crate precisely so this cannot drift from the application
/// version a snapshot names.
const BRIDGE_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Take a workspace serialization guard, ignoring poison.
///
/// These locks guard `()`. They order operations on one workspace and protect
/// no data, so a panic under one leaves nothing inconsistent behind. Poisoning
/// them, though, makes every later caller panic for the life of the process: a
/// single stray panic inside the lock would otherwise brick session starts,
/// chat sends, refreshes, and terminal creation for that workspace until the
/// app is restarted.
pub(crate) fn lock_operation(operation: &Mutex<()>) -> MutexGuard<'_, ()> {
    operation.lock().unwrap_or_else(PoisonError::into_inner)
}

pub struct RuntimeSession {
    /// Bytes for the PTY, written in order by a thread that owns the writer.
    /// A program that stops reading its input blocks only that thread, never
    /// a caller holding the `runtimes` map (see
    /// [`crate::terminal_workspace::spawn_pty_writer`]).
    pub input: std::sync::mpsc::Sender<Vec<u8>>,
    pub master: Box<dyn MasterPty + Send>,
    pub child: Box<dyn Child + Send + Sync>,
    /// Which spawn this entry belongs to. A reader thread draining a dead
    /// shell may outlive a close-and-reopen of the same key; the epoch lets
    /// its cleanup recognise that the entry under the key is no longer its
    /// own and leave the newer shell alone.
    pub epoch: u64,
}

/// Any single database lock hold at or above this duration is logged to stderr.
const DB_LOCK_SLOW_HOLD: Duration = Duration::from_millis(50);
/// Cadence for flushing one `latency.db_lock` summary row to the event ledger.
const DB_LOCK_WINDOW: Duration = Duration::from_secs(60);
/// Maximum number of call sites kept in one `latency.db_lock` window row.
const DB_LOCK_TOP_SITES: usize = 15;
/// Bound per-site reservoir size so p99 memory stays flat under bursty loops.
const DB_LOCK_MAX_SAMPLES_PER_SITE: usize = 4096;

thread_local! {
    /// How many `DbGuard`s this thread currently holds. Checked before spawning
    /// child processes (`git`, `gh`, adapters) in debug/test builds so a lock
    /// holder cannot block the send path on subprocess I/O.
    static DB_LOCK_DEPTH: Cell<usize> = const { Cell::new(0) };
    /// Forest entries this thread appended under its current database guard
    /// that no caller publishes. [`DbGuard`] publishes them when it is released.
    static UNPUBLISHED_ENTRIES: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

/// The most entries one guard publishes one by one. A bulk write (an import)
/// is a refetch hint instead: that many frames would push live ones off the
/// bounded channel.
const MAX_PUBLISHED_PER_GUARD: usize = 64;

/// Hand a forest entry to the guard that holds the database, to publish once
/// its transaction has committed. An entry written on a connection no guard
/// holds has no bus to reach.
pub(crate) fn publish_on_release(entry_id: &str) {
    if DB_LOCK_DEPTH.with(Cell::get) > 0 {
        UNPUBLISHED_ENTRIES.with(|entries| entries.borrow_mut().push(entry_id.to_owned()));
    }
}

/// Panic in debug/test builds if the calling thread spawns a child process
/// while holding [`BridgeCore::db`]. Release builds are a no-op.
#[inline]
pub(crate) fn assert_not_holding_db_for_process(operation: &str) {
    #[cfg(any(debug_assertions, test))]
    {
        let held = DB_LOCK_DEPTH.with(Cell::get);
        assert!(
            held == 0,
            "attempted to spawn a process ({operation}) while holding the database lock"
        );
    }
    #[cfg(not(any(debug_assertions, test)))]
    let _ = operation;
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum LockLabel {
    Caller(&'static Location<'static>),
    Static(&'static str),
}

impl LockLabel {
    fn display(self) -> String {
        match self {
            Self::Static(label) => label.to_owned(),
            Self::Caller(location) => {
                let file = location.file().replace('\\', "/");
                let short = file
                    .rsplit_once("/src-tauri/")
                    .map(|(_, rest)| rest)
                    .or_else(|| file.strip_prefix("src-tauri/"))
                    .unwrap_or(&file);
                format!("{short}:{}", location.line())
            }
        }
    }
}

#[derive(Default)]
struct SiteStats {
    calls: u64,
    total_us: u128,
    max_us: u64,
    samples_us: Vec<u64>,
    rng: u64,
}

impl SiteStats {
    fn record(&mut self, hold_us: u64) {
        self.calls += 1;
        self.total_us += u128::from(hold_us);
        self.max_us = self.max_us.max(hold_us);
        if self.samples_us.len() < DB_LOCK_MAX_SAMPLES_PER_SITE {
            self.samples_us.push(hold_us);
        } else {
            // Deterministic xorshift64* reservoir sampling past the cap.
            let mut x = self.rng ^ self.calls.wrapping_mul(0x9e37_79b9_7f4a_7c15);
            if x == 0 {
                x = 0x2545_f491_4f6c_dd1d;
            }
            x ^= x >> 12;
            x ^= x << 25;
            x ^= x >> 27;
            self.rng = x;
            let slot = (x.wrapping_mul(0x2545_f491_4f6c_dd1d) % self.calls) as usize;
            if slot < self.samples_us.len() {
                self.samples_us[slot] = hold_us;
            }
        }
    }

    fn p99_us(&mut self) -> u64 {
        if self.samples_us.is_empty() {
            return 0;
        }
        self.samples_us.sort_unstable();
        let rank = (self.samples_us.len() * 99)
            .div_ceil(100)
            .saturating_sub(1)
            .min(self.samples_us.len() - 1);
        self.samples_us[rank]
    }
}

#[derive(Default)]
struct LockWindow {
    started: Option<Instant>,
    calls: u64,
    total_us: u128,
    slow_holds: u64,
    sites: HashMap<LockLabel, SiteStats>,
}

impl LockWindow {
    fn record(
        &mut self,
        label: LockLabel,
        hold: Duration,
        now: Instant,
        window_duration: Duration,
        slow_threshold: Duration,
        can_flush: bool,
    ) -> Option<(Duration, LockWindow)> {
        let hold_us = u64::try_from(hold.as_micros()).unwrap_or(u64::MAX);
        let started = *self.started.get_or_insert(now);
        self.calls += 1;
        self.total_us += u128::from(hold_us);
        if hold >= slow_threshold {
            self.slow_holds += 1;
        }
        self.sites.entry(label).or_default().record(hold_us);
        let elapsed = now.saturating_duration_since(started);
        if !can_flush || elapsed < window_duration {
            return None;
        }
        Some((elapsed, std::mem::take(self)))
    }
}

fn us_to_ms(us: u128) -> f64 {
    ((us as f64) / 10.0).round() / 100.0
}

fn format_slow_hold(label: LockLabel, hold: Duration) -> String {
    format!(
        "bridge: slow db lock label={} hold_ms={:.2}",
        label.display(),
        us_to_ms(hold.as_micros())
    )
}

fn format_window_row(elapsed: Duration, window: LockWindow) -> serde_json::Value {
    let mut ranked: Vec<(String, u64, u128, u64, u64)> = window
        .sites
        .into_iter()
        .map(|(label, mut stats)| {
            let p99 = stats.p99_us();
            (label.display(), stats.calls, stats.total_us, p99, stats.max_us)
        })
        .collect();
    ranked.sort_by(|a, b| {
        b.2.cmp(&a.2)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| a.0.cmp(&b.0))
    });
    ranked.truncate(DB_LOCK_TOP_SITES);
    let sites: Vec<serde_json::Value> = ranked
        .into_iter()
        .map(|(label, calls, total_us, p99_us, max_us)| {
            serde_json::json!({
                "label": label,
                "calls": calls,
                "totalMs": us_to_ms(total_us),
                "p99Ms": us_to_ms(u128::from(p99_us)),
                "maxMs": us_to_ms(u128::from(max_us)),
            })
        })
        .collect();
    serde_json::json!({
        "windowMs": elapsed.as_millis(),
        "calls": window.calls,
        "totalMs": us_to_ms(window.total_us),
        "slowHolds": window.slow_holds,
        "sites": sites,
    })
}

struct DepthGuard;

impl Drop for DepthGuard {
    fn drop(&mut self) {
        DB_LOCK_DEPTH.with(|depth| depth.set(depth.get().saturating_sub(1)));
    }
}

struct SlowHoldReporter {
    label: LockLabel,
    hold: Option<Duration>,
}

impl Drop for SlowHoldReporter {
    fn drop(&mut self) {
        if let Some(hold) = self.hold {
            crate::diagnostics::record(&format_slow_hold(self.label, hold));
        }
    }
}

/// Instrumented mutex around Bridge's main SQLite connection.
///
/// Records hold durations per call-site label (`#[track_caller]`), logs holds
/// over 50 ms to stderr, writes one `latency.db_lock` summary row per minute
/// with top call sites by total hold, counts, and p99, and tracks thread-local
/// hold depth so debug/test builds panic if a child process is spawned under
/// the lock.
pub struct DbLock {
    inner: Mutex<rusqlite::Connection>,
    /// Where entries appended under a guard are published. `None` for a
    /// connection outside a running core.
    events: Option<EventBus>,
    window: Mutex<LockWindow>,
    window_duration: Duration,
    slow_threshold: Duration,
}

impl DbLock {
    pub fn new(connection: rusqlite::Connection) -> Self {
        Self {
            inner: Mutex::new(connection),
            events: None,
            window: Mutex::new(LockWindow::default()),
            window_duration: DB_LOCK_WINDOW,
            slow_threshold: DB_LOCK_SLOW_HOLD,
        }
    }

    /// [`Self::new`] for a running core: entries appended under a guard reach
    /// `events` when the guard is released.
    pub fn publishing(connection: rusqlite::Connection, events: EventBus) -> Self {
        Self { events: Some(events), ..Self::new(connection) }
    }

    #[cfg(test)]
    pub(crate) fn with_thresholds(
        connection: rusqlite::Connection,
        window_duration: Duration,
        slow_threshold: Duration,
    ) -> Self {
        Self {
            inner: Mutex::new(connection),
            events: None,
            window: Mutex::new(LockWindow::default()),
            window_duration,
            slow_threshold,
        }
    }

    #[track_caller]
    pub fn lock(&self) -> Result<DbGuard<'_>, PoisonError<DbGuard<'_>>> {
        self.lock_with_label(LockLabel::Caller(Location::caller()))
    }

    pub fn lock_labeled(
        &self,
        label: &'static str,
    ) -> Result<DbGuard<'_>, PoisonError<DbGuard<'_>>> {
        self.lock_with_label(LockLabel::Static(label))
    }

    #[track_caller]
    pub fn try_lock(&self) -> Result<DbGuard<'_>, TryLockError<DbGuard<'_>>> {
        let label = LockLabel::Caller(Location::caller());
        match self.inner.try_lock() {
            Ok(guard) => Ok(self.enter(guard, label)),
            Err(TryLockError::WouldBlock) => Err(TryLockError::WouldBlock),
            Err(TryLockError::Poisoned(poisoned)) => Err(TryLockError::Poisoned(
                PoisonError::new(self.enter(poisoned.into_inner(), label)),
            )),
        }
    }

    pub fn is_poisoned(&self) -> bool {
        self.inner.is_poisoned()
    }

    /// Every call site in the current window: its label, calls and longest
    /// hold, sorted by label.
    #[cfg(test)]
    pub(crate) fn site_holds(&self) -> Vec<(String, u64, Duration)> {
        let window = self.window.lock().unwrap_or_else(PoisonError::into_inner);
        let mut sites: Vec<_> = window
            .sites
            .iter()
            .map(|(label, stats)| (label.display(), stats.calls, Duration::from_micros(stats.max_us)))
            .collect();
        sites.sort();
        sites
    }

    /// [`Self::site_holds`], then start the window's sites afresh.
    #[cfg(test)]
    pub(crate) fn take_site_holds(&self) -> Vec<(String, u64, Duration)> {
        let sites = self.site_holds();
        self.window.lock().unwrap_or_else(PoisonError::into_inner).sites.clear();
        sites
    }

    pub fn into_inner(
        self,
    ) -> Result<rusqlite::Connection, PoisonError<rusqlite::Connection>> {
        self.inner.into_inner()
    }

    fn lock_with_label(
        &self,
        label: LockLabel,
    ) -> Result<DbGuard<'_>, PoisonError<DbGuard<'_>>> {
        match self.inner.lock() {
            Ok(guard) => Ok(self.enter(guard, label)),
            Err(poisoned) => Err(PoisonError::new(self.enter(poisoned.into_inner(), label))),
        }
    }

    fn enter<'a>(
        &'a self,
        guard: MutexGuard<'a, rusqlite::Connection>,
        label: LockLabel,
    ) -> DbGuard<'a> {
        DB_LOCK_DEPTH.with(|depth| depth.set(depth.get() + 1));
        DbGuard {
            guard,
            _depth: DepthGuard,
            slow_report: SlowHoldReporter { label, hold: None },
            lock: self,
            label,
            acquired_at: Instant::now(),
        }
    }
}

/// Active guard returned by [`DbLock::lock`] or [`DbLock::try_lock`].
pub struct DbGuard<'a> {
    // Field drop order matters: `guard` releases the SQLite mutex first, then
    // `_depth` decrements `DB_LOCK_DEPTH`, then `slow_report` writes stderr.
    guard: MutexGuard<'a, rusqlite::Connection>,
    _depth: DepthGuard,
    slow_report: SlowHoldReporter,
    lock: &'a DbLock,
    label: LockLabel,
    acquired_at: Instant,
}

impl Deref for DbGuard<'_> {
    type Target = rusqlite::Connection;

    fn deref(&self) -> &Self::Target {
        &self.guard
    }
}

impl DerefMut for DbGuard<'_> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.guard
    }
}

impl DbGuard<'_> {
    /// Publish what was appended under this guard. Read back by id, so an entry
    /// whose transaction rolled back is not there to publish.
    fn publish_appended(&self) {
        let ids = UNPUBLISHED_ENTRIES.with(|entries| std::mem::take(&mut *entries.borrow_mut()));
        let Some(events) = self.lock.events.as_ref().filter(|_| !ids.is_empty()) else { return };
        if ids.len() > MAX_PUBLISHED_PER_GUARD {
            events.publish(CoreEvent::StateChangedScoped(crate::events::StateChangeScope::Sessions));
            return;
        }
        match store::session_events_by_id(&self.guard, &ids) {
            Ok(appended) => {
                for event in appended {
                    events.publish(CoreEvent::Agent(event));
                }
            }
            // The entries are stored, so the next frame's sequence gap has the
            // client replay them.
            Err(error) => crate::diagnostics::record(&format!("bridge: appended entries not published: {error}")),
        }
    }
}

impl Drop for DbGuard<'_> {
    fn drop(&mut self) {
        if !std::thread::panicking() {
            self.publish_appended();
        }
        let now = Instant::now();
        let hold = now.saturating_duration_since(self.acquired_at);
        let can_flush = !std::thread::panicking() && self.guard.is_autocommit();
        let finished = {
            let mut window = self
                .lock
                .window
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            window.record(
                self.label,
                hold,
                now,
                self.lock.window_duration,
                self.lock.slow_threshold,
                can_flush,
            )
        };
        if let Some((elapsed, window)) = finished {
            let body = format_window_row(elapsed, window);
            crate::latency::record(&self.guard, "latency.db_lock", "-", &body);
        }
        if hold >= self.lock.slow_threshold {
            self.slow_report.hold = Some(hold);
        }
    }
}

pub struct BridgeCore {
    pub db: DbLock,
    /// Read-only connections for reads that must not queue behind the writer.
    /// See [`crate::read_pool`] and [`BridgeCore::with_read`].
    pub reads: crate::read_pool::ReadPool,
    /// App badge counts worth keeping between reads of the app list.
    pub(crate) app_badges: crate::apps::badges::BadgeCache,
    pub telemetry_db: Mutex<rusqlite::Connection>,
    pub runtimes: Mutex<HashMap<String, RuntimeSession>>,
    pub(crate) terminal_state: Mutex<Option<crate::terminal_workspace::StateSidecar>>,
    pub(crate) terminal_captures: Mutex<HashMap<String, crate::terminal_workspace::CommandCapture>>,
    pub adapters: Mutex<HashMap<String, Box<dyn adapters::AdapterRuntime>>>,
    /// Live composer-dictation leases; transient by design.
    pub voice: crate::voice::VoiceService,
    /// Input delivery holds a shared lease; idle reclamation takes an exclusive
    /// lease so it cannot retire a runtime between lookup and submission.
    pub input_activity: std::sync::RwLock<()>,
    pub reader_launches: Mutex<HashMap<String, Arc<Mutex<bool>>>>,
    /// A model switch's outgoing runtimes, detached and summarising in the
    /// background after the switch committed. Keyed by the shared session id;
    /// distinguished from the incoming model's live runtime by process id.
    pub detached_summaries: Mutex<HashMap<String, crate::switch_summary::DetachedSummary>>,
    pub adapter_registry: Arc<adapters::AdapterRegistry>,
    /// Which backend serves each agent. The registry executes; this decides
    /// what may execute, and what a session recorded last time.
    pub backend_resolver: Arc<backend_binding::BackendResolver>,
    /// The Bridge Verified catalog in force. Loaded once, at boot: it is
    /// authenticated by a signature over exact bytes, and re-verifying that on
    /// every question would be work with no answer to show for it.
    pub catalog: Arc<verified_catalog::Catalog>,
    /// What the catalog contributed to the resolver, and what it could not.
    /// Carried so a skipped entry reaches a caller rather than being a thing
    /// that quietly did not happen at boot.
    pub catalog_registration: agent_integration::CatalogRegistration,
    /// Why a cached snapshot lost to the bundled bootstrap, when one did.
    pub catalog_cache_rejected: Option<String>,
    /// Every integration compiled into this build.
    ///
    /// Empty today, and that is the point of #171: this epic ships the
    /// framework, not an agent. An empty registry means every catalog entry is
    /// skipped for `no_integration`, which is the correct behaviour for a build
    /// that carries no marketplace agent yet.
    pub integrations: Arc<agent_integration::IntegrationRegistry>,
    pub delegations: Mutex<DelegationState>,
    pub worktrees: PathBuf,
    pub database_path: PathBuf,
    pub telemetry_database_path: PathBuf,
    pub snapshot_dir: PathBuf,
    pub skill_store: PathBuf,
    pub skill_consents: Arc<Mutex<HashMap<String, skill_marketplace::SkillConsent>>>,
    /// Prepared GitHub writes awaiting `github/github_act`; see `github_policy`.
    pub github_approvals: Arc<crate::github_policy::GithubApprovals>,
    /// Prepared pushes awaiting `workspaces/push_session_branch`; see `approvals`.
    pub push_approvals: Arc<crate::approvals::ApprovalStore<crate::git::PushTarget>>,
    /// Prepared pull requests awaiting `github/github_open_pull_request`; see `approvals`.
    pub pull_request_approvals: Arc<crate::approvals::ApprovalStore<crate::github_policy::OpenPullRequestTarget>>,
    /// Held from the open-pull-request lookup through the link, so two acts
    /// for one branch cannot both find nothing and both create.
    pub pull_request_opening: Arc<Mutex<()>>,
    pub credential_broker: Arc<credential_broker::CredentialBroker>,
    /// Which sessions are owed the session-context frame — the capability
    /// contract and the memory packet — and which provider thread already
    /// holds it. In memory on purpose: its lifetime is this process, which is
    /// exactly the lifetime of the proxy token inside the frame, so a new
    /// process cannot inherit a claim that a dead token was delivered.
    /// See `session_context`.
    pub session_context: Mutex<crate::session_context::SessionContextLedger>,
    /// Each chat's running `!` command and the finished runs its agent has
    /// not been handed yet. In memory, like the frame above. See
    /// `shell_command`.
    pub shell_runs: crate::shell_command::ShellRuns,
    pub browser_bridge: Arc<browser_bridge::BrowserBridgeSupervisor>,
    /// Throwaway browser processes on RAM disks. Separate from the bridge above,
    /// which attaches to the user's own browser; boot sweeps any clone a
    /// previous core left running before this one serves.
    #[cfg(target_os = "macos")]
    pub browser_clones: Arc<crate::browser_clone::CloneSupervisor>,
    /// Ties the clone process, guard, sign-in, and agent tool into the actual
    /// flow. Its capability is injected into an agent turn whose session holds a
    /// clone (see `live_turn`).
    #[cfg(target_os = "macos")]
    pub browser_clone_orchestrator: Arc<crate::clone_orchestrator::CloneOrchestrator>,
    /// Read-only `gh` CLI surface. It owns no credentials and is deliberately
    /// separate from model adapters and their sidecars.
    pub github_surface: crate::github_surface::GithubSurface,
    pub github_poller: crate::github_poll::GithubPoller,
    pub connector_poller: crate::connector_runs_live::ConnectorPoller,
    /// Short presence leases that name the one client posting OS banners.
    pub attention_presence: crate::attention_presence::PresenceRegistry,
    /// The Bridge account's in-memory half: a sign-in under way and the
    /// access token. See `bridge_account`.
    pub account: crate::bridge_account::AccountRuntime,
    /// Bridge Cloud sync's worker: registered collections, its wake signal
    /// and the last pass. See `cloud_sync`.
    pub sync: crate::cloud_sync::SyncRuntime,
    /// The team telemetry collector's wake signal. See `team_telemetry`.
    pub team_telemetry: crate::team_telemetry::TeamTelemetryRuntime,
    /// Forwards notifications and agent limits to paired iPhones.
    pub companion: crate::companion::CompanionRuntime,
    /// The Slack bot's connection. See `slack_bot`.
    pub slack: crate::slack_bot::SlackRuntime,
    /// The Bridge phone app on the local network: the listener's report,
    /// signed-in phones and the sign-in throttle. See `phone_link`.
    pub phone_link: Arc<crate::phone_link::PhoneLinkRuntime>,
    /// Last time each session produced adapter output, used by the worker
    /// stall watchdog to detect a live-but-silent worker. Monotonic, in-memory
    /// only — process death is already handled by the reader-thread EOF path.
    pub worker_activity: Mutex<HashMap<String, std::time::Instant>>,
    /// Last progress frame per chat (depth-0) session, read by the chat-turn
    /// stall watchdog. Separate from `worker_activity` so the per-second worker
    /// watchdog never scans chats and never probes `worker_runtime` for them.
    /// An entry exists only while a reader serves an active turn; it is
    /// removed on every terminal boundary (`turn.completed`, approval wait,
    /// reader teardown).
    pub chat_activity: Mutex<HashMap<String, std::time::Instant>>,
    /// Sessions where the user clicked Stop and an interrupt is in flight.
    /// The provider's reaction to that interrupt (an aborted-turn error,
    /// a broken pipe, a non-zero exit) races the teardown in `stop_session`,
    /// so the reader thread consults this set to tell "the user asked for
    /// this" apart from a genuine crash before it renders an error to them.
    pub user_stop_requested: Mutex<std::collections::HashSet<String>>,
    /// `(runtime session, item id)` of every background task the person asked
    /// to stop and the provider accepted. Its exit is recorded as `stopped`.
    pub background_stops: Mutex<std::collections::HashSet<(String, String)>>,
    /// Chats whose turn was interrupted to deliver a steer. The error frames
    /// that interrupt provokes are dropped while the turn's end is kept, since
    /// that end is the boundary that delivers the steer.
    pub steer_requested: Mutex<std::collections::HashSet<String>>,
    /// Team rules a chat's last send reminded it of, until the provider
    /// starts that turn. A Codex `turn/start` can still be refused after the
    /// write succeeded; then they are owed again (`taste::rule_reminders`).
    pub unaccepted_rule_reminders: Mutex<std::collections::HashMap<String, Vec<String>>>,
    /// Last heartbeat copied into `worker_runtime.updated_at` for live UI
    /// visibility. Kept separate so frequent streaming frames only write to
    /// SQLite at a bounded cadence.
    pub worker_activity_persisted: Mutex<HashMap<String, std::time::Instant>>,
    /// The notify-only live event channel; durable history stays in SQLite.
    /// See `events.rs` for the publish-after-commit rules.
    pub events: EventBus,
    /// Bridge Notes: its own `notes.db`, one write path for people and agents.
    pub notes: Arc<crate::notes::service::NotesService>,
    /// Live sockets to the page rooms of open pages (A7).
    pub realtime: Arc<crate::notes::realtime::Realtime>,
    /// Requests for the agent on synced pages (A8), between notes passes.
    pub comment_runs: Arc<crate::cloud_sync::comments::CommentRuns>,
    /// Trail GitHub reads that failed, and when each is due again.
    pub trail_reads: crate::trails::issues::ReadBackoff,
    /// Wakes the Factory outbox worker when a change queues a side effect.
    pub factory_outbox: crate::factory::OutboxSignal,
    /// The Factory's sandbox machinery, started on first use.
    pub factory_sandboxes: std::sync::OnceLock<Arc<crate::factory::sandbox_service::SandboxService>>,
    /// Active Auto sandbox run locks and cancellation callbacks.
    pub auto_runs: Arc<crate::auto::runner::AutoRunRegistry>,
    /// Idle/AC-system sleep assertion held while local Auto runs are active.
    pub sleep_guard: Arc<crate::sleep_guard::SleepGuard>,
    /// Sessions with an exclusive lifecycle operation in flight (adapter
    /// start, model switch), mapped to the operation name for error messages.
    /// Lifecycle flows span host-run blocking steps, so this claim — not the
    /// runtimes map — is what keeps a concurrent start from racing a
    /// teardown/commit window and orphaning a live adapter.
    pub lifecycle_claims: Mutex<HashMap<String, &'static str>>,
    /// Signalled when a claim is released.
    pub(crate) lifecycle_released: std::sync::Condvar,
    /// Agents started before a send that have had no turn yet.
    pub(crate) unused_starts: crate::chat_warmup::UnusedStarts,
    /// The tool choice that each warm chat launched with. `start_chat`
    /// writes an entry after a launch succeeds. A send relaunches a chat
    /// whose stored revision differs.
    pub applied_tools: Mutex<HashMap<String, crate::tool_selection::AppliedTools>>,
    /// Serializes filesystem-changing operations with session startup per
    /// workspace. A branch switch must not race an adapter launch or editor
    /// write against the same checkout.
    workspace_operations: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// Discoveries this daemon has actually walked, keyed by `discovery_id`.
    /// `imports/preview_external_import` and `imports/commit_external_import`
    /// look approved roots and artifacts up here instead of trusting a
    /// client-supplied `DiscoveryResult` — a caller cannot forge an
    /// approved-root list or an artifact's source path that this process
    /// never discovered on disk.
    pub external_import_discoveries:
        Mutex<HashMap<String, crate::external_import::DiscoveryResult>>,
    /// A background import is running in this process. One at a time.
    pub import_job_running: std::sync::atomic::AtomicBool,
    /// The last few app state revisions clients may read a change against.
    pub app_state_revisions: crate::app_state_delta::AppStateRevisions,
    /// This core gave up its data directory (its host shut down). Background
    /// loops that act on durable rows stop at their next pass, so a stopped
    /// core that outlives its host in one process (a test, a host restart)
    /// cannot race the directory's next owner over the same rows.
    pub retired: std::sync::atomic::AtomicBool,
    /// Wake signal for the limit-recovery maintenance loop so immediate
    /// failovers and backup switches act without waiting for the 20 s tick.
    pub limit_recovery_wake: (Mutex<u64>, std::sync::Condvar),
    /// The artifacts the last preview of each discovery read. Commit re-derives
    /// exactly these, so a copy the person did not select cannot merge in and
    /// change the candidates they approved.
    pub external_import_previews: Mutex<HashMap<String, Vec<String>>>,
    /// The composer typeahead's warm hidden session and fallback cooldowns.
    /// See `suggestion_engine` for why this lives on `BridgeCore` rather than
    /// being started fresh per request: process-start latency on every
    /// keystroke pause would make the feature unusable.
    pub suggestion_engine: SuggestionEngine,
    /// Bridge Everywhere's warm sessions: typeahead, writer and naming.
    /// Started on first use; stopped when Everywhere is turned off.
    pub everywhere: crate::everywhere::Engines,
    pub usage_overview: crate::usage_overview::UsageOverviewService,
    /// The early compaction switch in memory and the marks of the trigger.
    /// Only `early_compaction_settings` sets the switch, after a write.
    pub early_compaction: crate::early_compaction::Tracker,
    /// The review runner's live state in this process: the steps it runs,
    /// the cancel token of each job it is driving, and its wake signal.
    pub reviews: crate::reviews::ReviewRuntime,
    /// Bridge Bench: the run in flight and what Git said about old chats.
    pub bench: crate::bench::BenchRuntime,
    /// Android devices open in this process, for panes and chats alike.
    pub devices: Arc<crate::devices::service::Devices>,
    /// The prewarm of a new Claude chat: its reservations and its one warm
    /// process. See [`crate::chat_prewarm`].
    pub chat_prewarm: crate::chat_prewarm::ChatPrewarm,
    /// The running turn of each chat, timed for `latency.turn`.
    pub turn_clocks: crate::latency::TurnClocks,
}

/// An exclusive per-session lifecycle claim; released on drop.
pub struct SessionLifecycleClaim<'core> {
    core: &'core BridgeCore,
    session_id: String,
}

impl std::fmt::Debug for SessionLifecycleClaim<'_> {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SessionLifecycleClaim")
            .field("session_id", &self.session_id)
            .finish_non_exhaustive()
    }
}

impl Drop for SessionLifecycleClaim<'_> {
    fn drop(&mut self) {
        self.core
            .lifecycle_claims
            .lock()
            .unwrap()
            .remove(&self.session_id);
        self.core.lifecycle_released.notify_all();
    }
}

/// A worker actively `working` that produces *no* adapter output at all for this
/// long is treated as hung. The window is deliberately generous: healthy agents
/// stream reasoning/tool frames far more often, so total silence this long is a
/// strong stall signal, while a legitimate long build/test is very unlikely to
/// emit nothing for ten minutes. Death is still caught immediately on EOF; this
/// only covers the alive-but-silent case.
pub const WORKER_STALL_TIMEOUT_SECONDS: u64 = 600;

/// A worker parked in `waiting` on a human approval is deliberately idle, so the
/// stall watchdog skips it. That used to mean it was excluded from *every*
/// watchdog and could sit unreported forever. This is the separate approval
/// deadline: past it, the worker is resolved to a terminal typed result that
/// names the unanswered approval, which unblocks the parent.
pub const WORKER_APPROVAL_TIMEOUT_SECONDS: i64 = 30 * 60;

/// A verification attempt whose planned checks have not reached a terminal state
/// within this window is escalated to a terminal failure. Without a deadline an
/// attempt with an unrunnable check stays `verifying` forever and the parent
/// never becomes ready.
pub const COMPLETION_VERIFY_TIMEOUT_SECONDS: i64 = 45 * 60;

/// Bookkeeping for the multi-agent delegation tree.
#[derive(Default)]
pub struct DelegationState {
    /// Tracks the single same-session repair allowed for malformed worker output.
    pub result_repairs: delegation::ResultRepairTracker,
    /// Last observed provider turn per session, retained until the next turn
    /// so late usage events keep the originating user-request budget key.
    pub last_turn_by_session: HashMap<String, String>,
    /// Per-session count of automatic corrective turns sent after a rejected
    /// `bridge-delegate` request, so a persistently malformed orchestrator turn
    /// cannot drive an unbounded correction loop.
    pub invalid_request_corrections: HashMap<String, u32>,
    /// A peek is emitted before the provider's separate turn-completed frame;
    /// hold it until that boundary so its reply starts a clean turn.
    ///
    /// A queue rather than one slot: a turn can carry several assistant
    /// messages, and a single slot silently dropped every request but the
    /// last — the model was told nothing, and the user saw nothing.
    pub pending_worker_peeks: HashMap<String, Vec<delegation::PeekRequest>>,
    /// A steer is held for the same reason a peek is: it arrives on the
    /// assistant frame, and delivering it before the parent's turn completes
    /// would race the reply into a turn that is still running.
    pub pending_worker_steers: HashMap<String, Vec<delegation::SteerRequest>>,
    /// A stop is queued like a steer, but it is a decision rather than
    /// guidance: it settles the worker whether or not the worker cooperates.
    pub pending_worker_stops: HashMap<String, Vec<delegation::StopRequest>>,
    /// A `bridge-wait` arms at the turn boundary, after the turn's own
    /// delegations have launched, so `"all"` covers the workers it just started.
    /// One per orchestrator: the last block of the turn wins.
    pub pending_worker_waits: HashMap<String, delegation::WaitRequest>,
    /// Read-only worker session → tracked Git state captured before process start.
    pub read_only_baselines: HashMap<String, worker_guard::ReadOnlyBaseline>,
    /// OS-level boundary and output directory retained until the worker exits.
    pub read_only_sandboxes: HashMap<String, worker_sandbox::ReadOnlySandbox>,
    /// Read-only worker session → the artifact paths its delegation declared.
    /// Retained with the sandbox so the files can be persisted before cleanup.
    pub read_only_output_paths: HashMap<String, Vec<String>>,
}

/// Host-provided configuration for [`BridgeCore::boot`]. The host resolves
/// platform paths (data directory, bundled browser extension) and optionally
/// injects a pre-subscribed event bus; the core owns everything after that.
pub struct BootConfig {
    /// Application data directory holding the databases, worktrees, skills,
    /// and history snapshots.
    pub data_dir: PathBuf,
    /// Directory containing the browser extension handed to the browser
    /// bridge supervisor.
    pub browser_extension_path: PathBuf,
    /// The live event channel the runtime publishes to. Hosts subscribe
    /// before calling [`BridgeCore::boot`] and inject the bus here so
    /// boot-time events (adapter discovery completion) cannot be missed;
    /// `None` creates a fresh bus.
    pub events: Option<EventBus>,
}

impl BridgeCore {
    /// Give up the data directory: see [`BridgeCore::retired`].
    pub fn retire(&self) {
        self.retired.store(true, std::sync::atomic::Ordering::SeqCst);
        self.wake_limit_recovery();
        crate::team_telemetry::wake(self);
        crate::slack_bot::wake(self);
        // A warm process is no chat's yet; nothing else would stop it.
        self.chat_prewarm.shutdown(self);
        self.auto_runs.cancel_all();
        self.bench.retire();
        self.devices.close_all();
    }

    pub fn is_retired(&self) -> bool {
        self.retired.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Wake the limit-recovery maintenance loop immediately.
    pub fn wake_limit_recovery(&self) {
        let (lock, condvar) = &self.limit_recovery_wake;
        let mut generation = lock.lock().unwrap_or_else(PoisonError::into_inner);
        *generation = generation.wrapping_add(1);
        condvar.notify_all();
    }

    /// Wait up to `timeout` for a wake signal or retirement, tracking the last
    /// observed wake generation so wakes fired during a pass are never lost.
    pub fn wait_limit_recovery_tick(&self, last_seen: &mut u64, timeout: std::time::Duration) {
        let (lock, condvar) = &self.limit_recovery_wake;
        let guard = lock.lock().unwrap_or_else(PoisonError::into_inner);
        let (guard, _) = condvar
            .wait_timeout_while(guard, timeout, |current| {
                *current == *last_seen && !self.is_retired()
            })
            .unwrap_or_else(PoisonError::into_inner);
        *last_seen = *guard;
    }

    /// The database, or an error instead of a panic when an earlier panic
    /// poisoned its lock. Callers that answer a person report it; nothing
    /// half-written is read back.
    #[track_caller]
    pub(crate) fn try_db(&self) -> Result<DbGuard<'_>, BridgeError> {
        self.db
            .lock()
            .map_err(|_| BridgeError::Invalid("Bridge hit an internal error and needs a restart to read its data.".into()))
    }

    /// Run a read that does not depend on uncommitted writes. It sees every
    /// committed transaction without waiting on the primary lock; an
    /// in-memory store falls back to that lock. Never write through it: the
    /// pooled connections are read-only.
    #[track_caller]
    pub fn with_read<T>(&self, read: impl FnOnce(&rusqlite::Connection) -> T) -> T {
        self.reads.with(&self.db, read)
    }

    /// The aggregate application snapshot the frontend renders.
    /// The app's state, without Bridge's background runs. See [`store::state`].
    pub fn state_snapshot(&self) -> Result<crate::model::BridgeState, BridgeError> {
        self.with_read(store::state)
    }

    /// Every session, background runs included: `state/get_state`'s document.
    pub fn full_state_snapshot(&self) -> Result<crate::model::BridgeState, BridgeError> {
        self.with_read(store::state_with_background_runs)
    }

    /// Flip the reader-launch gate for `session_id` so its reader thread stops
    /// processing new lines. Idempotent and safe to call from teardown paths.
    pub fn deactivate_reader_launch(&self, session_id: &str) {
        if let Some(gate) = self
            .reader_launches
            .lock()
            .unwrap()
            .get(session_id)
            .cloned()
        {
            *gate.lock().unwrap() = false;
        }
    }

    /// Claim exclusive lifecycle access to a session for the duration of the
    /// returned guard. Every flow that starts, replaces, or tears down a
    /// session's adapter runtime must hold this across its whole
    /// plan → blocking-step → commit window; a concurrent claim fails fast
    /// with the name of the operation already in flight.
    pub fn claim_session_lifecycle(
        &self,
        session_id: &str,
        operation: &'static str,
    ) -> Result<SessionLifecycleClaim<'_>, BridgeError> {
        let mut claims = self.lifecycle_claims.lock().unwrap();
        if let Some(in_flight) = claims.get(session_id) {
            return Err(BridgeError::SessionLifecycleBusy(in_flight));
        }
        claims.insert(session_id.to_owned(), operation);
        Ok(SessionLifecycleClaim {
            core: self,
            session_id: session_id.to_owned(),
        })
    }

    /// [`Self::claim_session_lifecycle`] for an operation the person asked
    /// for: it waits for a start that only their typing caused
    /// (`crate::chat_warmup`) instead of failing on it. Hold no database lock.
    pub(crate) fn claim_session_lifecycle_after_warmup(
        &self,
        session_id: &str,
        operation: &'static str,
    ) -> Result<SessionLifecycleClaim<'_>, BridgeError> {
        self.wait_for_warmup(session_id);
        self.claim_session_lifecycle(session_id, operation)
    }

    /// Wait for a start that typing caused to finish. False when none ran.
    pub(crate) fn wait_for_warmup(&self, session_id: &str) -> bool {
        let warming = |claims: &mut HashMap<String, &'static str>| {
            claims.get(session_id) == Some(&crate::chat_warmup::OPERATION)
        };
        let mut claims = self.lifecycle_claims.lock().unwrap_or_else(PoisonError::into_inner);
        if !warming(&mut *claims) {
            return false;
        }
        let _released = self
            .lifecycle_released
            .wait_timeout_while(claims, crate::chat_warmup::LONGEST_WAIT, warming)
            .unwrap_or_else(PoisonError::into_inner);
        true
    }

    pub(crate) fn workspace_operation(&self, workspace_id: &str) -> Arc<Mutex<()>> {
        Arc::clone(
            self.workspace_operations
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .entry(workspace_id.to_owned())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    /// [`Self::for_tests`] over a store file in `scratch`, so a second
    /// connection can open it: with `read_pool` the pooled reads are real,
    /// without it every read takes the primary lock (`BRIDGE_READ_POOL=off`).
    #[cfg(test)]
    pub(crate) fn for_tests_on_disk(scratch: &std::path::Path, read_pool: bool) -> BridgeCore {
        Self::for_tests_over_store(scratch, &scratch.join("bridge.db"), read_pool)
    }

    /// [`Self::for_tests_on_disk`] over the store file at `store_file`, which
    /// another test core may share.
    #[cfg(test)]
    pub(crate) fn for_tests_over_store(scratch: &std::path::Path, store_file: &std::path::Path, read_pool: bool) -> BridgeCore {
        let mut core = Self::for_tests(scratch);
        let connection = store::open(store_file).unwrap();
        core.reads = crate::read_pool::ReadPool::for_primary_enabled(&connection, read_pool);
        core.db = DbLock::publishing(connection, core.events.clone());
        core.database_path = store_file.to_path_buf();
        core
    }

    /// A runtime around in-memory stores with no adapters, no discovery, and
    /// a dormant browser supervisor — for exercising domain methods in tests.
    #[cfg(test)]
    pub(crate) fn for_tests(scratch: &std::path::Path) -> BridgeCore {
        #[cfg(target_os = "macos")]
        let browser_clones = crate::browser_clone::CloneSupervisor::guarded(scratch.join("browser-clones.json"));
        #[cfg(target_os = "macos")]
        let browser_clone_orchestrator = build_clone_orchestrator(Arc::clone(&browser_clones)).unwrap();
        let events = EventBus::new();
        BridgeCore {
            app_badges: Default::default(),
            reads: crate::read_pool::ReadPool::in_memory(),
            db: DbLock::publishing(store::open(std::path::Path::new(":memory:")).unwrap(), events.clone()),
            telemetry_db: Mutex::new(
                store::open_telemetry(std::path::Path::new(":memory:")).unwrap(),
            ),
            runtimes: Mutex::new(HashMap::new()),
            terminal_state: Mutex::new(None),
            terminal_captures: Mutex::new(HashMap::new()),
            adapters: Mutex::new(HashMap::new()),
            voice: crate::voice::VoiceService::default(),
            input_activity: std::sync::RwLock::new(()),
            reader_launches: Mutex::new(HashMap::new()),
            detached_summaries: Mutex::new(HashMap::new()),
            adapter_registry: Arc::new(adapters::AdapterRegistry::empty()),
            backend_resolver: Arc::new(backend_binding::BackendResolver::built_in()),
            catalog: Arc::new(
                verified_catalog::Catalog::bundled(BRIDGE_VERSION)
                    .expect("the bundled bootstrap catalog must load"),
            ),
            catalog_registration: agent_integration::CatalogRegistration::default(),
            catalog_cache_rejected: None,
            integrations: Arc::new(agent_integration::IntegrationRegistry::empty()),
            delegations: Mutex::new(DelegationState::default()),
            worktrees: scratch.join("worktrees"),
            database_path: scratch.join("bridge.db"),
            telemetry_database_path: scratch.join("bridge-telemetry.db"),
            snapshot_dir: scratch.join("history-snapshots"),
            skill_store: scratch.join("skills"),
            skill_consents: Arc::new(Mutex::new(HashMap::new())),
            github_approvals: Arc::default(),
            push_approvals: Arc::default(),
            pull_request_approvals: Arc::default(),
            pull_request_opening: Arc::default(),
            credential_broker: Arc::new(credential_broker::CredentialBroker::new().unwrap()),
            browser_bridge: browser_bridge::BrowserBridgeSupervisor::dormant(
                scratch.join("no-extension"),
                scratch.join("browser-site-metrics.json"),
            ),
            #[cfg(target_os = "macos")]
            browser_clones,
            #[cfg(target_os = "macos")]
            browser_clone_orchestrator,
            github_surface: crate::github_surface::GithubSurface::unavailable_for_tests(),
            github_poller: crate::github_poll::GithubPoller::default(),
            connector_poller: crate::connector_runs_live::ConnectorPoller::default(),
            attention_presence: crate::attention_presence::PresenceRegistry::default(),
            account: Default::default(),
            sync: Default::default(),
            team_telemetry: Default::default(),
            companion: Default::default(),
            slack: Default::default(),
            phone_link: Default::default(),
            session_context: Mutex::new(Default::default()),
            shell_runs: Default::default(),
            worker_activity: Mutex::new(HashMap::new()),
            chat_activity: Mutex::new(HashMap::new()),
            worker_activity_persisted: Mutex::new(HashMap::new()),
            user_stop_requested: Mutex::new(std::collections::HashSet::new()),
            background_stops: Mutex::new(std::collections::HashSet::new()),
            steer_requested: Mutex::new(std::collections::HashSet::new()),
            unaccepted_rule_reminders: Mutex::new(std::collections::HashMap::new()),
            events,
            notes: Arc::new(crate::notes::service::NotesService::open(scratch, Arc::new(|_: &str| false)).unwrap()),
            realtime: Default::default(),
            comment_runs: Default::default(),
            trail_reads: Default::default(),
            factory_outbox: Default::default(),
            factory_sandboxes: Default::default(),
            auto_runs: Default::default(),
            sleep_guard: Default::default(),
            lifecycle_claims: Mutex::new(HashMap::new()),
            lifecycle_released: std::sync::Condvar::new(),
            unused_starts: Default::default(),
            applied_tools: Mutex::new(HashMap::new()),
            workspace_operations: Mutex::new(HashMap::new()),
            external_import_discoveries: Mutex::new(HashMap::new()),
            import_job_running: std::sync::atomic::AtomicBool::new(false),
            app_state_revisions: crate::app_state_delta::AppStateRevisions::default(),
            retired: std::sync::atomic::AtomicBool::new(false),
            limit_recovery_wake: (Mutex::new(0), std::sync::Condvar::new()),
            external_import_previews: Mutex::new(HashMap::new()),
            suggestion_engine: SuggestionEngine::new(),
            everywhere: crate::everywhere::Engines::default(),
            usage_overview: crate::usage_overview::UsageOverviewService::default(),
            early_compaction: crate::early_compaction::Tracker::default(),
            reviews: crate::reviews::ReviewRuntime::default(),
            bench: crate::bench::BenchRuntime::default(),
            devices: Arc::new(crate::devices::service::Devices::new(scratch)),
            chat_prewarm: crate::chat_prewarm::ChatPrewarm::default(),
            turn_clocks: crate::latency::TurnClocks::default(),
        }
    }

    /// Open the stores, run recovery, build the adapter registry, and start
    /// browser supervision — everything the runtime needs before a host can
    /// serve requests against it.
    pub fn boot(config: BootConfig) -> Result<Self, BridgeError> {
        // Managed payloads live under the leased data directory, registered here
        // rather than in each host so a future host cannot forget to do it. Until
        // this runs, every adapter's managed tier resolves to nothing and the
        // agents behave exactly as they did before managed payloads existed.
        crate::worker_sandbox::register_data_dir(&config.data_dir);
        crate::managed_runtime::register_managed_root(config.data_dir.join("managed-runtimes"));
        let db_path = config.data_dir.join("bridge.db");
        let telemetry_db_path = config.data_dir.join("bridge-telemetry.db");
        let snapshot_dir = config.data_dir.join("history-snapshots");
        // A recovery that stopped before it finished left its marker: the
        // store under `bridge.db` (if any) is not one to open, and opening a
        // missing one would create an empty store in its place. Report it as
        // damage so the host offers recovery, which undoes the attempt first.
        crate::database_recovery::refuse_interrupted_recovery(&config.data_dir)?;
        // A store that is not a database, or is malformed, comes back as
        // `DatabaseDamaged` so the host can offer recovery; every other
        // failure is unchanged.
        let connection = store::open(&db_path).map_err(crate::database_recovery::mark_damage)?;
        crate::folder_trust::remember(crate::app_preferences::read(&connection)?.values.folder_trust.as_ref());
        let telemetry_connection = store::open_telemetry(&telemetry_db_path)?;
        session_supervisor::SessionSupervisor::recover_tracked_adapter_processes(&connection)?;
        // Children beyond the per-session claims — discovery and control
        // servers above all — are reaped from the durable launch ledger, and
        // pre-ledger opencode orphans by the one-time sweep. Both fail closed
        // and neither may abort boot: a stuck foreign process is not this
        // instance's failure.
        let ledger_root = config.data_dir.join("process-ledger");
        crate::process_ledger::register_ledger_root(&ledger_root);
        crate::claude_adapter::register_node_compile_cache_root(
            config.data_dir.join(crate::claude_adapter::SIDECAR_CACHE_DIR),
        );
        // Agents build inside their checkouts, which is what makes a worktree
        // cost gigabytes rather than megabytes. One cache per repository, kept
        // outside every checkout.
        crate::build_cache::register_root(config.data_dir.join("build-caches"));
        let _ = crate::process_ledger::recover_in_dir(&connection, &ledger_root);
        // It ends real processes of this Mac, so a test core leaves it alone.
        if !cfg!(test) {
            let _ = crate::process_ledger::sweep_legacy_opencode_orphans(&connection);
        }
        session_supervisor::SessionSupervisor::recover_orphaned_workers(&connection)?;
        // One chat's damaged history must not keep Bridge from starting.
        if let Err(error) = crate::compaction_controller::CompactionController::abandon_all(&connection) {
            eprintln!("[startup] unfinished compactions not settled: {error}");
        }
        // Adoption state must survive restart: a pending row whose worktree is
        // gone would otherwise block its parent forever.
        crate::worker_adoption::recover(&connection)?;
        // An app pane lives only as long as the window that drew it; none
        // survives a restart, and nor does a write waiting in one.
        crate::apps::open::remove_surfaces(&connection, None)?;
        crate::apps::artifact_open::remove_opens(&connection)?;
        session_supervisor::SessionSupervisor::reconcile_workspace_statuses(&connection)?;
        // An Auto run still `running` belonged to a process that is gone. A
        // fresh boot drives no adapter and no sandbox run yet, so none is live.
        // Its failure is durable history; nobody is subscribed to publish to.
        if let Err(error) = crate::auto_run::fail_interrupted_runs(&connection, |_| false) {
            eprintln!("[auto] could not settle interrupted runs at boot: {error}");
        }
        // No history snapshot here on purpose. `VACUUM INTO` plus a full-file
        // hash grows with total history, and running it before the daemon
        // bound its socket pushed readiness past the desktop shell's start
        // deadline on a large history, so the app fell back to the embedded
        // host. `live_turn::start_history_snapshot_maintenance` takes the
        // first, staleness-gated export as soon as the host is serving.
        let opencode_config = agent_config::state(&connection)?
            .harnesses
            .into_iter()
            .find(|config| config.id == "opencode");
        let opencode_settings = agent_config::opencode_settings(opencode_config.as_ref())?;
        let events = config.events.unwrap_or_default();
        // OpenCode discovery finishes after boot returns; publish the refetch
        // hint so subscribed hosts re-read adapter availability.
        let discovery_events = events.clone();
        let adapter_registry = Arc::new(
            adapters::AdapterRegistry::built_in_with_opencode_notify_and_cache(
                opencode_settings,
                Some(Box::new(move || {
                    discovery_events.publish(CoreEvent::AdaptersChanged)
                })),
                Some(config.data_dir.join("model-catalogs/opencode.json")),
            )?,
        );
        // Agents installed from the ACP Registry are harnesses like any other.
        // Each one proves itself off-thread, so this registers without waiting.
        {
            let events = events.clone();
            crate::acp_agents::register_installed(
                &adapter_registry,
                &config.data_dir,
                Some(Arc::new(move || events.publish(CoreEvent::AdaptersChanged))),
            );
        }
        // Read every harness's version now, off this thread, so the answers
        // are cached by the time a client first asks for health.
        {
            let registry = adapter_registry.clone();
            std::thread::spawn(move || registry.descriptors());
        }
        let credential_broker = Arc::new(credential_broker::CredentialBroker::new()?);
        // Names and sites only; values stay in the Keychain until a call.
        credential_broker.load_saved(&connection)?;

        // The catalog, and what it contributes to resolution. `load` never
        // fails for a bad cache — a corrupt or withdrawn snapshot loses to the
        // bundled bootstrap — so the only error here is the compiled-in
        // bootstrap failing its own validation, which is a build defect rather
        // than anything a user or a publisher can cause.
        let catalog_store =
            verified_catalog::CatalogStore::new(config.data_dir.join("verified-catalog"));
        let loaded = catalog_store
            .load(&verified_catalog::TrustRoot::production(), BRIDGE_VERSION)
            .map_err(|error| BridgeError::Invalid(error.to_string()))?;
        let integrations = Arc::new(agent_integration::IntegrationRegistry::empty());
        let mut backend_resolver = backend_binding::BackendResolver::built_in();
        let catalog_registration =
            integrations.offer_catalog(&loaded.catalog, &mut backend_resolver);

        // A core that died without shutting down leaves its browser clones
        // running with their RAM disks mounted. Reap them before serving; a
        // record that cannot be resolved stays for the next boot and must not
        // abort this one.
        #[cfg(target_os = "macos")]
        let browser_clones = {
            let clones = crate::browser_clone::CloneSupervisor::guarded(
                config.data_dir.join("browser-clones.json"),
            );
            let _ = clones.sweep_orphans();
            clones
        };
        #[cfg(target_os = "macos")]
        let browser_clone_orchestrator =
            build_clone_orchestrator(Arc::clone(&browser_clones))?;
        let notes = Arc::new(crate::notes::service::NotesService::open(
            &config.data_dir,
            crate::notes::live::project_check(db_path.clone()),
        )?);
        // Whoever was signed in when Bridge last ran is still the author of
        // what this install writes.
        notes.set_person(crate::bridge_account::stored_user(&connection).ok().flatten().map(|user| user.id));
        let sync = crate::cloud_sync::SyncRuntime::default();
        let realtime = Arc::new(crate::notes::realtime::Realtime::default());
        {
            let events = events.clone();
            // A published page that shares its latest version moves its link
            // once its edits stop (`cloud_sync::share_latest`).
            let share_latest = sync.share_latest().clone();
            // An open page's socket sends a local write within a tick (A7).
            let realtime = realtime.clone();
            notes.set_listener(Arc::new(move |change: &bridge_protocol::messages::NotePageChanged| {
                share_latest.touch(&change.page_id);
                realtime.local_change(&change.page_id);
                events.publish(crate::events::CoreEvent::NotesPageChanged(change.clone()));
            }));
        }
        {
            let events = events.clone();
            notes.set_progress_listener(Arc::new(move |progress: &bridge_protocol::messages::NotePassProgress| {
                events.publish(crate::events::CoreEvent::NotesPassProgress(progress.clone()));
            }));
        }
        let browser_bridge = browser_bridge::BrowserBridgeSupervisor::start(
            config.browser_extension_path,
            config.data_dir.join("browser-site-metrics.json"),
        );
        let early_compaction = crate::early_compaction::Tracker::default();
        early_compaction.set_enabled(crate::early_compaction_settings::stored_switch(&connection));
        Ok(Self {
            app_badges: Default::default(),
            reads: crate::read_pool::ReadPool::for_primary(&connection),
            db: DbLock::publishing(connection, events.clone()),
            telemetry_db: Mutex::new(telemetry_connection),
            runtimes: Mutex::new(HashMap::new()),
            terminal_state: Mutex::new(None),
            terminal_captures: Mutex::new(HashMap::new()),
            adapters: Mutex::new(HashMap::new()),
            voice: crate::voice::VoiceService::for_data_dir(&config.data_dir),
            input_activity: std::sync::RwLock::new(()),
            reader_launches: Mutex::new(HashMap::new()),
            detached_summaries: Mutex::new(HashMap::new()),
            adapter_registry,
            backend_resolver: Arc::new(backend_resolver),
            catalog: Arc::new(loaded.catalog),
            catalog_registration,
            catalog_cache_rejected: loaded.cache_rejected.map(|error| error.code().to_owned()),
            integrations,
            delegations: Mutex::new(DelegationState::default()),
            worktrees: config.data_dir.join("worktrees"),
            database_path: db_path,
            telemetry_database_path: telemetry_db_path,
            snapshot_dir,
            skill_store: config.data_dir.join("skills"),
            skill_consents: Arc::new(Mutex::new(HashMap::new())),
            github_approvals: Arc::default(),
            push_approvals: Arc::default(),
            pull_request_approvals: Arc::default(),
            pull_request_opening: Arc::default(),
            credential_broker,
            browser_bridge,
            #[cfg(target_os = "macos")]
            browser_clones,
            #[cfg(target_os = "macos")]
            browser_clone_orchestrator,
            github_surface: crate::github_surface::GithubSurface::discover(),
            github_poller: crate::github_poll::GithubPoller::default(),
            connector_poller: crate::connector_runs_live::ConnectorPoller::default(),
            attention_presence: crate::attention_presence::PresenceRegistry::default(),
            account: Default::default(),
            sync,
            team_telemetry: Default::default(),
            companion: Default::default(),
            slack: Default::default(),
            phone_link: Default::default(),
            session_context: Mutex::new(Default::default()),
            shell_runs: Default::default(),
            worker_activity: Mutex::new(HashMap::new()),
            chat_activity: Mutex::new(HashMap::new()),
            worker_activity_persisted: Mutex::new(HashMap::new()),
            user_stop_requested: Mutex::new(std::collections::HashSet::new()),
            background_stops: Mutex::new(std::collections::HashSet::new()),
            steer_requested: Mutex::new(std::collections::HashSet::new()),
            unaccepted_rule_reminders: Mutex::new(std::collections::HashMap::new()),
            events,
            notes,
            realtime,
            comment_runs: Default::default(),
            trail_reads: Default::default(),
            factory_outbox: Default::default(),
            factory_sandboxes: Default::default(),
            auto_runs: Default::default(),
            sleep_guard: Default::default(),
            lifecycle_claims: Mutex::new(HashMap::new()),
            lifecycle_released: std::sync::Condvar::new(),
            unused_starts: Default::default(),
            applied_tools: Mutex::new(HashMap::new()),
            workspace_operations: Mutex::new(HashMap::new()),
            external_import_discoveries: Mutex::new(HashMap::new()),
            import_job_running: std::sync::atomic::AtomicBool::new(false),
            app_state_revisions: crate::app_state_delta::AppStateRevisions::default(),
            retired: std::sync::atomic::AtomicBool::new(false),
            limit_recovery_wake: (Mutex::new(0), std::sync::Condvar::new()),
            external_import_previews: Mutex::new(HashMap::new()),
            suggestion_engine: SuggestionEngine::new(),
            everywhere: crate::everywhere::Engines::default(),
            usage_overview: crate::usage_overview::UsageOverviewService::default(),
            early_compaction,
            reviews: crate::reviews::ReviewRuntime::default(),
            bench: crate::bench::BenchRuntime::default(),
            devices: Arc::new(crate::devices::service::Devices::new(&config.data_dir)),
            chat_prewarm: crate::chat_prewarm::ChatPrewarm::default(),
            turn_clocks: crate::latency::TurnClocks::default(),
        })
    }
}

/// Build the clone orchestrator using the same supervisor as crash recovery,
/// and the agent tool on a short
/// socket path. Kept out of the struct literal because the orchestrator needs
/// its supervisor and tool as values.
#[cfg(target_os = "macos")]
fn build_clone_orchestrator(
    supervisor: Arc<crate::browser_clone::CloneSupervisor>,
) -> Result<Arc<crate::clone_orchestrator::CloneOrchestrator>, BridgeError> {
    // A short base dir so the tool's unix socket clears SUN_LEN.
    let tools_dir = std::env::temp_dir().join(format!("bc-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]));
    let tool = crate::clone_browser_tool::CloneBrowserTool::new(Arc::clone(&supervisor), tools_dir)
        .map_err(|error| BridgeError::Invalid(format!("Could not start browser clone tools: {error}")))?;
    let orchestrator = crate::clone_orchestrator::CloneOrchestrator::new(supervisor, tool);
    // The lease is enforced here: every few seconds, destroy any clone whose
    // time is up. The thread holds only a Weak, so it ends with the core.
    // Tests build thousands of cores; a 15 s sleep kept each one's thread
    // alive long enough that a full macOS run hit the thread limit.
    const SWEEP_EVERY: std::time::Duration =
        std::time::Duration::from_secs(if cfg!(test) { 1 } else { 15 });
    let weak = Arc::downgrade(&orchestrator);
    std::thread::Builder::new()
        .name("bridge-clone-lease".into())
        .spawn(move || loop {
            std::thread::sleep(SWEEP_EVERY);
            let Some(orchestrator) = weak.upgrade() else { break };
            orchestrator.sweep_expired();
        })
        .ok();
    Ok(orchestrator)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_config;
    use std::path::Path;
    use std::time::Duration;

    /// Point OpenCode at a nonexistent executable so background discovery
    /// fails immediately instead of spawning a real OpenCode server; the
    /// completion callback still fires on the failure path.
    fn seed_fast_failing_opencode(db: &rusqlite::Connection, data_dir: &Path) {
        let mut opencode = agent_config::state(db)
            .unwrap()
            .harnesses
            .into_iter()
            .find(|harness| harness.id == "opencode")
            .unwrap();
        opencode.advanced = serde_json::json!({
            "executablePath": data_dir.join("missing-opencode").to_string_lossy(),
        });
        agent_config::save_harness(db, opencode).unwrap();
    }

    fn seeded_config(data_dir: &Path) -> BootConfig {
        let db = crate::store::open(&data_dir.join("bridge.db")).unwrap();
        seed_fast_failing_opencode(&db, data_dir);
        BootConfig {
            data_dir: data_dir.to_path_buf(),
            browser_extension_path: data_dir.join("no-extension"),
            events: None,
        }
    }

    /// A panic under a workspace serialization lock used to poison it for the
    /// life of the process, so every later session start, chat send, or
    /// refresh on that workspace panicked with `PoisonError` instead of doing
    /// its work. The lock guards `()`, so there is nothing to protect.
    #[test]
    fn a_poisoned_workspace_lock_still_serializes_later_operations() {
        let fixture = tempfile::tempdir().unwrap();
        let core = BridgeCore::for_tests(fixture.path());
        let operation = core.workspace_operation("workspace-1");

        let poisoner = Arc::clone(&operation);
        std::thread::spawn(move || {
            let _guard = poisoner.lock().unwrap();
            panic!("a diagnostic write failed under the lock");
        })
        .join()
        .unwrap_err();
        assert!(operation.is_poisoned());

        drop(lock_operation(&operation));
        let reacquired = core.workspace_operation("workspace-1");
        let _still_usable = lock_operation(&reacquired);
    }

    #[test]
    fn reads_that_do_not_need_the_writer_never_wait_on_its_lock() {
        let fixture = tempfile::tempdir().unwrap();
        let mut core = BridgeCore::boot(seeded_config(fixture.path())).unwrap();
        // The pool is what this test is about, whatever `BRIDGE_READ_POOL`
        // the test process inherited.
        let reads = crate::read_pool::ReadPool::for_primary_enabled(&core.db.lock().unwrap(), true);
        core.reads = reads;
        let core = Arc::new(core);
        assert!(core.reads.path().is_some());
        let chat = core
            .create_chat_id(&crate::model::Harness::Claude, None, Some("pooled read"))
            .unwrap();

        // A writer holding the primary lock for as long as it likes must not
        // hold up a state read, a forest page or poll, a replay, or usage.
        let writer = core.db.lock().unwrap();
        let reader = Arc::clone(&core);
        let id = chat.clone();
        let reads = std::thread::spawn(move || {
            let state = reader.state_snapshot().unwrap();
            assert!(state.sessions.iter().any(|session| session.id == id), "the read sees the committed chat");
            reader.full_state_snapshot().unwrap();
            reader.session_forest_digest(&id).unwrap();
            reader
                .session_forest_page_with_repository_state(&id, crate::repo_stamp::unavailable(), 10)
                .unwrap();
            reader.replay_session_events(&id, 0, None, None).unwrap();
            reader.replay_session_events(&id, 0, None, Some(true)).unwrap();
            crate::usage_overview::snapshot(&reader).unwrap();
            crate::usage_overview::provider_snapshots(&reader).unwrap();
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(120);
        while !reads.is_finished() {
            assert!(std::time::Instant::now() < deadline, "a read waited on the writer's lock");
            std::thread::sleep(Duration::from_millis(10));
        }
        drop(writer);
        reads.join().unwrap();
    }

    #[test]
    fn boot_prepares_stores_and_derived_paths_under_the_data_dir() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let core = BridgeCore::boot(seeded_config(data_dir)).unwrap();

        assert!(data_dir.join("bridge.db").is_file());
        assert!(data_dir.join("bridge-telemetry.db").is_file());
        assert_eq!(core.database_path, data_dir.join("bridge.db"));
        assert_eq!(
            core.telemetry_database_path,
            data_dir.join("bridge-telemetry.db")
        );
        assert_eq!(core.worktrees, data_dir.join("worktrees"));
        assert_eq!(core.snapshot_dir, data_dir.join("history-snapshots"));
        assert_eq!(core.skill_store, data_dir.join("skills"));
        assert!(core.runtimes.lock().unwrap().is_empty());
        assert!(core.adapters.lock().unwrap().is_empty());
        assert!(core
            .delegations
            .lock()
            .unwrap()
            .last_turn_by_session
            .is_empty());
        // Both stores must be usable connections, not just files on disk.
        let sessions: i64 = core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(sessions, 0);
    }

    /// A core that crashed leaves its browser clone running and its RAM disk
    /// mounted. Boot must reap both before it returns, so nothing serves while
    /// a stale clone still holds session data.
    #[cfg(target_os = "macos")]
    #[test]
    fn boot_sweeps_orphaned_browser_clones_before_returning() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let mut id = uuid::Uuid::new_v4().simple().to_string();
        id.truncate(12);
        let mount = std::env::temp_dir().join("bridge-clones").join(&id);
        std::fs::create_dir_all(&mount).unwrap();
        std::fs::write(mount.join("session-data"), b"x").unwrap();

        // A stand-in for the orphaned browser: same shape of command line, in
        // its own process group like a real clone.
        let mut orphan = std::process::Command::new("perl");
        orphan
            .args(["-e", "sleep 300", "--"])
            .arg(format!("--user-data-dir={}", mount.display()))
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        adapters::configure_process_group(&mut orphan);
        let mut orphan = orphan.spawn().unwrap();
        let ledger = data_dir.join("browser-clones.json");
        std::fs::write(
            &ledger,
            serde_json::to_vec(&serde_json::json!([{ "pid": orphan.id(), "mount": mount }]))
                .unwrap(),
        )
        .unwrap();

        let _core = BridgeCore::boot(seeded_config(data_dir)).unwrap();

        let killed = orphan.try_wait().unwrap().is_some();
        let _ = orphan.kill();
        let _ = orphan.wait();
        assert!(killed, "boot left the orphaned browser running");
        assert!(!mount.exists(), "boot left the orphaned mount behind");
        assert!(!ledger.exists(), "boot left the ledger record behind");
    }

    #[test]
    fn boot_leaves_the_history_snapshot_export_to_the_maintenance_thread() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let _core = BridgeCore::boot(seeded_config(data_dir)).unwrap();
        // Readiness must never wait on an O(history) `VACUUM INTO`: the first
        // export belongs to `live_turn::start_history_snapshot_maintenance`.
        assert!(!data_dir.join("history-snapshots").exists());
    }

    #[test]
    fn boot_serves_the_bundled_catalog_and_leaves_the_built_ins_resolving() {
        let fixture = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::boot(seeded_config(fixture.path())).unwrap());
        let catalog = crate::api::verified_catalog(&core);

        assert!(catalog.provenance.bundled);
        assert_eq!(catalog.generation, 1);
        assert!(
            catalog.entries.is_empty(),
            "#171 says this epic ships the framework, not an agent"
        );
        assert!(
            catalog.cache_rejected.is_none(),
            "there is no cache to refuse"
        );
        assert!(catalog.registration.registered.is_empty());

        // And the three agents Bridge already had still resolve. A catalog that
        // contributes nothing must also take nothing away.
        for agent in ["claude", "codex", "opencode"] {
            let agent = bridge_protocol::messages::AgentId::parse(agent).unwrap();
            assert!(
                core.backend_resolver.preferred(&agent).is_ok(),
                "{agent:?} must still resolve"
            );
        }
    }

    #[test]
    fn boot_refuses_a_cache_this_build_cannot_authenticate_and_serves_the_bootstrap() {
        // What a shipped build does today: the trust root is empty, so no
        // cached snapshot can be authenticated and the bootstrap is what
        // serves. Fail-closed, exercised through the real boot path rather
        // than asserted about it.
        let fixture = tempfile::tempdir().unwrap();
        let cache = fixture.path().join("verified-catalog");
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(
            cache.join(verified_catalog::SNAPSHOT_FILE),
            br#"{"schemaVersion":1,"generation":9,"publishedAt":"2026-08-15T00:00:00Z","minimumBridgeVersion":"0.1.0","entries":[]}"#,
        )
        .unwrap();
        std::fs::write(
            cache.join(verified_catalog::SIGNATURE_FILE),
            br#"{"keyId":"whoever","signature":"AAAA","installedAt":"2026-08-15T00:00:00Z"}"#,
        )
        .unwrap();

        let core = Arc::new(BridgeCore::boot(seeded_config(fixture.path())).unwrap());
        let catalog = crate::api::verified_catalog(&core);
        assert!(
            catalog.provenance.bundled,
            "an unauthenticated cache must lose to the compiled-in bootstrap"
        );
        assert_eq!(
            catalog.cache_rejected,
            Some("unknown_key"),
            "and the reason must reach a caller rather than vanish at boot"
        );
    }

    #[test]
    fn boot_fails_when_the_data_dir_is_unusable() {
        let fixture = tempfile::tempdir().unwrap();
        let not_a_dir = fixture.path().join("occupied");
        std::fs::write(&not_a_dir, b"file, not a directory").unwrap();
        let result = BridgeCore::boot(BootConfig {
            data_dir: not_a_dir,
            browser_extension_path: fixture.path().join("no-extension"),
            events: None,
        });
        assert!(result.is_err());
    }

    /// The boot wiring for the launch ledger: a record whose supervisor is
    /// dead is reaped during `BridgeCore::boot`, exactly as an interrupted
    /// discovery or SIGKILLed daemon leaves it.
    #[cfg(unix)]
    #[test]
    fn boot_reaps_ledgered_children_of_dead_supervisors() {
        // Boot re-registers the process-wide managed root; hold the shared
        // lock so tests that count walks under that root are not perturbed.
        let _managed_root_guard = crate::managed_runtime::MANAGED_ROOT_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        {
            let db = crate::store::open(&data_dir.join("bridge.db")).unwrap();
            seed_fast_failing_opencode(&db, data_dir);
        }
        let ledger_root = data_dir.join("process-ledger");
        let mut command = std::process::Command::new("sleep");
        command.arg("30");
        crate::adapters::configure_process_group(&mut command);
        let mut child = command.spawn().unwrap();
        let guard = crate::process_ledger::record_launch_in_dir(
            &ledger_root,
            "opencode.control",
            "boot test",
            child.id(),
        );
        std::mem::forget(guard);
        let record_path = std::fs::read_dir(&ledger_root)
            .unwrap()
            .flatten()
            .next()
            .unwrap()
            .path();
        let mut record: crate::process_ledger::LaunchRecord =
            serde_json::from_slice(&std::fs::read(&record_path).unwrap()).unwrap();
        record.supervisor_pid = u32::MAX - 1;
        record.supervisor_identity = "a supervisor that no longer exists".into();
        std::fs::write(&record_path, serde_json::to_vec(&record).unwrap()).unwrap();

        let core = BridgeCore::boot(BootConfig {
            data_dir: data_dir.to_path_buf(),
            browser_extension_path: data_dir.join("no-extension"),
            events: None,
        })
        .unwrap();

        let status = child.wait().unwrap();
        assert!(!status.success(), "boot must terminate the abandoned child");
        assert!(!record_path.exists(), "the handled record is cleared");
        let db = core.db.lock().unwrap();
        let killed: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM events WHERE kind='process.orphan_killed'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(killed, 1, "recovery evidence is durable");
    }

    #[cfg(unix)]
    #[test]
    fn boot_recovers_orphaned_adapter_processes_then_reconciles_workspaces() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let mut orphan = {
            let db = crate::store::open(&data_dir.join("bridge.db")).unwrap();
            seed_fast_failing_opencode(&db, data_dir);
            db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo','/tmp/boot-test','now')", []).unwrap();
            db.execute("INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','Oslo','Task','bridge/task','/tmp/boot-test-w','working','now')", []).unwrap();
            db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,active_turn_id) VALUES('s','w','codex','Session','working','reported','turn')", []).unwrap();
            let mut command = std::process::Command::new("sleep");
            command.arg("30");
            crate::adapters::configure_process_group(&mut command);
            let child = command.spawn().unwrap();
            crate::session_supervisor::SessionSupervisor::track_adapter_process(
                &db,
                "s",
                child.id(),
            )
            .unwrap();
            child
        };

        let core = BridgeCore::boot(BootConfig {
            data_dir: data_dir.to_path_buf(),
            browser_extension_path: data_dir.join("no-extension"),
            events: None,
        })
        .unwrap();
        let _ = orphan.wait();

        let db = core.db.lock().unwrap();
        let (pid, status): (Option<i64>, String) = db
            .query_row(
                "SELECT adapter_pid,status FROM sessions WHERE id='s'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(pid, None, "boot must clear tracked orphan PIDs");
        // store::open already marks live sessions stopped before recovery runs,
        // so the orphaned session lands on 'stopped' rather than 'failed'.
        assert_eq!(status, "stopped");
        assert!(db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM events WHERE entity_id='s' AND kind='adapter.orphan_killed')",
                [],
                |row| row.get::<_, bool>(0),
            )
            .unwrap());
        // Reconciliation runs last: the workspace seeded as 'working' must end
        // 'ready' because its only session is stopped, not live.
        let workspace: String = db
            .query_row("SELECT status FROM workspaces WHERE id='w'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(workspace, "ready");
    }

    #[test]
    fn boot_publishes_adapters_changed_once_discovery_completes() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let mut config = seeded_config(data_dir);
        // Hosts subscribe before boot so the discovery event cannot be missed.
        let bus = crate::events::EventBus::new();
        let mut receiver = bus.subscribe();
        config.events = Some(bus);
        let _core = BridgeCore::boot(config).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        loop {
            match receiver.try_recv() {
                Ok(event) => {
                    assert!(matches!(event, CoreEvent::AdaptersChanged), "{:?}", event.kind());
                    break;
                }
                Err(_) if std::time::Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(error) => panic!(
                    "discovery completion must publish adapters-changed even when discovery fails: {error}"
                ),
            }
        }
    }

    #[test]
    fn boot_reopens_an_existing_database_without_disturbing_rows() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        {
            let db = crate::store::open(&data_dir.join("bridge.db")).unwrap();
            seed_fast_failing_opencode(&db, data_dir);
            db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo','/tmp/boot-reopen','now')", []).unwrap();
        }
        let core = BridgeCore::boot(BootConfig {
            data_dir: data_dir.to_path_buf(),
            browser_extension_path: data_dir.join("no-extension"),
            events: None,
        })
        .unwrap();
        let name: String = core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT name FROM projects WHERE id='p'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(name, "Demo");
    }

    #[test]
    fn boot_fails_auto_runs_a_previous_process_left_running() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        {
            let db = crate::store::open(&data_dir.join("bridge.db")).unwrap();
            seed_fast_failing_opencode(&db, data_dir);
            for (id, auto_mode, state) in [
                ("auto-running", 1, Some("running")),
                ("auto-verifying", 1, Some("verifying")),
                ("auto-completed", 1, Some("completed")),
                ("auto-waiting", 1, Some("awaiting_plan_approval")),
                ("normal", 0, None),
            ] {
                db.execute(
                    "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,depth,auto_mode,auto_run_state,auto_non_interactive)
                     VALUES(?1,NULL,'codex','Chat','working','estimated','direct',0,?2,?3,?2)",
                    rusqlite::params![id, auto_mode, state],
                )
                .unwrap();
            }
        }
        let core = BridgeCore::boot(BootConfig {
            data_dir: data_dir.to_path_buf(),
            browser_extension_path: data_dir.join("no-extension"),
            events: None,
        })
        .unwrap();
        let db = core.db.lock().unwrap();
        let state = |id: &str| -> Option<String> {
            db.query_row("SELECT auto_run_state FROM sessions WHERE id=?1", [id], |row| row.get(0))
                .unwrap()
        };
        assert_eq!(state("auto-running").as_deref(), Some("failed"));
        assert_eq!(state("auto-verifying").as_deref(), Some("failed"));
        assert_eq!(state("auto-completed").as_deref(), Some("completed"));
        assert_eq!(state("auto-waiting").as_deref(), Some("awaiting_plan_approval"));
        assert_eq!(state("normal"), None);
        let outcomes: Vec<(String, String)> = db
            .prepare(
                "SELECT session_id, json_extract(payload,'$.data.error') FROM session_entries
                 WHERE kind='auto.run_completed' ORDER BY session_id",
            )
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            outcomes,
            [
                ("auto-running".to_owned(), crate::auto_run::INTERRUPTED_AT_CLOSE.to_owned()),
                ("auto-verifying".to_owned(), crate::auto_run::INTERRUPTED_AT_CLOSE.to_owned()),
            ]
        );
    }

    #[test]
    fn db_lock_window_tracks_holds_ranks_top_sites_and_computes_p99() {
        let mut window = LockWindow::default();
        let start = Instant::now();
        let labels = [
            "site-00", "site-01", "site-02", "site-03", "site-04", "site-05", "site-06",
            "site-07", "site-08", "site-09", "site-10", "site-11", "site-12", "site-13",
            "site-14", "site-15", "site-16",
        ];

        // 100 samples for `hot`: 98 at 1ms, 1 at 40ms, 1 at 80ms -> p99 is 40ms (rank 99 -> idx 98).
        for index in 0..98 {
            let at = start + Duration::from_millis(index);
            assert!(window
                .record(
                    LockLabel::Static("hot"),
                    Duration::from_millis(1),
                    at,
                    DB_LOCK_WINDOW,
                    DB_LOCK_SLOW_HOLD,
                    true,
                )
                .is_none());
        }
        assert!(window
            .record(
                LockLabel::Static("hot"),
                Duration::from_millis(40),
                start + Duration::from_secs(10),
                DB_LOCK_WINDOW,
                DB_LOCK_SLOW_HOLD,
                true,
            )
            .is_none());
        assert!(window
            .record(
                LockLabel::Static("hot"),
                Duration::from_millis(80),
                start + Duration::from_secs(20),
                DB_LOCK_WINDOW,
                DB_LOCK_SLOW_HOLD,
                true,
            )
            .is_none());

        // Populate more sites than DB_LOCK_TOP_SITES with ascending durations.
        for (index, label) in labels.iter().enumerate() {
            assert!(window
                .record(
                    LockLabel::Static(label),
                    Duration::from_millis((index as u64) + 2),
                    start + Duration::from_secs(30),
                    DB_LOCK_WINDOW,
                    DB_LOCK_SLOW_HOLD,
                    true,
                )
                .is_none());
        }

        // Cross the 60s boundary to trigger one flush.
        let (elapsed, finished) = window
            .record(
                LockLabel::Static("heavy"),
                Duration::from_millis(300),
                start + Duration::from_secs(60),
                DB_LOCK_WINDOW,
                DB_LOCK_SLOW_HOLD,
                true,
            )
            .expect("window must flush once 60 seconds have elapsed");
        let row = format_window_row(elapsed, finished);

        assert_eq!(row["windowMs"], 60_000);
        assert_eq!(row["calls"], 100 + labels.len() as u64 + 1);
        assert_eq!(row["slowHolds"], 2);
        let sites = row["sites"].as_array().expect("sites must be an array");
        assert_eq!(sites.len(), DB_LOCK_TOP_SITES);
        assert_eq!(sites[0]["label"], "heavy");
        assert_eq!(sites[0]["calls"], 1);
        assert_eq!(sites[0]["totalMs"], 300.0);
        assert_eq!(sites[0]["p99Ms"], 300.0);
        assert_eq!(sites[1]["label"], "hot");
        assert_eq!(sites[1]["calls"], 100);
        assert_eq!(sites[1]["totalMs"], 218.0);
        assert_eq!(sites[1]["p99Ms"], 40.0);
        assert_eq!(sites[1]["maxMs"], 80.0);

        // Next acquisition starts a fresh window instead of double-reporting.
        assert!(window
            .record(
                LockLabel::Static("fresh"),
                Duration::from_millis(1),
                start + Duration::from_secs(61),
                DB_LOCK_WINDOW,
                DB_LOCK_SLOW_HOLD,
                true,
            )
            .is_none());
        assert_eq!(window.calls, 1);
    }

    fn published_kinds(receiver: &mut crate::events::EventReceiver) -> Vec<(String, i64)> {
        let mut seen = Vec::new();
        while let Ok(event) = receiver.try_recv() {
            if let CoreEvent::Agent(event) = event {
                seen.push((event.kind, event.sequence));
            }
        }
        seen
    }

    fn core_with_chat(scratch: &std::path::Path) -> BridgeCore {
        let core = BridgeCore::for_tests(scratch);
        core.db.lock().unwrap().execute(
            "INSERT INTO sessions(id,harness,label,status,metric_source) VALUES('s','claude','Chat','ready','reported')",
            [],
        ).unwrap();
        core
    }

    #[test]
    fn an_appended_entry_is_published_once_when_the_guard_is_released() {
        use crate::session_forest::{EntryKind, SessionForest};
        let scratch = tempfile::tempdir().unwrap();
        let core = core_with_chat(scratch.path());
        let mut receiver = core.events.subscribe();
        {
            let db = core.db.lock().unwrap();
            let forest = SessionForest::new(&db);
            forest.append("s", EntryKind::CompactionRequested, serde_json::json!({"reason":"manual"})).unwrap();
            forest.append("s", EntryKind::BranchSummary, serde_json::json!({"summary":"Kept"})).unwrap();
            assert!(published_kinds(&mut receiver).is_empty(), "nothing leaves before the lock does");
        }
        assert_eq!(
            published_kinds(&mut receiver),
            [("compaction.requested".to_owned(), 1), ("branch.summary".to_owned(), 2)],
        );
        drop(core.db.lock().unwrap());
        assert!(published_kinds(&mut receiver).is_empty());
    }

    #[test]
    fn a_rolled_back_entry_is_never_published() {
        use crate::session_forest::{append_in_transaction, EntryKind};
        let scratch = tempfile::tempdir().unwrap();
        let core = core_with_chat(scratch.path());
        let mut receiver = core.events.subscribe();
        {
            let db = core.db.lock().unwrap();
            let transaction = db.unchecked_transaction().unwrap();
            append_in_transaction(&transaction, "s", EntryKind::BranchSummary, serde_json::json!({"summary":"Gone"})).unwrap();
            transaction.rollback().unwrap();
        }
        assert!(published_kinds(&mut receiver).is_empty());
    }

    #[test]
    fn a_bulk_write_is_one_refetch_hint() {
        use crate::session_forest::{EntryKind, SessionForest};
        let scratch = tempfile::tempdir().unwrap();
        let core = core_with_chat(scratch.path());
        let mut receiver = core.events.subscribe();
        {
            let db = core.db.lock().unwrap();
            for _ in 0..=MAX_PUBLISHED_PER_GUARD {
                SessionForest::new(&db).append("s", EntryKind::BranchSummary, serde_json::json!({"summary":"Row"})).unwrap();
            }
        }
        assert!(matches!(receiver.try_recv(), Ok(CoreEvent::StateChangedScoped(_))));
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn db_lock_guard_writes_latency_db_lock_row_and_skips_active_transactions() {
        let conn = crate::store::open(Path::new(":memory:")).unwrap();
        let db = DbLock::with_thresholds(conn, Duration::ZERO, Duration::from_millis(50));

        // Open a raw transaction and drop the guard without committing: the
        // guard must not write a `latency.db_lock` row mid-transaction.
        {
            let guard = db.lock().unwrap();
            guard.execute_batch("BEGIN").unwrap();
        }
        let mid_tx_rows: i64 = {
            let guard = db.lock().unwrap();
            let count = guard
                .query_row(
                    "SELECT COUNT(*) FROM events WHERE source='latency' AND kind='latency.db_lock'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            guard.execute_batch("COMMIT").unwrap();
            count
        };
        assert_eq!(mid_tx_rows, 0);

        // The guard that committed dropped in autocommit mode and flushed one row.
        let (entity_id, body): (String, String) = {
            let guard = db.lock_labeled("readback").unwrap();
            guard
                .query_row(
                    "SELECT entity_id, body FROM events WHERE source='latency' AND kind='latency.db_lock' ORDER BY id ASC LIMIT 1",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap()
        };
        assert_eq!(entity_id, "-");
        let parsed: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["calls"], 2);
        let sites = parsed["sites"].as_array().unwrap();
        assert!(
            sites
                .iter()
                .any(|site| site["label"].as_str().is_some_and(|label| label.contains("runtime.rs:"))),
            "expected #[track_caller] label naming runtime.rs, got {parsed}"
        );
        assert_eq!(
            format_slow_hold(LockLabel::Static("test.site"), Duration::from_millis(55)),
            "bridge: slow db lock label=test.site hold_ms=55.00"
        );
    }

    #[test]
    #[should_panic(expected = "attempted to spawn a process (git) while holding the database lock")]
    fn spawning_git_under_db_lock_panics() {
        let fixture = tempfile::tempdir().unwrap();
        let core = BridgeCore::for_tests(fixture.path());
        let _guard = core.db.lock().unwrap();
        let _ = crate::git::git_command(fixture.path());
    }

    #[test]
    #[should_panic(expected = "attempted to spawn a process (adapter) while holding the database lock")]
    fn spawning_adapter_under_db_lock_panics() {
        let fixture = tempfile::tempdir().unwrap();
        let core = BridgeCore::for_tests(fixture.path());
        let _guard = core.db.lock().unwrap();
        let _ = crate::adapters::supervised_command(
            Path::new("/bin/true"),
            std::iter::empty::<&str>(),
        );
    }

    #[cfg(unix)]
    #[test]
    #[should_panic(expected = "attempted to spawn a process (gh) while holding the database lock")]
    fn spawning_gh_under_db_lock_panics() {
        let fixture = tempfile::tempdir().unwrap();
        let fake_gh = fixture.path().join("gh");
        crate::test_exec::write_executable(&fake_gh, "#!/bin/sh\nexit 0\n").unwrap();

        let core = BridgeCore::for_tests(fixture.path());
        let _guard = core.db.lock().unwrap();
        let _ = crate::github_surface::GithubSurface::discover_on_path(fixture.path());
    }

    #[test]
    fn db_lock_depth_clears_after_drop_and_after_panic_unwind() {
        let fixture = tempfile::tempdir().unwrap();
        let core = BridgeCore::for_tests(fixture.path());

        {
            let _guard = core.db.lock().unwrap();
        }
        let _ = crate::git::git_command(fixture.path());

        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = core.db.lock().unwrap();
            panic!("intentional panic while holding db lock");
        }));
        assert!(panicked.is_err());
        assert!(core.db.is_poisoned());
        // Depth must be back to zero after unwinding so later process spawns work.
        let _ = crate::git::git_command(fixture.path());
    }
}

pub fn start_health_server(
    database: PathBuf,
    adapters: Vec<AdapterDescriptor>,
    credential_broker: Arc<credential_broker::CredentialBroker>,
) {
    // Bound before the thread starts, so the broker knows its port before
    // the first session is told where to call.
    let Some(server) = credential_broker::bind(&credential_broker) else {
        return;
    };
    thread::spawn(move || {
        for request in server.incoming_requests() {
            if request.url() == "/health" {
                let body = serde_json::json!({
                    "ok": true,
                    "version": env!("CARGO_PKG_VERSION"),
                    "database": database,
                    "adapters": adapters,
                    "deployment": crate::credential_policy::active(),
                    "harnesses": {
                        "claude": binary::resolve("claude").is_some(),
                        "codex": crate::codex_adapter::resolve_runtime().is_some(),
                        "opencode": binary::resolve("opencode").is_some(),
                        "shell": true
                    }
                })
                .to_string();
                let mut response = tiny_http::Response::from_string(body).with_status_code(200);
                if let Ok(header) =
                    tiny_http::Header::from_bytes("Content-Type", "application/json")
                {
                    response.add_header(header);
                }
                let _ = request.respond(response);
                continue;
            }
            credential_broker::handle(request, &credential_broker);
        }
    });
}
