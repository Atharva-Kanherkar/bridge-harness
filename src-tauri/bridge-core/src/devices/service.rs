//! The devices this core has open, for the pane and for agents alike.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use super::android::runner::{on_device, ProcessRunner, Runner, DEFAULT_TIMEOUT};
use super::android::sdk::{self, AndroidSdk};
use super::android::{apps, boot, input as adb_input, inventory, logcat, ui_tree};
use super::scrcpy::{input, server, session::Session};
use super::{stream, Device, DeviceError, DeviceErrorCode, Point, Result, ScreenSize};

/// How long an unwatched device keeps streaming after its last use.
const IDLE_LIMIT: Duration = Duration::from_secs(300);
const KEPT_SCREENSHOTS: usize = 20;

pub struct Devices {
    runner: Arc<dyn Runner>,
    data_dir: PathBuf,
    sessions: Arc<Mutex<HashMap<String, Arc<Session>>>>,
    /// One boot or start at a time per device: a second launch of a booting
    /// AVD exits on its lock.
    opening: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

/// An open device and where its video is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenDevice {
    pub serial: String,
    pub stream_url: String,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Devices {
    pub fn new(data_dir: &Path) -> Self {
        Self { runner: Arc::new(ProcessRunner), data_dir: data_dir.join("devices"), sessions: Arc::default(), opening: Mutex::default() }
    }

    pub fn list(&self) -> Result<Vec<Device>> {
        inventory::list(&*self.runner, &sdk::discover()?)
    }

    /// Boot if needed, start the stream if needed, and offer one viewer its video.
    pub fn open(&self, device: &str) -> Result<OpenDevice> {
        let session = self.session(device)?;
        let (runner, sdk) = (self.runner.clone(), sdk::discover()?);
        let turn = Box::new(move |session: &Session| {
            let wide = session.size().is_some_and(|size| size.width > size.height);
            adb_input::rotate(&*runner, &sdk, session.serial(), if wide { "portrait" } else { "landscape_left" }).ok();
        });
        Ok(OpenDevice { serial: session.serial().to_owned(), stream_url: stream::offer(session, turn)? })
    }

    /// The live session of `device`, booting and starting it when needed.
    pub fn session(&self, device: &str) -> Result<Arc<Session>> {
        if let Some(session) = self.live(device) {
            return Ok(session);
        }
        let gate = lock(&self.opening).entry(device.to_owned()).or_default().clone();
        let _one = lock(&gate);
        let sdk = sdk::discover()?;
        let serial = boot::ensure_booted(&*self.runner, &sdk, device, &boot::launch_emulator, boot::BOOT_TIMEOUT, boot::POLL_INTERVAL)?;
        // An AVD name and its serial are two names for one device.
        let gate = if serial == device { None } else { Some(lock(&self.opening).entry(serial.clone()).or_default().clone()) };
        let _same = gate.as_ref().map(|gate| lock(gate));
        if let Some(session) = self.live(&serial) {
            return Ok(session);
        }
        let jar = server::ensure(&self.data_dir)?;
        let session = Session::start(self.runner.clone(), &sdk, &serial, &jar)?;
        lock(&self.sessions).insert(serial, session.clone());
        self.close_when_idle(session.clone());
        Ok(session)
    }

    fn live(&self, serial: &str) -> Option<Arc<Session>> {
        let session = lock(&self.sessions).get(serial).filter(|session| session.is_open()).cloned()?;
        session.touch_used();
        Some(session)
    }

    fn close_when_idle(&self, session: Arc<Session>) {
        let sessions = Arc::downgrade(&self.sessions);
        std::thread::spawn(move || {
            while session.is_open() && !session.is_idle(IDLE_LIMIT) && sessions.strong_count() > 0 {
                std::thread::sleep(Duration::from_secs(5));
            }
            session.close();
            if let Some(sessions) = sessions.upgrade() {
                lock(&sessions).retain(|_, kept| !Arc::ptr_eq(kept, &session));
            }
        });
    }

    /// Stop streaming. The device stays on.
    pub fn close(&self, serial: &str) {
        let session = lock(&self.sessions).remove(serial);
        if let Some(session) = session {
            session.close();
        }
    }

    pub fn close_all(&self) {
        let sessions: Vec<_> = lock(&self.sessions).drain().collect();
        sessions.into_iter().for_each(|(_, session)| session.close());
    }

    /// Power off an emulator. A phone is the person's own and stays on.
    pub fn shut_down(&self, device: &str) -> Result<()> {
        let (sdk, serial) = self.running(device)?;
        if !serial.starts_with("emulator-") {
            return Err(DeviceError::new(DeviceErrorCode::Unsupported, "Bridge only shuts down emulators, not a connected phone."));
        }
        self.close(&serial);
        boot::power_off(&*self.runner, &sdk, &serial, boot::POWER_OFF_TIMEOUT, Duration::from_millis(500))
    }

    /// The serial of a running device, named by serial or AVD.
    fn running(&self, device: &str) -> Result<(AndroidSdk, String)> {
        let sdk = sdk::discover()?;
        if self.live(device).is_some() {
            return Ok((sdk, device.to_owned()));
        }
        let running = inventory::running(&*self.runner, &sdk)?;
        let serial = if running.iter().any(|found| found.serial == device) { Some(device.to_owned()) } else { inventory::serial_of_avd(&*self.runner, &sdk, device, &running) };
        let serial = serial.ok_or_else(|| DeviceError::new(DeviceErrorCode::NotFound, format!("\"{device}\" is not running. Open it first.")))?;
        Ok((sdk, serial))
    }

    /// Input goes over the live stream, or through adb without one.
    fn input(&self, device: &str, live: impl FnOnce(&Session) -> Result<bool>, adb: impl FnOnce(&AndroidSdk, &str) -> Result<()>) -> Result<()> {
        let (sdk, serial) = self.running(device)?;
        if let Some(session) = self.live(&serial) {
            if live(&session)? {
                return Ok(());
            }
        }
        adb(&sdk, &serial)
    }

    /// A tap for one point, a swipe through more.
    pub fn touch(&self, device: &str, points: &[Point]) -> Result<()> {
        self.input(device, |session| Ok(input::gesture(session, points)), |sdk, serial| {
            let size = adb_input::screen_size(&*self.runner, sdk, serial)?;
            adb_input::touch(&*self.runner, sdk, serial, points, size)
        })
    }

    pub fn type_text(&self, device: &str, text: &str) -> Result<()> {
        self.input(device, |session| input::type_text(session, text), |sdk, serial| adb_input::type_text(&*self.runner, sdk, serial, text))
    }

    pub fn press(&self, device: &str, button: &str) -> Result<()> {
        self.input(device, |session| input::press(session, button), |sdk, serial| adb_input::press(&*self.runner, sdk, serial, button))
    }

    pub fn rotate(&self, device: &str, orientation: &str) -> Result<()> {
        let (sdk, serial) = self.running(device)?;
        adb_input::rotate(&*self.runner, &sdk, &serial, orientation)
    }

    pub fn install(&self, device: &str, apk: &Path, reinstall: bool) -> Result<()> {
        let (sdk, serial) = self.running(device)?;
        apps::install(&*self.runner, &sdk, &serial, apk, reinstall)
    }

    pub fn launch(&self, device: &str, package: &str, activity: Option<&str>) -> Result<()> {
        let (sdk, serial) = self.running(device)?;
        apps::launch(&*self.runner, &sdk, &serial, package, activity)
    }

    pub fn set_permission(&self, device: &str, grant: bool, package: &str, permission: &str) -> Result<()> {
        let (sdk, serial) = self.running(device)?;
        apps::set_permission(&*self.runner, &sdk, &serial, grant, package, permission)
    }

    /// What is on the screen, and the screen's size as its bounds count it.
    pub fn ui_tree(&self, device: &str) -> Result<(ui_tree::Node, ScreenSize)> {
        let (sdk, serial) = self.running(device)?;
        let tree = ui_tree::read(&*self.runner, &sdk, &serial)?;
        let size = adb_input::screen_size(&*self.runner, &sdk, &serial)?;
        // `wm size` is the upright size. The stream knows how it is held.
        let wide = match self.live(&serial).and_then(|session| session.size()) {
            Some(shown) => shown.width > shown.height,
            None => tree.children.iter().filter_map(|node| node.bounds).any(|bounds| bounds.right > bounds.bottom && bounds.right > size.width as i32),
        };
        let turned = wide != (size.width > size.height);
        Ok((tree, if turned { ScreenSize { width: size.height, height: size.width } } else { size }))
    }

    pub fn logs(&self, device: &str, lines: u32) -> Result<Vec<logcat::LogEntry>> {
        let (sdk, serial) = self.running(device)?;
        logcat::read(&*self.runner, &sdk, &serial, lines)
    }

    /// A PNG of the screen, as a file. Only the newest few are kept.
    pub fn screenshot(&self, device: &str) -> Result<PathBuf> {
        let (sdk, serial) = self.running(device)?;
        let directory = self.data_dir.join("screenshots");
        std::fs::create_dir_all(&directory).map_err(|error| DeviceError::failed(format!("Could not save the screenshot: {error}")))?;
        // v7 ids sort by time.
        let name = format!("{}.png", uuid::Uuid::now_v7().simple());
        let (remote, local) = (format!("/data/local/tmp/bridge-{name}"), directory.join(&name));
        let run = |args: &[&str], label: &str| self.runner.run(&sdk.adb, &on_device(&serial, args), DEFAULT_TIMEOUT).ensure_ok(label);
        let taken = run(&["shell", "screencap", "-p", &remote], "adb screenshot").and_then(|_| run(&["pull", &remote, &local.to_string_lossy()], "adb pull"));
        run(&["shell", "rm", "-f", &remote], "adb rm").ok();
        taken?;
        let mut kept: Vec<_> = std::fs::read_dir(&directory).into_iter().flatten().flatten().map(|entry| entry.path()).filter(|path| path.extension().is_some_and(|kind| kind == "png")).collect();
        kept.sort();
        for old in kept.iter().rev().skip(KEPT_SCREENSHOTS) {
            std::fs::remove_file(old).ok();
        }
        Ok(local)
    }
}

impl Drop for Devices {
    fn drop(&mut self) {
        self.close_all();
    }
}
