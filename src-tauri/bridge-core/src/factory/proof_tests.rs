use bridge_protocol::messages::{FactoryAttestationSummary, FactoryEvidence, FactoryEvidenceKind, FactoryEvidenceRemote};

use super::*;
use crate::factory::dag::tests::task;
use crate::factory::machine::TaskState;

const HEAD: &str = "1111111111112222222222223333333333334444";
const OLD: &str = "aaaaaaaaaaaabbbbbbbbbbbbccccccccccccdddd";
const LOG: &str = "SECRET-LOG-LINE ok 1 sums";

fn check(dimension: Dimension, name: &str, kind: FactoryCheckKind, status: FactoryCheckStatus) -> FactoryCheck {
    FactoryCheck {
        id: format!("check-{name}"),
        run_id: "run-1".into(),
        task_id: "id-a".into(),
        commit_sha: HEAD.into(),
        dimension,
        name: name.into(),
        kind,
        status,
        model_family: None,
        summary: LOG.into(),
        findings: Vec::new(),
        artifact_refs: vec!["ev-1".into()],
        created_at: "2026-12-06T00:00:00.000Z".into(),
    }
}

fn proof(attested: Option<&str>, stale: bool) -> ProofGetResult {
    let mut task = task("a", TaskState::PrOpen, &[]);
    task.head_sha = Some(HEAD.into());
    task.pr_number = Some(7);
    ProofGetResult {
        task,
        commit_sha: Some(attested.unwrap_or(HEAD).to_owned()),
        checks: vec![
            check(Dimension::DeterministicGates, "unit", FactoryCheckKind::Deterministic, FactoryCheckStatus::Passed),
            check(Dimension::DeterministicGates, "ci", FactoryCheckKind::Deterministic, FactoryCheckStatus::Pending),
            check(Dimension::CorrectnessAndEdgeCases, "test_mutation", FactoryCheckKind::Signal, FactoryCheckStatus::Failed),
            check(Dimension::HoldoutScenarios, "big-number-sums", FactoryCheckKind::Holdout, FactoryCheckStatus::Passed),
            check(Dimension::SecurityAndSecrets, "a|b`c", FactoryCheckKind::Deterministic, FactoryCheckStatus::Failed),
        ],
        signals: vec!["test_mutation".into()],
        attestation: attested.map(|commit| FactoryAttestationSummary {
            id: "att-1".into(),
            task_id: "id-a".into(),
            commit_sha: commit.into(),
            payload_sha256: "p".repeat(64),
            key_id: "k".repeat(64),
            stale,
            created_at: "2026-12-06T00:00:00.000Z".into(),
        }),
        attestation_valid: attested.map(|_| true),
        stale,
        pr_head_sha: Some(HEAD.into()),
        artifacts: vec![FactoryEvidence {
            id: "ev-1".into(),
            run_id: "run-1".into(),
            task_id: "id-a".into(),
            commit_sha: HEAD.into(),
            kind: FactoryEvidenceKind::Log,
            name: "gate-unit.log".into(),
            content_type: "text/plain".into(),
            sha256: "e".repeat(64),
            size: 25,
            redactions: Default::default(),
            remote: FactoryEvidenceRemote::Uploaded,
            expires_at: "2027-01-05T00:00:00.000Z".into(),
            created_at: "2026-12-06T00:00:00.000Z".into(),
        }],
    }
}

#[test]
fn the_body_has_a_guide_a_nine_row_matrix_the_badge_and_the_proof_link() {
    let body = pr_body(&proof(Some(HEAD), false), Some("https://bridge.example/proof/id-a"));
    assert!(body.starts_with("## Bridge Factory proof\n\n**Reading guide.**"));
    let rows: Vec<&str> = body.lines().filter(|line| line.starts_with("| ") && !line.starts_with("| Dimension") && !line.starts_with("| ---")).collect();
    assert_eq!(rows.len(), 9, "{body}");
    assert!(body.contains("| Gates and CI | Running | `unit`, `ci` |"), "the worst tone wins:\n{body}");
    assert!(body.contains("| Correctness | Needs you | `test_mutation` |"));
    assert!(body.contains("| Performance | Not run | none |"));
    assert!(body.contains("| Security and secrets | Failed | `a/b'c` |"), "names cannot break the table");
    assert!(body.contains("**Attested.** in-toto statement for `111111111111`, signed with key `kkkkkkkkkkkk` (signature checked)."));
    assert!(body.contains("Signals raised: `test_mutation`."));
    assert!(body.contains("[Open the Proof page](https://bridge.example/proof/id-a) for the evidence (1 artifact)."));
}

#[test]
fn holdouts_are_counted_and_artifacts_are_never_embedded() {
    let body = pr_body(&proof(Some(HEAD), false), None);
    assert!(body.contains("| Holdout scenarios | Passed | 1 scenario(s) |"));
    assert!(!body.contains("big-number-sums"), "a builder can read the pull request");
    assert!(!body.contains(LOG), "no check output or artifact bytes");
    assert!(!body.contains(&"e".repeat(64)) && !body.contains("blob/") && !body.contains("raw.githubusercontent"));
    assert!(body.contains("Evidence: 1 artifact, on the Proof page in Bridge."));
}

#[test]
fn a_stale_attestation_says_not_to_merge() {
    let body = pr_body(&proof(Some(OLD), true), None);
    assert!(body.contains("**Attestation stale.** It signs `aaaaaaaaaaaa`, but the pull request is on `111111111111`. Do not merge"), "{body}");
    assert!(!body.contains("**Attested.**"));
    let unsigned = pr_body(&proof(None, false), None);
    assert!(unsigned.contains("**Not attested.** `111111111111` has not passed verification."));
}
