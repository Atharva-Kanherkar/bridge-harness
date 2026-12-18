use std::collections::BTreeSet;

use bridge_protocol::messages as wire;
use serde_json::Value;

use crate::workflow_draft::{definition, resolve_server, trimmed_name, DraftContext};
use crate::workflow_schedule::Schedule;
use crate::workflows::MAX_STEPS;
use crate::BridgeError;

mod catalog;
mod n8n;
mod secrets;
#[cfg(test)]
mod tests;
mod zapier;

use catalog::{Access, App};

pub const MAX_IMPORT_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_WORKFLOWS: usize = 50;
pub const MAX_NODES: usize = 1_000;
const MAX_NOTE_CHARS: usize = 300;
const MAX_LABEL_CHARS: usize = 60;
const MAX_DETAIL_CHARS: usize = 80;
const MAX_SOURCE_NAME_CHARS: usize = 120;
pub(crate) const MAX_CONDITION_CHARS: usize = 400;
const SHORT_CONDITION_CHARS: usize = 60;

pub(crate) const NOT_AN_EXPORT: &str = "This isn't an n8n or Zapier export. Export the workflow as JSON from n8n, or your Zaps from Zapier's settings, and try again.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TriggerPlan {
    Manual,
    Schedule { cron: String, timezone: Option<String> },
    Event { event: wire::WorkflowEventKind, repo: Option<String>, channel: Option<String>, from: Option<String> },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ActionPlan {
    pub app: &'static App,
    pub phrase: String,
    pub access: Access,
    pub detail: Option<String>,
    pub condition: Option<String>,
    pub node: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ImportPlan {
    pub source_name: String,
    pub trigger: TriggerPlan,
    pub actions: Vec<ActionPlan>,
    pub notes: Vec<String>,
}

pub(crate) fn plain_text(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?.trim();
    if text.is_empty() || text.starts_with('=') || text.contains("{{") || text.chars().any(char::is_control) || text.chars().count() > MAX_DETAIL_CHARS {
        return None;
    }
    Some(text.to_owned())
}

pub(crate) fn identifier(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?;
    let valid = !text.is_empty() && text.len() <= 40 && text.starts_with(|c: char| c.is_ascii_alphabetic()) && text.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    valid.then(|| text.to_owned())
}

pub(crate) fn label(name: &str) -> String {
    secrets::cap(&secrets::scrub(&name.replace(|c: char| c.is_control(), " ")).0, MAX_LABEL_CHARS)
}

pub(crate) fn set(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::String(text) => !text.trim().is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(map) => !map.is_empty(),
        _ => true,
    }
}

pub(crate) fn credential_setting(key: &str) -> bool {
    let lowered = key.to_lowercase();
    ["token", "auth", "password", "secret", "credential", "api_key", "apikey"].iter().any(|word| lowered.contains(word)) || lowered == "key"
}

pub(crate) fn wider(trigger: &str) -> String {
    format!("\"{trigger}\" only started on some events, and Bridge couldn't carry that filter, so this draft's trigger is wider. Narrow it before you save.")
}

const SENSITIVE_WORDS: &[&str] = &["header", "cookie", "query", "auth", "token", "password", "secret", "key", "signature", "credential"];

pub(crate) fn sensitive(operand: &str) -> bool {
    let lowered = operand.to_lowercase();
    SENSITIVE_WORDS.iter().any(|word| lowered.contains(word))
}

fn grouped_for_and(text: &str) -> String {
    if text.contains(" or ") {
        format!("({text})")
    } else {
        text.to_owned()
    }
}

pub(crate) fn any_of(paths: &[Option<String>]) -> Option<String> {
    let mut distinct: Vec<&str> = Vec::new();
    for path in paths {
        let text = path.as_deref()?;
        if !distinct.contains(&text) {
            distinct.push(text);
        }
    }
    match distinct.as_slice() {
        [] => None,
        [only] => Some((*only).to_owned()),
        many => Some(many.iter().map(|text| if text.contains(" and ") || text.contains(" or ") { format!("({text})") } else { (*text).to_owned() }).collect::<Vec<_>>().join(" or ")),
    }
}

pub(crate) fn phrase(operation: &str, resource: Option<&str>) -> String {
    let mut words = catalog::words(operation);
    if let Some(resource) = resource {
        for word in catalog::words(resource) {
            if !words.contains(&word) {
                words.push(word);
            }
        }
    }
    let mut text = words.join(" ");
    if let Some(first) = text.get(0..1) {
        text = format!("{}{}", first.to_uppercase(), &text[1..]);
    }
    if text.is_empty() {
        "Use".to_owned()
    } else {
        text
    }
}

pub(crate) fn and_also(outer: Option<&str>, inner: Option<String>) -> Option<String> {
    match (outer, inner) {
        (Some(outer), Some(inner)) => Some(format!("{} and {}", grouped_for_and(outer), grouped_for_and(&inner))),
        (Some(outer), None) => Some(outer.to_owned()),
        (None, inner) => inner,
    }
}

pub(crate) fn plan_import(content: &str) -> Result<(wire::WorkflowImportFormat, Vec<ImportPlan>), String> {
    if content.len() > MAX_IMPORT_BYTES {
        return Err("This file is larger than 2 MiB. Export fewer workflows at a time and import each file.".into());
    }
    let content = content.trim_start_matches('\u{feff}');
    if content.trim().is_empty() {
        return Err("This file is empty.".into());
    }
    let value: Value = serde_json::from_str(content).map_err(|error| format!("This isn't valid JSON (line {}, column {}).", error.line(), error.column()))?;
    if zapier::is_export(&value) {
        return Ok((wire::WorkflowImportFormat::Zapier, zapier::parse(&value)?));
    }
    if n8n::is_export(&value) {
        return Ok((wire::WorkflowImportFormat::N8n, n8n::parse(&value)?));
    }
    Err(NOT_AN_EXPORT.into())
}

pub fn draft_from_import(content: &str, project_id: Option<String>, context: &DraftContext) -> Result<wire::WorkflowImportResult, BridgeError> {
    let (format, plans) = plan_import(content).map_err(|reason| BridgeError::Invalid(secrets::cap(&secrets::scrub(&reason).0, 600)))?;
    let source = match format {
        wire::WorkflowImportFormat::N8n => "n8n",
        wire::WorkflowImportFormat::Zapier => "Zapier",
    };
    let drafts = plans.into_iter().map(|plan| build(plan, source, project_id.clone(), context)).collect();
    Ok(wire::WorkflowImportResult { format, drafts })
}

pub(crate) fn pack(count: usize, max: usize) -> Vec<std::ops::Range<usize>> {
    let groups = count.min(max.max(1));
    if groups == 0 {
        return Vec::new();
    }
    let (base, extra) = (count / groups, count % groups);
    let mut start = 0;
    (0..groups)
        .map(|index| {
            let size = base + usize::from(index < extra);
            let range = start..start + size;
            start += size;
            range
        })
        .collect()
}

fn instruction(action: &ActionPlan, source: &str, condition_chars: Option<usize>) -> String {
    let condition = action
        .condition
        .as_deref()
        .map(|condition| format!("Only if {}: ", condition_chars.map_or_else(|| condition.to_owned(), |max| secrets::cap(condition, max))))
        .unwrap_or_default();
    let detail = action.detail.as_deref().unwrap_or_default();
    format!("{condition}{} in {}{detail}. (In {source} this was \"{}\".)", action.phrase, action.app.label, label(&action.node))
}

fn scrub_plan(plan: &mut ImportPlan) -> bool {
    let mut hidden = false;
    if let TriggerPlan::Event { repo, .. } = &mut plan.trigger {
        if repo.as_deref().is_some_and(|text| secrets::scrub(text).1) {
            *repo = None;
            hidden = true;
            plan.notes.push("Fill in the repository to watch, as owner/name: the one in the export looked like a key.".into());
        }
    }
    let mut clean = |text: &mut String| {
        let (scrubbed, found) = secrets::scrub(text);
        if found {
            *text = scrubbed;
            hidden = true;
        }
    };
    clean(&mut plan.source_name);
    for action in &mut plan.actions {
        clean(&mut action.node);
        for field in [&mut action.detail, &mut action.condition].into_iter().flatten() {
            clean(field);
        }
    }
    for note in &mut plan.notes {
        clean(note);
    }
    match &mut plan.trigger {
        TriggerPlan::Event { channel, from, .. } => {
            for field in [channel, from].into_iter().flatten() {
                clean(field);
            }
        }
        TriggerPlan::Schedule { timezone: Some(zone), .. } => clean(zone),
        _ => {}
    }
    hidden
}

pub fn within_save_limits(definition: &wire::WorkflowDefinition) -> Result<(), String> {
    use crate::workflows::{MAX_EXPECTED_RESULT_CHARS, MAX_INSTRUCTIONS_CHARS, MAX_NAME_CHARS};
    let name = definition.name.trim();
    if name.is_empty() || name.chars().count() > MAX_NAME_CHARS {
        return Err(format!("the name has {} characters", name.chars().count()));
    }
    if definition.steps.is_empty() || definition.steps.len() > MAX_STEPS {
        return Err(format!("{} steps", definition.steps.len()));
    }
    for (index, step) in definition.steps.iter().enumerate() {
        let length = step.instructions.trim().chars().count();
        if length == 0 || length > MAX_INSTRUCTIONS_CHARS {
            return Err(format!("step {} has {length} characters of instructions", index + 1));
        }
    }
    if definition.expected_result.chars().count() > MAX_EXPECTED_RESULT_CHARS {
        return Err("the expected result is too long".into());
    }
    if let wire::WorkflowTrigger::Event { repo, channel, from, .. } = &definition.trigger {
        for filter in [channel, from].into_iter().flatten() {
            if filter.trim().is_empty() || filter.chars().count() > crate::workflow_events::MAX_FILTER_CHARS {
                return Err("an event filter is empty or too long".into());
            }
        }
        if repo.as_deref().is_some_and(|repo| !crate::workflow_events::valid_repo(repo)) {
            return Err("the repository is not owner/name".into());
        }
    }
    Ok(())
}

fn build(mut plan: ImportPlan, source: &str, project_id: Option<String>, context: &DraftContext) -> wire::ImportedWorkflowDraft {
    let mut hidden = scrub_plan(&mut plan);
    let source_label = label(&plan.source_name);
    let mut notes = vec![format!("Imported from {source} \"{source_label}\". Read each step before you save; nothing runs until you approve it.")];
    let trigger = wire_trigger(plan.trigger, source, context, &mut notes);
    notes.extend(plan.notes);
    let (grants, servers_of) = grants_of(&plan.actions, context, &mut notes);
    let steps = steps_of(&plan.actions, &servers_of, source, &source_label, &mut notes);

    let name = Some(trimmed_name(&plan.source_name)).filter(|name| !name.is_empty()).unwrap_or_else(|| "Imported workflow".to_owned());
    let mut draft_definition = definition(&name, &steps[0].0, None, project_id, trigger, grants, String::new(), context);
    let template = draft_definition.steps[0].clone();
    let single = steps.len() == 1;
    draft_definition.steps = steps
        .into_iter()
        .map(|(instructions, servers)| wire::WorkflowStep { instructions, servers: (!single).then_some(servers), ..template.clone() })
        .collect();

    let mut draft = wire::WorkflowDraft { definition: draft_definition, notes };
    let source_name = secrets::cap(&plan.source_name, MAX_SOURCE_NAME_CHARS);
    hidden |= scrub_draft(&mut draft);
    hidden |= source_name.contains(secrets::HIDDEN)
        || draft.definition.name.contains(secrets::HIDDEN)
        || draft.definition.steps.iter().any(|step| step.instructions.contains(secrets::HIDDEN))
        || draft.notes.iter().any(|note| note.contains(secrets::HIDDEN));
    if hidden {
        draft.notes.push("Bridge hid something in this workflow that looked like a password or key. Check the steps, and never paste a secret into instructions.".into());
    }
    draft.notes = draft.notes.iter().map(|note| secrets::cap(note, MAX_NOTE_CHARS)).collect();
    wire::ImportedWorkflowDraft { source_name, draft }
}

fn wire_trigger(trigger: TriggerPlan, source: &str, context: &DraftContext, notes: &mut Vec<String>) -> wire::WorkflowTrigger {
    match trigger {
        TriggerPlan::Manual => wire::WorkflowTrigger::Manual,
        TriggerPlan::Schedule { cron, timezone } => {
            let timezone = match timezone {
                Some(zone) if zone.parse::<chrono_tz::Tz>().is_ok() => zone,
                Some(zone) => {
                    notes.push(format!("The timezone \"{}\" isn't one Bridge knows, so the schedule uses yours ({}).", label(&zone), context.timezone));
                    context.timezone.clone()
                }
                None => context.timezone.clone(),
            };
            let cron = cron.split_whitespace().collect::<Vec<_>>().join(" ");
            match Schedule::parse(&cron, &timezone) {
                Ok(_) => wire::WorkflowTrigger::Schedule { cron, timezone },
                Err(reason) => {
                    notes.push(format!("The schedule from {source} doesn't work in Bridge ({reason}), so it runs on Run now until you set one."));
                    wire::WorkflowTrigger::Manual
                }
            }
        }
        TriggerPlan::Event { event, repo, channel, from } => wire::WorkflowTrigger::Event { event, repo, channel, from, batch: None },
    }
}

fn grants_of(actions: &[ActionPlan], context: &DraftContext, notes: &mut Vec<String>) -> (Vec<wire::WorkflowGrant>, Vec<Option<String>>) {
    let mut grants: Vec<wire::WorkflowGrant> = Vec::new();
    let mut servers_of: Vec<Option<String>> = Vec::new();
    let mut asked_to_connect: BTreeSet<String> = BTreeSet::new();
    for action in actions {
        let server = match resolve_server(action.app.family, &context.servers) {
            None => {
                if asked_to_connect.insert(action.app.label.to_owned()) {
                    notes.push(format!("Connect {} in Claude first; the steps that use it can't reach it until then.", action.app.label));
                }
                None
            }
            Some(server) if server.connected == Some(false) => {
                if asked_to_connect.insert(server.id.clone()) {
                    notes.push(format!("Connect {} in Claude first; the steps that use it can't reach it until then.", server.id));
                }
                None
            }
            Some(server) => Some(server.id.clone()),
        };
        if action.access == Access::Unknown {
            notes.push(format!("Bridge couldn't tell whether \"{}\" changes anything, so writes are off for it. Turn them on below if it should.", label(&action.node)));
        }
        if let Some(server) = &server {
            let read = action.access != Access::Write;
            let write = action.access == Access::Write;
            match grants.iter_mut().find(|grant| &grant.server == server) {
                Some(grant) => {
                    grant.read |= read;
                    if write {
                        grant.write = wire::WorkflowWriteAccess::Ask;
                    }
                }
                None => grants.push(wire::WorkflowGrant {
                    server: server.clone(),
                    read,
                    write: if write { wire::WorkflowWriteAccess::Ask } else { wire::WorkflowWriteAccess::Never },
                }),
            }
        }
        servers_of.push(server);
    }
    (grants, servers_of)
}

fn steps_of(actions: &[ActionPlan], servers_of: &[Option<String>], source: &str, source_label: &str, notes: &mut Vec<String>) -> Vec<(String, Vec<String>)> {
    use crate::workflows::MAX_INSTRUCTIONS_CHARS;
    if actions.len() > MAX_STEPS {
        notes.push(format!(
            "The {source} workflow has {} actions and a Bridge workflow has at most {MAX_STEPS} steps, so some steps do several, in order.",
            actions.len()
        ));
    }
    let text_of = |range: std::ops::Range<usize>, condition_chars: Option<usize>| {
        let lines = actions[range].iter().map(|action| instruction(action, source, condition_chars));
        if lines.len() == 1 {
            lines.collect::<String>()
        } else {
            lines.enumerate().map(|(index, line)| format!("{}. {line}", index + 1)).collect::<Vec<_>>().join("\n")
        }
    };
    let mut steps: Vec<(String, Vec<String>)> = pack(actions.len(), MAX_STEPS)
        .into_iter()
        .enumerate()
        .map(|(number, range)| {
            let mut text = text_of(range.clone(), None);
            if text.chars().count() > MAX_INSTRUCTIONS_CHARS {
                text = text_of(range.clone(), Some(SHORT_CONDITION_CHARS));
                if text.chars().count() > MAX_INSTRUCTIONS_CHARS {
                    text = secrets::cap(&text, MAX_INSTRUCTIONS_CHARS);
                    notes.push(format!("Step {} was longer than a workflow step may be, so Bridge shortened its conditions and cut it short. Finish it before you save.", number + 1));
                } else {
                    notes.push(format!("Step {} was longer than a workflow step may be, so Bridge shortened its conditions. Check when each part applies.", number + 1));
                }
            }
            let mut servers: Vec<String> = Vec::new();
            for server in servers_of[range].iter().flatten() {
                if !servers.contains(server) {
                    servers.push(server.clone());
                }
            }
            (text, servers)
        })
        .collect();
    if steps.is_empty() {
        notes.push("Write the instructions: Bridge couldn't translate any step of this workflow.".into());
        steps.push((format!("Do what the {source} workflow \"{source_label}\" did. Nothing in it could be translated, so describe the job here."), Vec::new()));
    }
    steps
}

fn scrub_draft(draft: &mut wire::WorkflowDraft) -> bool {
    let mut hidden = false;
    let mut clean = |text: &mut String| {
        let (scrubbed, found) = secrets::scrub(text);
        if found {
            *text = scrubbed;
            hidden = true;
        }
    };
    clean(&mut draft.definition.name);
    for step in &mut draft.definition.steps {
        clean(&mut step.instructions);
    }
    for note in &mut draft.notes {
        clean(note);
    }
    if let wire::WorkflowTrigger::Event { repo, channel, from, .. } = &mut draft.definition.trigger {
        for field in [repo, channel, from].into_iter().flatten() {
            clean(field);
        }
    }
    if hidden {
        draft.definition.name = trimmed_name(&draft.definition.name);
    }
    hidden
}
