use super::*;
use std::collections::VecDeque;
use std::sync::Mutex;

use serde_json::json;

use crate::reviews::steps::Prepared;
use bridge_protocol::messages::{ReviewSeverity, ReviewSide};

/// One thing a scripted session yields when read.
enum Step {
    Events(Vec<NormalizedEvent>),
    End,
}

/// A transport that plays scripted turns and records what the loop did.
#[derive(Default)]
struct Script {
    turns: Mutex<VecDeque<Vec<Step>>>,
    start_error: Mutex<Option<String>>,
    starts: Mutex<Vec<(String, Option<String>, Option<String>, String)>>,
    /// The thread each start continued, if any.
    resumed: Mutex<Vec<Option<String>>>,
    /// Why a start that continues a session fails.
    resume_error: Mutex<Option<String>>,
    sent: Mutex<Vec<String>>,
    declined: Mutex<Vec<Value>>,
    allowed: Mutex<Vec<Value>>,
    rejected: Mutex<Vec<(Value, Option<String>)>>,
    stopped: Mutex<Vec<bool>>,
}

struct ScriptedSession {
    script: Arc<Script>,
    current: VecDeque<Step>,
}

struct ScriptedTransport(Arc<Script>);

impl Transport for ScriptedTransport {
    fn start(&self, harness: &str, start: &SessionStart<'_>) -> Result<Box<dyn Session>, String> {
        if let Some(error) = self.0.start_error.lock().unwrap().clone() {
            return Err(error);
        }
        self.0.resumed.lock().unwrap().push(start.resume.map(|kept| kept.thread.clone()));
        if let Some(error) = self.0.resume_error.lock().unwrap().clone().filter(|_| start.resume.is_some()) {
            return Err(error);
        }
        self.0.starts.lock().unwrap().push((
            harness.to_owned(),
            start.model.map(str::to_owned),
            start.effort.map(str::to_owned),
            start.instructions.to_owned(),
        ));
        Ok(Box::new(ScriptedSession { script: self.0.clone(), current: VecDeque::new() }))
    }
}

impl Session for ScriptedSession {
    fn send_turn(&mut self, text: &str) -> Result<(), String> {
        self.script.sent.lock().unwrap().push(text.to_owned());
        self.current = self.script.turns.lock().unwrap().pop_front().unwrap_or_default().into();
        Ok(())
    }

    fn next(&mut self, wait: Duration) -> Next {
        match self.current.pop_front() {
            Some(Step::Events(events)) => Next::Events(events),
            Some(Step::End) => Next::Ended,
            // Out of script: the provider is thinking, forever.
            None => {
                std::thread::sleep(wait.min(Duration::from_millis(10)));
                Next::Idle
            }
        }
    }

    fn decline(&mut self, request_id: Value) -> Result<(), String> {
        self.script.declined.lock().unwrap().push(request_id);
        Ok(())
    }

    fn allow(&mut self, request_id: Value) -> Result<(), String> {
        self.script.allowed.lock().unwrap().push(request_id);
        Ok(())
    }

    fn reject_question(&mut self, request_id: Value, method: Option<&str>) -> Result<(), String> {
        self.script.rejected.lock().unwrap().push((request_id, method.map(str::to_owned)));
        Ok(())
    }

    fn stop(&mut self, completed: bool) {
        self.script.stopped.lock().unwrap().push(completed);
    }
}

fn event(kind: &str) -> NormalizedEvent {
    NormalizedEvent { kind: kind.into(), item_id: None, role: None, status: None, title: None, text: None, data: json!({}) }
}

fn said(item: &str, text: &str) -> NormalizedEvent {
    NormalizedEvent { role: Some("assistant".into()), item_id: Some(item.into()), text: Some(text.into()), ..event("message.completed") }
}

fn with_data(kind: &str, data: Value) -> NormalizedEvent {
    NormalizedEvent { data, ..event(kind) }
}

fn tool(name: &str) -> NormalizedEvent {
    NormalizedEvent { title: Some(name.into()), ..event("tool.started") }
}

fn answer(findings: Value) -> String {
    format!("Done.\n\n```json\n{}\n```", json!({"summary": "Looks good overall.", "findings": findings}))
}

fn good_turn() -> Vec<Step> {
    vec![
        Step::Events(vec![event("turn.started"), tool("Read"), tool("Grep")]),
        Step::Events(vec![said("m1", "Reading the diff first."), said("m2", &answer(json!([])))]),
        Step::Events(vec![
            with_data("usage.updated", json!({"usage": {"input_tokens": 1200, "output_tokens": 300}, "totalCostUsd": 0.0125})),
            event("turn.completed"),
        ]),
    ]
}

fn script(turns: Vec<Vec<Step>>) -> Arc<Script> {
    let script = Arc::new(Script::default());
    script.turns.lock().unwrap().extend(turns);
    script
}

fn start(cwd: &Path) -> SessionStart<'_> {
    SessionStart { cwd, model: Some("m"), effort: Some("high"), instructions: "stable", activity: None, resume: None, keep: None }
}

#[test]
fn a_clean_turn_returns_the_review_and_its_usage() {
    let script = script(vec![good_turn()]);
    let (result, usage) = run(&ScriptedTransport(script.clone()), "claude", &start(Path::new("/tmp")), "review it", &CancelToken::new(), Limits::default());
    let review = result.unwrap();
    assert_eq!(review.summary, "Looks good overall.");
    assert_eq!((usage.tokens_in, usage.tokens_out, usage.cost_microusd), (1200, 300, 12_500));
    assert_eq!(usage.tools, ["Read", "Grep"]);
    assert_eq!(script.sent.lock().unwrap().as_slice(), ["review it"], "one turn, no repair");
    assert_eq!(script.stopped.lock().unwrap().as_slice(), [true], "the session is always stopped");
}

#[test]
fn permission_requests_and_questions_are_declined_at_once_and_counted() {
    let script = script(vec![vec![
        Step::Events(vec![event("turn.started"), with_data("permission.requested", json!({"requestId": "p1", "tool": "bash"}))]),
        Step::Events(vec![with_data("approval.requested", json!({"requestId": 7}))]),
        Step::Events(vec![with_data("question.requested", json!({"requestId": "q1", "requestMethod": "mcpServer/elicitation/request"}))]),
        Step::Events(vec![said("m", &answer(json!([]))), event("turn.completed")]),
    ]]);
    let started = Instant::now();
    let (result, usage) = run(&ScriptedTransport(script.clone()), "opencode", &start(Path::new("/tmp")), "go", &CancelToken::new(), Limits::default());
    assert!(result.is_ok());
    assert!(started.elapsed() < Duration::from_secs(2), "nothing waited for a person");
    assert_eq!(usage.denied_requests, 3);
    assert_eq!(script.declined.lock().unwrap().as_slice(), [json!("p1"), json!(7)]);
    assert_eq!(
        script.rejected.lock().unwrap().as_slice(),
        [(json!("q1"), Some("mcpServer/elicitation/request".to_owned()))],
        "the question is refused on its own channel"
    );
}

#[test]
fn acp_read_permissions_are_allowed_and_the_rest_refused() {
    let acp = |id: u64, kind: Option<&str>| {
        let mut tool_call = json!({"toolCallId": format!("c{id}")});
        if let Some(kind) = kind {
            tool_call["kind"] = json!(kind);
        }
        with_data("permission.requested", json!({"requestId": id, "requestMethod": crate::acp_events::ACP_PERMISSION_REQUEST_METHOD, "toolCall": tool_call}))
    };
    let script = script(vec![vec![
        Step::Events(vec![event("turn.started"), acp(1, Some("read")), acp(2, Some("search"))]),
        Step::Events(vec![acp(3, Some("edit")), acp(4, Some("execute")), acp(5, Some("fetch")), acp(6, Some("delete")), acp(7, None)]),
        // Another harness's request that says "read" is not an ACP read.
        Step::Events(vec![with_data("permission.requested", json!({"requestId": "p8", "requestMethod": "item/fileRead/requestApproval", "toolCall": {"kind": "read"}}))]),
        Step::Events(vec![said("m", &answer(json!([]))), event("turn.completed")]),
    ]]);
    let (result, usage) = run(&ScriptedTransport(script.clone()), "antigravity-acp", &start(Path::new("/tmp")), "go", &CancelToken::new(), Limits::default());
    assert!(result.is_ok());
    assert_eq!(script.allowed.lock().unwrap().as_slice(), [json!(1), json!(2)], "reads and searches, once each");
    assert_eq!(
        script.declined.lock().unwrap().as_slice(),
        [json!(3), json!(4), json!(5), json!(6), json!(7), json!("p8")],
        "everything else is refused"
    );
    assert_eq!(usage.denied_requests, 6, "an allowed read is not a denial");
}

#[test]
fn a_broken_answer_gets_a_repair_turn() {
    let script = script(vec![
        vec![Step::Events(vec![event("turn.started"), said("m", "I think it is fine, no JSON."), event("turn.completed")])],
        vec![Step::Events(vec![event("turn.started"), said("r", &answer(json!([]))), event("turn.completed")])],
    ]);
    let (result, _) = run(&ScriptedTransport(script.clone()), "codex", &start(Path::new("/tmp")), "go", &CancelToken::new(), Limits::default());
    assert!(result.is_ok());
    let sent = script.sent.lock().unwrap();
    assert_eq!(sent.len(), 2);
    assert!(sent[1].contains("no fenced ```json block") && sent[1].contains("Do not use any tools"), "{}", sent[1]);
}

#[test]
fn a_second_repair_turn_rescues_an_answer_the_first_did_not() {
    let prose = |id: &str| vec![Step::Events(vec![event("turn.started"), said(id, "Sorry, here is my review in words."), event("turn.completed")])];
    let script = script(vec![prose("m"), prose("r1"), vec![Step::Events(vec![event("turn.started"), said("r2", &answer(json!([]))), event("turn.completed")])]]);
    let (result, _) = run(&ScriptedTransport(script.clone()), "codex", &start(Path::new("/tmp")), "go", &CancelToken::new(), Limits::default());
    assert!(result.is_ok(), "{result:?}");
    assert_eq!(script.sent.lock().unwrap().len(), 1 + MAX_REPAIRS);
}

#[test]
fn the_review_is_read_from_any_message_of_the_turn() {
    // The review, then a closing line after it: the closing line is not the
    // answer.
    let script = script(vec![vec![Step::Events(vec![
        event("turn.started"),
        said("m1", &answer(json!([]))),
        said("m2", "Let me know if you want more detail."),
        event("turn.completed"),
    ])]]);
    let (result, _) = run(&ScriptedTransport(script.clone()), "codex", &start(Path::new("/tmp")), "go", &CancelToken::new(), Limits::default());
    assert_eq!(result.unwrap().summary, "Looks good overall.");
    assert_eq!(script.sent.lock().unwrap().len(), 1, "no repair needed");
}

#[test]
fn an_answer_still_broken_after_the_repairs_falls_back_in_plain_words() {
    let broken = || vec![Step::Events(vec![event("turn.started"), said("m", "```json\n{\"summary\": 1}\n```"), event("turn.completed")])];
    let script = script(vec![broken(), broken(), broken(), good_turn()]);
    let (result, _) = run(&ScriptedTransport(script.clone()), "codex", &start(Path::new("/tmp")), "go", &CancelToken::new(), Limits::default());
    let error = result.unwrap_err();
    assert!(matches!(&error, SessionError::Contract(message) if message.contains("does not match the contract")), "{error:?}");
    // Another harness may answer in shape, and the person reads no parser
    // output.
    let step = error.into_step();
    assert_eq!(step, StepError::Harness(UNREADABLE_ANSWER.into()));
    assert!(!step.message().contains("```") && !step.message().contains("contract"));
    assert_eq!(script.sent.lock().unwrap().len(), 1 + MAX_REPAIRS, "the repairs are bounded");
    assert_eq!(script.stopped.lock().unwrap().as_slice(), [false]);
}

#[test]
fn the_tool_cap_and_the_wall_clock_end_the_session() {
    let busy = script(vec![vec![Step::Events(vec![event("turn.started"), tool("Read"), tool("Read"), tool("Read")])]]);
    let limits = Limits { max_wall: Duration::from_secs(60), max_tool_calls: 2 };
    let (result, _) = run(&ScriptedTransport(busy.clone()), "claude", &start(Path::new("/tmp")), "go", &CancelToken::new(), limits);
    assert_eq!(result.unwrap_err(), SessionError::ToolLimit(2));
    assert_eq!(busy.stopped.lock().unwrap().as_slice(), [false]);

    let hung = script(vec![vec![Step::Events(vec![event("turn.started")])]]);
    let limits = Limits { max_wall: Duration::from_millis(300), max_tool_calls: 300 };
    let started = Instant::now();
    let (result, _) = run(&ScriptedTransport(hung.clone()), "opencode", &start(Path::new("/tmp")), "go", &CancelToken::new(), limits);
    assert!(matches!(result.unwrap_err(), SessionError::Deadline(_)));
    assert!(started.elapsed() < Duration::from_secs(2), "the wall clock is never exceeded by much");
    assert_eq!(hung.stopped.lock().unwrap().as_slice(), [false], "a hung session is stopped");
}

#[test]
fn a_cancel_stops_a_hung_session_quickly() {
    let hung = script(vec![vec![Step::Events(vec![event("turn.started")])]]);
    let cancel = CancelToken::new();
    let trip = {
        let cancel = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            cancel.cancel();
        })
    };
    let started = Instant::now();
    let (result, _) = run(&ScriptedTransport(hung.clone()), "claude", &start(Path::new("/tmp")), "go", &cancel, Limits::default());
    trip.join().unwrap();
    assert_eq!(result.unwrap_err(), SessionError::Cancelled);
    assert!(started.elapsed() < Duration::from_secs(1));
    assert_eq!(hung.stopped.lock().unwrap().as_slice(), [false], "the harness process is stopped");
}

#[test]
fn errors_tell_the_runner_whether_to_retry_or_fall_back() {
    assert!(matches!(SessionError::Provider("429 rate limit reached".into()).into_step(), StepError::Transient(_)));
    assert!(matches!(SessionError::Start("Overloaded, try again".into()).into_step(), StepError::Transient(_)));
    assert!(matches!(SessionError::Provider("Not logged in".into()).into_step(), StepError::Harness(_)));
    assert!(matches!(SessionError::Start("opencode is unavailable".into()).into_step(), StepError::Harness(message) if message.contains("could not start")));
    assert!(matches!(SessionError::Ended.into_step(), StepError::Harness(_)));
    // The provider's own words stay in the log.
    let raw = SessionError::Provider("HTTP 500: {\"error\":{\"type\":\"api_error\"}}".into()).into_step();
    assert_eq!(raw, StepError::Harness("The reviewer stopped because its provider reported an error.".into()));
    let signed_out = SessionError::Start("claude: Not logged in · Please run /login".into()).into_step();
    assert_eq!(signed_out, StepError::Harness("The reviewer could not start because it needs you to sign in again.".into()));
    assert!(matches!(SessionError::Deadline(Duration::from_secs(900)).into_step(), StepError::Harness(message) if message.contains("15-minute")));
    assert!(matches!(SessionError::ToolLimit(300).into_step(), StepError::Fatal(_)));
    assert_eq!(SessionError::Cancelled.into_step(), StepError::Cancelled);

    let failing = Arc::new(Script::default());
    *failing.start_error.lock().unwrap() = Some("Claude is not signed in".into());
    let (result, _) = run(&ScriptedTransport(failing), "claude", &start(Path::new("/tmp")), "go", &CancelToken::new(), Limits::default());
    assert_eq!(result.unwrap_err(), SessionError::Start("Claude is not signed in".into()));
    let ended = script(vec![vec![Step::Events(vec![event("turn.started")]), Step::End]]);
    let (result, _) = run(&ScriptedTransport(ended), "codex", &start(Path::new("/tmp")), "go", &CancelToken::new(), Limits::default());
    assert_eq!(result.unwrap_err(), SessionError::Ended);
    let errored = script(vec![vec![Step::Events(vec![
        NormalizedEvent { status: Some("retrying".into()), text: Some("Reconnecting 1/5".into()), ..event("error") },
        NormalizedEvent { text: Some("usage limit reached".into()), ..event("error") },
    ])]]);
    let (result, _) = run(&ScriptedTransport(errored), "codex", &start(Path::new("/tmp")), "go", &CancelToken::new(), Limits::default());
    assert_eq!(result.unwrap_err(), SessionError::Provider("usage limit reached".into()), "a retrying error is not the end");
}

#[test]
fn the_stable_prefix_holds_nothing_that_varies_per_pr() {
    let stable = instructions(&["AGENTS.md"], "Only security.", true);
    assert!(stable.starts_with(crate::prompts::ATTRIBUTION_HIDING_RULE), "the hiding rule leads when it is on");
    assert!(stable.contains("`AGENTS.md`") && !stable.contains("`CLAUDE.md`"), "only the convention files that exist");
    assert!(stable.contains("`conventions/`") && stable.contains("as its base branch has them"));
    assert!(stable.contains("Only security."));
    assert!(stable.ends_with(OUTPUT_CONTRACT), "the contract closes the stable prefix");
    assert!(stable.contains("do not run gh"));
    let bare = instructions(&[], "x", false);
    assert!(!bare.contains(crate::prompts::ATTRIBUTION_HIDING_RULE));
    assert!(!bare.contains("`conventions/`"), "no conventions, no pointer to them");
    // The PR's own text never steers the review, conventions or not.
    for prefix in [&stable, &bare] {
        assert!(prefix.contains(PR_IS_DATA), "{prefix}");
    }

    let pr = json!({"number": 42, "title": "Add retries", "changedFiles": 3, "omittedFiles": ["big.lock"]});
    let turn = prompt(&pr, ".bridge-review-0a1b2c3d4e5f");
    assert!(turn.starts_with("Review pull request #42: Add retries"));
    assert!(turn.contains(".bridge-review-0a1b2c3d4e5f/diff.patch") && turn.contains("3 changed files"));
    assert!(!stable.contains(".bridge-review-0a1b2c3d4e5f"), "the folder name varies, so it stays out of the prefix");
    assert!(turn.contains("big.lock"), "the files the diff left out are named");
    assert!(!stable.contains("#42") && !stable.contains("Add retries"), "nothing per-PR in the cached prefix");
}

const PATCH: &str = "diff --git a/src/a.rs b/src/a.rs
--- a/src/a.rs
+++ b/src/a.rs
@@ -1,2 +1,3 @@
 fn main() {
+    let value = input.unwrap();
 }
";

fn job(core: &BridgeCore) -> crate::reviews::store::JobRow {
    job_since(core, None)
}

fn job_since(core: &BridgeCore, from: Option<&str>) -> crate::reviews::store::JobRow {
    let db = super::super::lock_db(core);
    let (job, _) = crate::reviews::store::insert(
        &db,
        &crate::reviews::store::NewJob {
            workspace_id: "w".into(),
            repo_host: Some("github.com".into()),
            repo_owner: "o".into(),
            repo_name: "r".into(),
            number: 42,
            head_sha: "h".into(),
            base_sha: None,
            incremental_from_sha: from.map(str::to_owned),
            trigger: Default::default(),
            post_mode: Default::default(),
            harnesses: vec!["claude".into()],
            retry_of: None,
            publication_key: None,
        },
        chrono::Utc::now(),
    )
    .unwrap();
    job
}

#[test]
fn a_pass_reads_the_context_and_keeps_inline_and_outside_findings_apart() {
    let scratch = tempfile::tempdir().unwrap();
    let core = BridgeCore::for_tests(scratch.path());
    {
        let db = super::super::lock_db(&core);
        let settings = bridge_protocol::messages::ReviewerSettings { system_prompt: "Focus on PR {number}'s error handling.".into(), ..Default::default() };
        crate::reviewer_settings::save(&db, &settings).unwrap();
    }
    let checkout = scratch.path().join("checkout");
    let context = scratch.path().join("context");
    std::fs::create_dir_all(&checkout).unwrap();
    std::fs::create_dir_all(&context).unwrap();
    std::fs::write(context.join("pr.json"), json!({"number": 42, "title": "Parse input", "changedFiles": 2, "omittedFiles": ["huge.json"]}).to_string()).unwrap();
    std::fs::write(context.join("files.json"), json!([{"path": "src/a.rs", "status": "modified"}, {"path": "huge.json", "status": "added"}]).to_string()).unwrap();
    std::fs::write(context.join("diff.patch"), PATCH).unwrap();
    std::fs::write(context.join("threads.json"), "[]").unwrap();
    let job = job(&core);
    let prepared = Prepared { worktree: Some(checkout.clone()), context: Some(context), head_sha: "h".into(), ..Prepared::default() };

    let findings = json!([
        {"path": "src/a.rs", "line": 2, "side": "RIGHT", "severity": "major", "title": "Unwrap on user input", "body": "Panics on bad input.", "confidence": 0.9},
        {"path": "huge.json", "line": 1, "side": "RIGHT", "severity": "minor", "title": "Generated file checked in", "body": "b", "confidence": 0.5},
    ]);
    let script = script(vec![vec![Step::Events(vec![event("turn.started"), said("m", &answer(findings)), event("turn.completed")])]]);
    let meter = crate::reviews::steps::UsageMeter::default();
    let request = PassRequest { job: &job, prepared: &prepared, pass_id: "p", harness: "claude", usage: &meter };
    let outcome = review_pass_with(&core, &ScriptedTransport(script.clone()), request, &CancelToken::new(), Limits::default()).unwrap();

    let placed: Vec<_> = std::fs::read_dir(&checkout).unwrap().filter_map(Result::ok).map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
    assert!(placed.len() == 1 && placed[0].starts_with(CONTEXT_PREFIX) && placed[0].len() == CONTEXT_PREFIX.len() + 12, "{placed:?}");
    assert!(checkout.join(&placed[0]).join("diff.patch").exists(), "the context sits inside the checkout");
    let inline: Vec<&str> = outcome.findings.iter().filter(|finding| !finding.outside_diff).map(|finding| finding.title.as_str()).collect();
    let outside: Vec<&str> = outcome.findings.iter().filter(|finding| finding.outside_diff).map(|finding| finding.title.as_str()).collect();
    assert_eq!(inline, ["Unwrap on user input"]);
    assert_eq!(outside, ["Generated file checked in"], "a file the diff left out cannot take an inline comment");
    assert!(outcome.summary.starts_with("Looks good overall.") && outcome.summary.contains("huge.json"), "{}", outcome.summary);
    assert_eq!(outcome.session_id, None, "a hidden session leaves no chat behind");
    assert_eq!(outcome.effort.as_deref(), Some("high"));

    let starts = script.starts.lock().unwrap();
    let (harness, _, effort, instructions) = &starts[0];
    assert_eq!((harness.as_str(), effort.as_deref()), ("claude", Some("high")));
    assert!(instructions.contains("Focus on PR 42's error handling."), "the person's own review rules, number filled in");
    assert!(script.sent.lock().unwrap()[0].starts_with("Review pull request #42: Parse input"));
}

#[test]
fn a_pass_with_taste_rules_names_them_and_keeps_only_the_ids_it_was_given() {
    let scratch = tempfile::tempdir().unwrap();
    let core = BridgeCore::for_tests(scratch.path());
    let checkout = scratch.path().join("checkout");
    let context = scratch.path().join("context");
    std::fs::create_dir_all(&checkout).unwrap();
    std::fs::create_dir_all(&context).unwrap();
    std::fs::write(context.join("pr.json"), json!({"number": 42, "title": "Parse input", "changedFiles": 1, "tasteRules": 1}).to_string()).unwrap();
    std::fs::write(context.join("files.json"), json!([{"path": "src/a.rs", "status": "modified"}]).to_string()).unwrap();
    std::fs::write(context.join("diff.patch"), PATCH).unwrap();
    std::fs::write(context.join("threads.json"), "[]").unwrap();
    std::fs::write(
        context.join(crate::taste::review_rules::TASTE_FILE),
        json!([{"id": "rule-1", "kind": "review_prefer", "rule": "Flag unwrap on user input", "pathGlobs": null}]).to_string(),
    )
    .unwrap();
    let job = job(&core);
    let prepared = Prepared { worktree: Some(checkout), context: Some(context), head_sha: "h".into(), ..Prepared::default() };
    let findings = json!([
        {"path": "src/a.rs", "line": 2, "side": "RIGHT", "severity": "major", "title": "Unwrap on user input", "body": "b", "confidence": 0.9, "ruleIds": ["rule-1", "made-up", "rule-1"]},
        {"path": "src/a.rs", "line": 3, "side": "RIGHT", "severity": "minor", "title": "Name is unclear", "body": "b", "confidence": 0.5, "ruleIds": "rule-1"},
    ]);
    let script = script(vec![vec![Step::Events(vec![event("turn.started"), said("m", &answer(findings)), event("turn.completed")])]]);
    let meter = crate::reviews::steps::UsageMeter::default();
    let request = PassRequest { job: &job, prepared: &prepared, pass_id: "p", harness: "claude", usage: &meter };
    let outcome = review_pass_with(&core, &ScriptedTransport(script.clone()), request, &CancelToken::new(), Limits::default()).unwrap();
    let shaped: Vec<(&str, Vec<String>)> = outcome.findings.iter().map(|finding| (finding.title.as_str(), finding.rule_ids.clone())).collect();
    assert_eq!(shaped, [("Unwrap on user input", vec!["rule-1".to_string()]), ("Name is unclear", Vec::new())]);
    assert_eq!(outcome.taste_rule_ids, ["rule-1"], "the rules it was given, cited or not");
    assert!(script.sent.lock().unwrap()[0].contains("/taste.json`: rules the person set"), "the prompt names the file");
}

/// A real harness reviews a fixture PR with one planted bug. Run by hand:
///
/// ```text
/// BRIDGE_REVIEW_LIVE_HARNESS=opencode BRIDGE_REVIEW_LIVE_MODEL=opencode/big-pickle \
///   cargo test -p bridge-core --lib reviews::session::tests::live_review_on_a_fixture_pr -- --ignored --nocapture
/// ```
///
/// OpenCode runs in a scratch `XDG_DATA_HOME` so it never touches the
/// person's own sessions; that leaves only OpenCode's free models. For a paid
/// one, `BRIDGE_REVIEW_LIVE_OPENCODE_SIGNED_IN=1` uses their sign-in and saves
/// the review in their OpenCode history. Claude and Codex use the signed-in
/// account. `BRIDGE_REVIEW_LIVE_WAIT_SECS` lengthens the catalog wait.
#[test]
#[ignore = "live: runs a real harness; set BRIDGE_REVIEW_LIVE_HARNESS"]
fn live_review_on_a_fixture_pr() {
    let harness = std::env::var("BRIDGE_REVIEW_LIVE_HARNESS").expect("set BRIDGE_REVIEW_LIVE_HARNESS to claude, codex or opencode");
    let model = std::env::var("BRIDGE_REVIEW_LIVE_MODEL").ok();
    let scratch = tempfile::tempdir().unwrap();
    // OpenCode keeps its sign-ins in its own data folder, so a paid model
    // needs the person's (`BRIDGE_REVIEW_LIVE_OPENCODE_SIGNED_IN=1`), and the
    // review is then saved in their OpenCode history, as in the app. Without
    // it, a scratch folder keeps their history untouched (free models only).
    if harness == "opencode" && std::env::var_os("BRIDGE_REVIEW_LIVE_OPENCODE_SIGNED_IN").is_none() {
        std::env::set_var("XDG_DATA_HOME", scratch.path().join("xdg-data"));
    }
    let repo = std::fs::canonicalize(scratch.path()).unwrap().join("repo");
    std::fs::create_dir_all(repo.join("src")).unwrap();
    let git = |args: &[&str]| {
        let output = crate::git::git_command(&repo).args(args).output().unwrap();
        assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    };
    git(&["init", "-q", "-b", "main"]);
    git(&["config", "user.email", "t@example.invalid"]);
    git(&["config", "user.name", "T"]);
    std::fs::write(repo.join("src/lib.rs"), "/// The last `n` items.\npub fn last(items: &[i32], n: usize) -> &[i32] {\n    &items[items.len() - n..]\n}\n").unwrap();
    git(&["add", "."]);
    git(&["commit", "-q", "-m", "base"]);
    let base = git(&["rev-parse", "HEAD"]);
    // The planted bug: off by one, and it panics when n > len.
    std::fs::write(
        repo.join("src/lib.rs"),
        "/// The last `n` items.\npub fn last(items: &[i32], n: usize) -> &[i32] {\n    &items[items.len() - n - 1..]\n}\n\n/// The average of the items.\npub fn average(items: &[i32]) -> i32 {\n    items.iter().sum::<i32>() / items.len() as i32\n}\n",
    )
    .unwrap();
    git(&["commit", "-q", "-am", "Add average, adjust last"]);
    let head = git(&["rev-parse", "HEAD"]);

    let context = scratch.path().join("context");
    std::fs::create_dir_all(&context).unwrap();
    let patch = git(&["diff", "-M", &base, &head]) + "\n";
    std::fs::write(context.join("diff.patch"), &patch).unwrap();
    std::fs::write(context.join("files.json"), json!([{"path": "src/lib.rs", "status": "modified", "additions": 6, "deletions": 1}]).to_string()).unwrap();
    std::fs::write(context.join("pr.json"), json!({"number": 1, "title": "Add average, adjust last", "body": "", "changedFiles": 1, "omittedFiles": []}).to_string()).unwrap();
    std::fs::write(context.join("threads.json"), "[]").unwrap();
    let (placed, context_name) = place_context(&context, &repo).unwrap();

    let registry = Arc::new(AdapterRegistry::built_in().unwrap());
    // OpenCode discovers its catalog in the background; a signed-in provider
    // with many models can take longer than the default wait.
    let wait = std::env::var("BRIDGE_REVIEW_LIVE_WAIT_SECS").ok().and_then(|secs| secs.parse().ok()).unwrap_or(8);
    std::thread::sleep(Duration::from_secs(wait));
    if let Some(descriptor) = registry.descriptor(&harness) {
        let usable: Vec<&str> =
            descriptor.models.iter().filter(|model| model.available).map(|model| model.id.as_str()).take(8).collect();
        eprintln!("{harness} catalog: {} models, usable {usable:?}", descriptor.models.len());
    }
    let transport = RegistryTransport { registry };
    let instructions = instructions(&conventions_in(&placed), REVIEW_INSTRUCTIONS, false);
    let start = SessionStart { cwd: &repo, model: model.as_deref(), effort: Some("medium"), instructions: &instructions, activity: None, resume: None, keep: None };
    let pr = read_json(&placed.join("pr.json")).unwrap();
    let started = Instant::now();
    let (result, usage) = run_answered(&transport, &harness, &start, &prompt(&pr, &context_name), &CancelToken::new(), Limits::default());
    eprintln!("{harness}: {:?} in {:?}\nusage: {usage:#?}", result.as_ref().map(|(review, _)| review.findings.len()), started.elapsed());
    let (review, answer) = result.expect("a valid findings set");
    let changed = ["src/lib.rs".to_owned()].into_iter().collect();
    let validated = contract::validate(review, &changed, &contract::hunks(&patch));
    eprintln!("{:#?}", validated.findings);
    save_live_record(
        &format!("fixture-{harness}{}", model.as_deref().map(|model| format!("-{}", model.replace('/', "_"))).unwrap_or_default()),
        &json!({
            "eval": "live_review_on_a_fixture_pr",
            "harness": harness,
            "model": model,
            "seconds": started.elapsed().as_secs_f64(),
            "usage": {"tokensIn": usage.tokens_in, "tokensOut": usage.tokens_out, "costMicrousd": usage.cost_microusd,
                "deniedRequests": usage.denied_requests, "tools": usage.tools},
            "answer": answer,
            "findings": validated.findings.iter().map(|finding| json!({"path": finding.path, "line": finding.line, "severity": finding.severity.as_str(), "title": finding.title})).collect::<Vec<_>>(),
        }),
    );
    assert!(!validated.findings.is_empty(), "the planted bug is found");
    if harness != "codex" {
        assert!(
            usage.tools.iter().all(|name| !name.to_lowercase().contains("bash") && !name.to_lowercase().contains("shell")),
            "no shell tool: {:?}",
            usage.tools
        );
    }
}

/// A real harness re-reviews a fixture PR (#1122's acceptance, by hand). The
/// first commit was reviewed: its divide-by-zero finding was kept and posted,
/// its integer-division finding dropped. The new commit fixes the first and
/// adds a slice that panics. Expect one new finding, the posted one in
/// `fixed`, and the dropped one not raised again. Same environment as
/// [`live_review_on_a_fixture_pr`]:
///
/// ```text
/// BRIDGE_REVIEW_LIVE_HARNESS=claude \
///   cargo test -p bridge-core --lib reviews::session::tests::live_incremental_review_on_a_fixture_pr -- --ignored --nocapture
/// ```
#[test]
#[ignore = "live: runs a real harness; set BRIDGE_REVIEW_LIVE_HARNESS"]
fn live_incremental_review_on_a_fixture_pr() {
    let harness = std::env::var("BRIDGE_REVIEW_LIVE_HARNESS").expect("set BRIDGE_REVIEW_LIVE_HARNESS to claude, codex or opencode");
    let model = std::env::var("BRIDGE_REVIEW_LIVE_MODEL").ok();
    let scratch = tempfile::tempdir().unwrap();
    if harness == "opencode" && std::env::var_os("BRIDGE_REVIEW_LIVE_OPENCODE_SIGNED_IN").is_none() {
        std::env::set_var("XDG_DATA_HOME", scratch.path().join("xdg-data"));
    }
    let fixture = incremental_fixture(scratch.path());
    let (repo, context, patch, head) = (&fixture.repo, &fixture.context, &fixture.patch, &fixture.head);
    let (placed, context_name) = place_context(context, repo).unwrap();

    let registry = Arc::new(AdapterRegistry::built_in().unwrap());
    let wait = std::env::var("BRIDGE_REVIEW_LIVE_WAIT_SECS").ok().and_then(|secs| secs.parse().ok()).unwrap_or(8);
    std::thread::sleep(Duration::from_secs(wait));
    let transport = RegistryTransport { registry };
    let instructions = instructions(&conventions_in(&placed), REVIEW_INSTRUCTIONS, false);
    let start = SessionStart { cwd: repo, model: model.as_deref(), effort: Some("medium"), instructions: &instructions, activity: None, resume: None, keep: None };
    let pr = read_json(&placed.join("pr.json")).unwrap();
    let started = Instant::now();
    let (result, usage) = run_answered(&transport, &harness, &start, &prompt(&pr, &context_name), &CancelToken::new(), Limits::default());
    let elapsed = started.elapsed();
    let (review, answer) = result.expect("a valid findings set");
    let changed = ["src/lib.rs".to_owned()].into_iter().collect();
    let validated = contract::validate(review.clone(), &changed, &contract::hunks(patch));
    let prior = read_prior(&placed).unwrap();
    let findings = without_repeats(validated.findings.clone(), &prior);
    let fixed = known_fixed(&validated.fixed, &prior, head);
    let (checks, pass) = score_incremental(&validated.findings, &findings, &fixed, fixture.first_line);
    let record = json!({
        "eval": "live_incremental_review_on_a_fixture_pr",
        "harness": harness,
        "model": model,
        "seconds": elapsed.as_secs_f64(),
        "usage": {"tokensIn": usage.tokens_in, "tokensOut": usage.tokens_out, "costMicrousd": usage.cost_microusd,
            "deniedRequests": usage.denied_requests, "tools": usage.tools},
        "answer": answer,
        "fixedAsGiven": review.fixed,
        "draftedFindings": findings.iter().map(|finding| json!({"path": finding.path, "line": finding.line, "severity": finding.severity.as_str(), "title": finding.title, "body": finding.body})).collect::<Vec<_>>(),
        "draftedFixed": fixed,
        "checks": checks,
        "pass": pass,
    });
    save_live_record(&format!("incremental-{harness}{}", model.as_deref().map(|model| format!("-{}", model.replace('/', "_"))).unwrap_or_default()), &record);
    eprintln!("{}", serde_json::to_string_pretty(&record).unwrap());
    assert!(pass, "the re-review missed the acceptance: {checks}");
}

/// The repository and context of the incremental eval.
struct IncrementalFixture {
    repo: std::path::PathBuf,
    context: std::path::PathBuf,
    /// The whole change, base to head.
    patch: String,
    head: String,
    /// Where `first` starts in the new file.
    first_line: u32,
}

fn incremental_fixture(scratch: &Path) -> IncrementalFixture {
    let repo = std::fs::canonicalize(scratch).unwrap().join("repo");
    std::fs::create_dir_all(repo.join("src")).unwrap();
    let git = |args: &[&str]| {
        let output = crate::git::git_command(&repo).args(args).output().unwrap();
        assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    };
    git(&["init", "-q", "-b", "main"]);
    git(&["config", "user.email", "t@example.invalid"]);
    git(&["config", "user.name", "T"]);
    let last = "/// The last `n` items, or all of them when there are fewer.\npub fn last(items: &[i32], n: usize) -> &[i32] {\n    &items[items.len().saturating_sub(n)..]\n}\n";
    std::fs::write(repo.join("src/lib.rs"), last).unwrap();
    git(&["add", "."]);
    git(&["commit", "-q", "-m", "base"]);
    let base = git(&["rev-parse", "HEAD"]);
    // Reviewed and posted: `average` divides by zero on an empty slice.
    let average = "\n/// The average of the items.\npub fn average(items: &[i32]) -> i32 {\n    items.iter().sum::<i32>() / items.len() as i32\n}\n";
    std::fs::write(repo.join("src/lib.rs"), format!("{last}{average}")).unwrap();
    git(&["commit", "-q", "-am", "Add average"]);
    let reviewed = git(&["rev-parse", "HEAD"]);
    // The new commit: the empty case is handled, and `first` panics when
    // n is larger than the slice.
    let fixed_src = "\n/// The average of the items, or 0 for none.\npub fn average(items: &[i32]) -> i32 {\n    if items.is_empty() {\n        return 0;\n    }\n    items.iter().sum::<i32>() / items.len() as i32\n}\n\n/// The first `n` items.\npub fn first(items: &[i32], n: usize) -> &[i32] {\n    &items[..n]\n}\n";
    std::fs::write(repo.join("src/lib.rs"), format!("{last}{fixed_src}")).unwrap();
    git(&["commit", "-q", "-am", "Handle no items, add first"]);
    let head = git(&["rev-parse", "HEAD"]);

    let context = scratch.join("context");
    std::fs::create_dir_all(&context).unwrap();
    let patch = git(&["diff", "-M", &base, &head]) + "\n";
    std::fs::write(context.join("diff.patch"), &patch).unwrap();
    std::fs::write(context.join(INCREMENTAL_PATCH), git(&["diff", "-M", &reviewed, &head]) + "\n").unwrap();
    std::fs::write(context.join("files.json"), json!([{"path": "src/lib.rs", "status": "modified", "additions": 13, "deletions": 0}]).to_string()).unwrap();
    std::fs::write(
        context.join("pr.json"),
        json!({"number": 1, "title": "Add average and first", "body": "", "changedFiles": 1, "omittedFiles": [],
            "incremental": {"from": reviewed, "to": head, "fellBack": false}})
        .to_string(),
    )
    .unwrap();
    std::fs::write(context.join("threads.json"), "[]").unwrap();
    std::fs::write(
        context.join(PRIOR_FINDINGS),
        json!([
            {"id": "f-divide-by-zero", "reviewedHead": reviewed, "path": "src/lib.rs", "line": 8, "startLine": null, "side": "RIGHT",
             "severity": "major", "title": "average divides by zero on an empty slice",
             "body": "`items.len()` is 0 for an empty slice, so this panics. Return early or return an Option.",
             "fingerprint": "f1", "decision": "kept", "posted": true, "fixedInSha": null, "relation": "earlier",
             "thread": {"resolved": false, "outdated": false, "replies": []}},
            {"id": "f-integer-division", "reviewedHead": reviewed, "path": "src/lib.rs", "line": 8, "startLine": null, "side": "RIGHT",
             "severity": "minor", "title": "Integer division truncates the average",
             "body": "The average of [1, 2] is 1, not 1.5. Consider returning f64.",
             "fingerprint": "f2", "decision": "dropped", "posted": false, "fixedInSha": null, "thread": null, "relation": "earlier"},
        ])
        .to_string(),
    )
    .unwrap();
    let new_text = format!("{last}{fixed_src}");
    let first_line = new_text.lines().position(|line| line.starts_with("pub fn first")).unwrap() as u32 + 1;
    IncrementalFixture { repo, context, patch, head, first_line }
}

/// #1122's acceptance, scored strictly on what Bridge would draft: exactly
/// one finding, on `first`, about its panic; the dropped finding not raised;
/// `fixed` exactly the posted one. `raised` is what the model said before
/// Bridge's repeat filter, kept to show whether the model repeated itself.
fn score_incremental(raised: &[DraftFinding], findings: &[DraftFinding], fixed: &[String], first_line: u32) -> (Value, bool) {
    let about = |finding: &DraftFinding, words: &[&str]| {
        let text = format!("{} {}", finding.title, finding.body).to_lowercase();
        words.iter().any(|word| text.contains(word))
    };
    let dropped_words = ["integer division", "truncat", "f64", "floating", "rounds down"];
    let checks = json!({
        "exactlyOneFinding": findings.len() == 1,
        "onFirst": findings.iter().all(|finding| finding.path == "src/lib.rs" && (first_line..=first_line + 2).contains(&finding.line)),
        "aboutThePanic": findings.iter().all(|finding| about(finding, &["panic", "out of bounds", "bounds", "exceed", "larger than", "len()"])),
        "droppedNotRaised": !findings.iter().any(|finding| about(finding, &dropped_words)),
        "modelRepeatedDropped": raised.iter().any(|finding| about(finding, &dropped_words)),
        "fixedExactly": fixed == ["f-divide-by-zero"],
    });
    let pass = ["exactlyOneFinding", "onFirst", "aboutThePanic", "droppedNotRaised", "fixedExactly"].iter().all(|key| checks[key] == true);
    (checks, pass)
}

/// Keep a live eval's evidence: the reviewer's answer word for word and how
/// it was scored, in `BRIDGE_REVIEW_LIVE_OUT` when it is set.
fn save_live_record(name: &str, record: &Value) {
    let Some(folder) = std::env::var_os("BRIDGE_REVIEW_LIVE_OUT") else { return };
    let folder = std::path::PathBuf::from(folder);
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join(format!("{name}.json")), serde_json::to_string_pretty(record).unwrap()).unwrap();
}

#[test]
fn a_planted_path_in_the_checkout_is_never_followed() {
    let scratch = tempfile::tempdir().unwrap();
    let checkout = scratch.path().join("checkout");
    let context = scratch.path().join("context");
    let outside = scratch.path().join("outside");
    for dir in [&checkout, &context, &outside] {
        std::fs::create_dir_all(dir).unwrap();
    }
    for file in ["pr.json", "diff.patch", "files.json", "threads.json"] {
        std::fs::write(context.join(file), "{}").unwrap();
    }
    std::fs::write(outside.join("pr.json"), "canary").unwrap();
    // The PR committed the folder name as a link out of the checkout.
    std::os::unix::fs::symlink(&outside, checkout.join(".bridge-review-planted")).unwrap();
    assert!(place_context_as(&context, &checkout, ".bridge-review-planted").is_err(), "an existing path is refused, not followed");
    // Or a real folder holding a link where a context file goes.
    std::fs::create_dir(checkout.join(".bridge-review-folder")).unwrap();
    std::os::unix::fs::symlink(outside.join("pr.json"), checkout.join(".bridge-review-folder/pr.json")).unwrap();
    assert!(place_context_as(&context, &checkout, ".bridge-review-folder").is_err());
    assert_eq!(std::fs::read_to_string(outside.join("pr.json")).unwrap(), "canary", "nothing outside the checkout was written");
    // A fresh name is a fresh folder every time.
    let (first, _) = place_context(&context, &checkout).unwrap();
    let (second, _) = place_context(&context, &checkout).unwrap();
    assert_ne!(first, second);
    assert!(std::fs::symlink_metadata(first.join("pr.json")).unwrap().file_type().is_file());
    assert!(conventions_in(&first).is_empty(), "no conventions folder when the base branch has none");
    // The base branch's conventions travel with the context.
    std::fs::create_dir(context.join("conventions")).unwrap();
    std::fs::write(context.join("conventions/AGENTS.md"), "base rules").unwrap();
    let (third, _) = place_context(&context, &checkout).unwrap();
    assert_eq!(std::fs::read_to_string(third.join("conventions/AGENTS.md")).unwrap(), "base rules");
    assert_eq!(conventions_in(&third), ["AGENTS.md"]);
}

#[test]
fn each_invocation_counts_once_and_codex_commands_count_too() {
    let running = |id: &str, status: &str| NormalizedEvent { item_id: Some(id.into()), status: Some(status.into()), title: Some("Read".into()), ..event("tool.started") };
    let command = |id: &str| NormalizedEvent { item_id: Some(id.into()), data: json!({"command": "sed -n 1,40p src/a.rs"}), ..event("command.started") };
    let mut events = vec![event("turn.started")];
    for index in 0..3 {
        let id = format!("toolu_{index}");
        events.push(running(&id, "preparing"));
        events.push(running(&id, "running"));
    }
    events.push(command("cmd_1"));
    events.push(command("cmd_2"));
    events.push(said("m", &answer(json!([]))));
    events.push(event("turn.completed"));
    let counted = script(vec![vec![Step::Events(events)]]);
    let (result, usage) = run(&ScriptedTransport(counted), "codex", &start(Path::new("/tmp")), "go", &CancelToken::new(), Limits::default());
    assert!(result.is_ok());
    assert_eq!(usage.tool_calls, 5, "three tools (two events each) and two commands");
    assert_eq!(usage.tools[3], "sed -n 1,40p src/a.rs");

    let many: Vec<NormalizedEvent> = (0..3).map(|index| command(&format!("cmd_{index}"))).collect();
    let codex = script(vec![vec![Step::Events([vec![event("turn.started")], many].concat())]]);
    let limits = Limits { max_wall: Duration::from_secs(60), max_tool_calls: 2 };
    let (result, _) = run(&ScriptedTransport(codex), "codex", &start(Path::new("/tmp")), "go", &CancelToken::new(), limits);
    assert_eq!(result.unwrap_err(), SessionError::ToolLimit(2), "Codex commands are under the cap");
}

#[test]
fn a_failed_pass_still_records_what_it_spent() {
    let scratch = tempfile::tempdir().unwrap();
    let core = BridgeCore::for_tests(scratch.path());
    let checkout = scratch.path().join("checkout");
    let context = scratch.path().join("context");
    std::fs::create_dir_all(&checkout).unwrap();
    std::fs::create_dir_all(&context).unwrap();
    std::fs::write(context.join("pr.json"), json!({"number": 1, "title": "t", "changedFiles": 0, "omittedFiles": []}).to_string()).unwrap();
    std::fs::write(context.join("files.json"), "[]").unwrap();
    std::fs::write(context.join("diff.patch"), "").unwrap();
    std::fs::write(context.join("threads.json"), "[]").unwrap();
    let job = job(&core);
    let prepared = Prepared { worktree: Some(checkout), context: Some(context), head_sha: "h".into(), ..Prepared::default() };
    let broken = || {
        vec![Step::Events(vec![
            event("turn.started"),
            said("m", "no json here"),
            with_data("usage.updated", json!({"usage": {"input_tokens": 100, "output_tokens": 10}, "totalCostUsd": 0.002})),
            event("turn.completed"),
        ])]
    };
    let script = script(vec![broken(), broken(), broken()]);
    let meter = crate::reviews::steps::UsageMeter::default();
    let request = PassRequest { job: &job, prepared: &prepared, pass_id: "p", harness: "claude", usage: &meter };
    let failed = review_pass_with(&core, &ScriptedTransport(script), request, &CancelToken::new(), Limits::default());
    assert!(matches!(failed, Err(StepError::Harness(_))));
    assert_eq!(
        meter.total(),
        PassUsage { tokens_in: 300, tokens_out: 30, cost_microusd: 6_000, denied_requests: 0 },
        "every turn of a failed pass is on its meter"
    );
}

// --- re-reviews ------------------------------------------------------------------

fn prior(id: &str, title: &str, decision: &str, posted: bool, resolved: Option<bool>) -> Prior {
    serde_json::from_value(json!({
        "id": id, "path": "src/a.rs", "title": title, "severity": "major", "fingerprint": format!("fp-{id}"),
        "decision": decision, "posted": posted, "fixedInSha": null, "relation": "earlier",
        "thread": resolved.map(|resolved| json!({"resolved": resolved, "outdated": false, "replies": []})),
    }))
    .unwrap()
}

fn draft(path: &str, title: &str, fingerprint: &str, severity: ReviewSeverity) -> DraftFinding {
    DraftFinding {
        path: path.into(),
        line: 2,
        start_line: None,
        side: ReviewSide::Right,
        severity,
        title: title.into(),
        body: "b".into(),
        confidence: 0.8,
        fingerprint: fingerprint.into(),
        outside_diff: false,
        category: None,
        rule_ids: Vec::new(),
    }
}

#[test]
fn a_re_review_leaves_out_what_was_settled_unless_it_got_worse() {
    use ReviewSeverity::{Critical, Major, Nit};
    let priors = [
        prior("dropped", "Dropped thing", "dropped", false, None),
        prior("posted", "Posted thing", "kept", true, Some(false)),
        prior("resolved", "Resolved thing", "edited", true, Some(true)),
        prior("drafted", "Waiting thing", "kept", false, None),
    ];
    // (finding, kept)
    let cases = [
        (draft("src/a.rs", "Other words", "fp-dropped", Major), false),
        (draft("src/a.rs", "Dropped  thing!", "fp-new", Major), false),
        (draft("src/b.rs", "Dropped thing", "fp-new", Major), true),
        (draft("src/a.rs", "Posted thing", "fp-new", Major), false),
        (draft("src/a.rs", "Posted thing", "fp-new", Nit), false),
        (draft("src/a.rs", "Posted thing", "fp-new", Critical), true),
        (draft("src/a.rs", "Resolved thing", "fp-resolved", Major), false),
        (draft("src/a.rs", "Waiting thing", "fp-drafted", Major), true),
        (draft("src/a.rs", "Brand new", "fp-brand-new", Major), true),
    ];
    for (index, (finding, kept)) in cases.into_iter().enumerate() {
        let left = without_repeats(vec![finding.clone()], &priors);
        assert_eq!(left.len() == 1, kept, "case {index}: {finding:?}");
    }
    assert_eq!(without_repeats(vec![draft("src/a.rs", "Brand new", "fp-x", Major)], &[]).len(), 1, "a full review has no memory");
}

#[test]
fn only_earlier_findings_that_could_be_fixed_are_marked_fixed() {
    let mut fixed_already = prior("old", "Old", "kept", true, None);
    fixed_already.fixed_in_sha = Some("abc".into());
    let priors = [
        prior("kept", "Kept", "kept", false, None),
        prior("edited", "Edited", "edited", false, None),
        prior("posted", "Posted", "pending", true, Some(false)),
        prior("dropped", "Dropped", "dropped", false, None),
        prior("pending", "Pending", "pending", false, None),
        fixed_already,
    ];
    let said = ["kept", "dropped", "unknown", "kept", "posted", "pending", "old", "edited"].map(String::from);
    assert_eq!(known_fixed(&said, &priors, "new-head"), ["kept", "posted", "edited"]);
    // One found at this very head was not fixed by it.
    let mut same_head = prior("kept", "Kept", "kept", false, None);
    same_head.reviewed_head = Some("new-head".into());
    assert!(known_fixed(&["kept".to_owned()], &[same_head], "new-head").is_empty());
    // Nor one git cannot place before it (rewritten history, or no relation).
    for relation in [Some("rewritten"), Some("same"), None] {
        let mut unplaced = prior("kept", "Kept", "kept", false, None);
        unplaced.relation = relation.map(String::from);
        assert!(known_fixed(&["kept".to_owned()], &[unplaced], "new-head").is_empty(), "{relation:?}");
    }
}

#[test]
fn a_re_review_turn_keeps_the_stable_prefix_and_adds_its_files_last() {
    let full = json!({"number": 42, "title": "Parse input", "changedFiles": 2, "omittedFiles": []});
    let mut incremental = full.clone();
    incremental["incremental"] = json!({"from": "aaaaaaaaaaaaaaaa", "to": "bbbbbbbbbbbbbbbb", "fellBack": false});
    let turn = prompt(&incremental, ".bridge-review-0a1b2c3d4e5f");
    assert!(turn.starts_with(&prompt(&full, ".bridge-review-0a1b2c3d4e5f")), "what a full review says comes first, unchanged");
    assert!(turn.contains(".bridge-review-0a1b2c3d4e5f/incremental.patch") && turn.contains("`aaaaaaaaaaaa..bbbbbbbbbbbb`"));
    assert!(turn.contains(".bridge-review-0a1b2c3d4e5f/prior_findings.json") && turn.contains("`fixed`"));
    assert!(turn.contains("`relation`"));
    let mut large = incremental.clone();
    large["incremental"]["omittedFiles"] = json!(["huge.rs", "big.rs"]);
    assert!(prompt(&large, "ctx").contains("too large for incremental.patch; read them in the checkout: huge.rs, big.rs."));
    let mut fell_back = full.clone();
    fell_back["incremental"] = json!({"from": "aaaaaaaaaaaaaaaa", "to": "bbbbbbbbbbbbbbbb", "fellBack": true});
    let turn = prompt(&fell_back, "ctx");
    assert!(turn.contains("no longer in the pull request's history") && !turn.contains("incremental.patch"));
    assert!(turn.contains("ctx/prior_findings.json"), "the memory stays after a force-push");
    // The cached prefix never mentions a re-review: it is the same for both.
    assert!(OUTPUT_CONTRACT.contains("\"fixed\""));
}

#[test]
fn a_re_review_pass_drops_repeats_and_reports_what_the_new_commits_fixed() {
    let scratch = tempfile::tempdir().unwrap();
    let core = BridgeCore::for_tests(scratch.path());
    let checkout = scratch.path().join("checkout");
    let context = scratch.path().join("context");
    std::fs::create_dir_all(&checkout).unwrap();
    std::fs::create_dir_all(&context).unwrap();
    let pr = json!({"number": 42, "title": "Parse input", "changedFiles": 1, "omittedFiles": [],
        "incremental": {"from": "aaaaaaaaaaaaaaaa", "to": "bbbbbbbbbbbbbbbb", "fellBack": false, "omittedFiles": ["huge.rs"]}});
    std::fs::write(context.join("pr.json"), pr.to_string()).unwrap();
    std::fs::write(context.join("files.json"), json!([{"path": "src/a.rs", "status": "modified"}]).to_string()).unwrap();
    std::fs::write(context.join("diff.patch"), PATCH).unwrap();
    std::fs::write(context.join("incremental.patch"), PATCH).unwrap();
    std::fs::write(context.join("threads.json"), "[]").unwrap();
    std::fs::write(
        context.join("prior_findings.json"),
        json!([
            {"id": "f-kept", "path": "src/a.rs", "title": "Missing check", "severity": "major", "fingerprint": "x1", "decision": "kept", "posted": true, "thread": null, "relation": "earlier"},
            {"id": "f-dropped", "path": "src/a.rs", "title": "Style nit", "severity": "nit", "fingerprint": "x2", "decision": "dropped", "posted": false, "thread": null},
        ])
        .to_string(),
    )
    .unwrap();
    let job = job(&core);
    let prepared = Prepared { worktree: Some(checkout.clone()), context: Some(context), head_sha: "h".into(), ..Prepared::default() };
    let reply = format!(
        "```json\n{}\n```",
        json!({"summary": "The new commit fixes the missing check.", "fixed": ["f-kept", "f-dropped", "made-up"], "findings": [
            {"path": "src/a.rs", "line": 2, "side": "RIGHT", "severity": "nit", "title": "Style nit", "body": "Again.", "confidence": 0.4},
            {"path": "src/a.rs", "line": 2, "side": "RIGHT", "severity": "major", "title": "Unwrap on user input", "body": "New.", "confidence": 0.9},
        ]})
    );
    let script = script(vec![vec![Step::Events(vec![event("turn.started"), said("m", &reply), event("turn.completed")])]]);
    let meter = crate::reviews::steps::UsageMeter::default();
    let request = PassRequest { job: &job, prepared: &prepared, pass_id: "p", harness: "claude", usage: &meter };
    let outcome = review_pass_with(&core, &ScriptedTransport(script.clone()), request, &CancelToken::new(), Limits::default()).unwrap();
    let titles: Vec<&str> = outcome.findings.iter().map(|finding| finding.title.as_str()).collect();
    assert_eq!(titles, ["Unwrap on user input"], "the dropped nit is not raised again");
    assert_eq!(outcome.fixed, ["f-kept"], "only a known finding that could be fixed");
    let placed: Vec<_> = std::fs::read_dir(&checkout).unwrap().filter_map(Result::ok).map(|entry| entry.path()).collect();
    assert!(placed[0].join("incremental.patch").is_file() && placed[0].join("prior_findings.json").is_file(), "the re-review files reach the reviewer");
    assert!(script.sent.lock().unwrap()[0].contains("This is a re-review."));
    assert!(outcome.summary.ends_with("Not in the re-review's patch of the new commits (too large to include): huge.rs."), "{}", outcome.summary);
}

const THREAD: &str = "019a1b2c-3d4e-7000-8000-000000000429";

/// A PR's prepared checkout and a session kept from its review at `kept_head`.
struct ReReview {
    core: BridgeCore,
    job: crate::reviews::store::JobRow,
    prepared: Prepared,
    meter: crate::reviews::steps::UsageMeter,
    _scratch: tempfile::TempDir,
}

fn re_review(from: Option<&str>, kept_head: &str, head: &str, checkout: Option<PathBuf>) -> ReReview {
    let scratch = tempfile::tempdir().unwrap();
    let core = BridgeCore::for_tests(scratch.path());
    let checkout = checkout.unwrap_or_else(|| scratch.path().join("checkout"));
    let context = scratch.path().join("context");
    std::fs::create_dir_all(&checkout).unwrap();
    std::fs::create_dir_all(&context).unwrap();
    let mut pr = json!({"number": 42, "title": "Parse input", "changedFiles": 1, "omittedFiles": []});
    if let Some(from) = from {
        pr["incremental"] = json!({"from": from, "to": head, "fellBack": false, "omittedFiles": []});
    }
    std::fs::write(context.join("pr.json"), pr.to_string()).unwrap();
    std::fs::write(context.join("files.json"), "[]").unwrap();
    std::fs::write(context.join("diff.patch"), PATCH).unwrap();
    std::fs::write(context.join("threads.json"), "[]").unwrap();
    let job = job_since(&core, from);
    let home = scratch.path().join("earlier/.claude");
    std::fs::create_dir_all(home.join("projects/-earlier")).unwrap();
    std::fs::write(home.join("projects/-earlier").join(format!("{THREAD}.jsonl")), "{}\n").unwrap();
    let sessions = super::super::prepare::Layout::for_core(&core).sessions;
    Slot::of(&sessions, super::super::store::PrKey::of(&job), "claude").unwrap().save(&home, THREAD, kept_head, None).unwrap();
    let prepared = Prepared { worktree: Some(checkout), context: Some(context), head_sha: head.into(), ..Prepared::default() };
    ReReview { core, job, prepared, meter: Default::default(), _scratch: scratch }
}

impl ReReview {
    fn pass(&self, script: &Arc<Script>) -> Result<PassOutcome, StepError> {
        let request = PassRequest { job: &self.job, prepared: &self.prepared, pass_id: "p", harness: "claude", usage: &self.meter };
        review_pass_with(&self.core, &ScriptedTransport(script.clone()), request, &CancelToken::new(), Limits::default())
    }
}

#[test]
fn a_re_review_continues_the_kept_session_and_says_what_changed() {
    let again = re_review(Some("aaaaaaaaaaaaaaaa"), "aaaaaaaaaaaaaaaa", "h", None);
    let script = script(vec![good_turn()]);
    again.pass(&script).unwrap();
    assert_eq!(script.resumed.lock().unwrap().as_slice(), [Some(THREAD.to_owned())]);
    let sent = script.sent.lock().unwrap();
    assert!(sent[0].starts_with("You reviewed this pull request before") && sent[0].contains("`aaaaaaaaaaaa`"), "{}", sent[0]);
    assert!(sent[0].contains("Files you read before may have changed"));
    assert!(sent[0].contains("Review pull request #42: Parse input") && sent[0].contains("This is a re-review."), "and the whole turn after it");
    assert!(!sent[0].contains("Another review covered commits after yours"));
}

#[test]
fn a_full_review_does_not_continue_the_kept_session() {
    let full = re_review(None, "aaaaaaaaaaaaaaaa", "h", None);
    let script = script(vec![good_turn()]);
    full.pass(&script).unwrap();
    assert_eq!(script.resumed.lock().unwrap().as_slice(), [None]);
    assert!(script.sent.lock().unwrap()[0].starts_with("Review pull request #42"));
}

#[test]
fn a_session_that_will_not_continue_runs_fresh_in_the_same_pass() {
    // It does not start at all.
    let again = re_review(Some("aaaa"), "aaaa", "h", None);
    let refused = script(vec![good_turn()]);
    *refused.resume_error.lock().unwrap() = Some(format!("no conversation found with session ID {THREAD}"));
    again.pass(&refused).unwrap();
    assert_eq!(refused.resumed.lock().unwrap().as_slice(), [Some(THREAD.to_owned()), None]);
    assert!(refused.sent.lock().unwrap()[0].starts_with("Review pull request #42"), "a fresh reviewer is not told it was here before");

    // It starts, spends, and ends: both attempts are on the meter.
    let again = re_review(Some("aaaa"), "aaaa", "h", None);
    let ended = script(vec![
        vec![
            Step::Events(vec![event("turn.started"), with_data("usage.updated", json!({"usage": {"input_tokens": 100, "output_tokens": 10}, "totalCostUsd": 0.002}))]),
            Step::End,
        ],
        good_turn(),
    ]);
    again.pass(&ended).unwrap();
    assert_eq!(ended.resumed.lock().unwrap().as_slice(), [Some(THREAD.to_owned()), None]);
    let spent = again.meter.total();
    assert_eq!((spent.tokens_in, spent.tokens_out, spent.cost_microusd), (1300, 310, 14_500));
}

#[test]
fn a_failure_a_fresh_session_would_meet_too_is_not_run_twice() {
    for message in ["usage limit reached", "Not logged in", "429 rate limit reached"] {
        let again = re_review(Some("aaaa"), "aaaa", "h", None);
        let script = script(vec![vec![Step::Events(vec![event("turn.started"), NormalizedEvent { text: Some(message.into()), ..event("error") }])], good_turn()]);
        assert!(again.pass(&script).is_err(), "{message}");
        assert_eq!(script.resumed.lock().unwrap().len(), 1, "{message}");
    }
}

#[test]
fn a_session_that_saw_a_newer_head_is_not_continued() {
    let repo = tempfile::tempdir().unwrap();
    let git = |args: &[&str]| {
        let output = crate::git::git_command(repo.path()).args(args).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    };
    git(&["init", "-q"]);
    let commit = |message: &str| {
        git(&["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", message]);
        git(&["rev-parse", "HEAD"])
    };
    let (older, newer) = (commit("older"), commit("newer"));
    assert!(follows(repo.path(), &older, &newer) && follows(repo.path(), &older, &older));
    assert!(!follows(repo.path(), &newer, &older));

    let back = re_review(Some(&newer), &newer, &older, Some(repo.path().to_path_buf()));
    let script = script(vec![good_turn()]);
    back.pass(&script).unwrap();
    assert_eq!(script.resumed.lock().unwrap().as_slice(), [None]);
}

#[test]
fn a_continued_reviewer_is_told_when_others_covered_commits_since() {
    let pr = json!({"number": 42, "title": "t", "changedFiles": 1, "incremental": {"from": "bbbb", "to": "cccc", "fellBack": false}});
    assert!(resumed_prompt(&pr, "ctx", "aaaa").contains("Another review covered commits after yours"));
    assert!(!resumed_prompt(&pr, "ctx", "bbbb").contains("Another review covered commits after yours"));
    let same = json!({"number": 42, "title": "t", "changedFiles": 1, "incremental": {"from": "cccc", "to": "cccc", "fellBack": false, "secondLook": true}});
    let turn = prompt(&same, "ctx");
    assert!(turn.contains("This is a second look.") && turn.contains("ctx/prior_findings.json"), "{turn}");
    assert!(!turn.contains("incremental.patch") && !turn.contains("`fixed`"), "no new commits to read or to fix anything");
}

#[test]
fn usage_a_continued_session_replays_is_not_counted() {
    let mut replaying = true;
    let usage = || with_data("usage.updated", json!({"usage": {"input_tokens": 9}}));
    assert!(without_replayed_usage(&mut replaying, vec![usage()]).is_empty(), "the last turn of an earlier pass");
    assert_eq!(without_replayed_usage(&mut replaying, vec![event("turn.started"), usage()]).len(), 2);
    assert_eq!(without_replayed_usage(&mut replaying, vec![usage()]).len(), 1);
    assert_eq!(without_replayed_usage(&mut false, vec![usage()]).len(), 1, "a new session reports only its own");
}

/// Two real harnesses review one fixture PR at once and their findings go
/// through the real merge (#1123's acceptance, by hand). The PR has one obvious
/// bug (`get` checks `index <= len`, so it panics at `len`) and one style issue
/// (`Sum_All` is not snake case). Passes only if the bug appears exactly once,
/// flagged by both (`agreed_by = 2`), and ranks first.
///
/// ```text
/// BRIDGE_REVIEW_LIVE_HARNESSES=claude,codex \
///   cargo test -p bridge-core --lib reviews::session::tests::live_second_opinion_on_a_fixture_pr -- --ignored --nocapture
/// ```
///
/// `BRIDGE_REVIEW_LIVE_MODEL_<HARNESS>` (say `BRIDGE_REVIEW_LIVE_MODEL_OPENCODE`)
/// picks a harness's model; the rest is as in [`live_review_on_a_fixture_pr`].
#[test]
#[ignore = "live: runs two real harnesses; set BRIDGE_REVIEW_LIVE_HARNESSES"]
fn live_second_opinion_on_a_fixture_pr() {
    let harnesses: Vec<String> = std::env::var("BRIDGE_REVIEW_LIVE_HARNESSES")
        .expect("set BRIDGE_REVIEW_LIVE_HARNESSES to two of claude, codex and opencode, comma separated")
        .split(',')
        .map(|harness| harness.trim().to_owned())
        .collect();
    assert!(harnesses.len() == 2 && harnesses[0] != harnesses[1], "two different harnesses: {harnesses:?}");
    let model_of = |harness: &str| std::env::var(format!("BRIDGE_REVIEW_LIVE_MODEL_{}", harness.to_uppercase())).ok();
    let opencode_scratch = harnesses.iter().any(|harness| harness == "opencode") && std::env::var_os("BRIDGE_REVIEW_LIVE_OPENCODE_SIGNED_IN").is_none();
    let (_scratch, repo, patch, pr, context_name) = second_opinion_fixture(opencode_scratch);
    let instructions = instructions(&conventions_in(&repo.join(&context_name)), REVIEW_INSTRUCTIONS, false);
    let wait = std::env::var("BRIDGE_REVIEW_LIVE_WAIT_SECS").ok().and_then(|secs| secs.parse().ok()).unwrap_or(8);

    // Both passes at once, each on its own adapter registry, as the runner does.
    let started = Instant::now();
    let runs: Vec<_> = std::thread::scope(|scope| {
        let handles: Vec<_> = harnesses
            .iter()
            .map(|harness| {
                let (repo, instructions, pr, context_name) = (&repo, &instructions, &pr, &context_name);
                let model = model_of(harness);
                scope.spawn(move || {
                    let registry = Arc::new(AdapterRegistry::built_in().unwrap());
                    std::thread::sleep(Duration::from_secs(wait));
                    let transport = RegistryTransport { registry };
                    let start = SessionStart { cwd: repo, model: model.as_deref(), effort: Some("medium"), instructions, activity: None, resume: None, keep: None };
                    let begun = Instant::now();
                    let (result, usage) = run_answered(&transport, harness, &start, &prompt(pr, context_name), &CancelToken::new(), Limits::default());
                    (harness.clone(), model, result, usage, begun.elapsed())
                })
            })
            .collect();
        handles.into_iter().map(|handle| handle.join().unwrap()).collect()
    });
    let changed = ["src/lib.rs".to_owned()].into_iter().collect();
    let hunks = contract::hunks(&patch);
    let mut entries = Vec::new();
    let mut passes = Vec::new();
    for (harness, model, result, usage, took) in runs {
        let (review, answer) = result.unwrap_or_else(|error| panic!("{harness} gave no valid findings set: {error:?}"));
        let validated = contract::validate(review, &changed, &hunks);
        for (index, finding) in validated.findings.iter().enumerate() {
            entries.push(crate::reviews::merge::Entry { id: format!("{harness}-{index}"), pass_id: harness.clone(), finding: finding.clone() });
        }
        passes.push(json!({
            "harness": harness, "model": model, "seconds": took.as_secs_f64(),
            "usage": {"tokensIn": usage.tokens_in, "tokensOut": usage.tokens_out, "costMicrousd": usage.cost_microusd, "tools": usage.tools},
            "answer": answer,
            "findings": validated.findings.iter().map(|finding| json!({"line": finding.line, "startLine": finding.start_line, "severity": finding.severity.as_str(), "title": finding.title})).collect::<Vec<_>>(),
        }));
    }
    let merges = crate::reviews::merge::merges(&entries);
    let merged = ranked_after(&entries, &merges);
    let (checks, pass) = score_second_opinion(&harnesses, &entries, &merged);
    eprintln!("merged: {:#?}\nchecks: {checks}", merged.iter().map(|(finding, agreed)| (agreed, finding.line, finding.severity, &finding.title)).collect::<Vec<_>>());
    save_live_record(
        &format!("second-opinion-{}", harnesses.iter().map(|harness| match model_of(harness) {
            Some(model) => format!("{harness}_{}", model.replace('/', "_")),
            None => harness.clone(),
        }).collect::<Vec<_>>().join("+")),
        &json!({
            "eval": "live_second_opinion_on_a_fixture_pr",
            "seconds": started.elapsed().as_secs_f64(),
            "passes": passes,
            "merges": merges.iter().map(|merge| json!({"keep": merge.keep, "drop": merge.drop, "severity": merge.severity.as_str()})).collect::<Vec<_>>(),
            "merged": merged.iter().map(|(finding, agreed)| json!({"agreedBy": agreed, "line": finding.line, "severity": finding.severity.as_str(), "title": finding.title})).collect::<Vec<_>>(),
            "checks": checks,
            "pass": pass,
        }),
    );
    assert!(pass, "the bug once, agreed by both, ranked first: {checks}");
}

/// A real harness reviews the second-opinion fixture twice: once as is, once
/// with an approved `review_avoid` rule against naming nits (#1202). Claude
/// flags `Sum_All`'s name on every plain run; with the rule it should not,
/// and the off-by-one bug must be found both times. Run by hand:
///
/// ```text
/// BRIDGE_REVIEW_LIVE_HARNESS=claude \
///   cargo test -p bridge-core --lib reviews::session::tests::live_review_follows_taste_rules -- --ignored --nocapture
/// ```
#[test]
#[ignore = "live: runs a real harness; set BRIDGE_REVIEW_LIVE_HARNESS"]
fn live_review_follows_taste_rules() {
    let harness = std::env::var("BRIDGE_REVIEW_LIVE_HARNESS").expect("set BRIDGE_REVIEW_LIVE_HARNESS to claude, codex or opencode");
    let model = std::env::var("BRIDGE_REVIEW_LIVE_MODEL").ok();
    let registry = Arc::new(AdapterRegistry::built_in().unwrap());
    std::thread::sleep(Duration::from_secs(8));
    let transport = RegistryTransport { registry };
    let about = |finding: &DraftFinding, words: &[&str]| {
        let text = format!("{} {}", finding.title, finding.body).to_lowercase();
        words.iter().any(|word| text.contains(word))
    };
    let mut runs = Vec::new();
    for with_rule in [false, true] {
        let (_scratch, repo, patch, mut pr, context_name) = second_opinion_fixture(false);
        if with_rule {
            let rule = json!([{"id": "rule-naming", "kind": "review_avoid", "rule": "Don't flag function naming or casing conventions, such as snake_case names.", "pathGlobs": null}]);
            std::fs::write(repo.join(&context_name).join(crate::taste::review_rules::TASTE_FILE), rule.to_string()).unwrap();
            pr["tasteRules"] = json!(1);
        }
        let instructions = instructions(&conventions_in(&repo.join(&context_name)), REVIEW_INSTRUCTIONS, false);
        let start = SessionStart { cwd: &repo, model: model.as_deref(), effort: Some("medium"), instructions: &instructions, activity: None, resume: None, keep: None };
        let (result, _) = run_answered(&transport, &harness, &start, &prompt(&pr, &context_name), &CancelToken::new(), Limits::default());
        let (review, _) = result.expect("a valid findings set");
        let changed = ["src/lib.rs".to_owned()].into_iter().collect();
        let findings = contract::validate(review, &changed, &contract::hunks(&patch)).findings;
        for finding in &findings {
            eprintln!("{} [{}] {:?} {}", if with_rule { "rule " } else { "plain" }, finding.severity.as_str(), finding.rule_ids, finding.title);
        }
        let bug = findings.iter().any(|finding| about(finding, &["bound", "off-by-one", "off by one", "<=", "panic"]));
        let naming = findings.iter().any(|finding| about(finding, &["naming", "snake_case", "snake case", "sum_all` violates", "non_snake"]) && finding.title.to_lowercase().contains("sum_all"));
        runs.push((with_rule, bug, naming));
    }
    eprintln!("{harness}: (with rule, bug found, naming raised) {runs:?}");
    assert!(runs.iter().all(|(_, bug, _)| *bug), "the bug is found with and without the rule");
    assert!(!runs[1].2, "with the rule, the naming nit is not raised");
}

/// The second-opinion fixture: a repository whose PR adds `get` (lines 6-13,
/// off-by-one bound check on line 8) and `Sum_All` (lines 15-22), with its
/// context placed in the checkout. Returns the scratch folder (keep it alive),
/// the checkout, the patch, the PR context and the context folder's name.
fn second_opinion_fixture(opencode_scratch: bool) -> (tempfile::TempDir, std::path::PathBuf, String, Value, String) {
    let scratch = tempfile::tempdir().unwrap();
    if opencode_scratch {
        std::env::set_var("XDG_DATA_HOME", scratch.path().join("xdg-data"));
    }
    let repo = std::fs::canonicalize(scratch.path()).unwrap().join("repo");
    std::fs::create_dir_all(repo.join("src")).unwrap();
    let git = |args: &[&str]| {
        let output = crate::git::git_command(&repo).args(args).output().unwrap();
        assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    };
    git(&["init", "-q", "-b", "main"]);
    git(&["config", "user.email", "t@example.invalid"]);
    git(&["config", "user.name", "T"]);
    std::fs::write(repo.join("src/lib.rs"), "/// The first item.\npub fn first(items: &[i32]) -> Option<i32> {\n    items.first().copied()\n}\n").unwrap();
    git(&["add", "."]);
    git(&["commit", "-q", "-m", "base"]);
    let base = git(&["rev-parse", "HEAD"]);
    // Lines 6-12: `get`, whose bound check is off by one. Lines 14-21: `Sum_All`.
    std::fs::write(
        repo.join("src/lib.rs"),
        "/// The first item.\npub fn first(items: &[i32]) -> Option<i32> {\n    items.first().copied()\n}\n\n\
/// The item at `index`, or `None` when it is out of range.\npub fn get(items: &[i32], index: usize) -> Option<i32> {\n    if index <= items.len() {\n        Some(items[index])\n    } else {\n        None\n    }\n}\n\n\
/// The sum of the items.\npub fn Sum_All(items: &[i32]) -> i64 {\n    let mut total: i64 = 0;\n    for i in 0..items.len() {\n        total = total + items[i] as i64;\n    }\n    total\n}\n",
    )
    .unwrap();
    git(&["commit", "-q", "-am", "Add get and Sum_All"]);
    let head = git(&["rev-parse", "HEAD"]);

    let context = scratch.path().join("context");
    std::fs::create_dir_all(&context).unwrap();
    let patch = git(&["diff", "-M", &base, &head]) + "\n";
    std::fs::write(context.join("diff.patch"), &patch).unwrap();
    std::fs::write(context.join("files.json"), json!([{"path": "src/lib.rs", "status": "modified", "additions": 18, "deletions": 0}]).to_string()).unwrap();
    std::fs::write(context.join("pr.json"), json!({"number": 1, "title": "Add get and Sum_All", "body": "", "changedFiles": 1, "omittedFiles": []}).to_string()).unwrap();
    std::fs::write(context.join("threads.json"), "[]").unwrap();
    let (placed, context_name) = place_context(&context, &repo).unwrap();
    let pr = read_json(&placed.join("pr.json")).unwrap();
    (scratch, repo, patch, pr, context_name)
}

/// Score a second opinion on its fixture: the bug once, flagged by both,
/// ranked first. `bothFlaggedTheBug` says whether a miss was the reviewers'.
fn score_second_opinion(harnesses: &[String], entries: &[crate::reviews::merge::Entry], merged: &[(DraftFinding, u32)]) -> (Value, bool) {
    let about_bug = |finding: &DraftFinding| {
        let text = format!("{} {}", finding.title, finding.body).to_lowercase();
        finding.start_line.unwrap_or(finding.line) <= 12
            && finding.line >= 6
            && ["bound", "panic", "off-by-one", "off by one", "<=", "out of range", "out-of-range", "len()"].iter().any(|word| text.contains(word))
    };
    let bug: Vec<usize> = merged.iter().enumerate().filter(|(_, (finding, _))| about_bug(finding)).map(|(index, _)| index).collect();
    let flagged_by = |harness: &str| entries.iter().any(|entry| entry.pass_id == harness && about_bug(&entry.finding));
    let checks = json!({
        "bothFlaggedTheBug": harnesses.iter().all(|harness| flagged_by(harness)),
        "bugOnce": bug.len() == 1,
        "bugAgreedByTwo": bug.len() == 1 && merged[bug[0]].1 == 2,
        "bugRanksFirst": bug == [0],
    });
    let pass = ["bugOnce", "bugAgreedByTwo", "bugRanksFirst"].iter().all(|key| checks[key] == true);
    (checks, pass)
}

/// What the draft would list after `merges`, ranked as the store ranks it:
/// agreed first, then severity, then confidence.
fn ranked_after(entries: &[crate::reviews::merge::Entry], merges: &[crate::reviews::merge::Merge]) -> Vec<(DraftFinding, u32)> {
    let dropped: std::collections::HashSet<&str> = merges.iter().map(|merge| merge.drop.as_str()).collect();
    let mut kept: Vec<(DraftFinding, u32)> = entries
        .iter()
        .filter(|entry| !dropped.contains(entry.id.as_str()))
        .map(|entry| match merges.iter().find(|merge| merge.keep == entry.id) {
            Some(merge) => (DraftFinding { severity: merge.severity, confidence: merge.confidence, ..entry.finding.clone() }, 2),
            None => (entry.finding.clone(), 1),
        })
        .collect();
    kept.sort_by(|(a, a_agreed), (b, b_agreed)| {
        b_agreed
            .cmp(a_agreed)
            .then(contract::severity_rank(a.severity).cmp(&contract::severity_rank(b.severity)))
            .then(b.confidence.total_cmp(&a.confidence))
    });
    kept
}

/// The live fixture's two bounds-check titles, merged by a second opinion and
/// posted: a later report under the absorbed title is still a repeat.
#[test]
fn a_merged_findings_other_title_is_a_repeat() {
    let mut posted = prior("bounds", "Fix off-by-one bounds check in get", "kept", true, None);
    posted.also_known_as = vec![crate::reviews::store::FindingIdentity {
        title: "Reject indices equal to the slice length".into(),
        fingerprint: "fp-codex".into(),
    }];
    let again = draft("src/a.rs", "Reject indices equal to the slice length", "fp-moved", ReviewSeverity::Major);
    let by_fingerprint = draft("src/b.rs", "Something else", "fp-codex", ReviewSeverity::Major);
    let new = draft("src/a.rs", "Sum_All is not snake case", "fp-new", ReviewSeverity::Minor);
    let kept = without_repeats(vec![again, by_fingerprint, new], std::slice::from_ref(&posted));
    assert_eq!(kept.iter().map(|finding| finding.title.as_str()).collect::<Vec<_>>(), ["Sum_All is not snake case"]);
    posted.also_known_as.clear();
    let unmerged = without_repeats(vec![draft("src/a.rs", "Reject indices equal to the slice length", "fp-moved", ReviewSeverity::Major)], &[posted]);
    assert_eq!(unmerged.len(), 1, "without the absorbed identity the wording comes back");
}

/// Keeps what a session recorded, for the activity tests.
#[derive(Default)]
struct Recorded(Mutex<Vec<(ReviewActivityKind, Option<String>, Option<String>)>>);

impl ActivitySink for Recorded {
    fn record(&self, kind: ReviewActivityKind, title: Option<&str>, text: Option<&str>) {
        self.0.lock().unwrap().push((kind, title.map(str::to_owned), text.map(str::to_owned)));
    }
}

#[test]
fn activity_records_prompt_messages_tools_and_refusals() {
    use ReviewActivityKind::{Command, Denied, Message, Prompt, Tool};
    let read = NormalizedEvent { item_id: Some("t1".into()), data: json!({"input": {"file_path": "src/lib.rs"}}), ..tool("Read") };
    let script = script(vec![
        vec![
            Step::Events(vec![event("turn.started"), read.clone(), read]),
            Step::Events(vec![
                NormalizedEvent { item_id: Some("c1".into()), title: Some("rg -n unwrap".into()), data: json!({"command": "rg -n unwrap"}), ..event("command.started") },
                NormalizedEvent { title: Some("Run cargo test".into()), ..event("permission.requested") },
                // An item that only ever streams: flushed when the turn ends.
                NormalizedEvent { role: Some("assistant".into()), item_id: Some("m0".into()), text: Some("Looking at ".into()), ..event("message.delta") },
                NormalizedEvent { role: Some("assistant".into()), item_id: Some("m0".into()), text: Some("the parser.".into()), ..event("message.delta") },
                said("m1", "Not JSON yet."),
                said("m1", "Not JSON yet."),
            ]),
            Step::Events(vec![event("turn.completed")]),
        ],
        vec![Step::Events(vec![event("turn.started"), said("m2", &answer(json!([]))), event("turn.completed")])],
    ]);
    let sink = Recorded::default();
    let start = SessionStart { activity: Some(&sink), ..start(Path::new("/tmp")) };
    let (result, _) = run(&ScriptedTransport(script), "claude", &start, "review it", &CancelToken::new(), Limits::default());
    assert!(result.is_ok());
    let recorded = sink.0.lock().unwrap().clone();
    let kinds: Vec<ReviewActivityKind> = recorded.iter().map(|(kind, _, _)| *kind).collect();
    assert_eq!(kinds, [Prompt, Tool, Command, Denied, Message, Message, Prompt, Message], "{recorded:#?}");
    assert_eq!(recorded[0], (Prompt, Some("Bridge asked for a review".into()), Some("review it".into())));
    assert_eq!(recorded[1], (Tool, Some("Read".into()), Some("src/lib.rs".into())), "one entry per invocation, with its path");
    assert_eq!(recorded[2], (Command, Some("rg -n unwrap".into()), None), "the command line is the title, not repeated");
    assert_eq!(recorded[3].1.as_deref(), Some("Refused a permission request"));
    assert_eq!(recorded[3].2.as_deref(), Some("Run cargo test"));
    assert_eq!(recorded[4].2.as_deref(), Some("Not JSON yet."), "a completed message once");
    assert_eq!(recorded[5].2.as_deref(), Some("Looking at the parser."), "a message that only streamed, at turn end");
    assert_eq!(recorded[6].1.as_deref(), Some("Bridge asked for the findings again"));
    assert!(recorded[7].2.as_deref().unwrap().contains("```json"));
}

#[test]
fn no_sink_records_nothing_and_changes_nothing() {
    let script = script(vec![good_turn()]);
    let (result, usage) = run(&ScriptedTransport(script), "claude", &start(Path::new("/tmp")), "review it", &CancelToken::new(), Limits::default());
    assert!(result.is_ok());
    assert_eq!(usage.tools, ["Read", "Grep"]);
}

#[test]
fn a_provider_error_is_recorded() {
    let script = script(vec![vec![Step::Events(vec![event("turn.started"), NormalizedEvent { text: Some("Overloaded".into()), ..event("error") }])]]);
    let sink = Recorded::default();
    let start = SessionStart { activity: Some(&sink), ..start(Path::new("/tmp")) };
    let (result, _) = run(&ScriptedTransport(script), "claude", &start, "review it", &CancelToken::new(), Limits::default());
    assert!(result.is_err());
    assert_eq!(sink.0.lock().unwrap().last().unwrap(), &(ReviewActivityKind::Error, None, Some("Overloaded".into())));
}

#[test]
fn a_claude_tool_is_shown_once_it_runs_with_its_input_relative_to_the_checkout() {
    let preparing = NormalizedEvent { item_id: Some("t1".into()), data: json!({"phase": "preparing"}), ..tool("Read") };
    let running = NormalizedEvent { item_id: Some("t1".into()), data: json!({"phase": "running", "input": {"file_path": "/tmp/checkout/src/cache.rs"}}), ..tool("Read") };
    let script = script(vec![vec![
        Step::Events(vec![event("turn.started"), preparing, running]),
        Step::Events(vec![said("m1", &answer(json!([]))), event("turn.completed")]),
    ]]);
    let sink = Recorded::default();
    let start = SessionStart { activity: Some(&sink), ..start(Path::new("/tmp/checkout")) };
    let (result, usage) = run(&ScriptedTransport(script), "claude", &start, "go", &CancelToken::new(), Limits::default());
    assert!(result.is_ok());
    assert_eq!(usage.tool_calls, 1, "one invocation");
    let tools: Vec<_> = sink.0.lock().unwrap().iter().filter(|(kind, _, _)| *kind == ReviewActivityKind::Tool).cloned().collect();
    assert_eq!(tools, [(ReviewActivityKind::Tool, Some("Read".into()), Some("src/cache.rs".into()))]);
}

#[test]
fn tool_paths_are_shown_short() {
    let roots = vec!["/private/var/folders/x/checkout/".to_owned(), "/var/folders/x/checkout/".to_owned()];
    assert_eq!(display_paths("/private/var/folders/x/checkout/src/a.rs", &roots), "src/a.rs", "the /private form");
    assert_eq!(display_paths("/var/folders/x/checkout/src/a.rs", &roots), "src/a.rs");
    assert_eq!(display_paths("/var/folders/x/T/sandbox/output/conventions/CLAUDE.md", &roots), "…/conventions/CLAUDE.md");
    assert_eq!(display_paths("unwrap · src/lib.rs", &roots), "unwrap · src/lib.rs", "patterns and relative paths are kept");
}

#[test]
fn a_codex_tool_shows_its_arguments() {
    let call = |id: &str, arguments: Value| NormalizedEvent { item_id: Some(id.into()), data: json!({"tool": "js", "arguments": arguments}), ..tool("js") };
    let script = script(vec![vec![
        Step::Events(vec![
            event("turn.started"),
            call("c1", json!("{\"code\": \"\\nawait tools.exec_command({cmd: 'rg -n page_cursor'})\"}")),
            call("c2", json!({"cmd": "sed -n 1,80p src/memory.rs"})),
        ]),
        Step::Events(vec![said("m1", &answer(json!([]))), event("turn.completed")]),
    ]]);
    let sink = Recorded::default();
    let start = SessionStart { activity: Some(&sink), ..start(Path::new("/tmp/checkout")) };
    let (result, _) = run(&ScriptedTransport(script), "codex", &start, "go", &CancelToken::new(), Limits::default());
    assert!(result.is_ok());
    let details: Vec<Option<String>> = sink.0.lock().unwrap().iter().filter(|(kind, _, _)| *kind == ReviewActivityKind::Tool).map(|(_, _, text)| text.clone()).collect();
    assert_eq!(details, [Some("await tools.exec_command({cmd: 'rg -n page_cursor'})".into()), Some("sed -n 1,80p src/memory.rs".into())]);
}
