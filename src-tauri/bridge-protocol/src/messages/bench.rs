use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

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
    BenchTier {
        Checks => "checks",
        HiddenTests => "hidden_tests",
        ReferenceReview => "reference_review",
    }
);

wire_enum!(
    BenchVerdict {
        Resolved => "resolved",
        Unresolved => "unresolved",
        InfraError => "infra_error",
    }
);

wire_enum!(
    BenchTierStatus {
        Passed => "passed",
        Failed => "failed",
        Unavailable => "unavailable",
    }
);

wire_enum!(
    BenchExclusion {
        NoStartState => "no_start_state",
        NoOutcome => "no_outcome",
        Reverted => "reverted",
        Abandoned => "abandoned",
        NonGit => "non_git",
        NeedsOutsideContext => "needs_outside_context",
        SeveralChanges => "several_changes",
    }
);

wire_enum!(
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
        BudgetReached => "budget_reached",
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
        Preparing => "preparing",
        Replaying => "replaying",
        Grading => "grading",
        Done => "done",
        Failed => "failed",
    }
);

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BenchModel {
    pub harness: String,
    pub model: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchTask {
    pub task_id: String,
    pub session_id: String,
    pub workspace_id: String,
    pub title: String,
    pub family: BenchFamily,
    pub source: BenchOutcomeSource,
    pub pull_request: Option<u64>,
    pub start_commit: String,
    pub original: Option<BenchModel>,
    pub original_turns: u32,
    pub original_tokens: Option<u64>,
    pub changed_files: u32,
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
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub session_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchCandidates {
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchEstimate {
    pub tokens: u64,
    pub cost_microusd: Option<u64>,
    pub wall_ms: u64,
    pub guessed_tasks: u32,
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
    pub budget_cents: u32,
    #[serde(default)]
    pub tiers: Option<Vec<BenchTier>>,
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
    pub task_set_key: String,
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
    pub runs: Vec<BenchRun>,
}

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
    pub verdict: Option<BenchVerdict>,
    pub tier: Option<BenchTier>,
    pub tiers: Vec<BenchTierResult>,
    pub corrective_turns: u32,
    pub outside_lookups: u32,
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub cost_microusd: u64,
    pub wall_ms: u64,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchEvidence {
    pub tier: BenchTier,
    pub label: String,
    pub passed: Option<bool>,
    pub output: String,
}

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

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchReport {
    pub tasks: u32,
    pub resolved: u32,
    pub unresolved: u32,
    pub infra_errors: u32,
    pub pending: u32,
    pub success_bps: Option<u32>,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenchProgress {
    pub run_id: String,
    pub task_id: Option<String>,
    pub phase: BenchPhase,
    pub verdict: Option<BenchVerdict>,
    pub tier: Option<BenchTier>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
        assert!(BenchTier::Checks < BenchTier::HiddenTests && BenchTier::HiddenTests < BenchTier::ReferenceReview);
    }

    #[test]
    fn proof_is_not_a_word_this_version_accepts() {
        assert!(serde_json::from_value::<BenchTier>(json!("proof")).is_err());
        assert!(serde_json::from_value::<BenchVerdict>(json!("counterexample")).is_err());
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
