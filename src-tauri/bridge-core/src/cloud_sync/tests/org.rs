//! Slice C5, the device side: Ben's organization, his two teams and his own
//! records on one install. Records from a team or organization are pulled into
//! their own table, never pushed, resolved with his own, and dropped when the
//! cloud stops serving that owner to him.

use super::*;
use crate::cloud_sync::effective::{self, LayeredRecord, Level};

const ORG: &str = "own_org";
const STORE_12: &str = "own_store_12";
const MARKETING: &str = "own_marketing";

/// Ben, in the organization, Store 12 and Marketing, with rules at every level.
fn bens_cloud() -> FakeCloud {
    let cloud = cloud_with(&[("ben", "tok_ben")]);
    cloud.with(|state| {
        state.org_owners.push(ORG.into());
        state.team_owners.extend([STORE_12.into(), MARKETING.into()]);
        state.locked.insert((ORG.into(), "no-secrets".into()));
    });
    cloud.seed(ORG, ITEMS, "no-secrets", json!({ "text": "never log a secret" }));
    cloud.seed(ORG, ITEMS, "early-returns", json!({ "text": "the organization's" }));
    // Store 12 overrides an open organization rule and tries the locked one.
    cloud.seed(STORE_12, ITEMS, "early-returns", json!({ "text": "store 12's" }));
    cloud.seed(STORE_12, ITEMS, "no-secrets", json!({ "text": "store 12 loosens it" }));
    cloud.seed(STORE_12, ITEMS, "store-rule", json!({ "text": "store 12 only" }));
    cloud.seed(MARKETING, ITEMS, "marketing-rule", json!({ "text": "marketing's" }));
    cloud
}

fn bens_install() -> Install {
    let ben = Install::new(Some("ben"), "tok_ben");
    ben.put("ben-rule", json!({ "text": "ben's own" }));
    // His own versions: one over a team rule, one over the locked rule.
    ben.put("marketing-rule", json!({ "text": "ben's take" }));
    ben.put("no-secrets", json!({ "text": "ben loosens it" }));
    ben
}

impl Install {
    /// The person's own records, as a collection would hand them over.
    fn personal_layer(&self, person: &str) -> Vec<LayeredRecord> {
        self.items()
            .into_iter()
            .map(|(record_id, payload)| LayeredRecord {
                level: Level::Person,
                team_depth: 0,
                owner_id: owner_of(person),
                collection: ITEMS.into(),
                record_id,
                scope_key: "account".into(),
                locked: false,
                payload,
                updated_at: String::new(),
            })
            .collect()
    }

    fn effective(&self, person: &str) -> Vec<(Level, String, String, String)> {
        // Read the person's own records before taking the lock: `items` takes it too.
        let personal = self.personal_layer(person);
        let db = self.core.db.lock().unwrap();
        effective::effective(&db, person, ITEMS, personal)
            .unwrap()
            .into_iter()
            .map(|record| (record.level, record.owner_id, record.record_id, record.payload["text"].as_str().unwrap_or_default().to_owned()))
            .collect()
    }

    /// Mirrored shared records as "owner/id".
    fn shared(&self) -> Vec<String> {
        let db = self.core.db.lock().unwrap();
        let mut statement = db.prepare("SELECT owner_id || '/' || record_id FROM sync_shared_records ORDER BY 1").unwrap();
        statement.query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect()
    }

    fn tracked_owners(&self) -> Vec<String> {
        let db = self.core.db.lock().unwrap();
        let mut statement = db.prepare("SELECT DISTINCT owner_id FROM sync_state ORDER BY 1").unwrap();
        statement.query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect()
    }
}

fn row(level: Level, owner: &str, id: &str, text: &str) -> (Level, String, String, String) {
    (level, owner.into(), id.into(), text.into())
}

#[test]
fn effective_rules_resolve_org_then_team_then_personal_with_the_lock_holding() {
    let cloud = bens_cloud();
    let ben = bens_install();
    synced(ben.sync(&cloud));

    assert_eq!(
        ben.effective("ben"),
        vec![
            // Locked: Store 12's and Ben's own versions do not replace it.
            row(Level::Org, ORG, "no-secrets", "never log a secret"),
            // Open: the team's version replaces the organization's.
            row(Level::Team, STORE_12, "early-returns", "store 12's"),
            row(Level::Team, STORE_12, "store-rule", "store 12 only"),
            row(Level::Person, &owner_of("ben"), "ben-rule", "ben's own"),
            // Ben's own replaces his team's.
            row(Level::Person, &owner_of("ben"), "marketing-rule", "ben's take"),
        ]
    );
}

#[test]
fn two_teams_on_one_record_resolve_by_time_then_owner_and_input_order_does_not_matter() {
    let record = |level, owner: &str, id: &str, at: &str, locked| LayeredRecord {
        level,
        team_depth: 0,
        owner_id: owner.into(),
        collection: ITEMS.into(),
        record_id: id.into(),
        scope_key: "account".into(),
        locked,
        payload: json!({ "from": owner }),
        updated_at: at.into(),
    };
    let records = vec![
        record(Level::Team, "own_b", "shared", "2026-12-01T00:00:02Z", false),
        record(Level::Team, "own_a", "shared", "2026-12-01T00:00:01Z", false),
        record(Level::Team, "own_a", "tie", "2026-12-01T00:00:01Z", false),
        record(Level::Team, "own_c", "tie", "2026-12-01T00:00:01Z", false),
        record(Level::Org, "own_org", "held", "2026-12-01T00:00:00Z", true),
        record(Level::Team, "own_a", "held", "2026-12-01T00:00:09Z", false),
        record(Level::Person, "own_me", "held", "2026-12-01T00:00:09Z", false),
    ];
    let winners = |records: Vec<LayeredRecord>| {
        effective::resolve(records).into_iter().map(|record| (record.record_id, record.owner_id)).collect::<Vec<_>>()
    };
    let expected = vec![
        ("held".to_owned(), "own_org".to_owned()),
        ("shared".to_owned(), "own_b".to_owned()),
        ("tie".to_owned(), "own_c".to_owned()),
    ];
    assert_eq!(winners(records.clone()), expected);
    assert_eq!(winners(records.into_iter().rev().collect()), expected);
}

#[test]
fn ending_a_membership_drops_that_owners_records_and_keeps_personal_ones() {
    let cloud = bens_cloud();
    let ben = bens_install();
    synced(ben.sync(&cloud));
    assert!(ben.shared().contains(&format!("{MARKETING}/marketing-rule")));
    let personal_items = ben.items();
    let personal_cloud = cloud.records(&owner_of("ben"));

    // Marketing removes Ben: `/me` stops listing it.
    cloud.with(|state| state.team_owners.retain(|team| team != MARKETING));
    let marketing_requests = cloud.requests_matching(&format!("/v1/owners/{MARKETING}/"));
    synced(ben.sync(&cloud));

    assert_eq!(
        ben.shared(),
        vec![
            format!("{ORG}/early-returns"),
            format!("{ORG}/no-secrets"),
            format!("{STORE_12}/early-returns"),
            format!("{STORE_12}/no-secrets"),
            format!("{STORE_12}/store-rule"),
        ]
    );
    assert!(!ben.tracked_owners().contains(&MARKETING.to_owned()), "its cursors went too");
    assert_eq!(cloud.requests_matching(&format!("/v1/owners/{MARKETING}/")), marketing_requests, "nothing more was asked of it");
    assert_eq!(ben.items(), personal_items, "his own records stay");
    assert_eq!(cloud.records(&owner_of("ben")), personal_cloud, "and so does his own owner");
    // His own take on the Marketing rule is all that is left of it.
    assert!(ben.effective("ben").contains(&row(Level::Person, &owner_of("ben"), "marketing-rule", "ben's take")));

    // Store 12 ends between `/me` and the pull: the 404 drops it the same way.
    cloud.with(|state| {
        state.gone_owners.insert(STORE_12.into());
    });
    synced(ben.sync(&cloud));
    assert_eq!(ben.shared(), vec![format!("{ORG}/early-returns"), format!("{ORG}/no-secrets")]);
    assert!(!ben.tracked_owners().contains(&STORE_12.to_owned()));
    assert_eq!(ben.items(), personal_items);
}

#[test]
fn shared_owners_are_pulled_but_never_pushed_or_written_into_a_collection() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    cloud.with(|state| state.team_owners.push("own_team_x".into()));
    cloud.seed("own_team_x", ITEMS, "team_rule", json!({ "text": "the team's" }));
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    mac1.put("mine", json!({ "text": "ana's" }));
    synced(mac1.sync(&cloud));
    synced(mac1.sync(&cloud));

    assert_eq!(mac1.shared(), vec!["own_team_x/team_rule".to_owned()]);
    assert_eq!(cloud.requests_matching("/v1/owners/own_team_x/records:push"), 0, "nothing is pushed to the team");
    assert!(!mac1.items().contains_key("team_rule"), "the collection's own store never sees it");
    assert!(!cloud.records(&owner_of("ana")).contains_key("team_rule"), "so it never reaches Ana's own owner");
    assert!(cloud.records(&owner_of("ana")).contains_key("mine"));

    // A tombstone from the team removes the mirrored record.
    cloud.tombstone("own_team_x", ITEMS, "team_rule");
    synced(mac1.sync(&cloud));
    assert!(mac1.shared().is_empty());
    assert!(mac1.outbox().is_empty());

    // Off is off: a collection turned off pulls nothing from the team either.
    // Ana is still in a team, so the pass asks `/v1/me` and nothing else:
    // a removal takes effect with every switch off (T9 of the team
    // workflows contract).
    cloud.seed("own_team_x", ITEMS, "later_rule", json!({ "text": "later" }));
    store::set_enabled(&mac1.core.db.lock().unwrap(), "ana", ITEMS, false).unwrap();
    let before = cloud.request_count();
    let asked = cloud.requests_matching("GET /v1/me");
    assert_eq!(mac1.sync(&cloud), Ok(Outcome::Synced { changed: false }));
    assert_eq!(cloud.request_count(), before + 1);
    assert_eq!(cloud.requests_matching("GET /v1/me"), asked + 1);
    assert!(mac1.shared().is_empty());

    // Once the team is gone, so is every reason to ask.
    cloud.with(|state| state.team_owners.clear());
    assert_eq!(mac1.sync(&cloud), Ok(Outcome::Synced { changed: true }));
    let before = cloud.request_count();
    assert!(matches!(mac1.sync(&cloud), Ok(Outcome::Idle(Idle::NothingOn))));
    assert_eq!(cloud.request_count(), before);
}

#[test]
fn migration_123_expands_visibility_and_filters_sync_triggers() {
    let install = Install::new(Some("ana"), "tok_m123");
    let db = install.core.db.lock().unwrap();

    // Private row works and logs to sync_local_changes.
    let saved = crate::memory_ledger::save(&db, "Private preference", Some("preference"), None).unwrap();
    let logged_private: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM sync_local_changes WHERE collection = 'memory' AND record_id = ?1",
            [&saved.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(logged_private, 1);

    // Team and org visibility + cloud_owner_id are accepted and do NOT trigger sync_local_changes.
    let now = chrono::Utc::now().to_rfc3339();
    for (id, vis, owner) in [("r_team_vis", "team", "own_team_1"), ("r_org_vis", "org", "own_org_1")] {
        db.execute(
            "INSERT INTO memory_records(id, scope_key, kind, body, provenance, status, created_at, updated_at, valid_from, layer, visibility, cloud_owner_id)
             VALUES(?1, 'account:local', 'code_prefer', 'Shared rule', 'team_rule', 'active', ?2, ?2, ?2, 'taste', ?3, ?4)",
            rusqlite::params![id, now, vis, owner],
        )
        .unwrap();
        let logged_shared: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM sync_local_changes WHERE record_id = ?1",
                [id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(logged_shared, 0, "shared {vis} row must not enter sync_local_changes");
    }

    // Invalid visibility is rejected by CHECK constraint.
    let bad = db.execute(
        "INSERT INTO memory_records(id, scope_key, kind, body, provenance, status, created_at, updated_at, valid_from, layer, visibility)
         VALUES('r_bad_vis', 'account:local', 'fact', 'Bad', 'user_explicit', 'active', ?1, ?1, ?1, 'memory', 'public')",
        [&now],
    );
    assert!(bad.is_err(), "invalid visibility must fail CHECK constraint");
}

#[test]
fn nested_team_resolution_respects_depth_and_locks() {
    let rec = |level, team_depth, owner: &str, id: &str, text: &str, locked| LayeredRecord {
        level,
        team_depth,
        owner_id: owner.into(),
        collection: "taste_rule".into(),
        record_id: id.into(),
        scope_key: "account".into(),
        locked,
        payload: json!({ "body": text }),
        updated_at: "2026-12-01T00:00:00Z".into(),
    };

    // Child team (depth 1) overrides parent team (depth 0) and org unless higher level is locked.
    let resolved = effective::resolve(vec![
        rec(Level::Org, 0, "own_org", "r1", "org", false),
        rec(Level::Team, 0, "own_parent", "r1", "parent", false),
        rec(Level::Team, 1, "own_child", "r1", "child", false),
        // Locked org rule beats parent, child, and personal.
        rec(Level::Org, 0, "own_org", "r_lock_org", "org_locked", true),
        rec(Level::Team, 1, "own_child", "r_lock_org", "child_try", false),
        rec(Level::Person, 0, "own_me", "r_lock_org", "me_try", false),
        // Locked parent team beats child team and personal.
        rec(Level::Team, 0, "own_parent", "r_lock_parent", "parent_locked", true),
        rec(Level::Team, 1, "own_child", "r_lock_parent", "child_try", false),
        rec(Level::Person, 0, "own_me", "r_lock_parent", "me_try", false),
    ]);
    let by_id: std::collections::BTreeMap<_, _> = resolved
        .into_iter()
        .map(|r| (r.record_id, r.payload["body"].as_str().unwrap().to_string()))
        .collect();
    assert_eq!(by_id["r1"], "child");
    assert_eq!(by_id["r_lock_org"], "org_locked");
    assert_eq!(by_id["r_lock_parent"], "parent_locked");
}

fn seed_org_hierarchy_and_records(db: &rusqlite::Connection) {
    let now = chrono::Utc::now();
    let now_iso = now.to_rfc3339();
    let tx = db.unchecked_transaction().unwrap();
    let owner = |id: &str, kind: &str, name: &str, parent: Option<&str>, workos: Option<&str>| store::CloudOwnerRow {
        owner_id: id.into(),
        kind: kind.into(),
        name: name.into(),
        org_id: Some("org_1".into()),
        parent_owner_id: parent.map(str::to_owned),
        role: "member".into(),
        workos_organization_id: workos.map(str::to_owned),
    };
    store::replace_owners(
        &tx,
        "ana",
        &[
            owner("own_org", "org", "Acme", None, Some("org_w_1")),
            owner("own_parent", "team", "Engineering", Some("own_org"), None),
            owner("own_child", "team", "Platform", Some("own_parent"), None),
        ],
        now,
    )
    .unwrap();
    tx.commit().unwrap();

    store::set_enabled(db, "ana", "taste_rule", true).unwrap();
    store::set_enabled(db, "ana", "memory", true).unwrap();
    for owner_id in ["own_org", "own_parent", "own_child"] {
        let kind = if owner_id == "own_org" { "org" } else { "team" };
        store::track(db, owner_id, kind, "taste_rule", "ana").unwrap();
        store::track(db, owner_id, kind, "memory", "ana").unwrap();
    }

    let put = |owner_id: &str, owner_kind: &str, collection: &str, record_id: &str, locked: bool, payload: Value| {
        store::put_shared(
            db,
            &store::SharedRecord {
                owner_id: owner_id.into(),
                owner_kind: owner_kind.into(),
                collection: collection.into(),
                record_id: record_id.into(),
                scope_key: "account".into(),
                schema_version: 1,
                rev: 1,
                locked,
                payload,
                updated_at: now_iso.clone(),
            },
        )
        .unwrap();
    };
    put("own_org", "org", "taste_rule", "tr_locked", true, json!({ "kind": "code_prefer", "body": "Org locked: never log secrets", "status": "active" }));
    put("own_parent", "team", "taste_rule", "tr_nested", false, json!({ "kind": "code_prefer", "body": "Parent style", "status": "active" }));
    put("own_child", "team", "taste_rule", "tr_nested", false, json!({ "kind": "code_prefer", "body": "Child platform style", "status": "active" }));
    put("own_org", "org", "memory", "mem_org_1", true, json!({ "kind": "constraint", "body": "All PRs target release branches only after QA", "status": "active" }));
}

#[test]
fn effective_rules_inject_into_chat_review_and_memory_packet() {
    let install = Install::new(Some("ana"), "tok_inj");
    let db = install.core.db.lock().unwrap();
    seed_org_hierarchy_and_records(&db);

    // 1. Chat rules resolve org locked + child team winner, in the team section.
    let chat_rules = crate::taste::chat_rules::team_for_chat(&db, "nonexistent_session").unwrap();
    assert!(crate::taste::chat_rules::for_chat(&db, "nonexistent_session").unwrap().is_empty(), "never twice, as personal rules");
    let chat_bodies: Vec<&str> = chat_rules.iter().map(|r| r.body.as_str()).collect();
    assert!(chat_bodies.contains(&"Org locked: never log secrets"));
    assert!(chat_bodies.contains(&"Child platform style"));
    assert!(!chat_bodies.contains(&"Parent style"));

    // 2. Review rules resolve the same effective taste rules.
    let review_rules = crate::taste::review_rules::for_review(&db, "project:acme/app", &["src/lib.rs".into()]).unwrap();
    let review_bodies: Vec<&str> = review_rules.iter().map(|r| r.body.as_str()).collect();
    assert!(review_bodies.contains(&"Org locked: never log secrets"));
    assert!(review_bodies.contains(&"Child platform style"));

    // 3. Memory packet for account:local includes the shared org memory.
    let packet = crate::memory_packet::for_session(
        &db,
        bridge_protocol::messages::ACCOUNT_MEMORY_SCOPE,
        "sess_org_packet",
        crate::memory_packet::Retrieval::PacketOnly,
    )
    .unwrap()
    .expect("packet should include org memory");
    assert!(packet.text.contains("All PRs target release branches only after QA"));
}

#[test]
fn a_child_keeps_its_priority_without_membership_in_its_parent() {
    let install = Install::new(Some("ana"), "tok_direct_child");
    let db = install.core.db.lock().unwrap();
    seed_org_hierarchy_and_records(&db);
    db.execute(
        "UPDATE sync_owners SET parent_owner_id = 'own_other_parent' WHERE owner_id = 'own_child'",
        [],
    ).unwrap();
    let rules = crate::taste::chat_rules::team_for_chat(&db, "nonexistent_session").unwrap();
    assert_eq!(rules.iter().find(|rule| rule.id == "tr_nested").unwrap().body, "Child platform style");
}

#[test]
fn local_read_only_enforcement_respects_roles_and_locks() {
    let install = Install::new(Some("ana"), "tok_ro");
    let db = install.core.db.lock().unwrap();
    let now = chrono::Utc::now();
    let now_iso = now.to_rfc3339();

    let set_role = |db: &rusqlite::Connection, team_role: &str| {
        let tx = db.unchecked_transaction().unwrap();
        store::replace_owners(
            &tx,
            "ana",
            &[store::CloudOwnerRow {
                owner_id: "own_team".into(),
                kind: "team".into(),
                name: "Core".into(),
                org_id: Some("org_1".into()),
                parent_owner_id: Some("own_org".into()),
                role: team_role.into(),
                workos_organization_id: None,
            }],
            now,
        )
        .unwrap();
        tx.commit().unwrap();
    };

    // Insert a team-owned row in memory_records.
    db.execute(
        "INSERT INTO memory_records(id, scope_key, kind, body, provenance, status, created_at, updated_at, valid_from, layer, visibility, cloud_owner_id)
         VALUES('tr_team_ro', 'account:local', 'code_prefer', 'Team rule', 'team_rule', 'active', ?1, ?1, ?1, 'taste', 'team', 'own_team')",
        [&now_iso],
    )
    .unwrap();

    // Plain member cannot forget, supersede, or pause it.
    set_role(&db, "member");
    assert!(crate::memory_ledger::forget(&db, "tr_team_ro").is_err());
    assert!(crate::memory_ledger::supersede(&db, "tr_team_ro", "Edited", None).is_err());
    assert!(crate::taste::score::set_state(&db, "tr_team_ro", Some("paused"), None).is_err());

    // Even a team_admin cannot mutate a locked rule.
    set_role(&db, "team_admin");
    store::track(&db, "own_team", "team", "taste_rule", "ana").unwrap();
    store::put_shared(
        &db,
        &store::SharedRecord {
            owner_id: "own_team".into(),
            owner_kind: "team".into(),
            collection: "taste_rule".into(),
            record_id: "tr_team_ro".into(),
            scope_key: "account".into(),
            schema_version: 1,
            rev: 1,
            locked: true,
            payload: json!({ "kind": "code_prefer", "body": "Team rule", "status": "active" }),
            updated_at: now_iso.clone(),
        },
    )
    .unwrap();
    assert!(crate::taste::score::set_state(&db, "tr_team_ro", Some("paused"), None).is_err());

    // Unlocking lets team_admin pause the rule locally.
    store::drop_shared(&db, "own_team", "taste_rule", "tr_team_ro").unwrap();
    assert!(crate::taste::score::set_state(&db, "tr_team_ro", Some("paused"), None).is_ok());

    // Offboarding forget_owner drops sync_owners, sync_shared_records, and cloud_owner_id rows.
    let tx = db.unchecked_transaction().unwrap();
    store::forget_owner(&tx, "own_team").unwrap();
    tx.commit().unwrap();
    assert!(store::list_owners(&db, "ana").unwrap().is_empty());
    let remaining: i64 = db
        .query_row("SELECT COUNT(*) FROM memory_records WHERE cloud_owner_id = 'own_team'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(remaining, 0);
}

#[test]
fn list_share_and_leave_cloud_owners_end_to_end() {
    let cloud = FakeCloud::start();
    cloud.sign_in("ana", "tok_ana", "sess_ana");
    cloud.with(|state| {
        state.org_owners.push("own_org_acme".into());
        state.team_owners.push("own_team_eng".into());
        state.team_owners.push("own_team_sec".into());
        state.approval_required_teams.insert("own_team_sec".into());
        state.sole_org_owners.insert("own_org_acme".into());
    });
    cloud.seed("own_org_acme", "taste_rule", "tr_org", json!({ "kind": "code_prefer", "body": "Never log tokens", "status": "active" }));
    cloud.seed("own_team_eng", "taste_rule", "tr_team", json!({ "kind": "code_prefer", "body": "Prefer small PRs", "status": "active" }));

    let install = Install::new(Some("ana"), "tok_ana");
    // 1. Listing owners returns org + teams (never personal) and populates sync_owners.
    let listed = super::super::orgs::list_cloud_owners_with(&install.core, Some(&cloud.config), true, &install.auth).unwrap();
    let ids: Vec<&str> = listed.owners.iter().map(|o| o.id.as_str()).collect();
    assert_eq!(ids, vec!["own_org_acme", "own_team_eng", "own_team_sec"]);
    assert!(listed.owners.iter().all(|o| o.kind != "person"));

    // 2. Create a local personal taste rule and share it with Engineering (uploads personal copy first).
    let personal_rule = {
        let db = install.core.db.lock().unwrap();
        crate::memory_ledger::save_taste_rule(
            &db,
            bridge_protocol::messages::ACCOUNT_MEMORY_SCOPE,
            "code_prefer",
            "Always run clippy before pushing",
            None,
        )
        .unwrap()
    };
    store::set_enabled(&install.core.db.lock().unwrap(), "ana", "taste_rule", true).unwrap();
    let shared = super::super::orgs::share_taste_rule_with(
        &install.core,
        Some(&cloud.config),
        true,
        &install.auth,
        &personal_rule.id,
        "own_team_eng",
    )
    .unwrap();
    assert_eq!(shared.team_owner_id, "own_team_eng");
    assert_eq!(shared.record_id, format!("shared_{}", personal_rule.id));
    // Original personal rule stays intact locally and in personal owner; team owner holds the copy with shared_from.
    let team_records = cloud.records("own_team_eng");
    let copied = team_records.get(&shared.record_id).expect("shared copy exists on team owner");
    assert_eq!(copied.payload["body"], "Always run clippy before pushing");
    assert_eq!(copied.payload["shared_from"]["record_id"], personal_rule.id);

    // 3. Team requiring approval refuses plain member cleanly.
    let denied = super::super::orgs::share_taste_rule_with(
        &install.core,
        Some(&cloud.config),
        true,
        &install.auth,
        &personal_rule.id,
        "own_team_sec",
    )
    .unwrap_err();
    assert!(denied.to_string().contains("team admin"), "got: {denied}");

    // 4. Leaving personal owner is refused before touching the cloud; sole org owner gets a clear error.
    let personal_err = super::super::orgs::leave_cloud_owner_with(
        &install.core,
        Some(&cloud.config),
        true,
        &install.auth,
        &owner_of("ana"),
    )
    .unwrap_err();
    assert!(personal_err.to_string().contains("organization or team"), "got: {personal_err}");
    let sole_err = super::super::orgs::leave_cloud_owner_with(
        &install.core,
        Some(&cloud.config),
        true,
        &install.auth,
        "own_org_acme",
    )
    .unwrap_err();
    assert!(sole_err.to_string().contains("only owner"), "got: {sole_err}");

    // 5. Pull shared records, then leave Engineering and verify its records are dropped locally.
    store::set_enabled(&install.core.db.lock().unwrap(), "ana", "taste_rule", true).unwrap();
    let taste_collection: Arc<dyn Collection> = Arc::new(super::super::taste_rules::TasteRules::default());
    engine::run(&install.core, Some(&cloud.config), &install.auth, &[taste_collection], chrono::Utc::now()).unwrap();
    {
        let db = install.core.db.lock().unwrap();
        let before = store::shared_records(&db, "ana", "taste_rule").unwrap();
        assert!(before.iter().any(|r| r.owner_id == "own_team_eng"));
    }
    let after_leave = super::super::orgs::leave_cloud_owner_with(
        &install.core,
        Some(&cloud.config),
        true,
        &install.auth,
        "own_team_eng",
    )
    .unwrap();
    assert!(!after_leave.owners.iter().any(|o| o.id == "own_team_eng"));
    let db = install.core.db.lock().unwrap();
    let after = store::shared_records(&db, "ana", "taste_rule").unwrap();
    assert!(!after.iter().any(|r| r.owner_id == "own_team_eng"));
    assert!(after.iter().any(|r| r.owner_id == "own_org_acme"));
}

#[test]
fn shared_taste_edits_require_a_writer_and_the_current_revision() {
    use super::super::orgs::{edit_shared_taste_with, SharedTasteEdit};
    let cloud = FakeCloud::start();
    cloud.sign_in("ana", "tok_ana", "sess_ana");
    cloud.with(|state| state.team_owners.push("own_team_eng".into()));
    cloud.seed("own_team_eng", "taste_rule", "tr_team",
        json!({ "kind": "code_prefer", "body": "Prefer small PRs", "status": "active" }));
    let install = Install::new(Some("ana"), "tok_ana");
    store::set_enabled(&install.core.db.lock().unwrap(), "ana", "taste_rule", true).unwrap();
    let taste: Arc<dyn Collection> = Arc::new(super::super::taste_rules::TasteRules::default());
    engine::run(&install.core, Some(&cloud.config), &install.auth, &[taste], chrono::Utc::now()).unwrap();

    let team_rule = {
        let db = install.core.db.lock().unwrap();
        store::shared_record_by_id(&db, "ana", "tr_team").unwrap().unwrap()
    };
    let pause = || SharedTasteEdit::State { status: Some("paused"), pinned: None };
    let denied = edit_shared_taste_with(&install.core, &cloud.config, &install.auth, "ana", team_rule.clone(), pause()).unwrap_err();
    assert!(denied.to_string().contains("read-only"));

    cloud.with(|state| { state.team_admin_owners.insert("own_team_eng".into()); });
    let paused = edit_shared_taste_with(&install.core, &cloud.config, &install.auth, "ana", team_rule.clone(), pause()).unwrap();
    assert_eq!(paused.status, "paused");
    assert_eq!(cloud.records("own_team_eng")["tr_team"].payload["status"], "paused");
    assert!(edit_shared_taste_with(&install.core, &cloud.config, &install.auth, "ana", team_rule, SharedTasteEdit::Delete).is_err(),
        "a stale desktop revision must not delete the updated rule");
}

// ------------------------------------------------- enterprise sign-in (O2)

fn managed_status(install: &Install, cloud: &FakeCloud) -> Option<bridge_protocol::messages::SyncManagedNotice> {
    super::status::status_with(&install.core, Some(&cloud.config), true).unwrap().managed
}

#[test]
fn a_managed_person_hears_once_before_anything_syncs() {
    use bridge_protocol::messages::SyncManagedNotice;
    let cloud = bens_cloud();
    cloud.with(|state| state.managed_org = Some("org_1".into()));
    let ben = bens_install();

    held(ben.sync(&cloud));
    assert_eq!(cloud.requests_matching("/records"), 0, "nothing pulled or pushed before the notice is read");
    assert!(ben.shared().is_empty());
    assert_eq!(*ben.auth.selected_orgs.lock().unwrap(), vec!["org_workos_1".to_owned()], "the session is the company's");
    assert_eq!(managed_status(&ben, &cloud), Some(SyncManagedNotice { organization_name: "Org".into(), acknowledged: false }));
    held(ben.sync(&cloud));
    assert_eq!(cloud.requests_matching("/records"), 0);

    let read = super::status::acknowledge_managed_notice_with(&ben.core, Some(&cloud.config), true).unwrap();
    assert_eq!(read.managed, Some(SyncManagedNotice { organization_name: "Org".into(), acknowledged: true }));
    synced(ben.sync(&cloud));
    assert!(!ben.shared().is_empty(), "after reading it, team and organization records arrive");
    assert_eq!(managed_status(&ben, &cloud), Some(SyncManagedNotice { organization_name: "Org".into(), acknowledged: true }));
    synced(ben.sync(&cloud));

    // Another company now manages them: read again before anything syncs.
    cloud.with(|state| state.managed_org = Some("org_2".into()));
    let pulls = cloud.requests_matching("/records");
    held(ben.sync(&cloud));
    assert_eq!(cloud.requests_matching("/records"), pulls);
    assert_eq!(managed_status(&ben, &cloud).map(|notice| (notice.organization_name, notice.acknowledged)), Some(("your company".into(), false)));

    // No longer managed: the notice goes and sync runs.
    cloud.with(|state| state.managed_org = None);
    synced(ben.sync(&cloud));
    assert_eq!(managed_status(&ben, &cloud), None);
}

#[test]
fn a_managed_session_is_scoped_to_the_company_and_a_refusal_ends_the_pass() {
    let cloud = bens_cloud();
    cloud.with(|state| state.managed_org = Some("org_1".into()));
    let ben = bens_install();

    *ben.auth.org_answer.lock().unwrap() = Some("unreachable");
    assert_eq!(ben.sync(&cloud), Err(PassError::Unreachable));
    assert!(store::managed_notice(&ben.core.db.lock().unwrap(), "ben").unwrap().is_none(), "nothing recorded without the company's session");

    *ben.auth.org_answer.lock().unwrap() = Some("refused");
    assert_eq!(ben.sync(&cloud), Err(PassError::SignInAgain));
    assert_eq!(cloud.requests_matching("/records"), 0);

    // A session already scoped to the company is not asked again.
    *ben.auth.org_answer.lock().unwrap() = None;
    ben.auth.selected_orgs.lock().unwrap().clear();
    ben.core.db.lock().unwrap().execute("UPDATE bridge_account SET organization_id = 'org_workos_1'", []).unwrap();
    held(ben.sync(&cloud));
    assert!(ben.auth.selected_orgs.lock().unwrap().is_empty());
}

#[test]
fn a_revoked_device_drops_team_and_org_records_keeps_its_own_and_says_why() {
    let cloud = bens_cloud();
    let ben = bens_install();
    synced(ben.sync(&cloud));
    assert!(!ben.shared().is_empty());
    let device = store::device(&ben.core.db.lock().unwrap(), "ben").unwrap().id;

    cloud.revoke_device(&device);
    assert_eq!(ben.sync(&cloud), Err(PassError::DeviceRevoked));
    assert!(ben.shared().is_empty(), "no team or organization record stays on a revoked Mac");
    assert_eq!(ben.tracked_owners(), vec![owner_of("ben")]);
    assert_eq!(ben.items()["ben-rule"], json!({ "text": "ben's own" }), "the person's own records stay");
    assert_eq!(
        PassError::DeviceRevoked.message(),
        "Bridge Cloud removed this Mac from your devices, so it stopped syncing. Sign in to Bridge again to sync."
    );
    assert!(!PassError::DeviceRevoked.transient(), "it waits for the person, not a timer");
}

// ------------------------------------------------- organization policy (O3)

const HELD_BY_ORG: &str = "Set by Org, which manages this account.";

/// The test collection's switch and policy line, as the Account page reads them.
fn held_status(install: &Install, cloud: &FakeCloud) -> (bool, Option<String>) {
    let status = super::status::status_with(&install.core, Some(&cloud.config), true).unwrap();
    let items = status.collections.into_iter().find(|collection| collection.collection == ITEMS).unwrap();
    (items.enabled, items.policy_reason)
}

fn items_on(install: &Install, person: &str) -> bool {
    store::collection_enabled(&install.core.db.lock().unwrap(), person, ITEMS).unwrap()
}

/// Ben, managed by the organization with `policy`, past the notice.
fn managed_ben(policy: Value) -> (FakeCloud, Install) {
    let cloud = bens_cloud();
    cloud.with(|state| {
        state.managed_org = Some("org_1".into());
        state.org_policy = Some(policy);
    });
    let ben = bens_install();
    register_collection(&ben.core, ben.items.clone()).unwrap();
    held(ben.sync(&cloud));
    super::status::acknowledge_managed_notice_with(&ben.core, Some(&cloud.config), true).unwrap();
    (cloud, ben)
}

fn bens_own_requests(cloud: &FakeCloud) -> usize {
    cloud.requests_matching(&format!("/v1/owners/{}/", owner_of("ben")))
}

#[test]
fn a_managed_persons_blocked_collection_is_not_queued_and_its_switch_turns_off() {
    let (cloud, ben) = managed_ben(json!({ "collections_allowed": ["taste_rule"] }));
    synced(ben.sync(&cloud));
    assert_eq!(bens_own_requests(&cloud), 0, "nothing pushed or pulled for Ben's own owner");
    assert!(cloud.records(&owner_of("ben")).is_empty());
    assert!(ben.outbox().is_empty(), "nothing queued");
    assert!(ben.shared().is_empty(), "the organization allows it nowhere, so its owners are not pulled for it either");
    assert!(!items_on(&ben, "ben"), "the switch turned off");
    assert_eq!(held_status(&ben, &cloud), (false, Some(HELD_BY_ORG.into())));

    let refused = super::status::set_collection_with(&ben.core, Some(&cloud.config), true, &switch(ITEMS, true)).unwrap_err();
    assert_eq!(refused.to_string(), crate::BridgeError::Invalid(HELD_BY_ORG.into()).to_string());
    assert!(super::status::set_collection_with(&ben.core, Some(&cloud.config), true, &switch(ITEMS, false)).is_ok());
    ben.put("later", json!({ "text": "written while held" }));
    synced(ben.sync(&cloud));
    assert_eq!(bens_own_requests(&cloud), 0);
    assert!(ben.outbox().is_empty());

    // Lifted: the switch stays off until Ben turns it on, then it syncs.
    cloud.with(|state| state.org_policy = None);
    ben.sync(&cloud).unwrap();
    assert_eq!(held_status(&ben, &cloud), (false, None));
    assert!(!items_on(&ben, "ben"));
    super::status::set_collection_with(&ben.core, Some(&cloud.config), true, &switch(ITEMS, true)).unwrap();
    synced(ben.sync(&cloud));
    assert!(cloud.records(&owner_of("ben")).contains_key("later"));
    assert!(!ben.shared().is_empty(), "and the organization's records arrive again");
}

#[test]
fn personal_sync_off_keeps_team_records_arriving() {
    let (cloud, ben) = managed_ben(json!({ "personal_sync": "off" }));
    synced(ben.sync(&cloud));
    assert_eq!(bens_own_requests(&cloud), 0, "no personal push or pull");
    assert!(cloud.records(&owner_of("ben")).is_empty());
    assert!(!items_on(&ben, "ben"), "every switch is off");
    assert_eq!(held_status(&ben, &cloud), (false, Some(HELD_BY_ORG.into())));
    let shared = ben.shared();
    assert!(shared.contains(&format!("{ORG}/no-secrets")), "{shared:?}");
    assert!(shared.contains(&format!("{STORE_12}/store-rule")), "{shared:?}");

    // With every switch off, the pass still runs for what the company shares.
    cloud.seed(MARKETING, ITEMS, "fresh-rule", json!({ "text": "new from marketing" }));
    synced(ben.sync(&cloud));
    assert!(ben.shared().contains(&format!("{MARKETING}/fresh-rule")));
    assert_eq!(bens_own_requests(&cloud), 0);
    assert_eq!(ben.items()["ben-rule"], json!({ "text": "ben's own" }), "his own records stay on his Mac");
}

#[test]
fn a_company_that_holds_personal_sync_off_reaches_an_install_with_every_switch_off() {
    // Found on the staging run for team playbooks (#1440): a fresh install,
    // every switch off, whose company manages it with personal sync off, only
    // asked /v1/me. It never recorded that it was managed, so nothing was
    // held, nothing was on, and the company's Required rules never arrived.
    use bridge_protocol::messages::SyncManagedNotice;
    let cloud = bens_cloud();
    cloud.with(|state| {
        state.managed_org = Some("org_1".into());
        state.org_policy = Some(json!({ "personal_sync": "off" }));
    });
    let ben = Install::new(None, "tok_ben");
    ben.sign_in("ben");
    register_collection(&ben.core, ben.items.clone()).unwrap();
    held(ben.sync(&cloud));
    assert_eq!(cloud.requests_matching("/records"), 0, "nothing pulled before the notice is read");
    assert_eq!(managed_status(&ben, &cloud), Some(SyncManagedNotice { organization_name: "Org".into(), acknowledged: false }));
    super::status::acknowledge_managed_notice_with(&ben.core, Some(&cloud.config), true).unwrap();
    synced(ben.sync(&cloud));
    let shared = ben.shared();
    assert!(shared.contains(&format!("{ORG}/no-secrets")), "{shared:?}");
    assert!(shared.contains(&format!("{STORE_12}/store-rule")), "{shared:?}");
    assert_eq!(bens_own_requests(&cloud), 0, "still nothing personal");
    assert!(!items_on(&ben, "ben"));
    // A later rule arrives on the next pass, with every switch still off.
    cloud.seed(MARKETING, ITEMS, "fresh-rule", json!({ "text": "new from marketing" }));
    synced(ben.sync(&cloud));
    assert!(ben.shared().contains(&format!("{MARKETING}/fresh-rule")));
}

#[test]
fn a_held_required_rule_reaches_the_chat_packet_with_every_switch_off() {
    // Review of #1589: the rule arrived in shared_records, but the chat's
    // team rules read only switched-on collections, so no agent saw it.
    let cloud = FakeCloud::start();
    cloud.sign_in("ana", "tok_ana", "sess_ana");
    cloud.with(|state| {
        state.org_owners.push("own_org_acme".into());
        state.managed_org = Some("org_1".into());
        state.org_policy = Some(json!({ "personal_sync": "off" }));
        state
            .locked
            .insert(("own_org_acme".into(), "tr_required".into()));
    });
    cloud.seed(
        "own_org_acme",
        "taste_rule",
        "tr_required",
        json!({ "kind": "code_prefer", "body": "Run bun test before pushing", "status": "active" }),
    );
    let install = Install::new(None, "tok_ana");
    install.sign_in("ana");
    let taste: Arc<dyn Collection> = Arc::new(super::super::taste_rules::TasteRules::default());
    held(engine::run(
        &install.core,
        Some(&cloud.config),
        &install.auth,
        std::slice::from_ref(&taste),
        chrono::Utc::now(),
    ));
    super::status::acknowledge_managed_notice_with(&install.core, Some(&cloud.config), true)
        .unwrap();
    synced(engine::run(
        &install.core,
        Some(&cloud.config),
        &install.auth,
        std::slice::from_ref(&taste),
        chrono::Utc::now(),
    ));
    let db = install.core.db.lock().unwrap();
    assert!(
        !store::collection_enabled(&db, "ana", "taste_rule").unwrap(),
        "the switch stays off"
    );
    let rules = crate::taste::chat_rules::team_for_chat(&db, "sess_held").unwrap();
    assert_eq!(
        rules
            .iter()
            .map(|rule| (rule.body.as_str(), rule.locked))
            .collect::<Vec<_>>(),
        vec![("Run bun test before pushing", true)]
    );
    let packet = crate::memory_packet::for_session(
        &db,
        bridge_protocol::messages::ACCOUNT_MEMORY_SCOPE,
        "sess_held",
        crate::memory_packet::Retrieval::PacketOnly,
    )
    .unwrap()
    .expect("a packet with the team rule");
    assert!(
        packet.text.contains("Run bun test before pushing"),
        "{}",
        packet.text
    );
    drop(db);

    // A company that holds nothing leaves the shared rules to the switch.
    cloud.with(|state| state.org_policy = None);
    engine::run(
        &install.core,
        Some(&cloud.config),
        &install.auth,
        std::slice::from_ref(&taste),
        chrono::Utc::now(),
    )
    .unwrap();
    let db = install.core.db.lock().unwrap();
    assert!(crate::taste::chat_rules::team_for_chat(&db, "sess_held")
        .unwrap()
        .is_empty());
}

#[test]
fn a_company_that_holds_nothing_leaves_an_install_with_every_switch_off_as_it_was() {
    let cloud = bens_cloud();
    cloud.with(|state| state.managed_org = Some("org_1".into()));
    let ben = Install::new(None, "tok_ben");
    ben.sign_in("ben");
    register_collection(&ben.core, ben.items.clone()).unwrap();
    let outcome = ben.sync(&cloud);
    assert!(!matches!(outcome, Ok(Outcome::Held { .. })), "{outcome:?}");
    assert_eq!(managed_status(&ben, &cloud), None, "no notice: nothing of theirs is held");
    assert_eq!(cloud.requests_matching("/records"), 0);
    assert!(ben.shared().is_empty(), "nothing is pulled until a switch is on");
}

#[test]
fn a_guest_is_unaffected_by_the_orgs_policy() {
    let cloud = bens_cloud();
    cloud.with(|state| state.org_policy = Some(json!({ "personal_sync": "off", "about_me_memory": "off" })));
    let ben = bens_install();
    register_collection(&ben.core, ben.items.clone()).unwrap();
    synced(ben.sync(&cloud));
    assert!(cloud.records(&owner_of("ben")).contains_key("ben-rule"), "his own owner sits outside the organization");
    assert!(items_on(&ben, "ben"));
    assert_eq!(held_status(&ben, &cloud), (true, None));
    assert!(!ben.shared().is_empty());

    // A collection the organization stops allowing leaves its owners on this
    // Mac, and only its owners.
    cloud.with(|state| state.org_policy = Some(json!({ "collections_allowed": ["taste_rule"] })));
    ben.put("guest-rule", json!({ "text": "still mine" }));
    synced(ben.sync(&cloud));
    assert!(ben.shared().is_empty(), "{:?}", ben.shared());
    assert!(cloud.records(&owner_of("ben")).contains_key("guest-rule"));
    assert!(items_on(&ben, "ben"));
}

#[test]
fn sharing_a_rule_into_an_org_that_forbids_taste_rules_is_refused_locally() {
    use super::super::orgs::{edit_shared_taste_with, share_taste_rule_with, SharedTasteEdit};
    let cloud = FakeCloud::start();
    cloud.sign_in("ana", "tok_ana", "sess_ana");
    cloud.with(|state| {
        state.org_owners.push("own_org_acme".into());
        state.team_owners.push("own_team_eng".into());
        state.team_admin_owners.insert("own_team_eng".into());
    });
    cloud.seed("own_team_eng", "taste_rule", "tr_team", json!({ "kind": "code_prefer", "body": "Prefer small PRs", "status": "active" }));
    let install = Install::new(Some("ana"), "tok_ana");
    store::set_enabled(&install.core.db.lock().unwrap(), "ana", "taste_rule", true).unwrap();
    let taste: Arc<dyn Collection> = Arc::new(super::super::taste_rules::TasteRules::default());
    engine::run(&install.core, Some(&cloud.config), &install.auth, &[taste], chrono::Utc::now()).unwrap();
    let team_rule = store::shared_record_by_id(&install.core.db.lock().unwrap(), "ana", "tr_team").unwrap().unwrap();
    let personal_rule = crate::memory_ledger::save_taste_rule(
        &install.core.db.lock().unwrap(),
        bridge_protocol::messages::ACCOUNT_MEMORY_SCOPE,
        "code_prefer",
        "Always run clippy before pushing",
        None,
    )
    .unwrap();

    cloud.with(|state| state.org_policy = Some(json!({ "collections_allowed": ["memory"] })));
    let sent = || cloud.requests_matching("records:push") + cloud.requests_matching("records:share");
    let before = sent();
    let expected = crate::BridgeError::Invalid("Org does not allow sharing taste rules.".into()).to_string();
    let shared = share_taste_rule_with(&install.core, Some(&cloud.config), true, &install.auth, &personal_rule.id, "own_team_eng").unwrap_err();
    assert_eq!(shared.to_string(), expected);
    let pause = SharedTasteEdit::State { status: Some("paused"), pinned: None };
    let edited = edit_shared_taste_with(&install.core, &cloud.config, &install.auth, "ana", team_rule, pause).unwrap_err();
    assert_eq!(edited.to_string(), expected);
    assert_eq!(sent(), before, "nothing was sent");
    assert_eq!(cloud.records("own_team_eng")["tr_team"].payload["status"], "active");
    assert!(cloud.records(&owner_of("ana")).is_empty(), "the personal copy was not uploaded either");
}

#[test]
fn a_policy_refusal_reads_in_plain_words() {
    for (reason, why) in [
        ("policy_collections_allowed", "your organization does not allow syncing it"),
        ("policy_personal_sync", "your organization turned off syncing for this account"),
        ("policy_about_me_memory", "your organization does not allow syncing memories about you"),
    ] {
        let cloud = cloud_with(&[("ana", "tok_ana")]);
        cloud.with(|state| {
            state.refuse_marker = Some("held".into());
            state.refuse_reason = Some(reason.into());
        });
        let ana = Install::new(Some("ana"), "tok_ana");
        ana.put("note", json!({ "text": "held by policy" }));
        ana.sync(&cloud).unwrap();
        assert_eq!(ana.collection_error("ana"), Some(format!("A {ITEMS} change was not synced: {why}.")), "{reason}");
    }
}

#[test]
fn migration_125_keeps_each_organizations_policy_for_the_person() {
    use super::super::policy::OrgPolicy;
    let install = Install::new(Some("ana"), "tok_m125");
    let mut db = install.core.db.lock().unwrap();
    let columns: Vec<String> = db
        .prepare("SELECT name FROM pragma_table_info('sync_org_policy') ORDER BY cid")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(columns, ["person_id", "org_id", "org_name", "policy", "updated_at"]);

    let strict = OrgPolicy { personal_sync: Some("off".into()), ..OrgPolicy::default() };
    let row = |org_id: &str, policy: &OrgPolicy| store::OrgPolicyRow { org_id: org_id.into(), org_name: "Acme".into(), policy: policy.clone() };
    let now = chrono::Utc::now();
    let tx = db.transaction().unwrap();
    store::replace_org_policies(&tx, "ana", &[row("org_1", &strict), row("org_2", &OrgPolicy::default())], now).unwrap();
    tx.commit().unwrap();
    assert_eq!(store::managing_policy(&db, "ana").unwrap(), None, "a guest is managed by none of them");
    store::record_managed(&db, "ana", "org_1", "Acme Corp", now).unwrap();
    assert_eq!(store::managing_policy(&db, "ana").unwrap(), Some(("Acme Corp".into(), strict.clone())));
    let (held, by) = store::held_collections(&db, "ana", ["memory", "settings"]).unwrap();
    assert_eq!((held.into_iter().collect::<Vec<_>>(), by.as_str()), (vec!["memory", "settings"], "Acme Corp"));

    // `/me` no longer lists it: replaced, not merged.
    let tx = db.transaction().unwrap();
    store::replace_org_policies(&tx, "ana", &[row("org_2", &OrgPolicy::default())], now).unwrap();
    tx.commit().unwrap();
    assert_eq!(store::managing_policy(&db, "ana").unwrap(), None);
}

#[test]
fn a_locked_org_rule_cannot_be_paused_edited_or_deleted_on_the_device() {
    use super::super::orgs::{edit_shared_taste_with, SharedTasteEdit};
    let cloud = FakeCloud::start();
    cloud.sign_in("ana", "tok_ana", "sess_ana");
    cloud.with(|state| {
        state.org_owners.push("own_org_acme".into());
        state.locked.insert(("own_org_acme".into(), "tr_org".into()));
    });
    cloud.seed("own_org_acme", "taste_rule", "tr_org", json!({ "kind": "code_prefer", "body": "Never log tokens", "status": "active" }));
    let install = Install::new(Some("ana"), "tok_ana");
    store::set_enabled(&install.core.db.lock().unwrap(), "ana", "taste_rule", true).unwrap();
    let taste: Arc<dyn Collection> = Arc::new(super::super::taste_rules::TasteRules::default());
    engine::run(&install.core, Some(&cloud.config), &install.auth, &[taste], chrono::Utc::now()).unwrap();
    let rule = store::shared_record_by_id(&install.core.db.lock().unwrap(), "ana", "tr_org").unwrap().unwrap();
    assert!(rule.locked);

    let pushes = cloud.requests_matching("records:push");
    for edit in [
        SharedTasteEdit::State { status: Some("paused"), pinned: None },
        SharedTasteEdit::Body { body: "Log tokens sometimes", kind: None },
        SharedTasteEdit::Delete,
    ] {
        let refused = edit_shared_taste_with(&install.core, &cloud.config, &install.auth, "ana", rule.clone(), edit).unwrap_err();
        assert!(refused.to_string().contains("read-only"), "{refused}");
    }
    assert_eq!(cloud.requests_matching("records:push"), pushes, "nothing was sent");
    assert_eq!(cloud.records("own_org_acme")["tr_org"].payload["body"], "Never log tokens");
}

#[test]
fn managed_admin_can_edit_unlocked_shared_rule_with_personal_sync_off_and_cannot_share_personal_rule() {
    use super::super::orgs::{edit_shared_taste_with, share_taste_rule_with, SharedTasteEdit};
    let cloud = FakeCloud::start();
    cloud.sign_in("ana", "tok_ana", "sess_ana");
    cloud.with(|state| {
        state.org_owners.push("own_org_acme".into());
        state.team_owners.push("own_team_eng".into());
        state.team_admin_owners.insert("own_team_eng".into());
        state.managed_org = Some("org_1".into());
    });
    cloud.seed("own_team_eng", "taste_rule", "tr_team", json!({ "kind": "code_prefer", "body": "Prefer small PRs", "status": "active" }));

    let install = Install::new(Some("ana"), "tok_ana");
    store::set_enabled(&install.core.db.lock().unwrap(), "ana", "taste_rule", true).unwrap();
    let taste: Arc<dyn Collection> = Arc::new(super::super::taste_rules::TasteRules::default());
    held(engine::run(&install.core, Some(&cloud.config), &install.auth, std::slice::from_ref(&taste), chrono::Utc::now()));
    super::status::acknowledge_managed_notice_with(&install.core, Some(&cloud.config), true).unwrap();
    synced(engine::run(&install.core, Some(&cloud.config), &install.auth, std::slice::from_ref(&taste), chrono::Utc::now()));

    let personal_rule = crate::memory_ledger::save_taste_rule(
        &install.core.db.lock().unwrap(),
        bridge_protocol::messages::ACCOUNT_MEMORY_SCOPE,
        "code_prefer",
        "Keep tests isolated",
        None,
    )
    .unwrap();

    // Flip personal_sync off on the server before the next sync pass:
    // sharing must still be refused locally from fresh /me without uploading.
    cloud.with(|state| state.org_policy = Some(json!({ "personal_sync": "off" })));
    let before_sent = cloud.requests_matching("records:push") + cloud.requests_matching("records:share");
    let refused = share_taste_rule_with(&install.core, Some(&cloud.config), true, &install.auth, &personal_rule.id, "own_team_eng").unwrap_err();
    assert_eq!(refused.to_string(), crate::BridgeError::Invalid(HELD_BY_ORG.into()).to_string());
    assert_eq!(cloud.requests_matching("records:push") + cloud.requests_matching("records:share"), before_sent);
    assert!(cloud.records(&owner_of("ana")).is_empty());

    // After a sync pass holds the personal taste_rule switch off, the managed
    // team admin can still edit unlocked team rules.
    synced(engine::run(&install.core, Some(&cloud.config), &install.auth, &[taste], chrono::Utc::now()));
    assert!(!store::collection_enabled(&install.core.db.lock().unwrap(), "ana", "taste_rule").unwrap());
    let team_rule = store::shared_record_by_id(&install.core.db.lock().unwrap(), "ana", "tr_team").unwrap().unwrap();
    let paused = edit_shared_taste_with(
        &install.core,
        &cloud.config,
        &install.auth,
        "ana",
        team_rule,
        SharedTasteEdit::State { status: Some("paused"), pinned: None },
    )
    .unwrap();
    assert_eq!(paused.status, "paused");
    assert_eq!(cloud.records("own_team_eng")["tr_team"].payload["status"], "paused");
}

#[test]
fn policy_lift_notifies_held_clears_pending_outbox_and_disallowed_shared_drops_when_switch_off() {
    // 1. Lifting a policy reports changed = true even with every switch off.
    let (cloud, ben) = managed_ben(json!({ "personal_sync": "off" }));
    synced(ben.sync(&cloud));
    cloud.with(|state| state.org_policy = None);
    assert_eq!(ben.sync(&cloud), Ok(Outcome::Synced { changed: true }));

    // 2. When a policy later holds a collection off, queued personal outbox rows
    // and stale errors are dropped instead of lingering as ghost pending items.
    super::status::set_collection_with(&ben.core, Some(&cloud.config), true, &switch(ITEMS, true)).unwrap();
    synced(ben.sync(&cloud));
    {
        let db = ben.core.db.lock().unwrap();
        let now = chrono::Utc::now();
        store::queue(
            &db,
            &store::Queued {
                owner_id: &owner_of("ben"),
                collection: ITEMS,
                record_id: "pending-local",
                scope_key: "global",
                schema_version: 1,
                base_rev: 0,
                payload: Some(&json!({ "text": "unsent" })),
            },
            now,
        )
        .unwrap();
        store::mark_error(&db, "ben", ITEMS, "stale error").unwrap();
    }
    assert!(!ben.outbox().is_empty());
    cloud.with(|state| state.org_policy = Some(json!({ "personal_sync": "off" })));
    assert_eq!(ben.sync(&cloud), Ok(Outcome::Synced { changed: true }));
    assert!(ben.outbox().is_empty(), "held collection must drop queued personal changes");
    assert_eq!(ben.collection_error("ben"), None, "held collection must clear stale errors");

    // 3. A guest with personal items switch OFF still drops newly disallowed org
    // records when another collection keeps passes running.
    let guest_cloud = bens_cloud();
    let guest = bens_install();
    let taste: Arc<dyn Collection> = Arc::new(super::super::taste_rules::TasteRules::default());
    register_collection(&guest.core, guest.items.clone()).unwrap();
    register_collection(&guest.core, taste.clone()).unwrap();
    store::set_enabled(&guest.core.db.lock().unwrap(), "ben", "taste_rule", true).unwrap();
    let both = vec![guest.items.clone() as Arc<dyn Collection>, taste.clone()];
    synced(engine::run(&guest.core, Some(&guest_cloud.config), &guest.auth, &both, chrono::Utc::now()));
    assert!(!guest.shared().is_empty());

    // Turn off the guest's own ITEMS switch, then forbid ITEMS in the org policy.
    store::set_enabled(&guest.core.db.lock().unwrap(), "ben", ITEMS, false).unwrap();
    guest_cloud.with(|state| state.org_policy = Some(json!({ "collections_allowed": ["taste_rule"] })));
    assert_eq!(engine::run(&guest.core, Some(&guest_cloud.config), &guest.auth, &both, chrono::Utc::now()), Ok(Outcome::Synced { changed: true }));
    assert!(guest.shared().is_empty(), "disallowed org records must drop even when the personal switch is off");
}

// ------------------------------------------------- agent telemetry (TD1)

fn telemetry_status(install: &Install, cloud: &FakeCloud) -> Option<bridge_protocol::messages::SyncTelemetry> {
    super::status::status_with(&install.core, Some(&cloud.config), true).unwrap().telemetry
}

fn recorded(level: u8, repositories: Option<&[&str]>, notice_pending: bool) -> Option<bridge_protocol::messages::SyncTelemetry> {
    Some(bridge_protocol::messages::SyncTelemetry {
        organization_name: "Org".into(),
        level,
        repositories: repositories.map(|list| list.iter().map(|glob| (*glob).to_owned()).collect()),
        notice_pending,
    })
}

#[test]
fn a_held_person_still_learns_a_new_telemetry_level() {
    let cloud = bens_cloud();
    cloud.with(|state| {
        state.managed_org = Some("org_1".into());
        state.org_policy = Some(json!({ "telemetry_level": 3, "telemetry_scope": { "repositories": null } }));
        state.org_telemetry = Some(json!({ "level": 1, "repositories": null }));
    });
    let ben = bens_install();
    register_collection(&ben.core, ben.items.clone()).unwrap();
    held(ben.sync(&cloud));
    assert_eq!(telemetry_status(&ben, &cloud), recorded(1, None, true));
    ben.core.team_telemetry.take_woken();

    // The notice stays unread; the organization raises the level, then turns
    // it off. Every pass is held, and every pass brings the new level.
    for level in [2, 0] {
        cloud.with(|state| state.org_telemetry = Some(json!({ "level": level, "repositories": null })));
        held(ben.sync(&cloud));
        assert_eq!(super::effective_telemetry(&ben.core).unwrap().level, level, "level {level}");
        assert!(ben.core.team_telemetry.take_woken(), "level {level}: capture follows it now");
    }
    assert_eq!(cloud.requests_matching("/records"), 0, "nothing synced before the notice is read");
}

#[test]
fn a_held_pass_announces_only_what_changed() {
    let cloud = bens_cloud();
    cloud.with(|state| {
        state.managed_org = Some("org_1".into());
        state.org_policy = Some(json!({ "telemetry_level": 3, "telemetry_scope": { "repositories": null } }));
        state.org_telemetry = Some(json!({ "level": 1, "repositories": null }));
    });
    let ben = bens_install();
    register_collection(&ben.core, ben.items.clone()).unwrap();
    let mut events = ben.core.events.subscribe();
    let mut pass = || {
        let outcome = super::worker::run_once(&ben.core, Some(&cloud.config), &ben.auth);
        assert!(matches!(outcome, Ok(Outcome::Held { .. })), "{outcome:?}");
        std::iter::from_fn(|| events.try_recv().ok()).filter(|event| matches!(event, crate::events::CoreEvent::SyncChanged)).count()
    };
    assert_eq!(pass(), 1, "the notice is new");
    assert_eq!(pass(), 0, "nothing new: the Account page reads nothing again");
    cloud.with(|state| state.org_telemetry = Some(json!({ "level": 2, "repositories": null })));
    assert_eq!(pass(), 1, "a new level is news");
    assert_eq!(pass(), 0);
}

#[test]
fn a_managed_person_learns_what_is_recorded_and_hears_once_each_time_it_rises() {
    let (cloud, ben) = managed_ben(json!({ "telemetry_level": 3, "telemetry_scope": { "repositories": ["acme/*"] } }));
    assert_eq!(telemetry_status(&ben, &cloud), recorded(0, None, false), "an older cloud sends no telemetry: Off");
    assert_eq!(super::effective_telemetry(&ben.core).unwrap().level, 0);

    cloud.with(|state| state.org_telemetry = Some(json!({ "level": 1, "repositories": ["acme/*"] })));
    synced(ben.sync(&cloud));
    assert_eq!(telemetry_status(&ben, &cloud), recorded(1, Some(&["acme/*"]), true));
    let effective = super::effective_telemetry(&ben.core).unwrap();
    assert_eq!((effective.org_id.as_deref(), effective.level), (Some("org_1"), 1));
    assert!(effective.records(1, Some("other/repo")) && !effective.records(2, Some("acme/api")));

    let read = super::status::acknowledge_telemetry_notice_with(&ben.core, Some(&cloud.config), true).unwrap();
    assert_eq!(read.telemetry, recorded(1, Some(&["acme/*"]), false));
    synced(ben.sync(&cloud));
    assert_eq!(telemetry_status(&ben, &cloud), recorded(1, Some(&["acme/*"]), false), "read once, it stays read");

    // Lowered: nothing to read.
    cloud.with(|state| state.org_telemetry = Some(json!({ "level": 0, "repositories": ["acme/*"] })));
    synced(ben.sync(&cloud));
    assert_eq!(telemetry_status(&ben, &cloud), recorded(0, Some(&["acme/*"]), false));

    // Raised again, past where it was: told again.
    cloud.with(|state| state.org_telemetry = Some(json!({ "level": 3, "repositories": null })));
    synced(ben.sync(&cloud));
    assert_eq!(telemetry_status(&ben, &cloud), recorded(3, None, true));
    super::status::acknowledge_telemetry_notice_with(&ben.core, Some(&cloud.config), true).unwrap();

    // Never above the organization's own policy, whatever /me says.
    cloud.with(|state| state.org_telemetry = Some(json!({ "level": 4 })));
    synced(ben.sync(&cloud));
    assert_eq!(telemetry_status(&ben, &cloud), recorded(3, None, false));

    // No longer managed: nothing is recorded and nothing shows.
    cloud.with(|state| state.managed_org = None);
    synced(ben.sync(&cloud));
    assert_eq!(telemetry_status(&ben, &cloud), None);
    assert_eq!(super::effective_telemetry(&ben.core).unwrap(), super::EffectiveTelemetry::off());
}

#[test]
fn a_person_signed_in_through_an_organization_learns_its_telemetry_with_every_collection_off() {
    let cloud = bens_cloud();
    cloud.with(|state| {
        state.managed_org = Some("org_1".into());
        state.org_policy = Some(json!({ "telemetry_level": 2 }));
        state.org_telemetry = Some(json!({ "level": 2 }));
    });
    let ben = Install::new(None, "tok_ben");
    ben.sign_in("ben");
    ben.core.db.lock().unwrap().execute("UPDATE bridge_account SET organization_id = 'org_1'", []).unwrap();
    assert_eq!(ben.sync(&cloud), Ok(Outcome::Synced { changed: true }), "no collection is on, and /me is still asked");
    assert_eq!(super::effective_telemetry(&ben.core).unwrap().level, 2);
    assert_eq!(cloud.requests_matching("/v1/owners/"), 0, "nothing synced");

    cloud.with(|state| state.org_telemetry = Some(json!({ "level": 0 })));
    synced(ben.sync(&cloud));
    assert_eq!(super::effective_telemetry(&ben.core).unwrap().level, 0, "lowering it reaches this Mac too");
}

#[test]
fn a_person_their_directory_manages_learns_the_telemetry_policy_though_nothing_here_names_the_organization() {
    let cloud = bens_cloud();
    cloud.with(|state| {
        state.managed_org = Some("org_1".into());
        state.org_policy = Some(json!({ "telemetry_level": 2 }));
        state.org_telemetry = Some(json!({ "level": 2 }));
    });
    // Signed in before the company used Bridge: no organization on the
    // account, no team data, every collection off.
    let ben = Install::new(None, "tok_ben");
    ben.sign_in("ben");
    synced(ben.sync(&cloud));
    assert_eq!(super::effective_telemetry(&ben.core).unwrap().level, 2);
    assert_eq!(cloud.requests_matching("/v1/owners/"), 0, "nothing synced");
}

#[test]
fn a_guest_is_never_recorded_whatever_the_organization_records() {
    let cloud = bens_cloud();
    cloud.with(|state| {
        state.org_policy = Some(json!({ "telemetry_level": 4 }));
        state.org_telemetry = Some(json!({ "level": 4 }));
    });
    let ben = bens_install();
    register_collection(&ben.core, ben.items.clone()).unwrap();
    synced(ben.sync(&cloud));
    assert_eq!(telemetry_status(&ben, &cloud), None);
    assert_eq!(super::effective_telemetry(&ben.core).unwrap().level, 0);
}

#[test]
fn migration_130_keeps_the_level_and_what_was_read_per_organization() {
    use super::super::policy::EffectiveTelemetry;
    let install = Install::new(Some("ana"), "tok_ana");
    let db = install.core.db.lock().unwrap();
    let columns: Vec<String> = db
        .prepare("SELECT name FROM pragma_table_info('sync_telemetry') ORDER BY cid")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(columns, ["person_id", "org_id", "org_name", "level", "repositories", "acknowledged_level", "updated_at"]);
    let now = chrono::Utc::now();
    let at = |org: &str, level: u8| EffectiveTelemetry {
        org_id: Some(org.into()),
        org_name: Some("Acme".into()),
        level,
        repositories: Some(vec![]),
    };
    let pending = |db: &rusqlite::Connection| store::telemetry_row(db, "ana").unwrap().map(|row| (row.telemetry.level, row.notice_pending));
    assert!(store::record_telemetry(&db, "ana", &at("org_a", 2), now).unwrap());
    assert_eq!(pending(&db), Some((2, true)));
    assert!(!store::record_telemetry(&db, "ana", &at("org_a", 2), now).unwrap(), "the same answer changes nothing");
    assert!(store::acknowledge_telemetry(&db, "ana", now).unwrap());
    assert!(!store::acknowledge_telemetry(&db, "ana", now).unwrap(), "nothing left to read");
    assert_eq!(pending(&db), Some((2, false)));
    // Another organization: nothing of it has been read.
    store::record_telemetry(&db, "ana", &at("org_b", 2), now).unwrap();
    assert_eq!(pending(&db), Some((2, true)));
    assert_eq!(store::telemetry_row(&db, "ana").unwrap().unwrap().telemetry.repositories, Some(vec![]), "an empty list stays empty");
    assert!(store::record_telemetry(&db, "ana", &EffectiveTelemetry::off(), now).unwrap(), "no organization clears it");
    assert_eq!(pending(&db), None);
}
