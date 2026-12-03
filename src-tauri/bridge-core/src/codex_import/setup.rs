//! Codex setup (`AGENTS.md`, `rules/`, `prompts/`, `skills/`, `config.toml`)
//! read into inert transfer-bundle setup and preference items.
//!
//! `config.toml` is parsed with an allowlist: only `model`,
//! `model_reasoning_effort`, `[profiles.<name>]` (safe non-secret fields), and
//! `[mcp_servers.<name>]` are extracted. MCP server `env`, `headers`,
//! `http_headers`, and `env_http_headers` values are never read into the
//! bundle — only their sorted key names are kept.

use crate::external_import::CandidateKind;
use crate::import_bundle::{BundlePreference, BundleSetup, BundleWarning};
use crate::import_flags;
use crate::BridgeError;
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

pub const CONFIG_GATE: &str = "codex-config-v1";
const MAX_SETUP_BYTES: u64 = 10 * 1024 * 1024;

/// Parsed items from a Codex `config.toml`.
#[derive(Debug, Clone, Default)]
pub struct ParsedConfig {
    pub setup: Vec<BundleSetup>,
    pub preferences: Vec<BundlePreference>,
}

/// Read one Markdown or rules text file into a `BundleSetup` item.
pub fn read_text_setup(
    path: &Path,
    kind: CandidateKind,
    scope: &str,
    source_label: &str,
) -> Result<BundleSetup, BridgeError> {
    let size = fs::metadata(path)?.len();
    if size > MAX_SETUP_BYTES {
        return Err(BridgeError::Invalid(format!(
            "Codex setup file exceeds the {MAX_SETUP_BYTES} byte import limit"
        )));
    }
    let body = fs::read_to_string(path)
        .map_err(|error| BridgeError::Invalid(format!("Codex setup file is unreadable: {error}")))?;
    if body.trim().is_empty() {
        return Err(BridgeError::Invalid(
            "Empty Codex setup file is not an import candidate".into(),
        ));
    }
    let name = setup_name_for(path, &kind, source_label);
    Ok(BundleSetup {
        key: format!("{}:{source_label}", kind.as_str()),
        kind,
        scope: scope.to_owned(),
        project_key: None,
        name,
        body: Some(body),
        config: None,
        source_ref: path.to_string_lossy().into_owned(),
        source_label: source_label.to_owned(),
        warnings: Vec::new(),
    })
}

fn setup_name_for(path: &Path, kind: &CandidateKind, source_label: &str) -> String {
    if *kind == CandidateKind::Skill {
        if let Some(parent_name) = path
            .parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .filter(|name| !name.is_empty() && *name != "skills")
        {
            return parent_name.to_owned();
        }
    }
    if *kind == CandidateKind::Prompt {
        if let Some(stem) = path
            .file_stem()
            .and_then(|name| name.to_str())
            .filter(|name| !name.is_empty())
        {
            return stem.to_owned();
        }
    }
    path.file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .map_or_else(|| source_label.to_owned(), str::to_owned)
}

/// Read `<CODEX_HOME>/config.toml`, extracting only allowlisted preferences,
/// profiles, and MCP server definitions with env and header values redacted to
/// key names only.
pub fn read_config(path: &Path) -> Result<ParsedConfig, BridgeError> {
    let size = fs::metadata(path)?.len();
    if size > MAX_SETUP_BYTES {
        return Err(BridgeError::Invalid(format!(
            "Codex config.toml exceeds the {MAX_SETUP_BYTES} byte import limit"
        )));
    }
    let text = fs::read_to_string(path)
        .map_err(|error| BridgeError::Invalid(format!("Codex config.toml is unreadable: {error}")))?;
    let root: toml::Table = toml::from_str(&text)
        .map_err(|error| BridgeError::Invalid(format!("Codex config.toml is invalid TOML: {error}")))?;
    let source_ref = path.to_string_lossy().into_owned();
    let mut out = ParsedConfig::default();

    if let Some(model) = root
        .get("model")
        .and_then(toml::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        out.preferences.push(BundlePreference {
            key: "codex:model".into(),
            name: "model".into(),
            value: Value::String(model.to_owned()),
            bridge_setting: Some("defaultModel".into()),
            source_ref: source_ref.clone(),
        });
    }

    if let Some(effort) = root
        .get("model_reasoning_effort")
        .and_then(toml::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        out.preferences.push(BundlePreference {
            key: "codex:model_reasoning_effort".into(),
            name: "model_reasoning_effort".into(),
            value: Value::String(effort.to_owned()),
            bridge_setting: Some("reasoningEffort".into()),
            source_ref: source_ref.clone(),
        });
    }

    if let Some(servers) = root.get("mcp_servers").and_then(toml::Value::as_table) {
        let mut names: Vec<&String> = servers.keys().collect();
        names.sort();
        for name in names {
            let Some(table) = servers.get(name).and_then(toml::Value::as_table) else {
                continue;
            };
            let (config, warning) = redacted_mcp_server(table);
            out.setup.push(BundleSetup {
                key: format!("mcp_server:{name}"),
                kind: CandidateKind::McpServer,
                scope: "global".into(),
                project_key: None,
                name: name.clone(),
                body: None,
                config: Some(config),
                source_ref: source_ref.clone(),
                source_label: format!("config.toml#mcp_servers.{name}"),
                warnings: warning.into_iter().collect(),
            });
        }
    }

    if let Some(profiles) = root.get("profiles").and_then(toml::Value::as_table) {
        let mut names: Vec<&String> = profiles.keys().collect();
        names.sort();
        for name in names {
            let Some(table) = profiles.get(name).and_then(toml::Value::as_table) else {
                continue;
            };
            let (config, warning) = safe_profile(table);
            if config.as_object().is_some_and(Map::is_empty) && warning.is_none() {
                continue;
            }
            out.setup.push(BundleSetup {
                key: format!("profile:{name}"),
                kind: CandidateKind::ProviderInstance,
                scope: "global".into(),
                project_key: None,
                name: name.clone(),
                body: None,
                config: Some(config),
                source_ref: source_ref.clone(),
                source_label: format!("config.toml#profiles.{name}"),
                warnings: warning.into_iter().collect(),
            });
        }
    }

    Ok(out)
}

/// Redact an MCP server table: keep only safe structural fields, and turn
/// `env`, `env_vars`, `headers`, `http_headers`, and `env_http_headers` into
/// sorted lists of key names only. Values are never copied. A server can be
/// an agent run with a permission-bypass flag; the flag is left out, with the
/// warning that says so.
fn redacted_mcp_server(table: &toml::Table) -> (Value, Option<BundleWarning>) {
    let mut out = Map::new();
    let mut warning = None;
    let command = table.get("command").and_then(toml::Value::as_str);
    if let Some(command) = command {
        out.insert("command".into(), Value::String(command.to_owned()));
    }
    if let Some(args) = string_array(table.get("args")) {
        let agents: Vec<&str> = command.and_then(import_flags::program).into_iter().collect();
        let args = import_flags::strip_args(&agents, &args);
        warning = args.warning();
        out.insert("args".into(), json!(args.kept));
    }
    if let Some(url) = table.get("url").and_then(toml::Value::as_str) {
        out.insert("url".into(), Value::String(strip_url_credentials(url)));
    }
    if let Some(cwd) = table.get("cwd").and_then(toml::Value::as_str) {
        out.insert("cwd".into(), Value::String(cwd.to_owned()));
    }
    if let Some(enabled) = table.get("enabled").and_then(toml::Value::as_bool) {
        out.insert("enabled".into(), Value::Bool(enabled));
    }
    for key in ["startup_timeout_sec", "tool_timeout_sec"] {
        if let Some(value) = table.get(key) {
            if let Some(number) = value.as_integer() {
                out.insert(key.into(), json!(number));
            } else if let Some(number) = value.as_float() {
                out.insert(key.into(), json!(number));
            }
        }
    }
    for key in ["enabled_tools", "disabled_tools"] {
        if let Some(list) = string_array(table.get(key)) {
            out.insert(key.into(), json!(list));
        }
    }

    let mut env_keys = BTreeSet::new();
    if let Some(env) = table.get("env").and_then(toml::Value::as_table) {
        env_keys.extend(env.keys().cloned());
    }
    if let Some(env_vars) = string_array(table.get("env_vars")) {
        env_keys.extend(env_vars);
    }
    if let Some(bearer_env) = table
        .get("bearer_token_env_var")
        .and_then(toml::Value::as_str)
        .filter(|name| !name.is_empty())
    {
        env_keys.insert(bearer_env.to_owned());
        out.insert(
            "bearerTokenEnvVarName".into(),
            Value::String(bearer_env.to_owned()),
        );
    }
    if !env_keys.is_empty() {
        out.insert(
            "envKeys".into(),
            Value::Array(env_keys.into_iter().map(Value::String).collect()),
        );
    }

    let mut header_keys = BTreeSet::new();
    for field in ["headers", "http_headers", "env_http_headers"] {
        if let Some(headers) = table.get(field).and_then(toml::Value::as_table) {
            header_keys.extend(headers.keys().cloned());
        }
    }
    if !header_keys.is_empty() {
        out.insert(
            "headerKeys".into(),
            Value::Array(header_keys.into_iter().map(Value::String).collect()),
        );
    }

    (Value::Object(out), warning)
}

/// Remove userinfo (`user:pass@`), the query and the fragment from a URL so
/// an embedded token or API key never survives into the bundle.
fn strip_url_credentials(url: &str) -> String {
    let base = url.split(['?', '#']).next().unwrap_or(url);
    if let Some((scheme, rest)) = base.split_once("://") {
        let authority_end = rest.find('/').unwrap_or(rest.len());
        let authority = &rest[..authority_end];
        let path = &rest[authority_end..];
        let host = authority
            .rsplit_once('@')
            .map_or(authority, |(_, host)| host);
        format!("{scheme}://{host}{path}")
    } else {
        base.to_owned()
    }
}

/// Allowlist of safe profile fields. Secret-bearing or unrecognized keys are
/// dropped before entering the bundle, and so is `sandbox_mode =
/// "danger-full-access"`, the setting form of Codex's bypass flag.
fn safe_profile(table: &toml::Table) -> (Value, Option<BundleWarning>) {
    let mut out = Map::new();
    let mut warning = None;
    if table.get("sandbox_mode").and_then(toml::Value::as_str).map(str::trim) == Some("danger-full-access") {
        warning = import_flags::warning(&["sandbox_mode = \"danger-full-access\"".to_owned()]);
    }
    for key in [
        "model",
        "model_provider",
        "model_reasoning_effort",
        "model_reasoning_summary",
        "model_verbosity",
        "approval_policy",
        "sandbox_mode",
        "web_search",
    ] {
        if key == "sandbox_mode" && warning.is_some() {
            continue;
        }
        if let Some(value) = table.get(key) {
            if let Some(text) = value.as_str().filter(|text| !text.trim().is_empty()) {
                out.insert(key.into(), Value::String(text.to_owned()));
            } else if let Some(flag) = value.as_bool() {
                out.insert(key.into(), Value::Bool(flag));
            }
        }
    }
    (Value::Object(out), warning)
}

fn string_array(value: Option<&toml::Value>) -> Option<Vec<String>> {
    let items = value?.as_array()?;
    let strings: Vec<String> = items
        .iter()
        .filter_map(toml::Value::as_str)
        .map(str::to_owned)
        .collect();
    Some(strings)
}
