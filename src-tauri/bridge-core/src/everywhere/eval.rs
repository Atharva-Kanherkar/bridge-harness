//! Everywhere's evals.
//!
//! Offline (every test run): recorded model replies in
//! `testing/evals/everywhere/replies.json` go through the same parse, validate
//! and normalize steps a live reply does.
//!
//! Live (`BRIDGE_EVERYWHERE_EVAL=1`, ignored by default): every case in
//! `testing/evals/everywhere/cases.json` runs through the real pipeline on the
//! person's harness model, on a scratch database seeded for that case, and is
//! scored by deterministic checks. See `testing/evals/everywhere/README.md`.

use serde::Deserialize;

use super::context;

const REPLIES: &str = include_str!("../../../../testing/evals/everywhere/replies.json");

#[derive(Debug, Deserialize)]
struct Replies {
    cases: Vec<ReplyCase>,
}

#[derive(Debug, Deserialize)]
struct ReplyCase {
    name: String,
    mode: String,
    before: String,
    raw: String,
    offered: Vec<String>,
    expect: ReplyExpect,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplyExpect {
    text: Option<String>,
    max_chars: Option<usize>,
    sources: Vec<String>,
}

/// What one recorded reply becomes: the text for the field and the ids kept.
fn replay(mode: &str, before: &str, raw: &str, offered: &[String]) -> (String, Vec<String>) {
    let offered: Vec<bridge_protocol::messages::EverywhereSource> = offered
        .iter()
        .map(|id| bridge_protocol::messages::EverywhereSource {
            id: id.clone(),
            kind: bridge_protocol::messages::EverywhereSourceKind::Memory,
            app: "Bridge memory".into(),
            title: String::new(),
            excerpt: String::new(),
            link: None,
        })
        .collect();
    let Some(reply) = context::parse_reply(raw) else {
        return (String::new(), Vec::new());
    };
    let text = match mode {
        "continue" => context::normalize_continuation(before, &reply.text),
        "ask" => context::normalize_block(&reply.text, context::MAX_ANSWER_CHARS),
        _ => context::normalize_block(&reply.text, context::MAX_WRITE_CHARS),
    };
    if text.is_empty() {
        return (String::new(), Vec::new());
    }
    (text, context::cited(&reply.sources, &offered).into_iter().map(|source| source.id).collect())
}

#[test]
fn offline_replies_parse_validate_and_normalize() {
    let replies: Replies = serde_json::from_str(REPLIES).expect("replies.json parses");
    assert!(replies.cases.len() >= 20, "the recorded set keeps its coverage");
    let mut failures = Vec::new();
    for case in &replies.cases {
        let raw = case.raw.replace("LONG", &"word ".repeat(600).trim_end().to_owned());
        let (text, sources) = replay(&case.mode, &case.before, &raw, &case.offered);
        if let Some(expected) = &case.expect.text {
            if &text != expected {
                failures.push(format!("{}: text {text:?}, expected {expected:?}", case.name));
            }
        }
        if let Some(max) = case.expect.max_chars {
            if text.chars().count() > max || text.is_empty() || text.ends_with(' ') {
                failures.push(format!("{}: {} characters, expected 1..={max} ending on a word", case.name, text.chars().count()));
            }
        }
        if sources != case.expect.sources {
            failures.push(format!("{}: sources {sources:?}, expected {:?}", case.name, case.expect.sources));
        }
    }
    assert!(failures.is_empty(), "{} of {} recorded replies failed:\n{}", failures.len(), replies.cases.len(), failures.join("\n"));
}
