//! Working on another machine. The window shows one machine at a time: this
//! computer, or one reached over SSH that runs its own Bridge server. This
//! computer's server keeps running meanwhile, so its chats go on.
//!
//! A machine is one the person has, or one Bridge makes on their Fly.io account.

mod fly;
mod hosts;
mod link;
mod ssh;
mod store;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock};

use bridge_protocol::{ProtocolVersion, PROTOCOL_VERSION};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::daemon_host::DaemonProxy;
use crate::DaemonHostRuntime;
use fly::{Fly, FlyMachine, FlyState, Size, Wish};
use hosts::SshHost;
use link::{Build, Link, LinkError, Source};
use ssh::{Ssh, Target};
use store::{Machine, Store};

/// What setting up is doing now, as one short sentence.
const PROGRESS_EVENT: &str = "bridge-machine-progress";
/// A folder with `bridge-server-linux-*.tar.gz` to upload instead of a
/// release download, for working on the server itself.
const ARCHIVES_ENV: &str = "BRIDGE_SERVER_ARCHIVES";
const RELEASE: &str = "https://github.com/Atharva-Kanherkar/bridge-harness/releases/download/server";

/// The machine in the window, when it is not this computer.
struct Active {
    id: String,
    /// Whether its events may reach the window: only while it is shown.
    shown: Arc<AtomicBool>,
    runtime: Arc<DaemonHostRuntime>,
}

/// One press of a button that connects. Its id comes from the window, so a
/// late cancel or an old connection's progress is never taken for this one's.
struct Attempt {
    id: String,
    machine: String,
    stop: Arc<AtomicBool>,
}

#[derive(Default)]
struct Attempts {
    current: Option<Attempt>,
    /// The last attempt cancelled while it was not running: a cancel can
    /// overtake the start it is about.
    cancelled: Option<String>,
    /// Bridge is quitting: nothing may start any more.
    closed: bool,
}

impl Attempts {
    fn end(&mut self) {
        if let Some(attempt) = self.current.take() {
            attempt.stop.store(true, Ordering::SeqCst);
        }
    }
}

pub struct Machines {
    /// Bridge's data folder on this computer.
    folder: PathBuf,
    store: Mutex<Result<Store, String>>,
    active: RwLock<Option<Active>>,
    /// Held while anything decides which machine is shown.
    attempts: Mutex<Attempts>,
    /// One attempt works at a time; a new one ends the one before it.
    connecting: Mutex<()>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MachinesState {
    machines: Vec<Machine>,
    /// The machine in the window; `None` is this computer.
    active: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
struct Progress<'a> {
    attempt: &'a str,
    text: &'a str,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineError {
    message: String,
    needs_update: bool,
}

impl From<LinkError> for MachineError {
    fn from(error: LinkError) -> Self {
        MachineError { message: error.message, needs_update: error.needs_update }
    }
}

impl From<String> for MachineError {
    fn from(message: String) -> Self {
        LinkError::from(message).into()
    }
}

fn stopped() -> String {
    "Connecting was stopped.".to_owned()
}

impl Machines {
    pub fn new(data_dir: &Path) -> Machines {
        Machines {
            folder: data_dir.to_owned(),
            store: Mutex::new(Store::open(data_dir)),
            active: RwLock::new(None),
            attempts: Mutex::new(Attempts::default()),
            connecting: Mutex::new(()),
        }
    }

    /// Where the window's calls go, when not to this computer.
    pub fn proxy(&self) -> Option<Arc<DaemonProxy>> {
        self.active.read().unwrap_or_else(PoisonError::into_inner).as_ref().map(|active| active.runtime.proxy.clone())
    }

    fn attempts(&self) -> MutexGuard<'_, Attempts> {
        self.attempts.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn state(&self) -> Result<MachinesState, String> {
        let machines = self.with_store(|store| Ok(store.all().to_vec()))?;
        let active = self.active.read().unwrap_or_else(PoisonError::into_inner);
        Ok(MachinesState { machines, active: active.as_ref().map(|active| active.id.clone()) })
    }

    fn with_store<T>(&self, act: impl FnOnce(&mut Store) -> Result<T, String>) -> Result<T, String> {
        match &mut *self.store.lock().unwrap_or_else(PoisonError::into_inner) {
            Ok(store) => act(store),
            Err(error) => Err(error.clone()),
        }
    }

    fn new_hosts(&self, hosts: Vec<SshHost>) -> Result<Vec<SshHost>, String> {
        self.with_store(|store| Ok(hosts.into_iter().filter(|host| !store.has(&host.name)).collect()))
    }

    /// Start an attempt, ending the one before it.
    fn begin(&self, id: String, machine: String) -> Result<Arc<AtomicBool>, String> {
        let mut attempts = self.attempts();
        if attempts.closed || attempts.cancelled.as_ref() == Some(&id) {
            return Err(stopped());
        }
        attempts.end();
        let stop = Arc::new(AtomicBool::new(false));
        attempts.current = Some(Attempt { id, machine, stop: stop.clone() });
        Ok(stop)
    }

    fn cancel(&self, attempt: &str) {
        let mut attempts = self.attempts();
        if attempts.current.as_ref().is_some_and(|current| current.id == attempt) {
            attempts.end();
        } else {
            attempts.cancelled = Some(attempt.to_owned());
        }
    }

    /// Put a connected machine in the window, unless its attempt was
    /// cancelled, the machine was forgotten or Bridge is quitting. The
    /// decision and the change happen under one lock.
    fn show(&self, stop: &AtomicBool, id: &str, start: impl FnOnce() -> Result<Active, String>) -> Result<(), String> {
        let previous = {
            let mut attempts = self.attempts();
            if stop.load(Ordering::SeqCst) || attempts.closed {
                return Err(stopped());
            }
            self.with_store(|store| store.find(id).map(|_| ()).ok_or_else(forgotten))?;
            let next = start()?;
            attempts.current = None;
            self.replace(Some(next))
        };
        end(previous);
        Ok(())
    }

    fn replace(&self, next: Option<Active>) -> Option<Active> {
        let mut active = self.active.write().unwrap_or_else(PoisonError::into_inner);
        if let Some(previous) = &*active {
            previous.shown.store(false, Ordering::SeqCst);
        }
        if let Some(next) = &next {
            next.shown.store(true, Ordering::SeqCst);
        }
        std::mem::replace(&mut *active, next)
    }

    /// Show this computer, ending any attempt to show another machine.
    fn leave(&self, closed: bool) {
        let previous = {
            let mut attempts = self.attempts();
            attempts.end();
            attempts.closed |= closed;
            self.replace(None)
        };
        end(previous);
    }

    fn remove(&self, id: &str) -> Result<(), String> {
        self.hide_after(id, || self.with_store(|store| store.remove(id)))
    }

    /// Show this computer when the window shows machine `id`, and end any
    /// attempt to connect to it.
    fn hide(&self, id: &str) {
        self.hide_after::<()>(id, || Ok(())).ok();
    }

    /// `act` runs first and under the same lock; its failure changes nothing.
    fn hide_after<T>(&self, id: &str, act: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        let (done, previous) = {
            let mut attempts = self.attempts();
            let done = act()?;
            if attempts.current.as_ref().is_some_and(|current| current.machine == id) {
                attempts.end();
            }
            let shown = self.active.read().unwrap_or_else(PoisonError::into_inner).as_ref().is_some_and(|active| active.id == id);
            (done, if shown { self.replace(None) } else { None })
        };
        end(previous);
        Ok(done)
    }

    fn fly(&self, id: &str) -> Result<FlyMachine, String> {
        let machine = self.with_store(|store| store.find(id).cloned().ok_or_else(forgotten))?;
        machine.fly.ok_or_else(|| format!("Bridge did not make {}, so it cannot do that.", machine.name))
    }

    /// Take a machine off the list. One on Fly.io costs money until it is
    /// deleted there, so it is not only forgotten.
    fn forget(&self, id: &str) -> Result<(), String> {
        if self.fly(id).is_ok() {
            return Err("This machine is on your Fly.io account. Delete it under Fly.io machines.".into());
        }
        self.remove(id)
    }

    /// The attempt that made a machine is over.
    fn finish(&self, attempt: &str) {
        let mut attempts = self.attempts();
        if attempts.current.as_ref().is_some_and(|current| current.id == attempt) {
            attempts.current = None;
        }
    }

    pub fn shutdown(&self) {
        self.leave(true);
    }
}

/// Outside every lock: ending a connection waits for its thread.
fn end(previous: Option<Active>) {
    if let Some(previous) = previous {
        previous.runtime.shutdown();
    }
}

fn forgotten() -> String {
    "This machine is no longer in your list.".to_owned()
}

/// Whether the window shows another machine, so this computer's events must
/// not reach it.
pub fn elsewhere(app: &AppHandle) -> bool {
    app.try_state::<Machines>().is_some_and(|machines| machines.proxy().is_some())
}

/// The server build that belongs to this app.
fn build() -> Result<Build, String> {
    match std::env::var_os(ARCHIVES_ENV) {
        Some(folder) => folder_build(PathBuf::from(folder)),
        None => Ok(release_build(PROTOCOL_VERSION)),
    }
}

/// Servers are released once per protocol version, so any build of the app
/// finds the one it can talk to, however that build itself was shipped.
fn release_build(protocol: ProtocolVersion) -> Build {
    Build { version: format!("{}.{}", protocol.major, protocol.minor), source: Source::Release(RELEASE.to_owned()) }
}

/// Named after the files' sizes and times, so a rebuilt archive is a new
/// version.
fn folder_build(folder: PathBuf) -> Result<Build, String> {
    let read = || -> std::io::Result<u64> {
        let mut newest = 0;
        for entry in std::fs::read_dir(&folder)? {
            let entry = entry?;
            if entry.file_name().to_string_lossy().ends_with(".tar.gz") {
                let modified = entry.metadata()?.modified()?;
                newest = newest.max(modified.duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs());
            }
        }
        Ok(newest)
    };
    match read() {
        Ok(0) => Err(format!("{} holds no server archive.", folder.display())),
        Ok(newest) => Ok(Build { version: format!("local-{newest}"), source: Source::Folder(folder) }),
        Err(error) => Err(format!("Bridge could not read {}: {error}", folder.display())),
    }
}

/// Everything here waits for a process, a thread or a disk, so it stays off
/// the threads that serve the window.
async fn off_main<T: Send + 'static, E: From<String> + Send + 'static>(
    app: AppHandle,
    work: impl FnOnce(&AppHandle, &Machines) -> Result<T, E> + Send + 'static,
) -> Result<T, E> {
    tauri::async_runtime::spawn_blocking(move || work(&app, &app.state::<Machines>()))
        .await
        .unwrap_or_else(|error| Err(E::from(format!("Bridge could not finish that: {error}"))))
}

#[tauri::command]
async fn machines_state(app: AppHandle) -> Result<MachinesState, String> {
    off_main(app, |_, machines| machines.state()).await
}

#[tauri::command]
async fn machines_add(app: AppHandle, name: String, address: String) -> Result<Machine, String> {
    off_main(app, move |_, machines| machines.with_store(|store| store.add(&name, &address))).await
}

/// The hosts of this computer's SSH config that are not in the list yet.
#[tauri::command]
async fn machines_ssh_hosts(app: AppHandle) -> Result<Vec<SshHost>, String> {
    off_main(app, |_, machines| {
        let home = std::env::var_os("HOME").map(PathBuf::from).ok_or("Bridge could not find your home folder.")?;
        let config = Ssh::system().config.unwrap_or_else(|| home.join(".ssh/config"));
        machines.new_hosts(hosts::read(&config, &home))
    })
    .await
}

/// Forget a machine. Its server and its work stay as they are.
#[tauri::command]
async fn machines_remove(app: AppHandle, id: String) -> Result<MachinesState, String> {
    off_main(app, move |_, machines| {
        machines.forget(&id)?;
        machines.state()
    })
    .await
}

/// Show a machine in the window, setting it up when it is new. `update`
/// replaces the server running there, which ends the work it is doing.
#[tauri::command]
async fn machines_connect(app: AppHandle, id: String, update: bool, attempt: String) -> Result<MachinesState, MachineError> {
    off_main(app, move |app, machines| connect(app, machines, id, update, attempt)).await
}

fn connect(app: &AppHandle, machines: &Machines, id: String, update: bool, attempt: String) -> Result<MachinesState, MachineError> {
    let stop = machines.begin(attempt.clone(), id.clone())?;
    let _one = machines.connecting.lock().unwrap_or_else(PoisonError::into_inner);
    let machine = machines.with_store(|store| store.find(&id).cloned().ok_or_else(forgotten))?;
    let progress = progress(app, attempt);
    let mut ssh = Ssh::system();
    if let Some(fly) = &machine.fly {
        ssh.config = Some(fly::ssh_config_path(&machines.folder, fly));
        // Signed out of Fly.io, a machine that is on still works.
        if let Some(account) = bridge_core::fly_account::read() {
            fly::wake(&Fly::new(&account)?, fly, &stop, &progress)?;
        }
    }
    let mut link = Link::new(ssh, Target::parse(&machine.address)?, build()?, progress)?;
    let clients = link.open(update, &stop)?;
    machines.show(&stop, &id, || {
        let shown = Arc::new(AtomicBool::new(false));
        let source = crate::EventSource::Machine(shown.clone());
        let runtime = crate::run_daemon_client(app.clone(), link, clients, source).map_err(|error| error.to_string())?;
        Ok(Active { id: id.clone(), shown, runtime })
    })?;
    Ok(machines.state()?)
}

fn progress(app: &AppHandle, attempt: String) -> Box<dyn Fn(&str) + Send> {
    let app = app.clone();
    Box::new(move |text: &str| {
        if let Err(error) = app.emit(PROGRESS_EVENT, Progress { attempt: &attempt, text }) {
            eprintln!("bridge: could not show the connection progress: {error}");
        }
    })
}

fn fly() -> Result<Fly, String> {
    Fly::new(&bridge_core::fly_account::read().ok_or("Sign in to Fly.io first.")?)
}

/// The Fly.io organization Bridge is signed in to, if any.
#[tauri::command]
async fn machines_fly_account(app: AppHandle) -> Result<Option<String>, String> {
    off_main(app, |_, _| Ok(bridge_core::fly_account::read().map(|account| account.org))).await
}

#[tauri::command]
async fn machines_fly_sign_in(app: AppHandle, token: String) -> Result<String, String> {
    off_main(app, move |_, _| {
        let account = Fly::sign_in(&token)?;
        bridge_core::fly_account::save(&account).map_err(|error| error.to_string())?;
        Ok(account.org)
    })
    .await
}

/// Forget the token. Machines stay as they are.
#[tauri::command]
async fn machines_fly_sign_out(app: AppHandle) -> Result<(), String> {
    off_main(app, |_, _| bridge_core::fly_account::delete().map_err(|error| error.to_string())).await
}

#[tauri::command]
async fn machines_fly_create(app: AppHandle, name: String, region: String, size: Size, attempt: String) -> Result<Machine, String> {
    off_main(app, move |app, machines| {
        let api = fly()?;
        let stop = machines.begin(attempt.clone(), String::new())?;
        let made = fly::create(&api, machines, &Wish { name, region, size }, &stop, &progress(app, attempt.clone()));
        machines.finish(&attempt);
        made
    })
    .await
}

#[tauri::command]
async fn machines_fly_states(app: AppHandle) -> Result<Vec<FlyState>, String> {
    off_main(app, |_, machines| Ok(fly::states(&fly()?, machines.with_store(|store| Ok(store.all().to_vec()))?))).await
}

/// Turn a machine off. The work it is doing ends.
#[tauri::command]
async fn machines_fly_stop(app: AppHandle, id: String) -> Result<(), String> {
    off_main(app, move |_, machines| fly::turn_off(&fly()?, machines, &id)).await
}

/// Delete a machine with everything on it.
#[tauri::command]
async fn machines_fly_delete(app: AppHandle, id: String) -> Result<MachinesState, String> {
    off_main(app, move |_, machines| {
        fly::delete(&fly()?, machines, &id)?;
        machines.state()
    })
    .await
}

/// Stop one connection attempt, if it is still running.
#[tauri::command]
fn machines_cancel(app: AppHandle, attempt: String) {
    app.state::<Machines>().cancel(&attempt);
}

/// Show this computer again. The other machine keeps working.
#[tauri::command]
async fn machines_leave(app: AppHandle) -> Result<MachinesState, String> {
    off_main(app, |_, machines| {
        machines.leave(false);
        machines.state()
    })
    .await
}

/// Each command, once, for the handler and for the list that names them.
macro_rules! machine_commands {
    ($($command:ident),* $(,)?) => {
        pub const COMMANDS: &[&str] = &[$(stringify!($command)),*];

        /// Answered by this process, never by a server: which server to ask is
        /// what these decide.
        pub fn commands(invoke: tauri::ipc::Invoke<tauri::Wry>) -> bool {
            let handler: Box<dyn Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync> = Box::new(tauri::generate_handler![$($command),*]);
            handler(invoke)
        }
    };
}

machine_commands![
    machines_state,
    machines_ssh_hosts,
    machines_add,
    machines_remove,
    machines_connect,
    machines_cancel,
    machines_leave,
    machines_fly_account,
    machines_fly_sign_in,
    machines_fly_sign_out,
    machines_fly_create,
    machines_fly_states,
    machines_fly_stop,
    machines_fly_delete,
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_server_is_the_one_for_this_protocol() {
        let build = release_build(ProtocolVersion { major: 1, minor: 141 });
        assert_eq!(build, Build { version: "1.141".into(), source: Source::Release(RELEASE.into()) });
    }

    fn machines() -> (tempfile::TempDir, Machines, String) {
        let folder = tempfile::tempdir().unwrap();
        let machines = Machines::new(folder.path());
        let id = machines.with_store(|store| store.add("", "me@box")).unwrap().id;
        (folder, machines, id)
    }

    pub(super) fn active(id: &str) -> Active {
        let runtime = Arc::new(DaemonHostRuntime::idle());
        Active { id: id.to_owned(), shown: Arc::new(AtomicBool::new(false)), runtime }
    }

    #[test]
    fn a_connected_machine_is_shown_and_left() {
        let (_folder, machines, id) = machines();
        let stop = machines.begin("a".into(), id.clone()).unwrap();
        let next = active(&id);
        let shown = next.shown.clone();
        machines.show(&stop, &id, || Ok(next)).unwrap();
        assert!(shown.load(Ordering::SeqCst));
        assert_eq!(machines.state().unwrap().active, Some(id));
        machines.leave(false);
        assert!(!shown.load(Ordering::SeqCst), "its last events must not reach the window");
        assert_eq!(machines.state().unwrap().active, None);
    }

    #[test]
    fn a_cancelled_a_forgotten_and_a_quitting_attempt_show_nothing() {
        type End = fn(&Machines, &str);
        let ends: [End; 4] = [
            |machines, _| machines.cancel("a"),
            |machines, id| machines.remove(id).unwrap(),
            |machines, _| machines.shutdown(),
            |machines, id| assert!(machines.begin("b".into(), id.to_owned()).is_ok()),
        ];
        for end in ends {
            let (_folder, machines, id) = machines();
            let stop = machines.begin("a".into(), id.clone()).unwrap();
            end(&machines, &id);
            assert!(machines.show(&stop, &id, || panic!("must not start")).is_err());
            assert_eq!(machines.state().unwrap().active, None);
        }
    }

    #[test]
    fn a_late_cancel_leaves_the_next_attempt_alone_and_quitting_is_final() {
        let (_folder, machines, id) = machines();
        machines.begin("a".into(), id.clone()).unwrap();
        let stop = machines.begin("b".into(), id.clone()).unwrap();
        machines.cancel("a");
        assert!(!stop.load(Ordering::SeqCst));
        machines.shutdown();
        assert!(stop.load(Ordering::SeqCst));
        assert!(machines.begin("c".into(), id).is_err());
    }

    #[test]
    fn a_cancel_that_overtakes_its_start_still_counts() {
        let (_folder, machines, id) = machines();
        machines.cancel("a");
        assert!(machines.begin("a".into(), id.clone()).is_err());
        assert!(machines.begin("b".into(), id).is_ok());
    }

    #[test]
    fn forgetting_the_machine_in_the_window_leaves_it() {
        let (_folder, machines, id) = machines();
        let stop = machines.begin("a".into(), id.clone()).unwrap();
        machines.show(&stop, &id, || Ok(active(&id))).unwrap();
        machines.remove(&id).unwrap();
        let state = machines.state().unwrap();
        assert!(state.active.is_none() && state.machines.is_empty());
    }

    #[test]
    fn a_host_already_added_is_not_offered_again() {
        let (_folder, machines, _) = machines();
        machines.with_store(|store| store.add("My box", "ssh devbox")).unwrap();
        let host = |name: &str| SshHost { name: name.into(), host_name: None };
        assert_eq!(machines.new_hosts(vec![host("devbox"), host("spare")]).unwrap(), [host("spare")]);
    }

    #[test]
    fn a_folder_without_archives_is_an_error() {
        let folder = tempfile::tempdir().unwrap();
        assert!(folder_build(folder.path().to_owned()).is_err());
        std::fs::write(folder.path().join("bridge-server-linux-x64.tar.gz"), "x").unwrap();
        assert!(folder_build(folder.path().to_owned()).unwrap().version.starts_with("local-"));
    }
}
