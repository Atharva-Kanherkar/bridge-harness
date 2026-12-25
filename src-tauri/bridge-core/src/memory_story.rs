//! The story behind one memory, and what the next chat would be told.
//!
//! Both are reads for the Memory screen. A story says where a memory came
//! from (the chat, and the message its rationale cites) and which chats were
//! started with it since, out of the packet audits. The preview runs the same
//! selection a chat's packet does, for a chat in no repository, and writes
//! neither an audit nor a use.

use bridge_protocol::messages as wire;
use rusqlite::{params, Connection, OptionalExtension};

use crate::{memory_dream, memory_extraction, memory_ledger, memory_packet, BridgeError};

/// The chats a story names; the count covers the rest.
const MAX_CHATS: usize = 20;
/// How far back a memory's edits are followed. Every edit replaces the record.
const MAX_LINEAGE: usize = 64;

/// A chat's name as the sidebar shows it: its title, else its label, where the
/// labels every chat is born with (`session_titles::PLACEHOLDER_TITLES`) say
/// only that it is new.
const TITLE: &str = "COALESCE(NULLIF(trim(s.title),''),
    CASE WHEN lower(trim(s.label)) IN ('orchestrator','bridge orchestrator','new chat','chat') THEN 'New chat' ELSE s.label END)";

/// A record and every record it replaced, newest first. A chat that was given
/// the wording before an edit was still given this memory.
fn lineage(db: &Connection, record_id: &str) -> Result<Vec<String>, BridgeError> {
    let mut ids = vec![record_id.to_string()];
    while ids.len() < MAX_LINEAGE {
        let earlier: Option<String> = db
            .query_row("SELECT supersedes FROM memory_records WHERE id=?1", params![ids[ids.len() - 1]], |row| row.get(0))
            .optional()?
            .flatten();
        match earlier {
            Some(earlier) if !ids.contains(&earlier) => ids.push(earlier),
            _ => break,
        }
    }
    Ok(ids)
}

/// A chat by its title. `None` when it is deleted, or an incognito chat, which
/// no list may name.
fn chat(db: &Connection, session_id: &str, at: &str) -> Result<Option<wire::MemoryStoryChat>, BridgeError> {
    Ok(db
        .query_row(&format!("SELECT {TITLE} FROM sessions s WHERE s.id=?1 AND s.incognito=0"), params![session_id], |row| row.get::<_, String>(0))
        .optional()?
        .map(|title| wire::MemoryStoryChat { session_id: session_id.to_string(), title, at: at.to_string() }))
}

/// The chats that memories and rules a person can still see came from, each
/// with when it taught the first of them. Every edit writes a new record, so
/// the first one keeps a chat in its place when one of its memories is edited.
pub fn sources(db: &Connection) -> Result<wire::MemorySources, BridgeError> {
    let mut statement = db.prepare(&format!(
        "SELECT s.id, {TITLE}, min(m.created_at) AS at
         FROM memory_records m JOIN sessions s ON s.id = m.source_session_id
         WHERE s.incognito=0
         GROUP BY s.id
         HAVING sum(m.status IN ('active','proposed','paused','expired')) > 0
         ORDER BY at DESC, s.id DESC",
    ))?;
    let chats = statement
        .query_map([], |row| Ok(wire::MemoryStoryChat { session_id: row.get(0)?, title: row.get(1)?, at: row.get(2)? }))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(wire::MemorySources { chats })
}

/// Where `record_id` came from and which chats have known it since.
pub fn story(db: &Connection, record_id: &str) -> Result<wire::MemoryStory, BridgeError> {
    let record = memory_ledger::load_record(db, record_id)?
        .filter(|record| record.status != "deleted")
        .ok_or_else(|| BridgeError::Invalid(format!("No memory has the id '{record_id}'.")))?;
    let lineage = lineage(db, record_id)?;

    // An edit keeps the claim and drops the rationale, so the words are those
    // of the newest version that still cites a message.
    let mut origin = record.clone();
    let mut said = None;
    for id in &lineage {
        let Some(version) = memory_ledger::load_record(db, id)? else { continue };
        if let Some(message) = memory_extraction::cited_message_of(db, &version)? {
            said = Some(memory_dream::excerpt(&message, &version.body));
            origin = version;
            break;
        }
        if origin.source_session_id.is_none() && version.source_session_id.is_some() {
            origin = version;
        }
    }
    let source = match origin.source_session_id.as_deref() {
        Some(session_id) => chat(db, session_id, &origin.created_at)?,
        None => None,
    };
    let said = said.filter(|_| source.is_some());

    // The audit names the records of one packet as JSON, bare ids or objects.
    // Quoted, an id matches only a whole string there: inside a body the
    // quotes are escaped.
    let quoted: Vec<String> = lineage.iter().map(|id| format!("\"{id}\"")).collect();
    let mut statement = db.prepare(&format!(
        "SELECT s.id, {TITLE}, max(a.created_at) AS at
         FROM memory_retrieval_audits a JOIN sessions s ON s.id = a.recipient_session_id
         WHERE s.parent_session_id IS NULL AND s.incognito=0 AND s.id IS NOT ?1
           AND EXISTS (SELECT 1 FROM json_each(?2) AS known WHERE instr(a.selected_ids, known.value) > 0)
         GROUP BY s.id
         ORDER BY at DESC, s.id DESC",
    ))?;
    let ids = serde_json::to_string(&quoted).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    let mut chats = statement
        .query_map(params![origin.source_session_id, ids], |row| {
            Ok(wire::MemoryStoryChat { session_id: row.get(0)?, title: row.get(1)?, at: row.get(2)? })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let chat_count = chats.len() as i64;
    chats.truncate(MAX_CHATS);

    Ok(wire::MemoryStory { record_id: record.id, source, said, chats, chat_count })
}

/// What a chat started now, in no repository, would be told.
pub fn new_chat(db: &Connection) -> Result<wire::NewChatMemories, BridgeError> {
    let preview = memory_packet::preview(db, memory_ledger::account_memory_scope())?;
    Ok(wire::NewChatMemories {
        enabled: preview.enabled,
        items: preview
            .selected
            .into_iter()
            .map(|item| wire::MemoryPacketItem {
                record_id: item.record_id,
                body: item.body,
                kind: item.kind,
                reason: item.reason,
            })
            .collect(),
        left_out: preview.left_out as i64,
        chars_used: preview.chars_used as i64,
        chars_max: memory_packet::MAX_PACKET_CHARS as i64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store;

    fn open() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let db = store::open(&dir.path().join("bridge.db")).unwrap();
        (dir, db)
    }

    fn session(db: &Connection, id: &str, label: &str, parent: Option<&str>, incognito: bool) {
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,parent_session_id,incognito)
             VALUES(?1,NULL,'claude',?2,'idle','reported','direct',?3,?4)",
            params![id, label, parent, incognito as i64],
        )
        .unwrap();
    }

    fn message(db: &Connection, id: &str, session: &str, text: &str) {
        db.execute(
            "INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,kind,payload,created_at)
             VALUES(?1,?2,NULL,1,'user.message',json_object('text',?3),'2026-12-01T09:00:00+00:00')",
            params![id, session, text],
        )
        .unwrap();
    }

    fn memory(db: &Connection, id: &str, body: &str, status: &str, source: Option<&str>, rationale: Option<&str>, supersedes: Option<&str>) {
        db.execute(
            "INSERT INTO memory_records(id,scope_key,kind,body,provenance,status,source_session_id,rationale,supersedes,valid_from,created_at,updated_at)
             VALUES(?1,'account:local','preference',?2,'model_proposal',?3,?4,?5,?6,?7,?7,?7)",
            params![id, body, status, source, rationale, supersedes, "2026-12-01T09:05:00+00:00"],
        )
        .unwrap();
    }

    fn audit(db: &Connection, session: &str, selected: &str, at: &str) {
        db.execute(
            "INSERT INTO memory_retrieval_audits(id,scope_key,recipient_session_id,objective_hash,candidate_count,selected_ids,exclusions,token_estimate,created_at)
             VALUES(?1,'account:local',?2,'h',1,?3,'[]',1,?4)",
            params![format!("{session}-{at}"), session, selected, at],
        )
        .unwrap();
    }

    fn titles(story: &wire::MemoryStory) -> Vec<&str> {
        story.chats.iter().map(|chat| chat.title.as_str()).collect()
    }

    #[test]
    fn a_story_quotes_the_message_and_names_later_chats_newest_first() {
        let (_dir, db) = open();
        for (id, label) in [("s1", "Fix the build"), ("s2", "Second"), ("s3", "Third")] {
            session(&db, id, label, None, false);
        }
        message(&db, "e1", "s1", "please use bun, not npm");
        memory(&db, "m1", "Prefers bun over npm", "active", Some("s1"), Some("[e1] Stated it"), None);
        memory(&db, "m2", "Lives in Osaka", "active", Some("s1"), None, None);
        // Its own chat, restarted with the memory in it, is where it came from.
        audit(&db, "s1", r#"["m1"]"#, "2026-12-02T00:00:00+00:00");
        audit(&db, "s2", r#"["m1","m2"]"#, "2026-12-03T00:00:00+00:00");
        audit(&db, "s3", r#"[{"id":"m1","body":"Prefers bun over npm"}]"#, "2026-12-04T00:00:00+00:00");

        let story = story(&db, "m1").unwrap();
        assert_eq!(story.said.as_deref(), Some("please use bun, not npm"));
        assert_eq!(story.source.as_ref().map(|chat| chat.title.as_str()), Some("Fix the build"));
        assert_eq!(titles(&story), ["Third", "Second"]);
        assert_eq!(story.chat_count, 2);
    }

    #[test]
    fn sources_name_each_chat_once_and_never_an_incognito_one() {
        let (_dir, db) = open();
        session(&db, "s1", "First", None, false);
        session(&db, "s2", "Forgotten", None, false);
        session(&db, "i1", "Private", None, true);
        memory(&db, "m1", "Uses bun", "active", Some("s1"), None, None);
        memory(&db, "m2", "Likes tea", "proposed", Some("s1"), None, None);
        memory(&db, "m3", "Gone", "deleted", Some("s2"), None, None);
        memory(&db, "m4", "Hidden", "active", Some("i1"), None, None);
        let found = sources(&db).unwrap();
        assert_eq!(found.chats.iter().map(|chat| chat.title.as_str()).collect::<Vec<_>>(), ["First"]);
    }

    #[test]
    fn a_chat_keeps_its_place_when_one_of_its_memories_is_edited() {
        let (_dir, db) = open();
        session(&db, "s1", "Older", None, false);
        session(&db, "s2", "Newer", None, false);
        for (id, chat, status, at) in [
            ("m1", "s1", "superseded", "2026-12-01T09:00:00+00:00"),
            ("m2", "s2", "active", "2026-12-02T09:00:00+00:00"),
            ("m3", "s1", "active", "2026-12-03T09:00:00+00:00"),
        ] {
            memory(&db, id, id, status, Some(chat), None, None);
            db.execute("UPDATE memory_records SET created_at=?2 WHERE id=?1", params![id, at]).unwrap();
        }
        let found = sources(&db).unwrap();
        assert_eq!(found.chats.iter().map(|chat| chat.title.as_str()).collect::<Vec<_>>(), ["Newer", "Older"]);
        assert_eq!(found.chats[1].at, "2026-12-01T09:00:00+00:00");
    }

    #[test]
    fn a_chat_is_named_as_the_sidebar_names_it() {
        let (_dir, db) = open();
        session(&db, "s1", "Orchestrator", None, false);
        session(&db, "s2", "Orchestrator", None, false);
        db.execute("UPDATE sessions SET title='Fix the login test' WHERE id='s1'", []).unwrap();
        memory(&db, "m1", "Uses bun", "active", Some("s1"), None, None);
        memory(&db, "m2", "Likes tea", "active", Some("s2"), None, None);
        assert_eq!(story(&db, "m1").unwrap().source.unwrap().title, "Fix the login test");
        assert_eq!(story(&db, "m2").unwrap().source.unwrap().title, "New chat");
        for placeholder in crate::session_titles::PLACEHOLDER_TITLES {
            assert!(TITLE.contains(&format!("'{}'", placeholder.to_lowercase())), "{placeholder}");
        }
    }

    #[test]
    fn an_edit_keeps_the_words_and_the_chats_from_before_it() {
        let (_dir, db) = open();
        session(&db, "s1", "Origin", None, false);
        session(&db, "s2", "Before the edit", None, false);
        session(&db, "s3", "After the edit", None, false);
        message(&db, "e1", "s1", "use bun");
        memory(&db, "old", "Uses bun", "superseded", Some("s1"), Some("[e1] Said so"), None);
        memory(&db, "new", "Uses bun everywhere", "active", None, None, Some("old"));
        audit(&db, "s2", r#"["old"]"#, "2026-12-03T00:00:00+00:00");
        audit(&db, "s3", r#"["new"]"#, "2026-12-04T00:00:00+00:00");

        let story = story(&db, "new").unwrap();
        assert_eq!(story.said.as_deref(), Some("use bun"));
        assert_eq!(titles(&story), ["After the edit", "Before the edit"]);
    }

    #[test]
    fn workers_incognito_chats_and_secrets_stay_out() {
        let (_dir, db) = open();
        session(&db, "s1", "Origin", None, false);
        session(&db, "w1", "Worker", Some("s1"), false);
        session(&db, "i1", "Private", None, true);
        message(&db, "e1", "s1", "the key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 and use bun");
        memory(&db, "m1", "Uses bun", "active", Some("s1"), Some("[e1] Said so"), None);
        memory(&db, "m2", "Likes tea", "active", Some("i1"), None, None);
        for (id, at) in [("w1", "2026-12-03T00:00:00+00:00"), ("i1", "2026-12-04T00:00:00+00:00")] {
            audit(&db, id, r#"["m1"]"#, at);
        }
        let first = story(&db, "m1").unwrap();
        assert_eq!(first.said, None, "a message that holds a key is never quoted");
        assert_eq!((first.chats.len(), first.chat_count), (0, 0));
        assert_eq!(story(&db, "m2").unwrap().source, None);
    }

    #[test]
    fn a_body_that_spells_another_id_is_not_that_memory() {
        let (_dir, db) = open();
        session(&db, "s2", "Second", None, false);
        memory(&db, "m1", "Uses bun", "active", None, None, None);
        let selected = serde_json::json!([{ "id": "m9", "body": "see \"m1\" for more" }]).to_string();
        audit(&db, "s2", &selected, "2026-12-03T00:00:00+00:00");
        assert_eq!(story(&db, "m1").unwrap().chat_count, 0);
    }

    #[test]
    fn a_long_history_is_counted_in_full_and_named_in_part() {
        let (_dir, db) = open();
        memory(&db, "m1", "Uses bun", "active", None, None, None);
        for index in 0..MAX_CHATS + 5 {
            let id = format!("s{index:02}");
            session(&db, &id, &id, None, false);
            audit(&db, &id, r#"["m1"]"#, &format!("2026-12-03T00:00:{index:02}+00:00"));
        }
        let story = story(&db, "m1").unwrap();
        assert_eq!((story.chats.len(), story.chat_count), (MAX_CHATS, (MAX_CHATS + 5) as i64));
        assert_eq!(story.chats[0].title, "s24");
    }

    #[test]
    fn forgotten_and_unknown_memories_have_no_story() {
        let (_dir, db) = open();
        memory(&db, "m1", "Uses bun", "deleted", None, None, None);
        assert!(story(&db, "m1").is_err());
        assert!(story(&db, "nope").is_err());
    }

    #[test]
    fn the_preview_matches_a_real_packet_and_writes_nothing() {
        let (_dir, db) = open();
        session(&db, "s1", "Chat", None, false);
        memory(&db, "m1", "Uses bun", "active", None, None, None);
        memory(&db, "m2", "Waits for review", "proposed", None, None, None);
        let changes = db.total_changes();
        let preview = new_chat(&db).unwrap();
        assert_eq!(db.total_changes(), changes, "a preview is not a use");
        assert!(preview.enabled);
        assert_eq!(preview.items.iter().map(|item| item.record_id.as_str()).collect::<Vec<_>>(), ["m1"]);

        let packet = memory_packet::for_session(&db, "account:local", "s1", memory_packet::Retrieval::MemorySearch).unwrap().unwrap();
        assert_eq!(packet.selected.iter().map(|item| &item.record_id).collect::<Vec<_>>(), preview.items.iter().map(|item| &item.record_id).collect::<Vec<_>>());
        assert_eq!(packet.text.len() as i64, preview.chars_used);

        memory_packet::set_injection(&db, "account:local", false).unwrap();
        let off = new_chat(&db).unwrap();
        assert!(!off.enabled);
        assert!(off.items.is_empty());
    }
}
