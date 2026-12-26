use super::*;
use crate::bench::fixtures::result;
use bridge_protocol::messages::BenchVerdict::{Counterexample, InfraError, Resolved, Unresolved};
use proptest::prelude::*;

#[test]
fn an_empty_run_has_no_rates() {
    let report = summarize(&[]);
    assert_eq!(report, BenchReport::default());
    assert_eq!((report.success_bps, report.cost_per_resolved_microusd, report.average_wall_ms), (None, None, None));
}

#[test]
fn infra_errors_and_pending_tasks_stay_out_of_the_success_rate() {
    let report = summarize(&[
        result("a", Some(Resolved), Some(BenchTier::HiddenTests), 100),
        result("b", Some(Resolved), Some(BenchTier::ReferenceReview), 100),
        result("c", Some(Unresolved), Some(BenchTier::Checks), 100),
        result("d", Some(InfraError), None, 60),
        result("e", None, None, 0),
    ]);
    assert_eq!((report.tasks, report.resolved, report.unresolved, report.infra_errors, report.pending), (5, 2, 1, 1, 1));
    assert_eq!(report.success_bps, Some(6_666));
    assert_eq!(report.cost_microusd, 360, "what an infra error spent was still spent");
    assert_eq!(report.cost_per_resolved_microusd, Some(180));
    assert_eq!(report.average_wall_ms, Some(1_000), "a pending task has no time to average");
    assert_eq!(
        report.resolved_by_tier.iter().map(|count| (count.tier, count.results)).collect::<Vec<_>>(),
        vec![(BenchTier::HiddenTests, 1), (BenchTier::ReferenceReview, 1)],
        "an unresolved result is not evidence of anything resolved"
    );
}

#[test]
fn a_counterexample_counts_against_the_model() {
    let report = summarize(&[
        result("a", Some(Resolved), Some(BenchTier::Proof), 1),
        result("b", Some(Counterexample), Some(BenchTier::Proof), 1),
        result("c", Some(Unresolved), Some(BenchTier::Checks), 1),
        result("d", Some(Counterexample), Some(BenchTier::Proof), 1),
    ]);
    assert_eq!((report.resolved, report.unresolved, report.counterexamples, report.success_bps), (1, 1, 2, Some(2_500)));
    assert_eq!(report.resolved_by_tier.iter().map(|count| (count.tier, count.results)).collect::<Vec<_>>(), [(BenchTier::Proof, 1)]);
}

#[test]
fn a_run_with_only_infra_errors_reports_no_rate() {
    assert_eq!(summarize(&[result("a", Some(InfraError), None, 5)]).success_bps, None);
}

fn tasks(ids: &[&str]) -> Vec<(String, String)> {
    ids.iter().map(|id| ((*id).to_owned(), "start".to_owned())).collect()
}

#[test]
fn runs_over_the_same_tasks_share_a_key_whatever_the_order() {
    let key = task_set_key(&tasks(&["a", "b"]), 1);
    assert_eq!(key, task_set_key(&tasks(&["b", "a"]), 1));
    assert_ne!(key, task_set_key(&tasks(&["a"]), 1), "another task");
    assert_ne!(key, task_set_key(&tasks(&["a", "b"]), 2), "another grader");
    let moved = vec![("a".to_owned(), "start".to_owned()), ("b".to_owned(), "other".to_owned())];
    assert_ne!(key, task_set_key(&moved, 1), "another start commit");
}

#[test]
fn a_different_judge_or_tier_set_breaks_the_comparison() {
    let judge = |model: &str| BenchModel { harness: "codex".into(), model: model.into() };
    let key = comparison_key("k", Some(&judge("a")), &[BenchTier::Checks, BenchTier::HiddenTests]);
    assert_eq!(key, comparison_key("k", Some(&judge("a")), &[BenchTier::HiddenTests, BenchTier::Checks]));
    assert_ne!(key, comparison_key("k", Some(&judge("b")), &[BenchTier::Checks, BenchTier::HiddenTests]));
    assert_ne!(key, comparison_key("k", None, &[BenchTier::Checks, BenchTier::HiddenTests]));
    assert_ne!(key, comparison_key("k", Some(&judge("a")), &[BenchTier::Checks]));
}

proptest! {
    #[test]
    fn the_report_is_the_sum_of_its_results(rows in proptest::collection::vec((0u8..5, 0u8..4, 0u64..5_000_000), 0..60)) {
        let results: Vec<_> = rows
            .iter()
            .enumerate()
            .map(|(index, (verdict, tier, cost))| {
                let verdict = [Some(Resolved), Some(Unresolved), Some(InfraError), None, Some(Counterexample)][*verdict as usize];
                result(&index.to_string(), verdict, Some(BenchTier::ALL[*tier as usize]), *cost)
            })
            .collect();
        let report = summarize(&results);
        prop_assert_eq!(report.tasks, report.resolved + report.unresolved + report.counterexamples + report.infra_errors + report.pending);
        prop_assert_eq!(report.tasks as usize, results.len());
        prop_assert_eq!(report.cost_microusd, results.iter().map(|result| result.cost_microusd).sum::<u64>());
        prop_assert_eq!(report.tokens_in, 100 * results.len() as u64);
        prop_assert_eq!(report.resolved, report.resolved_by_tier.iter().map(|count| count.results).sum::<u32>());
        prop_assert_eq!(report.success_bps.is_none(), report.resolved + report.unresolved + report.counterexamples == 0);
        prop_assert!(report.success_bps.unwrap_or(0) <= 10_000);
    }
}
