//! `bridge`: Bridge's own MCP server for chats.
//!
//! Chat agents get Bridge's tools here: HTML visual replies
//! ([`crate::html_render`]), served in this process, and the notes, memory,
//! outgoing, settings, history and personal-app tools, forwarded to the core.
//! This module holds the stdio JSON-RPC loop and the rules for which sessions
//! get the server.
//!
//! The server runs as a helper mode of the bundled `bridged` binary, the
//! same way the keychain helper does, so a release build reaches it without
//! shipping another executable.

pub mod notes_tools;
pub mod org_server;
pub mod server;
pub mod tool;

use std::path::PathBuf;

use serde_json::{json, Value};

use crate::briefing_policy::BriefingRuntimePolicy;
use crate::delegation::WriteMode;
use crate::worker_sandbox::ReadOnlySandbox;

/// The `bridged` flag that turns it into this stdio server.
pub const HELPER_FLAG: &str = "--bridge-mcp-visualize";
/// The `bridged` flag for the `bridge-org` server (#1438), launched beside it.
pub const ORG_HELPER_FLAG: &str = "--bridge-mcp-org";
/// Overrides where the helper binary is found (tests, unusual installs).
pub const BIN_ENV: &str = "BRIDGE_VISUALIZE_MCP_BIN";

/// Serialise with object keys sorted, whatever map type serde_json was built
/// with, so equal data always hashes and compares equal.
pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let fields: Vec<String> = keys
                .into_iter()
                .map(|key| {
                    format!(
                        "{}:{}",
                        Value::String(key.clone()),
                        canonical_json(&map[key])
                    )
                })
                .collect();
            format!("{{{}}}", fields.join(","))
        }
        Value::Array(items) => format!(
            "[{}]",
            items
                .iter()
                .map(canonical_json)
                .collect::<Vec<_>>()
                .join(",")
        ),
        other => other.to_string(),
    }
}

/// Only an interactive chat gets the server. Workers report to an orchestrator,
/// not a reader; read-only workers and briefings run under strict scopes that
/// a new tool must not widen. A configured top-level chat states its write
/// authority explicitly, so `interactive` carries purpose and `write_mode`
/// carries authority; a launch without a write mode keeps its old meaning.
pub fn attaches_to(
    interactive: bool,
    write_mode: Option<WriteMode>,
    read_only_sandbox: Option<&ReadOnlySandbox>,
    briefing: Option<&BriefingRuntimePolicy>,
) -> bool {
    (interactive || write_mode.is_none()) && read_only_sandbox.is_none() && briefing.is_none()
}

/// The `bridge` server a launch gets: a top-level chat's, or a worker's when
/// the person lets chats use Android devices. A worker that may write gets
/// the device tools and nothing else; a read-only worker, a briefing and a
/// background job (no session) get nothing.
pub fn server_for(
    session_id: Option<&str>,
    interactive: bool,
    write_mode: Option<WriteMode>,
    read_only_sandbox: Option<&ReadOnlySandbox>,
    briefing: Option<&BriefingRuntimePolicy>,
) -> Option<ServerLaunch> {
    if briefing.is_some_and(BriefingRuntimePolicy::bridge_tools) {
        return ServerLaunch::for_session(Some(session_id?)).map(|launch| ServerLaunch { org: false, ..launch });
    }
    if attaches_to(interactive, write_mode, read_only_sandbox, briefing) {
        return ServerLaunch::for_session(session_id.filter(|_| interactive));
    }
    let worker = writing_worker(session_id, interactive, write_mode, read_only_sandbox, briefing)?;
    crate::device_tools::worker_may_use(worker).then(|| ServerLaunch::for_session(Some(worker))).flatten()
}

/// A worker that may write, the only kind that can be offered device tools.
/// Read-only workers, briefings and launches without a session never are.
fn writing_worker<'a>(
    session_id: Option<&'a str>,
    interactive: bool,
    write_mode: Option<WriteMode>,
    read_only_sandbox: Option<&ReadOnlySandbox>,
    briefing: Option<&BriefingRuntimePolicy>,
) -> Option<&'a str> {
    let writes = matches!(write_mode, Some(WriteMode::Shared | WriteMode::Isolated | WriteMode::Full));
    session_id.filter(|_| !interactive && writes && read_only_sandbox.is_none() && briefing.is_none())
}

/// The `bridged` binary that serves the tool: an explicit override, this
/// process when it is `bridged` (daemon host), or the `bridged` bundled next
/// to it (embedded host). `None` leaves the tool off rather than failing the
/// session.
pub fn helper_binary() -> Option<PathBuf> {
    if let Some(explicit) = std::env::var_os(BIN_ENV) {
        let path = PathBuf::from(explicit);
        return path.is_file().then_some(path);
    }
    let current = std::env::current_exe().ok()?;
    if current.file_stem().and_then(|stem| stem.to_str()) == Some("bridged") {
        return Some(current);
    }
    let sibling = current.with_file_name("bridged");
    sibling.is_file().then_some(sibling)
}

/// How a harness launches the server, or `None` when it cannot be found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerLaunch {
    pub command: PathBuf,
    pub args: Vec<String>,
    /// Extra environment for the server process: a chat's notes URL and token.
    pub env: Vec<(String, String)>,
    /// Whether the chat also gets `bridge-org` (#1438), the same binary with
    /// [`ORG_HELPER_FLAG`] and the same chat route.
    pub org: bool,
}

impl ServerLaunch {
    pub fn resolve() -> Option<Self> {
        helper_binary().map(|command| Self {
            command,
            args: vec![HELPER_FLAG.to_owned()],
            env: Vec::new(),
            org: false,
        })
    }

    /// The server for one chat. With a session it also carries that chat's
    /// notes URL and token, which turn on the notes tools.
    pub fn for_session(session_id: Option<&str>) -> Option<Self> {
        let mut launch = Self::resolve()?;
        if let Some(session_id) = session_id.filter(|id| !id.is_empty()) {
            launch.env = crate::notes::tool::launch_env(session_id);
            // Only a top-level chat with a live loopback route can reach the
            // core, and only a person in an organization has anything to ask.
            launch.org = !launch.env.is_empty() && crate::org_tools::attaches_for_session(session_id);
        }
        Some(launch)
    }

    /// The `bridge-org` server beside this one, when the chat gets it.
    fn org_server(&self) -> Option<Self> {
        self.org.then(|| Self { command: self.command.clone(), args: vec![ORG_HELPER_FLAG.to_owned()], env: self.env.clone(), org: false })
    }

    /// Every server this launch attaches, by name: `bridge`, then `bridge-org`.
    fn named(&self) -> Vec<(&'static str, Self)> {
        let mut servers = vec![(tool::SERVER_NAME, Self { org: false, ..self.clone() })];
        if let Some(org) = self.org_server() {
            servers.push((crate::org_tools::SERVER_NAME, org));
        }
        servers
    }

    /// Claude Agent SDK `mcpServers` entries, by server name.
    pub fn claude_entries(&self) -> Vec<(String, Value)> {
        self.named().into_iter().map(|(name, launch)| (name.to_owned(), launch.claude_entry())).collect()
    }

    /// ACP `session/new` entries: `bridge`, and `bridge-org` when the chat gets it.
    pub fn acp_entries(&self) -> Vec<agent_client_protocol::schema::v1::McpServer> {
        self.named().into_iter().map(|(name, launch)| launch.acp_entry_named(name)).collect()
    }

    fn env_object(&self) -> Value {
        Value::Object(self.env.iter().map(|(key, value)| (key.clone(), Value::String(value.clone()))).collect())
    }

    /// Claude Agent SDK `mcpServers` entry.
    pub fn claude_entry(&self) -> Value {
        let mut entry = json!({
            "type": "stdio",
            "command": self.command.to_string_lossy(),
            "args": self.args,
        });
        if !self.env.is_empty() {
            entry["env"] = self.env_object();
        }
        entry
    }

    /// Codex `-c` overrides. Values are TOML: the path is a basic string, the
    /// args an array of them. Scoped to `mcp_servers.bridge` so the user's
    /// own servers are untouched.
    pub fn codex_overrides(&self) -> Vec<String> {
        self.named().into_iter().flat_map(|(name, launch)| launch.codex_overrides_named(name)).collect()
    }

    fn codex_overrides_named(&self, name: &str) -> Vec<String> {
        let toml_string = |text: &str| {
            let escaped = text.replace('\\', "\\\\").replace('"', "\\\"");
            format!("\"{escaped}\"")
        };
        let args: Vec<String> = self.args.iter().map(|arg| toml_string(arg)).collect();
        let mut overrides = vec![
            format!(
                "mcp_servers.{name}.command={}",
                toml_string(&self.command.to_string_lossy())
            ),
            format!("mcp_servers.{name}.args=[{}]", args.join(",")),
        ];
        if !self.env.is_empty() {
            let pairs: Vec<String> = self.env.iter().map(|(key, value)| format!("{key}={}", toml_string(value))).collect();
            overrides.push(format!("mcp_servers.{name}.env={{{}}}", pairs.join(",")));
        }
        overrides
    }

    /// ACP `session/new` entry, for agents driven over the Agent Client
    /// Protocol (Cursor, Grok, and ACP Registry agents).
    pub fn acp_entry(&self) -> agent_client_protocol::schema::v1::McpServer {
        self.acp_entry_named(tool::SERVER_NAME)
    }

    fn acp_entry_named(&self, name: &str) -> agent_client_protocol::schema::v1::McpServer {
        use agent_client_protocol::schema::v1::{EnvVariable, McpServer, McpServerStdio};
        let mut server = McpServerStdio::new(name, self.command.clone());
        server.args = self.args.clone();
        server.env = self.env.iter().map(|(key, value)| EnvVariable::new(key.clone(), value.clone())).collect();
        McpServer::Stdio(server)
    }

    /// OpenCode `mcp` entry, merged into `OPENCODE_CONFIG_CONTENT`.
    pub fn opencode_entry(&self) -> Value {
        let mut command = vec![self.command.to_string_lossy().into_owned()];
        command.extend(self.args.iter().cloned());
        let mut entry = json!({"type": "local", "command": command, "enabled": true});
        if !self.env.is_empty() {
            entry["environment"] = self.env_object();
        }
        entry
    }
}

/// Merge the `bridge` server into an existing `OPENCODE_CONFIG_CONTENT`
/// value, keeping whatever the user put there.
pub fn merge_opencode_config(existing: Option<&str>, launch: &ServerLaunch) -> String {
    let mut config = existing
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    if !config["mcp"].is_object() {
        config["mcp"] = json!({});
    }
    for (name, server) in launch.named() {
        config["mcp"][name] = server.opencode_entry();
    }
    config.to_string()
}

/// Entry point for `bridged --bridge-mcp-visualize`.
pub fn serve_stdio() -> std::io::Result<()> {
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    server::BridgeServer::with_notes(notes_tools::NotesLink::from_env()).serve(stdin.lock(), stdout.lock())
}

/// Entry point for `bridged --bridge-mcp-org`.
pub fn serve_org_stdio() -> std::io::Result<()> {
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    org_server::OrgServer::new(notes_tools::transport_from_env()).serve(stdin.lock(), stdout.lock())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn launch() -> ServerLaunch {
        ServerLaunch {
            command: PathBuf::from("/Applications/Bridge \"Beta\".app/Contents/MacOS/bridged"),
            args: vec![HELPER_FLAG.to_owned()],
            env: Vec::new(),
            org: false,
        }
    }

    #[test]
    fn launch_entries_carry_notes_env_for_all_three_harnesses() {
        let base = crate::notes::tool::serve_listener().unwrap();
        let chat = ServerLaunch { env: crate::notes::tool::launch_env("chat-7"), ..launch() };
        let token = crate::notes::tool::token_for("chat-7");
        let url = format!("{base}/notes-tool/chat-7");

        let claude = chat.claude_entry();
        assert_eq!(claude["env"]["BRIDGE_NOTES_URL"], url.as_str());
        assert_eq!(claude["env"]["BRIDGE_NOTES_TOKEN"], token.as_str());

        let codex = chat.codex_overrides();
        assert_eq!(codex.len(), 3);
        assert_eq!(codex[2], format!(r#"mcp_servers.bridge.env={{BRIDGE_NOTES_URL="{url}",BRIDGE_NOTES_TOKEN="{token}"}}"#));

        let opencode: Value = serde_json::from_str(&merge_opencode_config(None, &chat)).unwrap();
        assert_eq!(opencode["mcp"]["bridge"]["environment"]["BRIDGE_NOTES_URL"], url.as_str());
        assert_eq!(opencode["mcp"]["bridge"]["environment"]["BRIDGE_NOTES_TOKEN"], token.as_str());

        // Without a session (a background job), nothing extra is passed.
        assert!(launch().claude_entry().get("env").is_none());
        assert_eq!(launch().codex_overrides().len(), 2);
        let plain: Value = serde_json::from_str(&merge_opencode_config(None, &launch())).unwrap();
        assert!(plain["mcp"]["bridge"].get("environment").is_none());
    }

    #[test]
    fn an_org_chat_gets_bridge_org_beside_bridge_in_every_harness_format() {
        let env = vec![("BRIDGE_NOTES_URL".to_owned(), "http://127.0.0.1:1/notes-tool/chat-7".to_owned()), ("BRIDGE_NOTES_TOKEN".to_owned(), "t".to_owned())];
        let chat = ServerLaunch { env: env.clone(), org: true, ..launch() };

        let claude = chat.claude_entries();
        assert_eq!(claude.iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>(), vec!["bridge", "bridge-org"]);
        assert_eq!(claude[0].1["args"], json!([HELPER_FLAG]));
        assert_eq!(claude[1].1["args"], json!([ORG_HELPER_FLAG]));
        assert_eq!(claude[1].1["command"], claude[0].1["command"]);
        assert_eq!(claude[1].1["env"], claude[0].1["env"], "the same chat route and token");

        let codex = chat.codex_overrides();
        assert_eq!(codex.len(), 6);
        assert!(codex.contains(&format!(r#"mcp_servers.bridge-org.args=["{ORG_HELPER_FLAG}"]"#)), "{codex:?}");
        assert!(codex.contains(&format!(r#"mcp_servers.bridge.args=["{HELPER_FLAG}"]"#)), "{codex:?}");

        let opencode: Value = serde_json::from_str(&merge_opencode_config(None, &chat)).unwrap();
        assert_eq!(opencode["mcp"]["bridge-org"]["command"][1], ORG_HELPER_FLAG);
        assert_eq!(opencode["mcp"]["bridge"]["command"][1], HELPER_FLAG);

        let acp: Vec<Value> = chat.acp_entries().iter().map(|server| serde_json::to_value(server).unwrap()).collect();
        assert_eq!(acp.iter().map(|server| server["name"].as_str().unwrap()).collect::<Vec<_>>(), vec!["bridge", "bridge-org"]);
        assert_eq!(acp[1]["args"], json!([ORG_HELPER_FLAG]));

        // Without an organization, only `bridge`, exactly as before.
        let plain = ServerLaunch { env, ..launch() };
        assert_eq!(plain.claude_entries().len(), 1);
        assert_eq!(plain.codex_overrides().len(), 3);
        assert_eq!(plain.acp_entries().len(), 1);
        let opencode: Value = serde_json::from_str(&merge_opencode_config(None, &plain)).unwrap();
        assert!(opencode["mcp"].get("bridge-org").is_none());
    }

    #[test]
    fn a_launch_without_a_host_core_never_attaches_bridge_org() {
        // Tests run with no installed core, as a background job's launch does.
        assert!(!crate::org_tools::attaches());
        assert!(!crate::org_tools::attaches_for_session("chat-1"));
    }

    #[test]
    fn canonical_json_sorts_keys_at_every_depth() {
        let a = json!({"b": 1, "a": {"d": [1, {"z": 0, "y": 1}], "c": null}});
        assert_eq!(
            canonical_json(&a),
            r#"{"a":{"c":null,"d":[1,{"y":1,"z":0}]},"b":1}"#
        );
    }

    #[test]
    fn only_interactive_chats_attach() {
        assert!(attaches_to(false, None, None, None));
        assert!(!attaches_to(false, Some(WriteMode::Isolated), None, None));
        assert!(!attaches_to(false, Some(WriteMode::ReadOnly), None, None));
        // Configured top-level chats carry explicit authority and still draw.
        assert!(attaches_to(true, Some(WriteMode::Shared), None, None));
        assert!(attaches_to(true, Some(WriteMode::Full), None, None));
    }

    #[test]
    fn only_a_writing_worker_with_a_session_is_offered_devices() {
        for mode in [WriteMode::Shared, WriteMode::Isolated, WriteMode::Full] {
            assert_eq!(writing_worker(Some("w"), false, Some(mode), None, None), Some("w"), "{mode:?}");
        }
        assert_eq!(writing_worker(Some("w"), false, Some(WriteMode::ReadOnly), None, None), None);
        assert_eq!(writing_worker(Some("w"), false, None, None, None), None);
        assert_eq!(writing_worker(None, false, Some(WriteMode::Full), None, None), None);
        assert_eq!(writing_worker(Some("chat"), true, Some(WriteMode::Full), None, None), None, "a chat attaches the usual way");
        // Without a core installed, nobody is let in.
        assert!(server_for(Some("w"), false, Some(WriteMode::Full), None, None).is_none());
    }

    #[test]
    fn codex_overrides_are_toml_scoped_to_the_bridge_entry() {
        assert_eq!(
            launch().codex_overrides(),
            vec![
                r#"mcp_servers.bridge.command="/Applications/Bridge \"Beta\".app/Contents/MacOS/bridged""#.to_owned(),
                r#"mcp_servers.bridge.args=["--bridge-mcp-visualize"]"#.to_owned(),
            ]
        );
    }

    #[test]
    fn opencode_config_keeps_the_users_content() {
        let merged: Value = serde_json::from_str(&merge_opencode_config(
            Some(r#"{"model":"x","mcp":{"mine":{"type":"remote","url":"https://a"}}}"#),
            &launch(),
        ))
        .unwrap();
        assert_eq!(merged["model"], "x");
        assert_eq!(merged["mcp"]["mine"]["url"], "https://a");
        assert_eq!(merged["mcp"]["bridge"]["type"], "local");
        assert_eq!(merged["mcp"]["bridge"]["command"][1], HELPER_FLAG);
        let fresh: Value =
            serde_json::from_str(&merge_opencode_config(Some("not json"), &launch())).unwrap();
        assert_eq!(fresh["mcp"]["bridge"]["enabled"], true);
    }

    #[test]
    fn no_server_is_attached_when_the_helper_binary_cannot_be_resolved() {
        // Every adapter attaches through `ServerLaunch::resolve`; `None` means
        // the session starts without the tool rather than failing.
        std::env::set_var(BIN_ENV, "/nowhere/bridged");
        assert_eq!(helper_binary(), None);
        assert_eq!(ServerLaunch::resolve(), None);
        std::env::remove_var(BIN_ENV);
    }
}
