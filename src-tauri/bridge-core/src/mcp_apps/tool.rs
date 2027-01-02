//! Names the harnesses see for Bridge's own MCP server, and canonical
//! normalization of Bridge MCP tool calls across every harness.

use serde_json::{json, Value};

/// The server's name in every harness's config: Claude calls its tools
/// `mcp__bridge__<tool>`, OpenCode `bridge_<tool>`, Codex reports
/// `server: "bridge"`, and ACP agents report either a prefixed title
/// (`bridge: <tool>`, `bridge/<tool>`, `bridge.<tool>`) or a structured
/// `{ server/ServerName, tool/ToolName, arguments/Arguments }` wrapper.
pub const SERVER_NAME: &str = "bridge";

/// Every Bridge-owned MCP server whose calls are normalized into `data.bridgeMcp`.
/// Longer names come first so prefix matching never mistakes `bridge-org` for `bridge`.
const BRIDGE_SERVERS: [&str; 2] = [crate::org_tools::SERVER_NAME, SERVER_NAME];

/// A Bridge server, its tool, and the arguments when the event carries them.
type BridgeCall = (&'static str, String, Option<Value>);

fn is_bridge_server(server: &str) -> bool {
    BRIDGE_SERVERS.contains(&server)
}

fn is_valid_tool_name(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

fn parsed_object(value: Option<&Value>) -> Option<Value> {
    match value? {
        Value::Object(map) => Some(Value::Object(map.clone())),
        Value::String(text) => match serde_json::from_str::<Value>(text).ok()? {
            Value::Object(map) => Some(Value::Object(map)),
            _ => None,
        },
        _ => None,
    }
}

fn first_str<'a>(obj: &'a serde_json::Map<String, Value>, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|key| obj.get(*key).and_then(Value::as_str))
}

fn first_object(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<Value> {
    keys.iter().find_map(|key| parsed_object(obj.get(*key)))
}

fn explicit_server(obj: &serde_json::Map<String, Value>) -> Option<&str> {
    first_str(obj, &["server", "serverName", "server_name", "ServerName"])
}

fn explicit_tool(obj: &serde_json::Map<String, Value>) -> Option<&str> {
    first_str(obj, &["tool", "toolName", "tool_name", "ToolName"])
}

fn has_command_input(value: Option<&Value>) -> bool {
    parsed_object(value)
        .as_ref()
        .and_then(Value::as_object)
        .is_some_and(|obj| {
            obj.contains_key("CommandLine")
                || obj.contains_key("command")
                || obj.contains_key("commandLine")
        })
}

/// Extract `(server, tool, arguments)` from a structured MCP call object (or
/// JSON-encoded string) such as `{ server: "bridge", tool: "html_render", arguments: {...} }`
/// or `{ ServerName: "bridge", ToolName: "html_render", Arguments: {...} }`.
fn from_structured_wrapper(value: Option<&Value>) -> Option<BridgeCall> {
    let parsed = parsed_object(value)?;
    let obj = parsed.as_object()?;
    if obj.contains_key("CommandLine")
        || obj.contains_key("command")
        || obj.contains_key("commandLine")
    {
        return None;
    }
    let server = explicit_server(obj)?;
    let canonical_server = BRIDGE_SERVERS.into_iter().find(|&known| known == server)?;
    let tool = explicit_tool(obj)?;
    if !is_valid_tool_name(tool) {
        return None;
    }
    let arguments = first_object(obj, &["arguments", "Arguments", "args", "input"]);
    Some((canonical_server, tool.to_owned(), arguments))
}

/// Whether the value is a call to somebody else's server. It takes a server and
/// a tool: a Bridge tool may have a `server` argument of its own.
fn names_other_server(value: Option<&Value>) -> bool {
    parsed_object(value)
        .as_ref()
        .and_then(Value::as_object)
        .filter(|obj| explicit_tool(obj).is_some())
        .and_then(explicit_server)
        .is_some_and(|server| !is_bridge_server(server))
}

/// Parse an ACP tool title naming a Bridge server and tool, e.g.
/// `bridge: html_render`, `bridge-org: team_create`, `bridge/apps_draft`,
/// `bridge.outgoing_draft`, `mcp__bridge__html_render`, or `bridge_notes_share`.
fn parse_acp_title(title: &str) -> Option<(&'static str, String)> {
    let trimmed = title.trim();
    let rest = trimmed.strip_prefix("mcp__").unwrap_or(trimmed);
    for server in BRIDGE_SERVERS {
        let Some(after_server) = rest.strip_prefix(server) else {
            continue;
        };
        let tool = if let Some(stripped) = after_server.strip_prefix("__") {
            stripped
        } else if let Some(stripped) = after_server.strip_prefix('_') {
            stripped
        } else {
            let sep_trimmed = after_server.trim_start();
            let Some(after_sep) = sep_trimmed
                .strip_prefix(':')
                .or_else(|| sep_trimmed.strip_prefix('/'))
                .or_else(|| sep_trimmed.strip_prefix('.'))
            else {
                continue;
            };
            after_sep.trim_start()
        };
        if is_valid_tool_name(tool) {
            return Some((server, tool.to_owned()));
        }
    }
    None
}

/// Claude: `name: "mcp__<server>__<tool>"`, arguments on `input`.
fn from_claude_name(obj: &serde_json::Map<String, Value>) -> Option<BridgeCall> {
    let name = obj.get("name").and_then(Value::as_str)?;
    BRIDGE_SERVERS.into_iter().find_map(|server| {
        let tool = name.strip_prefix(&format!("mcp__{server}__"))?;
        is_valid_tool_name(tool).then(|| (server, tool.to_owned(), parsed_object(obj.get("input"))))
    })
}

/// `OpenCode`: `tool: "<server>_<tool>"`, arguments on `state.input` or `input`.
fn from_opencode_tool(obj: &serde_json::Map<String, Value>) -> Option<BridgeCall> {
    let name = obj.get("tool").and_then(Value::as_str)?;
    let (server, tool) = BRIDGE_SERVERS.into_iter().find_map(|server| {
        let tool = name.strip_prefix(&format!("{server}_"))?;
        is_valid_tool_name(tool).then(|| (server, tool.to_owned()))
    })?;
    let arguments = parsed_object(obj.get("state").and_then(|state| state.get("input")))
        .or_else(|| parsed_object(obj.get("input")));
    Some((server, tool, arguments))
}

/// An ACP frame whose title names the server, such as Cursor's `bridge: apps_draft`.
fn from_acp_title(
    title: Option<&str>,
    obj: &serde_json::Map<String, Value>,
    raw_inputs: &[Option<&Value>],
) -> Option<BridgeCall> {
    let update = obj.get("update").and_then(Value::as_object);
    if update.is_none() && obj.get("sessionUpdate").and_then(Value::as_str).is_none() {
        return None;
    }
    if raw_inputs
        .iter()
        .any(|raw| has_command_input(*raw) || names_other_server(*raw))
    {
        return None;
    }
    let titles = [
        title,
        obj.get("title").and_then(Value::as_str),
        update.and_then(|u| u.get("title")).and_then(Value::as_str),
    ];
    let (server, tool) = titles.into_iter().flatten().find_map(parse_acp_title)?;
    let arguments = raw_inputs.iter().copied().find_map(parsed_object);
    Some((server, tool, arguments))
}

/// Extract canonical `bridgeMcp` metadata for a tool event from any harness.
///
/// Returns `None` when the event is not a Bridge MCP call or already carries
/// canonical `data.bridgeMcp`.
pub fn canonical_call(title: Option<&str>, data: &Value) -> Option<Value> {
    let obj = data.as_object()?;
    if let Some(existing) = obj.get("bridgeMcp").and_then(Value::as_object) {
        if existing
            .get("server")
            .and_then(Value::as_str)
            .is_some_and(is_bridge_server)
            && existing
                .get("tool")
                .and_then(Value::as_str)
                .is_some_and(is_valid_tool_name)
        {
            return None;
        }
    }

    // Never classify shell commands or calls explicitly naming another server
    // via loose prefix or title fallbacks.
    if has_command_input(Some(data)) || names_other_server(Some(data)) {
        return None;
    }

    let update = obj.get("update").and_then(Value::as_object);
    let inner_update = update
        .and_then(|u| u.get("update"))
        .and_then(Value::as_object);
    let raw_inputs = [
        obj.get("rawInput"),
        update.and_then(|u| u.get("rawInput")),
        inner_update.and_then(|u| u.get("rawInput")),
    ];

    let (server, tool, arguments) = from_claude_name(obj)
        // Codex, and any structured call at the root (`server` + `tool`).
        .or_else(|| from_structured_wrapper(Some(data)))
        .or_else(|| from_opencode_tool(obj))
        // An MCP wrapper inside ACP `rawInput`, such as Antigravity's
        // `{ ServerName: "bridge", ToolName: "html_render", Arguments: {...} }`.
        .or_else(|| raw_inputs.into_iter().find_map(from_structured_wrapper))
        .or_else(|| from_acp_title(title, obj, &raw_inputs))?;

    let mut canonical = serde_json::Map::new();
    canonical.insert("server".to_owned(), json!(server));
    canonical.insert("tool".to_owned(), json!(tool));
    if let Some(args) = arguments {
        canonical.insert("arguments".to_owned(), args);
    }
    Some(Value::Object(canonical))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_claude_codex_and_opencode_calls() {
        let page = json!({"html": "<p>hi</p>", "title": "Chart", "height": 200});

        // Claude (`bridge` and `bridge-org`)
        assert_eq!(
            canonical_call(None, &json!({"name": "mcp__bridge__html_render", "input": page})),
            Some(json!({"server": "bridge", "tool": "html_render", "arguments": page}))
        );
        assert_eq!(
            canonical_call(None, &json!({"name": "mcp__bridge-org__team_create", "input": {"name": "Eng"}})),
            Some(json!({"server": "bridge-org", "tool": "team_create", "arguments": {"name": "Eng"}}))
        );
        // Codex
        assert_eq!(
            canonical_call(
                None,
                &json!({"type": "mcpToolCall", "server": "bridge", "tool": "html_render", "arguments": page.to_string()})
            ),
            Some(json!({"server": "bridge", "tool": "html_render", "arguments": page}))
        );
        assert_eq!(
            canonical_call(
                None,
                &json!({"type": "mcpToolCall", "server": "bridge-org", "tool": "team_create", "arguments": {"name": "Eng"}})
            ),
            Some(json!({"server": "bridge-org", "tool": "team_create", "arguments": {"name": "Eng"}}))
        );
        // OpenCode
        assert_eq!(
            canonical_call(None, &json!({"tool": "bridge_html_render", "state": {"input": page}})),
            Some(json!({"server": "bridge", "tool": "html_render", "arguments": page}))
        );
        assert_eq!(
            canonical_call(None, &json!({"tool": "bridge-org_team_create", "state": {"input": {"name": "Eng"}}})),
            Some(json!({"server": "bridge-org", "tool": "team_create", "arguments": {"name": "Eng"}}))
        );
    }

    #[test]
    fn recognizes_acp_calls() {
        let page = json!({"html": "<p>hi</p>", "title": "Chart", "height": 200});

        // Antigravity ACP (started + completed)
        assert_eq!(
            canonical_call(
                Some("MCP Tool html_render"),
                &json!({"kind": "execute", "update": {"sessionUpdate": "tool_call", "rawInput": {"ServerName": "bridge", "ToolName": "html_render", "Arguments": page}}})
            ),
            Some(json!({"server": "bridge", "tool": "html_render", "arguments": page}))
        );
        assert_eq!(
            canonical_call(
                Some("MCP Tool html_render"),
                &json!({"sessionUpdate": "tool_call_update", "rawInput": {"ServerName": "bridge", "ToolName": "html_render", "Arguments": page}})
            ),
            Some(json!({"server": "bridge", "tool": "html_render", "arguments": page}))
        );
        assert_eq!(
            canonical_call(
                Some("MCP Tool team_create"),
                &json!({"sessionUpdate": "tool_call_update", "rawInput": {"ServerName": "bridge-org", "ToolName": "team_create", "Arguments": {"name": "Eng"}}})
            ),
            Some(json!({"server": "bridge-org", "tool": "team_create", "arguments": {"name": "Eng"}}))
        );
        // Cursor ACP
        assert_eq!(
            canonical_call(
                Some("bridge: apps_draft"),
                &json!({"kind": "other", "update": {"sessionUpdate": "tool_call", "rawInput": {"name": "Spend"}}})
            ),
            Some(json!({"server": "bridge", "tool": "apps_draft", "arguments": {"name": "Spend"}}))
        );
        assert_eq!(
            canonical_call(
                Some("bridge-org: team_create"),
                &json!({"kind": "other", "update": {"sessionUpdate": "tool_call", "rawInput": {"name": "Eng"}}})
            ),
            Some(json!({"server": "bridge-org", "tool": "team_create", "arguments": {"name": "Eng"}}))
        );
        // A `server` argument is the tool's own, not the server it ran on
        let draft = json!({"name": "Inbox", "server": "slack", "html": "<p>hi</p>"});
        assert_eq!(
            canonical_call(
                Some("bridge: apps_draft"),
                &json!({"kind": "other", "update": {"sessionUpdate": "tool_call", "rawInput": draft}})
            ),
            Some(json!({"server": "bridge", "tool": "apps_draft", "arguments": draft}))
        );
        // Future generic MCP wrapper (camelCase / snake_case)
        assert_eq!(
            canonical_call(
                None,
                &json!({"rawInput": {"server_name": "bridge", "tool_name": "outgoing_draft", "args": {"to": "a"}}})
            ),
            Some(json!({"server": "bridge", "tool": "outgoing_draft", "arguments": {"to": "a"}}))
        );
    }

    #[test]
    fn rejects_other_servers_and_shell_commands() {
        let page = json!({"html": "<p>hi</p>", "title": "Chart", "height": 200});

        // Including calls that would fall through from one shape to another
        assert_eq!(
            canonical_call(None, &json!({"name": "mcp__other__html_render", "input": page})),
            None
        );
        assert_eq!(
            canonical_call(
                None,
                &json!({"type": "mcpToolCall", "server": "other", "tool": "bridge_html_render", "arguments": page})
            ),
            None
        );
        assert_eq!(
            canonical_call(
                Some("MCP Tool html_render"),
                &json!({"rawInput": {"ServerName": "other", "ToolName": "html_render", "Arguments": page}})
            ),
            None
        );
        assert_eq!(
            canonical_call(
                Some("bridge: html_render"),
                &json!({"update": {"sessionUpdate": "tool_call", "rawInput": {"ServerName": "other", "ToolName": "html_render"}}})
            ),
            None
        );
        assert_eq!(
            canonical_call(
                Some("bridge: html_render"),
                &json!({"update": {"sessionUpdate": "tool_call", "rawInput": {"CommandLine": "echo hi"}}})
            ),
            None
        );
        assert_eq!(
            canonical_call(Some("railway: apps_draft"), &json!({"update": {}})),
            None
        );
        assert_eq!(
            canonical_call(
                Some("Run apps_draft"),
                &json!({"update": {}, "rawInput": {"CommandLine": "echo hi", "ServerName": "bridge", "ToolName": "apps_draft"}})
            ),
            None
        );
    }
}
