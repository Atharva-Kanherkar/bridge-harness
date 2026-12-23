//! One metered conversation with a model: what the replay, the simulated
//! person and the judge all run on.
//!
//! The turn loop is the reviewer's ([`crate::reviews::session`]). This adds a
//! price on every usage report, so a run stops at its budget in the middle of
//! a turn and not after it, and a transcript worth reading later.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use bridge_protocol::messages::{BenchModel, BenchSpeaker, BenchTranscriptEntry, ReviewActivityKind};
use serde_json::Value;

use crate::adapters::{AdapterRegistry, StartRequest};
use crate::agent::NormalizedEvent;
use crate::delegation::WriteMode;
use crate::model::AdapterDescriptor;
use crate::reviews::session::{self as reviewer, ActivitySink, Limits, RegistrySession, RegistryTransport, Session, SessionError, SessionStart, Transport};
use crate::reviews::steps::CancelToken;
use crate::tool_selection::ToolLaunch;
use crate::usage_pricing::Pricing;
use crate::worker_sandbox::ReadOnlySandbox;

/// Harnesses that run inside the replay sandbox. Anything else is refused
/// before it costs anything.
pub const ISOLATED: [&str; 3] = ["claude", "codex", "opencode"];

/// Longest transcript entry kept, and how many.
const ENTRY_CHARS: usize = 8_000;
const MAX_ENTRIES: usize = 2_000;

/// What a replay starts with.
pub struct ReplayStart<'a> {
    pub model: &'a BenchModel,
    pub effort: Option<&'a str>,
    pub cwd: &'a Path,
    pub sandbox: &'a ReadOnlySandbox,
    pub instructions: &'a str,
}

/// Starts the models a run talks to. The registry in production, scripts in
/// tests.
pub trait Harnesses: Send + Sync {
    /// What is installed and signed in.
    fn descriptors(&self) -> Vec<AdapterDescriptor>;
    /// An agent with the run of its own copy of the repository.
    fn replay(&self, start: &ReplayStart<'_>) -> Result<Box<dyn Session>, String>;
    /// A model that only reads what it is told: the judge and the simulated
    /// person. No tools that write, no network.
    fn advisor(&self, model: &BenchModel, cwd: &Path, instructions: &str) -> Result<Box<dyn Session>, String>;
}

pub struct RegistryHarnesses {
    pub registry: Arc<AdapterRegistry>,
}

impl Harnesses for RegistryHarnesses {
    fn descriptors(&self) -> Vec<AdapterDescriptor> {
        self.registry.descriptors()
    }

    fn replay(&self, start: &ReplayStart<'_>) -> Result<Box<dyn Session>, String> {
        let harness = start.model.harness.as_str();
        if !ISOLATED.contains(&harness) || !start.sandbox.is_replay() {
            return Err(format!("{harness} cannot run isolated"));
        }
        // The person's connectors could reach the finished work, or act on
        // something real with nobody watching. OpenCode has none in a replay's
        // own config home.
        let no_connectors = (harness != "opencode").then(|| ToolLaunch::connectors_off(harness));
        let cwd = start.cwd.to_string_lossy();
        let request = StartRequest {
            session_id: None,
            cwd: &cwd,
            model: Some(&start.model.model),
            effort: start.effort,
            speed: None,
            instructions: Some(start.instructions),
            write_mode: Some(WriteMode::Full),
            read_only_sandbox: Some(start.sandbox),
            briefing: None,
            interactive: false,
            account: None,
            on_progress: None,
        };
        let started = self.registry.start_chat(harness, request, no_connectors.as_ref()).map_err(|error| error.to_string())?;
        Ok(Box::new(RegistrySession::new(self.registry.clone(), harness, started, None, true)))
    }

    fn advisor(&self, model: &BenchModel, cwd: &Path, instructions: &str) -> Result<Box<dyn Session>, String> {
        RegistryTransport { registry: self.registry.clone() }.start(
            &model.harness,
            &SessionStart { cwd, model: Some(&model.model), effort: None, instructions, activity: None, resume: None, keep: None },
        )
    }
}

/// How the rest of the run reaches into a conversation.
pub struct Gate<'a> {
    pub cancel: &'a CancelToken,
    pub pricing: &'a Pricing,
    /// Told of every change in spend, in micro-USD. Negative when a final
    /// figure is below the estimate it replaces. True when the budget is gone.
    pub spend: &'a dyn Fn(i64) -> bool,
}

/// Why a conversation could not go on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stop {
    Cancelled,
    Budget,
    /// The model ran out of the time or the tool calls it gets. What it did
    /// so far still counts.
    Limit(String),
    /// The harness or its provider failed. Says nothing about the model.
    Failed(String),
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Spend {
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub microusd: i64,
}

impl std::ops::AddAssign for Spend {
    fn add_assign(&mut self, other: Self) {
        self.tokens_in += other.tokens_in;
        self.tokens_out += other.tokens_out;
        self.microusd += other.microusd;
    }
}

/// Prices usage as it is reported.
pub struct Meter<'a> {
    source: String,
    model: String,
    pricing: &'a Pricing,
    settled: Spend,
    /// Claude reports each message's counters while a turn runs, then the
    /// whole turn at once, which replaces them.
    running: HashMap<String, Spend>,
}

impl<'a> Meter<'a> {
    pub fn new(model: &BenchModel, pricing: &'a Pricing) -> Self {
        Self {
            source: format!("provider.{}", model.harness),
            model: model.model.clone(),
            pricing,
            settled: Spend::default(),
            running: HashMap::new(),
        }
    }

    fn read(&self, data: &Value) -> Spend {
        let mut total = Spend::default();
        for record in crate::usage::normalize(&self.source, data) {
            let model = record.model.as_deref().unwrap_or(&self.model);
            let price = self.pricing.price(Some(model), &record.tokens, record.reported_cost_microusd);
            let count = |value: Option<i64>| value.unwrap_or(0).max(0) as u64;
            total += Spend {
                tokens_in: count(record.tokens.uncached_input_tokens)
                    + count(record.tokens.cache_read_tokens)
                    + count(record.tokens.cache_write_tokens),
                tokens_out: count(record.tokens.output_tokens),
                microusd: price.cost_microusd.unwrap_or(0).max(0),
            };
        }
        total
    }

    pub fn observe(&mut self, event: &NormalizedEvent) {
        match event.kind.as_str() {
            "usage.progress" => {
                if let Some(message) = event.data.get("messageId").and_then(Value::as_str) {
                    let spend = self.read(&event.data);
                    self.running.insert(message.to_owned(), spend);
                }
            }
            "usage.updated" => {
                let spend = self.read(&event.data);
                self.settled += spend;
                self.running.clear();
            }
            _ => {}
        }
    }

    pub fn total(&self) -> Spend {
        let mut total = self.settled;
        for spend in self.running.values() {
            total += *spend;
        }
        total
    }
}

/// `text` without credentials, cut to `limit` characters.
pub fn kept(text: &str, limit: usize) -> String {
    let text = crate::secret_interception::sanitize(text).text;
    match text.char_indices().nth(limit) {
        Some((index, _)) => format!("{}\n[cut]", &text[..index]),
        None => text,
    }
}

/// Whether a tool call reached outside the sandbox for information: a web
/// tool, GitHub, or a remote. A server on this machine does not count.
pub fn is_outside_lookup(tool: &str) -> bool {
    let name = tool.to_lowercase().replace(['_', '-', ' '], "");
    if name.starts_with("webfetch") || name.starts_with("websearch") {
        return true;
    }
    // Codex shows `/bin/zsh -lc '<script>'`: the script is what ran.
    let script = match tool.split_once(" -lc ") {
        Some((_, script)) => script.trim_matches(['\'', '"']),
        None => tool,
    };
    script.split(['|', '&', ';', '(', '`', '\n']).any(|part| {
        if ["localhost", "127.0.0.1", "[::1]", "0.0.0.0"].iter().any(|local| part.contains(local)) {
            return false;
        }
        let mut words = part
            .split_whitespace()
            .skip_while(|word| matches!(*word, "sudo" | "time" | "env" | "command" | "exec") || word.contains('='));
        let program = words.next().and_then(|word| word.rsplit('/').next()).unwrap_or("");
        match program {
            "gh" | "curl" | "wget" => true,
            "git" => {
                let mut rest = words.skip_while(|word| word.starts_with('-') || word.contains('='));
                matches!(rest.next(), Some("fetch" | "pull" | "clone" | "ls-remote"))
            }
            _ => false,
        }
    })
}

/// Keeps what a reader of the result wants: who said what, and which tools
/// ran.
#[derive(Default)]
struct Recorder {
    entries: Mutex<Vec<BenchTranscriptEntry>>,
    lookups: Mutex<u32>,
}

impl Recorder {
    fn push(&self, speaker: BenchSpeaker, text: &str) {
        let mut entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        if entries.len() < MAX_ENTRIES {
            entries.push(BenchTranscriptEntry { speaker, text: kept(text, ENTRY_CHARS) });
        }
    }
}

impl ActivitySink for Recorder {
    fn record(&self, kind: ReviewActivityKind, title: Option<&str>, text: Option<&str>) {
        let line = [title, text].into_iter().flatten().collect::<Vec<_>>().join(" · ");
        match kind {
            ReviewActivityKind::Message => self.push(BenchSpeaker::Agent, text.unwrap_or_default()),
            ReviewActivityKind::Prompt => self.push(BenchSpeaker::Person, text.unwrap_or_default()),
            ReviewActivityKind::Tool | ReviewActivityKind::Command => {
                if [title, text].into_iter().flatten().any(is_outside_lookup) {
                    *self.lookups.lock().unwrap_or_else(PoisonError::into_inner) += 1;
                }
                self.push(BenchSpeaker::Tool, &line);
            }
            _ => self.push(BenchSpeaker::Tool, &line),
        }
    }
}

/// How far one conversation may go.
#[derive(Debug, Clone, Copy)]
pub struct Bounds {
    pub wall: Duration,
    pub tool_calls: usize,
}

/// For the simulated person and the judge, who read and reply.
pub const ADVISOR_BOUNDS: Bounds = Bounds { wall: Duration::from_secs(15 * 60), tool_calls: 50 };

/// A conversation in progress. Dropping it stops the process behind it.
pub struct Conversation<'a> {
    session: Box<dyn Session>,
    gate: &'a Gate<'a>,
    root: PathBuf,
    deadline: Instant,
    limits: Limits,
    meter: RefCell<Meter<'a>>,
    /// The spend already handed to the gate.
    reported: Cell<i64>,
    usage: reviewer::Usage,
    recorder: Recorder,
    finished: bool,
}

/// What a conversation left behind.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Record {
    pub spend: Spend,
    pub lookups: u32,
    pub transcript: Vec<BenchTranscriptEntry>,
}

impl<'a> Conversation<'a> {
    pub fn new(session: Box<dyn Session>, model: &BenchModel, root: &Path, bounds: Bounds, gate: &'a Gate<'a>) -> Self {
        Self {
            session,
            gate,
            root: root.to_path_buf(),
            deadline: Instant::now() + bounds.wall,
            limits: Limits { max_wall: bounds.wall, max_tool_calls: bounds.tool_calls },
            meter: RefCell::new(Meter::new(model, gate.pricing)),
            reported: Cell::new(0),
            usage: reviewer::Usage::default(),
            recorder: Recorder::default(),
            finished: false,
        }
    }

    /// Send one message and wait for the turn to end. Returns the last thing
    /// the model said.
    pub fn say(&mut self, text: &str) -> Result<String, Stop> {
        let over_budget = Cell::new(false);
        let (meter, reported, gate) = (&self.meter, &self.reported, self.gate);
        let watch = |event: &NormalizedEvent| {
            let mut meter = meter.borrow_mut();
            meter.observe(event);
            let total = meter.total().microusd;
            let change = total - reported.replace(total);
            if change != 0 && (gate.spend)(change) {
                over_budget.set(true);
                return Err(SessionError::Cancelled);
            }
            Ok(())
        };
        let ask = reviewer::TurnAsk {
            root: &self.root,
            text,
            title: "",
            deadline: self.deadline,
            limits: self.limits,
            cancel: gate.cancel,
            activity: Some(&self.recorder),
            watch: Some(&watch),
        };
        match reviewer::turn(self.session.as_mut(), &ask, &mut self.usage) {
            Ok(said) => Ok(said.into_iter().next_back().unwrap_or_default()),
            Err(_) if over_budget.get() => Err(Stop::Budget),
            Err(error) => Err(stop_of(error)),
        }
    }

    /// Stop the process and hand back what happened.
    pub fn finish(mut self, completed: bool) -> Record {
        self.session.stop(completed);
        self.finished = true;
        Record {
            spend: self.meter.borrow().total(),
            lookups: *self.recorder.lookups.lock().unwrap_or_else(PoisonError::into_inner),
            transcript: std::mem::take(&mut *self.recorder.entries.lock().unwrap_or_else(PoisonError::into_inner)),
        }
    }
}

impl Drop for Conversation<'_> {
    fn drop(&mut self) {
        if !self.finished {
            self.session.stop(false);
        }
    }
}

fn stop_of(error: SessionError) -> Stop {
    match error {
        SessionError::Cancelled => Stop::Cancelled,
        SessionError::Deadline(limit) => Stop::Limit(format!("Stopped after {} minutes.", limit.as_secs().div_ceil(60))),
        SessionError::ToolLimit(limit) => Stop::Limit(format!("Stopped after {limit} tool calls.")),
        SessionError::Ended => Stop::Failed("The model's process ended before it finished.".into()),
        SessionError::Start(message) | SessionError::Provider(message) | SessionError::Contract(message) => Stop::Failed(failure(&message)),
    }
}

/// A provider's failure in plain words. Its own words go to the log.
pub fn failure(message: &str) -> String {
    eprintln!("[bench] the provider failed: {message}");
    if reviewer::is_transient(message) {
        "The model's provider is busy or rate limiting.".into()
    } else {
        format!("The model stopped because {}.", reviewer::provider_reason(message))
    }
}

#[cfg(test)]
#[path = "session_tests.rs"]
mod tests;
