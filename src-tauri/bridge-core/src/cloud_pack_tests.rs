use super::*;
use crate::store;

fn chat_in(folder: &Path, origin: &str) -> Connection {
    let checkout = folder.join("shop");
    std::fs::create_dir_all(checkout.join(".git")).unwrap();
    std::fs::write(checkout.join(".git/config"), format!("[remote \"origin\"]\n\turl = https://github.com/{origin}.git\n")).unwrap();
    let db = store::open(&folder.join("bridge.db")).unwrap();
    db.execute("INSERT INTO workspaces(id,title,path,status,created_at) VALUES('w','Shop',?1,'idle','now')", params![checkout.to_string_lossy()]).unwrap();
    db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind) VALUES('chat','w','codex','Chat','idle','reported','direct')", []).unwrap();
    db
}

fn record(id: &str, scope: &str, layer: &str, kind: &str, body: &str) -> MemoryRecord {
    serde_json::from_value(json!({
        "id": id, "scopeKey": scope, "kind": kind, "body": body, "provenance": "user_explicit", "status": "active", "layer": layer,
        "validFrom": "2026-12-01T00:00:00Z", "createdAt": "2026-12-01T00:00:00Z", "updatedAt": "2026-12-01T00:00:00Z",
    }))
    .unwrap()
}

fn keep(db: &Connection, records: &[MemoryRecord]) {
    memory_ledger::replace_carried(db, records.iter()).unwrap();
}

fn bodies(records: &[MemoryRecord]) -> Vec<&str> {
    records.iter().map(|record| record.body.as_str()).collect()
}

#[test]
fn a_chat_takes_the_persons_and_its_projects_memory_and_nothing_else() {
    let home = tempfile::tempdir().unwrap();
    let db = chat_in(home.path(), "Octo/Shop");
    keep(&db, &[
        record("m1", "account:local", "memory", "fact", "Lives in Pune"),
        record("m2", "project:octo/shop", "memory", "constraint", "Prices are in cents"),
        record("m3", "project:octo/other", "memory", "constraint", "Another project's secret plan"),
        record("m4", "account:local", "memory", "fact", "Keeps work in /Users/ada/work"),
        record("t1", "project:octo/shop", "taste", "code_prefer", "Small commits"),
        record("t2", "project:octo/other", "taste", "code_prefer", "Tabs"),
    ]);
    let pack = for_session(&db, "chat").unwrap();
    assert_eq!(bodies(&pack.memories), ["Prices are in cents", "Lives in Pune"], "rules first, no other project, no path of this computer");
    assert_eq!(bodies(&pack.rules), ["Small commits"]);

    crate::memory_packet::set_injection(&db, ACCOUNT_MEMORY_SCOPE, false).unwrap();
    assert_eq!(bodies(&for_session(&db, "chat").unwrap().memories), ["Prices are in cents"], "memory kept out of chats stays out of the cloud");
}

#[test]
fn the_other_bridge_tells_its_agent_what_this_one_would() {
    let (here, there) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let db = chat_in(here.path(), "octo/shop");
    keep(&db, &[
        record("m1", "account:local", "memory", "preference", "Answer in one sentence"),
        record("m2", "project:octo/shop", "memory", "fact", "The till is called Marigold"),
        record("t1", "account:local", "taste", "code_prefer", "Never add a trailer to commits"),
    ]);
    let mut pack = for_session(&db, "chat").unwrap();
    let mut team = record("r1", "account:local", "taste", "review_avoid", "raw SQL in handlers");
    (team.visibility, team.locked, team.cloud_owner_name) = ("org".into(), true, Some("Octo".into()));
    pack.team = vec![team];
    let file = there.path().join("pack.json");
    std::fs::write(&file, serde_json::to_vec(&pack).unwrap()).unwrap();

    let cloud = chat_in(there.path(), "octo/shop");
    assert!(!is_carried(&cloud));
    load(&cloud, &file).unwrap();
    assert!(is_carried(&cloud));
    let packet = crate::memory_packet::for_compile(&cloud, "chat").unwrap().unwrap();
    for text in ["Answer in one sentence", "The till is called Marigold", "Never add a trailer to commits", "required team rule (Octo): Avoid: raw SQL in handlers"] {
        assert!(packet.contains(text), "{text} is not in {packet}");
    }

    // What was forgotten here is gone there with the next message; what an agent proposed there is not.
    assert!(propose(&cloud, "chat", "Deploys happen on Fridays", "fact", "The person said so"));
    pack.memories.retain(|memory| memory.id != "m2");
    apply(&cloud, &pack).unwrap();
    assert!(!crate::memory_packet::for_compile(&cloud, "chat").unwrap().unwrap().contains("Marigold"));
    assert_eq!(bodies(&memory_ledger::list(&cloud, ACCOUNT_MEMORY_SCOPE, Some("proposed")).unwrap().records), ["Deploys happen on Fridays"]);
}

#[test]
fn the_persons_instructions_and_the_attribution_switch_travel() {
    let (here, there) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let db = chat_in(here.path(), "octo/shop");
    let write = |agent: &str, text: &str| {
        let mut config = crate::agent_config::harness_config(&db, agent).unwrap();
        config.system_prompt = text.into();
        crate::agent_config::save_harness(&db, config).unwrap();
    };
    write("bridge", "Be very concise.");
    write("codex", "Use the plan tool.");
    write("claude", "Only for Claude.");
    let hide = |on| crate::attribution_settings::save(&db, &SaveAttributionSettingsParams { settings: AttributionSettings { hide_ai_attribution: on } }).unwrap();
    hide(true);
    let pack = for_session(&db, "chat").unwrap();
    assert_eq!(pack.instructions.keys().collect::<Vec<_>>(), ["bridge", "codex"], "another agent's instructions stay here");

    let cloud = chat_in(there.path(), "octo/shop");
    let told = || {
        let stack = crate::prompt_sections::resolve(&cloud, crate::prompts::PromptTarget::DirectSession, 0).unwrap();
        let hides = stack.sections.iter().any(|section| section.text == crate::prompts::ATTRIBUTION_HIDING_RULE);
        (crate::agent_config::session_prompt(&cloud, "codex"), hides)
    };
    // As it goes over the wire, and as an older Bridge sent it.
    apply(&cloud, &serde_json::from_value(serde_json::to_value(&pack).unwrap()).unwrap()).unwrap();
    assert_eq!(told(), (crate::agent_config::session_prompt(&db, "codex"), true));
    assert!(told().0.contains("Be very concise.") && told().0.contains("Use the plan tool."));

    hide(false);
    write("bridge", "");
    apply(&cloud, &for_session(&db, "chat").unwrap()).unwrap();
    assert!(!told().0.contains("Be very concise."), "taken back here, gone there with the next message");
    assert!(!told().1);
    apply(&cloud, &serde_json::from_value(json!({ "memories": [], "rules": [], "team": [] })).unwrap()).unwrap();
}

#[test]
fn a_large_memory_is_cut_from_its_end() {
    let home = tempfile::tempdir().unwrap();
    let db = chat_in(home.path(), "octo/shop");
    let mut records: Vec<_> = (0..200).map(|at| record(&format!("m{at}"), "account:local", "memory", "fact", &format!("{at} {}", "long ".repeat(200)))).collect();
    records.push(record("rule", "account:local", "memory", "constraint", "Never push to main"));
    keep(&db, &records);
    let pack = for_session(&db, "chat").unwrap();
    assert!(serde_json::to_vec(&pack).unwrap().len() <= MAX_BYTES);
    assert!(pack.memories.len() > 20 && pack.memories[0].body == "Never push to main");
}
