//! The event-publisher seam: typed core events on a bounded, lossy broadcast
//! channel.
//!
//! Rules (they are the contract, see `docs/protocol/README.md`):
//! - The session forest / SQLite is the **authoritative history**. The
//!   broadcast channel is a low-latency notification layer only — bounded,
//!   and it drops the oldest events when a receiver lags, so it must never be
//!   treated as a source of truth.
//! - **Publish only after the corresponding DB transaction commits.** A
//!   rolled-back mutation must emit nothing.
//! - Durable events ([`CoreEvent::Agent`]) carry their session-forest
//!   sequence; after a disconnect or `Lagged`, a client replays from its last
//!   cursor via the durable store (no gaps, no duplicates). Transient events
//!   are never replayed.
//!
//! Hosts subscribe and forward: the Tauri shell forwards each event to
//! `app.emit` with unchanged names and payloads, so the frontend needs no
//! changes while the migration is in flight.

use crate::model::AgentEvent;
use bridge_protocol::notifications::NotificationName;
use serde_json::Value;
use std::sync::{Arc, Mutex};
use tokio::sync::broadcast;

/// Bounded capacity of the live channel. Deliberately generous — lagging is
/// legal (receivers replay durable events from the store) but should be rare.
const EVENT_BUS_CAPACITY: usize = 1024;

/// Which slice of application state moved on a [`CoreEvent::StateChangedScoped`]
/// hint. Clients always re-read app state, and re-read config only for `Config`
/// or an unscoped [`CoreEvent::StateChanged`] hint.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StateChangeScope {
    Sessions,
    Config,
}

impl StateChangeScope {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Sessions => "sessions",
            Self::Config => "config",
        }
    }
}

/// A typed core event. Wire kind and payload match today's Tauri emits
/// exactly; the exhaustive [`CoreEvent::kind`] mapping keeps this enum and
/// the protocol notification registry from drifting.
#[derive(Debug, Clone)]
pub enum CoreEvent {
    /// Refetch hint: application state changed; clients re-read the snapshot
    /// and config.
    StateChanged,
    /// Scoped refetch hint: clients re-read app state, and config only when
    /// the scope is [`StateChangeScope::Config`].
    StateChangedScoped(StateChangeScope),
    /// Refetch hint: adapter availability changed.
    AdaptersChanged,
    /// Conversation event. Positive sequences are durable session-forest
    /// entries; sequence zero is a transient streaming frame.
    Agent(AgentEvent),
    /// Refetch hint carrying the changed learning run/state payload.
    LearningJobChanged(Value),
    /// Refetch hint: explicit memory pins changed in this scope. The payload
    /// names the scope only, because a client that rebuilt a record from a
    /// notification would keep showing a pin the tombstone already removed.
    MemoryChanged { scope_key: String },
    /// Transient terminal bytes; worthless once stale, never replayed. The
    /// terminal id addresses one shell of the workspace's several.
    SessionOutput { session_id: String, terminal_id: String, data: String },
    TerminalFrame(bridge_protocol::messages::TerminalFrame),
    /// One shell ended — exit, kill, or explicit close. Clients re-list the
    /// workspace's terminals rather than trusting a rebuilt roster.
    TerminalExited { session_id: String, terminal_id: String },
    /// Refetch hint: a terminal became an agent session or got a title.
    TerminalChanged { session_id: String, terminal_id: String },
    /// Transient provider usage tick for the ambient meter.
    AccountUsage {
        provider: String,
        rate_limits: Value,
    },
    VoiceTranscript(bridge_protocol::messages::VoiceTranscriptEvent),
    /// Refetch hint: a managed agent's installation or readiness changed. The
    /// payload carries the agent id only — authoritative state is refetched
    /// through `agents/list_managed_agents`, never reconstructed from this.
    ManagedAgentChanged { agent_id: String },
    /// A cold-start phase observed at a real adapter launch boundary.
    /// Transient and best-effort: worthless once stale, and a client that
    /// missed one simply never shows that phase rather than catching up —
    /// unlike every other variant here, there is no "last known state" to
    /// resend after a lag.
    SessionStartup {
        session_id: String,
        phase: crate::adapters::StartupPhase,
    },
    /// GitHub check state changed; clients refetch their authoritative PR data.
    GithubChecksChanged { workspace_id: String, number: u64 },
    /// A watched PR's checks reached a terminal state. Carries enough to
    /// render the notification without a refetch; authoritative state still
    /// comes from `github/github_checks`.
    GithubCiFinished {
        workspace_id: String,
        number: u64,
        head_branch: String,
        title: String,
        failed: u32,
        total: u32,
    },
    /// A chat's attached pull requests changed (a PR attached, or the link
    /// set otherwise moved). Clients refetch `github/github_session_prs`.
    GithubSessionPrsChanged { session_id: String },
    /// One drafted message in a chat changed. Clients refetch
    /// `outgoing/list_outgoing` for that chat.
    OutgoingChanged { session_id: String, id: String },
    /// A connector message Bridge had not seen before. Published *before* any
    /// card exists, so a slow or failed render delays the polish and never the
    /// notification. The headline is Bridge's own, built from structured
    /// ingress fields; `ConnectorCardReady` replaces it if a card lands.
    ConnectorItemArrived {
        family: String,
        item_key: String,
        headline: String,
        channel_label: String,
        author: String,
    },
    /// The card for one already-announced item is stored and readable.
    ConnectorCardReady {
        family: String,
        item_key: String,
        headline: String,
        harness_rendered: bool,
    },
    /// An approved reply or reaction finished.
    ConnectorItemResolved { family: String, item_key: String, succeeded: bool },
    /// Refetch hint: one family's inbox changed.
    ConnectorInboxChanged { family: String },
    /// A notes page changed, by whom, at which sequence.
    NotesPageChanged(bridge_protocol::messages::NotePageChanged),
    /// A notes pass's reply so far.
    NotesPassProgress(bridge_protocol::messages::NotePassProgress),
    /// Who else edits the open page now, and its live lane (A7).
    NotesPresenceChanged(bridge_protocol::messages::NotePresenceChanged),
    /// A page's comment threads or agent requests moved (A8).
    NotesCommentsChanged(bridge_protocol::messages::NoteCommentsChanged),
    /// Refetch hint: one artifact (shared page) changed.
    ArtifactsChanged(bridge_protocol::messages::ArtifactsChanged),
    /// A background import's progress, and its end.
    ImportProgress(bridge_protocol::messages::ImportJob),
    /// Refetch hint for trails, carrying what the automatic sweep added.
    TrailsChanged(bridge_protocol::messages::TrailsChanged),
    /// Refetch hint: a Factory run changed (stage, overlay, tier, tasks or a
    /// decision on it). Published by the Factory outbox, at least once.
    FactoryRunChanged(bridge_protocol::messages::FactoryRunChanged),
    /// Refetch hint: a Factory run asks a person to decide something.
    FactoryDecisionCreated(bridge_protocol::messages::FactoryDecisionCreated),
    /// Refetch hint: the attention ledger may have moved. Never constructed
    /// by callers for forest changes: [`EventBus::publish`] derives it from
    /// the durable agent event that moved the ledger. See `attention`.
    AttentionChanged,
    /// Refetch hint: an app was turned on or off or (un)pinned, or a badge
    /// source moved. [`EventBus::publish`] derives it from the badge sources
    /// (memory, workflow runs, trails); the app setters publish it directly.
    AppsChanged,
    /// Refetch hint: a chat was pinned, unpinned or moved in the chat list.
    ChatLayoutChanged,
    /// Refetch hint: a project group changed, or a project, folder or
    /// checkout moved or folded.
    ProjectLayoutChanged,
    /// Refetch hint: the app preferences record moved.
    AppPreferencesChanged,
    /// Refetch hint: a saved theme or the chosen one moved.
    ThemesChanged,
    /// Refetch hint: who is signed in to Bridge changed, or a sign-in started
    /// or ended. Carries nothing, so it can never carry a token.
    AccountChanged,
    /// Refetch hint: what `sync/sync_status` reports moved. Carries nothing.
    SyncChanged,
    /// Refetch hint: one workflow was saved, approved, enabled, disabled or
    /// deleted.
    WorkflowsChanged { workflow_id: String },
    /// A workflow run changed status. Carries the wire run, serialized by
    /// its own type so the payload cannot drift from the contract.
    WorkflowRunChanged { run: bridge_protocol::messages::WorkflowRun },
    /// A review job changed status, or one of its passes moved.
    ReviewJobUpdated { job: bridge_protocol::messages::ReviewJob },
    /// A reviewer pass did something (a message, a tool, a refusal).
    ReviewActivity { job_id: String, entry: bridge_protocol::messages::ReviewActivityEntry },
    /// A benchmark run or one of its tasks moved on.
    BenchProgress { progress: bridge_protocol::messages::BenchProgress },
}

impl CoreEvent {
    /// The protocol notification this event is delivered as. Exhaustive on
    /// purpose: a new event variant fails to compile until the protocol
    /// registry names it and assigns a delivery class.
    pub fn kind(&self) -> NotificationName {
        match self {
            CoreEvent::StateChanged | CoreEvent::StateChangedScoped(_) => {
                NotificationName::StateChanged
            }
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
            CoreEvent::ThemesChanged => NotificationName::ThemesChanged,
            CoreEvent::AccountChanged => NotificationName::AccountChanged,
            CoreEvent::SyncChanged => NotificationName::SyncChanged,
            CoreEvent::WorkflowsChanged { .. } => NotificationName::WorkflowsChanged,
            CoreEvent::WorkflowRunChanged { .. } => NotificationName::WorkflowRunChanged,
            CoreEvent::ReviewJobUpdated { .. } => NotificationName::ReviewJobUpdated,
            CoreEvent::ReviewActivity { .. } => NotificationName::ReviewActivity,
            CoreEvent::BenchProgress { .. } => NotificationName::BenchProgress,
        }
    }

    /// The wire payload, exactly as today's `app.emit` serializes it.
    pub fn payload(&self) -> Value {
        match self {
            CoreEvent::StateChanged | CoreEvent::AdaptersChanged | CoreEvent::AttentionChanged | CoreEvent::AppsChanged | CoreEvent::ChatLayoutChanged | CoreEvent::ProjectLayoutChanged | CoreEvent::AppPreferencesChanged | CoreEvent::ThemesChanged | CoreEvent::AccountChanged | CoreEvent::SyncChanged => Value::Null,
            CoreEvent::StateChangedScoped(scope) => serde_json::json!({ "scope": scope.as_str() }),
            CoreEvent::Agent(event) => serde_json::to_value(event).expect("agent event serializes"),
            CoreEvent::LearningJobChanged(payload) => payload.clone(),
            // The scope only. Rebuilding a record from the hint would leave a
            // pin on screen that its tombstone already removed.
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
            // The agent id only: the client refetches authoritative state rather
            // than rebuilding it from a notification.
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
            // The session id only: the card list is refetched, never rebuilt
            // from the hint.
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

    /// The durable replay cursor: a positive session-forest sequence for
    /// persisted events, `None` for transient sequence-zero frames and other
    /// live-only notifications.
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
    /// Which agents changed while a subscriber was lagging. A set rather than a
    /// flag because the hint names its agent, and ordered so replay is
    /// deterministic.
    managed_agents_changed: std::collections::BTreeSet<String>,
    /// Which memory scopes changed while a subscriber was lagging. Same shape
    /// as the agent set above, for the same reason: the hint names its scope.
    memory_scopes_changed: std::collections::BTreeSet<String>,
    attention_changed: bool,
    apps_changed: bool,
    chat_layout_changed: bool,
    project_layout_changed: bool,
    app_preferences_changed: bool,
    themes_changed: bool,
    account_changed: bool,
    sync_changed: bool,
    /// Which workflows changed while a subscriber was lagging. Same shape, for
    /// the same reason: the hint names its workflow.
    workflows_changed: std::collections::BTreeSet<String>,
    /// The latest state of each run that changed while a subscriber lagged.
    workflow_runs_changed: std::collections::BTreeMap<String, bridge_protocol::messages::WorkflowRun>,
    /// The latest state of each review job that changed while a subscriber
    /// lagged, so a Reviews list catches up without a refetch.
    review_jobs_changed: std::collections::BTreeMap<String, bridge_protocol::messages::ReviewJob>,
}

/// Receive failures exposed without coupling hosts to Tokio's channel types.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReceiveError {
    Lagged(u64),
    Closed,
}

/// A host subscription to the live event stream.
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

    /// Idempotent refetch hints that restore convergence after a lag. It is
    /// safe to resend a hint seen earlier; clients simply refetch the latest
    /// authoritative state.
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
        if state.themes_changed {
            events.push(CoreEvent::ThemesChanged);
        }
        if state.account_changed {
            events.push(CoreEvent::AccountChanged);
        }
        if state.sync_changed {
            events.push(CoreEvent::SyncChanged);
        }
        events
    }

    /// Take whatever is waiting without blocking. True when anything arrived,
    /// a lag included: either way a follower should re-read what it watches.
    pub fn drain_pending(&mut self) -> bool {
        let mut moved = false;
        loop {
            match self.receiver.try_recv() {
                Ok(_) | Err(broadcast::error::TryRecvError::Lagged(_)) => moved = true,
                Err(_) => return moved,
            }
        }
    }

    /// The next waiting event without blocking. `Err(true)` reports a lag
    /// (events were missed), `Err(false)` that nothing is waiting.
    pub fn try_next(&mut self) -> Result<CoreEvent, bool> {
        match self.receiver.try_recv() {
            Ok(event) => Ok(event),
            Err(broadcast::error::TryRecvError::Lagged(_)) => Err(true),
            Err(_) => Err(false),
        }
    }

    /// The next event if one is already waiting; `Ok(None)` when none is.
    /// Unlike `try_next`, a closed bus is an error, not an empty one, so a
    /// loop that waits on a timer and events can tell the two apart.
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

/// The notify-only live channel. Cloning yields another handle to the same
/// channel, so boot-time publishers (adapter discovery) can capture one.
#[derive(Clone)]
pub struct EventBus {
    sender: broadcast::Sender<CoreEvent>,
    reconciliation: Arc<Mutex<ReconciliationState>>,
    /// How many `TrailsChanged` hints this bus has published. Readers that
    /// cache something derived from trails compare it to know when to
    /// derive again.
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

    /// Bumped by every published `TrailsChanged`, before subscribers see it.
    pub fn trails_generation(&self) -> u64 {
        self.trails_generation.load(std::sync::atomic::Ordering::Acquire)
    }

    pub fn subscribe(&self) -> EventReceiver {
        EventReceiver {
            receiver: self.sender.subscribe(),
            reconciliation: self.reconciliation.clone(),
        }
    }

    /// Publish an event. Call sites must sit **after** the corresponding DB
    /// commit. Delivery is best-effort by design: no subscribers (or lagged
    /// subscribers) are not errors, because durable history lives in SQLite.
    ///
    /// A durable agent event of an attention trigger kind is followed by
    /// [`CoreEvent::AttentionChanged`]. Attention rows commit in the same
    /// transaction as the forest entry, and this runs after that commit, so
    /// the hint can never arrive before the row. A trigger that wrote no row
    /// (a worker's finished turn) costs a client one empty read.
    ///
    /// A change to an app badge's source (memory, a workflow run, a trail) is
    /// followed by [`CoreEvent::AppsChanged`] the same way, so every client's
    /// badges follow without knowing which store each badge reads.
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
                CoreEvent::StateChanged | CoreEvent::StateChangedScoped(_) => {
                    state.state_changed = true
                }
                CoreEvent::AdaptersChanged => state.adapters_changed = true,
                CoreEvent::LearningJobChanged(payload) => {
                    state.learning_job_changed = Some(payload.clone())
                }
                // A refetch hint, like StateChanged and AdaptersChanged above: a
                // client that missed it while lagging still has to learn that it
                // must re-read, so it is reconciled rather than dropped.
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
                CoreEvent::ThemesChanged => state.themes_changed = true,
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
                // Each entry is its own news; a client that lagged rereads
                // `reviews/review_activity` or `bench/bench_run`.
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
            // A send fails only when nobody is subscribed, which is fine.
            drop(self.sender.send(CoreEvent::AppsChanged));
        }
    }
}

#[cfg(test)]
mod tests {

    fn run_fixture() -> bridge_protocol::messages::WorkflowRun {
        use bridge_protocol::messages as wire;
        wire::WorkflowRun {
            chain: None,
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
            CoreEvent::StateChangedScoped(StateChangeScope::Sessions),
            CoreEvent::StateChangedScoped(StateChangeScope::Config),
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
            CoreEvent::ThemesChanged,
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
        // Every registry entry is either produced by a CoreEvent variant or
        // synthesized by a host about its own delivery channel. Listing the
        // host-synthesized set here keeps the two exhaustive together: a new
        // registry entry fails this test until it is claimed by one side.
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
        assert_eq!(
            CoreEvent::StateChangedScoped(StateChangeScope::Sessions).payload(),
            serde_json::json!({"scope": "sessions"})
        );
        assert_eq!(
            CoreEvent::StateChangedScoped(StateChangeScope::Config).payload(),
            serde_json::json!({"scope": "config"})
        );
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
        // The kill-and-reconnect contract in miniature: the live channel may
        // drop events under lag, but durable history replays them from the
        // last seen cursor with no gaps and no duplicates.
        let (sender, mut receiver) = broadcast::channel::<CoreEvent>(2);
        let durable_store: Vec<AgentEvent> = (1..=6).map(agent_event).collect();

        // The subscriber sees the first event, then stalls while five more
        // land in a channel with room for two.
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
                    // Recover from the authoritative store, not the channel.
                    let replayed: Vec<i64> = durable_store
                        .iter()
                        .filter(|event| event.sequence > last_cursor)
                        .map(|event| event.sequence)
                        .collect();
                    assert_eq!(replayed, vec![2, 3, 4, 5, 6], "no gaps, no duplicates");
                    last_cursor = *replayed.last().unwrap();
                    delivered.clear();
                    // Live delivery resumes; anything still buffered is a
                    // duplicate of the replay and is skipped by cursor.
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

    #[test]
    fn lagged_scoped_state_change_reconciles_as_unscoped() {
        let bus = EventBus::new();
        let mut receiver = bus.subscribe();
        bus.publish(CoreEvent::StateChangedScoped(StateChangeScope::Sessions));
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
        let state_hints: Vec<_> = recovered
            .iter()
            .filter(|event| event.kind() == NotificationName::StateChanged)
            .collect();
        assert_eq!(state_hints.len(), 1);
        assert!(matches!(state_hints[0], CoreEvent::StateChanged));
        assert_eq!(state_hints[0].payload(), Value::Null);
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

        // A streaming frame, or a durable event that cannot move the ledger,
        // sends no hint.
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
        bus.publish(CoreEvent::ThemesChanged);
        for index in 0..=EVENT_BUS_CAPACITY {
            bus.publish(CoreEvent::SessionOutput { session_id: "s".into(), terminal_id: "t1".into(), data: index.to_string() });
        }
        assert!(matches!(lagging.try_recv(), Err(broadcast::error::TryRecvError::Lagged(_))));
        let missed = lagging.reconciliation_events();
        assert!(missed.iter().any(|event| matches!(event, CoreEvent::AppsChanged)));
        assert!(missed.iter().any(|event| matches!(event, CoreEvent::ThemesChanged)));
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
