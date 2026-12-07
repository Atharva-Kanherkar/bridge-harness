//! E2B Firecracker microVM sandbox provider.
//!
//! Speaks E2B's control-plane REST API (`POST /sandboxes`, `DELETE
//! /sandboxes/{id}`) and the in-VM `envd` API (`process.Process/Start` over
//! Connect-RPC, `/files` over HTTP) with `reqwest::blocking`.
//!
//! The repository goes in, and the task branch comes out, as git bundles:
//! [`SandboxProvider::prepare`] bundles the base commit on the host, uploads
//! it and clones it inside the VM; [`SandboxProvider::export_branch`] bundles
//! the task branch inside the VM, downloads it and fetches only that ref into
//! the source repository. No GitHub token ever enters the VM.
//!
//! Egress maps onto E2B's per-sandbox network rules: guardrail mode leaves
//! the public internet open and denies private, link-local and shared
//! address space; allowlist mode allows only the policy's hosts (E2B rules
//! carry no port, so a rule opens every port of its host) and denies the
//! rest; an empty allowlist turns internet access off.
//!
//! Configured only by `BRIDGE_FACTORY_E2B_API_KEY` (and optional `_API_URL`,
//! `_DOMAIN`, `_TEMPLATE` for a self-hosted control plane), never by a bare
//! `E2B_API_KEY`: plenty of people have one exported for other tools, and
//! that must not route Factory runs to a cloud VM. Not yet verified against a
//! live E2B deployment; the transport is unit-tested against envd's spec.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use zeroize::Zeroizing;

use super::egress::{EgressMode, EgressPolicy};
use super::git_tokens::TaskBranch;
use super::sandbox::{
    fetch_bundled_branch, new_sandbox_id, write_base_bundle, scrubbed_artifact, scrubbed_exec, validate_artifact_paths, validate_exec, CollectedArtifact, ExecOutput,
    ExecSpec, ExportedBranch, PreflightCheck, PreflightReport, PreflightRequest, ProcessOutput, Redactor, SandboxError,
    SandboxHandle, SandboxProvider, SandboxProviderKind, ScopedSecretGrant, TaskSpec, DEFAULT_EXEC_OUTPUT_BYTES,
    MAX_ARTIFACT_CALL_BYTES, MAX_ARTIFACT_FILE_BYTES, MAX_BUNDLE_BYTES,
};

pub const DEFAULT_E2B_API_URL: &str = "https://api.e2b.app";
pub const DEFAULT_E2B_DOMAIN: &str = "e2b.app";
pub const DEFAULT_E2B_TEMPLATE: &str = "base";
/// How long the VM lives. A Factory task runs an agent end to end, so the
/// five-minute E2B default would kill most tasks mid-run.
const DEFAULT_SANDBOX_TIMEOUT_SECS: u32 = 3600;
const ENVD_PORT: u16 = 49983;
/// The task's clone inside the VM: the default `user`'s home is writable,
/// `/workspace` does not exist in E2B templates.
pub const E2B_WORKSPACE: &str = "/home/user/workspace";
/// Where bundles land inside the VM.
const E2B_BUNDLES: &str = "/home/user/.bridge";
const SETUP_TIMEOUT: Duration = Duration::from_secs(600);
/// Address space a guardrail-mode VM may never reach.
const GUARDRAIL_DENY_OUT: &[&str] = &["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10"];

/// Configuration for the E2B sandbox provider.
#[derive(Clone)]
pub struct E2bConfig {
    pub api_key: Zeroizing<String>,
    pub api_url: String,
    pub domain: String,
    pub template_id: String,
    pub timeout_seconds: u32,
}

impl std::fmt::Debug for E2bConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("E2bConfig")
            .field("api_key", &"[redacted]")
            .field("api_url", &self.api_url)
            .field("domain", &self.domain)
            .field("template_id", &self.template_id)
            .field("timeout_seconds", &self.timeout_seconds)
            .finish()
    }
}

impl E2bConfig {
    /// Read config from `BRIDGE_FACTORY_E2B_*`. `None` when no key is set.
    /// A bare `E2B_API_KEY` is deliberately ignored (see the module docs).
    pub fn from_env(read_env: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let pick = |name: &str| read_env(name).filter(|v| !v.trim().is_empty());
        let api_key = pick("BRIDGE_FACTORY_E2B_API_KEY")?;
        let api_url = pick("BRIDGE_FACTORY_E2B_API_URL").unwrap_or_else(|| DEFAULT_E2B_API_URL.to_string()).trim_end_matches('/').to_string();
        let domain = pick("BRIDGE_FACTORY_E2B_DOMAIN").unwrap_or_else(|| DEFAULT_E2B_DOMAIN.to_string()).trim_matches('/').to_string();
        let template_id = pick("BRIDGE_FACTORY_E2B_TEMPLATE").unwrap_or_else(|| DEFAULT_E2B_TEMPLATE.to_string());
        Some(Self {
            api_key: Zeroizing::new(api_key),
            api_url,
            domain,
            template_id,
            timeout_seconds: DEFAULT_SANDBOX_TIMEOUT_SECS,
        })
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct E2bCreateRequest {
    #[serde(rename = "templateID")]
    pub template_id: String,
    pub timeout: u32,
    pub metadata: BTreeMap<String, String>,
    #[serde(rename = "allow_internet_access", skip_serializing_if = "Option::is_none")]
    pub allow_internet_access: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub network: Option<E2bNetwork>,
}

/// E2B's per-sandbox egress rules. Allowed entries win over denied ones.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct E2bNetwork {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub allow_out: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub deny_out: Vec<String>,
}

/// How an [`EgressPolicy`] maps onto a VM's network.
pub fn e2b_network(egress: &EgressPolicy) -> (Option<bool>, Option<E2bNetwork>) {
    let opened: Vec<String> = egress.private_networks().iter().map(ToString::to_string).collect();
    match egress.mode() {
        EgressMode::Guardrail => {
            let deny_out = GUARDRAIL_DENY_OUT.iter().map(|cidr| (*cidr).to_string()).collect();
            (Some(true), Some(E2bNetwork { allow_out: opened, deny_out }))
        }
        EgressMode::Allowlist => {
            let mut allow_out: Vec<String> = egress.rules().iter().map(|rule| rule.to_string().rsplit_once(':').map_or_else(|| rule.to_string(), |(host, _)| host.to_string())).collect();
            allow_out.extend(opened);
            allow_out.sort();
            allow_out.dedup();
            if allow_out.is_empty() {
                (Some(false), None)
            } else {
                (Some(true), Some(E2bNetwork { allow_out, deny_out: vec!["0.0.0.0/0".into()] }))
            }
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2bCreatedSandbox {
    #[serde(rename = "sandboxID")]
    pub sandbox_id: String,
    #[serde(rename = "templateID", default)]
    pub template_id: String,
    #[serde(default)]
    pub envd_access_token: Option<String>,
    #[serde(default)]
    pub domain: Option<String>,
}

/// Transport abstraction so unit tests exercise E2B lifecycle, Connect-RPC
/// framing, artifact caps, redaction, and teardown without hitting the network.
pub trait E2bTransport: Send + Sync {
    fn create_sandbox(&self, config: &E2bConfig, request: &E2bCreateRequest) -> Result<E2bCreatedSandbox, SandboxError>;
    fn exec_command(
        &self,
        envd_url: &str,
        access_token: Option<&str>,
        spec: &ExecSpec,
        cwd: &str,
    ) -> Result<ProcessOutput, SandboxError>;
    /// Reads a file of at most `cap` bytes.
    fn read_file(&self, envd_url: &str, access_token: Option<&str>, remote_path: &str, cap: u64) -> Result<Vec<u8>, SandboxError>;
    /// Opens a streaming reader for `remote_path`, rejecting responses whose
    /// declared `Content-Length` already exceeds `cap`.
    fn read_file_stream(
        &self,
        envd_url: &str,
        access_token: Option<&str>,
        remote_path: &str,
        cap: u64,
    ) -> Result<Box<dyn std::io::Read + Send>, SandboxError> {
        let bytes = self.read_file(envd_url, access_token, remote_path, cap)?;
        Ok(Box::new(std::io::Cursor::new(bytes)))
    }
    /// Writes a file, creating its parent directories.
    fn upload_file(&self, envd_url: &str, access_token: Option<&str>, remote_path: &str, bytes: Vec<u8>) -> Result<(), SandboxError>;
    fn delete_sandbox(&self, config: &E2bConfig, sandbox_id: &str) -> Result<(), SandboxError>;
}

/// Real HTTP + Connect-RPC transport backed by `reqwest::blocking`.
pub struct HttpE2bTransport {
    client: reqwest::blocking::Client,
}

impl HttpE2bTransport {
    pub fn new() -> Result<Self, SandboxError> {
        let client = reqwest::blocking::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .build()
            .map_err(|error| SandboxError::Runtime(format!("could not build E2B HTTP client: {error}")))?;
        Ok(Self { client })
    }
}

/// Encode a single Connect-RPC envelope frame: `[flags: u8, len: be32, payload]`.
pub fn encode_connect_frame(payload: &[u8]) -> Result<Vec<u8>, SandboxError> {
    let len = u32::try_from(payload.len()).map_err(|_| SandboxError::invalid("invalid_exec", "command payload too large"))?;
    let mut out = Vec::with_capacity(5 + payload.len());
    out.push(0x00);
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(payload);
    Ok(out)
}

/// The longest envd error note appended to a command's stderr.
pub const MAX_ERROR_NOTE: usize = 1024;

/// Decode Connect-RPC `process.Process/Start` streaming frames into stdout,
/// stderr, and exit code, enforcing `cap` bytes per stream.
pub fn decode_connect_process_stream(bytes: &[u8], cap: usize) -> Result<ProcessOutput, SandboxError> {
    let mut offset = 0usize;
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut truncated = false;
    let mut status: Option<i32> = None;

    while offset < bytes.len() {
        if bytes.len() - offset < 5 {
            return Err(SandboxError::Runtime("truncated Connect-RPC frame header from E2B envd".into()));
        }
        let flags = bytes[offset];
        let len = u32::from_be_bytes([bytes[offset + 1], bytes[offset + 2], bytes[offset + 3], bytes[offset + 4]]) as usize;
        offset += 5;
        let Some(frame) = bytes.get(offset..offset + len) else {
            return Err(SandboxError::Runtime("truncated Connect-RPC frame body from E2B envd".into()));
        };
        offset += len;

        // 0x02 is the Connect end-of-stream frame; surface any RPC error inside it.
        if (flags & 0x02) != 0 {
            if let Ok(end) = serde_json::from_slice::<Value>(frame) {
                if let Some(error) = end.get("error") {
                    let message = error.get("message").and_then(Value::as_str).unwrap_or("E2B process error");
                    return Err(SandboxError::Runtime(format!("E2B envd error: {message}")));
                }
            }
            break;
        }

        let message: Value = serde_json::from_slice(frame)
            .map_err(|error| SandboxError::Runtime(format!("invalid JSON in E2B envd frame: {error}")))?;
        let Some(event) = message.get("event") else { continue };
        if let Some(data) = event.get("data") {
            if let Some(b64) = data.get("stdout").and_then(Value::as_str) {
                if let Ok(chunk) = STANDARD.decode(b64) {
                    let room = cap.saturating_sub(stdout.len());
                    stdout.extend_from_slice(&chunk[..chunk.len().min(room)]);
                    truncated |= chunk.len() > room;
                }
            }
            if let Some(b64) = data.get("stderr").and_then(Value::as_str) {
                if let Ok(chunk) = STANDARD.decode(b64) {
                    let room = cap.saturating_sub(stderr.len());
                    stderr.extend_from_slice(&chunk[..chunk.len().min(room)]);
                    truncated |= chunk.len() > room;
                }
            }
        }
        if let Some(end) = event.get("end") {
            // envd's `exit_code` is a plain proto3 `sint32`, and protobuf JSON
            // omits a field at its default: a command that exits 0 sends
            // `"end": {"exited": true}` with no `exitCode` at all.
            let error = end.get("error").and_then(Value::as_str).filter(|error| !error.is_empty());
            let code = end.get("exitCode").and_then(Value::as_i64).unwrap_or(0);
            status = if error.is_some() && code == 0 { None } else { i32::try_from(code).ok() };
            if let Some(error) = error {
                let mut end = error.len().min(MAX_ERROR_NOTE);
                while !error.is_char_boundary(end) {
                    end -= 1;
                }
                stderr.extend_from_slice(format!("\n[e2b] {}", &error[..end]).as_bytes());
            }
            // A process ends once; whatever follows is not its output.
            break;
        }
    }

    Ok(ProcessOutput { status, stdout, stderr, timed_out: false, truncated })
}

fn envd_base_url(sandbox_id: &str, domain: &str) -> String {
    format!("https://{ENVD_PORT}-{sandbox_id}.{domain}")
}

impl E2bTransport for HttpE2bTransport {
    fn create_sandbox(&self, config: &E2bConfig, request: &E2bCreateRequest) -> Result<E2bCreatedSandbox, SandboxError> {
        let url = format!("{}/sandboxes", config.api_url);
        let response = self
            .client
            .post(&url)
            .header("X-API-Key", config.api_key.as_str())
            .timeout(Duration::from_secs(60))
            .json(request)
            .send()
            .map_err(|error| SandboxError::Runtime(format!("E2B create request failed: {error}")))?;
        let code = response.status();
        if !code.is_success() {
            let body = response.text().unwrap_or_default();
            return Err(SandboxError::Runtime(format!("E2B create failed ({code}): {body}")));
        }
        response
            .json::<E2bCreatedSandbox>()
            .map_err(|error| SandboxError::Runtime(format!("E2B create response could not be parsed: {error}")))
    }

    fn exec_command(
        &self,
        envd_url: &str,
        access_token: Option<&str>,
        spec: &ExecSpec,
        cwd: &str,
    ) -> Result<ProcessOutput, SandboxError> {
        let payload = json!({
            "process": {
                "cmd": spec.argv[0],
                "args": &spec.argv[1..],
                "envs": spec.env,
                "cwd": cwd,
            },
            "stdin": false,
        });
        let raw = serde_json::to_vec(&payload).map_err(|error| SandboxError::Runtime(error.to_string()))?;
        let framed = encode_connect_frame(&raw)?;
        let url = format!("{envd_url}/process.Process/Start");
        let mut req = self
            .client
            .post(&url)
            .header("Content-Type", "application/connect+json")
            .header("Connect-Protocol-Version", "1")
            .timeout(spec.timeout)
            .body(framed);
        if let Some(token) = access_token {
            req = req.header("X-Access-Token", token);
        }
        let response = match req.send() {
            Ok(resp) => resp,
            Err(error) if error.is_timeout() => {
                return Ok(ProcessOutput {
                    status: None,
                    stdout: Vec::new(),
                    stderr: Vec::new(),
                    timed_out: true,
                    truncated: false,
                });
            }
            Err(error) => return Err(SandboxError::Runtime(format!("E2B exec request failed: {error}"))),
        };
        let code = response.status();
        if !code.is_success() {
            let body = response.text().unwrap_or_default();
            return Err(SandboxError::Runtime(format!("E2B envd exec failed ({code}): {body}")));
        }
        let body = response
            .bytes()
            .map_err(|error| SandboxError::Runtime(format!("E2B envd response failed: {error}")))?;
        decode_connect_process_stream(&body, DEFAULT_EXEC_OUTPUT_BYTES)
    }

    fn read_file(&self, envd_url: &str, access_token: Option<&str>, remote_path: &str, cap: u64) -> Result<Vec<u8>, SandboxError> {
        let url = reqwest::Url::parse_with_params(&format!("{envd_url}/files"), &[("path", remote_path)])
            .map_err(|error| SandboxError::Runtime(error.to_string()))?;
        let mut req = self.client.get(url).timeout(SETUP_TIMEOUT);
        if let Some(token) = access_token {
            req = req.header("X-Access-Token", token);
        }
        let response = req
            .send()
            .map_err(|error| SandboxError::Runtime(format!("E2B file download failed: {error}")))?;
        let code = response.status();
        if !code.is_success() {
            return Err(SandboxError::invalid("invalid_artifact_path", format!("`{remote_path}` could not be read ({code}).")));
        }
        let bytes = response
            .bytes()
            .map_err(|error| SandboxError::Runtime(format!("E2B file body failed: {error}")))?;
        if bytes.len() as u64 > cap {
            return Err(SandboxError::invalid("artifact_too_large", format!("`{remote_path}` is larger than {cap} bytes.")));
        }
        Ok(bytes.to_vec())
    }

    fn read_file_stream(
        &self,
        envd_url: &str,
        access_token: Option<&str>,
        remote_path: &str,
        cap: u64,
    ) -> Result<Box<dyn std::io::Read + Send>, SandboxError> {
        let url = reqwest::Url::parse_with_params(&format!("{envd_url}/files"), &[("path", remote_path)])
            .map_err(|error| SandboxError::Runtime(error.to_string()))?;
        let mut req = self.client.get(url).timeout(SETUP_TIMEOUT);
        if let Some(token) = access_token {
            req = req.header("X-Access-Token", token);
        }
        let response = req
            .send()
            .map_err(|error| SandboxError::Runtime(format!("E2B file download failed: {error}")))?;
        let code = response.status();
        if !code.is_success() {
            return Err(SandboxError::invalid("invalid_artifact_path", format!("`{remote_path}` could not be read ({code}).")));
        }
        if let Some(len) = response.content_length() {
            if len > cap {
                return Err(SandboxError::invalid("artifact_too_large", format!("`{remote_path}` is larger than {cap} bytes.")));
            }
        }
        Ok(Box::new(response))
    }

    fn upload_file(&self, envd_url: &str, access_token: Option<&str>, remote_path: &str, bytes: Vec<u8>) -> Result<(), SandboxError> {
        let url = reqwest::Url::parse_with_params(&format!("{envd_url}/files"), &[("path", remote_path)])
            .map_err(|error| SandboxError::Runtime(error.to_string()))?;
        let mut req = self.client.post(url).header("Content-Type", "application/octet-stream").timeout(SETUP_TIMEOUT).body(bytes);
        if let Some(token) = access_token {
            req = req.header("X-Access-Token", token);
        }
        let response = req.send().map_err(|error| SandboxError::Runtime(format!("E2B file upload failed: {error}")))?;
        let code = response.status();
        if code.is_success() {
            Ok(())
        } else {
            let body = response.text().unwrap_or_default();
            Err(SandboxError::Runtime(format!("E2B file upload failed ({code}): {body}")))
        }
    }

    fn delete_sandbox(&self, config: &E2bConfig, sandbox_id: &str) -> Result<(), SandboxError> {
        let url = format!("{}/sandboxes/{sandbox_id}", config.api_url);
        let response = self
            .client
            .delete(&url)
            .header("X-API-Key", config.api_key.as_str())
            .timeout(Duration::from_secs(30))
            .send()
            .map_err(|error| SandboxError::Runtime(format!("E2B delete request failed: {error}")))?;
        let code = response.status();
        if code.is_success() || code == reqwest::StatusCode::NOT_FOUND {
            Ok(())
        } else {
            let body = response.text().unwrap_or_default();
            Err(SandboxError::Runtime(format!("E2B delete failed ({code}): {body}")))
        }
    }
}

struct LiveE2bSandbox {
    remote_id: String,
    envd_url: String,
    access_token: Option<Zeroizing<String>>,
    redactor: Redactor,
    /// The source repository on the host, and the task's base and branch.
    repo: std::path::PathBuf,
    base: String,
    branch: TaskBranch,
}

impl LiveE2bSandbox {
    fn run(&self, transport: &dyn E2bTransport, argv: &[&str], cwd: &str, timeout: Duration) -> Result<ProcessOutput, SandboxError> {
        let spec = ExecSpec { argv: argv.iter().map(|arg| (*arg).to_string()).collect(), timeout, ..ExecSpec::default() };
        transport.exec_command(&self.envd_url, self.access_token.as_deref().map(String::as_str), &spec, cwd)
    }

    /// Runs a setup command, failing on a non-zero exit.
    fn setup(&self, transport: &dyn E2bTransport, argv: &[&str], cwd: &str) -> Result<ProcessOutput, SandboxError> {
        let out = self.run(transport, argv, cwd, SETUP_TIMEOUT)?;
        if out.success() {
            Ok(out)
        } else {
            let (stderr, _) = self.redactor.text(&out.stderr_text());
            Err(SandboxError::Runtime(format!("`{}` failed in the VM: {}", argv.join(" "), stderr.trim())))
        }
    }
}

/// A bundle of `base` from the host repository, as bytes to upload.
fn bundle_base(repo: &std::path::Path, base: &str, path: &std::path::Path) -> Result<Vec<u8>, SandboxError> {
    write_base_bundle(repo, base, path)?;
    let bytes = std::fs::read(path).map_err(|error| SandboxError::Runtime(error.to_string()));
    std::fs::remove_file(path).ok();
    bytes
}

/// Factory sandbox provider backed by E2B Firecracker microVMs.
pub struct E2bSandboxProvider {
    config: Option<E2bConfig>,
    transport: Arc<dyn E2bTransport>,
    live: Mutex<BTreeMap<String, LiveE2bSandbox>>,
}

impl E2bSandboxProvider {
    pub fn new(config: Option<E2bConfig>, transport: Arc<dyn E2bTransport>) -> Self {
        Self { config, transport, live: Mutex::default() }
    }

    pub fn from_env(read_env: impl Fn(&str) -> Option<String>) -> Self {
        let config = E2bConfig::from_env(read_env);
        let transport: Arc<dyn E2bTransport> = match HttpE2bTransport::new() {
            Ok(http) => Arc::new(http),
            Err(_) => Arc::new(UnavailableTransport),
        };
        Self::new(config, transport)
    }

    fn with_live<T>(&self, handle: &SandboxHandle, f: impl FnOnce(&LiveE2bSandbox) -> Result<T, SandboxError>) -> Result<T, SandboxError> {
        let live = self.live.lock().unwrap_or_else(PoisonError::into_inner);
        let sandbox = live.get(&handle.id).ok_or_else(|| SandboxError::NotFound(handle.id.clone()))?;
        f(sandbox)
    }

    pub fn live_ids(&self) -> Vec<String> {
        self.live.lock().unwrap_or_else(PoisonError::into_inner).keys().cloned().collect()
    }
}

pub struct UnavailableTransport;

impl E2bTransport for UnavailableTransport {
    fn create_sandbox(&self, _: &E2bConfig, _: &E2bCreateRequest) -> Result<E2bCreatedSandbox, SandboxError> {
        Err(SandboxError::Unavailable { provider: "e2b", reason: "HTTP client could not initialize".into() })
    }
    fn exec_command(&self, _: &str, _: Option<&str>, _: &ExecSpec, _: &str) -> Result<ProcessOutput, SandboxError> {
        Err(SandboxError::Unavailable { provider: "e2b", reason: "HTTP client could not initialize".into() })
    }
    fn read_file(&self, _: &str, _: Option<&str>, _: &str, _: u64) -> Result<Vec<u8>, SandboxError> {
        Err(SandboxError::Unavailable { provider: "e2b", reason: "HTTP client could not initialize".into() })
    }
    fn upload_file(&self, _: &str, _: Option<&str>, _: &str, _: Vec<u8>) -> Result<(), SandboxError> {
        Err(SandboxError::Unavailable { provider: "e2b", reason: "HTTP client could not initialize".into() })
    }
    fn delete_sandbox(&self, _: &E2bConfig, _: &str) -> Result<(), SandboxError> {
        Ok(())
    }
}

impl SandboxProvider for E2bSandboxProvider {
    fn kind(&self) -> SandboxProviderKind {
        SandboxProviderKind::E2b
    }

    fn preflight(&self, _request: &PreflightRequest) -> Result<PreflightReport, SandboxError> {
        let Some(config) = &self.config else {
            return Ok(PreflightReport {
                kind: self.kind(),
                available: false,
                engine: Some("e2b".into()),
                version: None,
                rootless: Some(true),
                vm_isolated: Some(true),
                egress_enforced: true,
                checks: vec![PreflightCheck::new(
                    "api_key_set",
                    false,
                    "Set BRIDGE_FACTORY_E2B_API_KEY to run Factory tasks in hosted or self-hosted E2B microVMs.",
                )],
                capabilities: super::sandbox::SandboxCapabilities::default(),
            });
        };
        let url_ok = config.api_url.starts_with("https://") || config.api_url.starts_with("http://");
        let checks = vec![
            PreflightCheck::new("api_key_set", true, "E2B API key is configured."),
            PreflightCheck::new(
                "api_endpoint",
                url_ok,
                format!("endpoint: {} (template: {})", config.api_url, config.template_id),
            ),
        ];
        Ok(PreflightReport {
            kind: self.kind(),
            available: url_ok,
            engine: Some("e2b".into()),
            version: Some(config.template_id.clone()),
            rootless: Some(true),
            vm_isolated: Some(true),
            egress_enforced: true,
            checks,
            capabilities: super::sandbox::SandboxCapabilities::default(),
        })
    }

    fn prepare(&self, task: &TaskSpec, egress: &EgressPolicy, secrets: &ScopedSecretGrant) -> Result<SandboxHandle, SandboxError> {
        let config = self.config.as_ref().ok_or_else(|| SandboxError::Unavailable {
            provider: "e2b",
            reason: "BRIDGE_FACTORY_E2B_API_KEY is not set".into(),
        })?;
        if secrets.git_token.is_some() {
            return Err(SandboxError::invalid("token_not_allowed", "An E2B sandbox never holds a Factory GitHub token: the branch comes out as a bundle."));
        }
        secrets.refuse_injected("E2B")?;
        let repo = task
            .local_repo
            .clone()
            .ok_or_else(|| SandboxError::invalid("no_local_repo", "An E2B sandbox is seeded from a local repository."))?;
        let base = super::sandbox::resolve_base(&repo, &task.base_ref)?;
        let staging = std::env::temp_dir().join(format!("bridge-e2b-{}.bundle", new_sandbox_id()?));
        let bundle = bundle_base(&repo, &base, &staging)?;

        let mut metadata = BTreeMap::new();
        metadata.insert("runId".into(), task.run_id.clone());
        metadata.insert("taskId".into(), task.task_id.clone());
        metadata.insert("repo".into(), task.repo.to_string());
        metadata.insert("branch".into(), task.branch.as_str().to_string());
        let (allow_internet_access, network) = e2b_network(egress);
        let created = self.transport.create_sandbox(
            config,
            &E2bCreateRequest { template_id: config.template_id.clone(), timeout: config.timeout_seconds, metadata, allow_internet_access, network },
        )?;

        let domain = created.domain.as_deref().unwrap_or(&config.domain);
        let mut scrub_values = vec![config.api_key.as_str().to_string()];
        if let Some(token) = &created.envd_access_token {
            scrub_values.push(token.clone());
        }
        let sandbox = LiveE2bSandbox {
            envd_url: envd_base_url(&created.sandbox_id, domain),
            remote_id: created.sandbox_id.clone(),
            access_token: created.envd_access_token.clone().map(Zeroizing::new),
            redactor: Redactor::new(scrub_values),
            repo,
            base: base.clone(),
            branch: task.branch.clone(),
        };

        // Seed the VM; a failure deletes it rather than leaving it billed.
        let bundle_path = format!("{E2B_BUNDLES}/base.bundle");
        let seeded = self
            .transport
            .upload_file(&sandbox.envd_url, sandbox.access_token.as_deref().map(String::as_str), &bundle_path, bundle)
            // `git clone` of the bundle would copy nothing: its one ref is
            // outside refs/heads. Fetch that ref by name instead.
            .and_then(|()| sandbox.setup(self.transport.as_ref(), &["git", "init", "--quiet", E2B_WORKSPACE], "/home/user"))
            .and_then(|_| {
                sandbox.setup(
                    self.transport.as_ref(),
                    &["git", "fetch", "--quiet", "--no-tags", &bundle_path, "+refs/bridge-factory/*:refs/bridge-factory/*"],
                    E2B_WORKSPACE,
                )
            })
            .and_then(|_| sandbox.setup(self.transport.as_ref(), &["git", "checkout", "-q", "-B", task.branch.as_str(), &base], E2B_WORKSPACE))
            .and_then(|_| sandbox.setup(self.transport.as_ref(), &["git", "config", "user.name", super::sandbox::FALLBACK_COMMITTER.0], E2B_WORKSPACE))
            .and_then(|_| sandbox.setup(self.transport.as_ref(), &["git", "config", "user.email", super::sandbox::FALLBACK_COMMITTER.1], E2B_WORKSPACE));
        if let Err(error) = seeded {
            self.transport.delete_sandbox(config, &created.sandbox_id).ok();
            return Err(error);
        }

        let id = created.sandbox_id.clone();
        let template = if created.template_id.is_empty() { &config.template_id } else { &created.template_id };
        let digest = Some(format!("e2b:{template}"));
        self.live.lock().unwrap_or_else(PoisonError::into_inner).insert(id.clone(), sandbox);
        Ok(SandboxHandle { id, kind: self.kind(), run_id: task.run_id.clone(), task_id: task.task_id.clone(), sandbox_digest: digest, created_at: Utc::now() })
    }

    fn exec(&self, handle: &SandboxHandle, spec: &ExecSpec) -> Result<ExecOutput, SandboxError> {
        validate_exec(spec)?;
        self.with_live(handle, |sandbox| {
            let cwd = match &spec.workdir {
                Some(rel) => format!("{E2B_WORKSPACE}/{rel}"),
                None => E2B_WORKSPACE.to_string(),
            };
            let output = self
                .transport
                .exec_command(&sandbox.envd_url, sandbox.access_token.as_deref().map(String::as_str), spec, &cwd)?;
            Ok(scrubbed_exec(output, &sandbox.redactor))
        })
    }

    fn collect_artifacts(&self, handle: &SandboxHandle, paths: &[String]) -> Result<Vec<CollectedArtifact>, SandboxError> {
        validate_artifact_paths(paths)?;
        self.with_live(handle, |sandbox| {
            let mut total = 0u64;
            let mut artifacts = Vec::with_capacity(paths.len());
            for rel in paths {
                let remote = format!("{E2B_WORKSPACE}/{rel}");
                let bytes = self
                    .transport
                    .read_file(&sandbox.envd_url, sandbox.access_token.as_deref().map(String::as_str), &remote, MAX_ARTIFACT_FILE_BYTES)?;
                if bytes.len() as u64 > MAX_ARTIFACT_FILE_BYTES {
                    return Err(SandboxError::invalid("artifact_too_large", format!("`{rel}` is larger than 50 MiB.")));
                }
                total += bytes.len() as u64;
                if total > MAX_ARTIFACT_CALL_BYTES {
                    return Err(SandboxError::invalid("artifact_too_large", "The artifacts are larger than 200 MiB together."));
                }
                artifacts.push(scrubbed_artifact(rel.clone(), &bytes, &sandbox.redactor));
            }
            Ok(artifacts)
        })
    }

    fn export_file(&self, handle: &SandboxHandle, path: &str, dest: &std::path::Path, max_bytes: u64) -> Result<super::sandbox::ExportedFile, SandboxError> {
        super::sandbox::validate_export_request(path, max_bytes)?;
        self.with_live(handle, |sandbox| {
            let remote = format!("{E2B_WORKSPACE}/{path}");
            let mut reader = self.transport.read_file_stream(
                &sandbox.envd_url,
                sandbox.access_token.as_deref().map(String::as_str),
                &remote,
                max_bytes,
            )?;
            super::sandbox::stream_scrub_and_hash(&mut reader, path, dest, max_bytes, &sandbox.redactor)
        })
    }

    /// Bundles the task branch inside the VM, downloads it, and fetches only
    /// that ref into the source repository. A branch with no new commits has
    /// nothing to bundle and is reported as such, with no ref written.
    fn export_branch(&self, handle: &SandboxHandle) -> Result<ExportedBranch, SandboxError> {
        self.with_live(handle, |sandbox| {
            let transport = self.transport.as_ref();
            let branch = sandbox.branch.as_str();
            let refname = format!("refs/heads/{branch}");
            let head = sandbox.setup(transport, &["git", "rev-parse", "--verify", &refname], E2B_WORKSPACE)?;
            let head = String::from_utf8_lossy(&head.stdout).trim().to_string();
            if head.len() < 40 || !head.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(SandboxError::invalid("branch_missing", format!("The VM has no {branch} branch.")));
            }
            if head == sandbox.base {
                return Ok(ExportedBranch { branch: branch.to_string(), head, base: sandbox.base.clone(), commits: 0 });
            }
            let out_path = format!("{E2B_BUNDLES}/out.bundle");
            let not_base = format!("^{}", sandbox.base);
            sandbox.setup(transport, &["git", "bundle", "create", "--quiet", &out_path, &refname, &not_base], E2B_WORKSPACE)?;
            let bytes = transport.read_file(&sandbox.envd_url, sandbox.access_token.as_deref().map(String::as_str), &out_path, MAX_BUNDLE_BYTES)?;
            let local = std::env::temp_dir().join(format!("bridge-e2b-out-{}.bundle", new_sandbox_id()?));
            std::fs::write(&local, &bytes).map_err(|error| SandboxError::Runtime(error.to_string()))?;
            let exported = fetch_bundled_branch(&sandbox.repo, &local, &sandbox.branch, &sandbox.base, head);
            std::fs::remove_file(&local).ok();
            exported
        })
    }

    fn teardown(&self, handle: &SandboxHandle) -> Result<(), SandboxError> {
        let Some(sandbox) = self.live.lock().unwrap_or_else(PoisonError::into_inner).remove(&handle.id) else {
            return Ok(());
        };
        let mut failures = Vec::new();
        if let Some(config) = &self.config {
            if let Err(error) = self.transport.delete_sandbox(config, &sandbox.remote_id) {
                failures.push(error.to_string());
            }
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(SandboxError::Teardown(failures))
        }
    }
}

#[cfg(test)]
#[path = "sandbox_e2b_tests.rs"]
mod tests;
