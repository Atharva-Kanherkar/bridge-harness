//! What the Factory spent and how its work fared, for one owner: cost per
//! pull request, first-pass verification rate, holdout catch rate, attempts,
//! time to an attested pull request, failures by dimension, and spend by
//! stage and model.
//!
//! Definitions follow common delivery metrics: "time to attested PR" is a
//! lead time (DORA) from Blueprint approval, and "first-pass rate" is
//! first-pass yield over verified tasks. Every query is filtered on the
//! owner, so another owner's rows never count.

use std::collections::BTreeMap;

use bridge_protocol::messages::{AnalyticsGetParams, AnalyticsGetResult, FactoryDimensionFailures, FactorySpendBucket};
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection};

use super::budget::cents_shown;
use super::proof::DIMENSIONS;
use super::store::{FactoryError, OwnerScope};

/// The rows in view: the owner's runs created in the window, and their
/// tasks in the repository when one is named. Bound as ?1 owner, ?2 since,
/// ?3 until, ?4 repo.
const SCOPE: &str = "WITH scoped_runs AS (
        SELECT id, blueprint_revision_id FROM factory_runs
         WHERE owner_id = ?1 AND (?2 IS NULL OR created_at >= ?2) AND (?3 IS NULL OR created_at < ?3)
    ),
    scoped_tasks AS (
        SELECT t.id, t.run_id, t.attempt, t.pr_number FROM factory_tasks t JOIN scoped_runs r ON r.id = t.run_id
         WHERE t.owner_id = ?1 AND (?4 IS NULL OR t.repo_id = ?4)
    ),
    scoped_spend AS (
        SELECT s.* FROM factory_spend s JOIN scoped_runs r ON r.id = s.run_id
         WHERE s.owner_id = ?1 AND (?4 IS NULL OR s.task_id IN (SELECT id FROM scoped_tasks))
    )";

fn ratio(part: i64, whole: i64) -> Option<f64> {
    #[allow(clippy::cast_precision_loss)] // counts far below 2^52
    (whole > 0).then(|| part as f64 / whole as f64)
}

fn parse(at: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(at).ok().map(|at| at.with_timezone(&Utc))
}

pub(super) fn bound(value: Option<&str>, what: &str) -> Result<Option<String>, FactoryError> {
    match value.map(str::trim).filter(|value| !value.is_empty()) {
        None => Ok(None),
        Some(value) => parse(value)
            .map(|at| Some(super::store::stamp(at)))
            .ok_or_else(|| FactoryError::Invalid(format!("{what} is not an RFC 3339 time."))),
    }
}

fn spend_buckets(db: &Connection, key: &str, args: &[&dyn rusqlite::ToSql]) -> Result<Vec<FactorySpendBucket>, FactoryError> {
    let mut statement = db.prepare(&format!(
        "{SCOPE} SELECT {key}, COALESCE(SUM(cost_microusd), 0), COALESCE(SUM(input_tokens + output_tokens), 0), COUNT(*)
           FROM scoped_spend GROUP BY 1"
    ))?;
    let mut buckets = statement
        .query_map(args, |row| {
            let micro: i64 = row.get(1)?;
            Ok(FactorySpendBucket { key: row.get(0)?, cost_cents: cents_shown(micro), tokens: row.get(2)?, turns: row.get(3)? })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    buckets.sort_by(|a, b| b.cost_cents.cmp(&a.cost_cents).then_with(|| b.tokens.cmp(&a.tokens)).then_with(|| a.key.cmp(&b.key)));
    Ok(buckets)
}

pub fn analytics(db: &Connection, scope: &OwnerScope, params: &AnalyticsGetParams) -> Result<AnalyticsGetResult, FactoryError> {
    let since = bound(params.since.as_deref(), "since")?;
    let until = bound(params.until.as_deref(), "until")?;
    let repo = params.repo_id.as_deref().map(str::trim).filter(|repo| !repo.is_empty());
    let args: [&dyn rusqlite::ToSql; 4] = [&scope.owner_id, &since, &until, &repo];
    let one = |sql: &str| -> Result<i64, FactoryError> { Ok(db.query_row(&format!("{SCOPE} {sql}"), args.as_slice(), |row| row.get(0))?) };

    let runs = if repo.is_some() { one("SELECT COUNT(DISTINCT run_id) FROM scoped_tasks")? } else { one("SELECT COUNT(*) FROM scoped_runs")? };
    let tasks = one("SELECT COUNT(*) FROM scoped_tasks")?;
    let pull_requests = one("SELECT COUNT(*) FROM scoped_tasks WHERE pr_number IS NOT NULL")?;
    let cost_micro = one("SELECT COALESCE(SUM(cost_microusd), 0) FROM scoped_spend")?;
    let tokens = one("SELECT COALESCE(SUM(input_tokens + output_tokens), 0) FROM scoped_spend")?;

    // The first commit each task had verified, and whether it was attested.
    let verified = one("SELECT COUNT(DISTINCT v.task_id) FROM factory_verifications v JOIN scoped_tasks t ON t.id = v.task_id")?;
    let first_pass = one(
        "SELECT COUNT(*) FROM (
             SELECT v.task_id, v.commit_sha FROM factory_verifications v JOIN scoped_tasks t ON t.id = v.task_id
              WHERE v.created_at = (SELECT MIN(created_at) FROM factory_verifications WHERE task_id = v.task_id)
              GROUP BY v.task_id
         ) first JOIN factory_attestations a ON a.task_id = first.task_id AND a.commit_sha = first.commit_sha",
    )?;

    // Commits where holdouts ran, and those a holdout caught with every gate green.
    let holdout_commits = "SELECT v.task_id, v.commit_sha FROM factory_verifications v JOIN scoped_tasks t ON t.id = v.task_id
                            WHERE v.kind = 'holdout' AND v.status IN ('passed', 'failed') GROUP BY v.task_id, v.commit_sha";
    let with_holdouts = one(&format!("SELECT COUNT(*) FROM ({holdout_commits})"))?;
    let caught = one(&format!(
        "SELECT COUNT(*) FROM ({holdout_commits}) c
          WHERE EXISTS (SELECT 1 FROM factory_verifications h WHERE h.task_id = c.task_id AND h.commit_sha = c.commit_sha AND h.kind = 'holdout' AND h.status = 'failed')
            AND NOT EXISTS (SELECT 1 FROM factory_verifications g WHERE g.task_id = c.task_id AND g.commit_sha = c.commit_sha AND g.kind = 'deterministic' AND g.status != 'passed')"
    ))?;

    let started = one("SELECT COUNT(*) FROM scoped_tasks WHERE attempt > 0")?;
    let attempts = one("SELECT COALESCE(SUM(attempt), 0) FROM scoped_tasks WHERE attempt > 0")?;

    // Blueprint approval to the first attestation, per task.
    let mut statement = db.prepare(&format!(
        "{SCOPE} SELECT rev.approved_at, MIN(a.created_at) FROM scoped_tasks t
           JOIN scoped_runs r ON r.id = t.run_id
           JOIN factory_revisions rev ON rev.id = r.blueprint_revision_id
           JOIN factory_attestations a ON a.task_id = t.id
          WHERE rev.approved_at IS NOT NULL
          GROUP BY t.id"
    ))?;
    let spans: Vec<i64> = statement
        .query_map(args.as_slice(), |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .filter_map(|(approved, attested)| Some((parse(&attested)? - parse(&approved)?).num_seconds()))
        .filter(|seconds| *seconds >= 0)
        .collect();
    let span_count = i64::try_from(spans.len()).unwrap_or(i64::MAX);
    let mean_seconds_to_attested = (span_count > 0).then(|| spans.iter().sum::<i64>() / span_count);

    let mut statement = db.prepare(&format!(
        "{SCOPE} SELECT v.dimension, COUNT(*) FROM factory_verifications v JOIN scoped_tasks t ON t.id = v.task_id
          WHERE v.status IN ('failed', 'error') GROUP BY v.dimension"
    ))?;
    let counted: BTreeMap<String, i64> =
        statement.query_map(args.as_slice(), |row| Ok((row.get(0)?, row.get(1)?)))?.collect::<Result<_, _>>()?;
    let failures_by_dimension = DIMENSIONS
        .iter()
        .map(|(dimension, _)| FactoryDimensionFailures { dimension: *dimension, failures: counted.get(dimension.as_str()).copied().unwrap_or(0) })
        .collect();

    let mut statement = db.prepare("SELECT DISTINCT repo_id FROM factory_tasks WHERE owner_id = ?1 AND repo_id IS NOT NULL ORDER BY repo_id")?;
    let repos = statement.query_map(params![scope.owner_id], |row| row.get(0))?.collect::<Result<Vec<String>, _>>()?;

    Ok(AnalyticsGetResult {
        runs,
        tasks,
        pull_requests,
        cost_cents: cents_shown(cost_micro),
        tokens,
        cost_per_pr_cents: (pull_requests > 0).then(|| cents_shown(cost_micro / pull_requests)),
        first_pass_rate: ratio(first_pass, verified),
        holdout_catch_rate: ratio(caught, with_holdouts),
        average_attempts: ratio(attempts, started),
        mean_seconds_to_attested,
        failures_by_dimension,
        spend_by_stage: spend_buckets(db, "stage", &args)?,
        spend_by_model: spend_buckets(db, "provider || '/' || model", &args)?,
        repos,
    })
}

#[cfg(test)]
#[path = "analytics_tests.rs"]
mod tests;
