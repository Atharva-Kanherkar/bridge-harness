//! A run in numbers, and when two runs may be compared.

use bridge_protocol::messages::{BenchModel, BenchReport, BenchResult, BenchTier, BenchTierCount, BenchVerdict};
use sha2::{Digest, Sha256};

/// Infra errors are counted and left out of the success rate: they say
/// nothing about the model.
pub fn summarize(results: &[BenchResult]) -> BenchReport {
    let count = |verdict: Option<BenchVerdict>| results.iter().filter(|result| result.verdict == verdict).count() as u32;
    let resolved = count(Some(BenchVerdict::Resolved));
    let unresolved = count(Some(BenchVerdict::Unresolved));
    let counterexamples = count(Some(BenchVerdict::Counterexample));
    let graded = resolved + unresolved + counterexamples;
    let cost: u64 = results.iter().map(|result| result.cost_microusd).sum();
    let wall: u64 = results.iter().filter(|result| result.verdict.is_some()).map(|result| result.wall_ms).sum();
    let finished = results.iter().filter(|result| result.verdict.is_some()).count() as u64;
    BenchReport {
        tasks: results.len() as u32,
        resolved,
        unresolved,
        counterexamples,
        infra_errors: count(Some(BenchVerdict::InfraError)),
        pending: count(None),
        success_bps: (graded > 0).then(|| (u64::from(resolved) * 10_000 / u64::from(graded)) as u32),
        resolved_by_tier: BenchTier::ALL
            .iter()
            .filter_map(|tier| {
                let results = results
                    .iter()
                    .filter(|result| result.verdict == Some(BenchVerdict::Resolved) && result.tier == Some(*tier))
                    .count() as u32;
                (results > 0).then_some(BenchTierCount { tier: *tier, results })
            })
            .collect(),
        corrective_turns: results.iter().map(|result| result.corrective_turns).sum(),
        tokens_in: results.iter().map(|result| result.tokens_in).sum(),
        tokens_out: results.iter().map(|result| result.tokens_out).sum(),
        cost_microusd: cost,
        cost_per_resolved_microusd: (resolved > 0).then(|| cost / u64::from(resolved)),
        average_wall_ms: wall.checked_div(finished),
    }
}

fn digest(parts: impl IntoIterator<Item = String>) -> String {
    let mut hasher = Sha256::new();
    for part in parts {
        // Length first, so no two lists of parts spell the same bytes.
        hasher.update((part.len() as u64).to_le_bytes());
        hasher.update(part.as_bytes());
    }
    format!("{:x}", hasher.finalize())[..32].to_owned()
}

/// Names the tasks, the commits they start from and the grader. The order the
/// tasks were asked in does not matter.
pub fn task_set_key(tasks: &[(String, String)], grader_version: u32) -> String {
    let mut tasks: Vec<String> = tasks.iter().map(|(id, start)| format!("{id}@{start}")).collect();
    tasks.sort_unstable();
    tasks.dedup();
    digest(std::iter::once(format!("grader {grader_version}")).chain(tasks))
}

/// Adds who judged and which tiers ran.
pub fn comparison_key(task_set_key: &str, judge: Option<&BenchModel>, tiers: &[BenchTier]) -> String {
    let mut tiers: Vec<String> = tiers.iter().map(|tier| tier.as_str().to_owned()).collect();
    tiers.sort_unstable();
    tiers.dedup();
    let judge = judge.map_or_else(|| "no judge".into(), |judge| format!("{}/{}", judge.harness, judge.model));
    digest([task_set_key.to_owned(), judge].into_iter().chain(tiers))
}

#[cfg(test)]
#[path = "report_tests.rs"]
mod tests;
