//! A Codex lookup for Everywhere's Ask, which the person allowed at their own
//! risk.
//!
//! Codex has no per-call tool gate (see `briefing_policy`), so Bridge cannot
//! hold a Codex session to read-only connector tools. When the person allows
//! Codex anyway, a lookup still runs with as little as Codex can be given:
//!
//! * only the MCP servers the person switched on. Every other server in the
//!   config Codex reports for the lookup folder is turned off, and so are
//!   apps, plugins, remote plugins and skill-installed servers;
//! * none of Codex's own tools that reach the machine, the web or other
//!   agents ([`TOOLS_OFF`]), and web search disabled;
//! * a read-only sandbox, no approvals, and an ephemeral thread.
//!
//! The launch fails closed unless Codex's own config then shows every one of
//! those switches, and once the thread starts no server outside the scope may
//! offer a tool. Everywhere then reads every item of the turn and stops it on
//! anything else (`everywhere::connectors::CodexObserver`).

use serde_json::{json, Value};

use crate::tool_selection::CODEX_CONNECTOR_FEATURES;

/// Codex's own tools that reach the machine, the web or other agents, and the
/// person's hooks, which run commands. A name an older Codex does not know is
/// harmless: it is still set, and the config read must show it off.
///
/// `code_mode` (tools called from code the model writes) is off, but
/// `code_mode_host` stays on: it hosts the MCP servers' tools themselves, and
/// with it off Codex offers the model none (checked on Codex 0.172).
pub const TOOLS_OFF: &[&str] = &[
    "shell_tool",
    "unified_exec",
    "computer_use",
    "browser_use",
    "browser_use_external",
    "in_app_browser",
    "image_generation",
    "view_image",
    "multi_agent",
    "multi_agent_v2",
    "code_mode",
    "hooks",
    "memories",
    "goals",
    "skill_search",
    "tool_suggest",
    "plugin_sharing",
];

/// Every Codex feature a lookup turns off: apps, the connector features the
/// workflow launch turns off, and [`TOOLS_OFF`].
pub fn features_off() -> impl Iterator<Item = &'static str> {
    std::iter::once("apps").chain(CODEX_CONNECTOR_FEATURES).chain(TOOLS_OFF.iter().copied())
}

const WEB_SEARCH_OFF: &str = "web_search=\"disabled\"";

/// The root `-c` values of a lookup launch: each server of `servers` outside
/// `scope` off, every feature of [`features_off`] off, and web search
/// disabled. Nothing is turned on, and a server in the scope is not named.
pub fn overrides(servers: &[String], scope: &[String]) -> Vec<String> {
    let mut values: Vec<String> =
        servers.iter().filter(|server| !scope.contains(server)).map(|key| format!("mcp_servers.{key}.enabled=false")).collect();
    values.extend(features_off().map(|feature| format!("features.{feature}=false")));
    values.push(WEB_SEARCH_OFF.to_owned());
    values
}

/// What Codex adds to a request beside its tools: notes on permissions, the
/// environment, apps, skills and modes, the project's AGENTS.md, and the rules
/// for running a team of agents.
const NOTES_OFF: &[&str] = &[
    "include_permissions_instructions=false",
    "include_environment_context=false",
    "include_apps_instructions=false",
    "include_collaboration_mode_instructions=false",
    "skills.include_instructions=false",
    "project_doc_max_bytes=0",
    "agents.enabled=false",
    "features.sleep_tool=false",
    "features.deferred_tool_world_state=false",
];

/// The root `-c` values of a text completion: every server of `servers`, every
/// tool a lookup turns off and [`NOTES_OFF`]. They keep the request small; a
/// completion is held to text by its caller, which ends it on any tool.
pub fn text_only(servers: &[String]) -> Vec<String> {
    let mut values = overrides(servers, &[]);
    values.extend(NOTES_OFF.iter().map(|value| (*value).to_owned()));
    values
}

/// Does the launched process's own config show the lookup's switches? Every
/// server outside the scope off, each server in it present and on, every
/// feature of [`features_off`] off, and web search disabled.
pub fn scope_holds(result: &Value, scope: &[String]) -> Result<(), String> {
    let config = result.get("config").and_then(Value::as_object).ok_or("Codex did not report its config")?;
    let servers = config.get("mcp_servers").and_then(Value::as_object);
    for wanted in scope {
        let entry = servers.and_then(|servers| servers.get(wanted)).ok_or_else(|| format!("Codex has no MCP server named `{wanted}`"))?;
        if entry.get("enabled").and_then(Value::as_bool) == Some(false) {
            return Err(format!("Codex's MCP server `{wanted}` is turned off in Codex"));
        }
    }
    for (key, entry) in servers.into_iter().flatten() {
        if !scope.contains(key) && entry.get("enabled").and_then(Value::as_bool) != Some(false) {
            return Err(format!("Codex's MCP server `{key}` is still on"));
        }
    }
    let features = config.get("features");
    for feature in features_off() {
        if features.and_then(|features| features.get(feature)).and_then(Value::as_bool) != Some(false) {
            return Err(format!("Codex's `{feature}` feature is still on"));
        }
    }
    if config.get("web_search").and_then(Value::as_str) != Some("disabled") {
        return Err("Codex's web search is still on".into());
    }
    Ok(())
}

/// The thread a lookup runs on: a read-only sandbox, never an approval, never
/// saved, and the lookup's own instructions.
pub fn thread_params(cwd: &str, model: Option<&str>, instructions: &str) -> Value {
    let mut params = json!({
        "cwd": cwd,
        "approvalPolicy": "never",
        "sandbox": "read-only",
        "ephemeral": true,
        "serviceName": "Bridge",
        "developerInstructions": instructions,
    });
    if let Some(model) = model.map(str::trim).filter(|model| !model.is_empty()) {
        params["model"] = json!(model);
    }
    params
}

/// The servers of an `mcpServerStatus/list` result outside the scope that
/// still offer a tool. A reply Bridge cannot read counts as unsafe.
pub fn outside_scope(result: &Value, scope: &[String]) -> Result<Vec<String>, String> {
    Ok(super::connectors_off::reachable_tools(result)?.into_iter().filter(|server| !scope.contains(server)).collect())
}

/// Bridge's refusal of one request Codex sent during a lookup: an approval is
/// declined, an MCP elicitation is declined, anything else is an error reply.
pub fn decline_frame(request: &Value) -> Value {
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    match request.get("method").and_then(Value::as_str).unwrap_or_default() {
        "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
            json!({ "id": id, "result": { "decision": "decline" } })
        }
        "mcpServer/elicitation/request" => json!({ "id": id, "result": { "action": "decline" } }),
        _ => json!({ "id": id, "error": { "code": -32000, "message": "Bridge declines requests during an Everywhere lookup" } }),
    }
}

/// Answer one request from Codex with [`decline_frame`].
pub fn decline(runtime: &super::CodexRuntime, request: &Value) -> Result<(), crate::BridgeError> {
    super::write_value(&runtime.writer, &decline_frame(request))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(value: Value) -> Value {
        json!({ "config": value, "layers": [] })
    }

    #[test]
    fn a_text_completion_turns_off_every_server_every_tool_and_every_note() {
        let values = text_only(&["github".to_owned(), "linear".to_owned()]);
        for wanted in ["mcp_servers.github.enabled=false", "mcp_servers.linear.enabled=false", "agents.enabled=false", WEB_SEARCH_OFF] {
            assert!(values.iter().any(|value| value == wanted), "{wanted}");
        }
        for feature in features_off() {
            assert!(values.contains(&format!("features.{feature}=false")), "{feature}");
        }
        assert!(NOTES_OFF.iter().all(|note| values.iter().any(|value| value == note)));
    }

    fn all_off(scope_on: &[&str], others_off: &[&str]) -> Value {
        let mut servers = serde_json::Map::new();
        for server in scope_on {
            servers.insert((*server).into(), json!({ "command": "node" }));
        }
        for server in others_off {
            servers.insert((*server).into(), json!({ "command": "node", "enabled": false }));
        }
        let features: serde_json::Map<String, Value> = features_off().map(|feature| (feature.to_owned(), json!(false))).collect();
        json!({ "mcp_servers": servers, "features": features, "web_search": "disabled" })
    }

    #[test]
    fn overrides_turn_off_every_other_server_and_the_builtin_tools() {
        let servers = vec!["playwright".to_owned(), "railway".to_owned(), "node_repl".to_owned()];
        let values = overrides(&servers, &["railway".into()]);
        assert_eq!(&values[..2], ["mcp_servers.playwright.enabled=false", "mcp_servers.node_repl.enabled=false"]);
        assert!(!values.iter().any(|value| value.contains("railway")), "a server in the scope is never named");
        for feature in ["apps", "plugins", "remote_plugin", "skill_mcp_dependency_install", "shell_tool", "unified_exec", "computer_use", "browser_use", "in_app_browser", "hooks"] {
            assert!(values.contains(&format!("features.{feature}=false")), "{feature}");
        }
        assert!(values.contains(&"features.code_mode=false".to_owned()), "the model writes no code");
        assert!(!values.iter().any(|value| value.contains("code_mode_host")), "the host of the MCP tools stays on");
        assert_eq!(values.last().map(String::as_str), Some("web_search=\"disabled\""));
        assert!(values.iter().all(|value| !value.ends_with("=true")), "nothing is turned on");
    }

    #[test]
    fn scope_holds_only_when_codex_reports_every_switch() {
        let scope = vec!["railway".to_owned()];
        assert_eq!(scope_holds(&config(all_off(&["railway"], &["playwright"])), &scope), Ok(()));
        // The scope's server must be there and on.
        assert!(scope_holds(&config(all_off(&[], &["playwright"])), &scope).unwrap_err().contains("no MCP server named `railway`"));
        assert!(scope_holds(&config(all_off(&[], &["railway"])), &scope).unwrap_err().contains("turned off in Codex"));
        // Any other server still on refuses, also one the first read never saw.
        let mut late = all_off(&["railway"], &[]);
        late["mcp_servers"]["late"] = json!({ "url": "https://example.com/mcp" });
        assert!(scope_holds(&config(late), &scope).unwrap_err().contains("`late` is still on"));
        // Each feature must say off; an unset one is on by default.
        for feature in features_off() {
            let mut unset = all_off(&["railway"], &[]);
            unset["features"].as_object_mut().unwrap().remove(feature);
            assert!(scope_holds(&config(unset.clone()), &scope).unwrap_err().contains(feature), "{feature} unset");
            unset["features"][feature] = json!(true);
            assert!(scope_holds(&config(unset), &scope).is_err(), "{feature} on");
        }
        let mut searching = all_off(&["railway"], &[]);
        searching["web_search"] = json!("live");
        assert!(scope_holds(&config(searching), &scope).unwrap_err().contains("web search"));
        assert!(scope_holds(&json!({ "error": "nope" }), &scope).is_err(), "no config, no lookup");
    }

    #[test]
    fn thread_params_are_read_only_ephemeral_and_never_ask() {
        let params = thread_params("/tmp/lookups/codex-scope", Some(" gpt-5.6-luna "), "Answer in JSON.");
        assert_eq!(params["sandbox"], "read-only");
        assert_eq!(params["approvalPolicy"], "never");
        assert_eq!(params["ephemeral"], true);
        assert_eq!(params["model"], "gpt-5.6-luna");
        assert_eq!(params["developerInstructions"], "Answer in JSON.");
        assert!(thread_params("/w", None, "x").get("model").is_none());
    }

    #[test]
    fn a_server_outside_the_scope_that_offers_tools_refuses() {
        let status = json!({ "data": [
            { "name": "railway", "tools": { "list_services": {} } },
            { "name": "playwright", "tools": {} },
            { "name": "codex_apps", "tools": { "gmail_send": {} } }
        ], "nextCursor": null });
        assert_eq!(outside_scope(&status, &["railway".into()]).unwrap(), ["codex_apps"]);
        assert_eq!(outside_scope(&status, &["railway".into(), "codex_apps".into()]).unwrap(), Vec::<String>::new());
        assert!(outside_scope(&json!({ "data": [], "nextCursor": "2" }), &[]).is_err(), "an unread page is unsafe");
    }

    #[test]
    fn declines_answer_each_request_kind() {
        let request = |method: &str| json!({ "id": 7, "method": method, "params": {} });
        assert_eq!(decline_frame(&request("item/commandExecution/requestApproval")), json!({ "id": 7, "result": { "decision": "decline" } }));
        assert_eq!(decline_frame(&request("item/fileChange/requestApproval"))["result"]["decision"], "decline");
        assert_eq!(decline_frame(&request("mcpServer/elicitation/request")), json!({ "id": 7, "result": { "action": "decline" } }));
        for method in ["item/tool/requestUserInput", "item/permissions/requestApproval", "item/tool/call", "execCommandApproval", "something/new"] {
            let frame = decline_frame(&request(method));
            assert_eq!(frame["id"], 7);
            assert!(frame.get("result").is_none() && frame["error"]["message"].as_str().unwrap().contains("declines"), "{method}");
        }
        assert_eq!(decline_frame(&json!({ "id": "a-1", "method": "x" }))["id"], "a-1", "a string id is answered as sent");
    }
}
