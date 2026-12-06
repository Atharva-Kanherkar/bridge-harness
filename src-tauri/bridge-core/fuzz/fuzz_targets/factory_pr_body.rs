//! Agent-written commit subjects and a task title through the pull request
//! body and title builders. Nothing panics; the title is one clean line
//! GitHub accepts; and in the body every subject sits in one code span on
//! its own line, so nothing outside a code span carries a mention, an issue
//! reference or a closing keyword.
//!
//! Input: NUL-separated fields: the task title, the sandbox description,
//! then one commit subject per field.
#![no_main]

use bridge_core::factory::delivery::{pr_body, pr_title, MAX_LISTED_COMMITS, MAX_SUBJECT_CHARS, MAX_TITLE_CHARS};
use bridge_core::factory::sandbox::ExportedBranch;
use libfuzzer_sys::fuzz_target;

const CLOSING: [&str; 3] = ["close", "fix", "resolve"];

fuzz_target!(|data: &[u8]| {
    let text = String::from_utf8_lossy(data);
    let mut fields = text.split('\0');
    let title = fields.next().unwrap_or("");
    let sandbox = fields.next().unwrap_or("");
    let subjects: Vec<(String, String)> = fields.enumerate().map(|(n, subject)| (format!("{n:040x}"), subject.to_string())).collect();

    let clean = pr_title(title);
    assert!(!clean.trim().is_empty());
    assert!(clean.chars().count() <= MAX_TITLE_CHARS);
    assert!(!clean.chars().any(char::is_control));

    let exported = ExportedBranch {
        branch: "factory/run-1/task-a".into(),
        head: "b".repeat(40),
        base: "a".repeat(40),
        commits: u32::try_from(subjects.len()).unwrap_or(u32::MAX),
    };
    let body = pr_body(title, sandbox, &exported, &subjects);
    assert!(!body.chars().any(|c| c.is_control() && c != '\n'), "no control characters but newlines");

    let listed: Vec<&str> = body.lines().filter(|line| line.starts_with("- `") && !line.starts_with("- `factory/")).collect();
    assert_eq!(listed.len(), subjects.len().min(MAX_LISTED_COMMITS));
    for line in &listed {
        assert_eq!(line.matches('`').count(), 4, "an id span and a subject span: {line:?}");
        let subject = line.splitn(4, '`').nth(3).unwrap_or("");
        let inner = subject.strip_suffix('`').unwrap_or(subject);
        assert!(inner.chars().count() <= MAX_SUBJECT_CHARS + 1, "{line:?}");
    }

    let live: String = body.split('`').step_by(2).collect::<Vec<_>>().join(" ").to_lowercase();
    assert!(!live.contains('@') && !live.contains('#'), "live markdown: {live:?}");
    for keyword in CLOSING {
        assert!(!live.contains(keyword), "{keyword} outside a code span: {live:?}");
    }
});
