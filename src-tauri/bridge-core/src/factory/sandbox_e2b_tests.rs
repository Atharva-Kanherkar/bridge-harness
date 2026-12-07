use std::path::{Path, PathBuf};

use super::*;
use crate::factory::git_tokens::{RepoSlug, TaskBranch};
use crate::factory::test_git::seed_repo;

const API_KEY: &str = "e2b_secret_key_1234567890";
const ENVD_TOKEN: &str = "envd_token_super_secret_9876";

/// A pretend VM: `/home/user` is a host directory and commands run on the
/// host with every `/home/user` path rewritten. Enough to run the real git
/// commands the provider sends, so the bundle round trip is tested for real.
struct FakeVm {
    home: PathBuf,
    created: Mutex<Vec<E2bCreateRequest>>,
    deleted: Mutex<Vec<String>>,
    commands: Mutex<Vec<Vec<String>>>,
    /// Fail the first command whose argv contains this.
    fail_on: Option<&'static str>,
}

impl FakeVm {
    fn new(home: PathBuf) -> Self {
        std::fs::create_dir_all(&home).unwrap();
        Self { home, created: Mutex::default(), deleted: Mutex::default(), commands: Mutex::default(), fail_on: None }
    }

    fn host(&self, path: &str) -> PathBuf {
        match path.strip_prefix("/home/user") {
            Some(rest) => PathBuf::from(format!("{}{rest}", self.home.display())),
            None => PathBuf::from(path),
        }
    }

    fn check_auth(envd_url: &str, access_token: Option<&str>) {
        assert_eq!(envd_url, "https://49983-sbx_test_12345.e2b.app");
        assert_eq!(access_token, Some(ENVD_TOKEN));
    }
}

impl E2bTransport for FakeVm {
    fn create_sandbox(&self, _config: &E2bConfig, request: &E2bCreateRequest) -> Result<E2bCreatedSandbox, SandboxError> {
        self.created.lock().unwrap().push(request.clone());
        Ok(E2bCreatedSandbox {
            sandbox_id: "sbx_test_12345".into(),
            template_id: request.template_id.clone(),
            envd_access_token: Some(ENVD_TOKEN.into()),
            domain: Some("e2b.app".into()),
        })
    }

    fn exec_command(&self, envd_url: &str, access_token: Option<&str>, spec: &ExecSpec, cwd: &str) -> Result<ProcessOutput, SandboxError> {
        Self::check_auth(envd_url, access_token);
        self.commands.lock().unwrap().push(spec.argv.clone());
        if self.fail_on.is_some_and(|needle| spec.argv.iter().any(|arg| arg.contains(needle))) {
            return Ok(ProcessOutput { status: Some(1), stderr: format!("fatal: no ({API_KEY})").into_bytes(), ..ProcessOutput::default() });
        }
        let cwd = self.host(cwd);
        // envd refuses a working directory that does not exist.
        if !cwd.is_dir() {
            return Err(SandboxError::Runtime(format!("E2B envd error: cwd {} does not exist", cwd.display())));
        }
        let argv: Vec<String> = spec.argv.iter().map(|arg| if arg.starts_with("/home/user") { self.host(arg).to_string_lossy().to_string() } else { arg.clone() }).collect();
        let mut command = std::process::Command::new(&argv[0]);
        command
            .args(&argv[1..])
            .current_dir(&cwd)
            .env_clear()
            .env("PATH", std::env::var("PATH").unwrap_or_default())
            .env("HOME", &self.home)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .envs(&spec.env);
        let out = command.output().map_err(|error| SandboxError::Runtime(error.to_string()))?;
        Ok(ProcessOutput { status: out.status.code(), stdout: out.stdout, stderr: out.stderr, timed_out: false, truncated: false })
    }

    fn read_file(&self, envd_url: &str, access_token: Option<&str>, remote_path: &str, cap: u64) -> Result<Vec<u8>, SandboxError> {
        Self::check_auth(envd_url, access_token);
        let bytes = std::fs::read(self.host(remote_path)).map_err(|_| SandboxError::invalid("invalid_artifact_path", format!("`{remote_path}` not found")))?;
        Ok(bytes.into_iter().take(usize::try_from(cap.saturating_add(1)).unwrap_or(usize::MAX)).collect())
    }

    fn upload_file(&self, envd_url: &str, access_token: Option<&str>, remote_path: &str, bytes: Vec<u8>) -> Result<(), SandboxError> {
        Self::check_auth(envd_url, access_token);
        assert!(remote_path.starts_with("/home/user/"), "uploads stay in the VM user's home: {remote_path}");
        let path = self.host(remote_path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).map_err(|error| SandboxError::Runtime(error.to_string()))
    }

    fn delete_sandbox(&self, _config: &E2bConfig, sandbox_id: &str) -> Result<(), SandboxError> {
        self.deleted.lock().unwrap().push(sandbox_id.to_string());
        Ok(())
    }
}

fn task(repo: Option<PathBuf>) -> TaskSpec {
    TaskSpec {
        owner_id: "o".into(),
        org_id: None,
        run_id: "run-1".into(),
        task_id: "task-1".into(),
        repo: RepoSlug::parse("acme/widget").unwrap(),
        base_ref: "main".into(),
        branch: TaskBranch::new("factory/t1").unwrap(),
        snapshot: None,
        local_repo: repo,
        resources: None,
    }
}

fn test_config() -> E2bConfig {
    E2bConfig {
        api_key: Zeroizing::new(API_KEY.into()),
        api_url: DEFAULT_E2B_API_URL.into(),
        domain: DEFAULT_E2B_DOMAIN.into(),
        template_id: DEFAULT_E2B_TEMPLATE.into(),
        timeout_seconds: DEFAULT_SANDBOX_TIMEOUT_SECS,
    }
}

fn sh(provider: &E2bSandboxProvider, handle: &SandboxHandle, script: &str) -> ExecOutput {
    provider.exec(handle, &ExecSpec { argv: vec!["sh".into(), "-c".into(), script.into()], timeout: Duration::from_secs(30), ..Default::default() }).unwrap()
}

fn rev(repo: &Path, home: &Path, refname: &str) -> Option<String> {
    let out = crate::factory::test_git::git(repo, home, &["rev-parse", "--verify", "--quiet", refname]);
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

#[test]
fn preflight_reports_unavailable_without_api_key_and_never_leaks_key() {
    let dir = tempfile::tempdir().unwrap();
    let unconfigured = E2bSandboxProvider::new(None, Arc::new(FakeVm::new(dir.path().join("vm"))));
    let report = unconfigured.preflight(&PreflightRequest::default()).unwrap();
    assert_eq!(report.kind, SandboxProviderKind::E2b);
    assert!(!report.available);
    assert!(report.checks[0].detail.contains("BRIDGE_FACTORY_E2B_API_KEY"));

    let configured = E2bSandboxProvider::new(Some(test_config()), Arc::new(FakeVm::new(dir.path().join("vm"))));
    let report = configured.preflight(&PreflightRequest::default()).unwrap();
    assert!(report.available);
    assert!(!format!("{report:?}").contains(API_KEY));
    assert!(!format!("{:?}", test_config()).contains(API_KEY));
}

#[test]
fn a_bare_e2b_api_key_never_routes_factory_runs_to_a_cloud_vm() {
    let env = |key: &str| (key == "E2B_API_KEY").then(|| "e2b_exported_for_other_tools".to_string());
    assert!(E2bConfig::from_env(env).is_none());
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

#[test]
fn guardrail_keeps_the_internet_and_denies_private_space() {
    let (internet, network) = e2b_network(&EgressPolicy::guardrail());
    assert_eq!(internet, Some(true));
    let network = network.unwrap();
    assert!(network.allow_out.is_empty());
    for cidr in ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10"] {
        assert!(network.deny_out.contains(&cidr.to_string()), "{cidr}");
    }
    let opened = EgressPolicy::guardrail_with_private(&["10.20.0.0/16".into()]).unwrap();
    assert_eq!(e2b_network(&opened).1.unwrap().allow_out, vec!["10.20.0.0/16"]);
}

#[test]
fn allowlist_opens_only_its_hosts_and_an_empty_one_cuts_the_internet() {
    let policy = EgressPolicy::parse(&["registry.npmjs.org".into(), "*.github.com:443".into()], &[]).unwrap();
    let (internet, network) = e2b_network(&policy);
    assert_eq!(internet, Some(true));
    let network = network.unwrap();
    assert_eq!(network.allow_out, vec!["*.github.com", "registry.npmjs.org"]);
    assert_eq!(network.deny_out, vec!["0.0.0.0/0"]);
    let wire = serde_json::to_value(E2bCreateRequest {
        template_id: "base".into(),
        timeout: 60,
        metadata: BTreeMap::new(),
        allow_internet_access: Some(true),
        network: Some(network),
    })
    .unwrap();
    assert_eq!(wire["templateID"], "base");
    assert_eq!(wire["allow_internet_access"], true);
    assert_eq!(wire["network"]["denyOut"], json!(["0.0.0.0/0"]));

    assert_eq!(e2b_network(&EgressPolicy::deny_all()), (Some(false), None));
}

#[test]
fn the_repo_goes_in_as_a_bundle_and_only_the_task_branch_comes_back() {
    let dir = tempfile::tempdir().unwrap();
    let (_, home, repo) = seed_repo(dir.path());
    let vm = Arc::new(FakeVm::new(dir.path().join("vm")));
    let provider = E2bSandboxProvider::new(Some(test_config()), vm.clone());
    let base = rev(&repo, &home, "refs/heads/main").unwrap();

    let handle = provider.prepare(&task(Some(repo.clone())), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
    assert_eq!(handle.id, "sbx_test_12345");
    assert_eq!(handle.sandbox_digest.as_deref(), Some("e2b:base"));
    let created = vm.created.lock().unwrap()[0].clone();
    assert_eq!(created.metadata["branch"], "factory/t1");
    assert_eq!(created.allow_internet_access, Some(true));
    assert!(rev(&repo, &home, "refs/bridge-factory/x").is_none());
    let hidden = crate::factory::test_git::git(&repo, &home, &["for-each-ref", "refs/bridge-factory"]);
    assert!(hidden.stdout.is_empty(), "the bundle's temporary ref is gone");

    let head = sh(&provider, &handle, "git rev-parse HEAD && git symbolic-ref --short HEAD");
    assert_eq!(head.stdout, format!("{base}\nfactory/t1\n"));

    // Nothing new yet: nothing to bring back, and no ref is written.
    let unchanged = provider.export_branch(&handle).unwrap();
    assert_eq!(unchanged.commits, 0);
    assert!(rev(&repo, &home, "refs/heads/factory/t1").is_none());

    let out = sh(&provider, &handle, "echo fixed > fix.txt && git add fix.txt && git commit -qm fix && git branch side");
    assert_eq!(out.exit_code, Some(0), "{out:?}");
    let exported = provider.export_branch(&handle).unwrap();
    assert_eq!(exported.branch, "factory/t1");
    assert_eq!(exported.base, base);
    assert_eq!(exported.commits, 1);
    assert_eq!(rev(&repo, &home, "refs/heads/factory/t1").as_deref(), Some(exported.head.as_str()));
    assert!(rev(&repo, &home, "refs/heads/side").is_none());

    provider.teardown(&handle).unwrap();
    provider.teardown(&handle).unwrap();
    assert_eq!(*vm.deleted.lock().unwrap(), vec!["sbx_test_12345"]);
    assert!(provider.live_ids().is_empty());
}

#[test]
fn a_seed_failure_deletes_the_vm_and_scrubs_the_error() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let mut vm = FakeVm::new(dir.path().join("vm"));
    vm.fail_on = Some("checkout");
    let vm = Arc::new(vm);
    let provider = E2bSandboxProvider::new(Some(test_config()), vm.clone());
    let err = provider.prepare(&task(Some(repo)), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap_err();
    assert!(!err.to_string().contains(API_KEY), "{err}");
    assert_eq!(*vm.deleted.lock().unwrap(), vec!["sbx_test_12345"], "a half-seeded VM is not left running");
    assert!(provider.live_ids().is_empty());
}

#[test]
fn prepare_needs_a_local_repo_and_refuses_a_github_token() {
    let dir = tempfile::tempdir().unwrap();
    let vm = Arc::new(FakeVm::new(dir.path().join("vm")));
    let provider = E2bSandboxProvider::new(Some(test_config()), vm.clone());
    assert_eq!(provider.prepare(&task(None), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap_err().code(), "no_local_repo");
    let token = crate::factory::git_tokens::EphemeralToken::new(
        "ghs_0123456789abcdef0123456789abcdef0123".into(),
        RepoSlug::parse("acme/widget").unwrap(),
        Utc::now() + chrono::Duration::minutes(5),
    );
    let grant = ScopedSecretGrant { git_token: Some(Arc::new(token)), ..ScopedSecretGrant::default() };
    assert_eq!(provider.prepare(&task(None), &EgressPolicy::guardrail(), &grant).unwrap_err().code(), "token_not_allowed");
    let injected = ScopedSecretGrant { injected: vec![crate::factory::sandbox::tests::injected_secret("MODEL_KEY")], ..ScopedSecretGrant::default() };
    assert_eq!(provider.prepare(&task(None), &EgressPolicy::guardrail(), &injected).unwrap_err().code(), "secret_injection_unsupported");
    assert!(vm.created.lock().unwrap().is_empty(), "no VM is billed for a refused task");
}

#[test]
fn exec_and_artifacts_are_scrubbed() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let provider = E2bSandboxProvider::new(Some(test_config()), Arc::new(FakeVm::new(dir.path().join("vm"))));
    let handle = provider.prepare(&task(Some(repo)), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
    let out = sh(&provider, &handle, &format!("echo api={API_KEY} envd={ENVD_TOKEN} | tee report.txt"));
    assert!(!out.stdout.contains(API_KEY) && !out.stdout.contains(ENVD_TOKEN));
    assert_eq!(out.redactions, 2);
    let artifacts = provider.collect_artifacts(&handle, &["report.txt".into()]).unwrap();
    assert!(!String::from_utf8_lossy(&artifacts[0].bytes).contains(API_KEY));
    provider.teardown(&handle).unwrap();
}

fn frame(value: Value) -> Vec<u8> {
    encode_connect_frame(&serde_json::to_vec(&value).unwrap()).unwrap()
}

fn end_of_stream(body: &[u8]) -> Vec<u8> {
    let mut out = vec![0x02];
    out.extend_from_slice(&u32::try_from(body.len()).unwrap().to_be_bytes());
    out.extend_from_slice(body);
    out
}

#[test]
fn connect_rpc_stream_decoder_parses_stdout_stderr_and_exit_code() {
    let mut stream = Vec::new();
    stream.extend(frame(json!({"event": {"data": {"stdout": STANDARD.encode("hello\n")}}})));
    stream.extend(frame(json!({"event": {"data": {"stderr": STANDARD.encode("warn\n")}}})));
    stream.extend(frame(json!({"event": {"end": {"exitCode": 3, "exited": true}}})));
    stream.extend(end_of_stream(b"{}"));
    let output = decode_connect_process_stream(&stream, 1024).unwrap();
    assert_eq!(output.status, Some(3));
    assert_eq!(output.stdout, b"hello\n");
    assert_eq!(output.stderr, b"warn\n");
    assert!(!output.truncated);
}

#[test]
fn a_clean_exit_has_no_exit_code_on_the_wire_and_still_succeeds() {
    // envd's exit_code is a proto3 sint32: protobuf JSON omits it at 0.
    let mut stream = frame(json!({"event": {"end": {"exited": true, "status": "exit status 0"}}}));
    stream.extend(end_of_stream(b"{}"));
    assert_eq!(decode_connect_process_stream(&stream, 1024).unwrap().status, Some(0));
}

#[test]
fn a_process_error_is_not_reported_as_success() {
    let stream = frame(json!({"event": {"end": {"exited": false, "error": "signal: killed"}}}));
    let output = decode_connect_process_stream(&stream, 1024).unwrap();
    assert_eq!(output.status, None);
    assert!(output.stderr_text().contains("signal: killed"));
}

#[test]
fn only_the_first_end_counts_and_its_error_note_is_capped() {
    let mut stream = frame(json!({"event": {"end": {"exitCode": 2, "error": "x".repeat(10_000)}}}));
    for _ in 0..50 {
        stream.extend(frame(json!({"event": {"end": {"exitCode": 0, "error": "again"}}})));
    }
    let output = decode_connect_process_stream(&stream, 16).unwrap();
    assert_eq!(output.status, Some(2));
    assert!(output.stderr.len() <= MAX_ERROR_NOTE + 8, "{}", output.stderr.len());
}

#[test]
fn decoder_caps_output_and_rejects_truncated_frames() {
    let stream = frame(json!({"event": {"data": {"stdout": STANDARD.encode("0123456789")}}}));
    let output = decode_connect_process_stream(&stream, 4).unwrap();
    assert_eq!(output.stdout, b"0123");
    assert!(output.truncated);
    assert!(decode_connect_process_stream(&stream[..stream.len() - 1], 1024).is_err());
    assert!(decode_connect_process_stream(&[0, 0, 0], 1024).is_err());
    let rpc_error = end_of_stream(br#"{"error":{"code":"not_found","message":"cwd missing"}}"#);
    assert!(decode_connect_process_stream(&rpc_error, 1024).unwrap_err().to_string().contains("cwd missing"));
}

#[test]
fn export_file_streams_over_50_mib_without_calling_buffered_read_file() {
    use sha2::{Digest as _, Sha256};

    struct ChunkedReader {
        prefix: Vec<u8>,
        prefix_pos: usize,
        remaining_fill: u64,
    }

    impl std::io::Read for ChunkedReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.prefix_pos < self.prefix.len() {
                let n = (self.prefix.len() - self.prefix_pos).min(buf.len());
                buf[..n].copy_from_slice(&self.prefix[self.prefix_pos..self.prefix_pos + n]);
                self.prefix_pos += n;
                return Ok(n);
            }
            if self.remaining_fill == 0 {
                return Ok(0);
            }
            let n = usize::try_from(self.remaining_fill.min(buf.len() as u64)).unwrap();
            buf[..n].fill(b'A');
            self.remaining_fill -= n as u64;
            Ok(n)
        }
    }

    struct StreamingTransport {
        inner: FakeVm,
        stream_path: String,
        stream_prefix: Vec<u8>,
        stream_fill: u64,
    }

    impl E2bTransport for StreamingTransport {
        fn create_sandbox(&self, config: &E2bConfig, request: &E2bCreateRequest) -> Result<E2bCreatedSandbox, SandboxError> {
            self.inner.create_sandbox(config, request)
        }
        fn exec_command(&self, envd_url: &str, access_token: Option<&str>, spec: &ExecSpec, cwd: &str) -> Result<ProcessOutput, SandboxError> {
            self.inner.exec_command(envd_url, access_token, spec, cwd)
        }
        fn read_file(&self, _envd_url: &str, _access_token: Option<&str>, remote_path: &str, _cap: u64) -> Result<Vec<u8>, SandboxError> {
            panic!("export_file must stream instead of calling read_file for {remote_path}");
        }
        fn read_file_stream(
            &self,
            envd_url: &str,
            access_token: Option<&str>,
            remote_path: &str,
            cap: u64,
        ) -> Result<Box<dyn std::io::Read + Send>, SandboxError> {
            FakeVm::check_auth(envd_url, access_token);
            assert_eq!(remote_path, self.stream_path);
            let total = self.stream_prefix.len() as u64 + self.stream_fill;
            if total > cap {
                return Err(SandboxError::invalid("artifact_too_large", "too large"));
            }
            Ok(Box::new(ChunkedReader {
                prefix: self.stream_prefix.clone(),
                prefix_pos: 0,
                remaining_fill: self.stream_fill,
            }))
        }
        fn upload_file(&self, envd_url: &str, access_token: Option<&str>, remote_path: &str, bytes: Vec<u8>) -> Result<(), SandboxError> {
            self.inner.upload_file(envd_url, access_token, remote_path, bytes)
        }
        fn delete_sandbox(&self, config: &E2bConfig, sandbox_id: &str) -> Result<(), SandboxError> {
            self.inner.delete_sandbox(config, sandbox_id)
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let prefix = format!("header-{ENVD_TOKEN}-end\n").into_bytes();
    let fill = 52 * 1024 * 1024u64;
    let transport = Arc::new(StreamingTransport {
        inner: FakeVm::new(dir.path().join("home")),
        stream_path: format!("{E2B_WORKSPACE}/artifacts/model.bin"),
        stream_prefix: prefix,
        stream_fill: fill,
    });
    let config = E2bConfig { api_key: zeroize::Zeroizing::new(API_KEY.into()), template_id: "base".into(), timeout_seconds: 60, api_url: "https://api.e2b.app".into(), domain: "e2b.app".into() };
    let provider = E2bSandboxProvider::new(Some(config), transport);
    let handle = provider.prepare(&task(Some(repo)), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();

    let dest = dir.path().join("exported.bin");
    let exported = provider.export_file(&handle, "artifacts/model.bin", &dest, 60 * 1024 * 1024).unwrap();
    assert!(exported.redactions > 0, "expected envd token to be scrubbed from stream");
    assert!(exported.bytes > 50 * 1024 * 1024);

    // Verify digest matches disk file and secret never landed on disk.
    let mut file = std::fs::File::open(&dest).unwrap();
    let mut head = vec![0u8; 64];
    std::io::Read::read_exact(&mut file, &mut head).unwrap();
    let head_text = String::from_utf8_lossy(&head);
    assert!(!head_text.contains(ENVD_TOKEN), "secret leaked into exported file: {head_text}");
    let mut hasher = Sha256::new();
    hasher.update(&head);
    std::io::copy(&mut file, &mut hasher).unwrap();
    assert_eq!(exported.sha256, format!("{:x}", hasher.finalize()));

    // Oversized cap is rejected early before writing dest.
    let too_small_dest = dir.path().join("rejected.bin");
    let err = provider.export_file(&handle, "artifacts/model.bin", &too_small_dest, 1024).unwrap_err();
    assert_eq!(err.code(), "artifact_too_large");
    assert!(!too_small_dest.exists());

    provider.teardown(&handle).unwrap();
}
