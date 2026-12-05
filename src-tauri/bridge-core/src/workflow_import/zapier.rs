//! Zapier's account export ("Export Zap data" in settings): `{ zaps: [{ id,
//! title, nodes }] }`, where `nodes` is a map (or an array) of steps with
//! `id`, `parent_id`, `root_id`, `type_of` (`read`, `write`, `search`),
//! `selected_api` (`SlackCLIAPI@1.17.0`), `action` (`new_mention`), `params`,
//! `authentication_id` and `title`. The trigger is the step with no parent;
//! each later step names the step before it.
//!
//! Read: `title`, each node's `id`, `parent_id`, `type_of`, `selected_api`,
//! `action`, `title`, `paused` and the allowlisted `params` below. Never read:
//! `authentication_id`, `meta`, and every other parameter.

use std::collections::HashMap;

use bridge_protocol::messages as wire;
use serde_json::Value;

use super::catalog::{self, Access};
use super::{and_also, credential_setting, label, phrase, plain_text, sensitive, set, wider, ActionPlan, ImportPlan, TriggerPlan, MAX_CONDITION_CHARS, MAX_NODES, MAX_WORKFLOWS, NOT_AN_EXPORT};

/// `{ zaps: [ {..}, .. ] }`.
pub(crate) fn is_export(value: &Value) -> bool {
    value.get("zaps").and_then(Value::as_array).is_some_and(|zaps| zaps.iter().all(Value::is_object))
}

pub(crate) fn parse(value: &Value) -> Result<Vec<ImportPlan>, String> {
    let zaps = value.get("zaps").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    if zaps.is_empty() {
        return Err("This Zapier export has no Zaps in it.".into());
    }
    if zaps.len() > MAX_WORKFLOWS {
        return Err(format!("This file holds {} Zaps; Bridge imports at most {MAX_WORKFLOWS} at a time.", zaps.len()));
    }
    zaps.iter().enumerate().map(|(index, zap)| parse_zap(zap, index + 1)).collect()
}

struct Step<'a> {
    id: String,
    parent: Option<String>,
    /// A `parent_id` that is there but is no step id.
    bad_parent: bool,
    api: String,
    action: String,
    type_of: String,
    title: Option<String>,
    paused: bool,
    params: &'a Value,
}

static NULL: Value = Value::Null;

/// A Zapier id: a number or a short string.
fn id_of(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::Number(number) => Some(number.to_string()),
        Value::String(text) if !text.trim().is_empty() && text.len() <= 64 => Some(text.trim().to_owned()),
        _ => None,
    }
}

fn sort_key(id: &str) -> (u8, u64, String) {
    match id.parse::<u64>() {
        Ok(number) => (0, number, String::new()),
        Err(_) => (1, 0, id.to_owned()),
    }
}

impl Step<'_> {
    fn param(&self, key: &str) -> Option<&Value> {
        self.params.get(key)
    }

    /// The step's own title, else "Slack: send channel message".
    fn name(&self) -> String {
        if let Some(title) = &self.title {
            return title.clone();
        }
        let app = catalog::zapier_app(&self.api).map_or_else(|| catalog::zapier_label(&self.api), |app| app.label.to_owned());
        let action = catalog::words(&self.action).join(" ");
        if action.is_empty() {
            format!("step {} ({app})", self.id)
        } else {
            format!("{app}: {action}")
        }
    }
}

fn read_step<'a>(value: &'a Value, fallback_id: String) -> Step<'a> {
    // Scrubbed whole before anything is cut: a cut token no longer looks like one.
    let text = |key: &str| super::secrets::scrub(value.get(key).and_then(Value::as_str).unwrap_or_default().trim()).0;
    let api: String = text("selected_api").chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '@' | '.' | '_' | '-')).take(80).collect();
    let action: String = text("action").chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').take(60).collect();
    let parent = value.get("parent_id").filter(|parent| !parent.is_null());
    Step {
        id: id_of(value.get("id")).unwrap_or(fallback_id),
        parent: id_of(parent),
        bad_parent: parent.is_some() && id_of(parent).is_none(),
        api,
        action,
        type_of: text("type_of"),
        title: plain_text(value.get("title")),
        paused: value.get("paused").and_then(Value::as_bool).unwrap_or(false),
        params: value.get("params").filter(|params| params.is_object()).unwrap_or(&NULL),
    }
}

/// Each step's children and the roots, from `parent_id`. A parent that isn't
/// a step, a repeated id or a loop refuses the Zap.
fn link(steps: &[Step], number: usize) -> Result<(Vec<Vec<usize>>, Vec<usize>), String> {
    let mut by_id: HashMap<&str, usize> = HashMap::new();
    for (index, step) in steps.iter().enumerate() {
        if by_id.insert(step.id.as_str(), index).is_some() {
            return Err(format!("Zap {number} in this file has two steps with the same id."));
        }
    }
    let mut children: Vec<Vec<usize>> = vec![Vec::new(); steps.len()];
    let mut roots = Vec::new();
    for (index, step) in steps.iter().enumerate() {
        match &step.parent {
            None => roots.push(index),
            Some(parent) => {
                let Some(&parent) = by_id.get(parent.as_str()) else {
                    return Err(format!("Zap {number} in this file has a step whose parent step isn't in it."));
                };
                children[parent].push(index);
            }
        }
    }
    // Every chain of parents must end at a root within `steps.len()` hops.
    for index in 0..steps.len() {
        let mut at = index;
        let mut hops = 0;
        while let Some(parent) = steps[at].parent.as_deref() {
            at = by_id[parent];
            hops += 1;
            if hops > steps.len() {
                return Err(format!("Zap {number} in this file loops back on itself. Bridge workflows run straight through, so it can't be imported."));
            }
        }
    }
    Ok((children, roots))
}

/// The condition the steps under a Filter or a path carry, with a note when
/// it couldn't be written out.
fn filter_below(step: &Step, condition: Option<&str>, notes: &mut Vec<String>) -> Option<String> {
    let name = label(&step.name());
    let read = filter_criteria(step.param("filter_criteria"));
    match &read {
        Ok(_) => {}
        Err(Unwritten::Sensitive) => notes.push(format!(
            "\"{name}\" checks a header, cookie, query string or credential, so Bridge left that condition out; check the steps under it say when they apply."
        )),
        Err(Unwritten::TooLong) => notes.push(format!("The condition of \"{name}\" is too long to write out; check the steps under it say when they apply.")),
        Err(Unwritten::Unreadable) => notes.push(format!("Bridge couldn't read the condition of \"{name}\"; check the steps under it say when they apply.")),
    }
    let inner = read.unwrap_or_else(|_| format!("the \"{name}\" condition holds"));
    let below = and_also(condition, Some(inner));
    if below.as_ref().is_some_and(|text| text.chars().count() > MAX_CONDITION_CHARS) {
        notes.push(format!("The conditions that lead to \"{name}\" are too long to write out, so the steps under it only say they hold. Check when they apply."));
        return Some(format!("the conditions up to \"{name}\" hold"));
    }
    below
}

/// `number` is the Zap's 1-based place in the file. A refusal names the Zap
/// and its steps only by number: it never quotes the export.
fn parse_zap(zap: &Value, number: usize) -> Result<ImportPlan, String> {
    let source_name = plain_text(zap.get("title")).or_else(|| plain_text(zap.get("name"))).unwrap_or_else(|| "Untitled Zap".to_owned());
    let mut steps: Vec<Step> = match zap.get("nodes") {
        Some(Value::Object(nodes)) => nodes.iter().map(|(key, node)| read_step(node, key.clone())).collect(),
        Some(Value::Array(nodes)) => nodes.iter().enumerate().map(|(index, node)| read_step(node, (index + 1).to_string())).collect(),
        _ => Vec::new(),
    };
    if steps.is_empty() {
        return Err(format!("Zap {number} in this file has no steps, so there is nothing to import."));
    }
    if steps.len() > MAX_NODES {
        return Err(format!("Zap {number} in this file has {} steps; Bridge imports Zaps of at most {MAX_NODES}.", steps.len()));
    }
    if !steps.iter().any(|step| !step.api.is_empty()) {
        return Err(NOT_AN_EXPORT.into());
    }
    if steps.iter().any(|step| step.bad_parent) {
        return Err(format!("Zap {number} in this file has a step whose parent isn't a step id."));
    }
    steps.sort_by_key(|step| sort_key(&step.id));
    let (children, roots) = link(&steps, number)?;

    let mut notes = Vec::new();
    let first = roots[0];
    let trigger_step = (steps[first].type_of != "write").then_some(first);
    let trigger = match trigger_step {
        Some(index) => {
            let (plan, trigger_notes) = trigger_of(&steps[index]);
            notes.extend(trigger_notes);
            plan
        }
        None => {
            notes.push("This Zap has no trigger, so it runs on Run now. Set a schedule or an event if it should start on its own.".into());
            TriggerPlan::Manual
        }
    };
    for &other in &roots[1..] {
        if steps[other].type_of != "write" {
            notes.push(format!("A Bridge workflow starts from one trigger, so \"{}\" was left out.", label(&steps[other].name())));
        }
    }
    // With a trigger, the walk starts at it alone: steps under another root
    // are left out and named. With none, every root is a first step.
    let starts: Vec<usize> = match trigger_step {
        Some(index) => vec![index],
        None => roots.clone(),
    };
    for &root in roots.iter().filter(|root| !starts.contains(root)) {
        let other_trigger = steps[root].type_of != "write";
        let mut below = if other_trigger { children[root].clone() } else { vec![root] };
        while let Some(index) = below.pop() {
            let why = if other_trigger { "starts from another trigger" } else { "isn't connected to the trigger" };
            notes.push(format!("\"{}\" {why}, so it was left out.", label(&steps[index].name())));
            below.extend(children[index].iter().rev());
        }
    }

    let mut actions = Vec::new();
    let mut stack: Vec<(usize, Option<String>)> = starts.iter().rev().map(|&index| (index, None)).collect();
    while let Some((index, condition)) = stack.pop() {
        let step = &steps[index];
        let api = catalog::zapier_api_name(&step.api);
        let is_trigger = Some(index) == trigger_step || (roots.contains(&index) && step.type_of != "write");
        let mut below = condition.clone();
        if is_trigger {
            // Accounted for above.
        } else if step.paused {
            notes.push(format!("\"{}\" is turned off in Zapier, so it was left out.", label(&step.name())));
        } else if matches!(api, "FilterAPI" | "FilterCLIAPI") || (matches!(api, "BranchingAPI" | "BranchingCLIAPI") && step.action == "path") {
            below = filter_below(step, condition.as_deref(), &mut notes);
        } else if matches!(api, "BranchingAPI" | "BranchingCLIAPI") {
            // Paths: each child path carries its own condition.
        } else if let Some(action) = action_of(step, condition.clone()) {
            actions.push(action);
        } else {
            notes.push(format!("\"{}\" ({}) has no Bridge equivalent, so it was left out.", label(&step.name()), catalog::zapier_label(&step.api)));
        }
        for &child in children[index].iter().rev() {
            stack.push((child, below.clone()));
        }
    }
    Ok(ImportPlan { source_name, trigger, actions, notes })
}

fn slack_channel(step: &Step) -> Option<String> {
    let name = plain_text(step.param("channel"))?;
    let looks_like_id = name.len() >= 9 && name.starts_with(['C', 'G', 'D']) && name.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit());
    (!looks_like_id).then(|| if name.starts_with('#') { name } else { format!("#{name}") })
}

fn github_repo(step: &Step) -> Option<String> {
    plain_text(step.param("repo")).filter(|repo| crate::workflow_events::valid_repo(repo))
}

fn action_of(step: &Step, condition: Option<String>) -> Option<ActionPlan> {
    let app = catalog::zapier_app(&step.api)?;
    let access = match step.type_of.as_str() {
        "write" => Access::Write,
        "read" | "search" => Access::Read,
        _ => catalog::classify(&step.action),
    };
    let detail = match app.family {
        "slack" => slack_channel(step),
        "github" => github_repo(step),
        "notion" => plain_text(step.param("database_name")),
        _ => None,
    };
    Some(ActionPlan {
        app,
        phrase: phrase(if step.action.is_empty() { "use" } else { &step.action }, None),
        access,
        detail: detail.map(|detail| format!(" {detail}")),
        condition,
        node: step.name(),
    })
}

// --- filters ---------------------------------------------------------------------------

/// `{{1__text}}`, `{{1.text}}` or `text`: the field name.
fn filter_field(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?.trim();
    let inner = match text.strip_prefix("{{").and_then(|rest| rest.strip_suffix("}}")) {
        Some(inner) => {
            let inner = inner.trim();
            let (step, field) = inner.split_once("__").or_else(|| inner.split_once('.'))?;
            if step.is_empty() || !step.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
            field
        }
        None => text,
    };
    let valid = !inner.is_empty() && inner.chars().count() <= 40 && inner.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ' ' | '-'));
    valid.then(|| inner.to_owned())
}

fn match_words(kind: &str) -> Option<(&'static str, bool)> {
    Some(match kind {
        "text_contains" => ("contains", false),
        "text_not_contains" => ("does not contain", false),
        "text_exact" | "number_eq" => ("is", false),
        "text_not_exact" => ("is not", false),
        "text_starts_with" => ("starts with", false),
        "text_ends_with" => ("ends with", false),
        "number_gt" => ("is more than", false),
        "number_lt" => ("is less than", false),
        "exists" => ("exists", true),
        "not_exists" => ("does not exist", true),
        "is_true" => ("is true", true),
        "is_false" => ("is false", true),
        _ => return None,
    })
}

fn filter_value(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => {
            let text = text.trim();
            let plain = !text.is_empty() && !text.contains("{{") && !text.chars().any(char::is_control) && text.chars().count() <= 40;
            plain.then(|| format!("\"{text}\""))
        }
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

/// Why a filter's condition wasn't written out, least to worst.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Unwritten {
    TooLong,
    Unreadable,
    /// A key names a header, cookie, query string or credential.
    Sensitive,
}

/// One filter condition. A key, or a `{{..}}` value, that names anything off
/// limits is never written: it would copy a header or credential into the steps.
fn filter_condition(condition: &Value) -> Result<String, Unwritten> {
    let key = condition.get("key").and_then(Value::as_str);
    let value_reference = condition.get("value").and_then(Value::as_str).filter(|text| text.contains("{{"));
    if [key, value_reference].into_iter().flatten().any(sensitive) {
        return Err(Unwritten::Sensitive);
    }
    let field = filter_field(condition.get("key")).ok_or(Unwritten::Unreadable)?;
    let (words, unary) = condition.get("match").and_then(Value::as_str).and_then(match_words).ok_or(Unwritten::Unreadable)?;
    Ok(if unary { format!("{field} {words}") } else { format!("{field} {words} {}", filter_value(condition.get("value")).ok_or(Unwritten::Unreadable)?) })
}

/// `filter_criteria`: groups joined by "or", each a list of conditions joined
/// by "and". Written only when every part is readable, none is sensitive,
/// and the whole fits [`MAX_CONDITION_CHARS`].
fn filter_criteria(value: Option<&Value>) -> Result<String, Unwritten> {
    let groups = value.and_then(Value::as_array).ok_or(Unwritten::Unreadable)?;
    let mut worst: Option<Unwritten> = None;
    let mut read = Vec::new();
    for group in groups {
        let Some(conditions) = group.as_array().filter(|conditions| !conditions.is_empty()) else {
            worst = worst.max(Some(Unwritten::Unreadable));
            continue;
        };
        let mut parts = Vec::new();
        for condition in conditions {
            match filter_condition(condition) {
                Ok(part) => parts.push(part),
                Err(why) => worst = worst.max(Some(why)),
            }
        }
        read.push(parts);
    }
    if let Some(why) = worst {
        return Err(why);
    }
    let many = read.len() > 1;
    let text = read
        .into_iter()
        .map(|parts| if many && parts.len() > 1 { format!("({})", parts.join(" and ")) } else { parts.join(" and ") })
        .collect::<Vec<_>>()
        .join(" or ");
    if text.is_empty() {
        return Err(Unwritten::Unreadable);
    }
    if text.chars().count() > MAX_CONDITION_CHARS {
        return Err(Unwritten::TooLong);
    }
    Ok(text)
}

// --- triggers --------------------------------------------------------------------------

/// A whole number from a number or a numeric string.
fn whole(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Number(number) => number.as_i64(),
        Value::String(text) => text.trim().parse().ok(),
        _ => None,
    }
}

/// `09:30`, `9am` or `9:30pm` as (hour, minute).
fn time_of_day(value: Option<&Value>) -> Option<(i64, i64)> {
    let Some(text) = value.and_then(Value::as_str) else {
        return value.is_none().then_some((9, 0));
    };
    let lowered = text.trim().to_lowercase();
    let (clock, meridiem) = if let Some(clock) = lowered.strip_suffix("am") {
        (clock.trim(), Some(false))
    } else if let Some(clock) = lowered.strip_suffix("pm") {
        (clock.trim(), Some(true))
    } else {
        (lowered.as_str(), None)
    };
    let (hour, minute) = clock.split_once(':').unwrap_or((clock, "0"));
    let (mut hour, minute): (i64, i64) = (hour.parse().ok()?, minute.parse().ok()?);
    if let Some(pm) = meridiem {
        if !(1..=12).contains(&hour) {
            return None;
        }
        hour = match (hour, pm) {
            (12, false) => 0,
            (12, true) => 12,
            (hour, true) => hour + 12,
            (hour, false) => hour,
        };
    }
    ((0..=23).contains(&hour) && (0..=59).contains(&minute)).then_some((hour, minute))
}

fn weekday(value: Option<&Value>) -> Option<i64> {
    if value.is_none() {
        return Some(1);
    }
    if let Some(day) = whole(value) {
        return (0..=6).contains(&day).then_some(day);
    }
    let name = value?.as_str()?.trim().to_lowercase();
    ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]
        .iter()
        .position(|day| *day == name || day[..3] == name)
        .map(|day| day as i64)
}

fn weekends(step: &Step) -> bool {
    match step.param("trigger_on_weekends") {
        Some(Value::Bool(flag)) => *flag,
        Some(Value::String(text)) => !matches!(text.trim().to_lowercase().as_str(), "no" | "false"),
        _ => true,
    }
}

fn schedule(step: &Step) -> Result<String, &'static str> {
    let days = if weekends(step) { "*" } else { "1-5" };
    match step.action.as_str() {
        "every_hour" => {
            let minute = match step.param("minute") {
                None => 0,
                value => whole(value).filter(|minute| (0..=59).contains(minute)).ok_or("its minute isn't a plain number")?,
            };
            Ok(format!("{minute} * * * {days}"))
        }
        "every_day" => {
            let (hour, minute) = time_of_day(step.param("time_of_day")).ok_or("its time of day isn't one Bridge can read")?;
            Ok(format!("{minute} {hour} * * {days}"))
        }
        "every_week" => {
            let (hour, minute) = time_of_day(step.param("time_of_day")).ok_or("its time of day isn't one Bridge can read")?;
            let day = weekday(step.param("day_of_week")).ok_or("its day of the week isn't one Bridge can read")?;
            Ok(format!("{minute} {hour} * * {day}"))
        }
        "every_month" => {
            let (hour, minute) = time_of_day(step.param("time_of_day")).ok_or("its time of day isn't one Bridge can read")?;
            let day = match step.param("day_of_month") {
                None => 1,
                value => whole(value).filter(|day| (1..=31).contains(day)).ok_or("its day of the month isn't a plain number")?,
            };
            Ok(format!("{minute} {hour} {day} * *"))
        }
        _ => Err("Bridge doesn't know that kind of schedule"),
    }
}

fn trigger_of(step: &Step) -> (TriggerPlan, Vec<String>) {
    let name = label(&step.name());
    let unmapped = |why: &str| (TriggerPlan::Manual, vec![format!("Bridge can't start from the Zapier trigger \"{name}\"{why}, so this runs on Run now until you set a trigger.")]);
    let api = catalog::zapier_api_name(&step.api);
    if step.paused {
        return unmapped(" because it is turned off");
    }
    if matches!(api, "ScheduleAPI" | "ScheduleCLIAPI") {
        return match schedule(step) {
            Ok(cron) => (TriggerPlan::Schedule { cron, timezone: None }, vec!["Zapier exports don't say which timezone a schedule uses, so it uses yours.".into()]),
            Err(why) => (TriggerPlan::Manual, vec![format!("The schedule of \"{name}\" doesn't translate ({why}), so this runs on Run now until you set one.")]),
        };
    }
    if matches!(api, "WebHookAPI" | "WebHookCLIAPI") {
        return unmapped(" (a webhook); webhooks arrive in a later version of Bridge");
    }
    let Some(app) = catalog::zapier_app(&step.api) else { return unmapped("") };
    let action = step.action.as_str();
    let event = |event: wire::WorkflowEventKind, repo: Option<String>, channel: Option<String>, from: Option<String>| TriggerPlan::Event { event, repo, channel, from };
    let (plan, mut notes, carried, unread): (TriggerPlan, Vec<String>, &[&str], Vec<&str>) = match (app.family, action) {
        ("slack", "new_mention" | "mention" | "new_direct_message" | "direct_message") => {
            let kind = if action.contains("mention") { wire::WorkflowEventKind::SlackMention } else { wire::WorkflowEventKind::SlackDirectMessage };
            let channel = slack_channel(step).map(|channel| channel.trim_start_matches('#').to_owned());
            let unread = if channel.is_none() { vec!["channel"] } else { Vec::new() };
            (event(kind, None, channel, None), Vec::new(), &["channel"], unread)
        }
        ("github", "new_pull_request" | "new_issue" | "new_review_request") => {
            let kind = match action {
                "new_pull_request" => wire::WorkflowEventKind::GithubPullRequestOpened,
                "new_issue" => wire::WorkflowEventKind::GithubIssueOpened,
                _ => wire::WorkflowEventKind::GithubReviewRequested,
            };
            let repo = github_repo(step);
            // A repository the person must fill in is asked for, not widened.
            let (notes, unread) = match (&repo, kind) {
                (Some(_), _) => (Vec::new(), Vec::new()),
                (None, wire::WorkflowEventKind::GithubReviewRequested) => (Vec::new(), vec!["repo"]),
                (None, _) => (vec![format!("Fill in the repository to watch, as owner/name: \"{name}\" didn't name one Bridge can read.")], Vec::new()),
            };
            (event(kind, repo, None, None), notes, &["repo"], unread)
        }
        ("gmail", "new_email" | "new_inbox_email") => {
            let from = plain_text(step.param("from"));
            let unread = if from.is_none() { vec!["from"] } else { Vec::new() };
            (event(wire::WorkflowEventKind::GmailMessageReceived, None, None, from), Vec::new(), &["from"], unread)
        }
        ("notion", "new_database_item") => {
            let channel = plain_text(step.param("database_name"));
            let notes = if channel.is_none() { vec![format!("Choose the Notion database to watch: \"{name}\" didn't name one Bridge can read.")] } else { Vec::new() };
            (event(wire::WorkflowEventKind::NotionPageCreated, None, channel, None), notes, &["database_name"], Vec::new())
        }
        _ => return unmapped(""),
    };
    // Any other setting (or a carried one Bridge couldn't read) narrowed which
    // events started the Zap; the draft's trigger is wider. Credentials are
    // not filters.
    let lost = step.params.as_object().is_some_and(|params| {
        params.iter().any(|(key, value)| set(value) && !credential_setting(key) && (!carried.contains(&key.as_str()) || unread.contains(&key.as_str())))
    });
    if lost {
        notes.push(wider(&name));
    }
    (plan, notes)
}
