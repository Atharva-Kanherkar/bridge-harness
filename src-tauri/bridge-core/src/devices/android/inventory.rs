//! Running devices and stopped AVDs as one list.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::adb::{self, AdbDevice};
use super::runner::{on_device, Runner, DEFAULT_TIMEOUT};
use super::sdk::AndroidSdk;
use crate::devices::{Device, DeviceKind, DeviceState, Result};

/// Every adb state, including an emulator still booting. An error when adb
/// fails, so a failed census never reads as every device gone.
pub fn all(runner: &dyn Runner, sdk: &AndroidSdk) -> Result<Vec<AdbDevice>> {
    let output = runner.run(&sdk.adb, &["devices".into(), "-l".into()], DEFAULT_TIMEOUT).ensure_ok("adb devices")?;
    Ok(adb::parse_devices(&output.stdout))
}

pub fn running(runner: &dyn Runner, sdk: &AndroidSdk) -> Result<Vec<AdbDevice>> {
    Ok(all(runner, sdk)?.into_iter().filter(|device| device.state == "device").collect())
}

pub fn avds(runner: &dyn Runner, sdk: &AndroidSdk) -> Vec<String> {
    sdk.emulator.as_ref().map(|emulator| adb::parse_avds(&runner.run(emulator, &["-list-avds".into()], DEFAULT_TIMEOUT).stdout)).unwrap_or_default()
}

/// AVD names by serial.
fn avd_names(runner: &dyn Runner, sdk: &AndroidSdk, devices: &[AdbDevice]) -> HashMap<String, String> {
    devices
        .iter()
        .filter(|device| device.is_emulator)
        .filter_map(|device| {
            let ask = |args: &[&str]| {
                let output = runner.run(&sdk.adb, &on_device(&device.serial, args), Duration::from_secs(5));
                // adb appends an OK status after the name.
                output.stdout.lines().map(str::trim).find(|line| !line.is_empty() && *line != "OK").map(str::to_owned)
            };
            // The console refuses a process that cannot read its token file;
            // the device itself knows the name on newer images.
            let name = ask(&["emu", "avd", "name"]).or_else(|| ask(&["shell", "getprop", "ro.boot.qemu.avd_name"]))?;
            Some((device.serial.clone(), name))
        })
        .collect()
}

pub fn serial_of_avd(runner: &dyn Runner, sdk: &AndroidSdk, avd: &str, devices: &[AdbDevice]) -> Option<String> {
    avd_names(runner, sdk, devices).into_iter().find(|(_, name)| name == avd).map(|(serial, _)| serial)
}

pub fn list(runner: &dyn Runner, sdk: &AndroidSdk) -> Result<Vec<Device>> {
    let (running, waiting): (Vec<_>, Vec<_>) = all(runner, sdk)?.into_iter().filter(|device| matches!(device.state.as_str(), "device" | "unauthorized")).partition(|device| device.state == "device");
    let names = avd_names(runner, sdk, &running);
    let mut devices: Vec<Device> = running
        .into_iter()
        .map(|device| {
            let (os_version, api_level) = running_version(runner, sdk, &device.serial);
            Device {
                name: names.get(&device.serial).cloned().or(device.model).unwrap_or_else(|| device.serial.clone()),
                id: device.serial,
                state: DeviceState::Booted,
                kind: if device.is_emulator { DeviceKind::Emulator } else { DeviceKind::Physical },
                os_version,
                api_level,
            }
        })
        .collect();
    devices.extend(waiting.into_iter().filter(|device| !device.is_emulator).map(|device| Device {
        name: device.model.unwrap_or_else(|| "Phone".into()),
        id: device.serial,
        state: DeviceState::Unauthorized,
        kind: DeviceKind::Physical,
        os_version: None,
        api_level: None,
    }));
    let booted: Vec<&String> = names.values().collect();
    devices.extend(avds(runner, sdk).into_iter().filter(|avd| !booted.contains(&avd)).map(|avd| Device {
        api_level: avd_home().and_then(|home| stopped_api_level(&home, &avd)),
        id: avd.clone(),
        name: avd,
        state: DeviceState::Shutdown,
        kind: DeviceKind::Avd,
        os_version: None,
    }));
    Ok(devices)
}

fn running_version(runner: &dyn Runner, sdk: &AndroidSdk, serial: &str) -> (Option<String>, Option<String>) {
    let output = runner.run(&sdk.adb, &on_device(serial, &["shell", "getprop"]), Duration::from_secs(5));
    let property = |key: &str| {
        let prefix = format!("[{key}]: [");
        output.stdout.lines().find_map(|line| line.trim().strip_prefix(prefix.as_str())?.strip_suffix(']').map(str::to_owned)).filter(|value| !value.is_empty())
    };
    (property("ro.build.version.release"), property("ro.build.version.sdk"))
}

fn avd_home() -> Option<PathBuf> {
    let env = |key: &str| std::env::var_os(key).filter(|value| !value.is_empty()).map(PathBuf::from);
    env("ANDROID_AVD_HOME").or_else(|| {
        env("ANDROID_USER_HOME").or_else(|| env("ANDROID_EMULATOR_HOME")).or_else(|| Some(env("HOME")?.join(".android"))).map(|home| home.join("avd"))
    })
}

/// The API level in an AVD's `image.sysdir.1`, such as `android-35`.
fn stopped_api_level(home: &Path, avd: &str) -> Option<String> {
    if avd.contains(['/', '\\']) {
        return None;
    }
    let value = |text: &str, key: &str| text.lines().find_map(|line| line.split_once('=').filter(|(name, _)| name.trim() == key).map(|(_, value)| value.trim().to_owned()));
    let configured = std::fs::read_to_string(home.join(format!("{avd}.ini"))).ok().and_then(|ini| value(&ini, "path")).map(PathBuf::from).filter(|path| path.is_absolute());
    let config = std::fs::read_to_string(configured.unwrap_or_else(|| home.join(format!("{avd}.avd"))).join("config.ini")).ok()?;
    value(&config, "image.sysdir.1")?.split(['/', '\\']).find_map(|part| part.strip_prefix("android-").map(str::to_owned))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::devices::android::fake::{ok, sdk, FakeRunner};
    use crate::devices::android::runner::CommandOutput;

    #[test]
    fn a_running_avd_is_listed_once_under_its_name() {
        let runner = FakeRunner::new(|args| match args.last().map(String::as_str) {
            Some("-l") => ok("List of devices attached\nemulator-5554 device model:sdk_gphone64\nR5CT device model:Galaxy_S24\nPIXEL unauthorized\nemulator-5556 offline\n"),
            Some("name") => ok("Pixel_8\r\nOK\r\n"),
            Some("-list-avds") => ok("Pixel_8\nno-such-avd-on-this-mac\n"),
            Some("getprop") => ok("[ro.build.version.release]: [15]\n[ro.build.version.sdk]: [35]\n"),
            _ => CommandOutput::default(),
        });
        let devices = list(&runner, &sdk()).unwrap();
        let seen: Vec<_> = devices.iter().map(|device| (device.id.as_str(), device.name.as_str(), device.kind)).collect();
        assert_eq!(seen, [
            ("emulator-5554", "Pixel_8", DeviceKind::Emulator),
            ("R5CT", "Galaxy_S24", DeviceKind::Physical),
            ("PIXEL", "Phone", DeviceKind::Physical),
            ("no-such-avd-on-this-mac", "no-such-avd-on-this-mac", DeviceKind::Avd),
        ]);
        assert_eq!((devices[0].os_version.as_deref(), devices[0].api_level.as_deref()), (Some("15"), Some("35")));
    }

    #[test]
    fn an_emulator_whose_console_is_locked_still_has_its_name() {
        let runner = FakeRunner::new(|args| match args.last().map(String::as_str) {
            Some("name") => CommandOutput { stderr: "unauthorized".into(), code: 1, ..Default::default() },
            Some("ro.boot.qemu.avd_name") => ok("Pixel_8\n"),
            _ => CommandOutput::default(),
        });
        let devices = adb::parse_devices("emulator-5554 device model:sdk_gphone64\n");
        assert_eq!(serial_of_avd(&runner, &sdk(), "Pixel_8", &devices).as_deref(), Some("emulator-5554"));
    }

    #[test]
    fn a_failed_adb_is_an_error_not_an_empty_list() {
        let runner = FakeRunner::new(|_| CommandOutput { stderr: "cannot connect to daemon".into(), code: 1, ..Default::default() });
        assert!(list(&runner, &sdk()).unwrap_err().message.contains("cannot connect to daemon"));
    }

    #[test]
    fn a_stopped_avd_names_its_api_level() {
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir(home.path().join("Pixel.avd")).unwrap();
        std::fs::write(home.path().join("Pixel.avd/config.ini"), "hw.ramSize=2048\nimage.sysdir.1 = system-images/android-35/google_apis/arm64-v8a/\n").unwrap();
        assert_eq!(stopped_api_level(home.path(), "Pixel").as_deref(), Some("35"));
        assert_eq!(stopped_api_level(home.path(), "../Pixel"), None);
    }
}
