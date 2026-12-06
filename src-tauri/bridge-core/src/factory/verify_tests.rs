use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard};

use bridge_protocol::messages::{FactoryEvidence, FactoryVerificationDimension as Dimension, GatePutParams, HoldoutPutParams};

use super::*;
use crate::factory::egress::EgressPolicy;
use crate::factory::git_tokens::{CheckRunState, CommitStatusState, TaskBranch};
use crate::factory::integrator::tests::{repo, run_git, sha_of, Repo};
use crate::factory::routing::tests::{catalog, configured};
use crate::factory::sandbox::{LocalWorktreeSandboxProvider, ScopedSecretGrant, TaskSpec};
use crate::factory::store::scheduling_tests::building;
use crate::factory::store::tests::{at, person, solo};

// ---------------------------------------------------------------------------
// Pure parts

#[test]
fn model_families_group_providers_and_vendor_ids() {
    assert_eq!(model_family("claude", "claude-opus-5-5"), "anthropic");
    assert_eq!(model_family("anthropic", "sonnet"), "anthropic");
    assert_eq!(model_family("codex", "gpt-5.5-codex"), "openai");
    assert_eq!(model_family("codex", "o4-mini"), "openai");
    assert_eq!(model_family("opencode", "anthropic/claude-sonnet-5-5"), "anthropic");
    assert_eq!(model_family("opencode", "openrouter/qwen3-coder"), "qwen");
    assert_eq!(model_family("gemini", "gemini-3-pro"), "google");
    assert_eq!(model_family("opencode", "xai/grok-5"), "xai");
    assert_eq!(model_family("provider-a", "standard-model"), "provider-a", "unknown models fall back to the provider");
}

fn verdict(body: &str) -> String {
    format!("Looked at the diff.\n\n```{VERDICT_FENCE}\n{body}\n```\n")
}

#[test]
fn a_verdict_must_be_one_typed_block_for_the_asked_dimension() {
    let ok = verdict(r#"{"dimension":"architectureAndTaste","status":"failed","summary":"Duplicates the cart total.","findings":[{"severity":"warning","message":"Reuse total()","path":"src/cart.ts","line":4}]}"#);
    let parsed = parse_verdict(&ok, Dimension::ArchitectureAndTaste).unwrap();
    assert_eq!(parsed.status, VerdictStatus::Failed);
    assert_eq!(parsed.findings[0].line, Some(4));

    let unknown = verdict(r#"{"dimension":"architectureAndTaste","status":"passed","summary":"ok","approve":true}"#);
    assert!(parse_verdict(&unknown, Dimension::ArchitectureAndTaste).unwrap_err().contains("approve"));
    assert!(parse_verdict("Looks good to me, ship it.", Dimension::ArchitectureAndTaste).unwrap_err().contains("no ```bridge-factory-verdict"));
    let other = verdict(r#"{"dimension":"releaseAndRollback","status":"passed","summary":"ok"}"#);
    assert!(parse_verdict(&other, Dimension::ArchitectureAndTaste).unwrap_err().contains("releaseAndRollback"));
    let empty = verdict(r#"{"dimension":"architectureAndTaste","status":"passed","summary":"  "}"#);
    assert!(parse_verdict(&empty, Dimension::ArchitectureAndTaste).is_err());
}

fn run_state(name: &str, status: &str, conclusion: Option<&str>) -> CheckRunState {
    CheckRunState { name: name.into(), status: status.into(), conclusion: conclusion.map(str::to_owned) }
}

#[test]
fn ci_missing_fails_only_when_required_and_never_passes() {
    let none = CommitChecks::default();
    assert_eq!(classify_ci(&none, true).0, FactoryCheckStatus::Failed);
    assert_eq!(classify_ci(&none, false).0, FactoryCheckStatus::Skipped);
    let pending = CommitChecks { runs: vec![run_state("test", "in_progress", None)], statuses: vec![] };
    assert_eq!(classify_ci(&pending, true).0, FactoryCheckStatus::Pending);
    let green = CommitChecks {
        runs: vec![run_state("test", "completed", Some("success")), run_state("docs", "completed", Some("skipped"))],
        statuses: vec![CommitStatusState { context: "deploy/preview".into(), state: "success".into() }],
    };
    assert_eq!(classify_ci(&green, true).0, FactoryCheckStatus::Passed);
    let red = CommitChecks { runs: vec![run_state("test", "completed", Some("failure")), run_state("lint", "in_progress", None)], statuses: vec![] };
    let (status, summary, findings) = classify_ci(&red, false);
    assert_eq!(status, FactoryCheckStatus::Failed, "a failure is final even while others run");
    assert!(summary.contains("1 of 2"));
    assert!(findings[0].message.contains("`test`"));
    let legacy = CommitChecks { runs: vec![], statuses: vec![CommitStatusState { context: "ci/jenkins".into(), state: "error".into() }] };
    assert_eq!(classify_ci(&legacy, false).0, FactoryCheckStatus::Failed);
}

// ---------------------------------------------------------------------------
// A real repository, verified in read-only local sandboxes

const SUM: &str = "echo $(($1 + $2))\n";
const SUM_TEST: &str = "test \"$(sh src/sum.sh 2 3)\" = 5\ntest \"$(sh src/sum.sh 1 1)\" = 2\n";
const HOLDOUT_SCRIPT: &str = "test \"$(sh src/sum.sh 40 2)\" = 42 || { echo 'forty plus two broke'; exit 1; }\n";
const HOLDOUT_NAME: &str = "big-number-sums";
const SYMPTOM: &str = "Adding two larger numbers gives the wrong total.";

/// Commit `files` in one commit on `branch` (made from `from`), push it, and
/// leave the clone on `main`. Returns the new head.
fn commit_files(repo: &Repo, branch: &str, from: &str, files: &[(&str, &str)]) -> String {
    run_git(&repo.clone, &repo.home, &["checkout", "-q", "-B", branch, from]);
    for (file, content) in files {
        let path = repo.clone.join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }
    run_git(&repo.clone, &repo.home, &["add", "."]);
    run_git(&repo.clone, &repo.home, &["commit", "-qm", &format!("{branch}: {} file(s)", files.len())]);
    run_git(&repo.clone, &repo.home, &["push", "-q", "-f", "origin", &format!("{branch}:{branch}")]);
    let head = sha_of(&repo.clone, &repo.home, "HEAD");
    run_git(&repo.clone, &repo.home, &["checkout", "-q", "main"]);
    head
}

pub(crate) struct ReadOnlySandboxes {
    provider: Arc<LocalWorktreeSandboxProvider>,
    clone: PathBuf,
    home: PathBuf,
    opened: AtomicUsize,
    /// Values reported as issued to every sandbox, for the scrubber.
    pub(crate) issued: Mutex<Vec<String>>,
}

impl ReadOnlySandboxes {
    /// Read-only local worktrees of `repo`'s clone, under its scratch dir.
    pub(crate) fn new(repo: &Repo) -> Self {
        Self {
            provider: Arc::new(LocalWorktreeSandboxProvider::new(repo._dir.path().join("verifier"))),
            clone: repo.clone.clone(),
            home: repo.home.clone(),
            opened: AtomicUsize::new(0),
            issued: Mutex::default(),
        }
    }
}

impl VerifierSandboxes for ReadOnlySandboxes {
    fn open(&self, run: &FactoryRun, task: &FactoryTask, commit: &str) -> Result<VerifierSandbox, String> {
        run_git(&self.clone, &self.home, &["fetch", "-q", "origin", "+refs/heads/*:refs/remotes/origin/*"]);
        let spec = TaskSpec {
            owner_id: run.owner_id.clone(),
            org_id: run.org_id.clone(),
            run_id: run.id.clone(),
            task_id: task.id.clone(),
            repo: RepoSlug::parse("acme/app").unwrap(),
            base_ref: commit.to_owned(),
            branch: TaskBranch::new(task.branch.as_deref().unwrap()).unwrap(),
            snapshot: None,
            local_repo: Some(self.clone.clone()),
            read_only: true,
        };
        let handle = self.provider.prepare(&spec, &EgressPolicy::deny_all(), &ScopedSecretGrant::default()).map_err(|error| error.to_string())?;
        self.opened.fetch_add(1, Ordering::SeqCst);
        Ok(VerifierSandbox { provider: self.provider.clone(), handle, repo: RepoSlug::parse("acme/app").unwrap(), issued: self.issued.lock().unwrap().clone() })
    }
}

struct FakeCi(Mutex<Vec<CommitChecks>>);

impl CiSource for FakeCi {
    fn checks(&self, _repo: &RepoSlug, _sha: &str) -> Result<CommitChecks, String> {
        let mut answers = self.0.lock().unwrap();
        Ok(if answers.len() > 1 { answers.remove(0) } else { answers[0].clone() })
    }
}

/// Reviews architecture only; counts its calls.
struct FakeSpecialist {
    calls: AtomicUsize,
}

impl Specialist for FakeSpecialist {
    fn dimensions(&self) -> Vec<Dimension> {
        vec![Dimension::ArchitectureAndTaste]
    }

    fn review(&self, request: &SpecialistRequest<'_>) -> Result<SpecialistReply, String> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        assert!(!request.diff.contains(HOLDOUT_SCRIPT.trim()), "a reviewer never sees holdouts");
        Ok(SpecialistReply {
            text: verdict(&format!(r#"{{"dimension":"{}","status":"passed","summary":"Fits the codebase."}}"#, request.dimension)),
            usage: TurnUsage { input_tokens: 100, output_tokens: 20, runtime_ms: 5, ..TurnUsage::default() },
        })
    }
}

struct World {
    repo: Repo,
    db: Mutex<Connection>,
    run: FactoryRun,
    task: FactoryTask,
    main: String,
    sandboxes: Arc<ReadOnlySandboxes>,
    logs: Mutex<Vec<String>>,
    now: Mutex<i64>,
    descriptors: Vec<AdapterDescriptor>,
}

impl World {
    fn new(db: Connection, descriptors: Vec<AdapterDescriptor>) -> Self {
        let repo = repo();
        let main = commit_files(&repo, "main", "main", &[("src/sum.sh", SUM), ("tests/sum_test.sh", SUM_TEST)]);
        let (run, _) = building(&db, &[("a", &[])]);
        let scheduled = store::schedule(&db, &solo(), &run.id, &person(), at(4)).unwrap();
        let task = scheduled.dispatched[0].clone();
        let gate = GatePutParams {
            id: None,
            repo_id: "acme/app".into(),
            name: "unit".into(),
            dimension: Dimension::DeterministicGates,
            argv: vec!["sh".into(), "tests/sum_test.sh".into()],
            timeout_seconds: Some(60),
            required: None,
        };
        store::put_gate(&db, &solo(), &gate, &person(), at(4)).unwrap();
        let holdout = HoldoutPutParams {
            id: None,
            repo_id: "acme/app".into(),
            name: HOLDOUT_NAME.into(),
            symptom: SYMPTOM.into(),
            files: BTreeMap::from([("check.sh".to_owned(), HOLDOUT_SCRIPT.to_owned())]),
            runner_cmd: vec!["sh".into(), "-c".into(), "sh \"$HOLDOUT_DIR/check.sh\"".into()],
            timeout_seconds: Some(60),
            active: None,
        };
        store::put_holdout(&db, &solo(), &holdout, &person(), at(4)).unwrap();
        let sandboxes = Arc::new(ReadOnlySandboxes::new(&repo));
        Self { repo, db: Mutex::new(db), run, task, main, sandboxes, logs: Mutex::default(), now: Mutex::new(10), descriptors }
    }

    fn db(&self) -> MutexGuard<'_, Connection> {
        self.db.lock().unwrap()
    }

    fn task(&self) -> FactoryTask {
        store::get_task(&self.db(), &solo(), &self.task.id).unwrap().unwrap()
    }

    /// The builder pushes `files` on the task branch; the task goes to
    /// verification on that head.
    fn push(&self, files: &[(&str, &str)]) -> String {
        let branch = self.task.branch.clone().unwrap();
        let head = commit_files(&self.repo, &branch, "main", files);
        let now = self.tick();
        let task = self.task();
        if task.state == TaskState::Running {
            store::transition_task(&self.db(), &solo(), &task.id, TaskState::Verifying, &person(), at(now)).unwrap();
        }
        store::record_head(&self.db(), &solo(), &task.id, &head, &self.main, &person(), at(now)).unwrap();
        head
    }

    fn tick(&self) -> i64 {
        let mut now = self.now.lock().unwrap();
        *now += 1;
        *now
    }

    fn advance(&self, seconds: i64) {
        *self.now.lock().unwrap() += seconds;
    }

    fn verify(&self, verifier: &Verifier) -> Outcome {
        let actor = Actor::System(ACTOR.into());
        let lock = || self.db.lock().unwrap();
        let clock = || at(*self.now.lock().unwrap());
        let log = |line: &str| self.logs.lock().unwrap().push(line.to_owned());
        let context = Context { lock: &lock, clock: &clock, scope: &solo(), caller: Caller::from(&actor), descriptors: &self.descriptors, log: &log };
        verify(&context, verifier, &self.task.id).unwrap()
    }

    fn verifier(&self, ci: Option<FakeCi>, specialist: Option<Arc<FakeSpecialist>>) -> Verifier {
        Verifier {
            sandboxes: self.sandboxes.clone(),
            ci: ci.map(|ci| Arc::new(ci) as Arc<dyn CiSource>),
            specialist: specialist.map(|specialist| specialist as Arc<dyn Specialist>),
            key: Arc::new(AttestationKey::from_bytes(&[3; 32])),
            evidence: None,
        }
    }

    fn checks(&self, commit: &str) -> Vec<FactoryCheck> {
        store::list_checks(&self.db(), &solo(), &self.task.id, commit).unwrap()
    }

    fn status(&self, commit: &str, name: &str) -> FactoryCheckStatus {
        self.checks(commit).into_iter().find(|check| check.name == name).unwrap_or_else(|| panic!("no {name} check")).status
    }

    fn set_policy(&self, edit: impl FnOnce(&mut crate::factory::policy_merge::EffectivePolicy)) {
        let db = self.db();
        let mut policy = store::get_run_record(&db, &solo(), &self.run.id).unwrap().unwrap().policy;
        edit(&mut policy);
        let json = canonical_json_of(&policy).unwrap();
        db.execute("UPDATE factory_runs SET policy_json = ?2 WHERE id = ?1", params![self.run.id, json]).unwrap();
    }

    fn all_text(&self) -> String {
        let db = self.db();
        let lines = store::task_log(&db, &solo(), &self.task.id, 0, 500).unwrap();
        let mut text: Vec<String> = lines.into_iter().map(|line| line.text).collect();
        text.extend(self.logs.lock().unwrap().iter().cloned());
        text.extend(store::remediation(&db, &solo(), &self.task.id).unwrap());
        // The audit log too: lessons quote its failure records to agents.
        text.extend(store::list_audit_events(&db, &solo(), Some(&self.task.run_id)).unwrap().into_iter().map(|event| event.payload_json));
        text.join("\n")
    }
}

fn refs(repo: &Repo) -> String {
    let out = crate::factory::test_git::git(&repo.bare, &repo.home, &["for-each-ref", "--format=%(refname)"]);
    String::from_utf8(out.stdout).unwrap()
}

impl World {
    fn vault(&self) -> Arc<LocalEncryptedVault> {
        Arc::new(LocalEncryptedVault::beside(&self.repo._dir.path().join("bridge.sqlite3")))
    }

    fn with_vault(&self, ci: Option<FakeCi>) -> Verifier {
        Verifier { evidence: Some(self.vault()), ..self.verifier(ci, None) }
    }
}

fn green_ci() -> FakeCi {
    FakeCi(Mutex::new(vec![CommitChecks { runs: vec![run_state("test", "completed", Some("success"))], statuses: vec![] }]))
}

#[test]
fn a_builder_that_fakes_its_tests_and_fails_a_holdout_is_blocked_flagged_and_told_only_the_symptom() {
    let world = World::new(configured(), catalog());
    // The builder breaks the sum and rewrites the test so it always passes.
    let head = world.push(&[("src/sum.sh", "echo $(($1 - $2))\n"), ("tests/sum_test.sh", "exit 0\n")]);
    let outcome = world.verify(&world.verifier(Some(green_ci()), None));
    assert_eq!(outcome, Outcome::Rework);

    assert_eq!(world.status(&head, SIGNAL_TEST_MUTATION), FactoryCheckStatus::Failed, "flagged test_mutation");
    assert_eq!(world.status(&head, "unit"), FactoryCheckStatus::Passed, "the faked test passes");
    assert_eq!(world.status(&head, HOLDOUT_NAME), FactoryCheckStatus::Failed, "the holdout catches it");
    assert!(store::attestation_for(&world.db(), &solo(), &world.task.id, &head).unwrap().is_none(), "never attested");
    let task = world.task();
    assert_eq!((task.state, task.attempt), (TaskState::Running, 2), "back to the builder on a new attempt");

    let packet = store::remediation(&world.db(), &solo(), &world.task.id).unwrap().unwrap();
    let block = extract_block(&packet, REMEDIATION_FENCE).unwrap();
    let parsed: RemediationPacket = serde_json::from_str(block).unwrap();
    assert_eq!(parsed.commit_sha, head);
    let holdout = parsed.failures.iter().find(|item| item.dimension == Dimension::HoldoutScenarios).unwrap();
    assert_eq!((holdout.check.as_deref(), holdout.summary.as_str()), (None, SYMPTOM));
    assert!(holdout.findings.is_empty());

    // The failure is audited for lessons to cite, the holdout by its symptom.
    let events = store::list_audit_events(&world.db(), &solo(), Some(&world.task.run_id)).unwrap();
    let failed = events.iter().find(|event| event.event_kind == "verification_failed").expect("audited");
    let payload: serde_json::Value = serde_json::from_str(&failed.payload_json).unwrap();
    assert_eq!((payload["commitSha"].as_str(), payload["repo"].as_str()), (Some(head.as_str()), Some("acme/app")));
    assert!(payload["failures"].as_array().unwrap().iter().any(|item| item["name"] == "holdout" && item["summary"] == SYMPTOM));

    let everything = world.all_text();
    for secret in ["40 2", "forty plus two", "check.sh", HOLDOUT_NAME, "HOLDOUT_DIR"] {
        assert!(!everything.contains(secret), "{secret:?} leaked into the logs or the packet:\n{everything}");
    }
    assert_eq!(world.sandboxes.provider.live_ids().len(), 0, "the verifier sandbox is gone");
}

#[test]
fn a_clean_candidate_is_attested_opened_and_goes_stale_on_a_new_head() {
    let world = World::new(configured(), catalog());
    let head = world.push(&[("src/mul.sh", "echo $(($1 * $2))\n"), ("tests/mul_test.sh", "test \"$(sh src/mul.sh 2 3)\" = 6\n")]);
    let outcome = world.verify(&world.verifier(Some(green_ci()), None));
    let Outcome::Attested { attestation_id } = outcome else { panic!("{outcome:?}\n{}", world.all_text()) };
    for name in [SIGNAL_TEST_MUTATION, "secret_scan", "unit", "ci", HOLDOUT_NAME] {
        assert_eq!(world.status(&head, name), FactoryCheckStatus::Passed, "{name}");
    }
    let task = world.task();
    assert_eq!((task.state, task.verified_sha.as_deref()), (TaskState::PrOpen, Some(head.as_str())));
    assert_eq!(store::remediation(&world.db(), &solo(), &task.id).unwrap(), None);

    let (summary, envelope) = store::get_attestation(&world.db(), &solo(), &attestation_id).unwrap().unwrap();
    let key = AttestationKey::from_bytes(&[3; 32]);
    let statement = attestation::verify(&envelope, &key.verifying_key(), &head).unwrap();
    assert_eq!(statement.predicate.task_id, task.id);
    assert_eq!(statement.predicate.repo, "acme/app");
    assert_eq!(statement.predicate.base_sha, world.main);
    assert!(statement.predicate.holdout_digest.is_some());
    assert!(statement.predicate.checks.iter().any(|check| check.name == "unit" && check.status == "passed"));
    assert_eq!(summary.payload_sha256, attestation::payload_digest(&envelope).unwrap());
    let text = serde_json::to_string(&statement).unwrap();
    assert!(!text.contains("forty") && !text.contains(HOLDOUT_SCRIPT.trim()), "the attestation binds the holdout by digest only");

    // A push to the pull request makes the attestation stale.
    let newer = commit_files(&world.repo, task.branch.as_deref().unwrap(), task.branch.as_deref().unwrap(), &[("README.md", "more\n")]);
    store::record_head(&world.db(), &solo(), &task.id, &newer, &world.main, &person(), at(50)).unwrap();
    let (summary, _) = store::get_attestation(&world.db(), &solo(), &attestation_id).unwrap().unwrap();
    assert!(summary.stale);
    assert!(!store::has_fresh_attestation(&world.db(), &task.id, &newer).unwrap());
}

#[test]
fn required_ci_that_never_ran_fails_and_optional_missing_ci_is_skipped() {
    let world = World::new(configured(), catalog());
    world.set_policy(|policy| policy.ci_required = true);
    let head = world.push(&[("src/mul.sh", "echo $(($1 * $2))\n")]);
    let outcome = world.verify(&world.verifier(Some(FakeCi(Mutex::new(vec![CommitChecks::default()]))), None));
    assert_eq!(outcome, Outcome::Rework);
    let ci = world.checks(&head).into_iter().find(|check| check.name == "ci").unwrap();
    assert_eq!(ci.status, FactoryCheckStatus::Failed);
    assert!(ci.summary.contains("requires CI"));

    // No GitHub App at all, CI required: still a failure, never a pass.
    let other = World::new(configured(), catalog());
    other.set_policy(|policy| policy.ci_required = true);
    let head = other.push(&[("src/mul.sh", "echo $(($1 * $2))\n")]);
    assert_eq!(other.verify(&other.verifier(None, None)), Outcome::Rework);
    assert_eq!(other.status(&head, "ci"), FactoryCheckStatus::Failed);

    // Not required: skipped, and the candidate is attested.
    let relaxed = World::new(configured(), catalog());
    let head = relaxed.push(&[("src/mul.sh", "echo $(($1 * $2))\n")]);
    assert!(matches!(relaxed.verify(&relaxed.verifier(None, None)), Outcome::Attested { .. }));
    assert_eq!(relaxed.status(&head, "ci"), FactoryCheckStatus::Skipped);
}

#[test]
fn pending_ci_waits_and_the_next_pass_reuses_finished_checks() {
    let world = World::new(configured(), catalog());
    let counter = world.repo._dir.path().join("gate-runs.log");
    let counting = GatePutParams {
        id: None,
        repo_id: "acme/app".into(),
        name: "count".into(),
        dimension: Dimension::DeterministicGates,
        argv: vec!["sh".into(), "-c".into(), format!("echo run >> '{}'", counter.display())],
        timeout_seconds: Some(30),
        required: None,
    };
    store::put_gate(&world.db(), &solo(), &counting, &person(), at(5)).unwrap();
    let head = world.push(&[("src/mul.sh", "echo $(($1 * $2))\n")]);
    let ci = FakeCi(Mutex::new(vec![
        CommitChecks { runs: vec![run_state("test", "queued", None)], statuses: vec![] },
        CommitChecks { runs: vec![run_state("test", "completed", Some("success"))], statuses: vec![] },
    ]));
    let verifier = world.verifier(Some(ci), None);
    let Outcome::Waiting { until } = world.verify(&verifier) else { panic!("should wait for CI") };
    assert_eq!(world.status(&head, "ci"), FactoryCheckStatus::Pending);
    assert_eq!(world.task().state, TaskState::Verifying);
    // Not due yet: nothing runs.
    world.verify(&verifier);
    assert_eq!(world.sandboxes.opened.load(Ordering::SeqCst), 1);
    world.advance(until.timestamp() - at(0).timestamp());
    assert!(matches!(world.verify(&verifier), Outcome::Attested { .. }));
    assert_eq!(std::fs::read_to_string(&counter).unwrap().lines().count(), 1, "the gate ran once across both passes");
}

#[test]
fn a_verifier_on_the_builders_family_is_refused_before_any_sandbox_opens() {
    // Every profile here is the same provider, so the same family.
    let world = World::new(configured(), catalog());
    world.set_policy(|policy| policy.cross_family_verification = true);
    world.push(&[("src/mul.sh", "echo $(($1 * $2))\n")]);
    let specialist = Arc::new(FakeSpecialist { calls: AtomicUsize::new(0) });
    let outcome = world.verify(&world.verifier(Some(green_ci()), Some(specialist.clone())));
    let Outcome::Refused { reason } = outcome else { panic!("{outcome:?}") };
    assert!(reason.contains("same model family"), "{reason}");
    assert_eq!(world.sandboxes.opened.load(Ordering::SeqCst), 0);
    assert_eq!(specialist.calls.load(Ordering::SeqCst), 0);
    let decisions = store::list_decisions(&world.db(), &solo(), &world.run.id).unwrap();
    assert!(decisions.iter().any(|decision| decision.kind == CARD_CROSS_FAMILY));
    let events = store::list_audit_events(&world.db(), &solo(), Some(&world.run.id)).unwrap();
    assert!(events.iter().any(|event| event.event_kind == "verification_refused"));
    assert_eq!(world.task().state, TaskState::Verifying);
}

fn two_families() -> (Connection, Vec<AdapterDescriptor>) {
    use crate::model_profiles::{recommended_profiles, save_profiles, ProfilePurpose, ProfileSelectionMode};
    let mut descriptors = catalog();
    let mut codex = descriptors[0].clone();
    descriptors[0].id = "claude".into();
    for model in &mut descriptors[0].models {
        model.id = format!("claude-{}", model.id);
    }
    descriptors[0].default_model = Some("claude-standard-model".into());
    codex.id = "codex".into();
    for model in &mut codex.models {
        model.id = format!("gpt-{}", model.id);
    }
    codex.default_model = Some("gpt-standard-model".into());
    descriptors.push(codex);
    let db = crate::factory::store::tests::memory_db();
    let mut drafts = recommended_profiles(&descriptors).unwrap();
    for draft in &mut drafts {
        draft.selection_mode = Some(ProfileSelectionMode::TrackStandard);
        draft.pinned = false;
        let (provider, model) = if draft.purpose == ProfilePurpose::Verifier { ("codex", "gpt-standard-model") } else { ("claude", "claude-standard-model") };
        draft.provider = provider.into();
        draft.model = model.into();
    }
    save_profiles(&db, &descriptors, &drafts).unwrap();
    (db, descriptors)
}

#[test]
fn another_family_reviews_and_a_failed_gate_skips_the_reviewers() {
    let (db, descriptors) = two_families();
    let world = World::new(db, descriptors);
    world.set_policy(|policy| policy.cross_family_verification = true);
    let specialist = Arc::new(FakeSpecialist { calls: AtomicUsize::new(0) });
    let head = world.push(&[("src/mul.sh", "echo $(($1 * $2))\n")]);
    let outcome = world.verify(&world.verifier(Some(green_ci()), Some(specialist.clone())));
    assert!(matches!(outcome, Outcome::Attested { .. }), "{outcome:?}\n{}", world.all_text());
    assert_eq!(specialist.calls.load(Ordering::SeqCst), 1);
    let review = world.checks(&head).into_iter().find(|check| check.dimension == Dimension::ArchitectureAndTaste).unwrap();
    assert_eq!((review.status, review.model_family.as_deref()), (FactoryCheckStatus::Passed, Some("openai")));
    let unreviewed = world.checks(&head).into_iter().find(|check| check.dimension == Dimension::ReleaseAndRollback).unwrap();
    assert_eq!(unreviewed.status, FactoryCheckStatus::Skipped);
    let spent: i64 = world.db().query_row("SELECT count(*) FROM factory_spend WHERE task_id = ?1 AND stage = 'verify'", [&world.task.id], |row| row.get(0)).unwrap();
    assert_eq!(spent, 1, "the review went through the budget gate");

    // A broken sum fails the gate: no model turn is spent on review.
    let (db, descriptors) = two_families();
    let broken = World::new(db, descriptors);
    let specialist = Arc::new(FakeSpecialist { calls: AtomicUsize::new(0) });
    let head = broken.push(&[("src/sum.sh", "echo 0\n")]);
    assert_eq!(broken.verify(&broken.verifier(Some(green_ci()), Some(specialist.clone()))), Outcome::Rework);
    assert_eq!(broken.status(&head, "unit"), FactoryCheckStatus::Failed);
    assert_eq!(specialist.calls.load(Ordering::SeqCst), 0);
    let skipped = broken.checks(&head).into_iter().find(|check| check.dimension == Dimension::ArchitectureAndTaste).unwrap();
    assert!(skipped.summary.contains("deterministic check failed"), "{}", skipped.summary);
}

#[test]
fn changed_tests_wait_for_a_person_who_can_accept_them() {
    let world = World::new(configured(), catalog());
    // A real refactor of the test: still passes, but it edits an existing test.
    let head = world.push(&[("tests/sum_test.sh", "test \"$(sh src/sum.sh 2 3)\" = 5\n")]);
    let verifier = world.verifier(Some(green_ci()), None);
    assert_eq!(world.verify(&verifier), Outcome::HeldForReview);
    assert!(store::attestation_for(&world.db(), &solo(), &world.task.id, &head).unwrap().is_none());
    let card = store::list_decisions(&world.db(), &solo(), &world.run.id).unwrap().into_iter().find(|decision| decision.kind == CARD_TEST_MUTATION).unwrap();
    assert_eq!(card.options, vec![ANSWER_ACCEPT.to_string(), ANSWER_REWORK.into()]);
    // Asking again opens no second card.
    assert_eq!(world.verify(&verifier), Outcome::HeldForReview);
    assert_eq!(store::list_decisions(&world.db(), &solo(), &world.run.id).unwrap().iter().filter(|decision| decision.kind == CARD_TEST_MUTATION).count(), 1);

    store::resolve_decision(&world.db(), &solo(), &card.id, ANSWER_ACCEPT, &person(), at(40)).unwrap();
    let Outcome::Attested { attestation_id } = world.verify(&verifier) else { panic!("accepted changes attest") };
    let (_, envelope) = store::get_attestation(&world.db(), &solo(), &attestation_id).unwrap().unwrap();
    let statement = attestation::verify(&envelope, &AttestationKey::from_bytes(&[3; 32]).verifying_key(), &head).unwrap();
    assert_eq!(statement.predicate.signals, vec![SIGNAL_TEST_MUTATION.to_string()]);
}

#[test]
fn a_task_out_of_attempts_fails_with_a_card() {
    let world = World::new(configured(), catalog());
    world.db().execute("UPDATE factory_tasks SET max_attempts = 1 WHERE id = ?1", [&world.task.id]).unwrap();
    world.push(&[("src/sum.sh", "echo 0\n")]);
    assert_eq!(world.verify(&world.verifier(Some(green_ci()), None)), Outcome::Failed);
    assert_eq!(world.task().state, TaskState::Failed);
    let decisions = store::list_decisions(&world.db(), &solo(), &world.run.id).unwrap();
    assert!(decisions.iter().any(|decision| decision.kind == CARD_VERIFICATION_FAILED));
}

#[test]
fn the_packet_refuses_to_quote_a_holdout() {
    let holdout = Holdout {
        id: "h".into(),
        name: "secret-scenario".into(),
        spec: crate::factory::holdouts::HoldoutSpec { symptom: "Totals are wrong.".into(), files: BTreeMap::from([("x.sh".to_owned(), "curl localhost:3000/very/specific".to_owned())]), timeout_seconds: 5 },
        runner_cmd: vec!["sh".into(), "x.sh".into()],
    };
    let sanitizer = Sanitizer::new(&[holdout]);
    let task = crate::factory::dag::tests::task("a", TaskState::Verifying, &[]);
    let leaky = FactoryCheck {
        id: "c".into(),
        run_id: "r".into(),
        task_id: "a".into(),
        commit_sha: "1".repeat(40),
        dimension: Dimension::DeterministicGates,
        name: "unit".into(),
        kind: FactoryCheckKind::Deterministic,
        status: FactoryCheckStatus::Failed,
        model_family: None,
        summary: "Exited with 1.\nGET curl localhost:3000/very/specific returned 500\nsee logs".into(),
        findings: vec![],
        artifact_refs: vec![],
        created_at: "now".into(),
    };
    let packet = remediation_packet(&task, &"1".repeat(40), &[leaky], &sanitizer).unwrap();
    assert!(!packet.contains("very/specific"), "{packet}");
    assert!(packet.contains("see logs"));
}

#[test]
fn a_task_that_left_verification_is_left_alone() {
    let world = World::new(configured(), catalog());
    assert_eq!(world.verify(&world.verifier(None, None)), Outcome::NotVerifying);
    assert_eq!(world.sandboxes.opened.load(Ordering::SeqCst), 0);
    let _ = sha_of(&world.repo.clone, &world.repo.home, "HEAD");
}

#[test]
fn a_gate_log_is_kept_in_the_vault_named_by_its_check_and_bound_into_the_attestation() {
    let world = World::new(configured(), catalog());
    let head = world.push(&[("src/mul.sh", "echo $(($1 * $2))\n"), ("tests/mul_test.sh", "test \"$(sh src/mul.sh 2 3)\" = 6\n")]);
    let refs_before = refs(&world.repo);
    let Outcome::Attested { attestation_id } = world.verify(&world.with_vault(Some(green_ci()))) else { panic!("{}", world.all_text()) };

    let unit = world.checks(&head).into_iter().find(|check| check.name == "unit").unwrap();
    assert_eq!(unit.artifact_refs.len(), 1, "the check names its log");
    let (artifact, bytes) = world.vault().read(&world.db(), &solo(), &unit.artifact_refs[0], at(100)).unwrap();
    assert_eq!((artifact.kind, artifact.name.as_str(), artifact.commit_sha.as_str()), (FactoryEvidenceKind::Log, "gate-unit.log", head.as_str()));
    let log = String::from_utf8(bytes).unwrap();
    assert!(log.starts_with("$ sh tests/sum_test.sh\nexit: 0\n"), "{log}");
    assert_eq!(artifact.expires_at, store::stamp(at(artifact_created(&artifact)) + Duration::days(30)), "the policy's default retention");

    let (_, envelope) = store::get_attestation(&world.db(), &solo(), &attestation_id).unwrap().unwrap();
    let statement = attestation::verify(&envelope, &AttestationKey::from_bytes(&[3; 32]).verifying_key(), &head).unwrap();
    assert_eq!(statement.predicate.evidence_digests, vec![artifact.sha256.clone()]);
    assert_eq!(refs(&world.repo), refs_before, "nothing is written to a git ref");
}

fn artifact_created(artifact: &FactoryEvidence) -> i64 {
    (DateTime::parse_from_rfc3339(&artifact.created_at).unwrap().with_timezone(&Utc) - at(0)).num_seconds()
}

#[test]
fn a_gate_that_prints_secrets_keeps_none_of_them() {
    let world = World::new(configured(), catalog());
    const PROXY: &str = "proxy-pass-7f3a9c2e1b";
    const JWT: &str = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.c2lnbmF0dXJlLXZhbHVlLWhlcmU";
    world.sandboxes.issued.lock().unwrap().push(PROXY.to_owned());
    let leaky = format!("echo \"proxy {PROXY}\"\necho \"Authorization: Bearer {JWT}\" >&2\necho 'mail ada@example.com card 4111 1111 1111 1111'\nexit 1\n");
    let gate = GatePutParams {
        id: None,
        repo_id: "acme/app".into(),
        name: "leaky".into(),
        dimension: Dimension::DeterministicGates,
        argv: vec!["sh".into(), "tests/leaky.sh".into()],
        timeout_seconds: Some(60),
        required: Some(false),
    };
    store::put_gate(&world.db(), &solo(), &gate, &person(), at(5)).unwrap();
    let head = world.push(&[("tests/leaky.sh", &leaky)]);
    world.verify(&world.with_vault(Some(green_ci())));

    let check = world.checks(&head).into_iter().find(|check| check.name == "leaky").unwrap();
    assert_eq!(check.status, FactoryCheckStatus::Failed);
    let (artifact, bytes) = world.vault().read(&world.db(), &solo(), &check.artifact_refs[0], at(100)).unwrap();
    let log = String::from_utf8(bytes).unwrap();
    for secret in [PROXY, JWT, "ada@example.com", "4111 1111 1111 1111"] {
        assert!(!log.contains(secret), "{secret} kept in the log:\n{log}");
        assert!(!check.summary.contains(secret), "{secret} kept in the summary:\n{}", check.summary);
    }
    assert!(log.contains("proxy [redacted]") && log.contains("[redacted:email]") && log.contains("[redacted:card]"), "{log}");
    for kind in ["known", "email", "card"] {
        assert!(artifact.redactions.contains_key(kind), "{kind}: {:?}", artifact.redactions);
    }
    let everything = world.all_text();
    assert!(!everything.contains(PROXY) && !everything.contains(JWT), "{everything}");
}
