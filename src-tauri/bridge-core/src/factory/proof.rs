//! The proof section of a Factory pull request's body: a reading guide, the
//! nine-dimension risk matrix, the attestation badge and a link to the Proof
//! page. It names artifacts but never carries their bytes or a link into the
//! repository for them: evidence lives in the vault, not in git.
//!
//! Holdout scenarios are counted, never named, because a builder can read
//! the pull request.

use bridge_protocol::messages::{FactoryCheck, FactoryCheckKind, FactoryCheckStatus, FactoryVerificationDimension as Dimension, ProofGetResult};

/// Row labels, in matrix order. Kept in step with the Run Cockpit's
/// `VERIFICATION_DIMENSIONS` (src/factoryCockpit.ts).
pub const DIMENSIONS: [(Dimension, &str); 9] = [
    (Dimension::DeterministicGates, "Gates and CI"),
    (Dimension::SecurityAndSecrets, "Security and secrets"),
    (Dimension::AccessControlAndTenancy, "Access control"),
    (Dimension::ArchitectureAndTaste, "Architecture"),
    (Dimension::CorrectnessAndEdgeCases, "Correctness"),
    (Dimension::PerformanceAndRegression, "Performance"),
    (Dimension::DesignAndLiveAppQa, "Design and live QA"),
    (Dimension::ReleaseAndRollback, "Release and rollback"),
    (Dimension::HoldoutScenarios, "Holdout scenarios"),
];

/// A check as a row shows it; a failed signal is one a person must answer.
fn tone(check: &FactoryCheck) -> &'static str {
    if check.kind == FactoryCheckKind::Signal && check.status == FactoryCheckStatus::Failed {
        return "Needs you";
    }
    match check.status {
        FactoryCheckStatus::Passed => "Passed",
        FactoryCheckStatus::Failed => "Failed",
        FactoryCheckStatus::Error => "Error",
        FactoryCheckStatus::Pending => "Running",
        FactoryCheckStatus::Skipped => "Skipped",
    }
}

/// Worst first: what a row shows when its checks disagree.
const TONE_RANK: [&str; 6] = ["Failed", "Error", "Needs you", "Running", "Passed", "Skipped"];

fn short(sha: &str) -> &str {
    &sha[..12.min(sha.len())]
}

/// Text safe inside a Markdown table cell and inline code.
fn cell(text: &str) -> String {
    text.chars()
        .filter(|c| !c.is_control())
        .map(|c| match c {
            '|' => '/',
            '`' => '\'',
            other => other,
        })
        .collect()
}

/// The proof section. `proof_url` is the Proof page, when it has one.
pub fn pr_body(proof: &ProofGetResult, proof_url: Option<&str>) -> String {
    let mut out = String::from("## Bridge Factory proof\n\n");
    out.push_str("**Reading guide.** Each row of the risk matrix is one dimension the verifier checked on this commit, from a fresh read-only sandbox. ");
    out.push_str("Look first at any row that is not `Passed`. `Needs you` marks a signal, such as changed tests, that a person accepted or must accept. ");
    out.push_str("The attestation signs exactly the commit below; a later push makes it stale. ");
    out.push_str("Logs, reports and screenshots are kept in Bridge's evidence vault, never in this repository.\n\n");

    out.push_str("| Dimension | Result | Checks |\n| --- | --- | --- |\n");
    for (dimension, label) in DIMENSIONS {
        let mine: Vec<&FactoryCheck> = proof.checks.iter().filter(|check| check.dimension == dimension).collect();
        let tones: Vec<&str> = mine.iter().map(|check| tone(check)).collect();
        let result = TONE_RANK.iter().find(|rank| tones.contains(rank)).copied().unwrap_or("Not run");
        let checks = if mine.is_empty() {
            "none".to_owned()
        } else if dimension == Dimension::HoldoutScenarios {
            format!("{} scenario(s)", mine.len())
        } else {
            mine.iter().map(|check| format!("`{}`", cell(&check.name))).collect::<Vec<_>>().join(", ")
        };
        out.push_str(&format!("| {label} | {result} | {checks} |\n"));
    }
    out.push('\n');

    match (&proof.attestation, &proof.commit_sha) {
        (Some(attestation), _) if proof.stale => {
            let head = proof.pr_head_sha.as_deref().or(proof.task.head_sha.as_deref()).map_or_else(|| "a newer commit".to_owned(), |sha| format!("`{}`", short(sha)));
            out.push_str(&format!(
                "**Attestation stale.** It signs `{}`, but the pull request is on {head}. Do not merge until Bridge verifies the new head.\n",
                short(&attestation.commit_sha)
            ));
        }
        (Some(attestation), _) => {
            let checked = match proof.attestation_valid {
                Some(true) => "signature checked",
                Some(false) => "signature does not check out",
                None => "signature not checked",
            };
            out.push_str(&format!(
                "**Attested.** in-toto statement for `{}`, signed with key `{}` ({checked}).\n",
                short(&attestation.commit_sha),
                short(&attestation.key_id)
            ));
        }
        (None, Some(commit)) => out.push_str(&format!("**Not attested.** `{}` has not passed verification.\n", short(commit))),
        (None, None) => out.push_str("**Not attested.** The task has no commit yet.\n"),
    }

    if !proof.signals.is_empty() {
        let names: Vec<String> = proof.signals.iter().map(|signal| format!("`{}`", cell(signal))).collect();
        out.push_str(&format!("\nSignals raised: {}.\n", names.join(", ")));
    }

    if !proof.artifacts.is_empty() || proof_url.is_some() {
        out.push('\n');
        let count = proof.artifacts.len();
        let evidence = if count == 1 { "1 artifact".to_owned() } else { format!("{count} artifacts") };
        match proof_url {
            Some(url) => out.push_str(&format!("[Open the Proof page]({}) for the evidence ({evidence}).\n", cell(url))),
            None => out.push_str(&format!("Evidence: {evidence}, on the Proof page in Bridge.\n")),
        }
    }
    out
}

#[cfg(test)]
#[path = "proof_tests.rs"]
mod tests;
