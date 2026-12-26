//! A one-shot read of the device log.

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

use super::runner::{on_device, Runner, DEFAULT_TIMEOUT};
use super::sdk::AndroidSdk;
use crate::devices::Result;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub timestamp: Option<String>,
    pub pid: Option<u32>,
    pub tid: Option<u32>,
    pub level: Option<String>,
    pub tag: Option<String>,
    pub message: String,
}

pub fn parse_line(line: &str) -> LogEntry {
    // Only the first colon splits, so colons in a message survive.
    static LINE: LazyLock<Option<Regex>> =
        LazyLock::new(|| Regex::new(r"^(\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\s+(\d+)\s+(\d+)\s+([A-Z])\s+([^:]+):(.*)$").ok());
    let line = line.trim();
    let Some(found) = LINE.as_ref().and_then(|pattern| pattern.captures(line)) else { return LogEntry { message: line.into(), ..Default::default() } };
    LogEntry {
        timestamp: Some(found[1].into()),
        pid: found[2].parse().ok(),
        tid: found[3].parse().ok(),
        level: Some(found[4].into()),
        tag: Some(found[5].trim().into()),
        message: found[6].trim().into(),
    }
}

pub fn read(runner: &dyn Runner, sdk: &AndroidSdk, serial: &str, lines: u32) -> Result<Vec<LogEntry>> {
    let lines = lines.to_string();
    let output = runner.run(&sdk.adb, &on_device(serial, &["logcat", "-d", "-v", "threadtime", "-t", &lines]), DEFAULT_TIMEOUT).ensure_ok("adb logcat")?;
    Ok(output.stdout.lines().filter(|line| !line.trim().is_empty()).map(parse_line).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_process_and_thread_ids_distinct() {
        assert_eq!(parse_line("12-03 09:10:11.123  4312  4521 I Demo    : Ready: 2 items"), LogEntry {
            timestamp: Some("12-03 09:10:11.123".into()),
            pid: Some(4312),
            tid: Some(4521),
            level: Some("I".into()),
            tag: Some("Demo".into()),
            message: "Ready: 2 items".into(),
        });
        assert_eq!(parse_line("--------- beginning of main").message, "--------- beginning of main");
    }
}
