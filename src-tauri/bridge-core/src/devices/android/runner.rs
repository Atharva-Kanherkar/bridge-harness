//! Running `adb` with a deadline and an output limit.

use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::devices::{DeviceError, Result};

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_OUTPUT_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CommandOutput {
    pub stdout: String,
    pub stderr: String,
    pub code: i32,
}

impl CommandOutput {
    fn failure(message: impl Into<String>) -> Self {
        Self { stdout: String::new(), stderr: message.into(), code: 1 }
    }

    /// A nonzero exit is data until a caller needs the action to have worked.
    pub fn ensure_ok(self, label: &str) -> Result<Self> {
        if self.code == 0 {
            return Ok(self);
        }
        let detail = if self.stderr.trim().is_empty() { self.stdout.trim() } else { self.stderr.trim() };
        Err(DeviceError::failed(format!("{label} failed: {}", if detail.is_empty() { "unknown error" } else { detail })))
    }

    /// Some device commands report a failure as an `ERROR:` line and exit 0.
    pub fn ensure_no_error_line(self, label: &str) -> Result<Self> {
        let output = self.ensure_ok(label)?;
        let error = output.stdout.lines().chain(output.stderr.lines()).map(str::trim).find(|line| line.get(..6).is_some_and(|head| head.eq_ignore_ascii_case("error:")));
        match error {
            Some(line) => Err(DeviceError::failed(format!("{label} failed: {line}"))),
            None => Ok(output),
        }
    }
}

pub trait Runner: Send + Sync {
    fn run(&self, program: &Path, args: &[String], timeout: Duration) -> CommandOutput;
}

pub struct ProcessRunner;

impl Runner for ProcessRunner {
    fn run(&self, program: &Path, args: &[String], timeout: Duration) -> CommandOutput {
        let spawned = Command::new(program).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn();
        let mut child = match spawned {
            Ok(child) => child,
            Err(error) => return CommandOutput::failure(error.to_string()),
        };
        // `adb` can leave its server holding these pipes, so the readers are
        // never joined without a deadline.
        let stdout = read_pipe(child.stdout.take());
        let stderr = read_pipe(child.stderr.take());
        let deadline = Instant::now() + timeout;
        let code = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status.code().unwrap_or(1),
                Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
                Ok(None) => {
                    child.kill().ok();
                    child.wait().ok();
                    return CommandOutput::failure(format!("timed out after {} s", timeout.as_secs()));
                }
                Err(error) => return CommandOutput::failure(error.to_string()),
            }
        };
        let collect = |pipe: std::sync::mpsc::Receiver<Vec<u8>>| pipe.recv_timeout(Duration::from_secs(5)).ok();
        match (collect(stdout), collect(stderr)) {
            (Some(out), Some(_)) if out.len() as u64 > MAX_OUTPUT_BYTES => CommandOutput::failure("output too large"),
            (Some(out), Some(err)) => CommandOutput { stdout: String::from_utf8_lossy(&out).into_owned(), stderr: String::from_utf8_lossy(&err).into_owned(), code },
            _ => CommandOutput::failure("output did not close"),
        }
    }
}

fn read_pipe(pipe: Option<impl Read + Send + 'static>) -> std::sync::mpsc::Receiver<Vec<u8>> {
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(pipe) = pipe {
            pipe.take(MAX_OUTPUT_BYTES + 1).read_to_end(&mut bytes).ok();
        }
        send.send(bytes).ok();
    });
    receive
}

/// `adb -s <serial> <args>`.
pub fn on_device<S: AsRef<str>>(serial: &str, args: &[S]) -> Vec<String> {
    ["-s", serial].into_iter().chain(args.iter().map(AsRef::as_ref)).map(str::to_owned).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sh(script: &str, timeout: Duration) -> CommandOutput {
        ProcessRunner.run(Path::new("/bin/sh"), &["-c".into(), script.into()], timeout)
    }

    #[test]
    fn captures_output_and_exit_code() {
        let output = sh("echo out; echo err >&2; exit 3", DEFAULT_TIMEOUT);
        assert_eq!((output.stdout.as_str(), output.stderr.as_str(), output.code), ("out\n", "err\n", 3));
        assert_eq!(output.ensure_ok("adb tap").unwrap_err().message, "adb tap failed: err");
    }

    #[test]
    fn a_stuck_command_is_stopped() {
        let started = Instant::now();
        let output = sh("exec sleep 30", Duration::from_millis(100));
        assert!(output.code != 0 && output.stderr.contains("timed out"));
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn an_error_line_fails_a_zero_exit() {
        let output = CommandOutput { stdout: "Starting\nError: Activity class does not exist.\n".into(), ..Default::default() };
        assert_eq!(output.ensure_no_error_line("adb launch").unwrap_err().message, "adb launch failed: Error: Activity class does not exist.");
    }
}
