//! The runtime every stdio ACP harness shares once its session is open.
//!
//! **One runtime, many agents.** Grok Build and every agent installed from the
//! ACP Registry speak the same protocol over the same [`AcpSession`], so what
//! happens after the handshake is identical: a turn runs on its own thread, the
//! session's normalized events are pumped into a line reader the supervisor
//! already knows how to consume, an approval is answered with one of the options
//! the agent itself offered, and a model is chosen through the agent's own model
//! selector. What differs per agent is how it is found, launched, and named, and
//! that stays in the agent's adapter. This module is parameterized by an
//! [`HarnessIdentity`] and nothing else, so a second agent on this shape is a
//! new adapter, never a second copy of the runtime.
//!
//! **Secrets never leave through a diagnostic.** Every failure string the
//! runtime produces passes through the identity's redactor first, because the
//! agent's stderr and error replies can echo the key it was started with.

use crate::{
    acp_session::AcpSession,
    adapters::{AdapterRuntime, ShutdownReason, StartedAdapter, StartupPhase},
    agent::NormalizedEvent,
    context_inventory::{
        AdapterContextInventory, ContextInventoryScope, ContextLifecyclePhase, ContextSegmentClass,
        ContextSegmentObservation,
    },
    model::{CapabilityTier, ModelCatalogSource, ModelLifecycle, ModelOption},
    model_catalog::{self, CatalogCandidate},
    BridgeError,
};
use agent_client_protocol::schema::v1::{
    SessionConfigKind, SessionConfigOption, SessionConfigOptionCategory, SessionConfigSelect,
    SessionConfigSelectOptions,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::{BufRead, Read},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::Duration,
};

const EVENT_POLL_INTERVAL: Duration = Duration::from_millis(15);

/// What Claude Code and Codex already tell their models and an ACP agent's own
/// prompt may not: say what you are about to do.
///
/// Antigravity, for one, runs every tool in silence and speaks only at the
/// end, so its chat read as a wall of tool rows with no word from the agent
/// until it was done. Checked live against Antigravity 1.5.2 on three ordinary
/// prompts: without this, none of the runs said anything before its first
/// tool; with it, every run opened with one sentence and added one per new
/// step, without narrating single commands. It is the agent's first
/// instruction, so any instruction Bridge or the person adds after it wins.
pub(crate) const PROGRESS_NARRATION: &str = "Bridge shows the user your messages while you work. When a task needs tools, start with one short sentence saying what you are about to do, and add another short sentence when you move on to a new step. Do not narrate every single command.";

/// The instructions an ACP session opens with: the narration rule, then
/// whatever Bridge compiled for this session.
fn opening_instructions(instructions: Option<&str>) -> String {
    match instructions.map(str::trim).filter(|value| !value.is_empty()) {
        Some(instructions) => format!("{PROGRESS_NARRATION}\n\n{instructions}"),
        None => PROGRESS_NARRATION.to_owned(),
    }
}

/// Strips secrets from a diagnostic before it leaves the runtime.
pub type Redactor = Arc<dyn Fn(&str) -> String + Send + Sync>;

/// Who a running ACP session belongs to.
#[derive(Clone)]
pub struct HarnessIdentity {
    /// The harness id: the adapter-registry key and the context-inventory owner.
    pub id: String,
    /// The short name an error message uses ("Grok", "Gemini CLI").
    pub label: String,
    pub redact: Redactor,
}

impl HarnessIdentity {
    pub fn new(id: impl Into<String>, label: impl Into<String>, redact: Redactor) -> Self {
        Self {
            id: id.into(),
            label: label.into(),
            redact,
        }
    }

    /// An identity with nothing to redact.
    pub fn plain(id: impl Into<String>, label: impl Into<String>) -> Self {
        Self::new(id, label, Arc::new(str::to_owned))
    }

    fn thread_name(&self, role: &str) -> String {
        let id: String = self.id.chars().take(24).collect();
        format!("{id}-{role}")
    }
}

impl std::fmt::Debug for HarnessIdentity {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("HarnessIdentity")
            .field("id", &self.id)
            .field("label", &self.label)
            .finish_non_exhaustive()
    }
}

/// Replace every non-empty secret value with a marker.
pub fn redact_values(text: &str, values: &[String]) -> String {
    let mut redacted = text.to_owned();
    for value in values {
        if !value.is_empty() {
            redacted = redacted.replace(value.as_str(), "[redacted]");
        }
    }
    redacted
}

/// The models an agent offers through its model selector, normalized.
pub fn model_options(options: &[SessionConfigOption]) -> Vec<ModelOption> {
    let Some(select) = model_selector(options) else {
        return Vec::new();
    };
    let values = flatten_options(&select.options);
    let current = select.current_value.0.to_string();
    model_catalog::normalize(
        ModelCatalogSource::RuntimeApi,
        values.into_iter().map(|(id, label)| {
            let provider_default = id == current;
            CatalogCandidate {
                id,
                label,
                tier: CapabilityTier::Standard,
                available: true,
                compatible: true,
                lifecycle: if provider_default {
                    ModelLifecycle::Stable
                } else {
                    ModelLifecycle::Unknown
                },
                supported_effort_levels: Vec::new(),
                speed_tiers: Vec::new(),
                promotion_priority: i64::from(provider_default),
            }
        }),
    )
}

/// The model a picker should preselect: the standard-tier default first.
pub fn default_model(models: &[ModelOption]) -> Option<String> {
    model_catalog::preselected_default(models).map(|model| model.id.clone())
}

fn model_selector(options: &[SessionConfigOption]) -> Option<&SessionConfigSelect> {
    selector(options, &SessionConfigOptionCategory::Model)
}

fn model_selector_id(options: &[SessionConfigOption]) -> Option<String> {
    selector_id(options, &SessionConfigOptionCategory::Model)
}

/// The first select-typed option in `category`. One predicate for reading the
/// values and for naming the option to send them back to, so an agent that
/// declares a non-select option first never gets values from one option sent
/// to another.
fn selector<'a>(
    options: &'a [SessionConfigOption],
    category: &SessionConfigOptionCategory,
) -> Option<&'a SessionConfigSelect> {
    options.iter().find_map(|option| {
        (option.category.as_ref() == Some(category))
            .then(|| match &option.kind {
                SessionConfigKind::Select(select) => Some(select),
                _ => None,
            })
            .flatten()
    })
}

fn selector_id(options: &[SessionConfigOption], category: &SessionConfigOptionCategory) -> Option<String> {
    options
        .iter()
        .find(|option| {
            option.category.as_ref() == Some(category)
                && matches!(option.kind, SessionConfigKind::Select(_))
        })
        .map(|option| option.id.0.to_string())
}

/// The thinking levels the agent's thought-level selector offers for the
/// model it has selected now, in the agent's order. Empty when it has none.
pub fn effort_levels(options: &[SessionConfigOption]) -> Vec<String> {
    selector(options, &SessionConfigOptionCategory::ThoughtLevel)
        .map(|select| flatten_options(&select.options).into_iter().map(|(id, _)| id).collect())
        .unwrap_or_default()
}

/// More models than this are not each selected to learn their thinking
/// levels; past it only the current model's levels are known.
const MAX_PROBED_MODELS: usize = 32;

/// The models an agent offers, each with the thinking levels it accepts.
///
/// A thought-level selector describes only the model selected at the time,
/// and models differ (Antigravity's Carbon stops at High where Neon offers
/// Extra), so each model is selected in turn and the agent's answer read.
/// Sends no prompt, but leaves the last model probed selected: call it only on
/// a session that is about to be closed.
pub fn probe_model_options(session: &AcpSession) -> Vec<ModelOption> {
    let options = &session.session_state().config_options;
    let mut models = model_options(options);
    let current_levels = effort_levels(options);
    if current_levels.is_empty() {
        return models;
    }
    let Some(selector_id) = model_selector_id(options) else {
        return models;
    };
    let current = model_selector(options).map(|select| select.current_value.0.to_string());
    let probe_others = models.len() <= MAX_PROBED_MODELS;
    for model in &mut models {
        model.supported_effort_levels = if current.as_deref() == Some(model.id.as_str()) {
            current_levels.clone()
        } else if probe_others {
            session
                .set_config_option(
                    &selector_id,
                    agent_client_protocol::schema::v1::SessionConfigOptionValue::value_id(model.id.clone()),
                )
                .map(|updated| effort_levels(&updated))
                .unwrap_or_default()
        } else {
            Vec::new()
        };
    }
    models
}

/// Carry thinking levels learned by an earlier probe onto a fresh model list,
/// so a session opened for a chat (which is not probed) does not erase them.
/// The current model's levels come from the session itself and win.
pub fn carry_effort_levels(fresh: &mut [ModelOption], known: &[ModelOption], options: &[SessionConfigOption]) {
    let current = model_selector(options).map(|select| select.current_value.0.to_string());
    let current_levels = effort_levels(options);
    for model in fresh.iter_mut() {
        if current.as_deref() == Some(model.id.as_str()) && !current_levels.is_empty() {
            model.supported_effort_levels = current_levels.clone();
        } else if let Some(previous) = known.iter().find(|previous| previous.id == model.id) {
            model.supported_effort_levels = previous.supported_effort_levels.clone();
        }
    }
}

fn flatten_options(options: &SessionConfigSelectOptions) -> Vec<(String, String)> {
    match options {
        SessionConfigSelectOptions::Ungrouped(values) => values
            .iter()
            .map(|value| (value.value.0.to_string(), value.name.clone()))
            .collect(),
        SessionConfigSelectOptions::Grouped(groups) => groups
            .iter()
            .flat_map(|group| {
                group.options.iter().map(move |value| {
                    (
                        value.value.0.to_string(),
                        format!("{} · {}", group.name, value.name),
                    )
                })
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// Select `model` through the agent's own model selector, returning the
/// options the agent answered with.
pub fn apply_model(
    session: &AcpSession,
    model: &str,
    label: &str,
) -> Result<Vec<SessionConfigOption>, BridgeError> {
    let models = model_options(&session.session_state().config_options);
    let advertised = models
        .iter()
        .find(|option| option.id == model)
        .ok_or_else(|| {
            BridgeError::Invalid(format!(
                "{label} model {model:?} is not one this build of the agent offers"
            ))
        })?;
    let Some(option_id) = model_selector_id(&session.session_state().config_options) else {
        return Err(BridgeError::Invalid(format!(
            "{label} did not advertise a model selector for this session"
        )));
    };
    session
        .set_config_option(
            &option_id,
            agent_client_protocol::schema::v1::SessionConfigOptionValue::value_id(
                advertised.id.clone(),
            ),
        )
        .map_err(|error| BridgeError::Invalid(error.to_string()))
}

/// Select a thinking level through the agent's thought-level selector, read
/// from `options` (the set in force after the model was chosen).
///
/// A level the selector does not offer is left to the agent's own default
/// rather than failing the start: the picker only offers advertised levels,
/// so this is a catalog gone stale, and a chat that runs beats one that
/// refuses over a knob. An agent with no thought-level selector has no knob.
pub fn apply_effort(
    session: &AcpSession,
    options: &[SessionConfigOption],
    effort: &str,
) -> Result<(), BridgeError> {
    let Some(option_id) = selector_id(options, &SessionConfigOptionCategory::ThoughtLevel) else {
        return Ok(());
    };
    if !effort_levels(options).iter().any(|level| level == effort) {
        return Ok(());
    }
    session
        .set_config_option(
            &option_id,
            agent_client_protocol::schema::v1::SessionConfigOptionValue::value_id(effort.to_owned()),
        )
        .map(drop)
        .map_err(|error| BridgeError::Invalid(error.to_string()))
}

/// Apply a requested model, then a thinking level against the options that
/// model leaves in force.
fn apply_selection(
    session: &AcpSession,
    model: Option<&str>,
    effort: Option<&str>,
    label: &str,
) -> Result<(), BridgeError> {
    let mut options = session.session_state().config_options.clone();
    if let Some(model) = model {
        let updated = apply_model(session, model, label)?;
        // An agent whose reply carried no options said nothing new.
        if !updated.is_empty() {
            options = updated;
        }
    }
    effort.map_or(Ok(()), |effort| apply_effort(session, &options, effort))
}

/// What the protocol lets Bridge observe about an ACP agent's context: nothing
/// it presents to the model is reported, so every segment is stated unavailable
/// with the reason rather than guessed.
pub fn context_inventory(
    id: &str,
    label: &str,
    lifecycle_phase: ContextLifecyclePhase,
) -> Result<Vec<AdapterContextInventory>, BridgeError> {
    let observations = || {
        vec![
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::ProviderBaseInstructions,
                match lifecycle_phase {
                    ContextLifecyclePhase::Start => format!("The agent protocol has no field in which {label} reports the base instructions it opens a session with"),
                    ContextLifecyclePhase::Resume => format!("The agent protocol has no field in which {label} reports the base instructions retained for a reloaded session"),
                    ContextLifecyclePhase::PerTurn => format!("A prompt carries content blocks and nothing about the provider instructions {label} prepends to them"),
                },
            ),
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::ToolSchemas,
                format!("{label} reports tool calls as they happen and never the schemas it presented to the model"),
            ),
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::McpDynamicTools,
                format!("Bridge names the connectors a session may use and {label} does not report which of them reached the model"),
            ),
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::SkillsPlugins,
                format!("{label} advertises slash commands without saying which skills or plugins contribute context behind them"),
            ),
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::AgentDefinitions,
                format!("{label} runs its own sub-agents and the protocol carries no definition of them"),
            ),
        ]
    };
    let mut inventories = Vec::new();
    if lifecycle_phase != ContextLifecyclePhase::PerTurn {
        inventories.push(AdapterContextInventory::new(
            id,
            ContextInventoryScope::Catalog,
            lifecycle_phase,
            observations(),
        )?);
    }
    inventories.push(AdapterContextInventory::new(
        id,
        ContextInventoryScope::TurnPresented,
        lifecycle_phase,
        observations(),
    )?);
    Ok(inventories)
}

/// One permission option an agent offered, by id and protocol kind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OfferedOption {
    pub id: String,
    pub kind: String,
}

/// The offered option that carries a Bridge decision, or none when the agent
/// did not offer one. Bridge never invents an option id.
pub fn option_for_decision<'a>(decision: &str, options: &'a [OfferedOption]) -> Option<&'a str> {
    let by_kind = |wanted: &str| {
        options
            .iter()
            .find(|option| option.kind == wanted)
            .map(|option| option.id.as_str())
    };
    match decision {
        "accept" => by_kind("allow_once"),
        "acceptForSession" => by_kind("allow_always").or_else(|| by_kind("allow_once")),
        "decline" | "cancel" => by_kind("reject_once").or_else(|| by_kind("reject_always")),
        _ => None,
    }
}

type Approvals = Arc<Mutex<BTreeMap<u64, Vec<OfferedOption>>>>;

/// A live ACP session as Bridge's supervisor sees it.
pub struct AcpHarnessRuntime {
    identity: HarnessIdentity,
    session: Arc<AcpSession>,
    provider_session_id: String,
    current_turn: Arc<Mutex<Option<String>>>,
    approvals: Approvals,
    events: Arc<Mutex<Option<mpsc::Sender<String>>>>,
    pending_instructions: Mutex<Option<String>>,
    pumping: Arc<AtomicBool>,
    context_inventory: Mutex<Vec<AdapterContextInventory>>,
    stopped: bool,
}

impl AcpHarnessRuntime {
    fn closed(&self) -> BridgeError {
        BridgeError::Invalid(format!(
            "The {} session is no longer running{}",
            self.identity.label,
            self.session
                .failure_context()
                .map(|context| format!(": {}", (self.identity.redact)(&context)))
                .unwrap_or_default()
        ))
    }
}

impl AdapterRuntime for AcpHarnessRuntime {
    fn process_id(&self) -> u32 {
        self.session.process_id().unwrap_or_default()
    }

    fn provider_session_id(&self) -> &str {
        &self.provider_session_id
    }

    fn current_turn(&self) -> Arc<Mutex<Option<String>>> {
        self.current_turn.clone()
    }

    fn event_queue_metrics(&self) -> Option<crate::frame_queue::QueueMetricsSnapshot> {
        Some(self.session.queue_metrics())
    }

    fn context_inventory(&self) -> Vec<AdapterContextInventory> {
        self.context_inventory.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone()
    }

    fn send_turn(&self, text: &str) -> Result<(), BridgeError> {
        self.send_turn_with_context(text, crate::adapters::TurnContext::default())
    }

    /// ACP has no system channel: the compiled prompt already reaches the
    /// agent folded into the first user message. Bridge's per-turn context
    /// joins that same preamble, which is the only channel there is.
    fn send_turn_with_context(
        &self,
        text: &str,
        context: crate::adapters::TurnContext<'_>,
    ) -> Result<(), BridgeError> {
        self.send_turn_with_images(text, context, &[])
    }

    fn supports_images(&self) -> bool {
        self.session.capabilities().prompt_images
    }

    fn send_turn_with_images(
        &self,
        text: &str,
        context: crate::adapters::TurnContext<'_>,
        images: &[bridge_protocol::messages::TurnImage],
    ) -> Result<(), BridgeError> {
        if !images.is_empty() && !self.supports_images() {
            return Err(BridgeError::Invalid(format!(
                "{} does not accept image attachments",
                self.identity.label
            )));
        }
        if self.session.is_closed() {
            return Err(self.closed());
        }
        let images = images.to_vec();
        let events = self
            .events
            .lock().unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
            .ok_or_else(|| self.closed())?;
        let turn_id = format!("turn-{}", uuid::Uuid::new_v4());
        let mut started = NormalizedEvent::new("turn.started");
        started.data = json!({"turnId": turn_id});
        self.session.announce_turn(&turn_id);
        events
            .send(encode_event(&started))
            .map_err(|_| self.closed())?;
        let blocks = crate::adapters::folded_prompt(
            self.pending_instructions.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take(),
            context,
            text,
        );
        let session = self.session.clone();
        thread::Builder::new()
            .name(self.identity.thread_name("turn"))
            .spawn(move || {
                if let Err(error) = session.prompt_turn(Some(&turn_id), &blocks, &images) {
                    session.publish_turn_failure(&turn_id, &error);
                }
            })
            .map_err(|error| BridgeError::Invalid(error.to_string()))?;
        crate::context_inventory::record_runtime_inventory(
            &self.context_inventory,
            context_inventory(
                &self.identity.id,
                &self.identity.label,
                ContextLifecyclePhase::PerTurn,
            )?,
        );
        Ok(())
    }

    fn interrupt(&self) -> Result<(), BridgeError> {
        self.session
            .cancel()
            .map_err(|error| BridgeError::Invalid(error.to_string()))
    }

    fn interrupt_request(&self) -> Option<crate::adapters::InterruptRequest> {
        let session = self.session.clone();
        Some(Box::new(move || {
            session
                .cancel()
                .map_err(|error| BridgeError::Invalid(error.to_string()))
        }))
    }

    fn respond(&self, request_id: Value, decision: &str) -> Result<(), BridgeError> {
        self.respond_with_option(request_id, decision, None)
    }

    fn respond_with_option(
        &self,
        request_id: Value,
        decision: &str,
        exact_option_id: Option<&str>,
    ) -> Result<(), BridgeError> {
        let label = &self.identity.label;
        let request_id = request_id.as_u64().ok_or_else(|| {
            BridgeError::Invalid(format!("{label} approval id {request_id} is not a number"))
        })?;
        let options = self
            .approvals
            .lock().unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&request_id)
            .cloned()
            .ok_or_else(|| {
                BridgeError::Invalid(format!("This {label} approval is no longer outstanding"))
            })?;
        let option_id = if let Some(exact) = exact_option_id {
            let offered = options
                .iter()
                .find(|option| option.id == exact)
                .ok_or_else(|| {
                    BridgeError::Invalid(format!("{label} did not offer option {exact:?}"))
                })?;
            option_for_decision(decision, std::slice::from_ref(offered)).ok_or_else(|| {
                BridgeError::Invalid(format!(
                    "{label} option {exact:?} does not represent decision {decision:?}"
                ))
            })?
        } else {
            option_for_decision(decision, &options).ok_or_else(|| {
                BridgeError::Invalid(format!(
                    "{label} did not offer an option for the decision {decision:?}"
                ))
            })?
        };
        self.session
            .answer_approval(request_id, option_id)
            .map_err(|error| BridgeError::Invalid(error.to_string()))
    }

    fn take_unfinished_reply(&self) -> Vec<NormalizedEvent> {
        self.session.take_unfinished()
    }

    fn failure_context(&mut self) -> Option<String> {
        self.session
            .failure_context()
            .map(|context| (self.identity.redact)(&context))
    }

    fn stop(&mut self, reason: ShutdownReason) {
        if self.stopped {
            return;
        }
        self.stopped = true;
        self.session.shutdown(reason);
        self.pumping.store(false, Ordering::Release);
        drop(self.events.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take());
    }
}

impl Drop for AcpHarnessRuntime {
    fn drop(&mut self) {
        self.stop(ShutdownReason::AppShutdown);
    }
}

/// The session's events as newline-delimited JSON, the shape every adapter
/// reader hands the supervisor.
pub struct AcpEventReader {
    lines: mpsc::Receiver<String>,
    pending: Vec<u8>,
    consumed: usize,
}

impl Read for AcpEventReader {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let taken = {
            let available = self.fill_buf()?;
            let taken = available.len().min(buffer.len());
            buffer[..taken].copy_from_slice(&available[..taken]);
            taken
        };
        self.consume(taken);
        Ok(taken)
    }
}

impl BufRead for AcpEventReader {
    fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
        if self.consumed == self.pending.len() {
            match self.lines.recv() {
                Ok(line) => {
                    self.pending = line.into_bytes();
                    self.pending.push(b'\n');
                    self.consumed = 0;
                }
                Err(_) => {
                    self.pending.clear();
                    self.consumed = 0;
                }
            }
        }
        Ok(&self.pending[self.consumed..])
    }

    fn consume(&mut self, amount: usize) {
        self.consumed = (self.consumed + amount).min(self.pending.len());
    }
}

pub fn encode_event(event: &NormalizedEvent) -> String {
    json!({
        "kind": event.kind,
        "itemId": event.item_id,
        "role": event.role,
        "status": event.status,
        "title": event.title,
        "text": event.text,
        "data": event.data,
    })
    .to_string()
}

/// The inverse of [`encode_event`]: an adapter's `normalize`.
pub fn decode_event(value: &Value) -> Option<NormalizedEvent> {
    let text_at = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);
    Some(NormalizedEvent {
        kind: value.get("kind").and_then(Value::as_str)?.to_owned(),
        item_id: text_at("itemId"),
        role: text_at("role"),
        status: text_at("status"),
        title: text_at("title"),
        text: text_at("text"),
        data: value.get("data").cloned().unwrap_or(Value::Null),
    })
}

fn pump_events(
    session: Arc<AcpSession>,
    events: mpsc::Sender<String>,
    runtime_sender: Arc<Mutex<Option<mpsc::Sender<String>>>>,
    approvals: Approvals,
    pumping: Arc<AtomicBool>,
    redact: Redactor,
) {
    let deliver = |mut event: NormalizedEvent| {
        record_approval(&approvals, &event);
        if event.kind == "error" {
            event.text = event.text.map(|text| redact(&text));
        }
        events.send(encode_event(&event)).is_ok()
    };
    'pump: loop {
        let drained = session.drain();
        let idle = drained.is_empty();
        for event in drained {
            if !deliver(event) {
                break 'pump;
            }
        }
        if idle {
            if session.is_closed() || !pumping.load(Ordering::Acquire) {
                for event in session.drain() {
                    if !deliver(event) {
                        break 'pump;
                    }
                }
                break 'pump;
            }
            thread::sleep(EVENT_POLL_INTERVAL);
        }
    }
    drop(runtime_sender.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take());
}

fn record_approval(approvals: &Approvals, event: &NormalizedEvent) {
    let Some(request_id) = event.data.pointer("/requestId").and_then(Value::as_u64) else {
        return;
    };
    match event.kind.as_str() {
        "permission.requested" => {
            let offered = event
                .data
                .pointer("/options")
                .and_then(Value::as_array)
                .map(|options| {
                    options
                        .iter()
                        .filter_map(|option| {
                            Some(OfferedOption {
                                id: option.get("id").and_then(Value::as_str)?.to_owned(),
                                kind: option
                                    .get("kind")
                                    .and_then(Value::as_str)
                                    .unwrap_or_default()
                                    .to_owned(),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            approvals.lock().unwrap_or_else(std::sync::PoisonError::into_inner).insert(request_id, offered);
        }
        "approval.settled" => {
            approvals.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(&request_id);
        }
        _ => {}
    }
}

/// The offline sandbox a hidden PR reviewer on an ACP agent must run in.
///
/// An ordinary read-only worker on an ACP agent stays refused by `start`.
/// The reviewer is the one read-only launch an ACP adapter accepts, because
/// the agent runs inside this sandbox
/// ([`crate::acp_session::AcpLaunch::read_only`]), Bridge answers every
/// permission it asks for (reads only, see `reviews::session`), and it gets no
/// tools of Bridge's own.
pub(crate) fn reviewer_sandbox<'a>(
    label: &str,
    request: &crate::adapters::StartRequest<'a>,
) -> Result<&'a crate::worker_sandbox::ReadOnlySandbox, BridgeError> {
    if request.briefing.is_some() {
        return Err(BridgeError::Invalid(format!(
            "{label} cannot run a briefing: it has no certified permission representation, so an empty tool scope cannot be enforced on it"
        )));
    }
    let Some(sandbox) = request.read_only_sandbox else {
        return Err(BridgeError::Invalid(format!(
            "{label} reviews only inside Bridge's offline read-only sandbox, and none was given"
        )));
    };
    if !matches!(request.write_mode, None | Some(crate::delegation::WriteMode::ReadOnly)) {
        return Err(BridgeError::Invalid(format!("{label} reviews read-only; a writable review was asked for")));
    }
    if !crate::worker_sandbox::ACP_READ_ONLY_SUPPORTED {
        return Err(BridgeError::Invalid(format!(
            "{label} cannot review on this platform: Bridge cannot put an ACP agent inside its offline sandbox here"
        )));
    }
    Ok(sandbox)
}

/// The model and thinking level a session starts on, each by the agent's own
/// value id. `None` leaves the agent's default.
#[derive(Debug, Clone, Copy, Default)]
pub struct Selection<'a> {
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
}

/// Turn an open session into a running harness: apply the requested model and
/// thinking level, start the event pump, and hand the supervisor its runtime and reader.
///
/// Every step that can fail runs before the pump starts, and any failure
/// shuts the session down here, so a caller never has to remember to reap the
/// agent on an error path.
pub fn run_session(
    identity: HarnessIdentity,
    session: AcpSession,
    selection: Selection<'_>,
    instructions: Option<&str>,
    on_progress: Option<crate::adapters::StartupProgress<'_>>,
) -> Result<StartedAdapter, BridgeError> {
    if let Some(on_progress) = on_progress {
        on_progress(StartupPhase::Handshake);
    }
    let prepared = apply_selection(&session, selection.model, selection.effort, &identity.label)
        .and_then(|()| context_inventory(&identity.id, &identity.label, ContextLifecyclePhase::Start));
    let inventory = match prepared {
        Ok(inventory) => inventory,
        Err(error) => {
            session.shutdown(ShutdownReason::Failed);
            return Err(error);
        }
    };
    let session = Arc::new(session);
    if let Some(on_progress) = on_progress {
        on_progress(StartupPhase::SessionOpen);
    }
    let (sender, receiver) = mpsc::channel();
    let approvals: Approvals = Arc::new(Mutex::new(BTreeMap::new()));
    let pumping = Arc::new(AtomicBool::new(true));
    let runtime_sender = Arc::new(Mutex::new(Some(sender.clone())));
    let spawned = thread::Builder::new().name(identity.thread_name("events")).spawn({
        let session = session.clone();
        let runtime_sender = runtime_sender.clone();
        let approvals = approvals.clone();
        let pumping = pumping.clone();
        let redact = identity.redact.clone();
        move || pump_events(session, sender, runtime_sender, approvals, pumping, redact)
    });
    if let Err(error) = spawned {
        session.shutdown(ShutdownReason::Failed);
        return Err(BridgeError::Invalid(error.to_string()));
    }
    let runtime = AcpHarnessRuntime {
        provider_session_id: session.provider_session_id().to_owned(),
        identity,
        session,
        current_turn: Arc::new(Mutex::new(None)),
        approvals,
        events: runtime_sender,
        pending_instructions: Mutex::new(Some(opening_instructions(instructions))),
        pumping,
        context_inventory: Mutex::new(inventory),
        stopped: false,
    };
    Ok(StartedAdapter {
        runtime: Box::new(runtime),
        reader: Box::new(AcpEventReader {
            lines: receiver,
            pending: Vec::new(),
            consumed: 0,
        }),
        startup_messages: Vec::new(),
        skills_dropped: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn option_for_decision_maps_standard_choices() {
        let options = vec![
            OfferedOption { id: "allow-once-id".into(), kind: "allow_once".into() },
            OfferedOption { id: "allow-always-id".into(), kind: "allow_always".into() },
            OfferedOption { id: "reject-once-id".into(), kind: "reject_once".into() },
        ];
        assert_eq!(option_for_decision("accept", &options), Some("allow-once-id"));
        assert_eq!(option_for_decision("acceptForSession", &options), Some("allow-always-id"));
        assert_eq!(option_for_decision("decline", &options), Some("reject-once-id"));
        assert_eq!(option_for_decision("cancel", &options), Some("reject-once-id"));
        assert_eq!(option_for_decision("unknown", &options), None);
    }

    #[test]
    fn every_acp_session_opens_with_the_narration_rule_first() {
        assert_eq!(opening_instructions(None), PROGRESS_NARRATION);
        assert_eq!(opening_instructions(Some("  \n ")), PROGRESS_NARRATION);
        assert_eq!(
            opening_instructions(Some("  Project rule  ")),
            format!("{PROGRESS_NARRATION}\n\nProject rule"),
        );
    }

    #[test]
    fn redact_values_strips_every_secret() {
        let values = vec!["aaa-secret".to_owned(), String::new(), "bbb-secret".to_owned()];
        assert_eq!(
            redact_values("aaa-secret then bbb-secret", &values),
            "[redacted] then [redacted]"
        );
    }

    #[test]
    fn context_inventory_names_the_agent() {
        let start = context_inventory("gemini", "Gemini CLI", ContextLifecyclePhase::Start).unwrap();
        assert_eq!(start.len(), 2);
        let turn = context_inventory("gemini", "Gemini CLI", ContextLifecyclePhase::PerTurn).unwrap();
        assert_eq!(turn.len(), 1);
        let text = serde_json::to_string(&start).unwrap();
        assert!(text.contains("Gemini CLI"));
        assert!(text.contains("gemini"));
    }

    #[test]
    fn encode_then_decode_round_trips() {
        let mut event = NormalizedEvent::new("turn.started");
        event.data = json!({"turnId": "t-1"});
        let value: Value = serde_json::from_str(&encode_event(&event)).unwrap();
        let decoded = decode_event(&value).unwrap();
        assert_eq!(decoded.kind, "turn.started");
        assert_eq!(decoded.data, json!({"turnId": "t-1"}));
    }

    fn options(value: Value) -> Vec<SessionConfigOption> {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn effort_levels_read_the_thought_level_selector_only() {
        let offered = options(json!([
            {"id": "model", "name": "Model", "category": "model", "type": "select", "currentValue": "a",
             "options": [{"value": "a", "name": "A"}]},
            {"id": "thinking_level", "name": "Thinking", "category": "thought_level", "type": "select", "currentValue": "high",
             "options": [{"value": "low", "name": "Low"}, {"value": "high", "name": "High"}]},
        ]));
        assert_eq!(effort_levels(&offered), ["low", "high"]);
        assert!(effort_levels(&offered[..1]).is_empty());
        assert!(
            model_options(&offered)[0].supported_effort_levels.is_empty(),
            "the shared catalog stays effort-free; only a probe or a carry fills it"
        );
    }

    #[test]
    fn carried_levels_prefer_the_live_session_for_its_current_model() {
        let live = options(json!([
            {"id": "model", "name": "Model", "category": "model", "type": "select", "currentValue": "a",
             "options": [{"value": "a", "name": "A"}, {"value": "b", "name": "B"}]},
            {"id": "thinking_level", "name": "Thinking", "category": "thought_level", "type": "select", "currentValue": "high",
             "options": [{"value": "medium", "name": "Medium"}, {"value": "high", "name": "High"}]},
        ]));
        let mut known = model_options(&live);
        for model in &mut known {
            model.supported_effort_levels = vec!["low".into()];
        }
        let mut fresh = model_options(&live);
        carry_effort_levels(&mut fresh, &known, &live);
        let by_id = |id: &str| fresh.iter().find(|model| model.id == id).unwrap().supported_effort_levels.clone();
        assert_eq!(by_id("a"), ["medium", "high"]);
        assert_eq!(by_id("b"), ["low"]);
    }
}
