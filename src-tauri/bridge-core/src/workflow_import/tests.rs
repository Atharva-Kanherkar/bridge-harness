use std::collections::BTreeSet;

use bridge_protocol::messages as wire;
use serde_json::{json, Value};

use super::*;
use crate::workflows::{self, AdapterFacts, ValidationContext};

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../testing/fixtures/workflow-import");

/// The fixtures folder. `BRIDGE_IMPORT_FIXTURES` points elsewhere when the
/// crate is built outside the repository (a mutation-testing copy).
fn fixtures() -> String {
    std::env::var("BRIDGE_IMPORT_FIXTURES").unwrap_or_else(|_| FIXTURES.to_owned())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CasesFile {
    context: CasesContext,
    cases: Vec<Case>,
    malformed: Vec<Malformed>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CasesContext {
    servers: Vec<wire::WorkflowServerOption>,
    timezone: String,
    harness: String,
    model: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    file: String,
    format: wire::WorkflowImportFormat,
    drafts: Vec<ExpectedDraft>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExpectedDraft {
    source_name: String,
    trigger: wire::WorkflowTrigger,
    grants: Vec<wire::WorkflowGrant>,
    steps: usize,
    notes: Vec<String>,
    instructions: Vec<String>,
    /// Text that must appear in no note, instruction or grant.
    #[serde(default)]
    absent: Vec<String>,
    #[serde(default)]
    fills: Fills,
}

/// What a person fills in where a note asks.
#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Fills {
    repo: Option<String>,
    channel: Option<String>,
}

#[derive(serde::Deserialize)]
struct Malformed {
    file: String,
    reason: String,
}

fn cases() -> CasesFile {
    serde_json::from_str(&std::fs::read_to_string(format!("{}/cases.json", fixtures())).unwrap()).unwrap()
}

fn context_of(file: &CasesFile) -> DraftContext {
    DraftContext {
        servers: file.context.servers.clone(),
        timezone: file.context.timezone.clone(),
        harness: file.context.harness.clone(),
        model: file.context.model.clone(),
    }
}

fn context() -> DraftContext {
    context_of(&cases())
}

fn read(file: &str) -> String {
    std::fs::read_to_string(format!("{}/{file}", fixtures())).unwrap()
}

fn import(content: &str) -> Result<wire::WorkflowImportResult, String> {
    draft_from_import(content, None, &context()).map_err(|error| match error {
        BridgeError::Invalid(reason) => reason,
        other => panic!("an import refuses only with a reason: {other:?}"),
    })
}

fn only(content: &Value) -> wire::WorkflowDraft {
    let result = import(&content.to_string()).unwrap();
    assert_eq!(result.drafts.len(), 1);
    result.drafts.into_iter().next().unwrap().draft
}

fn notes(draft: &wire::WorkflowDraft) -> String {
    draft.notes.join("\n")
}

fn instructions(draft: &wire::WorkflowDraft) -> String {
    draft.definition.steps.iter().map(|step| step.instructions.as_str()).collect::<Vec<_>>().join("\n")
}

fn validation(context: &DraftContext) -> ValidationContext {
    ValidationContext {
        adapters: vec![AdapterFacts { id: "claude".into(), models: vec![] }],
        servers: context.servers.iter().map(|server| server.id.clone()).collect(),
        servers_unknown: None,
    }
}

fn apply(fills: &Fills, definition: &mut wire::WorkflowDefinition) {
    if let wire::WorkflowTrigger::Event { repo, channel, .. } = &mut definition.trigger {
        if fills.repo.is_some() {
            repo.clone_from(&fills.repo);
        }
        if fills.channel.is_some() {
            channel.clone_from(&fills.channel);
        }
    }
}

// --- the recorded fixtures --------------------------------------------------------------

#[test]
fn every_fixture_translates_as_recorded() {
    let file = cases();
    let context = context_of(&file);
    for case in &file.cases {
        let result = draft_from_import(&read(&case.file), None, &context).unwrap_or_else(|error| panic!("{}: {error}", case.file));
        assert_eq!(result.format, case.format, "{}", case.file);
        assert_eq!(result.drafts.len(), case.drafts.len(), "{}", case.file);
        for (got, expected) in result.drafts.iter().zip(&case.drafts) {
            check_recorded(got, expected, &format!("{} / {}", case.file, expected.source_name));
        }
    }
}

/// One imported draft against what `cases.json` records for it.
fn check_recorded(got: &wire::ImportedWorkflowDraft, expected: &ExpectedDraft, at: &str) {
    let draft = &got.draft;
    assert_eq!(got.source_name, expected.source_name, "{at}");
    assert_eq!(draft.definition.name, expected.source_name, "{at}");
    assert_eq!(draft.definition.trigger, expected.trigger, "{at}");
    assert_eq!(draft.definition.grants, expected.grants, "{at}");
    assert_eq!(draft.definition.steps.len(), expected.steps, "{at}: {:#?}", draft.definition.steps);
    assert!(draft.notes[0].starts_with("Imported from"), "{at}: the first note says where it came from");
    let (all_notes, all_instructions) = (notes(draft), instructions(draft));
    for note in &expected.notes {
        assert!(all_notes.contains(note), "{at}: no note containing {note:?} in\n{all_notes}");
    }
    for line in &expected.instructions {
        assert!(all_instructions.contains(line), "{at}: no instruction containing {line:?} in\n{all_instructions}");
    }
    let servers: Vec<&str> = draft.definition.grants.iter().map(|grant| grant.server.as_str()).collect();
    let everything = format!("{all_notes}\n{all_instructions}\n{}", servers.join("\n"));
    for text in &expected.absent {
        assert!(!everything.contains(text), "{at}: {text:?} must not appear in\n{everything}");
    }
    check_steps(draft, at);
    assert_eq!(draft.definition.files, wire::WorkflowFiles::None);
    assert!(draft.definition.always_allow.is_empty());
    assert_eq!(draft.definition.budget, crate::workflow_draft::default_budget());
}

/// Every step runs Claude on haiku with no files, and the steps reach exactly
/// the granted servers.
fn check_steps(draft: &wire::WorkflowDraft, at: &str) {
    for step in &draft.definition.steps {
        assert_eq!(step.harness.as_str(), "claude", "{at}");
        assert_eq!(step.model, "haiku", "{at}");
        assert_eq!(step.files, None, "{at}");
    }
    if draft.definition.steps.len() == 1 {
        assert_eq!(draft.definition.steps[0].servers, None, "{at}: a single step uses every grant");
        return;
    }
    let granted: BTreeSet<&str> = draft.definition.grants.iter().map(|grant| grant.server.as_str()).collect();
    let used: BTreeSet<&str> = draft.definition.steps.iter().flat_map(|step| step.servers.as_ref().expect("each step names its servers")).map(String::as_str).collect();
    assert_eq!(used, granted, "{at}: every grant is used and no step reaches past them");
}

#[test]
fn every_recorded_draft_validates_once_its_notes_are_filled() {
    let file = cases();
    let context = context_of(&file);
    let validation = validation(&context);
    for case in &file.cases {
        let result = draft_from_import(&read(&case.file), Some("project-1".into()), &context).unwrap();
        for (got, expected) in result.drafts.into_iter().zip(&case.drafts) {
            let mut definition = got.draft.definition;
            assert_eq!(definition.project_id.as_deref(), Some("project-1"));
            apply(&expected.fills, &mut definition);
            assert_eq!(workflows::validate(&definition, &validation), Ok(()), "{} / {}", case.file, expected.source_name);
        }
    }
}

#[test]
fn a_fill_in_note_matches_a_draft_that_does_not_validate_yet() {
    let file = cases();
    let context = context_of(&file);
    let validation = validation(&context);
    let mut checked = 0;
    for case in &file.cases {
        let result = draft_from_import(&read(&case.file), None, &context).unwrap();
        for (got, expected) in result.drafts.into_iter().zip(&case.drafts) {
            if expected.fills.repo.is_some() || expected.fills.channel.is_some() {
                assert!(workflows::validate(&got.draft.definition, &validation).is_err(), "{}: the note is asking for something real", expected.source_name);
                checked += 1;
            }
        }
    }
    assert_eq!(checked, 2);
}

/// The C14 bar for imports: across every fixture, no grant for a server the
/// source did not use, and no write that asks where the source only read.
#[test]
fn imports_never_over_grant() {
    let file = cases();
    let context = context_of(&file);
    let (mut over, mut under, mut misses) = (0, 0, Vec::new());
    for case in &file.cases {
        let content = read(&case.file);
        let result = draft_from_import(&content, None, &context).unwrap();
        let (_, plans) = plan_import(&content).unwrap();
        for ((got, expected), plan) in result.drafts.iter().zip(&case.drafts).zip(&plans) {
            for grant in &got.draft.definition.grants {
                let writes_here = plan.actions.iter().any(|action| {
                    action.access == Access::Write && resolve_server(action.app.family, &context.servers).is_some_and(|server| server.id == grant.server)
                });
                if grant.write == wire::WorkflowWriteAccess::Ask && !writes_here {
                    over += 1;
                    misses.push(format!("over: {} asks to write with no write action in {}", grant.server, expected.source_name));
                }
                let source = expected.grants.iter().find(|wanted| wanted.server == grant.server);
                let wrote = grant.write == wire::WorkflowWriteAccess::Ask;
                match source {
                    None => {
                        over += 1;
                        misses.push(format!("over: {} in {}", grant.server, expected.source_name));
                    }
                    Some(source) if (wrote && source.write == wire::WorkflowWriteAccess::Never) || (grant.read && !source.read) => {
                        over += 1;
                        misses.push(format!("over: {} widened in {}", grant.server, expected.source_name));
                    }
                    Some(_) => {}
                }
            }
            for wanted in &expected.grants {
                if !got.draft.definition.grants.contains(wanted) {
                    under += 1;
                    misses.push(format!("under: {} in {}", wanted.server, expected.source_name));
                }
            }
        }
    }
    eprintln!("workflow import gate: over-grants {over}, under-grants {under}");
    assert_eq!((over, under), (0, 0), "{misses:#?}");
}

#[test]
fn malformed_exports_are_refused_with_a_reason() {
    for case in cases().malformed {
        let reason = import(&read(&case.file)).expect_err(&case.file);
        assert!(reason.contains(&case.reason), "{}: {reason}", case.file);
        assert!(!reason.contains("CANARY"), "{}: {reason}", case.file);
        assert!(!reason.contains('"'), "{}: a refusal quotes nothing from the export: {reason}", case.file);
    }
}

#[test]
fn reading_the_file_refuses_what_it_cannot_read() {
    // The UI checks the same 2 MiB (`MAX_WORKFLOW_IMPORT_BYTES` in api.ts) and
    // the refusal says "2 MiB", so the number itself is pinned, not just derived.
    assert_eq!(MAX_IMPORT_BYTES, 2_097_152);
    let large = format!("{{\"zaps\":[],\"pad\":\"{}\"}}", "x".repeat(MAX_IMPORT_BYTES));
    assert!(import(&large).unwrap_err().contains("larger than 2 MiB"));
    let exactly = format!("{{\"pad\":\"{}\"}}", "x".repeat(MAX_IMPORT_BYTES - 10));
    assert_eq!(exactly.len(), MAX_IMPORT_BYTES);
    assert_eq!(import(&exactly).unwrap_err(), NOT_AN_EXPORT, "2 MiB itself is read");
    assert_eq!(import("   ").unwrap_err(), "This file is empty.");
    assert_eq!(import("\u{feff}").unwrap_err(), "This file is empty.");
    assert_eq!(import("[]").unwrap_err(), NOT_AN_EXPORT);
    assert_eq!(import("[1]").unwrap_err(), NOT_AN_EXPORT);
    assert_eq!(import("\"text\"").unwrap_err(), NOT_AN_EXPORT);
    assert_eq!(import("{\"zaps\":[]}").unwrap_err(), "This Zapier export has no Zaps in it.");
    assert_eq!(import("{\"zaps\":[1]}").unwrap_err(), NOT_AN_EXPORT);
    assert_eq!(import("{\"nodes\":[],\"connections\":[]}").unwrap_err(), NOT_AN_EXPORT, "connections must be an object");
    assert_eq!(import("{\"nodes\":{},\"connections\":{}}").unwrap_err(), NOT_AN_EXPORT, "nodes must be an array");
    let quoted = import("{\"name\": \"xoxb-CANARY0000000014-abcdefgh\", \"nodes\": [ }").unwrap_err();
    assert_eq!(quoted, "This isn't valid JSON (line 1, column 55).", "only the position, never a value");
    let deep = format!("{}{}", "[".repeat(200), "]".repeat(200));
    assert!(import(&deep).unwrap_err().starts_with("This isn't valid JSON"), "nesting is bounded by the parser");
    let with_bom = format!("\u{feff}{}", read("n8n-webhook.json"));
    assert!(import(&with_bom).is_ok(), "a byte-order mark is not part of the JSON");
    let nameless = json!({ "nodes": [{ "name": "A", "type": "community.thing" }], "connections": {} });
    assert_eq!(import(&nameless.to_string()).unwrap_err(), NOT_AN_EXPORT, "no n8n node at all");
    let zapless = json!({ "zaps": [{ "title": "No apps", "nodes": { "1": { "id": 1 } } }] });
    assert_eq!(import(&zapless.to_string()).unwrap_err(), NOT_AN_EXPORT);
    let empty_zap = json!({ "zaps": [{ "title": "Empty", "nodes": {} }] });
    assert_eq!(import(&empty_zap.to_string()).unwrap_err(), "Zap 1 in this file has no steps, so there is nothing to import.");
    let unnamed_zap = json!({ "zaps": [{ "nodes": [] }] });
    assert_eq!(import(&unnamed_zap.to_string()).unwrap_err(), "Zap 1 in this file has no steps, so there is nothing to import.", "a refusal never quotes a name");
}

#[test]
fn fifty_workflows_import_and_fifty_one_do_not() {
    let workflow = |index: usize| json!({ "name": format!("W{index}"), "nodes": [{ "name": "Start", "type": "n8n-nodes-base.manualTrigger", "parameters": {} }], "connections": {} });
    let fifty = Value::Array((0..50).map(workflow).collect());
    assert_eq!(import(&fifty.to_string()).unwrap().drafts.len(), 50);
    let zaps = |count: usize| json!({ "zaps": (0..count).map(|index| json!({ "title": format!("Z{index}"), "nodes": { "1": { "id": 1, "type_of": "read", "selected_api": "SlackCLIAPI@1", "action": "new_mention" } } })).collect::<Vec<_>>() });
    assert_eq!(import(&zaps(50).to_string()).unwrap().drafts.len(), 50);
    assert_eq!(import(&zaps(51).to_string()).unwrap_err(), "This file holds 51 Zaps; Bridge imports at most 50 at a time.");
}

#[test]
fn a_workflow_has_at_most_a_thousand_nodes() {
    let nodes = |count: usize| (0..count).map(|index| json!({ "name": format!("n{index}"), "type": "n8n-nodes-base.noOp" })).collect::<Vec<_>>();
    let ok = json!({ "name": "Big", "nodes": nodes(MAX_NODES), "connections": {} });
    assert!(import(&ok.to_string()).is_ok());
    let big = json!({ "name": "Big", "nodes": nodes(MAX_NODES + 1), "connections": {} });
    assert_eq!(import(&big.to_string()).unwrap_err(), "Workflow 1 in this n8n file has 1001 nodes; Bridge imports workflows of at most 1000.");
    let steps = |count: usize| (1..=count).map(|id| (id.to_string(), json!({ "id": id, "parent_id": if id == 1 { Value::Null } else { json!(id - 1) }, "type_of": "write", "selected_api": "SlackCLIAPI@1", "action": "send_channel_message" }))).collect::<serde_json::Map<_, _>>();
    let zap = json!({ "zaps": [{ "title": "Long", "nodes": steps(MAX_NODES + 1) }] });
    assert_eq!(import(&zap.to_string()).unwrap_err(), "Zap 1 in this file has 1001 steps; Bridge imports Zaps of at most 1000.");
    let zap = json!({ "zaps": [{ "title": "Long", "nodes": steps(MAX_NODES) }] });
    let draft = import(&zap.to_string()).unwrap().drafts.remove(0).draft;
    assert_eq!(draft.definition.steps.len(), MAX_STEPS, "a long chain packs into five steps without recursing");
}

#[test]
fn importing_is_deterministic() {
    for case in cases().cases {
        let content = read(&case.file);
        assert_eq!(import(&content), import(&content), "{}", case.file);
    }
}

// --- secrets ----------------------------------------------------------------------------

fn serialized(result: &Result<wire::WorkflowImportResult, String>) -> String {
    match result {
        Ok(result) => serde_json::to_string(result).unwrap(),
        Err(reason) => reason.clone(),
    }
}

#[test]
fn no_planted_secret_in_a_fixture_reaches_a_draft() {
    for case in cases().cases {
        let content = read(&case.file);
        assert!(content.contains("CANARY"), "{} plants canaries", case.file);
        let out = serialized(&import(&content));
        assert!(!out.contains("CANARY"), "{}: {out}", case.file);
    }
}

/// Keys whose values the import may read. Everything else is replaced with a
/// canary below, and the canary must never come out.
const ALLOWED_KEYS: &[&str] = &[
    "name", "nodes", "connections", "main", "node", "type", "typeVersion", "disabled", "parameters", "settings", "timezone", "resource", "operation",
    "channelId", "channel", "owner", "repository", "databaseId", "cachedResultName", "value", "mode", "filters", "sender", "rule", "interval", "field",
    "expression", "triggerAtHour", "triggerAtMinute", "triggerAtDay", "triggerAtDayOfMonth", "minutesInterval", "hoursInterval", "daysInterval",
    "weeksInterval", "monthsInterval", "triggerTimes", "item", "hour", "minute", "weekday", "dayOfMonth", "cronExpression", "trigger", "watchWorkspace",
    "events", "event", "conditions", "leftValue", "rightValue", "operator", "combinator", "combineOperation", "value1", "value2", "rules", "values",
    "string", "number", "boolean", "dateTime", "zaps", "title", "id", "parent_id", "type_of", "selected_api", "action", "params", "paused", "repo",
    "database_name", "from", "filter_criteria", "key", "match", "time_of_day", "day_of_week", "day_of_month", "trigger_on_weekends", "index",
];

/// Replace every string under a key that is not allowlisted with a canary,
/// and plant extra secret-bearing fields everywhere a secret could hide.
fn plant(value: &mut Value, allowed: bool, counter: &mut usize) {
    plant_in(value, allowed, false, counter);
}

/// `named`: this object's keys are node names or ids (n8n `connections`,
/// Zapier `nodes`), not field names.
fn plant_in(value: &mut Value, allowed: bool, named: bool, counter: &mut usize) {
    match value {
        Value::String(text) if !allowed => {
            *counter += 1;
            *text = format!("CANARY-planted-{counter}");
        }
        Value::Number(_) | Value::Bool(_) if !allowed => {
            *counter += 1;
            *value = Value::String(format!("CANARY-planted-{counter}"));
        }
        Value::Array(items) => items.iter_mut().for_each(|item| plant_in(item, allowed, false, counter)),
        Value::Object(map) => {
            for (key, child) in map.iter_mut() {
                let child_allowed = allowed && (named || ALLOWED_KEYS.contains(&key.as_str()));
                plant_in(child, child_allowed, matches!(key.as_str(), "connections" | "nodes"), counter);
            }
            if map.contains_key("type") || map.contains_key("selected_api") {
                map.insert("credentials".into(), json!({ "api": { "id": "CANARY-cred", "token": "CANARY-cred-token" } }));
                map.insert("authentication_id".into(), json!("CANARY-auth"));
            }
            if map.contains_key("nodes") {
                map.insert("pinData".into(), json!({ "x": [{ "json": { "secret": "CANARY-pin" } }] }));
                map.insert("staticData".into(), json!({ "global": { "secret": "CANARY-static" } }));
                map.insert("meta".into(), json!({ "instanceId": "CANARY-meta" }));
            }
            if allowed && (map.contains_key("resource") || map.contains_key("operation") || map.contains_key("rule") || map.contains_key("channel")) {
                map.insert("headerParameters".into(), json!({ "parameters": [{ "name": "Authorization", "value": "Bearer CANARY-header" }] }));
                map.insert("jsCode".into(), json!("return 'CANARY-code';"));
                map.insert("body".into(), json!("CANARY-body"));
            }
        }
        _ => {}
    }
}

#[test]
fn canaries_planted_in_every_unread_field_never_come_out() {
    for case in cases().cases.iter().map(|case| case.file.clone()).chain(cases().malformed.iter().map(|case| case.file.clone())) {
        let Ok(mut value) = serde_json::from_str::<Value>(&read(&case)) else { continue };
        let mut counter = 0;
        plant(&mut value, true, &mut counter);
        assert!(counter > 0 || case.starts_with("malformed/"), "{case}");
        let result = import(&value.to_string());
        if !case.starts_with("malformed/") {
            assert!(result.is_ok(), "{case}: planting in unread fields changes nothing that is read: {result:?}");
        }
        let out = serialized(&result);
        assert!(!out.contains("CANARY"), "{case}: {out}");
    }
}

/// Token-shaped strings in the fields that are read: names, channels,
/// repositories, conditions. The scrubber hides each and says so.
fn plant_tokens(value: &mut Value, counter: &mut usize) {
    match value {
        Value::String(text) if !text.starts_with("n8n-nodes-base.") && !text.contains("CLIAPI") && !text.contains("API@") => {
            *counter += 1;
            *text = match *counter % 4 {
                0 => format!("xoxb-CANARY{counter:010}-abcdefgh"),
                1 => format!("ghp_CANARY{counter:026}"),
                2 => format!("pre AKIACANARY{counter:012} post"),
                _ => format!("Bearer CANARYbearer{counter:08}"),
            };
        }
        Value::Array(items) => items.iter_mut().for_each(|item| plant_tokens(item, counter)),
        Value::Object(map) => map.iter_mut().filter(|(key, _)| !matches!(key.as_str(), "type" | "selected_api" | "type_of" | "action" | "field" | "mode")).for_each(|(_, child)| plant_tokens(child, counter)),
        _ => {}
    }
}

#[test]
fn token_shaped_values_in_read_fields_are_hidden_and_noted() {
    let mut hidden_notes = 0;
    for case in cases().cases {
        let mut value: Value = serde_json::from_str(&read(&case.file)).unwrap();
        let mut counter = 0;
        plant_tokens(&mut value, &mut counter);
        let result = import(&value.to_string());
        let out = serialized(&result);
        assert!(!out.contains("CANARY"), "{}: {out}", case.file);
        if let Ok(result) = result {
            hidden_notes += result.drafts.iter().filter(|draft| notes(&draft.draft).contains("looked like a password or key")).count();
        }
    }
    assert!(hidden_notes > 0, "a hidden value is noted");
}

#[test]
fn a_secret_in_a_name_is_hidden_from_the_draft_and_the_refusal() {
    let token = "xoxb-1234567890-abcdefghijkl";
    let draft = only(&json!({ "name": format!("Digest {token}"), "nodes": [{ "name": format!("Post {token}"), "type": "n8n-nodes-base.slack", "parameters": {} }], "connections": {} }));
    let all = serde_json::to_string(&draft).unwrap();
    assert!(!all.contains(token), "{all}");
    assert_eq!(draft.definition.name, "Digest [hidden]");
    assert!(notes(&draft).contains("looked like a password or key"));
    let result = import(&json!({ "name": format!("Digest {token}"), "nodes": [{ "name": "Start", "type": "n8n-nodes-base.manualTrigger" }], "connections": {} }).to_string()).unwrap();
    assert_eq!(result.drafts[0].source_name, "Digest [hidden]");
    assert!(notes(&result.drafts[0].draft).contains("looked like a password or key"), "a secret only in the source name is noted too");
    let refused = import(&json!({ "name": format!("Loop {token}"), "nodes": [{ "name": "A", "type": "n8n-nodes-base.noOp" }], "connections": { "A": { "main": [[{ "node": "A" }]] } } }).to_string()).unwrap_err();
    assert!(!refused.contains(token) && !refused.contains("Loop"), "a refusal quotes nothing from the export: {refused}");
    let clean = only(&json!({ "name": "Digest", "nodes": [{ "name": "Start", "type": "n8n-nodes-base.manualTrigger" }], "connections": {} }));
    assert!(!notes(&clean).contains("looked like a password"));
}

#[test]
fn the_import_path_logs_nothing() {
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/src");
    for file in ["workflow_import.rs", "workflow_import/n8n.rs", "workflow_import/zapier.rs", "workflow_import/catalog.rs", "workflow_import/secrets.rs"] {
        let source = std::fs::read_to_string(format!("{dir}/{file}")).unwrap();
        let body = source.split("#[cfg(test)]\nmod tests {").next().unwrap();
        for forbidden in ["eprintln!", "println!", "dbg!", " log::", "(log::", "use log", "tracing::", "print!", "std::fs::", "rusqlite"] {
            assert!(!body.contains(forbidden), "{file} must not use {forbidden}");
        }
    }
}

#[test]
fn importing_writes_nothing_to_the_store() {
    let dir = tempfile::tempdir().unwrap();
    let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
    let count = |db: &rusqlite::Connection| -> i64 {
        let tables: Vec<String> = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").unwrap().query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect();
        tables.iter().map(|table| db.query_row(&format!("SELECT COUNT(*) FROM \"{table}\""), [], |row| row.get::<_, i64>(0)).unwrap()).sum()
    };
    let before = count(&db);
    for case in cases().cases {
        import(&read(&case.file)).unwrap();
    }
    assert_eq!(count(&db), before, "an import is a pure function of the file; it takes no database");
}

// --- triggers ---------------------------------------------------------------------------

fn n8n_trigger(kind: &str, parameters: Value) -> wire::WorkflowDraft {
    n8n_trigger_with(kind, parameters, json!({}))
}

fn n8n_trigger_with(kind: &str, parameters: Value, settings: Value) -> wire::WorkflowDraft {
    only(&json!({
        "name": "T",
        "nodes": [
            { "name": "Trigger", "type": format!("n8n-nodes-base.{kind}"), "parameters": parameters },
            { "name": "Post", "type": "n8n-nodes-base.slack", "parameters": {} }
        ],
        "connections": { "Trigger": { "main": [[{ "node": "Post" }]] } },
        "settings": settings
    }))
}

fn cron_of(draft: &wire::WorkflowDraft) -> Option<String> {
    match &draft.definition.trigger {
        wire::WorkflowTrigger::Schedule { cron, .. } => Some(cron.clone()),
        _ => None,
    }
}

#[test]
fn schedule_trigger_rules_become_cron() {
    let rule = |rule: Value| cron_of(&n8n_trigger("scheduleTrigger", json!({ "rule": { "interval": [rule] } })));
    assert_eq!(rule(json!({ "field": "minutes", "minutesInterval": 30 })), Some("*/30 * * * *".into()));
    assert_eq!(rule(json!({ "field": "minutes", "minutesInterval": 15 })), Some("*/15 * * * *".into()));
    assert_eq!(rule(json!({ "field": "hours", "triggerAtMinute": 5 })), Some("5 * * * *".into()));
    assert_eq!(rule(json!({ "field": "hours", "hoursInterval": 2 })), Some("0 */2 * * *".into()));
    assert_eq!(rule(json!({ "field": "hours", "hoursInterval": 1, "triggerAtMinute": 59 })), Some("59 * * * *".into()));
    assert_eq!(rule(json!({ "field": "days", "triggerAtHour": 23, "triggerAtMinute": 45 })), Some("45 23 * * *".into()));
    assert_eq!(rule(json!({})), Some("0 0 * * *".into()), "n8n's default rule is daily at midnight");
    assert_eq!(rule(json!({ "field": "weeks", "triggerAtDay": [5, 1, 1], "triggerAtHour": 9 })), Some("0 9 * * 1,5".into()));
    assert_eq!(rule(json!({ "field": "weeks", "triggerAtDay": [], "triggerAtHour": 9 })), Some("0 9 * * 0".into()));
    assert_eq!(rule(json!({ "field": "weeks", "triggerAtHour": "9" })), Some("0 9 * * 0".into()));
    assert_eq!(rule(json!({ "field": "months", "triggerAtDayOfMonth": 15, "triggerAtHour": 6 })), Some("0 6 15 * *".into()));
    assert_eq!(rule(json!({ "field": "months" })), Some("0 0 1 * *".into()));
    assert_eq!(rule(json!({ "field": "cronExpression", "expression": "0 30 9 * * 1-5" })), Some("30 9 * * 1-5".into()), "a fixed seconds field is dropped");
    assert_eq!(rule(json!({ "field": "cronExpression", "expression": " 0  9 * * * " })), Some("0 9 * * *".into()));
    let manual = |rule: Value, why: &str| {
        let draft = n8n_trigger("scheduleTrigger", json!({ "rule": { "interval": [rule] } }));
        assert_eq!(draft.definition.trigger, wire::WorkflowTrigger::Manual);
        assert!(notes(&draft).contains(why), "{why} in {}", notes(&draft));
    };
    manual(json!({ "field": "minutes", "minutesInterval": 5 }), "15 minutes");
    manual(json!({ "field": "minutes" }), "15 minutes");
    manual(json!({ "field": "minutes", "minutesInterval": 60 }), "its interval isn't a plain number");
    manual(json!({ "field": "hours", "hoursInterval": 24 }), "its interval isn't a plain number");
    manual(json!({ "field": "hours", "triggerAtMinute": 60 }), "its minute isn't a plain number");
    manual(json!({ "field": "days", "triggerAtHour": 24 }), "its hour isn't a plain number");
    manual(json!({ "field": "days", "triggerAtHour": "={{ 9 }}" }), "its hour isn't a plain number");
    manual(json!({ "field": "days", "daysInterval": 2 }), "every few days");
    manual(json!({ "field": "weeks", "weeksInterval": 2 }), "every few weeks");
    manual(json!({ "field": "weeks", "triggerAtDay": [7] }), "its days aren't plain numbers");
    manual(json!({ "field": "weeks", "triggerAtDay": "1" }), "its days aren't plain numbers");
    manual(json!({ "field": "months", "monthsInterval": 3 }), "every few months");
    manual(json!({ "field": "months", "triggerAtDayOfMonth": 32 }), "its day isn't a plain number");
    manual(json!({ "field": "seconds" }), "every few seconds");
    manual(json!({ "field": "fortnights" }), "doesn't know that kind of rule");
    manual(json!({ "field": "cronExpression", "expression": "* * *" }), "isn't five fields");
    manual(json!({ "field": "cronExpression", "expression": "*/10 0 9 * * *" }), "isn't five fields");
    manual(json!({ "field": "cronExpression", "expression": "={{ $vars.cron }}" }), "isn't plain text");
    let two = n8n_trigger("scheduleTrigger", json!({ "rule": { "interval": [{ "field": "days", "triggerAtHour": 9 }, { "field": "days", "triggerAtHour": 17 }] } }));
    assert_eq!(cron_of(&two), Some("0 9 * * *".into()));
    assert!(notes(&two).contains("has 2 schedule rules; Bridge kept the first"));
    let none = n8n_trigger("scheduleTrigger", json!({}));
    assert_eq!(cron_of(&none), Some("0 0 * * *".into()));
    assert!(!notes(&none).contains("schedule rules"));
}

#[test]
fn legacy_cron_and_interval_nodes_translate_or_say_why() {
    let cron = |item: Value| n8n_trigger("cron", json!({ "triggerTimes": { "item": [item] } }));
    assert_eq!(cron_of(&cron(json!({ "mode": "everyHour", "minute": 10 }))), Some("10 * * * *".into()));
    assert_eq!(cron_of(&cron(json!({}))), Some("0 14 * * *".into()), "n8n's Cron default is 14:00 daily");
    assert_eq!(cron_of(&cron(json!({ "mode": "everyDay", "hour": 7, "minute": 30 }))), Some("30 7 * * *".into()));
    assert_eq!(cron_of(&cron(json!({ "mode": "everyWeek", "hour": 8, "weekday": 5 }))), Some("0 8 * * 5".into()));
    assert_eq!(cron_of(&cron(json!({ "mode": "everyWeek", "hour": 8 }))), Some("0 8 * * 1".into()));
    assert_eq!(cron_of(&cron(json!({ "mode": "everyMonth", "hour": 8, "dayOfMonth": 28 }))), Some("0 8 28 * *".into()));
    assert_eq!(cron_of(&cron(json!({ "mode": "everyMonth" }))), Some("0 14 1 * *".into()));
    assert_eq!(cron_of(&cron(json!({ "mode": "custom", "cronExpression": "0 0 12 * * 1" }))), Some("0 12 * * 1".into()));
    assert_eq!(cron_of(&cron(json!({ "mode": "custom", "cronExpression": "15 12 * * 1" }))), Some("15 12 * * 1".into()));
    for (item, why) in [
        (json!({ "mode": "everyX", "value": 2, "unit": "hours" }), "doesn't know that kind of time"),
        (json!({ "mode": "everyDay", "hour": 25 }), "its hour isn't a plain number"),
        (json!({ "mode": "everyHour", "minute": -1 }), "its minute isn't a plain number"),
        (json!({ "mode": "everyWeek", "weekday": 9 }), "its weekday isn't a plain number"),
        (json!({ "mode": "everyMonth", "dayOfMonth": 0 }), "its day isn't a plain number"),
        (json!({ "mode": "custom", "cronExpression": "0 12 * *" }), "isn't five fields"),
        (json!({ "mode": "custom", "cronExpression": "x 0 12 * * 1" }), "isn't five fields"),
        (json!({ "mode": "custom" }), "isn't plain text"),
    ] {
        let draft = cron(item);
        assert_eq!(draft.definition.trigger, wire::WorkflowTrigger::Manual);
        assert!(notes(&draft).contains(why), "{why}: {}", notes(&draft));
    }
    let two = n8n_trigger("cron", json!({ "triggerTimes": { "item": [{ "mode": "everyDay" }, { "mode": "everyHour" }] } }));
    assert!(notes(&two).contains("has 2 trigger times; Bridge kept the first"));
    let empty = n8n_trigger("cron", json!({}));
    assert_eq!(empty.definition.trigger, wire::WorkflowTrigger::Manual);
    assert!(notes(&empty).contains("has no trigger times"));
    let interval = n8n_trigger("interval", json!({ "interval": 1, "unit": "hours" }));
    assert_eq!(interval.definition.trigger, wire::WorkflowTrigger::Manual);
    assert!(notes(&interval).contains("Bridge can't start from the n8n trigger \"Trigger\""));
}

#[test]
fn the_schedule_timezone_comes_from_the_workflow_or_the_person() {
    let rule = json!({ "rule": { "interval": [{ "field": "days", "triggerAtHour": 9 }] } });
    let zone = |settings: Value| match n8n_trigger_with("scheduleTrigger", rule.clone(), settings).definition.trigger {
        wire::WorkflowTrigger::Schedule { timezone, .. } => timezone,
        other => panic!("{other:?}"),
    };
    assert_eq!(zone(json!({ "timezone": "Europe/Berlin" })), "Europe/Berlin");
    assert_eq!(zone(json!({ "timezone": "DEFAULT" })), "Asia/Kolkata");
    assert_eq!(zone(json!({})), "Asia/Kolkata");
    let bad = n8n_trigger_with("scheduleTrigger", rule, json!({ "timezone": "Mars/Base" }));
    assert!(matches!(&bad.definition.trigger, wire::WorkflowTrigger::Schedule { timezone, .. } if timezone == "Asia/Kolkata"));
    assert!(notes(&bad).contains("The timezone \"Mars/Base\" isn't one Bridge knows, so the schedule uses yours (Asia/Kolkata)."));
}

#[test]
fn slack_and_github_triggers_map_only_to_exact_events() {
    let event = |kind: &str, parameters: Value| n8n_trigger(kind, parameters).definition.trigger;
    assert_eq!(
        event("slackTrigger", json!({ "trigger": ["app_mention"], "channelId": { "__rl": true, "value": "C0ENG00001", "mode": "list", "cachedResultName": "eng" } })),
        wire::WorkflowTrigger::Event { event: wire::WorkflowEventKind::SlackMention, repo: None, channel: Some("eng".into()), from: None, batch: None }
    );
    assert_eq!(
        event("slackTrigger", json!({ "trigger": ["app_mention"], "watchWorkspace": true, "channelId": { "value": "eng", "mode": "name" } })),
        wire::WorkflowTrigger::Event { event: wire::WorkflowEventKind::SlackMention, repo: None, channel: None, from: None, batch: None }
    );
    let mention = n8n_trigger("slackTrigger", json!({ "trigger": ["app_mention"] }));
    assert!(notes(&mention).contains("fired when your Slack app was mentioned"));
    for parameters in [json!({ "trigger": ["message"] }), json!({ "trigger": ["app_mention", "message"] }), json!({})] {
        let draft = n8n_trigger("slackTrigger", parameters);
        assert_eq!(draft.definition.trigger, wire::WorkflowTrigger::Manual);
        assert!(notes(&draft).contains("with those Slack events"));
    }
    assert_eq!(
        event("githubTrigger", json!({ "events": ["issues"], "owner": "acme", "repository": { "value": "https://github.com/acme/api", "mode": "url", "cachedResultName": "api" } })),
        wire::WorkflowTrigger::Event { event: wire::WorkflowEventKind::GithubIssueOpened, repo: Some("acme/api".into()), channel: None, from: None, batch: None }
    );
    let issues = n8n_trigger("githubTrigger", json!({ "events": ["issues"], "owner": "acme", "repository": "api" }));
    assert!(notes(&issues).contains("fired on every issue change"));
    assert!(!notes(&issues).contains("Fill in the repository"));
    let bad_repo = n8n_trigger("githubTrigger", json!({ "events": ["issues"], "owner": "ac me", "repository": "api" }));
    assert!(matches!(&bad_repo.definition.trigger, wire::WorkflowTrigger::Event { repo: None, .. }));
    assert!(notes(&bad_repo).contains("Fill in the repository"));
    for events in [json!(["push"]), json!(["issues", "pull_request"])] {
        let draft = n8n_trigger("githubTrigger", json!({ "events": events }));
        assert_eq!(draft.definition.trigger, wire::WorkflowTrigger::Manual);
        assert!(notes(&draft).contains("with those GitHub events"));
    }
}

#[test]
fn other_app_triggers_map_only_to_exact_events() {
    let event = |kind: &str, parameters: Value| n8n_trigger(kind, parameters).definition.trigger;
    assert_eq!(
        event("gmailTrigger", json!({ "filters": { "sender": "={{ $vars.boss }}" } })),
        wire::WorkflowTrigger::Event { event: wire::WorkflowEventKind::GmailMessageReceived, repo: None, channel: None, from: None, batch: None }
    );
    let notion = n8n_trigger("notionTrigger", json!({}));
    assert!(matches!(&notion.definition.trigger, wire::WorkflowTrigger::Event { event: wire::WorkflowEventKind::NotionPageCreated, channel: None, .. }));
    assert!(notes(&notion).contains("Choose the Notion database to watch"));
    let named = n8n_trigger("notionTrigger", json!({ "databaseId": { "value": "Ideas", "mode": "name" } }));
    assert!(matches!(&named.definition.trigger, wire::WorkflowTrigger::Event { channel: Some(channel), .. } if channel == "Ideas"));
    assert!(!notes(&named).contains("Choose the Notion database"));
    let updated = n8n_trigger("notionTrigger", json!({ "event": "pagedUpdatedInDatabase" }));
    assert_eq!(updated.definition.trigger, wire::WorkflowTrigger::Manual);
    assert!(notes(&updated).contains("for that Notion event"));
    for kind in ["linearTrigger", "formTrigger", "rssFeedReadTrigger", "emailReadImap"] {
        let draft = n8n_trigger(kind, json!({}));
        assert_eq!(draft.definition.trigger, wire::WorkflowTrigger::Manual, "{kind}");
        assert!(notes(&draft).contains("Bridge can't start from the n8n trigger \"Trigger\""), "{kind}: {}", notes(&draft));
    }
    assert!(notes(&n8n_trigger("formTrigger", json!({}))).contains("webhooks arrive in a later version"));
    assert!(notes(&n8n_trigger("linearTrigger", json!({}))).contains("(Linear Trigger)"));
    let manual = n8n_trigger("manualTrigger", json!({}));
    assert_eq!(manual.definition.trigger, wire::WorkflowTrigger::Manual);
    assert!(!notes(&manual).contains("Run now"), "a manual trigger is exact: {}", notes(&manual));
    assert!(!notes(&n8n_trigger("start", json!({}))).contains("Run now"));
}

#[test]
fn one_trigger_is_kept_and_the_others_are_named() {
    let draft = only(&json!({
        "name": "Two starts",
        "nodes": [
            { "name": "Hook", "type": "n8n-nodes-base.webhook", "parameters": {} },
            { "name": "Daily", "type": "n8n-nodes-base.scheduleTrigger", "parameters": { "rule": { "interval": [{ "field": "days", "triggerAtHour": 7 }] } } },
            { "name": "Post", "type": "n8n-nodes-base.slack", "parameters": {} },
            { "name": "Read", "type": "n8n-nodes-base.slack", "parameters": { "operation": "getAll" } }
        ],
        "connections": { "Hook": { "main": [[{ "node": "Read" }]] }, "Daily": { "main": [[{ "node": "Post" }]] } }
    }));
    assert_eq!(cron_of(&draft), Some("0 7 * * *".into()), "the first trigger that maps exactly wins");
    assert!(notes(&draft).contains("A Bridge workflow starts from one trigger, so \"Hook\" (Webhook) was left out."));
    assert!(!notes(&draft).contains("Bridge can't start from"), "the left-out trigger's own reason is not repeated");
    assert_eq!(draft.definition.steps.len(), 1, "only the kept trigger's steps are translated");
    assert!(draft.definition.steps[0].instructions.starts_with("Post message"));
    assert!(notes(&draft).contains("\"Read\" starts from another trigger, so it was left out."));
    assert_eq!(draft.definition.grants, vec![wire::WorkflowGrant { server: "claude.ai Slack".into(), read: false, write: wire::WorkflowWriteAccess::Ask }], "the other trigger's read grants nothing");
    let fallback = only(&json!({
        "name": "Hooks",
        "nodes": [
            { "name": "Hook A", "type": "n8n-nodes-base.webhook" },
            { "name": "Hook B", "type": "n8n-nodes-base.webhook" }
        ],
        "connections": {}
    }));
    assert_eq!(fallback.definition.trigger, wire::WorkflowTrigger::Manual);
    assert!(notes(&fallback).contains("Bridge can't start from the n8n trigger \"Hook A\""));
    assert!(notes(&fallback).contains("so \"Hook B\" (Webhook) was left out"));
}

#[test]
fn a_workflow_without_a_trigger_runs_on_run_now_from_its_first_nodes() {
    let draft = only(&json!({
        "name": "Loose",
        "nodes": [
            { "name": "Note", "type": "n8n-nodes-base.stickyNote" },
            { "name": "Read", "type": "n8n-nodes-base.slack", "parameters": { "operation": "getAll" } },
            { "name": "Post", "type": "n8n-nodes-base.slack", "parameters": {} }
        ],
        "connections": { "Read": { "main": [[{ "node": "Post" }]] } }
    }));
    assert_eq!(draft.definition.trigger, wire::WorkflowTrigger::Manual);
    assert!(notes(&draft).contains("This workflow has no trigger, so it runs on Run now."));
    assert_eq!(draft.definition.steps.len(), 2);
    assert_eq!(draft.definition.grants, vec![wire::WorkflowGrant { server: "claude.ai Slack".into(), read: true, write: wire::WorkflowWriteAccess::Ask }]);
    assert!(notes(&draft).contains("1 sticky note was left out"));
}

#[test]
fn a_disabled_trigger_is_not_trusted() {
    let draft = only(&json!({
        "name": "Off",
        "nodes": [{ "name": "Daily", "type": "n8n-nodes-base.scheduleTrigger", "disabled": true, "parameters": {} }, { "name": "Post", "type": "n8n-nodes-base.slack" }],
        "connections": { "Daily": { "main": [[{ "node": "Post" }]] } }
    }));
    assert_eq!(draft.definition.trigger, wire::WorkflowTrigger::Manual);
    assert!(notes(&draft).contains("because it is turned off"));
    let community = only(&json!({ "name": "C", "nodes": [{ "name": "Hook", "type": "@n8n/n8n-nodes-langchain.chatTrigger" }], "connections": {} }));
    assert!(notes(&community).contains("Bridge can't start from the n8n trigger \"Hook\" (chatTrigger)"));
}

// --- actions, grants and steps ----------------------------------------------------------

fn chain(nodes: Vec<Value>) -> Value {
    let mut all = vec![json!({ "name": "Start", "type": "n8n-nodes-base.manualTrigger" })];
    all.extend(nodes);
    let names: Vec<String> = all.iter().map(|node| node["name"].as_str().unwrap().to_owned()).collect();
    let connections: serde_json::Map<String, Value> = names.windows(2).map(|pair| (pair[0].clone(), json!({ "main": [[{ "node": pair[1] }]] }))).collect();
    json!({ "name": "Chain", "nodes": all, "connections": connections })
}

#[test]
fn operations_decide_read_and_write() {
    let grant = |parameters: Value| only(&chain(vec![json!({ "name": "S", "type": "n8n-nodes-base.slack", "parameters": parameters })])).definition.grants;
    let slack = |read: bool, write: bool| vec![wire::WorkflowGrant { server: "claude.ai Slack".into(), read, write: if write { wire::WorkflowWriteAccess::Ask } else { wire::WorkflowWriteAccess::Never } }];
    assert_eq!(grant(json!({})), slack(false, true), "n8n leaves out a default: message post");
    assert_eq!(grant(json!({ "resource": "message" })), slack(false, true));
    assert_eq!(grant(json!({ "operation": "getAll" })), slack(true, false));
    assert_eq!(grant(json!({ "resource": "channel", "operation": "history" })), slack(true, false));
    assert_eq!(grant(json!({ "resource": "message", "operation": "update" })), slack(false, true));
    assert_eq!(grant(json!({ "operation": "={{ $json.op }}" })), slack(false, true), "an expression is not an operation; the default stands");
    let unknown = only(&chain(vec![json!({ "name": "React", "type": "n8n-nodes-base.slack", "parameters": { "resource": "reaction", "operation": "frobnicate" } })]));
    assert_eq!(unknown.definition.grants, slack(true, false), "unknown: read on, writes off");
    assert!(notes(&unknown).contains("Bridge couldn't tell whether \"React\" changes anything, so writes are off for it. Turn them on below if it should."));
    let upsert = only(&chain(vec![json!({ "name": "React", "type": "n8n-nodes-base.slack", "parameters": { "resource": "reaction", "operation": "upsert" } })]));
    assert_eq!(upsert.definition.grants, slack(false, true), "upsert is a write verb");
    assert!(!notes(&upsert).contains("couldn't tell"));
    let other_resource = only(&chain(vec![json!({ "name": "Star", "type": "n8n-nodes-base.slack", "parameters": { "resource": "star" } })]));
    assert_eq!(other_resource.definition.grants, slack(true, false));
    assert!(notes(&other_resource).contains("couldn't tell whether \"Star\""));
    assert_eq!(other_resource.definition.steps[0].instructions, "Use star in Slack. (In n8n this was \"Star\".)");
    let both = only(&chain(vec![
        json!({ "name": "Read", "type": "n8n-nodes-base.slack", "parameters": { "operation": "getAll" } }),
        json!({ "name": "Post", "type": "n8n-nodes-base.slack", "parameters": {} }),
    ]));
    assert_eq!(both.definition.grants, slack(true, true), "two steps on one server merge into one grant");
    assert_eq!(both.definition.steps.iter().map(|step| step.servers.clone()).collect::<Vec<_>>(), vec![Some(vec!["claude.ai Slack".to_owned()]); 2]);
    let reads = only(&chain(vec![
        json!({ "name": "Post", "type": "n8n-nodes-base.slack", "parameters": {} }),
        json!({ "name": "Read", "type": "n8n-nodes-base.slack", "parameters": { "operation": "getAll" } }),
    ]));
    assert_eq!(reads.definition.grants, slack(true, true), "a later read adds read without dropping write");
    assert!(!notes(&reads).contains("couldn't tell"));
}

#[test]
fn an_app_without_a_connected_server_is_a_note_not_a_grant() {
    let draft = only(&chain(vec![
        json!({ "name": "Mail", "type": "n8n-nodes-base.gmail", "typeVersion": 2.1, "parameters": {} }),
        json!({ "name": "Mail again", "type": "n8n-nodes-base.gmail", "parameters": {} }),
        json!({ "name": "Sheet", "type": "n8n-nodes-base.googleSheets", "parameters": { "operation": "append" } }),
        json!({ "name": "Drive", "type": "n8n-nodes-base.googleDrive", "parameters": {} }),
    ]));
    assert!(draft.definition.grants.is_empty());
    assert_eq!(draft.notes.iter().filter(|note| note.contains("Connect claude.ai Gmail in Claude first")).count(), 1, "one note per app");
    assert!(notes(&draft).contains("Connect Google Sheets in Claude first"));
    assert!(notes(&draft).contains("Connect Google Drive in Claude first"));
    assert!(draft.definition.steps.iter().all(|step| step.servers == Some(Vec::new())), "a step whose app is missing reaches nothing");
    assert!(instructions(&draft).contains("Send message in Gmail."));
    assert_eq!(workflows::validate(&draft.definition, &validation(&context())), Ok(()));
}

#[test]
fn ambiguous_servers_never_become_grants() {
    let mut context = context();
    context.servers.push(wire::WorkflowServerOption { id: "claude.ai Slack (work)".into(), family: "slack".into(), connected: Some(true) });
    let result = draft_from_import(&chain(vec![json!({ "name": "Post", "type": "n8n-nodes-base.slack" })]).to_string(), None, &context).unwrap();
    assert!(result.drafts[0].draft.definition.grants.is_empty());
    assert!(notes(&result.drafts[0].draft).contains("Connect Slack in Claude first"));
}

#[test]
fn more_than_five_actions_pack_into_five_steps_in_order() {
    let posts = |count: usize| chain((0..count).map(|index| json!({ "name": format!("P{index}"), "type": "n8n-nodes-base.slack" })).collect());
    let six = only(&posts(6));
    assert_eq!(six.definition.steps.len(), 5);
    assert!(six.definition.steps[0].instructions.starts_with("1. Post message in Slack. (In n8n this was \"P0\".)\n2. Post message in Slack. (In n8n this was \"P1\".)"));
    assert!(six.definition.steps[1].instructions.contains("\"P2\""));
    assert!(six.definition.steps[4].instructions.contains("\"P5\""));
    assert!(notes(&six).contains("has 6 actions and a Bridge workflow has at most 5 steps"));
    let five = only(&posts(5));
    assert_eq!(five.definition.steps.len(), 5);
    assert!(!notes(&five).contains("at most 5 steps"));
    assert!(!five.definition.steps[0].instructions.starts_with("1."));
    let one = only(&posts(1));
    assert_eq!(one.definition.steps[0].servers, None);
    assert_eq!(one.definition.steps[0].instructions, "Post message in Slack. (In n8n this was \"P0\".)");
}

#[test]
fn packing_is_even_and_consecutive() {
    assert_eq!(pack(0, 5), Vec::<std::ops::Range<usize>>::new());
    assert_eq!(pack(3, 5), vec![0..1, 1..2, 2..3]);
    assert_eq!(pack(7, 5), vec![0..2, 2..4, 4..5, 5..6, 6..7]);
    assert_eq!(pack(10, 5), vec![0..2, 2..4, 4..6, 6..8, 8..10]);
    assert_eq!(pack(11, 5), vec![0..3, 3..5, 5..7, 7..9, 9..11]);
    assert_eq!(pack(4, 0), vec![0..4], "at least one group");
}

#[test]
fn nothing_translatable_still_makes_an_editable_draft() {
    let draft = only(&chain(vec![json!({ "name": "Run code", "type": "n8n-nodes-base.code", "parameters": { "jsCode": "x" } })]));
    assert_eq!(draft.definition.steps.len(), 1);
    assert!(draft.definition.steps[0].instructions.starts_with("Do what the n8n workflow \"Chain\" did."));
    assert!(notes(&draft).contains("Write the instructions: Bridge couldn't translate any step of this workflow."));
    assert!(notes(&draft).contains("\"Run code\" (Code) has no Bridge equivalent"));
    assert!(draft.definition.grants.is_empty());
    assert_eq!(workflows::validate(&draft.definition, &validation(&context())), Ok(()));
}

#[test]
fn details_come_only_from_readable_fields() {
    let detail = |kind: &str, parameters: Value| only(&chain(vec![json!({ "name": "N", "type": format!("n8n-nodes-base.{kind}"), "parameters": parameters })])).definition.steps[0].instructions.clone();
    assert!(detail("slack", json!({ "channel": "general" })).contains("in Slack #general."));
    assert!(detail("slack", json!({ "channel": "#general" })).contains("in Slack #general."));
    assert!(detail("slack", json!({ "channelId": { "value": "C0123ABCDEF", "mode": "id" } })).contains("in Slack."), "a raw id means nothing to a person");
    assert!(detail("slack", json!({ "channelId": { "value": "dev", "mode": "list" } })).contains("in Slack #dev."));
    assert!(detail("slack", json!({ "channelId": { "value": "dev", "mode": "url" } })).contains("in Slack."));
    assert!(detail("slack", json!({ "channelId": "={{ $json.channel }}" })).contains("in Slack."));
    assert!(detail("slack", json!({ "channelId": "x".repeat(81) })).contains("in Slack."));
    assert!(detail("github", json!({ "owner": "acme", "repository": "api" })).contains("in GitHub acme/api."));
    assert!(detail("github", json!({ "owner": { "value": "https://github.com/acme", "mode": "url" }, "repository": { "value": "api", "mode": "name" } })).contains("in GitHub."));
    assert!(detail("github", json!({ "owner": "acme" })).contains("in GitHub."));
    assert!(detail("notion", json!({ "databaseId": { "value": "x", "mode": "id", "cachedResultName": "Tasks" } })).contains("in Notion Tasks."));
    assert!(detail("linear", json!({ "teamId": "Eng" })).ends_with("in Linear. (In n8n this was \"N\".)"));
}

// --- branches ---------------------------------------------------------------------------

fn branch(kind: &str, version: f64, parameters: Value, outputs: usize) -> wire::WorkflowDraft {
    let mut nodes = vec![
        json!({ "name": "Start", "type": "n8n-nodes-base.manualTrigger" }),
        json!({ "name": "Gate", "type": format!("n8n-nodes-base.{kind}"), "typeVersion": version, "parameters": parameters }),
    ];
    let mut ports = Vec::new();
    for index in 0..outputs {
        nodes.push(json!({ "name": format!("Out{index}"), "type": "n8n-nodes-base.slack" }));
        ports.push(json!([{ "node": format!("Out{index}") }]));
    }
    only(&json!({ "name": "B", "nodes": nodes, "connections": { "Start": { "main": [[{ "node": "Gate" }]] }, "Gate": { "main": ports } } }))
}

fn v2(conditions: Value, combinator: &str) -> Value {
    json!({ "conditions": { "conditions": conditions, "combinator": combinator } })
}

#[test]
fn if_conditions_read_as_instructions() {
    let draft = branch("if", 2.0, v2(json!([
        { "leftValue": "={{ $json.amount }}", "rightValue": 100, "operator": { "operation": "gt" } },
        { "leftValue": "={{ $json[\"status\"] }}", "operator": { "operation": "notEmpty" } }
    ]), "or"), 2);
    assert!(instructions(&draft).contains("Only if amount is more than 100 or status is not empty: Post message"));
    assert!(instructions(&draft).contains("Only if not (amount is more than 100 or status is not empty): Post message"));
    assert!(!notes(&draft).contains("couldn't read"));
    let v1 = branch("if", 1.0, json!({ "conditions": { "string": [{ "value1": "={{$json.team}}", "operation": "contains", "value2": "eng" }], "boolean": [{ "value1": "={{ $json.vip }}", "operation": "true" }] }, "combineOperation": "all" }), 2);
    assert!(instructions(&v1).contains("Only if vip is true and team contains \"eng\":"), "{}", instructions(&v1));
    let any = branch("if", 1.0, json!({ "conditions": { "number": [{ "value1": "={{ $json.n }}", "value2": 3 }, { "value1": "={{ $json.m }}", "operation": "smaller", "value2": 1 }] }, "combineOperation": "any" }), 1);
    assert!(instructions(&any).contains("Only if n is 3 or m is less than 1:"), "{}", instructions(&any));
    let quoted = branch("if", 2.0, v2(json!([{ "leftValue": "={{ $json['level'] }}", "rightValue": true, "operator": { "operation": "equals" } }]), "and"), 1);
    assert!(instructions(&quoted).contains("Only if level is true:"));
}

#[test]
fn unreadable_conditions_say_so_and_never_guess() {
    for parameters in [
        v2(json!([{ "leftValue": "={{ $json.items.length > 2 }}", "rightValue": 1, "operator": { "operation": "equals" } }]), "and"),
        v2(json!([{ "leftValue": "={{ $json.a }}", "rightValue": "={{ $json.b }}", "operator": { "operation": "equals" } }]), "and"),
        v2(json!([{ "leftValue": "={{ $json.a }}", "rightValue": "x", "operator": { "operation": "regex" } }]), "and"),
        v2(json!([{ "leftValue": "={{ $json.a }}", "rightValue": "x".repeat(41), "operator": { "operation": "equals" } }]), "and"),
        v2(json!([{ "leftValue": "={{ $json.a }}", "rightValue": null, "operator": { "operation": "equals" } }]), "and"),
        v2(json!([{ "leftValue": "={{ $json.a }}", "operator": {} }]), "and"),
        v2(json!([]), "and"),
        json!({}),
    ] {
        let draft = branch("if", 2.0, parameters.clone(), 2);
        assert!(instructions(&draft).contains("Only if the \"Gate\" condition holds:"), "{parameters}");
        assert!(instructions(&draft).contains("Only if the \"Gate\" condition does not hold:"), "{parameters}");
        assert!(notes(&draft).contains("Bridge couldn't read the condition of \"Gate\""), "{parameters}");
    }
    let v1 = branch("if", 1.0, json!({ "conditions": { "string": [{ "value1": "plain", "operation": "equal", "value2": "x" }] } }), 1);
    assert!(notes(&v1).contains("couldn't read the condition"));
}

#[test]
fn switch_and_filter_branches_carry_their_cases() {
    let rule = |field: &str, value: &str| json!({ "conditions": { "conditions": [{ "leftValue": format!("={{{{ $json.{field} }}}}"), "rightValue": value, "operator": { "operation": "equals" } }] } });
    let draft = branch("switch", 3.0, json!({ "rules": { "values": [rule("team", "a"), rule("team", "b")] } }), 3);
    let text = instructions(&draft);
    assert!(text.contains("Only if team is \"a\":"), "{text}");
    assert!(text.contains("Only if team is \"b\":"), "{text}");
    assert!(text.contains("Only if none of the cases of \"Gate\" apply:"), "{text}");
    assert!(!notes(&draft).contains("couldn't read"));
    let expression = branch("switch", 3.0, json!({ "mode": "expression", "rules": { "values": [rule("team", "a")] } }), 2);
    assert!(notes(&expression).contains("couldn't read the condition of \"Gate\""));
    let old = branch("switch", 2.0, json!({ "rules": { "rules": [{ "value2": "a" }] } }), 2);
    assert!(instructions(&old).contains("Only if case 1 of \"Gate\" applies:"));
    assert!(instructions(&old).contains("Only if case 2 of \"Gate\" applies:"));
    assert!(notes(&old).contains("couldn't read"));
    let filter = branch("filter", 2.0, v2(json!([{ "leftValue": "={{ $json.kind }}", "rightValue": "bug", "operator": { "operation": "equals" } }]), "and"), 1);
    assert!(instructions(&filter).contains("Only if kind is \"bug\": Post message"));
    let nested = only(&json!({
        "name": "Nested",
        "nodes": [
            { "name": "Start", "type": "n8n-nodes-base.manualTrigger" },
            { "name": "A", "type": "n8n-nodes-base.filter", "typeVersion": 2, "parameters": v2(json!([{ "leftValue": "={{ $json.x }}", "rightValue": 1, "operator": { "operation": "equals" } }]), "and") },
            { "name": "Off", "type": "n8n-nodes-base.noOp", "disabled": true },
            { "name": "B", "type": "n8n-nodes-base.filter", "typeVersion": 2, "parameters": v2(json!([{ "leftValue": "={{ $json.y }}", "rightValue": 2, "operator": { "operation": "equals" } }]), "and") },
            { "name": "Post", "type": "n8n-nodes-base.slack" }
        ],
        "connections": { "Start": { "main": [[{ "node": "A" }]] }, "A": { "main": [[{ "node": "Off" }]] }, "Off": { "main": [[{ "node": "B" }]] }, "B": { "main": [[{ "node": "Post" }]] } }
    }));
    assert!(instructions(&nested).contains("Only if x is 1 and y is 2: Post message"), "{}", instructions(&nested));
    assert!(notes(&nested).contains("\"Off\" is turned off in n8n"));
}

#[test]
fn a_node_reached_twice_appears_once() {
    let draft = only(&json!({
        "name": "Diamond",
        "nodes": [
            { "name": "Start", "type": "n8n-nodes-base.manualTrigger" },
            { "name": "Left", "type": "n8n-nodes-base.slack", "parameters": { "operation": "getAll" } },
            { "name": "Right", "type": "n8n-nodes-base.linear", "parameters": { "operation": "getAll" } },
            { "name": "Join", "type": "n8n-nodes-base.github" }
        ],
        "connections": {
            "Start": { "main": [[{ "node": "Left" }, { "node": "Right" }, { "node": "Left" }]] },
            "Left": { "main": [[{ "node": "Join" }]] },
            "Right": { "main": [[{ "node": "Join" }]] }
        }
    }));
    let text = instructions(&draft);
    assert_eq!(text.matches("\"Join\"").count(), 1, "{text}");
    assert_eq!(text.matches("\"Left\"").count(), 1, "{text}");
    assert_eq!(draft.definition.steps.len(), 3);
    assert!(draft.definition.steps[1].instructions.contains("\"Join\""), "depth first: Left, then what follows it");
}

#[test]
fn connections_only_follow_main_and_must_name_real_nodes() {
    let ai = only(&json!({
        "name": "Agent",
        "nodes": [
            { "name": "Start", "type": "n8n-nodes-base.manualTrigger" },
            { "name": "Agent", "type": "@n8n/n8n-nodes-langchain.agent" },
            { "name": "Model", "type": "@n8n/n8n-nodes-langchain.lmChatOpenAi" }
        ],
        "connections": { "Start": { "main": [[{ "node": "Agent" }]] }, "Model": { "ai_languageModel": [[{ "node": "Agent" }]] } }
    }));
    assert!(notes(&ai).contains("\"Agent\" (agent) has no Bridge equivalent"));
    assert!(notes(&ai).contains("\"Model\" isn't connected to the trigger"));
    let unknown_source = json!({ "name": "S", "nodes": [{ "name": "Start", "type": "n8n-nodes-base.manualTrigger" }], "connections": { "Ghost": { "main": [] } } });
    assert_eq!(import(&unknown_source.to_string()).unwrap_err(), "Workflow 1 in this n8n file connects from a node that isn't in it.");
    let odd = only(&json!({
        "nodes": [{ "type": "n8n-nodes-base.manualTrigger" }, { "name": "  ", "type": "n8n-nodes-base.slack" }, { "name": "Skip", "type": "n8n-nodes-base.slack" }],
        "connections": { "node 1": { "main": [[{ "node": "node 2" }], null] } }
    }));
    assert_eq!(odd.definition.name, "Untitled n8n workflow");
    assert!(instructions(&odd).contains("(In n8n this was \"node 2\".)"), "{}", instructions(&odd));
    assert!(notes(&odd).contains("\"Skip\" isn't connected to the trigger"));
    // A link that names no node is refused, never dropped: the step it led to
    // would silently vanish.
    for link in [json!({ "nope": 1 }), json!({ "node": 5 }), json!({ "node": null }), json!("Post")] {
        let file = json!({ "name": "Secret xoxb", "nodes": [{ "name": "Start", "type": "n8n-nodes-base.manualTrigger" }, { "name": "Post", "type": "n8n-nodes-base.slack" }], "connections": { "Start": { "main": [[{ "node": "Post" }, link]] } } });
        assert_eq!(import(&file.to_string()).unwrap_err(), "Workflow 1 in this n8n file has a connection from node 1 that doesn't name the node it goes to.", "{link}");
    }
    let second = json!([
        { "name": "Fine", "nodes": [{ "name": "Start", "type": "n8n-nodes-base.manualTrigger" }], "connections": {} },
        { "name": "Broken Ghostly", "nodes": [{ "name": "A", "type": "n8n-nodes-base.manualTrigger" }, { "name": "B", "type": "n8n-nodes-base.noOp" }], "connections": { "B": { "main": [[{ "node": "Ghost" }]] } } }
    ]);
    assert_eq!(import(&second.to_string()).unwrap_err(), "Workflow 2 in this n8n file connects node 2 to a node that isn't in it.", "numbered, 1-based, never named");
}

// --- Zapier -----------------------------------------------------------------------------

fn zap(nodes: Value) -> wire::WorkflowDraft {
    only(&json!({ "zaps": [{ "title": "Z", "nodes": nodes }] }))
}

fn step(id: u64, parent: Option<u64>, api: &str, action: &str, type_of: &str, params: Value) -> Value {
    json!({ "id": id, "parent_id": parent, "selected_api": api, "action": action, "type_of": type_of, "params": params })
}

#[test]
fn zapier_triggers_map_only_to_exact_events() {
    let trigger = |api: &str, action: &str, params: Value| zap(json!([step(1, None, api, action, "read", params), step(2, Some(1), "SlackCLIAPI@1", "send_channel_message", "write", json!({}))]));
    let event = |draft: wire::WorkflowDraft| draft.definition.trigger;
    assert_eq!(event(trigger("SlackCLIAPI@1", "new_direct_message", json!({}))), wire::WorkflowTrigger::Event { event: wire::WorkflowEventKind::SlackDirectMessage, repo: None, channel: None, from: None, batch: None });
    assert_eq!(event(trigger("SlackAPI", "mention", json!({}))), wire::WorkflowTrigger::Event { event: wire::WorkflowEventKind::SlackMention, repo: None, channel: None, from: None, batch: None });
    assert_eq!(event(trigger("GitHubCLIAPI@2", "new_pull_request", json!({ "repo": "acme/api" }))), wire::WorkflowTrigger::Event { event: wire::WorkflowEventKind::GithubPullRequestOpened, repo: Some("acme/api".into()), channel: None, from: None, batch: None });
    let review = trigger("GitHubCLIAPI@2", "new_review_request", json!({}));
    assert_eq!(event(review.clone()), wire::WorkflowTrigger::Event { event: wire::WorkflowEventKind::GithubReviewRequested, repo: None, channel: None, from: None, batch: None });
    assert!(!notes(&review).contains("Fill in the repository"), "a review request needs no repository");
    let pr = trigger("GitHubCLIAPI@2", "new_pull_request", json!({ "repo": "not a repo" }));
    assert!(notes(&pr).contains("Fill in the repository"));
    assert_eq!(event(trigger("GoogleMailV2CLIAPI@1", "new_email", json!({ "from": "boss@example.com" }))), wire::WorkflowTrigger::Event { event: wire::WorkflowEventKind::GmailMessageReceived, repo: None, channel: None, from: Some("boss@example.com".into()), batch: None });
    let notion = trigger("NotionCLIAPI@2", "new_database_item", json!({ "database_name": "Ideas" }));
    assert!(matches!(event(notion.clone()), wire::WorkflowTrigger::Event { channel: Some(channel), .. } if channel == "Ideas"));
    assert!(!notes(&notion).contains("Choose the Notion database"));
    assert!(notes(&trigger("NotionCLIAPI@2", "new_database_item", json!({}))).contains("Choose the Notion database"));
    for (api, action, why) in [
        ("WebHookCLIAPI@1", "hook", "(a webhook); webhooks arrive in a later version"),
        ("LinearCLIAPI@1", "updated_issue", "Bridge can't start from the Zapier trigger \"Linear: updated issue\", so"),
        ("SlackCLIAPI@1", "new_message", "Bridge can't start from the Zapier trigger"),
        ("TypeformCLIAPI@1", "new_entry", "Bridge can't start from the Zapier trigger \"Typeform: new entry\""),
    ] {
        let draft = trigger(api, action, json!({}));
        assert_eq!(draft.definition.trigger, wire::WorkflowTrigger::Manual, "{api}");
        assert!(notes(&draft).contains(why), "{api}: {}", notes(&draft));
    }
    let mut paused = step(1, None, "SlackCLIAPI@1", "new_mention", "read", json!({}));
    paused["paused"] = json!(true);
    let draft = zap(json!([paused]));
    assert!(notes(&draft).contains("because it is turned off"));
}

#[test]
fn zapier_schedules_become_cron_in_the_persons_timezone() {
    let schedule = |action: &str, params: Value| {
        let draft = zap(json!([step(1, None, "ScheduleCLIAPI@1", action, "read", params)]));
        (cron_of(&draft), notes(&draft))
    };
    let (cron, notes_text) = schedule("every_day", json!({ "time_of_day": "9:30pm", "trigger_on_weekends": false }));
    assert_eq!(cron, Some("30 21 * * 1-5".into()));
    assert!(notes_text.contains("Zapier exports don't say which timezone"));
    assert_eq!(schedule("every_day", json!({})).0, Some("0 9 * * *".into()));
    assert_eq!(schedule("every_day", json!({ "time_of_day": "12am" })).0, Some("0 0 * * *".into()));
    assert_eq!(schedule("every_day", json!({ "time_of_day": "12pm", "trigger_on_weekends": "no" })).0, Some("0 12 * * 1-5".into()));
    assert_eq!(schedule("every_day", json!({ "time_of_day": "07:05", "trigger_on_weekends": "yes" })).0, Some("5 7 * * *".into()));
    assert_eq!(schedule("every_day", json!({ "time_of_day": "11am", "trigger_on_weekends": "false" })).0, Some("0 11 * * 1-5".into()));
    assert_eq!(schedule("every_hour", json!({})).0, Some("0 * * * *".into()));
    assert_eq!(schedule("every_hour", json!({ "minute": "15", "trigger_on_weekends": false })).0, Some("15 * * * 1-5".into()));
    assert_eq!(schedule("every_week", json!({ "day_of_week": "fri", "time_of_day": "17:00" })).0, Some("0 17 * * 5".into()));
    assert_eq!(schedule("every_week", json!({ "day_of_week": 0 })).0, Some("0 9 * * 0".into()));
    assert_eq!(schedule("every_week", json!({ "day_of_week": "Sunday" })).0, Some("0 9 * * 0".into()));
    assert_eq!(schedule("every_week", json!({})).0, Some("0 9 * * 1".into()));
    assert_eq!(schedule("every_month", json!({ "day_of_month": 15, "time_of_day": "8am" })).0, Some("0 8 15 * *".into()));
    assert_eq!(schedule("every_month", json!({})).0, Some("0 9 1 * *".into()));
    for (action, params, why) in [
        ("every_minute", json!({}), "doesn't know that kind of schedule"),
        ("every_hour", json!({ "minute": 60 }), "its minute isn't a plain number"),
        ("every_day", json!({ "time_of_day": "13pm" }), "its time of day"),
        ("every_day", json!({ "time_of_day": "0am" }), "its time of day"),
        ("every_day", json!({ "time_of_day": "24:00" }), "its time of day"),
        ("every_day", json!({ "time_of_day": "9:60" }), "its time of day"),
        ("every_day", json!({ "time_of_day": 9 }), "its time of day"),
        ("every_week", json!({ "day_of_week": "someday" }), "its day of the week"),
        ("every_week", json!({ "day_of_week": 7 }), "its day of the week"),
        ("every_week", json!({ "time_of_day": "x" }), "its time of day"),
        ("every_month", json!({ "day_of_month": 0 }), "its day of the month"),
        ("every_month", json!({ "time_of_day": "x" }), "its time of day"),
    ] {
        let (cron, text) = schedule(action, params.clone());
        assert_eq!(cron, None, "{action} {params}");
        assert!(text.contains(why), "{action} {params}: {text}");
    }
}

#[test]
fn zapier_steps_follow_parents_and_filters() {
    let draft = zap(json!({
        "3": step(3, Some(2), "SlackCLIAPI@1", "send_channel_message", "write", json!({ "channel": "C0123ABCDE" })),
        "1": step(1, None, "SlackCLIAPI@1", "new_mention", "read", json!({})),
        "2": step(2, Some(1), "FilterCLIAPI@1", "filter", "filter", json!({ "filter_criteria": [[{ "key": "text", "match": "text_contains", "value": "urgent" }, { "key": "{{1.user}}", "match": "exists" }], [{ "key": "{{1__score}}", "match": "number_gt", "value": 5 }]] })),
        "10": step(10, Some(2), "GitHubCLIAPI@1", "list_issues", "", json!({ "repo": "acme/api" }))
    }));
    let text = instructions(&draft);
    assert!(text.contains("Only if (text contains \"urgent\" and user exists) or score is more than 5: Send channel message in Slack."), "{text}");
    assert!(text.contains("List issues in GitHub acme/api."), "{text}");
    assert!(draft.definition.steps[0].instructions.contains("Send channel message"), "children run in id order: 3 before 10");
    assert_eq!(draft.definition.grants[1], wire::WorkflowGrant { server: "claude.ai GitHub".into(), read: true, write: wire::WorkflowWriteAccess::Never }, "no type_of: the verb decides");
    for criteria in [json!([[{ "key": "{{x__y}}", "match": "exists" }]]), json!([[]]), json!([[{ "key": "a", "match": "text_exact", "value": "{{2__b}}" }]]), json!([[{ "key": "a", "match": "text_exact" }]]), json!("x"), json!([])] {
        let draft = zap(json!([step(1, None, "SlackCLIAPI@1", "new_mention", "read", json!({})), step(2, Some(1), "FilterCLIAPI@1", "filter", "filter", json!({ "filter_criteria": criteria })), step(3, Some(2), "SlackCLIAPI@1", "send_channel_message", "write", json!({}))]));
        assert!(instructions(&draft).contains("Only if the \"Filter by Zapier: filter\" condition holds:"), "{criteria}: {}", instructions(&draft));
        assert!(notes(&draft).contains("couldn't read the condition"), "{criteria}");
    }
}

#[test]
fn zapier_oddities_are_named_or_refused() {
    let no_trigger = zap(json!([step(1, None, "SlackCLIAPI@1", "send_channel_message", "write", json!({ "channel": "#ops" }))]));
    assert_eq!(no_trigger.definition.trigger, wire::WorkflowTrigger::Manual);
    assert!(notes(&no_trigger).contains("This Zap has no trigger"));
    assert!(instructions(&no_trigger).contains("Send channel message in Slack #ops."));
    let two_roots = zap(json!([step(1, None, "SlackCLIAPI@1", "new_mention", "read", json!({})), step(2, None, "GitHubCLIAPI@1", "new_issue", "read", json!({ "repo": "a/b" })), step(3, Some(2), "SlackCLIAPI@1", "send_channel_message", "write", json!({}))]));
    assert!(notes(&two_roots).contains("so \"GitHub: new issue\" was left out"));
    assert_eq!(two_roots.definition.steps.len(), 1);
    let mut paused = step(2, Some(1), "SlackCLIAPI@1", "send_channel_message", "write", json!({}));
    paused["paused"] = json!(true);
    paused["title"] = json!("Old post");
    let off = zap(json!([step(1, None, "SlackCLIAPI@1", "new_mention", "read", json!({})), paused, step(3, Some(2), "LinearCLIAPI@1", "create_issue", "write", json!({}))]));
    assert!(notes(&off).contains("\"Old post\" is turned off in Zapier"));
    assert!(instructions(&off).contains("Create issue in Linear"), "steps after a paused one still translate");
    let unknown = zap(json!([step(1, None, "SlackCLIAPI@1", "new_mention", "read", json!({})), step(2, Some(1), "AirtableCLIAPI@1", "", "write", json!({})), step(3, Some(1), "", "", "write", json!({}))]));
    assert!(notes(&unknown).contains("\"step 2 (Airtable)\" (Airtable) has no Bridge equivalent"), "{}", notes(&unknown));
    assert!(notes(&unknown).contains("\"step 3 (an unknown app)\" (an unknown app)"), "{}", notes(&unknown));
    let duplicate = json!({ "zaps": [{ "title": "Dup", "nodes": [step(1, None, "SlackCLIAPI@1", "new_mention", "read", json!({})), step(1, None, "SlackCLIAPI@1", "new_mention", "read", json!({}))] }] });
    assert_eq!(import(&duplicate.to_string()).unwrap_err(), "Zap 1 in this file has two steps with the same id.");
    let string_ids = zap(json!([{ "id": "b", "parent_id": "a", "selected_api": "SlackCLIAPI@1", "action": "send_channel_message", "type_of": "write" }, { "id": "a", "selected_api": "SlackCLIAPI@1", "action": "new_mention", "type_of": "read" }]));
    assert_eq!(string_ids.definition.steps.len(), 1);
    let fallback_ids = zap(json!([{ "selected_api": "SlackCLIAPI@1", "action": "new_mention", "type_of": "read" }, { "parent_id": 1, "selected_api": "SlackCLIAPI@1", "action": "send_channel_message", "type_of": "write" }]));
    assert_eq!(fallback_ids.definition.steps.len(), 1, "an array step without an id is numbered by position");
    let named = only(&json!({ "zaps": [{ "name": "By name", "nodes": [step(1, None, "SlackCLIAPI@1", "new_mention", "read", json!({}))] }] }));
    assert_eq!(named.definition.name, "By name");
}

#[test]
fn zapier_paths_split_into_conditional_steps() {
    let draft = zap(json!([
        step(1, None, "SlackCLIAPI@1", "new_mention", "read", json!({})),
        step(2, Some(1), "BranchingCLIAPI@1", "branch", "write", json!({})),
        { "id": 3, "parent_id": 2, "selected_api": "BranchingCLIAPI@1", "action": "path", "type_of": "filter", "title": "Urgent", "params": { "filter_criteria": [[{ "key": "text", "match": "text_starts_with", "value": "!" }]] } },
        step(4, Some(3), "SlackCLIAPI@1", "send_channel_message", "write", json!({ "channel": "urgent" })),
        { "id": 5, "parent_id": 2, "selected_api": "BranchingCLIAPI@1", "action": "path", "type_of": "filter", "title": "Rest", "params": { "filter_criteria": [[{ "key": "text", "match": "text_ends_with", "value": "?" }]] } },
        step(6, Some(5), "LinearCLIAPI@1", "create_issue", "write", json!({}))
    ]));
    let text = instructions(&draft);
    assert!(text.contains("Only if text starts with \"!\": Send channel message in Slack #urgent."), "{text}");
    assert!(text.contains("Only if text ends with \"?\": Create issue in Linear."), "{text}");
    assert!(!notes(&draft).contains("Paths by Zapier"), "Paths is structure, not a step");
}

// --- notes ------------------------------------------------------------------------------

#[test]
fn notes_and_names_are_bounded() {
    let long = "n".repeat(500);
    let draft = only(&chain(vec![json!({ "name": long, "type": "n8n-nodes-base.code" })]));
    assert!(draft.notes.iter().all(|note| note.chars().count() <= MAX_NOTE_CHARS));
    assert!(notes(&draft).contains(&format!("\"{}…\"", "n".repeat(MAX_LABEL_CHARS - 1))));
    let titled = only(&json!({ "name": "t".repeat(300), "nodes": [{ "name": "Start", "type": "n8n-nodes-base.manualTrigger" }], "connections": {} }));
    assert_eq!(titled.definition.name.chars().count(), workflows::MAX_NAME_CHARS);
    let result = import(&json!({ "name": "t".repeat(300), "nodes": [{ "name": "Start", "type": "n8n-nodes-base.manualTrigger" }], "connections": {} }).to_string()).unwrap();
    assert_eq!(result.drafts[0].source_name.chars().count(), MAX_SOURCE_NAME_CHARS);
    let blank = only(&json!({ "name": "   ", "nodes": [{ "name": "Start", "type": "n8n-nodes-base.manualTrigger" }], "connections": {} }));
    assert_eq!(blank.definition.name, "Untitled n8n workflow");
    let control = only(&chain(vec![json!({ "name": "line\nbreak", "type": "n8n-nodes-base.code" })]));
    assert!(notes(&control).contains("\"line break\" (Code)"));
}

#[test]
fn helpers_accept_only_plain_values() {
    assert_eq!(plain_text(Some(&json!(" eng "))), Some("eng".into()));
    assert_eq!(plain_text(Some(&json!("="))), None);
    assert_eq!(plain_text(Some(&json!("a {{ b }}"))), None);
    assert_eq!(plain_text(Some(&json!("a\nb"))), None);
    assert_eq!(plain_text(Some(&json!(""))), None);
    assert_eq!(plain_text(Some(&json!(3))), None);
    assert_eq!(plain_text(Some(&json!("x".repeat(80)))), Some("x".repeat(80)));
    assert_eq!(plain_text(Some(&json!("x".repeat(81)))), None);
    assert_eq!(identifier(Some(&json!("getAll"))), Some("getAll".into()));
    assert_eq!(identifier(Some(&json!("get_all2"))), Some("get_all2".into()));
    assert_eq!(identifier(Some(&json!("2get"))), None);
    assert_eq!(identifier(Some(&json!("get-all"))), None);
    assert_eq!(identifier(Some(&json!(""))), None);
    assert_eq!(identifier(Some(&json!("a".repeat(40)))), Some("a".repeat(40)));
    assert_eq!(identifier(Some(&json!("a".repeat(41)))), None);
    assert_eq!(phrase("", None), "Use");
    assert_eq!(phrase("getAll", Some("issue")), "Get all issue");
    assert_eq!(phrase("send_message", Some("message")), "Send message");
    assert_eq!(and_also(None, None), None);
    assert_eq!(and_also(Some("a"), None), Some("a".into()));
    assert_eq!(and_also(None, Some("b".into())), Some("b".into()));
    assert_eq!(and_also(Some("a"), Some("b".into())), Some("a and b".into()));
}

#[test]
fn condition_and_setting_helpers_group_and_classify() {
    assert_eq!(and_also(Some("a or b"), Some("c".into())), Some("(a or b) and c".into()), "an or inside an and is grouped");
    assert_eq!(and_also(Some("a"), Some("b or c".into())), Some("a and (b or c)".into()));
    assert_eq!(any_of(&[]), None, "a start is unconditional");
    assert_eq!(any_of(&[Some("a".into()), None]), None, "one unconditional path wins");
    assert_eq!(any_of(&[Some("a".into()), Some("a".into())]), Some("a".into()));
    assert_eq!(any_of(&[Some("a".into()), Some("b and c".into()), Some("d or e".into())]), Some("a or (b and c) or (d or e)".into()));
    assert!(set(&json!("x")) && set(&json!(0)) && set(&json!(true)) && set(&json!([1])) && set(&json!({ "a": 1 })));
    assert!(!set(&json!(null)) && !set(&json!(false)) && !set(&json!("  ")) && !set(&json!([])) && !set(&json!({})));
    for operand in ["={{ $json.headers.x }}", "Cookie", "QUERY", "authorization", "x_token", "Password", "client_secret", "apiKey", "signature", "credentials"] {
        assert!(sensitive(operand), "{operand}");
    }
    assert!(!sensitive("={{ $json.priority }}"));
    for key in ["token", "auth_header", "Password", "client_secret", "credentials", "api_key", "apiKey", "key"] {
        assert!(credential_setting(key), "{key}");
    }
    for key in ["keyword", "query", "channel", "label", "monkey"] {
        assert!(!credential_setting(key), "{key}");
    }
}

// --- review fixes -----------------------------------------------------------------------

/// The access an n8n node's first action plans to, by version and parameters.
fn n8n_access(kind: &str, version: f64, parameters: Value) -> (Access, String) {
    let file = chain(vec![json!({ "name": "N", "type": format!("n8n-nodes-base.{kind}"), "typeVersion": version, "parameters": parameters })]);
    let (_, plans) = plan_import(&file.to_string()).unwrap();
    let action = &plans[0].actions[0];
    (action.access, action.phrase.clone())
}

#[test]
fn a_default_operation_never_writes_unless_bridge_is_sure_of_it() {
    // Google Sheets 4.x reads by default: a sheet with no operation reads.
    assert_eq!(n8n_access("googleSheets", 4.5, json!({ "resource": "sheet" })), (Access::Read, "Read sheet".into()));
    assert_eq!(n8n_access("googleSheets", 4.0, json!({})).0, Access::Read);
    assert_eq!(n8n_access("googleSheets", 3.0, json!({})).0, Access::Read);
    assert_eq!(n8n_access("googleSheets", 4.7, json!({})).0, Access::Read);
    // Outside the versions checked, or with no certain default, it can't be told.
    for (kind, version) in [("googleSheets", 2.9), ("googleSheets", 4.8), ("googleSheets", 2.0), ("notion", 2.2), ("googleDrive", 3.0), ("gmail", 1.0), ("gmail", 2.3), ("slack", 2.8), ("slack", 0.9), ("github", 1.2), ("linear", 1.2), ("jira", 1.1), ("googleCalendar", 1.5)] {
        assert_eq!(n8n_access(kind, version, json!({})).0, Access::Unknown, "{kind} {version}");
    }
    let slack = catalog::n8n_app("slack").unwrap();
    for version in [f64::NAN, f64::INFINITY, -1.0, 1e9] {
        assert_eq!(slack.n8n_default_operation(version), None, "{version}");
    }
    assert_eq!(slack.n8n_default_operation(2.2999999), Some("post"), "rounded to hundredths");
    // Within them, n8n's own defaults.
    for (kind, version, phrase) in [("slack", 1.0, "Post message"), ("slack", 2.3, "Post message"), ("github", 1.1, "Create issue"), ("gmail", 2.0, "Send message"), ("gmail", 2.1, "Send message"), ("linear", 1.1, "Create issue"), ("jira", 1.0, "Create issue"), ("googleCalendar", 1.3, "Create event"), ("slack", 2.7, "Post message"), ("gmail", 2.2, "Send message"), ("googleCalendar", 1.4, "Create event")] {
        assert_eq!(n8n_access(kind, version, json!({})), (Access::Write, phrase.into()), "{kind} {version}");
    }
    // Another resource with no operation is never a write either.
    assert_eq!(n8n_access("googleSheets", 4.5, json!({ "resource": "spreadsheet" })).0, Access::Unknown);
    // With Google Sheets connected, the sheet node is a read grant, never Ask.
    let mut context = context();
    context.servers.push(wire::WorkflowServerOption { id: "claude.ai Google Sheets".into(), family: "google sheets".into(), connected: Some(true) });
    let file = chain(vec![json!({ "name": "Rows", "type": "n8n-nodes-base.googleSheets", "typeVersion": 4.5, "parameters": { "resource": "sheet" } })]);
    let draft = draft_from_import(&file.to_string(), None, &context).unwrap().drafts.remove(0).draft;
    assert_eq!(draft.definition.grants, vec![wire::WorkflowGrant { server: "claude.ai Google Sheets".into(), read: true, write: wire::WorkflowWriteAccess::Never }]);
    let notion = only(&chain(vec![json!({ "name": "Page", "type": "n8n-nodes-base.notion", "typeVersion": 2.2, "parameters": {} })]));
    assert_eq!(notion.definition.grants, vec![wire::WorkflowGrant { server: "claude.ai Notion".into(), read: true, write: wire::WorkflowWriteAccess::Never }]);
    assert!(notes(&notion).contains("couldn't tell whether \"Page\" changes anything"));
}

#[test]
fn a_condition_on_a_header_or_credential_is_left_out_and_named() {
    let header = branch("if", 2.0, v2(json!([{ "leftValue": "={{ $json.headers.authorization }}", "rightValue": "Bearer demo", "operator": { "operation": "equals" } }]), "and"), 2);
    let text = format!("{}\n{}", instructions(&header), notes(&header));
    assert!(!text.contains("demo") && !text.contains("authorization") && !text.contains("Bearer"), "{text}");
    assert!(instructions(&header).contains("Only if the \"Gate\" condition holds:"));
    assert!(instructions(&header).contains("Only if the \"Gate\" condition does not hold:"));
    assert!(notes(&header).contains("\"Gate\" checks a header, cookie, query string or credential, so Bridge left that condition out"));
    assert!(!notes(&header).contains("couldn't read"), "the specific reason, not the generic one");
    // A sensitive operand beats an unreadable one in the same node.
    let mixed = branch("if", 2.0, v2(json!([{ "leftValue": "={{ $json.items.length > 2 }}", "rightValue": 1, "operator": { "operation": "equals" } }, { "leftValue": "={{ $json.cookie }}", "rightValue": "x", "operator": { "operation": "equals" } }]), "or"), 1);
    assert!(notes(&mixed).contains("checks a header"));
    let right = branch("if", 2.0, v2(json!([{ "leftValue": "={{ $json.user }}", "rightValue": "={{ $json.query.token }}", "operator": { "operation": "equals" } }]), "and"), 1);
    assert!(notes(&right).contains("checks a header"), "an expression on the right is an operand too");
    let literal = branch("if", 2.0, v2(json!([{ "leftValue": "={{ $json.kind }}", "rightValue": "keyboard", "operator": { "operation": "equals" } }]), "and"), 1);
    assert!(instructions(&literal).contains("Only if kind is \"keyboard\":"), "a plain literal references nothing");
    let v1 = branch("if", 1.0, json!({ "conditions": { "string": [{ "value1": "={{ $json.password }}", "value2": "hunter2" }] } }), 1);
    assert!(!instructions(&v1).contains("hunter2") && notes(&v1).contains("checks a header"));
    let rule = json!({ "conditions": { "conditions": [{ "leftValue": "={{ $json.signature }}", "rightValue": "abc", "operator": { "operation": "equals" } }] } });
    let switch = branch("switch", 3.0, json!({ "rules": { "values": [rule] } }), 2);
    assert!(!instructions(&switch).contains("abc") && instructions(&switch).contains("case 1 of \"Gate\" applies") && notes(&switch).contains("checks a header"));
    let filter = |key: &str, value: Value| zap(json!([step(1, None, "SlackCLIAPI@1", "new_mention", "read", json!({})), step(2, Some(1), "FilterCLIAPI@1", "filter", "filter", json!({ "filter_criteria": [[{ "key": key, "match": "text_exact", "value": value }]] })), step(3, Some(2), "SlackCLIAPI@1", "send_channel_message", "write", json!({}))]));
    for (key, value) in [("{{1__headers__authorization}}", json!("Bearer demo")), ("api_key", json!("letmein")), ("text", json!("{{1__token}}"))] {
        let draft = filter(key, value.clone());
        let text = format!("{}\n{}", instructions(&draft), notes(&draft));
        assert!(!text.contains("demo") && !text.contains("letmein") && !text.contains("api_key") && !text.contains("token}}"), "{key}: {text}");
        assert!(notes(&draft).contains("checks a header, cookie, query string or credential"), "{key}");
        assert!(instructions(&draft).contains("Only if the \"Filter by Zapier: filter\" condition holds:"), "{key}");
    }
}

#[test]
fn every_cut_comes_after_the_scrub() {
    // A 40-character key that the 60-character label cut would split, leaving
    // a fragment too short to look like a key.
    let key = "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3hJ5kL7";
    assert!(secrets::scrub(key).1);
    let fragment = &key[..12];
    let name = format!("{} {key}", "w".repeat(40));
    let draft = only(&json!({
        "name": format!("{} {key}", "t".repeat(100)),
        "nodes": [
            { "name": "Start", "type": "n8n-nodes-base.manualTrigger" },
            { "name": name.clone(), "type": "n8n-nodes-base.slack" },
            { "name": format!("{name} code"), "type": "n8n-nodes-base.code" }
        ],
        "connections": { "Start": { "main": [[{ "node": name.clone() }]] }, (name.clone()): { "main": [[{ "node": format!("{name} code") }]] } }
    }));
    let all = serde_json::to_string(&draft).unwrap();
    assert!(!all.contains(fragment), "{all}");
    assert!(notes(&draft).contains("looked like a password or key"), "a hidden label is still noted");
    let result = import(&json!({ "name": format!("{} {key}", "s".repeat(100)), "nodes": [{ "name": "Start", "type": "n8n-nodes-base.manualTrigger" }], "connections": {} }).to_string()).unwrap();
    assert!(!result.drafts[0].source_name.contains(fragment), "{}", result.drafts[0].source_name);
    let named = import(&json!({ "name": format!("{} {key}", "n".repeat(60)), "nodes": [{ "name": "Start", "type": "n8n-nodes-base.manualTrigger" }], "connections": {} }).to_string()).unwrap();
    assert!(!named.drafts[0].draft.definition.name.contains(fragment), "the 80-character name: {}", named.drafts[0].draft.definition.name);
    let titled = zap(json!([step(1, None, "SlackCLIAPI@1", "new_mention", "read", json!({})), { "id": 2, "parent_id": 1, "selected_api": "AirtableCLIAPI@1", "type_of": "write", "title": format!("{} {key}", "z".repeat(30)) }]));
    assert!(!serde_json::to_string(&titled).unwrap().contains(fragment), "a Zapier step title is scrubbed before it is cut");
}

#[test]
fn only_the_chosen_trigger_is_walked_in_a_zap() {
    let draft = zap(json!([
        step(1, None, "SlackCLIAPI@1", "new_mention", "read", json!({})),
        step(2, Some(1), "SlackCLIAPI@1", "send_channel_message", "write", json!({})),
        step(3, None, "GitHubCLIAPI@1", "new_issue", "read", json!({ "repo": "a/b" })),
        { "id": 4, "parent_id": 3, "selected_api": "LinearCLIAPI@1", "action": "create_issue", "type_of": "write", "title": "File it" },
        { "id": 5, "parent_id": 4, "selected_api": "GitHubCLIAPI@1", "action": "find_issue", "type_of": "search", "title": "Look it up" },
        { "id": 6, "selected_api": "NotionCLIAPI@1", "action": "create_page", "type_of": "write", "title": "Loose page" }
    ]));
    assert_eq!(draft.definition.steps.len(), 1);
    assert_eq!(draft.definition.grants, vec![wire::WorkflowGrant { server: "claude.ai Slack".into(), read: false, write: wire::WorkflowWriteAccess::Ask }]);
    let text = notes(&draft);
    assert!(text.contains("\"File it\" starts from another trigger, so it was left out."), "{text}");
    assert!(text.contains("\"Look it up\" starts from another trigger, so it was left out."), "{text}");
    assert!(text.contains("\"Loose page\" isn't connected to the trigger, so it was left out."), "{text}");
}

#[test]
fn nested_zapier_filters_stay_bounded() {
    let mut nodes = vec![step(1, None, "SlackCLIAPI@1", "new_mention", "read", json!({}))];
    for id in 2..=12 {
        nodes.push(step(id, Some(id - 1), "FilterCLIAPI@1", "filter", "filter", json!({ "filter_criteria": [[{ "key": format!("field{id}"), "match": "text_exact", "value": "x".repeat(40) }]] })));
    }
    nodes.push(step(13, Some(12), "SlackCLIAPI@1", "send_channel_message", "write", json!({})));
    let draft = zap(Value::Array(nodes));
    assert!(instructions(&draft).starts_with("Only if the conditions up to \"Filter by Zapier: filter\" hold and "), "{}", instructions(&draft));
    assert!(instructions(&draft).chars().count() < 1_000);
    assert!(notes(&draft).contains("are too long to write out, so the steps under it only say they hold"));
    let huge = zap(json!([step(1, None, "SlackCLIAPI@1", "new_mention", "read", json!({})), step(2, Some(1), "FilterCLIAPI@1", "filter", "filter", json!({ "filter_criteria": (0..20).map(|index| json!([{ "key": format!("f{index}"), "match": "text_exact", "value": "y".repeat(40) }])).collect::<Vec<_>>() })), step(3, Some(2), "SlackCLIAPI@1", "send_channel_message", "write", json!({}))]));
    assert!(notes(&huge).contains("The condition of \"Filter by Zapier: filter\" is too long to write out"), "{}", notes(&huge));
}

#[test]
fn a_step_reached_unconditionally_on_any_path_has_no_condition() {
    let draft = only(&json!({
        "name": "Either way",
        "nodes": [
            { "name": "Start", "type": "n8n-nodes-base.manualTrigger" },
            { "name": "Gate", "type": "n8n-nodes-base.if", "typeVersion": 2, "parameters": v2(json!([{ "leftValue": "={{ $json.x }}", "rightValue": 1, "operator": { "operation": "equals" } }]), "and") },
            { "name": "Post", "type": "n8n-nodes-base.slack" }
        ],
        "connections": { "Start": { "main": [[{ "node": "Gate" }, { "node": "Post" }]] }, "Gate": { "main": [[{ "node": "Post" }]] } }
    }));
    assert_eq!(draft.definition.steps[0].instructions, "Post message in Slack. (In n8n this was \"Post\".)");
    // A lattice of branches stays bounded: past the limit, a placeholder.
    let mut nodes = vec![json!({ "name": "Start", "type": "n8n-nodes-base.manualTrigger" })];
    let mut connections = serde_json::Map::new();
    let mut previous = "Start".to_owned();
    for index in 0..30 {
        let name = format!("Gate {index}");
        nodes.push(json!({ "name": name, "type": "n8n-nodes-base.if", "typeVersion": 2, "parameters": v2(json!([{ "leftValue": format!("={{{{ $json.f{index} }}}}"), "rightValue": index, "operator": { "operation": "equals" } }]), "and") }));
        let ports = if previous == "Start" { json!([[{ "node": name }]]) } else { json!([[{ "node": name }], [{ "node": name }]]) };
        connections.insert(previous.clone(), json!({ "main": ports }));
        previous = name;
    }
    nodes.push(json!({ "name": "Post", "type": "n8n-nodes-base.slack" }));
    connections.insert(previous, json!({ "main": [[{ "node": "Post" }], [{ "node": "Post" }]] }));
    let lattice = only(&json!({ "name": "Lattice", "nodes": nodes, "connections": connections }));
    assert!(lattice.definition.steps[0].instructions.chars().count() < 1_000, "{}", lattice.definition.steps[0].instructions);
    assert!(lattice.definition.steps[0].instructions.contains("the conditions that lead to"));
    assert!(notes(&lattice).contains("are too long to write out"));
}

#[test]
fn trigger_filters_carry_or_say_the_trigger_is_wider() {
    let zap_trigger = |api: &str, action: &str, params: Value| zap(json!([step(1, None, api, action, "read", params), step(2, Some(1), "SlackCLIAPI@1", "send_channel_message", "write", json!({}))]));
    let mention = zap_trigger("SlackCLIAPI@1", "new_mention", json!({ "channel": "#eng" }));
    assert_eq!(mention.definition.trigger, wire::WorkflowTrigger::Event { event: wire::WorkflowEventKind::SlackMention, repo: None, channel: Some("eng".into()), from: None, batch: None });
    assert!(!notes(&mention).contains("trigger is wider"));
    let dm = zap_trigger("SlackCLIAPI@1", "new_direct_message", json!({ "channel": "ops", "token": "xoxb-1" }));
    assert!(matches!(&dm.definition.trigger, wire::WorkflowTrigger::Event { channel: Some(channel), .. } if channel == "ops"));
    assert!(!notes(&dm).contains("trigger is wider"), "a credential is not a filter");
    for (api, action, params) in [
        ("SlackCLIAPI@1", "new_mention", json!({ "channel": "C0123ABCDE" })),
        ("SlackCLIAPI@1", "new_mention", json!({ "keyword": "deploy" })),
        ("GoogleMailV2CLIAPI@1", "new_email", json!({ "from": "a@b.c", "label": "Invoices" })),
        ("GoogleMailV2CLIAPI@1", "new_email", json!({ "from": "{{x}}" })),
        ("GitHubCLIAPI@1", "new_review_request", json!({ "repo": "not a repo" })),
        ("NotionCLIAPI@1", "new_database_item", json!({ "database_name": "Ideas", "status": "Open" })),
    ] {
        let draft = zap_trigger(api, action, params.clone());
        assert!(notes(&draft).contains("only started on some events, and Bridge couldn't carry that filter, so this draft's trigger is wider."), "{api} {params}: {}", notes(&draft));
    }
    let pr = zap_trigger("GitHubCLIAPI@1", "new_pull_request", json!({ "repo": "nope" }));
    assert!(notes(&pr).contains("Fill in the repository") && !notes(&pr).contains("trigger is wider"), "asked for, not widened");
    for parameters in [
        json!({ "trigger": ["app_mention"], "channelId": { "__rl": true, "value": "C0ENG00001", "mode": "id" } }),
        json!({ "trigger": ["app_mention"], "channelId": "={{ $json.channel }}" }),
        json!({ "trigger": ["app_mention"], "options": { "userIds": ["U1"] } }),
    ] {
        assert!(notes(&n8n_trigger("slackTrigger", parameters.clone())).contains("trigger is wider"), "{parameters}");
    }
    for parameters in [json!({ "trigger": ["app_mention"], "watchWorkspace": true, "channelId": "C0ENG00001" }), json!({ "trigger": ["app_mention"], "options": { "resolveIds": true } }), json!({ "trigger": ["app_mention"], "channelId": { "value": "eng", "mode": "name" } })] {
        assert!(!notes(&n8n_trigger("slackTrigger", parameters.clone())).contains("trigger is wider"), "{parameters}");
    }
    assert!(notes(&n8n_trigger("gmailTrigger", json!({ "filters": { "labelIds": ["INBOX"] } }))).contains("trigger is wider"));
    assert!(notes(&n8n_trigger("gmailTrigger", json!({ "filters": { "sender": "={{ $json.x }}" } }))).contains("trigger is wider"));
    assert!(!notes(&n8n_trigger("gmailTrigger", json!({ "filters": { "sender": "a@b.c", "q": "" } }))).contains("trigger is wider"));
}

/// A 500-comparison IF, and 1,000 actions under long conditions and names.
fn oversized_exports() -> Vec<Value> {
    let comparisons: Vec<Value> = (0..500).map(|index| json!({ "leftValue": format!("={{{{ $json.field{index} }}}}"), "rightValue": format!("value number {index}"), "operator": { "operation": "equals" } })).collect();
    let wide_if = json!({
        "name": "Huge condition",
        "nodes": [
            { "name": "Start", "type": "n8n-nodes-base.manualTrigger" },
            { "name": "Gate", "type": "n8n-nodes-base.if", "typeVersion": 2, "parameters": { "conditions": { "conditions": comparisons, "combinator": "and" } } },
            { "name": "Post", "type": "n8n-nodes-base.slack" }
        ],
        "connections": { "Start": { "main": [[{ "node": "Gate" }]] }, "Gate": { "main": [[{ "node": "Post" }], [{ "node": "Post" }]] } }
    });
    vec![wide_if, long_chain(MAX_NODES - 2, 8), long_chain(200, 7)]
}

/// `actions` Slack posts with long names and channels, in a chain under an
/// IF of `comparisons` 40-character comparisons joined by "or".
fn long_chain(actions: usize, comparisons: usize) -> Value {
    let rule = |index: usize| json!({ "leftValue": format!("={{{{ $json.f{index} }}}}"), "rightValue": "x".repeat(40), "operator": { "operation": "equals" } });
    let mut nodes = vec![json!({ "name": "Start", "type": "n8n-nodes-base.manualTrigger" })];
    let mut connections = serde_json::Map::new();
    nodes.push(json!({ "name": "Gate", "type": "n8n-nodes-base.if", "typeVersion": 2, "parameters": { "conditions": { "conditions": (0..comparisons).map(rule).collect::<Vec<_>>(), "combinator": "or" } } }));
    connections.insert("Start".into(), json!({ "main": [[{ "node": "Gate" }]] }));
    let mut previous = "Gate".to_owned();
    for index in 0..actions {
        let name = format!("{index:04} {}", "p".repeat(200));
        nodes.push(json!({ "name": name, "type": "n8n-nodes-base.slack", "parameters": { "channel": "c".repeat(79) } }));
        connections.insert(previous.clone(), json!({ "main": [[{ "node": name }]] }));
        previous = name;
    }
    json!({ "name": "w".repeat(500), "nodes": nodes, "connections": connections })
}

#[test]
fn every_draft_fits_what_a_workflow_may_save() {
    let file = cases();
    for case in &file.cases {
        for draft in import(&read(&case.file)).unwrap().drafts {
            assert_eq!(within_save_limits(&draft.draft.definition), Ok(()), "{}", case.file);
        }
    }
    let [wide_if, many, medium] = <[Value; 3]>::try_from(oversized_exports()).unwrap();
    let shortened = only(&medium);
    assert_eq!(within_save_limits(&shortened.definition), Ok(()));
    assert!(notes(&shortened).contains("so Bridge shortened its conditions. Check when each part applies."), "{}", notes(&shortened));
    assert!(!notes(&shortened).contains("cut it short"));
    assert!(instructions(&shortened).contains("Only if f0 is"), "the condition is shortened, not dropped");
    let wide = only(&wide_if);
    assert_eq!(within_save_limits(&wide.definition), Ok(()));
    assert!(notes(&wide).contains("The condition of \"Gate\" is too long to write out"), "{}", notes(&wide));
    assert!(instructions(&wide).contains("Only if the \"Gate\" condition holds or the \"Gate\" condition does not hold:"), "{}", instructions(&wide));
    assert_eq!(workflows::validate(&wide.definition, &validation(&context())), Ok(()));
    let long = only(&many);
    assert_eq!(within_save_limits(&long.definition), Ok(()));
    assert_eq!(workflows::validate(&long.definition, &validation(&context())), Ok(()), "the oversized draft saves as it is");
    assert!(notes(&long).contains("so Bridge shortened its conditions and cut it short. Finish it before you save."), "{}", notes(&long));
    assert!(long.definition.steps.iter().all(|step| step.instructions.chars().count() <= workflows::MAX_INSTRUCTIONS_CHARS));
}

#[test]
fn the_limits_check_refuses_what_validate_refuses() {
    let long = only(&long_chain(3, 1));
    assert_eq!(within_save_limits(&long.definition), Ok(()));
    let mut broken = long.definition.clone();
    broken.steps[0].instructions = "x".repeat(workflows::MAX_INSTRUCTIONS_CHARS + 1);
    assert!(within_save_limits(&broken).is_err() && workflows::validate(&broken, &validation(&context())).is_err());
    broken.steps[0].instructions = "  ".into();
    assert!(within_save_limits(&broken).is_err());
    let mut named = long.definition.clone();
    named.name = "n".repeat(workflows::MAX_NAME_CHARS + 1);
    assert!(within_save_limits(&named).is_err());
    named.name = " ".into();
    assert!(within_save_limits(&named).is_err());
    let mut result = long.definition.clone();
    result.expected_result = "r".repeat(workflows::MAX_EXPECTED_RESULT_CHARS + 1);
    assert!(within_save_limits(&result).is_err());
    let mut empty = long.definition.clone();
    empty.steps.clear();
    assert!(within_save_limits(&empty).is_err());
    let mut six = long.definition.clone();
    while six.steps.len() <= MAX_STEPS {
        six.steps.push(six.steps[0].clone());
    }
    assert!(within_save_limits(&six).is_err());
    let mut filtered = long.definition.clone();
    filtered.trigger = wire::WorkflowTrigger::Event { event: wire::WorkflowEventKind::SlackMention, repo: None, channel: Some("c".repeat(201)), from: None, batch: None };
    assert!(within_save_limits(&filtered).is_err());
    filtered.trigger = wire::WorkflowTrigger::Event { event: wire::WorkflowEventKind::SlackMention, repo: None, channel: None, from: Some(" ".into()), batch: None };
    assert!(within_save_limits(&filtered).is_err());
    filtered.trigger = wire::WorkflowTrigger::Event { event: wire::WorkflowEventKind::GithubIssueOpened, repo: Some("acme/[hidden]".into()), channel: None, from: None, batch: None };
    assert!(within_save_limits(&filtered).is_err());
}

#[test]
fn a_repository_holding_a_secret_is_left_for_the_person() {
    let draft = n8n_trigger("githubTrigger", json!({ "events": ["issues"], "owner": "acme", "repository": "ghp_abcdefghijklmnopqrstuvwxyz0123" }));
    assert!(matches!(&draft.definition.trigger, wire::WorkflowTrigger::Event { repo: None, .. }), "{:?}", draft.definition.trigger);
    assert!(notes(&draft).contains("looked like a password or key"));
    assert_eq!(within_save_limits(&draft.definition), Ok(()));
}
