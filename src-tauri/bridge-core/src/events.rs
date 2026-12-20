use crate::model::AgentEvent;
use bridge_protocol::notifications::NotificationName;
use serde_json::Value;
use std::sync::{Arc, Mutex};
use tokio::sync::broadcast;

const EVENT_BUS_CAPACITY: usize = 1024;

#[derive(Debug, Clone)]
pub enum CoreEvent {
    StateChanged,
    AdaptersChanged,
    Agent(AgentEvent),
    LearningJobChanged(Value),
    MemoryChanged { scope_key: String },
    SessionOutput { session_id: String, terminal_id: String, data: String },
    TerminalFrame(bridge_protocol::messages::TerminalFrame),
    TerminalExited { session_id: String, terminal_id: String },
    TerminalChanged { session_id: String, terminal_id: String },
    AccountUsage {
        provider: String,
        rate_limits: Value,
    },
    VoiceTranscript(bridge_protocol::messages::VoiceTranscriptEvent),
    ManagedAgentChanged { agent_id: String },
    SessionStartup {
        session_id: String,
        phase: crate::adapters::StartupPhase,
    },
    GithubChecksChanged { workspace_id: String, number: u64 },
    GithubCiFinished {
        workspace_id: String,
        number: u64,
        head_branch: String,
        title: String,
        failed: u32,
        total: u32,
    },
    GithubSessionPrsChanged { session_id: String },
    OutgoingChanged { session_id: String, id: String },
    ConnectorItemArrived {
        family: String,
        item_key: String,
        headline: String,
        channel_label: String,
        author: String,
    },
    ConnectorCardReady {
        family: String,
        item_key: String,
        headline: String,
        harness_rendered: bool,
    },
    ConnectorItemResolved { family: String, item_key: String, succeeded: bool },
    ConnectorInboxChanged { family: String },
    NotesPageChanged(bridge_protocol::messages::NotePageChanged),
    NotesPassProgress(bridge_protocol::messages::NotePassProgress),
    NotesPresenceChanged(bridge_protocol::messages::NotePresenceChanged),
    NotesCommentsChanged(bridge_protocol::messages::NoteCommentsChanged),
    ArtifactsChanged(bridge_protocol::messages::ArtifactsChanged),
    ImportProgress(bridge_protocol::messages::ImportJob),
    TrailsChanged(bridge_protocol::messages::TrailsChanged),
    FactoryRunChanged(bridge_protocol::messages::FactoryRunChanged),
    FactoryDecisionCreated(bridge_protocol::messages::FactoryDecisionCreated),
    AttentionChanged,
    AppsChanged,
    ChatLayoutChanged,
    ProjectLayoutChanged,
    AppPreferencesChanged,
    AccountChanged,
    SyncChanged,
    WorkflowsChanged { workflow_id: String },
    WorkflowRunChanged { run: bridge_protocol::messages::WorkflowRun },
    ReviewJobUpdated { job: bridge_protocol::messages::ReviewJob },
    ReviewActivity { job_id: String, entry: bridge_protocol::messages::ReviewActivityEntry },
    BenchProgress { progress: bridge_protocol::messages::BenchProgress },
}

impl CoreEvent {
    pub fn kind(&self) -> NotificationName {
        match self {
            CoreEvent::StateChanged => NotificationName::StateChanged,
            CoreEvent::AdaptersChanged => NotificationName::AdaptersChanged,
            CoreEvent::Agent(_) => NotificationName::AgentEvent,
            CoreEvent::LearningJobChanged(_) => NotificationName::LearningJobChanged,
            CoreEvent::MemoryChanged { .. } => NotificationName::MemoryChanged,
            CoreEvent::SessionOutput { .. } => NotificationName::SessionOutput,
            CoreEvent::TerminalFrame(_) => NotificationName::TerminalFrame,
            CoreEvent::TerminalExited { .. } => NotificationName::TerminalExited,
            CoreEvent::TerminalChanged { .. } => NotificationName::TerminalChanged,
            CoreEvent::AccountUsage { .. } => NotificationName::AccountUsage,
            CoreEvent::VoiceTranscript(_) => NotificationName::VoiceTranscript,
            CoreEvent::ManagedAgentChanged { .. } => NotificationName::ManagedAgentChanged,
            CoreEvent::SessionStartup { .. } => NotificationName::SessionStartup,
            CoreEvent::GithubChecksChanged { .. } => NotificationName::GithubChecksChanged,
            CoreEvent::GithubCiFinished { .. } => NotificationName::GithubCiFinished,
            CoreEvent::GithubSessionPrsChanged { .. } => NotificationName::GithubSessionPrsChanged,
            CoreEvent::OutgoingChanged { .. } => NotificationName::OutgoingChanged,
            CoreEvent::ConnectorItemArrived { .. } => NotificationName::ConnectorItemArrived,
            CoreEvent::ConnectorCardReady { .. } => NotificationName::ConnectorCardReady,
            CoreEvent::ConnectorItemResolved { .. } => NotificationName::ConnectorItemResolved,
            CoreEvent::ConnectorInboxChanged { .. } => NotificationName::ConnectorInboxChanged,
            CoreEvent::NotesPageChanged(_) => NotificationName::NotesPageChanged,
            CoreEvent::NotesPassProgress(_) => NotificationName::NotesPassProgress,
            CoreEvent::NotesPresenceChanged(_) => NotificationName::NotesPresenceChanged,
            CoreEvent::NotesCommentsChanged(_) => NotificationName::NotesCommentsChanged,
            CoreEvent::ArtifactsChanged(_) => NotificationName::ArtifactsChanged,
            CoreEvent::ImportProgress(_) => NotificationName::ImportProgress,
            CoreEvent::TrailsChanged(_) => NotificationName::TrailsChanged,
            CoreEvent::FactoryRunChanged(_) => NotificationName::FactoryRunChanged,
            CoreEvent::FactoryDecisionCreated(_) => NotificationName::FactoryDecisionCreated,
            CoreEvent::AttentionChanged => NotificationName::AttentionChanged,
            CoreEvent::AppsChanged => NotificationName::AppsChanged,
            CoreEvent::ChatLayoutChanged => NotificationName::ChatLayoutChanged,
            CoreEvent::ProjectLayoutChanged => NotificationName::ProjectLayoutChanged,
            CoreEvent::AppPreferencesChanged => NotificationName::AppPreferencesChanged,
            CoreEvent::AccountChanged => NotificationName::AccountChanged,
            CoreEvent::SyncChanged => NotificationName::SyncChanged,
            CoreEvent::WorkflowsChanged { .. } => NotificationName::WorkflowsChanged,
            CoreEvent::WorkflowRunChanged { .. } => NotificationName::WorkflowRunChanged,
            CoreEvent::ReviewJobUpdated { .. } => NotificationName::ReviewJobUpdated,
            CoreEvent::ReviewActivity { .. } => NotificationName::ReviewActivity,
            CoreEvent::BenchProgress { .. } => NotificationName::BenchProgress,
        }
    }

    pub fn payload(&self) -> Value {
        match self {
            CoreEvent::StateChanged | CoreEvent::AdaptersChanged | CoreEvent::AttentionChanged | CoreEvent::AppsChanged | CoreEvent::ChatLayoutChanged | CoreEvent::ProjectLayoutChanged | CoreEvent::AppPreferencesChanged | CoreEvent::AccountChanged | CoreEvent::SyncChanged => Value::Null,
            CoreEvent::Agent(event) => serde_json::to_value(event).expect("agent event serializes"),
            CoreEvent::LearningJobChanged(payload) => payload.clone(),
            CoreEvent::MemoryChanged { scope_key } => serde_json::json!({
                "scopeKey": scope_key,
            }),
            CoreEvent::TerminalFrame(frame) => serde_json::to_value(frame).expect("terminal frame serializes"),
            CoreEvent::SessionOutput { session_id, terminal_id, data } => serde_json::json!({
                "sessionId": session_id,
                "terminalId": terminal_id,
                "data": data,
            }),
            CoreEvent::TerminalExited { session_id, terminal_id }
            | CoreEvent::TerminalChanged { session_id, terminal_id } => serde_json::json!({
                "sessionId": session_id,
                "terminalId": terminal_id,
            }),
            CoreEvent::ManagedAgentChanged { agent_id } => serde_json::json!({
                "agentId": agent_id,
            }),
            CoreEvent::SessionStartup { session_id, phase } => serde_json::json!({
                "sessionId": session_id,
                "phase": phase.as_str(),
            }),
            CoreEvent::AccountUsage {
                provider,
                rate_limits,
            } => serde_json::json!({
                "provider": provider,
                "rateLimits": rate_limits,
            }),
            CoreEvent::VoiceTranscript(event) => serde_json::to_value(event).expect("voice transcript serializes"),
            CoreEvent::GithubChecksChanged { workspace_id, number } => serde_json::json!({
                "workspaceId": workspace_id, "number": number,
            }),
            CoreEvent::GithubCiFinished { workspace_id, number, head_branch, title, failed, total } => serde_json::json!({
                "workspaceId": workspace_id, "number": number, "headBranch": head_branch,
                "title": title, "failed": failed, "total": total,
            }),
            CoreEvent::GithubSessionPrsChanged { session_id } => serde_json::json!({
                "sessionId": session_id,
            }),
            CoreEvent::OutgoingChanged { session_id, id } => serde_json::json!({
                "sessionId": session_id, "id": id,
            }),
            CoreEvent::ConnectorItemArrived { family, item_key, headline, channel_label, author } => serde_json::json!({
                "family": family, "itemKey": item_key, "headline": headline,
                "channelLabel": channel_label, "author": author,
            }),
            CoreEvent::ConnectorCardReady { family, item_key, headline, harness_rendered } => serde_json::json!({
                "family": family, "itemKey": item_key, "headline": headline,
                "harnessRendered": harness_rendered,
            }),
            CoreEvent::ConnectorItemResolved { family, item_key, succeeded } => serde_json::json!({
                "family": family, "itemKey": item_key, "succeeded": succeeded,
            }),
            CoreEvent::ConnectorInboxChanged { family } => serde_json::json!({ "family": family }),
            CoreEvent::NotesPageChanged(change) => serde_json::to_value(change).expect("page change serializes"),
            CoreEvent::NotesPassProgress(progress) => serde_json::to_value(progress).expect("pass progress serializes"),
            CoreEvent::NotesPresenceChanged(presence) => serde_json::to_value(presence).unwrap_or(serde_json::Value::Null),
            CoreEvent::NotesCommentsChanged(changed) => serde_json::to_value(changed).unwrap_or(serde_json::Value::Null),
            CoreEvent::ArtifactsChanged(changed) => serde_json::to_value(changed).unwrap_or(serde_json::Value::Null),
            CoreEvent::ImportProgress(job) => serde_json::to_value(job).unwrap_or(serde_json::Value::Null),
            CoreEvent::TrailsChanged(changed) => serde_json::to_value(changed).expect("trails change serializes"),
            CoreEvent::FactoryRunChanged(changed) => serde_json::to_value(changed).unwrap_or(serde_json::Value::Null),
            CoreEvent::FactoryDecisionCreated(created) => serde_json::to_value(created).unwrap_or(serde_json::Value::Null),
            CoreEvent::WorkflowsChanged { workflow_id } => serde_json::json!({ "workflowId": workflow_id }),
            CoreEvent::WorkflowRunChanged { run } => serde_json::json!({ "run": run }),
            CoreEvent::ReviewJobUpdated { job } => serde_json::json!({ "job": job }),
            CoreEvent::ReviewActivity { job_id, entry } => serde_json::json!({ "jobId": job_id, "entry": entry }),
            CoreEvent::BenchProgress { progress } => serde_json::to_value(progress).unwrap_or(serde_json::Value::Null),
        }
    }

    pub fn durable_cursor(&self) -> Option<i64> {
        match self {
            CoreEvent::Agent(event) if event.sequence > 0 => Some(event.sequence),
            _ => None,
        }
    }
}

#[derive(Default)]
struct ReconciliationState {
    state_changed: bool,
    adapters_changed: bool,
    learning_job_changed: Option<Value>,
    managed_agents_changed: std::collections::BTreeSet<String>,
    memory_scopes_changed: std::collections::BTreeSet<String>,
    attention_changed: bool,
    apps_changed: bool,
    chat_layout_changed: bool,
    project_layout_changed: bool,
    app_preferences_changed: bool,
    account_changed: bool,
    sync_changed: bool,
    workflows_changed: std::collections::BTreeSet<String>,
    workflow_runs_changed: std::collections::BTreeMap<String, bridge_protocol::messages::WorkflowRun>,
    review_jobs_changed: std::collections::BTreeMap<String, bridge_protocol::messages::ReviewJob>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReceiveError {
    Lagged(u64),
    Closed,
}

pub struct EventReceiver {
    receiver: broadcast::Receiver<CoreEvent>,
    reconciliation: Arc<Mutex<ReconciliationState>>,
}

impl EventReceiver {
    pub fn blocking_recv(&mut self) -> Result<CoreEvent, ReceiveError> {
        self.receiver.blocking_recv().map_err(|error| match error {
            broadcast::error::RecvError::Lagged(missed) => ReceiveError::Lagged(missed),
            broadcast::error::RecvError::Closed => ReceiveError::Closed,
        })
    }

    pub fn reconciliation_events(&self) -> Vec<CoreEvent> {
        let state = self.reconciliation.lock().unwrap();
        let mut events = Vec::new();
        if state.state_changed {
            events.push(CoreEvent::StateChanged);
        }
        if state.adapters_changed {
            events.push(CoreEvent::AdaptersChanged);
        }
        if let Some(payload) = &state.learning_job_changed {
            events.push(CoreEvent::LearningJobChanged(payload.clone()));
        }
        for agent_id in &state.managed_agents_changed {
            events.push(CoreEvent::ManagedAgentChanged {
                agent_id: agent_id.clone(),
            });
        }
        for scope_key in &state.memory_scopes_changed {
            events.push(CoreEvent::MemoryChanged {
                scope_key: scope_key.clone(),
            });
        }
        for workflow_id in &state.workflows_changed {
            events.push(CoreEvent::WorkflowsChanged {
                workflow_id: workflow_id.clone(),
            });
        }
        for run in state.workflow_runs_changed.values() {
            events.push(CoreEvent::WorkflowRunChanged { run: run.clone() });
        }
        for job in state.review_jobs_changed.values() {
            events.push(CoreEvent::ReviewJobUpdated { job: job.clone() });
        }
        if state.attention_changed {
            events.push(CoreEvent::AttentionChanged);
        }
        if state.apps_changed {
            events.push(CoreEvent::AppsChanged);
        }
        if state.chat_layout_changed {
            events.push(CoreEvent::ChatLayoutChanged);
        }
        if state.project_layout_changed {
            events.push(CoreEvent::ProjectLayoutChanged);
        }
        if state.app_preferences_changed {
            events.push(CoreEvent::AppPreferencesChanged);
        }
        if state.account_changed {
            events.push(CoreEvent::AccountChanged);
        }
        if state.sync_changed {
            events.push(CoreEvent::SyncChanged);
        }
        events
    }

    pub fn drain_pending(&mut self) -> bool {
        let mut moved = false;
        loop {
            match self.receiver.try_recv() {
                Ok(_) | Err(broadcast::error::TryRecvError::Lagged(_)) => moved = true,
                Err(_) => return moved,
            }
        }
    }

    pub fn try_next(&mut self) -> Result<CoreEvent, bool> {
        match self.receiver.try_recv() {
            Ok(event) => Ok(event),
            Err(broadcast::error::TryRecvError::Lagged(_)) => Err(true),
            Err(_) => Err(false),
        }
    }

    pub fn poll(&mut self) -> Result<Option<CoreEvent>, ReceiveError> {
        match self.receiver.try_recv() {
            Ok(event) => Ok(Some(event)),
            Err(broadcast::error::TryRecvError::Empty) => Ok(None),
            Err(broadcast::error::TryRecvError::Lagged(missed)) => Err(ReceiveError::Lagged(missed)),
            Err(broadcast::error::TryRecvError::Closed) => Err(ReceiveError::Closed),
        }
    }

    #[cfg(test)]
    pub(crate) fn try_recv(&mut self) -> Result<CoreEvent, broadcast::error::TryRecvError> {
        self.receiver.try_recv()
    }
}

#[derive(Clone)]
pub struct EventBus {
    sender: broadcast::Sender<CoreEvent>,
    reconciliation: Arc<Mutex<ReconciliationState>>,
    trails_generation: Arc<std::sync::atomic::AtomicU64>,
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new()
    }
}

impl EventBus {
    pub fn new() -> Self {
        let (sender, _) = broadcast::channel(EVENT_BUS_CAPACITY);
        Self {
            sender,
            reconciliation: Arc::new(Mutex::new(ReconciliationState::default())),
            trails_generation: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        }
    }

    pub fn trails_generation(&self) -> u64 {
        self.trails_generation.load(std::sync::atomic::Ordering::Acquire)
    }

    pub fn subscribe(&self) -> EventReceiver {
        EventReceiver {
            receiver: self.sender.subscribe(),
            reconciliation: self.reconciliation.clone(),
        }
    }

    pub fn publish(&self, event: CoreEvent) {
        let moves_attention = matches!(
            &event,
            CoreEvent::Agent(agent) if agent.sequence > 0 && crate::attention::is_trigger(&agent.kind, agent.status.as_deref())
        );
        let moves_badges = matches!(
            &event,
            CoreEvent::MemoryChanged { .. } | CoreEvent::WorkflowRunChanged { .. } | CoreEvent::TrailsChanged(_)
        );
        if matches!(&event, CoreEvent::TrailsChanged(_)) {
            self.trails_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        }
        {
            let mut state = self.reconciliation.lock().unwrap();
            match &event {
                CoreEvent::StateChanged => state.state_changed = true,
                CoreEvent::AdaptersChanged => state.adapters_changed = true,
                CoreEvent::LearningJobChanged(payload) => {
                    state.learning_job_changed = Some(payload.clone())
                }
                CoreEvent::ManagedAgentChanged { agent_id } => {
                    state.managed_agents_changed.insert(agent_id.clone());
                }
                CoreEvent::MemoryChanged { scope_key } => {
                    state.memory_scopes_changed.insert(scope_key.clone());
                }
                CoreEvent::AttentionChanged => state.attention_changed = true,
                CoreEvent::AppsChanged => state.apps_changed = true,
                CoreEvent::ChatLayoutChanged => state.chat_layout_changed = true,
                CoreEvent::ProjectLayoutChanged => state.project_layout_changed = true,
                CoreEvent::AppPreferencesChanged => state.app_preferences_changed = true,
                CoreEvent::AccountChanged => state.account_changed = true,
                CoreEvent::SyncChanged => state.sync_changed = true,
                CoreEvent::WorkflowsChanged { workflow_id } => {
                    state.workflows_changed.insert(workflow_id.clone());
                }
                CoreEvent::WorkflowRunChanged { run } => {
                    state.workflow_runs_changed.insert(run.id.clone(), run.clone());
                }
                CoreEvent::ReviewJobUpdated { job } => {
                    state.review_jobs_changed.insert(job.id.clone(), job.clone());
                }
                CoreEvent::ReviewActivity { .. }
                | CoreEvent::BenchProgress { .. }
                | CoreEvent::Agent(_)
                | CoreEvent::SessionOutput { .. }
                | CoreEvent::TerminalFrame(_)
                | CoreEvent::TerminalExited { .. }
                | CoreEvent::TerminalChanged { .. }
                | CoreEvent::AccountUsage { .. }
                | CoreEvent::VoiceTranscript(_)
                | CoreEvent::SessionStartup { .. } => {}
                | CoreEvent::GithubChecksChanged { .. }
                | CoreEvent::GithubCiFinished { .. }
                | CoreEvent::GithubSessionPrsChanged { .. }
                | CoreEvent::OutgoingChanged { .. }
                | CoreEvent::ConnectorItemArrived { .. }
                | CoreEvent::ConnectorCardReady { .. }
                | CoreEvent::ConnectorItemResolved { .. }
                | CoreEvent::ConnectorInboxChanged { .. }
                | CoreEvent::NotesPageChanged(_)
                | CoreEvent::NotesPassProgress(_)
                | CoreEvent::NotesPresenceChanged(_)
                | CoreEvent::NotesCommentsChanged(_)
                | CoreEvent::ArtifactsChanged(_)
                | CoreEvent::ImportProgress(_)
                | CoreEvent::TrailsChanged(_)
                | CoreEvent::FactoryRunChanged(_)
                | CoreEvent::FactoryDecisionCreated(_) => {}
            }
            if moves_attention {
                state.attention_changed = true;
            }
            if moves_badges {
                state.apps_changed = true;
            }
        }
        let _ = self.sender.send(event);
        if moves_attention {
            let _ = self.sender.send(CoreEvent::AttentionChanged);
        }
        if moves_badges {
            drop(self.sender.send(CoreEvent::AppsChanged));
        }
    }
}

#[cfg(test)]
mod tests {

    fn run_fixture() -> bridge_protocol::messages::WorkflowRun {
        use bridge_protocol::messages as wire;
        wire::WorkflowRun {
            id: "run-1".into(),
            workflow_id: "w1".into(),
            revision_id: "r1".into(),
            trigger_kind: wire::WorkflowTriggerKind::CatchUp,
            missed_slots: 2,
            dry_run: false,
            status: wire::WorkflowRunStatus::WaitingApproval,
            failure_code: None,
            summary: None,
            session_id: Some("s1".into()),
            quota_unknown: false,
            cost_microusd: None,
            tokens: None,
            unread: true,
            scheduled_for: Some("2026-10-29T09:00:00.000Z".into()),
            started_at: None,
            finished_at: None,
            created_at: "2026-10-29T09:00:01.000Z".into(),
            event: None,
            event_count: 0,
            steps: vec![],
        }
    }

    fn review_job_fixture() -> bridge_protocol::messages::ReviewJob {
        use bridge_protocol::messages as wire;
        wire::ReviewJob {
            id: "job-1".into(),
            workspace_id: "w1".into(),
            number: 42,
            head_sha: "abc123".into(),
            status: wire::ReviewJobStatus::Reviewing,
            trigger: wire::ReviewTrigger::Manual,
            post_mode: wire::ReviewPostMode::Draft,
            harnesses: vec!["claude".into()],
            finding_counts: wire::ReviewFindingCounts::default(),
            incremental_from_sha: None,
            error: None,
            posted_review_url: None,
            retry_of: None,
            created_at: "2026-11-23T10:00:00.000Z".into(),
            started_at: Some("2026-11-23T10:00:01.000Z".into()),
            finished_at: None,
            repo_owner: None,
            repo_name: None,
            pr_title: None,
            pr_author: None,
            handoff_session_id: None,
            handoff_chat: None,
            handoff_at: None,
            handoff_note: None,
        }
    }

    #[test]
    fn review_job_updated_carries_the_wire_job_and_is_reconciled_after_lag() {
        let event = CoreEvent::ReviewJobUpdated { job: review_job_fixture() };
        assert_eq!(event.kind(), NotificationName::ReviewJobUpdated);
        let payload = event.payload();
        assert_eq!(payload["job"]["workspaceId"], "w1");
        assert_eq!(payload["job"]["status"], "reviewing");
        let back: bridge_protocol::messages::ReviewJob = serde_json::from_value(payload["job"].clone()).unwrap();
        assert_eq!(back, review_job_fixture());

        let bus = EventBus::new();
        let receiver = bus.subscribe();
        bus.publish(CoreEvent::ReviewJobUpdated { job: review_job_fixture() });
        let mut later = review_job_fixture();
        later.status = bridge_protocol::messages::ReviewJobStatus::Drafted;
        bus.publish(CoreEvent::ReviewJobUpdated { job: later.clone() });
        let resent: Vec<_> = receiver
            .reconciliation_events()
            .into_iter()
            .filter_map(|event| match event {
                CoreEvent::ReviewJobUpdated { job } => Some(job),
                _ => None,
            })
            .collect();
        assert_eq!(resent, [later], "a lagged client gets each job's latest state once");
    }

    #[test]
    fn run_changed_payload_is_the_wire_run() {
        let payload = CoreEvent::WorkflowRunChanged { run: run_fixture() }.payload();
        assert_eq!(payload["run"]["workflowId"], "w1");
        assert_eq!(payload["run"]["status"], "waiting_approval");
        assert_eq!(payload["run"]["triggerKind"], "catch_up");
        let back: bridge_protocol::messages::WorkflowRun = serde_json::from_value(payload["run"].clone()).unwrap();
        assert_eq!(back, run_fixture());
    }
    use super::*;
    use bridge_protocol::notifications::DeliveryClass;

    #[test]
    fn terminal_payloads_carry_the_shell_identity() {
        let output = CoreEvent::SessionOutput {
            session_id: "w".into(),
            terminal_id: "t1".into(),
            data: "ok".into(),
        };
        assert_eq!(output.kind(), NotificationName::SessionOutput);
        assert_eq!(
            output.payload(),
            serde_json::json!({"sessionId": "w", "terminalId": "t1", "data": "ok"})
        );

        let exited = CoreEvent::TerminalExited { session_id: "w".into(), terminal_id: "t1".into() };
        assert_eq!(exited.kind(), NotificationName::TerminalExited);
        assert_eq!(
            exited.payload(),
            serde_json::json!({"sessionId": "w", "terminalId": "t1"})
        );
    }

    fn agent_event(sequence: i64) -> AgentEvent {
        AgentEvent {
            id: sequence,
            session_id: "s".into(),
            sequence,
            protocol_version: 1,
            kind: "message.completed".into(),
            item_id: None,
            role: Some("assistant".into()),
            status: Some("completed".into()),
            title: None,
            text: Some(format!("event {sequence}")),
            data: serde_json::json!({}),
            provider_meta: serde_json::json!({}),
            created_at: "now".into(),
        }
    }

    #[test]
    fn every_event_kind_maps_into_the_protocol_registry() {
        let events = [
            CoreEvent::StateChanged,
            CoreEvent::AdaptersChanged,
            CoreEvent::Agent(agent_event(1)),
            CoreEvent::LearningJobChanged(serde_json::json!({"id":"run"})),
            CoreEvent::MemoryChanged {
                scope_key: "account:local".into(),
            },
            CoreEvent::SessionOutput {
                session_id: "s".into(),
                terminal_id: "t1".into(),
                data: "$ ls".into(),
            },
            CoreEvent::AccountUsage {
                provider: "codex".into(),
                rate_limits: serde_json::json!({}),
            },
            CoreEvent::VoiceTranscript(bridge_protocol::messages::VoiceTranscriptEvent {
                voice_session_id: "voice-1".into(),
                owner_key: "draft-s".into(),
                session_id: Some("s".into()),
                provider: bridge_protocol::messages::VoiceProviderId::Codex,
                kind: bridge_protocol::messages::VoiceTranscriptKind::Delta,
                text: Some("hello".into()),
                error: None,
            }),
            CoreEvent::ManagedAgentChanged {
                agent_id: "codex".into(),
            },
            CoreEvent::TerminalExited {
                session_id: "s".into(),
                terminal_id: "t1".into(),
            },
            CoreEvent::TerminalChanged {
                session_id: "s".into(),
                terminal_id: "t1".into(),
            },
            CoreEvent::TerminalFrame(bridge_protocol::messages::TerminalFrame {
                workspace_id: "w".into(),
                terminal_id: "t1".into(),
                generation: "g1".into(),
                sequence: 1,
                data: "$ ls".into(),
                rows: None,
                cols: None,
                status: None,
            }),
            CoreEvent::SessionStartup {
                session_id: "s".into(),
                phase: crate::adapters::StartupPhase::Spawning,
            },
            CoreEvent::GithubChecksChanged {
                workspace_id: "w".into(),
                number: 1,
            },
            CoreEvent::GithubCiFinished {
                workspace_id: "w".into(),
                number: 1,
                head_branch: "feat/x".into(),
                title: "t".into(),
                failed: 1,
                total: 2,
            },
            CoreEvent::GithubSessionPrsChanged {
                session_id: "s".into(),
            },
            CoreEvent::OutgoingChanged {
                session_id: "s".into(),
                id: "o".into(),
            },
            CoreEvent::ConnectorItemArrived {
                family: "slack".into(),
                item_key: "slack:D0:1.0".into(),
                headline: "Nina sent you a direct message".into(),
                channel_label: "Nina Alvarez".into(),
                author: "Nina Alvarez".into(),
            },
            CoreEvent::ConnectorCardReady {
                family: "slack".into(),
                item_key: "slack:D0:1.0".into(),
                headline: "Nina asked about the release checklist".into(),
                harness_rendered: true,
            },
            CoreEvent::ConnectorItemResolved {
                family: "slack".into(),
                item_key: "slack:D0:1.0".into(),
                succeeded: true,
            },
            CoreEvent::ConnectorInboxChanged { family: "slack".into() },
            CoreEvent::NotesPageChanged(bridge_protocol::messages::NotePageChanged { page_id: "p1".into(), actor: "person".into(), seq: 3 }),
            CoreEvent::NotesPassProgress(bridge_protocol::messages::NotePassProgress { job_id: "j1".into(), page_id: "p1".into(), kind: "structure".into(), text: "{\"title\"".into() }),
            CoreEvent::ArtifactsChanged(bridge_protocol::messages::ArtifactsChanged { artifact_id: "art_x".into(), page_id: "p1".into(), reason: bridge_protocol::messages::ArtifactChangeReason::Published }),
            CoreEvent::NotesPresenceChanged(bridge_protocol::messages::NotePresenceChanged { page_id: "p1".into(), live: bridge_protocol::messages::LivePageState::Live, peers: Vec::new() }),
            CoreEvent::NotesCommentsChanged(bridge_protocol::messages::NoteCommentsChanged { page_id: "p1".into(), thread_id: Some("cth_1".into()) }),
            CoreEvent::ImportProgress(bridge_protocol::messages::ImportJob::default()),
            CoreEvent::TrailsChanged(bridge_protocol::messages::TrailsChanged { trail_id: Some("t".into()), added: Vec::new() }),
            CoreEvent::FactoryRunChanged(bridge_protocol::messages::FactoryRunChanged {
                run_id: "r1".into(),
                initiative_id: "i1".into(),
                stage: bridge_protocol::messages::FactoryRunStage::Build,
                overlay: bridge_protocol::messages::FactoryRunOverlay::Paused,
            }),
            CoreEvent::FactoryDecisionCreated(bridge_protocol::messages::FactoryDecisionCreated { decision_id: "d1".into(), run_id: "r1".into() }),
            CoreEvent::AttentionChanged,
            CoreEvent::AppsChanged,
            CoreEvent::ChatLayoutChanged,
            CoreEvent::ProjectLayoutChanged,
            CoreEvent::AppPreferencesChanged,
            CoreEvent::AccountChanged,
            CoreEvent::SyncChanged,
            CoreEvent::WorkflowsChanged { workflow_id: "w1".into() },
            CoreEvent::WorkflowRunChanged { run: run_fixture() },
            CoreEvent::ReviewJobUpdated { job: review_job_fixture() },
            CoreEvent::BenchProgress {
                progress: bridge_protocol::messages::BenchProgress {
                    run_id: "run-1".into(),
                    task_id: Some("task-1".into()),
                    phase: bridge_protocol::messages::BenchPhase::Grading,
                    verdict: None,
                    tier: None,
                },
            },
            CoreEvent::ReviewActivity {
                job_id: "job-1".into(),
                entry: bridge_protocol::messages::ReviewActivityEntry {
                    job_id: "job-1".into(),
                    pass_id: "pass-1".into(),
                    seq: 1,
                    kind: bridge_protocol::messages::ReviewActivityKind::Tool,
                    title: Some("Read".into()),
                    text: Some("src/lib.rs".into()),
                    at: "2026-11-25T00:00:00.000Z".into(),
                },
            },
        ];
        for event in &events {
            assert_eq!(
                event.durable_cursor().is_some(),
                matches!(event, CoreEvent::Agent(_))
            );
        }
        let kinds: std::collections::HashSet<_> = events.iter().map(|event| event.kind()).collect();
        let host_synthesized = [NotificationName::StreamLagged];
        assert_eq!(
            kinds.len() + host_synthesized.len(),
            NotificationName::ALL.len(),
            "every notification kind is covered"
        );
        for synthesized in host_synthesized {
            assert!(
                !kinds.contains(&synthesized),
                "{} is host-synthesized, never published on the core bus",
                synthesized.as_str()
            );
        }
        let transient_agent = CoreEvent::Agent(agent_event(0));
        assert_eq!(transient_agent.kind().delivery(), DeliveryClass::Mixed);
        assert_eq!(transient_agent.durable_cursor(), None);
    }

    #[test]
    fn payloads_match_the_legacy_emit_shapes() {
        assert_eq!(CoreEvent::StateChanged.payload(), Value::Null);
        let output = CoreEvent::SessionOutput {
            session_id: "s".into(),
            terminal_id: "t1".into(),
            data: "hi".into(),
        };
        assert_eq!(
            output.payload(),
            serde_json::json!({"sessionId":"s","terminalId":"t1","data":"hi"})
        );
        let usage = CoreEvent::AccountUsage {
            provider: "claude".into(),
            rate_limits: serde_json::json!({"remaining": 10}),
        };
        assert_eq!(
            usage.payload(),
            serde_json::json!({"provider":"claude","rateLimits":{"remaining":10}})
        );
        let agent = CoreEvent::Agent(agent_event(7));
        assert_eq!(agent.payload()["sequence"], serde_json::json!(7));
        let memory = CoreEvent::MemoryChanged {
            scope_key: "account:local".into(),
        };
        assert_eq!(
            memory.payload(),
            serde_json::json!({"scopeKey":"account:local"}),
            "the hint names the scope and carries no record"
        );
        let startup = CoreEvent::SessionStartup {
            session_id: "s".into(),
            phase: crate::adapters::StartupPhase::Handshake,
        };
        assert_eq!(startup.kind(), NotificationName::SessionStartup);
        assert_eq!(
            startup.payload(),
            serde_json::json!({"sessionId": "s", "phase": "handshake"})
        );
        assert_eq!(startup.durable_cursor(), None);
    }

    #[test]
    fn lagged_receivers_recover_by_replaying_durable_history_from_the_cursor() {
        let (sender, mut receiver) = broadcast::channel::<CoreEvent>(2);
        let durable_store: Vec<AgentEvent> = (1..=6).map(agent_event).collect();

        sender
            .send(CoreEvent::Agent(durable_store[0].clone()))
            .unwrap();
        let first = receiver.try_recv().unwrap();
        let mut last_cursor = first.durable_cursor().unwrap();
        assert_eq!(last_cursor, 1);
        for event in &durable_store[1..] {
            sender.send(CoreEvent::Agent(event.clone())).unwrap();
        }

        let mut delivered = Vec::new();
        loop {
            match receiver.try_recv() {
                Ok(event) => delivered.push(event.durable_cursor().unwrap()),
                Err(broadcast::error::TryRecvError::Lagged(missed)) => {
                    assert!(missed > 0, "the bounded channel dropped events");
                    let replayed: Vec<i64> = durable_store
                        .iter()
                        .filter(|event| event.sequence > last_cursor)
                        .map(|event| event.sequence)
                        .collect();
                    assert_eq!(replayed, vec![2, 3, 4, 5, 6], "no gaps, no duplicates");
                    last_cursor = *replayed.last().unwrap();
                    delivered.clear();
                    while let Ok(event) = receiver.try_recv() {
                        let cursor = event.durable_cursor().unwrap();
                        assert!(
                            cursor <= last_cursor,
                            "buffered events never exceed the replayed cursor"
                        );
                    }
                    break;
                }
                Err(broadcast::error::TryRecvError::Empty) => break,
                Err(broadcast::error::TryRecvError::Closed) => unreachable!(),
            }
        }
        assert_eq!(last_cursor, 6);
    }

    #[test]
    fn lagged_hosts_can_reemit_every_refetch_hint() {
        let bus = EventBus::new();
        let mut receiver = bus.subscribe();
        bus.publish(CoreEvent::StateChanged);
        bus.publish(CoreEvent::AdaptersChanged);
        bus.publish(CoreEvent::LearningJobChanged(
            serde_json::json!({"id":"latest"}),
        ));
        bus.publish(CoreEvent::MemoryChanged {
            scope_key: "account:local".into(),
        });
        for index in 0..=EVENT_BUS_CAPACITY {
            bus.publish(CoreEvent::SessionOutput {
                session_id: "s".into(),
                terminal_id: "t1".into(),
                data: index.to_string(),
            });
        }
        assert!(matches!(
            receiver.try_recv(),
            Err(broadcast::error::TryRecvError::Lagged(_))
        ));
        let recovered = receiver.reconciliation_events();
        assert!(recovered
            .iter()
            .any(|event| matches!(event, CoreEvent::StateChanged)));
        assert!(recovered
            .iter()
            .any(|event| matches!(event, CoreEvent::AdaptersChanged)));
        assert!(recovered.iter().any(|event| matches!(
            event,
            CoreEvent::LearningJobChanged(payload) if payload["id"] == "latest"
        )));
        assert!(recovered.iter().any(|event| matches!(
            event,
            CoreEvent::MemoryChanged { scope_key } if scope_key == "account:local"
        )));
    }

    fn agent_of_kind(sequence: i64, kind: &str) -> AgentEvent {
        AgentEvent { kind: kind.into(), ..agent_event(sequence) }
    }

    #[test]
    fn durable_attention_triggers_are_followed_by_the_attention_hint() {
        let bus = EventBus::new();
        let mut receiver = bus.subscribe();
        bus.publish(CoreEvent::Agent(agent_of_kind(4, "turn.completed")));
        assert!(matches!(receiver.try_recv(), Ok(CoreEvent::Agent(event)) if event.kind == "turn.completed"));
        assert!(matches!(receiver.try_recv(), Ok(CoreEvent::AttentionChanged)), "the hint follows the event that moved the ledger");
        assert!(receiver.try_recv().is_err());

        bus.publish(CoreEvent::Agent(agent_of_kind(0, "permission.requested")));
        bus.publish(CoreEvent::Agent(agent_of_kind(5, "tool.completed")));
        assert!(matches!(receiver.try_recv(), Ok(CoreEvent::Agent(_))));
        assert!(matches!(receiver.try_recv(), Ok(CoreEvent::Agent(_))));
        assert!(receiver.try_recv().is_err());

        assert_eq!(CoreEvent::AttentionChanged.kind(), NotificationName::AttentionChanged);
        assert_eq!(CoreEvent::AttentionChanged.payload(), Value::Null, "the hint carries no rows");
        assert_eq!(CoreEvent::AttentionChanged.durable_cursor(), None);
    }

    #[test]
    fn badge_sources_also_publish_apps_changed() {
        let bus = EventBus::new();
        let mut receiver = bus.subscribe();
        for source in [
            CoreEvent::MemoryChanged { scope_key: "account:local".into() },
            CoreEvent::WorkflowRunChanged { run: run_fixture() },
            CoreEvent::TrailsChanged(bridge_protocol::messages::TrailsChanged { trail_id: None, added: Vec::new() }),
        ] {
            let kind = source.kind();
            bus.publish(source);
            assert!(matches!(receiver.try_recv(), Ok(event) if event.kind() == kind));
            assert!(matches!(receiver.try_recv(), Ok(CoreEvent::AppsChanged)), "{} moves a badge", kind.as_str());
        }
        bus.publish(CoreEvent::AppPreferencesChanged);
        assert!(matches!(receiver.try_recv(), Ok(CoreEvent::AppPreferencesChanged)));
        assert!(receiver.try_recv().is_err(), "other hints move no badge");
        assert_eq!(CoreEvent::AppsChanged.kind(), NotificationName::AppsChanged);
        assert_eq!(CoreEvent::AppsChanged.payload(), Value::Null);

        let mut lagging = bus.subscribe();
        bus.publish(CoreEvent::MemoryChanged { scope_key: "account:local".into() });
        for index in 0..=EVENT_BUS_CAPACITY {
            bus.publish(CoreEvent::SessionOutput { session_id: "s".into(), terminal_id: "t1".into(), data: index.to_string() });
        }
        assert!(matches!(lagging.try_recv(), Err(broadcast::error::TryRecvError::Lagged(_))));
        assert!(lagging.reconciliation_events().iter().any(|event| matches!(event, CoreEvent::AppsChanged)));
    }

    #[test]
    fn lagged_receivers_get_the_attention_hint_back() {
        let bus = EventBus::new();
        let mut receiver = bus.subscribe();
        bus.publish(CoreEvent::Agent(agent_of_kind(2, "approval.requested")));
        for index in 0..=EVENT_BUS_CAPACITY {
            bus.publish(CoreEvent::SessionOutput { session_id: "s".into(), terminal_id: "t1".into(), data: index.to_string() });
        }
        assert!(matches!(receiver.try_recv(), Err(broadcast::error::TryRecvError::Lagged(_))));
        assert!(receiver.reconciliation_events().iter().any(|event| matches!(event, CoreEvent::AttentionChanged)));
    }
}
