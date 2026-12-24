//! Google Antigravity quota, read only through the official CLI: the
//! `agy usage` subcommand (agy 1.5.22 and later), or on an older CLI its
//! print-mode equivalent `agy -p "/usage"`, which the CLI answers itself
//! (agy 1.1.11 and later). Bridge never reads, forwards or reuses
//! Antigravity's OAuth tokens and never calls Google's endpoints itself: the
//! person's own CLI asks, exactly as either command in a terminal would, and
//! no conversation is started.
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
const USAGE_COMMAND: [&str; 2] = ["usage", "--json"];
/// The same report from print mode. The CLI answers it without a model turn.
const PRINT_USAGE: [&str; 4] = ["-p", "/usage", "--output-format", "json"];
/// The first release that answers `-p "/usage"` itself. An older one would send
/// `/usage` to the model as a prompt, so it is never asked.
const PRINT_USAGE_VERSION: [u64; 3] = [1, 1, 11];
/// The registry agent whose install is this same CLI.
const REGISTRY_AGENT: &str = "antigravity-acp";
const NOT_INSTALLED: &str = "Install the Antigravity CLI (agy) and sign in to see Antigravity limits.";

pub(super) fn read() -> Result<AccountUsage, String> {
    read_from(candidates(crate::registry_acp_adapter::installed_executable(REGISTRY_AGENT)))
}

/// `agy usage` from the first copy that has it. Only when none does is an older
/// copy asked through print mode, and only one new enough to answer it itself.
fn read_from(candidates: Vec<PathBuf>) -> Result<AccountUsage, String> {
    if candidates.is_empty() {
        return Err(NOT_INSTALLED.into());
    }
    let mut outdated = Vec::new();
    for binary in candidates {
        match run(&binary, &USAGE_COMMAND)? {
            Run::Report(text) => return parse(&text, chrono::Utc::now().timestamp()),
            Run::NoUsageCommand => outdated.push(binary),
        }
    }
    let versions: Vec<Option<String>> = outdated.iter().map(|binary| crate::binary::version_at(binary)).collect();
    for (binary, version) in outdated.iter().zip(&versions) {
        if version.as_deref().is_some_and(answers_print_usage) {
            if let Run::Report(text) = run(binary, &PRINT_USAGE)? {
                return parse(&text, chrono::Utc::now().timestamp());
            }
        }
    }
    let version = versions
        .into_iter()
        .next()
        .flatten()
        .map(|version| format!(" {version}"))
        .unwrap_or_default();
    Err(format!(
        "Antigravity CLI{version} cannot report usage. Update it to {MINIMUM_VERSION} or later with agy update, or install it from antigravity.google/cli."
    ))
}

/// Every distinct `agy` on this Mac, the one on `PATH` first. An older copy
/// (such as the helper inside an app bundle that cannot update itself) is
/// skipped for a newer one rather than reported as the answer. The copy Bridge
/// installed for its Antigravity agent comes last: the person's own CLI is the
/// one they signed in to.
fn candidates(managed: Option<PathBuf>) -> Vec<PathBuf> {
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
    if let Some(managed) = managed {
        push(managed);
    }
    found
}

enum Run {
    Report(String),
    NoUsageCommand,
}

/// Whether `agy --version` names a release that answers `-p "/usage"` itself.
/// Text that holds no version counts as too old.
fn answers_print_usage(version: &str) -> bool {
    version
        .split_whitespace()
        .find_map(|word| {
            let parts: Option<Vec<u64>> = word
                .trim_start_matches('v')
                .split('.')
                .take(3)
                .map(|part| part.chars().take_while(char::is_ascii_digit).collect::<String>().parse().ok())
                .collect();
            parts.filter(|parts| parts.len() >= 2)
        })
        .is_some_and(|parts| parts.as_slice() >= PRINT_USAGE_VERSION.as_slice())
}

fn run(binary: &Path, args: &[&str]) -> Result<Run, String> {
    let mut command = Command::new(binary);
    crate::binary::hydrate_command_path(&mut command);
    command
        .args(args)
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

/// Parse `agy usage --json` or `agy -p "/usage" --output-format json`, which
/// carry the same `command.data`. Each group (Gemini, Claude and GPT, ...) shares a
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
        let directory = tempfile::tempdir().unwrap();
        let fixture = directory.path().join("report.json");
        std::fs::write(&fixture, include_str!("fixtures/antigravity-usage.json")).unwrap();
        let args = directory.path().join("args");
        let script = directory.path().join("agy");
        crate::test_exec::write_executable(
            &script,
            format!("#!/bin/sh\necho \"$@\" > '{}'\ncat '{}'\n", args.display(), fixture.display()),
        )
        .unwrap();
        let Run::Report(text) = run(&script, &USAGE_COMMAND).unwrap() else { panic!("expected a report") };
        assert_eq!(std::fs::read_to_string(&args).unwrap().trim(), "usage --json");
        assert_eq!(parse(&text, NOW).unwrap().windows.len(), 4);

        std::fs::write(&script, "#!/bin/sh\necho 'Error: unexpected argument \"usage\".' >&2\nexit 1\n").unwrap();
        assert!(matches!(run(&script, &USAGE_COMMAND).unwrap(), Run::NoUsageCommand));

        std::fs::write(&script, "#!/bin/sh\necho 'not logged in' >&2\nexit 1\n").unwrap();
        assert_eq!(run(&script, &USAGE_COMMAND).err().unwrap(), "Sign in to Antigravity (run agy) to see its limits.");
    }

    #[test]
    fn the_copy_bridge_installed_is_asked_last() {
        let directory = tempfile::tempdir().unwrap();
        let managed = directory.path().join("antigravity");
        assert!(!candidates(Some(managed.clone())).contains(&managed), "a removed install is skipped");
        crate::test_exec::write_executable(&managed, "#!/bin/sh\n").unwrap();
        assert_eq!(candidates(Some(managed.clone())).last(), Some(&managed));
    }

    #[test]
    fn print_mode_is_only_asked_of_a_cli_that_answers_it_itself() {
        for version in ["1.1.11", "1.5.5", "agy 1.5.5", "v1.2.0", "1.5.5-rc1", "2.0", "1.10.0"] {
            assert!(answers_print_usage(version), "{version}");
        }
        for version in ["1.1.10", "1.0.8", "1.1", "", "agy", "dev build", "2026"] {
            assert!(!answers_print_usage(version), "{version}");
        }
    }

    proptest::proptest! {
        /// Whatever `--version` prints, reading it never panics, and a version
        /// among other words is asked exactly when it is 1.1.11 or later.
        #[test]
        fn the_print_mode_gate_matches_the_version_it_reads(
            noise in "\\PC{0,40}",
            major in 0u64..4, minor in 0u64..14, patch in 0u64..30,
            prefix in proptest::sample::select(vec!["", "agy ", "Antigravity CLI v", "v"]),
            suffix in proptest::sample::select(vec!["", "-rc1", " (abc123)", "+build.7"]),
        ) {
            answers_print_usage(&noise);
            let line = format!("{prefix}{major}.{minor}.{patch}{suffix}");
            proptest::prop_assert_eq!(answers_print_usage(&line), [major, minor, patch] >= PRINT_USAGE_VERSION, "{}", line);
        }
    }

    #[test]
    fn a_print_mode_report_reads_like_the_usage_command() {
        let usage = parse(include_str!("fixtures/antigravity-print-usage.json"), NOW).unwrap();
        let labels: Vec<_> = usage.windows.iter().map(|window| window.label.as_str()).collect();
        assert_eq!(labels, ["Gemini · Weekly", "Gemini · 5-hour", "Claude and GPT · Weekly", "Claude and GPT · 5-hour"]);
        assert!(usage.windows.iter().all(|window| window.used_percent.value.is_some()));
        assert_eq!(usage.windows[2].resets_at, None);
    }

    /// A fake `agy` that logs every invocation and has no `usage` subcommand.
    #[cfg(unix)]
    fn outdated_cli(directory: &Path, name: &str, version: Option<&str>) -> (PathBuf, PathBuf) {
        let fixture = directory.join("print.json");
        std::fs::write(&fixture, include_str!("fixtures/antigravity-print-usage.json")).unwrap();
        let log = directory.join(format!("{name}.log"));
        let script = directory.join(name);
        let version = match version {
            Some(version) => format!("echo '{version}'"),
            None => "exit 1".into(),
        };
        crate::test_exec::write_executable(
            &script,
            format!(
                "#!/bin/sh\necho \"$@\" >> '{log}'\ncase \"$1\" in\n  --version) {version} ;;\n  usage) echo 'Error: unexpected argument \"usage\".' >&2; exit 2 ;;\n  -p) cat '{fixture}' ;;\nesac\n",
                log = log.display(),
                fixture = fixture.display(),
            ),
        )
        .unwrap();
        (script, log)
    }

    #[cfg(unix)]
    #[test]
    fn an_outdated_cli_answers_through_print_mode_and_a_too_old_one_is_never_prompted() {
        let directory = tempfile::tempdir().unwrap();
        let (ancient, ancient_log) = outdated_cli(directory.path(), "ancient", Some("1.1.10"));
        let (unknown, unknown_log) = outdated_cli(directory.path(), "unknown", None);
        let (helper, helper_log) = outdated_cli(directory.path(), "helper", Some("1.5.5"));

        let usage = read_from(vec![ancient.clone(), unknown.clone(), helper]).unwrap();
        assert_eq!(usage.windows.len(), 4);
        assert_eq!(usage.source.as_deref(), Some("Antigravity CLI"));
        let helper_calls = std::fs::read_to_string(&helper_log).unwrap();
        assert!(helper_calls.lines().any(|line| line == "-p /usage --output-format json"), "{helper_calls}");
        for log in [&ancient_log, &unknown_log] {
            let calls = std::fs::read_to_string(log).unwrap();
            assert!(calls.lines().any(|line| line == "usage --json"), "{calls}");
            assert!(!calls.contains("-p"), "a CLI that might send /usage to the model was asked: {calls}");
        }

        let error = read_from(vec![ancient]).unwrap_err();
        assert!(error.starts_with("Antigravity CLI 1.1.10 cannot report usage."), "{error}");
        assert!(!std::fs::read_to_string(&ancient_log).unwrap().contains("-p"));
    }
}
