//! The `bridge-org` MCP server (#1438): newline-delimited JSON-RPC 2.0 over
//! stdio, run as `bridged --bridge-mcp-org` beside a chat's `bridge` server.
//!
//! It holds no data and no credentials. It reaches the core over the chat's
//! loopback route and token, the same ones `bridge` uses: `GET org/tools` for
//! what to list and `POST org/<tool>` for each call. The core calls Bridge
//! Cloud as the signed-in person, so the cloud's access decides every answer.

use std::io::{BufRead, Write};

use serde_json::{json, Value};

use super::notes_tools::NotesTransport;
use super::server::PROTOCOL_VERSIONS;
use crate::{org_tools, tool_limit};

pub struct OrgServer {
    core: Option<Box<dyn NotesTransport>>,
}

fn reply(id: &Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

fn failure(id: &Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

impl OrgServer {
    /// A server that reaches the core through `core`, or lists nothing without it.
    pub fn new(core: Option<Box<dyn NotesTransport>>) -> Self {
        Self { core }
    }

    /// The core's listing, or nothing when it cannot be asked: a tool that
    /// would only fail is worse than no tool.
    fn listing(&self) -> Value {
        self.core
            .as_ref()
            .and_then(|core| core.get(&format!("{}tools", org_tools::ROUTE_PREFIX)).ok())
            .unwrap_or_else(|| json!({"tools": [], "orgs": []}))
    }

    fn allowed(listing: &Value) -> Vec<String> {
        listing["tools"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
    }

    fn call(&self, name: &str, arguments: &Value) -> Value {
        let Some(core) = &self.core else {
            return json!({"content": [{"type": "text", "text": "Bridge is not reachable from this chat."}], "isError": true});
        };
        match core.post(&format!("{}{name}", org_tools::ROUTE_PREFIX), arguments) {
            Ok(result) => json!({
                "content": [{"type": "text", "text": serde_json::to_string_pretty(&result).unwrap_or_default()}],
                "structuredContent": result,
                "isError": false,
            }),
            Err((_, message)) => json!({"content": [{"type": "text", "text": message}], "isError": true}),
        }
    }

    /// Handle one JSON-RPC message. `None` for notifications.
    pub fn handle(&mut self, message: &Value) -> Option<Value> {
        let Some(object) = message.as_object() else {
            return Some(failure(&Value::Null, -32600, "expected a JSON-RPC request object"));
        };
        let method = object.get("method").and_then(Value::as_str).unwrap_or("");
        let id = object.get("id")?;
        let params = object.get("params").cloned().unwrap_or(Value::Null);
        Some(match method {
            "initialize" => {
                let requested = params["protocolVersion"].as_str().unwrap_or("");
                let version = PROTOCOL_VERSIONS.iter().find(|known| **known == requested).copied().unwrap_or(PROTOCOL_VERSIONS[0]);
                let listing = self.listing();
                let orgs = listing["orgs"].as_array().cloned().unwrap_or_default();
                reply(
                    id,
                    json!({
                        "protocolVersion": version,
                        "capabilities": {"tools": {"listChanged": false}},
                        "serverInfo": {"name": org_tools::SERVER_NAME, "title": "Bridge organization data", "version": env!("CARGO_PKG_VERSION")},
                        "instructions": org_tools::instructions(&orgs),
                    }),
                )
            }
            "ping" => reply(id, json!({})),
            "tools/list" => {
                let allowed = Self::allowed(&self.listing());
                let tools: Vec<Value> = org_tools::definitions()
                    .into_iter()
                    .chain([crate::playbooks::definition()])
                    .chain(crate::org_changes::definitions())
                    .filter(|definition| allowed.iter().any(|name| definition["name"] == json!(name)))
                    .collect();
                reply(id, json!({"tools": tools}))
            }
            "tools/call" => {
                let name = params["name"].as_str().unwrap_or("");
                if !org_tools::TOOLS.contains(&name) && name != crate::playbooks::PROPOSE_TOOL && !crate::org_changes::WRITE_TOOLS.contains(&name) {
                    return Some(failure(id, -32602, &format!("unknown tool \"{name}\"")));
                }
                let arguments = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                reply(id, tool_limit::bound_reply(name, &arguments, self.call(name, &arguments)))
            }
            "resources/list" => reply(id, json!({"resources": []})),
            "resources/templates/list" => reply(id, json!({"resourceTemplates": []})),
            "prompts/list" => reply(id, json!({"prompts": []})),
            _ => failure(id, -32601, &format!("method not found: {method}")),
        })
    }

    /// Serve until EOF.
    pub fn serve(&mut self, input: impl BufRead, mut output: impl Write) -> std::io::Result<()> {
        for line in input.lines() {
            let line = line?;
            if line.trim().is_empty() {
                continue;
            }
            let response = match serde_json::from_str::<Value>(&line) {
                Ok(message) => self.handle(&message),
                Err(_) => Some(failure(&Value::Null, -32700, "parse error")),
            };
            if let Some(response) = response {
                serde_json::to_writer(&mut output, &response)?;
                output.write_all(b"\n")?;
                output.flush()?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    type Calls = Arc<Mutex<Vec<(String, Value)>>>;

    struct FakeCore {
        orgs: Value,
        calls: Calls,
        answer: Result<Value, (u16, String)>,
    }

    impl NotesTransport for FakeCore {
        fn get(&self, path: &str) -> Result<Value, (u16, String)> {
            assert_eq!(path, "org/tools");
            let tools: Vec<&str> = if self.orgs.as_array().is_some_and(|orgs| !orgs.is_empty()) { org_tools::TOOLS.iter().copied().chain([crate::playbooks::PROPOSE_TOOL]).chain(crate::org_changes::WRITE_TOOLS).collect() } else { Vec::new() };
            Ok(json!({"tools": tools, "orgs": self.orgs}))
        }
        fn post(&self, path: &str, body: &Value) -> Result<Value, (u16, String)> {
            self.calls.lock().unwrap().push((path.to_owned(), body.clone()));
            self.answer.clone()
        }
    }

    fn server(orgs: Value, answer: Result<Value, (u16, String)>) -> (OrgServer, Calls) {
        let calls = Calls::default();
        (OrgServer::new(Some(Box::new(FakeCore { orgs, calls: calls.clone(), answer }))), calls)
    }

    fn request(id: u64, method: &str, params: Value) -> Value {
        json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
    }

    fn acme() -> Value {
        json!([{"orgId": "org_0123456789abcdef0123456789abcdef", "name": "Acme", "role": "org_admin"}])
    }

    #[test]
    fn initialize_names_the_server_and_its_organization() {
        let (mut org, _) = server(acme(), Ok(json!({})));
        let answer = org.handle(&request(1, "initialize", json!({"protocolVersion": "2025-06-18"}))).unwrap();
        assert_eq!(answer["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(answer["result"]["serverInfo"]["name"], "bridge-org");
        let instructions = answer["result"]["instructions"].as_str().unwrap();
        assert!(instructions.contains("Organization: Acme") && instructions.contains("read-only"), "{instructions}");
        assert!(org.handle(&json!({"jsonrpc": "2.0", "method": "notifications/initialized"})).is_none());
    }

    #[test]
    fn tools_list_has_every_tool_for_a_person_in_an_organization_and_none_otherwise() {
        let (mut org, _) = server(acme(), Ok(json!({})));
        let listed = org.handle(&request(2, "tools/list", json!({}))).unwrap();
        let names: Vec<&str> = listed["result"]["tools"].as_array().unwrap().iter().map(|tool| tool["name"].as_str().unwrap()).collect();
        assert_eq!(names, org_tools::TOOLS.iter().copied().chain([crate::playbooks::PROPOSE_TOOL]).chain(crate::org_changes::WRITE_TOOLS).collect::<Vec<_>>());
        let (mut alone, _) = server(json!([]), Ok(json!({})));
        assert_eq!(alone.handle(&request(2, "tools/list", json!({}))).unwrap()["result"]["tools"], json!([]));
        let mut unreachable = OrgServer::new(None);
        assert_eq!(unreachable.handle(&request(2, "tools/list", json!({}))).unwrap()["result"]["tools"], json!([]));
    }

    #[test]
    fn tools_call_forwards_to_the_core_and_returns_its_rows() {
        let rows = json!({"columns": ["person_id"], "rows": [["user_ada"]], "row_count": 1, "truncated": false, "scope": {"scope": "self"}});
        let (mut org, calls) = server(acme(), Ok(rows.clone()));
        let arguments = json!({"query": "SELECT person_id FROM v_people"});
        let answer = org.handle(&request(3, "tools/call", json!({"name": "sql_select", "arguments": arguments}))).unwrap();
        assert_eq!(answer["result"]["isError"], false);
        assert_eq!(answer["result"]["structuredContent"], rows);
        assert_eq!(calls.lock().unwrap()[0], ("org/sql_select".to_owned(), arguments));
    }

    #[test]
    fn a_refusal_is_a_tool_error_and_an_unknown_tool_a_protocol_error() {
        let (mut org, calls) = server(acme(), Err((400, "query_refused: query: exactly one statement".into())));
        let refused = org.handle(&request(4, "tools/call", json!({"name": "sql_select", "arguments": {"query": "SELECT 1; SELECT 2"}}))).unwrap();
        assert_eq!(refused["result"]["isError"], true);
        assert_eq!(refused["result"]["content"][0]["text"], "query_refused: query: exactly one statement");
        let unknown = org.handle(&request(5, "tools/call", json!({"name": "notes_create", "arguments": {}}))).unwrap();
        assert_eq!(unknown["error"]["code"], -32602);
        assert_eq!(calls.lock().unwrap().len(), 1, "an unknown tool never reaches the core");
    }

    #[test]
    fn serve_answers_each_line_and_survives_a_bad_one() {
        let (mut org, _) = server(acme(), Ok(json!({})));
        let input = format!("{}\nnot json\n{}\n", request(1, "ping", json!({})), request(2, "tools/list", json!({})));
        let mut output = Vec::new();
        org.serve(input.as_bytes(), &mut output).unwrap();
        let lines: Vec<Value> = String::from_utf8(output).unwrap().lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[1]["error"]["code"], -32700);
        assert!(lines[2]["result"]["tools"].as_array().is_some());
    }
}
