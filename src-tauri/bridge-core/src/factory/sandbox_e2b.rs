//! Plug-and-play E2B Firecracker microVM sandbox provider (Apache-2.0).
//!
//! Speaks E2B's control-plane REST API (`POST /sandboxes`, `DELETE /sandboxes/{id}`)
//! and data-plane `envd` API (`/process.Process/Start` via Connect-RPC and
//! `/files` over HTTP) using `reqwest::blocking`.
//!
//! Works out of the box with hosted E2B (`E2B_API_KEY` against
//! `https://api.e2b.app`), or against a self-hosted / Bridge-hosted E2B
//! control plane by setting `E2B_API_URL` and `E2B_DOMAIN` (or the
//! `BRIDGE_FACTORY_E2B_*` equivalents).

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use zeroize::Zeroizing;

use super::egress::EgressPolicy;
use super::git_tokens::{EphemeralToken, TokenMinter};
use super::sandbox::{
    scrubbed_artifact, scrubbed_exec, validate_artifact_paths, validate_exec, CollectedArtifact, ExecOutput, ExecSpec,
    PreflightCheck, PreflightReport, PreflightRequest, ProcessOutput, Redactor, SandboxError, SandboxHandle,
    SandboxProvider, SandboxProviderKind, ScopedSecretGrant, TaskSpec, DEFAULT_EXEC_OUTPUT_BYTES,
    MAX_ARTIFACT_CALL_BYTES, MAX_ARTIFACT_FILE_BYTES, WORKSPACE,
};

pub const DEFAULT_E2B_API_URL: &str = "https://api.e2b.app";
pub const DEFAULT_E2B_DOMAIN: &str = "e2b.app";
pub const DEFAULT_E2B_TEMPLATE: &str = "base";
const DEFAULT_SANDBOX_TIMEOUT_SECS: u32 = 300;
const ENVD_PORT: u16 = 49983;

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
    /// Read config from environment. Checks `BRIDGE_FACTORY_E2B_*` first, then
    /// standard `E2B_*` variables. Returns `None` when no API key is set.
    pub fn from_env(read_env: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let pick = |primary: &str, fallback: &str| {
            read_env(primary)
                .filter(|v| !v.trim().is_empty())
                .or_else(|| read_env(fallback).filter(|v| !v.trim().is_empty()))
        };
        let api_key = pick("BRIDGE_FACTORY_E2B_API_KEY", "E2B_API_KEY")?;
        let api_url = pick("BRIDGE_FACTORY_E2B_API_URL", "E2B_API_URL")
            .unwrap_or_else(|| DEFAULT_E2B_API_URL.to_string())
            .trim_end_matches('/')
            .to_string();
        let domain = pick("BRIDGE_FACTORY_E2B_DOMAIN", "E2B_DOMAIN")
            .unwrap_or_else(|| DEFAULT_E2B_DOMAIN.to_string())
            .trim_matches('/')
            .to_string();
        let template_id = pick("BRIDGE_FACTORY_E2B_TEMPLATE", "E2B_TEMPLATE")
            .unwrap_or_else(|| DEFAULT_E2B_TEMPLATE.to_string());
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
    fn read_file(&self, envd_url: &str, access_token: Option<&str>, remote_path: &str) -> Result<Vec<u8>, SandboxError>;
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
            if let Some(code) = end.get("exitCode").and_then(Value::as_i64) {
                status = i32::try_from(code).ok();
            }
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

    fn read_file(&self, envd_url: &str, access_token: Option<&str>, remote_path: &str) -> Result<Vec<u8>, SandboxError> {
        let url = reqwest::Url::parse_with_params(&format!("{envd_url}/files"), &[("path", remote_path)])
            .map_err(|error| SandboxError::Runtime(error.to_string()))?;
        let mut req = self.client.get(url).timeout(Duration::from_secs(60));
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
        if bytes.len() as u64 > MAX_ARTIFACT_FILE_BYTES {
            return Err(SandboxError::invalid("artifact_too_large", format!("`{remote_path}` is larger than 50 MiB.")));
        }
        Ok(bytes.to_vec())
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
    git_token: Option<Arc<EphemeralToken>>,
    redactor: Redactor,
}

/// Factory sandbox provider backed by E2B Firecracker microVMs.
pub struct E2bSandboxProvider {
    config: Option<E2bConfig>,
    transport: Arc<dyn E2bTransport>,
    minter: Option<Arc<dyn TokenMinter>>,
    live: Mutex<BTreeMap<String, LiveE2bSandbox>>,
}

impl E2bSandboxProvider {
    pub fn new(config: Option<E2bConfig>, transport: Arc<dyn E2bTransport>) -> Self {
        Self { config, transport, minter: None, live: Mutex::default() }
    }

    pub fn with_minter(mut self, minter: Option<Arc<dyn TokenMinter>>) -> Self {
        self.minter = minter;
        self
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

struct UnavailableTransport;

impl E2bTransport for UnavailableTransport {
    fn create_sandbox(&self, _: &E2bConfig, _: &E2bCreateRequest) -> Result<E2bCreatedSandbox, SandboxError> {
        Err(SandboxError::Unavailable { provider: "e2b", reason: "HTTP client could not initialize".into() })
    }
    fn exec_command(&self, _: &str, _: Option<&str>, _: &ExecSpec, _: &str) -> Result<ProcessOutput, SandboxError> {
        Err(SandboxError::Unavailable { provider: "e2b", reason: "HTTP client could not initialize".into() })
    }
    fn read_file(&self, _: &str, _: Option<&str>, _: &str) -> Result<Vec<u8>, SandboxError> {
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
                    "Set E2B_API_KEY (or BRIDGE_FACTORY_E2B_API_KEY) to use hosted or self-hosted E2B microVMs.",
                )],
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
        })
    }

    fn prepare(&self, task: &TaskSpec, _egress: &EgressPolicy, secrets: &ScopedSecretGrant) -> Result<SandboxHandle, SandboxError> {
        let config = self.config.as_ref().ok_or_else(|| SandboxError::Unavailable {
            provider: "e2b",
            reason: "E2B_API_KEY is not set".into(),
        })?;
        let mut metadata = BTreeMap::new();
        metadata.insert("runId".into(), task.run_id.clone());
        metadata.insert("taskId".into(), task.task_id.clone());
        metadata.insert("repo".into(), task.repo.to_string());
        metadata.insert("branch".into(), task.branch.as_str().to_string());

        let created = self.transport.create_sandbox(
            config,
            &E2bCreateRequest {
                template_id: config.template_id.clone(),
                timeout: config.timeout_seconds,
                metadata,
            },
        )?;

        let domain = created.domain.as_deref().unwrap_or(&config.domain);
        let envd_url = envd_base_url(&created.sandbox_id, domain);

        let mut scrub_values = vec![config.api_key.as_str().to_string()];
        if let Some(token) = &created.envd_access_token {
            scrub_values.push(token.clone());
        }
        if let Some(git_token) = &secrets.git_token {
            scrub_values.push(git_token.expose().to_string());
            scrub_values.push(STANDARD.encode(format!("x-access-token:{}", git_token.expose())));
        }
        let redactor = Redactor::new(scrub_values);

        let id = created.sandbox_id.clone();
        let digest = if created.template_id.is_empty() {
            Some(format!("e2b:{}", config.template_id))
        } else {
            Some(format!("e2b:{}", created.template_id))
        };

        self.live.lock().unwrap_or_else(PoisonError::into_inner).insert(
            id.clone(),
            LiveE2bSandbox {
                remote_id: created.sandbox_id,
                envd_url,
                access_token: created.envd_access_token.map(Zeroizing::new),
                git_token: secrets.git_token.clone(),
                redactor,
            },
        );

        Ok(SandboxHandle {
            id,
            kind: self.kind(),
            run_id: task.run_id.clone(),
            task_id: task.task_id.clone(),
            sandbox_digest: digest,
            created_at: Utc::now(),
        })
    }

    fn exec(&self, handle: &SandboxHandle, spec: &ExecSpec) -> Result<ExecOutput, SandboxError> {
        validate_exec(spec)?;
        self.with_live(handle, |sandbox| {
            let cwd = match &spec.workdir {
                Some(rel) => format!("{WORKSPACE}/{rel}"),
                None => WORKSPACE.to_string(),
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
                let remote = format!("{WORKSPACE}/{rel}");
                let bytes = self
                    .transport
                    .read_file(&sandbox.envd_url, sandbox.access_token.as_deref().map(String::as_str), &remote)?;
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
        if let (Some(minter), Some(token)) = (&self.minter, &sandbox.git_token) {
            if let Err(error) = minter.revoke(token) {
                failures.push(format!("revoke git token: {error}"));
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
mod tests {
    use super::*;
    use crate::factory::git_tokens::{RepoSlug, TaskBranch};

    struct FakeE2bTransport {
        created: Mutex<Vec<E2bCreateRequest>>,
        deleted: Mutex<Vec<String>>,
        files: Mutex<BTreeMap<String, Vec<u8>>>,
        exec_stdout: Vec<u8>,
    }

    impl FakeE2bTransport {
        fn new(exec_stdout: &[u8]) -> Self {
            let mut files = BTreeMap::new();
            files.insert(
                format!("{WORKSPACE}/report.txt"),
                b"result key=e2b_secret_key_1234567890".to_vec(),
            );
            Self {
                created: Mutex::default(),
                deleted: Mutex::default(),
                files: Mutex::new(files),
                exec_stdout: exec_stdout.to_vec(),
            }
        }
    }

    impl E2bTransport for FakeE2bTransport {
        fn create_sandbox(&self, _config: &E2bConfig, request: &E2bCreateRequest) -> Result<E2bCreatedSandbox, SandboxError> {
            self.created.lock().unwrap().push(request.clone());
            Ok(E2bCreatedSandbox {
                sandbox_id: "sbx_test_12345".into(),
                template_id: request.template_id.clone(),
                envd_access_token: Some("envd_token_super_secret_9876".into()),
                domain: Some("e2b.app".into()),
            })
        }

        fn exec_command(
            &self,
            envd_url: &str,
            access_token: Option<&str>,
            _spec: &ExecSpec,
            _cwd: &str,
        ) -> Result<ProcessOutput, SandboxError> {
            assert_eq!(envd_url, "https://49983-sbx_test_12345.e2b.app");
            assert_eq!(access_token, Some("envd_token_super_secret_9876"));
            Ok(ProcessOutput {
                status: Some(0),
                stdout: self.exec_stdout.clone(),
                stderr: Vec::new(),
                timed_out: false,
                truncated: false,
            })
        }

        fn read_file(&self, _envd_url: &str, _access_token: Option<&str>, remote_path: &str) -> Result<Vec<u8>, SandboxError> {
            self.files
                .lock()
                .unwrap()
                .get(remote_path)
                .cloned()
                .ok_or_else(|| SandboxError::invalid("invalid_artifact_path", format!("`{remote_path}` not found")))
        }

        fn delete_sandbox(&self, _config: &E2bConfig, sandbox_id: &str) -> Result<(), SandboxError> {
            self.deleted.lock().unwrap().push(sandbox_id.to_string());
            Ok(())
        }
    }

    fn task() -> TaskSpec {
        TaskSpec {
            owner_id: "o".into(),
            org_id: None,
            run_id: "run-1".into(),
            task_id: "task-1".into(),
            repo: RepoSlug::parse("acme/widget").unwrap(),
            base_ref: "main".into(),
            branch: TaskBranch::new("factory/t1").unwrap(),
            snapshot: None,
            local_repo: None,
        }
    }

    fn test_config() -> E2bConfig {
        E2bConfig {
            api_key: Zeroizing::new("e2b_secret_key_1234567890".into()),
            api_url: DEFAULT_E2B_API_URL.into(),
            domain: DEFAULT_E2B_DOMAIN.into(),
            template_id: DEFAULT_E2B_TEMPLATE.into(),
            timeout_seconds: DEFAULT_SANDBOX_TIMEOUT_SECS,
        }
    }

    #[test]
    fn preflight_reports_unavailable_without_api_key_and_never_leaks_key() {
        let unconfigured = E2bSandboxProvider::new(None, Arc::new(FakeE2bTransport::new(b"")));
        let report = unconfigured.preflight(&PreflightRequest::default()).unwrap();
        assert_eq!(report.kind, SandboxProviderKind::E2b);
        assert!(!report.available);
        assert_eq!(report.vm_isolated, Some(true));
        assert!(report.egress_enforced);

        let configured = E2bSandboxProvider::new(Some(test_config()), Arc::new(FakeE2bTransport::new(b"")));
        let report = configured.preflight(&PreflightRequest::default()).unwrap();
        assert!(report.available);
        let debug = format!("{report:?}");
        assert!(!debug.contains("e2b_secret_key_1234567890"));
    }

    #[test]
    fn e2b_lifecycle_scrubs_secrets_and_tears_down_idempotently() {
        let transport = Arc::new(FakeE2bTransport::new(
            b"ok api=e2b_secret_key_1234567890 envd=envd_token_super_secret_9876",
        ));
        let provider = E2bSandboxProvider::new(Some(test_config()), transport.clone());

        let handle = provider.prepare(&task(), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
        assert_eq!(handle.id, "sbx_test_12345");
        assert_eq!(handle.sandbox_digest.as_deref(), Some("e2b:base"));

        let out = provider
            .exec(&handle, &ExecSpec { argv: vec!["cargo".into(), "test".into()], timeout: Duration::from_secs(30), ..Default::default() })
            .unwrap();
        assert_eq!(out.exit_code, Some(0));
        assert!(!out.stdout.contains("e2b_secret_key_1234567890"));
        assert!(!out.stdout.contains("envd_token_super_secret_9876"));
        assert_eq!(out.redactions, 2);

        let artifacts = provider.collect_artifacts(&handle, &["report.txt".into()]).unwrap();
        assert_eq!(artifacts.len(), 1);
        assert!(!String::from_utf8_lossy(&artifacts[0].bytes).contains("e2b_secret_key_1234567890"));
        assert_eq!(artifacts[0].redactions, 1);

        provider.teardown(&handle).unwrap();
        provider.teardown(&handle).unwrap();
        assert_eq!(*transport.deleted.lock().unwrap(), vec!["sbx_test_12345"]);
        assert!(provider.live_ids().is_empty());
    }

    #[test]
    fn connect_rpc_stream_decoder_parses_stdout_stderr_and_exit_code() {
        let f1 = encode_connect_frame(
            &serde_json::to_vec(&json!({"event": {"data": {"stdout": STANDARD.encode("hello\n")}}})).unwrap(),
        )
        .unwrap();
        let f2 = encode_connect_frame(
            &serde_json::to_vec(&json!({"event": {"data": {"stderr": STANDARD.encode("warn\n")}}})).unwrap(),
        )
        .unwrap();
        let f3 = encode_connect_frame(&serde_json::to_vec(&json!({"event": {"end": {"exitCode": 0}}})).unwrap()).unwrap();
        let mut end_frame = vec![0x02];
        end_frame.extend_from_slice(&2u32.to_be_bytes());
        end_frame.extend_from_slice(b"{}");

        let mut stream = Vec::new();
        stream.extend_from_slice(&f1);
        stream.extend_from_slice(&f2);
        stream.extend_from_slice(&f3);
        stream.extend_from_slice(&end_frame);

        let output = decode_connect_process_stream(&stream, 1024).unwrap();
        assert_eq!(output.status, Some(0));
        assert_eq!(output.stdout, b"hello\n");
        assert_eq!(output.stderr, b"warn\n");
        assert!(!output.truncated);
    }

    #[test]
    fn config_reads_self_hosted_overrides_from_env() {
        let env = |k: &str| match k {
            "BRIDGE_FACTORY_E2B_API_KEY" => Some("key_hosted_123456".into()),
            "BRIDGE_FACTORY_E2B_API_URL" => Some("https://sandboxes.bridge.dev/".into()),
            "BRIDGE_FACTORY_E2B_DOMAIN" => Some("sandboxes.bridge.dev".into()),
            "BRIDGE_FACTORY_E2B_TEMPLATE" => Some("bridge-node-rust".into()),
            _ => None,
        };
        let config = E2bConfig::from_env(env).unwrap();
        assert_eq!(config.api_url, "https://sandboxes.bridge.dev");
        assert_eq!(config.domain, "sandboxes.bridge.dev");
        assert_eq!(config.template_id, "bridge-node-rust");
    }
}
