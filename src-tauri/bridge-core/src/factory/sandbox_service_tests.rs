use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use super::*;
use crate::factory::sandbox::ProcessOutput;
use crate::factory::sandbox_container::{CliCall, Engine};

/// An engine that answers just what preflight asks.
#[derive(Default)]
struct FakeEngine {
    running: AtomicBool,
    detected: AtomicUsize,
}

impl ContainerCli for FakeEngine {
    fn engine(&self) -> Engine {
        Engine::Docker
    }

    fn run(&self, call: CliCall<'_>) -> std::io::Result<ProcessOutput> {
        let ok = |stdout: &str| ProcessOutput { status: Some(0), stdout: stdout.as_bytes().to_vec(), ..ProcessOutput::default() };
        let fail = |stderr: &str| ProcessOutput { status: Some(1), stderr: stderr.as_bytes().to_vec(), ..ProcessOutput::default() };
        let args: Vec<&str> = call.args.iter().map(String::as_str).collect();
        Ok(match args.as_slice() {
            ["info", ..] if self.running.load(Ordering::SeqCst) => {
                ok(r#"{"ServerVersion":"29.0.1","SecurityOptions":["name=seccomp","name=rootless"],"OperatingSystem":"Ubuntu 24.04"}"#)
            }
            ["info", ..] => fail("Cannot connect to the Docker daemon"),
            ["network", "inspect", "bridge", ..] => ok("127.0.0.1\n"),
            ["image", "ls", ..] => ok("bridge-factory-snapshot:0123456789abcdef0123456789abcdef\n"),
            ["image", "inspect", ..] => fail("No such image"),
            _ => fail("unexpected"),
        })
    }
}

fn service(engine: Option<Arc<FakeEngine>>, env: &'static [(&'static str, &'static str)]) -> SandboxService {
    let detect: DetectEngine = Box::new(move || {
        let engine = engine.clone()?;
        engine.detected.fetch_add(1, Ordering::SeqCst);
        Some(engine as Arc<dyn ContainerCli>)
    });
    let read_env: ReadEnv = Box::new(move |key| env.iter().find(|(name, _)| *name == key).map(|(_, value)| (*value).to_string()));
    SandboxService::with_parts("test".into(), std::env::temp_dir().join("bridge-factory-service-test"), detect, read_env)
}

fn status(result: &wire::SandboxPreflightResult, kind: SandboxProviderKind) -> &wire::FactorySandboxStatus {
    result.providers.iter().find(|status| status.kind == kind).unwrap()
}

#[test]
fn without_an_engine_the_container_is_unavailable_with_a_reason_not_an_error() {
    let result = service(None, &[]).preflight(None, None);
    assert_eq!(result.providers.iter().map(|status| status.kind).collect::<Vec<_>>(), SandboxProviderKind::ALL);
    let container = status(&result, SandboxProviderKind::Container);
    assert!(!container.available);
    assert!(container.egress_enforced);
    assert_eq!(container.checks.len(), 1);
    assert_eq!((container.checks[0].name.as_str(), container.checks[0].ok), ("engine_found", false));
    let local = status(&result, SandboxProviderKind::LocalWorktree);
    assert!(!local.egress_enforced);
    assert!(local.checks.iter().any(|check| check.name == "egress_enforced" && !check.ok));
    assert!(!result.egress_proxy.listening);
    assert!(result.egress_proxy.error.is_some());
    assert_eq!(result.github_app, wire::FactoryGithubAppStatus { configured: false, error: None });
    assert_eq!(result.snapshots, wire::FactorySnapshotCacheStatus { cached: 0, capacity: 8 });
    assert!(result.live_sandboxes.is_empty());
}

#[test]
fn a_stopped_engine_reports_unreachable_and_a_started_one_is_ready() {
    let engine = Arc::new(FakeEngine::default());
    let service = service(Some(engine.clone()), &[]);
    let stopped = service.preflight(Some(SandboxProviderKind::Container), None);
    let container = status(&stopped, SandboxProviderKind::Container);
    assert!(!container.available);
    assert_eq!(container.engine.as_deref(), Some("docker"));
    assert!(container.checks.iter().any(|check| check.name == "engine_reachable" && !check.ok && check.detail.contains("Cannot connect")));
    assert!(stopped.egress_proxy.listening, "found an engine: the proxy is up for it");

    engine.running.store(true, Ordering::SeqCst);
    let ready = service.preflight(Some(SandboxProviderKind::Container), None);
    assert_eq!(ready.providers.len(), 1);
    let container = status(&ready, SandboxProviderKind::Container);
    assert!(container.available, "{container:?}");
    assert_eq!(container.version.as_deref(), Some("29.0.1"));
    assert_eq!(container.rootless, Some(true));
    let port = ready.egress_proxy.port.unwrap();
    assert!(container.checks.iter().any(|check| check.name == "egress_proxy" && check.ok && check.detail.contains(&port.to_string())));
    assert!(container.checks.iter().any(|check| check.name == "forwarder_image" && !check.ok));
    assert_eq!(ready.snapshots.cached, 1);
    assert_eq!(engine.detected.load(Ordering::SeqCst), 1, "the provider is built once");
    assert_eq!(stopped.egress_proxy.port, ready.egress_proxy.port, "one proxy for the process");
}

#[test]
fn asking_for_the_local_worktree_alone_never_touches_the_engine() {
    let engine = Arc::new(FakeEngine::default());
    let service = service(Some(engine.clone()), &[]);
    let result = service.preflight(Some(SandboxProviderKind::LocalWorktree), None);
    assert_eq!(result.providers.len(), 1);
    assert_eq!(result.providers[0].kind, SandboxProviderKind::LocalWorktree);
    assert_eq!(engine.detected.load(Ordering::SeqCst), 0);
    assert!(!result.egress_proxy.listening);
}

#[test]
fn admission_is_reported_per_provider_with_its_code_and_reason() {
    let refuse_local = |kind: SandboxProviderKind| match kind {
        SandboxProviderKind::LocalWorktree => Err(AdmissionRefusal::LocalWorktreeTier(crate::factory::machine::AutonomyTier::L3)),
        _ => Ok(()),
    };
    let result = service(None, &[]).preflight(None, Some(&refuse_local));
    let container = status(&result, SandboxProviderKind::Container);
    assert_eq!(container.admission, Some(wire::FactorySandboxAdmission { admitted: true, code: None, reason: None }));
    let local = status(&result, SandboxProviderKind::LocalWorktree).admission.clone().unwrap();
    assert!(!local.admitted);
    assert_eq!(local.code.as_deref(), Some("local_worktree_tier"));
    assert!(local.reason.unwrap().contains("L0 and L1"));
    let unasked = service(None, &[]).preflight(None, None);
    assert!(unasked.providers.iter().all(|status| status.admission.is_none()));
}

#[test]
fn the_remote_kinds_are_reported_but_never_available() {
    let engine = Arc::new(FakeEngine::default());
    let result = service(Some(engine), &[]).preflight(None, None);
    let kinds: Vec<_> = result.providers.iter().map(|status| status.kind).collect();
    assert_eq!(kinds, SandboxProviderKind::ALL);
    let vpc = status(&result, SandboxProviderKind::VpcRunner);
    assert!(!vpc.available);
    assert_eq!(vpc.checks[0].name, "runner_tunnel");
    let microvm = status(&result, SandboxProviderKind::CloudMicrovm);
    assert!(!microvm.available);
    assert_eq!(microvm.vm_isolated, Some(true));
    let names: Vec<_> = microvm.checks.iter().map(|check| check.name.as_str()).collect();
    assert_eq!(names, ["kvm", "firecracker", "kata", "runs_tasks"]);
}

#[test]
fn a_half_set_github_app_is_reported_as_not_configured_with_the_missing_variable() {
    let result = service(None, &[("BRIDGE_FACTORY_GITHUB_APP_ID", "12345")]).preflight(Some(SandboxProviderKind::LocalWorktree), None);
    assert!(!result.github_app.configured);
    assert!(result.github_app.error.unwrap().contains("BRIDGE_FACTORY_GITHUB_INSTALLATION_ID is not set"));
}

#[test]
fn the_instance_label_is_stable_per_database_and_distinct_across_them() {
    let one = instance_label(Path::new("/data/a/bridge.db"));
    assert_eq!(one, instance_label(Path::new("/data/a/bridge.db")));
    assert_ne!(one, instance_label(Path::new("/data/b/bridge.db")));
    assert_eq!(one.len(), 16);
    assert!(one.bytes().all(|b| b.is_ascii_hexdigit()));
}
