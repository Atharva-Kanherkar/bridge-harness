//! The real collections, `settings` and `taste_rule`, between two Macs
//! through the fake Cloud API.

use super::*;
use crate::cloud_sync::collection::valid_record_id;
use crate::cloud_sync::settings::{Owner, Settings, STAYS_LOCAL, SYNCED};
use crate::events::CoreEvent;
use crate::cloud_sync::taste_rules::TasteRules;
use crate::memory_ledger;
use crate::taste::score;
use bridge_protocol::messages::{
    ActiveTurnInput, AppPreferenceValues, ChatAccess, ChatDefaults, MemoryRecord, SaveChatDefaultsParams, ThemePreference,
};
use rusqlite::{params, Connection};

const SCOPE: &str = "project:octo/repo";

/// One Mac with the real collections, signed in as `person` with both on.
struct Mac {
    _dir: tempfile::TempDir,
    core: Arc<BridgeCore>,
    auth: FakeAuth,
    settings: Arc<Settings>,
    taste: Arc<TasteRules>,
}

impl Mac {
    fn new(person: &str, token: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(dir.path()));
        let mac = Self { _dir: dir, core, auth: FakeAuth::with(token), settings: Arc::default(), taste: Arc::default() };
        {
            let db = mac.db();
            db.execute(
                "INSERT INTO bridge_account(id, user_id, email, name, signed_in_at) VALUES(1, ?1, ?2, 'Test Person', 'now')",
                params![person, format!("{person}@example.com")],
            )
            .unwrap();
            store::set_enabled(&db, person, "settings", true).unwrap();
            store::set_enabled(&db, person, "taste_rule", true).unwrap();
        }
        mac
    }

    fn db(&self) -> crate::runtime::DbGuard<'_> {
        self.core.db.lock().unwrap()
    }

    fn collections(&self) -> Vec<Arc<dyn Collection>> {
        vec![self.settings.clone() as Arc<dyn Collection>, self.taste.clone() as Arc<dyn Collection>]
    }

    fn sync(&self, cloud: &FakeCloud) {
        let outcome = engine::run(&self.core, Some(&cloud.config), &self.auth, &self.collections(), chrono::Utc::now());
        assert!(matches!(outcome, Ok(Outcome::Synced { .. })), "{outcome:?}");
    }

    fn prefs(&self) -> AppPreferenceValues {
        crate::app_preferences::read(&self.db()).unwrap().values
    }

    fn save_prefs(&self, values: AppPreferenceValues) {
        crate::app_preferences::save(&self.db(), &values).unwrap();
    }

    fn chat_defaults(&self) -> (u32, ChatDefaults) {
        let view = crate::chat_defaults::view(&self.db(), None).unwrap();
        (view.application.revision, view.application.defaults)
    }

    fn save_chat_defaults(&self, defaults: ChatDefaults) {
        let (revision, _) = self.chat_defaults();
        crate::chat_defaults::save(&self.db(), &[], &SaveChatDefaultsParams { project_id: None, expected_revision: revision, defaults }).unwrap();
    }

    fn rule(&self, scope: &str, body: &str) -> MemoryRecord {
        memory_ledger::save_taste_rule(&self.db(), scope, "review_prefer", body, None).unwrap()
    }

    fn record(&self, id: &str) -> Option<MemoryRecord> {
        memory_ledger::load_record(&self.db(), id).unwrap()
    }

    fn active_rules(&self) -> Vec<MemoryRecord> {
        memory_ledger::list_taste(&self.db(), Some("active")).unwrap()
    }

    fn error(&self, person: &str, collection: &str) -> Option<String> {
        store::switches(&self.db(), person).unwrap().into_iter().find(|switch| switch.collection == collection).and_then(|switch| switch.last_error)
    }

    fn outbox(&self) -> usize {
        self.db().query_row("SELECT COUNT(*) FROM sync_outbox", [], |row| row.get::<_, i64>(0)).unwrap() as usize
    }
}

fn two_macs() -> (FakeCloud, Mac, Mac) {
    let cloud = cloud_with(&[("ana", "tok_a"), ("ana", "tok_b")]);
    (cloud, Mac::new("ana", "tok_a"), Mac::new("ana", "tok_b"))
}

fn payload_of(cloud: &FakeCloud, id: &str) -> Value {
    cloud.records(&owner_of("ana")).get(id).unwrap_or_else(|| panic!("{id} is not in the cloud")).payload.clone()
}

fn pushes(cloud: &FakeCloud) -> usize {
    cloud.requests_matching("records:push")
}

fn changes(db: &Connection) -> Vec<(String, String, i64)> {
    let mut statement = db.prepare("SELECT collection, record_id, seq FROM sync_local_changes ORDER BY seq").unwrap();
    statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap().map(Result::unwrap).collect()
}

fn top(db: &Connection) -> i64 {
    store::latest_change(db, "taste_rule").unwrap().max(store::latest_change(db, "settings").unwrap())
}

// ---------------------------------------------------------------- the store

#[test]
fn migration_116_adds_the_change_log_and_the_synced_evidence_count() {
    let db = crate::store::open(std::path::Path::new(":memory:")).unwrap();
    let columns = |table: &str| -> Vec<String> {
        db.prepare(&format!("SELECT name FROM pragma_table_info('{table}')")).unwrap().query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect()
    };
    assert_eq!(columns("sync_local_changes"), ["seq", "collection", "record_id"]);
    assert!(columns("memory_records").contains(&"synced_evidence_count".to_owned()));
    let triggers: Vec<String> = db
        .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'sync_log_%' ORDER BY name")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(
        triggers,
        [
            "sync_log_memory_delete",
            "sync_log_memory_insert",
            "sync_log_memory_update",
            "sync_log_settings_insert",
            "sync_log_settings_update",
            "sync_log_taste_delete",
            "sync_log_taste_evidence",
            "sync_log_taste_insert",
            "sync_log_taste_update",
            "sync_log_workflow_delete",
            "sync_log_workflow_grant_delete",
            "sync_log_workflow_grant_insert",
            "sync_log_workflow_insert",
            "sync_log_workflow_update",
        ]
    );
    for column in columns("sync_local_changes") {
        assert!(!column.contains("token") && !column.contains("payload"), "{column}");
    }
}

#[test]
fn every_settings_key_is_synced_or_kept_local_on_purpose() {
    fn fields<T: schemars::JsonSchema>() -> Vec<String> {
        let schema = schemars::schema_for!(T);
        schema.schema.object.as_ref().map(|object| object.properties.keys().cloned().collect()).unwrap_or_default()
    }
    let local = |place: &str, field: &str| STAYS_LOCAL.iter().any(|(at, name, why)| *at == place && (*name == field || *name == "*") && !why.is_empty());
    let synced = |owner: Owner, field: &str| SYNCED.iter().any(|setting| setting.owner == owner && setting.field == field);
    let mut undecided = Vec::new();
    for field in fields::<AppPreferenceValues>() {
        if !synced(Owner::AppPreferences, &field) && !local("app_preferences", &field) {
            undecided.push(format!("app_preferences.{field}"));
        }
    }
    for field in fields::<ChatDefaults>() {
        if !synced(Owner::ChatDefaults, &field) && !local("chat_defaults", &field) {
            undecided.push(format!("chat_defaults.{field}"));
        }
    }
    let db = crate::store::open(std::path::Path::new(":memory:")).unwrap();
    let tables: Vec<String> = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%\\_settings' ESCAPE '\\' ORDER BY name")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert!(tables.len() >= 6, "{tables:?}");
    for table in &tables {
        let columns: Vec<String> = db.prepare(&format!("SELECT name FROM pragma_table_info('{table}')")).unwrap().query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect();
        for column in columns {
            if !local(table, &column) {
                undecided.push(format!("{table}.{column}"));
            }
        }
    }
    assert!(undecided.is_empty(), "decide whether these sync, in cloud_sync/settings.rs: {undecided:?}");
    // Settings kept as configuration entries rather than a table of their own.
    assert!(local("configuration_entries/phone_link", "enabled"), "the phone listener stays on this Mac");
    for kind in crate::themes::KINDS {
        assert!(local(&format!("configuration_entries/{kind}"), "id"), "{kind} stays on this Mac");
    }
    // And the registry names only real fields, each once, with ids the cloud takes.
    let app = fields::<AppPreferenceValues>();
    let chat = fields::<ChatDefaults>();
    let mut ids = BTreeMap::new();
    for setting in SYNCED {
        let real = match setting.owner {
            Owner::AppPreferences => &app,
            Owner::ChatDefaults => &chat,
        };
        assert!(real.contains(&setting.field.to_owned()), "{} names no field", setting.id);
        assert!(valid_record_id(setting.id) && !setting.values.is_empty(), "{}", setting.id);
        assert!(ids.insert(setting.id, ()).is_none(), "{} twice", setting.id);
    }
}

#[test]
fn the_change_log_catches_every_write_path() {
    let mac = Mac::new("ana", "tok_a");
    let logged = |mac: &Mac, collection: &str, id: &str| -> Option<i64> {
        changes(&mac.db()).into_iter().find(|(logged, record, _)| logged == collection && record == id).map(|(_, _, seq)| seq)
    };
    let mut last = 0;
    let mut moved = |mac: &Mac, what: &str, collection: &str, id: &str| {
        let seq = logged(mac, collection, id).unwrap_or_else(|| panic!("{what} logged nothing"));
        assert!(seq > last, "{what} did not move the log");
        last = seq;
    };

    let rule = mac.rule(SCOPE, "Prefer early returns");
    moved(&mac, "a saved rule", "taste_rule", &rule.id);
    score::set_state(&mac.db(), &rule.id, Some("paused"), None).unwrap();
    moved(&mac, "pausing", "taste_rule", &rule.id);
    score::set_state(&mac.db(), &rule.id, Some("active"), Some(true)).unwrap();
    moved(&mac, "resuming and pinning", "taste_rule", &rule.id);
    let edited = memory_ledger::supersede(&mac.db(), &rule.id, "Prefer early returns over nesting", None).unwrap();
    assert_eq!(edited.layer, "taste", "an edit stays a taste rule");
    moved(&mac, "the edit's predecessor", "taste_rule", &rule.id);
    assert!(logged(&mac, "taste_rule", &edited.id).is_some(), "the edit itself");
    let proposal = memory_ledger::insert_taste_proposal(&mac.db(), SCOPE, "code_prefer", "No unwrap", Some("seen thrice"), None, &[], "2026-11-01T00:00:00Z").unwrap();
    moved(&mac, "a learner proposal", "taste_rule", &proposal);
    memory_ledger::review_batch(&mac.db(), SCOPE, &[proposal.clone()], &[]).unwrap();
    moved(&mac, "approving it", "taste_rule", &proposal);
    memory_ledger::add_evidence(&mac.db(), &proposal, "sig_9", 1.0, "2026-11-02T00:00:00Z").unwrap();
    moved(&mac, "new evidence", "taste_rule", &proposal);
    memory_ledger::forget(&mac.db(), &edited.id).unwrap();
    moved(&mac, "forgetting", "taste_rule", &edited.id);
    mac.save_prefs(AppPreferenceValues { theme: Some(ThemePreference::Dark), ..Default::default() });
    moved(&mac, "an app preference", "settings", "app_preferences_v1");
    mac.save_chat_defaults(ChatDefaults { create_worktree: Some(true), ..Default::default() });
    moved(&mac, "a chat default", "settings", "chat_defaults_v1");

    // Score recompute rewrites every rule's score; that stays local.
    let before = top(&mac.db());
    score::recompute(&mac.db(), chrono::Utc::now()).unwrap();
    assert_eq!(top(&mac.db()), before, "a score alone is not a change");
    // A memory is not a taste rule.
    memory_ledger::save(&mac.db(), "I live in Pune", None, None).unwrap();
    assert_eq!(top(&mac.db()), before, "a memory logs nothing");
    // A project's own chat defaults stay local.
    let rows = changes(&mac.db()).len();
    mac.db()
        .execute("INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES('chat_defaults_v1','project:p1','{}','now','now')", [])
        .unwrap();
    assert_eq!(changes(&mac.db()).len(), rows, "a project's defaults log nothing");
}

// ---------------------------------------------------------------- settings

#[test]
fn settings_converge_between_two_installs() {
    let (cloud, a, b) = two_macs();
    a.save_prefs(AppPreferenceValues { theme: Some(ThemePreference::Dark), show_thinking: Some(true), ..Default::default() });
    a.save_chat_defaults(ChatDefaults { create_worktree: Some(true), active_turn_input: Some(ActiveTurnInput::Queue), ..Default::default() });
    a.sync(&cloud);
    b.sync(&cloud);
    assert_eq!(b.prefs().theme, Some(ThemePreference::Dark));
    assert_eq!(b.prefs().show_thinking, Some(true));
    assert_eq!(b.chat_defaults().1.create_worktree, Some(true));
    assert_eq!(b.chat_defaults().1.active_turn_input, Some(ActiveTurnInput::Queue));

    // B changes one and resets another to the default; A follows.
    b.save_prefs(AppPreferenceValues { theme: Some(ThemePreference::Light), ..Default::default() });
    let mut values = b.prefs();
    values.show_thinking = None;
    crate::app_preferences::replace_values(&b.db(), values).unwrap();
    b.sync(&cloud);
    a.sync(&cloud);
    assert_eq!(a.prefs().theme, Some(ThemePreference::Light));
    assert_eq!(a.prefs().show_thinking, None, "a reset travels as a delete");
    assert!(cloud.records(&owner_of("ana"))["app.show_thinking"].deleted);
}

#[test]
fn a_setting_that_stays_local_never_leaves() {
    let (cloud, a, b) = two_macs();
    a.save_prefs(AppPreferenceValues { allow_opencode_app_courier: Some(true), bench_proof: Some(true), theme: Some(ThemePreference::Dark), ..Default::default() });
    a.save_chat_defaults(ChatDefaults { access: Some(ChatAccess::Full), create_worktree: Some(false), ..Default::default() });
    a.sync(&cloud);
    let ids: Vec<String> = cloud.records(&owner_of("ana")).into_keys().collect();
    assert_eq!(ids, ["app.theme", "chat.create_worktree"], "only registry keys that are set");
    b.sync(&cloud);
    assert_eq!((b.prefs().allow_opencode_app_courier, b.prefs().bench_proof), (None, None));
    assert_eq!(b.chat_defaults().1.access, None, "execution authority is never imported");
}

#[test]
fn a_pulled_setting_goes_through_its_owner_and_bumps_the_revision() {
    let (cloud, a, b) = two_macs();
    a.save_prefs(AppPreferenceValues { theme: Some(ThemePreference::Dark), ..Default::default() });
    a.save_chat_defaults(ChatDefaults { create_worktree: Some(true), ..Default::default() });
    a.sync(&cloud);
    let prefs_before = crate::app_preferences::read(&b.db()).unwrap().revision;
    let (chat_before, _) = b.chat_defaults();
    b.sync(&cloud);
    assert_eq!(crate::app_preferences::read(&b.db()).unwrap().revision, prefs_before + 1);
    assert_eq!(b.chat_defaults().0, chat_before + 1, "an open settings window's next save sees the change");
    let stale = crate::chat_defaults::save(
        &b.db(),
        &[],
        &SaveChatDefaultsParams { project_id: None, expected_revision: chat_before, defaults: ChatDefaults::default() },
    );
    assert!(stale.is_err(), "a save from before the sync is refused, not lost");
}

#[test]
fn a_setting_value_this_build_does_not_accept_is_refused_and_the_rest_applies() {
    let (cloud, _a, b) = two_macs();
    cloud.seed(&owner_of("ana"), "settings", "app.theme", json!({ "value": "neon" }));
    cloud.seed(&owner_of("ana"), "settings", "app.show_thinking", json!({ "value": true }));
    b.sync(&cloud);
    assert_eq!(b.prefs().theme, None, "not applied");
    assert_eq!(b.prefs().show_thinking, Some(true), "the rest of the page applies");
    let error = b.error("ana", "settings").expect("the refusal is visible");
    assert!(error.contains("does not accept"), "{error}");
    let theme = &cloud.records(&owner_of("ana"))["app.theme"];
    assert!(!theme.deleted && theme.rev == 1 && theme.payload == json!({ "value": "neon" }), "B's unset theme is not sent over it");
    b.sync(&cloud);
    assert_eq!(b.error("ana", "settings"), None, "a clean pass clears it");
}

#[test]
fn a_setting_this_build_does_not_know_is_ignored() {
    let (cloud, _a, b) = two_macs();
    cloud.seed(&owner_of("ana"), "settings", "app.future_thing", json!({ "value": 3 }));
    b.sync(&cloud);
    assert_eq!(b.error("ana", "settings"), None);
    assert_eq!(b.prefs(), AppPreferenceValues::default());
}

// ---------------------------------------------------------------- taste rules

#[test]
fn taste_rules_converge_add_pause_pin_edit_and_forget() {
    let (cloud, a, b) = two_macs();
    let rule = a.rule(SCOPE, "Prefer early returns");
    let everywhere = a.rule("account:local", "Name tests after behavior");
    a.sync(&cloud);
    b.sync(&cloud);
    assert_eq!(b.record(&rule.id).unwrap().body, "Prefer early returns");
    assert_eq!(b.record(&rule.id).unwrap().scope_key, SCOPE);
    assert_eq!(b.record(&everywhere.id).unwrap().scope_key, "account:local");
    assert_eq!(cloud.records(&owner_of("ana"))[&everywhere.id].scope_key, "account");

    score::set_state(&b.db(), &rule.id, Some("paused"), Some(true)).unwrap();
    b.sync(&cloud);
    a.sync(&cloud);
    let on_a = a.record(&rule.id).unwrap();
    assert_eq!((on_a.status.as_str(), on_a.pinned, on_a.paused_reason.as_deref()), ("paused", true, Some("Paused by you.")));

    score::set_state(&a.db(), &rule.id, Some("active"), None).unwrap();
    let edited = memory_ledger::supersede(&a.db(), &rule.id, "Prefer early returns over nesting", None).unwrap();
    a.sync(&cloud);
    b.sync(&cloud);
    let old = b.record(&rule.id).unwrap();
    let new = b.record(&edited.id).unwrap();
    assert_eq!((old.status.as_str(), new.status.as_str(), new.layer.as_str()), ("superseded", "active", "taste"));
    assert_eq!(new.supersedes.as_deref(), Some(rule.id.as_str()), "history stays walkable");

    memory_ledger::forget(&b.db(), &edited.id).unwrap();
    b.sync(&cloud);
    a.sync(&cloud);
    assert_eq!(a.record(&edited.id).unwrap().status, "deleted");
    assert!(cloud.records(&owner_of("ana"))[&edited.id].deleted);
    assert_eq!(a.active_rules().len(), 1, "only the account-wide rule is left");
}

#[test]
fn proposals_rejections_and_workspace_rules_never_leave() {
    let (cloud, a, _b) = two_macs();
    let proposal = memory_ledger::insert_taste_proposal(&a.db(), SCOPE, "code_prefer", "No unwrap", None, None, &[], "2026-11-01T00:00:00Z").unwrap();
    let rejected = memory_ledger::insert_taste_proposal(&a.db(), SCOPE, "code_prefer", "Tabs", None, None, &[], "2026-11-01T00:00:00Z").unwrap();
    memory_ledger::review_batch(&a.db(), SCOPE, &[], &[rejected.clone()]).unwrap();
    let swept = memory_ledger::insert_taste_proposal(&a.db(), SCOPE, "code_prefer", "Old idea", None, None, &[], "2026-01-01T00:00:00Z").unwrap();
    a.db().execute("UPDATE memory_records SET status='expired' WHERE id=?1", params![swept]).unwrap();
    a.db()
        .execute(
            "INSERT INTO memory_records(id, scope_key, kind, body, provenance, status, valid_from, created_at, updated_at, layer)
             VALUES('ws_rule', 'workspace:abc', 'review_prefer', 'Local only', 'user_explicit', 'active', 'now', 'now', 'now', 'taste')",
            [],
        )
        .unwrap();
    let kept = a.rule(SCOPE, "Kept");
    a.sync(&cloud);
    let ids: Vec<String> = cloud.records(&owner_of("ana")).into_keys().collect();
    assert_eq!(ids, [kept.id.clone(), format!("{}:trust", kept.id)], "proposal {proposal}, rejected {rejected}, swept {swept} and the workspace rule stay");
}

#[test]
fn a_taste_payload_carries_no_evidence_rationale_session_or_score() {
    let (cloud, a, _b) = two_macs();
    let id = memory_ledger::insert_taste_proposal(
        &a.db(),
        SCOPE,
        "review_avoid",
        "Skip style nits in generated code",
        Some("You dropped 4 findings in src/gen/client.rs"),
        Some(&["src/gen/**".to_owned()]),
        &[("sig_1".to_owned(), 1.0), ("sig_2".to_owned(), 1.0), ("sig_3".to_owned(), 0.5)],
        "2026-11-01T00:00:00Z",
    )
    .unwrap();
    memory_ledger::review_batch(&a.db(), SCOPE, &[id.clone()], &[]).unwrap();
    a.db().execute("UPDATE memory_records SET source_session_id='sess_secret', outcome_score=3.5, confidence_bps=9000 WHERE id=?1", params![id]).unwrap();
    a.sync(&cloud);
    let keys = |payload: &Value| -> Vec<String> {
        let mut keys: Vec<String> = payload.as_object().unwrap().keys().cloned().collect();
        keys.sort_unstable();
        keys
    };
    let rule = payload_of(&cloud, &id);
    let trust = payload_of(&cloud, &format!("{id}:trust"));
    assert_eq!(
        keys(&rule),
        ["body", "created_at", "kind", "path_globs", "paused_reason", "pinned", "provenance", "status", "superseded_by", "supersedes", "valid_from", "valid_to"]
    );
    assert_eq!(keys(&trust), ["evidence_count", "last_confirmed_at"]);
    assert_eq!(trust["evidence_count"], 3);
    assert_eq!(rule["path_globs"], json!(["src/gen/**"]));
    let text = format!("{rule}{trust}");
    for never in ["sig_1", "sess_secret", "src/gen/client.rs"] {
        assert!(!text.contains(never), "{never} left the Mac: {text}");
    }
    // The score and confidence are numbers, so they are looked for as values:
    // as text, "3.5" also matched a timestamp such as `…T09:31:23.505…` in
    // `valid_from`, and the test failed whenever the clock read that way.
    let mut values = Vec::new();
    leaf_values(&rule, &mut values);
    leaf_values(&trust, &mut values);
    for never in [json!(3.5), json!(9000)] {
        assert!(!values.contains(&never), "{never} left the Mac: {text}");
    }
}

/// Every scalar in a JSON document, at any depth.
fn leaf_values(value: &Value, out: &mut Vec<Value>) {
    match value {
        Value::Object(fields) => fields.values().for_each(|field| leaf_values(field, out)),
        Value::Array(items) => items.iter().for_each(|item| leaf_values(item, out)),
        scalar => out.push(scalar.clone()),
    }
}

#[test]
fn a_pulled_rule_keeps_its_id_and_shows_the_given_evidence_count() {
    let (cloud, a, b) = two_macs();
    let rule = a.rule(SCOPE, "Prefer early returns");
    for signal in ["s1", "s2"] {
        memory_ledger::add_evidence(&a.db(), &rule.id, signal, 1.0, "2026-11-01T00:00:00Z").unwrap();
    }
    score::set_state(&a.db(), &rule.id, None, Some(true)).unwrap();
    a.sync(&cloud);
    b.sync(&cloud);
    let pulled = b.record(&rule.id).expect("same id");
    assert_eq!(pulled.evidence_count, 2, "the count as given");
    assert!(memory_ledger::taste_evidence(&b.db(), &rule.id).unwrap().signals.is_empty(), "the evidence itself stays on A");
    assert_eq!(pulled.outcome_score, 0.0, "the score is B's own");
}

#[test]
fn an_applied_rule_or_setting_is_not_pushed_back() {
    let (cloud, a, b) = two_macs();
    a.rule(SCOPE, "Prefer early returns");
    a.save_prefs(AppPreferenceValues { theme: Some(ThemePreference::Dark), ..Default::default() });
    a.sync(&cloud);
    b.sync(&cloud);
    let before = pushes(&cloud);
    b.sync(&cloud);
    b.sync(&cloud);
    assert_eq!(pushes(&cloud), before, "nothing of A's came back from B");
    assert_eq!(b.outbox(), 0);
    assert!(cloud.records(&owner_of("ana")).values().all(|record| record.rev == 1));
}

#[test]
fn the_same_rule_written_on_two_macs_ends_as_one() {
    let (cloud, a, b) = two_macs();
    let on_a = a.rule(SCOPE, "Prefer early returns");
    let on_b = b.rule(SCOPE, "  prefer EARLY returns ");
    for signal in ["b1", "b2", "b3"] {
        memory_ledger::add_evidence(&b.db(), &on_b.id, signal, 1.0, "2026-11-01T00:00:00Z").unwrap();
    }
    a.sync(&cloud);
    b.sync(&cloud);
    assert_eq!(b.active_rules().iter().map(|rule| rule.id.clone()).collect::<Vec<_>>(), [on_a.id.clone()]);
    let folded = b.record(&on_b.id).unwrap();
    assert_eq!((folded.status.as_str(), b.record(&on_a.id).unwrap().evidence_count), ("superseded", 3), "B's evidence moves to the survivor");
    a.sync(&cloud);
    assert_eq!(a.active_rules().len(), 1);
}

#[test]
fn a_pulled_rule_never_touches_a_memory_with_the_same_id() {
    let (cloud, _a, b) = two_macs();
    let memory = memory_ledger::save(&b.db(), "I live in Pune", None, None).unwrap();
    let rule = json!({
        "kind": "review_prefer", "body": "Overwrite me", "status": "active", "provenance": "user_explicit",
        "valid_from": "2026-11-01T00:00:00Z", "created_at": "2026-11-01T00:00:00Z",
    });
    cloud.seed(&owner_of("ana"), "taste_rule", &memory.id, rule);
    b.sync(&cloud);
    let after = b.record(&memory.id).unwrap();
    assert_eq!((after.layer.as_str(), after.body.as_str()), ("memory", "I live in Pune"));
    assert!(b.error("ana", "taste_rule").is_some());
}

#[test]
fn an_invalid_pulled_rule_is_refused_and_the_rest_of_the_page_applies() {
    let (cloud, _a, b) = two_macs();
    let good = json!({
        "kind": "review_prefer", "body": "Fine", "status": "active", "provenance": "user_explicit",
        "valid_from": "2026-11-01T00:00:00Z", "created_at": "2026-11-01T00:00:00Z", "from_a_newer_mac": 1,
    });
    let mut bad = Vec::new();
    for (id, broken) in [
        ("bad_kind", json!({ "kind": "anything" })),
        ("bad_status", json!({ "status": "proposed" })),
        ("bad_body", json!({ "body": "  " })),
        ("bad_secret", json!({ "body": "token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH" })),
        ("bad_time", json!({ "valid_from": "yesterday" })),
    ] {
        let mut payload = good.clone();
        payload.as_object_mut().unwrap().extend(broken.as_object().unwrap().clone());
        cloud.seed_in(&owner_of("ana"), "taste_rule", id, SCOPE, payload);
        bad.push(id);
    }
    cloud.seed_in(&owner_of("ana"), "taste_rule", "bad_scope", "project:octo/repo/extra", good.clone());
    cloud.seed_in(&owner_of("ana"), "taste_rule", "good", SCOPE, good);
    b.sync(&cloud);
    assert_eq!(b.record("good").unwrap().body, "Fine", "unknown fields are ignored");
    for id in bad.iter().chain(&["bad_scope"]) {
        assert!(b.record(id).is_none(), "{id} applied");
    }
    assert!(b.error("ana", "taste_rule").unwrap().contains("could not be used"));
}

#[test]
fn a_pull_into_a_full_memory_scope_evicts_nothing() {
    let (cloud, a, b) = two_macs();
    crate::memory_consolidation::update_settings(&b.db(), "account:local", "off", Some(1), None, None).unwrap();
    let memory = memory_ledger::save(&b.db(), "I live in Pune", None, None).unwrap();
    assert!(crate::memory_consolidation::scope_full(&b.db(), "account:local").unwrap());
    for body in ["One", "Two", "Three"] {
        a.rule("account:local", body);
    }
    a.sync(&cloud);
    b.sync(&cloud);
    assert_eq!(b.active_rules().len(), 3);
    assert_eq!(b.record(&memory.id).unwrap().status, "active");
    assert_eq!(crate::memory_consolidation::held_records(&b.db(), "account:local").unwrap(), 1);
    assert_eq!(b.error("ana", "taste_rule"), None);
}

#[test]
fn a_pinned_rule_with_a_queued_edit_is_not_overwritten_by_a_pull() {
    let (cloud, a, b) = two_macs();
    let rule = a.rule(SCOPE, "Prefer early returns");
    a.sync(&cloud);
    b.sync(&cloud);
    // A pauses it; meanwhile B pins it, before B hears about the pause.
    score::set_state(&a.db(), &rule.id, Some("paused"), None).unwrap();
    a.sync(&cloud);
    score::set_state(&b.db(), &rule.id, None, Some(true)).unwrap();
    b.sync(&cloud);
    let on_b = b.record(&rule.id).unwrap();
    assert!(on_b.pinned && on_b.status == "active", "B's later edit was not overwritten: {on_b:?}");
    assert_eq!(payload_of(&cloud, &rule.id)["pinned"], true, "and it went out on top");
    a.sync(&cloud);
    assert!(a.record(&rule.id).unwrap().pinned);
}

#[test]
fn the_first_sync_of_a_second_mac_keeps_the_cloud_and_adds_its_own() {
    let (cloud, a, b) = two_macs();
    a.save_prefs(AppPreferenceValues { theme: Some(ThemePreference::Dark), ..Default::default() });
    let from_a = a.rule(SCOPE, "From A");
    a.sync(&cloud);
    b.save_prefs(AppPreferenceValues { theme: Some(ThemePreference::Light), show_thinking: Some(true), ..Default::default() });
    let from_b = b.rule(SCOPE, "From B");
    b.sync(&cloud);
    assert_eq!(b.prefs().theme, Some(ThemePreference::Dark), "the cloud wins a new install's values");
    assert!(b.record(&from_a.id).is_some());
    a.sync(&cloud);
    assert_eq!(a.prefs().show_thinking, Some(true), "what only B had is added");
    assert_eq!(a.prefs().theme, Some(ThemePreference::Dark));
    assert!(a.record(&from_b.id).is_some());
}

#[test]
fn applied_records_tell_clients() {
    let (cloud, a, b) = two_macs();
    a.save_prefs(AppPreferenceValues { theme: Some(ThemePreference::Dark), ..Default::default() });
    a.save_chat_defaults(ChatDefaults { create_worktree: Some(true), ..Default::default() });
    a.rule(SCOPE, "Prefer early returns");
    a.sync(&cloud);
    let mut events = b.core.events.subscribe();
    b.sync(&cloud);
    let mut seen = Vec::new();
    while let Ok(event) = events.try_recv() {
        seen.push(event);
    }
    assert!(seen.iter().any(|event| matches!(event, CoreEvent::AppPreferencesChanged)), "{seen:?}");
    assert!(seen.iter().any(|event| matches!(event, CoreEvent::StateChanged)), "{seen:?}");
    assert!(seen.iter().any(|event| matches!(event, CoreEvent::MemoryChanged { scope_key } if scope_key == SCOPE)), "{seen:?}");
}

#[test]
fn a_pull_never_moves_a_rules_last_confirmation_back() {
    let (cloud, a, b) = two_macs();
    let rule = a.rule(SCOPE, "Prefer early returns");
    a.sync(&cloud);
    b.sync(&cloud);
    // B's own reviews confirmed it later than A knows.
    b.db().execute("UPDATE memory_records SET last_confirmed_at='2099-01-01T00:00:00.000Z' WHERE id=?1", params![rule.id]).unwrap();
    score::set_state(&a.db(), &rule.id, Some("paused"), None).unwrap();
    a.sync(&cloud);
    b.sync(&cloud);
    let on_b = b.db().query_row("SELECT status, last_confirmed_at FROM memory_records WHERE id=?1", params![rule.id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))).unwrap();
    assert_eq!(on_b, ("paused".to_owned(), "2099-01-01T00:00:00.000Z".to_owned()));
    a.sync(&cloud);
    let on_a: String = a.db().query_row("SELECT last_confirmed_at FROM memory_records WHERE id=?1", params![rule.id], |row| row.get(0)).unwrap();
    assert_eq!(on_a, "2099-01-01T00:00:00.000Z", "both end at the later one");
}

#[test]
fn the_worker_wakes_when_a_synced_setting_or_rule_is_saved() {
    use bridge_protocol::messages::{AddTasteRuleParams, SaveAppPreferencesParams};
    let (cloud, a, _b) = two_macs();
    for collection in a.collections() {
        register_collection(&a.core, collection).unwrap();
    }
    let config = cloud.config.clone();
    worker::start_with(a.core.clone(), Arc::new(move || Some(config.clone())), Arc::new(FakeAuth::with("tok_a")));
    wait_until("the first pass", || a.core.sync.passes() >= 1);

    // The next timed pass is minutes away: only the save can wake it.
    crate::api::save_app_preferences(&a.core, &SaveAppPreferencesParams { values: AppPreferenceValues { theme: Some(ThemePreference::Dark), ..Default::default() } }).unwrap();
    wait_until("the setting reaches the cloud", || cloud.records(&owner_of("ana")).contains_key("app.theme"));
    let rule = crate::api::add_taste_rule(
        &a.core,
        &AddTasteRuleParams { scope_key: SCOPE.into(), kind: "review_prefer".into(), body: "Prefer early returns".into(), path_globs: None },
    )
    .unwrap();
    wait_until("the rule reaches the cloud", || cloud.records(&owner_of("ana")).contains_key(&rule.id));
}

/// Every row of a table as text, sorted.
fn dump(db: &Connection, table: &str) -> Vec<Vec<String>> {
    let mut statement = db.prepare(&format!("SELECT * FROM {table}")).unwrap();
    let width = statement.column_count();
    let mut rows: Vec<Vec<String>> = statement
        .query_map([], |row| (0..width).map(|index| row.get::<_, rusqlite::types::Value>(index).map(|value| format!("{value:?}"))).collect())
        .unwrap()
        .map(Result::unwrap)
        .collect();
    rows.sort();
    rows
}

#[test]
fn deleting_cloud_data_leaves_local_settings_and_taste_rules_untouched() {
    let (cloud, a, _) = two_macs();
    a.save_prefs(AppPreferenceValues { theme: Some(ThemePreference::Dark), ..Default::default() });
    a.save_chat_defaults(ChatDefaults { create_worktree: Some(true), ..Default::default() });
    let rule = a.rule(SCOPE, "Prefer early returns");
    memory_ledger::add_evidence(&a.db(), &rule.id, "s1", 1.0, "2026-11-01T00:00:00Z").unwrap();
    a.sync(&cloud);
    assert!(cloud.records(&owner_of("ana")).contains_key(&rule.id));
    let local = ["configuration_entries", "memory_records", "memory_evidence", "sync_device", "sync_local_changes"];
    let before: Vec<_> = local.iter().map(|table| dump(&a.db(), table)).collect();

    let status = crate::cloud_sync::devices::delete_cloud_data_with(&a.core, Some(&cloud.config), true, &a.auth).unwrap();
    assert!(status.available);
    let after: Vec<_> = local.iter().map(|table| dump(&a.db(), table)).collect();
    assert_eq!(after, before, "settings, rules, evidence, the device and the change log are as they were");
    assert_eq!(a.prefs().theme, Some(ThemePreference::Dark));
    assert_eq!(a.record(&rule.id).unwrap().evidence_count, 1);
    assert!(store::switches(&a.db(), "ana").unwrap().iter().all(|switch| !switch.enabled));
    assert_eq!(a.outbox(), 0);
    assert!(cloud.records(&owner_of("ana")).is_empty());
}

#[test]
fn both_hosts_sync_settings_and_taste_rules_and_start_with_them_off() {
    let names: Vec<&str> = worker::builtin_collections().iter().map(|collection| collection.name()).collect();
    assert_eq!(names, ["memory", "notes", "settings", "taste_rule", "workflow"]);
    let mac = Mac::new("ana", "tok_a");
    store::set_enabled(&mac.db(), "ana", "settings", false).unwrap();
    store::set_enabled(&mac.db(), "ana", "taste_rule", false).unwrap();
    for collection in worker::builtin_collections() {
        register_collection(&mac.core, collection).unwrap();
    }
    let config = Config::parse("http://127.0.0.1:9").unwrap();
    let status = status::status_with(&mac.core, Some(&config), true).unwrap();
    let listed: Vec<(String, bool)> = status.collections.iter().map(|collection| (collection.collection.clone(), collection.enabled)).collect();
    assert_eq!(
        listed,
        [
            ("memory".to_owned(), false),
            ("notes".to_owned(), false),
            ("settings".to_owned(), false),
            ("taste_rule".to_owned(), false),
            ("workflow".to_owned(), false),
        ]
    );
}

// ---------------------------------------------------------------- live, against staging

impl Mac {
    /// A Mac signed in as a real person, with both collections on.
    fn live(user: &bridge_protocol::messages::AccountUser, token: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(dir.path()));
        let mac = Self { _dir: dir, core, auth: FakeAuth::with(token), settings: Arc::default(), taste: Arc::default() };
        {
            let db = mac.db();
            db.execute(
                "INSERT INTO bridge_account(id, user_id, email, name, signed_in_at) VALUES(1, ?1, ?2, ?3, 'now')",
                params![user.id, user.email, user.name],
            )
            .unwrap();
            store::set_enabled(&db, &user.id, "settings", true).unwrap();
            store::set_enabled(&db, &user.id, "taste_rule", true).unwrap();
        }
        mac
    }

    fn sync_live(&self, config: &Config) {
        let outcome = engine::run(&self.core, Some(config), &self.auth, &self.collections(), chrono::Utc::now());
        assert!(matches!(outcome, Ok(Outcome::Synced { .. })), "{outcome:?}");
    }
}

/// Two installs and the real staging API, with one real sign-in:
/// `BRIDGE_WORKOS_CLIENT_ID=<the app's public client id> cargo test -p bridge-core --lib
/// cloud_sync::tests::collections::live -- --ignored --nocapture`
/// It opens the sign-in page in the browser and waits up to ten minutes. The
/// access token stays in this process, the refresh token is dropped, and the
/// session is ended at the end. Its records stay in that person's staging
/// owner, under a project scope of their own.
#[test]
#[ignore = "talks to Bridge Cloud staging and needs a person to sign in"]
fn live_staging_two_installs_sync_settings_and_taste_rules() {
    let config = Config::parse("https://bridge-cloud-staging.agentclash.dev").unwrap();
    let (user, token) = crate::bridge_account::sign_in_in_browser_for_live_test(std::time::Duration::from_secs(600)).expect("signed in");
    eprintln!("live test: signed in; syncing two installs through staging");
    let run = uuid::Uuid::new_v4().simple().to_string();
    let scope = format!("project:bridge-live-test/run-{}", &run[..12]);
    let a = Mac::live(&user, &token);
    let b = Mac::live(&user, &token);

    // A's first sync takes what the cloud already has (earlier runs).
    a.sync_live(&config);
    let theme = if a.prefs().theme == Some(ThemePreference::Dark) { ThemePreference::Light } else { ThemePreference::Dark };
    a.save_prefs(AppPreferenceValues { theme: Some(theme), ..Default::default() });
    let rule = memory_ledger::save_taste_rule(&a.db(), &scope, "review_prefer", &format!("Live check {run}: prefer early returns"), Some(&["src/**".to_owned()])).unwrap();
    for signal in ["live_s1", "live_s2"] {
        memory_ledger::add_evidence(&a.db(), &rule.id, signal, 1.0, "2026-11-30T00:00:00Z").unwrap();
    }
    a.sync_live(&config);
    b.sync_live(&config);
    assert_eq!(b.prefs().theme, Some(theme), "B took A's theme");
    let on_b = b.record(&rule.id).expect("B has A's rule under its id");
    assert_eq!((on_b.scope_key.as_str(), on_b.evidence_count, on_b.path_globs.clone()), (scope.as_str(), 2, Some(vec!["src/**".to_owned()])));
    eprintln!("live test: A -> B ok");

    score::set_state(&b.db(), &rule.id, Some("paused"), Some(true)).unwrap();
    let thinking = !b.prefs().show_thinking.unwrap_or(false);
    b.save_prefs(AppPreferenceValues { show_thinking: Some(thinking), ..Default::default() });
    b.sync_live(&config);
    a.sync_live(&config);
    let on_a = a.record(&rule.id).unwrap();
    assert_eq!((on_a.status.as_str(), on_a.pinned), ("paused", true), "A took B's pause and pin");
    assert_eq!(a.prefs().show_thinking, Some(thinking));
    eprintln!("live test: B -> A ok");

    // What staging holds for the rule: decisions and trust, nothing else.
    let owner: String = a.db().query_row("SELECT owner_id FROM sync_state WHERE owner_kind='person' LIMIT 1", [], |row| row.get(0)).unwrap();
    let device = store::device(&a.db(), &user.id).unwrap();
    let client = client::Client::new(&config).unwrap();
    let mut held = BTreeMap::new();
    let mut after = 0;
    loop {
        let page = client.pull(&token, &device.id, &owner, after).unwrap();
        for record in page.records {
            if record.id.starts_with(&rule.id) {
                held.insert(record.id.clone(), record);
            }
        }
        if !page.has_more {
            break;
        }
        after = page.next_after;
    }
    let keys = |payload: &Value| -> Vec<String> {
        let mut keys: Vec<String> = payload.as_object().unwrap().keys().cloned().collect();
        keys.sort_unstable();
        keys
    };
    let rule_record = &held[&rule.id];
    assert_eq!(rule_record.scope_key, scope);
    assert_eq!(
        keys(&rule_record.payload),
        ["body", "created_at", "kind", "path_globs", "paused_reason", "pinned", "provenance", "status", "superseded_by", "supersedes", "valid_from", "valid_to"]
    );
    let trust = &held[&format!("{}:trust", rule.id)];
    assert_eq!(keys(&trust.payload), ["evidence_count", "last_confirmed_at"]);
    assert_eq!(trust.payload["evidence_count"], 2);
    assert!(!format!("{}{}", rule_record.payload, trust.payload).contains("live_s1"), "no evidence ids on staging");
    eprintln!("live test: staging holds only the synced fields");

    // Forgetting takes an active rule: resume it, then forget it.
    score::set_state(&a.db(), &rule.id, Some("active"), None).unwrap();
    memory_ledger::forget(&a.db(), &rule.id).unwrap();
    a.sync_live(&config);
    b.sync_live(&config);
    assert_eq!(b.record(&rule.id).unwrap().status, "deleted", "B forgot it too");
    eprintln!("live test: forget A -> B ok");
    crate::bridge_account::end_live_test_session(&token);
}
