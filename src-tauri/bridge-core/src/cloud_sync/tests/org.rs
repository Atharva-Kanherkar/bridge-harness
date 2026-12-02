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
    cloud.seed("own_team_x", ITEMS, "later_rule", json!({ "text": "later" }));
    store::set_enabled(&mac1.core.db.lock().unwrap(), "ana", ITEMS, false).unwrap();
    let before = cloud.request_count();
    assert!(matches!(mac1.sync(&cloud), Ok(Outcome::Idle(Idle::NothingOn))));
    assert_eq!(cloud.request_count(), before);
    assert!(mac1.shared().is_empty());
}
