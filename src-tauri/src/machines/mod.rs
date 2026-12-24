//! Working on another machine. The window shows one machine at a time: this
//! computer, or one reached over SSH that runs its own Bridge server. This
//! computer's server keeps running meanwhile, so its chats go on.

mod link;
mod ssh;
mod store;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError, RwLock};

use bridge_protocol::{ProtocolVersion, PROTOCOL_VERSION};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::daemon_host::DaemonProxy;
use crate::DaemonHostRuntime;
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
    running: Option<String>,
    runtime: Arc<DaemonHostRuntime>,
}

pub struct Machines {
    store: Mutex<Result<Store, String>>,
    active: RwLock<Option<Active>>,
    /// One connection attempt at a time; set to stop the one running.
    connecting: Mutex<()>,
    stop: Arc<AtomicBool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MachinesState {
    machines: Vec<Machine>,
    /// The machine in the window; `None` is this computer.
    active: Option<String>,
    /// This app brings a newer server than the active machine runs.
    update_available: bool,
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

impl Machines {
    pub fn new(data_dir: &Path) -> Machines {
        Machines {
            store: Mutex::new(Store::open(data_dir)),
            active: RwLock::new(None),
            connecting: Mutex::new(()),
            stop: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Where the window's calls go, when not to this computer.
    pub fn proxy(&self) -> Option<Arc<DaemonProxy>> {
        self.active.read().unwrap_or_else(PoisonError::into_inner).as_ref().map(|active| active.runtime.proxy.clone())
    }

    fn state(&self, wanted: Option<&str>) -> Result<MachinesState, String> {
        let machines = self.with_store(|store| Ok(store.all().to_vec()))?;
        let active = self.active.read().unwrap_or_else(PoisonError::into_inner);
        Ok(MachinesState {
            machines,
            update_available: active.as_ref().and_then(|active| active.running.as_deref()).zip(wanted).is_some_and(|(running, wanted)| newer(wanted, running)),
            active: active.as_ref().map(|active| active.id.clone()),
        })
    }

    fn with_store<T>(&self, act: impl FnOnce(&mut Store) -> Result<T, String>) -> Result<T, String> {
        match &mut *self.store.lock().unwrap_or_else(PoisonError::into_inner) {
            Ok(store) => act(store),
            Err(error) => Err(error.clone()),
        }
    }

    fn show(&self, next: Option<Active>) {
        let previous = std::mem::replace(&mut *self.active.write().unwrap_or_else(PoisonError::into_inner), next);
        // Outside the lock: ending a connection waits for its thread.
        if let Some(previous) = previous {
            previous.runtime.shutdown();
        }
    }

    pub fn shutdown(&self) {
        self.stop.store(true, Ordering::SeqCst);
        self.show(None);
    }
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

/// Whether installing `wanted` moves a machine forward. An older app must not
/// offer to replace a newer server, which it can already talk to.
fn newer(wanted: &str, running: &str) -> bool {
    let number = |version: &str| {
        let (major, minor) = version.split_once('.')?;
        Some((major.parse::<u32>().ok()?, minor.parse::<u32>().ok()?))
    };
    match (number(wanted), number(running)) {
        (Some(wanted), Some(running)) => wanted > running,
        _ => wanted != running,
    }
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

fn state_of(app: &AppHandle) -> Result<MachinesState, String> {
    let wanted = build().map(|build| build.version).ok();
    app.state::<Machines>().state(wanted.as_deref())
}

#[tauri::command(async)]
fn machines_state(app: AppHandle) -> Result<MachinesState, String> {
    state_of(&app)
}

#[tauri::command(async)]
fn machines_add(app: AppHandle, name: String, address: String) -> Result<Machine, String> {
    app.state::<Machines>().with_store(|store| store.add(&name, &address))
}

/// Forget a machine. Its server and its work stay as they are.
#[tauri::command(async)]
fn machines_remove(app: AppHandle, id: String) -> Result<MachinesState, String> {
    let machines = app.state::<Machines>();
    machines.with_store(|store| store.remove(&id))?;
    if machines.active.read().unwrap_or_else(PoisonError::into_inner).as_ref().is_some_and(|active| active.id == id) {
        machines.show(None);
    }
    state_of(&app)
}

/// Show a machine in the window, setting it up when it is new. `update`
/// replaces the server running there, which ends the work it is doing.
#[tauri::command(async)]
fn machines_connect(app: AppHandle, id: String, update: bool) -> Result<MachinesState, MachineError> {
    let machines = app.state::<Machines>();
    let Ok(_one) = machines.connecting.try_lock() else {
        return Err("Bridge is already connecting to a machine.".to_owned().into());
    };
    machines.stop.store(false, Ordering::SeqCst);
    let machine = machines.with_store(|store| store.find(&id).cloned().ok_or_else(|| "This machine is no longer in your list.".to_owned()))?;
    let progress_app = app.clone();
    let progress = Box::new(move |text: &str| {
        if let Err(error) = progress_app.emit(PROGRESS_EVENT, text) {
            eprintln!("bridge: could not show the connection progress: {error}");
        }
    });
    let mut link = Link::new(Ssh::system(), Target::parse(&machine.address)?, build()?, progress)?;
    let clients = link.open(update, &machines.stop)?;
    let running = link.running.clone();
    let runtime = crate::run_daemon_client(app.clone(), link, clients, |_| true).map_err(|error| error.to_string())?;
    machines.show(Some(Active { id, running, runtime }));
    Ok(state_of(&app)?)
}

/// Stop the connection attempt that is running, if any.
#[tauri::command]
fn machines_cancel(app: AppHandle) {
    app.state::<Machines>().stop.store(true, Ordering::SeqCst);
}

/// Show this computer again. The other machine keeps working.
#[tauri::command(async)]
fn machines_leave(app: AppHandle) -> Result<MachinesState, String> {
    app.state::<Machines>().show(None);
    state_of(&app)
}

pub const COMMANDS: &[&str] = &["machines_state", "machines_add", "machines_remove", "machines_connect", "machines_cancel", "machines_leave"];

/// Answered by this process, never by a server: which server to ask is
/// what these decide.
pub fn commands(invoke: tauri::ipc::Invoke<tauri::Wry>) -> bool {
    let handler: Box<dyn Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync> =
        Box::new(tauri::generate_handler![machines_state, machines_add, machines_remove, machines_connect, machines_cancel, machines_leave]);
    handler(invoke)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_server_is_the_one_for_this_protocol() {
        let build = release_build(ProtocolVersion { major: 1, minor: 141 });
        assert_eq!(build, Build { version: "1.141".into(), source: Source::Release(RELEASE.into()) });
    }

    #[test]
    fn only_a_newer_server_is_an_update() {
        assert!(newer("1.141", "1.99"));
        assert!(!newer("1.141", "1.141"));
        assert!(!newer("1.99", "1.141"));
        assert!(newer("local-2", "local-1"));
        assert!(newer("1.141", "local-1"));
    }

    #[test]
    fn a_folder_without_archives_is_an_error() {
        let folder = tempfile::tempdir().unwrap();
        assert!(folder_build(folder.path().to_owned()).is_err());
        std::fs::write(folder.path().join("bridge-server-linux-x64.tar.gz"), "x").unwrap();
        assert!(folder_build(folder.path().to_owned()).unwrap().version.starts_with("local-"));
    }
}
