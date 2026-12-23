//! The two doors out of a sandbox whose network is closed.
//!
//! An agent working on private code gets no internet, only what the host
//! serves it through the egress proxy:
//!
//! - **The model door**, `/model/v1/messages`. The host adds the credential,
//!   so an attacker's own key is useless, and passes only what a coding agent
//!   needs. Tools and sources that make the provider's servers fetch an
//!   address are taken out: they would carry data past any network rule.
//! - **The download door**, `/pkg/<sandbox>/<pass>/<registry>/...`. Reads of
//!   npm, PyPI, crates.io and Go packages, so an agent can add a dependency
//!   without stopping to ask. No uploads, no query strings, no other paths.
//!   Go module names start with a host, and Google's proxy contacts it, so
//!   only known code hosts pass ([`GO_HOSTS`]): `attacker.example/<secret>`
//!   would otherwise reach the attacker.
//!
//! This module holds the rules and does no I/O; `egress_proxy` serves them.
//! Every input comes from the sandbox and is treated as hostile.

use serde_json::{Map, Value};
use zeroize::Zeroizing;

pub const MODEL_PREFIX: &str = "/model/";
pub const PACKAGE_PREFIX: &str = "/pkg/";
/// The largest model request the door reads. The provider's own limit is
/// 32 MB.
pub const MAX_MODEL_BODY_BYTES: u64 = 32 * 1024 * 1024;
/// The largest package index the door rewrites. Archives are streamed.
pub const MAX_INDEX_BYTES: u64 = 128 * 1024 * 1024;
/// Documents may hold content blocks, and tool results may hold documents.
const MAX_BLOCK_DEPTH: usize = 8;
const MAX_NAME_CHARS: usize = 214;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DoorRefusal {
    #[error("Bridge passes only model messages from this sandbox.")]
    ModelPath,
    #[error("The model request is not one Bridge can check: {0}.")]
    MalformedModelRequest(&'static str),
    #[error("Bridge does not pass content the model provider would fetch itself. Send the content inline.")]
    RemoteSource,
    #[error("Bridge does not pass `{0}` content from this sandbox.")]
    ContentType(String),
    #[error("Bridge only downloads npm, PyPI, crates.io and Go packages for this sandbox.")]
    PackagePath,
    #[error("Bridge does not download Go modules from `{0}` for this sandbox. Approve the host for this repository to allow it.")]
    GoHost(String),
    #[error("Bridge does not upload or publish from this sandbox.")]
    PackageWrite,
}

impl DoorRefusal {
    pub fn code(&self) -> &'static str {
        match self {
            Self::ModelPath => "model_path_refused",
            Self::MalformedModelRequest(_) => "model_request_malformed",
            Self::RemoteSource => "model_remote_source",
            Self::ContentType(_) => "model_content_type",
            Self::PackagePath => "package_path_refused",
            Self::GoHost(_) => "go_host_refused",
            Self::PackageWrite => "package_write_refused",
        }
    }
}

// ---------------------------------------------------------------------------
// The model door

/// What the host signs model calls with. It never enters the sandbox.
pub enum ModelCredential {
    /// A `claude setup-token` or login token.
    Bearer(Zeroizing<String>),
    ApiKey(Zeroizing<String>),
}

impl ModelCredential {
    /// The header the credential travels in.
    pub fn header(&self) -> (&'static str, Zeroizing<String>) {
        match self {
            Self::Bearer(token) => ("Authorization", Zeroizing::new(format!("Bearer {}", token.as_str()))),
            Self::ApiKey(key) => ("x-api-key", key.clone()),
        }
    }
}

pub struct ModelRoute {
    /// `https://api.anthropic.com` outside tests.
    pub upstream: String,
    pub credential: ModelCredential,
}

/// The upstream path of a model call, or why it is refused. The match is
/// exact, so no `..`, encoding or trailing part reaches another endpoint.
pub fn model_path(method: &str, target: &str) -> Result<&'static str, DoorRefusal> {
    let path = target.split_once('?').map_or(target, |(path, _)| path);
    match (method, path) {
        ("POST", "/model/v1/messages") => Ok("/v1/messages"),
        ("POST", "/model/v1/messages/count_tokens") => Ok("/v1/messages/count_tokens"),
        _ => Err(DoorRefusal::ModelPath),
    }
}

/// Fields of a messages request that reach the provider. Named one by one,
/// so a field added to the API later stays out until someone looks at it:
/// `mcp_servers` and `container` are the ones that reach outside today.
const MODEL_FIELDS: [&str; 17] = [
    "model", "messages", "system", "max_tokens", "metadata", "stop_sequences", "stream", "temperature", "top_k",
    "top_p", "thinking", "tools", "tool_choice", "output_config", "output_format", "context_management", "cache_control",
];

#[derive(Debug, PartialEq)]
pub struct CheckedModelRequest {
    pub body: Vec<u8>,
    /// Fields and tools taken out, for the run's report.
    pub removed: Vec<String>,
}

/// Rebuild a messages request with only what may leave. The body is parsed
/// and written again, so what was checked is what is sent.
pub fn check_model_request(body: &[u8]) -> Result<CheckedModelRequest, DoorRefusal> {
    let parsed: Value = serde_json::from_slice(body).map_err(|_| DoorRefusal::MalformedModelRequest("it is not JSON"))?;
    let Value::Object(fields) = parsed else { return Err(DoorRefusal::MalformedModelRequest("it is not an object")) };
    let mut removed = Vec::new();
    let mut kept = Map::new();
    for (name, value) in fields {
        if MODEL_FIELDS.contains(&name.as_str()) {
            kept.insert(name, value);
        } else {
            removed.push(format!("field:{}", name.chars().take(80).collect::<String>()));
        }
    }
    if let Some(tools) = kept.get_mut("tools") {
        let tools = tools.as_array_mut().ok_or(DoorRefusal::MalformedModelRequest("tools is not a list"))?;
        // A typed tool may run on the provider's servers (web_fetch,
        // web_search, code_execution). The agent's own tools have no type or
        // say `custom`.
        tools.retain(|tool| {
            let kind = tool.get("type");
            let own = kind.is_none_or(|kind| kind == "custom");
            if !own {
                removed.push(format!("tool:{}", kind.and_then(Value::as_str).unwrap_or("unknown").chars().take(80).collect::<String>()));
            }
            own
        });
        if tools.is_empty() {
            kept.remove("tools");
            kept.remove("tool_choice");
        }
    }
    if let Some(system) = kept.get("system") {
        check_content(system, 0)?;
    }
    let messages = kept.get("messages").and_then(Value::as_array).ok_or(DoorRefusal::MalformedModelRequest("messages is not a list"))?;
    for message in messages {
        check_content(message.get("content").unwrap_or(&Value::Null), 0)?;
    }
    let body = serde_json::to_vec(&Value::Object(kept)).map_err(|_| DoorRefusal::MalformedModelRequest("it could not be written again"))?;
    Ok(CheckedModelRequest { body, removed })
}

/// Text, or a list of blocks. Follows the API's own nesting and never looks
/// inside a tool call's input, where `source` may be a tool's own argument.
fn check_content(content: &Value, depth: usize) -> Result<(), DoorRefusal> {
    if depth > MAX_BLOCK_DEPTH {
        return Err(DoorRefusal::MalformedModelRequest("content is nested too deeply"));
    }
    let blocks = match content {
        Value::String(_) => return Ok(()),
        Value::Array(blocks) => blocks,
        _ => return Err(DoorRefusal::MalformedModelRequest("content is neither text nor a list")),
    };
    for block in blocks {
        match block.get("type").and_then(Value::as_str).unwrap_or_default() {
            "text" | "thinking" | "redacted_thinking" | "tool_use" | "tool_reference" => {}
            "search_result" => {}
            "tool_result" => {
                if let Some(inner) = block.get("content").filter(|inner| !inner.is_null()) {
                    check_content(inner, depth + 1)?;
                }
            }
            "image" | "document" => {
                let source = block.get("source").ok_or(DoorRefusal::MalformedModelRequest("a source is missing"))?;
                match source.get("type").and_then(Value::as_str) {
                    Some("base64" | "text") => {}
                    Some("content") => check_content(source.get("content").unwrap_or(&Value::Null), depth + 1)?,
                    // `url` is fetched by the provider; `file` names an upload.
                    _ => return Err(DoorRefusal::RemoteSource),
                }
            }
            other => return Err(DoorRefusal::ContentType(other.chars().take(80).collect())),
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// The download door

/// Hosts a Go module may live on without anyone approving them: code hosts,
/// and vanity domains of large projects. Exact names, and none that serves a
/// stranger's subdomain or shows a stranger who asked.
pub const GO_HOSTS: [&str; 18] = [
    "github.com", "gitlab.com", "bitbucket.org", "golang.org", "google.golang.org", "cloud.google.com", "gopkg.in",
    "go.uber.org", "go.opentelemetry.io", "go.etcd.io", "go.mongodb.org", "k8s.io", "sigs.k8s.io", "gorm.io",
    "gotest.tools", "honnef.co", "modernc.org", "rsc.io",
];

/// Where packages come from. The defaults are the public registries.
#[derive(Debug, Clone)]
pub struct PackageHosts {
    pub npm: String,
    pub pypi: String,
    pub pypi_files: String,
    pub crates_index: String,
    pub crates_files: String,
    pub go: String,
    pub go_sums: String,
    /// Module hosts the person approved for this repository, besides
    /// [`GO_HOSTS`].
    pub go_hosts: Vec<String>,
}

impl Default for PackageHosts {
    fn default() -> Self {
        Self {
            npm: "https://registry.npmjs.org".into(),
            pypi: "https://pypi.org".into(),
            pypi_files: "https://files.pythonhosted.org".into(),
            crates_index: "https://index.crates.io".into(),
            crates_files: "https://static.crates.io".into(),
            go: "https://proxy.golang.org".into(),
            go_sums: "https://sum.golang.org".into(),
            go_hosts: Vec::new(),
        }
    }
}

/// How a package answer goes back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PackageCall {
    /// Bytes as the registry sent them.
    Archive { url: String },
    /// An index whose links to `from` must point back at this door.
    Index { url: String, from: String, to: String },
    /// Answered here, without the registry.
    Inline { body: String },
}

/// `/pkg/<sandbox>/<pass>/<rest>` to its parts. Package managers cannot be
/// relied on to send credentials with every download, so they sit in the
/// registry address instead.
pub fn package_credentials(target: &str) -> Option<(&str, &str, &str)> {
    let mut parts = target.strip_prefix(PACKAGE_PREFIX)?.splitn(3, '/');
    Some((parts.next()?, parts.next()?, parts.next()?))
}

fn is_name(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= MAX_NAME_CHARS
        && !text.starts_with('.')
        && text.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-+~".contains(&b))
}

/// Where a download goes. `rest` is what follows the credentials and `base`
/// is this sandbox's own door, `http://<host>/pkg/<sandbox>/<pass>`.
pub fn package_call(method: &str, rest: &str, base: &str, hosts: &PackageHosts) -> Result<PackageCall, DoorRefusal> {
    if method != "GET" {
        return Err(DoorRefusal::PackageWrite);
    }
    let (registry, path) = rest.split_once('/').ok_or(DoorRefusal::PackagePath)?;
    let parts: Vec<&str> = path.split('/').collect();
    let call = match registry {
        "npm" => npm_call(path, base, hosts),
        "go" => return go_call(path, hosts),
        "pypi" => match parts.as_slice() {
            ["simple", name] | ["simple", name, ""] if is_name(name) => Some(PackageCall::Index {
                url: format!("{}/simple/{name}/", hosts.pypi),
                from: hosts.pypi_files.clone(),
                to: format!("{base}/pypi-files"),
            }),
            _ => None,
        },
        "pypi-files" => match parts.as_slice() {
            ["packages", rest @ ..] if (2..=5).contains(&rest.len()) && rest.iter().all(|part| is_name(part)) => {
                Some(PackageCall::Archive { url: format!("{}/{path}", hosts.pypi_files) })
            }
            _ => None,
        },
        "crates" => match parts.as_slice() {
            ["config.json"] => Some(PackageCall::Inline { body: serde_json::json!({ "dl": format!("{base}/crates-files") }).to_string() }),
            // `1/a`, `2/ab`, `3/a/abc` or `ab/cd/abcd...`.
            [_, _] | [_, _, _] if parts.iter().all(|part| is_name(part)) => Some(PackageCall::Archive { url: format!("{}/{path}", hosts.crates_index) }),
            _ => None,
        },
        "crates-files" => match parts.as_slice() {
            [name, version, "download"] if is_name(name) && is_name(version) => Some(PackageCall::Archive { url: format!("{}/crates/{path}", hosts.crates_files) }),
            _ => None,
        },
        _ => None,
    };
    call.ok_or(DoorRefusal::PackagePath)
}

/// The module proxy protocol, and the checksum database behind it, which `go`
/// asks for through the proxy.
fn go_call(path: &str, hosts: &PackageHosts) -> Result<PackageCall, DoorRefusal> {
    if let Some(sums) = path.strip_prefix("sumdb/sum.golang.org/") {
        if sums == "supported" {
            return Ok(PackageCall::Inline { body: String::new() });
        }
        if let Some((module, version)) = sums.strip_prefix("lookup/").and_then(|lookup| lookup.split_once('@')) {
            check_go_module(module, hosts)?;
            if !is_name(version) {
                return Err(DoorRefusal::PackagePath);
            }
        } else if sums != "latest" && !(sums.starts_with("tile/") && sums.split('/').all(is_name)) {
            return Err(DoorRefusal::PackagePath);
        }
        return Ok(PackageCall::Archive { url: format!("{}/{sums}", hosts.go_sums) });
    }
    let module = if let Some(module) = path.strip_suffix("/@latest") {
        module
    } else {
        let (module, file) = path.split_once("/@v/").ok_or(DoorRefusal::PackagePath)?;
        let known = file == "list" || [".info", ".mod", ".zip"].iter().any(|kind| file.ends_with(kind));
        if !known || !is_go_part(file) {
            return Err(DoorRefusal::PackagePath);
        }
        module
    };
    check_go_module(module, hosts)?;
    Ok(PackageCall::Archive { url: format!("{}/{path}", hosts.go) })
}

/// Go writes a capital letter as `!` and its lowercase form.
fn is_go_part(text: &str) -> bool {
    is_name(&text.replace('!', "-"))
}

fn check_go_module(module: &str, hosts: &PackageHosts) -> Result<(), DoorRefusal> {
    if !module.split('/').all(is_go_part) {
        return Err(DoorRefusal::PackagePath);
    }
    let host = module.split('/').next().unwrap_or_default();
    if GO_HOSTS.contains(&host) || hosts.go_hosts.iter().any(|allowed| allowed == host) {
        Ok(())
    } else {
        Err(DoorRefusal::GoHost(host.to_string()))
    }
}

/// `name`, `@scope/name` (its slash may be encoded), and `.../-/file.tgz`.
fn npm_call(path: &str, base: &str, hosts: &PackageHosts) -> Option<PackageCall> {
    let (scope, rest) = match path.strip_prefix('@') {
        Some(scoped) => {
            let (scope, rest) = scoped.split_once('/').or_else(|| scoped.split_once("%2f")).or_else(|| scoped.split_once("%2F"))?;
            (Some(scope), rest)
        }
        None => (None, path),
    };
    if scope.is_some_and(|scope| !is_name(scope)) {
        return None;
    }
    let package = |name: &str| scope.map_or_else(|| name.to_string(), |scope| format!("@{scope}/{name}"));
    let parts: Vec<&str> = rest.split('/').collect();
    match parts.as_slice() {
        [name] if is_name(name) => Some(PackageCall::Index {
            url: format!("{}/{}", hosts.npm, scope.map_or_else(|| (*name).to_string(), |scope| format!("@{scope}%2f{name}"))),
            from: hosts.npm.clone(),
            to: format!("{base}/npm"),
        }),
        [name, "-", file] if is_name(name) && is_name(file) && file.ends_with(".tgz") => {
            Some(PackageCall::Archive { url: format!("{}/{}/-/{file}", hosts.npm, package(name)) })
        }
        _ => None,
    }
}

#[cfg(test)]
#[path = "agent_gateway_tests.rs"]
mod tests;
