//! Google Antigravity quota, read only through the official `agy usage`
//! subcommand (agy 1.5.22 and later). Bridge never reads, forwards or reuses
//! Antigravity's OAuth tokens and never calls Google's endpoints itself: the
//! person's own CLI asks, exactly as `agy usage` in a terminal would, and no
//! conversation is started.
use super::*;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(30);
const OUTPUT_LIMIT: u64 = 256 * 1024;
/// The first release with `agy usage`.
const MINIMUM_VERSION: &str = "1.5.22";
const NOT_INSTALLED: &str = "Install the Antigravity CLI (agy) and sign in to see Antigravity limits.";

pub(super) fn read() -> Result<AccountUsage, String> {
    let candidates = candidates();
    if candidates.is_empty() {
        return Err(NOT_INSTALLED.into());
    }
    let mut outdated = None;
    for binary in candidates {
        match run(&binary)? {
            Run::Report(text) => return parse(&text, chrono::Utc::now().timestamp()),
            Run::NoUsageCommand => outdated = outdated.or(Some(binary)),
        }
    }
    let version = outdated
        .as_deref()
        .and_then(crate::binary::version_at)
        .map(|version| format!(" {version}"))
        .unwrap_or_default();
    Err(format!(
        "Antigravity CLI{version} cannot report usage. Update it to {MINIMUM_VERSION} or later with agy update, or install it from antigravity.google/cli."
    ))
}

/// Every distinct `agy` on this Mac, the one on `PATH` first. An older copy
/// (such as the helper inside an app bundle that cannot update itself) is
/// skipped for a newer one rather than reported as the answer.
fn candidates() -> Vec<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let mut found: Vec<PathBuf> = Vec::new();
    let mut push = |path: PathBuf| {
        let real = path.canonicalize().unwrap_or_else(|_| path.clone());
        if crate::binary::is_executable(&path) && !found.iter().any(|seen| seen.canonicalize().unwrap_or_else(|_| seen.clone()) == real) {
            found.push(path);
        }
    };
    if let Some(path) = crate::binary::resolve("agy") {
        push(path);
    }
    if let Some(home) = &home {
        push(home.join(".local/bin/agy"));
    }
    for root in [Some(PathBuf::from("/Applications")), home.as_ref().map(|home| home.join("Applications"))]
        .into_iter()
        .flatten()
    {
        for app in ["Antigravity.app", "Gemini.app"] {
            push(root.join(app).join("Contents/Helpers/agy"));
        }
    }
    found
}

enum Run {
    Report(String),
    NoUsageCommand,
}

fn run(binary: &Path) -> Result<Run, String> {
    let mut command = Command::new(binary);
    crate::binary::hydrate_command_path(&mut command);
    command
        .args(["usage", "--json"])
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::adapters::configure_process_group(&mut command);
    let mut child = command
        .spawn()
        .map_err(|_| "Cannot start the Antigravity CLI.".to_string())?;
    let (Some(mut stdout), Some(mut stderr)) = (child.stdout.take(), child.stderr.take()) else {
        child.kill().ok();
        return Err("Cannot start the Antigravity CLI.".into());
    };
    let (send, receive) = mpsc::channel();
    let reader = std::thread::spawn(move || {
        let mut output = String::new();
        let result = (&mut stdout).take(OUTPUT_LIMIT + 1).read_to_string(&mut output).map(|_| output);
        send.send(result).ok();
    });
    let errors = std::thread::spawn(move || {
        let mut output = String::new();
        (&mut stderr).take(OUTPUT_LIMIT).read_to_string(&mut output).ok();
        output
    });
    let result = receive.recv_timeout(TIMEOUT);
    crate::adapters::terminate_process_group(child.id());
    child.kill().ok();
    let status = child.wait().ok();
    reader.join().ok();
    let errors = errors.join().unwrap_or_default();
    let output = match result {
        Ok(Ok(output)) if output.len() as u64 <= OUTPUT_LIMIT => output,
        Ok(_) => return Err("Antigravity usage could not be read.".into()),
        Err(_) => return Err("Antigravity usage timed out.".into()),
    };
    if output.trim().is_empty() && lacks_usage_command(&errors) {
        return Ok(Run::NoUsageCommand);
    }
    if output.trim().is_empty() && status.is_some_and(|status| !status.success()) {
        return Err(failure(&errors));
    }
    Ok(Run::Report(output))
}

fn lacks_usage_command(stderr: &str) -> bool {
    stderr.contains("unexpected argument \"usage\"") || stderr.contains("unknown command \"usage\"")
}

/// A short, single-line reason. The CLI's own message is kept only when it is
/// plainly about signing in; anything else could carry account details.
fn failure(stderr: &str) -> String {
    let lower = stderr.to_ascii_lowercase();
    if ["login", "log in", "logged in", "sign in", "signed in", "authenticat", "oauth"].iter().any(|needle| lower.contains(needle)) {
        "Sign in to Antigravity (run agy) to see its limits.".into()
    } else {
        "Antigravity usage could not be read.".into()
    }
}

/// Parse `agy usage --json`. Each group (Gemini, Claude and GPT, ...) shares a
/// weekly and a five-hour limit; each becomes its own window.
pub(super) fn parse(text: &str, now: i64) -> Result<AccountUsage, String> {
    let value: Value = serde_json::from_str(text.trim()).map_err(|_| "Antigravity usage could not be read.")?;
    if value["status"].as_str().is_some_and(|status| status != "SUCCESS") {
        let error = value["error"].as_str().unwrap_or_default();
        return Err(failure(error));
    }
    let groups = value["command"]["data"]["groups"]
        .as_array()
        .ok_or("Antigravity reported no usage groups.")?;
    let mut windows = Vec::new();
    for group in groups.iter().take(8) {
        let Some(name) = public_text(&group["name"]) else { continue };
        let short = group_label(&name);
        for bucket in group["buckets"].as_array().into_iter().flatten().take(8) {
            let Some(id) = public_text(&bucket["id"]) else { continue };
            let id: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').take(48).collect();
            if id.is_empty() || windows.iter().any(|window: &UsageQuotaWindow| window.id == id) {
                continue;
            }
            let (cadence, minutes) = match bucket["window"].as_str() {
                Some("weekly") => ("Weekly", Some(7 * 24 * 60)),
                Some("5h") => ("5-hour", Some(5 * 60)),
                _ => ("Limit", None),
            };
            let used = bucket["remaining_fraction"]
                .as_f64()
                .filter(|fraction| fraction.is_finite() && (0.0..=1.0).contains(fraction))
                .map(|fraction| ((1.0 - fraction) * 100.0).clamp(0.0, 100.0));
            // An unused bucket reports the epoch: it has nothing to reset.
            let resets_at = timestamp(&bucket["reset_time"]).filter(|reset| *reset > 86_400);
            windows.push(window(&id, &format!("{short} · {cadence}"), used, resets_at, minutes));
        }
    }
    if windows.is_empty() {
        return Err("Antigravity reported no usage limits.".into());
    }
    Ok(AccountUsage {
        observed_at: now,
        windows,
        source: Some("Antigravity CLI".into()),
        ..AccountUsage::default()
    })
}

fn group_label(name: &str) -> String {
    let trimmed = name.trim();
    for suffix in [" Models", " models"] {
        if let Some(stripped) = trimmed.strip_suffix(suffix) {
            return stripped.to_owned();
        }
    }
    trimmed.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use bridge_protocol::messages::UsageMetricStatus as Status;

    const NOW: i64 = 1_796_200_000;

    #[test]
    fn real_report_becomes_one_window_per_group_bucket() {
        let usage = parse(include_str!("fixtures/antigravity-usage.json"), NOW).unwrap();
        let labels: Vec<_> = usage.windows.iter().map(|window| window.label.as_str()).collect();
        assert_eq!(labels, ["Gemini · Weekly", "Gemini · 5-hour", "Claude and GPT · Weekly", "Claude and GPT · 5-hour"]);
        let weekly = &usage.windows[0];
        assert_eq!(weekly.id, "gemini-weekly");
        assert!((weekly.used_percent.value.unwrap() - 24.734_383_821_487_43).abs() < 1e-6);
        assert_eq!(weekly.window_minutes, Some(10_080));
        assert_eq!(weekly.resets_at, Some(chrono::DateTime::parse_from_rfc3339("2026-12-08T07:16:05Z").unwrap().timestamp()));
        assert_eq!(usage.windows[1].used_percent.value, Some(0.0));
        assert_eq!(usage.windows[1].window_minutes, Some(300));
        assert_eq!(usage.observed_at, NOW);
        assert_eq!(usage.source.as_deref(), Some("Antigravity CLI"));
        assert!(usage.account.is_none() && usage.plan.is_none(), "the report names no account");
    }

    #[test]
    fn an_unused_bucket_has_no_reset_time() {
        let usage = parse(include_str!("fixtures/antigravity-usage.json"), NOW).unwrap();
        assert_eq!(usage.windows[2].resets_at, None);
        assert_eq!(usage.windows[3].resets_at, None);
    }

    #[test]
    fn missing_or_out_of_range_fractions_are_unavailable_not_zero() {
        let text = r#"{"status":"SUCCESS","command":{"data":{"groups":[{"name":"Gemini Models","buckets":[
            {"id":"a","window":"weekly","reset_time":"2026-12-08T07:16:05Z"},
            {"id":"b","window":"5h","remaining_fraction":1.5},
            {"id":"c","window":"5h","remaining_fraction":-0.1},
            {"id":"d","window":"daily","remaining_fraction":0.25}]}]}}}"#;
        let usage = parse(text, NOW).unwrap();
        for window in &usage.windows[..3] {
            assert_eq!(window.used_percent.value, None);
            assert_eq!(window.used_percent.status, Status::Unavailable);
        }
        assert_eq!(usage.windows[3].label, "Gemini · Limit");
        assert_eq!(usage.windows[3].window_minutes, None);
        assert_eq!(usage.windows[3].used_percent.value, Some(75.0));
    }

    #[test]
    fn duplicate_hostile_and_empty_ids_are_dropped() {
        let text = r#"{"status":"SUCCESS","command":{"data":{"groups":[{"name":"G","buckets":[
            {"id":"x","window":"weekly","remaining_fraction":0.5},
            {"id":"x","window":"5h","remaining_fraction":0.1},
            {"id":"<>/","window":"5h","remaining_fraction":0.1},
            {"window":"5h","remaining_fraction":0.1}]}]}}}"#;
        let usage = parse(text, NOW).unwrap();
        assert_eq!(usage.windows.len(), 1);
        assert_eq!(usage.windows[0].used_percent.value, Some(50.0));
    }

    #[test]
    fn failures_and_empty_reports_are_errors() {
        assert!(parse("not json", NOW).is_err());
        assert!(parse(r#"{"status":"SUCCESS","command":{"data":{"groups":[]}}}"#, NOW).is_err());
        assert!(parse(r#"{"status":"SUCCESS"}"#, NOW).is_err());
        assert_eq!(
            parse(r#"{"status":"ERROR","error":"please log in first"}"#, NOW).unwrap_err(),
            "Sign in to Antigravity (run agy) to see its limits."
        );
        assert_eq!(
            parse(r#"{"status":"ERROR","error":"You are not signed in"}"#, NOW).unwrap_err(),
            "Sign in to Antigravity (run agy) to see its limits."
        );
        assert_eq!(
            parse(r#"{"status":"ERROR","error":"quota for someone@example.com failed"}"#, NOW).unwrap_err(),
            "Antigravity usage could not be read.",
            "the CLI's own message never reaches the menu"
        );
    }

    #[test]
    fn an_older_cli_is_recognised_by_its_refusal() {
        assert!(lacks_usage_command("Error: unexpected argument \"usage\".\nPrompts are read only from -p"));
        assert!(!lacks_usage_command("Error: not logged in"));
    }

    /// Reads the real account through the installed `agy`. Run by hand:
    /// `cargo test -p bridge-core --lib antigravity::tests::live -- --ignored --nocapture`
    #[test]
    #[ignore = "reads the signed-in Antigravity account"]
    fn live_read_through_the_installed_cli() {
        let usage = read().unwrap();
        for window in &usage.windows {
            println!("{} {:?} resets {:?}", window.label, window.used_percent.value, window.resets_at);
        }
        assert!(!usage.windows.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_fake_cli_is_run_with_usage_json_and_its_report_parsed() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let fixture = directory.path().join("report.json");
        std::fs::write(&fixture, include_str!("fixtures/antigravity-usage.json")).unwrap();
        let args = directory.path().join("args");
        let script = directory.path().join("agy");
        std::fs::write(
            &script,
            format!("#!/bin/sh\necho \"$@\" > '{}'\ncat '{}'\n", args.display(), fixture.display()),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let Run::Report(text) = run(&script).unwrap() else { panic!("expected a report") };
        assert_eq!(std::fs::read_to_string(&args).unwrap().trim(), "usage --json");
        assert_eq!(parse(&text, NOW).unwrap().windows.len(), 4);

        std::fs::write(&script, "#!/bin/sh\necho 'Error: unexpected argument \"usage\".' >&2\nexit 1\n").unwrap();
        assert!(matches!(run(&script).unwrap(), Run::NoUsageCommand));

        std::fs::write(&script, "#!/bin/sh\necho 'not logged in' >&2\nexit 1\n").unwrap();
        assert_eq!(run(&script).err().unwrap(), "Sign in to Antigravity (run agy) to see its limits.");
    }
}
