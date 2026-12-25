//! Codex and OpenCode start ahead of the first message as a process with no
//! conversation in it (`testing/perf-prewarm-claude-launch.md`: U1 to U5, U9).

use super::*;
use crate::chat_prewarm::tests::fake::*;
use crate::chat_prewarm::tests::fake::{world, World};

const HARNESSES: [&str; 2] = ["codex", "opencode"];

fn on(harness: &str) -> Draft {
    direct().with("model", json!({"harness": harness, "model": "sonnet"}))
}

/// Save an account `work` of `harness` whose folder is under the world's.
fn with_account(world: &World, harness: &str) {
    let home = world.dir.path().join("work-home");
    let db = world.core.db.lock().unwrap();
    let mut config = agent_config::state(&db).unwrap().harnesses.into_iter().find(|item| item.id == harness).unwrap();
    config.advanced = json!({"accounts": [{"id": "work", "label": "Work", "homePath": home}]});
    agent_config::save_harness(&db, config).unwrap();
}

/// `req` with its chat id and the world's folder as placeholders.
fn normalize(req: Req, world: &World) -> Req {
    let dir = world.dir.path().to_string_lossy().into_owned();
    let req = req.without_id();
    Req {
        cwd: req.cwd.replace(&dir, "<dir>"),
        account: req.account.map(|(harness, set, removed)| {
            (harness, set.into_iter().map(|(name, value)| (name, value.replace(&dir, "<dir>"))).collect(), removed)
        }),
        ..req
    }
}

fn count(world: &World, table: &str, column: &str, id: &str) -> i64 {
    let sql = format!("SELECT COUNT(*) FROM {table} WHERE {column}=?1");
    world.core.db.lock().unwrap().query_row(&sql, [id], |row| row.get(0)).unwrap()
}

/// U1: nothing opens and nothing is recorded before Send; the start adopts the
/// process and opens the conversation with the request a cold start makes,
/// for each access, an account and a project.
#[test]
fn the_start_that_adopts_opens_the_conversation() {
    for harness in HARNESSES {
        let drafts = [
            on(harness),
            on(harness).with("access", json!("full")),
            Draft { workspace: Some("w"), ..on(harness) },
            on(harness).with("model", json!({"harness": harness, "model": "sonnet", "account": "work"})),
        ];
        for draft in drafts {
            let name = draft.overrides.to_string();
            let cold = {
                let world = world();
                with_account(&world, harness);
                let id = create(&world, &draft, None);
                crate::api::start_chat_session(&world.core, id).unwrap();
                let cold = world.log.lock().unwrap().cold[0].0.clone();
                normalize(cold, &world)
            };
            let world = world();
            with_account(&world, harness);
            let reserved = warm(&world, &draft);
            assert!(world.log.lock().unwrap().opened.is_empty(), "{name}: no conversation before Send");
            assert_eq!(ledger(&world), [("claude.prewarm".to_owned(), reserved.clone())], "{name}");
            for (table, column) in [("sessions", "id"), ("session_entries", "session_id"), ("events", "entity_id")] {
                assert_eq!(count(&world, table, column, &reserved), 0, "{name}: {table}");
            }

            let id = create(&world, &draft, Some(&reserved));
            crate::api::start_chat_session(&world.core, id.clone()).unwrap();
            let log = world.log.lock().unwrap();
            assert_eq!(log.events, ["warm-1 spawn"], "{name}: one spawn, at the warm-up");
            assert_eq!(log.opened.len(), 1, "{name}");
            let (warmed, opened) = (log.warm[0].0.clone(), log.opened[0].clone());
            drop(log);
            assert_eq!(normalize(Req { on_progress: true, ..warmed }, &world), cold, "{name}");
            assert_eq!(normalize(Req { on_progress: true, ..opened }, &world), cold, "{name}");
            assert_eq!(runtime_of(&world, &id).as_deref(), Some("warm-1"), "{name}");
            assert_eq!(prewarm_report(&world, &id)["outcome"], "adopted", "{name}");
            assert!(ledger(&world).is_empty(), "{name}");
        }
    }
}

/// U2: a draft never sent, and one whose settings changed, stop the process
/// with no conversation opened in it.
#[test]
fn a_process_not_adopted_never_opens_a_conversation() {
    for harness in HARNESSES {
        let world = world();
        let reserved = warm(&world, &on(harness));
        assert!(world.core.chat_prewarm.cancel(&world.core, &reserved));
        assert!(!world.core.chat_scratch_dir(&reserved).exists(), "{harness}");

        let reserved = warm(&world, &on(harness));
        *world.stamp.lock().unwrap() = "stamp-2".into();
        let id = create(&world, &on(harness), Some(&reserved));
        crate::api::start_chat_session(&world.core, id.clone()).unwrap();
        let report = prewarm_report(&world, &id);
        assert_eq!((&report["outcome"], &report["mismatch"]), (&json!("mismatch"), &json!(["settingsStamp"])), "{harness}");
        assert_eq!(runtime_of(&world, &id).as_deref(), Some("cold-1"), "{harness}");

        // The mismatched one ends beside the cold start.
        settle(&world);
        let log = world.log.lock().unwrap();
        assert_eq!(log.events[..3], ["warm-1 spawn", "warm-1 stop", "warm-2 spawn"], "{harness}");
        assert_eq!((log.count("warm-2 stop"), log.count("cold-1 spawn"), log.events.len()), (1, 1, 5), "{harness} {:?}", log.events);
        assert!(log.opened.is_empty(), "{harness}");
    }
}

/// U3: a process that cannot open the conversation is stopped, and the chat
/// launches cold.
#[test]
fn a_process_that_cannot_open_the_conversation_is_replaced_by_a_cold_launch() {
    for harness in HARNESSES {
        let world = world();
        let reserved = warm(&world, &on(harness));
        world.log.lock().unwrap().fail_open = true;
        let id = create(&world, &on(harness), Some(&reserved));
        crate::api::start_chat_session(&world.core, id.clone()).unwrap();
        assert_eq!(world.log.lock().unwrap().events, ["warm-1 spawn", "warm-1 stop", "cold-1 spawn"], "{harness}");
        assert_eq!(runtime_of(&world, &id).as_deref(), Some("cold-1"), "{harness}");
        assert_eq!(prewarm_report(&world, &id)["outcome"], "dead", "{harness}");
        assert!(ledger(&world).is_empty(), "{harness}");
    }
}

/// U4: off means off for these too, and a settings save of the harness stops
/// its warm process and no other harness's.
#[test]
fn the_switch_and_a_settings_save_stop_it() {
    for harness in HARNESSES {
        let off = world_with(false);
        assert_eq!(prewarm(&off, &on(harness), None).reason, Some(wire::PrewarmSkipReason::Disabled), "{harness}");
        assert!(off.log.lock().unwrap().warm.is_empty(), "{harness}");

        let world = world();
        let reserved = warm(&world, &on(harness));
        let save = |id: &str| {
            let config = {
                let db = world.core.db.lock().unwrap();
                agent_config::state(&db).unwrap().harnesses.into_iter().find(|item| item.id == id).unwrap()
            };
            crate::api::save_harness_config(&world.core, config).unwrap();
        };
        save("claude");
        assert_eq!(world.core.chat_prewarm.warm_id(), Some(reserved), "{harness}");
        save(harness);
        assert_eq!(world.core.chat_prewarm.warm_id(), None, "{harness}");
    }
}

/// U9: a provider key of OpenCode, saved or removed, stops its warm process
/// and no other harness's. These changes fail here, and may have stored a key.
#[test]
fn a_provider_key_change_stops_it() {
    let changes: [fn(&World); 2] = [
        |world| assert!(crate::api::set_opencode_provider_api_key(&world.core, "openrouter", "not-a-real-key", None, None).is_err()),
        |world| assert!(crate::api::remove_opencode_provider_auth(&world.core, "openrouter", None).is_err()),
    ];
    for change in changes {
        for harness in HARNESSES {
            let world = world();
            let reserved = warm(&world, &on(harness));
            change(&world);
            assert_eq!(world.core.chat_prewarm.warm_id(), (harness == "codex").then_some(reserved), "{harness}");
        }
    }
}

/// U5: one that exits before Send costs the start nothing.
#[test]
fn a_process_that_exited_launches_cold() {
    for harness in HARNESSES {
        let world = world();
        let reserved = warm(&world, &on(harness));
        world.log.lock().unwrap().feeds.clear();
        let id = create(&world, &on(harness), Some(&reserved));
        crate::api::start_chat_session(&world.core, id.clone()).unwrap();
        assert_eq!(runtime_of(&world, &id).as_deref(), Some("cold-1"), "{harness}");
        assert!(world.log.lock().unwrap().opened.is_empty(), "{harness}");
    }
}
