//! Importing an n8n or Zapier export as workflow drafts.
//!
//! Like a draft from a chat, there is no model: each parser is a pure function
//! from the parsed file to plans (one trigger, then the actions reached from
//! it in order), and one builder turns a plan into a `WorkflowDraft` with the
//! same rules every draft follows. An app becomes a grant only when Claude
//! holds a server for it; a grant writes only when the source changed
//! something there; whatever could not be translated is named in a note.
//!
//! Secrets: the export is parsed to a `serde_json::Value` and walked by hand,
//! reading only allowlisted fields. Credentials, pinned data, static data and
//! HTTP headers or bodies are never touched, and typed serde never sees the
//! file (its errors quote values). Every string that leaves passes
//! [`secrets::scrub`]. Nothing here logs, and nothing is saved.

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

/// The largest export Bridge reads.
pub const MAX_IMPORT_BYTES: usize = 2 * 1024 * 1024;
/// The most workflows one file may hold.
pub const MAX_WORKFLOWS: usize = 50;
/// The most nodes one workflow may hold.
pub const MAX_NODES: usize = 1_000;
const MAX_NOTE_CHARS: usize = 300;
const MAX_LABEL_CHARS: usize = 60;
const MAX_DETAIL_CHARS: usize = 80;
const MAX_SOURCE_NAME_CHARS: usize = 120;

pub(crate) const NOT_AN_EXPORT: &str = "This isn't an n8n or Zapier export. Export the workflow as JSON from n8n, or your Zaps from Zapier's settings, and try again.";

/// What starts the workflow, as the source said it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TriggerPlan {
    Manual,
    /// A 5-field cron, and the source's own timezone when it gave one.
    Schedule { cron: String, timezone: Option<String> },
    Event { event: wire::WorkflowEventKind, repo: Option<String>, channel: Option<String>, from: Option<String> },
}

/// One app step the source performed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ActionPlan {
    pub app: &'static App,
    /// "Post message", from the operation and resource.
    pub phrase: String,
    pub access: Access,
    /// " #eng", " acme/api": an allowlisted field, already formatted.
    pub detail: Option<String>,
    /// "priority is \"high\"": the branch conditions above this step.
    pub condition: Option<String>,
    /// The node's own name in the source.
    pub node: String,
}

/// One workflow of the file, translated.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ImportPlan {
    pub source_name: String,
    pub trigger: TriggerPlan,
    pub actions: Vec<ActionPlan>,
    /// What the parser could not translate, already phrased for a person.
    pub notes: Vec<String>,
}

/// A short, single-line string from an allowlisted field, or `None` for an
/// expression, a blank, or anything long.
pub(crate) fn plain_text(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?.trim();
    if text.is_empty() || text.starts_with('=') || text.contains("{{") || text.chars().any(char::is_control) || text.chars().count() > MAX_DETAIL_CHARS {
        return None;
    }
    Some(text.to_owned())
}

/// A source identifier (`message`, `getAll`): letters, digits and `_`.
pub(crate) fn identifier(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?;
    let valid = !text.is_empty() && text.len() <= 40 && text.starts_with(|c: char| c.is_ascii_alphabetic()) && text.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    valid.then(|| text.to_owned())
}

/// A node or workflow name as a note quotes it.
pub(crate) fn label(name: &str) -> String {
    secrets::cap(&name.replace(|c: char| c.is_control(), " "), MAX_LABEL_CHARS)
}

/// "Post message" from an operation and a resource.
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

/// `a and b`, when there is an `a`.
pub(crate) fn and_also(outer: Option<&str>, inner: Option<String>) -> Option<String> {
    match (outer, inner) {
        (Some(outer), Some(inner)) => Some(format!("{outer} and {inner}")),
        (Some(outer), None) => Some(outer.to_owned()),
        (None, inner) => inner,
    }
}

/// Parse the file and translate every workflow in it. Pure: no database, no
/// network, no logging.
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

/// Draft workflows from an export. Nothing is saved: the result prefills the
/// editor.
pub fn draft_from_import(content: &str, project_id: Option<String>, context: &DraftContext) -> Result<wire::WorkflowImportResult, BridgeError> {
    let (format, plans) = plan_import(content).map_err(|reason| BridgeError::Invalid(secrets::cap(&secrets::scrub(&reason).0, 600)))?;
    let source = match format {
        wire::WorkflowImportFormat::N8n => "n8n",
        wire::WorkflowImportFormat::Zapier => "Zapier",
    };
    let drafts = plans.into_iter().map(|plan| build(plan, source, project_id.clone(), context)).collect();
    Ok(wire::WorkflowImportResult { format, drafts })
}

/// Consecutive ranges that split `count` items into at most `max` groups, as
/// evenly as possible, earlier groups taking the extra.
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

fn instruction(action: &ActionPlan, source: &str) -> String {
    let condition = action.condition.as_deref().map(|condition| format!("Only if {condition}: ")).unwrap_or_default();
    let detail = action.detail.as_deref().unwrap_or_default();
    format!("{condition}{} in {}{detail}. (In {source} this was \"{}\".)", action.phrase, action.app.label, label(&action.node))
}

fn build(plan: ImportPlan, source: &str, project_id: Option<String>, context: &DraftContext) -> wire::ImportedWorkflowDraft {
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
    let mut source_name = secrets::cap(&plan.source_name, MAX_SOURCE_NAME_CHARS);
    let mut hidden = scrub_draft(&mut draft);
    let (scrubbed, source_hidden) = secrets::scrub(&source_name);
    source_name = scrubbed;
    hidden |= source_hidden;
    if hidden {
        draft.notes.push("Bridge hid something in this workflow that looked like a password or key. Check the steps, and never paste a secret into instructions.".into());
    }
    draft.notes = draft.notes.iter().map(|note| secrets::cap(note, MAX_NOTE_CHARS)).collect();
    wire::ImportedWorkflowDraft { source_name, draft }
}

/// The wire trigger for a planned one. A schedule Bridge can't run, or an
/// unknown timezone, falls back with a note.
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

/// One grant per connected server the actions use (read when an action reads,
/// write Ask only when the source step changes something), and each action's server.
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

/// The actions as at most [`MAX_STEPS`] steps, each with the servers it uses.
/// Never empty: with no action, one step asks the person to write it.
fn steps_of(actions: &[ActionPlan], servers_of: &[Option<String>], source: &str, source_label: &str, notes: &mut Vec<String>) -> Vec<(String, Vec<String>)> {
    let lines: Vec<String> = actions.iter().map(|action| instruction(action, source)).collect();
    if lines.len() > MAX_STEPS {
        notes.push(format!(
            "The {source} workflow has {} actions and a Bridge workflow has at most {MAX_STEPS} steps, so some steps do several, in order.",
            lines.len()
        ));
    }
    let mut steps: Vec<(String, Vec<String>)> = pack(lines.len(), MAX_STEPS)
        .into_iter()
        .map(|range| {
            let text = if range.len() == 1 {
                lines[range.start].clone()
            } else {
                lines[range.clone()].iter().enumerate().map(|(index, line)| format!("{}. {line}", index + 1)).collect::<Vec<_>>().join("\n")
            };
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

/// Scrub every string in a draft in place; whether anything was hidden.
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
