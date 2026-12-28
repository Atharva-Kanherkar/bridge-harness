//! Shared provider usage authority. The native menu and
//! desktop consume this contract; neither authenticates, scans, or prices.
use crate::{
    codex_adapter::account::AccountQuota,
    usage_pricing::CostSource,
    usage_summary::{self, UsageBucket, UsageResolution, UsageSummaryRequest},
    BridgeCore, BridgeError,
};
use bridge_protocol::messages::{
    UsageDailyOverview, UsageMetric, UsageMetricSource as Source, UsageMetricStatus as Status,
    UsageModelOverview, UsageOverviewSnapshot, UsagePeriodOverview, UsageQuotaWindow,
};
use chrono::{Duration, NaiveDate, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    time::Instant,
};

#[derive(Default)]
pub struct UsageOverviewService {
    refresh: Mutex<ProviderRefreshState>,
    redeem: Mutex<()>,
    providers: [Mutex<ProviderRefreshState>; 4],
    /// One gate per extra account, keyed by its cache id.
    pub(crate) accounts: Mutex<std::collections::HashMap<String, Arc<Mutex<ProviderRefreshState>>>>,
    history: Mutex<Option<CachedSummary>>,
    /// This service's own read-only connection. The 30-day aggregate used to
    /// run on the primary connection, holding the store mutex for seconds on
    /// every poll while any chat streamed.
    reader: Mutex<Option<Connection>>,
}

/// Run `read` on the service's read-only connection, or on the primary
/// connection when the store is in memory or a reader cannot be opened.
fn with_reader<T>(
    core: &BridgeCore,
    read: impl FnOnce(&Connection) -> Result<T, BridgeError>,
) -> Result<T, BridgeError> {
    if let Some(path) = core.reads.path() {
        let mut reader = core
            .usage_overview
            .reader
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if reader.is_none() {
            match crate::read_pool::open_reader(path) {
                Ok(connection) => *reader = Some(connection),
                Err(error) => crate::diagnostics::record(&format!(
                    "usage overview: reading on the primary connection: {error}"
                )),
            }
        }
        if let Some(connection) = reader.as_ref() {
            return read(connection);
        }
    }
    read(&core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner))
}

#[derive(Default)]
pub(crate) struct ProviderRefreshState {
    completed_at: Option<Instant>,
    manual_completed_at: Option<Instant>,
}

impl ProviderRefreshState {
    pub(crate) fn record(&mut self, interactive: bool) {
        let completed_at = Instant::now();
        self.completed_at = Some(completed_at);
        if interactive {
            self.manual_completed_at = Some(completed_at);
        }
    }

    pub(crate) fn should_skip(&self, interactive: bool, requested_at: Instant) -> bool {
        self.should_skip_within(interactive, requested_at, 15)
    }

    /// Like [`Self::should_skip`], but a background refresh waits at least
    /// `floor_seconds` after the last read of any kind.
    fn should_skip_within(&self, interactive: bool, requested_at: Instant, floor_seconds: u64) -> bool {
        if interactive {
            // Preserve a user click waiting on background work, but one manual
            // pass satisfies every other click that arrived while it ran.
            self.manual_completed_at.is_some_and(|at| at >= requested_at)
        } else {
            self.completed_at.is_some_and(|at| at.elapsed().as_secs() < floor_seconds)
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct SummaryKey {
    usage_version: i64,
    today: NaiveDate,
    time_zone: String,
}

struct CachedSummary {
    key: SummaryKey,
    summary: Arc<usage_summary::UsageSummary>,
}

#[derive(Default, Serialize, Deserialize)]
struct CachedQuota {
    quota: Option<AccountQuota>,
    error: Option<String>,
}

fn load_cache(db: &Connection) -> Result<CachedQuota, BridgeError> {
    let payload: Option<String> = db
        .query_row(
            "SELECT payload FROM configuration_entries WHERE kind='usage_overview' AND id='codex'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    payload
        .map(|p| {
            serde_json::from_str(&p)
                .map_err(|e| BridgeError::Invalid(format!("Invalid usage snapshot: {e}")))
        })
        .transpose()
        .map(|v| v.unwrap_or_default())
}

fn summary_key(
    db: &Connection,
    today: NaiveDate,
    time_zone: &str,
) -> Result<SummaryKey, BridgeError> {
    let usage_version: i64 = db
        .query_row(
            "SELECT version FROM usage_summary_version WHERE id = 1",
            [],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(0);
    Ok(SummaryKey {
        usage_version,
        today,
        time_zone: time_zone.to_owned(),
    })
}

fn menu_summary(
    service: &UsageOverviewService,
    db: &Connection,
    today: NaiveDate,
    time_zone: &str,
) -> Result<Arc<usage_summary::UsageSummary>, BridgeError> {
    let before = summary_key(db, today, time_zone)?;
    if let Some(cached) = service.history.lock().unwrap().as_ref() {
        if cached.key == before {
            return Ok(Arc::clone(&cached.summary));
        }
    }
    let summary = Arc::new(usage_summary::summarize(
        db,
        &UsageSummaryRequest {
            since_day: (today - Duration::days(29)).to_string(),
            until_day: today.to_string(),
            resolution: UsageResolution::Day,
            time_zone: Some(time_zone.to_owned()),
            workspace_id: None,
            include_imported: true,
            include_dashboard: false,
            since_time: None,
            until_time: None,
        },
    )?);
    // Another SQLite connection can commit while the read-only aggregation is
    // running. Return that valid result, but do not let it become a cache hit:
    // the next caller must observe the newer database version.
    let after = summary_key(db, today, time_zone)?;
    if before == after {
        *service.history.lock().unwrap() = Some(CachedSummary {
            key: after,
            summary: Arc::clone(&summary),
        });
    }
    Ok(summary)
}

fn codex_snapshot(
    cache: CachedQuota,
    summary: &usage_summary::UsageSummary,
    now: chrono::DateTime<Utc>,
    today: NaiveDate,
) -> UsageOverviewSnapshot {
    let today_string = today.to_string();
    let rows: Vec<_> = summary
        .buckets
        .iter()
        .filter(|b| b.harness == "codex")
        .collect();
    let today_rows: Vec<_> = rows
        .iter()
        .copied()
        .filter(|b| b.day == today_string)
        .collect();
    let partial = summary
        .sources
        .iter()
        .any(|s| s.agent == "codex" && s.coverage_state != "complete");
    UsageOverviewSnapshot {
        schema_version: 1,
        generated_at: now.timestamp(),
        provider: "codex".into(),
        account: cache.quota.as_ref().and_then(|q| q.account.clone()),
        plan: cache.quota.as_ref().and_then(|q| q.plan.clone()),
        quota_source: None,
        observed_at: cache.quota.as_ref().map(|q| q.observed_at),
        windows: windows(cache.quota.as_ref(), cache.error.is_some(), now.timestamp()),
        reset_credits: cache.quota.as_ref().and_then(|q| q.reset_credits.clone()),
        account_metrics: vec![],
        today: period(&today_rows),
        month: period(&rows),
        daily: daily(&rows),
        coverage: if partial {
            "Recorded on this Mac · history import is incomplete"
        } else {
            "Recorded on this Mac · may include multiple accounts"
        }
        .into(),
        error: cache.error,
        account_id: None,
        account_label: None,
    }
}

pub fn snapshot(core: &BridgeCore) -> Result<UsageOverviewSnapshot, BridgeError> {
    let now = Utc::now();
    let zone = iana_time_zone::get_timezone().unwrap_or_else(|_| "UTC".into());
    let tz: chrono_tz::Tz = zone.parse().unwrap_or(chrono_tz::UTC);
    let today = now.with_timezone(&tz).date_naive();
    with_reader(core, |db| {
        let cache = load_cache(db)?;
        let summary = menu_summary(&core.usage_overview, db, today, &tz.to_string())?;
        Ok(codex_snapshot(cache, &summary, now, today))
    })
}

pub fn refresh(core: &BridgeCore) -> Result<UsageOverviewSnapshot, BridgeError> {
    refresh_codex(core, true)?;
    snapshot(core)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingReset {
    account: String,
    credit_id: Option<String>,
    idempotency_key: String,
}

enum ResetTarget {
    Codex { account: String },
    Claude { account: String, org: String, credit: bridge_protocol::messages::UsageResetCredit },
}

impl ResetTarget {
    fn account(&self) -> &str {
        match self { Self::Codex { account } | Self::Claude { account, .. } => account }
    }
}

fn reuse_or_create_pending(
    prior: Option<PendingReset>, account: &str, credit_id: Option<&str>, key: &str,
) -> Result<PendingReset, BridgeError> {
    if let Some(prior) = prior {
        if prior.account != account || prior.credit_id.as_deref() != credit_id {
            return Err(BridgeError::Invalid("A previous reset claim is unsettled. Refresh usage before trying another credit.".into()));
        }
        return Ok(prior);
    }
    Ok(PendingReset { account: account.into(), credit_id: credit_id.map(str::to_owned), idempotency_key: key.into() })
}

/// The only account-affecting usage action. It is called by the explicit UI
/// confirmation, never from the collector or routing paths.
pub fn redeem_reset(
    core: &BridgeCore,
    params: &bridge_protocol::messages::RedeemProviderUsageResetParams,
) -> Result<bridge_protocol::messages::RedeemProviderUsageResetResult, BridgeError> {
    use bridge_protocol::messages::RedeemProviderUsageResetResult;
    if !matches!(params.provider.as_str(), "codex" | "claude") {
        return Err(BridgeError::Invalid("This provider cannot redeem resets in Bridge.".into()));
    }
    if uuid::Uuid::parse_str(&params.idempotency_key).is_err()
        || params.credit_id.as_ref().is_some_and(|id| id.is_empty() || id.len() > 128 || id.chars().any(char::is_control))
    {
        return Err(BridgeError::Invalid("Invalid reset request.".into()));
    }
    let _guard = core.usage_overview.redeem.lock()
        .map_err(|_| BridgeError::Invalid("Reset request unavailable".into()))?;
    let (target, pending) = {
        let db = core.db.lock().unwrap();
        let target = if params.provider == "codex" {
            let cache = load_cache(&db)?;
            let quota = cache.quota.ok_or_else(|| BridgeError::Invalid("Refresh Codex usage before using a reset.".into()))?;
            let bank = quota.reset_credits.as_ref().ok_or_else(|| BridgeError::Invalid("No Codex reset is available.".into()))?;
            if cache.error.is_some() || Utc::now().timestamp() - quota.observed_at >= 600
                || bank.available_count == Some(0)
                || params.credit_id.as_ref().is_some_and(|id| !bank.credits.iter().any(|credit| &credit.id == id))
            { return Err(BridgeError::Invalid("Refresh Codex usage before using a reset.".into())); }
            ResetTarget::Codex { account: quota.account.ok_or_else(|| BridgeError::Invalid("Codex account is unavailable.".into()))? }
        } else {
            let cache = load_provider(&db, "claude")?;
            let usage = cache.usage.ok_or_else(|| BridgeError::Invalid("Refresh Claude usage before using a reset.".into()))?;
            let credit_id = params.credit_id.as_deref().ok_or_else(|| BridgeError::Invalid("Select a Claude reset grant.".into()))?;
            let credit = usage.reset_credits.as_ref().and_then(|bank| bank.credits.iter()
                .find(|credit| credit.id == credit_id && credit.usable_now == Some(true)))
                .cloned().ok_or_else(|| BridgeError::Invalid("Claude reset grant is unavailable.".into()))?;
            if cache.error.is_some() || Utc::now().timestamp() - usage.observed_at >= 600 {
                return Err(BridgeError::Invalid("Refresh Claude usage before using a reset.".into()));
            }
            ResetTarget::Claude {
                account: usage.account.ok_or_else(|| BridgeError::Invalid("Claude account is unavailable.".into()))?,
                org: usage.account_scope.ok_or_else(|| BridgeError::Invalid("Claude organization is unavailable.".into()))?,
                credit,
            }
        };
        let account = target.account();
        let previous: Option<String> = db.query_row(
            "SELECT payload FROM configuration_entries WHERE kind='usage_reset_claim' AND id=?1",
            [&params.provider], |row| row.get(0),
        ).optional()?;
        let prior: Option<PendingReset> = previous.and_then(|value| serde_json::from_str(&value).ok());
        if prior.as_ref().is_some_and(|prior| prior.account != account) {
            db.execute("DELETE FROM configuration_entries WHERE kind='usage_reset_claim' AND id=?1", [&params.provider])?;
            return Err(BridgeError::Invalid("Provider account changed. Refresh usage before redeeming.".into()));
        }
        let pending = reuse_or_create_pending(prior, account, params.credit_id.as_deref(), &params.idempotency_key)?;
        db.execute("INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES('usage_reset_claim',?1,?2,?3,?3)
            ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",
            params![params.provider, serde_json::to_string(&pending).map_err(|error| BridgeError::Invalid(error.to_string()))?, Utc::now().to_rfc3339()])?;
        (target, pending)
    };
    let result = match &target {
        ResetTarget::Codex { account } => crate::codex_adapter::account::consume(
            account, pending.credit_id.as_deref(), &pending.idempotency_key,
        ),
        ResetTarget::Claude { account, org, credit } => crate::provider_usage::claim_claude_reset(
            account, org, credit, &pending.idempotency_key,
        ).map_err(BridgeError::Adapter),
    };
    let response = match result {
        Ok(response) => response,
        Err(error) => {
            if error.to_string().contains("changed") {
                core.db.lock().unwrap().execute("DELETE FROM configuration_entries WHERE kind='usage_reset_claim' AND id=?1", [&params.provider])?;
                return Err(error);
            }
            // A request may have reached the provider before a timeout. Keep
            // its key for any retry and re-read usage before offering one.
            if refresh_reset_provider(core, &params.provider).is_ok() {
                let db = core.db.lock().unwrap();
                let remaining = if params.provider == "codex" {
                    load_cache(&db).ok().and_then(|cache| cache.quota?.reset_credits?.available_count)
                } else {
                    load_provider(&db, "claude").ok().and_then(|cache| cache.usage?.reset_credits?.available_count)
                };
                if remaining == Some(0) {
                    let _ = db.execute("DELETE FROM configuration_entries WHERE kind='usage_reset_claim' AND id=?1", [&params.provider]);
                }
            }
            return Ok(RedeemProviderUsageResetResult {
                outcome: "unconfirmed".into(), resets_left: None, cleared: vec![],
                weekly_resets_at: None, cooldown_until: None,
            });
        }
    };
    {
        let db = core.db.lock().unwrap();
        db.execute("DELETE FROM configuration_entries WHERE kind='usage_reset_claim' AND id=?1", [&params.provider])?;
        if response.outcome == "reset" {
            clear_redeemed_cooldown(&db, &params.provider)?;
        }
        crate::store::event(&db, "provider", "provider.usage_reset_redeemed", &params.provider, &response.outcome)?;
    }
    if response.outcome == "reset" { let _ = refresh_reset_provider(core, &params.provider); }
    Ok(response)
}

fn clear_redeemed_cooldown(db: &Connection, provider: &str) -> Result<(), BridgeError> {
    db.execute("DELETE FROM harness_quota_cooldowns WHERE harness=?1", [provider])?;
    Ok(())
}

fn refresh_reset_provider(core: &BridgeCore, provider: &str) -> Result<(), BridgeError> {
    if provider == "codex" { return refresh_codex_force(core); }
    let mut state = core.usage_overview.providers[0].lock().unwrap();
    state.completed_at = None;
    state.manual_completed_at = None;
    drop(state);
    let settings = core.with_read(crate::menu_bar::load)?;
    refresh_provider(core, bridge_protocol::messages::MenuBarProvider::Claude, &settings, 0, true)
}

fn refresh_codex_force(core: &BridgeCore) -> Result<(), BridgeError> {
    {
        let mut state = core.usage_overview.refresh.lock().unwrap();
        state.completed_at = None;
        state.manual_completed_at = None;
    }
    refresh_codex(core, true)
}

fn refresh_codex(core: &BridgeCore, interactive: bool) -> Result<(), BridgeError> {
    // One central owner coalesces menu, settings and desktop requests. Never
    // hold the database while waiting for the provider process/network.
    // Concurrent callers join the active refresh instead of returning an old
    // snapshot and prematurely presenting that request as completed.
    let requested_at = Instant::now();
    let mut last = core
        .usage_overview
        .refresh
        .lock()
        .map_err(|_| BridgeError::Invalid("Usage refresh is unavailable".into()))?;
    if last.should_skip(interactive, requested_at) {
        return Ok(());
    }
    let prior = core.with_read(load_cache)?;
    let cache = match crate::codex_adapter::account::read(interactive) {
        Ok(quota) => CachedQuota {
            quota: Some(quota),
            error: None,
        },
        // A failed account read may mean credentials changed. Preserve the
        // values as historical, and clear identity so no old quota is labelled
        // as belonging to a new account.
        Err(error) => CachedQuota {
            quota: prior.quota.map(|mut q| {
                q.account = None;
                q.plan = None;
                q.reset_credits = None;
                q
            }),
            error: Some(error.to_string()),
        },
    };
    {
        let db = core.db.lock().unwrap();
        db.execute("INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES('usage_overview','codex',?1,?2,?2)
            ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",
            params![serde_json::to_string(&cache).map_err(|e| BridgeError::Invalid(e.to_string()))?, Utc::now().to_rfc3339()])?;
    }
    // Use the existing incremental importer and deduplicating ledger. Source
    // discovery selects Codex only; no second history store or price engine.
    let env = crate::usage_import::SourceEnv::from_process();
    let ids: Vec<_> = crate::usage_import::discover_sources(&env)
        .iter()
        .filter(|s| s.agent == "codex")
        .map(crate::usage_import::source_id_for)
        .collect();
    if !ids.is_empty() {
        let _ = crate::usage_history::scan_history(core, &env, Some(10_000), Some(&ids));
    }
    let completed_at = Instant::now();
    last.completed_at = Some(completed_at);
    if interactive { last.manual_completed_at = Some(completed_at); }
    Ok(())
}

fn number(value: &Value, camel: &str, snake: &str) -> Option<f64> {
    value
        .get(camel)
        .or_else(|| value.get(snake))
        .and_then(Value::as_f64)
}

fn valid_percent(value: &Value) -> Option<f64> {
    number(value, "usedPercent", "used_percent").filter(|value| value.is_finite() && *value >= 0.0)
}

pub(crate) fn windows(quota: Option<&AccountQuota>, failed: bool, now: i64) -> Vec<UsageQuotaWindow> {
    let primary = quota
        .and_then(|q| q.limits.get("primary"))
        .filter(|v| v.is_object());
    let secondary = quota
        .and_then(|q| q.limits.get("secondary"))
        .filter(|v| v.is_object());
    let minutes =
        |raw: Option<&Value>| raw.and_then(|r| number(r, "windowDurationMins", "window_minutes"));
    // Codex can put its only weekly limit in `primary`, or return the slots
    // reversed. Reported durations define the roles, not their wire positions.
    let (session, weekly) = if (minutes(primary) == Some(10080.0)
        && minutes(secondary) != Some(10080.0))
        || (minutes(secondary) == Some(300.0) && minutes(primary) != Some(300.0))
    {
        (secondary, primary)
    } else {
        (primary, secondary)
    };
    let mut result: Vec<_> = [(session, "session", "5-hour"), (weekly, "weekly", "Weekly")]
        .into_iter()
        .filter_map(|(raw, id, label)| {
            // Do not label a second known weekly window as a session (or vice
            // versa), even if a provider response contains duplicate durations.
            let raw = raw.filter(|r| match minutes(Some(r)) {
                Some(10080.0) => id == "weekly",
                Some(300.0) => id == "session",
                _ => true,
            })?;
            let reset = number(raw, "resetsAt", "resets_at").map(|v| v as i64);
            let duration = number(raw, "windowDurationMins", "window_minutes").map(|v| v as i64);
            let mut used = number(raw, "usedPercent", "used_percent")
                .map(|v| UsageMetric::known(v, Source::Reported))
                .unwrap_or_else(UsageMetric::unavailable);
            // Passing a reset proves the observation expired, not that usage is
            // now zero. A successful re-read is the only way to report fresh zero.
            if used.value.is_some()
                && (failed
                    || quota.is_some_and(|q| now - q.observed_at >= 600 || now < q.observed_at)
                    || reset.is_some_and(|r| r <= now))
            {
                used.status = Status::Stale;
            }
            Some(UsageQuotaWindow {
                id: id.into(),
                label: label.into(),
                used_percent: used,
                resets_at: reset,
                window_minutes: duration,
            })
        })
        .collect();
    if let Some(quota) = quota {
        for (pool_index, (pool_id, pool)) in quota.rate_limits_by_limit_id.iter().enumerate() {
            if pool_id.eq_ignore_ascii_case("codex") || pool == &quota.limits || !pool.is_object() {
                continue;
            }
            let title = pool
                .get("limitName")
                .or_else(|| pool.get("limit_name"))
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .unwrap_or(pool_id);
            for slot in ["primary", "secondary"] {
                let Some(raw) = pool.get(slot).filter(|value| value.is_object()) else {
                    continue;
                };
                if valid_percent(raw).is_none() {
                    continue;
                }
                let label = named_window_label(title, raw);
                result.push(quota_window(
                    raw,
                    format!("codex-{pool_index}-{}-{slot}", bounded_id(pool_id)),
                    label,
                    failed,
                    quota,
                    now,
                ));
            }
        }
    }
    result
}

fn bounded_id(value: &str) -> String {
    let mut result = String::new();
    let mut separator = false;
    for character in value.chars().take(128) {
        if character.is_ascii_alphanumeric() {
            result.push(character.to_ascii_lowercase());
            separator = false;
        } else if !separator && !result.is_empty() {
            result.push('-');
            separator = true;
        }
    }
    result.trim_end_matches('-').to_owned()
}

fn named_window_label(title: &str, raw: &Value) -> String {
    let normalized = title.to_ascii_lowercase();
    let duration = number(raw, "windowDurationMins", "window_minutes").map(|value| value as i64);
    let cadence = match duration {
        Some(300) if !normalized.contains("5-hour") && !normalized.contains("5 hour") => " 5-hour",
        Some(10080) if !normalized.contains("weekly") => " Weekly",
        Some(_) | None => "",
    };
    format!("{title}{cadence}")
}

fn quota_window(
    raw: &Value,
    id: String,
    label: String,
    failed: bool,
    quota: &AccountQuota,
    now: i64,
) -> UsageQuotaWindow {
    let reset = number(raw, "resetsAt", "resets_at").map(|value| value as i64);
    let duration = number(raw, "windowDurationMins", "window_minutes").map(|value| value as i64);
    let mut used = valid_percent(raw)
        .map(|value| UsageMetric::known(value, Source::Reported))
        .unwrap_or_else(UsageMetric::unavailable);
    if used.value.is_some()
        && (failed
            || now - quota.observed_at >= 600
            || now < quota.observed_at
            || reset.is_some_and(|value| value <= now))
    {
        used.status = Status::Stale;
    }
    UsageQuotaWindow {
        id,
        label,
        used_percent: used,
        resets_at: reset,
        window_minutes: duration,
    }
}

fn period(rows: &[&UsageBucket]) -> UsagePeriodOverview {
    if rows.is_empty() {
        return UsagePeriodOverview {
            tokens: UsageMetric::unavailable(),
            cost_microusd: UsageMetric::unavailable(),
            models: vec![],
        };
    }
    let mut by_model: BTreeMap<&str, Vec<&UsageBucket>> = BTreeMap::new();
    for row in rows {
        by_model.entry(&row.model).or_default().push(row);
    }
    let mut models: Vec<_> = by_model
        .into_iter()
        .map(|(model, rows)| {
            let input: i64 = rows.iter().map(|r| r.totals.uncached_input_tokens).sum();
            let output: i64 = rows.iter().map(|r| r.totals.output_tokens).sum();
            let cache: i64 = rows
                .iter()
                .map(|r| r.totals.cache_read_tokens + r.totals.cache_write_tokens)
                .sum();
            UsageModelOverview {
                model: model.into(),
                input_tokens: UsageMetric::known(input as f64, Source::Measured),
                output_tokens: UsageMetric::known(output as f64, Source::Measured),
                cache_tokens: UsageMetric::known(cache as f64, Source::Measured),
                total_tokens: UsageMetric::known((input + output + cache) as f64, Source::Measured),
                cost_microusd: cost(&rows),
            }
        })
        .collect();
    models.sort_by(|a, b| {
        b.total_tokens
            .value
            .partial_cmp(&a.total_tokens.value)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.model.cmp(&b.model))
    });
    UsagePeriodOverview {
        tokens: UsageMetric::known(
            models.iter().filter_map(|m| m.total_tokens.value).sum(),
            Source::Measured,
        ),
        cost_microusd: cost(rows),
        models,
    }
}

fn daily(rows: &[&UsageBucket]) -> Vec<UsageDailyOverview> {
    let mut by_day: BTreeMap<&str, Vec<&UsageBucket>> = BTreeMap::new();
    for row in rows {
        by_day.entry(&row.day).or_default().push(*row);
    }
    by_day
        .into_iter()
        .map(|(day, rows)| UsageDailyOverview {
            day: day.into(),
            usage: period(&rows),
        })
        .collect()
}

pub(crate) fn confirmed_empty_account_period() -> UsagePeriodOverview {
    UsagePeriodOverview {
        tokens: UsageMetric::known(0.0, Source::Reported),
        cost_microusd: UsageMetric::known(0.0, Source::Reported),
        models: vec![],
    }
}

pub(crate) fn unavailable_account_period() -> UsagePeriodOverview {
    UsagePeriodOverview {
        tokens: UsageMetric::unavailable(),
        cost_microusd: UsageMetric::unavailable(),
        models: vec![],
    }
}

fn stale_period(period: &mut UsagePeriodOverview) {
    for metric in [&mut period.tokens, &mut period.cost_microusd] {
        if metric.value.is_some() {
            metric.status = Status::Stale;
        }
    }
    for model in &mut period.models {
        for metric in [
            &mut model.input_tokens,
            &mut model.output_tokens,
            &mut model.cache_tokens,
            &mut model.total_tokens,
            &mut model.cost_microusd,
        ] {
            if metric.value.is_some() {
                metric.status = Status::Stale;
            }
        }
    }
}

fn project_account_history(
    mut history: crate::provider_usage::AccountHistory,
    today: chrono::NaiveDate,
    now: i64,
    refresh_error: Option<&str>,
) -> crate::provider_usage::AccountHistory {
    let crossed_day = history.through_day != today.to_string();
    history.today = if crossed_day {
        unavailable_account_period()
    } else {
        history
            .daily
            .iter()
            .find(|day| day.day == today.to_string())
            .map(|day| day.usage.clone())
            .unwrap_or_else(confirmed_empty_account_period)
    };
    if refresh_error.is_some() || crossed_day || now < history.observed_at || now - history.observed_at >= 600 {
        stale_period(&mut history.today);
        stale_period(&mut history.month);
        for day in &mut history.daily {
            stale_period(&mut day.usage);
        }
        history
            .coverage
            .push_str(" · stale; refresh for current account history");
    }
    if let Some(error) = refresh_error {
        history.coverage.push_str(&format!(" · {error}"));
    }
    history
}

fn cost(rows: &[&UsageBucket]) -> UsageMetric {
    if rows
        .iter()
        .any(|r| r.unpriced_records > 0 || r.cost_source == CostSource::Unpriced)
    {
        return UsageMetric::unavailable();
    }
    UsageMetric::known(
        rows.iter().map(|r| r.cost_microusd as f64).sum(),
        if rows
            .iter()
            .all(|r| r.cost_source == CostSource::ProviderReported)
        {
            Source::Reported
        } else {
            Source::Estimated
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn reported_durations_identify_weekly_only_and_reversed_windows() {
        let mut quota = AccountQuota {
            account: None,
            plan: None,
            observed_at: 100,
            limits: json!({"primary":{"usedPercent":58,"resetsAt":100000,"windowDurationMins":10080},"secondary":null}),
            rate_limits_by_limit_id: BTreeMap::new(),
            reset_credits: None,
        };
        let value = windows(Some(&quota), false, 101);
        assert_eq!(value.len(), 1);
        assert_eq!(value[0].label, "Weekly");
        assert_eq!(value[0].used_percent.value, Some(58.0));
        assert_eq!(value[0].window_minutes, Some(10080));
        quota.limits["secondary"] =
            json!({"usedPercent":0,"resetsAt":200,"windowDurationMins":300});
        let reversed = windows(Some(&quota), false, 101);
        assert_eq!(reversed[0].used_percent.value, Some(0.0));
        assert_eq!(reversed[1].used_percent.value, Some(58.0));
        quota.limits["primary"] = Value::Null;
        assert_eq!(
            windows(Some(&quota), false, 101)[0].used_percent.value,
            Some(0.0)
        );
        quota.limits["secondary"] = Value::Null;
        assert!(windows(Some(&quota), false, 101).is_empty());
    }
    #[test]
    fn named_codex_pools_keep_only_reported_windows_and_titles() {
        let quota = AccountQuota {
            account: None,
            plan: None,
            observed_at: 100,
            limits: json!({}),
            rate_limits_by_limit_id: BTreeMap::from([
                ("codex".into(), json!({"primary":{"usedPercent":99}})),
                (
                    "spark".into(),
                    json!({
                        "limitName":"Codex Spark",
                        "primary":{"usedPercent":4,"windowDurationMins":300},
                        "secondary":{"usedPercent":8,"windowDurationMins":10080}
                    }),
                ),
                ("metadata-only".into(), json!({"limitName":"Metadata only"})),
            ]),
            reset_credits: None,
        };
        let value = windows(Some(&quota), false, 101);
        assert_eq!(value.len(), 2);
        assert_eq!(value[0].label, "Codex Spark 5-hour");
        assert_eq!(value[1].label, "Codex Spark Weekly");
        assert_eq!(value[0].used_percent.value, Some(4.0));
        assert_eq!(value[1].used_percent.value, Some(8.0));
    }
    #[test]
    fn named_codex_pools_drop_duplicate_and_malformed_windows_without_cadence_fiction() {
        let selected = json!({"primary":{"usedPercent":2,"windowDurationMins":300}});
        let quota = AccountQuota {
            account: None,
            plan: None,
            observed_at: 100,
            limits: selected.clone(),
            rate_limits_by_limit_id: BTreeMap::from([
                ("CODEX".into(), json!({"primary":{"usedPercent":99}})),
                ("duplicate".into(), selected),
                (
                    "malformed".into(),
                    json!({"primary":{},"secondary":{"usedPercent":-1}}),
                ),
                (
                    "unknown".into(),
                    json!({"limitName":"Model quota","secondary":{"usedPercent":4}}),
                ),
            ]),
            reset_credits: None,
        };
        let value = windows(Some(&quota), false, 101);
        assert_eq!(value.len(), 2);
        assert_eq!(value[0].label, "5-hour");
        assert_eq!(value[1].label, "Model quota");
        assert!(value[1].id.len() < 180);
    }
    #[test]
    fn expired_and_failed_reads_keep_stale_values_without_inventing_zero() {
        let q = AccountQuota {
            account: None,
            plan: None,
            observed_at: 100,
            limits: json!({"primary":{"usedPercent":42,"resetsAt":101}, "secondary":{"usedPercent":0,"resetsAt":200}}),
            rate_limits_by_limit_id: BTreeMap::new(),
            reset_credits: None,
        };
        let value = windows(Some(&q), false, 102);
        assert_eq!(value[0].used_percent.value, Some(42.0));
        assert_eq!(value[0].used_percent.status, Status::Stale);
        assert_eq!(value[1].used_percent.value, Some(0.0));
        assert_eq!(value[1].used_percent.status, Status::Current);
        assert_eq!(
            windows(Some(&q), true, 102)[1].used_percent.status,
            Status::Stale
        );
        assert!(windows(None, false, 102).is_empty());
    }
    #[test]
    fn pricing_and_token_totals_preserve_missing_data_and_avoid_reasoning_double_count() {
        let mut row = UsageBucket {
            day: "2026-09-10".into(),
            hour_start: None,
            harness: "codex".into(),
            model: "model".into(),
            totals: usage_summary::UsageBucketTotals {
                uncached_input_tokens: 10,
                output_tokens: 20,
                cache_read_tokens: 30,
                cache_write_tokens: 5,
                reasoning_tokens: 15,
            },
            cost_microusd: 0,
            cache_savings_microusd: 0,
            cost_source: CostSource::Unpriced,
            records: 1,
            unpriced_records: 1,
            sessions: Some(1),
        };
        let usage = period(&[&row]);
        assert_eq!(usage.tokens.value, Some(65.0));
        assert_eq!(usage.cost_microusd.value, None);
        row.cost_source = CostSource::ProviderReported;
        row.unpriced_records = 0;
        assert_eq!(period(&[&row]).cost_microusd.value, Some(0.0));
        row.cost_source = CostSource::ModelPriced;
        assert_eq!(
            period(&[&row]).cost_microusd.source,
            Some(Source::Estimated)
        );
        assert_eq!(period(&[]).tokens.value, None);
    }
    #[test]
    fn daily_series_contains_only_days_with_recorded_rows() {
        let row = |day: &str, tokens: i64| UsageBucket {
            day: day.into(),
            hour_start: None,
            harness: "codex".into(),
            model: "model".into(),
            totals: usage_summary::UsageBucketTotals {
                uncached_input_tokens: tokens,
                output_tokens: 0,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                reasoning_tokens: 0,
            },
            cost_microusd: 0,
            cache_savings_microusd: 0,
            cost_source: CostSource::ProviderReported,
            records: 1,
            unpriced_records: 0,
            sessions: Some(1),
        };
        let first = row("2026-09-01", 10);
        let third = row("2026-09-03", 30);
        let value = daily(&[&third, &first]);
        assert_eq!(
            value.iter().map(|day| day.day.as_str()).collect::<Vec<_>>(),
            ["2026-09-01", "2026-09-03"]
        );
        assert_eq!(value[0].usage.tokens.value, Some(10.0));
        assert_eq!(value[1].usage.tokens.value, Some(30.0));
    }
}

#[derive(Default, Serialize, Deserialize)]
pub(crate) struct CachedProvider {
    pub(crate) usage: Option<crate::provider_usage::AccountUsage>,
    pub(crate) error: Option<String>,
}
pub(crate) fn load_provider(db: &Connection, provider: &str) -> Result<CachedProvider, BridgeError> {
    let payload: Option<String> = db
        .query_row(
            "SELECT payload FROM configuration_entries WHERE kind='usage_overview' AND id=?1",
            [provider],
            |r| r.get(0),
        )
        .optional()?;
    Ok(payload
        .map(|p| {
            serde_json::from_str(&p).unwrap_or_else(|_| CachedProvider {
                usage: None,
                error: Some("Cached account usage is unavailable. Try Refresh.".into()),
            })
        })
        .unwrap_or_default())
}

/// The plan the provider's account is on, as its collector last read it.
pub(crate) fn cached_plan(db: &Connection, provider: bridge_protocol::messages::MenuBarProvider) -> Option<String> {
    cached_plan_for_key(db, provider.id())
}

pub(crate) fn cached_plan_for_key(db: &Connection, key: &str) -> Option<String> {
    let plan = if key == bridge_protocol::messages::MenuBarProvider::Codex.id() {
        load_cache(db).ok()?.quota?.plan
    } else {
        load_provider(db, key).ok()?.usage?.plan
    };
    plan.map(|plan| plan.trim().chars().take(64).collect::<String>()).filter(|plan| !plan.is_empty() && !plan.chars().any(char::is_control))
}

pub(crate) fn cached_account(db: &Connection, key: &str) -> Option<String> {
    let account = if key == bridge_protocol::messages::MenuBarProvider::Codex.id() {
        load_cache(db).ok()?.quota?.account
    } else {
        load_provider(db, key).ok()?.usage?.account
    };
    account
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty() && !value.chars().any(char::is_control))
}

/// Each menu-bar provider's quota windows as its collector last read them,
/// with the staleness rules [`provider_snapshots`] applies, and without the
/// usage history that makes a snapshot expensive. Never refreshes a provider.
/// Disabled providers are left out, as the menu bar leaves them out.
pub fn cached_quota_windows(
    db: &Connection,
    now: i64,
) -> Result<Vec<(bridge_protocol::messages::MenuBarProvider, Vec<UsageQuotaWindow>)>, BridgeError> {
    use bridge_protocol::messages::MenuBarProvider;
    let settings = crate::menu_bar::load(db)?;
    let mut out = Vec::new();
    for provider in MenuBarProvider::ALL {
        if !settings.provider_enabled(provider) {
            continue;
        }
        out.push((provider, cached_windows_of(db, provider, now)?));
    }
    Ok(out)
}

/// The plan windows last read for `provider`, whether or not the menu bar
/// shows it; a stale or failed reading is marked stale.
pub(crate) fn cached_windows_of(
    db: &Connection,
    provider: bridge_protocol::messages::MenuBarProvider,
    now: i64,
) -> Result<Vec<UsageQuotaWindow>, BridgeError> {
    cached_windows_for_key(db, provider.id(), now)
}

/// The plan windows last read for a default provider id or extra-account cache key.
pub(crate) fn cached_windows_for_key(
    db: &Connection,
    key: &str,
    now: i64,
) -> Result<Vec<UsageQuotaWindow>, BridgeError> {
    if key == bridge_protocol::messages::MenuBarProvider::Codex.id() {
        let cache = load_cache(db)?;
        return Ok(windows(cache.quota.as_ref(), cache.error.is_some(), now));
    }
    let cache = load_provider(db, key)?;
    let mut quota = cache.usage.unwrap_or_default();
    expire_provider(&mut quota, cache.error.is_some(), now);
    Ok(quota.windows)
}

/// Cached quota windows for a single provider (default login plus extra
/// accounts), without computing the 30-day usage history summary.
pub(crate) fn cached_provider_windows(
    core: &BridgeCore,
    harness: &str,
) -> Result<Vec<UsageQuotaWindow>, BridgeError> {
    use bridge_protocol::messages::MenuBarProvider;
    if !MenuBarProvider::ALL.iter().any(|provider| provider.id() == harness) {
        return Ok(Vec::new());
    }
    let now = Utc::now();
    core.with_read(|db| cached_provider_windows_in(db, harness, now))
}

/// Cached quota windows for several providers in a single read-pool checkout,
/// without computing the 30-day usage history summary.
pub(crate) fn cached_providers_windows(
    core: &BridgeCore,
    harnesses: &[String],
) -> Result<Vec<(String, Vec<UsageQuotaWindow>)>, BridgeError> {
    use bridge_protocol::messages::MenuBarProvider;
    let now = Utc::now();
    core.with_read(|db| {
        let mut out = Vec::with_capacity(harnesses.len());
        for harness in harnesses {
            let windows = if MenuBarProvider::ALL.iter().any(|provider| provider.id() == harness) {
                cached_provider_windows_in(db, harness, now)?
            } else {
                Vec::new()
            };
            out.push((harness.clone(), windows));
        }
        Ok(out)
    })
}

fn cached_provider_windows_in(
    db: &Connection,
    harness: &str,
    now: chrono::DateTime<Utc>,
) -> Result<Vec<UsageQuotaWindow>, BridgeError> {
    let mut out = cached_windows_for_key(db, harness, now.timestamp())?;
    for extra in crate::account_usage::snapshots(db, harness, now) {
        out.extend(extra.windows);
    }
    Ok(out)
}

pub fn provider_snapshots(
    core: &BridgeCore,
) -> Result<bridge_protocol::messages::ProviderUsageOverviews, BridgeError> {
    let now = Utc::now();
    let zone = iana_time_zone::get_timezone().unwrap_or_else(|_| "UTC".into());
    let tz: chrono_tz::Tz = zone.parse().unwrap_or(chrono_tz::UTC);
    let today = now.with_timezone(&tz).date_naive();
    with_reader(core, |db| provider_snapshots_from(core, db, now, today, tz))
}

fn provider_snapshots_from(
    core: &BridgeCore,
    db: &Connection,
    now: chrono::DateTime<Utc>,
    today: NaiveDate,
    tz: chrono_tz::Tz,
) -> Result<bridge_protocol::messages::ProviderUsageOverviews, BridgeError> {
    use bridge_protocol::messages::{MenuBarProvider, ProviderUsageOverviews};
    let summary = menu_summary(&core.usage_overview, db, today, &tz.to_string())?;
    let mut providers = vec![codex_snapshot(load_cache(db)?, &summary, now, today)];
    providers.extend(crate::account_usage::snapshots(db, "codex", now));
    for provider in MenuBarProvider::ALL.into_iter().skip(1) {
        let cache = load_provider(db, provider.id())?;
        let mut quota = cache.usage.unwrap_or_default();
        let history_error = quota.history_error.clone();
        expire_provider(&mut quota, cache.error.is_some(), now.timestamp());
        let rows: Vec<_> = summary
            .buckets
            .iter()
            .filter(|b| b.harness == provider.id())
            .collect();
        let todays: Vec<_> = rows
            .iter()
            .copied()
            .filter(|b| b.day == today.to_string())
            .collect();
        let partial = summary
            .sources
            .iter()
            .any(|s| s.agent == provider.id() && s.coverage_state != "complete");
        let mut account_history = (provider == MenuBarProvider::Cursor)
            .then(|| quota.history.take())
            .flatten();
        let (today_usage, month_usage, daily_usage, coverage) = if let Some(history) =
            account_history.take()
        {
            let history = project_account_history(history, today, now.timestamp(), history_error.as_deref());
            (
                history.today,
                history.month,
                history.daily,
                history.coverage,
            )
        } else {
            (
                period(&todays),
                period(&rows),
                daily(&rows),
                if provider == MenuBarProvider::Cursor {
                    format!("Cursor dashboard history unavailable{} · local stores contain no token counts", history_error.as_deref().map(|e| format!(": {e}")).unwrap_or_default())
                } else if partial {
                    "Recorded on this Mac · history import is incomplete".into()
                } else {
                    "Recorded on this Mac · may include multiple accounts".into()
                },
            )
        };
        providers.push(UsageOverviewSnapshot {
            schema_version: 1,
            generated_at: now.timestamp(),
            provider: provider.id().into(),
            account: quota.account,
            plan: quota.plan,
            quota_source: quota.source,
            observed_at: (quota.observed_at > 0).then_some(quota.observed_at),
            windows: quota.windows,
            reset_credits: quota.reset_credits,
            account_metrics: quota.metrics,
            today: today_usage,
            month: month_usage,
            daily: daily_usage,
            coverage,
            error: cache.error,
            account_id: None,
            account_label: None,
        });
        providers.extend(crate::account_usage::snapshots(db, provider.id(), now));
    }
    Ok(ProviderUsageOverviews {
        schema_version: 1,
        generated_at: now.timestamp(),
        providers,
    })
}
pub(crate) fn expire_provider(quota: &mut crate::provider_usage::AccountUsage, failed: bool, now: i64) {
    let stale = failed || now < quota.observed_at || now - quota.observed_at >= 600;
    for window in &mut quota.windows {
        if window.used_percent.value.is_some()
            && (stale || window.resets_at.is_some_and(|r| r <= now))
        {
            window.used_percent.status = Status::Stale;
        }
    }
    if stale {
        for amount in &mut quota.metrics {
            if amount.value.value.is_some() {
                amount.value.status = Status::Stale;
            }
        }
    }
}

fn retain_cursor_history(
    usage: &mut crate::provider_usage::AccountUsage,
    prior: Option<&crate::provider_usage::AccountUsage>,
) {
    let retryable = usage.history_error.as_deref().is_some_and(|error| {
        error == "Cursor response could not be read"
            || error == "Cursor history request timed out"
            || error == "Cursor history pagination was inconsistent"
            || error == "Cursor history pagination was incomplete"
            || error.starts_with("Cursor usage request failed or timed out.")
            || error.starts_with("Cursor is rate limited.")
            || error.strip_prefix("Cursor usage is unavailable (HTTP ")
                .and_then(|code| code.strip_suffix(")."))
                .and_then(|code| code.parse::<u16>().ok())
                .is_some_and(|code| code == 408 || (500..600).contains(&code))
    });
    if usage.history.is_some() || !retryable {
        return;
    }
    // An email label is insufficient: only a freshly verified account scope
    // can authorize reuse. Keep observation time and the refresh error so the
    // projection marks these amounts stale even if they were fetched recently.
    if let Some(history) = prior.and_then(|prior| prior.history.as_ref()) {
        if usage.account_scope.as_deref() == Some(history.account_scope.as_str()) {
            usage.history = Some(history.clone());
        }
    }
}

fn cache_provider_result(
    provider: bridge_protocol::messages::MenuBarProvider,
    prior: CachedProvider,
    result: Result<crate::provider_usage::AccountUsage, crate::provider_usage::AccountReadError>,
) -> CachedProvider {
    match result {
        Ok(mut usage) => {
            if provider == bridge_protocol::messages::MenuBarProvider::Cursor {
                retain_cursor_history(&mut usage, prior.usage.as_ref());
            }
            CachedProvider {
                usage: Some(usage),
                error: None,
            }
        }
        Err(error) => CachedProvider {
            // OpenCode and Claude cannot prove that a failed read
            // still belongs to the cached account. In particular, expired or
            // rejected credentials must not leave another login's quota bars
            // behind. Local token history remains independently available.
            usage: prior.usage.filter(|_| !matches!(provider,
                bridge_protocol::messages::MenuBarProvider::Claude
                    | bridge_protocol::messages::MenuBarProvider::OpenCode
                    | bridge_protocol::messages::MenuBarProvider::Antigravity
            )).map(|mut q| {
                let retain = provider == bridge_protocol::messages::MenuBarProvider::Cursor
                    && error.retry_account_scope.as_deref().is_some_and(|scope| {
                        !scope.is_empty()
                            && q.account_scope.as_deref() == Some(scope)
                            && q.history.as_ref().is_none_or(|history| history.account_scope == scope)
                    });
                if retain {
                    // Keep the original timestamps: a failed refresh cannot
                    // turn yesterday's reading into a fresh one in either UI.
                    q.history_error = Some(error.message.clone());
                } else {
                    q.account = None;
                    q.plan = None;
                    q.account_scope = None;
                    q.history = None;
                }
                q
            }),
            error: Some(error.message),
        },
    }
}

fn refresh_provider(
    core: &BridgeCore,
    provider: bridge_protocol::messages::MenuBarProvider,
    settings: &bridge_protocol::messages::MenuBarSettings,
    index: usize,
    interactive: bool,
) -> Result<(), BridgeError> {
    let requested_at = Instant::now();
    let mut last = core.usage_overview.providers[index]
        .lock()
        .map_err(|_| BridgeError::Invalid("Provider refresh unavailable".into()))?;
    if last.should_skip_within(interactive, requested_at, background_floor(provider)) {
        return Ok(());
    }
    let prior = core.with_read(|db| load_provider(db, provider.id()))?;
    let result = if interactive {
        crate::provider_usage::read_interactive(core, provider, settings)
    } else {
        crate::provider_usage::read(core, provider, settings)
    };
    let cache = cache_provider_result(provider, prior, result);
    core.db.lock().unwrap().execute("INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES('usage_overview',?1,?2,?3,?3) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",
        params![provider.id(),serde_json::to_string(&cache).map_err(|e| BridgeError::Invalid(e.to_string()))?,Utc::now().to_rfc3339()])?;
    let env = crate::usage_import::SourceEnv::from_process();
    let ids: Vec<_> = crate::usage_import::discover_sources(&env)
        .iter()
        .filter(|s| s.agent == provider.id())
        .map(crate::usage_import::source_id_for)
        .collect();
    if !ids.is_empty() {
        let _ = crate::usage_history::scan_history(core, &env, Some(10_000), Some(&ids));
    }
    let completed_at = Instant::now();
    last.completed_at = Some(completed_at);
    if interactive {
        last.manual_completed_at = Some(completed_at);
    }
    Ok(())
}
/// Seconds a background refresh waits after the last read of `provider`.
/// Antigravity's terms allow running the official CLI for the person, not an
/// unattended high-frequency polling loop, so its quota is read in the
/// background at most every fifteen minutes; pressing refresh still reads it
/// at once.
fn background_floor(provider: bridge_protocol::messages::MenuBarProvider) -> u64 {
    match provider {
        bridge_protocol::messages::MenuBarProvider::Antigravity => ANTIGRAVITY_BACKGROUND_SECONDS,
        _ => 15,
    }
}

const ANTIGRAVITY_BACKGROUND_SECONDS: u64 = 15 * 60;

/// History uses the same Cursor collector and refresh gate as the Menu Bar.
/// The provider preference is authoritative; listing sources never authenticates.
pub(crate) fn refresh_cursor_history(core: &BridgeCore) -> Result<(), BridgeError> {
    let settings = core.with_read(crate::menu_bar::load)?;
    let provider = bridge_protocol::messages::MenuBarProvider::Cursor;
    if settings.provider_enabled(provider) {
        refresh_provider(core, provider, &settings, 1, false)?;
    }
    Ok(())
}
pub fn refresh_providers(
    core: &BridgeCore,
) -> Result<bridge_protocol::messages::ProviderUsageOverviews, BridgeError> {
    use bridge_protocol::messages::MenuBarProvider;
    let settings = core.with_read(crate::menu_bar::load)?;
    // Independent provider deadlines and caches; one rejected login cannot
    // cancel another provider. No database lock crosses a network operation.
    std::thread::scope(|scope| -> Result<(), BridgeError> {
        let jobs: Vec<_> = MenuBarProvider::ALL
            .into_iter()
            .enumerate()
            .filter(|(_, p)| settings.provider_enabled(*p))
            .map(|(index, p)| {
                let settings = &settings;
                scope.spawn(move || {
                    if p == MenuBarProvider::Codex {
                        refresh_codex(core, false)
                    } else {
                        refresh_provider(core, p, settings, index - 1, false)
                    }
                })
            })
            .collect();
        let accounts = scope.spawn(|| crate::account_usage::refresh_all(core, &settings, false));
        for job in jobs {
            job.join().map_err(|_| {
                BridgeError::Invalid("Provider collector stopped unexpectedly".into())
            })??;
        }
        accounts.join().map_err(|_| BridgeError::Invalid("Account collector stopped unexpectedly".into()))?;
        Ok(())
    })?;
    provider_snapshots(core)
}

pub fn refresh_providers_interactive(
    core: &BridgeCore,
) -> Result<bridge_protocol::messages::ProviderUsageOverviews, BridgeError> {
    use bridge_protocol::messages::MenuBarProvider;
    let settings = core.with_read(crate::menu_bar::load)?;
    std::thread::scope(|scope| -> Result<(), BridgeError> {
        let jobs: Vec<_> = MenuBarProvider::ALL
            .into_iter()
            .enumerate()
            .filter(|(_, provider)| settings.provider_enabled(*provider))
            .map(|(index, provider)| {
                let settings = &settings;
                scope.spawn(move || {
                    if provider == MenuBarProvider::Codex {
                        refresh_codex(core, true)
                    } else {
                        refresh_provider(core, provider, settings, index - 1, true)
                    }
                })
            })
            .collect();
        let accounts = scope.spawn(|| crate::account_usage::refresh_all(core, &settings, true));
        for job in jobs {
            job.join().map_err(|_| {
                BridgeError::Invalid("Provider collector stopped unexpectedly".into())
            })??;
        }
        accounts.join().map_err(|_| BridgeError::Invalid("Account collector stopped unexpectedly".into()))?;
        Ok(())
    })?;
    provider_snapshots(core)
}

#[cfg(test)]
mod provider_tests {
    use super::*;

    #[test]
    fn unsettled_reset_reuses_its_key_and_rejects_other_grants() {
        let first = reuse_or_create_pending(None, "a@example.test", Some("credit-1"), "first-key").unwrap();
        let retry = reuse_or_create_pending(Some(first.clone()), "a@example.test", Some("credit-1"), "second-key").unwrap();
        assert_eq!(retry.idempotency_key, "first-key");
        assert!(reuse_or_create_pending(Some(first.clone()), "a@example.test", Some("credit-2"), "second-key").is_err());
        assert!(reuse_or_create_pending(Some(first), "b@example.test", Some("credit-1"), "second-key").is_err());
    }

    #[test]
    fn redeemed_reset_clears_only_that_provider_cooldown() {
        let db = crate::store::open(std::path::Path::new(":memory:")).unwrap();
        for provider in ["codex", "claude"] {
            db.execute("INSERT INTO harness_quota_cooldowns(workspace_id,harness,reason,exhausted_at,cooldown_until)
                VALUES('w',?1,'limit','2026-09-01T00:00:00Z','2026-09-30T00:00:00Z')", [provider]).unwrap();
        }
        clear_redeemed_cooldown(&db, "codex").unwrap();
        let remaining: Vec<String> = db.prepare("SELECT harness FROM harness_quota_cooldowns")
            .unwrap().query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect();
        assert_eq!(remaining, ["claude"]);
    }

    fn test_day() -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, 9, 12).unwrap()
    }

    fn seed_live_usage(db: &Connection) {
        db.execute(
            "INSERT INTO usage_ledger(workspace_id,uncached_input_tokens,cache_read_tokens,cache_write_tokens,output_tokens,harness,model,source,created_at)
             VALUES('w',1000,0,0,100,'codex','cache-test-model','provider.codex','2026-09-12T12:00:00Z')",
            [],
        )
        .unwrap();
    }

    fn mark_cached(summary: &mut Option<CachedSummary>) {
        Arc::make_mut(&mut summary.as_mut().unwrap().summary).scan_duration_ms = -123;
    }

    #[test]
    fn menu_summary_reuses_one_entry_until_owned_usage_or_pricing_changes() {
        let db = crate::store::open(std::path::Path::new(":memory:")).unwrap();
        let service = UsageOverviewService::default();
        seed_live_usage(&db);

        let first = menu_summary(&service, &db, test_day(), "UTC").unwrap();
        assert_eq!(first.buckets[0].cost_microusd, 0);
        assert_eq!(first.buckets[0].unpriced_records, 1);
        mark_cached(&mut service.history.lock().unwrap());
        assert_eq!(
            menu_summary(&service, &db, test_day(), "UTC")
                .unwrap()
                .scan_duration_ms,
            -123,
            "an unchanged menu install must reuse its aggregate"
        );

        db.execute(
            "INSERT INTO usage_price_overrides(model,input_microusd_per_mtok,output_microusd_per_mtok,cache_read_microusd_per_mtok,cache_write_microusd_per_mtok,updated_at)
             VALUES('cache-test-model',1000000,2000000,100000,1000000,'now')",
            [],
        )
        .unwrap();
        let repriced = menu_summary(&service, &db, test_day(), "UTC").unwrap();
        assert_ne!(repriced.scan_duration_ms, -123);
        assert_eq!(repriced.buckets[0].cost_microusd, 1200);
        assert_eq!(repriced.buckets[0].unpriced_records, 0);

        db.execute("DELETE FROM usage_ledger", []).unwrap();
        assert!(menu_summary(&service, &db, test_day(), "UTC")
            .unwrap()
            .buckets
            .is_empty());
    }

    #[test]
    fn menu_summary_only_invalidates_for_eligible_ledger_rows() {
        let db = crate::store::open(std::path::Path::new(":memory:")).unwrap();
        let service = UsageOverviewService::default();
        let read = || menu_summary(&service, &db, test_day(), "UTC").unwrap();
        let initial = read();
        db.execute_batch(
            "INSERT INTO usage_ledger(workspace_id,source,created_at,context_percent,output_tokens)
             VALUES ('w','provider.antigravity-acp','2026-09-12T13:00:00Z',1,NULL),
                    ('w','policy.spawn.standard','2026-09-12T13:00:00Z',NULL,99);"
        ).unwrap();
        assert!(Arc::ptr_eq(&initial, &read()));
        db.execute("UPDATE usage_ledger SET output_tokens=10 WHERE context_percent=1", []).unwrap();
        assert_eq!(read().buckets[0].records, 1);
        db.execute("UPDATE usage_ledger SET output_tokens=NULL WHERE context_percent=1", []).unwrap();
        assert!(read().buckets.is_empty());
        db.execute("UPDATE usage_ledger SET cost_source='provider_reported',cost_microusd=42 WHERE context_percent=1", []).unwrap();
        assert_eq!(read().buckets[0].cost_microusd, 42);
    }

    #[test]
    fn menu_summary_invalidates_for_other_connections_and_calendar_keys() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("usage-cache.db");
        let db = crate::store::open(&path).unwrap();
        let service = UsageOverviewService::default();
        seed_live_usage(&db);
        menu_summary(&service, &db, test_day(), "UTC").unwrap();
        mark_cached(&mut service.history.lock().unwrap());

        let other = Connection::open(&path).unwrap();
        // Unrelated table writes (configuration, events, session status) must
        // keep the cached usage summary warm.
        other
            .execute(
                "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at)
                 VALUES('cache-test','external','{}','now','now')",
                [],
            )
            .unwrap();
        assert_eq!(
            menu_summary(&service, &db, test_day(), "UTC")
                .unwrap()
                .scan_duration_ms,
            -123,
            "unrelated writes from another connection must not evict the usage summary cache"
        );

        // A usage or pricing commit from another connection must invalidate the cache.
        other
            .execute(
                "INSERT INTO usage_ledger(workspace_id,uncached_input_tokens,cache_read_tokens,cache_write_tokens,output_tokens,harness,model,source,created_at)
                 VALUES('w',500,0,0,50,'codex','cache-test-model','provider.codex','2026-09-12T13:00:00Z')",
                [],
            )
            .unwrap();
        let refreshed = menu_summary(&service, &db, test_day(), "UTC").unwrap();
        assert_ne!(
            refreshed.scan_duration_ms,
            -123,
            "usage commits from another connection must invalidate the summary cache"
        );
        assert_eq!(refreshed.buckets[0].records, 2);

        mark_cached(&mut service.history.lock().unwrap());
        let tomorrow = test_day().succ_opt().unwrap();
        assert_ne!(
            menu_summary(&service, &db, tomorrow, "UTC")
                .unwrap()
                .scan_duration_ms,
            -123
        );
        mark_cached(&mut service.history.lock().unwrap());
        assert_ne!(
            menu_summary(&service, &db, tomorrow, "America/Los_Angeles")
                .unwrap()
                .scan_duration_ms,
            -123
        );
    }

    #[test]
    fn cached_history_does_not_freeze_snapshot_time_or_quota_expiry() {
        let db = crate::store::open(std::path::Path::new(":memory:")).unwrap();
        let service = UsageOverviewService::default();
        seed_live_usage(&db);
        let summary = menu_summary(&service, &db, test_day(), "UTC").unwrap();
        let reused = menu_summary(&service, &db, test_day(), "UTC").unwrap();
        assert!(Arc::ptr_eq(&summary, &reused));

        let quota = AccountQuota {
            account: Some("fixture@example.com".into()),
            plan: Some("fixture".into()),
            observed_at: 100,
            limits: serde_json::json!({
                "primary": {
                    "usedPercent": 42,
                    "resetsAt": 150,
                    "windowDurationMins": 300
                }
            }),
            rate_limits_by_limit_id: BTreeMap::new(),
            reset_credits: None,
        };
        let cache = || CachedQuota {
            quota: Some(quota.clone()),
            error: None,
        };
        let before = codex_snapshot(
            cache(),
            &reused,
            chrono::DateTime::from_timestamp(120, 0).unwrap(),
            test_day(),
        );
        let after = codex_snapshot(
            cache(),
            &reused,
            chrono::DateTime::from_timestamp(151, 0).unwrap(),
            test_day(),
        );

        assert_eq!(before.generated_at, 120);
        assert_eq!(after.generated_at, 151);
        assert_eq!(before.windows[0].used_percent.status, Status::Current);
        assert_eq!(after.windows[0].used_percent.status, Status::Stale);
        assert_eq!(after.windows[0].used_percent.value, Some(42.0));
        assert_eq!(before.daily, after.daily);
    }

    #[test]
    fn cursor_history_does_not_roll_yesterdays_snapshot_into_today() {
        let yesterday = chrono::NaiveDate::from_ymd_opt(2026, 9, 10).unwrap();
        let today = yesterday.succ_opt().unwrap();
        let observed_at = chrono::DateTime::parse_from_rfc3339("2026-09-10T23:59:00Z")
            .unwrap()
            .timestamp();
        let history = crate::provider_usage::AccountHistory {
            account_scope: "scope".into(),
            observed_at,
            through_day: yesterday.to_string(),
            today: confirmed_empty_account_period(),
            month: confirmed_empty_account_period(),
            daily: vec![],
            coverage: "Cursor dashboard account history".into(),
            breakdown: None,
        };
        let projected = project_account_history(history, today, observed_at + 120, None);
        assert_eq!(projected.today.tokens.value, None);
        assert_eq!(projected.today.tokens.status, Status::Unavailable);
        assert_eq!(projected.month.tokens.status, Status::Stale);
    }

    #[test]
    fn cursor_history_survives_reload_and_a_same_account_transient_failure() {
        use crate::provider_usage::{AccountHistory, AccountUsage};
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("history.db");
        let day = test_day();
        let observed_at = day.and_hms_opt(12, 0, 0).unwrap().and_utc().timestamp();
        let prior = CachedProvider {
            usage: Some(AccountUsage {
                history: Some(AccountHistory {
                    account_scope: "verified-account-a".into(),
                    observed_at,
                    through_day: day.to_string(),
                    today: confirmed_empty_account_period(),
                    month: confirmed_empty_account_period(),
                    daily: vec![],
                    coverage: "Cursor dashboard account history".into(),
                    breakdown: None,
                }),
                ..Default::default()
            }),
            error: None,
        };
        {
            let db = crate::store::open(&path).unwrap();
            db.execute("INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES('usage_overview','cursor',?1,'now','now')",
                [serde_json::to_string(&prior).unwrap()]).unwrap();
        }
        let db = crate::store::open(&path).unwrap();
        let prior = load_provider(&db, "cursor").unwrap();
        let mut current = AccountUsage {
            account_scope: Some("verified-account-a".into()),
            observed_at: observed_at + 60,
            history_error: Some("Cursor response could not be read".into()),
            ..Default::default()
        };
        retain_cursor_history(&mut current, prior.usage.as_ref());
        assert_eq!(current.observed_at, observed_at + 60);
        assert_eq!(current.history.as_ref().unwrap().observed_at, observed_at);
        let projected = project_account_history(current.history.unwrap(), day, observed_at + 60, current.history_error.as_deref());
        assert_eq!(projected.month.cost_microusd.value, Some(0.0));
        assert_eq!(projected.month.cost_microusd.status, Status::Stale);
        assert_eq!(projected.today.tokens.status, Status::Stale);
        assert!(projected.coverage.contains("response could not be read"));
    }

    #[test]
    fn cursor_history_retention_requires_verified_identity_and_a_transient_error() {
        use crate::provider_usage::{AccountHistory, AccountUsage};
        let history = AccountHistory {
            account_scope: "account-a".into(),
            observed_at: 100,
            through_day: test_day().to_string(),
            today: confirmed_empty_account_period(),
            month: confirmed_empty_account_period(),
            daily: vec![],
            coverage: "Cursor dashboard account history".into(),
            breakdown: None,
        };
        let prior = AccountUsage { history: Some(history.clone()), ..Default::default() };
        for (scope, error) in [
            (None, Some("Cursor response could not be read")),
            (Some("account-b"), Some("Cursor response could not be read")),
            (Some("account-a"), Some("Reconnect Cursor to read account usage.")),
            (Some("account-a"), Some("Cursor usage is unavailable (HTTP 404).")),
            (Some("account-a"), None),
        ] {
            let mut current = AccountUsage {
                account_scope: scope.map(str::to_owned),
                history_error: error.map(str::to_owned),
                ..Default::default()
            };
            retain_cursor_history(&mut current, Some(&prior));
            assert!(current.history.is_none(), "Do not retain history for {scope:?} / {error:?}");
        }
        for error in [
            "Cursor history pagination was incomplete",
            "Cursor history pagination was inconsistent",
            "Cursor usage is unavailable (HTTP 408).",
            "Cursor usage is unavailable (HTTP 503).",
            "Cursor is rate limited. Wait a few minutes before refreshing.",
        ] {
            let mut current = AccountUsage {
                account_scope: Some("account-a".into()),
                history_error: Some(error.into()),
                ..Default::default()
            };
            retain_cursor_history(&mut current, Some(&prior));
            assert_eq!(current.history.unwrap().observed_at, 100, "Retain history for {error}");
        }
        let mut current = AccountUsage {
            account_scope: Some("account-a".into()),
            history: Some(AccountHistory { observed_at: 200, ..history }),
            ..Default::default()
        };
        retain_cursor_history(&mut current, Some(&prior));
        assert_eq!(current.history.unwrap().observed_at, 200, "A confirmed-empty successful fetch replaces old history");
    }

    fn cached_cursor_account() -> CachedProvider {
        use crate::provider_usage::{AccountHistory, AccountUsage};
        CachedProvider {
            usage: Some(AccountUsage {
                account: Some("Account A".into()),
                account_scope: Some("scope-a".into()),
                observed_at: 100,
                history: Some(AccountHistory {
                    account_scope: "scope-a".into(),
                    observed_at: 100,
                    through_day: test_day().to_string(),
                    today: confirmed_empty_account_period(),
                    month: confirmed_empty_account_period(),
                    daily: vec![], coverage: "Cursor dashboard".into(), breakdown: None,
                }),
                ..Default::default()
            }),
            error: None,
        }
    }

    #[test]
    fn cursor_top_level_transient_failure_retains_stale_history_across_reopen() {
        use crate::provider_usage::AccountReadError;
        use bridge_protocol::messages::MenuBarProvider;
        let error = "Cursor usage request failed or timed out. Try Refresh.";
        let cache = cache_provider_result(MenuBarProvider::Cursor, cached_cursor_account(), Err(AccountReadError {
            message: error.into(), retry_account_scope: Some("scope-a".into()),
        }));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("usage.db");
        {
            let db = crate::store::open(&path).unwrap();
            db.execute("INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES('usage_overview','cursor',?1,'now','now')",
                [serde_json::to_string(&cache).unwrap()]).unwrap();
        }
        let db = crate::store::open(&path).unwrap();
        let reopened = load_provider(&db, "cursor").unwrap();
        assert_eq!(reopened.error.as_deref(), Some(error));
        let usage = reopened.usage.unwrap();
        assert_eq!(usage.account.as_deref(), Some("Account A"));
        assert_eq!(usage.observed_at, 100);
        let history = usage.history.unwrap();
        assert_eq!(history.observed_at, 100);
        let projected = project_account_history(history, test_day(), 101, usage.history_error.as_deref());
        assert_eq!(projected.month.cost_microusd.value, Some(0.0));
        assert_eq!(projected.month.cost_microusd.status, Status::Stale);
        assert!(projected.coverage.contains("timed out"));
    }

    #[test]
    fn cursor_top_level_failure_never_reuses_an_unverified_or_different_account() {
        use crate::provider_usage::AccountReadError;
        use bridge_protocol::messages::MenuBarProvider;
        for scope in [None, Some("scope-b"), Some("")] {
            let cache = cache_provider_result(MenuBarProvider::Cursor, cached_cursor_account(), Err(AccountReadError {
                message: "Fetch failed".into(), retry_account_scope: scope.map(str::to_owned),
            }));
            let usage = cache.usage.unwrap();
            assert!(usage.account.is_none());
            assert!(usage.account_scope.is_none());
            assert!(usage.history.is_none());
        }
        let mut prior = cached_cursor_account();
        prior.usage.as_mut().unwrap().history.as_mut().unwrap().account_scope = "scope-b".into();
        let cache = cache_provider_result(MenuBarProvider::Cursor, prior, Err(AccountReadError {
            message: "Fetch failed".into(), retry_account_scope: Some("scope-a".into()),
        }));
        assert!(cache.usage.unwrap().history.is_none());
        let fresh = cached_cursor_account().usage.unwrap();
        let cache = cache_provider_result(MenuBarProvider::Cursor, cached_cursor_account(), Ok(fresh));
        assert!(cache.error.is_none());
        assert!(cache.usage.unwrap().history_error.is_none());
    }

    #[test]
    fn failures_and_passed_resets_expire_account_amounts_independently() {
        let mut q = crate::provider_usage::AccountUsage {
            observed_at: 100,
            windows: vec![UsageQuotaWindow {
                id: "monthly".into(),
                label: "Monthly".into(),
                used_percent: UsageMetric::known(0.0, Source::Reported),
                resets_at: Some(110),
                window_minutes: None,
            }],
            metrics: vec![bridge_protocol::messages::UsageAccountMetric {
                id: "balance".into(),
                label: "Balance".into(),
                value: UsageMetric::known(0.0, Source::Reported),
            }],
            ..Default::default()
        };
        expire_provider(&mut q, false, 111);
        assert_eq!(q.windows[0].used_percent.status, Status::Stale);
        assert_eq!(q.metrics[0].value.status, Status::Current);
        expire_provider(&mut q, true, 112);
        assert_eq!(q.metrics[0].value.status, Status::Stale);
        assert_eq!(q.metrics[0].value.value, Some(0.0));
    }

    #[test]
    fn failed_claude_refresh_does_not_display_an_unverified_accounts_limits() {
        use bridge_protocol::messages::MenuBarProvider;
        for error in [
            "Reconnect Claude to read account usage.",
            "Claude session expired. Sign in again through Claude Code.",
            "Provider session is unavailable in Keychain. Reconnect the provider.",
            "Claude usage request failed or timed out. Try Refresh.",
        ] {
            let prior = CachedProvider {
                usage: Some(crate::provider_usage::AccountUsage {
                    observed_at: 100,
                    windows: vec![UsageQuotaWindow {
                        id: "weekly".into(), label: "Weekly".into(),
                        used_percent: UsageMetric::known(14.0, Source::Reported),
                        resets_at: None, window_minutes: Some(10080),
                    }],
                    ..Default::default()
                }),
                error: None,
            };
            for provider in [MenuBarProvider::Claude, MenuBarProvider::OpenCode] {
                let failed = cache_provider_result(provider, CachedProvider { usage: prior.usage.clone(), error: None }, Err(error.into()));
                assert!(failed.usage.is_none());
                assert_eq!(failed.error.as_deref(), Some(error));
            }
        }
    }

    #[test]
    fn opencode_auth_mutation_clears_cache_and_blocks_refresh_even_on_failure() {
        let directory = tempfile::tempdir().unwrap();
        let core = crate::runtime::BridgeCore::for_tests(directory.path());
        for succeeds in [true, false] {
            core.db.lock().unwrap().execute(
                "INSERT OR REPLACE INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES('usage_overview','opencode',?1,'0','0')",
                [r#"{"usage":{"account":"old-account","observed_at":10,"windows":[],"metrics":[]},"error":null}"#],
            ).unwrap();
            core.usage_overview.providers[2].lock().unwrap().completed_at = Some(Instant::now());
            let result = with_opencode_auth_change(&core, || {
                assert!(core.usage_overview.providers[2].try_lock().is_err(), "refresh cannot race with the credential change");
                assert!(load_provider(&core.db.lock().unwrap(), "opencode").unwrap().usage.is_none());
                if succeeds { Ok(()) } else { Err(BridgeError::Invalid("catalog failed after save".into())) }
            });
            assert_eq!(result.is_ok(), succeeds);
            assert!(core.usage_overview.providers[2].lock().unwrap().completed_at.is_none());
            assert!(load_provider(&core.db.lock().unwrap(), "opencode").unwrap().usage.is_none());
        }
    }

    #[test]
    fn manual_refresh_waits_for_background_but_coalesces_queued_manual_clicks() {
        let requested = Instant::now();
        let completed = requested + std::time::Duration::from_secs(1);
        let mut gate = ProviderRefreshState {
            completed_at: Some(completed),
            manual_completed_at: None,
        };
        assert!(!gate.should_skip(true, requested), "background work cannot satisfy manual repair");
        gate.manual_completed_at = Some(completed);
        assert!(gate.should_skip(true, requested), "one repair satisfies queued clicks");
        assert!(!gate.should_skip(true, completed + std::time::Duration::from_secs(1)),
            "a later explicit refresh must still be allowed");
    }

    #[test]
    fn antigravity_background_reads_wait_fifteen_minutes_but_clicks_do_not() {
        use bridge_protocol::messages::MenuBarProvider;
        let five_minutes_ago = Instant::now() - std::time::Duration::from_secs(5 * 60);
        let gate = ProviderRefreshState { completed_at: Some(five_minutes_ago), manual_completed_at: Some(five_minutes_ago) };
        assert!(gate.should_skip_within(false, Instant::now(), background_floor(MenuBarProvider::Antigravity)));
        assert!(!gate.should_skip_within(false, Instant::now(), background_floor(MenuBarProvider::Claude)));
        assert!(!gate.should_skip_within(true, Instant::now(), background_floor(MenuBarProvider::Antigravity)),
            "an explicit refresh always reads");
        let sixteen_minutes_ago = Instant::now() - std::time::Duration::from_secs(16 * 60);
        let stale = ProviderRefreshState { completed_at: Some(sixteen_minutes_ago), manual_completed_at: None };
        assert!(!stale.should_skip_within(false, Instant::now(), background_floor(MenuBarProvider::Antigravity)));
    }

    #[test]
    fn every_non_codex_provider_has_its_own_refresh_gate() {
        let service = UsageOverviewService::default();
        assert_eq!(service.providers.len(), bridge_protocol::messages::MenuBarProvider::ALL.len() - 1);
    }

    #[test]
    fn cached_provider_windows_matches_provider_snapshots_without_scanning_usage_history() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::runtime::BridgeCore::for_tests(dir.path());
        let observed_at = Utc::now().timestamp();
        let cached = CachedProvider {
            usage: Some(crate::provider_usage::AccountUsage {
                observed_at,
                windows: vec![UsageQuotaWindow {
                    id: "weekly".into(),
                    label: "Weekly".into(),
                    used_percent: UsageMetric::known(82.0, Source::Reported),
                    resets_at: Some(observed_at + 3600),
                    window_minutes: Some(10080),
                }],
                ..Default::default()
            }),
            error: None,
        };
        {
            let db = core.db.lock().unwrap();
            seed_live_usage(&db);
            db.execute(
                "INSERT OR REPLACE INTO configuration_entries(kind,id,payload,created_at,updated_at)
                 VALUES('usage_overview','claude',?1,'now','now')",
                [serde_json::to_string(&cached).unwrap()],
            )
            .unwrap();
        }
        let fast_windows = cached_provider_windows(&core, "claude").unwrap();
        assert!(
            core.usage_overview.history.lock().unwrap().is_none(),
            "cached_provider_windows must not compute or populate menu_summary"
        );
        let full = provider_snapshots(&core).unwrap();
        let full_windows: Vec<_> = full
            .providers
            .iter()
            .filter(|snapshot| snapshot.provider == "claude")
            .flat_map(|snapshot| snapshot.windows.iter().cloned())
            .collect();
        assert_eq!(fast_windows, full_windows);
        assert_eq!(
            crate::workflow_run::quota_for_cached_provider(&core, "claude", 25),
            crate::workflow_run::quota_verdict(&full_windows, 25)
        );
        assert!(cached_provider_windows(&core, "unknown-harness").unwrap().is_empty());
    }

    fn seed_bench_usage_store(core: &BridgeCore, today: NaiveDate) {
        let models = [
            "claude-sonnet-4-5-20250929",
            "claude-opus-4-6[1m]",
            "gpt-5-codex",
            "gpt-4.1",
            "gemini-2.5-pro",
        ];
        let db = core.db.lock().unwrap();
        let tx = db.unchecked_transaction().unwrap();
        tx.execute(
            "INSERT INTO usage_rate_cache(id,fetched_at,source_url,body)
             VALUES(1,'2026-09-01T00:00:00Z','https://example.invalid',?1)",
            [crate::usage_pricing::BUNDLED_RATES_JSON],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO agent_usage_sources(id,agent,provider,location_fingerprint,coverage_state,records_imported,records_skipped,importer_version,created_at,updated_at)
             VALUES('src-claude','claude','anthropic','fp-claude','complete',50000,0,'1','2026-09-12T00:00:00Z','2026-09-12T00:00:00Z')",
            [],
        )
        .unwrap();
        for s in 0..500usize {
            let sid = format!("imp-sess-{s}");
            let native = format!("native-{s}");
            tx.execute(
                "INSERT INTO agent_usage_sessions(id,source_id,native_session_id,agent,provider,created_at,updated_at)
                 VALUES(?1,'src-claude',?2,'claude','anthropic','2026-09-12T00:00:00Z','2026-09-12T00:00:00Z')",
                params![sid, native],
            )
            .unwrap();
        }
        {
            let mut ins_live = tx
                .prepare(
                    "INSERT INTO usage_ledger(workspace_id,session_id,uncached_input_tokens,cache_read_tokens,cache_write_tokens,output_tokens,reasoning_tokens,harness,model,source,created_at)
                     VALUES('w',?1,1200,45000,3000,450,100,?2,?3,?4,?5)",
                )
                .unwrap();
            for i in 0..50_000usize {
                let day = today - Duration::days((i % 180) as i64);
                let ts = format!("{}T{:02}:{:02}:{:02}Z", day, (i / 3600) % 24, (i / 60) % 60, i % 60);
                let harness = if i % 2 == 0 { "codex" } else { "claude" };
                let source = format!("provider.{harness}");
                let model = models[i % models.len()];
                let sid = format!("live-sess-{}", i % 500);
                ins_live.execute(params![sid, harness, model, source, ts]).unwrap();
            }
        }
        {
            let mut ins_obs = tx
                .prepare(
                    "INSERT INTO agent_usage_observations(id,source_id,session_id,native_record_id,occurred_at,model,input_semantics,output_semantics,uncached_input_tokens,cache_read_tokens,cache_write_tokens,output_tokens,reasoning_tokens,exact_total_formula,importer_version,created_at)
                     VALUES(?1,'src-claude',?2,'nr-' || ?1,?3,?4,'exclusive','standard',800,32000,2000,350,0,'exclusive','1',?3)",
                )
                .unwrap();
            for i in 0..50_000usize {
                let day = today - Duration::days((i % 180) as i64);
                let ts = format!("{}T{:02}:{:02}:{:02}Z", day, (i / 3600) % 24, (i / 60) % 60, i % 60);
                let model = models[i % models.len()];
                let sid = format!("imp-sess-{}", i % 500);
                let id = format!("obs-{i}");
                ins_obs.execute(params![id, sid, ts, model]).unwrap();
            }
        }
        tx.commit().unwrap();
    }

    #[test]
    #[ignore]
    fn bench_usage_overview_and_summary() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::runtime::BridgeCore::for_tests_on_disk(dir.path(), true);
        let db_path = core.reads.path().expect("file-backed db").to_path_buf();
        let today = Utc::now().date_naive();
        seed_bench_usage_store(&core, today);

        let external = Connection::open(&db_path).unwrap();
        let req_30d = UsageSummaryRequest {
            since_day: (today - Duration::days(29)).to_string(),
            until_day: today.to_string(),
            resolution: UsageResolution::Day,
            time_zone: Some("UTC".into()),
            workspace_id: None,
            include_imported: true,
            include_dashboard: false,
            since_time: None,
            until_time: None,
        };
        let req_1d = UsageSummaryRequest {
            since_day: today.to_string(),
            until_day: today.to_string(),
            ..req_30d.clone()
        };

        let mut t_30d = Vec::new();
        for _ in 0..7 {
            let start = Instant::now();
            let summary = with_reader(&core, |db| usage_summary::summarize(db, &req_30d)).unwrap();
            t_30d.push(start.elapsed().as_secs_f64() * 1000.0);
            assert!(!summary.buckets.is_empty());
        }
        t_30d.sort_by(|a, b| a.total_cmp(b));
        println!("BENCH summarize_30d: median={:.2}ms samples={t_30d:.2?}", t_30d[t_30d.len() / 2]);

        let mut t_1d = Vec::new();
        for _ in 0..7 {
            let start = Instant::now();
            let summary = with_reader(&core, |db| usage_summary::summarize(db, &req_1d)).unwrap();
            t_1d.push(start.elapsed().as_secs_f64() * 1000.0);
            assert!(!summary.buckets.is_empty());
        }
        t_1d.sort_by(|a, b| a.total_cmp(b));
        println!("BENCH summarize_1d: median={:.2}ms samples={t_1d:.2?}", t_1d[t_1d.len() / 2]);

        with_reader(&core, |db| provider_snapshots_from(&core, db, Utc::now(), today, chrono_tz::UTC)).unwrap();
        let mut t_poll = Vec::new();
        for i in 0..7usize {
            external.execute(
                "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at)
                 VALUES('bench-unrelated',?1,'{}','2026-09-12T00:00:00Z','2026-09-12T00:00:00Z')",
                [format!("k-{i}")],
            ).unwrap();
            let start = Instant::now();
            let snaps = with_reader(&core, |db| provider_snapshots_from(&core, db, Utc::now(), today, chrono_tz::UTC)).unwrap();
            t_poll.push(start.elapsed().as_secs_f64() * 1000.0);
            assert!(!snaps.providers.is_empty());
        }
        t_poll.sort_by(|a, b| a.total_cmp(b));
        println!("BENCH provider_snapshots_after_unrelated_write: median={:.2}ms samples={t_poll:.2?}", t_poll[t_poll.len() / 2]);

        let mut t_wf = Vec::new();
        for i in 0..7usize {
            external.execute(
                "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at)
                 VALUES('bench-wf',?1,'{}','2026-09-12T00:00:00Z','2026-09-12T00:00:00Z')",
                [format!("wf-{i}")],
            ).unwrap();
            let start = Instant::now();
            let verdict = crate::workflow_run::quota_for_cached_provider(&core, "claude", 25);
            t_wf.push(start.elapsed().as_secs_f64() * 1000.0);
            std::hint::black_box(verdict);
        }
        t_wf.sort_by(|a, b| a.total_cmp(b));
        println!("BENCH workflow_quota_check: median={:.2}ms samples={t_wf:.2?}", t_wf[t_wf.len() / 2]);
    }
}

/// Account connection changes invalidate both the old identity and refresh gate.
pub fn invalidate_opencode(core: &BridgeCore) -> Result<(), BridgeError> {
    with_opencode_auth_change(core, || Ok(()))
}

/// Exclude quota refresh during auth mutation. Clear first: OpenCode may save
/// successfully and then fail catalog discovery, so even a failed result can
/// mean the old account is no longer authoritative.
pub(crate) fn with_opencode_auth_change<T>(
    core: &BridgeCore,
    change: impl FnOnce() -> Result<T, BridgeError>,
) -> Result<T, BridgeError> {
    let mut last = core.usage_overview.providers[2]
        .lock()
        .map_err(|_| BridgeError::Invalid("OpenCode refresh unavailable".into()))?;
    core.db.lock().unwrap().execute(
        "DELETE FROM configuration_entries WHERE kind='usage_overview' AND id='opencode'",
        [],
    )?;
    *last = ProviderRefreshState::default();
    change()
}
