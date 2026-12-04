//! n8n workflow JSON, as `Download` in the editor or `n8n export:workflow`
//! writes it: `name`, `nodes[{id,name,type,typeVersion,position,parameters,
//! credentials}]`, `connections`, `settings`, `pinData`, `meta`. `--all`
//! writes a top-level array of those.
//!
//! Read: `name`, `settings.timezone`, each node's `name`, `type`, `disabled`
//! and the allowlisted parameters below, and `connections[..].main`. Never
//! read: `credentials`, `pinData`, `staticData`, `meta`, and every other
//! parameter (HTTP headers, bodies, query strings, code).

use std::collections::HashMap;

use bridge_protocol::messages as wire;
use serde_json::Value;

use super::catalog::{self, Access};
use super::{and_also, identifier, label, phrase, plain_text, ActionPlan, ImportPlan, TriggerPlan, MAX_NODES, MAX_WORKFLOWS, NOT_AN_EXPORT};

const BASE: &str = "n8n-nodes-base.";
const SCOPED: &str = "@n8n/";

/// One n8n workflow object: `nodes[]` and `connections{}`.
fn is_workflow(value: &Value) -> bool {
    value.get("nodes").is_some_and(Value::is_array) && value.get("connections").is_some_and(Value::is_object)
}

/// A workflow, or a non-empty array of them.
pub(crate) fn is_export(value: &Value) -> bool {
    match value {
        Value::Array(items) => !items.is_empty() && items.iter().all(is_workflow),
        _ => is_workflow(value),
    }
}

pub(crate) fn parse(value: &Value) -> Result<Vec<ImportPlan>, String> {
    let workflows: Vec<&Value> = match value {
        Value::Array(items) => items.iter().collect(),
        _ => vec![value],
    };
    if workflows.len() > MAX_WORKFLOWS {
        return Err(format!("This file holds {} workflows; Bridge imports at most {MAX_WORKFLOWS} at a time.", workflows.len()));
    }
    workflows.into_iter().map(parse_workflow).collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Family {
    /// `n8n-nodes-base.*`: the nodes this module knows.
    Base,
    /// `@n8n/*`: LangChain and other scoped packages.
    Scoped,
    /// A community node, or no type at all.
    Other,
}

struct Node<'a> {
    name: String,
    base: String,
    family: Family,
    disabled: bool,
    version: f64,
    parameters: &'a Value,
}

impl Node<'_> {
    fn param(&self, key: &str) -> Option<&Value> {
        self.parameters.get(key)
    }

    fn is_sticky(&self) -> bool {
        self.family == Family::Base && self.base == "stickyNote"
    }

    fn is_trigger(&self) -> bool {
        match self.family {
            Family::Base => self.base.ends_with("Trigger") || matches!(self.base.as_str(), "start" | "cron" | "interval" | "webhook" | "emailReadImap"),
            Family::Scoped | Family::Other => self.base.ends_with("Trigger"),
        }
    }

    fn label(&self) -> String {
        match self.family {
            Family::Base => catalog::n8n_node_label(&self.base),
            Family::Scoped | Family::Other => catalog::n8n_node_label(self.base.rsplit('.').next().unwrap_or_default()),
        }
    }
}

static NULL: Value = Value::Null;

fn read_node(value: &Value, index: usize) -> Node<'_> {
    let name = value.get("name").and_then(Value::as_str).map(str::trim).filter(|name| !name.is_empty()).map_or_else(|| format!("node {}", index + 1), str::to_owned);
    let kind = value.get("type").and_then(Value::as_str).unwrap_or_default();
    let (family, base) = if let Some(base) = kind.strip_prefix(BASE) {
        (Family::Base, base.to_owned())
    } else if kind.starts_with(SCOPED) {
        (Family::Scoped, kind.to_owned())
    } else {
        (Family::Other, kind.to_owned())
    };
    Node {
        name,
        base,
        family,
        disabled: value.get("disabled").and_then(Value::as_bool).unwrap_or(false),
        version: value.get("typeVersion").and_then(Value::as_f64).unwrap_or(1.0),
        parameters: value.get("parameters").filter(|parameters| parameters.is_object()).unwrap_or(&NULL),
    }
}

type Outputs = Vec<Vec<Vec<usize>>>;

fn parse_workflow(workflow: &Value) -> Result<ImportPlan, String> {
    let source_name = workflow.get("name").and_then(Value::as_str).map(str::trim).filter(|name| !name.is_empty()).unwrap_or("Untitled n8n workflow").to_owned();
    let quoted = label(&source_name);
    let raw_nodes = workflow.get("nodes").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    if raw_nodes.is_empty() {
        return Err(format!("The n8n workflow \"{quoted}\" has no nodes, so there is nothing to import."));
    }
    if raw_nodes.len() > MAX_NODES {
        return Err(format!("The n8n workflow \"{quoted}\" has {} nodes; Bridge imports workflows of at most {MAX_NODES}.", raw_nodes.len()));
    }
    let nodes: Vec<Node> = raw_nodes.iter().enumerate().map(|(index, node)| read_node(node, index)).collect();
    if !nodes.iter().any(|node| node.family != Family::Other) {
        return Err(NOT_AN_EXPORT.into());
    }
    let (outputs, incoming) = connect(workflow, &nodes, &quoted)?;
    if let Some(node) = find_cycle(&outputs) {
        return Err(format!(
            "The n8n workflow \"{quoted}\" loops back to \"{}\". Bridge workflows run straight through, so it can't be imported.",
            label(&nodes[node].name)
        ));
    }
    let timezone = plain_text(workflow.pointer("/settings/timezone")).filter(|zone| zone != "DEFAULT");
    let mut notes = Vec::new();
    let (trigger, starts) = choose_trigger(&nodes, &incoming, timezone, &mut notes);
    let actions = walk(&nodes, &outputs, &starts, &mut notes);
    Ok(ImportPlan { source_name, trigger, actions, notes })
}

/// `outputs[node][output]` = targets, and how many links reach each node,
/// from `connections[name].main`.
fn connect(workflow: &Value, nodes: &[Node], quoted: &str) -> Result<(Outputs, Vec<usize>), String> {
    let mut by_name: HashMap<&str, usize> = HashMap::new();
    for (index, node) in nodes.iter().enumerate() {
        by_name.entry(node.name.as_str()).or_insert(index);
    }
    let mut outputs: Outputs = vec![Vec::new(); nodes.len()];
    let mut incoming = vec![0usize; nodes.len()];
    let Some(connections) = workflow.get("connections").and_then(Value::as_object) else {
        return Ok((outputs, incoming));
    };
    let mut sources: Vec<&String> = connections.keys().collect();
    sources.sort_by_key(|name| by_name.get(name.as_str()).copied().unwrap_or(usize::MAX));
    for source in sources {
        let Some(&from) = by_name.get(source.as_str()) else {
            return Err(format!("The n8n workflow \"{quoted}\" connects a node \"{}\" that isn't in it.", label(source)));
        };
        let main = connections[source].get("main").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
        for port in main {
            let mut targets = Vec::new();
            for link in port.as_array().map(Vec::as_slice).unwrap_or_default() {
                let Some(target) = link.get("node").and_then(Value::as_str) else { continue };
                let Some(&to) = by_name.get(target) else {
                    return Err(format!("The n8n workflow \"{quoted}\" connects to a node \"{}\" that isn't in it.", label(target)));
                };
                if !targets.contains(&to) {
                    targets.push(to);
                    incoming[to] += 1;
                }
            }
            outputs[from].push(targets);
        }
    }
    Ok((outputs, incoming))
}

/// The one trigger the draft starts from (the first that maps exactly, else
/// the first), and the nodes the walk starts at: every trigger, the chosen one
/// first, or every unlinked node when there is no trigger.
fn choose_trigger(nodes: &[Node], incoming: &[usize], timezone: Option<String>, notes: &mut Vec<String>) -> (TriggerPlan, Vec<usize>) {
    let mapped: Vec<(usize, TriggerPlan, Vec<String>, bool)> = (0..nodes.len())
        .filter(|&index| nodes[index].is_trigger())
        .map(|index| {
            let (plan, notes, exact) = trigger_of(&nodes[index], timezone.clone());
            (index, plan, notes, exact)
        })
        .collect();
    let Some(position) = mapped.iter().position(|(_, _, _, exact)| *exact).or(if mapped.is_empty() { None } else { Some(0) }) else {
        notes.push("This workflow has no trigger, so it runs on Run now. Set a schedule or an event if it should start on its own.".into());
        let starts = (0..nodes.len()).filter(|&index| incoming[index] == 0 && !nodes[index].is_sticky()).collect();
        return (TriggerPlan::Manual, starts);
    };
    let (chosen, plan, trigger_notes, _) = &mapped[position];
    notes.extend(trigger_notes.iter().cloned());
    let mut starts = vec![*chosen];
    for (index, ..) in mapped.iter().filter(|(index, ..)| index != chosen) {
        notes.push(format!("A Bridge workflow starts from one trigger, so \"{}\" ({}) was left out.", label(&nodes[*index].name), nodes[*index].label()));
        starts.push(*index);
    }
    (plan.clone(), starts)
}

/// Depth first from `starts`, in port order: every app node becomes an action
/// under the conditions of the branches above it; the rest become notes.
fn walk(nodes: &[Node], outputs: &Outputs, starts: &[usize], notes: &mut Vec<String>) -> Vec<ActionPlan> {
    let mut actions = Vec::new();
    let mut visited = vec![false; nodes.len()];
    let mut stack: Vec<(usize, Option<String>)> = starts.iter().rev().map(|&index| (index, None)).collect();
    while let Some((index, condition)) = stack.pop() {
        if std::mem::replace(&mut visited[index], true) {
            continue;
        }
        let ports = &outputs[index];
        let branches = visit(&nodes[index], ports.len(), condition, &mut actions, notes);
        for (port, targets) in ports.iter().enumerate().rev() {
            for &target in targets.iter().rev() {
                if !visited[target] {
                    stack.push((target, branches.get(port).cloned().flatten()));
                }
            }
        }
    }
    let mut stickies = 0;
    for (index, node) in nodes.iter().enumerate() {
        if node.is_sticky() {
            stickies += 1;
        } else if !visited[index] {
            notes.push(format!("\"{}\" isn't connected to the trigger, so it was left out.", label(&node.name)));
        }
    }
    if stickies > 0 {
        notes.push(format!("{stickies} sticky {} left out; they don't run.", if stickies == 1 { "note was" } else { "notes were" }));
    }
    actions
}

/// One node of the walk: record its action or note, and return the condition
/// each of its output ports carries.
fn visit(node: &Node, ports: usize, condition: Option<String>, actions: &mut Vec<ActionPlan>, notes: &mut Vec<String>) -> Vec<Option<String>> {
    if node.is_trigger() {
        // Already accounted for by `choose_trigger`.
    } else if node.disabled {
        notes.push(format!("\"{}\" is turned off in n8n, so it was left out.", label(&node.name)));
    } else if node.family == Family::Base && matches!(node.base.as_str(), "if" | "filter" | "switch") {
        let (conditions, readable) = branch_conditions(node, ports);
        if !readable {
            notes.push(format!("Bridge couldn't read the condition of \"{}\"; check the steps under it say when they apply.", label(&node.name)));
        }
        return conditions.into_iter().map(|inner| and_also(condition.as_deref(), Some(inner))).collect();
    } else if let Some(action) = (node.family == Family::Base).then(|| action_of(node, condition.clone())).flatten() {
        actions.push(action);
    } else {
        notes.push(format!("\"{}\" ({}) has no Bridge equivalent, so it was left out.", label(&node.name), node.label()));
    }
    vec![condition; ports]
}

/// A node on a loop of `outputs`, if any.
fn find_cycle(outputs: &[Vec<Vec<usize>>]) -> Option<usize> {
    // 0 unseen, 1 on the current path, 2 done.
    let mut state = vec![0u8; outputs.len()];
    for start in 0..outputs.len() {
        if state[start] != 0 {
            continue;
        }
        let mut stack: Vec<(usize, usize)> = vec![(start, 0)];
        state[start] = 1;
        while let Some(&(node, next)) = stack.last() {
            if let Some(&child) = outputs[node].iter().flatten().nth(next) {
                if let Some(top) = stack.last_mut() {
                    top.1 += 1;
                }
                match state[child] {
                    0 => {
                        state[child] = 1;
                        stack.push((child, 0));
                    }
                    1 => return Some(child),
                    _ => {}
                }
            } else {
                state[node] = 2;
                stack.pop();
            }
        }
    }
    None
}

// --- actions ---------------------------------------------------------------------------

/// An n8n resource locator (`{ "__rl": true, "value": .., "mode": .., "cachedResultName": .. }`)
/// or a plain string, as a name a person reads.
fn located_name(value: Option<&Value>) -> Option<String> {
    let value = value?;
    if value.is_string() {
        return plain_text(Some(value));
    }
    plain_text(value.get("cachedResultName")).or_else(|| {
        let mode = value.get("mode").and_then(Value::as_str).unwrap_or_default();
        (mode == "name" || mode == "list" && value.get("cachedResultName").is_none()).then(|| plain_text(value.get("value"))).flatten()
    })
}

fn slack_channel(node: &Node) -> Option<String> {
    let name = located_name(node.param("channelId")).or_else(|| plain_text(node.param("channel")))?;
    // A raw Slack id (C0123ABCD) means nothing to a person.
    let looks_like_id = name.len() >= 9 && name.starts_with(['C', 'G', 'D']) && name.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit());
    (!looks_like_id).then(|| if name.starts_with('#') { name } else { format!("#{name}") })
}

fn github_repo(node: &Node) -> Option<String> {
    let owner = located_name(node.param("owner"))?;
    let repository = located_name(node.param("repository"))?;
    let owner = owner.rsplit('/').next().unwrap_or_default().to_owned();
    let repository = repository.rsplit('/').next().unwrap_or_default().to_owned();
    let repo = format!("{owner}/{repository}");
    crate::workflow_events::valid_repo(&repo).then_some(repo)
}

fn action_of(node: &Node, condition: Option<String>) -> Option<ActionPlan> {
    let app = catalog::n8n_app(&node.base)?;
    let (default_resource, default_operation) = app.n8n_default;
    let resource = identifier(node.param("resource"));
    let operation = identifier(node.param("operation"));
    let (resource, operation, access) = match (resource, operation) {
        (resource, Some(operation)) => {
            let access = catalog::classify(&operation);
            (resource.unwrap_or_else(|| default_resource.to_owned()), operation, access)
        }
        (None, None) => (default_resource.to_owned(), default_operation.to_owned(), catalog::classify(default_operation)),
        (Some(resource), None) if resource == default_resource => (resource, default_operation.to_owned(), catalog::classify(default_operation)),
        // Another resource's default operation is not in this table.
        (Some(resource), None) => (resource, "use".to_owned(), Access::Unknown),
    };
    let detail = match app.family {
        "slack" => slack_channel(node),
        "github" => github_repo(node),
        "notion" => located_name(node.param("databaseId")),
        _ => None,
    };
    Some(ActionPlan {
        app,
        phrase: phrase(&operation, Some(&resource)),
        access,
        detail: detail.map(|detail| format!(" {detail}")),
        condition,
        node: node.name.clone(),
    })
}

// --- branches --------------------------------------------------------------------------

/// `$json.priority` or `$json["priority"]` inside `={{ }}`: the field name.
fn field_reference(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?.trim();
    let inner = text.strip_prefix('=').unwrap_or(text).trim().strip_prefix("{{")?.strip_suffix("}}")?.trim();
    let field = inner.strip_prefix("$json.").map(str::to_owned).or_else(|| {
        let quoted = inner.strip_prefix("$json[")?.strip_suffix(']')?;
        Some(quoted.trim_matches(|c| c == '"' || c == '\'').to_owned())
    })?;
    let valid = !field.is_empty() && field.chars().count() <= 40 && field.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ' ' | '-'));
    valid.then_some(field)
}

/// A literal a condition compares against, as written in an instruction.
fn literal(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => {
            let text = text.trim();
            let plain = !text.starts_with('=') && !text.contains("{{") && !text.chars().any(char::is_control) && text.chars().count() <= 40;
            plain.then(|| format!("\"{text}\""))
        }
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

/// An operator as words, and whether it takes no right-hand value.
fn operator_words(operation: &str) -> Option<(&'static str, bool)> {
    Some(match operation {
        "equals" | "equal" | "is" => ("is", false),
        "notEquals" | "notEqual" | "isNot" => ("is not", false),
        "contains" => ("contains", false),
        "notContains" => ("does not contain", false),
        "startsWith" => ("starts with", false),
        "notStartsWith" => ("does not start with", false),
        "endsWith" => ("ends with", false),
        "notEndsWith" => ("does not end with", false),
        "gt" | "larger" | "after" => ("is more than", false),
        "lt" | "smaller" | "before" => ("is less than", false),
        "gte" | "largerEqual" | "afterOrEquals" => ("is at least", false),
        "lte" | "smallerEqual" | "beforeOrEquals" => ("is at most", false),
        "exists" => ("exists", true),
        "notExists" => ("does not exist", true),
        "empty" | "isEmpty" => ("is empty", true),
        "notEmpty" | "isNotEmpty" => ("is not empty", true),
        "true" => ("is true", true),
        "false" => ("is false", true),
        _ => return None,
    })
}

fn condition_text(field: String, operation: &str, right: Option<&Value>) -> Option<String> {
    let (words, unary) = operator_words(operation)?;
    if unary {
        return Some(format!("{field} {words}"));
    }
    Some(format!("{field} {words} {}", literal(right)?))
}

fn join(parts: Vec<String>, any: bool) -> Option<String> {
    (!parts.is_empty()).then(|| parts.join(if any { " or " } else { " and " }))
}

/// The filter format of IF 2+, Filter 2+ and Switch 3+:
/// `{ conditions: [{ leftValue, rightValue, operator: { operation } }], combinator }`.
fn conditions_v2(value: Option<&Value>) -> Option<String> {
    let value = value?;
    let parts = value
        .get("conditions")?
        .as_array()?
        .iter()
        .map(|condition| {
            let field = field_reference(condition.get("leftValue"))?;
            let operation = condition.pointer("/operator/operation")?.as_str()?;
            condition_text(field, operation, condition.get("rightValue"))
        })
        .collect::<Option<Vec<_>>>()?;
    join(parts, value.get("combinator").and_then(Value::as_str) == Some("or"))
}

/// The IF 1 format: `conditions: { string: [{ value1, operation, value2 }], number: [..] }`.
fn conditions_v1(node: &Node) -> Option<String> {
    let groups = node.param("conditions")?.as_object()?;
    let mut parts = Vec::new();
    for kind in ["boolean", "dateTime", "number", "string"] {
        for condition in groups.get(kind).and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default() {
            let field = field_reference(condition.get("value1"))?;
            let operation = condition.get("operation").and_then(Value::as_str).unwrap_or("equal");
            parts.push(condition_text(field, operation, condition.get("value2"))?);
        }
    }
    join(parts, node.param("combineOperation").and_then(Value::as_str) == Some("any"))
}

/// One condition per output port, and whether all were readable.
fn branch_conditions(node: &Node, ports: usize) -> (Vec<String>, bool) {
    let name = label(&node.name);
    match node.base.as_str() {
        "if" | "filter" => {
            let read = if node.version >= 2.0 { conditions_v2(node.param("conditions")) } else { conditions_v1(node) };
            match read {
                Some(condition) => (vec![condition.clone(), format!("not ({condition})")], true),
                None => (vec![format!("the \"{name}\" condition holds"), format!("the \"{name}\" condition does not hold")], false),
            }
        }
        _ => {
            let rules = node.pointer_rules();
            let mut readable = node.param("mode").and_then(Value::as_str).unwrap_or("rules") == "rules" && !rules.is_empty();
            let conditions = (0..ports.max(rules.len()))
                .map(|port| match rules.get(port) {
                    Some(rule) => conditions_v2(rule.get("conditions")).unwrap_or_else(|| {
                        readable = false;
                        format!("case {} of \"{name}\" applies", port + 1)
                    }),
                    None if !rules.is_empty() => format!("none of the cases of \"{name}\" apply"),
                    None => format!("case {} of \"{name}\" applies", port + 1),
                })
                .collect();
            (conditions, readable)
        }
    }
}

impl Node<'_> {
    /// Switch 3's `rules.values`.
    fn pointer_rules(&self) -> Vec<&Value> {
        self.parameters.pointer("/rules/values").and_then(Value::as_array).map(|rules| rules.iter().collect()).unwrap_or_default()
    }
}

// --- triggers --------------------------------------------------------------------------

/// A whole number (n8n writes some as strings, `"1"`) in `range`, or
/// `default` when absent; `None` for anything else.
fn number(value: Option<&Value>, default: i64, range: std::ops::RangeInclusive<i64>) -> Option<i64> {
    let number = match value {
        None | Some(Value::Null) => default,
        Some(Value::String(text)) => text.trim().parse().ok()?,
        Some(value) => value.as_i64()?,
    };
    range.contains(&number).then_some(number)
}

/// A schedule rule of the Schedule Trigger as cron.
fn schedule_rule(rule: &Value) -> Result<String, String> {
    let field = rule.get("field").and_then(Value::as_str).unwrap_or("days");
    let hour = || number(rule.get("triggerAtHour"), 0, 0..=23).ok_or("its hour isn't a plain number");
    let minute = || number(rule.get("triggerAtMinute"), 0, 0..=59).ok_or("its minute isn't a plain number");
    match field {
        "cronExpression" => {
            let expression = plain_text(rule.get("expression")).ok_or("its cron expression isn't plain text")?;
            let fields: Vec<&str> = expression.split_whitespace().collect();
            match fields.as_slice() {
                [_, _, _, _, _] => Ok(fields.join(" ")),
                // n8n accepts a leading seconds field; a fixed second is the same minute.
                [seconds, rest @ ..] if rest.len() == 5 && seconds.chars().all(|c| c.is_ascii_digit()) => Ok(rest.join(" ")),
                _ => Err("its cron expression isn't five fields".into()),
            }
        }
        "minutes" => Ok(format!("*/{} * * * *", number(rule.get("minutesInterval"), 5, 1..=59).ok_or("its interval isn't a plain number")?)),
        "hours" => {
            let every = number(rule.get("hoursInterval"), 1, 1..=23).ok_or("its interval isn't a plain number")?;
            let minute = minute()?;
            Ok(if every == 1 { format!("{minute} * * * *") } else { format!("{minute} */{every} * * *") })
        }
        "days" => {
            if number(rule.get("daysInterval"), 1, 1..=1).is_none() {
                return Err("it runs every few days, which a cron schedule can't say".into());
            }
            Ok(format!("{} {} * * *", minute()?, hour()?))
        }
        "weeks" => {
            if number(rule.get("weeksInterval"), 1, 1..=1).is_none() {
                return Err("it runs every few weeks, which a cron schedule can't say".into());
            }
            let days: Vec<i64> = match rule.get("triggerAtDay") {
                None | Some(Value::Null) => vec![0],
                Some(Value::Array(days)) => days.iter().map(|day| number(Some(day), 0, 0..=6)).collect::<Option<Vec<_>>>().ok_or("its days aren't plain numbers")?,
                Some(_) => return Err("its days aren't plain numbers".into()),
            };
            let mut days = if days.is_empty() { vec![0] } else { days };
            days.sort_unstable();
            days.dedup();
            let days = days.iter().map(i64::to_string).collect::<Vec<_>>().join(",");
            Ok(format!("{} {} * * {days}", minute()?, hour()?))
        }
        "months" => {
            if number(rule.get("monthsInterval"), 1, 1..=1).is_none() {
                return Err("it runs every few months, which a cron schedule can't say".into());
            }
            let day = number(rule.get("triggerAtDayOfMonth"), 1, 1..=31).ok_or("its day isn't a plain number")?;
            Ok(format!("{} {} {day} * *", minute()?, hour()?))
        }
        "seconds" => Err("it runs every few seconds".into()),
        _ => Err("Bridge doesn't know that kind of rule".into()),
    }
}

/// The legacy Cron node's first trigger time as cron.
fn cron_time(item: &Value) -> Result<String, String> {
    let mode = item.get("mode").and_then(Value::as_str).unwrap_or("everyDay");
    let hour = || number(item.get("hour"), 14, 0..=23).ok_or("its hour isn't a plain number");
    let minute = || number(item.get("minute"), 0, 0..=59).ok_or("its minute isn't a plain number");
    match mode {
        "everyHour" => Ok(format!("{} * * * *", minute()?)),
        "everyDay" => Ok(format!("{} {} * * *", minute()?, hour()?)),
        "everyWeek" => Ok(format!("{} {} * * {}", minute()?, hour()?, number(item.get("weekday"), 1, 0..=6).ok_or("its weekday isn't a plain number")?)),
        "everyMonth" => Ok(format!("{} {} {} * *", minute()?, hour()?, number(item.get("dayOfMonth"), 1, 1..=31).ok_or("its day isn't a plain number")?)),
        "custom" => {
            let expression = plain_text(item.get("cronExpression")).ok_or("its cron expression isn't plain text")?;
            let fields: Vec<&str> = expression.split_whitespace().collect();
            match fields.as_slice() {
                [_, _, _, _, _] => Ok(fields.join(" ")),
                [seconds, rest @ ..] if rest.len() == 5 && seconds.chars().all(|c| c.is_ascii_digit()) => Ok(rest.join(" ")),
                _ => Err("its cron expression isn't five fields".into()),
            }
        }
        _ => Err("Bridge doesn't know that kind of time".into()),
    }
}

/// The trigger, notes about it, and whether it maps exactly.
fn trigger_of(node: &Node, timezone: Option<String>) -> (TriggerPlan, Vec<String>, bool) {
    let name = label(&node.name);
    let unmapped = |why: &str| (TriggerPlan::Manual, vec![format!("Bridge can't start from the n8n trigger \"{name}\" ({}){why}, so this runs on Run now until you set a trigger.", node.label())], false);
    if node.family != Family::Base {
        return unmapped("");
    }
    if node.disabled {
        return unmapped(" because it is turned off");
    }
    let schedule = |cron: Result<String, String>, more: Vec<String>| match cron {
        Ok(cron) => (TriggerPlan::Schedule { cron, timezone: timezone.clone() }, more, true),
        Err(why) => (TriggerPlan::Manual, vec![format!("The schedule of \"{name}\" doesn't translate ({why}), so this runs on Run now until you set one.")], false),
    };
    match node.base.as_str() {
        "manualTrigger" | "start" => (TriggerPlan::Manual, Vec::new(), true),
        "scheduleTrigger" => {
            let rules = node.parameters.pointer("/rule/interval").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
            let default = Value::Object(serde_json::Map::new());
            let first = rules.first().unwrap_or(&default);
            let more = if rules.len() > 1 {
                vec![format!("\"{name}\" has {} schedule rules; Bridge kept the first.", rules.len())]
            } else {
                Vec::new()
            };
            schedule(schedule_rule(first), more)
        }
        "cron" => {
            let items = node.parameters.pointer("/triggerTimes/item").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
            let Some(first) = items.first() else {
                return (TriggerPlan::Manual, vec![format!("\"{name}\" has no trigger times, so this runs on Run now until you set a schedule.")], false);
            };
            let more = if items.len() > 1 { vec![format!("\"{name}\" has {} trigger times; Bridge kept the first.", items.len())] } else { Vec::new() };
            schedule(cron_time(first), more)
        }
        "slackTrigger" => {
            let events: Vec<&str> = node.param("trigger").and_then(Value::as_array).map(|events| events.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
            if events != ["app_mention"] {
                return unmapped(" with those Slack events");
            }
            let watches_all = node.param("watchWorkspace").and_then(Value::as_bool).unwrap_or(false);
            let channel = if watches_all { None } else { slack_channel(node).map(|channel| channel.trim_start_matches('#').to_owned()) };
            (
                TriggerPlan::Event { event: wire::WorkflowEventKind::SlackMention, repo: None, channel, from: None },
                vec![format!("\"{name}\" fired when your Slack app was mentioned; in Bridge it starts when you are mentioned.")],
                true,
            )
        }
        "githubTrigger" => {
            let events: Vec<&str> = node.param("events").and_then(Value::as_array).map(|events| events.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
            let (event, what) = match events.as_slice() {
                ["pull_request"] => (wire::WorkflowEventKind::GithubPullRequestOpened, "pull request"),
                ["issues"] => (wire::WorkflowEventKind::GithubIssueOpened, "issue"),
                _ => return unmapped(" with those GitHub events"),
            };
            let repo = github_repo(node);
            let mut notes = vec![format!("\"{name}\" fired on every {what} change; in Bridge it starts when one is opened.")];
            if repo.is_none() {
                notes.push(format!("Fill in the repository to watch, as owner/name: \"{name}\" didn't name one Bridge can read."));
            }
            (TriggerPlan::Event { event, repo, channel: None, from: None }, notes, true)
        }
        "gmailTrigger" => {
            let from = plain_text(node.parameters.pointer("/filters/sender"));
            (TriggerPlan::Event { event: wire::WorkflowEventKind::GmailMessageReceived, repo: None, channel: None, from }, Vec::new(), true)
        }
        "notionTrigger" => {
            if node.param("event").and_then(Value::as_str).unwrap_or("pageAddedToDatabase") != "pageAddedToDatabase" {
                return unmapped(" for that Notion event");
            }
            let channel = located_name(node.param("databaseId"));
            let notes = if channel.is_none() {
                vec![format!("Choose the Notion database to watch: \"{name}\" didn't name one Bridge can read.")]
            } else {
                Vec::new()
            };
            (TriggerPlan::Event { event: wire::WorkflowEventKind::NotionPageCreated, repo: None, channel, from: None }, notes, true)
        }
        "webhook" | "formTrigger" => unmapped("; webhooks arrive in a later version of Bridge"),
        _ => unmapped(""),
    }
}
