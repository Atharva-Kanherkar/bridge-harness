//! Installing, launching and permissions.

use std::path::Path;
use std::time::Duration;

use super::runner::{on_device, Runner, DEFAULT_TIMEOUT};
use super::sdk::AndroidSdk;
use super::shell_quote;
use crate::devices::{DeviceError, Result};

const INSTALL_TIMEOUT: Duration = Duration::from_secs(300);
const LAUNCHER: &str = "android.intent.category.LAUNCHER";

pub fn install(runner: &dyn Runner, sdk: &AndroidSdk, serial: &str, apk: &Path, reinstall: bool) -> Result<()> {
    let apk = apk.to_str().ok_or_else(|| DeviceError::failed("The APK path is not valid text."))?;
    let mut args = vec!["install"];
    if reinstall {
        args.push("-r");
    }
    args.push(apk);
    let output = runner.run(&sdk.adb, &on_device(serial, &args), INSTALL_TIMEOUT).ensure_ok("adb install")?;
    // adb install can exit 0 and print "Failure [...]".
    match output.stdout.lines().chain(output.stderr.lines()).map(str::trim).find(|line| line.starts_with("Failure") || line.starts_with("Error")) {
        Some(line) => Err(DeviceError::failed(format!("adb install failed: {line}"))),
        None => Ok(()),
    }
}

/// Launch as a tap on the app's icon does, or a named activity.
pub fn launch(runner: &dyn Runner, sdk: &AndroidSdk, serial: &str, package: &str, activity: Option<&str>) -> Result<()> {
    let component = match activity.map(str::trim).filter(|activity| !activity.is_empty()) {
        Some(activity) => {
            let quoted = shell_quote(&format!("{package}/{activity}"));
            return start(runner, sdk, serial, &["shell", "am", "start", "-n", &quoted]);
        }
        None => launcher_activity(runner, sdk, serial, package),
    };
    match component {
        // The launcher's own intent and flags, so a running app resumes.
        Some(component) => start(runner, sdk, serial, &["shell", "am", "start", "-a", "android.intent.action.MAIN", "-c", LAUNCHER, "--activity-reset-task-if-needed", "-n", &shell_quote(&component)]),
        // Only a fallback: monkey resets rotation.
        None => start(runner, sdk, serial, &["shell", "monkey", "-p", &shell_quote(package), "-c", LAUNCHER, "--pct-syskeys", "0", "1"]),
    }
}

fn start(runner: &dyn Runner, sdk: &AndroidSdk, serial: &str, args: &[&str]) -> Result<()> {
    // Older Android exits 0 after `am start` reports a failure.
    runner.run(&sdk.adb, &on_device(serial, args), DEFAULT_TIMEOUT).ensure_no_error_line("adb launch").map(|_| ())
}

/// `query-activities`, not `resolve-activity`: with two launcher activities
/// the latter returns the system chooser.
fn launcher_activity(runner: &dyn Runner, sdk: &AndroidSdk, serial: &str, package: &str) -> Option<String> {
    let args = ["shell", "cmd", "package", "query-activities", "--brief", "-a", "android.intent.action.MAIN", "-c", LAUNCHER, &shell_quote(package)];
    let output = runner.run(&sdk.adb, &on_device(serial, &args), Duration::from_secs(10));
    let prefix = format!("{package}/");
    output.stdout.lines().map(str::trim).find(|line| line.starts_with(&prefix)).map(str::to_owned)
}

pub fn set_permission(runner: &dyn Runner, sdk: &AndroidSdk, serial: &str, grant: bool, package: &str, permission: &str) -> Result<()> {
    let args = ["shell", "pm", if grant { "grant" } else { "revoke" }, &shell_quote(package), &shell_quote(permission)];
    runner.run(&sdk.adb, &on_device(serial, &args), DEFAULT_TIMEOUT).ensure_ok("adb permission").map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::devices::android::fake::{ok, sdk, FakeRunner};

    #[test]
    fn a_printed_failure_fails_the_install() {
        let runner = FakeRunner::new(|_| ok("Performing Streamed Install\nFailure [INSTALL_FAILED_OLDER_SDK]\n"));
        let error = install(&runner, &sdk(), "emulator-5554", Path::new("/a b.apk"), true).unwrap_err();
        assert_eq!(error.message, "adb install failed: Failure [INSTALL_FAILED_OLDER_SDK]");
        assert_eq!(runner.calls.lock().unwrap()[0], ["-s", "emulator-5554", "install", "-r", "/a b.apk"]);
    }

    #[test]
    fn launches_the_launcher_activity_quoted() {
        let runner = FakeRunner::new(|args| if args.iter().any(|arg| arg == "query-activities") { ok("2 activities found:\n  com.acme/.Main$Inner\n") } else { ok("Starting: Intent\n") });
        launch(&runner, &sdk(), "s", "com.acme", None).unwrap();
        assert_eq!(runner.calls.lock().unwrap()[1].last().unwrap(), "'com.acme/.Main$Inner'");
    }

    #[test]
    fn falls_back_to_monkey_and_quotes_a_hostile_name() {
        let runner = FakeRunner::new(|_| ok("No activities found\n"));
        launch(&runner, &sdk(), "s", "a'; reboot", None).unwrap();
        let calls = runner.calls.lock().unwrap();
        assert_eq!(calls[1][3..6], ["monkey", "-p", r"'a'\''; reboot'"]);
    }
}
