//! Importing an n8n or Zapier export never panics, answers the same way twice,
//! never emits a planted secret, and never grants more than the source used.
//!
//! Odd first byte: the rest is the file, as is. Even: the bytes build an n8n
//! or Zapier export from a palette of nodes whose servers and read/write use
//! are known, with canaries planted in every field the import must not read.
#![no_main]

use std::collections::BTreeMap;

use bridge_core::workflow_draft::DraftContext;
use bridge_core::workflow_import::{draft_from_import, within_save_limits};
use bridge_protocol::messages as wire;
use libfuzzer_sys::fuzz_target;
use serde_json::{json, Value};

const CANARY: &str = "CANARYfuzz";

fn context() -> DraftContext {
    let server = |id: &str, family: &str, connected: Option<bool>| wire::WorkflowServerOption { id: id.into(), family: family.into(), connected };
    DraftContext {
        servers: vec![
            server("claude.ai Slack", "slack", Some(true)),
            server("claude.ai GitHub", "github", Some(true)),
            server("claude.ai Linear", "linear", None),
            server("claude.ai Notion", "notion", Some(true)),
            server("claude.ai Gmail", "gmail", Some(false)),
        ],
        timezone: "UTC".into(),
        harness: "claude".into(),
        model: "haiku".into(),
    }
}

/// (n8n type, operation, Zapier api, Zapier action, Zapier type_of, server, writes)
struct Palette {
    n8n: &'static str,
    operation: Option<&'static str>,
    zapier: &'static str,
    action: &'static str,
    type_of: &'static str,
    server: Option<&'static str>,
    write: bool,
}

const PALETTE: &[Palette] = &[
    Palette { n8n: "slack", operation: None, zapier: "SlackCLIAPI@1", action: "send_channel_message", type_of: "write", server: Some("claude.ai Slack"), write: true },
    Palette { n8n: "slack", operation: Some("getAll"), zapier: "SlackCLIAPI@1", action: "find_message", type_of: "search", server: Some("claude.ai Slack"), write: false },
    Palette { n8n: "github", operation: Some("getPullRequests"), zapier: "GitHubCLIAPI@1", action: "find_issue", type_of: "search", server: Some("claude.ai GitHub"), write: false },
    Palette { n8n: "github", operation: None, zapier: "GitHubCLIAPI@1", action: "create_issue", type_of: "write", server: Some("claude.ai GitHub"), write: true },
    Palette { n8n: "linear", operation: Some("create"), zapier: "LinearCLIAPI@1", action: "create_issue", type_of: "write", server: Some("claude.ai Linear"), write: true },
    Palette { n8n: "notion", operation: Some("search"), zapier: "NotionCLIAPI@1", action: "find_page", type_of: "search", server: Some("claude.ai Notion"), write: false },
    Palette { n8n: "gmail", operation: None, zapier: "GoogleMailV2CLIAPI@1", action: "send_email", type_of: "write", server: Some("claude.ai Gmail"), write: true },
    Palette { n8n: "code", operation: None, zapier: "CodeCLIAPI@1", action: "run_javascript", type_of: "write", server: None, write: false },
    Palette { n8n: "httpRequest", operation: None, zapier: "WebHookCLIAPI@1", action: "post", type_of: "write", server: None, write: false },
    Palette { n8n: "if", operation: None, zapier: "FilterCLIAPI@1", action: "filter", type_of: "filter", server: None, write: false },
    Palette { n8n: "switch", operation: None, zapier: "BranchingCLIAPI@1", action: "path", type_of: "filter", server: None, write: false },
    Palette { n8n: "airtable", operation: None, zapier: "AirtableCLIAPI@1", action: "create_record", type_of: "write", server: None, write: false },
];

const TRIGGERS: &[(&str, &str, &str)] = &[
    ("manualTrigger", "ScheduleCLIAPI@1", "every_day"),
    ("scheduleTrigger", "ScheduleCLIAPI@1", "every_week"),
    ("webhook", "WebHookCLIAPI@1", "hook"),
    ("slackTrigger", "SlackCLIAPI@1", "new_mention"),
    ("githubTrigger", "GitHubCLIAPI@1", "new_pull_request"),
    ("gmailTrigger", "GoogleMailV2CLIAPI@1", "new_email"),
    ("notionTrigger", "NotionCLIAPI@1", "new_database_item"),
    ("cron", "ScheduleCLIAPI@1", "every_month"),
];

struct Bytes<'a>(&'a [u8], usize);

impl Bytes<'_> {
    fn next(&mut self) -> u8 {
        let byte = self.0.get(self.1).copied().unwrap_or(0);
        self.1 += 1;
        byte
    }
}

/// A name, sometimes carrying a token the scrubber must hide.
fn name(bytes: &mut Bytes, index: usize) -> String {
    match bytes.next() % 5 {
        0 => format!("Step {index} xoxb-{CANARY}{index:08}-abcdef"),
        1 => format!("ghp_{CANARY}{index:020}"),
        _ => format!("Step {index}"),
    }
}

fn secret_fields(map: &mut serde_json::Map<String, Value>) {
    map.insert("credentials".into(), json!({ "api": { "id": format!("{CANARY}-cred"), "token": format!("{CANARY}-token") } }));
    map.insert("authentication_id".into(), json!(format!("{CANARY}-auth")));
}

fn parameters(bytes: &mut Bytes, operation: Option<&str>) -> Value {
    let mut parameters = serde_json::Map::new();
    if let Some(operation) = operation {
        parameters.insert("operation".into(), json!(operation));
    }
    parameters.insert("headerParameters".into(), json!({ "parameters": [{ "name": "Authorization", "value": format!("Bearer {CANARY}-header") }] }));
    parameters.insert("jsCode".into(), json!(format!("return '{CANARY}-code';")));
    match bytes.next() % 5 {
        3 => {
            // Many comparisons, some on headers or tokens: the draft must
            // still fit the save limits and never copy the header.
            let count = usize::from(bytes.next()) * 4;
            let conditions: Vec<Value> = (0..count)
                .map(|index| {
                    let field = if index % 7 == 3 { format!("headers.authorization{index}") } else { format!("field{index}") };
                    json!({ "leftValue": format!("={{{{ $json.{field} }}}}"), "rightValue": format!("Bearer {CANARY}{index}"), "operator": { "operation": "equals" } })
                })
                .collect();
            parameters.insert("conditions".into(), json!({ "conditions": conditions, "combinator": if count % 2 == 0 { "and" } else { "or" } }));
        }
        0 => {
            parameters.insert("channelId".into(), json!({ "__rl": true, "value": format!("xoxp-{CANARY}0000-abcdefgh"), "mode": "name" }));
        }
        1 => {
            parameters.insert("conditions".into(), json!({ "conditions": [{ "leftValue": "={{ $json.kind }}", "rightValue": format!("sk-{CANARY}000000000000"), "operator": { "operation": "equals" } }] }));
        }
        2 => {
            parameters.insert("rule".into(), json!({ "interval": [{ "field": (["days", "minutes", "weeks", "months", "cronExpression"][usize::from(bytes.next() % 5)]), "triggerAtHour": bytes.next() % 30, "minutesInterval": bytes.next() % 70, "expression": "0 9 * * 1" }] }));
        }
        _ => {}
    }
    Value::Object(parameters)
}

/// Build an export and record, per server, whether it was read and written.
fn build(bytes: &mut Bytes) -> (Value, BTreeMap<&'static str, (bool, bool)>) {
    let zapier = bytes.next() % 2 == 1;
    let count = usize::from(bytes.next() % 12) + 1;
    let mut used: BTreeMap<&'static str, (bool, bool)> = BTreeMap::new();
    let trigger = &TRIGGERS[usize::from(bytes.next()) % TRIGGERS.len()];
    let mut nodes = Vec::new();
    let mut parents = Vec::new();
    for index in 0..count {
        let palette = &PALETTE[usize::from(bytes.next()) % PALETTE.len()];
        let node_name = name(bytes, index);
        let mut map = serde_json::Map::new();
        if index == 0 {
            if zapier {
                map.insert("selected_api".into(), json!(trigger.1));
                map.insert("action".into(), json!(trigger.2));
                map.insert("type_of".into(), json!("read"));
            } else {
                map.insert("type".into(), json!(format!("n8n-nodes-base.{}", trigger.0)));
            }
        } else {
            if let Some(server) = palette.server {
                let entry = used.entry(server).or_default();
                entry.0 |= !palette.write;
                entry.1 |= palette.write;
            }
            if zapier {
                map.insert("selected_api".into(), json!(palette.zapier));
                map.insert("action".into(), json!(palette.action));
                map.insert("type_of".into(), json!(palette.type_of));
            } else {
                map.insert("type".into(), json!(format!("n8n-nodes-base.{}", palette.n8n)));
            }
        }
        map.insert("name".into(), json!(node_name.clone()));
        map.insert("title".into(), json!(node_name));
        map.insert("id".into(), json!(index + 1));
        map.insert(if zapier { "params" } else { "parameters" }.into(), parameters(bytes, if index == 0 { None } else { palette.operation }));
        if bytes.next() % 9 == 0 {
            map.insert(if zapier { "paused" } else { "disabled" }.into(), json!(true));
        }
        secret_fields(&mut map);
        // A parent among earlier nodes keeps it acyclic; a rare later one may loop.
        let parent = if index == 0 { None } else if bytes.next() % 17 == 0 { Some(usize::from(bytes.next()) % count) } else { Some(usize::from(bytes.next()) % index) };
        parents.push(parent);
        nodes.push(Value::Object(map));
    }
    let names: Vec<String> = nodes.iter().map(|node| node["name"].as_str().unwrap_or_default().to_owned()).collect();
    let value = if zapier {
        for (node, parent) in nodes.iter_mut().zip(&parents) {
            node["parent_id"] = parent.map_or(Value::Null, |parent| json!(parent + 1));
        }
        json!({ "zaps": [{ "title": format!("Zap ghp_{CANARY}00000000000000000000"), "nodes": nodes }] })
    } else {
        let mut connections = serde_json::Map::new();
        for (index, parent) in parents.iter().enumerate() {
            if let Some(parent) = parent {
                let entry = connections.entry(names[*parent].clone()).or_insert_with(|| json!({ "main": [[], []] }));
                let port = usize::from(bytes.next() % 2);
                if let Some(targets) = entry["main"][port].as_array_mut() {
                    targets.push(json!({ "node": names[index], "type": "main", "index": 0 }));
                }
            }
        }
        json!({
            "name": "Fuzzed",
            "nodes": nodes,
            "connections": connections,
            "settings": { "timezone": (["Europe/London", "Mars/Base", "DEFAULT"][usize::from(bytes.next() % 3)]) },
            "pinData": { "x": [{ "json": { "token": format!("{CANARY}-pin") } }] },
            "staticData": { "global": { "secret": format!("{CANARY}-static") } },
            "meta": { "instanceId": format!("{CANARY}-meta") }
        })
    };
    (value, used)
}

fn render(result: &Result<wire::WorkflowImportResult, bridge_core::BridgeError>) -> String {
    match result {
        Ok(result) => serde_json::to_string(result).unwrap(),
        Err(error) => error.to_string(),
    }
}

fuzz_target!(|data: &[u8]| {
    let Some((&mode, rest)) = data.split_first() else { return };
    let context = context();
    if mode % 2 == 1 {
        let content = String::from_utf8_lossy(rest);
        let first = draft_from_import(&content, None, &context);
        assert_eq!(render(&first), render(&draft_from_import(&content, None, &context)), "deterministic");
        if let Ok(result) = &first {
            for imported in &result.drafts {
                assert_eq!(within_save_limits(&imported.draft.definition), Ok(()), "every draft fits what a workflow may save");
            }
        }
        return;
    }
    let mut bytes = Bytes(rest, 0);
    let (value, used) = build(&mut bytes);
    let content = value.to_string();
    let result = draft_from_import(&content, None, &context);
    let out = render(&result);
    assert_eq!(out, render(&draft_from_import(&content, None, &context)), "deterministic");
    assert!(!out.contains(CANARY), "a planted secret came out: {out}");
    let Ok(result) = result else { return };
    for imported in &result.drafts {
        let definition = &imported.draft.definition;
        assert!(definition.steps.len() <= 5 && !definition.steps.is_empty());
        assert!(definition.name.chars().count() <= 80);
        assert_eq!(within_save_limits(definition), Ok(()), "every draft fits what a workflow may save: {out}");
        for grant in &definition.grants {
            let Some((read, write)) = used.get(grant.server.as_str()) else { panic!("over-grant: {} was never used: {out}", grant.server) };
            assert!(grant.read || grant.write == wire::WorkflowWriteAccess::Ask, "an empty grant: {out}");
            assert!(!grant.read || *read, "read granted on {} where the source only wrote: {out}", grant.server);
            assert!(grant.write == wire::WorkflowWriteAccess::Never || *write, "write granted on {} where the source only read: {out}", grant.server);
            assert_ne!(grant.server, "claude.ai Gmail", "a disconnected server is never granted");
            let reached = definition.steps.iter().any(|step| step.servers.as_ref().is_none_or(|servers| servers.contains(&grant.server)));
            assert!(reached, "every grant is used by a step: {out}");
        }
        for step in &definition.steps {
            for server in step.servers.iter().flatten() {
                assert!(definition.grants.iter().any(|grant| &grant.server == server), "a step reaches past the grants: {out}");
            }
        }
    }
});
