//! The Factory inbox: one queue of everything waiting on a person, with
//! snoozing and escalation on decision cards. Modelled on an on-call
//! escalation policy: a card unanswered past its SLA is raised to admins
//! once, and a snoozed card comes back when its time is up.

use super::*;
use bridge_protocol::messages::{FactoryInboxCard, FactoryInboxGroup};

/// How long a card may wait unanswered before it escalates. Kept in step
/// with `DECISION_SLA_HOURS` in `cloud/src/factory.ts`.
pub const DECISION_SLA_HOURS: i64 = 24;
/// The furthest ahead a card may be snoozed.
pub const MAX_SNOOZE_DAYS: i64 = 7;
/// The actor the sweep acts as.
pub const INBOX_SWEEP_ACTOR: &str = "factory_inbox";

/// Cards that mean a run is held, not that a person must sign something off.
pub const BLOCKING_KINDS: [&str; 5] = [
    crate::factory::budget::CARD_BUDGET_EXCEEDED,
    crate::factory::budget::CARD_BUDGET_UNPRICED,
    crate::factory::verify::CARD_CROSS_FAMILY,
    crate::factory::verify::CARD_VERIFICATION_FAILED,
    crate::factory::integrator::CARD_REBASE_CONFLICT,
];

/// The checks a snooze or escalation shares with an answer: the card is
/// open and its run still running.
fn open_card(
    tx: &Transaction<'_>,
    scope: &OwnerScope,
    decision_id: &str,
) -> Result<(FactoryDecision, RunRecord), FactoryError> {
    let decision = get_decision(tx, scope, decision_id)?.ok_or(FactoryError::NotFound { what: "decision" })?;
    let record = require_run(tx, scope, &decision.run_id)?;
    Ok((decision, record))
}

fn notify_again(tx: &Connection, scope: &OwnerScope, decision: &FactoryDecision, why: &str, now: DateTime<Utc>) -> Result<(), FactoryError> {
    enqueue(
        tx,
        scope,
        &NewOutboxItem {
            run_id: Some(&decision.run_id),
            task_id: decision.task_id.as_deref(),
            idempotency_key: format!("decision:{}:{why}:{}", decision.id, stamp(now)),
            kind: OUTBOX_NOTIFY_DECISION_CREATED,
            payload: json!({"decisionId": decision.id, "runId": decision.run_id}),
            max_attempts: DEFAULT_OUTBOX_MAX_ATTEMPTS,
        },
        now,
    )?;
    Ok(())
}

/// Hide an open card until `until`. Only someone who may answer it may.
pub fn snooze_decision<'c>(
    db: &Connection,
    scope: &OwnerScope,
    decision_id: &str,
    until: DateTime<Utc>,
    caller: impl Into<Caller<'c>>,
    now: DateTime<Utc>,
) -> Result<FactoryDecision, FactoryError> {
    let caller = caller.into();
    let actor = caller.actor;
    let tx = begin(db)?;
    let (decision, record) = open_card(&tx, scope, decision_id)?;
    let scope = &record.scope();
    let refusal = if record.snapshot().is_terminal() {
        Some(Rejection::RunTerminal.into())
    } else if decision.answer.is_some() {
        Some(FactoryError::AlreadyAnswered)
    } else if until <= now || until > now + chrono::Duration::days(MAX_SNOOZE_DAYS) {
        Some(FactoryError::Invalid(format!("A card can be snoozed for up to {MAX_SNOOZE_DAYS} days.")))
    } else if !may_answer(&tx, scope, &decision, actor)? {
        Some(FactoryError::NotAnApprover)
    } else {
        None
    };
    if let Some(error) = refusal {
        return refuse(tx, scope, Some(&decision.run_id), actor, "snooze_decision", error, now);
    }
    tx.execute(
        "UPDATE factory_decisions SET snooze_until = ?2, snoozed_by = ?3 WHERE id = ?1",
        params![decision_id, stamp(until), actor.label()],
    )?;
    let event = append_audit_event(
        &tx,
        scope,
        Some(&decision.run_id),
        decision.task_id.as_deref(),
        &actor.label(),
        "decision_snoozed",
        &json!({"decisionId": decision_id, "until": stamp(until)}),
        now,
    )?;
    notify_run_changed(&tx, scope, &decision.run_id, &event, now)?;
    tx.commit()?;
    get_decision(db, scope, decision_id)?.ok_or(FactoryError::NotFound { what: "decision" })
}

pub(super) fn escalate_in(tx: &Connection, scope: &OwnerScope, decision: &FactoryDecision, actor: &str, reason: &str, now: DateTime<Utc>) -> Result<(), FactoryError> {
    tx.execute(
        "UPDATE factory_decisions SET escalated_at = ?2, snooze_until = NULL WHERE id = ?1 AND escalated_at IS NULL",
        params![decision.id, stamp(now)],
    )?;
    let event = append_audit_event(
        tx,
        scope,
        Some(&decision.run_id),
        decision.task_id.as_deref(),
        actor,
        "decision_escalated",
        &json!({"decisionId": decision.id, "reason": reason}),
        now,
    )?;
    notify_run_changed(tx, scope, &decision.run_id, &event, now)?;
    notify_again(tx, scope, decision, "escalated", now)
}

/// Raise an open card to admins. Anyone in the owner may; a card already
/// escalated is returned as it is.
pub fn escalate_decision<'c>(
    db: &Connection,
    scope: &OwnerScope,
    decision_id: &str,
    caller: impl Into<Caller<'c>>,
    now: DateTime<Utc>,
) -> Result<FactoryDecision, FactoryError> {
    let caller = caller.into();
    let actor = caller.actor;
    let tx = begin(db)?;
    let (decision, record) = open_card(&tx, scope, decision_id)?;
    let scope = &record.scope();
    let refusal = if record.snapshot().is_terminal() {
        Some(Rejection::RunTerminal.into())
    } else if decision.answer.is_some() {
        Some(FactoryError::AlreadyAnswered)
    } else if membership(&tx, scope, actor)?.is_none() {
        Some(FactoryError::NotAnApprover)
    } else {
        None
    };
    if let Some(error) = refusal {
        return refuse(tx, scope, Some(&decision.run_id), actor, "escalate_decision", error, now);
    }
    if decision.escalated_at.is_none() {
        escalate_in(&tx, scope, &decision, &actor.label(), "manual", now)?;
    }
    tx.commit()?;
    get_decision(db, scope, decision_id)?.ok_or(FactoryError::NotFound { what: "decision" })
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SweepReport {
    pub resurfaced: usize,
    pub escalated: usize,
}

/// Bring back snoozed cards whose time has come and escalate open cards
/// past the SLA, across every owner. Safe to run as often as wanted.
pub fn sweep_decisions(db: &Connection, now: DateTime<Utc>) -> Result<SweepReport, FactoryError> {
    let actor = Actor::System(INBOX_SWEEP_ACTOR.into()).label();
    let now_stamp = stamp(now);
    let due_by = stamp(now - chrono::Duration::hours(DECISION_SLA_HOURS));
    let mut report = SweepReport::default();
    let tx = begin(db)?;
    let open = |sql: &str, at: &str| -> Result<Vec<(String, String, Option<String>)>, FactoryError> {
        let mut statement = tx.prepare(sql)?;
        let rows = statement
            .query_map(params![at], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    };
    let woken = open(
        "SELECT d.id, d.owner_id, d.org_id FROM factory_decisions d JOIN factory_runs r ON r.id = d.run_id
          WHERE d.answered_at IS NULL AND d.snooze_until IS NOT NULL AND d.snooze_until <= ?1
            AND r.stage != 'done' AND r.overlay NOT IN ('stopped', 'failed')",
        &now_stamp,
    )?;
    for (id, owner_id, org_id) in woken {
        let scope = OwnerScope::new(owner_id, org_id);
        let Some(decision) = get_decision(&tx, &scope, &id)? else { continue };
        tx.execute("UPDATE factory_decisions SET snooze_until = NULL WHERE id = ?1", params![id])?;
        let event = append_audit_event(
            &tx,
            &scope,
            Some(&decision.run_id),
            decision.task_id.as_deref(),
            &actor,
            "decision_resurfaced",
            &json!({"decisionId": id, "snoozedUntil": decision.snooze_until}),
            now,
        )?;
        notify_run_changed(&tx, &scope, &decision.run_id, &event, now)?;
        notify_again(&tx, &scope, &decision, "resurfaced", now)?;
        report.resurfaced += 1;
    }
    let overdue = open(
        "SELECT d.id, d.owner_id, d.org_id FROM factory_decisions d JOIN factory_runs r ON r.id = d.run_id
          WHERE d.answered_at IS NULL AND d.escalated_at IS NULL AND d.snooze_until IS NULL AND d.created_at <= ?1
            AND r.stage != 'done' AND r.overlay NOT IN ('stopped', 'failed')",
        &due_by,
    )?;
    for (id, owner_id, org_id) in overdue {
        let scope = OwnerScope::new(owner_id, org_id);
        let Some(decision) = get_decision(&tx, &scope, &id)? else { continue };
        escalate_in(&tx, &scope, &decision, &actor, "sla", now)?;
        report.escalated += 1;
    }
    tx.commit()?;
    Ok(report)
}

fn group_of(decision: &FactoryDecision, now: &str) -> FactoryInboxGroup {
    if decision.snooze_until.as_deref().is_some_and(|until| until > now) {
        FactoryInboxGroup::Snoozed
    } else if BLOCKING_KINDS.contains(&decision.kind.as_str()) {
        FactoryInboxGroup::Blocked
    } else {
        FactoryInboxGroup::NeedsApproval
    }
}

/// Why `actor` may not answer `decision`, in words for a disabled control.
fn blocked_reason(decision: &FactoryDecision) -> String {
    if crate::factory::codeowners::has_team(&decision.codeowners) {
        let teams: Vec<&str> = decision.codeowners.iter().filter(|owner| crate::factory::codeowners::team_slug(owner).is_some()).map(String::as_str).collect();
        return format!("Needs a member of {}.", teams.join(" or "));
    }
    match effective_role(decision) {
        Some(role) => format!("Needs the {role} role."),
        None => "Only the people named on this card can answer it.".into(),
    }
}

struct RunInfo {
    title: String,
    stage: String,
    overlay: String,
}

/// The live runs in `scope`, by id.
fn live_runs(db: &Connection, scope: &OwnerScope) -> Result<std::collections::HashMap<String, RunInfo>, FactoryError> {
    let mut statement = db.prepare(
        "SELECT r.id, i.title, r.stage, r.overlay FROM factory_runs r JOIN factory_initiatives i ON i.id = r.initiative_id
          WHERE r.owner_id = ?1 AND r.stage != 'done' AND r.overlay NOT IN ('stopped', 'failed')",
    )?;
    let rows = statement.query_map(params![scope.owner_id], |row| {
        Ok((row.get::<_, String>(0)?, RunInfo { title: row.get(1)?, stage: row.get(2)?, overlay: row.get(3)? }))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Open decision cards on live runs.
fn decision_cards(
    db: &Connection,
    scope: &OwnerScope,
    actor: &Actor,
    runs: &std::collections::HashMap<String, RunInfo>,
    repo_id: Option<&str>,
    now_stamp: &str,
) -> Result<Vec<FactoryInboxCard>, FactoryError> {
    let mut statement = db.prepare(&format!(
        "SELECT {DECISION_COLUMNS} FROM factory_decisions WHERE owner_id = ?1 AND answered_at IS NULL ORDER BY created_at, id"
    ))?;
    let decisions = statement.query_map(params![scope.owner_id], decision_row)?.collect::<Result<Vec<_>, _>>()?;
    let mut cards = Vec::new();
    for decision in decisions {
        let Some(run) = runs.get(&decision.run_id) else { continue };
        let task = match &decision.task_id {
            Some(task_id) => get_task(db, scope, task_id)?,
            None => None,
        };
        if repo_id.is_some() && task.as_ref().and_then(|task| task.repo_id.as_deref()) != repo_id {
            continue;
        }
        let can = may_answer(db, scope, &decision, actor)?;
        cards.push(FactoryInboxCard {
            group: group_of(&decision, now_stamp),
            run_id: decision.run_id.clone(),
            title: run.title.clone(),
            task_id: decision.task_id.clone(),
            task_title: task.as_ref().map(|task| task.title.clone()),
            repo_id: task.as_ref().and_then(|task| task.repo_id.clone()),
            blueprint_revision_id: None,
            blueprint_sha256: None,
            pr_number: task.as_ref().and_then(|task| task.pr_number),
            pr_url: task.as_ref().and_then(|task| task.pr_url.clone()),
            can_resolve: can,
            blocked_reason: (!can).then(|| blocked_reason(&decision)),
            since: decision.snooze_until.clone().filter(|until| until.as_str() <= now_stamp).unwrap_or_else(|| decision.created_at.clone()),
            decision: Some(decision),
        });
    }
    Ok(cards)
}

/// Blueprints waiting for approval. A Blueprint has no tasks yet, so a
/// repository filter leaves none.
fn blueprint_cards(
    db: &Connection,
    scope: &OwnerScope,
    runs: &std::collections::HashMap<String, RunInfo>,
    member: bool,
) -> Result<Vec<FactoryInboxCard>, FactoryError> {
    let mut cards = Vec::new();
    for (run_id, run) in runs {
        if run.stage != "blueprint" || run.overlay != "running" {
            continue;
        }
        let waiting: Option<(String, String, String)> = db
            .query_row(
                "SELECT id, sha256, created_at FROM factory_revisions
                  WHERE run_id = ?1 AND owner_id = ?2 AND kind = 'blueprint' AND approved_at IS NULL
                  ORDER BY created_at DESC, id DESC LIMIT 1",
                params![run_id, scope.owner_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let Some((revision_id, sha256, created_at)) = waiting else { continue };
        cards.push(FactoryInboxCard {
            group: FactoryInboxGroup::NeedsApproval,
            run_id: run_id.clone(),
            title: run.title.clone(),
            task_id: None,
            task_title: None,
            repo_id: None,
            decision: None,
            blueprint_revision_id: Some(revision_id),
            blueprint_sha256: Some(sha256),
            pr_number: None,
            pr_url: None,
            can_resolve: member,
            blocked_reason: (!member).then(|| "Only people in this workspace can approve a Blueprint.".to_owned()),
            since: created_at,
        });
    }
    Ok(cards)
}

/// Open pull requests whose head carries a fresh attestation.
fn ready_cards(
    db: &Connection,
    scope: &OwnerScope,
    runs: &std::collections::HashMap<String, RunInfo>,
    repo_id: Option<&str>,
    member: bool,
) -> Result<Vec<FactoryInboxCard>, FactoryError> {
    let mut statement = db.prepare(
        "SELECT t.id, t.run_id, t.title, t.repo_id, t.pr_number, t.pr_url, a.created_at FROM factory_tasks t
           JOIN factory_attestations a ON a.task_id = t.id AND a.commit_sha = t.head_sha AND a.stale = 0
          WHERE t.owner_id = ?1 AND t.state = 'prOpen' AND (?2 IS NULL OR t.repo_id = ?2)
          ORDER BY a.created_at, t.id",
    )?;
    let ready = statement
        .query_map(params![scope.owner_id, repo_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<i64>>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, String>(6)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut cards = Vec::new();
    for (task_id, run_id, task_title, repo, pr_number, pr_url, attested_at) in ready {
        let Some(run) = runs.get(&run_id) else { continue };
        cards.push(FactoryInboxCard {
            group: FactoryInboxGroup::ReadyToMerge,
            run_id,
            title: run.title.clone(),
            task_id: Some(task_id),
            task_title: Some(task_title),
            repo_id: repo,
            decision: None,
            blueprint_revision_id: None,
            blueprint_sha256: None,
            pr_number: pr_number.and_then(|number| u64::try_from(number).ok()),
            pr_url,
            can_resolve: member,
            blocked_reason: None,
            since: attested_at,
        });
    }
    Ok(cards)
}

/// Everything in `scope` waiting on a person, as `actor` sees it: escalated
/// cards first, then the longest waiting.
pub fn inbox(db: &Connection, scope: &OwnerScope, actor: &Actor, repo_id: Option<&str>, now: DateTime<Utc>) -> Result<Vec<FactoryInboxCard>, FactoryError> {
    let now_stamp = stamp(now);
    let runs = live_runs(db, scope)?;
    let member = membership(db, scope, actor)?.is_some();
    let mut cards = decision_cards(db, scope, actor, &runs, repo_id, &now_stamp)?;
    if repo_id.is_none() {
        cards.extend(blueprint_cards(db, scope, &runs, member)?);
    }
    cards.extend(ready_cards(db, scope, &runs, repo_id, member)?);
    cards.sort_by(|a, b| {
        let escalated = |card: &FactoryInboxCard| card.decision.as_ref().is_some_and(|decision| decision.escalated_at.is_some());
        escalated(b).cmp(&escalated(a)).then_with(|| a.since.cmp(&b.since)).then_with(|| a.run_id.cmp(&b.run_id))
    });
    Ok(cards)
}

#[cfg(test)]
#[path = "store_inbox_tests.rs"]
mod tests;
