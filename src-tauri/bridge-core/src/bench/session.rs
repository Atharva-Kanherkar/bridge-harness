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

pub const ISOLATED: [&str; 3] = ["claude", "codex", "opencode"];

const ENTRY_CHARS: usize = 8_000;
const MAX_ENTRIES: usize = 2_000;

pub struct ReplayStart<'a> {
    pub model: &'a BenchModel,
    pub effort: Option<&'a str>,
    pub cwd: &'a Path,
    pub sandbox: &'a ReadOnlySandbox,
    pub instructions: &'a str,
}

pub trait Harnesses: Send + Sync {
    fn descriptors(&self) -> Vec<AdapterDescriptor>;
    fn replay(&self, start: &ReplayStart<'_>) -> Result<Box<dyn Session>, String>;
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
            &SessionStart { cwd, model: Some(&model.model), effort: None, instructions, activity: None },
        )
    }
}

pub struct Gate<'a> {
    pub cancel: &'a CancelToken,
    pub pricing: &'a Pricing,
    pub spend: &'a dyn Fn(i64) -> bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stop {
    Cancelled,
    Budget,
    Limit(String),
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

pub struct Meter<'a> {
    source: String,
    model: String,
    pricing: &'a Pricing,
    settled: Spend,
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

pub fn kept(text: &str, limit: usize) -> String {
    let text = crate::secret_interception::sanitize(text).text;
    match text.char_indices().nth(limit) {
        Some((index, _)) => format!("{}\n[cut]", &text[..index]),
        None => text,
    }
}

pub fn is_outside_lookup(tool: &str) -> bool {
    let name = tool.to_lowercase().replace(['_', '-', ' '], "");
    if name.starts_with("webfetch") || name.starts_with("websearch") {
        return true;
    }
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

#[derive(Debug, Clone, Copy)]
pub struct Bounds {
    pub wall: Duration,
    pub tool_calls: usize,
}

pub const ADVISOR_BOUNDS: Bounds = Bounds { wall: Duration::from_secs(15 * 60), tool_calls: 50 };

pub struct Conversation<'a> {
    session: Box<dyn Session>,
    gate: &'a Gate<'a>,
    root: PathBuf,
    deadline: Instant,
    limits: Limits,
    meter: RefCell<Meter<'a>>,
    reported: Cell<i64>,
    usage: reviewer::Usage,
    recorder: Recorder,
    finished: bool,
}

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
