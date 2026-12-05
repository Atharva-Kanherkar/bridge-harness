use bridge_protocol::messages::FactoryInboxGroup;

use super::*;
use crate::factory::store::scheduling_tests::{building, open_pr};
use crate::factory::store::tests::{agent, at, blueprint_reply, memory_db, solo, started};

fn team() -> OwnerScope {
    OwnerScope::new("owner-team", Some("org-1".into()))
}

fn other_org() -> OwnerScope {
    OwnerScope::new("owner-other", Some("org-2".into()))
}

fn who(id: &str) -> Actor {
    Actor::Person(id.into())
}

/// `person` in `owner` with `role`, as Bridge Cloud last synced it.
fn member(db: &Connection, person: &str, owner: &str, kind: &str, name: &str, org: Option<&str>, role: &str) {
    db.execute(
        "INSERT INTO sync_owners(person_id, owner_id, kind, name, org_id, role, updated_at) VALUES(?1, ?2, ?3, ?4, ?5, ?6, 'now')",
        params![person, owner, kind, name, org, role],
    )
    .unwrap();
}

/// p-member, p-lead (team admin), p-admin (org admin) in owner-team; p-pay
/// is a member who also belongs to the Payments Core team.
fn people(db: &Connection) {
    member(db, "p-member", "owner-team", "org", "Acme", Some("org-1"), "member");
    member(db, "p-lead", "owner-team", "org", "Acme", Some("org-1"), "team_admin");
    member(db, "p-admin", "owner-team", "org", "Acme", Some("org-1"), "org_admin");
    member(db, "p-pay", "owner-team", "org", "Acme", Some("org-1"), "member");
    member(db, "p-pay", "team-pay", "team", "Payments Core", Some("org-1"), "member");
    // A team of the same name in another organization never counts.
    member(db, "p-member", "team-elsewhere", "team", "Payments Core", Some("org-2"), "member");
}

fn card(kind: &str, role: Option<&str>, codeowners: &[&str]) -> NewDecision {
    NewDecision {
        kind: kind.into(),
        question: "Ship it?".into(),
        options: vec!["approve".into(), "reject".into()],
        required_role: role.map(str::to_owned),
        codeowners: codeowners.iter().map(|owner| (*owner).to_owned()).collect(),
        ..Default::default()
    }
}

fn audit_kinds(db: &Connection, scope: &OwnerScope, run_id: &str) -> Vec<String> {
    list_audit_events(db, scope, Some(run_id)).unwrap().into_iter().map(|event| event.event_kind).collect()
}

#[test]
fn a_maintainer_card_refuses_a_member_and_takes_a_team_admin() {
    let db = memory_db();
    people(&db);
    let run = started(&db, &team(), AutonomyTier::L2);
    let gated = create_decision(&db, &team(), &run.id, &agent(), &card("release", Some("maintainer"), &[]), at(1)).unwrap();
    assert_eq!(resolve_decision(&db, &team(), &gated.id, "approve", &who("p-member"), at(2)).unwrap_err().code(), "not_an_approver");
    assert_eq!(resolve_decision(&db, &team(), &gated.id, "approve", &who("p-stranger"), at(2)).unwrap_err().code(), "not_an_approver");
    assert!(audit_kinds(&db, &team(), &run.id).contains(&"transition_rejected".to_owned()));
    let answered = resolve_decision(&db, &team(), &gated.id, "approve", &who("p-lead"), at(3)).unwrap();
    assert_eq!(answered.answered_by.as_deref(), Some("person:p-lead"));

    let admin_only = create_decision(&db, &team(), &run.id, &agent(), &card("release", Some("admin"), &[]), at(4)).unwrap();
    assert_eq!(resolve_decision(&db, &team(), &admin_only.id, "approve", &who("p-lead"), at(5)).unwrap_err().code(), "not_an_approver");
    assert!(resolve_decision(&db, &team(), &admin_only.id, "approve", &who("p-admin"), at(5)).is_ok());

    // Only the three roles a card can require are accepted.
    let unknown = create_decision(&db, &team(), &run.id, &agent(), &card("release", Some("release-manager"), &[]), at(6));
    assert_eq!(unknown.unwrap_err().code(), "invalid");
    let malformed = create_decision(&db, &team(), &run.id, &agent(), &card("release", None, &["payments"]), at(6));
    assert_eq!(malformed.unwrap_err().code(), "invalid");
    for (held, needed, ok) in [("member", "member", true), ("member", "maintainer", false), ("team_admin", "maintainer", true), ("team_admin", "admin", false), ("org_owner", "admin", true), ("owner", "member", false)] {
        assert_eq!(crate::factory::roles::satisfies(held, needed), ok, "{held} for {needed}");
    }
}

#[test]
fn a_codeowners_card_takes_only_a_member_of_the_owning_team() {
    let db = memory_db();
    people(&db);
    let run = started(&db, &team(), AutonomyTier::L2);
    let owned = create_decision(&db, &team(), &run.id, &agent(), &card("codeowners", None, &["@acme/payments-core", "@alice", "@acme/payments-core"]), at(1)).unwrap();
    assert_eq!(owned.codeowners, ["@acme/payments-core", "@alice"], "deduplicated");
    // An org admin outside the team, and someone in a same-named team of another org, are refused.
    assert_eq!(resolve_decision(&db, &team(), &owned.id, "approve", &who("p-admin"), at(2)).unwrap_err().code(), "not_an_approver");
    assert_eq!(resolve_decision(&db, &team(), &owned.id, "approve", &who("p-member"), at(2)).unwrap_err().code(), "not_an_approver");
    assert!(resolve_decision(&db, &team(), &owned.id, "approve", &who("p-pay"), at(3)).is_ok());

    // Individual entries cannot be verified, so the card needs an admin.
    let people_only = create_decision(&db, &team(), &run.id, &agent(), &card("codeowners", None, &["@alice", "bob@acme.com"]), at(4)).unwrap();
    assert_eq!(effective_role(&people_only).as_deref(), Some("admin"));
    assert_eq!(resolve_decision(&db, &team(), &people_only.id, "approve", &who("p-pay"), at(5)).unwrap_err().code(), "not_an_approver");
    assert!(resolve_decision(&db, &team(), &people_only.id, "approve", &who("p-admin"), at(5)).is_ok());

    // On a personal owner the person owns every path.
    let mine = OwnerScope::new(crate::factory::LOCAL_PERSONAL_OWNER, None);
    let solo_run = started(&db, &mine, AutonomyTier::L2);
    let own = create_decision(&db, &mine, &solo_run.id, &agent(), &card("codeowners", None, &["@acme/payments-core"]), at(6)).unwrap();
    assert!(resolve_decision(&db, &mine, &own.id, "approve", &who(crate::factory::LOCAL_PERSON), at(7)).is_ok());
}

#[test]
fn a_snoozed_card_hides_until_its_time_then_comes_back() {
    let db = memory_db();
    people(&db);
    let run = started(&db, &team(), AutonomyTier::L2);
    let open = create_decision(&db, &team(), &run.id, &agent(), &card("scope", Some("maintainer"), &[]), at(0)).unwrap();
    let hour = chrono::Duration::hours(1);
    assert_eq!(snooze_decision(&db, &team(), &open.id, at(0) + hour, &who("p-member"), at(1)).unwrap_err().code(), "not_an_approver");
    assert_eq!(snooze_decision(&db, &team(), &open.id, at(0), &who("p-lead"), at(1)).unwrap_err().code(), "invalid");
    assert_eq!(snooze_decision(&db, &team(), &open.id, at(0) + chrono::Duration::days(8), &who("p-lead"), at(1)).unwrap_err().code(), "invalid");
    let snoozed = snooze_decision(&db, &team(), &open.id, at(0) + hour, &who("p-lead"), at(1)).unwrap();
    assert_eq!(snoozed.snooze_until, Some(stamp(at(0) + hour)));

    let groups = |now| inbox(&db, &team(), &who("p-lead"), None, now).unwrap().into_iter().map(|card| card.group).collect::<Vec<_>>();
    assert_eq!(groups(at(60)), [FactoryInboxGroup::Snoozed]);
    assert_eq!(sweep_decisions(&db, at(60)).unwrap(), SweepReport::default());
    // Past its time, the card is back even before the sweep, and the sweep records it.
    assert_eq!(groups(at(3_601)), [FactoryInboxGroup::NeedsApproval]);
    let notified = |db: &Connection| -> i64 {
        db.query_row("SELECT COUNT(*) FROM factory_outbox WHERE kind = ?1", [OUTBOX_NOTIFY_DECISION_CREATED], |row| row.get(0)).unwrap()
    };
    let before = notified(&db);
    assert_eq!(sweep_decisions(&db, at(3_601)).unwrap(), SweepReport { resurfaced: 1, escalated: 0 });
    assert_eq!(notified(&db), before + 1, "the people who can answer hear about it again");
    assert!(get_decision(&db, &team(), &open.id).unwrap().unwrap().snooze_until.is_none());
    let kinds = audit_kinds(&db, &team(), &run.id);
    assert!(kinds.contains(&"decision_snoozed".to_owned()) && kinds.contains(&"decision_resurfaced".to_owned()));
    assert_eq!(sweep_decisions(&db, at(3_602)).unwrap(), SweepReport::default());

    resolve_decision(&db, &team(), &open.id, "approve", &who("p-lead"), at(3_700)).unwrap();
    assert_eq!(snooze_decision(&db, &team(), &open.id, at(7_200), &who("p-lead"), at(3_701)).unwrap_err().code(), "already_answered");
}

#[test]
fn an_overdue_card_escalates_once_and_then_an_admin_may_answer() {
    let db = memory_db();
    people(&db);
    let run = started(&db, &team(), AutonomyTier::L2);
    let owned = create_decision(&db, &team(), &run.id, &agent(), &card("codeowners", None, &["@acme/payments-core"]), at(0)).unwrap();
    let snoozed = create_decision(&db, &team(), &run.id, &agent(), &card("scope", None, &[]), at(0)).unwrap();
    snooze_decision(&db, &team(), &snoozed.id, at(0) + chrono::Duration::days(3), &who("p-member"), at(1)).unwrap();
    let day = DECISION_SLA_HOURS * 3_600;

    assert_eq!(sweep_decisions(&db, at(day - 60)).unwrap(), SweepReport::default());
    assert_eq!(sweep_decisions(&db, at(day + 1)).unwrap(), SweepReport { resurfaced: 0, escalated: 1 }, "a snoozed card waits");
    assert_eq!(sweep_decisions(&db, at(day + 2)).unwrap(), SweepReport::default(), "once");
    let escalated = get_decision(&db, &team(), &owned.id).unwrap().unwrap();
    assert_eq!(escalated.escalated_at, Some(stamp(at(day + 1))));
    let cards = inbox(&db, &team(), &who("p-admin"), None, at(day + 3)).unwrap();
    assert_eq!(cards[0].decision.as_ref().map(|decision| decision.id.as_str()), Some(owned.id.as_str()), "escalated cards lead");
    assert!(cards[0].can_resolve);
    assert!(!inbox(&db, &team(), &who("p-member"), None, at(day + 3)).unwrap()[0].can_resolve);
    assert!(resolve_decision(&db, &team(), &owned.id, "approve", &who("p-admin"), at(day + 4)).is_ok());

    // By hand: anyone in the owner may escalate; a stranger may not.
    let manual = create_decision(&db, &team(), &run.id, &agent(), &card("scope", Some("admin"), &[]), at(day + 5)).unwrap();
    assert_eq!(escalate_decision(&db, &team(), &manual.id, &who("p-stranger"), at(day + 6)).unwrap_err().code(), "not_an_approver");
    let raised = escalate_decision(&db, &team(), &manual.id, &who("p-member"), at(day + 6)).unwrap();
    assert_eq!(raised.escalated_at, Some(stamp(at(day + 6))));
    let again = escalate_decision(&db, &team(), &manual.id, &who("p-member"), at(day + 7)).unwrap();
    assert_eq!(again.escalated_at, raised.escalated_at, "escalating twice changes nothing");
    let escalations = audit_kinds(&db, &team(), &run.id).into_iter().filter(|kind| kind == "decision_escalated").count();
    assert_eq!(escalations, 2);
}

#[test]
fn the_inbox_groups_cards_says_who_can_act_and_never_crosses_owners() {
    let db = memory_db();
    people(&db);
    let run = started(&db, &team(), AutonomyTier::L2);
    create_decision(&db, &team(), &run.id, &agent(), &card("budget_exceeded", None, &[]), at(1)).unwrap();
    create_decision(&db, &team(), &run.id, &agent(), &card("release", Some("maintainer"), &[]), at(2)).unwrap();
    create_decision(&db, &team(), &run.id, &agent(), &card("codeowners", None, &["@acme/payments-core"]), at(3)).unwrap();
    let theirs = started(&db, &other_org(), AutonomyTier::L2);
    create_decision(&db, &other_org(), &theirs.id, &agent(), &card("release", None, &[]), at(1)).unwrap();

    let cards = inbox(&db, &team(), &who("p-member"), None, at(10)).unwrap();
    let summary: Vec<(FactoryInboxGroup, bool, Option<&str>)> = cards.iter().map(|card| (card.group, card.can_resolve, card.blocked_reason.as_deref())).collect();
    assert_eq!(
        summary,
        [
            (FactoryInboxGroup::Blocked, true, None),
            (FactoryInboxGroup::NeedsApproval, false, Some("Needs the maintainer role.")),
            (FactoryInboxGroup::NeedsApproval, false, Some("Needs a member of @acme/payments-core.")),
        ]
    );
    assert!(cards.iter().all(|card| card.run_id == run.id && card.title == "Ship onboarding"));
    let other_cards = inbox(&db, &other_org(), &who("p-member"), None, at(10)).unwrap();
    assert_eq!(other_cards.len(), 1);
    assert_eq!(other_cards[0].run_id, theirs.id);
    // Another owner's card can be neither seen nor answered through this one.
    let foreign = &other_cards[0].decision.as_ref().unwrap().id;
    assert_eq!(resolve_decision(&db, &team(), foreign, "approve", &who("p-admin"), at(11)).unwrap_err().code(), "not_found");
    assert_eq!(snooze_decision(&db, &team(), foreign, at(100), &who("p-admin"), at(11)).unwrap_err().code(), "not_found");
    assert_eq!(escalate_decision(&db, &team(), foreign, &who("p-admin"), at(11)).unwrap_err().code(), "not_found");
    // A repository filter keeps only cards on tasks there.
    assert!(inbox(&db, &team(), &who("p-member"), Some("acme/shop"), at(10)).unwrap().is_empty());
}

#[test]
fn a_waiting_blueprint_and_an_attested_pull_request_are_in_the_inbox() {
    let db = memory_db();
    let waiting = started(&db, &solo(), AutonomyTier::L2);
    let revision = record_blueprint(&db, &solo(), &waiting.id, &agent(), &blueprint_reply(&[("a", &[])]), at(1)).unwrap();
    let (_, tasks) = building(&db, &[("x", &[])]);
    let task = &tasks[0];
    transition_task(&db, &solo(), &task.id, TaskState::Running, &agent(), at(4)).unwrap();
    open_pr(&db, &task.id, 'b', '0', 5);
    db.execute("UPDATE factory_tasks SET pr_number = 7, pr_url = 'https://github.com/acme/shop/pull/7' WHERE id = ?1", [&task.id]).unwrap();

    let person = Actor::Person("p1".into());
    db.execute(
        "INSERT INTO sync_owners(person_id, owner_id, kind, name, org_id, role, updated_at) VALUES('p1', 'owner-solo', 'person', 'Me', NULL, 'member', 'now')",
        [],
    )
    .unwrap();
    let cards = inbox(&db, &solo(), &person, None, at(10)).unwrap();
    let blueprint = cards.iter().find(|card| card.blueprint_revision_id.is_some()).expect("the Blueprint waits");
    assert_eq!(blueprint.group, FactoryInboxGroup::NeedsApproval);
    assert_eq!(blueprint.blueprint_sha256.as_deref(), Some(revision.sha256.as_str()));
    assert_eq!(blueprint.run_id, waiting.id);
    let ready = cards.iter().find(|card| card.group == FactoryInboxGroup::ReadyToMerge).expect("the pull request is ready");
    assert_eq!((ready.task_id.as_deref(), ready.pr_number), (Some(task.id.as_str()), Some(7)));
    // A new head makes the attestation stale, and the card leaves.
    record_head(&db, &solo(), &task.id, &"c".repeat(40), &"0".repeat(40), &agent(), at(11)).unwrap();
    assert!(inbox(&db, &solo(), &person, None, at(12)).unwrap().iter().all(|card| card.group != FactoryInboxGroup::ReadyToMerge));
}

#[test]
fn migration_131_adds_the_inbox_columns() {
    let db = memory_db();
    let mut statement = db.prepare("PRAGMA table_info(factory_decisions)").unwrap();
    let columns: Vec<String> = statement.query_map([], |row| row.get(1)).unwrap().collect::<Result<_, _>>().unwrap();
    for column in ["codeowners_json", "escalated_at", "snoozed_by"] {
        assert!(columns.iter().any(|name| name == column), "{column}");
    }
}
