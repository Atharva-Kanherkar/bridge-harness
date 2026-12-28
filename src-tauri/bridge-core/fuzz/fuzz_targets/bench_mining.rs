//! Which chats become benchmark tasks, on raw stored messages and any answer
//! Git could give: deciding never panics, always decides the same, and a task
//! never rests on reverted work, several changes, or a request that needs
//! something the replay would not have.
#![no_main]

use bridge_core::bench::mining::{self, Chat, History, Kept, Landing, LinkedPullRequest, Span};
use bridge_core::bench::store::Task;
use bridge_core::chat_changes::RecordedChange;
use bridge_protocol::messages::{BenchExclusion, BenchOutcomeSource};
use chrono::{DateTime, Duration, Utc};
use libfuzzer_sys::fuzz_target;
use serde_json::Value;

/// A repository that answers from bits.
struct Bits(u32);

impl Bits {
    fn on(&self, bit: u32) -> bool {
        self.0 & (1 << bit) != 0
    }
}

fn epoch() -> DateTime<Utc> {
    DateTime::from_timestamp(1_790_000_000, 0).unwrap()
}

impl History for Bits {
    fn landing(&self, pull_request: u64) -> Option<Landing> {
        self.on(pull_request as u32 % 4).then(|| Landing {
            commit: "c".repeat(40),
            parent: "a".repeat(40),
            is_merge: self.on(4),
            at: epoch(),
            subject: "fix: it (#1)".into(),
        })
    }
    fn reverted(&self, _: &Landing) -> bool {
        self.on(5)
    }
    fn exists(&self, _: &str) -> bool {
        self.on(6)
    }
    fn is_ancestor(&self, _: &str, _: &str) -> bool {
        self.on(7)
    }
    fn fork_point(&self, _: &str, _: &str) -> Option<String> {
        self.on(8).then(|| "a".repeat(40))
    }
    fn span(&self, _: &str, _: &str) -> Option<Span> {
        self.on(9).then(|| Span {
            files: if self.on(10) { vec!["src/a.ts".into()] } else { Vec::new() },
            first_authored: self.on(11).then(|| epoch() - Duration::hours(1)),
        })
    }
    fn snapshots(&self, _: &str) -> Option<RecordedChange> {
        self.on(12).then(|| RecordedChange {
            start: "d".repeat(40),
            end: "e".repeat(40),
            paths: if self.on(13) { vec!["src/a.ts".into()] } else { Vec::new() },
            ended_at: if self.on(14) { epoch().to_rfc3339() } else { "never".into() },
        })
    }
    fn kept(&self, _: &RecordedChange) -> Kept {
        match (self.on(15), self.on(16)) {
            (true, _) => Kept::Landed,
            (_, true) => Kept::Undone,
            _ => Kept::No,
        }
    }
}

/// A hidden secret gets a new random label every time it is read.
fn without_labels(decided: Result<Task, BenchExclusion>) -> Result<Task, BenchExclusion> {
    decided.map(|mut task| {
        for text in &mut task.messages {
            let mut parts = text.split("[secret:sec_");
            let first = parts.next().unwrap_or_default().to_owned();
            *text = parts.fold(first, |kept, part| kept + "[secret]" + &part.chars().skip(32).collect::<String>());
        }
        task
    })
}

fuzz_target!(|data: &[u8]| {
    // Four bytes of Git, one of links, then the chat's messages, one JSON
    // value a line.
    let [a, b, c, d, links, rest @ ..] = data else { return };
    let history = Bits(u32::from_le_bytes([*a, *b, *c, *d]));
    let lines: Vec<Value> = String::from_utf8_lossy(rest)
        .lines()
        .take(200)
        .map(|line| serde_json::from_str(line).unwrap_or_else(|_| serde_json::json!({ "text": line })))
        .collect();
    let chat = Chat {
        session_id: "s".into(),
        workspace_id: "w".into(),
        title: String::from_utf8_lossy(rest).chars().take(80).collect(),
        folders: Vec::new(),
        model: None,
        messages: lines
            .iter()
            .map(|line| mining::message(line, line.get("at").and_then(Value::as_str).unwrap_or("")))
            .collect(),
        start_state: lines.first().and_then(mining::start_state),
        pull_requests: (0..u64::from(links % 4))
            .map(|number| LinkedPullRequest {
                number,
                title: String::new(),
                head: if links & 64 == 0 { "b".repeat(40) } else { "--upload-pack=x".into() },
                closed: links & 128 != 0,
            })
            .collect(),
        verified: links & 32 != 0,
    };
    let decided = without_labels(mining::classify(&chat, "/repo", &history));
    assert_eq!(decided, without_labels(mining::classify(&chat, "/repo", &history)), "the same chat was decided twice, two ways");
    let landed = chat.pull_requests.iter().filter(|linked| history.landing(linked.number).is_some()).count();
    let Ok(task) = decided else {
        if landed > 1 {
            assert_eq!(decided, Err(BenchExclusion::SeveralChanges));
        }
        return;
    };
    assert!(landed <= 1, "several changes became one task");
    assert_eq!(task.source == BenchOutcomeSource::PullRequest, landed == 1);
    assert!(landed == 0 || !history.reverted(&history.landing(task.pull_request.unwrap()).unwrap()), "reverted work became a task");
    for commit in [&task.start_commit, &task.reference_commit] {
        assert!(commit.len() == 40 && commit.bytes().all(|byte| byte.is_ascii_hexdigit()), "{commit} would reach Git");
    }
    let request = &chat.messages[chat.messages.iter().position(|message| message.at.is_none_or(|at| at <= epoch())).unwrap()];
    assert!(!request.has_attachments && !request.text.trim().is_empty());
    assert!(!task.messages.is_empty() && task.messages.len() <= 100 && task.changed_files > 0);
});
