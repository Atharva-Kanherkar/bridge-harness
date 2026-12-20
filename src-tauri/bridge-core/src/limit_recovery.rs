use crate::{
    adapters::{AdapterRegistry, StartRequest},
    delegation::WriteMode,
    harness_lifecycle::LaunchPlan,
    model::{AdapterDescriptor, CapabilityTier, SandboxMode},
    provider_limit::LimitKind,
    BridgeError,
};
use bridge_protocol::messages::{
    self as wire, Effort, LimitRecoveryMode, LimitRecoverySettings, LimitRecoveryState,
    LimitRecoveryTarget, LimitRecoveryView,
};
use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use std::collections::BTreeMap;
use std::sync::PoisonError;

const SETTINGS_KIND: &str = "limit_recovery_settings";
const SETTINGS_ID: &str = "global";

pub const RESET_GRACE: Duration = Duration::seconds(90);

pub const MAX_ATTEMPTS: u32 = 6;
pub const STREAK_WINDOW: Duration = Duration::hours(12);

pub const FIRST_PROBE: Duration = Duration::minutes(15);
pub const MAX_PROBE: Duration = Duration::hours(2);

pub const CATCH_UP: Duration = Duration::hours(12);

pub const TRANSIENT_RETRY_WINDOW: Duration = Duration::minutes(2);

pub const CONTINUE_PROMPT: &str = "Your previous turn stopped because the provider's usage limit was reached. The limit has cleared, so continue the task from where it stopped. Do not redo work that is already finished.";

pub const CONTINUE_ON_BACKUP_PROMPT: &str = "Your previous turn stopped because the provider's usage limit was reached, so this chat was switched to a backup model. Continue the task from where it stopped. Do not redo work that is already finished.";

pub const CONTINUE_ON_FAILOVER_PROMPT: &str = "Your previous turn stopped because the active provider reached its usage or rate limit, so Bridge automatically failed this chat over to an alternate harness. Continue the active task from where it stopped using the carried conversation context and workspace files. Do not redo work that is already finished.";

pub fn load_settings(db: &Connection) -> Result<LimitRecoverySettings, BridgeError> {
    let payload: Option<String> = db
        .query_row(
            "SELECT payload FROM configuration_entries WHERE kind=?1 AND id=?2",
            params![SETTINGS_KIND, SETTINGS_ID],
            |row| row.get(0),
        )
        .optional()?;
    Ok(payload
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default())
}

pub fn save_settings(
    db: &Connection,
    settings: &LimitRecoverySettings,
    known_harness: impl Fn(&str) -> bool,
) -> Result<LimitRecoverySettings, BridgeError> {
    let normalized = normalize_settings(settings, known_harness)?;
    db.execute(
        "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?4) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",
        params![
            SETTINGS_KIND,
            SETTINGS_ID,
            serde_json::to_string(&normalized).map_err(|error| BridgeError::Invalid(error.to_string()))?,
            Utc::now().to_rfc3339()
        ],
    )?;
    load_settings(db)
}

fn normalize_settings(
    settings: &LimitRecoverySettings,
    known_harness: impl Fn(&str) -> bool,
) -> Result<LimitRecoverySettings, BridgeError> {
    let backup = match &settings.backup {
        None => None,
        Some(target) => {
            let harness = target.harness.trim().to_ascii_lowercase();
            if harness.is_empty() {
                None
            } else {
                if !known_harness(&harness) {
                    return Err(BridgeError::Invalid(format!("Unknown backup harness `{}`", target.harness)));
                }
                Some(LimitRecoveryTarget {
                    harness,
                    model: target.model.as_deref().map(str::trim).filter(|model| !model.is_empty()).map(str::to_owned),
                    effort: target.effort,
                })
            }
        }
    };
    if settings.mode == LimitRecoveryMode::Backup && backup.is_none() {
        return Err(BridgeError::Invalid("Choose a backup model before turning on Switch to a backup model".into()));
    }
    Ok(LimitRecoverySettings { mode: settings.mode, backup })
}

pub fn install_store(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS limit_recoveries (
            session_id TEXT PRIMARY KEY,
            mode TEXT NOT NULL,
            state TEXT NOT NULL,
            signal TEXT NOT NULL,
            reset_at TEXT,
            due_at TEXT NOT NULL,
            from_harness TEXT NOT NULL,
            from_model TEXT,
            from_effort TEXT,
            target_harness TEXT NOT NULL,
            target_model TEXT,
            target_effort TEXT,
            switches_model INTEGER NOT NULL,
            attempts INTEGER NOT NULL,
            outcome TEXT,
            observed_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS limit_recoveries_due ON limit_recoveries(state, due_at);",
    )?;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Selection {
    pub harness: String,
    pub model: Option<String>,
    pub effort: Option<String>,
}

impl Selection {
    fn same_model(&self, other: &Selection) -> bool {
        self.harness == other.harness && self.model == other.model
    }

    fn from_target(target: &LimitRecoveryTarget) -> Selection {
        Selection {
            harness: target.harness.clone(),
            model: target.model.clone(),
            effort: target.effort.map(effort_name).map(str::to_owned),
        }
    }

    fn to_target(&self) -> LimitRecoveryTarget {
        LimitRecoveryTarget {
            harness: self.harness.clone(),
            model: self.model.clone(),
            effort: self.effort.as_deref().and_then(effort_from_name),
        }
    }
}

fn effort_name(effort: Effort) -> &'static str {
    match effort {
        Effort::Low => "low",
        Effort::Medium => "medium",
        Effort::High => "high",
        Effort::Xhigh => "xhigh",
    }
}

fn effort_from_name(name: &str) -> Option<Effort> {
    Some(match name {
        "low" => Effort::Low,
        "medium" => Effort::Medium,
        "high" => Effort::High,
        "xhigh" => Effort::Xhigh,
        _ => return None,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recovery {
    pub session_id: String,
    pub mode: LimitRecoveryMode,
    pub state: LimitRecoveryState,
    pub signal: String,
    pub reset_at: Option<DateTime<Utc>>,
    pub due_at: DateTime<Utc>,
    pub from: Selection,
    pub target: Selection,
    pub switches_model: bool,
    pub attempts: u32,
    pub outcome: Option<String>,
    pub observed_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

fn mode_name(mode: LimitRecoveryMode) -> &'static str {
    match mode {
        LimitRecoveryMode::Off => "off",
        LimitRecoveryMode::Resume => "resume",
        LimitRecoveryMode::Backup => "backup",
        LimitRecoveryMode::Failover => "failover",
    }
}

fn mode_from_name(name: &str) -> LimitRecoveryMode {
    match name {
        "resume" => LimitRecoveryMode::Resume,
        "backup" => LimitRecoveryMode::Backup,
        "failover" => LimitRecoveryMode::Failover,
        _ => LimitRecoveryMode::Off,
    }
}

fn state_name(state: LimitRecoveryState) -> &'static str {
    match state {
        LimitRecoveryState::Pending => "pending",
        LimitRecoveryState::Acting => "acting",
        LimitRecoveryState::Done => "done",
        LimitRecoveryState::Cancelled => "cancelled",
        LimitRecoveryState::GaveUp => "gave_up",
        LimitRecoveryState::Expired => "expired",
        LimitRecoveryState::Failed => "failed",
        LimitRecoveryState::Paused => "paused",
    }
}

fn state_from_name(name: &str) -> LimitRecoveryState {
    match name {
        "pending" => LimitRecoveryState::Pending,
        "acting" => LimitRecoveryState::Acting,
        "done" => LimitRecoveryState::Done,
        "cancelled" => LimitRecoveryState::Cancelled,
        "gave_up" => LimitRecoveryState::GaveUp,
        "expired" => LimitRecoveryState::Expired,
        "paused" => LimitRecoveryState::Paused,
        _ => LimitRecoveryState::Failed,
    }
}

fn parse_time(text: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(text)
        .map(|time| time.with_timezone(&Utc))
        .unwrap_or(DateTime::<Utc>::MIN_UTC)
}

const COLUMNS: &str = "session_id,mode,state,signal,reset_at,due_at,from_harness,from_model,from_effort,target_harness,target_model,target_effort,switches_model,attempts,outcome,observed_at,updated_at";

fn read_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Recovery> {
    Ok(Recovery {
        session_id: row.get(0)?,
        mode: mode_from_name(&row.get::<_, String>(1)?),
        state: state_from_name(&row.get::<_, String>(2)?),
        signal: row.get(3)?,
        reset_at: row.get::<_, Option<String>>(4)?.map(|text| parse_time(&text)),
        due_at: parse_time(&row.get::<_, String>(5)?),
        from: Selection { harness: row.get(6)?, model: row.get(7)?, effort: row.get(8)? },
        target: Selection { harness: row.get(9)?, model: row.get(10)?, effort: row.get(11)? },
        switches_model: row.get(12)?,
        attempts: row.get(13)?,
        outcome: row.get(14)?,
        observed_at: parse_time(&row.get::<_, String>(15)?),
        updated_at: parse_time(&row.get::<_, String>(16)?),
    })
}

pub fn get(db: &Connection, session_id: &str) -> Result<Option<Recovery>, BridgeError> {
    Ok(db
        .query_row(
            &format!("SELECT {COLUMNS} FROM limit_recoveries WHERE session_id=?1"),
            [session_id],
            read_row,
        )
        .optional()?)
}

fn upsert(db: &Connection, row: &Recovery) -> Result<(), BridgeError> {
    db.execute(
        &format!(
            "INSERT INTO limit_recoveries({COLUMNS}) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)
             ON CONFLICT(session_id) DO UPDATE SET mode=excluded.mode,state=excluded.state,signal=excluded.signal,
               reset_at=excluded.reset_at,due_at=excluded.due_at,from_harness=excluded.from_harness,
               from_model=excluded.from_model,from_effort=excluded.from_effort,target_harness=excluded.target_harness,
               target_model=excluded.target_model,target_effort=excluded.target_effort,
               switches_model=excluded.switches_model,attempts=excluded.attempts,outcome=excluded.outcome,
               observed_at=excluded.observed_at,updated_at=excluded.updated_at"
        ),
        params![
            row.session_id,
            mode_name(row.mode),
            state_name(row.state),
            row.signal,
            row.reset_at.map(|time| time.to_rfc3339()),
            row.due_at.to_rfc3339(),
            row.from.harness,
            row.from.model,
            row.from.effort,
            row.target.harness,
            row.target.model,
            row.target.effort,
            row.switches_model,
            row.attempts,
            row.outcome,
            row.observed_at.to_rfc3339(),
            row.updated_at.to_rfc3339(),
        ],
    )?;
    Ok(())
}

fn transition(
    db: &Connection,
    session_id: &str,
    from: &[LimitRecoveryState],
    to: LimitRecoveryState,
    outcome: Option<&str>,
    now: DateTime<Utc>,
) -> Result<bool, BridgeError> {
    let from: Vec<&str> = from.iter().map(|state| state_name(*state)).collect();
    let placeholders = (0..from.len()).map(|index| format!("?{}", index + 5)).collect::<Vec<_>>().join(",");
    let sql = format!(
        "UPDATE limit_recoveries SET state=?2,outcome=COALESCE(?3,outcome),updated_at=?4
         WHERE session_id=?1 AND state IN ({placeholders})"
    );
    let mut values: Vec<Box<dyn rusqlite::ToSql>> = vec![
        Box::new(session_id.to_owned()),
        Box::new(state_name(to)),
        Box::new(outcome.map(str::to_owned)),
        Box::new(now.to_rfc3339()),
    ];
    for state in from {
        values.push(Box::new(state));
    }
    let changed = db.execute(&sql, rusqlite::params_from_iter(values.iter().map(|value| value.as_ref())))?;
    Ok(changed == 1)
}

pub fn view(row: &Recovery) -> LimitRecoveryView {
    LimitRecoveryView {
        session_id: row.session_id.clone(),
        mode: row.mode,
        state: row.state,
        signal: row.signal.clone(),
        reset_at: row.reset_at.map(|time| time.to_rfc3339()),
        due_at: row.due_at.to_rfc3339(),
        from: Some(row.from.to_target()),
        target: row.target.to_target(),
        switches_model: row.switches_model,
        attempts: row.attempts,
        outcome: row.outcome.clone(),
        updated_at: row.updated_at.to_rfc3339(),
    }
}

pub fn status(db: &Connection, session_id: &str) -> Result<wire::LimitRecoveryStatus, BridgeError> {
    Ok(wire::LimitRecoveryStatus { recovery: get(db, session_id)?.as_ref().map(view) })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FallbackModelOption {
    pub id: String,
    pub tier: CapabilityTier,
    pub default_for_tier: bool,
    pub available: bool,
    pub compatible: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FallbackCandidate {
    pub harness: String,
    pub label: String,
    pub available: bool,
    pub enabled: bool,
    pub access_compatible: bool,
    pub cooled_down_until: Option<DateTime<Utc>>,
    pub default_model: Option<String>,
    pub models: Vec<FallbackModelOption>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RoutingConstraints {
    pub pinned_harness: Option<String>,
    pub pinned_model: Option<String>,
    pub excluded_harnesses: Vec<String>,
    pub excluded_models: Vec<String>,
    pub preferred_harness: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IneligibleReason {
    SameAsExhausted,
    PinnedElsewhere(String),
    UserExcluded,
    Unavailable,
    Disabled,
    AccessIncompatible,
    CooledDown(DateTime<Utc>),
    NoEligibleModel,
    LaunchRefused(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FallbackSelection {
    Selected {
        target: Selection,
        reason: String,
    },
    NoneAvailable {
        explanation: String,
        excluded: Vec<(String, IneligibleReason)>,
    },
}

fn tier_rank(tier: CapabilityTier) -> u8 {
    match tier {
        CapabilityTier::Fast => 0,
        CapabilityTier::Standard => 1,
        CapabilityTier::Strong => 2,
    }
}

fn harness_rank(harness: &str) -> u8 {
    match harness.to_ascii_lowercase().as_str() {
        "codex" => 0,
        "claude" => 1,
        "opencode" => 2,
        "pi" => 3,
        "cursor" => 4,
        "grok" => 5,
        _ => 6,
    }
}

fn model_excluded(harness: &str, model_id: &str, excluded_models: &[String]) -> bool {
    let qualified = format!("{harness}:{model_id}");
    excluded_models
        .iter()
        .any(|entry| entry.eq_ignore_ascii_case(model_id) || entry.eq_ignore_ascii_case(&qualified))
}

struct PickedModel {
    model: Option<String>,
    effort: Option<String>,
    meets_floor: bool,
}

fn pick_model_without_catalog(
    candidate: &FallbackCandidate,
    preferred_on_harness: Option<&Selection>,
    constraints: &RoutingConstraints,
) -> Option<PickedModel> {
    if constraints.pinned_model.is_some() {
        return None;
    }
    let (model, effort) = match preferred_on_harness {
        Some(preferred) => (
            preferred.model.clone().or_else(|| candidate.default_model.clone()),
            preferred.effort.clone(),
        ),
        None => (candidate.default_model.clone(), None),
    };
    if model
        .as_deref()
        .is_some_and(|id| model_excluded(&candidate.harness, id, &constraints.excluded_models))
    {
        return None;
    }
    Some(PickedModel { model, effort, meets_floor: true })
}

fn model_rank_key(
    candidate: &FallbackCandidate,
    current_tier: Option<CapabilityTier>,
    model: &FallbackModelOption,
) -> (u8, u8, bool, bool, u8, String) {
    let not_harness_default = candidate
        .default_model
        .as_deref()
        .is_none_or(|default| !model.id.eq_ignore_ascii_case(default));
    let not_tier_default = !model.default_for_tier;
    match current_tier {
        Some(wanted) => {
            let wanted_rank = tier_rank(wanted);
            let rank = tier_rank(model.tier);
            let bucket = if rank == wanted_rank {
                0u8
            } else if rank > wanted_rank {
                1u8
            } else {
                2u8
            };
            (bucket, rank.abs_diff(wanted_rank), not_tier_default, not_harness_default, 2u8 - rank, model.id.clone())
        }
        None => {
            let inv_tier = 2u8 - tier_rank(model.tier);
            (0u8, u8::from(not_harness_default), not_tier_default, false, inv_tier, model.id.clone())
        }
    }
}

fn pick_model_for_candidate(
    candidate: &FallbackCandidate,
    current_tier: Option<CapabilityTier>,
    preferred_backup: Option<&Selection>,
    constraints: &RoutingConstraints,
) -> Option<PickedModel> {
    let preferred_on_harness = preferred_backup
        .filter(|target| target.harness.eq_ignore_ascii_case(&candidate.harness));

    if candidate.models.is_empty() {
        return pick_model_without_catalog(candidate, preferred_on_harness, constraints);
    }

    let eligible: Vec<&FallbackModelOption> = candidate
        .models
        .iter()
        .filter(|model| {
            model.available
                && model.compatible
                && !model_excluded(&candidate.harness, &model.id, &constraints.excluded_models)
                && constraints
                    .pinned_model
                    .as_deref()
                    .is_none_or(|pin| model.id.eq_ignore_ascii_case(pin))
        })
        .collect();
    if eligible.is_empty() {
        return None;
    }

    if let Some(preferred) = preferred_on_harness {
        if let Some(wanted) = preferred.model.as_deref() {
            if let Some(matched) = eligible
                .iter()
                .find(|model| model.id.eq_ignore_ascii_case(wanted))
            {
                let meets_floor = current_tier
                    .is_none_or(|floor| tier_rank(matched.tier) >= tier_rank(floor));
                return Some(PickedModel {
                    model: Some(matched.id.clone()),
                    effort: preferred.effort.clone(),
                    meets_floor,
                });
            }
        }
    }

    let best = eligible
        .iter()
        .min_by(|left, right| {
            model_rank_key(candidate, current_tier, left)
                .cmp(&model_rank_key(candidate, current_tier, right))
        })
        .copied()?;
    let meets_floor = current_tier.is_none_or(|floor| tier_rank(best.tier) >= tier_rank(floor));
    let effort = preferred_on_harness.and_then(|preferred| preferred.effort.clone());
    Some(PickedModel {
        model: Some(best.id.clone()),
        effort,
        meets_floor,
    })
}

fn summarize_no_fallback(
    current_harness: &str,
    excluded: &[(String, IneligibleReason)],
    constraints: &RoutingConstraints,
) -> String {
    let others: Vec<&(String, IneligibleReason)> = excluded
        .iter()
        .filter(|(_, reason)| !matches!(reason, IneligibleReason::SameAsExhausted))
        .collect();
    if others.is_empty() {
        return format!(
            "No alternate harness is installed besides {current_harness}. Install or enable another harness in Settings, or wait for the limit to reset."
        );
    }
    let refused: Vec<String> = others
        .iter()
        .filter_map(|(harness, reason)| match reason {
            IneligibleReason::LaunchRefused(why) => Some(format!("{harness}: {why}")),
            _ => None,
        })
        .collect();
    let refusals = if refused.is_empty() {
        String::new()
    } else {
        format!(" Could not take this chat: {}.", refused.join("; "))
    };
    let cooled: Vec<DateTime<Utc>> = others
        .iter()
        .filter_map(|(_, reason)| match reason {
            IneligibleReason::CooledDown(until) => Some(*until),
            _ => None,
        })
        .collect();
    if !cooled.is_empty() && cooled.len() == others.len() {
        return "Every alternate harness is also at its usage limit right now. Wait for a limit to reset, or switch models manually.".to_owned();
    }
    if let Some(pin) = constraints.pinned_harness.as_deref() {
        return format!(
            "Workspace routing is pinned to {pin}, which is unavailable for failover right now.{refusals} Unpin it in Routing settings, enable {pin}, or wait for the limit to reset."
        );
    }
    if others
        .iter()
        .all(|(_, reason)| matches!(reason, IneligibleReason::UserExcluded | IneligibleReason::NoEligibleModel))
    {
        return "All alternate harnesses are excluded by your routing settings. Update Routing exclusions, switch models manually, or wait for the limit to reset.".to_owned();
    }
    if others
        .iter()
        .all(|(_, reason)| matches!(reason, IneligibleReason::AccessIncompatible))
    {
        return "No alternate harness supports this chat's access level. Switch models manually, adjust access settings, or wait for the limit to reset.".to_owned();
    }
    if others
        .iter()
        .all(|(_, reason)| matches!(reason, IneligibleReason::Unavailable | IneligibleReason::Disabled))
    {
        return "No alternate harness is installed and enabled. Enable or sign in to another harness in Settings, or wait for the limit to reset.".to_owned();
    }
    if refused.len() == others.len() {
        return format!(
            "No alternate harness could take this chat ({}). Switch models manually, adjust access settings, or wait for the limit to reset.",
            refused.join("; ")
        );
    }
    format!("No eligible alternate harness is available right now (others are unavailable, disabled, excluded by routing, or at their limit).{refusals} Enable another harness in Settings, switch models manually, or wait for the limit to reset.")
}

fn candidate_ineligible_reason(
    candidate: &FallbackCandidate,
    current_harness: &str,
    constraints: &RoutingConstraints,
    now: DateTime<Utc>,
) -> Option<IneligibleReason> {
    if candidate.harness.eq_ignore_ascii_case(current_harness) {
        return Some(IneligibleReason::SameAsExhausted);
    }
    if let Some(pin) = constraints
        .pinned_harness
        .as_deref()
        .filter(|pin| !candidate.harness.eq_ignore_ascii_case(pin))
    {
        return Some(IneligibleReason::PinnedElsewhere(pin.to_owned()));
    }
    if constraints
        .excluded_harnesses
        .iter()
        .any(|item| item.eq_ignore_ascii_case(&candidate.harness))
    {
        return Some(IneligibleReason::UserExcluded);
    }
    if !candidate.available {
        return Some(IneligibleReason::Unavailable);
    }
    if !candidate.enabled {
        return Some(IneligibleReason::Disabled);
    }
    if !candidate.access_compatible {
        return Some(IneligibleReason::AccessIncompatible);
    }
    candidate
        .cooled_down_until
        .filter(|until| *until > now)
        .map(IneligibleReason::CooledDown)
}

pub fn select_fallback(
    current: &Selection,
    current_tier: Option<CapabilityTier>,
    preferred_backup: Option<&Selection>,
    candidates: &[FallbackCandidate],
    constraints: &RoutingConstraints,
    now: DateTime<Utc>,
) -> FallbackSelection {
    select_fallback_checked(current, current_tier, preferred_backup, candidates, constraints, now, &mut |_| Ok(()))
}

pub fn select_fallback_checked(
    current: &Selection,
    current_tier: Option<CapabilityTier>,
    preferred_backup: Option<&Selection>,
    candidates: &[FallbackCandidate],
    constraints: &RoutingConstraints,
    now: DateTime<Utc>,
    check: &mut dyn FnMut(&Selection) -> Result<(), String>,
) -> FallbackSelection {
    let (ranked, mut excluded) =
        match ranked_fallbacks(current, current_tier, preferred_backup, candidates, constraints, now) {
            Ok(ranked) => ranked,
            Err(paused) => return paused,
        };
    for (target, reason) in ranked {
        match check(&target) {
            Ok(()) => return FallbackSelection::Selected { target, reason },
            Err(refusal) => excluded.push((target.harness, IneligibleReason::LaunchRefused(refusal))),
        }
    }
    FallbackSelection::NoneAvailable {
        explanation: summarize_no_fallback(&current.harness, &excluded, constraints),
        excluded,
    }
}

type RankedFallbacks = (Vec<(Selection, String)>, Vec<(String, IneligibleReason)>);

fn ranked_fallbacks(
    current: &Selection,
    current_tier: Option<CapabilityTier>,
    preferred_backup: Option<&Selection>,
    candidates: &[FallbackCandidate],
    constraints: &RoutingConstraints,
    now: DateTime<Utc>,
) -> Result<RankedFallbacks, FallbackSelection> {
    if let Some(pin) = constraints
        .pinned_harness
        .as_deref()
        .filter(|pin| pin.eq_ignore_ascii_case(&current.harness))
    {
        let excluded = candidates
            .iter()
            .map(|candidate| {
                let reason = if candidate.harness.eq_ignore_ascii_case(&current.harness) {
                    IneligibleReason::SameAsExhausted
                } else {
                    IneligibleReason::PinnedElsewhere(pin.to_owned())
                };
                (candidate.harness.clone(), reason)
            })
            .collect();
        return Err(FallbackSelection::NoneAvailable {
            explanation: format!(
                "Workspace routing is pinned to {pin}. Unpin it in Routing settings, switch models manually, or wait for the limit to reset."
            ),
            excluded,
        });
    }

    let mut excluded = Vec::new();
    let mut eligible: Vec<((bool, bool, bool, u8, String), Selection, String)> = Vec::new();

    for candidate in candidates {
        if let Some(reason) = candidate_ineligible_reason(candidate, &current.harness, constraints, now) {
            excluded.push((candidate.harness.clone(), reason));
            continue;
        }
        let Some(PickedModel { model, effort, meets_floor }) =
            pick_model_for_candidate(candidate, current_tier, preferred_backup, constraints)
        else {
            excluded.push((candidate.harness.clone(), IneligibleReason::NoEligibleModel));
            continue;
        };

        let is_preferred_backup = preferred_backup
            .is_some_and(|backup| backup.harness.eq_ignore_ascii_case(&candidate.harness));
        let is_workspace_default = constraints
            .preferred_harness
            .as_deref()
            .is_some_and(|default| default.eq_ignore_ascii_case(&candidate.harness));
        let reason = if is_preferred_backup {
            format!("selected preferred fallback {}", candidate.label)
        } else if is_workspace_default {
            format!("selected workspace default fallback {}", candidate.label)
        } else {
            format!("selected eligible alternate harness {}", candidate.label)
        };
        eligible.push((
            (
                !is_preferred_backup,
                !is_workspace_default,
                !meets_floor,
                harness_rank(&candidate.harness),
                candidate.harness.to_ascii_lowercase(),
            ),
            Selection { harness: candidate.harness.clone(), model, effort },
            reason,
        ));
    }

    eligible.sort_by(|left, right| left.0.cmp(&right.0));
    let ranked = eligible.into_iter().map(|(_, target, reason)| (target, reason)).collect();
    Ok((ranked, excluded))
}

pub fn check_explicit_target(
    current: &Selection,
    target: &Selection,
    candidates: &[FallbackCandidate],
    constraints: &RoutingConstraints,
    now: DateTime<Utc>,
) -> Result<(), String> {
    let cross_harness = !target.harness.eq_ignore_ascii_case(&current.harness);
    if let Some(pin) = constraints
        .pinned_harness
        .as_deref()
        .filter(|pin| !target.harness.eq_ignore_ascii_case(pin))
    {
        return Err(format!(
            "Workspace routing is pinned to {pin}, so Bridge did not switch to your backup {}. Unpin routing, choose a backup on {pin}, or wait for the limit to reset.",
            target.harness
        ));
    }
    if constraints
        .excluded_harnesses
        .iter()
        .any(|item| item.eq_ignore_ascii_case(&target.harness))
    {
        return Err(format!(
            "Your backup harness {} is excluded by workspace routing settings. Update Routing settings or choose a different backup model.",
            target.harness
        ));
    }
    let Some(candidate) = candidates
        .iter()
        .find(|candidate| candidate.harness.eq_ignore_ascii_case(&target.harness))
    else {
        return Err(format!(
            "Your backup harness {} is not installed. Choose another backup model in Settings or wait for the limit to reset.",
            target.harness
        ));
    };
    if !candidate.available {
        return Err(format!(
            "Your backup harness {} is currently unavailable. Sign in or install it in Settings, or choose another backup model.",
            candidate.label
        ));
    }
    if !candidate.enabled {
        return Err(format!(
            "Your backup harness {} is disabled in Settings. Enable it or choose another backup model.",
            candidate.label
        ));
    }
    if !candidate.access_compatible {
        return Err(format!(
            "Your backup harness {} does not support this chat's access level. Switch models manually or choose another backup.",
            candidate.label
        ));
    }
    if cross_harness && candidate.cooled_down_until.is_some_and(|until| until > now) {
        return Err(format!(
            "Your backup harness {} is also at its usage limit right now. Wait for a limit to reset or switch models manually.",
            candidate.label
        ));
    }
    if let Some(model_id) = target.model.as_deref() {
        if model_excluded(&candidate.harness, model_id, &constraints.excluded_models) {
            return Err(format!(
                "Your backup model {model_id} is excluded by workspace routing settings. Update Routing settings or choose another backup."
            ));
        }
        if !candidate.models.is_empty()
            && !candidate
                .models
                .iter()
                .any(|model| model.id.eq_ignore_ascii_case(model_id) && model.available && model.compatible)
        {
            return Err(format!(
                "Your backup model {model_id} is unavailable on {}. Choose another backup model in Settings.",
                candidate.label
            ));
        }
    }
    Ok(())
}

pub fn candidates_from_descriptors(
    db: &Connection,
    descriptors: &[AdapterDescriptor],
    session_id: &str,
    now: DateTime<Utc>,
) -> Vec<FallbackCandidate> {
    let cooldowns: BTreeMap<String, DateTime<Utc>> =
        crate::learning_router::active_harness_cooldowns(db, now).unwrap_or_default();
    let session_access = crate::chat_defaults::snapshot(db, session_id)
        .ok()
        .flatten()
        .map(|stored| stored.settings.access);

    descriptors
        .iter()
        .map(|descriptor| {
            let enabled = crate::agent_config::is_harness_enabled(db, &descriptor.id);
            let access_compatible = match session_access {
                Some(access) => {
                    crate::chat_defaults::validate_access(&descriptor.id, access, descriptors).is_ok()
                }
                None => true,
            };
            FallbackCandidate {
                harness: descriptor.id.clone(),
                label: descriptor.label.clone(),
                available: descriptor.available,
                enabled,
                access_compatible,
                cooled_down_until: cooldowns.get(&descriptor.id.to_ascii_lowercase()).copied(),
                default_model: descriptor.default_model.clone(),
                models: descriptor
                    .models
                    .iter()
                    .map(|model| FallbackModelOption {
                        id: model.id.clone(),
                        tier: model.tier,
                        default_for_tier: model.default_for_tier,
                        available: model.available,
                        compatible: model.compatible,
                    })
                    .collect(),
            }
        })
        .collect()
}

pub fn routing_constraints_for_session(db: &Connection, session_id: &str) -> RoutingConstraints {
    let workspace_id: Option<String> = db
        .query_row(
            "SELECT workspace_id FROM sessions WHERE id=?1",
            [session_id],
            |row| row.get(0),
        )
        .ok()
        .flatten();
    let Some(workspace_id) = workspace_id.filter(|id| !id.trim().is_empty()) else {
        return RoutingConstraints::default();
    };
    let preferences = crate::learning_router::load_preferences(db, &workspace_id).unwrap_or_default();
    let preferred_harness = crate::worker_settings::load(db, &workspace_id)
        .ok()
        .and_then(|settings| settings.default_harness);
    RoutingConstraints {
        pinned_harness: preferences.pinned_harness,
        pinned_model: preferences.pinned_model,
        excluded_harnesses: preferences.excluded_harnesses,
        excluded_models: preferences.excluded_models,
        preferred_harness,
    }
}

fn current_model_tier(descriptors: &[AdapterDescriptor], current: &Selection) -> Option<CapabilityTier> {
    let descriptor = descriptors
        .iter()
        .find(|adapter| adapter.id.eq_ignore_ascii_case(&current.harness))?;
    let model_id = current
        .model
        .as_deref()
        .or(descriptor.default_model.as_deref())?;
    descriptor
        .models
        .iter()
        .find(|model| model.id.eq_ignore_ascii_case(model_id))
        .map(|model| model.tier)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    Ignore(&'static str),
    Schedule {
        due_at: DateTime<Utc>,
        target: Selection,
        switches_model: bool,
        attempts: u32,
    },
    Pause { reason: String },
    GiveUp { attempts: u32 },
}

pub fn plan(
    settings: &LimitRecoverySettings,
    kind: LimitKind,
    reset_at: Option<DateTime<Utc>>,
    current: &Selection,
    prior: Option<&Recovery>,
    now: DateTime<Utc>,
) -> Decision {
    plan_with_fallback(
        settings,
        kind,
        reset_at,
        current,
        None,
        &[],
        &RoutingConstraints::default(),
        prior,
        now,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn plan_with_fallback(
    settings: &LimitRecoverySettings,
    kind: LimitKind,
    reset_at: Option<DateTime<Utc>>,
    current: &Selection,
    current_tier: Option<CapabilityTier>,
    candidates: &[FallbackCandidate],
    constraints: &RoutingConstraints,
    prior: Option<&Recovery>,
    now: DateTime<Utc>,
) -> Decision {
    plan_with_fallback_checked(
        settings,
        kind,
        reset_at,
        current,
        current_tier,
        candidates,
        constraints,
        prior,
        now,
        &mut |_| Ok(()),
    )
}

#[allow(clippy::too_many_arguments)]
pub fn plan_with_fallback_checked(
    settings: &LimitRecoverySettings,
    kind: LimitKind,
    reset_at: Option<DateTime<Utc>>,
    current: &Selection,
    current_tier: Option<CapabilityTier>,
    candidates: &[FallbackCandidate],
    constraints: &RoutingConstraints,
    prior: Option<&Recovery>,
    now: DateTime<Utc>,
    check: &mut dyn FnMut(&Selection) -> Result<(), String>,
) -> Decision {
    if settings.mode == LimitRecoveryMode::Off {
        return Decision::Ignore("off");
    }
    if kind == LimitKind::Capacity {
        return Decision::Ignore("capacity");
    }
    let streak = prior
        .filter(|row| row.state == LimitRecoveryState::Done && now - row.updated_at <= STREAK_WINDOW)
        .map_or(0, |row| row.attempts);
    let attempts = streak.saturating_add(1);
    if attempts > MAX_ATTEMPTS {
        return Decision::GiveUp { attempts: streak };
    }
    if settings.mode == LimitRecoveryMode::Failover {
        let preferred_backup = settings.backup.as_ref().map(Selection::from_target);
        return match select_fallback_checked(
            current,
            current_tier,
            preferred_backup.as_ref(),
            candidates,
            constraints,
            now,
            check,
        ) {
            FallbackSelection::Selected { target, .. } => {
                Decision::Schedule { due_at: now, target, switches_model: true, attempts }
            }
            FallbackSelection::NoneAvailable { explanation, .. } => {
                Decision::Pause { reason: explanation }
            }
        };
    }
    if settings.mode == LimitRecoveryMode::Backup {
        if let Some(backup) = settings.backup.as_ref().map(Selection::from_target) {
            if !backup.same_model(current) {
                if !candidates.is_empty() {
                    if let Err(reason) = check_explicit_target(current, &backup, candidates, constraints, now) {
                        return Decision::Pause { reason };
                    }
                }
                return Decision::Schedule { due_at: now, target: backup, switches_model: true, attempts };
            }
        }
    }
    let due_at = match reset_at {
        Some(reset) if reset > now => reset + RESET_GRACE,
        _ => now + probe_delay(attempts),
    };
    Decision::Schedule { due_at, target: current.clone(), switches_model: false, attempts }
}

pub fn probe_delay(attempts: u32) -> Duration {
    let doublings = attempts.saturating_sub(1).min(16);
    let delay = FIRST_PROBE * 2i32.pow(doublings);
    delay.min(MAX_PROBE)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatFacts {
    pub exists: bool,
    pub archived: bool,
    pub turn_in_flight: bool,
    pub selection: Selection,
}

pub fn guard(row: &Recovery, chat: &ChatFacts, now: DateTime<Utc>) -> Result<(), &'static str> {
    if !chat.exists {
        return Err("the chat was deleted");
    }
    if chat.archived {
        return Err("the chat was archived");
    }
    if now - row.due_at > CATCH_UP {
        return Err("Bridge was closed past the reset");
    }
    if chat.turn_in_flight {
        return Err("the chat is already running");
    }
    if row.switches_model {
        if !chat.selection.same_model(&row.from) && !chat.selection.same_model(&row.target) {
            return Err("the chat's model was changed");
        }
    } else if !chat.selection.same_model(&row.target) {
        return Err("the chat's model was changed");
    }
    Ok(())
}

pub fn observe(
    db: &Connection,
    session_id: &str,
    kind: LimitKind,
    signal: &str,
    reset_at: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> Result<Decision, BridgeError> {
    observe_with_candidates(
        db,
        session_id,
        kind,
        signal,
        reset_at,
        None,
        &[],
        &RoutingConstraints::default(),
        now,
    )
}

pub fn observe_with_descriptors(
    db: &Connection,
    descriptors: &[AdapterDescriptor],
    session_id: &str,
    kind: LimitKind,
    signal: &str,
    reset_at: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> Result<Decision, BridgeError> {
    observe_with_descriptors_checked(db, descriptors, session_id, kind, signal, reset_at, now, &mut |_| Ok(()))
}

#[allow(clippy::too_many_arguments)]
fn observe_with_descriptors_checked(
    db: &Connection,
    descriptors: &[AdapterDescriptor],
    session_id: &str,
    kind: LimitKind,
    signal: &str,
    reset_at: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
    check: &mut dyn FnMut(&Selection) -> Result<(), String>,
) -> Result<Decision, BridgeError> {
    let settings = load_settings(db)?;
    if settings.mode == LimitRecoveryMode::Off {
        return Ok(Decision::Ignore("off"));
    }
    let (_, current_tier, candidates, constraints) = descriptor_inputs(db, descriptors, session_id, now)?;
    observe_with_candidates_checked(
        db,
        session_id,
        kind,
        signal,
        reset_at,
        current_tier,
        &candidates,
        &constraints,
        now,
        check,
    )
}

type DescriptorInputs = (Option<Selection>, Option<CapabilityTier>, Vec<FallbackCandidate>, RoutingConstraints);

fn descriptor_inputs(
    db: &Connection,
    descriptors: &[AdapterDescriptor],
    session_id: &str,
    now: DateTime<Utc>,
) -> Result<DescriptorInputs, BridgeError> {
    let current: Option<Selection> = db
        .query_row(
            "SELECT harness,model,effort FROM sessions WHERE id=?1",
            [session_id],
            |row| Ok(Selection { harness: row.get(0)?, model: row.get(1)?, effort: row.get(2)? }),
        )
        .optional()?;
    let current_tier = current
        .as_ref()
        .and_then(|selection| current_model_tier(descriptors, selection));
    let candidates = candidates_from_descriptors(db, descriptors, session_id, now);
    let constraints = routing_constraints_for_session(db, session_id);
    Ok((current, current_tier, candidates, constraints))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FailoverLaunch {
    pub session_id: String,
    pub cwd: String,
    pub write_mode: Option<WriteMode>,
    pub speed: Option<String>,
}

impl FailoverLaunch {
    pub fn read(db: &Connection, session_id: &str) -> Result<Option<Self>, BridgeError> {
        let Some((cwd, workspace_id, speed)) = db
            .query_row(
                "SELECT cwd,workspace_id,speed FROM sessions WHERE id=?1",
                [session_id],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .optional()?
        else {
            return Ok(None);
        };
        let cwd = match cwd.filter(|value| !value.is_empty()) {
            Some(cwd) => cwd,
            None => workspace_id
                .and_then(|workspace| {
                    db.query_row("SELECT path FROM workspaces WHERE id=?1", [workspace], |row| {
                        row.get::<_, Option<String>>(0)
                    })
                    .ok()
                    .flatten()
                })
                .unwrap_or_default(),
        };
        Ok(Some(Self {
            session_id: session_id.to_owned(),
            cwd,
            write_mode: crate::chat_defaults::root_write_mode(db, session_id)?,
            speed,
        }))
    }

    pub fn sandbox(&self) -> Option<SandboxMode> {
        self.write_mode.map(|mode| match mode {
            WriteMode::ReadOnly => SandboxMode::ReadOnly,
            WriteMode::Shared | WriteMode::Isolated => SandboxMode::WorkspaceWrite,
            WriteMode::Full => SandboxMode::DangerFullAccess,
        })
    }

    fn request<'a>(&'a self, target: &'a Selection) -> StartRequest<'a> {
        StartRequest {
            session_id: Some(&self.session_id),
            cwd: &self.cwd,
            model: target.model.as_deref(),
            effort: target.effort.as_deref(),
            speed: self.speed.as_deref(),
            instructions: None,
            write_mode: self.write_mode,
            read_only_sandbox: None,
            briefing: None,
            interactive: true,
            account: None,
            on_progress: None,
        }
    }
}

pub fn check_candidate(registry: &AdapterRegistry, launch: &FailoverLaunch, target: &Selection) -> Result<(), String> {
    let capabilities = registry
        .host_capabilities(&target.harness)
        .ok_or_else(|| format!("{} is not registered", target.harness))?;
    if let Some(mode) = launch.sandbox().filter(|mode| !capabilities.supports_sandbox(*mode)) {
        return Err(format!("{} cannot enforce this chat's {} access", target.harness, sandbox_name(mode)));
    }
    registry
        .prepare(&target.harness, LaunchPlan::chat(launch.request(target), None))
        .map(|_| ())
        .map_err(|error| error.to_string())
}

fn sandbox_name(mode: SandboxMode) -> &'static str {
    match mode {
        SandboxMode::ReadOnly => "read-only",
        SandboxMode::WorkspaceWrite => "workspace-write",
        SandboxMode::DangerFullAccess => "full",
    }
}

pub fn observe_with_registry(
    db: &crate::runtime::DbLock,
    registry: &AdapterRegistry,
    session_id: &str,
    kind: LimitKind,
    signal: &str,
    reset_at: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> Result<Decision, BridgeError> {
    let descriptors = registry.descriptors();
    let preview = failover_preview(&lock(db), &descriptors, session_id, kind, now)?;
    let mut checked: Vec<(Selection, Result<(), String>)> = Vec::new();
    if let Some((launch, ranked)) = preview {
        for target in ranked {
            let result = check_candidate(registry, &launch, &target);
            let passed = result.is_ok();
            checked.push((target, result));
            if passed {
                break;
            }
        }
    }
    let db = lock(db);
    observe_with_descriptors_checked(&db, &descriptors, session_id, kind, signal, reset_at, now, &mut |target| {
        checked
            .iter()
            .find(|(seen, _)| seen == target)
            .map(|(_, result)| result.clone())
            .unwrap_or_else(|| Err(format!("{} was not checked for this chat", target.harness)))
    })
}

fn failover_preview(
    db: &Connection,
    descriptors: &[AdapterDescriptor],
    session_id: &str,
    kind: LimitKind,
    now: DateTime<Utc>,
) -> Result<Option<(FailoverLaunch, Vec<Selection>)>, BridgeError> {
    let settings = load_settings(db)?;
    if settings.mode != LimitRecoveryMode::Failover || kind != LimitKind::Usage {
        return Ok(None);
    }
    let (Some(current), current_tier, candidates, constraints) = descriptor_inputs(db, descriptors, session_id, now)? else {
        return Ok(None);
    };
    let Some(launch) = FailoverLaunch::read(db, session_id)? else {
        return Ok(None);
    };
    let preferred_backup = settings.backup.as_ref().map(Selection::from_target);
    let ranked = match ranked_fallbacks(&current, current_tier, preferred_backup.as_ref(), &candidates, &constraints, now) {
        Ok((ranked, _)) => ranked.into_iter().map(|(target, _)| target).collect(),
        Err(_) => Vec::new(),
    };
    Ok(Some((launch, ranked)))
}

#[allow(clippy::too_many_arguments)]
fn persist_observation_decision(
    db: &Connection,
    session_id: &str,
    mode: LimitRecoveryMode,
    signal: &str,
    reset_at: Option<DateTime<Utc>>,
    current: &Selection,
    prior: Option<&Recovery>,
    decision: &Decision,
    now: DateTime<Utc>,
) -> Result<(), BridgeError> {
    match decision {
        Decision::Ignore(_) => {}
        Decision::Schedule { due_at, target, switches_model, attempts } => {
            upsert(
                db,
                &Recovery {
                    session_id: session_id.to_owned(),
                    mode,
                    state: LimitRecoveryState::Pending,
                    signal: signal.to_owned(),
                    reset_at,
                    due_at: *due_at,
                    from: current.clone(),
                    target: target.clone(),
                    switches_model: *switches_model,
                    attempts: *attempts,
                    outcome: None,
                    observed_at: now,
                    updated_at: now,
                },
            )?;
            if *switches_model && mode == LimitRecoveryMode::Failover {
                ledger(
                    db,
                    "limit_recovery",
                    "limit_recovery.failover_selected",
                    session_id,
                    &format!(
                        "{} ({signal}) -> {}:{}; attempt {attempts}",
                        current.harness,
                        target.harness,
                        target.model.as_deref().unwrap_or("default")
                    ),
                );
            }
            ledger(
                db,
                "limit_recovery",
                "limit_recovery.scheduled",
                session_id,
                &format!("{} at {}", if *switches_model { "switch" } else { "resume" }, due_at.to_rfc3339()),
            );
        }
        Decision::Pause { reason } => {
            upsert(
                db,
                &Recovery {
                    session_id: session_id.to_owned(),
                    mode,
                    state: LimitRecoveryState::Paused,
                    signal: signal.to_owned(),
                    reset_at,
                    due_at: now,
                    from: current.clone(),
                    target: current.clone(),
                    switches_model: false,
                    attempts: prior.map_or(0, |row| row.attempts),
                    outcome: Some(reason.clone()),
                    observed_at: now,
                    updated_at: now,
                },
            )?;
            ledger(db, "limit_recovery", "limit_recovery.paused", session_id, reason);
        }
        Decision::GiveUp { attempts } => {
            let Some(mut row) = prior.cloned() else { return Ok(()) };
            row.state = LimitRecoveryState::GaveUp;
            row.outcome = Some(format!("the limit came back {attempts} times in a row"));
            row.updated_at = now;
            row.signal = signal.to_owned();
            row.reset_at = reset_at;
            upsert(db, &row)?;
            ledger(db, "limit_recovery", "limit_recovery.gave_up", session_id, signal);
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn observe_with_candidates(
    db: &Connection,
    session_id: &str,
    kind: LimitKind,
    signal: &str,
    reset_at: Option<DateTime<Utc>>,
    current_tier: Option<CapabilityTier>,
    candidates: &[FallbackCandidate],
    constraints: &RoutingConstraints,
    now: DateTime<Utc>,
) -> Result<Decision, BridgeError> {
    observe_with_candidates_checked(
        db,
        session_id,
        kind,
        signal,
        reset_at,
        current_tier,
        candidates,
        constraints,
        now,
        &mut |_| Ok(()),
    )
}

#[allow(clippy::too_many_arguments)]
pub fn observe_with_candidates_checked(
    db: &Connection,
    session_id: &str,
    kind: LimitKind,
    signal: &str,
    reset_at: Option<DateTime<Utc>>,
    current_tier: Option<CapabilityTier>,
    candidates: &[FallbackCandidate],
    constraints: &RoutingConstraints,
    now: DateTime<Utc>,
    check: &mut dyn FnMut(&Selection) -> Result<(), String>,
) -> Result<Decision, BridgeError> {
    let settings = load_settings(db)?;
    if settings.mode == LimitRecoveryMode::Off {
        return Ok(Decision::Ignore("off"));
    }
    let Some((current, depth)) = db
        .query_row(
            "SELECT harness,model,effort,depth FROM sessions WHERE id=?1",
            [session_id],
            |row| {
                Ok((
                    Selection { harness: row.get(0)?, model: row.get(1)?, effort: row.get(2)? },
                    row.get::<_, Option<i64>>(3)?.unwrap_or(0),
                ))
            },
        )
        .optional()?
    else {
        return Ok(Decision::Ignore("unknown chat"));
    };
    if depth != 0 {
        return Ok(Decision::Ignore("worker"));
    }
    if crate::workflow_run::is_workflow_session(db, session_id) {
        return Ok(Decision::Ignore("not a chat"));
    }
    let prior = get(db, session_id)?;
    if prior.as_ref().is_some_and(|row| {
        matches!(row.state, LimitRecoveryState::Pending | LimitRecoveryState::Acting)
    }) {
        return Ok(Decision::Ignore("already scheduled"));
    }
    let decision = plan_with_fallback_checked(
        &settings,
        kind,
        reset_at,
        &current,
        current_tier,
        candidates,
        constraints,
        prior.as_ref(),
        now,
        check,
    );
    persist_observation_decision(
        db,
        session_id,
        settings.mode,
        signal,
        reset_at,
        &current,
        prior.as_ref(),
        &decision,
        now,
    )?;
    Ok(decision)
}

pub fn cancel_for_user_input(db: &Connection, session_id: &str, now: DateTime<Utc>) -> Result<bool, BridgeError> {
    db.execute(
        "UPDATE limit_recoveries SET attempts=0 WHERE session_id=?1 AND state='done'",
        [session_id],
    )?;
    transition(
        db,
        session_id,
        &[LimitRecoveryState::Pending, LimitRecoveryState::Paused],
        LimitRecoveryState::Cancelled,
        Some("you sent a message"),
        now,
    )
}

pub fn cancel(db: &Connection, session_id: &str, now: DateTime<Utc>) -> Result<bool, BridgeError> {
    transition(
        db,
        session_id,
        &[LimitRecoveryState::Pending],
        LimitRecoveryState::Cancelled,
        Some("you cancelled it"),
        now,
    )
}

pub fn make_due_now(db: &Connection, session_id: &str, now: DateTime<Utc>) -> Result<bool, BridgeError> {
    let changed = db.execute(
        "UPDATE limit_recoveries SET due_at=?2,updated_at=?2 WHERE session_id=?1 AND state='pending'",
        params![session_id, now.to_rfc3339()],
    )?;
    Ok(changed == 1)
}

pub fn recover_interrupted(db: &Connection, now: DateTime<Utc>) -> Result<usize, BridgeError> {
    Ok(db.execute(
        "UPDATE limit_recoveries SET state='pending',updated_at=?1 WHERE state='acting'",
        [now.to_rfc3339()],
    )?)
}

#[track_caller]
fn lock(db: &crate::runtime::DbLock) -> crate::runtime::DbGuard<'_> {
    db.lock().unwrap_or_else(PoisonError::into_inner)
}

fn ledger(db: &Connection, source: &str, kind: &str, session_id: &str, body: &str) {
    if let Err(error) = crate::store::event(db, source, kind, session_id, body) {
        eprintln!("[limit-recovery] ledger write failed for {session_id}: {error}");
    }
}

pub fn has_pending(db: &Connection) -> bool {
    db.query_row("SELECT EXISTS(SELECT 1 FROM limit_recoveries WHERE state='pending')", [], |row| row.get(0))
        .unwrap_or(false)
}

pub trait Actions {
    fn switch_model(&self, session_id: &str, target: &Selection) -> Result<(), BridgeError>;
    fn send_continue(&self, session_id: &str, text: &str) -> Result<(), BridgeError>;
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct TickReport {
    pub acted: Vec<String>,
    pub cancelled: Vec<(String, &'static str)>,
    pub failed: Vec<(String, String)>,
    pub retrying: Vec<String>,
}

impl TickReport {
    pub fn changed(&self) -> bool {
        !(self.acted.is_empty() && self.cancelled.is_empty() && self.failed.is_empty() && self.retrying.is_empty())
    }
}

fn store_busy(error: &BridgeError) -> bool {
    matches!(
        error,
        BridgeError::Db(rusqlite::Error::SqliteFailure(failure, _))
            if matches!(failure.code, rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
    )
}

fn chat_facts(db: &Connection, session_id: &str) -> Result<ChatFacts, BridgeError> {
    let row = db
        .query_row(
            "SELECT harness,model,effort,
                    active_turn_id IS NOT NULL OR COALESCE(status,'') IN ('waiting','checkpointing'),
                    archived_at FROM sessions WHERE id=?1",
            [session_id],
            |row| {
                Ok(ChatFacts {
                    exists: true,
                    archived: row.get::<_, Option<String>>(4)?.is_some(),
                    turn_in_flight: row.get(3)?,
                    selection: Selection { harness: row.get(0)?, model: row.get(1)?, effort: row.get(2)? },
                })
            },
        )
        .optional()?;
    Ok(row.unwrap_or(ChatFacts {
        exists: false,
        archived: false,
        turn_in_flight: false,
        selection: Selection { harness: String::new(), model: None, effort: None },
    }))
}

fn continue_prompt_for(row: &Recovery) -> &'static str {
    if !row.switches_model {
        CONTINUE_PROMPT
    } else if row.mode == LimitRecoveryMode::Failover {
        CONTINUE_ON_FAILOVER_PROMPT
    } else {
        CONTINUE_ON_BACKUP_PROMPT
    }
}

fn success_outcome_for(row: &Recovery) -> String {
    if !row.switches_model {
        "continued after the reset".to_owned()
    } else if row.mode == LimitRecoveryMode::Failover {
        format!("failed over from {} to {} and continued", row.from.harness, row.target.harness)
    } else {
        "switched to the backup model and continued".to_owned()
    }
}

fn settle_tick_result(
    db: &Connection,
    row: &Recovery,
    result: Result<(), BridgeError>,
    now: DateTime<Utc>,
    report: &mut TickReport,
) -> Result<(), BridgeError> {
    match result {
        Ok(()) => {
            let outcome = success_outcome_for(row);
            transition(db, &row.session_id, &[LimitRecoveryState::Acting], LimitRecoveryState::Done, Some(&outcome), now)?;
            ledger(db, "limit_recovery", "limit_recovery.acted", &row.session_id, &outcome);
            report.acted.push(row.session_id.clone());
        }
        Err(error)
            if (store_busy(&error) || matches!(error, BridgeError::SessionLifecycleBusy(_)))
                && now - row.due_at < TRANSIENT_RETRY_WINDOW =>
        {
            let outcome = format!("Retrying after: {error}");
            transition(db, &row.session_id, &[LimitRecoveryState::Acting], LimitRecoveryState::Pending, Some(&outcome), now)?;
            ledger(db, "limit_recovery", "limit_recovery.retrying", &row.session_id, &outcome);
            report.retrying.push(row.session_id.clone());
        }
        Err(error) => {
            let message = error.to_string();
            transition(db, &row.session_id, &[LimitRecoveryState::Acting], LimitRecoveryState::Failed, Some(&message), now)?;
            ledger(db, "limit_recovery", "limit_recovery.failed", &row.session_id, &message);
            report.failed.push((row.session_id.clone(), message));
        }
    }
    Ok(())
}

pub fn tick(
    db: &crate::runtime::DbLock,
    actions: &dyn Actions,
    now: DateTime<Utc>,
) -> Result<TickReport, BridgeError> {
    let due: Vec<Recovery> = {
        let db = lock(db);
        let mut statement = db.prepare(&format!(
            "SELECT {COLUMNS} FROM limit_recoveries WHERE state='pending' AND due_at<=?1 ORDER BY due_at"
        ))?;
        let rows = statement.query_map([now.to_rfc3339()], read_row)?.collect::<Result<Vec<_>, _>>()?;
        rows
    };
    let mut report = TickReport::default();
    for row in due {
        let verdict = {
            let db = lock(db);
            if !transition(&db, &row.session_id, &[LimitRecoveryState::Pending], LimitRecoveryState::Acting, None, now)? {
                continue;
            }
            let facts = chat_facts(&db, &row.session_id)?;
            match guard(&row, &facts, now) {
                Ok(()) => Ok(!facts.selection.same_model(&row.target)),
                Err(reason) => {
                    let state = if reason == "Bridge was closed past the reset" {
                        LimitRecoveryState::Expired
                    } else {
                        LimitRecoveryState::Cancelled
                    };
                    transition(&db, &row.session_id, &[LimitRecoveryState::Acting], state, Some(reason), now)?;
                    ledger(&db, "limit_recovery", "limit_recovery.cancelled", &row.session_id, reason);
                    Err(reason)
                }
            }
        };
        let needs_switch = match verdict {
            Ok(needs_switch) => needs_switch,
            Err(reason) => {
                report.cancelled.push((row.session_id.clone(), reason));
                continue;
            }
        };
        let result = (|| {
            if needs_switch {
                actions.switch_model(&row.session_id, &row.target)?;
            }
            actions.send_continue(&row.session_id, continue_prompt_for(&row))
        })();
        let db = lock(db);
        settle_tick_result(&db, &row, result, now, &mut report)?;
    }
    Ok(report)
}

pub struct LiveActions<'a> {
    pub core: &'a std::sync::Arc<crate::runtime::BridgeCore>,
}

impl Actions for LiveActions<'_> {
    fn switch_model(&self, session_id: &str, target: &Selection) -> Result<(), BridgeError> {
        let harness = crate::model::Harness::parse(&target.harness)
            .map_err(|error| BridgeError::Invalid(format!("Backup harness `{}`: {error}", target.harness)))?;
        crate::api::update_chat_model(self.core, session_id, &harness, target.model.as_deref(), target.effort.as_deref())?;
        Ok(())
    }

    fn send_continue(&self, session_id: &str, text: &str) -> Result<(), BridgeError> {
        crate::live_turn::submit_recovery_turn(self.core, session_id.to_owned(), text.to_owned()).map(|_| ())
    }
}

fn tick_interval() -> std::time::Duration {
    std::env::var("BRIDGE_LIMIT_RECOVERY_TICK_MS")
        .ok()
        .and_then(|value| value.parse().ok())
        .map(std::time::Duration::from_millis)
        .unwrap_or(std::time::Duration::from_secs(20))
}

fn maintenance_pass(core: &std::sync::Arc<crate::runtime::BridgeCore>, power: &mut PowerAssertion) -> bool {
    if core.is_retired() {
        power.hold(false);
        return false;
    }
    match tick(&core.db, &LiveActions { core }, Utc::now()) {
        Ok(report) if report.changed() => core.events.publish(crate::events::CoreEvent::StateChanged),
        Ok(_) => {}
        Err(error) => eprintln!("[limit-recovery] tick failed: {error}"),
    }
    power.hold(has_pending(&lock(&core.db)));
    true
}

pub fn start_limit_recovery_maintenance(core: std::sync::Arc<crate::runtime::BridgeCore>) {
    let spawned = std::thread::Builder::new().name("limit-recovery".into()).spawn(move || {
        if let Err(error) = recover_interrupted(&lock(&core.db), Utc::now()) {
            eprintln!("[limit-recovery] could not recover interrupted rows: {error}");
        }
        let mut power = PowerAssertion::default();
        let mut last_wake = 0u64;
        while maintenance_pass(&core, &mut power) {
            core.wait_limit_recovery_tick(&mut last_wake, tick_interval());
        }
    });
    if let Err(error) = spawned {
        eprintln!("[limit-recovery] could not start the recovery loop: {error}");
    }
}

#[derive(Default)]
pub struct PowerAssertion {
    child: Option<std::process::Child>,
}

impl PowerAssertion {
    pub fn hold(&mut self, wanted: bool) {
        if let Some(child) = &mut self.child {
            if matches!(child.try_wait(), Ok(Some(_))) {
                self.child = None;
            }
        }
        match (wanted, self.child.is_some()) {
            (true, false) => self.child = spawn_caffeinate(),
            (false, true) => {
                if let Some(mut child) = self.child.take() {
                    if child.kill().is_ok() {
                        child.wait().ok();
                    }
                }
            }
            _ => {}
        }
    }

    pub fn holding(&self) -> bool {
        self.child.is_some()
    }
}

impl Drop for PowerAssertion {
    fn drop(&mut self) {
        self.hold(false);
    }
}

#[cfg(target_os = "macos")]
fn spawn_caffeinate() -> Option<std::process::Child> {
    if std::env::var_os("BRIDGE_LIMIT_RECOVERY_NO_CAFFEINATE").is_some() {
        return None;
    }
    std::process::Command::new("/usr/bin/caffeinate")
        .args(["-i", "-w", &std::process::id().to_string()])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()
}

#[cfg(not(target_os = "macos"))]
fn spawn_caffeinate() -> Option<std::process::Child> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use std::sync::Mutex;

    fn now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 11, 15, 10, 0, 0).unwrap()
    }

    fn sel(harness: &str, model: &str) -> Selection {
        Selection { harness: harness.into(), model: Some(model.into()), effort: Some("high".into()) }
    }

    fn resume() -> LimitRecoverySettings {
        LimitRecoverySettings { mode: LimitRecoveryMode::Resume, backup: None }
    }

    fn backup(harness: &str, model: &str) -> LimitRecoverySettings {
        LimitRecoverySettings {
            mode: LimitRecoveryMode::Backup,
            backup: Some(LimitRecoveryTarget { harness: harness.into(), model: Some(model.into()), effort: Some(Effort::Medium) }),
        }
    }

    fn db() -> Connection {
        let db = crate::store::open(std::path::Path::new(":memory:")).unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,model,effort) VALUES('chat',NULL,'claude','Chat','failed','opus','high')",
            [],
        )
        .unwrap();
        db
    }

    fn set(db: &Connection, settings: &LimitRecoverySettings) {
        save_settings(db, settings, |_| true).unwrap();
    }

    #[derive(Default)]
    struct Recorder {
        calls: Mutex<Vec<String>>,
        fail_send: bool,
        busy_sends: std::sync::atomic::AtomicU32,
        busy_switches: std::sync::atomic::AtomicU32,
        held_session: std::sync::atomic::AtomicU32,
    }

    fn busy() -> BridgeError {
        BridgeError::Db(rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_BUSY), Some("database is locked".into())))
    }

    fn take_one(counter: &std::sync::atomic::AtomicU32) -> bool {
        counter.fetch_update(std::sync::atomic::Ordering::SeqCst, std::sync::atomic::Ordering::SeqCst, |left| left.checked_sub(1)).is_ok()
    }

    impl Actions for Recorder {
        fn switch_model(&self, session_id: &str, target: &Selection) -> Result<(), BridgeError> {
            if take_one(&self.held_session) {
                return Err(BridgeError::SessionLifecycleBusy("queued input delivery"));
            }
            if take_one(&self.busy_switches) {
                return Err(busy());
            }
            self.calls.lock().unwrap().push(format!("switch {session_id} {}:{}", target.harness, target.model.clone().unwrap_or_default()));
            Ok(())
        }
        fn send_continue(&self, session_id: &str, text: &str) -> Result<(), BridgeError> {
            if self.fail_send {
                return Err(BridgeError::Invalid("provider is not running".into()));
            }
            if take_one(&self.busy_sends) {
                return Err(busy());
            }
            let kind = if text == CONTINUE_PROMPT {
                "continue"
            } else if text == CONTINUE_ON_FAILOVER_PROMPT {
                "continue-on-failover"
            } else {
                "continue-on-backup"
            };
            self.calls.lock().unwrap().push(format!("send {session_id} {kind}"));
            Ok(())
        }
    }

    #[test]
    fn off_and_capacity_never_schedule() {
        let current = sel("claude", "opus");
        assert_eq!(plan(&LimitRecoverySettings::default(), LimitKind::Usage, None, &current, None, now()), Decision::Ignore("off"));
        assert_eq!(plan(&resume(), LimitKind::Capacity, None, &current, None, now()), Decision::Ignore("capacity"));
        assert_eq!(plan(&backup("codex", "gpt"), LimitKind::Capacity, None, &current, None, now()), Decision::Ignore("capacity"));
    }

    #[test]
    fn resume_waits_for_the_stated_reset_plus_grace_on_the_same_model() {
        let reset = now() + Duration::hours(3);
        let current = sel("claude", "opus");
        assert_eq!(
            plan(&resume(), LimitKind::Usage, Some(reset), &current, None, now()),
            Decision::Schedule { due_at: reset + RESET_GRACE, target: current.clone(), switches_model: false, attempts: 1 }
        );
    }

    #[test]
    fn resume_without_a_reset_probes_with_a_doubling_capped_backoff() {
        assert_eq!(probe_delay(1), Duration::minutes(15));
        assert_eq!(probe_delay(2), Duration::minutes(30));
        assert_eq!(probe_delay(3), Duration::minutes(60));
        assert_eq!(probe_delay(4), Duration::minutes(120));
        assert_eq!(probe_delay(5), Duration::minutes(120));
        assert_eq!(probe_delay(0), Duration::minutes(15));
        assert_eq!(probe_delay(u32::MAX), MAX_PROBE);
        let current = sel("codex", "gpt");
        let Decision::Schedule { due_at, .. } = plan(&resume(), LimitKind::Usage, None, &current, None, now()) else { panic!() };
        assert_eq!(due_at, now() + Duration::minutes(15));
    }

    #[test]
    fn a_reset_already_in_the_past_probes_rather_than_firing_at_once() {
        let current = sel("claude", "opus");
        let Decision::Schedule { due_at, .. } = plan(&resume(), LimitKind::Usage, Some(now() - Duration::minutes(1)), &current, None, now()) else { panic!() };
        assert_eq!(due_at, now() + FIRST_PROBE);
        let Decision::Schedule { due_at, .. } = plan(&resume(), LimitKind::Usage, Some(now()), &current, None, now()) else { panic!() };
        assert_eq!(due_at, now() + FIRST_PROBE, "a reset of exactly now is not ahead of now");
    }

    #[test]
    fn backup_switches_now_and_a_chat_already_on_the_backup_waits_for_its_reset() {
        let settings = backup("codex", "gpt-5.5");
        let on_primary = sel("claude", "opus");
        assert_eq!(
            plan(&settings, LimitKind::Usage, Some(now() + Duration::hours(1)), &on_primary, None, now()),
            Decision::Schedule {
                due_at: now(),
                target: Selection { harness: "codex".into(), model: Some("gpt-5.5".into()), effort: Some("medium".into()) },
                switches_model: true,
                attempts: 1,
            }
        );
        let on_backup = Selection { harness: "codex".into(), model: Some("gpt-5.5".into()), effort: Some("low".into()) };
        let reset = now() + Duration::hours(2);
        assert_eq!(
            plan(&settings, LimitKind::Usage, Some(reset), &on_backup, None, now()),
            Decision::Schedule { due_at: reset + RESET_GRACE, target: on_backup.clone(), switches_model: false, attempts: 1 }
        );
    }

    #[test]
    fn same_model_on_another_harness_is_not_the_backup() {
        let settings = backup("opencode", "opus");
        let Decision::Schedule { switches_model, .. } = plan(&settings, LimitKind::Usage, None, &sel("claude", "opus"), None, now()) else { panic!() };
        assert!(switches_model);
    }

    fn row(state: LimitRecoveryState, attempts: u32, updated_at: DateTime<Utc>) -> Recovery {
        Recovery {
            session_id: "chat".into(),
            mode: LimitRecoveryMode::Resume,
            state,
            signal: "usage limit".into(),
            reset_at: None,
            due_at: updated_at,
            from: sel("claude", "opus"),
            target: sel("claude", "opus"),
            switches_model: false,
            attempts,
            outcome: None,
            observed_at: updated_at,
            updated_at,
        }
    }

    #[test]
    fn attempts_carry_only_across_recent_rows_bridge_acted_on() {
        let current = sel("claude", "opus");
        let attempts = |prior: &Recovery| match plan(&resume(), LimitKind::Usage, None, &current, Some(prior), now()) {
            Decision::Schedule { attempts, .. } => attempts,
            other => panic!("{other:?}"),
        };
        assert_eq!(attempts(&row(LimitRecoveryState::Done, 2, now() - Duration::hours(1))), 3);
        assert_eq!(attempts(&row(LimitRecoveryState::Done, 2, now() - STREAK_WINDOW)), 3, "the window is inclusive");
        assert_eq!(attempts(&row(LimitRecoveryState::Done, 2, now() - STREAK_WINDOW - Duration::seconds(1))), 1);
        for state in [LimitRecoveryState::Cancelled, LimitRecoveryState::Failed, LimitRecoveryState::Expired, LimitRecoveryState::GaveUp] {
            assert_eq!(attempts(&row(state, 5, now())), 1, "{state:?} does not count");
        }
    }

    #[test]
    fn the_streak_gives_up_after_max_attempts() {
        let current = sel("claude", "opus");
        let prior = row(LimitRecoveryState::Done, MAX_ATTEMPTS - 1, now());
        assert!(matches!(plan(&resume(), LimitKind::Usage, None, &current, Some(&prior), now()), Decision::Schedule { attempts, .. } if attempts == MAX_ATTEMPTS));
        let prior = row(LimitRecoveryState::Done, MAX_ATTEMPTS, now());
        assert_eq!(plan(&resume(), LimitKind::Usage, None, &current, Some(&prior), now()), Decision::GiveUp { attempts: MAX_ATTEMPTS });
    }

    fn facts(status: &str, selection: Selection) -> ChatFacts {
        ChatFacts { exists: true, archived: false, turn_in_flight: status == "running", selection }
    }

    #[test]
    fn guard_refuses_gone_archived_late_running_and_rerouted_chats() {
        let due = row(LimitRecoveryState::Acting, 1, now());
        let ok = facts("failed", sel("claude", "opus"));
        assert_eq!(guard(&due, &ok, now()), Ok(()));
        assert_eq!(guard(&due, &facts("idle", sel("claude", "opus")), now()), Ok(()));
        assert_eq!(guard(&due, &ChatFacts { exists: false, ..ok.clone() }, now()), Err("the chat was deleted"));
        assert_eq!(guard(&due, &ChatFacts { archived: true, ..ok.clone() }, now()), Err("the chat was archived"));
        assert_eq!(guard(&due, &facts("running", sel("claude", "opus")), now()), Err("the chat is already running"));
        assert_eq!(guard(&due, &facts("failed", sel("claude", "sonnet")), now()), Err("the chat's model was changed"));
        assert_eq!(guard(&due, &ok, now() + CATCH_UP), Ok(()), "the catch-up window is inclusive");
        assert_eq!(guard(&due, &ok, now() + CATCH_UP + Duration::seconds(1)), Err("Bridge was closed past the reset"));
    }

    #[test]
    fn a_switch_row_accepts_the_original_or_the_backup_but_not_a_third_model() {
        let mut due = row(LimitRecoveryState::Acting, 1, now());
        due.switches_model = true;
        due.target = sel("codex", "gpt");
        assert_eq!(guard(&due, &facts("failed", sel("claude", "opus")), now()), Ok(()));
        assert_eq!(guard(&due, &facts("failed", sel("codex", "gpt")), now()), Ok(()));
        assert_eq!(guard(&due, &facts("failed", sel("opencode", "kimi")), now()), Err("the chat's model was changed"));
    }

    #[test]
    fn settings_default_off_and_backup_mode_needs_a_backup() {
        let db = db();
        assert_eq!(load_settings(&db).unwrap(), LimitRecoverySettings::default());
        let missing = LimitRecoverySettings { mode: LimitRecoveryMode::Backup, backup: None };
        assert!(save_settings(&db, &missing, |_| true).is_err());
        let blank = LimitRecoverySettings {
            mode: LimitRecoveryMode::Backup,
            backup: Some(LimitRecoveryTarget { harness: "  ".into(), model: None, effort: None }),
        };
        assert!(save_settings(&db, &blank, |_| true).is_err(), "a blank harness is no backup");
        assert!(save_settings(&db, &backup("nope", "x"), |id| id == "codex").is_err());
        let saved = save_settings(
            &db,
            &LimitRecoverySettings {
                mode: LimitRecoveryMode::Backup,
                backup: Some(LimitRecoveryTarget { harness: " Codex ".into(), model: Some("  ".into()), effort: None }),
            },
            |id| id == "codex",
        )
        .unwrap();
        assert_eq!(saved.backup.unwrap(), LimitRecoveryTarget { harness: "codex".into(), model: None, effort: None });
        let kept = save_settings(&db, &LimitRecoverySettings { mode: LimitRecoveryMode::Resume, ..backup("codex", "gpt") }, |_| true).unwrap();
        assert_eq!(kept.backup.unwrap().model.as_deref(), Some("gpt"));
    }

    #[test]
    fn an_unreadable_settings_record_reads_as_off() {
        let db = db();
        db.execute(
            "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES(?1,?2,'{\"mode\":\"sometimes\"}','x','x')",
            params![SETTINGS_KIND, SETTINGS_ID],
        )
        .unwrap();
        assert_eq!(load_settings(&db).unwrap().mode, LimitRecoveryMode::Off);
    }

    #[test]
    fn observe_writes_nothing_when_off_and_one_row_when_on() {
        let db = db();
        assert_eq!(observe(&db, "chat", LimitKind::Usage, "usage limit", None, now()).unwrap(), Decision::Ignore("off"));
        assert!(get(&db, "chat").unwrap().is_none());
        set(&db, &resume());
        let reset = now() + Duration::hours(2);
        observe(&db, "chat", LimitKind::Usage, "usage limit", Some(reset), now()).unwrap();
        let row = get(&db, "chat").unwrap().unwrap();
        assert_eq!(row.state, LimitRecoveryState::Pending);
        assert_eq!(row.due_at, reset + RESET_GRACE);
        assert_eq!(row.target, Selection { harness: "claude".into(), model: Some("opus".into()), effort: Some("high".into()) });
        assert_eq!(row.from, row.target);
        assert!(has_pending(&db));
        assert_eq!(
            observe(&db, "chat", LimitKind::Usage, "usage limit", Some(reset + Duration::hours(5)), now()).unwrap(),
            Decision::Ignore("already scheduled")
        );
        assert_eq!(get(&db, "chat").unwrap().unwrap(), row);
        let view = status(&db, "chat").unwrap().recovery.unwrap();
        assert_eq!(view.state, LimitRecoveryState::Pending);
        assert_eq!(view.target.effort, Some(Effort::High));
        assert_eq!(view.reset_at, Some(reset.to_rfc3339()));
    }

    #[test]
    fn observe_ignores_workers_and_unknown_chats() {
        let db = db();
        set(&db, &resume());
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,depth,parent_session_id) VALUES('worker',NULL,'codex','W','failed',1,'chat')",
            [],
        )
        .unwrap();
        assert_eq!(observe(&db, "worker", LimitKind::Usage, "usage limit", None, now()).unwrap(), Decision::Ignore("worker"));
        assert_eq!(observe(&db, "ghost", LimitKind::Usage, "usage limit", None, now()).unwrap(), Decision::Ignore("unknown chat"));
        assert!(get(&db, "worker").unwrap().is_none());
    }

    #[test]
    fn observe_records_a_give_up_without_scheduling() {
        let db = db();
        set(&db, &resume());
        upsert(&db, &row(LimitRecoveryState::Done, MAX_ATTEMPTS, now())).unwrap();
        assert_eq!(observe(&db, "chat", LimitKind::Usage, "usage limit", None, now()).unwrap(), Decision::GiveUp { attempts: MAX_ATTEMPTS });
        let row = get(&db, "chat").unwrap().unwrap();
        assert_eq!(row.state, LimitRecoveryState::GaveUp);
        assert!(row.outcome.unwrap().contains("6 times"));
        assert!(!has_pending(&db));
    }

    #[test]
    fn a_retired_core_leaves_a_due_recovery_to_the_next_owner() {
        for retired in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(dir.path()));
            {
                let db = core.db.lock().unwrap();
                db.execute(
                    "INSERT INTO sessions(id,workspace_id,harness,label,status,model,effort) VALUES('chat',NULL,'claude','Chat','failed','opus','high')",
                    [],
                ).unwrap();
                set(&db, &resume());
                let earlier = Utc::now() - Duration::hours(2);
                observe(&db, "chat", LimitKind::Usage, "usage limit", Some(earlier), earlier).unwrap();
                assert!(make_due_now(&db, "chat", Utc::now()).unwrap());
            }
            if retired {
                core.retire();
            }
            let mut power = PowerAssertion::default();
            assert_eq!(maintenance_pass(&core, &mut power), !retired, "a retired core's loop ends");
            let state = get(&core.db.lock().unwrap(), "chat").unwrap().unwrap().state;
            if retired {
                assert_eq!(state, LimitRecoveryState::Pending, "the next owner's loop acts on the row, not this one");
                assert!(!power.holding());
            } else {
                assert_ne!(state, LimitRecoveryState::Pending, "a live core does act on a due row");
            }
        }
    }

    #[test]
    fn tick_waits_for_due_then_continues_on_the_same_model() {
        let db = db();
        set(&db, &resume());
        let reset = now() + Duration::hours(1);
        observe(&db, "chat", LimitKind::Usage, "usage limit", Some(reset), now()).unwrap();
        let db = crate::runtime::DbLock::new(db);
        let actions = Recorder::default();
        let early = tick(&db, &actions, reset).unwrap();
        assert!(!early.changed(), "the reset itself is inside the grace");
        assert!(actions.calls.lock().unwrap().is_empty());
        let report = tick(&db, &actions, reset + RESET_GRACE).unwrap();
        assert_eq!(report.acted, vec!["chat".to_owned()]);
        assert_eq!(*actions.calls.lock().unwrap(), vec!["send chat continue".to_owned()]);
        let row = get(&db.lock().unwrap(), "chat").unwrap().unwrap();
        assert_eq!(row.state, LimitRecoveryState::Done);
        assert!(!tick(&db, &actions, reset + Duration::hours(5)).unwrap().changed());
        assert_eq!(actions.calls.lock().unwrap().len(), 1);
    }

    #[test]
    fn tick_switches_to_the_backup_before_continuing() {
        let db = db();
        set(&db, &backup("codex", "gpt-5.5"));
        observe(&db, "chat", LimitKind::Usage, "usage limit", None, now()).unwrap();
        let db = crate::runtime::DbLock::new(db);
        let actions = Recorder::default();
        let report = tick(&db, &actions, now()).unwrap();
        assert_eq!(report.acted, vec!["chat".to_owned()]);
        assert_eq!(
            *actions.calls.lock().unwrap(),
            vec!["switch chat codex:gpt-5.5".to_owned(), "send chat continue-on-backup".to_owned()]
        );
    }

    #[test]
    fn a_busy_store_is_retried_on_the_next_tick_and_the_chat_continues_once() {
        let db = db();
        set(&db, &resume());
        let reset = now() + Duration::hours(1);
        observe(&db, "chat", LimitKind::Usage, "usage limit", Some(reset), now()).unwrap();
        let db = crate::runtime::DbLock::new(db);
        let actions = Recorder { busy_sends: 1.into(), ..Recorder::default() };
        let due = reset + RESET_GRACE;
        let first = tick(&db, &actions, due).unwrap();
        assert!(first.acted.is_empty() && first.failed.is_empty());
        let row = get(&db.lock().unwrap(), "chat").unwrap().unwrap();
        assert_eq!(row.state, LimitRecoveryState::Pending, "a busy store says nothing about the chat");
        assert_eq!(row.outcome.as_deref(), Some("Retrying after: Database: database is locked"));
        let second = tick(&db, &actions, due + Duration::seconds(20)).unwrap();
        assert_eq!(second.acted, vec!["chat".to_owned()]);
        assert_eq!(*actions.calls.lock().unwrap(), vec!["send chat continue".to_owned()], "continued exactly once");
        assert_eq!(get(&db.lock().unwrap(), "chat").unwrap().unwrap().state, LimitRecoveryState::Done);
    }

    #[test]
    fn a_busy_backup_switch_is_retried_too() {
        let db = db();
        set(&db, &backup("codex", "gpt-5.5"));
        observe(&db, "chat", LimitKind::Usage, "usage limit", None, now()).unwrap();
        let db = crate::runtime::DbLock::new(db);
        let actions = Recorder { busy_switches: 1.into(), ..Recorder::default() };
        tick(&db, &actions, now()).unwrap();
        assert_eq!(get(&db.lock().unwrap(), "chat").unwrap().unwrap().state, LimitRecoveryState::Pending);
        assert_eq!(tick(&db, &actions, now() + Duration::seconds(20)).unwrap().acted, vec!["chat".to_owned()]);
        assert_eq!(
            *actions.calls.lock().unwrap(),
            vec!["switch chat codex:gpt-5.5".to_owned(), "send chat continue-on-backup".to_owned()]
        );
    }

    #[test]
    fn queued_input_delivery_defers_a_backup_switch() {
        let db = db();
        set(&db, &backup("codex", "gpt-5.5"));
        let due = now();
        observe(&db, "chat", LimitKind::Usage, "usage limit", None, due).unwrap();
        let db = crate::runtime::DbLock::new(db);
        let actions = Recorder { held_session: 1.into(), ..Recorder::default() };

        assert_eq!(tick(&db, &actions, due).unwrap().retrying, ["chat"]);
        assert!(actions.calls.lock().unwrap().is_empty());

        assert_eq!(tick(&db, &actions, due + Duration::seconds(20)).unwrap().acted, ["chat"]);
        assert_eq!(
            *actions.calls.lock().unwrap(),
            ["switch chat codex:gpt-5.5", "send chat continue-on-backup"]
        );
    }

    #[test]
    fn a_store_busy_for_minutes_fails_the_row() {
        let db = db();
        set(&db, &resume());
        let reset = now() + Duration::hours(1);
        observe(&db, "chat", LimitKind::Usage, "usage limit", Some(reset), now()).unwrap();
        let db = crate::runtime::DbLock::new(db);
        let actions = Recorder { busy_sends: 100.into(), ..Recorder::default() };
        let due = reset + RESET_GRACE;
        tick(&db, &actions, due).unwrap();
        let late = tick(&db, &actions, due + TRANSIENT_RETRY_WINDOW).unwrap();
        assert_eq!(late.failed, vec![("chat".to_owned(), "Database: database is locked".to_owned())]);
        let row = get(&db.lock().unwrap(), "chat").unwrap().unwrap();
        assert_eq!((row.state, row.outcome.as_deref()), (LimitRecoveryState::Failed, Some("Database: database is locked")));
        assert!(actions.calls.lock().unwrap().is_empty());
    }

    #[test]
    fn a_retry_after_the_turn_started_sends_nothing_more() {
        let db = db();
        set(&db, &resume());
        let reset = now() + Duration::hours(1);
        observe(&db, "chat", LimitKind::Usage, "usage limit", Some(reset), now()).unwrap();
        let db = crate::runtime::DbLock::new(db);
        let actions = Recorder { busy_sends: 1.into(), ..Recorder::default() };
        let due = reset + RESET_GRACE;
        tick(&db, &actions, due).unwrap();
        db.lock().unwrap().execute("UPDATE sessions SET active_turn_id='turn-1' WHERE id='chat'", []).unwrap();
        let retry = tick(&db, &actions, due + Duration::seconds(20)).unwrap();
        assert_eq!(retry.cancelled, vec![("chat".to_owned(), "the chat is already running")]);
        assert!(actions.calls.lock().unwrap().is_empty());
    }

    #[test]
    fn a_backup_switch_already_made_is_not_made_twice() {
        let db = db();
        set(&db, &backup("codex", "gpt-5.5"));
        observe(&db, "chat", LimitKind::Usage, "usage limit", None, now()).unwrap();
        db.execute("UPDATE sessions SET harness='codex',model='gpt-5.5' WHERE id='chat'", []).unwrap();
        let db = crate::runtime::DbLock::new(db);
        let actions = Recorder::default();
        tick(&db, &actions, now()).unwrap();
        assert_eq!(*actions.calls.lock().unwrap(), vec!["send chat continue-on-backup".to_owned()]);
    }

    #[test]
    fn a_person_writing_first_cancels_and_the_tick_then_does_nothing() {
        let db = db();
        set(&db, &resume());
        observe(&db, "chat", LimitKind::Usage, "usage limit", None, now()).unwrap();
        assert!(cancel_for_user_input(&db, "chat", now()).unwrap());
        assert!(!cancel_for_user_input(&db, "chat", now()).unwrap(), "only once");
        let db = crate::runtime::DbLock::new(db);
        let actions = Recorder::default();
        assert!(!tick(&db, &actions, now() + Duration::days(1)).unwrap().changed());
        assert!(actions.calls.lock().unwrap().is_empty());
        let row = get(&db.lock().unwrap(), "chat").unwrap().unwrap();
        assert_eq!((row.state, row.outcome.as_deref()), (LimitRecoveryState::Cancelled, Some("you sent a message")));
    }

    #[test]
    fn the_tick_cancels_a_row_whose_chat_changed_under_it() {
        let db = db();
        set(&db, &resume());
        observe(&db, "chat", LimitKind::Usage, "usage limit", None, now()).unwrap();
        db.execute("UPDATE sessions SET model='sonnet' WHERE id='chat'", []).unwrap();
        let db = crate::runtime::DbLock::new(db);
        let actions = Recorder::default();
        let report = tick(&db, &actions, now() + Duration::hours(1)).unwrap();
        assert_eq!(report.cancelled, vec![("chat".to_owned(), "the chat's model was changed")]);
        assert!(actions.calls.lock().unwrap().is_empty());
        assert_eq!(get(&db.lock().unwrap(), "chat").unwrap().unwrap().state, LimitRecoveryState::Cancelled);
    }

    #[test]
    fn a_row_overdue_past_catch_up_expires_instead_of_firing() {
        let db = db();
        set(&db, &resume());
        observe(&db, "chat", LimitKind::Usage, "usage limit", None, now()).unwrap();
        let db = crate::runtime::DbLock::new(db);
        let actions = Recorder::default();
        tick(&db, &actions, now() + FIRST_PROBE + CATCH_UP + Duration::minutes(1)).unwrap();
        assert!(actions.calls.lock().unwrap().is_empty());
        assert_eq!(get(&db.lock().unwrap(), "chat").unwrap().unwrap().state, LimitRecoveryState::Expired);
    }

    #[test]
    fn a_failed_send_is_recorded_and_not_retried() {
        let db = db();
        set(&db, &resume());
        observe(&db, "chat", LimitKind::Usage, "usage limit", None, now()).unwrap();
        let db = crate::runtime::DbLock::new(db);
        let actions = Recorder { fail_send: true, ..Recorder::default() };
        let report = tick(&db, &actions, now() + Duration::hours(1)).unwrap();
        assert_eq!(report.failed.len(), 1);
        let row = get(&db.lock().unwrap(), "chat").unwrap().unwrap();
        assert_eq!(row.state, LimitRecoveryState::Failed);
        assert!(row.outcome.unwrap().contains("provider is not running"));
        assert!(!tick(&db, &actions, now() + Duration::hours(2)).unwrap().changed());
    }

    #[test]
    fn only_a_real_turn_in_flight_preempts_a_recovery() {
        for (status, turn, preempted) in [
            ("working", None, false),
            ("working", Some("t1"), true),
            ("waiting", None, true),
            ("checkpointing", None, true),
            ("ready", None, false),
        ] {
            let db = db();
            set(&db, &resume());
            observe(&db, "chat", LimitKind::Usage, "usage limit", None, now()).unwrap();
            db.execute("UPDATE sessions SET status=?1,active_turn_id=?2 WHERE id='chat'", params![status, turn]).unwrap();
            let db = crate::runtime::DbLock::new(db);
            let actions = Recorder::default();
            let report = tick(&db, &actions, now() + Duration::hours(1)).unwrap();
            assert_eq!(report.acted.is_empty(), preempted, "{status} {turn:?}");
        }
    }

    #[test]
    fn a_crash_mid_act_is_retried_after_restart() {
        let db = db();
        set(&db, &resume());
        observe(&db, "chat", LimitKind::Usage, "usage limit", None, now()).unwrap();
        assert!(transition(&db, "chat", &[LimitRecoveryState::Pending], LimitRecoveryState::Acting, None, now()).unwrap());
        assert!(!has_pending(&db));
        assert_eq!(recover_interrupted(&db, now()).unwrap(), 1);
        assert!(has_pending(&db));
    }

    #[test]
    fn resume_now_makes_only_a_pending_row_due() {
        let db = db();
        assert!(!make_due_now(&db, "chat", now()).unwrap());
        set(&db, &resume());
        observe(&db, "chat", LimitKind::Usage, "usage limit", Some(now() + Duration::hours(4)), now()).unwrap();
        assert!(make_due_now(&db, "chat", now()).unwrap());
        let db = crate::runtime::DbLock::new(db);
        let actions = Recorder::default();
        assert_eq!(tick(&db, &actions, now()).unwrap().acted.len(), 1);
        assert!(!make_due_now(&db.lock().unwrap(), "chat", now()).unwrap());
    }

    #[test]
    fn a_new_limit_after_a_successful_resume_counts_the_streak() {
        let db = db();
        set(&db, &resume());
        observe(&db, "chat", LimitKind::Usage, "usage limit", None, now()).unwrap();
        let db = crate::runtime::DbLock::new(db);
        tick(&db, &Recorder::default(), now() + FIRST_PROBE).unwrap();
        let later = now() + FIRST_PROBE + Duration::minutes(1);
        let decision = observe(&db.lock().unwrap(), "chat", LimitKind::Usage, "usage limit", None, later).unwrap();
        assert!(matches!(decision, Decision::Schedule { attempts: 2, due_at, .. } if due_at == later + Duration::minutes(30)));
    }

    #[test]
    fn a_person_writing_after_a_recovery_restarts_the_count() {
        let db = db();
        set(&db, &resume());
        upsert(&db, &row(LimitRecoveryState::Done, 4, now())).unwrap();
        assert!(!cancel_for_user_input(&db, "chat", now()).unwrap(), "nothing pending to cancel");
        let decision = observe(&db, "chat", LimitKind::Usage, "usage limit", None, now()).unwrap();
        assert!(matches!(decision, Decision::Schedule { attempts: 1, .. }), "{decision:?}");
    }

    #[test]
    fn concurrent_ticks_act_exactly_once() {
        let db = db();
        set(&db, &resume());
        observe(&db, "chat", LimitKind::Usage, "usage limit", None, now()).unwrap();
        let db = std::sync::Arc::new(crate::runtime::DbLock::new(db));
        let actions = std::sync::Arc::new(Recorder::default());
        let handles: Vec<_> = (0..8)
            .map(|_| {
                let (db, actions) = (db.clone(), actions.clone());
                std::thread::spawn(move || tick(&db, actions.as_ref(), now() + Duration::hours(1)).unwrap())
            })
            .collect();
        let acted: usize = handles.into_iter().map(|handle| handle.join().unwrap().acted.len()).sum();
        assert_eq!(acted, 1);
        assert_eq!(actions.calls.lock().unwrap().len(), 1);
    }

    #[test]
    fn the_migration_installs_the_table() {
        let db = db();
        let exists: bool = db
            .query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='limit_recoveries')", [], |row| row.get(0))
            .unwrap();
        assert!(exists);
    }

    #[test]
    fn the_power_assertion_holds_only_while_wanted() {
        let mut power = PowerAssertion::default();
        power.hold(false);
        assert!(!power.holding());
        if cfg!(target_os = "macos") && std::env::var_os("BRIDGE_LIMIT_RECOVERY_NO_CAFFEINATE").is_none() {
            power.hold(true);
            assert!(power.holding());
            power.hold(true);
            assert!(power.holding(), "holding twice keeps one assertion");
        }
        power.hold(false);
        assert!(!power.holding());
    }

    fn model_opt(id: &str, tier: CapabilityTier, default_for_tier: bool) -> FallbackModelOption {
        FallbackModelOption {
            id: id.into(),
            tier,
            default_for_tier,
            available: true,
            compatible: true,
        }
    }

    fn candidate(harness: &str, models: Vec<FallbackModelOption>) -> FallbackCandidate {
        let default_model = models.first().map(|model| model.id.clone());
        FallbackCandidate {
            harness: harness.into(),
            label: harness.to_owned(),
            available: true,
            enabled: true,
            access_compatible: true,
            cooled_down_until: None,
            default_model,
            models,
        }
    }

    fn failover_settings(backup: Option<LimitRecoveryTarget>) -> LimitRecoverySettings {
        LimitRecoverySettings { mode: LimitRecoveryMode::Failover, backup }
    }

    #[test]
    fn failover_mode_saves_with_or_without_a_preferred_backup() {
        let db = db();
        let auto = save_settings(&db, &failover_settings(None), |_| true).unwrap();
        assert_eq!(auto.mode, LimitRecoveryMode::Failover);
        assert_eq!(auto.backup, None);
        let preferred = save_settings(
            &db,
            &failover_settings(Some(LimitRecoveryTarget {
                harness: "codex".into(),
                model: Some("gpt-5.6-sol".into()),
                effort: Some(Effort::High),
            })),
            |id| id == "codex",
        )
        .unwrap();
        assert_eq!(preferred.mode, LimitRecoveryMode::Failover);
        assert_eq!(preferred.backup.as_ref().map(|b| b.harness.as_str()), Some("codex"));
        assert!(
            save_settings(
                &db,
                &failover_settings(Some(LimitRecoveryTarget {
                    harness: "unknown".into(),
                    model: None,
                    effort: None,
                })),
                |id| id == "codex",
            )
            .is_err()
        );
    }

    #[test]
    fn failover_selects_eligible_alternate_harness_matching_tier() {
        let claude = candidate(
            "claude",
            vec![model_opt("claude-opus", CapabilityTier::Strong, true)],
        );
        let codex = candidate(
            "codex",
            vec![
                model_opt("gpt-fast", CapabilityTier::Fast, true),
                model_opt("gpt-strong", CapabilityTier::Strong, true),
            ],
        );
        let opencode = candidate(
            "opencode",
            vec![model_opt("kimi-std", CapabilityTier::Standard, true)],
        );
        let selection = select_fallback(
            &sel("claude", "claude-opus"),
            Some(CapabilityTier::Strong),
            None,
            &[claude, codex, opencode],
            &RoutingConstraints::default(),
            now(),
        );
        assert_eq!(
            selection,
            FallbackSelection::Selected {
                target: Selection {
                    harness: "codex".into(),
                    model: Some("gpt-strong".into()),
                    effort: None,
                },
                reason: "selected eligible alternate harness codex".into(),
            }
        );
    }

    #[test]
    fn failover_respects_pinned_harness_and_pauses_cleanly() {
        let claude = candidate("claude", vec![model_opt("opus", CapabilityTier::Strong, true)]);
        let codex = candidate("codex", vec![model_opt("gpt", CapabilityTier::Strong, true)]);
        let constraints = RoutingConstraints {
            pinned_harness: Some("claude".into()),
            ..Default::default()
        };
        let selection = select_fallback(
            &sel("claude", "opus"),
            Some(CapabilityTier::Strong),
            None,
            &[claude.clone(), codex.clone()],
            &constraints,
            now(),
        );
        let FallbackSelection::NoneAvailable { explanation, excluded } = selection else {
            panic!("pinned exhausted harness must never silently switch away");
        };
        assert!(explanation.contains("pinned to claude"), "{explanation}");
        assert!(excluded.contains(&("codex".into(), IneligibleReason::PinnedElsewhere("claude".into()))));

        let opencode = candidate("opencode", vec![model_opt("kimi", CapabilityTier::Strong, true)]);
        let pinned_opencode = RoutingConstraints {
            pinned_harness: Some("opencode".into()),
            ..Default::default()
        };
        let selected = select_fallback(
            &sel("claude", "opus"),
            Some(CapabilityTier::Strong),
            None,
            &[claude, codex, opencode],
            &pinned_opencode,
            now(),
        );
        assert!(
            matches!(selected, FallbackSelection::Selected { ref target, .. } if target.harness == "opencode"),
            "{selected:?}"
        );
    }

    #[test]
    fn failover_skips_cooled_down_disabled_excluded_and_access_incompatible_harnesses() {
        let claude = candidate("claude", vec![model_opt("opus", CapabilityTier::Strong, true)]);
        let mut codex = candidate("codex", vec![model_opt("gpt", CapabilityTier::Strong, true)]);
        codex.cooled_down_until = Some(now() + Duration::hours(1));
        let mut opencode = candidate("opencode", vec![model_opt("kimi", CapabilityTier::Strong, true)]);
        opencode.enabled = false;
        let mut cursor = candidate("cursor", vec![model_opt("cur", CapabilityTier::Strong, true)]);
        cursor.access_compatible = false;
        let mut grok = candidate("grok", vec![model_opt("grok-1", CapabilityTier::Strong, true)]);
        grok.available = false;
        let pi = candidate("pi", vec![model_opt("pi-1", CapabilityTier::Standard, true)]);
        let extra = candidate("custom", vec![model_opt("c-1", CapabilityTier::Strong, true)]);

        let constraints = RoutingConstraints {
            excluded_harnesses: vec!["pi".into()],
            ..Default::default()
        };
        let selection = select_fallback(
            &sel("claude", "opus"),
            Some(CapabilityTier::Strong),
            None,
            &[claude, codex, opencode, cursor, grok, pi, extra],
            &constraints,
            now(),
        );
        assert!(
            matches!(selection, FallbackSelection::Selected { ref target, .. } if target.harness == "custom" && target.model.as_deref() == Some("c-1")),
            "{selection:?}"
        );

        let mut codex_expired = candidate("codex", vec![model_opt("gpt", CapabilityTier::Strong, true)]);
        codex_expired.cooled_down_until = Some(now());
        let expired_selection = select_fallback(
            &sel("claude", "opus"),
            Some(CapabilityTier::Strong),
            None,
            &[candidate("claude", vec![model_opt("opus", CapabilityTier::Strong, true)]), codex_expired],
            &RoutingConstraints::default(),
            now(),
        );
        assert!(
            matches!(expired_selection, FallbackSelection::Selected { ref target, .. } if target.harness == "codex"),
            "cooldown ending at exactly now must be eligible: {expired_selection:?}"
        );
    }

    #[test]
    fn failover_prefers_configured_backup_when_eligible_else_falls_back() {
        let claude = candidate("claude", vec![model_opt("opus", CapabilityTier::Strong, true)]);
        let codex = candidate("codex", vec![model_opt("gpt", CapabilityTier::Strong, true)]);
        let mut opencode = candidate(
            "opencode",
            vec![model_opt("kimi", CapabilityTier::Standard, true)],
        );
        let preferred = Selection {
            harness: "opencode".into(),
            model: Some("kimi".into()),
            effort: Some("medium".into()),
        };
        let first = select_fallback(
            &sel("claude", "opus"),
            Some(CapabilityTier::Strong),
            Some(&preferred),
            &[claude.clone(), codex.clone(), opencode.clone()],
            &RoutingConstraints::default(),
            now(),
        );
        assert_eq!(
            first,
            FallbackSelection::Selected {
                target: preferred.clone(),
                reason: "selected preferred fallback opencode".into(),
            }
        );

        opencode.cooled_down_until = Some(now() + Duration::minutes(30));
        let second = select_fallback(
            &sel("claude", "opus"),
            Some(CapabilityTier::Strong),
            Some(&preferred),
            &[claude, codex, opencode],
            &RoutingConstraints::default(),
            now(),
        );
        assert!(
            matches!(second, FallbackSelection::Selected { ref target, .. } if target.harness == "codex"),
            "{second:?}"
        );
    }

    #[test]
    fn failover_pauses_cleanly_with_actionable_reason_when_no_fallback_exists() {
        let claude = candidate("claude", vec![model_opt("opus", CapabilityTier::Strong, true)]);
        let mut codex = candidate("codex", vec![model_opt("gpt", CapabilityTier::Strong, true)]);
        codex.cooled_down_until = Some(now() + Duration::hours(2));
        let db = db();
        set(&db, &failover_settings(None));
        let decision = observe_with_candidates(
            &db,
            "chat",
            LimitKind::Usage,
            "usage limit",
            Some(now() + Duration::hours(1)),
            Some(CapabilityTier::Strong),
            &[claude, codex],
            &RoutingConstraints::default(),
            now(),
        )
        .unwrap();
        let Decision::Pause { reason } = decision else {
            panic!("must pause cleanly when every alternate is cooled down: {decision:?}");
        };
        assert!(reason.contains("usage limit"), "{reason}");
        let row = get(&db, "chat").unwrap().unwrap();
        assert_eq!(row.state, LimitRecoveryState::Paused);
        assert_eq!(row.outcome.as_deref(), Some(reason.as_str()));
        assert!(!row.switches_model);
        assert!(!has_pending(&db));
        let view = status(&db, "chat").unwrap().recovery.unwrap();
        assert_eq!(view.state, LimitRecoveryState::Paused);
        assert_eq!(view.from.as_ref().map(|f| f.harness.as_str()), Some("claude"));

        assert!(cancel_for_user_input(&db, "chat", now()).unwrap());
        assert_eq!(get(&db, "chat").unwrap().unwrap().state, LimitRecoveryState::Cancelled);
    }

    #[test]
    fn backup_mode_pauses_cleanly_when_backup_is_ineligible() {
        let claude = candidate("claude", vec![model_opt("opus", CapabilityTier::Strong, true)]);
        let mut codex = candidate("codex", vec![model_opt("gpt-5.5", CapabilityTier::Strong, true)]);
        codex.cooled_down_until = Some(now() + Duration::hours(1));
        let decision = plan_with_fallback(
            &backup("codex", "gpt-5.5"),
            LimitKind::Usage,
            None,
            &sel("claude", "opus"),
            Some(CapabilityTier::Strong),
            &[claude, codex],
            &RoutingConstraints::default(),
            None,
            now(),
        );
        let Decision::Pause { reason } = decision else {
            panic!("ineligible backup must pause cleanly: {decision:?}");
        };
        assert!(reason.contains("usage limit"), "{reason}");
    }

    #[test]
    fn chained_failover_never_bounces_back_to_exhausted_harness() {
        let db = db();
        set(&db, &failover_settings(None));
        let claude = candidate("claude", vec![model_opt("opus", CapabilityTier::Strong, true)]);
        let codex = candidate("codex", vec![model_opt("gpt", CapabilityTier::Strong, true)]);

        let first = observe_with_candidates(
            &db,
            "chat",
            LimitKind::Usage,
            "usageLimitExceeded",
            None,
            Some(CapabilityTier::Strong),
            &[claude.clone(), codex.clone()],
            &RoutingConstraints::default(),
            now(),
        )
        .unwrap();
        assert!(
            matches!(first, Decision::Schedule { ref target, switches_model: true, attempts: 1, .. } if target.harness == "codex"),
            "{first:?}"
        );
        let db = crate::runtime::DbLock::new(db);
        let actions = Recorder::default();
        let report = tick(&db, &actions, now()).unwrap();
        assert_eq!(report.acted, vec!["chat".to_owned()]);
        assert_eq!(
            *actions.calls.lock().unwrap(),
            vec!["switch chat codex:gpt".to_owned(), "send chat continue-on-failover".to_owned()]
        );
        db.lock()
            .unwrap()
            .execute("UPDATE sessions SET harness='codex',model='gpt' WHERE id='chat'", [])
            .unwrap();
        let mut claude_cooled = claude;
        claude_cooled.cooled_down_until = Some(now() + Duration::hours(1));
        let second = observe_with_candidates(
            &db.lock().unwrap(),
            "chat",
            LimitKind::Usage,
            "rateLimitExceeded",
            None,
            Some(CapabilityTier::Strong),
            &[claude_cooled, codex],
            &RoutingConstraints::default(),
            now() + Duration::minutes(1),
        )
        .unwrap();
        assert!(
            matches!(second, Decision::Pause { .. }),
            "must pause rather than bounce back to cooled-down claude: {second:?}"
        );
        assert_eq!(
            get(&db.lock().unwrap(), "chat").unwrap().unwrap().state,
            LimitRecoveryState::Paused
        );
    }

    #[test]
    fn standalone_chat_cooldown_is_visible_to_candidates_and_session_cooldown() {
        let db = db();
        crate::learning_router::mark_harness_quota_exhausted_until(
            &db,
            crate::learning_router::GLOBAL_COOLDOWN_SCOPE,
            "claude",
            "usage limit",
            "chat",
            Some(Utc::now() + Duration::hours(2)),
        )
        .unwrap();
        let cooldown = crate::learning_router::session_harness_cooldown(&db, "chat")
            .expect("standalone chat must see its own global cooldown");
        assert_eq!(cooldown.0, "claude");
        let active = crate::learning_router::active_harness_cooldowns(&db, Utc::now()).unwrap();
        assert!(active.contains_key("claude"));
    }

    #[test]
    fn check_explicit_target_covers_every_ineligibility_reason_and_same_harness_cooldown() {
        let claude = candidate("claude", vec![model_opt("opus", CapabilityTier::Strong, true), model_opt("sonnet", CapabilityTier::Standard, true)]);
        let mut codex = candidate("codex", vec![model_opt("gpt-5", CapabilityTier::Strong, true)]);
        let current = sel("claude", "opus");
        let target = sel("codex", "gpt-5");

        assert!(check_explicit_target(&current, &target, &[claude.clone(), codex.clone()], &RoutingConstraints::default(), now()).is_ok());

        let mut claude_cooled = claude.clone();
        claude_cooled.cooled_down_until = Some(now() + Duration::hours(1));
        assert!(check_explicit_target(&current, &sel("claude", "sonnet"), &[claude_cooled.clone()], &RoutingConstraints::default(), now()).is_ok());

        codex.cooled_down_until = Some(now());
        assert!(check_explicit_target(&current, &target, &[claude.clone(), codex.clone()], &RoutingConstraints::default(), now()).is_ok());
        codex.cooled_down_until = Some(now() + Duration::seconds(1));
        assert!(check_explicit_target(&current, &target, &[claude.clone(), codex.clone()], &RoutingConstraints::default(), now()).unwrap_err().contains("usage limit"));
        codex.cooled_down_until = None;

        let pinned = RoutingConstraints { pinned_harness: Some("claude".into()), ..Default::default() };
        assert!(check_explicit_target(&current, &target, &[claude.clone(), codex.clone()], &pinned, now()).unwrap_err().contains("pinned to claude"));
        let excluded_h = RoutingConstraints { excluded_harnesses: vec!["codex".into()], ..Default::default() };
        assert!(check_explicit_target(&current, &target, &[claude.clone(), codex.clone()], &excluded_h, now()).unwrap_err().contains("excluded"));

        assert!(check_explicit_target(&current, &target, &[claude.clone()], &RoutingConstraints::default(), now()).unwrap_err().contains("not installed"));
        let mut unavail = codex.clone(); unavail.available = false;
        assert!(check_explicit_target(&current, &target, &[unavail], &RoutingConstraints::default(), now()).unwrap_err().contains("unavailable"));
        let mut disabled = codex.clone(); disabled.enabled = false;
        assert!(check_explicit_target(&current, &target, &[disabled], &RoutingConstraints::default(), now()).unwrap_err().contains("disabled"));
        let mut no_access = codex.clone(); no_access.access_compatible = false;
        assert!(check_explicit_target(&current, &target, &[no_access], &RoutingConstraints::default(), now()).unwrap_err().contains("access level"));
        let excluded_m = RoutingConstraints { excluded_models: vec!["codex:gpt-5".into()], ..Default::default() };
        assert!(check_explicit_target(&current, &target, &[codex.clone()], &excluded_m, now()).unwrap_err().contains("excluded"));
        assert!(check_explicit_target(&current, &sel("codex", "missing-model"), &[codex], &RoutingConstraints::default(), now()).unwrap_err().contains("unavailable"));
    }

    #[test]
    fn summarize_no_fallback_and_ranking_cover_every_branch() {
        let claude = candidate("claude", vec![model_opt("opus", CapabilityTier::Strong, true)]);
        let current = sel("claude", "opus");

        let FallbackSelection::NoneAvailable { explanation, .. } = select_fallback(&current, None, None, &[claude.clone()], &RoutingConstraints::default(), now()) else { panic!() };
        assert!(explanation.contains("No alternate harness is installed"));

        let codex = candidate("codex", vec![model_opt("gpt", CapabilityTier::Strong, true)]);
        let ex = RoutingConstraints { excluded_harnesses: vec!["codex".into()], ..Default::default() };
        let FallbackSelection::NoneAvailable { explanation, .. } = select_fallback(&current, None, None, &[claude.clone(), codex.clone()], &ex, now()) else { panic!() };
        assert!(explanation.contains("excluded by your routing settings"));

        let mut bad_access = codex.clone(); bad_access.access_compatible = false;
        let FallbackSelection::NoneAvailable { explanation, .. } = select_fallback(&current, None, None, &[claude.clone(), bad_access], &RoutingConstraints::default(), now()) else { panic!() };
        assert!(explanation.contains("access level"));

        let mut disabled = codex.clone(); disabled.enabled = false;
        let FallbackSelection::NoneAvailable { explanation, .. } = select_fallback(&current, None, None, &[claude.clone(), disabled], &RoutingConstraints::default(), now()) else { panic!() };
        assert!(explanation.contains("installed and enabled"));

        let mut pin_unavail = codex.clone(); pin_unavail.available = false;
        let pin = RoutingConstraints { pinned_harness: Some("codex".into()), ..Default::default() };
        let FallbackSelection::NoneAvailable { explanation, .. } = select_fallback(&current, None, None, &[claude.clone(), pin_unavail], &pin, now()) else { panic!() };
        assert!(explanation.contains("pinned to codex"));

        let opencode = candidate("opencode", vec![model_opt("kimi-std", CapabilityTier::Standard, true)]);
        let pref = RoutingConstraints { preferred_harness: Some("opencode".into()), ..Default::default() };
        let FallbackSelection::Selected { target, reason } = select_fallback(&current, Some(CapabilityTier::Standard), None, &[claude.clone(), codex.clone(), opencode.clone()], &pref, now()) else { panic!() };
        assert_eq!(target.harness, "opencode");
        assert!(reason.contains("workspace default"));

        assert!(harness_rank("codex") < harness_rank("claude"));
        assert!(harness_rank("claude") < harness_rank("opencode"));
        assert!(harness_rank("opencode") < harness_rank("pi"));
        assert!(harness_rank("pi") < harness_rank("cursor"));
        assert!(harness_rank("cursor") < harness_rank("grok"));
        assert!(harness_rank("grok") < harness_rank("custom"));

        let mixed = candidate("codex", vec![
            model_opt("m-fast", CapabilityTier::Fast, true),
            model_opt("m-strong", CapabilityTier::Strong, true),
        ]);
        let FallbackSelection::Selected { target, .. } = select_fallback(&current, Some(CapabilityTier::Standard), None, &[claude, mixed], &RoutingConstraints::default(), now()) else { panic!() };
        assert_eq!(target.model.as_deref(), Some("m-strong"));

        assert!(model_excluded("codex", "gpt-5", &["gpt-5".into()]));
        assert!(model_excluded("codex", "gpt-5", &["codex:gpt-5".into()]));
        assert!(!model_excluded("codex", "gpt-5", &["claude:gpt-5".into()]));
    }

    #[test]
    fn observe_with_descriptors_reads_workspace_routing_constraints_and_descriptors() {
        let db = db();
        db.execute("INSERT INTO workspaces(id,title,status,created_at) VALUES('w1','W','idle','2026-11-15T00:00:00Z')", []).unwrap();
        db.execute("UPDATE sessions SET workspace_id='w1' WHERE id='chat'", []).unwrap();
        crate::learning_router::save_preferences(
            &db,
            "w1",
            &crate::learning_router::RouterPreferences {
                pinned_harness: Some("claude".into()),
                ..Default::default()
            },
        )
        .unwrap();
        set(&db, &failover_settings(None));
        let make_descriptor = |id: &str, label: &str, model_id: &str| AdapterDescriptor {
            id: id.into(),
            label: label.into(),
            available: true,
            unavailable_kind: None,
            unavailable_reason: None,
            auth_state: crate::model::AuthState::SignedIn,
            version: None,
            capabilities: vec![],
            sandbox_modes: vec![],
            default_model: Some(model_id.into()),
            models: vec![crate::model::ModelOption {
                id: model_id.into(),
                label: model_id.into(),
                tier: CapabilityTier::Strong,
                available: true,
                compatible: true,
                lifecycle: crate::model::ModelLifecycle::Stable,
                source: crate::model::ModelCatalogSource::RuntimeApi,
                supported_effort_levels: vec![],
                speed_tiers: vec![],
                default_for_tier: true,
            }],
            model_catalog: crate::model::ModelCatalogDiagnostics::default(),
        };
        let descriptors = vec![
            make_descriptor("claude", "Claude", "opus"),
            make_descriptor("codex", "Codex", "gpt"),
        ];
        assert_eq!(current_model_tier(&descriptors, &sel("claude", "opus")), Some(CapabilityTier::Strong));
        let constraints = routing_constraints_for_session(&db, "chat");
        assert_eq!(constraints.pinned_harness.as_deref(), Some("claude"));
        let decision = observe_with_descriptors(&db, &descriptors, "chat", LimitKind::Usage, "usage limit", None, now()).unwrap();
        assert!(matches!(decision, Decision::Pause { ref reason } if reason.contains("pinned to claude")), "{decision:?}");

        crate::learning_router::save_preferences(&db, "w1", &crate::learning_router::RouterPreferences::default()).unwrap();
        let decision = observe_with_descriptors(&db, &descriptors, "chat", LimitKind::Usage, "usage limit", None, now() + Duration::seconds(5)).unwrap();
        assert!(matches!(decision, Decision::Schedule { ref target, switches_model: true, .. } if target.harness == "codex" && target.model.as_deref() == Some("gpt")), "{decision:?}");
        let failover_events: i64 = db
            .query_row("SELECT COUNT(*) FROM events WHERE entity_id='chat' AND kind='limit_recovery.failover_selected'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(failover_events, 1);
    }

    #[test]
    fn tick_records_distinct_outcomes_for_resume_backup_and_failover() {
        let base = now();
        let make_row = |session_id: &str, mode: LimitRecoveryMode, switches_model: bool, target: Selection| Recovery {
            session_id: session_id.into(),
            mode,
            state: LimitRecoveryState::Pending,
            signal: "usage limit".into(),
            reset_at: Some(base),
            due_at: base,
            from: sel("claude", "opus"),
            target,
            switches_model,
            attempts: 1,
            outcome: None,
            observed_at: base,
            updated_at: base,
        };

        let db = crate::runtime::DbLock::new(db());
        {
            let guard = lock(&db);
            for id in ["chat-resume", "chat-backup", "chat-failover"] {
                guard
                    .execute(
                        "INSERT INTO sessions(id,workspace_id,harness,label,status,model,effort) VALUES(?1,NULL,'claude','Chat','failed','opus','high')",
                        [id],
                    )
                    .unwrap();
            }
            upsert(&guard, &make_row("chat-resume", LimitRecoveryMode::Resume, false, sel("claude", "opus"))).unwrap();
            upsert(&guard, &make_row("chat-backup", LimitRecoveryMode::Backup, true, sel("claude", "sonnet"))).unwrap();
            upsert(&guard, &make_row("chat-failover", LimitRecoveryMode::Failover, true, sel("codex", "gpt"))).unwrap();
        }
        let actions = Recorder::default();
        let report = tick(&db, &actions, base + Duration::seconds(1)).unwrap();
        assert_eq!(report.acted.len(), 3);

        let guard = lock(&db);
        assert_eq!(get(&guard, "chat-resume").unwrap().unwrap().outcome.as_deref(), Some("continued after the reset"));
        assert_eq!(get(&guard, "chat-backup").unwrap().unwrap().outcome.as_deref(), Some("switched to the backup model and continued"));
        assert_eq!(get(&guard, "chat-failover").unwrap().unwrap().outcome.as_deref(), Some("failed over from claude to codex and continued"));
    }

    type Calls = std::sync::Arc<Mutex<Vec<String>>>;

    struct Candidate {
        id: &'static str,
        sandbox_modes: Vec<SandboxMode>,
        capability_sandboxes: Option<Vec<SandboxMode>>,
        refuse: Option<&'static str>,
        calls: Calls,
    }

    impl Candidate {
        fn new(id: &'static str, calls: &Calls) -> Self {
            Self {
                id,
                sandbox_modes: SandboxMode::ALL.to_vec(),
                capability_sandboxes: None,
                refuse: None,
                calls: calls.clone(),
            }
        }

        fn note(&self, what: &str) {
            crate::runtime::assert_not_holding_db_for_process("failover candidate check");
            self.calls.lock().unwrap().push(format!("{what} {}", self.id));
        }
    }

    impl crate::adapters::HarnessAdapter for Candidate {
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
        fn descriptor(&self) -> AdapterDescriptor {
            crate::runtime::assert_not_holding_db_for_process("failover candidate descriptor");
            let model = |id: &str| crate::model::ModelOption {
                id: id.into(),
                label: id.into(),
                tier: CapabilityTier::Strong,
                available: true,
                compatible: true,
                lifecycle: crate::model::ModelLifecycle::Stable,
                source: crate::model::ModelCatalogSource::RuntimeApi,
                supported_effort_levels: vec![],
                speed_tiers: vec![],
                default_for_tier: true,
            };
            let default_model = if self.id == "claude" { "opus" } else { "gpt" };
            AdapterDescriptor {
                id: self.id.into(),
                label: self.id.into(),
                available: true,
                unavailable_kind: None,
                unavailable_reason: None,
                auth_state: crate::model::AuthState::SignedIn,
                version: None,
                capabilities: vec![],
                sandbox_modes: self.sandbox_modes.clone(),
                default_model: Some(default_model.into()),
                models: vec![model(default_model)],
                model_catalog: crate::model::ModelCatalogDiagnostics::default(),
            }
        }
        fn start(&self, _request: StartRequest<'_>) -> Result<crate::adapters::StartedAdapter, BridgeError> {
            self.note("start");
            Err(BridgeError::Invalid("a candidate is never started".into()))
        }
        fn start_chat(
            &self,
            _request: StartRequest<'_>,
            _tools: Option<&crate::tool_selection::ToolLaunch>,
        ) -> Result<crate::adapters::StartedAdapter, BridgeError> {
            self.note("start_chat");
            Err(BridgeError::Invalid("a candidate is never started".into()))
        }
        fn resume(&self, _request: crate::adapters::ResumeRequest<'_>) -> Result<crate::adapters::StartedAdapter, BridgeError> {
            self.note("resume");
            Err(BridgeError::Invalid("a candidate is never resumed".into()))
        }
        fn supports_native_resume(&self) -> bool {
            false
        }
        fn normalize(&self, _value: &serde_json::Value) -> Vec<crate::agent::NormalizedEvent> {
            vec![]
        }
        fn host_capabilities(&self, descriptor: &AdapterDescriptor) -> crate::harness_lifecycle::HostCapabilities {
            self.note("capabilities");
            let mut capabilities = crate::harness_lifecycle::HostCapabilities::derive(descriptor, false, false, false);
            if let Some(modes) = &self.capability_sandboxes {
                capabilities.sandbox_modes = modes.clone();
            }
            capabilities
        }
        fn prepare(&self, launch: &crate::harness_lifecycle::PreparedLaunch<'_>) -> Result<(), BridgeError> {
            self.note("prepare");
            let request = launch.start_request();
            assert!(request.interactive);
            assert!(request.briefing.is_none() && request.read_only_sandbox.is_none() && request.account.is_none());
            match self.refuse {
                Some(reason) => Err(BridgeError::Invalid(reason.into())),
                None => Ok(()),
            }
        }
    }

    fn registry_of(candidates: Vec<Candidate>) -> AdapterRegistry {
        let mut registry = AdapterRegistry::empty();
        for candidate in candidates {
            registry.register(Box::new(candidate)).unwrap();
        }
        registry
    }

    fn launch(write_mode: Option<WriteMode>) -> FailoverLaunch {
        FailoverLaunch { session_id: "chat".into(), cwd: "/tmp/chat".into(), write_mode, speed: None }
    }

    fn launches(calls: &Calls) -> Vec<String> {
        calls
            .lock()
            .unwrap()
            .iter()
            .filter(|call| call.starts_with("start") || call.starts_with("resume"))
            .cloned()
            .collect()
    }

    #[test]
    fn failover_launch_reads_the_chat_cwd_and_speed_and_maps_its_write_mode() {
        let db = db();
        assert_eq!(FailoverLaunch::read(&db, "nobody").unwrap(), None);
        db.execute("INSERT INTO workspaces(id,title,status,created_at,path) VALUES('w1','W','idle','2026-11-15T00:00:00Z','/work/w1')", []).unwrap();
        db.execute("UPDATE sessions SET workspace_id='w1',speed='fast' WHERE id='chat'", []).unwrap();
        assert_eq!(
            FailoverLaunch::read(&db, "chat").unwrap(),
            Some(FailoverLaunch {
                session_id: "chat".into(),
                cwd: "/work/w1".into(),
                write_mode: None,
                speed: Some("fast".into()),
            })
        );
        db.execute("UPDATE sessions SET cwd='/work/w1/sub' WHERE id='chat'", []).unwrap();
        assert_eq!(FailoverLaunch::read(&db, "chat").unwrap().unwrap().cwd, "/work/w1/sub");

        assert_eq!(launch(None).sandbox(), None);
        assert_eq!(launch(Some(WriteMode::ReadOnly)).sandbox(), Some(SandboxMode::ReadOnly));
        assert_eq!(launch(Some(WriteMode::Shared)).sandbox(), Some(SandboxMode::WorkspaceWrite));
        assert_eq!(launch(Some(WriteMode::Isolated)).sandbox(), Some(SandboxMode::WorkspaceWrite));
        assert_eq!(launch(Some(WriteMode::Full)).sandbox(), Some(SandboxMode::DangerFullAccess));
    }

    #[test]
    fn check_candidate_needs_the_chat_sandbox_in_host_capabilities() {
        let calls = Calls::default();
        let mut claude = Candidate::new("claude", &calls);
        claude.capability_sandboxes = Some(vec![SandboxMode::ReadOnly, SandboxMode::WorkspaceWrite]);
        let registry = registry_of(vec![claude]);
        let target = sel("claude", "opus");

        let refused = check_candidate(&registry, &launch(Some(WriteMode::Full)), &target).unwrap_err();
        assert_eq!(refused, "claude cannot enforce this chat's full access");
        assert_eq!(*calls.lock().unwrap(), vec!["capabilities claude"], "prepare is not asked after a capability refusal");

        calls.lock().unwrap().clear();
        assert_eq!(check_candidate(&registry, &launch(Some(WriteMode::Shared)), &target), Ok(()));
        assert_eq!(check_candidate(&registry, &launch(None), &target), Ok(()));
        assert!(calls.lock().unwrap().contains(&"prepare claude".to_owned()));

        assert_eq!(
            check_candidate(&registry, &launch(None), &sel("nobody", "x")).unwrap_err(),
            "nobody is not registered"
        );
        assert!(launches(&calls).is_empty());
    }

    #[test]
    fn check_candidate_returns_a_refused_prepare_and_starts_nothing() {
        let calls = Calls::default();
        let mut codex = Candidate::new("codex", &calls);
        codex.refuse = Some("codex cannot take this chat");
        let mut claude = Candidate::new("claude", &calls);
        claude.sandbox_modes = vec![SandboxMode::ReadOnly];
        claude.capability_sandboxes = Some(SandboxMode::ALL.to_vec());
        let registry = registry_of(vec![codex, claude]);

        assert_eq!(
            check_candidate(&registry, &launch(None), &sel("codex", "gpt")).unwrap_err(),
            "codex cannot take this chat"
        );
        let gate = check_candidate(&registry, &launch(Some(WriteMode::Shared)), &sel("claude", "opus")).unwrap_err();
        assert!(gate.contains("cannot enforce the requested worker sandbox"), "{gate}");
        assert!(launches(&calls).is_empty(), "{:?}", calls.lock().unwrap());
    }

    #[test]
    fn checked_selection_drops_a_refused_candidate_and_asks_in_rank_order() {
        let candidates = [
            candidate("claude", vec![model_opt("opus", CapabilityTier::Strong, true)]),
            candidate("codex", vec![model_opt("gpt", CapabilityTier::Strong, true)]),
            candidate("opencode", vec![model_opt("kimi", CapabilityTier::Strong, true)]),
            candidate("grok", vec![model_opt("grok-4", CapabilityTier::Strong, true)]),
        ];
        let current = sel("claude", "opus");
        let unchecked = select_fallback(&current, Some(CapabilityTier::Strong), None, &candidates, &RoutingConstraints::default(), now());
        let FallbackSelection::Selected { target: first, .. } = unchecked else { panic!("{unchecked:?}") };
        assert_eq!(first.harness, "codex");

        let mut asked = Vec::new();
        let selection = select_fallback_checked(
            &current,
            Some(CapabilityTier::Strong),
            None,
            &candidates,
            &RoutingConstraints::default(),
            now(),
            &mut |target| {
                asked.push(target.harness.clone());
                if target.harness == "codex" {
                    Err("codex refused".into())
                } else {
                    Ok(())
                }
            },
        );
        assert_eq!(
            selection,
            FallbackSelection::Selected {
                target: Selection { harness: "opencode".into(), model: Some("kimi".into()), effort: None },
                reason: "selected eligible alternate harness opencode".into(),
            }
        );
        assert_eq!(asked, vec!["codex", "opencode"]);

        let preferred = sel("grok", "grok-4");
        let selection = select_fallback_checked(
            &current,
            Some(CapabilityTier::Strong),
            Some(&preferred),
            &candidates,
            &RoutingConstraints::default(),
            now(),
            &mut |target| if target.harness == "grok" { Err("grok refused".into()) } else { Ok(()) },
        );
        assert!(matches!(selection, FallbackSelection::Selected { ref target, .. } if target.harness == "codex"), "{selection:?}");
    }

    #[test]
    fn every_candidate_refused_pauses_with_each_refusal() {
        let candidates = [
            candidate("claude", vec![model_opt("opus", CapabilityTier::Strong, true)]),
            candidate("codex", vec![model_opt("gpt", CapabilityTier::Strong, true)]),
            candidate("grok", vec![model_opt("grok-4", CapabilityTier::Strong, true)]),
        ];
        let selection = select_fallback_checked(
            &sel("claude", "opus"),
            None,
            None,
            &candidates,
            &RoutingConstraints::default(),
            now(),
            &mut |target| Err(format!("{} said no", target.harness)),
        );
        let FallbackSelection::NoneAvailable { explanation, excluded } = selection else { panic!("{selection:?}") };
        assert_eq!(
            excluded,
            vec![
                ("claude".to_owned(), IneligibleReason::SameAsExhausted),
                ("codex".to_owned(), IneligibleReason::LaunchRefused("codex said no".into())),
                ("grok".to_owned(), IneligibleReason::LaunchRefused("grok said no".into())),
            ]
        );
        assert_eq!(
            explanation,
            "No alternate harness could take this chat (codex: codex said no; grok: grok said no). Switch models manually, adjust access settings, or wait for the limit to reset."
        );

        let decision = plan_with_fallback_checked(
            &failover_settings(None),
            LimitKind::Usage,
            None,
            &sel("claude", "opus"),
            None,
            &candidates,
            &RoutingConstraints::default(),
            None,
            now(),
            &mut |target| Err(format!("{} said no", target.harness)),
        );
        assert_eq!(decision, Decision::Pause { reason: explanation });
    }

    #[test]
    fn a_refusal_beside_other_exclusions_still_names_its_reason() {
        let mut disabled = candidate("opencode", vec![model_opt("kimi", CapabilityTier::Strong, true)]);
        disabled.enabled = false;
        let candidates = [
            candidate("claude", vec![model_opt("opus", CapabilityTier::Strong, true)]),
            candidate("codex", vec![model_opt("gpt", CapabilityTier::Strong, true)]),
            disabled,
        ];
        let refuse_codex = |target: &Selection| -> Result<(), String> {
            if target.harness == "codex" { Err("credential policy".into()) } else { Ok(()) }
        };
        let FallbackSelection::NoneAvailable { explanation, .. } = select_fallback_checked(
            &sel("claude", "opus"),
            None,
            None,
            &candidates,
            &RoutingConstraints::default(),
            now(),
            &mut |target| refuse_codex(target),
        ) else { panic!() };
        assert!(explanation.starts_with("No eligible alternate harness"), "{explanation}");
        assert!(explanation.contains("codex: credential policy"), "{explanation}");

        let pin = RoutingConstraints { pinned_harness: Some("codex".into()), ..RoutingConstraints::default() };
        let FallbackSelection::NoneAvailable { explanation, .. } = select_fallback_checked(
            &sel("claude", "opus"),
            None,
            None,
            &candidates,
            &pin,
            now(),
            &mut |target| refuse_codex(target),
        ) else { panic!() };
        assert!(explanation.starts_with("Workspace routing is pinned to codex"), "{explanation}");
        assert!(explanation.contains("codex: credential policy"), "{explanation}");
    }

    #[test]
    fn observe_with_registry_prepares_outside_the_store_lock_and_starts_nothing() {
        let calls = Calls::default();
        let mut codex = Candidate::new("codex", &calls);
        codex.refuse = Some("codex cannot take this chat");
        let registry = registry_of(vec![Candidate::new("claude", &calls), codex]);
        let db = crate::runtime::DbLock::new(db());
        set(&lock(&db), &failover_settings(None));

        let decision = observe_with_registry(&db, &registry, "chat", LimitKind::Usage, "usage limit", None, now()).unwrap();
        let Decision::Pause { reason } = decision else { panic!("{decision:?}") };
        assert!(reason.contains("codex: codex cannot take this chat"), "{reason}");
        let row = get(&lock(&db), "chat").unwrap().unwrap();
        assert_eq!(row.state, LimitRecoveryState::Paused);
        assert_eq!(row.target, sel("claude", "opus"));
        assert!(calls.lock().unwrap().contains(&"prepare codex".to_owned()));
        assert!(!calls.lock().unwrap().contains(&"prepare claude".to_owned()), "the exhausted harness is not prepared");
        assert!(launches(&calls).is_empty());

        let registry = registry_of(vec![Candidate::new("claude", &calls), Candidate::new("codex", &calls)]);
        let decision = observe_with_registry(&db, &registry, "chat", LimitKind::Usage, "usage limit", None, now() + Duration::seconds(5)).unwrap();
        assert!(
            matches!(decision, Decision::Schedule { ref target, switches_model: true, .. } if target.harness == "codex" && target.model.as_deref() == Some("gpt")),
            "{decision:?}"
        );
        assert!(launches(&calls).is_empty());
    }

    #[test]
    fn observe_with_registry_leaves_resume_mode_alone() {
        let calls = Calls::default();
        let mut codex = Candidate::new("codex", &calls);
        codex.refuse = Some("codex cannot take this chat");
        let registry = registry_of(vec![Candidate::new("claude", &calls), codex]);
        let db = crate::runtime::DbLock::new(db());
        set(&lock(&db), &resume());

        let decision = observe_with_registry(&db, &registry, "chat", LimitKind::Usage, "usage limit", None, now()).unwrap();
        assert!(
            matches!(decision, Decision::Schedule { ref target, switches_model: false, .. } if *target == sel("claude", "opus")),
            "{decision:?}"
        );
        let asked: Vec<String> = calls
            .lock()
            .unwrap()
            .iter()
            .filter(|call| !call.starts_with("descriptor"))
            .cloned()
            .collect();
        assert!(asked.is_empty(), "resume asks no candidate: {asked:?}");
    }

    mod fuzz {
        use super::*;
        use proptest::prelude::*;

        fn fuzz_cases(default: u32) -> u32 {
            std::env::var("PROPTEST_CASES").ok().and_then(|value| value.parse().ok()).unwrap_or(default)
        }

        fn any_state() -> impl Strategy<Value = LimitRecoveryState> {
            prop_oneof![
                Just(LimitRecoveryState::Pending),
                Just(LimitRecoveryState::Acting),
                Just(LimitRecoveryState::Done),
                Just(LimitRecoveryState::Cancelled),
                Just(LimitRecoveryState::GaveUp),
                Just(LimitRecoveryState::Expired),
                Just(LimitRecoveryState::Failed),
                Just(LimitRecoveryState::Paused),
            ]
        }

        fn any_selection() -> impl Strategy<Value = Selection> {
            (prop::sample::select(vec!["claude", "codex", "opencode"]), prop::option::of(prop::sample::select(vec!["a", "b", "c"])), prop::option::of(prop::sample::select(vec!["low", "high"])))
                .prop_map(|(harness, model, effort)| Selection { harness: harness.into(), model: model.map(str::to_owned), effort: effort.map(str::to_owned) })
        }

        fn any_settings() -> impl Strategy<Value = LimitRecoverySettings> {
            (
                prop::sample::select(vec![
                    LimitRecoveryMode::Off,
                    LimitRecoveryMode::Resume,
                    LimitRecoveryMode::Backup,
                    LimitRecoveryMode::Failover,
                ]),
                prop::option::of(any_selection()),
            )
                .prop_map(|(mode, backup)| LimitRecoverySettings {
                    mode,
                    backup: backup.map(|selection| LimitRecoveryTarget { harness: selection.harness, model: selection.model, effort: Some(Effort::High) }),
                })
        }

        fn any_tier() -> impl Strategy<Value = CapabilityTier> {
            prop::sample::select(vec![
                CapabilityTier::Fast,
                CapabilityTier::Standard,
                CapabilityTier::Strong,
            ])
        }

        fn any_candidate(harness: &'static str) -> impl Strategy<Value = FallbackCandidate> {
            (
                any::<bool>(),
                any::<bool>(),
                any::<bool>(),
                prop::option::of(-60i64..180i64),
                prop::collection::vec(
                    (
                        prop::sample::select(vec!["m1", "m2", "m3"]),
                        any_tier(),
                        any::<bool>(),
                        any::<bool>(),
                        any::<bool>(),
                    ),
                    0..4,
                ),
            )
                .prop_map(move |(available, enabled, access_compatible, cooldown_min, models)| {
                    FallbackCandidate {
                        harness: harness.into(),
                        label: harness.into(),
                        available,
                        enabled,
                        access_compatible,
                        cooled_down_until: cooldown_min.map(|m| now() + Duration::minutes(m)),
                        default_model: Some("m1".into()),
                        models: models
                            .into_iter()
                            .map(|(id, tier, default_for_tier, m_avail, m_compat)| FallbackModelOption {
                                id: id.into(),
                                tier,
                                default_for_tier,
                                available: m_avail,
                                compatible: m_compat,
                            })
                            .collect(),
                    }
                })
        }

        proptest! {
            #![proptest_config(ProptestConfig { cases: fuzz_cases(2048), ..ProptestConfig::default() })]

            #[test]
            fn plan_invariants(
                settings in any_settings(),
                usage in any::<bool>(),
                reset_minutes in prop::option::of(-600i64..(60 * 24 * 30)),
                current in any_selection(),
                prior in prop::option::of((any_state(), 0u32..10, 0i64..(60 * 24))),
            ) {
                let kind = if usage { LimitKind::Usage } else { LimitKind::Capacity };
                let reset = reset_minutes.map(|minutes| now() + Duration::minutes(minutes));
                let prior = prior.map(|(state, attempts, age)| row(state, attempts, now() - Duration::minutes(age)));
                match plan(&settings, kind, reset, &current, prior.as_ref(), now()) {
                    Decision::Ignore(_) => prop_assert!(settings.mode == LimitRecoveryMode::Off || !usage),
                    Decision::GiveUp { attempts } => {
                        prop_assert!(attempts >= MAX_ATTEMPTS);
                        prop_assert!(prior.is_some_and(|row| row.state == LimitRecoveryState::Done));
                    }
                    Decision::Pause { reason } => {
                        prop_assert!(usage && matches!(settings.mode, LimitRecoveryMode::Failover | LimitRecoveryMode::Backup));
                        prop_assert!(!reason.trim().is_empty());
                    }
                    Decision::Schedule { due_at, target, switches_model, attempts } => {
                        prop_assert!(usage && settings.mode != LimitRecoveryMode::Off);
                        prop_assert!((1..=MAX_ATTEMPTS).contains(&attempts));
                        prop_assert!(due_at >= now());
                        if switches_model {
                            prop_assert!(matches!(settings.mode, LimitRecoveryMode::Backup | LimitRecoveryMode::Failover));
                            prop_assert_eq!(due_at, now());
                            prop_assert!(!target.same_model(&current));
                        } else {
                            prop_assert_eq!(&target, &current);
                            let bound = match reset { Some(reset) if reset > now() => reset + RESET_GRACE, _ => now() + MAX_PROBE };
                            prop_assert!(due_at <= bound && due_at > now());
                        }
                    }
                }
            }

            #[test]
            fn select_fallback_invariants(
                current_harness in prop::sample::select(vec!["claude", "codex", "opencode"]),
                current_tier in prop::option::of(any_tier()),
                c1 in any_candidate("claude"),
                c2 in any_candidate("codex"),
                c3 in any_candidate("opencode"),
                pinned_harness in prop::option::of(prop::sample::select(vec!["claude", "codex", "opencode"])),
                pinned_model in prop::option::of(prop::sample::select(vec!["m1", "m2", "m3"])),
                excluded_harnesses in prop::collection::vec(prop::sample::select(vec!["claude", "codex", "opencode"]), 0..3),
                excluded_models in prop::collection::vec(prop::sample::select(vec!["m1", "m2", "m3"]), 0..3),
                preferred_backup in prop::option::of(any_selection()),
            ) {
                let current = sel(current_harness, "m1");
                let candidates = vec![c1, c2, c3];
                let constraints = RoutingConstraints {
                    pinned_harness: pinned_harness.map(str::to_owned),
                    pinned_model: pinned_model.map(str::to_owned),
                    excluded_harnesses: excluded_harnesses.into_iter().map(str::to_owned).collect(),
                    excluded_models: excluded_models.into_iter().map(str::to_owned).collect(),
                    preferred_harness: None,
                };
                match select_fallback(
                    &current,
                    current_tier,
                    preferred_backup.as_ref(),
                    &candidates,
                    &constraints,
                    now(),
                ) {
                    FallbackSelection::Selected { target, reason } => {
                        prop_assert!(!reason.trim().is_empty());
                        prop_assert!(!target.harness.eq_ignore_ascii_case(&current.harness));
                        if let Some(pin) = constraints.pinned_harness.as_deref() {
                            prop_assert!(target.harness.eq_ignore_ascii_case(pin));
                        }
                        prop_assert!(
                            !constraints.excluded_harnesses.iter().any(|ex| ex.eq_ignore_ascii_case(&target.harness))
                        );
                        let chosen = candidates
                            .iter()
                            .find(|c| c.harness.eq_ignore_ascii_case(&target.harness))
                            .expect("selected harness must exist in candidates");
                        prop_assert!(chosen.available && chosen.enabled && chosen.access_compatible);
                        prop_assert!(chosen.cooled_down_until.is_none_or(|until| until <= now()));
                        if let Some(model_id) = target.model.as_deref() {
                            prop_assert!(!model_excluded(&chosen.harness, model_id, &constraints.excluded_models));
                            if let Some(pin_model) = constraints.pinned_model.as_deref() {
                                prop_assert!(model_id.eq_ignore_ascii_case(pin_model));
                            }
                            if !chosen.models.is_empty() {
                                prop_assert!(chosen.models.iter().any(|m| m.id == model_id && m.available && m.compatible));
                            }
                        } else {
                            prop_assert!(chosen.models.is_empty());
                            prop_assert!(constraints.pinned_model.is_none());
                        }
                    }
                    FallbackSelection::NoneAvailable { explanation, .. } => {
                        prop_assert!(!explanation.trim().is_empty());
                        let pinned_to_current = constraints
                            .pinned_harness
                            .as_deref()
                            .is_some_and(|pin| pin.eq_ignore_ascii_case(&current.harness));
                        if !pinned_to_current {
                            for candidate in &candidates {
                                let basic_ok = !candidate.harness.eq_ignore_ascii_case(&current.harness)
                                    && constraints.pinned_harness.as_deref().is_none_or(|p| candidate.harness.eq_ignore_ascii_case(p))
                                    && !constraints.excluded_harnesses.iter().any(|e| e.eq_ignore_ascii_case(&candidate.harness))
                                    && candidate.available
                                    && candidate.enabled
                                    && candidate.access_compatible
                                    && candidate.cooled_down_until.is_none_or(|until| until <= now());
                                if basic_ok {
                                    prop_assert!(
                                        pick_model_for_candidate(candidate, current_tier, preferred_backup.as_ref(), &constraints).is_none(),
                                        "candidate {} had an eligible model yet NoneAvailable was returned",
                                        candidate.harness
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }

        proptest! {
            #![proptest_config(ProptestConfig { cases: fuzz_cases(256), ..ProptestConfig::default() })]

            #[test]
            fn store_and_tick_interleavings(
                mode in prop::sample::select(vec![LimitRecoveryMode::Off, LimitRecoveryMode::Resume, LimitRecoveryMode::Backup]),
                steps in prop::collection::vec((0u8..8, 0i64..240), 1..30),
            ) {
                let db = db();
                set(&db, &LimitRecoverySettings { mode, backup: Some(LimitRecoveryTarget { harness: "codex".into(), model: Some("gpt".into()), effort: None }) });
                let db = crate::runtime::DbLock::new(db);
                let actions = Recorder::default();
                let mut clock = now();
                let mut scheduled = 0usize;
                let mut sends = 0usize;
                for (step, minutes) in steps {
                    clock += Duration::minutes(minutes);
                    match step {
                        0 | 1 => {
                            let reset = (step == 0).then(|| clock + Duration::minutes(minutes));
                            if matches!(observe(&db.lock().unwrap(), "chat", LimitKind::Usage, "usage limit", reset, clock).unwrap(), Decision::Schedule { .. }) {
                                scheduled += 1;
                            }
                        }
                        2 => { cancel_for_user_input(&db.lock().unwrap(), "chat", clock).unwrap(); }
                        3 => { make_due_now(&db.lock().unwrap(), "chat", clock).unwrap(); }
                        6 => { actions.busy_sends.fetch_add(1, std::sync::atomic::Ordering::SeqCst); }
                        7 => { actions.busy_switches.fetch_add(1, std::sync::atomic::Ordering::SeqCst); }
                        _ => {
                            let report = tick(&db, &actions, clock).unwrap();
                            sends += report.acted.len();
                            for call in actions.calls.lock().unwrap().iter().filter(|call| call.starts_with("switch")) {
                                let _ = call;
                                db.lock().unwrap().execute("UPDATE sessions SET harness='codex',model='gpt' WHERE id='chat'", []).unwrap();
                            }
                        }
                    }
                }
                prop_assert!(sends <= scheduled, "sent {sends} for {scheduled} scheduled");
                if mode == LimitRecoveryMode::Off {
                    prop_assert_eq!(scheduled, 0);
                    prop_assert!(actions.calls.lock().unwrap().is_empty());
                }
                let calls = actions.calls.lock().unwrap();
                prop_assert_eq!(calls.iter().filter(|call| call.starts_with("send")).count(), sends);
            }
        }
    }
}
