//! The startup prompt for a damaged `bridge.db`.
//!
//! When the host that owns the data directory finds the database damaged
//! (see `bridge_core::database_recovery`), the app does not stop at a lone
//! Quit. It shows the same native dialog it uses for any startup failure,
//! with three choices: quit (the default button), restore the newest good
//! history snapshot, or start fresh. With no restorable snapshot the choices
//! are quit and start fresh. Either recovery keeps the damaged files beside the new
//! database under a `.damaged-` name; nothing is deleted.
//!
//! The host that found the damage recovers it. A daemon client starts
//! `bridged` once more with `--recover-database <choice>`; the embedded
//! host recovers in-process under the data directory lease it already
//! holds. Nothing here touches the database files itself.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};

use bridge_core::database_recovery::{self, RecoveryChoice};
use bridge_core::ownership::DataDirLease;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult};

use crate::HostMode;

const RESTORE_LABEL: &str = "Restore snapshot";
const START_FRESH_LABEL: &str = "Start fresh";
const QUIT_LABEL: &str = "Quit";

/// The host that found the damage, and so the one that recovers it.
pub(crate) enum RecoveryHost {
    /// `bridged` exited with the damaged-database code; it recovers when
    /// started once with `--recover-database`.
    Daemon,
    /// The in-process runtime. It keeps the data directory lease it booted
    /// under, so recovery and the next boot run as the same owner.
    Embedded(DataDirLease),
}

/// Everything needed to ask a person and then start the host again.
pub(crate) struct DamagedStart {
    pub data: PathBuf,
    pub extension_path: PathBuf,
    pub detail: String,
    pub recover_with: RecoveryHost,
}

/// Show the recovery prompt. Called once, at `RunEvent::Ready`, with the
/// host slot still empty. The snapshot lookup reads and hashes whole files,
/// so it runs on its own thread; the dialog plugin then shows the dialog on
/// the main thread.
pub(crate) fn show(app: AppHandle, host: Arc<OnceLock<HostMode>>, start: DamagedStart) {
    let worker_app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("database-recovery-prompt".into())
        .spawn(move || {
            // Read-only: verifies checksums and opens candidates immutably.
            let found = Found {
                snapshot_created_at: database_recovery::restorable_snapshot(&start.data)
                    .map(|snapshot| snapshot.created_at),
                interrupted: database_recovery::interrupted_recovery(&start.data),
                kept_folder: database_recovery::snapshot_folders_kept_by_recovery(&start.data).pop(),
            };
            ask(worker_app, host, start, found);
        });
    if let Err(error) = spawned {
        crate::show_startup_failure(&app, &format!("Bridge could not start: could not check the history snapshots: {error}"));
    }
}

/// What the prompt found in the data directory before asking.
struct Found {
    snapshot_created_at: Option<String>,
    /// An earlier recovery stopped before it finished.
    interrupted: bool,
    /// The newest snapshot folder an earlier recovery set aside.
    kept_folder: Option<PathBuf>,
}

fn ask(app: AppHandle, host: Arc<OnceLock<HostMode>>, start: DamagedStart, found: Found) {
    let can_restore = found.snapshot_created_at.is_some();
    let snapshot_date = found.snapshot_created_at.as_deref().map(snapshot_date);
    let message = prompt_message(
        &start.detail,
        &Situation {
            snapshot_date: snapshot_date.as_deref(),
            interrupted: found.interrupted,
            kept_folder: found.kept_folder.as_deref(),
        },
        crate::diagnostics::path(),
    );
    let handle = app.clone();
    app.dialog()
        .message(message)
        .title("Bridge's database is damaged")
        .kind(MessageDialogKind::Error)
        .buttons(prompt_buttons(can_restore))
        .show_with_result(move |result| match choice_for(&result, can_restore) {
            Some(choice) => {
                crate::diagnostics::record(&format!("database recovery chosen: {}", choice.as_str()));
                spawn_recovery(handle, host, start, choice);
            }
            None => handle.exit(1),
        });
}

/// Recover and start the host off the main thread, then reload the window
/// so the webview reads the recovered history. Any failure ends at today's
/// "Bridge could not start" dialog.
fn spawn_recovery(app: AppHandle, host: Arc<OnceLock<HostMode>>, start: DamagedStart, choice: RecoveryChoice) {
    let worker_app = app.clone();
    if STATUS_APP.set(app.clone()).is_err() {
        eprintln!("bridge: a recovery status window was already registered");
    }
    set_status(RecoveryStatus::Recovering);
    let spawned = std::thread::Builder::new()
        .name("database-recovery".into())
        .spawn(move || {
            let started = recover_and_start(&worker_app, start, choice);
            set_status(RecoveryStatus::Idle);
            let (mode, kept) = match started {
                Ok(Some(started)) => started,
                // Quit was asked for while the recovery ran; it has finished.
                Ok(None) => {
                    worker_app.exit(0);
                    return;
                }
                Err(message) => {
                    crate::diagnostics::record(&message);
                    (HostMode::Failed(message), Vec::new())
                }
            };
            if !kept.is_empty() {
                let names: Vec<String> = kept.iter().map(|path| path.display().to_string()).collect();
                crate::diagnostics::record(&format!(
                    "database recovery kept from the stopped attempt: {}",
                    names.join(", ")
                ));
            }
            let kept_note = kept_message(&kept);
            let failed = match &mode {
                HostMode::Failed(message) => Some(message.clone()),
                _ => None,
            };
            // The slot stays empty until here: setup left it unset for the
            // prompt, and only this one recovery thread fills it.
            if host.set(mode).is_err() {
                eprintln!("bridge: the desktop host was already set; keeping it");
            }
            let handle = worker_app.clone();
            let shown = worker_app.run_on_main_thread(move || match failed {
                Some(message) => crate::show_startup_failure(&handle, &message),
                None => {
                    if let Some(window) = handle.get_webview_window("main") {
                        if let Err(error) = window.reload() {
                            eprintln!("bridge: could not reload the main window ({error})");
                        }
                    }
                    if let Some(note) = kept_note {
                        handle
                            .dialog()
                            .message(note)
                            .title("Bridge kept files from a stopped recovery")
                            .kind(MessageDialogKind::Info)
                            .show(|_| {});
                    }
                }
            });
            if let Err(error) = shown {
                eprintln!("bridge: could not finish database recovery on the main thread ({error})");
            }
        });
    if let Err(error) = spawned {
        crate::show_startup_failure(&app, &format!("Bridge could not start: could not start database recovery: {error}"));
    }
}

/// The started host and what the recovery kept from undoing a stopped one.
/// `None` when the app was asked to quit while an in-process recovery ran:
/// the recovery has finished (or rolled back) and the app should now quit.
fn recover_and_start(
    app: &AppHandle,
    start: DamagedStart,
    choice: RecoveryChoice,
) -> Result<Option<(HostMode, Vec<PathBuf>)>, String> {
    let DamagedStart { data, extension_path, recover_with, .. } = start;
    match recover_with {
        RecoveryHost::Daemon => {
            // bridged names what it kept in its log; read only what this
            // start writes.
            let log = data.join(crate::daemon_host::DAEMON_LOG_FILE);
            let offset = log_length(&log);
            let runtime = crate::start_daemon_host(app.clone(), data, extension_path, Some(choice))
                .map_err(|error| format!("Bridge could not start: {error}"))?;
            let kept = database_recovery::kept_paths_in_log(&log_since(&log, offset));
            Ok(Some((HostMode::Daemon(runtime), kept)))
        }
        RecoveryHost::Embedded(lease) => {
            let recovered = {
                let _held = EMBEDDED_RECOVERY.hold();
                // A panic must not skip a quit held off meanwhile.
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    database_recovery::recover(&data, &lease, choice)
                }))
                .unwrap_or_else(|_| {
                    Err(bridge_core::BridgeError::Invalid(
                        "the recovery stopped unexpectedly; its record stays, so the next start asks again".into(),
                    ))
                })
            };
            if EMBEDDED_RECOVERY.take_quit_request() {
                return Ok(None);
            }
            let kept = match recovered
                .map_err(|error| format!("Bridge could not start: database recovery failed: {error}"))?
            {
                database_recovery::RecoveryOutcome::NotDamaged { kept_from_stopped_attempt }
                | database_recovery::RecoveryOutcome::Recovered { kept_from_stopped_attempt, .. } => {
                    kept_from_stopped_attempt
                }
            };
            match crate::start_embedded(app, data, extension_path, lease) {
                Ok(()) => Ok(Some((HostMode::Embedded, kept))),
                Err(crate::HostStartError::Damaged { detail, .. }) => Err(format!("Bridge could not start: {detail}")),
                Err(crate::HostStartError::Other(error)) => Err(format!("Bridge could not start: {error}")),
            }
        }
    }
}

/// Where a running recovery stands, for the window title and for invokes
/// refused while the host is not up yet. The window has no other startup
/// status to show it in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RecoveryStatus {
    Idle = 0,
    Recovering = 1,
    /// Past the launcher's patience: still running, never stopped.
    Slow = 2,
}

static STATUS: AtomicU8 = AtomicU8::new(RecoveryStatus::Idle as u8);
static STATUS_APP: OnceLock<AppHandle> = OnceLock::new();

fn current_status() -> RecoveryStatus {
    status_from(STATUS.load(Ordering::SeqCst))
}

/// The status `set_status` stored as `value`.
fn status_from(value: u8) -> RecoveryStatus {
    match value {
        1 => RecoveryStatus::Recovering,
        2 => RecoveryStatus::Slow,
        _ => RecoveryStatus::Idle,
    }
}

/// The main window's title for `status`.
fn window_title(status: RecoveryStatus) -> &'static str {
    match status {
        RecoveryStatus::Idle => "Bridge",
        RecoveryStatus::Recovering => "Bridge (recovering the database)",
        RecoveryStatus::Slow => "Bridge (still recovering the database; a large history can take a while)",
    }
}

/// What an invoke that arrives before the host is up is told.
pub(crate) fn not_ready_message() -> &'static str {
    not_ready_text(current_status())
}

fn not_ready_text(status: RecoveryStatus) -> &'static str {
    match status {
        RecoveryStatus::Idle => "Bridge is still starting",
        RecoveryStatus::Recovering => "Bridge is recovering its database and will be ready when that finishes",
        RecoveryStatus::Slow => {
            "Bridge is still recovering its database; a large history can take a while. It is not stopped midway"
        }
    }
}

/// Record `status` and show it in the main window's title. Without a window
/// (tests, or before `spawn_recovery` registered the app) only the status
/// changes; the daemon log keeps its own line either way.
pub(crate) fn set_status(status: RecoveryStatus) {
    STATUS.store(status as u8, Ordering::SeqCst);
    show_status(status);
}

/// Show `status` in the main window's title, when there is a window.
fn show_status(status: RecoveryStatus) {
    let Some(app) = STATUS_APP.get() else {
        return;
    };
    let handle = app.clone();
    let shown = app.run_on_main_thread(move || {
        if let Some(window) = handle.get_webview_window("main") {
            if let Err(error) = window.set_title(window_title(status)) {
                eprintln!("bridge: could not show the recovery status ({error})");
            }
        }
    });
    if let Err(error) = shown {
        eprintln!("bridge: could not show the recovery status ({error})");
    }
}

/// The launcher's deadline passed while `bridged` recovers. One step, so a
/// recovery that has just ended is never marked slow.
pub(crate) fn report_still_recovering() {
    let slow = STATUS
        .compare_exchange(
            RecoveryStatus::Recovering as u8,
            RecoveryStatus::Slow as u8,
            Ordering::SeqCst,
            Ordering::SeqCst,
        )
        .is_ok();
    if slow {
        show_status(RecoveryStatus::Slow);
    }
}

/// Held by the tests that set the shared status, so they do not see each
/// other's values.
#[cfg(test)]
pub(crate) static STATUS_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// What the recovery kept from undoing a stopped one, for a dialog after
/// the window reloads. `None` when it kept nothing.
fn kept_message(kept: &[PathBuf]) -> Option<String> {
    if kept.is_empty() {
        return None;
    }
    let names: Vec<String> = kept.iter().map(|path| format!("  {}", path.display())).collect();
    Some(format!(
        "The database was recovered. An earlier recovery had stopped midway; it was undone first, and \
         what it had made was kept rather than deleted:\n\n{}\n\nThe data directory guide (\"If recovery \
         is stopped midway\") says what these files are and when they can be removed.",
        names.join("\n")
    ))
}

/// The log's length now, so the lines a recovering daemon writes can be read
/// from there.
fn log_length(log: &Path) -> u64 {
    std::fs::metadata(log).map(|metadata| metadata.len()).unwrap_or(0)
}

/// The log from `offset` on (from its start when it was rotated since).
fn log_since(log: &Path, offset: u64) -> String {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut file) = std::fs::File::open(log) else {
        return String::new();
    };
    let start = if log_length(log) < offset { 0 } else { offset };
    let mut contents = Vec::new();
    if file.seek(SeekFrom::Start(start)).is_err() || file.take(4 * 1024 * 1024).read_to_end(&mut contents).is_err() {
        return String::new();
    }
    String::from_utf8_lossy(&contents).into_owned()
}

/// Holds off quitting while the embedded host recovers in this process. A
/// quit asked for meanwhile is remembered and carried out once the recovery
/// has finished or rolled back, so Cmd-Q never ends it midway.
pub(crate) struct ExitGuard {
    recovering: Mutex<bool>,
    recovered: Condvar,
    quit_requested: AtomicBool,
}

pub(crate) static EMBEDDED_RECOVERY: ExitGuard = ExitGuard::new();

/// Clears the guard when the recovery ends, even by a panic.
pub(crate) struct Held<'a>(&'a ExitGuard);

impl Drop for Held<'_> {
    fn drop(&mut self) {
        let mut recovering = self
            .0
            .recovering
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *recovering = false;
        self.0.recovered.notify_all();
    }
}

impl ExitGuard {
    pub(crate) const fn new() -> ExitGuard {
        ExitGuard {
            recovering: Mutex::new(false),
            recovered: Condvar::new(),
            quit_requested: AtomicBool::new(false),
        }
    }

    pub(crate) fn hold(&self) -> Held<'_> {
        let mut recovering = self
            .recovering
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.quit_requested.store(false, Ordering::SeqCst);
        *recovering = true;
        Held(self)
    }

    /// For `RunEvent::ExitRequested`: true means prevent this exit, because
    /// a recovery is running; the quit happens when it ends.
    pub(crate) fn should_prevent_exit(&self) -> bool {
        let recovering = self
            .recovering
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if *recovering {
            self.quit_requested.store(true, Ordering::SeqCst);
            return true;
        }
        false
    }

    /// Whether a quit was held off during the recovery that just ended.
    pub(crate) fn take_quit_request(&self) -> bool {
        self.quit_requested.swap(false, Ordering::SeqCst)
    }

    /// For `RunEvent::Exit`: block until no recovery runs. On macOS, Quit
    /// from the app menu, Cmd-Q and the Dock end the app through
    /// `applicationWillTerminate`, which sends `Exit` without an
    /// `ExitRequested` that could be prevented, and the process ends right
    /// after `Exit` returns. Waiting here lets the recovery finish or roll
    /// back first.
    pub(crate) fn wait_for_recovery(&self) {
        let mut recovering = self
            .recovering
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        while *recovering {
            recovering = self
                .recovered
                .wait(recovering)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
    }
}

/// The snapshot's time in the person's own time zone.
fn snapshot_date(created_at: &str) -> String {
    chrono::DateTime::parse_from_rfc3339(created_at)
        .map(|at| at.with_timezone(&chrono::Local).format("%-d %B %Y at %H:%M").to_string())
        .unwrap_or_else(|_| created_at.to_owned())
}

/// What the prompt says about the data directory.
struct Situation<'a> {
    snapshot_date: Option<&'a str>,
    interrupted: bool,
    kept_folder: Option<&'a Path>,
}

fn prompt_message(detail: &str, situation: &Situation<'_>, log: Option<&Path>) -> String {
    let mut message = if situation.interrupted {
        String::from(
            "Bridge could not open its database: an earlier recovery stopped before it finished. \
             Its files are as it left them; either choice below first puts the damaged files back.\n\n",
        )
    } else {
        String::from(
            "Bridge could not open its database because the file is damaged. Nothing has been moved aside yet.\n\n",
        )
    };
    match (situation.snapshot_date, situation.kept_folder) {
        (Some(date), _) => message.push_str(&format!(
            "Restore snapshot: go back to the history snapshot from {date}. Everything after it is lost.\n\
             Start fresh: begin with an empty history.\n\n"
        )),
        (None, Some(folder)) => message.push_str(&format!(
            "There is no history snapshot that can be restored here. Snapshots from before an earlier \
             recovery are kept in {}; the data directory guide says how to restore one by hand.\n\
             Start fresh: begin with an empty history.\n\n",
            folder.display()
        )),
        (None, None) => message.push_str(
            "There is no history snapshot that can be restored.\n\
             Start fresh: begin with an empty history.\n\n",
        ),
    }
    message.push_str(
        "Either way the damaged files are kept beside the new database under a .damaged- name. Nothing is deleted.",
    );
    message.push_str(&format!("\n\n{detail}"));
    if let Some(path) = log {
        message.push_str(&format!("\n\nDetails: {}", path.display()));
    }
    message
}

/// Quit is always the first button. On macOS the dialog plugin (through
/// `rfd`) adds buttons in the order given, and `NSAlert` makes the first one
/// the default, so Return quits. No button is titled "Cancel", so Escape
/// picks nothing. Every click comes back as `Custom(<label>)`.
fn prompt_buttons(can_restore: bool) -> MessageDialogButtons {
    if can_restore {
        MessageDialogButtons::YesNoCancelCustom(
            QUIT_LABEL.into(),
            RESTORE_LABEL.into(),
            START_FRESH_LABEL.into(),
        )
    } else {
        MessageDialogButtons::OkCancelCustom(QUIT_LABEL.into(), START_FRESH_LABEL.into())
    }
}

/// The labels in the order the dialog shows them; the first is the default.
#[cfg(test)]
fn button_labels(buttons: &MessageDialogButtons) -> Vec<&str> {
    match buttons {
        MessageDialogButtons::YesNoCancelCustom(first, second, third) => {
            vec![first.as_str(), second.as_str(), third.as_str()]
        }
        MessageDialogButtons::OkCancelCustom(first, second) => vec![first.as_str(), second.as_str()],
        MessageDialogButtons::OkCustom(first) => vec![first.as_str()],
        _ => Vec::new(),
    }
}

/// What a dialog answer means. Only a button's own label counts; anything
/// else is Quit, the safe answer, which changes nothing.
fn choice_for(result: &MessageDialogResult, can_restore: bool) -> Option<RecoveryChoice> {
    match result {
        MessageDialogResult::Custom(label) if label == RESTORE_LABEL && can_restore => {
            Some(RecoveryChoice::RestoreSnapshot)
        }
        MessageDialogResult::Custom(label) if label == START_FRESH_LABEL => Some(RecoveryChoice::StartFresh),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_button_maps_to_its_choice_and_anything_else_quits() {
        let custom = |label: &str| MessageDialogResult::Custom(label.into());
        assert_eq!(choice_for(&custom(RESTORE_LABEL), true), Some(RecoveryChoice::RestoreSnapshot));
        assert_eq!(choice_for(&custom(START_FRESH_LABEL), true), Some(RecoveryChoice::StartFresh));
        assert_eq!(choice_for(&custom(QUIT_LABEL), true), None);
        // Positional answers are never read as a choice: Yes would be the
        // first button, which is Quit.
        for positional in [
            MessageDialogResult::Yes,
            MessageDialogResult::No,
            MessageDialogResult::Ok,
            MessageDialogResult::Cancel,
        ] {
            assert_eq!(choice_for(&positional, true), None);
            assert_eq!(choice_for(&positional, false), None);
        }
        // No snapshot: restore is never chosen, whatever comes back.
        assert_eq!(choice_for(&custom(RESTORE_LABEL), false), None);
        assert_eq!(choice_for(&custom(START_FRESH_LABEL), false), Some(RecoveryChoice::StartFresh));
        assert_eq!(choice_for(&custom("anything"), true), None);
    }

    #[test]
    fn quit_is_the_first_button_and_so_the_default_in_both_variants() {
        for can_restore in [true, false] {
            let buttons = prompt_buttons(can_restore);
            let labels = button_labels(&buttons);
            assert_eq!(labels.first(), Some(&QUIT_LABEL), "{labels:?}");
            // The plugin answers a click on the button at a position with
            // Custom(label at that position): the first one changes nothing.
            assert_eq!(choice_for(&MessageDialogResult::Custom(labels[0].into()), can_restore), None);
            assert!(!labels.contains(&"Cancel"), "Escape must not pick a button: {labels:?}");
        }
        assert_eq!(button_labels(&prompt_buttons(true)), [QUIT_LABEL, RESTORE_LABEL, START_FRESH_LABEL]);
        assert_eq!(button_labels(&prompt_buttons(false)), [QUIT_LABEL, START_FRESH_LABEL]);
    }

    fn situation(snapshot_date: Option<&str>) -> Situation<'_> {
        Situation { snapshot_date, interrupted: false, kept_folder: None }
    }

    #[test]
    fn the_message_names_the_snapshot_date_and_what_is_lost() {
        let with = prompt_message(
            "Database: file is not a database",
            &situation(Some("3 March 2026 at 09:15")),
            None,
        );
        assert!(with.contains("from 3 March 2026 at 09:15"));
        assert!(with.contains("Everything after it is lost"));
        assert!(with.contains(".damaged-"));
        assert!(with.contains("file is not a database"));
        assert!(with.contains("Nothing has been moved aside yet"));
        let without = prompt_message("Database: damaged", &situation(None), None);
        assert!(without.contains("no history snapshot"));
        assert!(!without.contains("Restore snapshot"));
    }

    #[test]
    fn the_message_says_when_an_earlier_recovery_stopped_or_kept_snapshots() {
        let folder = Path::new("/data/history-snapshots.before-recovery-20260101T000000000000Z");
        let message = prompt_message(
            "Database: damaged",
            &Situation { snapshot_date: None, interrupted: true, kept_folder: Some(folder) },
            None,
        );
        assert!(message.contains("an earlier recovery stopped before it finished"), "{message}");
        assert!(!message.contains("Nothing has been moved aside yet"), "{message}");
        assert!(message.contains(&folder.display().to_string()), "{message}");
        assert!(message.contains("by hand"), "{message}");
    }

    #[test]
    fn a_quit_during_an_embedded_recovery_waits_for_it() {
        let guard = ExitGuard::new();
        assert!(!guard.should_prevent_exit(), "no recovery: quitting is not held off");
        assert!(!guard.take_quit_request());
        {
            let _held = guard.hold();
            assert!(guard.should_prevent_exit(), "a quit during recovery is held off");
            assert!(guard.should_prevent_exit());
        }
        assert!(!guard.should_prevent_exit(), "once the recovery ends, quitting works again");
        assert!(guard.take_quit_request(), "the held-off quit is carried out after the recovery");
        assert!(!guard.take_quit_request());
        let panicked = std::panic::catch_unwind(|| {
            let _held = guard.hold();
            panic!("recovery panicked");
        });
        assert!(panicked.is_err());
        assert!(!guard.should_prevent_exit(), "a panic does not leave quitting blocked");
    }

    /// Quit from the app menu or the Dock never asks first: the exit itself
    /// waits until the recovery has ended.
    #[test]
    fn an_exit_that_never_asked_waits_for_an_embedded_recovery() {
        let guard = ExitGuard::new();
        let started = std::time::Instant::now();
        guard.wait_for_recovery();
        assert!(started.elapsed() < std::time::Duration::from_secs(1), "no recovery: the exit goes on at once");
        let ended = AtomicBool::new(false);
        std::thread::scope(|scope| {
            let held = guard.hold();
            let ended = &ended;
            scope.spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(300));
                ended.store(true, Ordering::SeqCst);
                drop(held);
            });
            guard.wait_for_recovery();
            assert!(ended.load(Ordering::SeqCst), "the exit waited for the recovery to end");
        });
    }

    #[test]
    fn the_snapshot_date_reads_the_manifest_time() {
        let date = snapshot_date("2026-03-03T09:15:00Z");
        assert!(date.contains("2026"), "{date}");
        assert_eq!(snapshot_date("not a date"), "not a date");
    }

    /// Past the launcher's patience a running recovery is marked slow; a
    /// status that is not "recovering" is left as it is.
    #[test]
    fn a_recovery_past_the_launchers_patience_is_marked_slow() {
        let _lock = STATUS_TEST_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        set_status(RecoveryStatus::Recovering);
        report_still_recovering();
        assert_eq!(current_status(), RecoveryStatus::Slow);
        set_status(RecoveryStatus::Idle);
        report_still_recovering();
        assert_eq!(current_status(), RecoveryStatus::Idle, "no recovery runs, so none is slow");
    }

    #[test]
    fn each_recovery_status_reads_back_as_itself() {
        for status in [RecoveryStatus::Idle, RecoveryStatus::Recovering, RecoveryStatus::Slow] {
            assert_eq!(status_from(status as u8), status);
        }
        assert_eq!(status_from(u8::MAX), RecoveryStatus::Idle, "an unknown value is idle");
        // Other tests move the shared status, so only its shape is checked.
        let refused = not_ready_message();
        assert!(
            [RecoveryStatus::Idle, RecoveryStatus::Recovering, RecoveryStatus::Slow]
                .into_iter()
                .any(|status| not_ready_text(status) == refused),
            "{refused:?}"
        );
    }

    #[test]
    fn the_window_and_refused_invokes_say_a_recovery_is_running() {
        assert_eq!(window_title(RecoveryStatus::Idle), "Bridge");
        assert!(window_title(RecoveryStatus::Recovering).contains("recovering the database"));
        assert!(window_title(RecoveryStatus::Slow).contains("still recovering"));
        assert_eq!(not_ready_text(RecoveryStatus::Idle), "Bridge is still starting");
        assert!(not_ready_text(RecoveryStatus::Recovering).contains("recovering its database"));
        assert!(not_ready_text(RecoveryStatus::Slow).contains("not stopped midway"));
    }

    #[test]
    fn what_a_recovery_kept_is_read_from_this_start_and_shown() {
        let fixture = tempfile::tempdir().unwrap();
        let log = fixture.path().join("bridged.log");
        let earlier = format!("{}/data/old.failed-recovery-1\n", database_recovery::KEPT_LINE_PREFIX);
        std::fs::write(&log, &earlier).unwrap();
        let offset = log_length(&log);
        assert_eq!(offset, earlier.len() as u64, "the offset is the log's length before this start");
        assert_eq!(log_length(&fixture.path().join("missing.log")), 0, "no log yet: read from the start");
        assert_eq!(log_since(&log, offset), "", "nothing written since: an earlier start's lines are not read");
        let now = format!("{}/data/bridge.db.failed-recovery-2\n", database_recovery::KEPT_LINE_PREFIX);
        let mut file = std::fs::OpenOptions::new().append(true).open(&log).unwrap();
        std::io::Write::write_all(&mut file, now.as_bytes()).unwrap();
        let kept = database_recovery::kept_paths_in_log(&log_since(&log, offset));
        assert_eq!(kept, [PathBuf::from("/data/bridge.db.failed-recovery-2")]);
        // A long boot log before the line (past 1 MiB) is still read through.
        let filler = "bridged: booting\n".repeat(70_000);
        std::io::Write::write_all(&mut file, filler.as_bytes()).unwrap();
        let late = format!("{}/data/bridge.db-wal.failed-recovery-2\n", database_recovery::KEPT_LINE_PREFIX);
        std::io::Write::write_all(&mut file, late.as_bytes()).unwrap();
        assert_eq!(
            database_recovery::kept_paths_in_log(&log_since(&log, offset)).last(),
            Some(&PathBuf::from("/data/bridge.db-wal.failed-recovery-2")),
            "a line after {} bytes of other output",
            filler.len()
        );
        // A log rotated since is read from its start.
        std::fs::write(&log, &now).unwrap();
        assert_eq!(database_recovery::kept_paths_in_log(&log_since(&log, 10_000)).len(), 1);

        assert_eq!(kept_message(&[]), None);
        let message = kept_message(&kept).unwrap();
        assert!(message.contains("/data/bridge.db.failed-recovery-2"), "{message}");
        assert!(message.contains("kept rather than deleted"), "{message}");
    }
}
