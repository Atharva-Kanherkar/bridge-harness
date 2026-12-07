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

#[test]
#[ignore = "boots a live microsandbox VM and installs scikit-learn (set BRIDGE_FACTORY_LIVE_MSB=1)"]
fn live_msb_trains_sklearn_model_and_writes_metrics_evidence() {
    if !enabled() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let provider = Arc::new(MicrosandboxProvider::from_env(read_env, "auto-live-ml"));
    let registry = Arc::new(AutoRunRegistry::new());

    let spec = AutoGoalSpec {
        goal_kind: AutoGoalKind::MlModel,
        deliverables: vec![
            AutoDeliverable {
                id: "model".into(),
                kind: DeliverableKind::ModelWeights,
                path: Some("results/model.pkl".into()),
                in_git: false,
            },
            AutoDeliverable {
                id: "code".into(),
                kind: DeliverableKind::Branch,
                path: None,
                in_git: true,
            },
        ],
        evidence: vec![AutoEvidenceRequest {
            id: "metrics".into(),
            criterion: "Report held-out accuracy on Iris dataset".into(),
            kinds: vec![EvidenceKind::Metrics],
            hint: Some("results/metrics.json".into()),
        }],
        resources: AutoResourceRequest {
            cpus: 2,
            memory_mib: 2048,
            disk_gib: 10,
            gpu: None,
            max_wall_clock_secs: 600,
        },
    };

    let script = r#"set -eu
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

    let outcome = execute_auto_run(ExecuteAutoRunParams {
        registry,
        provider: provider.clone(),
        executor: &executor,
        session_id: "live-ml",
        run_id: "live-ml-1",
        owner_id: "local",
        harness_id: "claude",
        model: None,
        goal_title: "Train tiny scikit-learn model",
        steps: &["Install scikit-learn and train Iris classifier".into()],
        goal_spec: &spec,
        follow_up_instruction: None,
        local_repo: None,
        workspace_root: &dir.path().join("ws"),
        data_dir: &dir.path().join("data"),
        base_ref: "main",
        repo_slug: RepoSlug::parse("local/live-ml").unwrap(),
        secrets: ScopedSecretGrant::default(),
        extra_redaction_values: vec![],
        export_max_bytes: 0,
        pinned_base_image: None,
        registry_lookup: None,
        resume_from: None,
        db: None,
        delivery: None,
    })
    .unwrap();

    assert_eq!(outcome.status, AutoRunStatus::Completed);
    let ledger = outcome.ledger.expect("toolchain ledger");
    assert!(
        ledger.entries.iter().any(|e| e.name.eq_ignore_ascii_case("scikit-learn")),
        "expected scikit-learn in ledger: {:?}",
        ledger.entries
    );
    let evidence = outcome.evidence.expect("evidence bundle");
    let metrics = evidence
        .manifest
        .items
        .iter()
        .find(|i| i.request_id == "metrics")
        .expect("metrics item");
    assert_eq!(metrics.status, HostEvidenceStatus::Passed);
    assert_eq!(metrics.files.len(), 1);
    assert_eq!(metrics.files[0].sha256.len(), 64);
    assert!(evidence
        .manifest
        .deliverables
        .iter()
        .any(|d| d.id == "model" && !d.in_git && d.sha256.is_some()));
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
    let registry = Arc::new(AutoRunRegistry::new());

    let spec = AutoGoalSpec {
        goal_kind: AutoGoalKind::ResearchDocument,
        deliverables: vec![AutoDeliverable {
            id: "paper".into(),
            kind: DeliverableKind::Document,
            path: Some("paper/paper.pdf".into()),
            in_git: false,
        }],
        evidence: vec![
            AutoEvidenceRequest {
                id: "pdf".into(),
                criterion: "Compiled PDF document".into(),
                kinds: vec![EvidenceKind::Document],
                hint: Some("paper/paper.pdf".into()),
            },
            AutoEvidenceRequest {
                id: "citations".into(),
                criterion: "Verified bibliography / citation report".into(),
                kinds: vec![EvidenceKind::CitationReport],
                hint: Some("paper/citations.json".into()),
            },
        ],
        resources: AutoResourceRequest {
            cpus: 2,
            memory_mib: 2048,
            disk_gib: 10,
            gpu: None,
            max_wall_clock_secs: 600,
        },
    };

    let script = r#"set -eu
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

    let outcome = execute_auto_run(ExecuteAutoRunParams {
        registry,
        provider: provider.clone(),
        executor: &executor,
        session_id: "live-tex",
        run_id: "live-tex-1",
        owner_id: "local",
        harness_id: "claude",
        model: None,
        goal_title: "Compile LaTeX document and citation report",
        steps: &["Install TeX tooling, compile PDF, write citation report".into()],
        goal_spec: &spec,
        follow_up_instruction: None,
        local_repo: None,
        workspace_root: &dir.path().join("ws"),
        data_dir: &dir.path().join("data"),
        base_ref: "main",
        repo_slug: RepoSlug::parse("local/live-tex").unwrap(),
        secrets: ScopedSecretGrant::default(),
        extra_redaction_values: vec![],
        export_max_bytes: 0,
        pinned_base_image: None,
        registry_lookup: None,
        resume_from: None,
        db: None,
        delivery: None,
    })
    .unwrap();

    assert_eq!(outcome.status, AutoRunStatus::Completed);
    let evidence = outcome.evidence.expect("evidence bundle");
    for id in ["pdf", "citations"] {
        let item = evidence
            .manifest
            .items
            .iter()
            .find(|i| i.request_id == id)
            .expect(id);
        assert_eq!(item.status, HostEvidenceStatus::Passed);
        assert_eq!(item.files.len(), 1);
        assert_eq!(item.files[0].sha256.len(), 64);
    }
    assert!(provider.live_ids().is_empty());
}
