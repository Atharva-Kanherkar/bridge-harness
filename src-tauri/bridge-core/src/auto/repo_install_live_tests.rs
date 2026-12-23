//! Live installs: each package manager installs under the proposed sites only,
//! and its dependency still works once the network is closed. Calls no model.
//!
//! `BRIDGE_REPO_INSTALL_EVALS=1 cargo test -p bridge-core --lib repo_install_evals -- --ignored --nocapture`

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bridge_protocol::messages::{AutoGoalKind, AutoGoalSpec, AutoResourceRequest};
use zeroize::Zeroizing;

use super::{commit_fixture, propose, Commit, REPOSITORIES};
use crate::auto::closed::ClosedRun;
use crate::auto::live_msb_tests::live_provider;
use crate::auto::runner::{execute_auto_run, AutoExecOutcome, AutoRunRegistry, DirectExecutor, ExecuteAutoRunParams};
use crate::factory::agent_gateway::{ModelCredential, ModelRoute};
use crate::factory::egress::EgressPolicy;
use crate::factory::egress_proxy::{EgressProxy, ProxyConfig, SystemDialer, SystemResolver};
use crate::factory::git_tokens::RepoSlug;
use crate::factory::sandbox::{ExecSpec, ScopedSecretGrant};
use crate::factory::sandbox_microsandbox::MicrosandboxProvider;

/// `None` when it works, otherwise what went wrong.
fn install_and_use(name: &str, works: &'static str, registry: &Arc<AutoRunRegistry>, provider: &Arc<MicrosandboxProvider>, proxy: &EgressProxy, dir: &Path) -> Option<String> {
    let repo = dir.join(name);
    let commit = commit_fixture(name, &repo);
    let setup = propose(&Commit { repo: &repo, commit: &commit });
    let said = Arc::new(Mutex::new(String::new()));
    let says = said.clone();
    let executor = DirectExecutor::with_hook(move |ctx| {
        let used = ctx.run_command(ExecSpec { argv: vec!["bash".into(), "-lc".into(), works.into()], env: Default::default(), workdir: None, timeout: Duration::from_secs(60) })?;
        *says.lock().unwrap() = format!("exit {:?}\n{}{}", used.exit_code, used.stdout, used.stderr);
        Ok(AutoExecOutcome::default())
    });
    let run_id = format!("install-{name}");
    let spec = AutoGoalSpec {
        goal_kind: AutoGoalKind::CodeChange,
        deliverables: Vec::new(),
        evidence: Vec::new(),
        resources: AutoResourceRequest { cpus: 2, memory_mib: 2048, disk_gib: 10, gpu: None, max_wall_clock_secs: 300 },
    };
    let started = Instant::now();
    let outcome = execute_auto_run(ExecuteAutoRunParams {
        registry: registry.clone(),
        provider: provider.clone(),
        executor: &executor,
        session_id: &run_id,
        run_id: &run_id,
        owner_id: "local",
        harness_id: "claude",
        model: None,
        goal_title: "Install",
        steps: &[],
        goal_spec: &spec,
        follow_up_instruction: None,
        local_repo: Some(repo.clone()),
        workspace_root: &dir.join("ws"),
        data_dir: &dir.join("data"),
        base_ref: &commit,
        repo_slug: RepoSlug::parse(&format!("local/{name}")).unwrap(),
        secrets: ScopedSecretGrant::default(),
        extra_redaction_values: Vec::new(),
        export_max_bytes: 0,
        pinned_base_image: None,
        registry_lookup: None,
        resume_from: None,
        db: None,
        delivery: None,
        closed: Some(ClosedRun {
            install_network: EgressPolicy::parse(&setup.sites, &[]).unwrap(),
            install: &setup.install,
            go_hosts: Vec::new(),
            model: ModelRoute { upstream: "https://api.anthropic.com".into(), credential: ModelCredential::Bearer(Zeroizing::new("unused".into())) },
            proxy,
        }),
        on_stage: None,
    });
    let said = said.lock().unwrap().clone();
    let failed = outcome.as_ref().map(|outcome| outcome.closed.as_ref().map(|report| report.failed_installs.clone()).unwrap_or_default());
    let works = matches!(&failed, Ok(failed) if failed.is_empty()) && said.starts_with("exit Some(0)") && said.contains("1m");
    println!("=== {name}: {} in {} s", if works { "works" } else { "FAILS" }, started.elapsed().as_secs());
    (!works).then(|| format!("{name}: {failed:?}\n{said}\n{:?}", setup.install))
}

#[test]
#[ignore = "boots eight microVMs, four at a time; set BRIDGE_REPO_INSTALL_EVALS=1"]
fn repo_install_evals() {
    if !std::env::var("BRIDGE_REPO_INSTALL_EVALS").is_ok_and(|value| value == "1") {
        return;
    }
    let provider = Arc::new(live_provider());
    let proxy = EgressProxy::start("127.0.0.1:0".parse().unwrap(), Box::new(SystemResolver), Box::new(SystemDialer), ProxyConfig::default()).unwrap();
    let registry = Arc::new(AutoRunRegistry::new());
    let dir = tempfile::tempdir().unwrap();
    let left = Mutex::new(REPOSITORIES.iter());
    let problems = Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| loop {
                let Some((name, works)) = left.lock().unwrap().next() else { break };
                if let Some(problem) = install_and_use(name, works, &registry, &provider, &proxy, dir.path()) {
                    problems.lock().unwrap().push(problem);
                }
            });
        }
    });
    let problems = problems.into_inner().unwrap();
    assert!(problems.is_empty(), "{}", problems.join("\n\n"));
    assert!(provider.live_ids().is_empty(), "a VM was left running");
}
