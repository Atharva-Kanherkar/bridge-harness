//! Names the harnesses see for Bridge's own MCP server.

/// The server's name in every harness's config: Claude calls its tools
/// `mcp__bridge__<tool>`, OpenCode `bridge_<tool>`, Codex reports
/// `server: "bridge"`.
pub const SERVER_NAME: &str = "bridge";
