//! Live microsandbox E2E tests for unattended Auto sandbox runs.
//!
//! Ignored by default because they boot a real `msb` VM and install packages
//! over `EgressPolicy::guardrail()`. Run manually on Apple Silicon macOS or
//! Linux KVM with `msb` on `PATH`:
//!
//! ```sh
//! BRIDGE_FACTORY_LIVE_MSB=1 cargo test --manifest-path src-tauri/Cargo.toml \
//!   -p bridge-core --lib -- --ignored auto::live_msb_tests
//! ```

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use bridge_protocol::messages::{
    AutoDeliverable, AutoEvidenceRequest, AutoGoalKind, AutoGoalSpec, AutoResourceRequest,
    DeliverableKind, EvidenceKind,
};

use super::evidence::HostEvidenceStatus;
use super::runner::{
    execute_auto_run, AutoExecOutcome, AutoRunRegistry, AutoRunStatus, DirectExecutor,
    ExecuteAutoRunParams,
};
use crate::factory::git_tokens::RepoSlug;
use crate::factory::sandbox::{ExecSpec, ScopedSecretGrant};
use crate::factory::sandbox_microsandbox::{MicrosandboxProvider, MSB_HOME_ENV};

fn enabled() -> bool {
    std::env::var("BRIDGE_FACTORY_LIVE_MSB").is_ok_and(|value| value == "1")
}

fn read_env(key: &str) -> Option<String> {
    match key {
        MSB_HOME_ENV => std::env::var(key).ok().or_else(|| {
            std::env::var("HOME")
                .ok()
                .map(|home| format!("{home}/.bridge/msb/autolive"))
        }),
        _ => std::env::var(key).ok(),
    }
}

pub(super) fn live_provider() -> MicrosandboxProvider {
    MicrosandboxProvider::from_env(read_env, "autolive")
}

fn run_live_script(
    provider: Arc<MicrosandboxProvider>,
    dir: &Path,
    id: &str,
    goal_title: &str,
    spec: &AutoGoalSpec,
    script: &'static str,
) -> crate::auto::runner::AutoRunOutcome {
    let executor = DirectExecutor::with_hook(move |ctx| {
        let out = ctx.run_command(ExecSpec {
            argv: vec!["sh".into(), "-lc".into(), script.to_string()],
            env: BTreeMap::new(),
            workdir: None,
            timeout: Duration::from_secs(540),
        })?;
        assert_eq!(out.exit_code, Some(0), "stderr: {}", out.stderr);
        Ok(AutoExecOutcome {
            exit_code: out.exit_code,
            stdout: out.stdout,
            stderr: out.stderr,
            redactions: out.redactions,
            delegated_steps: 0,
        })
    });
    execute_auto_run(ExecuteAutoRunParams {
        closed: None,
        on_stage: None,
        registry: Arc::new(AutoRunRegistry::new()),
        provider,
        executor: &executor,
        session_id: id,
        run_id: &format!("{id}-1"),
        owner_id: "local",
        harness_id: "claude",
        model: None,
        goal_title,
        steps: &[goal_title.into()],
        goal_spec: spec,
        follow_up_instruction: None,
        local_repo: None,
        workspace_root: &dir.join("ws"),
        data_dir: &dir.join("data"),
        base_ref: "main",
        repo_slug: RepoSlug::parse(&format!("local/{id}")).unwrap(),
        secrets: ScopedSecretGrant::default(),
        extra_redaction_values: vec![],
        export_max_bytes: 0,
        pinned_base_image: None,
        registry_lookup: None,
        resume_from: None,
        db: None,
        delivery: None,
    })
    .unwrap()
}

fn live_resources(max_wall_clock_secs: u64) -> AutoResourceRequest {
    AutoResourceRequest {
        cpus: 2,
        memory_mib: 2048,
        disk_gib: 10,
        gpu: None,
        max_wall_clock_secs,
    }
}

const SKLEARN_SCRIPT: &str = r#"set -eu
python3 -m pip --version >/dev/null 2>&1 || (apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3-pip >/dev/null 2>&1)
python3 -m pip install --quiet --break-system-packages scikit-learn
mkdir -p results .bridge/evidence
python3 - <<'PY'
import json, pickle
from sklearn.datasets import load_iris
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import train_test_split
X, y = load_iris(return_X_y=True)
X_tr, X_te, y_tr, y_te = train_test_split(X, y, test_size=0.25, random_state=42)
clf = LogisticRegression(max_iter=200).fit(X_tr, y_tr)
acc = float(clf.score(X_te, y_te))
with open("results/model.pkl", "wb") as f:
    pickle.dump(clf, f)
with open("results/metrics.json", "w") as f:
    json.dump({"accuracy": acc, "samples": len(y_te)}, f)
manifest = {
    "items": [{
        "request_id": "metrics",
        "kind": "metrics",
        "paths": ["results/metrics.json"],
        "summary": f"Iris test accuracy={acc:.3f}",
        "status": "passed",
        "command": "python3 train.py"
    }]
}
with open(".bridge/evidence/manifest.json", "w") as f:
    json.dump(manifest, f)
PY
"#;

const LATEX_SCRIPT: &str = r#"set -eu
mkdir -p paper .bridge/evidence
cat > paper/paper.tex <<'TEX'
\documentclass{article}
\begin{document}
\title{Auto Sandbox Brief}
\author{Bridge Auto}
\maketitle
Verified end-to-end build inside microsandbox.
\end{document}
TEX
if command -v apt-get >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends texlive-latex-base
  pdflatex -interaction=nonstopmode -output-directory=paper paper/paper.tex >/dev/null
else
  python3 -m pip install --quiet --break-system-packages reportlab
  python3 -c "from reportlab.pdfgen import canvas; c=canvas.Canvas('paper/paper.pdf'); c.drawString(72,720,'Auto Sandbox Brief'); c.save()"
fi
cat > paper/citations.json <<'JSON'
{"citations":[{"key":"bridge2026","status":"checked"}]}
JSON
cat > .bridge/evidence/manifest.json <<'JSON'
{
  "items": [
    {
      "request_id": "pdf",
      "kind": "document",
      "paths": ["paper/paper.pdf"],
      "summary": "Compiled PDF artifact",
      "status": "passed",
      "command": "pdflatex paper/paper.tex"
    },
    {
      "request_id": "citations",
      "kind": "citation_report",
      "paths": ["paper/citations.json"],
      "summary": "1 citation listed",
      "status": "passed"
    }
  ]
}
JSON
"#;

#[test]
#[ignore = "boots a live microsandbox VM and installs scikit-learn (set BRIDGE_FACTORY_LIVE_MSB=1)"]
fn live_msb_trains_sklearn_model_and_writes_metrics_evidence() {
    if !enabled() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let provider = Arc::new(MicrosandboxProvider::from_env(read_env, "auto-live-ml"));
    let spec = AutoGoalSpec {
        goal_kind: AutoGoalKind::MlModel,
        deliverables: vec![
            AutoDeliverable { id: "model".into(), kind: DeliverableKind::ModelWeights, path: Some("results/model.pkl".into()), in_git: false },
            AutoDeliverable { id: "code".into(), kind: DeliverableKind::Branch, path: None, in_git: true },
        ],
        evidence: vec![AutoEvidenceRequest {
            id: "metrics".into(),
            criterion: "Report held-out accuracy on Iris dataset".into(),
            kinds: vec![EvidenceKind::Metrics],
            hint: Some("results/metrics.json".into()),
        }],
        resources: live_resources(600),
    };
    let outcome = run_live_script(provider.clone(), dir.path(), "live-ml", "Train tiny scikit-learn model", &spec, SKLEARN_SCRIPT);
    assert_eq!(outcome.status, AutoRunStatus::Completed);
    let ledger = outcome.ledger.expect("toolchain ledger");
    assert!(
        ledger.entries.iter().any(|e| e.name.eq_ignore_ascii_case("scikit-learn")),
        "expected scikit-learn in ledger: {:?}",
        ledger.entries
    );
    let evidence = outcome.evidence.expect("evidence bundle");
    let metrics = evidence.manifest.items.iter().find(|i| i.request_id == "metrics").expect("metrics item");
    assert_eq!(metrics.status, HostEvidenceStatus::Passed);
    assert_eq!(metrics.files.len(), 1);
    assert_eq!(metrics.files[0].sha256.len(), 64);
    assert!(evidence.manifest.deliverables.iter().any(|d| d.id == "model" && !d.in_git && d.sha256.is_some()));
    assert!(provider.live_ids().is_empty());
}

#[test]
#[ignore = "boots a live microsandbox VM and builds a LaTeX/PDF document (set BRIDGE_FACTORY_LIVE_MSB=1)"]
fn live_msb_builds_latex_document_and_citation_report() {
    if !enabled() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let provider = Arc::new(MicrosandboxProvider::from_env(read_env, "auto-live-tex"));
    let spec = AutoGoalSpec {
        goal_kind: AutoGoalKind::ResearchDocument,
        deliverables: vec![AutoDeliverable {
            id: "paper".into(),
            kind: DeliverableKind::Document,
            path: Some("paper/paper.pdf".into()),
            in_git: false,
        }],
        evidence: vec![
            AutoEvidenceRequest { id: "pdf".into(), criterion: "Compiled PDF document".into(), kinds: vec![EvidenceKind::Document], hint: Some("paper/paper.pdf".into()) },
            AutoEvidenceRequest { id: "citations".into(), criterion: "Verified bibliography / citation report".into(), kinds: vec![EvidenceKind::CitationReport], hint: Some("paper/citations.json".into()) },
        ],
        resources: live_resources(600),
    };
    let outcome = run_live_script(provider.clone(), dir.path(), "live-tex", "Compile LaTeX document and citation report", &spec, LATEX_SCRIPT);
    assert_eq!(outcome.status, AutoRunStatus::Completed);
    let evidence = outcome.evidence.expect("evidence bundle");
    for id in ["pdf", "citations"] {
        let item = evidence.manifest.items.iter().find(|i| i.request_id == id).expect(id);
        assert_eq!(item.status, HostEvidenceStatus::Passed);
        assert_eq!(item.files.len(), 1);
        assert_eq!(item.files[0].sha256.len(), 64);
    }
    assert!(provider.live_ids().is_empty());
}

mod harness_e2e {
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine as _;
    use bridge_protocol::messages::{
        AutoDeliverable, AutoEvidenceRequest, AutoGoalKind, AutoGoalSpec, AutoResourceRequest,
        DeliverableKind, EvidenceKind,
    };
    use chrono::{SecondsFormat, Utc};
    use serde_json::{json, Value};
    use zeroize::Zeroizing;

    use super::{enabled, read_env};
    use crate::auto::delivery::{
        Created, DeliveryError, GithubPulls, GithubRest, NewPull, PullRef, PushTarget,
    };
    use crate::auto::evidence::HostEvidenceStatus;
    use crate::auto::recipes::{antigravity_recipe, claude_recipe, codex_recipe, opencode_recipe};
    use crate::auto::runner::{
        execute_auto_run, AutoExecOutcome, AutoRunRegistry, AutoRunStatus, DirectExecutor,
        ExecuteAutoRunParams, RemoteDeliveryConfig,
    };
    use crate::auto::toolchain::ToolchainFlag;
    use crate::factory::git_tokens::RepoSlug;
    use crate::factory::sandbox::{ExecSpec, InjectedSecret, ScopedSecretGrant};
    use crate::factory::sandbox_microsandbox::MicrosandboxProvider;

    const REPO_ENV: &str = "BRIDGE_AUTO_LIVE_REPO";
    const BASE_ENV: &str = "BRIDGE_AUTO_LIVE_BASE";
    const SLUG_ENV: &str = "BRIDGE_AUTO_LIVE_SLUG";
    const PUSH_GITHUB_ENV: &str = "BRIDGE_AUTO_LIVE_PUSH_GITHUB";
    const GITHUB_TOKEN_ENV: &str = "BRIDGE_AUTO_LIVE_GITHUB_TOKEN";

    #[derive(Default)]
    struct LocalPulls {
        created: Mutex<Vec<(String, String, String, String)>>,
    }

    impl GithubPulls for LocalPulls {
        fn create(
            &self,
            slug: &RepoSlug,
            _token: &str,
            pull: &NewPull<'_>,
        ) -> Result<Created, DeliveryError> {
            self.created.lock().unwrap().push((
                pull.title.to_string(),
                pull.body.to_string(),
                pull.head.to_string(),
                pull.base.to_string(),
            ));
            Ok(Created::Opened(PullRef {
                number: 1,
                url: format!("https://github.com/{}/{}/pull/1", slug.owner(), slug.name()),
            }))
        }

        fn find_open(
            &self,
            _slug: &RepoSlug,
            _token: &str,
            _branch: &str,
        ) -> Result<Option<PullRef>, DeliveryError> {
            Ok(None)
        }

        fn is_open(
            &self,
            _slug: &RepoSlug,
            _token: &str,
            _number: u64,
        ) -> Result<bool, DeliveryError> {
            Ok(true)
        }

        fn update(
            &self,
            slug: &RepoSlug,
            _token: &str,
            number: u64,
            _body: &str,
        ) -> Result<PullRef, DeliveryError> {
            Ok(PullRef {
                number,
                url: format!("https://github.com/{}/{}/pull/{number}", slug.owner(), slug.name()),
            })
        }
    }

    fn run_git(cwd: &Path, args: &[&str]) -> String {
        let out = crate::git::git_command(cwd)
            .args(args)
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn clone_into_temp(dir: &Path, base_ref: &str) -> (PathBuf, PathBuf) {
        let source = std::env::var(REPO_ENV)
            .unwrap_or_else(|_| panic!("set {REPO_ENV}=/path/to/local/clone"));
        let bare = dir.join("remote.git");
        let work = dir.join("repo");
        run_git(dir, &["clone", "--bare", "--quiet", &source, bare.to_str().unwrap()]);
        run_git(dir, &["clone", "--quiet", bare.to_str().unwrap(), work.to_str().unwrap()]);
        run_git(&work, &["checkout", "--quiet", base_ref]);
        (work, bare)
    }

    fn timer_feature_spec() -> (String, Vec<String>, AutoGoalSpec) {
        let title =
            "Add remainingMs() and extend(deltaMs) to PausableTimer with unit tests".to_string();
        let steps = vec![
            "Inspect src/lib/pausable-timer.ts and test/pausable-timer.test.ts. Run `npm ci --no-audit --no-fund` if node_modules is missing.".into(),
            "Add two methods to PausableTimer in src/lib/pausable-timer.ts: `remainingMs(): number | null` (returns ms left clamped >= 0 while counting, banked ms while frozen, or null when disarmed) and `extend(deltaMs: number): void` (adds deltaMs to the running timer or frozen banked ms, clamping >= 0; if running timer clamps to 0, reschedule with 0ms; no-op when disarmed).".into(),
            "Add focused Vitest tests in test/pausable-timer.test.ts covering remainingMs() and extend() while counting, while frozen, clamping negative deltas to 0, and when disarmed.".into(),
            "Run `npm run typecheck && npm run build && npx vitest run test/pausable-timer.test.ts` and save the full command output to `.bridge/evidence/verify.log` (create directories as needed).".into(),
            "Write a JSON summary file at `results/timer-report.json` with keys `feature`, `files`, `typecheck`, `build`, `testsPassed` (leave `results/` and `.bridge/` UNTRACKED; do not `git add` them).".into(),
            "Write `.bridge/evidence/manifest.json` with two items: `request_id: \"checks\"` (`kind: \"test_report\"`, `paths: [\".bridge/evidence/verify.log\"]`, `status: \"passed\"`) and `request_id: \"summary\"` (`kind: \"metrics\"`, `paths: [\"results/timer-report.json\"]`, `status: \"passed\"`).".into(),
            "Stage and commit ONLY `src/lib/pausable-timer.ts` and `test/pausable-timer.test.ts` with message `feat(timer): add remainingMs and extend to PausableTimer`.".into(),
        ];
        let spec = AutoGoalSpec {
            goal_kind: AutoGoalKind::CodeChange,
            deliverables: vec![
                AutoDeliverable {
                    id: "code".into(),
                    kind: DeliverableKind::Branch,
                    path: None,
                    in_git: true,
                },
                AutoDeliverable {
                    id: "report".into(),
                    kind: DeliverableKind::Report,
                    path: Some("results/timer-report.json".into()),
                    in_git: false,
                },
            ],
            evidence: vec![
                AutoEvidenceRequest {
                    id: "checks".into(),
                    criterion: "Typecheck, build, and PausableTimer unit test log".into(),
                    kinds: vec![EvidenceKind::TestReport],
                    hint: Some(".bridge/evidence/verify.log".into()),
                },
                AutoEvidenceRequest {
                    id: "summary".into(),
                    criterion: "Structured JSON report of changed files and test results".into(),
                    kinds: vec![EvidenceKind::Metrics],
                    hint: Some("results/timer-report.json".into()),
                },
            ],
            resources: AutoResourceRequest {
                cpus: 4,
                memory_mib: 4096,
                disk_gib: 10,
                gpu: None,
                max_wall_clock_secs: 600,
            },
        };
        (title, steps, spec)
    }

    fn claude_token() -> Zeroizing<String> {
        if let Ok(token) = std::env::var("CLAUDE_CODE_OAUTH_TOKEN") {
            return Zeroizing::new(token);
        }
        let out = Command::new("/usr/bin/security")
            .args(["find-generic-password", "-s", "Claude Code-credentials", "-w"])
            .output()
            .expect("security cli");
        assert!(out.status.success(), "no Claude Code login in Keychain");
        let raw = Zeroizing::new(String::from_utf8(out.stdout).unwrap());
        let parsed: Value = serde_json::from_str(raw.trim()).unwrap();
        let oauth = &parsed["claudeAiOauth"];
        let expires = oauth["expiresAt"].as_i64().unwrap_or(0);
        assert!(
            expires > Utc::now().timestamp_millis() + 10 * 60 * 1000,
            "Claude Code token expired or expiring within 10 minutes"
        );
        Zeroizing::new(oauth["accessToken"].as_str().unwrap().to_string())
    }

    fn jwt_claims(jwt: &str) -> Value {
        let payload = jwt.split('.').nth(1).expect("not a JWT");
        serde_json::from_slice(
            &URL_SAFE_NO_PAD
                .decode(payload.trim_end_matches('='))
                .expect("decode jwt payload"),
        )
        .expect("parse jwt claims")
    }

    fn unsigned_jwt(claims: &Value, signature: &str) -> String {
        let part = |value: &Value| URL_SAFE_NO_PAD.encode(value.to_string());
        format!("{}.{}.{signature}", part(&json!({"alg": "none", "typ": "JWT"})), part(claims))
    }

    fn codex_chatgpt_secret_and_auth() -> (ScopedSecretGrant, String) {
        let home = std::env::var("HOME").unwrap();
        let raw = Zeroizing::new(
            std::fs::read_to_string(format!("{home}/.codex/auth.json"))
                .expect("missing ~/.codex/auth.json"),
        );
        let auth: Value = serde_json::from_str(&raw).unwrap();
        let tokens = &auth["tokens"];
        let access = Zeroizing::new(
            tokens["access_token"]
                .as_str()
                .expect("Codex missing ChatGPT access_token")
                .to_string(),
        );
        let access_claims = jwt_claims(&access);
        let exp = access_claims["exp"].as_i64().unwrap_or(0);
        assert!(
            exp > Utc::now().timestamp() + 10 * 60,
            "Codex ChatGPT login expired or expiring within 10 minutes"
        );
        let identity = |claims: &Value| {
            let auth = &claims["https://api.openai.com/auth"];
            json!({
                "chatgpt_account_id": auth["chatgpt_account_id"],
                "chatgpt_plan_type": auth["chatgpt_plan_type"],
                "chatgpt_user_id": auth["chatgpt_user_id"],
                "user_id": auth["user_id"],
            })
        };
        let id_token = unsigned_jwt(
            &json!({
                "email": "auto@bridge.invalid",
                "exp": 4_102_444_800_i64,
                "https://api.openai.com/auth": identity(&jwt_claims(tokens["id_token"].as_str().unwrap()))
            }),
            "eA",
        );
        let placeholder = unsigned_jwt(
            &json!({
                "exp": exp,
                "iat": access_claims["iat"],
                "https://api.openai.com/auth": identity(&access_claims)
            }),
            "cGxhY2Vob2xkZXI",
        );
        let vm_auth = json!({
            "auth_mode": "chatgpt",
            "OPENAI_API_KEY": null,
            "tokens": {
                "id_token": id_token,
                "access_token": placeholder,
                "refresh_token": "",
                "account_id": tokens["account_id"]
            },
            "last_refresh": Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true),
        });
        let grant = ScopedSecretGrant {
            git_token: None,
            injected: vec![InjectedSecret {
                env: "FACTORY_CHATGPT_TOKEN".into(),
                value: access,
                hosts: vec!["chatgpt.com".into()],
                placeholder: Some(placeholder),
            }],
        };
        (grant, vm_auth.to_string())
    }

    fn opencode_token() -> Zeroizing<String> {
        if let Ok(token) = std::env::var("OPENCODE_API_KEY") {
            return Zeroizing::new(token);
        }
        let home = std::env::var("HOME").unwrap();
        let db = rusqlite::Connection::open_with_flags(
            format!("{home}/.local/share/opencode/opencode.db"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .expect("missing ~/.local/share/opencode/opencode.db");
        let raw = Zeroizing::new(
            db.query_row(
                "SELECT value FROM credential WHERE integration_id = 'opencode'",
                [],
                |row| row.get::<_, String>(0),
            )
            .expect("no OpenCode OAuth login"),
        );
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        let access = Zeroizing::new(parsed["access"].as_str().expect("access token").to_string());
        let expires = parsed["expires"].as_i64().unwrap_or(i64::MAX);
        let expires_ms = if expires < 1_000_000_000_000 {
            expires.saturating_mul(1000)
        } else {
            expires
        };
        assert!(
            expires_ms > Utc::now().timestamp_millis() + 10 * 60 * 1000,
            "OpenCode login expired or expiring within 10 minutes"
        );
        access
    }

    fn tail(text: &str, max: usize) -> &str {
        let start = text.char_indices().rev().nth(max).map_or(0, |(idx, _)| idx);
        &text[start..]
    }

    fn assert_no_leaked_secrets(label: &str, text: &str, secrets: &[Zeroizing<String>]) {
        for (i, s) in secrets.iter().enumerate() {
            assert!(
                !s.is_empty() && !text.contains(s.as_str()),
                "secret #{i} leaked into {label}"
            );
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn verify_live_feature_outcome(
        harness_id: &str,
        expected_ledger_pkg: &str,
        base_ref: &str,
        slug: &RepoSlug,
        push_github: bool,
        dir: &Path,
        repo: &Path,
        bare: &Path,
        local_pulls: &LocalPulls,
        secret_values: &[Zeroizing<String>],
        outcome: &crate::auto::runner::AutoRunOutcome,
    ) {
        assert_no_leaked_secrets("stdout", &outcome.exec.stdout, secret_values);
        assert_no_leaked_secrets("stderr", &outcome.exec.stderr, secret_values);

        let ledger = outcome.ledger.as_ref().expect("toolchain ledger");
        println!(
            "ledger entries ({}): {:?}",
            ledger.entries.len(),
            ledger.entries.iter().map(|e| format!("{:?}:{}@{}", e.manager, e.name, e.version)).collect::<Vec<_>>()
        );
        assert!(
            ledger.entries.iter().any(|e| e.name.to_ascii_lowercase().contains(&expected_ledger_pkg.to_ascii_lowercase())),
            "[{harness_id}] expected `{expected_ledger_pkg}` in ledger"
        );
        assert_eq!(outcome.status, AutoRunStatus::Completed, "[{harness_id}] status");
        assert_eq!(outcome.exec.exit_code, Some(0), "[{harness_id}] agent exit code");

        let exported = outcome.exported.as_ref().expect("exported branch");
        println!("exported branch={} commits={} head={}", exported.branch, exported.commits, exported.head);
        assert!(exported.commits >= 1, "[{harness_id}] expected >= 1 commit");

        let diff_stat = run_git(repo, &["diff", "--stat", &format!("{base_ref}..{}", exported.head)]);
        let patch = run_git(repo, &["log", "-p", &format!("{base_ref}..{}", exported.head)]);
        println!("diff stat:\n{diff_stat}");
        assert_no_leaked_secrets("git patch", &patch, secret_values);

        let pr = outcome.delivered_pr.as_ref().expect("delivered PR");
        println!("delivered PR: #{} {} (created={} updated={} branch={})", pr.number, pr.url, pr.created, pr.updated, pr.branch);
        if push_github {
            assert!(pr.created || pr.updated, "[{harness_id}] expected created or updated PR");
            let expected_prefix = format!("https://github.com/{}/{}/pull/", slug.owner(), slug.name());
            assert!(pr.url.starts_with(&expected_prefix), "[{harness_id}] unexpected PR url: {}", pr.url);
        } else {
            let remote_ref = run_git(bare, &["show-ref", &format!("refs/heads/{}", outcome.branch)]);
            assert!(!remote_ref.is_empty(), "[{harness_id}] branch not pushed to bare remote");
            let created = local_pulls.created.lock().unwrap();
            assert_eq!(created.len(), 1);
            assert_no_leaked_secrets("PR body", &created[0].1, secret_values);
        }

        let evidence = outcome.evidence.as_ref().expect("evidence bundle");
        println!("evidence items: {}", evidence.manifest.items.len());
        for item in &evidence.manifest.items {
            println!("  item id={} kind={:?} status={:?} files={} summary={:?}", item.request_id, item.kind, item.status, item.files.len(), item.summary);
            for f in &item.files {
                assert_eq!(f.sha256.len(), 64);
                let host_path = dir.join("data").join("auto-artifacts").join(format!("avc-{harness_id}")).join(&f.stored_path);
                if let Ok(text) = std::fs::read_to_string(&host_path) {
                    assert_no_leaked_secrets(&f.path, &text, secret_values);
                }
            }
        }
        assert!(
            evidence.check_runs.iter().all(|c| !c.required && c.executor == format!("agent:{harness_id}")),
            "[{harness_id}] non-gating check_runs invariant failed"
        );
        let checks = evidence.manifest.items.iter().find(|i| i.request_id == "checks").expect("checks evidence item");
        assert_eq!(checks.status, HostEvidenceStatus::Passed, "[{harness_id}] checks status");
        assert!(!checks.files.is_empty(), "[{harness_id}] checks log missing");
        let report_deliv = evidence.manifest.deliverables.iter().find(|d| d.id == "report").expect("report deliverable");
        assert!(!report_deliv.in_git && report_deliv.sha256.is_some(), "[{harness_id}] report deliverable not exported");
    }

    fn run_live_feature(
        harness_id: &str,
        model: Option<&str>,
        secrets: ScopedSecretGrant,
        executor: &DirectExecutor,
        expected_ledger_pkg: &str,
    ) {
        let mut secret_values: Vec<Zeroizing<String>> =
            secrets.injected.iter().map(|s| s.value.clone()).collect();
        let base_ref = std::env::var(BASE_ENV).unwrap_or_else(|_| "master".into());
        let slug_str = std::env::var(SLUG_ENV)
            .unwrap_or_else(|_| "Atharva-Kanherkar/anime-vocab-coach".into());
        let slug = RepoSlug::parse(&slug_str).unwrap();
        let push_github = std::env::var(PUSH_GITHUB_ENV)
            .is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));

        let dir = tempfile::tempdir().unwrap();
        let (repo, bare) = clone_into_temp(dir.path(), &base_ref);
        let provider = Arc::new(MicrosandboxProvider::from_env(read_env, "autolive"));
        let local_pulls = LocalPulls::default();
        let github_pulls = push_github.then(|| GithubRest::new().expect("github rest client"));
        let delivery_token = if push_github {
            let tok = std::env::var(GITHUB_TOKEN_ENV)
                .or_else(|_| std::env::var("GITHUB_TOKEN"))
                .unwrap_or_else(|_| panic!("{PUSH_GITHUB_ENV}=1 requires {GITHUB_TOKEN_ENV} or GITHUB_TOKEN"));
            assert!(!tok.trim().is_empty(), "GitHub token must not be empty");
            let z = Zeroizing::new(tok.trim().to_string());
            secret_values.push(z.clone());
            z
        } else {
            Zeroizing::new("ghp_localbaretesttoken123456".to_string())
        };
        let push_target = if push_github { PushTarget::github(&slug) } else { PushTarget::local(&bare) };
        let pulls_ref: &dyn GithubPulls = github_pulls.as_ref().map_or(&local_pulls, |gh| gh);
        let (title, steps, spec) = timer_feature_spec();

        let started = std::time::Instant::now();
        let outcome = execute_auto_run(ExecuteAutoRunParams {
            closed: None,
            on_stage: None,
            registry: Arc::new(AutoRunRegistry::new()),
            provider: provider.clone(),
            executor,
            session_id: &format!("live-{harness_id}"),
            run_id: &format!("avc-{harness_id}"),
            owner_id: "local",
            harness_id,
            model,
            goal_title: &title,
            steps: &steps,
            goal_spec: &spec,
            follow_up_instruction: None,
            local_repo: Some(repo.clone()),
            workspace_root: &dir.path().join("ws"),
            data_dir: &dir.path().join("data"),
            base_ref: &base_ref,
            repo_slug: slug.clone(),
            secrets,
            extra_redaction_values: vec![],
            export_max_bytes: 0,
            pinned_base_image: None,
            registry_lookup: None,
            resume_from: None,
            db: None,
            delivery: Some(RemoteDeliveryConfig {
                slug: slug.clone(),
                base_branch: base_ref.clone(),
                token: delivery_token.as_str(),
                target: push_target,
                pulls: pulls_ref,
                allow_workflow_changes: false,
                bridge_core: None,
                workspace_id: None,
            }),
        })
        .unwrap_or_else(|err| panic!("[{harness_id}] execute_auto_run error: {err}"));

        println!(
            "=== [{harness_id}] elapsed={}s status={:?} exit={:?} redactions={} ===",
            started.elapsed().as_secs(), outcome.status, outcome.exec.exit_code, outcome.exec.redactions
        );
        println!("--- stdout tail ---\n{}", tail(&outcome.exec.stdout, 1200));
        if !outcome.exec.stderr.trim().is_empty() {
            println!("--- stderr tail ---\n{}", tail(&outcome.exec.stderr, 800));
        }
        assert!(provider.live_ids().is_empty(), "[{harness_id}] leaked live VM");
        verify_live_feature_outcome(
            harness_id, expected_ledger_pkg, &base_ref, &slug, push_github,
            dir.path(), &repo, &bare, &local_pulls, &secret_values, &outcome,
        );
    }

    #[test]
    #[ignore = "live msb E2E: Claude Code implements a feature on BRIDGE_AUTO_LIVE_REPO"]
    fn live_msb_repo_feature_claude() {
        if !enabled() {
            return;
        }
        let secrets = claude_recipe(None, None).secret_grant(claude_token());
        let executor = DirectExecutor::new();
        run_live_feature("claude", Some("sonnet"), secrets, &executor, "claude-code");
    }

    #[test]
    #[ignore = "live msb E2E: Codex implements a feature on BRIDGE_AUTO_LIVE_REPO"]
    fn live_msb_repo_feature_codex() {
        if !enabled() {
            return;
        }
        if let Ok(api_key) = std::env::var("OPENAI_API_KEY") {
            let secrets = codex_recipe(None).secret_grant(Zeroizing::new(api_key));
            let executor = DirectExecutor::new();
            run_live_feature("codex", None, secrets, &executor, "codex");
            return;
        }
        let (secrets, vm_auth_json) = codex_chatgpt_secret_and_auth();
        let executor = DirectExecutor::with_hook(move |ctx| {
            let recipe = codex_recipe(ctx.model);
            let install = ctx.run_command(ExecSpec {
                argv: vec!["sh".into(), "-lc".into(), recipe.install_cmd],
                env: BTreeMap::new(),
                workdir: None,
                timeout: ctx.remaining(),
            })?;
            if install.exit_code != Some(0) {
                return Ok(AutoExecOutcome {
                    exit_code: install.exit_code,
                    stdout: install.stdout,
                    stderr: install.stderr,
                    redactions: install.redactions,
                    delegated_steps: 0,
                });
            }
            let auth_setup = ctx.run_command(ExecSpec {
                argv: vec![
                    "sh".into(),
                    "-lc".into(),
                    r#"d="${HOME:-/root}/.codex"; mkdir -p "$d" && printf '%s' "$FACTORY_CODEX_AUTH" > "$d/auth.json" && chmod 600 "$d/auth.json""#.into(),
                ],
                env: [("FACTORY_CODEX_AUTH".to_string(), vm_auth_json.clone())].into(),
                workdir: None,
                timeout: ctx.remaining(),
            })?;
            assert_eq!(auth_setup.exit_code, Some(0), "write placeholder auth.json");
            let mut env = recipe.env;
            env.insert("FACTORY_PROMPT".into(), ctx.prompt.clone());
            let launch = ctx.run_command(ExecSpec {
                argv: vec!["sh".into(), "-lc".into(), recipe.launch_cmd],
                env,
                workdir: None,
                timeout: ctx.remaining(),
            })?;
            Ok(AutoExecOutcome {
                exit_code: launch.exit_code,
                stdout: launch.stdout,
                stderr: launch.stderr,
                redactions: install.redactions + auth_setup.redactions + launch.redactions,
                delegated_steps: 0,
            })
        });
        run_live_feature("codex", None, secrets, &executor, "codex");
    }

    #[test]
    #[ignore = "live msb E2E: OpenCode implements a feature on BRIDGE_AUTO_LIVE_REPO"]
    fn live_msb_repo_feature_opencode() {
        if !enabled() {
            return;
        }
        let secrets = opencode_recipe(None).secret_grant(opencode_token());
        let executor = DirectExecutor::new();
        run_live_feature("opencode", Some("opencode/big-pickle"), secrets, &executor, "opencode");
    }

    #[test]
    #[ignore = "live msb E2E: Antigravity (agy) install + headless run on BRIDGE_AUTO_LIVE_REPO"]
    fn live_msb_repo_feature_antigravity() {
        if !enabled() {
            return;
        }
        if let Some(api_key) = std::env::var("GEMINI_API_KEY").ok().filter(|v| !v.trim().is_empty()) {
            let secrets = antigravity_recipe(None).secret_grant(Zeroizing::new(api_key));
            let executor = DirectExecutor::new();
            run_live_feature("antigravity", None, secrets, &executor, "agy");
            return;
        }
        // Without GEMINI_API_KEY, still verify real agy install + version + ledger capture
        // + PipedShellInstall flag + clean non-hanging headless auth failure inside msb.
        let base_ref = std::env::var(BASE_ENV).unwrap_or_else(|_| "master".into());
        let slug_str = std::env::var(SLUG_ENV)
            .unwrap_or_else(|_| "Atharva-Kanherkar/anime-vocab-coach".into());
        let slug = RepoSlug::parse(&slug_str).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let (repo, _bare) = clone_into_temp(dir.path(), &base_ref);
        let provider = Arc::new(MicrosandboxProvider::from_env(read_env, "autolive"));
        let registry = Arc::new(AutoRunRegistry::new());
        let (title, steps, spec) = timer_feature_spec();
        let executor = DirectExecutor::new();

        let outcome = execute_auto_run(ExecuteAutoRunParams {
            closed: None,
            on_stage: None,
            registry,
            provider: provider.clone(),
            executor: &executor,
            session_id: "live-antigravity",
            run_id: "avc-antigravity",
            owner_id: "local",
            harness_id: "antigravity",
            model: None,
            goal_title: &title,
            steps: &steps,
            goal_spec: &spec,
            follow_up_instruction: None,
            local_repo: Some(repo),
            workspace_root: &dir.path().join("ws"),
            data_dir: &dir.path().join("data"),
            base_ref: &base_ref,
            repo_slug: slug,
            secrets: ScopedSecretGrant::default(),
            extra_redaction_values: vec![],
            export_max_bytes: 0,
            pinned_base_image: None,
            registry_lookup: None,
            resume_from: None,
            db: None,
            delivery: None,
        })
        .expect("execute_auto_run for antigravity install probe");

        println!(
            "=== [antigravity install probe (no GEMINI_API_KEY)] status={:?} exit={:?} ===",
            outcome.status, outcome.exec.exit_code
        );
        println!("stdout: {}", tail(&outcome.exec.stdout, 800));
        println!("stderr: {}", tail(&outcome.exec.stderr, 800));
        assert!(provider.live_ids().is_empty(), "leaked live VM");

        let ledger = outcome.ledger.as_ref().expect("toolchain ledger");
        let agy = ledger
            .entries
            .iter()
            .find(|e| e.name == "agy")
            .unwrap_or_else(|| panic!("expected `agy` in toolchain ledger: {:?}", ledger.entries));
        println!("agy ledger entry: {agy:?}");
        assert!(agy.sha256.as_ref().is_some_and(|s| s.len() == 64));
        assert!(
            agy.flags
                .iter()
                .any(|f| matches!(f, ToolchainFlag::PipedShellInstall { .. })),
            "expected informational PipedShellInstall flag for curl | bash: {:?}",
            agy.flags
        );
        assert_ne!(
            outcome.exec.exit_code,
            Some(0),
            "unauthenticated agy -p must exit non-zero cleanly"
        );
        assert_eq!(
            outcome.status,
            AutoRunStatus::Failed,
            "non-zero exit with zero deliverables must record Failed"
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn run_probe_step(
        provider: Arc<MicrosandboxProvider>,
        ws_root: &Path,
        data_dir: &Path,
        spec: &AutoGoalSpec,
        session_id: &str,
        run_id: &str,
        follow_up: Option<&str>,
        resume_from: Option<&crate::auto_run::AutoRunRecord>,
        cmd: &'static str,
        timeout_secs: u64,
        expect_zero: bool,
    ) -> crate::auto::runner::AutoRunOutcome {
        let exec = DirectExecutor::with_hook(move |ctx| {
            let out = ctx.run_command(ExecSpec {
                argv: vec!["sh".into(), "-lc".into(), cmd.into()],
                env: BTreeMap::new(),
                workdir: None,
                timeout: Duration::from_secs(timeout_secs),
            })?;
            if expect_zero {
                assert_eq!(out.exit_code, Some(0), "stderr: {}", out.stderr);
            }
            Ok(AutoExecOutcome {
                exit_code: out.exit_code,
                stdout: out.stdout,
                stderr: out.stderr,
                redactions: 0,
                delegated_steps: 0,
            })
        });
        execute_auto_run(ExecuteAutoRunParams {
            closed: None,
            on_stage: None,
            registry: Arc::new(AutoRunRegistry::new()),
            provider,
            executor: &exec,
            session_id,
            run_id,
            owner_id: "local",
            harness_id: "claude",
            model: None,
            goal_title: "Probe auto run",
            steps: &[],
            goal_spec: spec,
            follow_up_instruction: follow_up,
            local_repo: None,
            workspace_root: ws_root,
            data_dir,
            base_ref: "main",
            repo_slug: RepoSlug::parse("local/probe").unwrap(),
            secrets: ScopedSecretGrant::default(),
            extra_redaction_values: vec![],
            export_max_bytes: 0,
            pinned_base_image: None,
            registry_lookup: None,
            resume_from,
            db: None,
            delivery: None,
        })
        .expect(run_id)
    }

    #[test]
    #[ignore = "boots live msb VMs to verify follow-up resume preserves commits, .bridge/ is excluded, and wall-clock overrun reports TimedOut (set BRIDGE_FACTORY_LIVE_MSB=1)"]
    fn live_msb_resume_preserves_commits_and_timeout_reports_timed_out() {
        if !enabled() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let provider = Arc::new(MicrosandboxProvider::from_env(read_env, "auto-live-probes"));
        let ws_root = dir.path().join("ws");
        let data_dir = dir.path().join("data");
        let spec = AutoGoalSpec {
            goal_kind: AutoGoalKind::CodeChange,
            deliverables: vec![AutoDeliverable {
                id: "code".into(),
                kind: DeliverableKind::Branch,
                path: None,
                in_git: true,
            }],
            evidence: vec![],
            resources: AutoResourceRequest {
                cpus: 2,
                memory_mib: 2048,
                disk_gib: 10,
                gpu: None,
                max_wall_clock_secs: 120,
            },
        };

        let run1 = run_probe_step(
            provider.clone(), &ws_root, &data_dir, &spec, "live-resume", "live-resume-1", None, None,
            "set -eu; mkdir -p .bridge/evidence; echo '{\"items\":[]}' > .bridge/evidence/manifest.json; echo v1 > one.txt; git add -A && git commit -m 'feat: one'",
            60, true,
        );
        assert_eq!(run1.status, AutoRunStatus::Completed);
        assert!(run1.record.snapshot_digest.is_none(), "msb must not store fake snapshot_digest");
        let files_run1 = run_git(&run1.repo_path, &["show", "--stat", "--name-only", run1.record.head_sha.as_deref().unwrap()]);
        assert!(files_run1.contains("one.txt") && !files_run1.contains(".bridge/"), "unexpected run1 files: {files_run1}");

        let on_this_mac = run_git(&run1.repo_path, &["var", "GIT_AUTHOR_IDENT"]);
        let author = run_git(&run1.repo_path, &["log", "-1", "--format=%an <%ae>", run1.record.head_sha.as_deref().unwrap()]);
        assert!(on_this_mac.starts_with(author.trim()), "the commit is by {author}");

        let run2 = run_probe_step(
            provider.clone(), &ws_root, &data_dir, &spec, "live-resume", "live-resume-2", Some("Add two.txt"), Some(&run1.record),
            "set -eu; test -f one.txt; echo v2 > two.txt; git add two.txt && git commit -m 'feat: two'",
            60, true,
        );
        assert_eq!(run2.status, AutoRunStatus::Completed);
        let log = run_git(&run2.repo_path, &["log", "--oneline", &format!("main..{}", run2.record.head_sha.as_deref().unwrap())]);
        assert!(log.contains("feat: one") && log.contains("feat: two"), "expected both commits: {log}");

        let mut short_spec = spec;
        short_spec.resources.max_wall_clock_secs = 15;
        let run_to = run_probe_step(
            provider.clone(), &ws_root, &data_dir, &short_spec, "live-timeout", "live-timeout-1", None, None,
            "sleep 120", 120, false,
        );
        assert_eq!(run_to.status, AutoRunStatus::TimedOut, "host wall clock must fire TimedOut before VM hard-stop");
        assert!(provider.live_ids().is_empty(), "leaked live VM");
    }
}
