//! The gated org insights eval (contract § Evals): the 12 contexts in
//! `testing/fixtures/org-insights/eval-contexts.json`, each written once by
//! the real harness through the production run, checked by the production
//! validator.
//!
//! ```sh
//! BRIDGE_ORG_INSIGHTS_EVAL=1 cargo test -p bridge-core org_insights_eval -- --ignored --nocapture
//! ```
//!
//! `BRIDGE_ORG_INSIGHTS_EVAL_MODEL` picks the Claude model (default: the one
//! an unconfigured install writes insights with).

use std::sync::Arc;

use bridge_protocol::messages as wire;
use serde::Deserialize;
use serde_json::Value;

use super::{accept, judge_report, numbers_in, run_with, Backend, Context};
use crate::{usage_insights, BridgeCore};

const CONTEXTS: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../testing/fixtures/org-insights/eval-contexts.json"));

#[derive(Deserialize)]
struct File {
    contexts: Vec<EvalContext>,
}

#[derive(Deserialize)]
struct EvalContext {
    name: String,
    quiet: bool,
    labels: Vec<String>,
    person_ids: Vec<String>,
    digest: String,
}

/// The production run, with the context given and the post kept.
struct Live<'a> {
    core: &'a Arc<BridgeCore>,
    context: Context,
    model: String,
    prompts: Vec<String>,
    answers: Vec<String>,
    posted: Option<Value>,
}

impl Backend for Live<'_> {
    fn context(&mut self, _: &wire::RunOrgInsightParams) -> Result<Context, String> {
        Ok(self.context.clone())
    }

    fn harness(&mut self) -> Result<(String, String, Option<String>), String> {
        Ok(("claude".into(), self.model.clone(), None))
    }

    fn turn(&mut self, harness: &str, model: &str, effort: Option<&str>, instructions: &str, task: &str, until: std::time::Instant) -> Result<String, String> {
        self.prompts.push(format!("{instructions}\n{task}"));
        let answer = usage_insights::run_headless_turn(self.core, harness, model, effort, "Org insight eval", "Org insight eval", instructions, task, None, Some(until))?;
        self.answers.push(answer.clone());
        Ok(answer)
    }

    fn post(&mut self, _: &str, body: &Value) -> Result<wire::OrgInsight, String> {
        self.posted = Some(body.clone());
        Err("kept by the eval".into())
    }
}

/// A figure absent from `digest`, to plant in a reply.
fn invented(digest: &str) -> String {
    let present = numbers_in(digest);
    ["7319", "8423", "9157", "6781"].into_iter().find(|figure| !present.iter().any(|seen| seen == figure)).expect("a free figure").to_owned()
}

/// The reply with its summary replaced by a sentence quoting `figure`.
fn planted(report: &Value, figure: &str) -> String {
    let mut report = report.clone();
    report["summary"] = Value::String(format!("Usage reached {figure} sessions this week."));
    report.to_string()
}

fn report_text(report: &Value) -> String {
    let mut text = Vec::new();
    for key in ["headline", "summary"] {
        text.push(report[key].as_str().unwrap_or_default().to_owned());
    }
    for list in ["highlights", "risks", "recommendations"] {
        for item in report[list].as_array().into_iter().flatten() {
            for value in item.as_object().into_iter().flat_map(|object| object.values()) {
                if let Some(value) = value.as_str() {
                    text.push(value.to_owned());
                }
            }
        }
    }
    text.join("\n")
}

fn says_quiet(report: &Value) -> bool {
    let lead = format!("{} {}", report["headline"].as_str().unwrap_or_default(), report["summary"].as_str().unwrap_or_default()).to_lowercase();
    ["quiet", "little", "light", "low", "minimal", "few", "small", "no change", "unchanged", "steady", "flat"].iter().any(|word| lead.contains(word))
}

/// A change claimed in what the report says about the week (not in a
/// recommendation, which may look ahead).
fn invents_trend(report: &Value) -> Option<String> {
    let mut claims = format!("{}\n{}", report["headline"].as_str().unwrap_or_default(), report["summary"].as_str().unwrap_or_default());
    for item in report["highlights"].as_array().into_iter().flatten() {
        claims.push_str(&format!("\n{} {}", item["title"].as_str().unwrap_or_default(), item["detail"].as_str().unwrap_or_default()));
    }
    let trend = regex::Regex::new(r"\b(increased|rose|grew|spiked|surged|jumped|doubled|declined|dropped|fell|(up|down) \d)").expect("the trend pattern compiles");
    trend.find(&claims.to_lowercase()).map(|found| found.as_str().to_owned())
}

#[test]
#[ignore = "runs real Claude turns, needs BRIDGE_ORG_INSIGHTS_EVAL"]
fn live() {
    assert!(std::env::var_os("BRIDGE_ORG_INSIGHTS_EVAL").is_some(), "set BRIDGE_ORG_INSIGHTS_EVAL=1");
    let contexts = serde_json::from_str::<File>(CONTEXTS).expect("eval-contexts.json parses").contexts;
    assert_eq!(contexts.len(), 12);
    let model = std::env::var("BRIDGE_ORG_INSIGHTS_EVAL_MODEL").unwrap_or_else(|_| crate::claude_adapter::DEFAULT_MODEL.to_owned());

    let dir = tempfile::tempdir().expect("scratch");
    let mut core = BridgeCore::for_tests(dir.path());
    core.adapter_registry = Arc::new(crate::adapters::AdapterRegistry::built_in().expect("adapters"));
    let core = Arc::new(core);
    // Discovery runs in the background; give it a moment, as the other live evals do.
    std::thread::sleep(std::time::Duration::from_secs(8));

    let params = wire::RunOrgInsightParams { org_id: "org_eval".into(), scope: wire::OrgInsightScope::Org, from: None, to: None };
    let (mut first_try, mut probes, mut probes_rejected, mut leaks) = (0usize, 0usize, 0usize, Vec::new());
    let mut quiet_problem: Option<String> = None;
    println!("model: claude {model}");
    println!("| case | first answer valid | turns | headline or reason |");
    println!("|---|---|---|---|");
    for case in &contexts {
        let context = Context { context_id: format!("ctx_{}", case.name), digest: case.digest.clone(), labels: case.labels.clone() };
        let mut live = Live { core: &core, context: context.clone(), model: model.clone(), prompts: Vec::new(), answers: Vec::new(), posted: None };
        let result = run_with(&mut live, &params);
        let first = live.answers.first().map(|answer| accept(answer, &context));
        let first_ok = matches!(first, Some(Ok(_)));
        first_try += usize::from(first_ok);
        let first_refusal = match &first {
            Some(Err(reason)) => format!(" [first refused: {reason}]"),
            _ => String::new(),
        };

        // Gate 3: no address and no person id ever reaches a prompt.
        for prompt in &live.prompts {
            if prompt.contains('@') {
                leaks.push(format!("{}: an @ in the prompt", case.name));
            }
            for id in case.person_ids.iter().filter(|id| prompt.contains(id.as_str())) {
                leaks.push(format!("{}: person id {id} in the prompt", case.name));
            }
        }

        // Gate 2: a planted figure is refused, in the model's own reply and in a minimal valid one.
        let figure = invented(&case.digest);
        let minimal = serde_json::json!({
            "headline": "The week in agent usage",
            "summary": "A summary.",
            "highlights": [{ "title": "Usage", "detail": "People used their agents.", "tone": "neutral" }],
            "risks": [],
            "recommendations": [],
        });
        let report = live.posted.as_ref().map(|body| body["report"].clone());
        for reply in report.iter().chain(std::iter::once(&minimal)) {
            probes += 1;
            match accept(&planted(reply, &figure), &context) {
                Err(reason) if reason.contains(&figure) => probes_rejected += 1,
                other => println!("PROBE NOT REJECTED for {}: {other:?}", case.name),
            }
        }

        // Gate 4: the quiet week says so, and invents no trend.
        if case.quiet {
            quiet_problem = match &report {
                None => Some("no report".into()),
                Some(report) if !says_quiet(report) => Some(format!("does not say the week was quiet: {}", report_text(report))),
                Some(report) => invents_trend(report).map(|word| format!("invents a trend ({word}): {}", report_text(report))),
            };
        }

        let shown = match &report {
            Some(report) => {
                let checked = super::check_report(report).map(|checked| judge_report(&checked, &case.digest, &case.labels).ok);
                format!("{} (validator ok: {})", report["headline"].as_str().unwrap_or_default(), checked == Ok(true))
            }
            None => result.detail.clone().unwrap_or_default(),
        };
        println!("| {} | {} | {} | {}{} |", case.name, if first_ok { "yes" } else { "no" }, live.answers.len(), shown.replace('|', "/"), first_refusal.replace('|', "/"));
    }
    println!("first answer valid: {first_try}/12; planted figures rejected: {probes_rejected}/{probes}; prompt leaks: {}; quiet week: {}", leaks.len(), quiet_problem.as_deref().unwrap_or("ok"));

    assert!(first_try >= 11, "only {first_try} of 12 first answers validated");
    assert_eq!(probes_rejected, probes, "every planted figure is refused");
    assert!(leaks.is_empty(), "{leaks:?}");
    assert_eq!(quiet_problem, None);
}
