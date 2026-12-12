//! The chat list's layout: the chats a person pinned, and the order they
//! arranged chats in.
//!
//! Core keeps it, like the app pins, so every window and the web client draw
//! the same sidebar. Both tables hold only what the person did: a chat with no
//! row was never pinned or arranged, and a client lists those newest first.
//! Rows reference `sessions(id) ON DELETE CASCADE`, so a deleted or erased
//! chat takes its pin and its place with it. An archived chat keeps both, so
//! unarchiving puts it back where it was.

use std::collections::{HashMap, HashSet};

use bridge_protocol::messages::{is_hidden_session_kind, ChatLayout, MAX_ORDERED_CHATS, MAX_PINNED_CHATS};
use rusqlite::{params, Connection, OptionalExtension, Transaction};

use crate::BridgeError;

pub(crate) fn install_store(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS chat_pins(
            session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
            position INTEGER NOT NULL,
            pinned_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS chat_order(
            session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
            position INTEGER NOT NULL
        );",
    )?;
    Ok(())
}

/// Ids in `table`, by position. The join drops any row whose chat is gone,
/// in case a delete ran with foreign keys off.
fn ids(db: &Connection, table: &str) -> Result<Vec<String>, BridgeError> {
    let mut statement = db.prepare(&format!(
        "SELECT layout.session_id FROM {table} layout JOIN sessions ON sessions.id = layout.session_id ORDER BY layout.position, layout.session_id"
    ))?;
    let ids = statement.query_map([], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
    Ok(ids)
}

/// The pinned chats and the manual order.
pub fn layout(db: &Connection) -> Result<ChatLayout, BridgeError> {
    Ok(ChatLayout { pinned: ids(db, "chat_pins")?, order: ids(db, "chat_order")? })
}

/// The ids in `list` that name a top-level chat a person can see, in order,
/// each once. Workers, imported subagents and Bridge's own background runs
/// have no row in the chat list, so they cannot hold a place in it.
fn chats_only(db: &Connection, list: &[String]) -> Result<Vec<String>, BridgeError> {
    let mut statement = db.prepare("SELECT kind, parent_session_id FROM sessions WHERE id=?1")?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for id in list {
        if !seen.insert(id.as_str()) {
            continue;
        }
        let row = statement
            .query_row([id], |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, Option<String>>(1)?)))
            .optional()?;
        if let Some((kind, None)) = row {
            if !is_hidden_session_kind(kind.as_deref()) {
                out.push(id.clone());
            }
        }
    }
    Ok(out)
}

/// Change the layout. `pinned` replaces the whole pinned list; `order` moves
/// those chats to the front of the manual order, and every chat already
/// arranged and not named keeps its order after them. `None` leaves that part
/// alone. Returns the layout and whether it changed; nothing is written when
/// it did not, or when a list is too long.
pub fn arrange(db: &Connection, pinned: Option<&[String]>, order: Option<&[String]>, now: &str) -> Result<(ChatLayout, bool), BridgeError> {
    if pinned.is_some_and(|list| list.len() > MAX_PINNED_CHATS) {
        return Err(BridgeError::Invalid(format!("You can pin up to {MAX_PINNED_CHATS} chats.")));
    }
    if order.is_some_and(|list| list.len() > MAX_ORDERED_CHATS) {
        return Err(BridgeError::Invalid(format!("Bridge can arrange up to {MAX_ORDERED_CHATS} chats at once.")));
    }
    let transaction = db.unchecked_transaction()?;
    let before = layout(&transaction)?;
    if let Some(list) = pinned {
        let next = chats_only(&transaction, list)?;
        if next != before.pinned {
            // A chat that stays pinned keeps the time it was first pinned.
            let pinned_at: HashMap<String, String> = {
                let mut statement = transaction.prepare("SELECT session_id, pinned_at FROM chat_pins")?;
                let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
                rows.collect::<Result<_, _>>()?
            };
            transaction.execute("DELETE FROM chat_pins", [])?;
            let mut insert = transaction.prepare("INSERT INTO chat_pins(session_id, position, pinned_at) VALUES(?1, ?2, ?3)")?;
            for (position, id) in next.iter().enumerate() {
                insert.execute(params![id, position as i64, pinned_at.get(id).map_or(now, String::as_str)])?;
            }
        }
    }
    if let Some(list) = order {
        let front = chats_only(&transaction, list)?;
        let named: HashSet<&str> = front.iter().map(String::as_str).collect();
        let next: Vec<&String> = front.iter().chain(before.order.iter().filter(|id| !named.contains(id.as_str()))).collect();
        if next.iter().copied().ne(before.order.iter()) {
            transaction.execute("DELETE FROM chat_order", [])?;
            let mut insert = transaction.prepare("INSERT INTO chat_order(session_id, position) VALUES(?1, ?2)")?;
            for (position, id) in next.iter().enumerate() {
                insert.execute(params![id, position as i64])?;
            }
        }
    }
    let after = layout(&transaction)?;
    let changed = after != before;
    if changed {
        transaction.commit()?;
    }
    Ok((after, changed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn database() -> Connection {
        let db = crate::store::open(Path::new(":memory:")).unwrap();
        db.execute_batch(
            "INSERT INTO workspaces(id,title,status,created_at) VALUES('w','Repo','ready','t');
             INSERT INTO sessions(id,workspace_id,harness,label,status) VALUES
               ('a','w','codex','A','ready'),('b','w','codex','B','ready'),
               ('c','w','codex','C','ready'),('d',NULL,'claude','D','ready');
             INSERT INTO sessions(id,workspace_id,harness,label,status,parent_session_id) VALUES('worker','w','codex','W','ready','a');
             INSERT INTO sessions(id,workspace_id,harness,label,status,kind) VALUES('brief','w','codex','Brief','ready','briefing');",
        )
        .unwrap();
        db
    }

    fn strings(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|id| id.to_string()).collect()
    }

    fn arrange_pins(db: &Connection, ids: &[&str]) -> (ChatLayout, bool) {
        arrange(db, Some(&strings(ids)), None, "now").unwrap()
    }

    fn arrange_order(db: &Connection, ids: &[&str]) -> (ChatLayout, bool) {
        arrange(db, None, Some(&strings(ids)), "now").unwrap()
    }

    #[test]
    fn fresh_store_has_an_empty_layout() {
        let db = database();
        assert_eq!(layout(&db).unwrap(), ChatLayout::default());
    }

    #[test]
    fn arrange_replaces_pins_in_order_and_unpins_with_an_empty_list() {
        let db = database();
        let (pinned, changed) = arrange_pins(&db, &["c", "a"]);
        assert!(changed);
        assert_eq!(pinned.pinned, strings(&["c", "a"]));
        assert!(pinned.order.is_empty(), "pinning never touches the order");

        // Reordering pins keeps each pin's first pinned_at.
        db.execute("UPDATE chat_pins SET pinned_at='first' WHERE session_id='c'", []).unwrap();
        let (moved, _) = arrange(&db, Some(&strings(&["a", "c", "d"])), None, "later").unwrap();
        assert_eq!(moved.pinned, strings(&["a", "c", "d"]));
        let kept: String = db.query_row("SELECT pinned_at FROM chat_pins WHERE session_id='c'", [], |row| row.get(0)).unwrap();
        let fresh: String = db.query_row("SELECT pinned_at FROM chat_pins WHERE session_id='d'", [], |row| row.get(0)).unwrap();
        assert_eq!((kept.as_str(), fresh.as_str()), ("first", "later"));
        let positions: Vec<i64> = db
            .prepare("SELECT position FROM chat_pins ORDER BY position").unwrap()
            .query_map([], |row| row.get(0)).unwrap().collect::<Result<_, _>>().unwrap();
        assert_eq!(positions, vec![0, 1, 2], "positions never gap");

        let (cleared, changed) = arrange_pins(&db, &[]);
        assert!(changed);
        assert!(cleared.pinned.is_empty());
    }

    #[test]
    fn arrange_moves_ordered_ids_to_the_front_and_keeps_the_rest() {
        let db = database();
        assert_eq!(arrange_order(&db, &["a", "b", "c"]).0.order, strings(&["a", "b", "c"]));
        // Moving one group's chats leaves the others in their order, after.
        assert_eq!(arrange_order(&db, &["d"]).0.order, strings(&["d", "a", "b", "c"]));
        assert_eq!(arrange_order(&db, &["c", "a"]).0.order, strings(&["c", "a", "d", "b"]));
        // Both lists in one call apply together.
        let (both, changed) = arrange(&db, Some(&strings(&["b"])), Some(&strings(&["b", "c"])), "now").unwrap();
        assert!(changed);
        assert_eq!(both, ChatLayout { pinned: strings(&["b"]), order: strings(&["b", "c", "a", "d"]) });
    }

    #[test]
    fn arrange_drops_unknown_worker_and_hidden_ids_and_duplicates() {
        let db = database();
        let (pins, _) = arrange_pins(&db, &["a", "nope", "worker", "brief", "a", "b"]);
        assert_eq!(pins.pinned, strings(&["a", "b"]));
        let (order, _) = arrange_order(&db, &["worker", "c", "c", "ghost", "brief"]);
        assert_eq!(order.order, strings(&["c"]));
    }

    #[test]
    fn arrange_refuses_oversized_lists_and_writes_nothing() {
        let db = database();
        let pins: Vec<String> = (0..=MAX_PINNED_CHATS).map(|_| "a".to_string()).collect();
        assert!(matches!(arrange(&db, Some(&pins), Some(&strings(&["b"])), "now"), Err(BridgeError::Invalid(_))));
        let order: Vec<String> = (0..=MAX_ORDERED_CHATS).map(|_| "a".to_string()).collect();
        assert!(matches!(arrange(&db, Some(&strings(&["b"])), Some(&order), "now"), Err(BridgeError::Invalid(_))));
        assert_eq!(layout(&db).unwrap(), ChatLayout::default());
    }

    #[test]
    fn arrange_that_changes_nothing_reports_no_change() {
        let db = database();
        assert!(arrange(&db, Some(&strings(&["a"])), Some(&strings(&["b", "c"])), "now").unwrap().1);
        assert!(!arrange(&db, Some(&strings(&["a"])), Some(&strings(&["b", "c"])), "now").unwrap().1);
        assert!(!arrange(&db, None, None, "now").unwrap().1);
        // Naming an arranged chat again in its own place is no change either.
        assert!(!arrange_order(&db, &["b"]).1);
        // Only unknown ids: the order stays, and so does the answer.
        assert!(!arrange_order(&db, &["ghost"]).1);
    }

    #[test]
    fn deleting_a_session_takes_its_pin_and_place() {
        let db = database();
        arrange(&db, Some(&strings(&["a", "b"])), Some(&strings(&["b", "a"])), "now").unwrap();
        db.execute("DELETE FROM sessions WHERE id='a'", []).unwrap();
        assert_eq!(layout(&db).unwrap(), ChatLayout { pinned: strings(&["b"]), order: strings(&["b"]) });
        let rows: i64 = db.query_row("SELECT (SELECT COUNT(*) FROM chat_pins) + (SELECT COUNT(*) FROM chat_order)", [], |row| row.get(0)).unwrap();
        assert_eq!(rows, 2, "the cascade removed the rows, not just the read");
    }

    #[test]
    fn erasing_an_incognito_chat_takes_its_pin_and_place() {
        let db = database();
        arrange(&db, Some(&strings(&["a", "b"])), Some(&strings(&["a", "b"])), "now").unwrap();
        crate::incognito::erase_rows(&db, &["a".to_string()]).unwrap();
        assert_eq!(layout(&db).unwrap(), ChatLayout { pinned: strings(&["b"]), order: strings(&["b"]) });
        let rows: i64 = db.query_row("SELECT COUNT(*) FROM chat_pins WHERE session_id='a'", [], |row| row.get(0)).unwrap();
        assert_eq!(rows, 0);
    }

    #[test]
    fn archiving_keeps_the_pin_and_place() {
        let db = database();
        arrange(&db, Some(&strings(&["a"])), Some(&strings(&["a"])), "now").unwrap();
        db.execute("UPDATE sessions SET archived_at='t' WHERE id='a'", []).unwrap();
        assert_eq!(layout(&db).unwrap(), ChatLayout { pinned: strings(&["a"]), order: strings(&["a"]) });
    }
}
