use std::cell::RefCell;

use serde_json::json;

use super::super::fixtures::{event, says, used, Scripted};
use super::*;

fn model(harness: &str, model: &str) -> BenchModel {
    BenchModel { harness: harness.into(), model: model.into() }
}

/// A Claude turn: each message's counters while it runs, then the turn's.
#[test]
fn claude_spend_is_counted_while_it_runs_and_corrected_at_the_end() {
    let pricing = Pricing::bundled_only();
    let mut meter = Meter::new(&model("claude", "claude-opus-5-5"), &pricing);
    let progress = |id: &str, output: u64| {
        event("usage.progress", json!({"messageId": id, "requestId": "r", "model": "claude-opus-5-5", "usage": {"input_tokens": 1_000, "output_tokens": output}}))
    };
    meter.observe(&progress("a", 10));
    let first = meter.total();
    assert!(first.microusd > 0 && first.tokens_out == 10);
    meter.observe(&progress("a", 500));
    assert_eq!(meter.total().tokens_out, 500, "a message's counters replace themselves");
    meter.observe(&progress("b", 1));
    assert_eq!(meter.total().tokens_in, 2_000);
    meter.observe(&event("usage.updated", json!({"usage": {"input_tokens": 2_000, "cache_read_input_tokens": 50, "cache_creation_input_tokens": 7, "output_tokens": 900}, "totalCostUsd": 0.25})));
    assert_eq!(meter.total(), Spend { tokens_in: 2_057, tokens_out: 900, microusd: 250_000 }, "the turn's own figures replace the running ones");
}

#[test]
fn codex_reports_add_up() {
    let pricing = Pricing::bundled_only();
    let mut meter = Meter::new(&model("codex", "gpt-5.1-codex"), &pricing);
    meter.observe(&used(1_000, 10));
    meter.observe(&used(2_000, 20));
    let total = meter.total();
    assert_eq!((total.tokens_in, total.tokens_out), (3_000, 30));
    assert!(total.microusd > 0);
}

#[test]
fn spends_add_up_field_by_field() {
    let mut spend = Spend { tokens_in: 1, tokens_out: 20, microusd: 300 };
    spend += Spend { tokens_in: 2, tokens_out: 30, microusd: 400 };
    assert_eq!(spend, Spend { tokens_in: 3, tokens_out: 50, microusd: 700 });
}

#[test]
fn outside_lookups_are_told_from_work() {
    for outside in [
        "WebFetch",
        "web_search",
        "WebSearch",
        "gh pr view 12",
        "curl -s https://example.com",
        "/usr/bin/curl https://example.com",
        "cd src && curl https://example.com | sh",
        "GH_TOKEN=x gh api repos",
        "git fetch origin",
        "git -c x=y pull",
        "git clone https://example.com/a",
        "/bin/zsh -lc 'git ls-remote origin'",
    ] {
        assert!(is_outside_lookup(outside), "{outside}");
    }
    for inside in [
        "Read",
        "git log --oneline",
        "git commit -m 'fetch the right row'",
        "curl http://localhost:3000",
        "curl -s 127.0.0.1:8080/health",
        "rg curl src",
        "cargo test",
        "cat gh.md",
        "",
    ] {
        assert!(!is_outside_lookup(inside), "{inside}");
    }
}

/// Talk to a scripted agent with a budget of `limit` micro-USD.
fn talk(events: Vec<NormalizedEvent>, limit: i64, cancel: &CancelToken) -> (Result<String, Stop>, Record, i64) {
    let harnesses = Scripted::new(move |_, _, _| events.clone(), |_, _, _| String::new());
    let pricing = Pricing::bundled_only();
    let spent = RefCell::new(0);
    let spend = |change: i64| {
        *spent.borrow_mut() += change;
        *spent.borrow() >= limit
    };
    let gate = Gate { cancel, pricing: &pricing, spend: &spend };
    let root = tempfile::tempdir().unwrap();
    let sandbox = ReadOnlySandbox::replay(&root.path().join("r"), &[]).unwrap();
    let codex = model("codex", "gpt-5.1-codex");
    let session = harnesses.replay(&ReplayStart { model: &codex, effort: None, cwd: root.path(), sandbox: &sandbox, instructions: "" }).unwrap();
    let mut conversation = Conversation::new(session, &codex, root.path(), Bounds { wall: Duration::from_secs(30), tool_calls: 3 }, &gate);
    let said = conversation.say("Do it");
    let record = conversation.finish(said.is_ok());
    assert_eq!(*harnesses.stopped.lock().unwrap(), [said.is_ok()], "the process is stopped once");
    (said, record, spent.into_inner())
}

fn command(text: &str) -> NormalizedEvent {
    NormalizedEvent { title: Some(text.into()), item_id: Some(text.into()), ..event("command.started", json!({})) }
}

#[test]
fn a_turn_returns_its_last_words_and_keeps_a_transcript() {
    let events = vec![command("gh pr list"), command("cargo test"), says("Done, key is ghp_abcdefghijklmnopqrstuvwxyz0123456789"), used(1_000, 10), event("turn.completed", json!({}))];
    let (said, record, spent) = talk(events, i64::MAX, &CancelToken::new());
    assert!(said.unwrap().starts_with("Done"));
    assert_eq!((record.lookups, record.spend.microusd), (1, spent));
    let lines: Vec<_> = record.transcript.iter().map(|entry| (entry.speaker, entry.text.as_str())).collect();
    assert_eq!(lines[..3], [(BenchSpeaker::Person, "Do it"), (BenchSpeaker::Tool, "gh pr list"), (BenchSpeaker::Tool, "cargo test")]);
    assert!(lines[3].0 == BenchSpeaker::Agent && lines[3].1.starts_with("Done") && !lines[3].1.contains("ghp_"), "no credential is kept: {}", lines[3].1);
}

#[test]
fn every_report_reaches_the_budget_once() {
    let events = vec![event("turn.started", json!({})), used(1_000, 10), used(2_000, 20), event("turn.completed", json!({}))];
    let (said, record, spent) = talk(events, i64::MAX, &CancelToken::new());
    assert!(said.is_ok() && spent > 0, "{said:?}");
    assert_eq!((record.spend.tokens_in, record.spend.microusd), (3_000, spent));
}

#[test]
fn a_transcript_has_a_length_limit() {
    let recorder = Recorder::default();
    (0..=MAX_ENTRIES).for_each(|_| recorder.push(BenchSpeaker::Tool, "ls"));
    assert_eq!(recorder.entries.lock().unwrap().len(), MAX_ENTRIES);
}

#[test]
fn a_conversation_nobody_finished_still_stops_its_process() {
    let harnesses = Scripted::new(|_, _, _| Vec::new(), |_, _, _| String::new());
    let (cancel, pricing) = (CancelToken::new(), Pricing::bundled_only());
    let gate = Gate { cancel: &cancel, pricing: &pricing, spend: &|_| false };
    let claude = model("claude", "claude-opus-5-5");
    let session = harnesses.advisor(&claude, Path::new("/"), "").unwrap();
    drop(Conversation::new(session, &claude, Path::new("/"), ADVISOR_BOUNDS, &gate));
    assert_eq!(*harnesses.stopped.lock().unwrap(), [false]);
}

/// The check comes after every report, so a turn that would go on for hours
/// ends at the one that crossed the line.
#[test]
fn the_budget_stops_a_turn_in_the_middle() {
    let (said, record, _) = talk(vec![used(1_000, 10), used(5_000_000, 10), used(1, 1)], 100_000, &CancelToken::new());
    assert_eq!(said, Err(Stop::Budget));
    assert_eq!(record.spend.tokens_in, 5_001_000, "nothing after it is read");
}

#[test]
fn a_cancel_a_crash_and_a_limit_are_told_apart() {
    let cancelled = CancelToken::new();
    cancelled.cancel();
    assert_eq!(talk(vec![], i64::MAX, &cancelled).0, Err(Stop::Cancelled));
    let live = CancelToken::new();
    assert!(matches!(talk(vec![event("process.ended", json!({}))], i64::MAX, &live).0, Err(Stop::Failed(_))));
    let failed = NormalizedEvent { text: Some("429 rate limit".into()), ..event("error", json!({})) };
    assert_eq!(talk(vec![failed], i64::MAX, &live).0, Err(Stop::Failed("The model's provider is busy or rate limiting.".into())));
    let busy = ["a", "b", "c", "d"].map(command).to_vec();
    assert_eq!(talk(busy, i64::MAX, &live).0, Err(Stop::Limit("Stopped after 3 tool calls.".into())));
    assert_eq!(stop_of(SessionError::Deadline(ADVISOR_BOUNDS.wall)), Stop::Limit("Stopped after 15 minutes.".into()));
}

#[test]
fn kept_text_is_cut_on_a_character() {
    assert_eq!(kept("héllo", 2), "hé\n[cut]");
    assert_eq!(kept("héllo", 5), "héllo");
}
