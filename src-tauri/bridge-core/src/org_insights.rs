//! Org insights (#1437): a report on an organization's, a team's or a
//! person's agent usage, written by a model on this Mac from figures Bridge
//! Cloud computed.
//!
//! The cloud renders a digest of a scope's usage in which people appear only
//! as `Person N`, and keeps which label is whom. Here one tool-less hidden
//! turn on the briefing harness reads that digest and writes prose: a
//! headline, a summary, highlights, risks and recommendations. Before it is
//! posted the report is checked with the same rules the cloud applies again
//! on arrival (`cloud/src/insights.ts`; both read
//! `testing/fixtures/org-insights/validator-cases.json`): every number must
//! be one the digest holds, every `Person N` one of its labels, no email
//! address anywhere, and each recommendation's target `org` or text from the
//! digest. A refused report gets one more turn with the reason; a second
//! refusal ends the run and nothing is posted.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bridge_protocol::messages as wire;
use reqwest::Method;
use serde_json::{json, Value};

use crate::cloud_sync::insights::{self as cloud, Answer};
use crate::{usage_insights, BridgeCore, BridgeError};

/// Bounds a report must fit, as the cloud's `INSIGHT_LIMITS`. Lengths are in
/// UTF-16 code units, as JavaScript counts them.
mod limits {
    pub const HEADLINE: usize = 80;
    pub const SUMMARY: usize = 600;
    pub const TITLE: usize = 48;
    pub const DETAIL: usize = 240;
    pub const HIGHLIGHTS: usize = 5;
    pub const RISKS: usize = 5;
    pub const RECOMMENDATIONS: usize = 4;
    pub const RECOMMENDATION_TITLE: usize = 60;
    pub const WHY: usize = 240;
    pub const ACTION: usize = 240;
    pub const TARGET: usize = 60;
}

// ------------------------------------------------------------------ the check

/// JavaScript's `\s` (and what `String.prototype.trim` removes).
pub(crate) fn js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

/// JavaScript's `\w`, which `\b` is built on.
fn word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// Printable text of 1 to `max` UTF-16 units after trimming, else `None`.
fn text(value: Option<&Value>, max: usize) -> Option<String> {
    let trimmed = value?.as_str()?.trim_matches(js_space);
    let units = trimmed.encode_utf16().count();
    if units == 0 || units > max {
        return None;
    }
    if trimmed.chars().any(|c| (c < '\u{20}' && c != '\n') || c == '\u{7f}') {
        return None;
    }
    Some(trimmed.to_owned())
}

fn object_with<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a serde_json::Map<String, Value>> {
    let object = value.as_object()?;
    (object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key))).then_some(object)
}

/// A report's shape and bounds (V4), trimmed. Unknown keys, missing keys, a
/// string out of bounds or a list too long are each refused with a reason.
pub fn check_report(raw: &Value) -> Result<wire::OrgInsightReport, String> {
    let Some(report) = object_with(raw, &["headline", "summary", "highlights", "risks", "recommendations"]) else {
        return Err("The report must have exactly headline, summary, highlights, risks and recommendations.".into());
    };
    let headline = text(report.get("headline"), limits::HEADLINE).ok_or_else(|| format!("The headline must be 1 to {} characters.", limits::HEADLINE))?;
    let summary = text(report.get("summary"), limits::SUMMARY).ok_or_else(|| format!("The summary must be 1 to {} characters.", limits::SUMMARY))?;
    let highlights = report
        .get("highlights")
        .and_then(Value::as_array)
        .filter(|items| (1..=limits::HIGHLIGHTS).contains(&items.len()))
        .ok_or_else(|| format!("There must be 1 to {} highlights.", limits::HIGHLIGHTS))?;
    let risks = report
        .get("risks")
        .and_then(Value::as_array)
        .filter(|items| items.len() <= limits::RISKS)
        .ok_or_else(|| format!("There must be at most {} risks.", limits::RISKS))?;
    let recommendations = report
        .get("recommendations")
        .and_then(Value::as_array)
        .filter(|items| items.len() <= limits::RECOMMENDATIONS)
        .ok_or_else(|| format!("There must be at most {} recommendations.", limits::RECOMMENDATIONS))?;
    let mut checked = wire::OrgInsightReport { headline, summary, highlights: Vec::new(), risks: Vec::new(), recommendations: Vec::new() };
    for item in highlights {
        let item = object_with(item, &["title", "detail", "tone"]).ok_or("A highlight must have exactly title, detail and tone.")?;
        let (Some(title), Some(detail)) = (text(item.get("title"), limits::TITLE), text(item.get("detail"), limits::DETAIL)) else {
            return Err("A highlight's title or detail is empty or too long.".into());
        };
        let tone = match item.get("tone").and_then(Value::as_str) {
            Some("neutral") => wire::UsageInsightTone::Neutral,
            Some("good") => wire::UsageInsightTone::Good,
            Some("watch") => wire::UsageInsightTone::Watch,
            _ => return Err("A highlight's tone must be neutral, good or watch.".into()),
        };
        checked.highlights.push(wire::UsageInsightHighlight { title, detail, tone });
    }
    for item in risks {
        let item = object_with(item, &["title", "detail"]).ok_or("A risk must have exactly title and detail.")?;
        let (Some(title), Some(detail)) = (text(item.get("title"), limits::TITLE), text(item.get("detail"), limits::DETAIL)) else {
            return Err("A risk's title or detail is empty or too long.".into());
        };
        checked.risks.push(wire::OrgInsightRisk { title, detail });
    }
    for item in recommendations {
        let item = object_with(item, &["title", "why", "action", "target"]).ok_or("A recommendation must have exactly title, why, action and target.")?;
        let (Some(title), Some(why), Some(action), Some(target)) = (
            text(item.get("title"), limits::RECOMMENDATION_TITLE),
            text(item.get("why"), limits::WHY),
            text(item.get("action"), limits::ACTION),
            text(item.get("target"), limits::TARGET),
        ) else {
            return Err("A recommendation's title, why, action or target is empty or too long.".into());
        };
        checked.recommendations.push(wire::OrgInsightRecommendation { title, why, action, target });
    }
    Ok(checked)
}

/// A number as written, compared by value: commas dropped, leading zeros and
/// trailing decimal zeros removed. `1,234.50` is `1234.5`; `07` is `7`.
pub fn canonical_number(raw: &str) -> String {
    let plain = raw.replace(',', "");
    let (whole, fraction) = plain.split_once('.').unwrap_or((&plain, ""));
    let integer = match whole.trim_start_matches('0') {
        "" if !whole.is_empty() => "0",
        rest => rest,
    };
    let decimals = fraction.trim_end_matches('0');
    if decimals.is_empty() {
        integer.to_owned()
    } else {
        format!("{integer}.{decimals}")
    }
}

/// Every number in `text` (`\d[\d,]*(\.\d+)?`), canonical, in order.
pub fn numbers_in(text: &str) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if !bytes[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        let start = i;
        i += 1;
        while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b',') {
            i += 1;
        }
        if i + 1 < bytes.len() && bytes[i] == b'.' && bytes[i + 1].is_ascii_digit() {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
        }
        out.push(canonical_number(&text[start..i]));
    }
    out
}

/// Every `Person N` in `text` (`\bperson\s+(\d+)\b`, any case), written
/// `Person N`, in order.
pub fn labels_in(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let starts = (i == 0 || !word(chars[i - 1])) && i + 6 <= chars.len() && chars[i..i + 6].iter().collect::<String>().eq_ignore_ascii_case("person");
        if starts {
            let mut j = i + 6;
            let spaces = j;
            while j < chars.len() && js_space(chars[j]) {
                j += 1;
            }
            let digits = j;
            while j < chars.len() && chars[j].is_ascii_digit() {
                j += 1;
            }
            if j > spaces && digits > spaces && j > digits && (j == chars.len() || !word(chars[j])) {
                out.push(format!("Person {}", canonical_number(&chars[digits..j].iter().collect::<String>())));
                i = j;
                continue;
            }
        }
        i += 1;
    }
    out
}

/// Whether `text` holds an email address (`[^\s@]+@[^\s@]+\.[^\s@]+`).
pub fn has_email(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    let part = |c: char| !js_space(c) && c != '@';
    chars.iter().enumerate().any(|(at, &c)| {
        if c != '@' || at == 0 || !part(chars[at - 1]) {
            return false;
        }
        let run: Vec<char> = chars[at + 1..].iter().copied().take_while(|&c| part(c)).collect();
        run.len() >= 3 && run[1..run.len() - 1].contains(&'.')
    })
}

/// Every string of a report a reader sees.
fn report_strings(report: &wire::OrgInsightReport) -> Vec<&str> {
    let mut strings = vec![report.headline.as_str(), report.summary.as_str()];
    for item in &report.highlights {
        strings.extend([item.title.as_str(), item.detail.as_str()]);
    }
    for item in &report.risks {
        strings.extend([item.title.as_str(), item.detail.as_str()]);
    }
    for item in &report.recommendations {
        strings.extend([item.title.as_str(), item.why.as_str(), item.action.as_str(), item.target.as_str()]);
    }
    strings
}

/// The check's answer, as the cloud's `Verdict`.
#[derive(Debug, Clone, PartialEq)]
pub struct Verdict {
    pub ok: bool,
    /// Numbers the digest does not hold, canonical, by value, each once.
    pub numbers: Vec<String>,
    /// `Person N` labels the context does not have, by N, each once.
    pub people: Vec<String>,
    pub emails: bool,
    /// Recommendation targets that are neither `org` nor in the digest.
    pub targets: Vec<String>,
    /// What was wrong, in words a model can act on; `None` when ok.
    pub reason: Option<String>,
}

fn sorted_unique(values: Vec<String>, key: impl Fn(&str) -> f64) -> Vec<String> {
    let mut unique: Vec<String> = values.into_iter().collect::<BTreeSet<_>>().into_iter().collect();
    unique.sort_by(|a, b| key(a).partial_cmp(&key(b)).unwrap_or(std::cmp::Ordering::Equal).then_with(|| a.cmp(b)));
    unique
}

/// V1 to V3 and the target rule, on a report that passed `check_report`.
pub fn judge_report(report: &wire::OrgInsightReport, digest: &str, labels: &[String]) -> Verdict {
    let allowed: BTreeSet<String> = numbers_in(digest).into_iter().collect();
    let strings = report_strings(report);
    let numbers = sorted_unique(
        strings.iter().flat_map(|text| numbers_in(text)).filter(|number| !allowed.contains(number)).collect(),
        |number| number.parse().unwrap_or(f64::MAX),
    );
    let people = sorted_unique(
        strings.iter().flat_map(|text| labels_in(text)).filter(|label| !labels.contains(label)).collect(),
        |label| label[7..].parse().unwrap_or(f64::MAX),
    );
    let emails = strings.iter().any(|text| has_email(text));
    let targets = sorted_unique(
        report
            .recommendations
            .iter()
            .map(|item| item.target.clone())
            .filter(|target| target != "org" && !digest.contains(target.as_str()))
            .collect(),
        |_| 0.0,
    );
    let mut reasons = Vec::new();
    if !numbers.is_empty() {
        reasons.push(format!("These figures are not in the digest: {}.", numbers.join(", ")));
    }
    if !people.is_empty() {
        reasons.push(format!("These people are not in the digest: {}.", people.join(", ")));
    }
    if emails {
        reasons.push("The answer contains an email address.".to_owned());
    }
    if !targets.is_empty() {
        reasons.push(format!("These recommendation targets are not in the digest: {}.", targets.join(", ")));
    }
    Verdict { ok: reasons.is_empty(), numbers, people, emails, targets, reason: (!reasons.is_empty()).then(|| reasons.join(" ")) }
}

// --------------------------------------------------------------- the prompt

/// The instructions the hidden session starts with.
pub fn instructions() -> String {
    "You are writing an organization insight for Bridge, an app that runs coding agents for a company. \
You will be given a digest of the coding-agent usage of an organization, a team or one person over a period, \
with the period before it for comparison. Write for the admins who run it: plainly, specifically, in a few \
short sentences. No emoji, no exclamation marks, no marketing tone. People appear only as labels such as \
Person 1: refer to them only by those labels and never guess who they are. \
Every number you write must appear in the digest exactly as written there, including its percent sign or \
dollar sign. Never work out a figure of your own: no differences, totals, shares, ratios, counts or \
percentages that the digest does not state. When a point needs a figure the digest does not give, make it \
in words without a number. Billed spend and API-equivalent value are different things: never add them \
together or call value spend. A figure written unknown is unknown: never guess it. \
Say what deserves attention and what to do about it. Respond with exactly one fenced ```json block and \
nothing else."
        .to_owned()
}

/// The single turn: the digest, its labels and the shape of the answer, then
/// why the last answer was refused when this is the second try.
pub fn task_prompt(digest: &str, labels: &[String], refused: Option<&str>) -> String {
    let people = if labels.is_empty() { "none".to_owned() } else { labels.join(", ") };
    let mut task = format!(
        "{digest}\n\nPeople in this digest: {people}.\n\n\
Answer with one fenced ```json block holding an object of exactly this shape, with no other keys anywhere:\n\
```json\n\
{{\n  \"headline\": \"...\",\n  \"summary\": \"...\",\n  \
\"highlights\": [{{ \"title\": \"...\", \"detail\": \"...\", \"tone\": \"neutral\" }}],\n  \
\"risks\": [{{ \"title\": \"...\", \"detail\": \"...\" }}],\n  \
\"recommendations\": [{{ \"title\": \"...\", \"why\": \"...\", \"action\": \"...\", \"target\": \"org\" }}]\n}}\n\
```\n\
- headline: the one thing worth knowing in at most 10 words (the limit is {headline} characters).\n\
- summary: two or three sentences, at most 80 words (the limit is {summary} characters).\n\
- highlights: 1 to {highlights} items; title at most 6 words ({title} characters), detail one sentence of at most 30 words ({detail} characters), tone exactly \"neutral\", \"good\" or \"watch\".\n\
- risks: 0 to {risks} items with only a title (at most 6 words, {title} characters) and a detail (one sentence of at most 30 words, {detail} characters); a risk has no tone.\n\
- recommendations: 0 to {recommendations} items; title at most 8 words ({rtitle} characters), why and action one sentence of at most 30 words each ({why} and {action} characters), and target exactly \"org\", a team name or a person label as written in the digest.\n\
- Every number must be one the digest writes; no number of your own.\n\
- Stay well inside every limit: an answer over any limit is refused.\n",
        headline = limits::HEADLINE,
        summary = limits::SUMMARY,
        title = limits::TITLE,
        detail = limits::DETAIL,
        highlights = limits::HIGHLIGHTS,
        risks = limits::RISKS,
        rtitle = limits::RECOMMENDATION_TITLE,
        why = limits::WHY,
        action = limits::ACTION,
        recommendations = limits::RECOMMENDATIONS,
    );
    if let Some(reason) = refused {
        task.push_str(&format!(
            "\nYour previous answer was refused. {reason} Answer again in the same shape, using only figures, people and targets that appear in the digest.\n"
        ));
    }
    task
}

/// The model's answer as a checked report, or why it is refused.
fn accept(answer: &str, context: &Context) -> Result<wire::OrgInsightReport, String> {
    let body = usage_insights::fenced_json(answer).unwrap_or_else(|| answer.trim().to_owned());
    let object = match (body.find('{'), body.rfind('}')) {
        (Some(start), Some(end)) if end > start => serde_json::from_str::<Value>(&body[start..=end]).ok(),
        _ => None,
    };
    let report = check_report(&object.ok_or("The answer was not one JSON object.")?)?;
    let verdict = judge_report(&report, &context.digest, &context.labels);
    match verdict.reason {
        None => Ok(report),
        Some(reason) => Err(reason),
    }
}

// ------------------------------------------------------------------ the run

/// What the model reads, from `GET .../telemetry/insights_context`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Context {
    pub context_id: String,
    pub digest: String,
    pub labels: Vec<String>,
}

/// Everything a run touches outside this module, so a test can script it.
pub(crate) trait Backend {
    /// The scope's context, or why the run cannot start.
    fn context(&mut self, params: &wire::RunOrgInsightParams) -> Result<Context, String>;
    /// The harness, model and effort that write the report, or why none can.
    fn harness(&mut self) -> Result<(String, String, Option<String>), String>;
    /// One tool-less hidden turn, ended by `until` at the latest: the answer
    /// text, or why there is none.
    fn turn(&mut self, harness: &str, model: &str, effort: Option<&str>, instructions: &str, task: &str, until: Instant) -> Result<String, String>;
    /// Post the report: the kept insight, or why it was not kept.
    fn post(&mut self, org_id: &str, body: &Value) -> Result<wire::OrgInsight, String>;
}

fn ended(status: wire::OrgInsightRunStatus, detail: String) -> wire::UsageRunOrgInsightResult {
    wire::UsageRunOrgInsightResult { status, insight: None, detail: Some(detail) }
}

/// The wall time of a whole run, both turns included.
pub(crate) const RUN_WALL: Duration = Duration::from_secs(180);

fn out_of_time() -> String {
    format!("The insight was not written within {} seconds, so nothing was posted.", RUN_WALL.as_secs())
}

/// The run (D2): harness, context, at most two turns, post, within [`RUN_WALL`].
pub(crate) fn run_with(backend: &mut dyn Backend, params: &wire::RunOrgInsightParams) -> wire::UsageRunOrgInsightResult {
    run_until(backend, params, Instant::now() + RUN_WALL)
}

/// [`run_with`], ended at `until`: no turn starts and nothing is posted after it.
fn run_until(backend: &mut dyn Backend, params: &wire::RunOrgInsightParams, until: Instant) -> wire::UsageRunOrgInsightResult {
    use wire::OrgInsightRunStatus::{Failed, Unavailable};
    // The harness first: a run that cannot write leaves no context behind.
    let (harness, model, effort) = match backend.harness() {
        Ok(selection) => selection,
        Err(detail) => return ended(Unavailable, detail),
    };
    let context = match backend.context(params) {
        Ok(context) => context,
        Err(detail) => return ended(Unavailable, detail),
    };
    // Defense in depth: the cloud never puts an address in a digest.
    if has_email(&context.digest) || context.labels.iter().any(|label| has_email(label)) {
        return ended(Failed, "The digest from Bridge Cloud held an email address, so it was not sent to a model.".into());
    }
    let instructions = instructions();
    let mut refused: Option<String> = None;
    for _ in 0..2 {
        if Instant::now() >= until {
            return ended(Failed, out_of_time());
        }
        let task = task_prompt(&context.digest, &context.labels, refused.as_deref());
        let answer = match backend.turn(&harness, &model, effort.as_deref(), &instructions, &task, until) {
            Ok(answer) => answer,
            Err(detail) => return ended(Failed, detail),
        };
        match accept(&answer, &context) {
            Ok(report) => {
                if Instant::now() >= until {
                    return ended(Failed, out_of_time());
                }
                let body = json!({ "context_id": context.context_id, "harness": harness, "model": model, "report": report });
                return match backend.post(&params.org_id, &body) {
                    Ok(insight) => wire::UsageRunOrgInsightResult { status: wire::OrgInsightRunStatus::Ready, insight: Some(insight), detail: None },
                    Err(detail) => ended(Failed, detail),
                };
            }
            Err(reason) => refused = Some(reason),
        }
    }
    ended(Failed, format!("The model's report was refused twice. {}", refused.unwrap_or_default()))
}

pub(crate) fn valid_person_id(id: &str) -> bool {
    (1..=255).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:|-".contains(&b))
}

/// The scope as the cloud writes it; a person scope without an id is `me`.
pub(crate) fn scope_key(scope: &wire::OrgInsightScope, me: impl FnOnce() -> String) -> Result<String, String> {
    match scope {
        wire::OrgInsightScope::Org => Ok("org".into()),
        wire::OrgInsightScope::Team { team_id } if cloud::segment(team_id).is_some() => Ok(format!("team:{team_id}")),
        wire::OrgInsightScope::Person { person_id: Some(id) } if valid_person_id(id) => Ok(format!("person:{id}")),
        wire::OrgInsightScope::Person { person_id: None } => Ok(format!("person:{}", me())),
        _ => Err("That is not a team or person id.".into()),
    }
}

fn org_segment(org_id: &str) -> Result<&str, BridgeError> {
    cloud::segment(org_id).ok_or_else(|| BridgeError::Invalid(format!("{org_id:?} is not an organization id")))
}

fn day(value: &Option<String>) -> bool {
    value.as_deref().is_none_or(|day| day.len() == 10 && chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").is_ok())
}

fn context_from(answer: Answer) -> Result<Context, String> {
    let value = answer.map_err(|refusal| match (refusal.status, refusal.code.as_str()) {
        (404, _) => "You cannot generate an insight for that scope in this organization.".to_owned(),
        (409, "insight_telemetry_off") => "Agent telemetry is off for this organization, so there are no figures to report on.".to_owned(),
        (400, _) => "Bridge Cloud did not accept that scope or period.".to_owned(),
        (status, code) => format!("Bridge Cloud refused the insight (error {status}, {code})."),
    })?;
    let text = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);
    let labels = value.get("labels").and_then(Value::as_array).map(|items| items.iter().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>());
    match (text("context_id"), text("digest"), labels) {
        (Some(context_id), Some(digest), Some(labels)) => Ok(Context { context_id, digest, labels }),
        _ => Err("Bridge Cloud answered with a digest this version of Bridge cannot read.".into()),
    }
}

fn posted(answer: Answer) -> Result<wire::OrgInsight, String> {
    let value = answer.map_err(|refusal| match (refusal.status, refusal.code.as_str()) {
        (422, _) => "Bridge Cloud refused the report: it named figures, people or targets that are not in the digest.".to_owned(),
        (404, _) => "The insight's digest expired or was already used. Run it again.".to_owned(),
        (status, code) => format!("Bridge Cloud refused the report (error {status}, {code})."),
    })?;
    value.get("insight").and_then(cloud::wire_insight).ok_or_else(|| "Bridge Cloud kept the report but answered with something this version of Bridge cannot read.".into())
}

/// The real backend: Bridge Cloud, the briefing selection and a hidden turn.
struct CoreBackend<'a> {
    core: &'a Arc<BridgeCore>,
}

impl Backend for CoreBackend<'_> {
    fn context(&mut self, params: &wire::RunOrgInsightParams) -> Result<Context, String> {
        let org = cloud::segment(&params.org_id).ok_or("That is not an organization id.")?;
        cloud::with_cloud(self.core, |session| {
            let scope = scope_key(&params.scope, || session.person_id())?;
            let mut path = format!("/v1/organizations/{org}/telemetry/insights_context?scope={}", cloud::query_value(&scope));
            for (key, value) in [("from", &params.from), ("to", &params.to)] {
                if let Some(value) = value {
                    path.push_str(&format!("&{key}={}", cloud::query_value(value)));
                }
            }
            context_from(session.json(Method::GET, &path, None)?)
        })?
    }

    fn harness(&mut self) -> Result<(String, String, Option<String>), String> {
        usage_insights::selection(self.core).map_err(|result| result.detail.unwrap_or_else(|| "No harness can write the insight.".into()))
    }

    fn turn(&mut self, harness: &str, model: &str, effort: Option<&str>, instructions: &str, task: &str, until: Instant) -> Result<String, String> {
        usage_insights::run_headless_turn(self.core, harness, model, effort, "Org insight", "Org insight", instructions, task, None, Some(until))
    }

    fn post(&mut self, org_id: &str, body: &Value) -> Result<wire::OrgInsight, String> {
        let org = cloud::segment(org_id).ok_or("That is not an organization id.")?;
        cloud::with_cloud(self.core, |session| posted(session.json(Method::POST, &format!("/v1/organizations/{org}/insights"), Some(body))?))?
    }
}

/// `usage/run_org_insight`. Blocking: one or two harness turns, each bounded
/// like Usage insights. A run that could not start or did not produce a
/// report is a result, not an error; malformed params are an error.
pub fn run(core: &Arc<BridgeCore>, params: &wire::RunOrgInsightParams) -> Result<wire::UsageRunOrgInsightResult, BridgeError> {
    org_segment(&params.org_id)?;
    if !day(&params.from) || !day(&params.to) {
        return Err(BridgeError::Invalid("from and to are days written YYYY-MM-DD".into()));
    }
    Ok(run_with(&mut CoreBackend { core }, params))
}

/// A workflow step's org insight (W1): the step's own harness and model,
/// which must be one Bridge certifies for briefings, with each hidden turn's
/// usage recorded on the step's session. `held` says whether the run is still
/// the runner's: once it is stopped, no context is fetched, no turn starts
/// and nothing is posted.
pub(crate) fn run_for_step(
    core: &Arc<BridgeCore>,
    step: &wire::WorkflowStep,
    org_id: &str,
    scope: &wire::OrgInsightScope,
    session_id: &str,
    held: &dyn Fn() -> bool,
) -> wire::UsageRunOrgInsightResult {
    if org_segment(org_id).is_err() {
        return ended(wire::OrgInsightRunStatus::Failed, "That is not an organization id.".into());
    }
    let params = wire::RunOrgInsightParams { org_id: org_id.to_owned(), scope: scope.clone(), from: None, to: None };
    let mut inner = StepBackend { inner: CoreBackend { core }, step, session_id, turns: 0 };
    run_with(&mut Held { inner: &mut inner, held }, &params)
}

/// Why a step's run stopped short: its workflow run was stopped.
const STOPPED: &str = "The workflow run was stopped, so the insight was not written.";

/// Any backend, cut off once `held` turns false: each call to Bridge Cloud
/// or the harness first checks the run is still going.
struct Held<'a> {
    inner: &'a mut dyn Backend,
    held: &'a dyn Fn() -> bool,
}

impl Held<'_> {
    fn going(&self) -> Result<(), String> {
        if (self.held)() { Ok(()) } else { Err(STOPPED.into()) }
    }
}

impl Backend for Held<'_> {
    fn context(&mut self, params: &wire::RunOrgInsightParams) -> Result<Context, String> {
        self.going()?;
        self.inner.context(params)
    }

    fn harness(&mut self) -> Result<(String, String, Option<String>), String> {
        self.inner.harness()
    }

    fn turn(&mut self, harness: &str, model: &str, effort: Option<&str>, instructions: &str, task: &str, until: Instant) -> Result<String, String> {
        self.going()?;
        self.inner.turn(harness, model, effort, instructions, task, until)
    }

    fn post(&mut self, org_id: &str, body: &Value) -> Result<wire::OrgInsight, String> {
        self.going()?;
        self.inner.post(org_id, body)
    }
}

/// The real backend, held to a workflow step's harness and model.
struct StepBackend<'a> {
    inner: CoreBackend<'a>,
    step: &'a wire::WorkflowStep,
    session_id: &'a str,
    turns: usize,
}

impl Backend for StepBackend<'_> {
    fn context(&mut self, params: &wire::RunOrgInsightParams) -> Result<Context, String> {
        self.inner.context(params)
    }

    fn harness(&mut self) -> Result<(String, String, Option<String>), String> {
        let harness = self.step.harness.as_str();
        let version = self.inner.core.adapter_registry.descriptors().into_iter().find(|descriptor| descriptor.id == harness).and_then(|descriptor| descriptor.version);
        crate::briefing_policy::certify_briefing(harness, version.as_deref()).map_err(|refused| format!("This step cannot write insights: {}.", refused.reason()))?;
        Ok((harness.to_owned(), self.step.model.trim().to_owned(), self.step.effort.clone()))
    }

    fn turn(&mut self, harness: &str, model: &str, effort: Option<&str>, instructions: &str, task: &str, until: Instant) -> Result<String, String> {
        self.turns += 1;
        let turn = format!("org-insight-{}", self.turns);
        usage_insights::run_headless_turn(self.inner.core, harness, model, effort, "Org insight", "Org insight", instructions, task, Some((self.session_id, &turn)), Some(until))
    }

    fn post(&mut self, org_id: &str, body: &Value) -> Result<wire::OrgInsight, String> {
        self.inner.post(org_id, body)
    }
}

/// [`run_for_step`] against the real cloud with `script` answering each turn
/// in place of the harness. Tests only.
#[cfg(test)]
pub(crate) fn run_for_step_with(
    core: &Arc<BridgeCore>,
    step: &wire::WorkflowStep,
    org_id: &str,
    scope: &wire::OrgInsightScope,
    script: &mut dyn FnMut(&str) -> Result<String, String>,
) -> wire::UsageRunOrgInsightResult {
    struct Scripted<'a> {
        inner: CoreBackend<'a>,
        step: &'a wire::WorkflowStep,
        script: &'a mut dyn FnMut(&str) -> Result<String, String>,
    }
    impl Backend for Scripted<'_> {
        fn context(&mut self, params: &wire::RunOrgInsightParams) -> Result<Context, String> {
            self.inner.context(params)
        }
        fn harness(&mut self) -> Result<(String, String, Option<String>), String> {
            Ok((self.step.harness.as_str().to_owned(), self.step.model.clone(), self.step.effort.clone()))
        }
        fn turn(&mut self, _: &str, _: &str, _: Option<&str>, _: &str, task: &str, _: Instant) -> Result<String, String> {
            (self.script)(task)
        }
        fn post(&mut self, org_id: &str, body: &Value) -> Result<wire::OrgInsight, String> {
            self.inner.post(org_id, body)
        }
    }
    let params = wire::RunOrgInsightParams { org_id: org_id.to_owned(), scope: scope.clone(), from: None, to: None };
    run_with(&mut Scripted { inner: CoreBackend { core }, step, script }, &params)
}

/// `usage/list_org_insights`: the first page of reports the person may read.
pub fn list(core: &Arc<BridgeCore>, params: &wire::ListOrgInsightsParams) -> Result<wire::UsageListOrgInsightsResult, BridgeError> {
    let org = org_segment(&params.org_id)?;
    let answer = cloud::with_cloud(core, |session| {
        let mut path = format!("/v1/organizations/{org}/insights");
        if let Some(scope) = &params.scope {
            path.push_str(&format!("?scope={}", cloud::query_value(&scope_key(scope, || session.person_id())?)));
        }
        session.json(Method::GET, &path, None)
    })
    .and_then(|answer| answer)
    .map_err(BridgeError::Invalid)?;
    match answer {
        Ok(value) => {
            let mut list = cloud::wire_list(&value).ok_or_else(|| BridgeError::Invalid("Bridge Cloud answered with insights this version of Bridge cannot read.".into()))?;
            list.console_url = cloud::console_url(org);
            Ok(list)
        }
        Err(refusal) if refusal.status == 404 => Err(BridgeError::Invalid("You cannot read insights in this organization.".into())),
        Err(refusal) => Err(BridgeError::Invalid(format!("Bridge Cloud refused the insights (error {}, {}).", refusal.status, refusal.code))),
    }
}

/// The organizations the signed-in person owns or administers, for the
/// weekly digest template (W3), each with its decision-settings time zone
/// when Bridge Cloud answers with one. Reads the cached owner list; asks the
/// cloud, over one session, only about those organizations.
pub(crate) fn digest_orgs(core: &Arc<BridgeCore>) -> Vec<crate::workflow_templates::DigestOrg> {
    let owners = core
        .with_read(|db| match crate::bridge_account::stored_user(db)? {
            Some(user) => crate::cloud_sync::store::list_owners(db, &user.id),
            None => Ok(Vec::new()),
        })
        .unwrap_or_default();
    let mut orgs: Vec<crate::workflow_templates::DigestOrg> = owners
        .into_iter()
        .filter(|owner| owner.kind == "org" && crate::workflow_templates::offers_digest(&owner.role))
        // An organization's owner id is not its organization id.
        .filter_map(|owner| Some(crate::workflow_templates::DigestOrg { org_id: owner.org_id?, name: owner.name, role: owner.role, timezone: None }))
        .collect();
    if orgs.is_empty() {
        return orgs;
    }
    // Without Bridge Cloud the template falls back to the person's own time zone.
    cloud::with_cloud(core, |session| {
        for org in &mut orgs {
            let Some(segment) = cloud::segment(&org.org_id) else { continue };
            let path = format!("/v1/organizations/{segment}/decisions/settings");
            if let Ok(Ok(answer)) = session.json(Method::GET, &path, None) {
                org.timezone = answer.pointer("/settings/time_zone").and_then(Value::as_str).map(str::to_owned);
            }
        }
    })
    .ok();
    orgs
}

#[cfg(test)]
#[path = "org_insights_eval.rs"]
mod org_insights_eval;

#[cfg(test)]
mod tests {
    use super::*;

    const CASES: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../testing/fixtures/org-insights/validator-cases.json"));

    fn fixture() -> Value {
        serde_json::from_str(CASES).expect("the shared validator cases are JSON")
    }

    fn strings(value: &Value) -> Vec<String> {
        value.as_array().map(|items| items.iter().filter_map(Value::as_str).map(str::to_owned).collect()).unwrap_or_default()
    }

    #[test]
    fn validator_agrees_with_the_shared_fixtures() {
        let fixture = fixture();
        let digest = fixture["digest"].as_str().unwrap();
        let labels = strings(&fixture["labels"]);
        let cases = fixture["cases"].as_array().unwrap();
        assert!(cases.len() >= 20);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let checked = check_report(&case["report"]);
            assert_eq!(checked.is_ok(), case["shape_ok"].as_bool().unwrap(), "{name}: {checked:?}");
            let Ok(report) = checked else { continue };
            let verdict = judge_report(&report, digest, &labels);
            assert_eq!(verdict.ok, case["ok"].as_bool().unwrap(), "{name}: {verdict:?}");
            assert_eq!(verdict.numbers, strings(&case["numbers"]), "{name}");
            assert_eq!(verdict.people, strings(&case["people"]), "{name}");
            assert_eq!(verdict.emails, case["emails"].as_bool().unwrap(), "{name}");
            assert_eq!(verdict.targets, strings(&case["targets"]), "{name}");
            assert_eq!(verdict.reason.is_none(), verdict.ok, "{name}");
        }
    }

    #[test]
    fn numbers_read_as_javascript_reads_them() {
        assert_eq!(numbers_in("$1,234.50 and 38% of 07, 12.0 v 12.5; 1."), ["1234.5", "38", "7", "12", "12.5", "1"]);
        assert_eq!(numbers_in("claude-sonnet-5-5 on 2026-12-07"), ["5", "5", "2026", "12", "7"]);
        assert_eq!(numbers_in("000 and 0.0 and 100"), ["0", "0", "100"]);
        assert_eq!(numbers_in("no figures"), Vec::<String>::new());
    }

    #[test]
    fn labels_need_word_edges_and_any_case() {
        assert_eq!(labels_in("person 1, PERSON\u{a0}02 and Person 3"), ["Person 1", "Person 2", "Person 3"]);
        assert_eq!(labels_in("Salesperson 4, Person 5a, Person_6, Person7, Person 8."), ["Person 8"]);
    }

    #[test]
    fn emails_are_found_as_the_cloud_finds_them() {
        assert!(has_email("write to ada@acme.test now"));
        assert!(!has_email("@acme.test"));
        assert!(!has_email("ada@acme"));
        assert!(!has_email("ada@.test"));
        assert!(!has_email("ada@acme."));
        assert!(has_email("a@b.c"));
    }

    #[test]
    fn text_bounds_count_utf16_and_refuse_control_characters() {
        let max = |text: &str, max: usize| super::text(Some(&json!(text)), max);
        assert_eq!(max("  padded\u{feff} ", 6).as_deref(), Some("padded"));
        assert_eq!(max("😀😀", 3), None, "an emoji is two UTF-16 units");
        assert_eq!(max("😀", 2).as_deref(), Some("😀"));
        assert_eq!(max("line\nbreak", 20).as_deref(), Some("line\nbreak"));
        assert_eq!(max("tab\there", 20), None);
        assert_eq!(max("   ", 20), None);
    }

    #[test]
    fn scope_wire_round_trips() {
        let cases = [
            (json!({ "kind": "org" }), wire::OrgInsightScope::Org),
            (json!({ "kind": "team", "teamId": "own_a" }), wire::OrgInsightScope::Team { team_id: "own_a".into() }),
            (json!({ "kind": "person" }), wire::OrgInsightScope::Person { person_id: None }),
            (json!({ "kind": "person", "personId": "user_a" }), wire::OrgInsightScope::Person { person_id: Some("user_a".into()) }),
        ];
        for (value, scope) in cases {
            assert_eq!(serde_json::from_value::<wire::OrgInsightScope>(value.clone()).unwrap(), scope);
            assert_eq!(serde_json::to_value(&scope).unwrap(), value);
        }
        assert!(serde_json::from_value::<wire::OrgInsightScope>(json!({ "kind": "team", "team_id": "own_a" })).is_err());
        assert!(serde_json::from_value::<wire::RunOrgInsightParams>(json!({ "orgId": "org_a", "scope": { "kind": "org" }, "days": 7 })).is_err());
    }

    #[test]
    fn scope_keys_are_the_clouds() {
        assert_eq!(scope_key(&wire::OrgInsightScope::Org, || unreachable!()).unwrap(), "org");
        assert_eq!(scope_key(&wire::OrgInsightScope::Team { team_id: "own_ab".into() }, || unreachable!()).unwrap(), "team:own_ab");
        assert_eq!(scope_key(&wire::OrgInsightScope::Person { person_id: None }, || "user_me".into()).unwrap(), "person:user_me");
        assert_eq!(scope_key(&wire::OrgInsightScope::Person { person_id: Some("a|b".into()) }, || unreachable!()).unwrap(), "person:a|b");
        assert!(scope_key(&wire::OrgInsightScope::Team { team_id: "../x".into() }, || unreachable!()).is_err());
        assert!(scope_key(&wire::OrgInsightScope::Person { person_id: Some("a b".into()) }, || unreachable!()).is_err());
    }

    /// A scripted backend: the context, the answers each turn gives, and what was asked.
    struct Script {
        context: Result<Context, String>,
        harness: Result<(String, String, Option<String>), String>,
        answers: Vec<Result<String, String>>,
        post: Result<wire::OrgInsight, String>,
        turns: Vec<(String, String)>,
        posts: Vec<Value>,
        contexts: usize,
        /// Each turn's deadline.
        until: Vec<Instant>,
        /// How long each turn takes.
        takes: Duration,
    }

    fn insight() -> wire::OrgInsight {
        serde_json::from_value(json!({
            "insightId": "ins_1", "scope": "org", "scopeName": "Acme", "period": { "from": "2026-12-06", "to": "2026-12-12" },
            "harness": "claude", "model": "m", "report": { "headline": "h", "summary": "s", "highlights": [], "risks": [], "recommendations": [] },
            "names": {}, "createdBy": { "personId": "user_ada" }, "createdAt": "2026-12-13T00:00:00.000Z"
        }))
        .unwrap()
    }

    impl Script {
        fn new(answers: Vec<Result<String, String>>) -> Self {
            let fixture = fixture();
            Self {
                context: Ok(Context { context_id: "ictx_1".into(), digest: fixture["digest"].as_str().unwrap().into(), labels: strings(&fixture["labels"]) }),
                harness: Ok(("claude".into(), "claude-sonnet-5-5".into(), None)),
                answers,
                post: Ok(insight()),
                turns: Vec::new(),
                posts: Vec::new(),
                contexts: 0,
                until: Vec::new(),
                takes: Duration::ZERO,
            }
        }
    }

    impl Backend for Script {
        fn context(&mut self, _: &wire::RunOrgInsightParams) -> Result<Context, String> {
            self.contexts += 1;
            self.context.clone()
        }
        fn harness(&mut self) -> Result<(String, String, Option<String>), String> {
            self.harness.clone()
        }
        fn turn(&mut self, _: &str, _: &str, _: Option<&str>, instructions: &str, task: &str, until: Instant) -> Result<String, String> {
            self.turns.push((instructions.to_owned(), task.to_owned()));
            self.until.push(until);
            std::thread::sleep(self.takes);
            if self.answers.is_empty() {
                return Err("no answer scripted".into());
            }
            self.answers.remove(0)
        }
        fn post(&mut self, _: &str, body: &Value) -> Result<wire::OrgInsight, String> {
            self.posts.push(body.clone());
            self.post.clone()
        }
    }

    fn params() -> wire::RunOrgInsightParams {
        wire::RunOrgInsightParams { org_id: "org_0123456789abcdef0123456789abcdef".into(), scope: wire::OrgInsightScope::Org, from: None, to: None }
    }

    fn fenced(report: &Value) -> String {
        format!("Here it is.\n```json\n{}\n```\n", serde_json::to_string_pretty(report).unwrap())
    }

    fn good() -> Value {
        fixture()["cases"][0]["report"].clone()
    }

    fn invented() -> Value {
        let mut report = good();
        report["headline"] = json!("Spend up 41%");
        report["summary"] = json!("Person 9 ran 90 sessions.");
        report
    }

    #[test]
    fn prompt_holds_only_the_digest_and_labels() {
        let mut script = Script::new(vec![Ok(fenced(&good()))]);
        let result = run_with(&mut script, &params());
        assert_eq!(result.status, wire::OrgInsightRunStatus::Ready, "{result:?}");
        let fixture = fixture();
        let digest = fixture["digest"].as_str().unwrap();
        let (instructions, task) = &script.turns[0];
        assert_eq!(instructions, &super::instructions());
        assert_eq!(task, &task_prompt(digest, &strings(&fixture["labels"]), None));
        assert!(task.starts_with(&format!("{digest}\n\nPeople in this digest: Person 1, Person 2.\n\n")));
        // The rest is the answer's shape: no data but the digest and its labels.
        let shape = &task[digest.len()..];
        assert!(!shape.contains('@') && !instructions.contains('@'));
        assert_eq!(labels_in(shape), ["Person 1", "Person 2"]);
        // The posted report is the checked one, under the context it was written from.
        assert_eq!(script.posts.len(), 1);
        assert_eq!(script.posts[0]["context_id"], "ictx_1");
        assert_eq!(script.posts[0]["harness"], "claude");
        assert_eq!(script.posts[0]["model"], "claude-sonnet-5-5");
        assert_eq!(check_report(&script.posts[0]["report"]).unwrap(), check_report(&good()).unwrap());
    }

    #[test]
    fn an_invented_figure_is_retried_once_then_failed() {
        let mut script = Script::new(vec![Ok(fenced(&invented())), Ok(fenced(&invented())), Ok(fenced(&good()))]);
        let result = run_with(&mut script, &params());
        assert_eq!(result.status, wire::OrgInsightRunStatus::Failed);
        // A label's number is a figure too, as the cloud reads it.
        let reason = "These figures are not in the digest: 9, 41, 90. These people are not in the digest: Person 9.";
        assert_eq!(result.detail.as_deref(), Some(format!("The model's report was refused twice. {reason}").as_str()));
        assert_eq!(script.turns.len(), 2, "one retry, no third turn");
        assert!(script.turns[1].1.ends_with(&format!("Your previous answer was refused. {reason} Answer again in the same shape, using only figures, people and targets that appear in the digest.\n")));
        assert!(script.posts.is_empty(), "nothing is posted");
    }

    #[test]
    fn a_retry_that_passes_is_posted_once() {
        let mut script = Script::new(vec![Ok("not json at all".into()), Ok(fenced(&good()))]);
        let result = run_with(&mut script, &params());
        assert_eq!(result.status, wire::OrgInsightRunStatus::Ready);
        assert!(script.turns[1].1.contains("Your previous answer was refused. The answer was not one JSON object."));
        assert_eq!(script.posts.len(), 1);
        assert_eq!(result.insight, Some(insight()));
    }

    #[test]
    fn a_shape_error_is_retried_with_its_reason() {
        let mut bad = good();
        bad["highlights"] = json!([]);
        let mut script = Script::new(vec![Ok(fenced(&bad)), Ok(fenced(&bad))]);
        let result = run_with(&mut script, &params());
        assert_eq!(result.status, wire::OrgInsightRunStatus::Failed);
        assert_eq!(result.detail.as_deref(), Some("The model's report was refused twice. There must be 1 to 5 highlights."));
    }

    #[test]
    fn a_digest_with_an_email_is_refused_before_any_turn() {
        let mut script = Script::new(vec![Ok(fenced(&good()))]);
        if let Ok(context) = &mut script.context {
            context.digest.push_str("\n- Contact: ada@acme.test\n");
        }
        let result = run_with(&mut script, &params());
        assert_eq!(result.status, wire::OrgInsightRunStatus::Failed);
        assert!(script.turns.is_empty() && script.posts.is_empty());
    }

    #[test]
    fn unavailable_when_signed_out_or_off() {
        for detail in [cloud::SIGN_IN, cloud::NOT_SET_UP, "Agent telemetry is off for this organization, so there are no figures to report on."] {
            let mut script = Script::new(vec![Ok(fenced(&good()))]);
            script.context = Err(detail.into());
            let result = run_with(&mut script, &params());
            assert_eq!((result.status, result.detail.as_deref()), (wire::OrgInsightRunStatus::Unavailable, Some(detail)));
            assert!(script.turns.is_empty());
        }
        let mut script = Script::new(vec![Ok(fenced(&good()))]);
        script.harness = Err("Insights need Claude Code installed.".into());
        let result = run_with(&mut script, &params());
        assert_eq!(result.status, wire::OrgInsightRunStatus::Unavailable);
        assert!(script.turns.is_empty());
        assert_eq!(script.contexts, 0, "no context is fetched for a run that cannot write");
    }

    #[test]
    fn both_turns_share_one_wall_time() {
        let mut script = Script::new(vec![Ok("not json at all".into()), Ok(fenced(&good()))]);
        let before = Instant::now();
        let result = run_with(&mut script, &params());
        assert_eq!(result.status, wire::OrgInsightRunStatus::Ready);
        assert_eq!(script.until.len(), 2);
        assert_eq!(script.until[0], script.until[1], "the retry gets what is left, not a fresh bound");
        assert!(script.until[0] <= before + RUN_WALL + Duration::from_secs(1));
    }

    #[test]
    fn a_run_past_its_wall_time_posts_nothing() {
        // The first answer is refused and took the whole run: no retry.
        let mut script = Script::new(vec![Ok("not json at all".into()), Ok(fenced(&good()))]);
        script.takes = Duration::from_millis(60);
        let result = run_until(&mut script, &params(), Instant::now() + Duration::from_millis(30));
        assert_eq!((result.status, result.detail), (wire::OrgInsightRunStatus::Failed, Some(out_of_time())));
        assert_eq!(script.turns.len(), 1);
        assert!(script.posts.is_empty());
        // A good answer that came too late is not posted either.
        let mut script = Script::new(vec![Ok(fenced(&good()))]);
        script.takes = Duration::from_millis(60);
        let result = run_until(&mut script, &params(), Instant::now() + Duration::from_millis(30));
        assert_eq!((result.status, result.detail), (wire::OrgInsightRunStatus::Failed, Some(out_of_time())));
        assert!(script.posts.is_empty());
    }

    #[test]
    fn a_stopped_step_posts_nothing() {
        // Stopped before the run: no context, no turn.
        let mut script = Script::new(vec![Ok(fenced(&good()))]);
        let result = run_with(&mut Held { inner: &mut script, held: &|| false }, &params());
        assert_eq!((result.status, result.detail.as_deref()), (wire::OrgInsightRunStatus::Unavailable, Some(STOPPED)));
        assert_eq!((script.contexts, script.turns.len()), (0, 0));
        // Stopped while the model wrote: the checked report is not posted.
        let asked = std::cell::Cell::new(0);
        let held = || {
            asked.set(asked.get() + 1);
            asked.get() <= 2
        };
        let mut script = Script::new(vec![Ok(fenced(&good()))]);
        let result = run_with(&mut Held { inner: &mut script, held: &held }, &params());
        assert_eq!((result.status, result.detail.as_deref()), (wire::OrgInsightRunStatus::Failed, Some(STOPPED)));
        assert_eq!((script.contexts, script.turns.len(), script.posts.len()), (1, 1, 0));
    }

    #[test]
    fn a_harness_failure_or_a_refused_post_fails_the_run() {
        let mut script = Script::new(vec![Err("the harness ended before answering".into())]);
        let result = run_with(&mut script, &params());
        assert_eq!((result.status, result.detail.as_deref()), (wire::OrgInsightRunStatus::Failed, Some("the harness ended before answering")));
        assert_eq!(script.turns.len(), 1, "a harness failure is not retried");

        let mut script = Script::new(vec![Ok(fenced(&good()))]);
        script.post = Err("Bridge Cloud refused the report: it named figures, people or targets that are not in the digest.".into());
        let result = run_with(&mut script, &params());
        assert_eq!(result.status, wire::OrgInsightRunStatus::Failed);
        assert_eq!(result.insight, None);
    }

    #[test]
    fn cloud_answers_map_to_results() {
        use crate::cloud_sync::client::Refusal;
        let refusal = |status, code: &str| Err(Refusal::new(status, code));
        assert_eq!(context_from(refusal(404, "not_found")).unwrap_err(), "You cannot generate an insight for that scope in this organization.");
        assert!(context_from(refusal(409, "insight_telemetry_off")).unwrap_err().starts_with("Agent telemetry is off"));
        assert!(context_from(Ok(json!({ "context_id": "ictx_1" }))).is_err());
        let context = context_from(Ok(json!({ "context_id": "ictx_1", "digest": "d", "labels": ["Person 1"], "scope": "org" }))).unwrap();
        assert_eq!(context, Context { context_id: "ictx_1".into(), digest: "d".into(), labels: vec!["Person 1".into()] });
        assert!(posted(refusal(422, "insight_unsupported")).unwrap_err().starts_with("Bridge Cloud refused the report"));
        assert!(posted(refusal(404, "insight_context_not_found")).unwrap_err().contains("Run it again"));
    }
}
