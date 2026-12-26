//! The two doors out of a sandbox whose network is closed.
//!
//! An agent working on private code gets no internet, only what the host
//! serves it through the egress proxy:
//!
//! - **The model door**, `/model/v1/messages`. The host adds the credential,
//!   so an attacker's own key is useless, and passes only what a coding agent
//!   needs. Tools and sources that make the provider's servers fetch an
//!   address are taken out: they would carry data past any network rule.
//! - **The download door**, HTTPS tunnels to a [`Registry`]. Reads of npm,
//!   PyPI, crates.io and Go packages, so an agent can add a dependency
//!   without stopping to ask. No uploads, no query strings, no other paths.
//!   Tools use the registries' real addresses, so nothing of Bridge's ends up
//!   in a lockfile; `package_door` has the certificates that make it work.
//!   Go module names start with a host, and Google's proxy contacts it, so
//!   only known code hosts pass ([`GO_HOSTS`]): `attacker.example/<secret>`
//!   would otherwise reach the attacker.
//!
//! This module holds the rules and does no I/O; `egress_proxy` serves them.
//! Every input comes from the sandbox and is treated as hostile.

use std::sync::Arc;

use serde_json::{Map, Value};
use zeroize::Zeroizing;

pub const MODEL_PREFIX: &str = "/model/";
/// The largest model request the door reads. The provider's own limit is
/// 32 MB.
pub const MAX_MODEL_BODY_BYTES: u64 = 32 * 1024 * 1024;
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

/// A login that is renewed while a run goes on, so it is read for each call.
pub trait LoginSource: Send + Sync {
    /// The login to sign with now. `refused` is one the provider just turned
    /// away. An error is shown to the person and never holds a login.
    fn current(&self, refused: Option<&str>) -> Result<Zeroizing<String>, String>;
}

/// What the host signs model calls with. It never enters the sandbox.
#[derive(Clone)]
pub enum ModelCredential {
    /// A `claude setup-token`, which does not change.
    Bearer(Zeroizing<String>),
    ApiKey(Zeroizing<String>),
    Login(Arc<dyn LoginSource>),
}

impl ModelCredential {
    /// The secret to sign with. `refused` is the one that was turned away.
    pub fn secret(&self, refused: Option<&str>) -> Result<Zeroizing<String>, String> {
        match self {
            Self::Bearer(secret) | Self::ApiKey(secret) => Ok(secret.clone()),
            Self::Login(source) => source.current(refused),
        }
    }

    /// The header `secret` travels in.
    pub fn header(&self, secret: &str) -> (&'static str, Zeroizing<String>) {
        match self {
            Self::Bearer(_) | Self::Login(_) => ("Authorization", Zeroizing::new(format!("Bearer {secret}"))),
            Self::ApiKey(_) => ("x-api-key", Zeroizing::new(secret.to_string())),
        }
    }
}

#[derive(Clone)]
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

/// Hosts a Go module may live on without anyone approving them: code hosts,
/// and vanity domains of large projects. Exact names, and none that serves a
/// stranger's subdomain or shows a stranger who asked.
pub const GO_HOSTS: [&str; 18] = [
    "github.com", "gitlab.com", "bitbucket.org", "golang.org", "google.golang.org", "cloud.google.com", "gopkg.in",
    "go.uber.org", "go.opentelemetry.io", "go.etcd.io", "go.mongodb.org", "k8s.io", "sigs.k8s.io", "gorm.io",
    "gotest.tools", "honnef.co", "modernc.org", "rsc.io",
];

/// A package registry a closed sandbox may download from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Registry {
    Npm,
    /// The npm registry under the name yarn writes in its lockfiles.
    Yarn,
    Pypi,
    PypiFiles,
    CratesIndex,
    CratesFiles,
    Go,
    GoSums,
}

impl Registry {
    pub const ALL: [Self; 8] = [Self::Npm, Self::Yarn, Self::Pypi, Self::PypiFiles, Self::CratesIndex, Self::CratesFiles, Self::Go, Self::GoSums];

    pub const fn host(self) -> &'static str {
        match self {
            Self::Npm => "registry.npmjs.org",
            Self::Yarn => "registry.yarnpkg.com",
            Self::Pypi => "pypi.org",
            Self::PypiFiles => "files.pythonhosted.org",
            Self::CratesIndex => "index.crates.io",
            Self::CratesFiles => "static.crates.io",
            Self::Go => "proxy.golang.org",
            Self::GoSums => "sum.golang.org",
        }
    }

    pub fn at(host: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|registry| registry.host().eq_ignore_ascii_case(host))
    }
}

/// Whether a sandbox may make this request to `registry`. `target` is a
/// request path as sent. What passes holds no query, no `..` and no unusual
/// byte, so it can be sent on as it is. `go_hosts` are module hosts the
/// person approved for this repository, besides [`GO_HOSTS`].
pub fn check_download(registry: Registry, method: &str, target: &str, go_hosts: &[String]) -> Result<(), DoorRefusal> {
    if method != "GET" && method != "HEAD" {
        return Err(DoorRefusal::PackageWrite);
    }
    let path = target.strip_prefix('/').ok_or(DoorRefusal::PackagePath)?;
    let parts: Vec<&str> = path.split('/').collect();
    let known = match registry {
        Registry::Npm | Registry::Yarn => is_npm_path(path),
        Registry::Go => return check_go_path(path, go_hosts),
        Registry::GoSums => return check_go_sums(path, go_hosts),
        Registry::Pypi => match parts.as_slice() {
            ["simple", name] | ["simple", name, ""] | ["pypi", name, "json"] => is_name(name),
            ["pypi", name, version, "json"] => is_name(name) && is_name(version),
            _ => false,
        },
        Registry::PypiFiles => matches!(parts.as_slice(), ["packages", rest @ ..] if (2..=5).contains(&rest.len()) && rest.iter().all(|part| is_name(part))),
        // `1/a`, `2/ab`, `3/a/abc` or `ab/cd/abcd...`.
        Registry::CratesIndex => path == "config.json" || (matches!(parts.len(), 2 | 3) && parts.iter().all(|part| is_name(part))),
        Registry::CratesFiles => match parts.as_slice() {
            ["crates", name, version, "download"] => is_name(name) && is_name(version),
            ["crates", name, file] => is_name(name) && is_name(file) && file.ends_with(".crate"),
            _ => false,
        },
    };
    if known { Ok(()) } else { Err(DoorRefusal::PackagePath) }
}

fn is_name(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= MAX_NAME_CHARS
        && !text.starts_with('.')
        && text.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-+~".contains(&b))
}

/// The module proxy protocol. `go` also asks for the checksum database here.
fn check_go_path(path: &str, go_hosts: &[String]) -> Result<(), DoorRefusal> {
    if let Some(sums) = path.strip_prefix("sumdb/sum.golang.org/") {
        return if sums == "supported" { Ok(()) } else { check_go_sums(sums, go_hosts) };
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
    check_go_module(module, go_hosts)
}

fn check_go_sums(path: &str, go_hosts: &[String]) -> Result<(), DoorRefusal> {
    if let Some((module, version)) = path.strip_prefix("lookup/").and_then(|lookup| lookup.split_once('@')) {
        check_go_module(module, go_hosts)?;
        return if is_go_part(version) { Ok(()) } else { Err(DoorRefusal::PackagePath) };
    }
    if path == "latest" || (path.starts_with("tile/") && path.split('/').all(is_name)) {
        Ok(())
    } else {
        Err(DoorRefusal::PackagePath)
    }
}

/// Go writes a capital letter as `!` and its lowercase form.
fn is_go_part(text: &str) -> bool {
    is_name(&text.replace('!', "-"))
}

fn check_go_module(module: &str, go_hosts: &[String]) -> Result<(), DoorRefusal> {
    if !module.split('/').all(is_go_part) {
        return Err(DoorRefusal::PackagePath);
    }
    let host = module.split('/').next().unwrap_or_default();
    if GO_HOSTS.contains(&host) || go_hosts.iter().any(|allowed| allowed == host) {
        Ok(())
    } else {
        Err(DoorRefusal::GoHost(host.to_string()))
    }
}

/// `name`, `name/version`, `name/-/file.tgz`, each also under `@scope/`,
/// whose slash may be encoded. A leading `-` is npm's own API, not a package.
fn is_npm_path(path: &str) -> bool {
    let rest = match path.strip_prefix('@') {
        Some(scoped) => {
            let Some((scope, rest)) = scoped.split_once('/').or_else(|| scoped.split_once("%2f")).or_else(|| scoped.split_once("%2F")) else { return false };
            if !is_name(scope) {
                return false;
            }
            rest
        }
        None => path,
    };
    let package = |name: &str| is_name(name) && !name.starts_with('-');
    match rest.split('/').collect::<Vec<_>>().as_slice() {
        [name] => package(name),
        [name, version] => package(name) && package(version),
        [name, "-", file] => package(name) && is_name(file) && file.ends_with(".tgz"),
        _ => false,
    }
}

#[cfg(test)]
#[path = "agent_gateway_tests.rs"]
mod tests;
