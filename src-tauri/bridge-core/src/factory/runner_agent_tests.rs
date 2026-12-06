use super::*;
use crate::cloud_sync::runner::JobSpec;
use crate::factory::sandbox::{
    CollectedArtifact, ExecOutput, PreflightReport, PreflightRequest, SandboxError, SandboxProviderKind, SnapshotHandle, SnapshotKey, SnapshotRecipe,
};
use chrono::Utc;
use std::collections::VecDeque;

const JOB: &str = "job_fedcba9876543210fedcba9876543210";
const DIGEST: &str = "sha256:abababababababababababababababababababababababababababababababab";

fn lease(commands: &[&str]) -> Lease {
    Lease {
        id: JOB.into(),
        run_id: "run-1".into(),
        task_id: "task:7".into(),
        attempt: 2,
        sandbox: "container".into(),
        labels: vec![],
        spec: JobSpec { commands: commands.iter().map(|c| (*c).to_owned()).collect(), timeout_seconds: 600, repo: Some("acme/web".into()), base_sha: None, image: None },
        epoch: 4,
        lease_expires_at: None,
    }
}

/// The coordinator: hands out its leases in order and records every call.
#[derive(Default)]
struct FakeCoordinator {
    leases: Mutex<VecDeque<Lease>>,
    /// Renewals answered before the lease is lost; `None` never loses it.
    renewals_before_loss: Option<usize>,
    renewals: Mutex<usize>,
    lose_on_complete: bool,
    claim_error: Option<RunnerCallError>,
    completions: Mutex<Vec<Completion>>,
}

impl Coordinator for FakeCoordinator {
    fn heartbeat(&self) -> Result<(), RunnerCallError> {
        Ok(())
    }

    fn claim(&self) -> Result<Option<Lease>, RunnerCallError> {
        if let Some(error) = &self.claim_error {
            return Err(error.clone());
        }
        Ok(self.leases.lock().unwrap().pop_front())
    }

    fn renew(&self, job_id: &str, epoch: u64) -> Result<(), RunnerCallError> {
        assert_eq!((job_id, epoch), (JOB, 4));
        let mut renewals = self.renewals.lock().unwrap();
        *renewals += 1;
        match self.renewals_before_loss {
            Some(limit) if *renewals > limit => Err(RunnerCallError::Refused { status: 409, code: "lease_lost".into() }),
            _ => Ok(()),
        }
    }

    fn complete(&self, job_id: &str, completion: &Completion) -> Result<(), RunnerCallError> {
        assert_eq!(job_id, JOB);
        self.completions.lock().unwrap().push(completion.clone());
        if self.lose_on_complete {
            return Err(RunnerCallError::Refused { status: 409, code: "lease_lost".into() });
        }
        Ok(())
    }
}

/// A sandbox provider whose commands answer from a script.
#[derive(Default)]
struct FakeProvider {
    prepare_error: Option<String>,
    /// Per command: exit code and output, or an error running it.
    script: Mutex<VecDeque<Result<(i32, &'static str), &'static str>>>,
    pause: Duration,
    digest: Option<String>,
    prepared: Mutex<Vec<TaskSpec>>,
    ran: Mutex<Vec<Vec<String>>>,
    torn_down: Mutex<usize>,
}

impl SandboxProvider for FakeProvider {
    fn kind(&self) -> SandboxProviderKind {
        SandboxProviderKind::Container
    }
    fn preflight(&self, _request: &PreflightRequest) -> Result<PreflightReport, SandboxError> {
        Err(SandboxError::Unsupported("not in this test"))
    }
    fn snapshot_build(&self, _key: &SnapshotKey, _recipe: &SnapshotRecipe) -> Result<SnapshotHandle, SandboxError> {
        Err(SandboxError::Unsupported("not in this test"))
    }
    fn prepare(&self, task: &TaskSpec, _egress: &EgressPolicy, _secrets: &ScopedSecretGrant) -> Result<SandboxHandle, SandboxError> {
        if let Some(reason) = &self.prepare_error {
            return Err(SandboxError::Runtime(reason.clone()));
        }
        self.prepared.lock().unwrap().push(task.clone());
        Ok(SandboxHandle {
            id: "sbx-1".into(),
            kind: SandboxProviderKind::Container,
            run_id: task.run_id.clone(),
            task_id: task.task_id.clone(),
            sandbox_digest: self.digest.clone(),
            created_at: Utc::now(),
        })
    }
    fn exec(&self, _handle: &SandboxHandle, command: &ExecSpec) -> Result<ExecOutput, SandboxError> {
        self.ran.lock().unwrap().push(command.argv.clone());
        std::thread::sleep(self.pause);
        match self.script.lock().unwrap().pop_front().unwrap_or(Ok((0, ""))) {
            Ok((code, output)) => Ok(ExecOutput { exit_code: Some(code), stdout: output.into(), stderr: String::new(), timed_out: false, truncated: false, redactions: 0 }),
            Err(reason) => Err(SandboxError::Runtime(reason.into())),
        }
    }
    fn collect_artifacts(&self, _handle: &SandboxHandle, _paths: &[String]) -> Result<Vec<CollectedArtifact>, SandboxError> {
        Ok(Vec::new())
    }
    fn teardown(&self, _handle: &SandboxHandle) -> Result<(), SandboxError> {
        *self.torn_down.lock().unwrap() += 1;
        Ok(())
    }
}

fn agent<'a>(coordinator: &'a FakeCoordinator, provider: &'a FakeProvider) -> RunnerAgent<'a> {
    RunnerAgent {
        runner_id: "rnr_0123456789abcdef0123456789abcdef".into(),
        org_id: Some("org-1".into()),
        coordinator,
        provider,
        egress: EgressPolicy::deny_all(),
        renew_every: Duration::from_millis(5),
    }
}

fn holding(lease: Lease) -> FakeCoordinator {
    FakeCoordinator { leases: Mutex::new(VecDeque::from([lease])), ..FakeCoordinator::default() }
}

#[test]
fn a_job_runs_every_command_and_completes_with_the_sandbox_digest() {
    let coordinator = holding(lease(&["npm ci", "npm test"]));
    let provider = FakeProvider {
        script: Mutex::new(VecDeque::from([Ok((0, "added 12 packages\n")), Ok((0, "2 passing\n"))])),
        pause: Duration::from_millis(30),
        digest: Some(DIGEST.into()),
        ..FakeProvider::default()
    };
    let pass = agent(&coordinator, &provider).run_once().unwrap();
    assert_eq!(pass, Pass::Completed { job_id: JOB.into(), exit_code: 0 });
    assert_eq!(provider.ran.lock().unwrap().clone(), [vec!["sh", "-c", "npm ci"], vec!["sh", "-c", "npm test"]]);
    let task = provider.prepared.lock().unwrap()[0].clone();
    assert_eq!((task.owner_id.as_str(), task.org_id.as_deref(), task.repo.owner(), task.repo.name()), ("runner:rnr_0123456789abcdef0123456789abcdef", Some("org-1"), "acme", "web"));
    assert_eq!(task.branch.as_str(), "factory/runner/task-7-2");
    assert_eq!(*provider.torn_down.lock().unwrap(), 1);
    assert!(*coordinator.renewals.lock().unwrap() >= 1, "the lease is renewed while commands run");
    let completions = coordinator.completions.lock().unwrap();
    assert_eq!(
        completions[0],
        Completion::Completed {
            epoch: 4,
            exit_code: 0,
            outputs: vec![
                CommandOutput { command: "npm ci".into(), exit_code: 0, output: "added 12 packages\n".into() },
                CommandOutput { command: "npm test".into(), exit_code: 0, output: "2 passing\n".into() },
            ],
            sandbox_digest: Some(DIGEST.into()),
        }
    );
}

#[test]
fn a_failing_command_completes_the_job_with_its_exit_code_and_stops() {
    let coordinator = holding(lease(&["npm ci", "npm test", "npm run lint"]));
    let provider = FakeProvider { script: Mutex::new(VecDeque::from([Ok((0, "")), Ok((2, "1 failing\n"))])), digest: Some("not-a-digest".into()), ..FakeProvider::default() };
    let pass = agent(&coordinator, &provider).run_once().unwrap();
    assert_eq!(pass, Pass::Completed { job_id: JOB.into(), exit_code: 2 });
    assert_eq!(provider.ran.lock().unwrap().len(), 2, "lint never runs");
    let Completion::Completed { outputs, sandbox_digest, .. } = &coordinator.completions.lock().unwrap()[0] else { panic!("completed") };
    assert_eq!(outputs.len(), 2);
    assert_eq!(outputs[1].exit_code, 2);
    assert_eq!(*sandbox_digest, None, "only a sha256 digest is reported");
}

#[test]
fn a_sandbox_that_cannot_be_prepared_fails_the_job() {
    let coordinator = holding(lease(&["npm test"]));
    let provider = FakeProvider { prepare_error: Some("the image is missing".into()), ..FakeProvider::default() };
    let pass = agent(&coordinator, &provider).run_once().unwrap();
    let Pass::Failed { error, .. } = pass else { panic!("failed, got {pass:?}") };
    assert!(error.contains("could not be prepared") && error.contains("the image is missing"), "{error}");
    assert!(provider.ran.lock().unwrap().is_empty());
    assert_eq!(*provider.torn_down.lock().unwrap(), 0);
    assert!(matches!(&coordinator.completions.lock().unwrap()[0], Completion::Failed { epoch: 4, sandbox_digest: None, .. }));
}

#[test]
fn a_command_that_cannot_run_fails_the_job_and_still_tears_down() {
    let coordinator = holding(lease(&["npm ci", "npm test"]));
    let provider = FakeProvider { script: Mutex::new(VecDeque::from([Ok((0, "ok")), Err("the engine went away")])), ..FakeProvider::default() };
    let pass = agent(&coordinator, &provider).run_once().unwrap();
    assert!(matches!(&pass, Pass::Failed { error, .. } if error.contains("`npm test` could not be run")), "{pass:?}");
    assert_eq!(*provider.torn_down.lock().unwrap(), 1);
    let Completion::Failed { outputs, .. } = &coordinator.completions.lock().unwrap()[0] else { panic!("failed") };
    assert_eq!(outputs.len(), 1, "what ran is still reported");
}

#[test]
fn a_lease_lost_mid_job_abandons_the_result() {
    let coordinator = FakeCoordinator { renewals_before_loss: Some(1), ..holding(lease(&["one", "two", "three", "four"])) };
    let provider = FakeProvider { pause: Duration::from_millis(40), ..FakeProvider::default() };
    let pass = agent(&coordinator, &provider).run_once().unwrap();
    assert_eq!(pass, Pass::LeaseLost { job_id: JOB.into() });
    assert!(provider.ran.lock().unwrap().len() < 4, "it stops once the lease is gone");
    assert_eq!(*provider.torn_down.lock().unwrap(), 1);
    assert!(coordinator.completions.lock().unwrap().is_empty(), "nothing is reported for a job another runner holds");
}

#[test]
fn a_completion_refused_as_lease_lost_is_a_lost_lease_not_an_error() {
    let coordinator = FakeCoordinator { lose_on_complete: true, ..holding(lease(&["npm test"])) };
    let provider = FakeProvider::default();
    assert_eq!(agent(&coordinator, &provider).run_once().unwrap(), Pass::LeaseLost { job_id: JOB.into() });
}

#[test]
fn nothing_waiting_is_idle_and_a_busy_coordinator_is_an_error_to_retry() {
    let idle = FakeCoordinator::default();
    let provider = FakeProvider::default();
    assert_eq!(agent(&idle, &provider).run_once().unwrap(), Pass::Idle);
    let busy = FakeCoordinator { claim_error: Some(RunnerCallError::Retry("Bridge Cloud answered 503.".into())), ..FakeCoordinator::default() };
    assert_eq!(agent(&busy, &provider).run_once().unwrap_err(), RunnerCallError::Retry("Bridge Cloud answered 503.".into()));
}

#[test]
fn a_job_for_another_sandbox_or_without_a_repository_fails_before_preparing() {
    let mut microvm = lease(&["x"]);
    microvm.sandbox = "cloudMicrovm".into();
    let mut no_repo = lease(&["x"]);
    no_repo.spec.repo = None;
    for (job, expected) in [(microvm, "offers the container sandbox, not cloudMicrovm"), (no_repo, "names no repository")] {
        let coordinator = holding(job);
        let provider = FakeProvider::default();
        let pass = agent(&coordinator, &provider).run_once().unwrap();
        assert!(matches!(&pass, Pass::Failed { error, .. } if error.contains(expected)), "{pass:?}");
        assert!(provider.prepared.lock().unwrap().is_empty());
    }
}

#[test]
fn a_job_out_of_time_stops_with_the_timeout_exit_code() {
    let mut slow = lease(&["sleep", "never"]);
    slow.spec.timeout_seconds = 0;
    let coordinator = holding(slow);
    let provider = FakeProvider::default();
    assert_eq!(agent(&coordinator, &provider).run_once().unwrap(), Pass::Completed { job_id: JOB.into(), exit_code: TIMED_OUT_EXIT });
    assert!(provider.ran.lock().unwrap().is_empty());
}

#[test]
fn output_is_clipped_the_way_the_coordinator_counts() {
    assert_eq!(clip_utf16("abc", 2), "ab");
    // An emoji is two UTF-16 units: it fits whole or not at all.
    assert_eq!(clip_utf16("a😀b", 2), "a");
    assert_eq!(clip_utf16("a😀b", 3), "a😀");
    assert_eq!(clip_utf16("short", MAX_OUTPUT_UNITS), "short");
}

/// The whole loop against a live coordinator: `cloud/scripts/runner-live.mjs`
/// starts Bridge Cloud in `wrangler dev`, mints a registration token, queues
/// three `container` jobs (one that passes, one whose command fails, one
/// that names no repository) and runs this with the token, then checks what
/// the coordinator recorded. The commands pause so the lease is renewed for
/// real.
#[test]
#[ignore = "needs a live Bridge Cloud; run by cloud/scripts/runner-live.mjs"]
fn a_live_coordinator_leases_renews_and_records_every_job() {
    use crate::cloud_sync::runner::{Registration, RunnerClient};
    let base = std::env::var("BRIDGE_RUNNER_LIVE_API").expect("BRIDGE_RUNNER_LIVE_API");
    let token = std::env::var("BRIDGE_RUNNER_LIVE_TOKEN").expect("BRIDGE_RUNNER_LIVE_TOKEN");
    let registration = Registration {
        token,
        name: "live-runner".into(),
        labels: vec!["linux".into()],
        providers: vec!["container".into()],
        credential_sources: vec!["api_key".into()],
    };
    let (info, credential) = RunnerClient::register(&base, &registration).expect("register");
    assert!(info.online);
    assert_eq!(info.providers, ["container"]);
    let client = RunnerClient::new(&base, credential).expect("client");
    client.heartbeat().expect("heartbeat");
    let provider = FakeProvider {
        script: Mutex::new(VecDeque::from([Ok((0, "ok\n")), Ok((1, "1 test failed\n"))])),
        pause: Duration::from_millis(1_200),
        digest: Some(DIGEST.into()),
        ..FakeProvider::default()
    };
    let agent = RunnerAgent {
        runner_id: info.id.clone(),
        org_id: None,
        coordinator: &client,
        provider: &provider,
        egress: EgressPolicy::deny_all(),
        renew_every: Duration::from_millis(300),
    };
    let passes: Vec<Pass> = (0..4).map(|_| agent.run_once().expect("pass")).collect();
    assert!(matches!(&passes[0], Pass::Completed { exit_code: 0, .. }), "{passes:?}");
    assert!(matches!(&passes[1], Pass::Completed { exit_code: 1, .. }), "{passes:?}");
    assert!(matches!(&passes[2], Pass::Failed { error, .. } if error == "The job names no repository."), "{passes:?}");
    assert_eq!(passes[3], Pass::Idle);
    println!("LIVE_RUNNER {}", info.id);
}
