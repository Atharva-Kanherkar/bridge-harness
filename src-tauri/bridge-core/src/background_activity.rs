//! Clear claims of live background work when its owning runtime is gone.
use crate::{agent::NormalizedEvent, model::AgentEvent, store, BridgeError};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde_json::Value;

/// The latest background snapshot of every task, maintained as entries are
/// appended.
///
/// Finding live background work used to mean JSON-parsing every tool and
/// command payload a chat ever recorded: 239 MB for one real chat, on every
/// forest snapshot, every provider start and exit, and (for every chat at
/// once, 3.3 GB) every time the store opened. A task's snapshots are appended
/// like any other entry, so a trigger can keep the latest one per task here,
/// and every reader looks up a handful of rows instead.
///
/// A task is keyed by its `itemId`; snapshots without one share the empty
/// key, the same grouping the old scan produced. Only the entry the row points
/// at decides whether the task is still running, so a stale row can never
/// claim live work: readers re-check the entry's own status.
pub(crate) fn install_index(db: &Transaction<'_>) -> Result<(), BridgeError> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS session_background_tasks(
           session_id TEXT NOT NULL,
           item_id TEXT NOT NULL,
           sequence INTEGER NOT NULL,
           in_progress INTEGER NOT NULL,
           PRIMARY KEY(session_id,item_id)
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS idx_session_background_tasks_open
           ON session_background_tasks(in_progress,session_id);
         CREATE TRIGGER IF NOT EXISTS session_background_tasks_ai AFTER INSERT ON session_entries
           WHEN NEW.kind IN ('tool.started','tool.completed','command.started','command.completed')
            AND json_valid(NEW.payload)
            AND json_extract(NEW.payload,'$.data.backgroundTask')=1
         BEGIN
           INSERT INTO session_background_tasks(session_id,item_id,sequence,in_progress)
           VALUES(NEW.session_id,
                  COALESCE(json_extract(NEW.payload,'$.itemId'),''),
                  NEW.sequence,
                  json_extract(NEW.payload,'$.status') IS 'inProgress')
           ON CONFLICT(session_id,item_id) DO UPDATE
             SET sequence=excluded.sequence,in_progress=excluded.in_progress
             WHERE excluded.sequence>=session_background_tasks.sequence;
         END;
         CREATE TRIGGER IF NOT EXISTS session_background_tasks_ad AFTER DELETE ON session_entries
           WHEN OLD.kind IN ('tool.started','tool.completed','command.started','command.completed')
         BEGIN
           DELETE FROM session_background_tasks
           WHERE session_id=OLD.session_id AND sequence=OLD.sequence;
         END;",
    )?;
    // One pass over the history that already exists, the same scan every
    // store open used to repeat. Only tasks whose latest snapshot is still
    // running need a row: a missing row and a finished one read the same.
    db.execute(
        "INSERT OR REPLACE INTO session_background_tasks(session_id,item_id,sequence,in_progress)
         SELECT latest.session_id,latest.item_id,latest.sequence,1
         FROM (SELECT session_id,
                      COALESCE(json_extract(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END,'$.itemId'),'') AS item_id,
                      MAX(sequence) AS sequence
               FROM session_entries
               WHERE kind IN ('tool.started','tool.completed','command.started','command.completed')
                 AND json_extract(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END,'$.data.backgroundTask')=1
               GROUP BY session_id,2) latest
         CROSS JOIN session_entries entry
           ON entry.session_id=latest.session_id AND entry.sequence=latest.sequence
         WHERE json_extract(CASE WHEN json_valid(entry.payload) THEN entry.payload ELSE '{}' END,'$.status')='inProgress'",
        [],
    )?;
    Ok(())
}

/// The latest snapshot of every still-running background task, for one
/// session or for all of them, oldest first. `columns` is the entry column
/// list the caller reads.
fn open_task_snapshots_sql(columns: &str) -> String {
    format!(
        "SELECT {columns}
         FROM session_background_tasks task
         CROSS JOIN session_entries e ON e.session_id=task.session_id AND e.sequence=task.sequence
         WHERE task.in_progress=1 AND (?1 IS NULL OR task.session_id=?1)
           AND json_extract(CASE WHEN json_valid(e.payload) THEN e.payload ELSE '{{}}' END,'$.status')='inProgress'
         ORDER BY e.sequence"
    )
}

/// How many background tasks the chat `s.id` has open: the rows
/// [`current`] returns that still claim to run in the background, so the
/// sidebar counts what the chat's own Work pane shows. A SQL column over the
/// `sessions s` alias, for [`crate::store`]'s session column list.
macro_rules! open_background_count_column {
    () => {
        "(SELECT COUNT(*) FROM session_background_tasks bt
           CROSS JOIN session_entries be ON be.session_id=bt.session_id AND be.sequence=bt.sequence
           WHERE bt.in_progress=1 AND bt.session_id=s.id
             AND json_extract(CASE WHEN json_valid(be.payload) THEN be.payload ELSE '{}' END,'$.status')='inProgress'
             AND json_extract(CASE WHEN json_valid(be.payload) THEN be.payload ELSE '{}' END,'$.data.background')=1)"
    };
}
pub(crate) use open_background_count_column;

/// The chat's open background task count, as its session row reports it.
pub(crate) fn open_count(db: &Connection, session_id: &str) -> Result<u32, BridgeError> {
    Ok(db.query_row(
        concat!("SELECT ", open_background_count_column!(), " FROM sessions s WHERE s.id=?1"),
        [session_id],
        |row| row.get(0),
    )?)
}

/// Whether a frame reports a background task, the only frames that can move
/// [`open_count`].
pub(crate) fn is_task_frame(event: &NormalizedEvent) -> bool {
    event.data.get("backgroundTask").and_then(Value::as_bool) == Some(true)
}

/// Close the latest task snapshots without inferring an outcome. `None` is
/// startup recovery, which leaves cloud chats alone: their work went on. A
/// session id is a generation-checked reader exit, or a cloud chat whose
/// computer was turned off.
pub(crate) fn interrupt(
    db: &Connection,
    session_id: Option<&str>,
) -> Result<Vec<AgentEvent>, BridgeError> {
    let transaction = db.unchecked_transaction()?;
    let events = interrupt_in_transaction(&transaction, session_id)?;
    transaction.commit()?;
    Ok(events)
}

/// Join a lifecycle change so its task states commit or roll back with it.
pub(crate) fn interrupt_in_transaction(
    db: &Transaction<'_>,
    session_id: Option<&str>,
) -> Result<Vec<AgentEvent>, BridgeError> {
    let mut statement = db.prepare(&open_task_snapshots_sql("e.session_id,e.payload"))?;
    let rows: Vec<(String, String)> = statement
        .query_map(params![session_id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    drop(statement);
    rows.into_iter()
        .filter(|(session, _)| session_id.is_some() || !crate::cloud_chat::is_cloud(db, session).unwrap_or(false))
        .map(|(session, payload)| {
            let payload: Value = serde_json::from_str(&payload).map_err(|error| {
                BridgeError::Invalid(format!("invalid background task snapshot: {error}"))
            })?;
            let mut event = NormalizedEvent::new("tool.completed");
            event.item_id = payload
                .get("itemId")
                .and_then(Value::as_str)
                .map(str::to_owned);
            event.title = payload
                .get("title")
                .and_then(Value::as_str)
                .map(str::to_owned);
            event.text = payload
                .get("text")
                .and_then(Value::as_str)
                .map(str::to_owned);
            event.status = Some("unknown".into());
            event.data = payload
                .get("data")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));
            event.data["background"] = Value::Bool(false);
            event.data["progress"] = Value::String("Runtime ended. Outcome unavailable.".into());
            store::session_event_in_transaction(
                db,
                &session,
                &event,
                &serde_json::json!({"source":"runtime_recovery"}),
            )
        })
        .collect()
}

/// The kind a provider's refusal to stop a process normalizes to. It never
/// reaches the store as itself: [`settle_stop_frames`] turns it into the
/// task's own snapshot.
pub(crate) const STOP_FAILED_KIND: &str = "background.stop_failed";

/// A provider's answer that it did not stop the process `item_id`.
pub(crate) fn stop_failed_frame(item_id: &str, reason: &str) -> NormalizedEvent {
    let mut event = NormalizedEvent::new(STOP_FAILED_KIND);
    event.item_id = Some(item_id.to_owned());
    event.status = Some("warning".into());
    event.text = Some(reason.to_owned());
    event
}

/// Where a person's Stop for one background task goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StopTarget {
    /// The chat whose runtime owns the process: the parent for a subagent's.
    pub runtime_session: String,
    /// The chat that recorded the task.
    pub task_session: String,
    pub task: crate::adapters::BackgroundTaskTarget,
}

/// The latest open snapshot of `item_id` in `session_id` or in one of its
/// harness subagents, with the session that recorded it.
fn open_snapshot(
    db: &Connection,
    session_id: &str,
    item_id: &str,
) -> Result<Option<(String, String, Value)>, BridgeError> {
    let row: Option<(String, String, String)> = db
        .query_row(
            "SELECT e.session_id,e.kind,e.payload
             FROM session_background_tasks task
             CROSS JOIN session_entries e ON e.session_id=task.session_id AND e.sequence=task.sequence
             WHERE task.in_progress=1 AND task.item_id=?2
               AND (task.session_id=?1 OR task.session_id IN
                    (SELECT id FROM sessions WHERE parent_session_id=?1 AND kind=?3))
               AND json_extract(CASE WHEN json_valid(e.payload) THEN e.payload ELSE '{}' END,'$.status')='inProgress'
             ORDER BY e.sequence DESC LIMIT 1",
            params![session_id, item_id, crate::harness_subagents::KIND],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    row.map(|(session, kind, payload)| {
        let payload = serde_json::from_str(&payload).map_err(|error| {
            BridgeError::Invalid(format!("invalid background task snapshot: {error}"))
        })?;
        Ok((session, kind, payload))
    })
    .transpose()
}

/// Resolve a Stop to the provider's own name for the process. `None` when the
/// task has already ended (or never existed): there is nothing to stop.
pub(crate) fn stop_target(
    db: &Connection,
    session_id: &str,
    item_id: &str,
) -> Result<Option<StopTarget>, BridgeError> {
    let Some((task_session, _, payload)) = open_snapshot(db, session_id, item_id)? else {
        return Ok(None);
    };
    let data = &payload["data"];
    // Claude names a task, Codex a process. Neither is a pid Bridge kills.
    let provider_id = ["taskId", "processId"]
        .iter()
        .find_map(|key| match data.get(*key) {
            Some(Value::String(id)) if !id.is_empty() => Some(id.clone()),
            Some(Value::Number(id)) => Some(id.to_string()),
            _ => None,
        })
        .ok_or_else(|| {
            BridgeError::Invalid("The agent did not say how to stop this process".into())
        })?;
    let runtime_session = crate::harness_subagents::adapter_owner(db, &task_session)?;
    // A subagent's process lives on its own provider thread.
    let thread_id = if task_session == runtime_session {
        None
    } else {
        db.query_row(
            "SELECT provider_session_id FROM sessions WHERE id=?1",
            [&task_session],
            |row| row.get::<_, Option<String>>(0),
        )?
    };
    Ok(Some(StopTarget {
        runtime_session,
        task_session,
        task: crate::adapters::BackgroundTaskTarget {
            item_id: item_id.to_owned(),
            provider_id,
            thread_id,
        },
    }))
}

/// Apply what a person's Stop means to the frames a runtime just reported.
///
/// `requested` holds `(runtime session, item id)` for every Stop the provider
/// accepted. A stopped task's exit that the provider reports as `failed`
/// (Codex reports a killed command that way) is the Stop the person asked
/// for, so it is recorded as `stopped`. A task that finished on its own first
/// keeps its real outcome. A provider's refusal becomes the task's open
/// snapshot with the reason, stored in the chat that recorded it and returned
/// for publishing; a refusal for a task that already closed is dropped.
pub(crate) fn settle_stop_frames(
    db: &Connection,
    requested: &std::sync::Mutex<std::collections::HashSet<(String, String)>>,
    runtime_session: &str,
    events: Vec<NormalizedEvent>,
) -> (Vec<NormalizedEvent>, Vec<AgentEvent>) {
    let mut kept = Vec::with_capacity(events.len());
    let mut stored = Vec::new();
    for mut event in events {
        let Some(item) = event.item_id.clone() else {
            kept.push(event);
            continue;
        };
        if event.kind == STOP_FAILED_KIND {
            requested.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(&(runtime_session.to_owned(), item.clone()));
            let reason = event.text.clone().unwrap_or_default();
            match reopen_with_stop_error(db, runtime_session, &item, &reason) {
                Ok(Some(event)) => stored.push(event),
                Ok(None) => {}
                Err(error) => eprintln!("[bridge] background stop failure for {item} not recorded: {error}"),
            }
            continue;
        }
        let terminal = matches!(event.kind.as_str(), "tool.completed" | "command.completed")
            && is_task_frame(&event)
            && event.status.as_deref() != Some("inProgress");
        if terminal && requested.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(&(runtime_session.to_owned(), item)) {
            if matches!(event.status.as_deref(), Some("failed" | "stopped")) {
                event.status = Some("stopped".into());
                event.data["stopped"] = Value::Bool(true);
            }
        }
        kept.push(event);
    }
    (kept, stored)
}

fn reopen_with_stop_error(
    db: &Connection,
    runtime_session: &str,
    item_id: &str,
    reason: &str,
) -> Result<Option<AgentEvent>, BridgeError> {
    let Some((session, kind, payload)) = open_snapshot(db, runtime_session, item_id)? else {
        return Ok(None);
    };
    let mut event = NormalizedEvent::new(&kind);
    event.item_id = Some(item_id.to_owned());
    event.title = payload.get("title").and_then(Value::as_str).map(str::to_owned);
    event.text = payload.get("text").and_then(Value::as_str).map(str::to_owned);
    event.status = Some("inProgress".into());
    event.data = payload.get("data").cloned().unwrap_or_else(|| serde_json::json!({}));
    event.data["stopError"] = Value::String(reason.to_owned());
    event.data["stopFailedAt"] = Value::String(chrono::Utc::now().to_rfc3339());
    event.data["progress"] = Value::String(format!("Could not stop: {reason}"));
    store::session_event(db, &session, &event, &serde_json::json!({"source":"background_stop"})).map(Some)
}

/// Process state is a separate projection: a silent process can outlive all
/// 1,500 entries currently loaded in the transcript. Output previews are bounded
/// so active work cannot defeat the forest snapshot's transport budget.
pub(crate) fn current(
    db: &Connection,
    session_id: &str,
) -> Result<Vec<crate::model::SessionEntry>, BridgeError> {
    let mut statement = db.prepare(&format!(
        "{} LIMIT 256",
        open_task_snapshots_sql(
            "e.id,e.session_id,e.parent_entry_id,e.sequence,e.semantic_schema_version,e.kind,e.payload,e.provider_event_id,e.context_visibility,e.token_estimate,e.created_at"
        )
    ))?;
    let rows = statement
        .query_map([session_id], |row| {
            let raw: String = row.get(6)?;
            let mut payload: Value = serde_json::from_str(&raw).unwrap_or_default();
            let source = &payload["data"];
            let mut data = serde_json::Map::new();
            for key in [
                "type",
                "sourceCallId",
                "backgroundTask",
                "background",
                "passive",
                "taskId",
                "processId",
                "stopError",
                "stopFailedAt",
                "command",
                "progress",
                "durationMs",
                "outputFile",
                "aggregatedOutput",
            ] {
                if let Some(value) = source.get(key) {
                    data.insert(key.into(), preview(value));
                }
            }
            payload["data"] = Value::Object(data);
            for key in ["text", "title"] {
                if let Some(value) = payload.get(key) {
                    payload[key] = preview(value);
                }
            }
            Ok(crate::model::SessionEntry {
                id: row.get(0)?,
                session_id: row.get(1)?,
                parent_entry_id: row.get(2)?,
                sequence: row.get(3)?,
                semantic_schema_version: row.get(4)?,
                kind: row.get(5)?,
                payload,
                provider_event_id: row.get(7)?,
                context_visibility: row.get(8)?,
                token_estimate: row.get(9)?,
                created_at: row.get(10)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn preview(value: &Value) -> Value {
    match value.as_str() {
        Some(text) if text.len() > 8192 => {
            let mut start = text.len() - 8192;
            while !text.is_char_boundary(start) {
                start += 1;
            }
            Value::String(format!("[earlier content omitted]\n{}", &text[start..]))
        }
        _ => value.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn active_process_projection_survives_history_windows_and_bounds_output() {
        let db = store::open(std::path::Path::new(":memory:")).unwrap();
        db.execute("INSERT INTO sessions(id,harness,label,status,metric_source) VALUES('s','claude','Chat','ready','reported')", []).unwrap();
        let mut start = NormalizedEvent::new("tool.started");
        start.item_id = Some("task".into());
        start.status = Some("inProgress".into());
        start.data = json!({"backgroundTask":true,"background":true,"command":"cargo test","aggregatedOutput":"界".repeat(9000)});
        store::session_event(&db, "s", &start, &json!({})).unwrap();
        for _ in 0..5 {
            let mut reply = NormalizedEvent::new("message.completed");
            reply.role = Some("assistant".into());
            reply.text = Some("Later work".into());
            store::session_event(&db, "s", &reply, &json!({})).unwrap();
        }
        assert!(store::session_events_tail(&db, "s", 2)
            .unwrap()
            .iter()
            .all(|event| event.item_id.as_deref() != Some("task")));
        let active = current(&db, "s").unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].payload["data"]["command"], "cargo test");
        assert!(
            active[0].payload["data"]["aggregatedOutput"]
                .as_str()
                .unwrap()
                .len()
                < 8300
        );
        let mut done = start;
        done.kind = "tool.completed".into();
        done.status = Some("completed".into());
        store::session_event(&db, "s", &done, &json!({})).unwrap();
        assert!(current(&db, "s").unwrap().is_empty());
    }

    fn chats_with_a_child(db: &Connection) -> String {
        db.execute_batch(
            "INSERT INTO sessions(id,harness,label,status,metric_source,provider_session_id) VALUES('s','codex','Chat','ready','reported','root-thread');",
        )
        .unwrap();
        let mut event = NormalizedEvent::new("subagent.status");
        event.data = json!({"subagent":{"sessionId":"kid-thread"}});
        crate::harness_subagents::route(db, "s", &event, &json!({})).unwrap();
        db.query_row("SELECT id FROM sessions WHERE kind='harness_subagent'", [], |row| row.get(0)).unwrap()
    }

    #[test]
    fn stop_target_resolves_a_claude_task_and_a_codex_process() {
        let db = store::open(std::path::Path::new(":memory:")).unwrap();
        chats_with_a_child(&db);
        let mut claude = task_event("background-task:b1", "inProgress");
        claude.data["taskId"] = json!("b1");
        store::session_event(&db, "s", &claude, &json!({})).unwrap();
        let mut codex = task_event("exec", "inProgress");
        codex.data["processId"] = json!("4242");
        store::session_event(&db, "s", &codex, &json!({})).unwrap();

        let target = stop_target(&db, "s", "background-task:b1").unwrap().unwrap();
        assert_eq!((target.runtime_session.as_str(), target.task_session.as_str()), ("s", "s"));
        assert_eq!(target.task.provider_id, "b1");
        assert_eq!(target.task.thread_id, None);
        let target = stop_target(&db, "s", "exec").unwrap().unwrap();
        assert_eq!(target.task.provider_id, "4242");
        assert_eq!(target.task.item_id, "exec");
        // A snapshot with neither id cannot be stopped by its provider; say so.
        store::session_event(&db, "s", &task_event("anonymous", "inProgress"), &json!({})).unwrap();
        assert!(stop_target(&db, "s", "anonymous").unwrap_err().to_string().contains("did not say how to stop"));
    }

    #[test]
    fn stop_target_finds_a_childs_task_and_routes_to_the_parent_runtime() {
        let db = store::open(std::path::Path::new(":memory:")).unwrap();
        let child = chats_with_a_child(&db);
        let mut codex = task_event("kid-exec", "inProgress");
        codex.data["processId"] = json!("77");
        store::session_event(&db, &child, &codex, &json!({})).unwrap();
        for asked in ["s", child.as_str()] {
            let target = stop_target(&db, asked, "kid-exec").unwrap().unwrap();
            assert_eq!(target.runtime_session, "s");
            assert_eq!(target.task_session, child);
            assert_eq!(target.task.thread_id.as_deref(), Some("kid-thread"), "a child's process lives on its own thread");
        }
    }

    #[test]
    fn stop_target_is_none_for_an_ended_or_unknown_task() {
        let db = store::open(std::path::Path::new(":memory:")).unwrap();
        chats_with_a_child(&db);
        db.execute("INSERT INTO sessions(id,harness,label,status,metric_source) VALUES('other','codex','Other','ready','reported')", []).unwrap();
        let mut codex = task_event("exec", "inProgress");
        codex.data["processId"] = json!("1");
        store::session_event(&db, "s", &codex, &json!({})).unwrap();
        store::session_event(&db, "other", &codex, &json!({})).unwrap();
        assert!(stop_target(&db, "s", "nope").unwrap().is_none());
        codex.status = Some("completed".into());
        codex.kind = "tool.completed".into();
        store::session_event(&db, "s", &codex, &json!({})).unwrap();
        assert!(stop_target(&db, "s", "exec").unwrap().is_none());
        // Another chat's task of the same id is not this chat's.
        assert_eq!(stop_target(&db, "other", "exec").unwrap().unwrap().runtime_session, "other");
    }

    #[test]
    fn a_stop_failure_reopens_the_snapshot_with_the_reason() {
        let db = store::open(std::path::Path::new(":memory:")).unwrap();
        let child = chats_with_a_child(&db);
        let mut codex = task_event("kid-exec", "inProgress");
        codex.data["processId"] = json!("77");
        codex.data["progress"] = json!("12 passed");
        store::session_event(&db, &child, &codex, &json!({})).unwrap();
        let requested = std::sync::Mutex::new(std::collections::HashSet::from([("s".to_owned(), "kid-exec".to_owned())]));
        let mut other = NormalizedEvent::new("message.completed");
        other.item_id = Some("m".into());
        let (kept, stored) = settle_stop_frames(&db, &requested, "s", vec![stop_failed_frame("kid-exec", "Process is not running"), other]);
        assert_eq!(kept.len(), 1, "the marker never reaches the store as itself");
        assert_eq!(kept[0].kind, "message.completed");
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].session_id, child, "the reason lands on the row in the chat that has it");
        assert!(requested.lock().unwrap().is_empty());
        let open = current(&db, &child).unwrap();
        assert_eq!(open.len(), 1, "a failed stop leaves the task running and listed");
        assert_eq!(open[0].payload["status"], "inProgress");
        assert_eq!(open[0].payload["data"]["stopError"], "Process is not running");
        assert!(open[0].payload["data"]["stopFailedAt"].is_string());
        assert_eq!(open[0].payload["data"]["progress"], "Could not stop: Process is not running");
        assert_eq!(open[0].payload["data"]["processId"], "77");
        // A refusal for a task that already closed is dropped.
        codex.kind = "tool.completed".into();
        codex.status = Some("completed".into());
        store::session_event(&db, &child, &codex, &json!({})).unwrap();
        let (_, stored) = settle_stop_frames(&db, &requested, "s", vec![stop_failed_frame("kid-exec", "late")]);
        assert!(stored.is_empty());
        assert!(current(&db, &child).unwrap().is_empty());
    }

    #[test]
    fn a_stopped_tasks_failed_exit_is_recorded_as_stopped() {
        let db = store::open(std::path::Path::new(":memory:")).unwrap();
        let requested = std::sync::Mutex::new(std::collections::HashSet::from([
            ("s".to_owned(), "killed".to_owned()),
            ("s".to_owned(), "finished".to_owned()),
        ]));
        let mut killed = task_event("killed", "failed");
        killed.kind = "command.completed".into();
        killed.data["exitCode"] = json!(143);
        let finished = task_event("finished", "completed");
        let unasked = task_event("unasked", "failed");
        let heartbeat = task_event("killed", "inProgress");
        let (kept, _) = settle_stop_frames(&db, &requested, "s", vec![heartbeat, killed, finished, unasked]);
        assert_eq!(kept[0].status.as_deref(), Some("inProgress"), "a heartbeat is not the exit");
        assert_eq!(kept[1].status.as_deref(), Some("stopped"));
        assert_eq!(kept[1].data["stopped"], true);
        assert_eq!(kept[1].data["exitCode"], 143, "the real exit stays on record");
        assert_eq!(kept[2].status.as_deref(), Some("completed"), "a task that finished first keeps its outcome");
        assert_eq!(kept[3].status.as_deref(), Some("failed"), "only an asked-for stop reads stopped");
        assert!(requested.lock().unwrap().is_empty());
    }

    fn task_event(item: &str, status: &str) -> NormalizedEvent {
        let mut event = NormalizedEvent::new(if status == "inProgress" { "tool.started" } else { "tool.completed" });
        event.item_id = Some(item.into());
        event.status = Some(status.into());
        event.data = json!({"backgroundTask":true,"background":status == "inProgress","command":"cargo test"});
        event
    }

    fn open_rows(db: &Connection) -> Vec<(String, String, i64)> {
        db.prepare("SELECT session_id,item_id,in_progress FROM session_background_tasks ORDER BY session_id,item_id")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    #[test]
    fn a_chat_reports_the_background_tasks_still_running_after_its_turn() {
        let db = store::open(std::path::Path::new(":memory:")).unwrap();
        db.execute_batch(
            "INSERT INTO sessions(id,harness,label,status,metric_source) VALUES('s','claude','Chat','ready','reported');
             INSERT INTO sessions(id,harness,label,status,metric_source) VALUES('t','claude','Other','ready','reported');",
        )
        .unwrap();
        let count = |id: &str| store::session(&db, id).unwrap().unwrap().background_tasks;
        assert_eq!(count("s"), None);
        assert!(!is_task_frame(&NormalizedEvent::new("tool.started")));
        assert!(is_task_frame(&task_event("a", "inProgress")));

        store::session_event(&db, "s", &task_event("a", "inProgress"), &json!({})).unwrap();
        store::session_event(&db, "s", &task_event("b", "inProgress"), &json!({})).unwrap();
        // Housekeeping the runtime runs on its own is not the agent's work.
        let mut ambient = task_event("ambient", "inProgress");
        ambient.data["background"] = json!(false);
        store::session_event(&db, "s", &ambient, &json!({})).unwrap();
        assert_eq!(count("s"), Some(2));
        assert_eq!(open_count(&db, "s").unwrap(), 2);
        // One chat's tasks never show on another.
        assert_eq!(count("t"), None);
        assert_eq!(open_count(&db, "t").unwrap(), 0);

        // A heartbeat keeps the count; an ending lowers it.
        let mut heartbeat = task_event("a", "inProgress");
        heartbeat.data["progress"] = json!("12 passed");
        store::session_event(&db, "s", &heartbeat, &json!({})).unwrap();
        assert_eq!(count("s"), Some(2));
        store::session_event(&db, "s", &task_event("a", "completed"), &json!({})).unwrap();
        assert_eq!(count("s"), Some(1));

        // The runtime going away closes the rest, and the chat reads idle again.
        interrupt(&db, Some("s")).unwrap();
        assert_eq!(count("s"), None);
        assert_eq!(open_count(&db, "s").unwrap(), 0);
    }

    #[test]
    fn the_task_index_follows_appends_without_reading_history() {
        let db = store::open(std::path::Path::new(":memory:")).unwrap();
        db.execute_batch(
            "INSERT INTO sessions(id,harness,label,status,metric_source) VALUES('s','claude','Chat','ready','reported');
             INSERT INTO sessions(id,harness,label,status,metric_source) VALUES('t','claude','Other','ready','reported');",
        )
        .unwrap();
        store::session_event(&db, "s", &task_event("a", "inProgress"), &json!({})).unwrap();
        store::session_event(&db, "s", &task_event("b", "inProgress"), &json!({})).unwrap();
        store::session_event(&db, "t", &task_event("a", "inProgress"), &json!({})).unwrap();
        // Ordinary tools never get a row.
        let mut plain = NormalizedEvent::new("tool.started");
        plain.item_id = Some("plain".into());
        plain.status = Some("inProgress".into());
        store::session_event(&db, "s", &plain, &json!({})).unwrap();
        assert_eq!(
            open_rows(&db),
            vec![("s".into(), "a".into(), 1), ("s".into(), "b".into(), 1), ("t".into(), "a".into(), 1)]
        );
        store::session_event(&db, "s", &task_event("a", "completed"), &json!({})).unwrap();
        let running: Vec<String> = current(&db, "s")
            .unwrap()
            .into_iter()
            .map(|entry| entry.payload["itemId"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(running, vec!["b"]);
        // Interrupting one session leaves the other's work alone.
        interrupt(&db, Some("s")).unwrap();
        assert!(current(&db, "s").unwrap().is_empty());
        assert_eq!(current(&db, "t").unwrap().len(), 1);
        // Deleting the history drops its rows.
        db.execute_batch("DELETE FROM session_heads WHERE session_id='t'; DELETE FROM session_entries WHERE session_id='t';").unwrap();
        assert!(open_rows(&db).iter().all(|(session, _, _)| session == "s"));
    }

    #[test]
    fn upgrading_closes_tasks_left_running_before_the_index_existed() {
        let fixture = tempfile::tempdir().unwrap();
        let path = fixture.path().join("bridge.db");
        {
            let db = store::open(&path).unwrap();
            db.execute("INSERT INTO sessions(id,harness,label,status,metric_source) VALUES('s','claude','Chat','ready','reported')", []).unwrap();
            // History written before the index: no trigger, no table. Later
            // migrations are forgotten too, since the store only applies
            // versions above the newest one recorded; they are idempotent.
            db.execute_batch(
                "DROP TRIGGER session_background_tasks_ai;
                 DROP TRIGGER session_background_tasks_ad;
                 DROP TABLE session_background_tasks;
                 DELETE FROM schema_version WHERE version>=77;",
            )
            .unwrap();
            store::session_event(&db, "s", &task_event("done", "inProgress"), &json!({})).unwrap();
            store::session_event(&db, "s", &task_event("done", "completed"), &json!({})).unwrap();
            store::session_event(&db, "s", &task_event("left", "inProgress"), &json!({})).unwrap();
        }
        // The migration backfills what the old full scan would have found, and
        // startup recovery then closes it, exactly as before.
        let db = store::open(&path).unwrap();
        assert!(current(&db, "s").unwrap().is_empty());
        let closed: Vec<(String, String)> = db
            .prepare("SELECT json_extract(payload,'$.itemId'),json_extract(payload,'$.status') FROM session_entries WHERE session_id='s' ORDER BY sequence")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(closed.last().unwrap(), &("left".to_owned(), "unknown".to_owned()));
        assert_eq!(closed.iter().filter(|(_, status)| status == "unknown").count(), 1);
        assert_eq!(open_rows(&db), vec![("s".into(), "left".into(), 0)]);
    }

    #[test]
    fn reopening_the_store_closes_tasks_even_when_the_model_was_idle() {
        let fixture = tempfile::tempdir().unwrap();
        let path = fixture.path().join("bridge.db");
        {
            let db = store::open(&path).unwrap();
            db.execute("INSERT INTO sessions(id,harness,label,status,metric_source) VALUES('s','claude','Chat','ready','reported')", []).unwrap();
            let mut event = NormalizedEvent::new("tool.started");
            event.item_id = Some("task".into());
            event.status = Some("inProgress".into());
            event.data = json!({"backgroundTask":true,"background":true,"command":"cargo test"});
            store::session_event(&db, "s", &event, &json!({})).unwrap();
        }
        let db = store::open(&path).unwrap();
        assert!(current(&db, "s").unwrap().is_empty());
        assert_eq!(
            store::session_events_tail(&db, "s", 10)
                .unwrap()
                .last()
                .unwrap()
                .status
                .as_deref(),
            Some("unknown")
        );
    }

    #[test]
    fn corrupt_tool_history_does_not_block_activity_reads_or_recovery() {
        let db = store::open(std::path::Path::new(":memory:")).unwrap();
        db.execute("INSERT INTO sessions(id,harness,label,status,metric_source) VALUES('s','claude','Chat','ready','reported')", []).unwrap();
        let mut event = NormalizedEvent::new("tool.started");
        event.item_id = Some("task".into());
        event.status = Some("inProgress".into());
        event.data = json!({"backgroundTask":true,"background":true});
        store::session_event(&db, "s", &event, &json!({})).unwrap();
        db.execute_batch("DROP TRIGGER session_entries_au_fts")
            .unwrap();
        db.execute(
            "UPDATE session_entries SET payload='corrupt' WHERE session_id='s'",
            [],
        )
        .unwrap();
        assert!(current(&db, "s").unwrap().is_empty());
        assert!(interrupt(&db, None).unwrap().is_empty());
    }

    #[test]
    fn runtime_cleanup_is_scoped_durable_idempotent_and_does_not_invent_success() {
        let db = store::open(std::path::Path::new(":memory:")).unwrap();
        for session in ["one", "two"] {
            db.execute("INSERT INTO sessions(id,harness,label,status,metric_source) VALUES(?1,'claude','Chat','ready','reported')", [session]).unwrap();
            let mut event = NormalizedEvent::new("tool.started");
            event.item_id = Some("task".into());
            event.status = Some("inProgress".into());
            event.data = json!({"backgroundTask":true,"background":true,"command":"cargo test"});
            store::session_event(&db, session, &event, &json!({})).unwrap();
        }
        let closed = interrupt(&db, Some("one")).unwrap();
        assert_eq!(closed.len(), 1);
        assert_eq!(closed[0].status.as_deref(), Some("unknown"));
        assert_eq!(closed[0].data["background"], false);
        assert_eq!(closed[0].data["command"], "cargo test");
        assert!(interrupt(&db, Some("one")).unwrap().is_empty());
        assert_eq!(interrupt(&db, None).unwrap().len(), 1);
        assert!(interrupt(&db, None).unwrap().is_empty());
        assert_eq!(
            store::session_events_tail(&db, "two", 10)
                .unwrap()
                .last()
                .unwrap()
                .status
                .as_deref(),
            Some("unknown")
        );
    }

    #[test]
    fn a_restart_leaves_what_runs_on_a_cloud_computer_open() {
        let db = store::open(std::path::Path::new(":memory:")).unwrap();
        db.execute("INSERT INTO sessions(id,harness,label,status,metric_source,cloud_seen) VALUES('s','codex','Chat','working','reported',3)", []).unwrap();
        let mut event = NormalizedEvent::new("tool.started");
        event.item_id = Some("task".into());
        event.status = Some("inProgress".into());
        event.data = json!({"backgroundTask":true,"background":true});
        store::session_event(&db, "s", &event, &json!({})).unwrap();
        assert!(interrupt(&db, None).unwrap().is_empty());
        assert_eq!(interrupt(&db, Some("s")).unwrap().len(), 1);
    }

    #[test]
    fn adapter_cleanup_commits_or_rolls_back_with_its_lifecycle_transaction() {
        use crate::session_supervisor::SessionSupervisor;

        for commit in [false, true] {
            let db = store::open(std::path::Path::new(":memory:")).unwrap();
            db.execute("INSERT INTO sessions(id,harness,label,status,metric_source,adapter_pid,adapter_process_identity) VALUES('s','claude','Chat','working','reported',123,'previous-runtime')", []).unwrap();
            let mut event = NormalizedEvent::new("tool.started");
            event.item_id = Some("task".into());
            event.status = Some("inProgress".into());
            event.data = json!({"backgroundTask":true,"background":true,"command":"cargo test"});
            store::session_event(&db, "s", &event, &json!({})).unwrap();

            let transaction = db.unchecked_transaction().unwrap();
            SessionSupervisor::clear_adapter_process_in_transaction(&transaction, "s").unwrap();
            assert!(current(&transaction, "s").unwrap().is_empty());
            let pid: Option<i64> = transaction.query_row("SELECT adapter_pid FROM sessions WHERE id='s'", [], |row| row.get(0)).unwrap();
            assert_eq!(pid, None);
            if commit {
                transaction.commit().unwrap();
            } else {
                transaction.rollback().unwrap();
            }

            assert_eq!(current(&db, "s").unwrap().is_empty(), commit);
            let pid: Option<i64> = db.query_row("SELECT adapter_pid FROM sessions WHERE id='s'", [], |row| row.get(0)).unwrap();
            assert_eq!(pid, if commit { None } else { Some(123) });
            let last = store::session_events_tail(&db, "s", 10).unwrap().pop().unwrap();
            assert_eq!(last.status.as_deref(), Some(if commit { "unknown" } else { "inProgress" }));
        }
    }
}
