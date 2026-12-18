use crate::adapters::ShutdownReason;
use crate::managed_payload::{
    inspect_external_runtime, ManagedPayloadStatus, ManagedPayloadStore, PayloadRecipe,
    RepairReason,
};
use crate::secret_interception;
use crate::BridgeError;
use std::{
    collections::HashMap,
    error::Error,
    fmt,
    path::{Path, PathBuf},
    str::FromStr,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AgentLifecycleState {
    NotInstalled,
    Installing,
    Installed,
    Ready,
    Running,
    Stopping,
    Uninstalling,
    External,
    Broken,
    Repairable,
}

impl AgentLifecycleState {
    pub const ALL: [Self; 10] = [
        Self::NotInstalled,
        Self::Installing,
        Self::Installed,
        Self::Ready,
        Self::Running,
        Self::Stopping,
        Self::Uninstalling,
        Self::External,
        Self::Broken,
        Self::Repairable,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NotInstalled => "not_installed",
            Self::Installing => "installing",
            Self::Installed => "installed",
            Self::Ready => "ready",
            Self::Running => "running",
            Self::Stopping => "stopping",
            Self::Uninstalling => "uninstalling",
            Self::External => "external",
            Self::Broken => "broken",
            Self::Repairable => "repairable",
        }
    }

    pub const fn is_bridge_owned(self) -> bool {
        matches!(
            self,
            Self::Installed
                | Self::Ready
                | Self::Running
                | Self::Stopping
                | Self::Uninstalling
                | Self::Repairable
                | Self::Broken
        )
    }

    pub const fn may_have_process(self) -> bool {
        matches!(self, Self::Running | Self::Stopping)
    }

    pub fn can_transition_to(self, next: Self) -> bool {
        LEGAL_TRANSITIONS.contains(&(self, next))
    }
}

impl fmt::Display for AgentLifecycleState {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl FromStr for AgentLifecycleState {
    type Err = ParseAgentLifecycleStateError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        Self::ALL
            .into_iter()
            .find(|state| state.as_str() == value)
            .ok_or_else(|| ParseAgentLifecycleStateError(value.to_owned()))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParseAgentLifecycleStateError(pub String);

impl fmt::Display for ParseAgentLifecycleStateError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "unknown agent lifecycle state: {}", self.0)
    }
}

impl Error for ParseAgentLifecycleStateError {}

pub const LEGAL_TRANSITIONS: [(AgentLifecycleState, AgentLifecycleState); 32] = [
    (
        AgentLifecycleState::NotInstalled,
        AgentLifecycleState::Installing,
    ),
    (
        AgentLifecycleState::NotInstalled,
        AgentLifecycleState::External,
    ),
    (
        AgentLifecycleState::External,
        AgentLifecycleState::NotInstalled,
    ),
    (
        AgentLifecycleState::External,
        AgentLifecycleState::Installing,
    ),
    (
        AgentLifecycleState::Installing,
        AgentLifecycleState::Installed,
    ),
    (
        AgentLifecycleState::Installing,
        AgentLifecycleState::NotInstalled,
    ),
    (
        AgentLifecycleState::Installing,
        AgentLifecycleState::Repairable,
    ),
    (AgentLifecycleState::Installing, AgentLifecycleState::Broken),
    (AgentLifecycleState::Installed, AgentLifecycleState::Ready),
    (
        AgentLifecycleState::Installed,
        AgentLifecycleState::Repairable,
    ),
    (AgentLifecycleState::Installed, AgentLifecycleState::Broken),
    (
        AgentLifecycleState::Installed,
        AgentLifecycleState::Uninstalling,
    ),
    (AgentLifecycleState::Ready, AgentLifecycleState::Running),
    (AgentLifecycleState::Ready, AgentLifecycleState::Installed),
    (AgentLifecycleState::Ready, AgentLifecycleState::Repairable),
    (AgentLifecycleState::Ready, AgentLifecycleState::Broken),
    (
        AgentLifecycleState::Ready,
        AgentLifecycleState::Uninstalling,
    ),
    (AgentLifecycleState::Running, AgentLifecycleState::Stopping),
    (AgentLifecycleState::Running, AgentLifecycleState::Ready),
    (AgentLifecycleState::Running, AgentLifecycleState::Broken),
    (AgentLifecycleState::Stopping, AgentLifecycleState::Ready),
    (
        AgentLifecycleState::Stopping,
        AgentLifecycleState::Uninstalling,
    ),
    (AgentLifecycleState::Stopping, AgentLifecycleState::Broken),
    (
        AgentLifecycleState::Uninstalling,
        AgentLifecycleState::NotInstalled,
    ),
    (
        AgentLifecycleState::Uninstalling,
        AgentLifecycleState::Installed,
    ),
    (
        AgentLifecycleState::Uninstalling,
        AgentLifecycleState::Broken,
    ),
    (
        AgentLifecycleState::Repairable,
        AgentLifecycleState::Installing,
    ),
    (
        AgentLifecycleState::Repairable,
        AgentLifecycleState::Installed,
    ),
    (
        AgentLifecycleState::Repairable,
        AgentLifecycleState::Uninstalling,
    ),
    (AgentLifecycleState::Broken, AgentLifecycleState::Installing),
    (
        AgentLifecycleState::Broken,
        AgentLifecycleState::Uninstalling,
    ),
    (
        AgentLifecycleState::Broken,
        AgentLifecycleState::NotInstalled,
    ),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InvalidAgentLifecycleTransition {
    pub from: AgentLifecycleState,
    pub to: AgentLifecycleState,
}

impl fmt::Display for InvalidAgentLifecycleTransition {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "illegal agent lifecycle transition: {} -> {}",
            self.from, self.to
        )
    }
}

impl Error for InvalidAgentLifecycleTransition {}

pub fn validate_transition(
    from: AgentLifecycleState,
    to: AgentLifecycleState,
) -> Result<(), InvalidAgentLifecycleTransition> {
    if from.can_transition_to(to) {
        Ok(())
    } else {
        Err(InvalidAgentLifecycleTransition { from, to })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PayloadCondition {
    Absent,
    Installed { entrypoint: PathBuf },
    Repairable { reason: RepairReason },
}

impl PayloadCondition {
    pub fn from_status(status: ManagedPayloadStatus) -> Self {
        match status {
            ManagedPayloadStatus::NotInstalled => Self::Absent,
            ManagedPayloadStatus::Installed { entrypoint, .. } => Self::Installed { entrypoint },
            ManagedPayloadStatus::Repairable { reason } => Self::Repairable { reason },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExternalRuntime {
    pub candidate: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReadinessOutcome {
    Ready { version: Option<String> },
    Unavailable { reason: String },
    VendorBlocked { vendor_message: String },
    NotProbed,
}

impl ReadinessOutcome {
    pub const fn is_vendor_owned(&self) -> bool {
        matches!(self, Self::VendorBlocked { .. })
    }

    pub fn message(&self) -> Option<&str> {
        match self {
            Self::Ready { .. } | Self::NotProbed => None,
            Self::Unavailable { reason } => Some(reason),
            Self::VendorBlocked { vendor_message } => Some(vendor_message),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessCondition {
    None,
    Running { pid: u32 },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LifecycleObservation {
    pub payload: PayloadCondition,
    pub external: Option<ExternalRuntime>,
    pub readiness: ReadinessOutcome,
    pub process: ProcessCondition,
}

impl LifecycleObservation {
    pub fn absent() -> Self {
        Self {
            payload: PayloadCondition::Absent,
            external: None,
            readiness: ReadinessOutcome::NotProbed,
            process: ProcessCondition::None,
        }
    }

    pub fn settled_state(&self) -> AgentLifecycleState {
        if matches!(self.process, ProcessCondition::Running { .. }) {
            return AgentLifecycleState::Running;
        }
        match &self.payload {
            PayloadCondition::Repairable { .. } => AgentLifecycleState::Repairable,
            PayloadCondition::Absent => {
                if self.external.is_some() {
                    AgentLifecycleState::External
                } else {
                    AgentLifecycleState::NotInstalled
                }
            }
            PayloadCondition::Installed { .. } => match &self.readiness {
                ReadinessOutcome::Ready { .. } => AgentLifecycleState::Ready,
                ReadinessOutcome::Unavailable { .. } => AgentLifecycleState::Broken,
                ReadinessOutcome::VendorBlocked { .. } | ReadinessOutcome::NotProbed => {
                    AgentLifecycleState::Installed
                }
            },
        }
    }
}

pub const DEFAULT_MAX_CONSECUTIVE_FAILURES: u32 = 3;
pub const FAILURE_CONTEXT_MAX_BYTES: usize = 2_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RedactedFailure {
    pub context: String,
    pub attempt: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FailureBudget {
    max_consecutive: u32,
    consecutive: u32,
    last: Option<RedactedFailure>,
}

impl Default for FailureBudget {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_CONSECUTIVE_FAILURES)
    }
}

impl FailureBudget {
    pub const fn new(max_consecutive: u32) -> Self {
        Self {
            max_consecutive,
            consecutive: 0,
            last: None,
        }
    }

    pub const fn consecutive(&self) -> u32 {
        self.consecutive
    }

    pub const fn max_consecutive(&self) -> u32 {
        self.max_consecutive
    }

    pub const fn is_exhausted(&self) -> bool {
        self.consecutive >= self.max_consecutive
    }

    pub const fn may_retry(&self) -> bool {
        !self.is_exhausted()
    }

    pub const fn last_failure(&self) -> Option<&RedactedFailure> {
        self.last.as_ref()
    }

    pub fn record_failure(&mut self, context: Option<&str>) -> &RedactedFailure {
        self.consecutive = self.consecutive.saturating_add(1);
        self.last = Some(RedactedFailure {
            context: redact_failure_context(context.unwrap_or("no failure context reported")),
            attempt: self.consecutive,
        });
        self.last.as_ref().expect("failure was just recorded")
    }

    pub fn record_success(&mut self) {
        self.consecutive = 0;
    }

    pub fn reset(&mut self) {
        self.consecutive = 0;
        self.last = None;
    }
}

fn redact_failure_context(raw: &str) -> String {
    let mut redacted = secret_interception::sanitize(raw).text;
    if redacted.len() > FAILURE_CONTEXT_MAX_BYTES {
        let mut cut = FAILURE_CONTEXT_MAX_BYTES;
        while cut > 0 && !redacted.is_char_boundary(cut) {
            cut -= 1;
        }
        redacted.truncate(cut);
        redacted.push('…');
    }
    redacted
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentLifecycle {
    state: AgentLifecycleState,
}

impl AgentLifecycle {
    pub const fn new(state: AgentLifecycleState) -> Self {
        Self { state }
    }

    pub const fn state(self) -> AgentLifecycleState {
        self.state
    }

    pub fn transition_to(
        &mut self,
        next: AgentLifecycleState,
    ) -> Result<(), InvalidAgentLifecycleTransition> {
        validate_transition(self.state, next)?;
        self.state = next;
        Ok(())
    }
}

pub trait CancellationSignal: Send + Sync {
    fn is_cancelled(&self) -> bool;
}

impl CancellationSignal for AtomicBool {
    fn is_cancelled(&self) -> bool {
        self.load(Ordering::SeqCst)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LaunchedProcess {
    pub pid: u32,
}

pub trait ReadinessProbe: Send + Sync {
    fn probe(&self, agent_id: &str, entrypoint: &Path) -> ReadinessOutcome;
}

pub trait ProcessSupervisor: Send + Sync {
    fn launch(&self, agent_id: &str, entrypoint: &Path) -> Result<LaunchedProcess, String>;
    fn is_running(&self, pid: u32) -> bool;
    fn stop(&self, pid: u32, reason: ShutdownReason) -> bool;
    fn force_stop(&self, pid: u32, reason: ShutdownReason) -> bool;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentStatus {
    pub agent_id: String,
    pub state: AgentLifecycleState,
    pub readiness: ReadinessOutcome,
    pub external: Option<ExternalRuntime>,
    pub process_id: Option<u32>,
    pub consecutive_failures: u32,
    pub last_failure: Option<RedactedFailure>,
}

impl AgentStatus {
    pub fn vendor_message(&self) -> Option<&str> {
        self.readiness
            .is_vendor_owned()
            .then(|| self.readiness.message())
            .flatten()
    }
}

#[derive(Debug)]
pub enum LifecycleError {
    Payload(BridgeError),
    Transition(InvalidAgentLifecycleTransition),
    ExternalRuntimeNotRemovable {
        agent_id: String,
        candidate: PathBuf,
    },
    NotReadyToLaunch {
        agent_id: String,
        state: AgentLifecycleState,
    },
    RetryBudgetExhausted {
        agent_id: String,
        attempts: u32,
    },
    LaunchFailed {
        agent_id: String,
        context: String,
    },
    StopFailed {
        agent_id: String,
        pid: u32,
    },
}

impl fmt::Display for LifecycleError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Payload(error) => write!(formatter, "{error}"),
            Self::Transition(error) => write!(formatter, "{error}"),
            Self::ExternalRuntimeNotRemovable {
                agent_id,
                candidate,
            } => write!(
                formatter,
                "{agent_id} is a user-managed runtime at {} — Bridge holds no receipt for it and will not remove it",
                candidate.display()
            ),
            Self::NotReadyToLaunch { agent_id, state } => write!(
                formatter,
                "{agent_id} cannot be launched from {state}; only a ready agent can be launched"
            ),
            Self::RetryBudgetExhausted { agent_id, attempts } => write!(
                formatter,
                "{agent_id} failed {attempts} times in a row; retry must be requested explicitly"
            ),
            Self::LaunchFailed { agent_id, context } => {
                write!(formatter, "{agent_id} failed to launch: {context}")
            }
            Self::StopFailed { agent_id, pid } => {
                write!(formatter, "{agent_id} process {pid} did not stop")
            }
        }
    }
}

impl Error for LifecycleError {}

impl From<InvalidAgentLifecycleTransition> for LifecycleError {
    fn from(error: InvalidAgentLifecycleTransition) -> Self {
        Self::Transition(error)
    }
}

impl From<BridgeError> for LifecycleError {
    fn from(error: BridgeError) -> Self {
        Self::Payload(error)
    }
}

#[derive(Debug)]
struct AgentRecord {
    in_flight: Option<AgentLifecycleState>,
    budget: FailureBudget,
    process: Option<LaunchedProcess>,
    last_activity: Instant,
}

impl Default for AgentRecord {
    fn default() -> Self {
        Self {
            in_flight: None,
            budget: FailureBudget::default(),
            process: None,
            last_activity: Instant::now(),
        }
    }
}

pub struct AgentLifecycleCoordinator {
    store: ManagedPayloadStore,
    probe: Arc<dyn ReadinessProbe>,
    supervisor: Arc<dyn ProcessSupervisor>,
    idle_timeout: Option<Duration>,
    records: Mutex<HashMap<String, AgentRecord>>,
    operations: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl AgentLifecycleCoordinator {
    pub fn new(
        store: ManagedPayloadStore,
        probe: Arc<dyn ReadinessProbe>,
        supervisor: Arc<dyn ProcessSupervisor>,
        idle_timeout: Option<Duration>,
    ) -> Self {
        Self {
            store,
            probe,
            supervisor,
            idle_timeout,
            records: Mutex::new(HashMap::new()),
            operations: Mutex::new(HashMap::new()),
        }
    }

    fn operation_lock(&self, agent_id: &str) -> Arc<Mutex<()>> {
        self.operations
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .entry(agent_id.to_owned())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    #[cfg(test)]
    fn store(&self) -> &ManagedPayloadStore {
        &self.store
    }

    fn records(&self) -> std::sync::MutexGuard<'_, HashMap<String, AgentRecord>> {
        self.records
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    pub fn observe(
        &self,
        agent_id: &str,
        external_candidates: &[PathBuf],
    ) -> Result<LifecycleObservation, LifecycleError> {
        let payload = PayloadCondition::from_status(self.store.status(agent_id)?);
        let external = external_candidates
            .iter()
            .map(inspect_external_runtime)
            .find(|inspection| inspection.available)
            .map(|inspection| ExternalRuntime {
                candidate: inspection.candidate,
            });
        let readiness = match &payload {
            PayloadCondition::Installed { entrypoint } => self.probe.probe(agent_id, entrypoint),
            PayloadCondition::Absent | PayloadCondition::Repairable { .. } => {
                ReadinessOutcome::NotProbed
            }
        };
        let process = self.live_process(agent_id);
        Ok(LifecycleObservation {
            payload,
            external,
            readiness,
            process,
        })
    }

    fn live_process(&self, agent_id: &str) -> ProcessCondition {
        let mut records = self.records();
        let Some(record) = records.get_mut(agent_id) else {
            return ProcessCondition::None;
        };
        match record.process {
            Some(process) if self.supervisor.is_running(process.pid) => {
                ProcessCondition::Running { pid: process.pid }
            }
            Some(_) => {
                record.process = None;
                ProcessCondition::None
            }
            None => ProcessCondition::None,
        }
    }

    pub fn status(
        &self,
        agent_id: &str,
        external_candidates: &[PathBuf],
    ) -> Result<AgentStatus, LifecycleError> {
        let observation = self.observe(agent_id, external_candidates)?;
        Ok(self.status_from(agent_id, observation))
    }

    fn status_from(&self, agent_id: &str, observation: LifecycleObservation) -> AgentStatus {
        let records = self.records();
        let record = records.get(agent_id);
        let settled = observation.settled_state();
        let state = match record.and_then(|record| record.in_flight) {
            Some(in_flight) => in_flight,
            None if record.is_some_and(|record| record.budget.is_exhausted())
                && settled == AgentLifecycleState::Ready =>
            {
                AgentLifecycleState::Broken
            }
            None => settled,
        };
        AgentStatus {
            agent_id: agent_id.to_owned(),
            state,
            readiness: observation.readiness,
            external: observation.external,
            process_id: match observation.process {
                ProcessCondition::Running { pid } => Some(pid),
                ProcessCondition::None => None,
            },
            consecutive_failures: record
                .map(|record| record.budget.consecutive())
                .unwrap_or(0),
            last_failure: record.and_then(|record| record.budget.last_failure().cloned()),
        }
    }

    fn current_state(
        &self,
        agent_id: &str,
        external_candidates: &[PathBuf],
    ) -> Result<AgentLifecycleState, LifecycleError> {
        Ok(self.status(agent_id, external_candidates)?.state)
    }

    fn begin(
        &self,
        agent_id: &str,
        from: AgentLifecycleState,
        to: AgentLifecycleState,
    ) -> Result<(), LifecycleError> {
        validate_transition(from, to)?;
        let mut records = self.records();
        records.entry(agent_id.to_owned()).or_default().in_flight = Some(to);
        Ok(())
    }

    fn finish(
        &self,
        agent_id: &str,
        from: AgentLifecycleState,
        to: AgentLifecycleState,
    ) -> Result<(), LifecycleError> {
        validate_transition(from, to)?;
        let mut records = self.records();
        if let Some(record) = records.get_mut(agent_id) {
            record.in_flight = None;
        }
        Ok(())
    }

    fn finish_failed_install(&self, agent_id: &str) -> Result<(), LifecycleError> {
        let settled = match self.store.status(agent_id) {
            Ok(ManagedPayloadStatus::NotInstalled) => AgentLifecycleState::NotInstalled,
            Ok(ManagedPayloadStatus::Installed { .. }) => AgentLifecycleState::Installed,
            Ok(ManagedPayloadStatus::Repairable { .. }) => AgentLifecycleState::Repairable,
            Err(_) => AgentLifecycleState::Broken,
        };
        self.finish(agent_id, AgentLifecycleState::Installing, settled)
    }

    pub fn install(
        &self,
        recipe: &PayloadRecipe,
        external_candidates: &[PathBuf],
        cancelled: &dyn CancellationSignal,
    ) -> Result<AgentStatus, LifecycleError> {
        let lock = self.operation_lock(&recipe.agent_id);
        let _guard = lock.lock().unwrap_or_else(|error| error.into_inner());
        self.install_locked(recipe, external_candidates, cancelled)
    }

    fn install_locked(
        &self,
        recipe: &PayloadRecipe,
        external_candidates: &[PathBuf],
        cancelled: &dyn CancellationSignal,
    ) -> Result<AgentStatus, LifecycleError> {
        let agent_id = recipe.agent_id.as_str();
        let from = self.current_state(agent_id, external_candidates)?;
        self.begin(agent_id, from, AgentLifecycleState::Installing)?;

        if cancelled.is_cancelled() {
            self.finish(
                agent_id,
                AgentLifecycleState::Installing,
                AgentLifecycleState::NotInstalled,
            )?;
            return self.status(agent_id, external_candidates);
        }

        let installed = if from == AgentLifecycleState::Repairable {
            self.store.repair(recipe).map(|_| ())
        } else {
            self.store.install(recipe).map(|_| ())
        };
        let outcome = match installed {
            Ok(_) if cancelled.is_cancelled() => {
                if let Err(error) = self.store.uninstall(agent_id) {
                    self.finish_failed_install(agent_id)?;
                    return Err(error.into());
                }
                self.finish(
                    agent_id,
                    AgentLifecycleState::Installing,
                    AgentLifecycleState::NotInstalled,
                )?;
                return self.status(agent_id, external_candidates);
            }
            Ok(_) => {
                let observation = match self.observe(agent_id, external_candidates) {
                    Ok(observation) => observation,
                    Err(error) => {
                        self.finish_failed_install(agent_id)?;
                        return Err(error);
                    }
                };
                match observation.settled_state() {
                    AgentLifecycleState::Repairable => AgentLifecycleState::Repairable,
                    _ => AgentLifecycleState::Installed,
                }
            }
            Err(error) => {
                self.finish_failed_install(agent_id)?;
                return Err(error.into());
            }
        };
        self.finish(agent_id, AgentLifecycleState::Installing, outcome)?;
        self.status(agent_id, external_candidates)
    }

    pub fn ensure_running(
        &self,
        agent_id: &str,
        external_candidates: &[PathBuf],
    ) -> Result<AgentStatus, LifecycleError> {
        let lock = self.operation_lock(agent_id);
        let _guard = lock.lock().unwrap_or_else(|error| error.into_inner());
        self.ensure_running_locked(agent_id, external_candidates)
    }

    fn ensure_running_locked(
        &self,
        agent_id: &str,
        external_candidates: &[PathBuf],
    ) -> Result<AgentStatus, LifecycleError> {
        let observation = self.observe(agent_id, external_candidates)?;
        let state = self.status_from(agent_id, observation.clone()).state;
        if state == AgentLifecycleState::Running {
            self.touch(agent_id);
            return Ok(self.status_from(agent_id, observation));
        }
        {
            let records = self.records();
            if let Some(record) = records.get(agent_id) {
                if !record.budget.may_retry() {
                    return Err(LifecycleError::RetryBudgetExhausted {
                        agent_id: agent_id.to_owned(),
                        attempts: record.budget.consecutive(),
                    });
                }
            }
        }
        if state != AgentLifecycleState::Ready {
            return Err(LifecycleError::NotReadyToLaunch {
                agent_id: agent_id.to_owned(),
                state,
            });
        }
        let PayloadCondition::Installed { entrypoint } = &observation.payload else {
            return Err(LifecycleError::NotReadyToLaunch {
                agent_id: agent_id.to_owned(),
                state,
            });
        };
        validate_transition(AgentLifecycleState::Ready, AgentLifecycleState::Running)?;
        match self.supervisor.launch(agent_id, entrypoint) {
            Ok(process) => {
                let mut records = self.records();
                let record = records.entry(agent_id.to_owned()).or_default();
                record.process = Some(process);
                record.last_activity = Instant::now();
                record.budget.record_success();
                drop(records);
                self.status(agent_id, external_candidates)
            }
            Err(context) => {
                let mut records = self.records();
                let record = records.entry(agent_id.to_owned()).or_default();
                let redacted = record.budget.record_failure(Some(&context)).context.clone();
                drop(records);
                Err(LifecycleError::LaunchFailed {
                    agent_id: agent_id.to_owned(),
                    context: redacted,
                })
            }
        }
    }

    pub fn note_process_exit(
        &self,
        agent_id: &str,
        pid: u32,
        failure_context: Option<&str>,
    ) -> Result<(), LifecycleError> {
        let mut records = self.records();
        let Some(record) = records.get_mut(agent_id) else {
            return Ok(());
        };
        match record.process {
            Some(process) if process.pid == pid => {}
            Some(_) | None => return Ok(()),
        }
        record.process = None;
        match failure_context {
            Some(context) => {
                record.budget.record_failure(Some(context));
            }
            None => record.budget.record_success(),
        }
        Ok(())
    }

    pub fn reset_retry_budget(&self, agent_id: &str) {
        let mut records = self.records();
        records
            .entry(agent_id.to_owned())
            .or_default()
            .budget
            .reset();
    }

    fn touch(&self, agent_id: &str) {
        let mut records = self.records();
        records
            .entry(agent_id.to_owned())
            .or_default()
            .last_activity = Instant::now();
    }

    pub fn stop(
        &self,
        agent_id: &str,
        reason: ShutdownReason,
        external_candidates: &[PathBuf],
    ) -> Result<AgentStatus, LifecycleError> {
        let lock = self.operation_lock(agent_id);
        let _guard = lock.lock().unwrap_or_else(|error| error.into_inner());
        self.stop_locked(agent_id, reason, external_candidates)
    }

    fn stop_locked(
        &self,
        agent_id: &str,
        reason: ShutdownReason,
        external_candidates: &[PathBuf],
    ) -> Result<AgentStatus, LifecycleError> {
        let pid = match self.live_process(agent_id) {
            ProcessCondition::Running { pid } => pid,
            ProcessCondition::None => return self.status(agent_id, external_candidates),
        };
        let from = self.status(agent_id, external_candidates)?.state;
        if from != AgentLifecycleState::Running {
            return Err(LifecycleError::Transition(
                InvalidAgentLifecycleTransition {
                    from,
                    to: AgentLifecycleState::Stopping,
                },
            ));
        }
        self.begin(agent_id, from, AgentLifecycleState::Stopping)?;
        let _stop_requested = self.supervisor.stop(pid, reason);
        let still_running = self.supervisor.is_running(pid);
        {
            let mut records = self.records();
            if let Some(record) = records.get_mut(agent_id) {
                if !still_running {
                    record.process = None;
                }
            }
        }
        if still_running {
            self.finish(
                agent_id,
                AgentLifecycleState::Stopping,
                AgentLifecycleState::Broken,
            )?;
            return Err(LifecycleError::StopFailed {
                agent_id: agent_id.to_owned(),
                pid,
            });
        }
        self.finish(
            agent_id,
            AgentLifecycleState::Stopping,
            AgentLifecycleState::Ready,
        )?;
        self.status(agent_id, external_candidates)
    }

    pub fn uninstall(
        &self,
        agent_id: &str,
        external_candidates: &[PathBuf],
    ) -> Result<AgentStatus, LifecycleError> {
        let lock = self.operation_lock(agent_id);
        let _guard = lock.lock().unwrap_or_else(|error| error.into_inner());
        self.uninstall_locked(agent_id, external_candidates)
    }

    fn uninstall_locked(
        &self,
        agent_id: &str,
        external_candidates: &[PathBuf],
    ) -> Result<AgentStatus, LifecycleError> {
        let observation = self.observe(agent_id, external_candidates)?;
        let state = self.status_from(agent_id, observation.clone()).state;

        if state == AgentLifecycleState::External {
            let candidate = observation
                .external
                .map(|external| external.candidate)
                .unwrap_or_default();
            return Err(LifecycleError::ExternalRuntimeNotRemovable {
                agent_id: agent_id.to_owned(),
                candidate,
            });
        }
        if state == AgentLifecycleState::NotInstalled {
            return self.status(agent_id, external_candidates);
        }

        let state = if state == AgentLifecycleState::Running {
            self.stop_locked(agent_id, ShutdownReason::Replaced, external_candidates)?
                .state
        } else {
            state
        };
        if let ProcessCondition::Running { pid } = self.live_process(agent_id) {
            return Err(LifecycleError::StopFailed {
                agent_id: agent_id.to_owned(),
                pid,
            });
        }

        self.begin(agent_id, state, AgentLifecycleState::Uninstalling)?;
        match self.store.uninstall(agent_id) {
            Ok(_) => {
                self.finish(
                    agent_id,
                    AgentLifecycleState::Uninstalling,
                    AgentLifecycleState::NotInstalled,
                )?;
                self.records().remove(agent_id);
                self.status(agent_id, external_candidates)
            }
            Err(error) => {
                self.finish(
                    agent_id,
                    AgentLifecycleState::Uninstalling,
                    AgentLifecycleState::Installed,
                )?;
                Err(LifecycleError::Payload(error))
            }
        }
    }

    pub fn shutdown(&self) -> Vec<LifecycleError> {
        let agent_ids = self.records().keys().cloned().collect::<Vec<_>>();
        let mut errors = Vec::new();
        for agent_id in agent_ids {
            if let Err(error) = self.shutdown_agent(&agent_id) {
                errors.push(error);
            }
        }
        errors
    }

    fn shutdown_agent(&self, agent_id: &str) -> Result<AgentStatus, LifecycleError> {
        let lock = self.operation_lock(agent_id);
        let _guard = lock.lock().unwrap_or_else(|error| error.into_inner());
        match self.stop_locked(agent_id, ShutdownReason::AppShutdown, &[]) {
            Ok(status) => Ok(status),
            Err(LifecycleError::StopFailed { pid, .. }) => {
                let _force_requested = self.supervisor.force_stop(pid, ShutdownReason::AppShutdown);
                if self.supervisor.is_running(pid) {
                    return Err(LifecycleError::StopFailed {
                        agent_id: agent_id.to_owned(),
                        pid,
                    });
                }
                let mut records = self.records();
                if let Some(record) = records.get_mut(agent_id) {
                    if record.process.is_some_and(|process| process.pid == pid) {
                        record.process = None;
                    }
                }
                drop(records);
                self.status(agent_id, &[])
            }
            Err(error) => Err(error),
        }
    }

    pub fn sweep_idle(&self) -> Vec<LifecycleError> {
        let Some(timeout) = self.idle_timeout else {
            return Vec::new();
        };
        let idle = self
            .records()
            .iter()
            .filter(|(_, record)| {
                record.process.is_some() && record.last_activity.elapsed() >= timeout
            })
            .map(|(agent_id, _)| agent_id.clone())
            .collect::<Vec<_>>();
        idle.into_iter()
            .filter_map(|agent_id| self.stop(&agent_id, ShutdownReason::UserStopped, &[]).err())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::managed_payload::{source_digest, PayloadShape};
    use std::collections::HashSet;
    use std::fs;

    #[test]
    fn every_state_pair_matches_the_locked_transition_matrix() {
        let expected = LEGAL_TRANSITIONS.into_iter().collect::<HashSet<_>>();
        assert_eq!(
            expected.len(),
            LEGAL_TRANSITIONS.len(),
            "legal transitions must be unique"
        );

        let mut accepted = 0;
        for from in AgentLifecycleState::ALL {
            for to in AgentLifecycleState::ALL {
                let should_accept = expected.contains(&(from, to));
                assert_eq!(
                    validate_transition(from, to).is_ok(),
                    should_accept,
                    "unexpected transition verdict for {from} -> {to}"
                );
                if should_accept {
                    accepted += 1;
                }
            }
        }
        assert_eq!(accepted, LEGAL_TRANSITIONS.len());
        assert_eq!(
            AgentLifecycleState::ALL.len() * AgentLifecycleState::ALL.len(),
            100,
            "the matrix must cover every ordered pair of the ten states"
        );
    }

    #[test]
    fn wire_strings_round_trip_and_reject_unknown_states() {
        let mut seen = HashSet::new();
        for state in AgentLifecycleState::ALL {
            assert!(seen.insert(state.as_str()), "duplicate wire string");
            assert_eq!(
                state.as_str().parse::<AgentLifecycleState>().unwrap(),
                state
            );
            assert_eq!(state.to_string(), state.as_str());
        }
        assert_eq!(
            "ready".parse::<AgentLifecycleState>().unwrap(),
            AgentLifecycleState::Ready
        );
        let error = "Ready".parse::<AgentLifecycleState>().unwrap_err();
        assert_eq!(error, ParseAgentLifecycleStateError("Ready".into()));
        assert!(error.to_string().contains("unknown agent lifecycle state"));
        assert!("".parse::<AgentLifecycleState>().is_err());
    }

    #[test]
    fn running_cannot_reach_uninstalling_without_stopping() {
        let direct = validate_transition(
            AgentLifecycleState::Running,
            AgentLifecycleState::Uninstalling,
        )
        .unwrap_err();
        assert_eq!(direct.from, AgentLifecycleState::Running);
        assert_eq!(direct.to, AgentLifecycleState::Uninstalling);
        assert!(direct
            .to_string()
            .contains("illegal agent lifecycle transition: running -> uninstalling"));

        let mut lifecycle = AgentLifecycle::new(AgentLifecycleState::Running);
        assert!(lifecycle
            .transition_to(AgentLifecycleState::Uninstalling)
            .is_err());
        assert_eq!(
            lifecycle.state(),
            AgentLifecycleState::Running,
            "a rejected transition must not mutate state"
        );
        lifecycle
            .transition_to(AgentLifecycleState::Stopping)
            .unwrap();
        lifecycle
            .transition_to(AgentLifecycleState::Uninstalling)
            .unwrap();
    }

    #[test]
    fn no_state_that_may_hold_a_process_reaches_uninstalling_directly() {
        for from in AgentLifecycleState::ALL
            .into_iter()
            .filter(|state| state.may_have_process() && *state != AgentLifecycleState::Stopping)
        {
            assert!(
                validate_transition(from, AgentLifecycleState::Uninstalling).is_err(),
                "{from} must stop before uninstalling"
            );
        }
    }

    #[test]
    fn external_runtimes_have_no_path_into_uninstalling() {
        assert!(!AgentLifecycleState::External.is_bridge_owned());
        assert!(validate_transition(
            AgentLifecycleState::External,
            AgentLifecycleState::Uninstalling
        )
        .is_err());
        for from in AgentLifecycleState::ALL
            .into_iter()
            .filter(|state| !state.is_bridge_owned())
        {
            assert!(
                validate_transition(from, AgentLifecycleState::Uninstalling).is_err(),
                "{from} does not own a payload and must not begin uninstalling"
            );
        }
    }

    #[test]
    fn repair_and_retry_paths_are_explicit() {
        let mut lifecycle = AgentLifecycle::new(AgentLifecycleState::Repairable);
        lifecycle
            .transition_to(AgentLifecycleState::Installing)
            .unwrap();
        lifecycle
            .transition_to(AgentLifecycleState::Installed)
            .unwrap();

        let mut broken = AgentLifecycle::new(AgentLifecycleState::Broken);
        assert!(
            broken.transition_to(AgentLifecycleState::Ready).is_err(),
            "a broken agent must be reinstalled or repaired, never promoted straight to ready"
        );
        broken
            .transition_to(AgentLifecycleState::Installing)
            .unwrap();
    }

    fn installed_payload() -> PayloadCondition {
        PayloadCondition::Installed {
            entrypoint: PathBuf::from("/managed/agents/a/installations/i/payload/bin/agent"),
        }
    }

    fn external() -> Option<ExternalRuntime> {
        Some(ExternalRuntime {
            candidate: PathBuf::from("/usr/local/bin/agent"),
        })
    }

    #[test]
    fn settled_state_separates_payload_readiness_and_process() {
        let cases: [(LifecycleObservation, AgentLifecycleState); 9] = [
            (
                LifecycleObservation::absent(),
                AgentLifecycleState::NotInstalled,
            ),
            (
                LifecycleObservation {
                    external: external(),
                    ..LifecycleObservation::absent()
                },
                AgentLifecycleState::External,
            ),
            (
                LifecycleObservation {
                    payload: installed_payload(),
                    ..LifecycleObservation::absent()
                },
                AgentLifecycleState::Installed,
            ),
            (
                LifecycleObservation {
                    payload: installed_payload(),
                    readiness: ReadinessOutcome::Ready {
                        version: Some("1.2.3".into()),
                    },
                    ..LifecycleObservation::absent()
                },
                AgentLifecycleState::Ready,
            ),
            (
                LifecycleObservation {
                    payload: installed_payload(),
                    readiness: ReadinessOutcome::Unavailable {
                        reason: "Node.js 18+ is required to run Claude models".into(),
                    },
                    ..LifecycleObservation::absent()
                },
                AgentLifecycleState::Broken,
            ),
            (
                LifecycleObservation {
                    payload: installed_payload(),
                    readiness: ReadinessOutcome::Ready { version: None },
                    process: ProcessCondition::Running { pid: 4321 },
                    ..LifecycleObservation::absent()
                },
                AgentLifecycleState::Running,
            ),
            (
                LifecycleObservation {
                    payload: PayloadCondition::Repairable {
                        reason: RepairReason::EntrypointNotExecutable,
                    },
                    readiness: ReadinessOutcome::Ready { version: None },
                    ..LifecycleObservation::absent()
                },
                AgentLifecycleState::Repairable,
            ),
            (
                LifecycleObservation {
                    payload: installed_payload(),
                    external: external(),
                    readiness: ReadinessOutcome::Ready { version: None },
                    ..LifecycleObservation::absent()
                },
                AgentLifecycleState::Ready,
            ),
            (
                LifecycleObservation {
                    payload: PayloadCondition::Absent,
                    process: ProcessCondition::Running { pid: 99 },
                    ..LifecycleObservation::absent()
                },
                AgentLifecycleState::Running,
            ),
        ];

        for (observation, expected) in cases {
            assert_eq!(
                observation.settled_state(),
                expected,
                "unexpected settled state for {observation:?}"
            );
        }

        let mut stranded = AgentLifecycle::new(AgentLifecycleState::Running);
        stranded
            .transition_to(AgentLifecycleState::Stopping)
            .unwrap();
        stranded
            .transition_to(AgentLifecycleState::Uninstalling)
            .unwrap();
    }

    #[test]
    fn settled_state_never_infers_an_in_flight_operation() {
        for payload in [
            PayloadCondition::Absent,
            installed_payload(),
            PayloadCondition::Repairable {
                reason: RepairReason::IntegrityDrift,
            },
        ] {
            for readiness in [
                ReadinessOutcome::NotProbed,
                ReadinessOutcome::Ready { version: None },
                ReadinessOutcome::Unavailable { reason: "x".into() },
                ReadinessOutcome::VendorBlocked {
                    vendor_message: "y".into(),
                },
            ] {
                for process in [ProcessCondition::None, ProcessCondition::Running { pid: 1 }] {
                    for external in [None, external()] {
                        let state = LifecycleObservation {
                            payload: payload.clone(),
                            external,
                            readiness: readiness.clone(),
                            process,
                        }
                        .settled_state();
                        assert!(
                            !matches!(
                                state,
                                AgentLifecycleState::Installing
                                    | AgentLifecycleState::Stopping
                                    | AgentLifecycleState::Uninstalling
                            ),
                            "observation must not infer the in-flight state {state}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn vendor_auth_block_keeps_the_agent_installed_and_the_message_intact() {
        let vendor_message =
            "Not logged in. Run `codex login` to authenticate with your ChatGPT account.";
        let readiness = ReadinessOutcome::VendorBlocked {
            vendor_message: vendor_message.into(),
        };
        let observation = LifecycleObservation {
            payload: installed_payload(),
            readiness: readiness.clone(),
            ..LifecycleObservation::absent()
        };

        assert_eq!(
            observation.settled_state(),
            AgentLifecycleState::Installed,
            "a vendor auth prompt is not a Bridge failure and not readiness"
        );
        assert_ne!(observation.settled_state(), AgentLifecycleState::Broken);
        assert!(readiness.is_vendor_owned());
        assert_eq!(readiness.message(), Some(vendor_message));

        let bridge_side = ReadinessOutcome::Unavailable {
            reason: "Node.js 18+ is required".into(),
        };
        assert!(!bridge_side.is_vendor_owned());
        assert!(!ReadinessOutcome::Ready { version: None }.is_vendor_owned());
        assert_eq!(ReadinessOutcome::Ready { version: None }.message(), None);
    }

    #[test]
    fn payload_conditions_map_from_the_engine_without_reinterpretation() {
        assert_eq!(
            PayloadCondition::from_status(ManagedPayloadStatus::NotInstalled),
            PayloadCondition::Absent
        );
        for reason in [
            RepairReason::CorruptActiveReceipt,
            RepairReason::ActiveReceiptMismatch,
            RepairReason::MissingInstallation,
            RepairReason::CorruptEmbeddedReceipt,
            RepairReason::ReceiptChainMismatch,
            RepairReason::MissingPayload,
            RepairReason::MissingEntrypoint,
            RepairReason::EntrypointNotExecutable,
            RepairReason::IntegrityDrift,
            RepairReason::UnsafeManagedPath,
        ] {
            let condition =
                PayloadCondition::from_status(ManagedPayloadStatus::Repairable { reason });
            assert_eq!(
                condition,
                PayloadCondition::Repairable { reason },
                "repair reasons must survive the reduction unchanged"
            );
            assert_eq!(
                LifecycleObservation {
                    payload: condition,
                    ..LifecycleObservation::absent()
                }
                .settled_state(),
                AgentLifecycleState::Repairable
            );
        }
    }

    #[test]
    fn failure_budget_bounds_crash_loops_and_redacts_context() {
        let mut budget = FailureBudget::new(3);
        assert!(budget.may_retry() && !budget.is_exhausted());
        assert_eq!(budget.last_failure(), None);

        for attempt in 1..=3 {
            let recorded = budget.record_failure(Some("exit status: 1")).clone();
            assert_eq!(recorded.attempt, attempt);
            assert_eq!(budget.consecutive(), attempt);
        }
        assert!(
            budget.is_exhausted(),
            "three failures must exhaust a budget of three"
        );
        assert!(
            !budget.may_retry(),
            "Bridge must stop relaunching once the budget is spent"
        );

        for _ in 0..5 {
            budget.record_failure(None);
        }
        assert!(budget.is_exhausted());
        assert_eq!(
            budget.last_failure().unwrap().context,
            "no failure context reported"
        );

        budget.record_success();
        assert!(budget.may_retry() && !budget.is_exhausted());
        assert_eq!(budget.consecutive(), 0);
        assert!(budget.last_failure().is_some());

        budget.reset();
        assert_eq!(budget.last_failure(), None);
        assert_eq!(FailureBudget::default().max_consecutive(), 3);
    }

    #[test]
    fn retained_failure_context_is_redacted_and_bounded() {
        let mut budget = FailureBudget::default();
        let leaky = "Provider process exit status: 1. Stderr tail:\n\
             auth failed for sk-ant-api03-ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ\n\
             OPENAI_API_KEY=sk-proj-YYYYYYYYYYYYYYYYYYYYYYYYYY\n\
             Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345";
        let context = budget.record_failure(Some(leaky)).context.clone();

        assert!(
            !context.contains("sk-ant-api03-ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ"),
            "an Anthropic key must not survive into lifecycle state: {context}"
        );
        assert!(!context.contains("sk-proj-YYYYYYYYYYYYYYYYYYYYYYYYYY"));
        assert!(!context.contains("abcdefghijklmnopqrstuvwxyz012345"));
        assert!(
            context.contains("exit status: 1"),
            "the useful part of the context must survive: {context}"
        );

        let mut long = FailureBudget::default();
        let oversized = format!("{}é", "s".repeat(FAILURE_CONTEXT_MAX_BYTES));
        let bounded = long.record_failure(Some(&oversized)).context.clone();
        assert!(bounded.len() <= FAILURE_CONTEXT_MAX_BYTES + '…'.len_utf8());
        assert!(bounded.ends_with('…'));
        assert!(std::str::from_utf8(bounded.as_bytes()).is_ok());
    }

    struct FakeProbe {
        outcome: Mutex<ReadinessOutcome>,
    }

    impl FakeProbe {
        fn ready() -> Arc<Self> {
            Arc::new(Self {
                outcome: Mutex::new(ReadinessOutcome::Ready {
                    version: Some("1.0.0".into()),
                }),
            })
        }
        fn set(&self, outcome: ReadinessOutcome) {
            *self.outcome.lock().unwrap() = outcome;
        }
    }

    impl ReadinessProbe for FakeProbe {
        fn probe(&self, _agent_id: &str, _entrypoint: &Path) -> ReadinessOutcome {
            self.outcome.lock().unwrap().clone()
        }
    }

    struct RecordingSupervisor {
        log: Mutex<Vec<String>>,
        running: Mutex<HashSet<u32>>,
        next_pid: Mutex<u32>,
        launch_error: Mutex<Option<String>>,
        refuse_stop: Mutex<bool>,
        acknowledge_stop_without_stopping: Mutex<bool>,
        watched_payload: Mutex<Option<PathBuf>>,
        launch_gate_open: Mutex<bool>,
        launch_gated: Mutex<bool>,
    }

    impl RecordingSupervisor {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                log: Mutex::new(Vec::new()),
                running: Mutex::new(HashSet::new()),
                next_pid: Mutex::new(1000),
                launch_error: Mutex::new(None),
                refuse_stop: Mutex::new(false),
                acknowledge_stop_without_stopping: Mutex::new(false),
                watched_payload: Mutex::new(None),
                launch_gate_open: Mutex::new(true),
                launch_gated: Mutex::new(false),
            })
        }
        fn log(&self) -> Vec<String> {
            self.log.lock().unwrap().clone()
        }
        fn watch(&self, path: PathBuf) {
            *self.watched_payload.lock().unwrap() = Some(path);
        }
        fn fail_launch_with(&self, context: &str) {
            *self.launch_error.lock().unwrap() = Some(context.to_owned());
        }
        fn allow_launch(&self) {
            *self.launch_error.lock().unwrap() = None;
        }
        fn refuse_stop(&self, refuse: bool) {
            *self.refuse_stop.lock().unwrap() = refuse;
        }
        fn acknowledge_stop_without_stopping(&self, acknowledge: bool) {
            *self.acknowledge_stop_without_stopping.lock().unwrap() = acknowledge;
        }
        fn exit_without_notifying(&self, pid: u32) {
            self.running.lock().unwrap().remove(&pid);
        }
        fn gate_launches(&self) {
            *self.launch_gate_open.lock().unwrap() = false;
        }
        fn open_launch_gate(&self) {
            *self.launch_gate_open.lock().unwrap() = true;
        }
        fn launch_reached_gate(&self) -> bool {
            *self.launch_gated.lock().unwrap()
        }
    }

    impl ProcessSupervisor for RecordingSupervisor {
        fn launch(&self, agent_id: &str, _entrypoint: &Path) -> Result<LaunchedProcess, String> {
            if let Some(error) = self.launch_error.lock().unwrap().clone() {
                self.log
                    .lock()
                    .unwrap()
                    .push(format!("launch-failed:{agent_id}"));
                return Err(error);
            }
            if !*self.launch_gate_open.lock().unwrap() {
                *self.launch_gated.lock().unwrap() = true;
                for _ in 0..400 {
                    if *self.launch_gate_open.lock().unwrap() {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
            }
            let mut next = self.next_pid.lock().unwrap();
            *next += 1;
            let pid = *next;
            self.running.lock().unwrap().insert(pid);
            self.log
                .lock()
                .unwrap()
                .push(format!("launch:{agent_id}:{pid}"));
            Ok(LaunchedProcess { pid })
        }

        fn is_running(&self, pid: u32) -> bool {
            self.running.lock().unwrap().contains(&pid)
        }

        fn stop(&self, pid: u32, reason: ShutdownReason) -> bool {
            let payload_present = self
                .watched_payload
                .lock()
                .unwrap()
                .as_ref()
                .map(|path| path.exists());
            self.log.lock().unwrap().push(format!(
                "stop:{pid}:{}:payload_present={payload_present:?}",
                reason.as_str()
            ));
            if *self.refuse_stop.lock().unwrap() {
                return false;
            }
            if *self.acknowledge_stop_without_stopping.lock().unwrap() {
                return true;
            }
            self.running.lock().unwrap().remove(&pid);
            true
        }

        fn force_stop(&self, pid: u32, reason: ShutdownReason) -> bool {
            self.log
                .lock()
                .unwrap()
                .push(format!("force-stop:{pid}:{}", reason.as_str()));
            self.running.lock().unwrap().remove(&pid);
            true
        }
    }

    fn managed_recipe(fixture: &Path, agent_id: &str) -> PayloadRecipe {
        let source = fixture.join(format!("{agent_id}-bin"));
        fs::write(&source, format!("fixture runtime for {agent_id}")).unwrap();
        let entrypoint = PathBuf::from("bin/agent");
        PayloadRecipe {
            agent_id: agent_id.into(),
            version: "1.0.0".into(),
            platform: "darwin-aarch64".into(),
            source: format!("fixture://{agent_id}"),
            expected_sha256: source_digest(&source, PayloadShape::File, &entrypoint).unwrap(),
            source_path: source,
            shape: PayloadShape::File,
            entrypoint,
        }
    }

    struct Harness {
        _fixture: tempfile::TempDir,
        fixture_path: PathBuf,
        coordinator: AgentLifecycleCoordinator,
        probe: Arc<FakeProbe>,
        supervisor: Arc<RecordingSupervisor>,
    }

    fn new_harness(idle_timeout: Option<Duration>) -> Harness {
        let fixture = tempfile::tempdir().unwrap();
        let fixture_path = fixture.path().to_path_buf();
        let probe = FakeProbe::ready();
        let supervisor = RecordingSupervisor::new();
        let coordinator = AgentLifecycleCoordinator::new(
            ManagedPayloadStore::new(fixture_path.join("managed")),
            probe.clone(),
            supervisor.clone(),
            idle_timeout,
        );
        Harness {
            _fixture: fixture,
            fixture_path,
            coordinator,
            probe,
            supervisor,
        }
    }

    const NO_CANDIDATES: &[PathBuf] = &[];

    fn go() -> AtomicBool {
        AtomicBool::new(false)
    }

    #[test]
    fn spawn_on_use_launches_only_from_ready() {
        let harness = new_harness(None);
        let recipe = managed_recipe(&harness.fixture_path, "fixture-agent");

        let error = harness
            .coordinator
            .ensure_running("fixture-agent", NO_CANDIDATES)
            .unwrap_err();
        assert!(matches!(
            error,
            LifecycleError::NotReadyToLaunch {
                state: AgentLifecycleState::NotInstalled,
                ..
            }
        ));
        assert!(harness.supervisor.log().is_empty());

        harness.probe.set(ReadinessOutcome::VendorBlocked {
            vendor_message: "Run `codex login` first.".into(),
        });
        harness
            .coordinator
            .install(&recipe, NO_CANDIDATES, &go())
            .unwrap();
        let error = harness
            .coordinator
            .ensure_running("fixture-agent", NO_CANDIDATES)
            .unwrap_err();
        assert!(
            matches!(
                error,
                LifecycleError::NotReadyToLaunch {
                    state: AgentLifecycleState::Installed,
                    ..
                }
            ),
            "a vendor-blocked agent is installed, not launchable: {error}"
        );
        assert!(
            harness.supervisor.log().is_empty(),
            "no launch was attempted"
        );

        harness.probe.set(ReadinessOutcome::Ready { version: None });
        let status = harness
            .coordinator
            .ensure_running("fixture-agent", NO_CANDIDATES)
            .unwrap();
        assert_eq!(status.state, AgentLifecycleState::Running);
        assert!(status.process_id.is_some());
        assert_eq!(harness.supervisor.log().len(), 1);

        let again = harness
            .coordinator
            .ensure_running("fixture-agent", NO_CANDIDATES)
            .unwrap();
        assert_eq!(again.process_id, status.process_id);
        assert_eq!(harness.supervisor.log().len(), 1);
    }

    #[test]
    fn uninstall_stops_a_running_process_before_removing_the_payload() {
        let harness = new_harness(None);
        let recipe = managed_recipe(&harness.fixture_path, "fixture-agent");
        let installed = harness
            .coordinator
            .install(&recipe, NO_CANDIDATES, &go())
            .unwrap();
        assert_eq!(installed.state, AgentLifecycleState::Ready);

        let receipt = read_active_receipt(harness.coordinator.store(), "fixture-agent");
        let installation = harness
            .coordinator
            .store()
            .root()
            .join(&receipt.owned_paths[0]);
        harness.supervisor.watch(installation.clone());

        harness
            .coordinator
            .ensure_running("fixture-agent", NO_CANDIDATES)
            .unwrap();
        assert!(installation.is_dir());

        let status = harness
            .coordinator
            .uninstall("fixture-agent", NO_CANDIDATES)
            .unwrap();
        assert_eq!(status.state, AgentLifecycleState::NotInstalled);
        assert!(!installation.exists(), "the payload must be gone");

        let log = harness.supervisor.log();
        let stop = log
            .iter()
            .find(|entry| entry.starts_with("stop:"))
            .expect("uninstall must stop the process");
        assert!(
            stop.contains("payload_present=Some(true)"),
            "the process must be stopped while the payload is still on disk, got {stop}"
        );
        assert!(
            log.iter().position(|e| e.starts_with("launch:")).unwrap()
                < log.iter().position(|e| e.starts_with("stop:")).unwrap()
        );
    }

    #[test]
    fn uninstall_refuses_while_a_process_will_not_die() {
        let harness = new_harness(None);
        let recipe = managed_recipe(&harness.fixture_path, "fixture-agent");
        harness
            .coordinator
            .install(&recipe, NO_CANDIDATES, &go())
            .unwrap();
        let receipt = read_active_receipt(harness.coordinator.store(), "fixture-agent");
        let installation = harness
            .coordinator
            .store()
            .root()
            .join(&receipt.owned_paths[0]);
        harness
            .coordinator
            .ensure_running("fixture-agent", NO_CANDIDATES)
            .unwrap();

        harness.supervisor.refuse_stop(true);
        let error = harness
            .coordinator
            .uninstall("fixture-agent", NO_CANDIDATES)
            .unwrap_err();
        assert!(
            matches!(error, LifecycleError::StopFailed { .. }),
            "{error}"
        );
        assert!(
            installation.is_dir(),
            "a payload must never be removed while its process is still alive"
        );
    }

    #[test]
    fn uninstall_confirms_a_stopped_pid_is_no_longer_live() {
        let harness = new_harness(None);
        let recipe = managed_recipe(&harness.fixture_path, "fixture-agent");
        harness
            .coordinator
            .install(&recipe, NO_CANDIDATES, &go())
            .unwrap();
        let receipt = read_active_receipt(harness.coordinator.store(), "fixture-agent");
        let installation = harness
            .coordinator
            .store()
            .root()
            .join(&receipt.owned_paths[0]);
        let running = harness
            .coordinator
            .ensure_running("fixture-agent", NO_CANDIDATES)
            .unwrap();
        let pid = running.process_id.expect("launch returns a pid");

        harness.supervisor.acknowledge_stop_without_stopping(true);
        let error = harness
            .coordinator
            .uninstall("fixture-agent", NO_CANDIDATES)
            .unwrap_err();
        assert!(matches!(error, LifecycleError::StopFailed { pid: failed, .. } if failed == pid));
        assert!(
            installation.is_dir(),
            "a payload must remain while its acknowledged-but-live process exists"
        );
        assert_eq!(
            harness
                .coordinator
                .status("fixture-agent", NO_CANDIDATES)
                .unwrap()
                .process_id,
            Some(pid),
            "the coordinator must keep tracking an unconfirmed stop"
        );
    }

    #[test]
    fn external_runtimes_cannot_be_uninstalled() {
        let harness = new_harness(None);
        let external = harness.fixture_path.join("user-installed-agent");
        crate::test_exec::write_executable(&external, b"user's own runtime").unwrap();
        let candidates = vec![external.clone()];

        let status = harness
            .coordinator
            .status("fixture-agent", &candidates)
            .unwrap();
        assert_eq!(status.state, AgentLifecycleState::External);

        let error = harness
            .coordinator
            .uninstall("fixture-agent", &candidates)
            .unwrap_err();
        match &error {
            LifecycleError::ExternalRuntimeNotRemovable { candidate, .. } => {
                assert_eq!(candidate, &external);
            }
            other => panic!("expected a distinct external refusal, got {other}"),
        }
        assert!(
            error.to_string().contains("holds no receipt"),
            "the refusal must say why: {error}"
        );
        assert!(external.exists(), "the user's runtime must be untouched");
        assert!(
            !harness.coordinator.store().root().join("agents").exists(),
            "no receipt may be written for a runtime Bridge does not own"
        );
    }

    #[test]
    fn cancelling_an_install_returns_to_not_installed() {
        let harness = new_harness(None);
        let recipe = managed_recipe(&harness.fixture_path, "fixture-agent");
        let cancelled = AtomicBool::new(true);
        let status = harness
            .coordinator
            .install(&recipe, NO_CANDIDATES, &cancelled)
            .unwrap();
        assert_eq!(status.state, AgentLifecycleState::NotInstalled);
        assert!(!harness
            .coordinator
            .store()
            .root()
            .join("agents/fixture-agent/active.json")
            .exists());

        let late = new_harness(None);
        let recipe = managed_recipe(&late.fixture_path, "fixture-agent");
        let flag = LateCancel::new();
        let status = late
            .coordinator
            .install(&recipe, NO_CANDIDATES, &flag)
            .unwrap();
        assert_eq!(
            flag.polls(),
            2,
            "cancellation must be polled before staging and again after promotion"
        );
        assert_eq!(status.state, AgentLifecycleState::NotInstalled);
        assert!(!late
            .coordinator
            .store()
            .root()
            .join("agents/fixture-agent/active.json")
            .exists());
        assert!(!late
            .coordinator
            .store()
            .root()
            .join("agents/fixture-agent/installations")
            .read_dir()
            .map(|mut entries| entries.next().is_some())
            .unwrap_or(false));
    }

    #[test]
    fn failed_install_returns_an_error_and_never_strands_installing() {
        let harness = new_harness(None);
        let recipe = managed_recipe(&harness.fixture_path, "fixture-agent");
        fs::write(&recipe.source_path, b"tampered after recipe resolution").unwrap();

        let error = harness
            .coordinator
            .install(&recipe, NO_CANDIDATES, &go())
            .unwrap_err();
        assert!(matches!(
            error,
            LifecycleError::Payload(BridgeError::Invalid(_))
        ));
        assert_eq!(
            harness
                .coordinator
                .status("fixture-agent", NO_CANDIDATES)
                .unwrap()
                .state,
            AgentLifecycleState::NotInstalled,
            "a failed install must not report a synthetic in-flight state"
        );

        let corrected = managed_recipe(&harness.fixture_path, "fixture-agent");
        assert_eq!(
            harness
                .coordinator
                .install(&corrected, NO_CANDIDATES, &go())
                .unwrap()
                .state,
            AgentLifecycleState::Ready
        );
    }

    #[test]
    fn failed_cancellation_rollback_never_strands_installing() {
        let harness = new_harness(None);
        let recipe = managed_recipe(&harness.fixture_path, "fixture-agent");
        let cancellation = CorruptRollbackCancel::new(
            harness
                .coordinator
                .store()
                .root()
                .join("agents/fixture-agent/active.json"),
        );

        assert!(matches!(
            harness
                .coordinator
                .install(&recipe, NO_CANDIDATES, &cancellation)
                .unwrap_err(),
            LifecycleError::Payload(_)
        ));
        assert_eq!(
            harness
                .coordinator
                .status("fixture-agent", NO_CANDIDATES)
                .unwrap()
                .state,
            AgentLifecycleState::Repairable,
            "rollback failure must expose the payload condition, not installing"
        );

        assert_eq!(
            harness
                .coordinator
                .install(&recipe, NO_CANDIDATES, &go())
                .unwrap()
                .state,
            AgentLifecycleState::Ready
        );
    }

    struct LateCancel {
        polls: Mutex<u32>,
    }

    impl LateCancel {
        fn new() -> Self {
            Self {
                polls: Mutex::new(0),
            }
        }
        fn polls(&self) -> u32 {
            *self.polls.lock().unwrap()
        }
    }

    impl CancellationSignal for LateCancel {
        fn is_cancelled(&self) -> bool {
            let mut polls = self.polls.lock().unwrap();
            *polls += 1;
            *polls > 1
        }
    }

    struct CorruptRollbackCancel {
        polls: Mutex<u32>,
        active_receipt: PathBuf,
    }

    impl CorruptRollbackCancel {
        fn new(active_receipt: PathBuf) -> Self {
            Self {
                polls: Mutex::new(0),
                active_receipt,
            }
        }
    }

    impl CancellationSignal for CorruptRollbackCancel {
        fn is_cancelled(&self) -> bool {
            let mut polls = self.polls.lock().unwrap();
            *polls += 1;
            if *polls == 2 {
                fs::write(&self.active_receipt, b"corrupt receipt for rollback test").unwrap();
                true
            } else {
                false
            }
        }
    }

    #[test]
    fn app_shutdown_stops_every_running_agent() {
        let harness = new_harness(None);
        for agent_id in ["first-agent", "second-agent"] {
            let recipe = managed_recipe(&harness.fixture_path, agent_id);
            harness
                .coordinator
                .install(&recipe, NO_CANDIDATES, &go())
                .unwrap();
            harness
                .coordinator
                .ensure_running(agent_id, NO_CANDIDATES)
                .unwrap();
        }

        let errors = harness.coordinator.shutdown();
        assert!(errors.is_empty(), "{errors:?}");
        for agent_id in ["first-agent", "second-agent"] {
            let status = harness.coordinator.status(agent_id, NO_CANDIDATES).unwrap();
            assert!(
                !status.state.may_have_process(),
                "{agent_id} was left in {}",
                status.state
            );
            assert_eq!(status.process_id, None);
        }
        let stops = harness
            .supervisor
            .log()
            .into_iter()
            .filter(|entry| entry.starts_with("stop:"))
            .collect::<Vec<_>>();
        assert_eq!(stops.len(), 2);
        assert!(
            stops.iter().all(|entry| entry.contains("app_shutdown")),
            "every stop must be attributed to app shutdown: {stops:?}"
        );
    }

    #[test]
    fn app_shutdown_escalates_a_process_that_refuses_graceful_stop() {
        let harness = new_harness(None);
        let recipe = managed_recipe(&harness.fixture_path, "fixture-agent");
        harness
            .coordinator
            .install(&recipe, NO_CANDIDATES, &go())
            .unwrap();
        let running = harness
            .coordinator
            .ensure_running("fixture-agent", NO_CANDIDATES)
            .unwrap();
        let pid = running.process_id.expect("launch returns a pid");

        harness.supervisor.refuse_stop(true);
        assert!(
            harness.coordinator.shutdown().is_empty(),
            "shutdown must escalate instead of leaving a live child behind"
        );
        let status = harness
            .coordinator
            .status("fixture-agent", NO_CANDIDATES)
            .unwrap();
        assert!(!status.state.may_have_process());
        assert_eq!(status.process_id, None);
        assert!(
            harness
                .supervisor
                .log()
                .iter()
                .any(|entry| entry == &format!("force-stop:{pid}:app_shutdown")),
            "a refusing child must receive the shutdown escalation"
        );
    }

    #[test]
    fn idle_shutdown_is_opt_in_and_bounded() {
        let never = new_harness(None);
        let recipe = managed_recipe(&never.fixture_path, "fixture-agent");
        never
            .coordinator
            .install(&recipe, NO_CANDIDATES, &go())
            .unwrap();
        never
            .coordinator
            .ensure_running("fixture-agent", NO_CANDIDATES)
            .unwrap();
        assert!(never.coordinator.sweep_idle().is_empty());
        assert_eq!(
            never
                .coordinator
                .status("fixture-agent", NO_CANDIDATES)
                .unwrap()
                .state,
            AgentLifecycleState::Running,
            "with no idle timeout nothing is reaped"
        );

        let patient = new_harness(Some(Duration::from_secs(3600)));
        let recipe = managed_recipe(&patient.fixture_path, "fixture-agent");
        patient
            .coordinator
            .install(&recipe, NO_CANDIDATES, &go())
            .unwrap();
        patient
            .coordinator
            .ensure_running("fixture-agent", NO_CANDIDATES)
            .unwrap();
        assert!(patient.coordinator.sweep_idle().is_empty());
        assert_eq!(
            patient
                .coordinator
                .status("fixture-agent", NO_CANDIDATES)
                .unwrap()
                .state,
            AgentLifecycleState::Running
        );

        let eager = new_harness(Some(Duration::ZERO));
        let recipe = managed_recipe(&eager.fixture_path, "fixture-agent");
        eager
            .coordinator
            .install(&recipe, NO_CANDIDATES, &go())
            .unwrap();
        eager
            .coordinator
            .ensure_running("fixture-agent", NO_CANDIDATES)
            .unwrap();
        assert!(eager.coordinator.sweep_idle().is_empty());
        let status = eager
            .coordinator
            .status("fixture-agent", NO_CANDIDATES)
            .unwrap();
        assert_eq!(status.state, AgentLifecycleState::Ready);
        assert_eq!(status.process_id, None);
        assert!(eager
            .supervisor
            .log()
            .iter()
            .any(|entry| entry.starts_with("stop:")));
    }

    #[test]
    fn a_crash_loop_stops_relaunching_and_keeps_redacted_context() {
        let harness = new_harness(None);
        let recipe = managed_recipe(&harness.fixture_path, "fixture-agent");
        harness
            .coordinator
            .install(&recipe, NO_CANDIDATES, &go())
            .unwrap();
        harness.supervisor.fail_launch_with(
            "spawn failed: ANTHROPIC_API_KEY=sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA",
        );

        for _ in 0..DEFAULT_MAX_CONSECUTIVE_FAILURES {
            let error = harness
                .coordinator
                .ensure_running("fixture-agent", NO_CANDIDATES)
                .unwrap_err();
            match error {
                LifecycleError::LaunchFailed { context, .. } => assert!(
                    !context.contains("sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA"),
                    "launch failure context must be redacted: {context}"
                ),
                other => panic!("expected a launch failure, got {other}"),
            }
        }

        harness.supervisor.allow_launch();
        let error = harness
            .coordinator
            .ensure_running("fixture-agent", NO_CANDIDATES)
            .unwrap_err();
        assert!(
            matches!(error, LifecycleError::RetryBudgetExhausted { attempts, .. }
                if attempts == DEFAULT_MAX_CONSECUTIVE_FAILURES),
            "{error}"
        );
        let status = harness
            .coordinator
            .status("fixture-agent", NO_CANDIDATES)
            .unwrap();
        assert_eq!(
            status.consecutive_failures,
            DEFAULT_MAX_CONSECUTIVE_FAILURES
        );
        assert_eq!(
            status.state,
            AgentLifecycleState::Broken,
            "an agent Bridge has stopped relaunching must not report itself ready"
        );
        assert!(status.state.is_bridge_owned());
        assert!(validate_transition(status.state, AgentLifecycleState::Installing).is_ok());
        assert!(validate_transition(status.state, AgentLifecycleState::Uninstalling).is_ok());
        let retained = status.last_failure.expect("failure context is retained");
        assert!(!retained.context.contains("sk-ant-api03"));
        assert!(retained.context.contains("spawn failed"));

        harness.coordinator.reset_retry_budget("fixture-agent");
        let status = harness
            .coordinator
            .ensure_running("fixture-agent", NO_CANDIDATES)
            .unwrap();
        assert_eq!(status.state, AgentLifecycleState::Running);
    }

    #[test]
    fn exhausted_retry_budget_does_not_recast_vendor_auth_as_bridge_failure() {
        let harness = new_harness(None);
        let recipe = managed_recipe(&harness.fixture_path, "fixture-agent");
        harness
            .coordinator
            .install(&recipe, NO_CANDIDATES, &go())
            .unwrap();
        harness
            .supervisor
            .fail_launch_with("process repeatedly crashed");
        for _ in 0..DEFAULT_MAX_CONSECUTIVE_FAILURES {
            assert!(matches!(
                harness
                    .coordinator
                    .ensure_running("fixture-agent", NO_CANDIDATES)
                    .unwrap_err(),
                LifecycleError::LaunchFailed { .. }
            ));
        }
        harness.probe.set(ReadinessOutcome::VendorBlocked {
            vendor_message: "Run `codex login` first.".into(),
        });

        let status = harness
            .coordinator
            .status("fixture-agent", NO_CANDIDATES)
            .unwrap();
        assert_eq!(
            status.state,
            AgentLifecycleState::Installed,
            "the vendor login state must outrank the retry breaker"
        );
        assert_eq!(status.vendor_message(), Some("Run `codex login` first."));
        assert_eq!(
            status.consecutive_failures,
            DEFAULT_MAX_CONSECUTIVE_FAILURES
        );
    }

    #[test]
    fn a_full_lifecycle_walk_ends_with_no_receipt() {
        let harness = new_harness(None);
        let recipe = managed_recipe(&harness.fixture_path, "fixture-agent");
        let unrelated = harness.fixture_path.join("managed/unrelated-file");

        let external = harness.fixture_path.join("user-installed-agent");
        crate::test_exec::write_executable(&external, b"user's own runtime").unwrap();
        let candidates = vec![external.clone()];

        assert_eq!(
            harness
                .coordinator
                .status("fixture-agent", &candidates)
                .unwrap()
                .state,
            AgentLifecycleState::External,
            "with nothing managed, the discoverable runtime is what there is"
        );
        assert_eq!(
            harness
                .coordinator
                .status("fixture-agent", NO_CANDIDATES)
                .unwrap()
                .state,
            AgentLifecycleState::NotInstalled
        );
        assert_eq!(
            harness
                .coordinator
                .install(&recipe, &candidates, &go())
                .unwrap()
                .state,
            AgentLifecycleState::Ready,
            "a managed payload outranks a discoverable external runtime"
        );
        fs::write(&unrelated, b"keep").unwrap();

        assert_eq!(
            harness
                .coordinator
                .ensure_running("fixture-agent", &candidates)
                .unwrap()
                .state,
            AgentLifecycleState::Running
        );
        assert_eq!(
            harness
                .coordinator
                .stop("fixture-agent", ShutdownReason::UserStopped, &candidates)
                .unwrap()
                .state,
            AgentLifecycleState::Ready
        );
        assert_eq!(
            harness
                .coordinator
                .ensure_running("fixture-agent", &candidates)
                .unwrap()
                .state,
            AgentLifecycleState::Running
        );
        harness
            .coordinator
            .stop("fixture-agent", ShutdownReason::UserStopped, &candidates)
            .unwrap();

        assert_eq!(
            harness
                .coordinator
                .uninstall("fixture-agent", &candidates)
                .unwrap()
                .state,
            AgentLifecycleState::External
        );
        assert!(!harness
            .coordinator
            .store()
            .root()
            .join("agents/fixture-agent/active.json")
            .exists());
        assert!(
            unrelated.exists(),
            "unrelated managed-root content survives"
        );
        assert_eq!(
            fs::read(&external).unwrap(),
            b"user's own runtime",
            "the user's runtime must be byte-identical after a managed uninstall"
        );

        assert!(matches!(
            harness
                .coordinator
                .uninstall("fixture-agent", &candidates)
                .unwrap_err(),
            LifecycleError::ExternalRuntimeNotRemovable { .. }
        ));
        assert_eq!(
            harness
                .coordinator
                .uninstall("fixture-agent", NO_CANDIDATES)
                .unwrap()
                .state,
            AgentLifecycleState::NotInstalled
        );
        assert!(external.exists());
    }

    #[test]
    fn a_drifted_payload_is_repairable_and_not_launchable() {
        let harness = new_harness(None);
        let recipe = managed_recipe(&harness.fixture_path, "fixture-agent");
        harness
            .coordinator
            .install(&recipe, NO_CANDIDATES, &go())
            .unwrap();
        let receipt = read_active_receipt(harness.coordinator.store(), "fixture-agent");
        fs::write(
            harness.coordinator.store().root().join(&receipt.entrypoint),
            b"tampered",
        )
        .unwrap();

        let status = harness
            .coordinator
            .status("fixture-agent", NO_CANDIDATES)
            .unwrap();
        assert_eq!(status.state, AgentLifecycleState::Repairable);
        assert!(matches!(
            harness
                .coordinator
                .ensure_running("fixture-agent", NO_CANDIDATES)
                .unwrap_err(),
            LifecycleError::NotReadyToLaunch {
                state: AgentLifecycleState::Repairable,
                ..
            }
        ));
        let repaired = harness
            .coordinator
            .install(&recipe, NO_CANDIDATES, &go())
            .unwrap();
        assert_eq!(repaired.state, AgentLifecycleState::Ready);
        assert_eq!(
            harness
                .coordinator
                .ensure_running("fixture-agent", NO_CANDIDATES)
                .unwrap()
                .state,
            AgentLifecycleState::Running,
            "a repaired payload is launchable again"
        );
        assert_eq!(
            harness
                .coordinator
                .uninstall("fixture-agent", NO_CANDIDATES)
                .unwrap()
                .state,
            AgentLifecycleState::NotInstalled
        );
    }

    #[test]
    fn vendor_auth_never_becomes_bridge_failure_state() {
        let harness = new_harness(None);
        let recipe = managed_recipe(&harness.fixture_path, "fixture-agent");
        let vendor_message = "Not logged in. Run `codex login`.";
        harness.probe.set(ReadinessOutcome::VendorBlocked {
            vendor_message: vendor_message.into(),
        });
        let status = harness
            .coordinator
            .install(&recipe, NO_CANDIDATES, &go())
            .unwrap();

        assert_eq!(status.state, AgentLifecycleState::Installed);
        assert_eq!(status.vendor_message(), Some(vendor_message));
        assert_eq!(
            status.last_failure, None,
            "a vendor login prompt is not a Bridge failure and must not consume the retry budget"
        );
        assert_eq!(status.consecutive_failures, 0);

        harness.probe.set(ReadinessOutcome::Ready { version: None });
        let status = harness
            .coordinator
            .status("fixture-agent", NO_CANDIDATES)
            .unwrap();
        assert_eq!(status.state, AgentLifecycleState::Ready);
        assert_eq!(status.vendor_message(), None);
    }

    #[test]
    fn a_launch_can_never_race_an_uninstall_onto_a_deleted_payload() {
        let harness = Arc::new(new_harness(None));
        let recipe = managed_recipe(&harness.fixture_path, "fixture-agent");
        harness
            .coordinator
            .install(&recipe, NO_CANDIDATES, &go())
            .unwrap();
        let receipt = read_active_receipt(harness.coordinator.store(), "fixture-agent");
        let installation = harness
            .coordinator
            .store()
            .root()
            .join(&receipt.owned_paths[0]);

        harness.supervisor.gate_launches();
        let launcher = {
            let harness = Arc::clone(&harness);
            std::thread::spawn(move || {
                harness
                    .coordinator
                    .ensure_running("fixture-agent", NO_CANDIDATES)
                    .map(|status| status.process_id)
            })
        };

        std::thread::sleep(Duration::from_millis(80));
        let removed = harness
            .coordinator
            .uninstall("fixture-agent", NO_CANDIDATES);
        harness.supervisor.open_launch_gate();
        let launched = launcher.join().unwrap();

        let payload_present = installation.exists();
        let live = harness.coordinator.live_process("fixture-agent");
        assert!(
            payload_present || matches!(live, ProcessCondition::None),
            "a process is alive with no payload behind it (launched={launched:?}, \
             removed={:?}, reached_supervisor={})",
            removed.as_ref().map(|status| status.state),
            harness.supervisor.launch_reached_gate()
        );
        if let Ok(Some(pid)) = launched {
            assert!(
                payload_present || !harness.supervisor.is_running(pid),
                "launched pid {pid} outlived its payload"
            );
        }
        assert!(
            removed.is_ok(),
            "uninstall failed: {:?}",
            removed.err().map(|error| error.to_string())
        );
        assert!(
            !payload_present,
            "uninstall reported success but the payload is still on disk"
        );
        assert!(
            matches!(live, ProcessCondition::None),
            "nothing may still be running once the payload is gone"
        );
    }

    #[test]
    fn a_process_exiting_on_its_own_returns_the_agent_to_ready() {
        let harness = new_harness(None);
        let recipe = managed_recipe(&harness.fixture_path, "fixture-agent");
        harness
            .coordinator
            .install(&recipe, NO_CANDIDATES, &go())
            .unwrap();
        let first = harness
            .coordinator
            .ensure_running("fixture-agent", NO_CANDIDATES)
            .unwrap();
        let first_pid = first.process_id.expect("launch returns a pid");

        harness
            .coordinator
            .note_process_exit("fixture-agent", first_pid, None)
            .unwrap();
        let status = harness
            .coordinator
            .status("fixture-agent", NO_CANDIDATES)
            .unwrap();
        assert_eq!(status.state, AgentLifecycleState::Ready);
        assert_eq!(status.process_id, None);
        assert_eq!(status.consecutive_failures, 0);
        let replacement = harness
            .coordinator
            .ensure_running("fixture-agent", NO_CANDIDATES)
            .unwrap();
        assert_eq!(replacement.state, AgentLifecycleState::Running);
        let replacement_pid = replacement.process_id.expect("launch returns a pid");

        harness
            .coordinator
            .note_process_exit(
                "fixture-agent",
                replacement_pid,
                Some("segfault; GITHUB_TOKEN=ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"),
            )
            .unwrap();
        let status = harness
            .coordinator
            .status("fixture-agent", NO_CANDIDATES)
            .unwrap();
        assert_eq!(status.consecutive_failures, 1);
        assert_eq!(status.state, AgentLifecycleState::Ready);
        let context = status.last_failure.unwrap().context;
        assert!(context.contains("segfault"));
        assert!(
            !context.contains("ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"),
            "a token in an exit context must not reach lifecycle state: {context}"
        );
    }

    #[test]
    fn a_delayed_exit_from_an_old_process_cannot_clear_its_replacement() {
        let harness = new_harness(None);
        let recipe = managed_recipe(&harness.fixture_path, "fixture-agent");
        harness
            .coordinator
            .install(&recipe, NO_CANDIDATES, &go())
            .unwrap();
        let first = harness
            .coordinator
            .ensure_running("fixture-agent", NO_CANDIDATES)
            .unwrap();
        let first_pid = first.process_id.expect("launch returns a pid");

        harness.supervisor.exit_without_notifying(first_pid);
        let replacement = harness
            .coordinator
            .ensure_running("fixture-agent", NO_CANDIDATES)
            .unwrap();
        let replacement_pid = replacement.process_id.expect("replacement launches");
        assert_ne!(replacement_pid, first_pid);

        harness
            .coordinator
            .note_process_exit("fixture-agent", first_pid, Some("stale crash notification"))
            .unwrap();
        let status = harness
            .coordinator
            .status("fixture-agent", NO_CANDIDATES)
            .unwrap();
        assert_eq!(status.state, AgentLifecycleState::Running);
        assert_eq!(status.process_id, Some(replacement_pid));
        assert_eq!(
            status.consecutive_failures, 0,
            "a stale exit must not count against the replacement process"
        );
    }

    fn read_active_receipt(
        store: &ManagedPayloadStore,
        agent_id: &str,
    ) -> crate::managed_payload::ManagedPayloadReceipt {
        let path = store
            .root()
            .join("agents")
            .join(agent_id)
            .join("active.json");
        serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
    }

    #[test]
    fn nothing_reaches_installed_ready_or_running_without_passing_through_install() {
        for target in [
            AgentLifecycleState::Ready,
            AgentLifecycleState::Running,
            AgentLifecycleState::Stopping,
        ] {
            assert!(
                validate_transition(AgentLifecycleState::NotInstalled, target).is_err(),
                "not_installed must not jump to {target}"
            );
        }
        assert!(validate_transition(
            AgentLifecycleState::NotInstalled,
            AgentLifecycleState::Installed
        )
        .is_err());
    }
}
