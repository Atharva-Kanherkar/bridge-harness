//! Factory cards and Bridge Cloud's coordinator (`cloud/src/factory.ts`):
//! what a signed-in person's desktop sends for an owner, and how the cloud's
//! answer is applied. The desktop runs the work, so it sends its state in
//! full each time and an answer it already holds stands. What people did in
//! the cloud (answers, snoozes, escalations) comes back and is applied here
//! as audited changes: answers and snoozes marked `via: "cloud"`,
//! escalations with the reason `cloud`.

use super::*;

/// How long a finished run, or an answered card, is still sent, so the
/// cloud hears how it ended.
pub const CLOUD_SYNC_TAIL_HOURS: i64 = 24;
/// The most runs and cards one sync carries, as the cloud accepts.
const MAX_SYNC_RUNS: usize = 100;
const MAX_SYNC_DECISIONS: usize = 500;
/// The cloud's limits on one card's fields.
const MAX_CLOUD_TEXT: usize = 4_000;
const MAX_CLOUD_LIST: usize = 20;
const MAX_CLOUD_OPTION: usize = 500;
/// The actor a snooze or escalation from the cloud is audited as; the cloud
/// does not say who.
pub const CLOUD_SYNC_ACTOR: &str = "factory_cloud";

/// As the cloud's `ID` pattern.
fn cloud_id(value: &str) -> bool {
    let mut chars = value.chars();
    value.len() <= 128
        && chars.next().is_some_and(|first| first.is_ascii_alphanumeric())
        && chars.all(|char| char.is_ascii_alphanumeric() || "._:-".contains(char))
}

/// As the cloud's `ACTOR` pattern.
fn cloud_actor(value: &str) -> bool {
    let Some((kind, id)) = value.split_once(':') else { return false };
    matches!(kind, "person" | "agent" | "system")
        && (1..=255).contains(&id.len())
        && id.chars().all(|char| char.is_ascii_alphanumeric() || "._:|-".contains(char))
}

/// JavaScript string length, which the cloud's limits count.
fn js_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// At most `max` JavaScript characters of `text`, never splitting a
/// character.
fn clip(text: &str, max: usize) -> String {
    let mut used = 0;
    text.chars()
        .take_while(|char| {
            used += char.len_utf16();
            used <= max
        })
        .collect()
}

fn present(text: &str, max: usize) -> Option<String> {
    let clipped = clip(text, max);
    (!clipped.trim().is_empty()).then_some(clipped)
}

/// A card as the cloud takes it, or `None` when the cloud would refuse it,
/// so one odd card never holds back the rest.
fn cloud_card(decision: &FactoryDecision, task: Option<&FactoryTask>) -> Option<Value> {
    let fits = cloud_id(&decision.id)
        && decision.task_id.as_deref().is_none_or(cloud_id)
        && !decision.kind.trim().is_empty()
        && js_len(&decision.kind) <= 64
        && (1..=MAX_CLOUD_LIST).contains(&decision.options.len())
        && decision.options.iter().all(|option| !option.trim().is_empty() && js_len(option) <= MAX_CLOUD_OPTION)
        && decision.required_approvers.len() <= MAX_CLOUD_LIST
        && decision.required_approvers.iter().all(|actor| cloud_actor(actor))
        && decision.codeowners.len() <= MAX_CLOUD_LIST
        && decision.required_role.as_deref().is_none_or(|role| crate::factory::roles::required_rank(role).is_some())
        && decision.answer.as_deref().is_none_or(|answer| decision.options.iter().any(|option| option == answer));
    if !fits {
        return None;
    }
    let question = present(&decision.question, MAX_CLOUD_TEXT)?;
    let answered = decision.answer.is_some();
    Some(json!({
        "id": decision.id,
        "run_id": decision.run_id,
        "task_id": decision.task_id,
        "task_title": task.and_then(|task| present(&task.title, 500)),
        "repo_id": task.and_then(|task| task.repo_id.as_deref()).and_then(|repo| present(repo, 200)),
        "kind": decision.kind,
        "question": question,
        "options": decision.options,
        "required_role": decision.required_role,
        "required_approvers": decision.required_approvers,
        "codeowners": decision.codeowners,
        "snooze_until": decision.snooze_until,
        "escalated_at": decision.escalated_at,
        "answer": decision.answer,
        "answered_by": decision.answered_by.as_deref().filter(|actor| answered && cloud_actor(actor)),
        "answered_at": decision.answered_at.as_ref().filter(|_| answered),
        "created_at": decision.created_at,
    }))
}

/// What `person`'s desktop sends for `scope`: their live runs and those that
/// ended in the last day, with the cards still open or answered in the last
/// day. `None` when there is nothing to send.
pub fn sync_snapshot(db: &Connection, scope: &OwnerScope, person: &Actor, now: DateTime<Utc>) -> Result<Option<Value>, FactoryError> {
    let since = stamp(now - Duration::hours(CLOUD_SYNC_TAIL_HOURS));
    let mut statement = db.prepare(
        "SELECT r.id, i.title, r.stage, r.overlay, r.spent_usd_cents FROM factory_runs r JOIN factory_initiatives i ON i.id = r.initiative_id
          WHERE r.owner_id = ?1 AND r.created_by = ?2
            AND ((r.stage != 'done' AND r.overlay NOT IN ('stopped', 'failed')) OR r.updated_at >= ?3)
          ORDER BY r.updated_at DESC, r.id LIMIT ?4",
    )?;
    let limit = i64::try_from(MAX_SYNC_RUNS).unwrap_or(i64::MAX);
    let rows = statement
        .query_map(params![scope.owner_id, person.label(), since, limit], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, i64>(4)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut runs = Vec::new();
    let mut run_ids = Vec::new();
    for (id, title, stage, overlay, spent_cents) in rows {
        if !cloud_id(&id) {
            continue;
        }
        let title = present(&title, 500).unwrap_or_else(|| "Factory run".to_owned());
        runs.push(json!({"id": id, "title": title, "stage": stage, "overlay": overlay, "spent_cents": spent_cents.max(0)}));
        run_ids.push(id);
    }
    if runs.is_empty() {
        return Ok(None);
    }

    let mut statement = db.prepare(&format!(
        "SELECT {DECISION_COLUMNS} FROM factory_decisions
          WHERE owner_id = ?1 AND run_id = ?2 AND (answered_at IS NULL OR answered_at >= ?3)
          ORDER BY created_at DESC, id"
    ))?;
    let mut decisions = Vec::new();
    'runs: for run_id in &run_ids {
        let cards = statement.query_map(params![scope.owner_id, run_id, since], decision_row)?.collect::<Result<Vec<_>, _>>()?;
        for decision in cards {
            if decisions.len() == MAX_SYNC_DECISIONS {
                break 'runs;
            }
            let task = match &decision.task_id {
                Some(task_id) => get_task(db, scope, task_id)?,
                None => None,
            };
            if let Some(card) = cloud_card(&decision, task.as_ref()) {
                decisions.push(card);
            }
        }
    }
    Ok(Some(json!({"runs": runs, "decisions": decisions})))
}

/// What applying one cloud answer did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CloudApplied {
    pub answered: usize,
    pub snoozed: usize,
    pub escalated: usize,
}

impl CloudApplied {
    pub fn any(&self) -> bool {
        self.answered + self.snoozed + self.escalated > 0
    }
}

fn text_field<'a>(value: &'a Value, field: &str) -> Option<&'a str> {
    value.get(field).and_then(Value::as_str)
}

fn cloud_stamp(value: &Value, field: &str) -> Option<DateTime<Utc>> {
    text_field(value, field).and_then(|at| DateTime::parse_from_rfc3339(at).ok()).map(|at| at.with_timezone(&Utc))
}

/// A card the cloud may still change here: open, on a live run in `scope`.
fn live_card(tx: &Connection, scope: &OwnerScope, id: &str) -> Result<Option<(FactoryDecision, OwnerScope)>, FactoryError> {
    let Some(decision) = get_decision(tx, scope, id)? else { return Ok(None) };
    let Some(record) = get_run_record(tx, scope, &decision.run_id)? else { return Ok(None) };
    if decision.answer.is_some() || record.snapshot().is_terminal() {
        return Ok(None);
    }
    Ok(Some((decision, record.scope())))
}

/// Apply what the cloud answered for `scope`: answers given there, then
/// its snoozes and escalations. The cloud checked who may; here a card
/// already answered, on a finished run, or with an answer that is not one
/// of its options is left alone. Repeating an answer changes nothing.
pub fn apply_cloud_sync(db: &Connection, scope: &OwnerScope, answer: &Value, now: DateTime<Utc>) -> Result<CloudApplied, FactoryError> {
    let mut applied = CloudApplied::default();
    let empty = Vec::new();
    let tx = begin(db)?;
    for resolution in answer.get("resolutions").and_then(Value::as_array).unwrap_or(&empty) {
        let (Some(id), Some(choice)) = (text_field(resolution, "id"), text_field(resolution, "answer")) else { continue };
        let Some(by) = text_field(resolution, "answered_by").filter(|actor| cloud_actor(actor)) else { continue };
        let Some((decision, scope)) = live_card(&tx, scope, id)? else { continue };
        if !decision.options.iter().any(|option| option == choice) {
            continue;
        }
        let at = cloud_stamp(resolution, "answered_at").filter(|at| *at <= now).unwrap_or(now);
        tx.execute(
            "UPDATE factory_decisions SET answer = ?2, answered_by = ?3, answered_at = ?4 WHERE id = ?1 AND answer IS NULL",
            params![id, choice, by, stamp(at)],
        )?;
        let event = append_audit_event(
            &tx,
            &scope,
            Some(&decision.run_id),
            decision.task_id.as_deref(),
            by,
            "decision_resolved",
            &json!({"decisionId": id, "answer": choice, "via": "cloud"}),
            now,
        )?;
        notify_run_changed(&tx, &scope, &decision.run_id, &event, now)?;
        applied.answered += 1;
    }

    let actor = Actor::System(CLOUD_SYNC_ACTOR.into()).label();
    for card in answer.get("cards").and_then(Value::as_array).unwrap_or(&empty) {
        let Some(id) = text_field(card, "id") else { continue };
        let Some((decision, scope)) = live_card(&tx, scope, id)? else { continue };
        if decision.escalated_at.is_none() && cloud_stamp(card, "escalated_at").is_some() {
            super::inbox::escalate_in(&tx, &scope, &decision, &actor, "cloud", now)?;
            applied.escalated += 1;
            continue;
        }
        let until = cloud_stamp(card, "snooze_until").filter(|until| *until > now && *until <= now + Duration::days(MAX_SNOOZE_DAYS));
        let Some(until) = until else { continue };
        if decision.escalated_at.is_some() || decision.snooze_until.as_deref() == Some(stamp(until).as_str()) {
            continue;
        }
        tx.execute(
            "UPDATE factory_decisions SET snooze_until = ?2, snoozed_by = ?3 WHERE id = ?1",
            params![id, stamp(until), actor],
        )?;
        let event = append_audit_event(
            &tx,
            &scope,
            Some(&decision.run_id),
            decision.task_id.as_deref(),
            &actor,
            "decision_snoozed",
            &json!({"decisionId": id, "until": stamp(until), "via": "cloud"}),
            now,
        )?;
        notify_run_changed(&tx, &scope, &decision.run_id, &event, now)?;
        applied.snoozed += 1;
    }
    tx.commit()?;
    Ok(applied)
}

#[cfg(test)]
#[path = "store_cloud_sync_tests.rs"]
mod tests;
