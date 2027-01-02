//! The outgoing model's process while it writes its handoff note, *after* a
//! model switch has committed.
//!
//! The switch never waits for the note. It commits on the stored conversation,
//! and the outgoing runtime is *detached*: kept alive with its reader thread,
//! but moved out of the session's adapter slot so the incoming model can take
//! that slot. From then on the two have nothing in common but the session id.
//! Restarting, stopping or compacting the incoming model leaves the note alone.
//!
//! The detached runtime and the incoming model share one `sessions` row, so
//! the detached path touches none of that row's turn state: its frames are
//! handled here rather than by `live_turn::handle_agent_value`, and it never
//! writes `sessions.status` or `sessions.active_turn_id`. What it was asked,
//! and what becomes of the reply, is the [`HandoffNote`] it carries.
//!
//! A detached launch stays recognisable until its reader reaches EOF. Stopping
//! the runtime *retires* the launch rather than forgetting it: adapters such as
//! Cursor and Grok deliver a terminal frame on shutdown, and a retired launch's
//! frames must still be dropped here, never handed to the live handler where a
//! stale `turn.completed` would clear the incoming model's turn.

use crate::{
    adapters,
    handoff_note::{HandoffNote, NoteOutcome},
    model::AgentEvent,
    runtime::BridgeCore,
};
use rusqlite::params;
use std::{
    sync::{mpsc, Arc},
    time::Duration,
};

/// How long the outgoing model may take, its one repair included. Nobody waits
/// for it, so this only bounds how long its process outlives the switch.
const NOTE_BUDGET: Duration = Duration::from_secs(90);

/// A reader launch's identity: the provider process and its thread id. Two
/// launches on one session are told apart by this, never by the session id.
#[derive(Debug, Clone, PartialEq, Eq)]
struct LaunchIdentity {
    process_id: u32,
    provider_session_id: String,
}

/// A model switch's outgoing runtime, detached and writing its note.
pub struct DetachedSummary {
    /// `None` once the runtime has been stopped: the launch is then *retired*
    /// and only waits for its reader to reach EOF.
    runtime: Option<Box<dyn adapters::AdapterRuntime>>,
    /// The open request. Whoever takes it records its outcome, so a reply, a
    /// timeout and a stop can never each record their own.
    note: Option<HandoffNote>,
    adapter_id: String,
    launch: LaunchIdentity,
    /// Wakes the waiter once the note is settled. `None` until it was asked.
    settled: Option<mpsc::Sender<()>>,
    /// Whether an assistant reply has been seen for the turn in flight; reset
    /// on `turn.started`.
    saw_reply: bool,
    /// Earlier detached launches on this session whose runtimes were stopped
    /// but whose readers have not yet exited. Their frames are dropped.
    retired: Vec<LaunchIdentity>,
}

impl DetachedSummary {
    fn is_active(&self) -> bool {
        self.runtime.is_some()
    }

    fn knows(&self, identity: &LaunchIdentity) -> bool {
        self.launch == *identity || self.retired.contains(identity)
    }

    /// Stop the runtime and retire the launch. The entry stays until the
    /// reader exits so shutdown frames keep routing here.
    fn retire(&mut self, reason: adapters::ShutdownReason) {
        if let Some(mut runtime) = self.runtime.take() {
            runtime.stop(reason);
            self.settled = None;
            if !self.retired.contains(&self.launch) {
                self.retired.push(self.launch.clone());
            }
        }
    }

    /// Whether nothing is left to wait for: no live runtime and no reader
    /// still draining.
    fn is_spent(&self) -> bool {
        self.runtime.is_none() && self.retired.is_empty()
    }
}

/// Move a session's live runtime out of its adapter slot into the detached
/// map, so the switch can commit and start the incoming model on the same
/// session while the outgoing runtime keeps its reader thread. Returns `false`
/// (and detaches nothing) when the session has no live runtime.
pub fn detach(core: &BridgeCore, session_id: &str, note: HandoffNote) -> bool {
    // The reader thread keeps running: its gate stays open so it can drain the
    // note's turn. Only the runtime handle moves out of the adapter slot.
    let Some(runtime) = core.adapters.lock().unwrap().remove(session_id) else {
        return false;
    };
    stop_for_session(core, session_id, adapters::ShutdownReason::Replaced);
    let launch = LaunchIdentity {
        process_id: runtime.process_id(),
        provider_session_id: runtime.provider_session_id().to_owned(),
    };
    let adapter_id: String = core
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT harness FROM sessions WHERE id=?1",
            params![session_id],
            |row| row.get(0),
        )
        .unwrap_or_default();
    let mut map = core.detached_summaries.lock().unwrap();
    // A previous switch's launch may still be draining its EOF; carry its
    // identity so its late frames are still dropped rather than made live.
    let retired = map.remove(session_id).map(|previous| previous.retired).unwrap_or_default();
    map.insert(
        session_id.to_owned(),
        DetachedSummary {
            runtime: Some(runtime),
            note: Some(note),
            adapter_id,
            launch,
            settled: None,
            saw_reply: false,
            retired,
        },
    );
    true
}

/// Whether the reader launch identified by `process_id`/`provider_session_id`
/// is (or was) a detached runtime, so its frames route here instead of to the
/// live conversation handler. True through retirement, until the reader has
/// exited.
pub fn is_detached_launch(
    core: &BridgeCore,
    session_id: &str,
    process_id: u32,
    provider_session_id: &str,
) -> bool {
    let identity = LaunchIdentity {
        process_id,
        provider_session_id: provider_session_id.to_owned(),
    };
    core.detached_summaries
        .lock()
        .unwrap()
        .get(session_id)
        .is_some_and(|detached| detached.knows(&identity))
}

/// Ask the detached runtime for its note now that `switch` has committed.
/// Returns at once; the outcome is recorded, never propagated.
pub fn ask(core: &Arc<BridgeCore>, session_id: &str, switch: &AgentEvent) {
    let (settled, outcome) = mpsc::channel();
    let asked = {
        let mut map = core.detached_summaries.lock().unwrap();
        let Some(detached) = map.get_mut(session_id).filter(|detached| detached.is_active()) else {
            return;
        };
        let Some(note) = detached.note.as_mut() else { return };
        note.belongs_to(switch);
        detached.settled = Some(settled);
        let launch = detached.launch.clone();
        detached.runtime.as_ref().map(|runtime| (launch, runtime.send_turn(note.prompt())))
    };
    let Some((launch, delivery)) = asked else { return };
    if let Err(error) = delivery {
        end(core, session_id, &launch, adapters::ShutdownReason::Failed, &format!("the previous model could not be asked: {error}"));
        return;
    }
    let core = core.clone();
    let session_id = session_id.to_owned();
    std::thread::spawn(move || match outcome.recv_timeout(NOTE_BUDGET) {
        Ok(()) => end(&core, &session_id, &launch, adapters::ShutdownReason::Completed, "the previous model left no note"),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            end(&core, &session_id, &launch, adapters::ShutdownReason::Completed, "the previous model took too long")
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {}
    });
}

/// Handle one raw frame from a detached (or retired) launch. Only the active
/// launch's frames can answer the request; a retired launch's shutdown frames
/// are dropped. The session row's status and turn state are never touched.
pub fn handle_detached_frame(
    core: &BridgeCore,
    session_id: &str,
    process_id: u32,
    provider_session_id: &str,
    value: &serde_json::Value,
) {
    let identity = LaunchIdentity {
        process_id,
        provider_session_id: provider_session_id.to_owned(),
    };
    let Some(adapter_id) = with_asked(core, session_id, &identity, |detached| detached.adapter_id.clone()) else {
        return;
    };
    for event in core.adapter_registry.normalize(&adapter_id, value) {
        match event.kind.as_str() {
            "turn.started" => {
                with_asked(core, session_id, &identity, |detached| detached.saw_reply = false);
            }
            "message.completed" if event.role.as_deref() == Some("assistant") => {
                with_asked(core, session_id, &identity, |detached| detached.saw_reply = true);
                take_reply(core, session_id, &identity, event.text.as_deref().unwrap_or_default());
            }
            "turn.completed" => {
                let unanswered = with_asked(core, session_id, &identity, |detached| {
                    (!detached.saw_reply).then(|| detached.note.take()).flatten()
                });
                if let Some(note) = unanswered.flatten() {
                    record_failure(core, session_id, &note, "the previous model finished without a reply");
                    settle(core, session_id, &identity);
                }
            }
            _ => {}
        }
    }
}

/// Run `read` on the active launch `identity`, if it has been asked.
fn with_asked<T>(
    core: &BridgeCore,
    session_id: &str,
    identity: &LaunchIdentity,
    read: impl FnOnce(&mut DetachedSummary) -> T,
) -> Option<T> {
    core.detached_summaries
        .lock()
        .unwrap()
        .get_mut(session_id)
        .filter(|detached| detached.is_active() && detached.settled.is_some() && detached.launch == *identity)
        .map(read)
}

fn take_reply(core: &BridgeCore, session_id: &str, identity: &LaunchIdentity, reply: &str) {
    let Some(mut note) = with_asked(core, session_id, identity, |detached| detached.note.take()).flatten() else {
        return;
    };
    let outcome = crate::repo_stamp::Prepared::for_session(&core.db, session_id).and_then(|prepared| {
        let (db, prepared) = prepared.lock_current(&core.db, session_id)?;
        let outcome = note.answer(&db, session_id, reply, Some(prepared.value()))?;
        if let NoteOutcome::Saved { text } = &outcome {
            let thread: Option<String> =
                db.query_row("SELECT provider_session_id FROM sessions WHERE id=?1", params![session_id], |row| row.get(0))?;
            core.session_context.lock().unwrap().owe_note(session_id, thread.as_deref(), text);
        }
        Ok(outcome)
    });
    match outcome {
        Ok(NoteOutcome::Saved { .. }) => {}
        Ok(NoteOutcome::Repair { prompt }) => {
            let mut note = Some(note);
            let resent = with_asked(core, session_id, identity, |detached| {
                detached.note = note.take();
                detached.runtime.as_ref().is_some_and(|runtime| runtime.send_turn(&prompt).is_ok())
            });
            if resent == Some(true) {
                return;
            }
            let note = note.or_else(|| with_asked(core, session_id, identity, |detached| detached.note.take()).flatten());
            if let Some(note) = note {
                record_failure(core, session_id, &note, "the previous model's reply was not a note, and it could not be asked again");
            }
        }
        Ok(NoteOutcome::Failed { reason }) => record_failure(core, session_id, &note, &reason),
        Err(error) => record_failure(core, session_id, &note, &error.to_string()),
    }
    settle(core, session_id, identity);
}

/// Wake the waiter, which stops the process. Stopping it here would have the
/// reader thread wait for its own exit.
fn settle(core: &BridgeCore, session_id: &str, identity: &LaunchIdentity) {
    with_asked(core, session_id, identity, |detached| {
        detached.settled.as_ref().map(|settled| settled.send(()))
    });
}

fn record_failure(core: &BridgeCore, session_id: &str, note: &HandoffNote, reason: &str) {
    if let Err(error) = note.record_failure(&core.db.lock().unwrap(), session_id, reason) {
        eprintln!("[switch_summary] {session_id}: {error}");
    }
}

/// A detached (or retired) reader has reached EOF. For the active launch that
/// means the provider died before its note. Either way the launch is
/// forgotten; the entry goes once nothing is left.
pub fn on_detached_reader_exit(
    core: &BridgeCore,
    session_id: &str,
    process_id: u32,
    provider_session_id: &str,
) {
    let identity = LaunchIdentity {
        process_id,
        provider_session_id: provider_session_id.to_owned(),
    };
    end(core, session_id, &identity, adapters::ShutdownReason::Failed, "the previous model's process exited");
    let mut map = core.detached_summaries.lock().unwrap();
    if let Some(detached) = map.get_mut(session_id) {
        detached.retired.retain(|retired| *retired != identity);
        if detached.is_spent() {
            map.remove(session_id);
        }
    }
}

/// Stop the active launch `identity` and retire it. A note that is still open
/// failed for `why`. Stopping closes its stdout; the reader hits EOF, still
/// recognises itself as detached, and forgets the launch on exit, never
/// running the live-session teardown that would stop the incoming model.
fn end(core: &BridgeCore, session_id: &str, identity: &LaunchIdentity, reason: adapters::ShutdownReason, why: &str) {
    let note = {
        let mut map = core.detached_summaries.lock().unwrap();
        let Some(detached) = map
            .get_mut(session_id)
            .filter(|detached| detached.is_active() && detached.launch == *identity)
        else {
            return;
        };
        detached.retire(reason);
        detached.note.take()
    };
    if let Some(note) = note {
        record_failure(core, session_id, &note, why);
    }
}

fn active_launch(core: &BridgeCore, session_id: &str) -> Option<LaunchIdentity> {
    core.detached_summaries
        .lock()
        .unwrap()
        .get(session_id)
        .filter(|detached| detached.is_active())
        .map(|detached| detached.launch.clone())
}

/// Stop a session's note with the session, or when its switch did not commit.
/// A no-op for a session with none.
pub fn stop_for_session(core: &BridgeCore, session_id: &str, reason: adapters::ShutdownReason) {
    if let Some(launch) = active_launch(core, session_id) {
        end(core, session_id, &launch, reason, &format!("stopped ({})", reason.as_str()));
    }
}

/// The chat is going back to a provider thread. If the process writing a note
/// still has that thread open, stop it: one thread has one process.
pub fn release_thread(core: &BridgeCore, session_id: &str, provider_session_id: &str) {
    core.session_context.lock().unwrap().projecting(session_id);
    if let Some(launch) = active_launch(core, session_id).filter(|launch| launch.provider_session_id == provider_session_id) {
        end(core, session_id, &launch, adapters::ShutdownReason::Replaced, "the chat went back to this model");
    }
}

/// Sessions with a note in flight, which a shutdown must stop in addition to
/// the adapter map.
pub fn detached_session_ids(core: &BridgeCore) -> Vec<String> {
    core.detached_summaries
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, detached)| detached.is_active())
        .map(|(session_id, _)| session_id.clone())
        .collect()
}

/// Whether a session currently has a live, not-yet-retired detached runtime.
pub fn is_detached(core: &BridgeCore, session_id: &str) -> bool {
    active_launch(core, session_id).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::BridgeError;
    use crate::{
        adapters::{AdapterRegistry, AdapterRuntime, HarnessAdapter, ShutdownReason},
        agent::NormalizedEvent,
        model::AdapterDescriptor,
        runtime::BridgeCore,
        store,
    };
    use serde_json::{json, Value};
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex as StdMutex,
    };

    /// An adapter whose `normalize` turns compact test markers into the frames
    /// a checkpoint turn produces: `{"assistant":"<json>"}`, `{"turn":"started"}`,
    /// `{"turn":"completed"}`.
    struct SummaryTestAdapter;
    impl HarnessAdapter for SummaryTestAdapter {
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
        fn descriptor(&self) -> AdapterDescriptor {
            AdapterDescriptor {
                sandbox_modes: crate::model::SandboxMode::ALL.to_vec(),
                id: "codex".into(),
                label: "Codex".into(),
                available: true,
                auth_state: crate::model::AuthState::Unknown,
                version: None,
                capabilities: Vec::new(),
                unavailable_kind: None,
                unavailable_reason: None,
                models: Vec::new(),
                default_model: None,
                model_catalog: crate::model::ModelCatalogDiagnostics::curated(),
            }
        }
        fn start(
            &self,
            _: crate::adapters::StartRequest<'_>,
        ) -> Result<crate::adapters::StartedAdapter, BridgeError> {
            Err(BridgeError::Adapter("test adapter cannot start".into()))
        }
        fn resume(
            &self,
            _: crate::adapters::ResumeRequest<'_>,
        ) -> Result<crate::adapters::StartedAdapter, BridgeError> {
            Err(BridgeError::Adapter("test adapter cannot resume".into()))
        }
        fn supports_native_resume(&self) -> bool {
            false
        }
        fn normalize(&self, value: &Value) -> Vec<NormalizedEvent> {
            if let Some(text) = value.get("assistant").and_then(Value::as_str) {
                return vec![NormalizedEvent {
                    kind: "message.completed".into(),
                    item_id: Some("m".into()),
                    role: Some("assistant".into()),
                    status: Some("completed".into()),
                    title: None,
                    text: Some(text.to_owned()),
                    data: json!({}),
                }];
            }
            if let Some(phase) = value.get("turn").and_then(Value::as_str) {
                return vec![NormalizedEvent {
                    kind: format!("turn.{phase}"),
                    item_id: None,
                    role: None,
                    status: Some("ok".into()),
                    title: None,
                    text: None,
                    data: json!({}),
                }];
            }
            Vec::new()
        }
    }

    #[derive(Default)]
    struct SummaryTestRuntime {
        sent: Arc<StdMutex<Vec<String>>>,
        stops: Arc<AtomicUsize>,
    }
    impl AdapterRuntime for SummaryTestRuntime {
        fn process_id(&self) -> u32 {
            4242
        }
        fn provider_session_id(&self) -> &str {
            "outgoing-thread"
        }
        fn current_turn(&self) -> Arc<std::sync::Mutex<Option<String>>> {
            Arc::new(std::sync::Mutex::new(None))
        }
        fn send_turn(&self, text: &str) -> Result<(), BridgeError> {
            self.sent.lock().unwrap().push(text.to_owned());
            Ok(())
        }
        fn interrupt(&self) -> Result<(), BridgeError> {
            Ok(())
        }
        fn respond(&self, _: Value, _: &str) -> Result<(), BridgeError> {
            Ok(())
        }
        fn read_usage(&self) -> Result<(), BridgeError> {
            Ok(())
        }
        fn stop(&mut self, _: ShutdownReason) {
            self.stops.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn core_with_session() -> Arc<BridgeCore> {
        let scratch = Box::leak(Box::new(tempfile::tempdir().unwrap()));
        let mut core = BridgeCore::for_tests(scratch.path());
        let mut registry = AdapterRegistry::empty();
        registry.register(Box::new(SummaryTestAdapter)).unwrap();
        core.adapter_registry = Arc::new(registry);
        let core = Arc::new(core);
        {
            let db = core.db.lock().unwrap();
            db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','D','/tmp/ss','now')", []).unwrap();
            db.execute("INSERT INTO workspaces(id,project_id,title,path,status,created_at) VALUES('w','p','T','/tmp/ss','idle','now')", []).unwrap();
            db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind) VALUES('s','w','codex','Chat','idle','estimated','direct')", []).unwrap();
        }
        core
    }

    fn insert_runtime(core: &Arc<BridgeCore>) -> (Arc<StdMutex<Vec<String>>>, Arc<AtomicUsize>) {
        let runtime = SummaryTestRuntime::default();
        let sent = runtime.sent.clone();
        let stops = runtime.stops.clone();
        core.adapters.lock().unwrap().insert("s".into(), Box::new(runtime));
        (sent, stops)
    }

    /// Detach the live runtime and ask it for its note, as a committed switch does.
    fn detach_and_ask(core: &Arc<BridgeCore>) {
        let note = HandoffNote::plan(&core.db.lock().unwrap(), "s").unwrap();
        assert!(detach(core, "s", note));
        let mut switch = NormalizedEvent::new("session.model_changed");
        switch.item_id = Some("model-change-1".into());
        let switch = store::session_event(&core.db.lock().unwrap(), "s", &switch, &json!({})).unwrap();
        ask(core, "s", &switch);
    }

    fn frame(core: &Arc<BridgeCore>, value: Value) {
        handle_detached_frame(core, "s", 4242, "outgoing-thread", &value);
    }

    fn note_reply() -> Value {
        json!({"assistant": json!({"summary":"what the old model knew","decisions":[],"filesTouched":[]}).to_string()})
    }

    fn outcomes(core: &Arc<BridgeCore>) -> Vec<(String, String)> {
        store::session_entries(&core.db.lock().unwrap(), "s")
            .unwrap()
            .into_iter()
            .filter(|entry| matches!(entry.kind.as_str(), "checkpoint" | "handoff.note_failed"))
            .map(|entry| {
                let said = entry.payload.get("summary").or(entry.payload.get("reason")).and_then(Value::as_str);
                (entry.kind.clone(), said.unwrap_or_default().to_owned())
            })
            .collect()
    }

    /// The waiter stops the process on its own thread once a note is settled.
    fn wait_until_stopped(core: &Arc<BridgeCore>) {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while is_detached(core, "s") {
            assert!(std::time::Instant::now() < deadline, "the settled process was never stopped");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn detach_moves_the_runtime_out_of_the_adapter_map_without_killing_its_reader() {
        let core = core_with_session();
        let (sent, stops) = insert_runtime(&core);
        detach_and_ask(&core);
        assert!(!core.adapters.lock().unwrap().contains_key("s"), "moved out of the adapter slot");
        assert!(is_detached(&core, "s"));
        assert!(is_detached_launch(&core, "s", 4242, "outgoing-thread"));
        assert!(!is_detached_launch(&core, "s", 1, "some-other-thread"));
        assert_eq!(sent.lock().unwrap().len(), 1, "asked once");
        assert_eq!(stops.load(Ordering::SeqCst), 0, "the runtime is kept alive, not stopped");
    }

    #[test]
    fn detach_reports_false_when_no_runtime_is_live() {
        let core = core_with_session();
        let note = HandoffNote::plan(&core.db.lock().unwrap(), "s").unwrap();
        assert!(!detach(&core, "s", note));
        assert!(!is_detached(&core, "s"));
    }

    #[test]
    fn a_note_is_stored_owed_to_the_running_thread_and_its_process_stopped() {
        let core = core_with_session();
        let (_sent, stops) = insert_runtime(&core);
        detach_and_ask(&core);
        core.db.lock().unwrap().execute("UPDATE sessions SET provider_session_id='incoming' WHERE id='s'", []).unwrap();
        frame(&core, note_reply());
        frame(&core, json!({"turn": "completed"}));
        wait_until_stopped(&core);
        assert_eq!(stops.load(Ordering::SeqCst), 1);
        assert_eq!(outcomes(&core), [("checkpoint".to_owned(), "what the old model knew".to_owned())]);
        let owed = core.session_context.lock().unwrap().pending("s").expect("the running thread is owed the note");
        assert!(owed.text().contains("what the old model knew"));
    }

    #[test]
    fn a_turn_without_a_reply_records_a_failure() {
        let core = core_with_session();
        insert_runtime(&core);
        detach_and_ask(&core);
        frame(&core, json!({"turn": "started"}));
        frame(&core, json!({"turn": "completed"}));
        wait_until_stopped(&core);
        assert_eq!(outcomes(&core), [("handoff.note_failed".to_owned(), "the previous model finished without a reply".to_owned())]);
    }

    #[test]
    fn the_detached_handler_never_touches_session_status_or_turn_state() {
        let core = core_with_session();
        insert_runtime(&core);
        detach_and_ask(&core);
        core.db.lock().unwrap().execute(
            "UPDATE sessions SET status='working', active_turn_id='new-model-turn' WHERE id='s'", [],
        ).unwrap();
        frame(&core, json!({"turn": "started"}));
        frame(&core, note_reply());
        frame(&core, json!({"turn": "completed"}));
        let (status, turn): (String, Option<String>) = core.db.lock().unwrap().query_row(
            "SELECT status, active_turn_id FROM sessions WHERE id='s'", [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!((status.as_str(), turn.as_deref()), ("working", Some("new-model-turn")));
    }

    #[test]
    fn a_retired_launch_stays_recognised_until_its_reader_exits_and_drops_frames() {
        let core = core_with_session();
        let (_sent, stops) = insert_runtime(&core);
        detach_and_ask(&core);
        stop_for_session(&core, "s", ShutdownReason::UserStopped);
        assert_eq!(stops.load(Ordering::SeqCst), 1);
        assert!(!is_detached(&core, "s"));
        assert!(detached_session_ids(&core).is_empty());
        assert!(
            is_detached_launch(&core, "s", 4242, "outgoing-thread"),
            "the retired launch still routes here, never to the live handler"
        );
        frame(&core, note_reply());
        frame(&core, json!({"turn": "completed"}));
        assert_eq!(
            outcomes(&core),
            [("handoff.note_failed".to_owned(), "stopped (user_stopped)".to_owned())],
            "one outcome, and a reply after it changes nothing"
        );
        on_detached_reader_exit(&core, "s", 4242, "outgoing-thread");
        assert!(!is_detached_launch(&core, "s", 4242, "outgoing-thread"));
        assert!(core.detached_summaries.lock().unwrap().get("s").is_none());
    }

    #[test]
    fn a_provider_crash_mid_note_records_the_failure_and_forgets_the_launch() {
        let core = core_with_session();
        let (_sent, stops) = insert_runtime(&core);
        detach_and_ask(&core);
        on_detached_reader_exit(&core, "s", 4242, "outgoing-thread");
        assert_eq!(stops.load(Ordering::SeqCst), 1, "the dead process is reaped");
        assert_eq!(outcomes(&core), [("handoff.note_failed".to_owned(), "the previous model's process exited".to_owned())]);
        assert!(core.detached_summaries.lock().unwrap().get("s").is_none());
    }

    #[test]
    fn stopping_the_incoming_runtime_leaves_the_note_alone() {
        let core = core_with_session();
        let (_sent, outgoing_stops) = insert_runtime(&core);
        detach_and_ask(&core);
        let (_sent, incoming_stops) = insert_runtime(&core);
        core.stop_session_adapter("s", ShutdownReason::Replaced);
        assert_eq!(incoming_stops.load(Ordering::SeqCst), 1);
        assert_eq!(outgoing_stops.load(Ordering::SeqCst), 0);
        assert!(is_detached(&core, "s"));
        frame(&core, note_reply());
        assert_eq!(outcomes(&core).len(), 1, "and the note still lands");
    }

    #[test]
    fn a_second_switch_replaces_the_first_note_and_keeps_its_launch_recognised() {
        let core = core_with_session();
        let (_sent, first_stops) = insert_runtime(&core);
        detach_and_ask(&core);
        insert_runtime(&core);
        detach_and_ask(&core);
        assert_eq!(first_stops.load(Ordering::SeqCst), 1);
        assert!(is_detached(&core, "s"), "the first note's waiter does not stop the second");
        assert_eq!(outcomes(&core), [("handoff.note_failed".to_owned(), "stopped (replaced)".to_owned())]);
        assert!(core.detached_summaries.lock().unwrap()["s"].retired.len() == 1);
    }

    #[test]
    fn an_invalid_reply_is_asked_again_and_the_second_reply_settles() {
        let core = core_with_session();
        let (sent, _stops) = insert_runtime(&core);
        detach_and_ask(&core);
        frame(&core, json!({"assistant": "sorry, no"}));
        frame(&core, json!({"turn": "completed"}));
        assert_eq!(sent.lock().unwrap().len(), 2);
        assert!(sent.lock().unwrap()[1].contains("could not be read as that object"));
        frame(&core, json!({"turn": "started"}));
        frame(&core, note_reply());
        assert_eq!(outcomes(&core).len(), 1);
        wait_until_stopped(&core);
    }
}
