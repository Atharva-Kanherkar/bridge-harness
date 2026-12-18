//! Booting an AVD and waiting for it.

use std::collections::{HashSet, VecDeque};
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::inventory;
use super::runner::{on_device, Runner, DEFAULT_TIMEOUT};
use super::sdk::AndroidSdk;
use crate::devices::{DeviceError, DeviceErrorCode, Result};

pub const BOOT_TIMEOUT: Duration = Duration::from_secs(180);
/// Within the 60 s an agent's tool call may take.
pub const POWER_OFF_TIMEOUT: Duration = Duration::from_secs(40);
pub const POLL_INTERVAL: Duration = Duration::from_secs(2);
const DETAIL_LINES: usize = 3;
/// adb lists a new emulator about 1.5 s after launch, so an empty listing
/// proves no other instance is booting only after this many polls.
const REGISTRATION_POLLS: usize = 2;

/// A launch that can report why it ended.
pub trait Launch {
    /// The reason, once the launch failed.
    fn failure(&mut self) -> Option<String>;
}

pub type Launcher<'a> = &'a dyn Fn(&Path, &str) -> Result<Box<dyn Launch>>;

/// The serial of `device`, booting it first when it is a stopped AVD.
pub fn ensure_booted(runner: &dyn Runner, sdk: &AndroidSdk, device: &str, launcher: Launcher<'_>, timeout: Duration, poll: Duration) -> Result<String> {
    let running = inventory::running(runner, sdk)?;
    if running.iter().any(|found| found.serial == device) {
        return Ok(device.to_owned());
    }
    if let Some(serial) = inventory::serial_of_avd(runner, sdk, device, &running) {
        return Ok(serial);
    }
    // Reject a stale serial here rather than launch it and wait out the boot.
    let emulator = sdk.emulator.as_ref().filter(|_| inventory::avds(runner, sdk).iter().any(|avd| avd == device));
    let Some(emulator) = emulator else {
        return Err(DeviceError::new(DeviceErrorCode::NotFound, format!("\"{device}\" is not a running device or a known virtual device.")));
    };
    let known: HashSet<String> = running.into_iter().map(|found| found.serial).collect();
    let mut launch = launcher(emulator, device)?;
    let deadline = Instant::now() + timeout;
    let mut polls = 0;
    while Instant::now() < deadline {
        // Read before polling, so an instance that appeared as ours ended is still seen.
        let failure = launch.failure();
        let listed = inventory::all(runner, sdk);
        let fresh: Vec<_> = listed.iter().flatten().filter(|found| found.is_emulator && !known.contains(&found.serial)).cloned().collect();
        if let Some(serial) = inventory::serial_of_avd(runner, sdk, device, &fresh) {
            let booted = runner.run(&sdk.adb, &on_device(&serial, &["shell", "getprop", "sys.boot_completed"]), DEFAULT_TIMEOUT);
            if booted.stdout.trim() == "1" {
                return Ok(serial);
            }
        } else if let (Some(detail), true) = (failure, listed.is_ok() && polls >= REGISTRATION_POLLS) {
            // Our launch exits on the AVD's lock when another instance is
            // booting, so fail only when adb shows none.
            return Err(DeviceError::new(DeviceErrorCode::HelperFailed, format!("\"{device}\" stopped before it finished booting: {detail}")));
        }
        polls += 1;
        std::thread::sleep(poll);
    }
    Err(DeviceError::new(DeviceErrorCode::HelperFailed, format!("\"{device}\" did not finish booting in time.")))
}

struct EmulatorLaunch {
    ended: Arc<Mutex<Option<String>>>,
    tail: Arc<Mutex<VecDeque<String>>>,
}

impl Launch for EmulatorLaunch {
    fn failure(&mut self) -> Option<String> {
        let reason = self.ended.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone()?;
        // The emulator prints its reason last.
        let tail = self.tail.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        Some(if tail.is_empty() { reason } else { tail.iter().cloned().collect::<Vec<_>>().join("\n") })
    }
}

/// Power off an emulator and wait until adb no longer lists it.
pub fn power_off(runner: &dyn Runner, sdk: &AndroidSdk, serial: &str, timeout: Duration, poll: Duration) -> Result<()> {
    // The console refuses without its token, as `KO: ...` with exit 0. Android
    // can still turn itself off.
    let killed = runner.run(&sdk.adb, &on_device(serial, &["emu", "kill"]), DEFAULT_TIMEOUT);
    if killed.code != 0 || killed.stdout.contains("KO:") {
        runner.run(&sdk.adb, &on_device(serial, &["shell", "reboot", "-p"]), DEFAULT_TIMEOUT);
    }
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if inventory::all(runner, sdk).is_ok_and(|listed| listed.iter().all(|found| found.serial != serial)) {
            return Ok(());
        }
        std::thread::sleep(poll);
    }
    Err(DeviceError::failed("The emulator did not shut down. Try again."))
}

/// Start the emulator without a window, in its own process group so it
/// outlives Bridge. Its output is drained for its whole life: a full pipe
/// would block it.
pub fn launch_emulator(emulator: &Path, avd: &str) -> Result<Box<dyn Launch>> {
    use std::os::unix::process::CommandExt;
    let mut child = Command::new(emulator)
        .args(["-avd", avd, "-no-window"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .spawn()
        .map_err(|error| DeviceError::new(DeviceErrorCode::HelperFailed, format!("Could not start the emulator: {error}")))?;
    let launch = EmulatorLaunch { ended: Arc::default(), tail: Arc::default() };
    for pipe in [child.stdout.take().map(|pipe| Box::new(pipe) as Box<dyn Read + Send>), child.stderr.take().map(|pipe| Box::new(pipe) as Box<dyn Read + Send>)].into_iter().flatten() {
        let tail = launch.tail.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(pipe).split(b'\n').map_while(std::result::Result::ok) {
                let line = String::from_utf8_lossy(&line).split_whitespace().collect::<Vec<_>>().join(" ");
                if line.is_empty() {
                    continue;
                }
                let mut tail = tail.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                if tail.len() == DETAIL_LINES {
                    tail.pop_front();
                }
                tail.push_back(line);
            }
        });
    }
    let ended = launch.ended.clone();
    std::thread::spawn(move || {
        // A clean exit may be a launcher handing off to qemu, so only a
        // failed one ends the wait.
        if let Ok(status) = child.wait() {
            if !status.success() {
                *ended.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(status.to_string());
            }
        }
    });
    Ok(Box::new(launch))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::devices::android::fake::{ok, sdk, FakeRunner};
    use crate::devices::android::runner::CommandOutput;

    struct Fake(Option<String>);
    impl Launch for Fake {
        fn failure(&mut self) -> Option<String> {
            self.0.clone()
        }
    }

    /// An adb whose emulator shows up at listing `appears` and is booted one later.
    fn booting(appears: usize) -> FakeRunner {
        let listings = AtomicUsize::new(0);
        FakeRunner::new(move |args| match args.last().map(String::as_str) {
            Some("-l") => {
                let seen = listings.fetch_add(1, Ordering::SeqCst) + 1;
                ok(if seen >= appears { "emulator-5554 device\n" } else { "List of devices attached\n" })
            }
            Some("name") => ok("Pixel\nOK\n"),
            Some("-list-avds") => ok("Pixel\n"),
            Some("sys.boot_completed") => ok(if listings.load(Ordering::SeqCst) > appears { "1\n" } else { "\n" }),
            _ => CommandOutput::default(),
        })
    }

    fn boot(runner: &FakeRunner, device: &str, failure: Option<&str>) -> (Result<String>, usize) {
        let launches = AtomicUsize::new(0);
        let launcher = |_: &Path, _: &str| -> Result<Box<dyn Launch>> {
            launches.fetch_add(1, Ordering::SeqCst);
            Ok(Box::new(Fake(failure.map(str::to_owned))))
        };
        let result = ensure_booted(runner, &sdk(), device, &launcher, Duration::from_millis(400), Duration::from_millis(1));
        (result, launches.load(Ordering::SeqCst))
    }

    #[test]
    fn waits_for_boot_to_complete() {
        let (serial, launches) = boot(&booting(3), "Pixel", None);
        assert_eq!((serial.unwrap().as_str(), launches), ("emulator-5554", 1));
    }

    #[test]
    fn a_running_device_is_not_launched_again() {
        assert_eq!(boot(&booting(1), "Pixel", None), (Ok("emulator-5554".into()), 0));
        assert_eq!(boot(&booting(1), "emulator-5554", None), (Ok("emulator-5554".into()), 0));
    }

    #[test]
    fn an_unknown_device_fails_at_once() {
        let (result, launches) = boot(&booting(99), "emulator-9999", None);
        assert_eq!((result.unwrap_err().code, launches), (DeviceErrorCode::NotFound, 0));
    }

    #[test]
    fn a_failed_launch_reports_why() {
        let (result, _) = boot(&booting(9999), "Pixel", Some("FATAL | Cannot find AVD system path"));
        assert!(result.unwrap_err().message.contains("Cannot find AVD system path"));
    }

    #[test]
    fn a_launch_that_lost_the_lock_still_finds_the_other_instance() {
        assert_eq!(boot(&booting(3), "Pixel", Some("another instance is running")).0, Ok("emulator-5554".into()));
    }

    /// An emulator whose console and whose own power-off may each not work.
    fn powering_off(console: &'static str, off: &'static str) -> (Result<()>, Vec<Vec<String>>) {
        let gone = AtomicUsize::new(0);
        let runner = FakeRunner::new(move |args| match args.last().map(String::as_str) {
            Some("kill") => {
                gone.fetch_add(usize::from(console.starts_with("OK")), Ordering::SeqCst);
                ok(console)
            }
            Some("-p") => {
                gone.fetch_add(usize::from(off.is_empty()), Ordering::SeqCst);
                ok(off)
            }
            _ => ok(if gone.load(Ordering::SeqCst) > 0 { "List of devices attached\n" } else { "emulator-5554 device\n" }),
        });
        let result = power_off(&runner, &sdk(), "emulator-5554", Duration::from_millis(50), Duration::from_millis(1));
        let calls = runner.calls.lock().unwrap().clone();
        (result, calls)
    }

    #[test]
    fn a_refused_console_falls_back_to_android() {
        let (result, calls) = powering_off("OK: killing emulator, bye bye", "");
        assert!(result.is_ok() && !calls.iter().any(|call| call.ends_with(&["-p".into()])), "{calls:?}");
        assert_eq!(powering_off("KO: unknown command, try 'help'", "").0, Ok(()));
    }

    #[test]
    fn an_emulator_that_stays_on_is_an_error() {
        assert!(powering_off("KO: unknown command", "not permitted").0.unwrap_err().message.contains("did not shut down"));
    }
}
