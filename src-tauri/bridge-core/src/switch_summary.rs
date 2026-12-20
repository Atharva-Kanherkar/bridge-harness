use crate::{
    adapters,
    compaction_controller::{self, CheckpointOutcome, CompactionController},
    runtime::BridgeCore,
    sessions::SwitchSummaryRequest,
    store,
};
use rusqlite::params;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

#[derive(Debug, Clone, PartialEq, Eq)]
struct LaunchIdentity {
    process_id: u32,
    provider_session_id: String,
}

pub struct DetachedSummary {
    runtime: Option<Box<dyn adapters::AdapterRuntime>>,
    request: SwitchSummaryRequest,
    adapter_id: String,
    launch: LaunchIdentity,
    saw_reply: bool,
    retired: Vec<LaunchIdentity>,
}

impl DetachedSummary {
    fn is_active(&self) -> bool {
        self.runtime.is_some()
    }

    fn knows(&self, identity: &LaunchIdentity) -> bool {
        self.launch == *identity || self.retired.contains(identity)
    }

    fn retire(&mut self, reason: adapters::ShutdownReason) {
        if let Some(mut runtime) = self.runtime.take() {
            runtime.stop(reason);
            if !self.retired.contains(&self.launch) {
                self.retired.push(self.launch.clone());
            }
        }
    }

    fn is_spent(&self) -> bool {
        self.runtime.is_none() && self.retired.is_empty()
    }
}

pub fn detach(core: &BridgeCore, session_id: &str, request: SwitchSummaryRequest) -> bool {
    let Some(runtime) = core.adapters.lock().unwrap().remove(session_id) else {
        return false;
    };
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
    let mut retired = Vec::new();
    if let Some(mut previous) = map.remove(session_id) {
        previous.retire(adapters::ShutdownReason::Replaced);
        retired = previous.retired;
    }
    map.insert(
        session_id.to_owned(),
        DetachedSummary {
            runtime: Some(runtime),
            request,
            adapter_id,
            launch,
            saw_reply: false,
            retired,
        },
    );
    true
}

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

pub fn deliver_and_wait(core: Arc<BridgeCore>, session_id: String) {
    let request = {
        let map = core.detached_summaries.lock().unwrap();
        match map.get(&session_id) {
            Some(detached) => detached.request.clone(),
            None => return,
        }
    };
    let delivery = {
        let map = core.detached_summaries.lock().unwrap();
        map.get(&session_id)
            .and_then(|detached| detached.runtime.as_ref())
            .map(|runtime| runtime.send_turn(&request.prompt))
    };
    match delivery {
        Some(Ok(())) => {
            let _ = store::event(
                &core.db.lock().unwrap(),
                "compaction",
                "checkpoint.turn_started",
                &session_id,
                "Background model-switch summary turn started",
            );
        }
        Some(Err(error)) => {
            let _ = core.cancel_switch_summary(
                &session_id,
                &format!("model-switch summary could not be delivered: {error}"),
                0,
            );
            finish(&core, &session_id, adapters::ShutdownReason::Failed);
            return;
        }
        None => return,
    }

    let deadline = Instant::now()
        + Duration::from_secs(compaction_controller::CHECKPOINT_TIMEOUT_SECONDS.max(0) as u64);
    loop {
        match core.switch_summary_outcome(&request) {
            Ok(crate::sessions::SwitchSummaryOutcome::Summarised)
            | Ok(crate::sessions::SwitchSummaryOutcome::Failed) => break,
            Ok(crate::sessions::SwitchSummaryOutcome::Pending) => {}
            Err(_) => {
                let _ = core.cancel_switch_summary(
                    &session_id,
                    "model-switch summary wait failed after the switch; stored history carried",
                    1,
                );
                break;
            }
        }
        if Instant::now() >= deadline {
            let _ = core.cancel_switch_summary(
                &session_id,
                "model-switch summary timed out after the switch; stored history carried",
                1,
            );
            break;
        }
        std::thread::sleep(Duration::from_millis(300));
    }

    finish(&core, &session_id, adapters::ShutdownReason::Completed);
}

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
    let adapter_id = {
        let map = core.detached_summaries.lock().unwrap();
        match map.get(session_id) {
            Some(detached) if detached.is_active() && detached.launch == identity => {
                detached.adapter_id.clone()
            }
            _ => return,
        }
    };
    let events = core.adapter_registry.normalize(&adapter_id, value);
    for event in events {
        match event.kind.as_str() {
            "turn.started" => {
                if let Some(detached) = core.detached_summaries.lock().unwrap().get_mut(session_id) {
                    detached.saw_reply = false;
                }
            }
            "message.completed" if event.role.as_deref() == Some("assistant") => {
                if let Some(detached) = core.detached_summaries.lock().unwrap().get_mut(session_id) {
                    detached.saw_reply = true;
                }
                let output = event.text.as_deref().unwrap_or_default();
                let outcome = (|| {
                    let prepared = crate::repo_stamp::Prepared::for_session(&core.db, session_id)?;
                    let (db, prepared) = prepared.lock_current(&core.db, session_id)?;
                    let active = core.detached_summaries.lock().unwrap().get(session_id)
                        .is_some_and(|detached| detached.is_active() && detached.launch == identity);
                    if !active {
                        return Ok(CheckpointOutcome::NotPending);
                    }
                    CompactionController::handle_output_with_repository_state(
                        &db, session_id, output, Some(prepared.value()),
                    )
                })();
                if let Ok(CheckpointOutcome::Repair { prompt }) = outcome {
                    resend(core, session_id, &prompt);
                }
            }
            "turn.completed" => {
                let saw_reply = core
                    .detached_summaries
                    .lock()
                    .unwrap()
                    .get(session_id)
                    .map(|detached| detached.saw_reply)
                    .unwrap_or(true);
                if saw_reply {
                    continue;
                }
                let db = core.db.lock().unwrap();
                if let Ok(Some(pending)) = CompactionController::pending(&db, session_id) {
                    if pending.background {
                        let _ = CompactionController::record_failure(
                            &db,
                            session_id,
                            "checkpoint turn completed without an assistant response",
                            pending.attempt,
                        );
                    }
                }
            }
            _ => {}
        }
    }
}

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
    let crashed_active = {
        let mut map = core.detached_summaries.lock().unwrap();
        let Some(detached) = map.get_mut(session_id) else {
            return;
        };
        let crashed = detached.is_active() && detached.launch == identity;
        if crashed {
            detached.retire(adapters::ShutdownReason::Failed);
        }
        detached.retired.retain(|retired| *retired != identity);
        if detached.is_spent() {
            map.remove(session_id);
        }
        crashed
    };
    if crashed_active {
        let db = core.db.lock().unwrap();
        if let Ok(Some(pending)) = CompactionController::pending(&db, session_id) {
            if pending.background {
                let _ = CompactionController::record_failure(
                    &db,
                    session_id,
                    "checkpoint turn ended because the adapter exited",
                    pending.attempt,
                );
            }
        }
    }
}

fn resend(core: &BridgeCore, session_id: &str, prompt: &str) {
    let map = core.detached_summaries.lock().unwrap();
    if let Some(runtime) = map
        .get(session_id)
        .and_then(|detached| detached.runtime.as_ref())
    {
        let _ = runtime.send_turn(prompt);
    }
}

fn finish(core: &BridgeCore, session_id: &str, reason: adapters::ShutdownReason) {
    let mut map = core.detached_summaries.lock().unwrap();
    if let Some(detached) = map.get_mut(session_id) {
        detached.retire(reason);
        if detached.is_spent() {
            map.remove(session_id);
        }
    }
}

pub fn abort(core: &BridgeCore, session_id: &str) {
    finish(core, session_id, adapters::ShutdownReason::Replaced);
}

pub fn stop_for_session(core: &BridgeCore, session_id: &str, reason: adapters::ShutdownReason) {
    if !is_detached(core, session_id) {
        return;
    }
    {
        let db = core.db.lock().unwrap();
        if let Ok(Some(pending)) = CompactionController::pending(&db, session_id) {
            if pending.background {
                let _ = CompactionController::record_failure(
                    &db,
                    session_id,
                    &format!(
                        "model-switch summary stopped ({}); stored history carried",
                        reason.as_str()
                    ),
                    pending.attempt,
                );
            }
        }
    }
    finish(core, session_id, reason);
}

pub fn detached_session_ids(core: &BridgeCore) -> Vec<String> {
    core.detached_summaries
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, detached)| detached.is_active())
        .map(|(session_id, _)| session_id.clone())
        .collect()
}

pub fn is_detached(core: &BridgeCore, session_id: &str) -> bool {
    core.detached_summaries
        .lock()
        .unwrap()
        .get(session_id)
        .is_some_and(DetachedSummary::is_active)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::BridgeError;
    use crate::{
        adapters::{AdapterRegistry, AdapterRuntime, HarnessAdapter, ShutdownReason},
        agent::NormalizedEvent,
        compaction_controller::{CompactionController, CompactionReason},
        model::AdapterDescriptor,
        runtime::BridgeCore,
        session_forest::{EntryKind, SessionForest},
        store,
    };
    use serde_json::{json, Value};
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex as StdMutex,
    };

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

    fn background_request(core: &Arc<BridgeCore>) -> SwitchSummaryRequest {
        let db = core.db.lock().unwrap();
        let prompt = CompactionController::begin_background(&db, "s", CompactionReason::BeforeDowngrade, 100)
            .unwrap().prompt()
            .unwrap();
        let after: i64 = db
            .query_row(
                "SELECT COALESCE(MAX(sequence),0) FROM session_entries WHERE session_id='s' AND kind='compaction.requested'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        SwitchSummaryRequest { session_id: "s".into(), prompt, after_sequence: after }
    }

    fn valid_checkpoint(core: &Arc<BridgeCore>) -> String {
        let db = core.db.lock().unwrap();
        let pending = CompactionController::pending(&db, "s").unwrap().unwrap();
        json!({
            "schemaVersion":1,"summary":"what the old model knew","decisions":[],"filesTouched":[],
            "sourceAgent":"s","firstRetainedEntryId":pending.first_retained_entry_id,
            "tokensBefore":pending.tokens_before,"reason":pending.reason.as_str()
        })
        .to_string()
    }

    #[test]
    fn detach_moves_the_runtime_out_of_the_adapter_map_without_killing_its_reader() {
        let core = core_with_session();
        let (_sent, stops) = insert_runtime(&core);
        let request = background_request(&core);
        assert!(detach(&core, "s", request));
        assert!(!core.adapters.lock().unwrap().contains_key("s"), "moved out of the adapter slot");
        assert!(is_detached(&core, "s"));
        assert!(is_detached_launch(&core, "s", 4242, "outgoing-thread"));
        assert!(!is_detached_launch(&core, "s", 1, "some-other-thread"));
        assert_eq!(stops.load(Ordering::SeqCst), 0, "the runtime is kept alive, not stopped");
    }

    #[test]
    fn detach_reports_false_when_no_runtime_is_live() {
        let core = core_with_session();
        let request = background_request(&core);
        assert!(!detach(&core, "s", request));
        assert!(!is_detached(&core, "s"));
    }

    #[test]
    fn a_valid_reply_through_the_detached_handler_completes_the_request() {
        let core = core_with_session();
        let (_sent, _stops) = insert_runtime(&core);
        let request = background_request(&core);
        detach(&core, "s", request);
        let checkpoint = valid_checkpoint(&core);
        handle_detached_frame(&core, "s", 4242, "outgoing-thread", &json!({"assistant": checkpoint}));
        let db = core.db.lock().unwrap();
        assert!(CompactionController::pending(&db, "s").unwrap().is_none(), "the request settled");
        let entries = store::session_entries(&db, "s").unwrap();
        assert_eq!(entries.iter().filter(|entry| entry.kind == "checkpoint").count(), 1);
        assert!(!entries.iter().any(|entry| entry.kind == "compaction"), "no boundary");
        assert!(!entries.iter().any(|entry| entry.kind == "branch.summary"), "no retained marker");
    }

    #[test]
    fn a_turn_without_a_reply_records_a_failure() {
        let core = core_with_session();
        let (_sent, _stops) = insert_runtime(&core);
        let request = background_request(&core);
        detach(&core, "s", request);
        handle_detached_frame(&core, "s", 4242, "outgoing-thread", &json!({"turn": "started"}));
        handle_detached_frame(&core, "s", 4242, "outgoing-thread", &json!({"turn": "completed"}));
        let db = core.db.lock().unwrap();
        assert!(CompactionController::pending(&db, "s").unwrap().is_none());
        let entries = store::session_entries(&db, "s").unwrap();
        assert!(entries.iter().any(|entry| entry.kind == "compaction.failed"));
    }

    #[test]
    fn the_detached_handler_never_touches_session_status_or_turn_state() {
        let core = core_with_session();
        let (_sent, _stops) = insert_runtime(&core);
        core.db.lock().unwrap().execute(
            "UPDATE sessions SET status='working', active_turn_id='new-model-turn' WHERE id='s'",
            [],
        ).unwrap();
        let request = background_request(&core);
        detach(&core, "s", request);
        handle_detached_frame(&core, "s", 4242, "outgoing-thread", &json!({"turn": "started"}));
        let checkpoint = valid_checkpoint(&core);
        handle_detached_frame(&core, "s", 4242, "outgoing-thread", &json!({"assistant": checkpoint}));
        handle_detached_frame(&core, "s", 4242, "outgoing-thread", &json!({"turn": "completed"}));
        let (status, turn): (String, Option<String>) = core.db.lock().unwrap().query_row(
            "SELECT status, active_turn_id FROM sessions WHERE id='s'", [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!(status, "working", "the incoming model's status is untouched");
        assert_eq!(turn.as_deref(), Some("new-model-turn"), "the incoming model's turn is untouched");
    }

    #[test]
    fn a_retired_launch_stays_recognised_until_its_reader_exits_and_drops_frames() {
        let core = core_with_session();
        let (_sent, stops) = insert_runtime(&core);
        let request = background_request(&core);
        detach(&core, "s", request);
        abort(&core, "s");
        assert_eq!(stops.load(Ordering::SeqCst), 1);
        assert!(!is_detached(&core, "s"), "no summary is in flight any more");
        assert!(
            is_detached_launch(&core, "s", 4242, "outgoing-thread"),
            "the retired launch still routes here, never to the live handler"
        );
        core.db.lock().unwrap().execute(
            "UPDATE sessions SET status='working', active_turn_id='new-turn' WHERE id='s'", [],
        ).unwrap();
        let checkpoint = valid_checkpoint(&core);
        handle_detached_frame(&core, "s", 4242, "outgoing-thread", &json!({"assistant": checkpoint}));
        handle_detached_frame(&core, "s", 4242, "outgoing-thread", &json!({"turn": "completed"}));
        let (status, turn): (String, Option<String>) = core.db.lock().unwrap().query_row(
            "SELECT status, active_turn_id FROM sessions WHERE id='s'", [], |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!((status.as_str(), turn.as_deref()), ("working", Some("new-turn")));
        assert!(
            CompactionController::pending(&core.db.lock().unwrap(), "s").unwrap().is_some(),
            "a retired launch's reply does not settle anything"
        );
        on_detached_reader_exit(&core, "s", 4242, "outgoing-thread");
        assert!(!is_detached_launch(&core, "s", 4242, "outgoing-thread"));
        assert!(core.detached_summaries.lock().unwrap().get("s").is_none());
    }

    #[test]
    fn a_provider_crash_mid_summary_records_the_failure_and_forgets_the_launch() {
        let core = core_with_session();
        let (_sent, stops) = insert_runtime(&core);
        let request = background_request(&core);
        detach(&core, "s", request);
        on_detached_reader_exit(&core, "s", 4242, "outgoing-thread");
        assert_eq!(stops.load(Ordering::SeqCst), 1, "the dead process is reaped");
        let db = core.db.lock().unwrap();
        assert!(CompactionController::pending(&db, "s").unwrap().is_none());
        let entries = store::session_entries(&db, "s").unwrap();
        let failure = entries.iter().find(|entry| entry.kind == "compaction.failed").unwrap();
        assert!(failure.payload["reason"].as_str().unwrap().contains("adapter exited"));
        drop(db);
        assert!(core.detached_summaries.lock().unwrap().get("s").is_none());
    }

    #[test]
    fn stopping_the_session_tears_down_a_detached_summary() {
        let core = core_with_session();
        let (_sent, stops) = insert_runtime(&core);
        let request = background_request(&core);
        detach(&core, "s", request);
        assert_eq!(detached_session_ids(&core), vec!["s".to_owned()]);
        core.stop_session_adapter("s", ShutdownReason::UserStopped);
        assert_eq!(stops.load(Ordering::SeqCst), 1, "the outgoing provider is stopped with the session");
        assert!(!is_detached(&core, "s"));
        assert!(detached_session_ids(&core).is_empty());
        let db = core.db.lock().unwrap();
        assert!(CompactionController::pending(&db, "s").unwrap().is_none(), "the request is cancelled");
        let entries = store::session_entries(&db, "s").unwrap();
        assert!(entries.iter().any(|entry| entry.kind == "compaction.failed"
            && entry.payload["reason"].as_str().unwrap().contains("user_stopped")));
    }

    #[test]
    fn a_new_detach_carries_the_previous_retired_launch() {
        let core = core_with_session();
        let (_sent, _stops) = insert_runtime(&core);
        let request = background_request(&core);
        detach(&core, "s", request);
        abort(&core, "s");
        core.cancel_switch_summary("s", "test", 1).unwrap();
        let (_sent2, _stops2) = insert_runtime(&core);
        let request2 = background_request(&core);
        detach(&core, "s", request2);
        assert!(is_detached(&core, "s"));
        assert!(is_detached_launch(&core, "s", 4242, "outgoing-thread"));
    }

    #[test]
    fn an_invalid_reply_repairs_then_the_repair_reply_settles() {
        let core = core_with_session();
        let (sent, _stops) = insert_runtime(&core);
        SessionForest::new(&core.db.lock().unwrap())
            .append("s", EntryKind::WorkerResult, json!({"status":"completed","summary":"x","decisions":["Keep it"],"filesChanged":[]}))
            .unwrap();
        let request = background_request(&core);
        detach(&core, "s", request);
        handle_detached_frame(&core, "s", 4242, "outgoing-thread", &json!({"assistant": "sorry, no"}));
        assert_eq!(sent.lock().unwrap().len(), 1, "a repair prompt was resent");
        assert!(
            sent.lock().unwrap()[0].contains("could not be read as that object"),
            "the resend is a repair prompt"
        );
        assert!(sent.lock().unwrap()[0].contains("Keep it"), "the repair names the evidence");
        let repaired = json!({
            "summary":"done","decisions":["Keep it"],"filesTouched":[]
        }).to_string();
        handle_detached_frame(&core, "s", 4242, "outgoing-thread", &json!({"assistant": repaired}));
        assert!(CompactionController::pending(&core.db.lock().unwrap(), "s").unwrap().is_none());
    }
}
