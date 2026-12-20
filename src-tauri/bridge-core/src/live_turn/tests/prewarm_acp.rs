//! A registry ACP agent starts ahead of the first message only when the
//! person chose it (`testing/perf-acp-opt-in-prewarm.md`: E2, E3, E4, E6).

use super::*;
use crate::chat_prewarm::tests::fake::*;
use crate::chat_prewarm::tests::fake::{world, World};

const AGENT: &str = "fake-registry-agent";

/// Install the fake ACP agent, which announces a command list as its session
/// opens, and wait until Bridge counts it available. Returns the log of every
/// request the agent answers: Bridge's own background checks open sessions
/// too, so a chat's are the ones in its folder.
fn with_agent(world: &World) -> std::path::PathBuf {
    let directory = world.dir.path().join("agent");
    std::fs::create_dir_all(&directory).unwrap();
    let requests = directory.join("requests.log");
    let requests_text = requests.to_string_lossy().into_owned();
    let receipt = crate::registry_acp_adapter::tests::fake_receipt(
        &directory,
        &[("BRIDGE_ACP_FAKE_STARTUP_COMMANDS", "1"), ("BRIDGE_ACP_FAKE_LOG", &requests_text)],
    );
    let adapter = crate::registry_acp_adapter::RegistryAcpAdapter::new(receipt, None);
    world.core.adapter_registry.register_registry_agent(Arc::new(adapter)).unwrap();
    eventually("the agent is available", || {
        world.core.adapter_registry.descriptor(AGENT).is_some_and(|descriptor| descriptor.available)
    });
    requests
}

/// The sessions the agent opened in folders whose path has `part`.
fn sessions(log: &std::path::Path, part: &str) -> usize {
    std::fs::read_to_string(log)
        .map(|text| text.lines().filter(|line| line.contains("\"method\":\"session/new\"") && line.contains(part)).count())
        .unwrap_or(0)
}

/// The sessions the agent opened in chat `id`'s folder.
fn opened(log: &std::path::Path, id: &str) -> usize {
    sessions(log, id)
}

/// The sessions the agent opened in any chat's folder.
fn opened_in_any_chat(world: &World, log: &std::path::Path) -> usize {
    let chats = world.core.chat_scratch_dir("x");
    sessions(log, &chats.parent().unwrap().to_string_lossy())
}

fn on_agent() -> Draft {
    direct().with("model", json!({"harness": AGENT, "model": null}))
}

fn choose(world: &World, on: bool) {
    let values = wire::AppPreferenceValues { warm_start: Some([(AGENT.to_owned(), on)].into()), ..Default::default() };
    crate::api::save_app_preferences(&world.core, &wire::SaveAppPreferencesParams { values }).unwrap();
}

fn entries(world: &World, id: &str) -> Vec<String> {
    let db = world.core.db.lock().unwrap();
    let mut statement = db.prepare("SELECT kind FROM session_entries WHERE session_id=?1 ORDER BY sequence").unwrap();
    let rows = statement.query_map([id], |row| row.get::<_, String>(0)).unwrap();
    rows.map(Result::unwrap).collect()
}

/// E2 and E6: never asked and turned off both skip with `not_opted_in` and
/// spawn nothing; turned on warms; turned off again stops the warm agent.
#[test]
fn an_acp_agent_warms_only_while_the_person_has_it_on() {
    let world = world();
    let log = with_agent(&world);
    let skipped = |answer: wire::PrewarmChatResult| {
        assert_eq!(answer.outcome, wire::PrewarmOutcome::Skipped, "{answer:?}");
        assert_eq!(answer.reason, Some(wire::PrewarmSkipReason::NotOptedIn), "{answer:?}");
    };
    skipped(prewarm(&world, &on_agent(), None));
    choose(&world, false);
    skipped(prewarm(&world, &on_agent(), None));
    settle(&world);
    assert_eq!(opened_in_any_chat(&world, &log), 0, "nothing spawned for an agent not chosen");

    choose(&world, true);
    let reserved = warm(&world, &on_agent());
    assert_eq!(world.core.chat_prewarm.warm_id().as_deref(), Some(reserved.as_str()));
    assert_eq!(opened(&log, &reserved), 1, "one warm spawn, in the draft's folder");

    choose(&world, false);
    assert_eq!(world.core.chat_prewarm.warm_id(), None, "turning it off stops the warm agent at once");
    skipped(prewarm(&world, &on_agent(), Some(&reserved)));
    // Claude is unchanged: it needs no opt-in.
    assert_eq!(prewarm(&world, &direct(), None).outcome, wire::PrewarmOutcome::Warming);
}

/// E3 and E4: with it on, Send adopts the warm agent (no second spawn), and
/// the command list the agent sent before Send reaches the chat, as it does
/// on a cold launch.
#[test]
fn send_adopts_the_warm_agent_and_keeps_what_it_said_on_opening() {
    let cold = {
        let world = world();
        let log = with_agent(&world);
        let id = create(&world, &on_agent(), None);
        crate::api::start_chat_session(&world.core, id.clone()).unwrap();
        assert_eq!(opened(&log, &id), 1);
        eventually("the cold chat records the command list", || entries(&world, &id).iter().any(|kind| kind == "commands.updated"));
        entries(&world, &id)
    };

    let world = world();
    let log = with_agent(&world);
    choose(&world, true);
    let reserved = warm(&world, &on_agent());
    assert_eq!(opened(&log, &reserved), 1);
    let id = create(&world, &on_agent(), Some(&reserved));
    assert_eq!(id, reserved);
    crate::api::start_chat_session(&world.core, id.clone()).unwrap();
    let report = prewarm_report(&world, &id);
    assert_eq!(report["outcome"], "adopted", "{report}");
    assert_eq!(opened(&log, &id), 1, "Send spawned nothing more");
    assert_eq!(world.core.chat_prewarm.warm_id(), None);
    eventually("the warm chat records the command list", || entries(&world, &id).iter().any(|kind| kind == "commands.updated"));
    assert_eq!(entries(&world, &id), cold, "the same entries as a cold launch");
}
