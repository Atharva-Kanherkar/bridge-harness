use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use super::*;
use crate::factory::machine::AutonomyTier;
use crate::factory::sandbox::ProcessOutput;
use crate::factory::sandbox_container::{CliCall, Engine};
use crate::factory::sandbox_e2b::UnavailableTransport;
use crate::factory::sandbox_microsandbox::{MsbCall, MsbCli};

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

/// An `msb` that answers just what preflight asks; `doctor` passes or not.
struct FakeMsb {
    healthy: AtomicBool,
}

impl MsbCli for FakeMsb {
    fn run(&self, call: MsbCall<'_>) -> std::io::Result<ProcessOutput> {
        let ok = |stdout: &str| ProcessOutput { status: Some(0), stdout: stdout.as_bytes().to_vec(), ..ProcessOutput::default() };
        Ok(match call.args[0].as_str() {
            "--version" => ok("msb 0.8.4\n"),
            "doctor" if self.healthy.load(Ordering::SeqCst) => ok("ok\n"),
            _ => ProcessOutput { status: Some(1), stderr: b"libkrunfw is missing".to_vec(), ..ProcessOutput::default() },
        })
    }
}

fn healthy_msb() -> Arc<FakeMsb> {
    Arc::new(FakeMsb { healthy: AtomicBool::new(true) })
}

fn service_full(engine: Option<Arc<FakeEngine>>, e2b: bool, msb: Option<Arc<FakeMsb>>, env: &'static [(&'static str, &'static str)]) -> SandboxService {
    let mut service = service_with(engine, e2b, env);
    if let Some(msb) = msb {
        service.microsandbox = Arc::new(MicrosandboxProvider::new(Ok(msb as Arc<dyn MsbCli>), Ok(()), MicrosandboxConfig::from_env(|_| None)));
    }
    service
}

fn service_with(engine: Option<Arc<FakeEngine>>, e2b: bool, env: &'static [(&'static str, &'static str)]) -> SandboxService {
    let detect: DetectEngine = Box::new(move || {
        let engine = engine.clone()?;
        engine.detected.fetch_add(1, Ordering::SeqCst);
        Some(engine as Arc<dyn ContainerCli>)
    });
    let read_env: ReadEnv = Box::new(move |key| env.iter().find(|(name, _)| *name == key).map(|(_, value)| (*value).to_string()));
    let root = tempfile::tempdir().unwrap().keep();
    // E2B's preflight reads only its config, so no transport is needed.
    let e2b = e2b.then(|| {
        let config = E2bConfig {
            api_key: zeroize::Zeroizing::new("e2b_test".into()),
            api_url: "https://api.e2b.app".into(),
            domain: "e2b.app".into(),
            template_id: "base".into(),
            timeout_seconds: 600,
        };
        (config, Arc::new(UnavailableTransport) as Arc<dyn E2bTransport>)
    });
    SandboxService::with_parts("test".into(), root, detect, read_env, SandboxService::test_providers(e2b))
}

fn service(engine: Option<Arc<FakeEngine>>, env: &'static [(&'static str, &'static str)]) -> SandboxService {
    service_with(engine, false, env)
}

fn running_engine() -> Arc<FakeEngine> {
    let engine = Arc::new(FakeEngine::default());
    engine.running.store(true, Ordering::SeqCst);
    engine
}

/// The admission rule of a solo run at `tier`.
fn solo(tier: AutonomyTier) -> impl Fn(SandboxProviderKind) -> Result<(), AdmissionRefusal> {
    let policy = crate::factory::policy_merge::EffectivePolicy::platform_defaults();
    move |kind| crate::factory::admission::decide_provider(kind, tier, false, &policy)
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

// ---------------------------------------------------------------------------
// Auto mode

fn recommended(service: &SandboxService, tier: AutonomyTier) -> (Option<SandboxProviderKind>, Option<String>) {
    let decide = solo(tier);
    let result = service.preflight(None, Some(&decide));
    (result.recommended, result.recommended_reason)
}

#[test]
fn a_high_tier_run_with_no_isolated_sandbox_is_refused_with_how_to_get_one() {
    // No Docker and no E2B key. The local worktree is available but not
    // admitted past L1, so nothing is picked rather than an unconfined one.
    let service = service(None, &[]);
    for tier in [AutonomyTier::L2, AutonomyTier::L3, AutonomyTier::L4] {
        let (kind, reason) = recommended(&service, tier);
        assert_eq!(kind, None, "{tier:?}");
        let reason = reason.unwrap();
        assert!(reason.contains("install microsandbox (`brew install superradcompany/tap/microsandbox`), start Docker or set BRIDGE_FACTORY_E2B_API_KEY"), "{reason}");
        assert!(reason.contains("microsandbox: msb is not on PATH"), "{reason}");
        assert!(reason.contains("container: neither docker nor podman is on PATH"), "{reason}");
        assert!(reason.contains("e2b: Set BRIDGE_FACTORY_E2B_API_KEY"), "{reason}");
    }
    assert_eq!(recommended(&service, AutonomyTier::L1).0, Some(SandboxProviderKind::LocalWorktree));
}

#[test]
fn a_configured_e2b_is_what_a_host_without_docker_gets_at_every_tier() {
    let service = service_with(None, true, &[]);
    for tier in [AutonomyTier::L0, AutonomyTier::L2, AutonomyTier::L4] {
        assert_eq!(recommended(&service, tier), (Some(SandboxProviderKind::E2b), None), "{tier:?}");
    }
}

#[test]
fn a_working_microsandbox_outranks_a_running_engine_and_e2b_at_every_tier() {
    let msb = healthy_msb();
    let service = service_full(Some(running_engine()), true, Some(msb.clone()), &[]);
    for tier in [AutonomyTier::L0, AutonomyTier::L1, AutonomyTier::L2, AutonomyTier::L3, AutonomyTier::L4] {
        assert_eq!(recommended(&service, tier), (Some(SandboxProviderKind::Microsandbox), None), "{tier:?}");
    }
    let result = service.preflight(Some(SandboxProviderKind::Microsandbox), None);
    let status = status(&result, SandboxProviderKind::Microsandbox);
    assert!(status.available && status.egress_enforced && status.vm_isolated == Some(true), "{status:?}");
    assert_eq!(status.version.as_deref(), Some("0.8.4"));

    // msb breaks (say libkrunfw was removed): auto mode falls through.
    msb.healthy.store(false, Ordering::SeqCst);
    assert_eq!(recommended(&service, AutonomyTier::L3).0, Some(SandboxProviderKind::Container));
    let alone = service_full(None, false, Some(msb), &[]);
    let (kind, reason) = recommended(&alone, AutonomyTier::L3);
    assert_eq!(kind, None);
    assert!(reason.unwrap().contains("microsandbox: msb doctor failed: libkrunfw is missing"));
}

#[test]
fn pinning_microsandbox_uses_it_or_says_why_not() {
    let pinned = service_full(Some(running_engine()), true, Some(healthy_msb()), &[("BRIDGE_FACTORY_SANDBOX_PROVIDER", "microsandbox")]);
    assert_eq!(recommended(&pinned, AutonomyTier::L4).0, Some(SandboxProviderKind::Microsandbox));
    let missing = service_with(Some(running_engine()), true, &[("BRIDGE_FACTORY_SANDBOX_PROVIDER", "microsandbox")]);
    let (kind, reason) = recommended(&missing, AutonomyTier::L3);
    assert_eq!(kind, None, "the container works, but the pin said microsandbox");
    assert!(reason.unwrap().contains("pins microsandbox"));
}

#[test]
fn a_running_container_engine_outranks_e2b() {
    let engine = running_engine();
    let service = service_with(Some(engine.clone()), true, &[]);
    assert_eq!(recommended(&service, AutonomyTier::L3), (Some(SandboxProviderKind::Container), None));
    // The engine stops: auto mode falls through to E2B on the next run.
    engine.running.store(false, Ordering::SeqCst);
    assert_eq!(recommended(&service, AutonomyTier::L3).0, Some(SandboxProviderKind::E2b));
}

#[test]
fn a_pinned_provider_that_cannot_run_is_refused_not_swapped_for_another() {
    let service = service_with(Some(running_engine()), false, &[("BRIDGE_FACTORY_SANDBOX_PROVIDER", "e2b")]);
    let (kind, reason) = recommended(&service, AutonomyTier::L3);
    assert_eq!(kind, None, "the container works, but the pin said e2b");
    assert!(reason.unwrap().contains("pins e2b"));

    let pinned_host = service_with(Some(running_engine()), false, &[("BRIDGE_FACTORY_SANDBOX_PROVIDER", "localWorktree")]);
    let (kind, reason) = recommended(&pinned_host, AutonomyTier::L3);
    assert_eq!(kind, None, "a pin never widens admission");
    assert!(reason.unwrap().contains("L0 and L1"));

    let pinned_e2b = service_with(Some(running_engine()), true, &[("BRIDGE_FACTORY_SANDBOX_PROVIDER", " e2b ")]);
    assert_eq!(recommended(&pinned_e2b, AutonomyTier::L3).0, Some(SandboxProviderKind::E2b));

    let auto = service_with(None, true, &[("BRIDGE_FACTORY_SANDBOX_PROVIDER", "AUTO")]);
    assert_eq!(recommended(&auto, AutonomyTier::L3).0, Some(SandboxProviderKind::E2b));
}

#[test]
fn a_misspelled_pin_is_refused_with_the_valid_names() {
    let service = service_with(None, true, &[("BRIDGE_FACTORY_SANDBOX_PROVIDER", "docker")]);
    let (kind, reason) = recommended(&service, AutonomyTier::L1);
    assert_eq!(kind, None);
    let reason = reason.unwrap();
    assert!(reason.contains("docker is not a sandbox provider") && reason.contains("container") && reason.contains("localWorktree"), "{reason}");
    assert!(service.configured_override().is_err());
}

#[test]
fn select_for_auto_matches_the_preflight_recommendation() {
    let decide = solo(AutonomyTier::L3);
    assert_eq!(service_with(None, true, &[]).select_for_auto(Some(&decide)), AutoChoice::Use(SandboxProviderKind::E2b));
    assert_eq!(service(Some(running_engine()), &[]).select_for_auto(Some(&decide)), AutoChoice::Use(SandboxProviderKind::Container));
    assert!(matches!(service(None, &[]).select_for_auto(Some(&decide)), AutoChoice::Refused(_)));
}

#[test]
fn a_narrowed_preflight_recommends_nothing() {
    let result = service_with(None, true, &[]).preflight(Some(SandboxProviderKind::LocalWorktree), None);
    assert_eq!((result.recommended, result.recommended_reason), (None, None));
}

#[test]
fn every_provider_is_reachable_through_the_service() {
    let service = service_with(None, true, &[]);
    for kind in [SandboxProviderKind::Microsandbox, SandboxProviderKind::E2b, SandboxProviderKind::LocalWorktree] {
        assert_eq!(service.provider(kind).unwrap().kind(), kind);
    }
    let error = service.provider(SandboxProviderKind::Container).err().unwrap();
    assert_eq!(error.code(), "provider_unavailable");
}
