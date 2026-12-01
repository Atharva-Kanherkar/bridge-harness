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
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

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
    let spawned = std::thread::Builder::new()
        .name("database-recovery".into())
        .spawn(move || {
            let mode = match recover_and_start(&worker_app, start, choice) {
                Ok(Some(mode)) => mode,
                // Quit was asked for while the recovery ran; it has finished.
                Ok(None) => {
                    worker_app.exit(0);
                    return;
                }
                Err(message) => {
                    crate::diagnostics::record(&message);
                    HostMode::Failed(message)
                }
            };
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

/// `None` when the app was asked to quit while an in-process recovery ran:
/// the recovery has finished (or rolled back) and the app should now quit.
fn recover_and_start(app: &AppHandle, start: DamagedStart, choice: RecoveryChoice) -> Result<Option<HostMode>, String> {
    let DamagedStart { data, extension_path, recover_with, .. } = start;
    match recover_with {
        RecoveryHost::Daemon => crate::start_daemon_host(app.clone(), data, extension_path, Some(choice))
            .map(|runtime| Some(HostMode::Daemon(runtime)))
            .map_err(|error| format!("Bridge could not start: {error}")),
        RecoveryHost::Embedded(lease) => {
            let recovered = {
                let _held = EMBEDDED_RECOVERY.hold();
                database_recovery::recover(&data, &lease, choice)
            };
            if EMBEDDED_RECOVERY.take_quit_request() {
                return Ok(None);
            }
            recovered.map_err(|error| format!("Bridge could not start: database recovery failed: {error}"))?;
            match crate::start_embedded(app, data, extension_path, lease) {
                Ok(()) => Ok(Some(HostMode::Embedded)),
                Err(crate::HostStartError::Damaged { detail, .. }) => Err(format!("Bridge could not start: {detail}")),
                Err(crate::HostStartError::Other(error)) => Err(format!("Bridge could not start: {error}")),
            }
        }
    }
}

/// Holds off quitting while the embedded host recovers in this process. A
/// quit asked for meanwhile is remembered and carried out once the recovery
/// has finished or rolled back, so Cmd-Q never ends it midway.
pub(crate) struct ExitGuard {
    recovering: AtomicBool,
    quit_requested: AtomicBool,
}

pub(crate) static EMBEDDED_RECOVERY: ExitGuard = ExitGuard::new();

/// Clears the guard when the recovery ends, even by a panic.
pub(crate) struct Held<'a>(&'a ExitGuard);

impl Drop for Held<'_> {
    fn drop(&mut self) {
        self.0.recovering.store(false, Ordering::SeqCst);
    }
}

impl ExitGuard {
    pub(crate) const fn new() -> ExitGuard {
        ExitGuard { recovering: AtomicBool::new(false), quit_requested: AtomicBool::new(false) }
    }

    pub(crate) fn hold(&self) -> Held<'_> {
        self.quit_requested.store(false, Ordering::SeqCst);
        self.recovering.store(true, Ordering::SeqCst);
        Held(self)
    }

    /// For `RunEvent::ExitRequested`: true means prevent this exit, because
    /// a recovery is running; the quit happens when it ends.
    pub(crate) fn should_prevent_exit(&self) -> bool {
        if self.recovering.load(Ordering::SeqCst) {
            self.quit_requested.store(true, Ordering::SeqCst);
            return true;
        }
        false
    }

    /// Whether a quit was held off during the recovery that just ended.
    pub(crate) fn take_quit_request(&self) -> bool {
        self.quit_requested.swap(false, Ordering::SeqCst)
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

    #[test]
    fn the_snapshot_date_reads_the_manifest_time() {
        let date = snapshot_date("2026-03-03T09:15:00Z");
        assert!(date.contains("2026"), "{date}");
        assert_eq!(snapshot_date("not a date"), "not a date");
    }
}
