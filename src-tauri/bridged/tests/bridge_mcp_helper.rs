//! `bridged --bridge-mcp-visualize` is the stdio `bridge` MCP server chat
//! harnesses spawn. It must answer over stdio and exit cleanly on EOF, without touching
//! a data directory.

use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

use serde_json::{json, Value};

#[test]
fn bridged_helper_flag_serves_stdio() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_bridged"))
        .arg("--bridge-mcp-visualize")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("bridged spawns");
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut ask = |message: Value| -> Value {
        writeln!(stdin, "{message}").unwrap();
        stdin.flush().unwrap();
        let mut line = String::new();
        stdout.read_line(&mut line).unwrap();
        serde_json::from_str(&line).expect("one JSON response per line")
    };

    let init = ask(
        json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "test", "version": "0"}}}),
    );
    assert_eq!(init["result"]["serverInfo"]["name"], "bridge");
    let tools = ask(json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}));
    let names: Vec<&str> = tools["result"]["tools"].as_array().unwrap().iter().map(|tool| tool["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["html_preview", "html_render"]);
    let call = ask(
        json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "html_render", "arguments": {
            "html": "<!doctype html><svg width=\"120\" height=\"40\"><rect width=\"60\" height=\"40\" fill=\"var(--chart-1)\"/></svg>",
            "title": "Spend",
            "height": 56
        }}}),
    );
    assert_eq!(call["result"]["isError"], false, "{call}");
    let gone = ask(json!({"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "visualize", "arguments": {}}}));
    assert_eq!(gone["error"]["code"], -32602, "{gone}");

    drop(stdin);
    let status = child.wait().expect("bridged exits");
    assert!(status.success(), "{status:?}");
}

/// `bridged --bridge-mcp-org` is the `bridge-org` server (#1438). Without a
/// chat route it reaches no core, so it lists no tools and calls none, and it
/// still exits cleanly on EOF.
#[test]
fn bridged_org_helper_flag_serves_stdio_and_lists_nothing_without_a_chat() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_bridged"))
        .arg("--bridge-mcp-org")
        .env_remove("BRIDGE_NOTES_URL")
        .env_remove("BRIDGE_NOTES_TOKEN")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("bridged spawns");
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut ask = |message: Value| -> Value {
        writeln!(stdin, "{message}").unwrap();
        stdin.flush().unwrap();
        let mut line = String::new();
        stdout.read_line(&mut line).unwrap();
        serde_json::from_str(&line).expect("one JSON response per line")
    };

    let init = ask(json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "test", "version": "0"}}}));
    assert_eq!(init["result"]["serverInfo"]["name"], "bridge-org");
    let tools = ask(json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}));
    assert_eq!(tools["result"]["tools"], json!([]));
    let call = ask(json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "sql_select", "arguments": {"query": "SELECT 1"}}}));
    assert_eq!(call["result"]["isError"], true, "{call}");

    drop(stdin);
    let status = child.wait().expect("bridged exits");
    assert!(status.success(), "{status:?}");
}
