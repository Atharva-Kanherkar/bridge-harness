//! The bench domain: a personal benchmark built from the person's own chats.
//!
//! A task is a chat that already ended well: a start commit, the request, and
//! the change that was accepted. A run replays tasks against one model in
//! isolated copies of the repository and grades each result. Every verdict
//! names the evidence behind it ([`BenchTier`]). Passing tests are evidence,
//! not proof, and no field here claims more.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// The most tasks one run takes.
pub const MAX_BENCH_TASKS: usize = 50;

macro_rules! wire_enum {
    ($(#[$meta:meta])* $name:ident { $($(#[$variant_meta:meta])* $variant:ident => $text:literal),* $(,)? }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, JsonSchema)]
        #[serde(rename_all = "snake_case")]
        pub enum $name { $($(#[$variant_meta])* $variant),* }

        impl $name {
            pub const ALL: &'static [$name] = &[$($name::$variant),*];

            pub const fn as_str(self) -> &'static str {
                match self { $($name::$variant => $text),* }
            }

            pub fn parse(text: &str) -> Option<$name> {
                $name::ALL.iter().copied().find(|value| value.as_str() == text)
            }
        }
    };
}

wire_enum!(
    /// What the verdict rests on, weakest first.
    BenchTier {
        /// The repository's own checks for the changed files.
        Checks => "checks",
        /// Test files from the accepted change, run on the replay.
        HiddenTests => "hidden_tests",
        /// A model of another family compared the replay with the accepted
        /// change.
        ReferenceReview => "reference_review",
        /// A search for a counterexample: tests a model of another family
        /// wrote from the request, without seeing the accepted change. Passing
        /// means none was found, never that the replay is right.
        Proof => "proof",
    }
);

wire_enum!(
    BenchVerdict {
        Resolved => "resolved",
        Unresolved => "unresolved",
        /// A test written from the request passes on the accepted change and
        /// fails on the replay.
        Counterexample => "counterexample",
        /// The agent, the sandbox or the grader failed. Says nothing about the
        /// model, and is left out of the success rate.
        InfraError => "infra_error",
    }
);

wire_enum!(
    BenchTierStatus {
        Passed => "passed",
        Failed => "failed",
        /// The tier could not say anything; `summary` says why.
        Unavailable => "unavailable",
    }
);

wire_enum!(
    /// Why a chat is not a task.
    BenchExclusion {
        /// The commit the work started from is unknown or gone.
        NoStartState => "no_start_state",
        /// Nothing shows the change was accepted.
        NoOutcome => "no_outcome",
        /// The change was reverted within seven days.
        Reverted => "reverted",
        /// The pull request was closed without merging.
        Abandoned => "abandoned",
        NonGit => "non_git",
        /// The request points at an issue, a link or an attachment the replay
        /// would not have.
        NeedsOutsideContext => "needs_outside_context",
        /// The chat produced more than one merged change.
        SeveralChanges => "several_changes",
    }
);

wire_enum!(
    /// What shows the original change was accepted.
    BenchOutcomeSource {
        PullRequest => "pull_request",
        ChatSnapshots => "chat_snapshots",
    }
);

wire_enum!(
    BenchFamily {
        Feature => "feature",
        Fix => "fix",
        Refactor => "refactor",
        Docs => "docs",
        Tests => "tests",
        Performance => "performance",
        Chore => "chore",
        Other => "other",
    }
);

wire_enum!(
    BenchRunStatus {
        Running => "running",
        Completed => "completed",
        Cancelled => "cancelled",
        /// The budget ran out before every task was done.
        BudgetReached => "budget_reached",
        /// Bridge stopped while the run was in flight.
        Interrupted => "interrupted",
        Failed => "failed",
    }
);

impl BenchRunStatus {
    pub const fn is_terminal(self) -> bool {
        !matches!(self, BenchRunStatus::Running)
    }
}

wire_enum!(
    BenchPhase {
        Queued => "queued",
        /// The isolated copy of the repository is being made.
        Preparing => "preparing",
        Replaying => "replaying",
        Grading => "grading",
        Done => "done",
        Failed => "failed",
    }
);

/// A harness and the model it runs.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BenchModel {
    pub harness: String,
    pub model: String,
}

/// A chat that can be replayed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchTask {
    pub task_id: String,
    pub session_id: String,
    pub workspace_id: String,
    pub title: String,
    pub family: BenchFamily,
    pub source: BenchOutcomeSource,
    /// The merged pull request the reference change comes from.
    pub pull_request: Option<u64>,
    /// The commit the replay starts from.
    pub start_commit: String,
    /// The harness and model the chat ran on.
    pub original: Option<BenchModel>,
    /// Messages the person sent in the original chat.
    pub original_turns: u32,
    pub original_tokens: Option<u64>,
    pub changed_files: u32,
    /// When the accepted change landed (RFC 3339).
    pub accepted_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchExcludedChat {
    pub session_id: String,
    pub title: String,
    pub reason: BenchExclusion,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BenchCandidatesParams {
    /// Chats of this workspace's project. Every project when absent.
    #[serde(default)]
    pub workspace_id: Option<String>,
    /// Only these chats.
    #[serde(default)]
    pub session_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchCandidates {
    /// Newest first.
    pub tasks: Vec<BenchTask>,
    pub excluded: Vec<BenchExcludedChat>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BenchEstimateParams {
    pub task_ids: Vec<String>,
    pub harness: String,
    pub model: String,
}

/// What a run is likely to use, from what the original chats used.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchEstimate {
    pub tokens: u64,
    /// At the model's list price, without the simulated person and the judge.
    /// Absent when Bridge has no price and the harness reports its own cost
    /// while it runs.
    pub cost_microusd: Option<u64>,
    pub wall_ms: u64,
    /// Tasks whose chat recorded no usage, filled in with the median of the
    /// others.
    pub guessed_tasks: u32,
    /// Who reviews the results. Absent when no model of another family is
    /// signed in, so only tests can grade.
    pub judge: Option<BenchModel>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StartBenchParams {
    pub task_ids: Vec<String>,
    pub harness: String,
    pub model: String,
    #[serde(default)]
    pub effort: Option<String>,
    /// The run stops when its spend reaches this, in US cents.
    pub budget_cents: u32,
    /// When absent, every tier but `proof`, which is added only when the
    /// `benchProof` preference is on. Naming `proof` while it is off is refused.
    #[serde(default)]
    pub tiers: Option<Vec<BenchTier>>,
    /// Who reviews the results. Must be of another model family. Bridge picks
    /// one when absent.
    #[serde(default)]
    pub judge: Option<BenchModel>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CancelBenchParams {
    pub run_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BenchRunParams {
    pub run_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BenchResultParams {
    pub run_id: String,
    pub task_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListBenchRunsParams {
    /// Runs with a task from this workspace's project. Every run when absent.
    #[serde(default)]
    pub workspace_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchRun {
    pub run_id: String,
    pub harness: String,
    pub model: String,
    pub effort: Option<String>,
    pub judge: Option<BenchModel>,
    pub tiers: Vec<BenchTier>,
    pub grader_version: u32,
    pub budget_cents: u32,
    pub spent_microusd: u64,
    pub status: BenchRunStatus,
    pub error: Option<String>,
    pub started_at: String,
    pub completed_at: Option<String>,
    /// The same for two runs over the same tasks, start commits and grader.
    /// Their test results compare even when their judges differ.
    pub task_set_key: String,
    /// The same only when the judge and the tiers match too. Whole runs
    /// compare only when this is equal.
    pub comparison_key: String,
    pub report: BenchReport,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchRunResult {
    pub run: BenchRun,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchRunList {
    /// Newest first.
    pub runs: Vec<BenchRun>,
}

/// What one tier said about one replay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchTierResult {
    pub tier: BenchTier,
    pub status: BenchTierStatus,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchResult {
    pub task: BenchTask,
    pub phase: BenchPhase,
    /// Absent until the task is graded.
    pub verdict: Option<BenchVerdict>,
    /// The strongest tier that ran.
    pub tier: Option<BenchTier>,
    pub tiers: Vec<BenchTierResult>,
    /// Follow-ups the simulated person had to send.
    pub corrective_turns: u32,
    /// Web, GitHub and remote lookups the model made. The sandbox hides the
    /// answer on this machine; it cannot hide a public repository.
    pub outside_lookups: u32,
    /// What the model itself used, cached input included.
    pub tokens_in: u64,
    pub tokens_out: u64,
    /// The model, its simulated person and its judge.
    pub cost_microusd: u64,
    pub wall_ms: u64,
    /// Content stamp of the replay that was graded.
    pub repository_head: Option<String>,
    pub dirty_digest: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchRunDetail {
    pub run: BenchRun,
    pub results: Vec<BenchResult>,
}

wire_enum!(
    BenchSpeaker {
        /// The original request, or a simulated follow-up.
        Person => "person",
        Agent => "agent",
        Tool => "tool",
    }
);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchTranscriptEntry {
    pub speaker: BenchSpeaker,
    pub text: String,
}

/// One command a tier ran, or the judge's reply.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchEvidence {
    pub tier: BenchTier,
    pub label: String,
    pub passed: Option<bool>,
    pub output: String,
}

/// Everything behind one verdict.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchResultDetail {
    pub result: BenchResult,
    pub request: String,
    pub transcript: Vec<BenchTranscriptEntry>,
    pub replay_patch: String,
    pub reference_patch: String,
    pub evidence: Vec<BenchEvidence>,
}

/// A run in numbers. `success_bps` leaves infra errors out, and says so.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchReport {
    pub tasks: u32,
    pub resolved: u32,
    pub unresolved: u32,
    pub counterexamples: u32,
    pub infra_errors: u32,
    /// Tasks not graded yet, or never started.
    pub pending: u32,
    /// Resolved over resolved, unresolved and counterexamples, in hundredths
    /// of a percent.
    pub success_bps: Option<u32>,
    /// Resolved results by the strongest tier behind them.
    pub resolved_by_tier: Vec<BenchTierCount>,
    pub corrective_turns: u32,
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub cost_microusd: u64,
    pub cost_per_resolved_microusd: Option<u64>,
    pub average_wall_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchTierCount {
    pub tier: BenchTier,
    pub results: u32,
}

/// `bench/progress`'s payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchProgress {
    pub run_id: String,
    /// Absent when the run itself changed.
    pub task_id: Option<String>,
    pub phase: BenchPhase,
    pub verdict: Option<BenchVerdict>,
    pub tier: Option<BenchTier>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// `as_str` writes the database, serde writes the wire. One spelling.
    #[test]
    fn stored_and_wire_spellings_agree() {
        fn agree<T: Serialize + Copy + PartialEq + std::fmt::Debug>(all: &[T], spell: fn(T) -> &'static str, parse: fn(&str) -> Option<T>) {
            for value in all {
                assert_eq!(serde_json::to_value(value).unwrap(), json!(spell(*value)));
                assert_eq!(parse(spell(*value)), Some(*value));
            }
            assert_eq!(parse("nope"), None);
        }
        macro_rules! agree {
            ($($name:ident),*) => {$( agree($name::ALL, $name::as_str, $name::parse); )*};
        }
        agree!(BenchTier, BenchVerdict, BenchTierStatus, BenchExclusion, BenchOutcomeSource, BenchFamily, BenchRunStatus, BenchPhase, BenchSpeaker);
    }

    #[test]
    fn tiers_order_weakest_first() {
        assert!(BenchTier::Checks < BenchTier::HiddenTests && BenchTier::HiddenTests < BenchTier::ReferenceReview && BenchTier::ReferenceReview < BenchTier::Proof);
    }

    #[test]
    fn a_search_can_find_a_counterexample_but_nothing_is_proved() {
        assert_eq!(serde_json::from_value::<BenchTier>(json!("proof")).unwrap(), BenchTier::Proof);
        assert_eq!(serde_json::from_value::<BenchVerdict>(json!("counterexample")).unwrap(), BenchVerdict::Counterexample);
        assert!(serde_json::from_value::<BenchTier>(json!("proved")).is_err());
        assert!(serde_json::from_value::<BenchVerdict>(json!("proved")).is_err());
    }

    #[test]
    fn start_params_default_the_optional_parts_and_refuse_the_unknown() {
        let params: StartBenchParams =
            serde_json::from_value(json!({"taskIds": ["t"], "harness": "claude", "model": "m", "budgetCents": 200})).unwrap();
        assert_eq!((params.tiers, params.judge, params.effort), (None, None, None));
        assert!(serde_json::from_value::<StartBenchParams>(
            json!({"taskIds": [], "harness": "claude", "model": "m", "budgetCents": 1, "skipSandbox": true})
        )
        .is_err());
        assert!(
            serde_json::from_value::<StartBenchParams>(json!({"taskIds": [], "harness": "claude", "model": "m"})).is_err(),
            "a run without a budget is refused"
        );
    }

    #[test]
    fn only_a_running_run_is_not_over() {
        assert_eq!(BenchRunStatus::ALL.iter().filter(|status| !status.is_terminal()).count(), 1);
    }
}
