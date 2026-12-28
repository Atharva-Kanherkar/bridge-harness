//! `bridged` — the single local owner of Bridge's sessions, SQLite stores,
//! PTYs, worktrees, and provider processes, serving the `bridge-protocol`
//! contract to every client.
//!
//! Shape:
//! - **Ownership**: an exclusive [`bridge_core::ownership::DataDirLease`] on
//!   the data directory, acquired before anything else. A second owner —
//!   daemon or embedded desktop app — fails fast with the holder's identity.
//! - **Transport**: newline-delimited JSON-RPC 2.0 over a Unix-domain socket.
//!   The first request on a connection must be `protocol/handshake`, carrying
//!   the per-install token from `<data_dir>/daemon.token`, and it must arrive
//!   within the handshake deadline — an unauthenticated peer cannot park on a
//!   connection slot.
//! - **Remote (opt-in)**: with `--listen`, the same contract over WebSocket
//!   text messages ([`remote`]) — same handshake token, limits and event
//!   stream, plus an exact-match browser `Origin` allowlist. Off by default:
//!   without it nothing but the Unix socket and health listener is bound.
//! - **Events**: one [`EventHub`] per daemon subscribes to the core bus and
//!   fans out to per-connection bounded queues. A connection that falls
//!   behind gets a `stream-lagged` marker plus the idempotent refetch hints
//!   the moment it drains; durable history recovers via
//!   `sessions/replay_session_events`.
//! - **Limits**: request frames are capped at [`MAX_FRAME_BYTES`]; concurrent
//!   connections at [`MAX_CONNECTIONS`] (excess connections are refused with
//!   the stable `overloaded` code). Requests on a connection are handled
//!   sequentially — overload backpressure is the socket itself.
//! - **Health**: `/healthz` (liveness) and `/readyz` (readiness) on a private
//!   loopback HTTP listener. Startup failures — socket bind, health bind,
//!   lease, token, boot — are process-fatal and printed, never silently
//!   swallowed.

mod dispatch;
mod events;
mod phone;
mod remote;
mod server;
mod shutdown;

use bridge_core::events::EventBus;
use bridge_core::ownership::{DataDirLease, OwnerKind};
use bridge_core::{BootConfig, BridgeCore};
use std::io::Write;
use std::net::SocketAddr;
use std::os::unix::fs::{FileTypeExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

pub use events::EventHub;
pub use remote::{RemoteConfig, RemoteListener};
pub use server::{serve, serve_with_remote};
pub use shutdown::Shutdown;

/// Hard cap on a single request frame (one line). A frame beyond this is
/// answered with `invalid_request` and the connection is closed. Sized for a
/// turn carrying several pasted images inline as base64.
pub const MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;

/// Concurrent connection cap. Connections beyond it receive one `overloaded`
/// error frame and are closed without a handshake.
pub const MAX_CONNECTIONS: usize = 32;

/// How long a fresh connection may take to complete its handshake before the
/// slot is reclaimed.
pub const DEFAULT_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

/// How long a frame write (response or notification) may make no progress
/// before the connection is closed and its slot is reclaimed. The clock
/// restarts whenever the peer accepts bytes, so it bounds a peer that stopped
/// reading, not the time a large frame takes on a slow link.
pub const DEFAULT_WRITE_TIMEOUT: Duration = Duration::from_secs(10);

/// How long a graceful shutdown waits for in-flight connections to finish
/// before proceeding to adapter teardown anyway.
pub const DEFAULT_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

/// Emitted by the `bridged` executable only after its accept loop stops and
/// graceful shutdown finishes. Packaged-app acceptance uses this daemon-side
/// acknowledgement together with the desktop wrapper's exit status.
pub const CLEAN_SHUTDOWN_MARKER: &str = "bridged: graceful shutdown complete";

pub const SOCKET_FILE_NAME: &str = "bridged.sock";
pub const TOKEN_FILE_NAME: &str = "daemon.token";

/// Validate the platform's Unix-domain pathname limit without touching the
/// filesystem. The desktop, CLI and daemon share this check so an unusable
/// path fails before token reads, process spawning or runtime/store boot.
pub fn validate_socket_path(path: &Path) -> std::io::Result<()> {
    std::os::unix::net::SocketAddr::from_pathname(path)
        .map(|_| ())
        .map_err(|error| {
            std::io::Error::new(
                error.kind(),
                format!(
                    "The Bridge daemon socket path {} ({} bytes) is invalid on this platform: {error}. \
                     Set BRIDGE_DATA_DIR to a shorter absolute directory, or use a shorter --socket path when running bridged.",
                    path.display(),
                    path.as_os_str().len(),
                ),
            )
        })
}

pub fn socket_path_for_data_dir(data_dir: &Path) -> std::io::Result<PathBuf> {
    let path = data_dir.join(SOCKET_FILE_NAME);
    validate_socket_path(&path)?;
    Ok(path)
}

/// Everything `main` resolves from flags before the daemon starts.
pub struct DaemonConfig {
    pub data_dir: PathBuf,
    /// Socket path; defaults to `<data_dir>/bridged.sock`.
    pub socket_path: Option<PathBuf>,
    /// Loopback address for `/healthz` + `/readyz`; `None` disables them.
    pub health_addr: Option<SocketAddr>,
    /// Browser extension directory handed to the browser supervisor.
    pub browser_extension_path: PathBuf,
    /// See [`DEFAULT_HANDSHAKE_TIMEOUT`]; tests shorten it.
    pub handshake_timeout: Duration,
}

/// Cross-thread daemon state: the readiness flag `/readyz` reports, the
/// shutdown request every accept/read loop ends on, and the live connection count.
pub struct DaemonState {
    pub ready: AtomicBool,
    pub shutting_down: Shutdown,
    pub connections: AtomicUsize,
    connections_drained_lock: Mutex<()>,
    connections_drained: Condvar,
    pub auth_token: String,
    pub handshake_timeout: Duration,
    /// How long a response or notification write may stall, in
    /// milliseconds. Stored atomically so tests can tighten it without
    /// changing [`DaemonConfig`].
    write_timeout_ms: AtomicU64,
    /// This process's executable identity, computed once at startup — while
    /// the file at `current_exe()` is still the binary that is running — and
    /// reported in every handshake so a launcher can refuse mismatched code
    /// without interrupting this daemon's active work. `None` when the read
    /// failed; a launcher with a known binary identity also refuses that case.
    pub build_id: Option<String>,
}

impl DaemonState {
    /// How long a response or notification write may go without progress.
    pub fn write_timeout(&self) -> Duration {
        Duration::from_millis(self.write_timeout_ms.load(Ordering::Relaxed).max(1))
    }

    /// Override the write stall timeout (clamped to at least 1 ms so
    /// socket write timeouts are never zero).
    pub fn set_write_timeout(&self, timeout: Duration) {
        let millis = timeout.as_millis().clamp(1, u64::MAX as u128) as u64;
        self.write_timeout_ms.store(millis, Ordering::SeqCst);
    }

    pub(crate) fn release_connection(&self) {
        if self.connections.fetch_sub(1, Ordering::SeqCst) == 1 {
            let _guard = self
                .connections_drained_lock
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            self.connections_drained.notify_all();
        }
    }

    pub(crate) fn wait_for_connections_drained(&self, timeout: Duration) -> bool {
        let guard = self
            .connections_drained_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (_guard, result) = self
            .connections_drained
            .wait_timeout_while(guard, timeout, |_| self.connections.load(Ordering::SeqCst) > 0)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        !result.timed_out()
    }

    #[cfg(test)]
    pub(crate) fn for_tests(write_timeout: Duration) -> Arc<DaemonState> {
        let millis = write_timeout.as_millis().clamp(1, u64::MAX as u128) as u64;
        Arc::new(DaemonState {
            ready: AtomicBool::new(true),
            shutting_down: Shutdown::new().expect("a socket pair opens"),
            connections: AtomicUsize::new(0),
            connections_drained_lock: Mutex::new(()),
            connections_drained: Condvar::new(),
            auth_token: "0".repeat(64),
            handshake_timeout: DEFAULT_HANDSHAKE_TIMEOUT,
            write_timeout_ms: AtomicU64::new(millis),
            build_id: None,
        })
    }
}

/// The running daemon, as far as `main` is concerned.
pub struct Daemon {
    pub core: Arc<BridgeCore>,
    pub state: Arc<DaemonState>,
    pub socket_path: PathBuf,
    pub events: EventHub,
    // Held for the process lifetime; releasing it is what lets the next
    // owner in.
    _lease: DataDirLease,
}

/// Errors during startup. All of them are fatal and printed by `main` —
/// a daemon that cannot bind must say so, not idle as a no-op.
#[derive(Debug)]
pub enum StartupError {
    Ownership(bridge_core::ownership::OwnershipError),
    Boot(bridge_core::BridgeError),
    /// `bridge.db` is not a database or is malformed, or an earlier recovery
    /// stopped before it finished (its marker is still there). The daemon never
    /// recovers on its own: it exits with
    /// [`bridge_core::database_recovery::DAMAGED_DATABASE_EXIT_CODE`] and
    /// names the one-shot recovery flag.
    DatabaseDamaged { data_dir: PathBuf, error: bridge_core::BridgeError },
    /// A recovery asked for with `--recover-database` failed. A failure at
    /// any step after its marker is written rolls back: nothing is deleted,
    /// the partial restored copy and whatever the attempt left under the
    /// store's names are kept as `<name>.failed-recovery-<timestamp>`, and every moved file goes
    /// back under its original name, so the next start reports the damage
    /// again. If something cannot be put back, the marker stays and the next
    /// start reports damage too. The message names anything not put back.
    Recovery(bridge_core::BridgeError),
    Token(std::io::Error),
    /// The token file exists but cannot be trusted (wrong type, permissions,
    /// or content). Refusing beats silently adopting an attacker-supplied or
    /// corrupted secret.
    TokenUntrusted { path: PathBuf, reason: String },
    /// The socket path exists and is not a Unix socket. Never deleted — the
    /// operator pointed `--socket` at the wrong place.
    SocketPathOccupied { path: PathBuf },
    /// The socket path is a Unix socket with a live listener — another
    /// daemon's socket, possibly for a different data directory.
    SocketInUse { path: PathBuf },
    SocketBind { path: PathBuf, error: std::io::Error },
    SocketPermissions { path: PathBuf, error: std::io::Error },
    HealthBind { addr: SocketAddr, error: std::io::Error },
    RemoteBind { addr: SocketAddr, error: std::io::Error },
}

impl std::fmt::Display for StartupError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StartupError::Ownership(error) => write!(formatter, "{error}"),
            StartupError::Boot(error) => write!(formatter, "runtime boot failed: {error}"),
            StartupError::DatabaseDamaged { data_dir, error } => write!(
                formatter,
                "the database in {} is damaged ({error}). {state} To recover, start \
                 bridged once with {flag} restore-snapshot (put back the newest history snapshot \
                 that verifies) or {flag} start-fresh (begin with an empty database). Either way \
                 the damaged files are kept beside it under a .damaged- name",
                data_dir.display(),
                state = if bridge_core::database_recovery::interrupted_recovery(data_dir) {
                    "An earlier recovery stopped before it finished; its files are as it left them, \
                     and the next recovery puts the damaged files back first."
                } else {
                    "Nothing was moved aside."
                },
                flag = bridge_core::database_recovery::RECOVERY_FLAG,
            ),
            StartupError::Recovery(error) => write!(formatter, "database recovery failed: {error}"),
            StartupError::Token(error) => {
                write!(formatter, "could not prepare the daemon token file: {error}")
            }
            StartupError::TokenUntrusted { path, reason } => write!(
                formatter,
                "refusing the existing token file at {}: {reason} — delete it to \
                 generate a fresh token",
                path.display()
            ),
            StartupError::SocketPathOccupied { path } => write!(
                formatter,
                "the socket path {} exists and is not a Unix socket; refusing to \
                 delete it — pass a different --socket",
                path.display()
            ),
            StartupError::SocketInUse { path } => write!(
                formatter,
                "another process is listening on {}; stop it or pass a different --socket",
                path.display()
            ),
            StartupError::SocketBind { path, error } => write!(
                formatter,
                "could not bind the daemon socket at {}: {error}",
                path.display()
            ),
            StartupError::SocketPermissions { path, error } => write!(
                formatter,
                "could not restrict the daemon socket at {} to owner-only access: {error}",
                path.display()
            ),
            StartupError::HealthBind { addr, error } => write!(
                formatter,
                "could not bind the health listener at {addr}: {error} \
                 (pass --health-addr none to disable it)"
            ),
            StartupError::RemoteBind { addr, error } => write!(
                formatter,
                "could not bind the remote listener at {addr}: {error} \
                 (drop --listen to serve the Unix socket only)"
            ),
        }
    }
}

impl std::error::Error for StartupError {}

impl StartupError {
    /// The process exit code `main` uses. A damaged database has its own, so
    /// the desktop app can tell it from every other startup failure.
    pub fn exit_code(&self) -> u8 {
        match self {
            StartupError::DatabaseDamaged { .. } => {
                bridge_core::database_recovery::DAMAGED_DATABASE_EXIT_CODE
            }
            _ => 1,
        }
    }
}

/// Run a recovery a person asked for with `--recover-database`, and say on
/// stderr (the daemon log) what it did and where each file went.
fn recover_database(
    data_dir: &std::path::Path,
    lease: &DataDirLease,
    choice: bridge_core::database_recovery::RecoveryChoice,
) -> Result<(), StartupError> {
    use bridge_core::database_recovery::{recover, RecoveryOutcome, KEPT_LINE_PREFIX, RECOVERY_FINISHED_LINE};
    let result = recover(data_dir, lease, choice);
    // The launcher waits longer while a recovery runs; this line tells it the
    // recovery is over, so the normal start deadline applies from here.
    eprintln!("{RECOVERY_FINISHED_LINE}");
    let outcome = result.map_err(StartupError::Recovery)?;
    let kept = match &outcome {
        RecoveryOutcome::NotDamaged { kept_from_stopped_attempt }
        | RecoveryOutcome::Recovered { kept_from_stopped_attempt, .. } => kept_from_stopped_attempt,
    };
    for path in kept {
        eprintln!("{KEPT_LINE_PREFIX}{}", path.display());
    }
    match outcome {
        RecoveryOutcome::NotDamaged { kept_from_stopped_attempt } => eprintln!(
            "bridged: {} {}: the database opens, so {}",
            bridge_core::database_recovery::RECOVERY_FLAG,
            choice.as_str(),
            if kept_from_stopped_attempt.is_empty() {
                "nothing was moved"
            } else {
                "nothing else was moved after the stopped recovery was undone"
            }
        ),
        RecoveryOutcome::Recovered { moved_aside, set_aside, restored, .. } => {
            for path in &moved_aside {
                eprintln!("bridged: moved the damaged file aside to {}", path.display());
            }
            for path in &set_aside {
                eprintln!("bridged: kept {} out of retention", path.display());
            }
            match restored {
                Some(snapshot) => eprintln!(
                    "bridged: restored the history snapshot from {} ({})",
                    snapshot.created_at,
                    snapshot.database_path.display()
                ),
                None => eprintln!("bridged: started with an empty database"),
            }
        }
    }
    Ok(())
}

impl Daemon {
    /// Acquire ownership, boot the runtime, prepare the token, and bind the
    /// socket and health listeners. On return the daemon is ready; call
    /// [`serve`] to run the accept loop.
    pub fn start(config: DaemonConfig) -> Result<(Daemon, std::os::unix::net::UnixListener), StartupError> {
        Daemon::start_with_recovery(config, None)
    }

    /// [`Daemon::start`], first recovering a damaged database with a
    /// person's `recovery` choice (`--recover-database`). Recovery runs under
    /// this process's ownership lease and before boot; on a database that
    /// opens it does nothing. The binary holds off SIGINT and SIGTERM while
    /// this runs, so a recovery finishes or rolls back before it stops.
    pub fn start_with_recovery(
        config: DaemonConfig,
        recovery: Option<bridge_core::database_recovery::RecoveryChoice>,
    ) -> Result<(Daemon, std::os::unix::net::UnixListener), StartupError> {
        let socket_path = config
            .socket_path
            .clone()
            .unwrap_or_else(|| config.data_dir.join(SOCKET_FILE_NAME));
        validate_socket_path(&socket_path).map_err(|error| StartupError::SocketBind {
            path: socket_path.clone(),
            error,
        })?;
        let lease = DataDirLease::acquire(&config.data_dir, OwnerKind::Daemon)
            .map_err(StartupError::Ownership)?;

        if let Some(choice) = recovery {
            recover_database(&config.data_dir, &lease, choice)?;
        }

        // Subscribe-before-boot is the host contract: boot-time events
        // (adapter discovery) must be observable by early connections.
        let bus = EventBus::new();
        let core = BridgeCore::boot(BootConfig {
            data_dir: config.data_dir.clone(),
            browser_extension_path: config.browser_extension_path.clone(),
            events: Some(bus),
        })
        .map_err(|error| match error {
            bridge_core::BridgeError::DatabaseDamaged(_) => StartupError::DatabaseDamaged {
                data_dir: config.data_dir.clone(),
                error,
            },
            error => StartupError::Boot(error),
        })?;
        // On the computer of a cloud chat: the memory and rules it took along.
        if let Some(pack) = std::env::var_os("BRIDGE_CARRIED_PACK") {
            let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            bridge_core::cloud_pack::load(&db, pack.as_ref()).map_err(StartupError::Boot)?;
        }
        let core = Arc::new(core);
        let events = EventHub::start(&core);

        let auth_token = ensure_token(&config.data_dir.join(TOKEN_FILE_NAME))?;

        prepare_socket_path(&socket_path)?;
        let listener = std::os::unix::net::UnixListener::bind(&socket_path).map_err(|error| {
            StartupError::SocketBind { path: socket_path.clone(), error }
        })?;
        std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600)).map_err(
            |error| StartupError::SocketPermissions { path: socket_path.clone(), error },
        )?;
        bridge_core::worker_sandbox::register_daemon_socket(&socket_path);

        let shutting_down = Shutdown::new()
            .map_err(|error| StartupError::SocketBind { path: socket_path.clone(), error })?;
        let state = Arc::new(DaemonState {
            ready: AtomicBool::new(false),
            shutting_down,
            connections: AtomicUsize::new(0),
            connections_drained_lock: Mutex::new(()),
            connections_drained: Condvar::new(),
            auth_token,
            handshake_timeout: config.handshake_timeout,
            write_timeout_ms: AtomicU64::new(DEFAULT_WRITE_TIMEOUT.as_millis() as u64),
            build_id: bridge_core::binary::self_identity().ok(),
        });

        if let Some(addr) = config.health_addr {
            start_health_listener(addr, state.clone())?;
        }

        // The daemon owns the sessions, so it serves the key proxy they call.
        // Started before any session can launch, so the first one is told a
        // port that answers. A taken port falls back to an ephemeral one;
        // with neither, sessions are told keys are unavailable.
        if bridge_core::credential_broker::start(core.credential_broker.clone()).is_none() {
            eprintln!("bridged: the API key proxy could not bind a loopback port");
        }

        // Maintenance loops are part of ownership, not of any client.
        bridge_core::live_turn::start_worker_maintenance(core.clone());
        bridge_core::live_turn::start_completion_check_maintenance(core.clone());
        bridge_core::work_observation::start_work_fact_maintenance(core.clone());
        bridge_core::live_turn::start_learning_maintenance(core.clone());
        bridge_core::work_briefing_live::start_briefing_maintenance(core.clone());
        bridge_core::github_poll::start_github_poll_maintenance(core.clone());
        bridge_core::agent_updates::start_agent_update_maintenance(core.clone());
        bridge_core::connector_runs_live::start_connector_poll_maintenance(core.clone());
        bridge_core::everywhere::start_everywhere_maintenance(core.clone());
        bridge_core::workflow_trigger::start_workflow_maintenance(core.clone());
        bridge_core::import_job::start_import_maintenance(core.clone());
        bridge_core::trails::live::start_trail_maintenance(core.clone());
        bridge_core::factory::start_outbox_maintenance(core.clone());
        bridge_core::memory_extraction_live::start_extraction_maintenance(core.clone());
        bridge_core::routing_evaluation_live::start_evaluation_maintenance(core.clone());
        bridge_core::memory_consolidation_live::start_consolidation_maintenance(core.clone());
        bridge_core::title_jobs_live::start_title_maintenance(core.clone());
        bridge_core::reviews::start_review_maintenance(core.clone());
        bridge_core::bench::runner::recover(&core);
        bridge_core::limit_recovery::start_limit_recovery_maintenance(core.clone());
        bridge_core::bridge_account::start_account_refresh(core.clone());
        bridge_core::cloud_sync::start_cloud_sync(core.clone());
        bridge_core::team_telemetry::start_team_telemetry(core.clone());
        bridge_core::companion::start_companion_relay(core.clone());
        bridge_core::slack_bot::start_slack_bot(core.clone());
        bridge_core::notes::live::start_note_maintenance(core.clone());
        bridge_core::live_turn::start_queued_input_maintenance(core.clone());
        bridge_core::cloud_chat::start_maintenance(core.clone());
        bridge_core::live_turn::start_worktree_maintenance(core.clone());
        bridge_core::live_turn::start_history_snapshot_maintenance(core.clone());

        state.ready.store(true, Ordering::SeqCst);
        Ok((
            Daemon { core, state, socket_path, events, _lease: lease },
            listener,
        ))
    }

    /// Graceful shutdown: refuse new work, drain in-flight connections (the
    /// request ends their waits and they close), then stop every live adapter so
    /// sessions land in a recoverable stopped state, and remove the socket.
    /// The lease releases when the daemon drops.
    pub fn shutdown(&self, drain_timeout: Duration) {
        self.state.ready.store(false, Ordering::SeqCst);
        self.state.shutting_down.request();
        // Agent telemetry still waiting goes now, within a bounded wait; the
        // rest goes at the next start.
        bridge_core::team_telemetry::flush_on_quit(&self.core, bridge_core::team_telemetry::QUIT_FLUSH_BUDGET);
        // The next owner of the directory may start in this same process;
        // this core's maintenance loops must not act on its rows after that.
        // Retiring also stops a warm chat process, which no chat owns yet.
        self.core.retire();
        bridge_core::provider_usage::shutdown();
        self.state.wait_for_connections_drained(drain_timeout);
        let stragglers = self.state.connections.load(Ordering::SeqCst);
        if stragglers > 0 {
            eprintln!(
                "bridged: proceeding with shutdown while {stragglers} connection(s) \
                 are still mid-request"
            );
        }
        let mut sessions: std::collections::HashSet<String> =
            self.core.adapters.lock().unwrap().keys().cloned().collect();
        // Detached model-switch summaries also own provider processes.
        sessions.extend(bridge_core::switch_summary::detached_session_ids(&self.core));
        // A reader can take its runtime out of the map just before it clears
        // the durable claim. Include those exits so daemon termination cannot
        // cut their cleanup short and leave completed chats looking orphaned.
        let tracked = (|| -> Result<Vec<String>, bridge_core::BridgeError> {
            let db = self.core.db.lock().unwrap();
            let mut statement = db.prepare("SELECT id FROM sessions WHERE adapter_pid IS NOT NULL")?;
            let rows = statement.query_map([], |row| row.get(0))?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })();
        match tracked {
            Ok(tracked) => sessions.extend(tracked),
            Err(error) => eprintln!("bridged: could not read provider claims during shutdown: {error}"),
        }
        for session_id in sessions {
            if let Err(error) = self.core.shutdown_session_adapter(&session_id) {
                eprintln!("bridged: could not settle session {session_id} during shutdown: {error}");
            }
        }
        // Bridge is quitting, so every incognito chat ends here, its processes
        // already stopped above. One this misses is erased at the next start.
        bridge_core::incognito::end_all(&self.core);
        let _ = std::fs::remove_file(&self.socket_path);
    }
}

/// Refuse to bind over anything that is not provably a stale socket of a dead
/// daemon: a live listener is someone else's socket, and any non-socket file
/// is a path the operator mistyped — deleting either would be destructive.
fn prepare_socket_path(path: &Path) -> Result<(), StartupError> {
    let metadata = match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(StartupError::SocketBind { path: path.to_path_buf(), error })
        }
        Ok(metadata) => metadata,
    };
    if !metadata.file_type().is_socket() {
        return Err(StartupError::SocketPathOccupied { path: path.to_path_buf() });
    }
    if std::os::unix::net::UnixStream::connect(path).is_ok() {
        return Err(StartupError::SocketInUse { path: path.to_path_buf() });
    }
    std::fs::remove_file(path)
        .map_err(|error| StartupError::SocketBind { path: path.to_path_buf(), error })
}

/// Load the per-install token, creating it (0600) on first start. An existing
/// file is trusted only when it is a regular, non-symlink, owner-only file
/// holding exactly the 64 hex characters this daemon generates.
fn ensure_token(path: &Path) -> Result<String, StartupError> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(StartupError::Token(error)),
        Ok(metadata) => {
            let untrusted = |reason: &str| StartupError::TokenUntrusted {
                path: path.to_path_buf(),
                reason: reason.to_owned(),
            };
            if !metadata.file_type().is_file() {
                return Err(untrusted("it is not a regular file"));
            }
            let mode = metadata.permissions().mode() & 0o777;
            if mode & 0o077 != 0 {
                return Err(untrusted(&format!(
                    "its permissions are {mode:03o}, not owner-only (0600)"
                )));
            }
            let existing = std::fs::read_to_string(path).map_err(StartupError::Token)?;
            let existing = existing.trim();
            if existing.len() != 64 || !existing.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Err(untrusted("its content is not a 64-character hex token"));
            }
            return Ok(existing.to_owned());
        }
    }
    let token = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let mut options = std::fs::OpenOptions::new();
    // create_new: never follow a symlink planted between the check and here.
    options.write(true).create_new(true);
    options.mode(0o600);
    let mut file = options.open(path).map_err(StartupError::Token)?;
    file.write_all(token.as_bytes()).map_err(StartupError::Token)?;
    file.flush().map_err(StartupError::Token)?;
    Ok(token)
}

/// Constant-time token comparison — an attacker on a shared machine must not
/// learn the token byte-by-byte from response timing.
pub(crate) fn token_matches(expected: &str, presented: &str) -> bool {
    let expected = expected.as_bytes();
    let presented = presented.as_bytes();
    if expected.len() != presented.len() {
        return false;
    }
    expected
        .iter()
        .zip(presented)
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

/// `/healthz` and `/readyz` — the daemon's only plain-HTTP surface. Port 4317
/// (health + credential proxy) is deliberately not extended.
fn start_health_listener(addr: SocketAddr, state: Arc<DaemonState>) -> Result<(), StartupError> {
    let server = tiny_http::Server::http(addr)
        .map_err(|error| StartupError::HealthBind {
            addr,
            error: std::io::Error::other(error.to_string()),
        })?;
    std::thread::Builder::new()
        .name("bridged-health".into())
        .spawn(move || {
            for request in server.incoming_requests() {
                let (status, body) = match request.url() {
                    "/healthz" => (
                        200,
                        serde_json::json!({"ok": true, "version": env!("CARGO_PKG_VERSION")}),
                    ),
                    "/readyz" => {
                        if state.ready.load(Ordering::SeqCst) {
                            (200, serde_json::json!({"ready": true}))
                        } else {
                            (503, serde_json::json!({"ready": false}))
                        }
                    }
                    _ => (404, serde_json::json!({"ok": false, "error": "not found"})),
                };
                let mut response =
                    tiny_http::Response::from_string(body.to_string()).with_status_code(status);
                if let Ok(header) =
                    tiny_http::Header::from_bytes("Content-Type", "application/json")
                {
                    response.add_header(header);
                }
                let _ = request.respond(response);
            }
        })
        .expect("health listener thread spawns");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_damaged_database_has_its_own_exit_code_and_names_the_flag() {
        let corrupt = rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_NOTADB),
            None,
        );
        let damaged = StartupError::DatabaseDamaged {
            data_dir: PathBuf::from("/data"),
            error: bridge_core::BridgeError::DatabaseDamaged(corrupt),
        };
        assert_eq!(damaged.exit_code(), bridge_core::database_recovery::DAMAGED_DATABASE_EXIT_CODE);
        let message = damaged.to_string();
        assert!(message.contains("--recover-database restore-snapshot"), "{message}");
        assert!(message.contains("--recover-database start-fresh"), "{message}");
        for other in [
            StartupError::Boot(bridge_core::BridgeError::Invalid("x".into())),
            StartupError::Recovery(bridge_core::BridgeError::Invalid("x".into())),
            StartupError::Token(std::io::Error::other("x")),
        ] {
            assert_eq!(other.exit_code(), 1, "{other}");
        }
        assert_ne!(bridge_core::database_recovery::DAMAGED_DATABASE_EXIT_CODE, 1);
        assert_ne!(bridge_core::database_recovery::DAMAGED_DATABASE_EXIT_CODE, 2);
    }

    #[test]
    fn long_socket_paths_fail_before_the_daemon_creates_any_state() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path().join("long-directory-".repeat(10));
        let error = match Daemon::start(DaemonConfig {
            data_dir: data_dir.clone(),
            socket_path: None,
            health_addr: None,
            browser_extension_path: fixture.path().join("extension"),
            handshake_timeout: DEFAULT_HANDSHAKE_TIMEOUT,
        }) {
            Ok(_) => panic!("an overlong socket path was accepted"),
            Err(error) => error,
        };
        let message = error.to_string();
        assert!(matches!(error, StartupError::SocketBind { .. }));
        assert!(message.contains("BRIDGE_DATA_DIR"), "{message}");
        assert!(message.contains("shorter absolute directory"), "{message}");
        assert!(
            !data_dir.exists(),
            "path validation must precede all runtime state"
        );
    }

    #[test]
    fn socket_path_validation_counts_bytes_and_preserves_valid_paths() {
        assert_eq!(
            socket_path_for_data_dir(Path::new("/tmp/bridge")).unwrap(),
            PathBuf::from("/tmp/bridge/bridged.sock")
        );
        let unicode_path = PathBuf::from(format!("/tmp/{}.sock", "é".repeat(70)));
        let error = validate_socket_path(&unicode_path).unwrap_err();
        assert!(error.to_string().contains("BRIDGE_DATA_DIR"));
        assert!(error
            .to_string()
            .contains(&format!("{} bytes", unicode_path.as_os_str().len())));
    }

    #[test]
    fn an_explicit_short_socket_takes_precedence_over_a_long_data_directory() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path().join("long-directory-".repeat(10));
        // A regular file prevents boot. Reaching ownership instead of socket
        // validation proves the explicit endpoint was selected, without
        // starting providers or creating stores in a unit test.
        std::fs::write(&data_dir, "not a directory").unwrap();
        let error = match Daemon::start(DaemonConfig {
            data_dir,
            socket_path: Some(fixture.path().join("short.sock")),
            health_addr: None,
            browser_extension_path: fixture.path().join("extension"),
            handshake_timeout: DEFAULT_HANDSHAKE_TIMEOUT,
        }) {
            Ok(_) => panic!("a regular file was accepted as a data directory"),
            Err(error) => error,
        };
        assert!(matches!(error, StartupError::Ownership(_)), "{error}");
    }

    #[test]
    fn tokens_persist_across_starts_and_are_owner_readable_only() {
        let fixture = tempfile::tempdir().unwrap();
        let path = fixture.path().join(TOKEN_FILE_NAME);
        let first = ensure_token(&path).unwrap();
        assert_eq!(first.len(), 64, "two v4 UUIDs, hex, no hyphens");
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "the token must not be group/world readable");
        let second = ensure_token(&path).unwrap();
        assert_eq!(first, second, "restarts keep the install's token");
    }

    #[test]
    fn untrustworthy_token_files_are_refused_not_adopted() {
        let fixture = tempfile::tempdir().unwrap();

        // Group/world-readable file.
        let readable = fixture.path().join("readable.token");
        std::fs::write(&readable, "a".repeat(64)).unwrap();
        std::fs::set_permissions(&readable, std::fs::Permissions::from_mode(0o644)).unwrap();
        let error = ensure_token(&readable).unwrap_err();
        assert!(error.to_string().contains("owner-only"), "{error}");

        // Malformed content.
        let malformed = fixture.path().join("malformed.token");
        std::fs::write(&malformed, "hello\n").unwrap();
        std::fs::set_permissions(&malformed, std::fs::Permissions::from_mode(0o600)).unwrap();
        let error = ensure_token(&malformed).unwrap_err();
        assert!(error.to_string().contains("64-character hex"), "{error}");

        // A symlink, even to a valid token file.
        let target = fixture.path().join("target.token");
        std::fs::write(&target, "b".repeat(64)).unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).unwrap();
        let link = fixture.path().join("link.token");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let error = ensure_token(&link).unwrap_err();
        assert!(error.to_string().contains("not a regular file"), "{error}");
    }

    #[test]
    fn socket_paths_are_never_deleted_unless_provably_stale_sockets() {
        let fixture = tempfile::tempdir().unwrap();

        // A regular file at the socket path is refused, not replaced.
        let file = fixture.path().join("not-a-socket");
        std::fs::write(&file, "precious data").unwrap();
        let error = prepare_socket_path(&file).unwrap_err();
        assert!(matches!(error, StartupError::SocketPathOccupied { .. }), "{error}");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "precious data");

        // A socket with a live listener is refused.
        let live = fixture.path().join("live.sock");
        let _listener = std::os::unix::net::UnixListener::bind(&live).unwrap();
        let error = prepare_socket_path(&live).unwrap_err();
        assert!(matches!(error, StartupError::SocketInUse { .. }), "{error}");

        // A dead daemon's socket is stale and reclaimed. Another test's fork
        // can hold a copy of the dropped listener until that child execs, and
        // the socket answers until then, so allow that moment to pass.
        let stale = fixture.path().join("stale.sock");
        drop(std::os::unix::net::UnixListener::bind(&stale).unwrap());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            match prepare_socket_path(&stale) {
                Err(StartupError::SocketInUse { .. }) if std::time::Instant::now() < deadline => {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                result => break result.unwrap(),
            }
        }
        assert!(!stale.exists());

        // A missing path is fine.
        prepare_socket_path(&fixture.path().join("fresh.sock")).unwrap();
    }

    #[test]
    fn token_comparison_requires_exact_match() {
        assert!(token_matches("abc", "abc"));
        assert!(!token_matches("abc", "abd"));
        assert!(!token_matches("abc", "ab"));
        assert!(!token_matches("abc", ""));
    }

    #[test]
    fn wait_for_connections_drained_wakes_on_last_release_and_times_out_when_busy() {
        let state = DaemonState::for_tests(Duration::from_millis(200));
        // Zero connections: returns immediately with true.
        assert!(state.wait_for_connections_drained(Duration::from_secs(1)));

        // Active connection held past timeout: returns false.
        state.connections.store(1, Ordering::SeqCst);
        let started = std::time::Instant::now();
        assert!(!state.wait_for_connections_drained(Duration::from_millis(40)));
        assert!(started.elapsed() >= Duration::from_millis(30));

        // Two connections: waiter wakes only after both release.
        state.connections.store(2, Ordering::SeqCst);
        let finished = Arc::new(AtomicBool::new(false));
        let waiter_state = Arc::clone(&state);
        let waiter_finished = Arc::clone(&finished);
        let waiter = std::thread::spawn(move || {
            let started = std::time::Instant::now();
            let drained = waiter_state.wait_for_connections_drained(Duration::from_secs(2));
            waiter_finished.store(true, Ordering::SeqCst);
            (drained, started.elapsed())
        });
        std::thread::sleep(Duration::from_millis(20));
        state.release_connection();
        std::thread::sleep(Duration::from_millis(30));
        assert!(!finished.load(Ordering::SeqCst), "must wait for final connection");
        state.release_connection();
        let (drained, elapsed) = waiter.join().unwrap();
        assert!(drained);
        assert!(elapsed < Duration::from_millis(500), "drain wait took {elapsed:?}");
    }
}
