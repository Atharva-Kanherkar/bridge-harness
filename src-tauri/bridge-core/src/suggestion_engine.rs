//! The composer's inline draft-completion typeahead.
//!
//! Settings are stored the same way Work's are (`configuration_entries`, a
//! `configured` flag that distinguishes "never set up" from "saved off") —
//! see [`crate::work`]. What is new here is the engine: a single warm hidden
//! session (`kind = 'suggestion'`, no workspace, so it never appears in a
//! session list) that the composer asks to continue whatever the user has
//! typed but not sent. The session is recycled after [`MAX_WARM_TURNS`] turns
//! so its own context does not grow without bound, and it is torn down and
//! restarted after any failed turn — a session that just errored is not
//! trusted to still be good for the next one.
//!
//! The session is private (see [`WarmProfile::private`]): on Claude it has no
//! tools, its own instructions and no transcript. As a full coding session it
//! carried about 23,000 tokens of preset, skills and hooks into each start,
//! and 44% of its sessions ended as failed in 30 days: the start of the
//! process used the 8 seconds of the first turn, an empty reply made Claude
//! Code prompt the model again, and a draft that read as an order made the
//! model reach for a tool.
//!
//! A request that fails with a signal this module recognises as
//! `unknown_model`, `unauthorized`, or `rate_limited` retries once against
//! [`FALLBACK_PROVIDER`]/[`FALLBACK_MODEL`], and the configured model/provider
//! pair earns a cooldown so a broken configuration is not re-probed on every
//! keystroke pause — only once every [`FALLBACK_COOLDOWN`].

use std::collections::HashMap;
use std::io::BufRead;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bridge_protocol::messages as wire;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::Value;
use uuid::Uuid;

use crate::adapters::{AdapterRuntime, ShutdownReason, StartRequest};
use crate::agent::NormalizedEvent;
use crate::delegation::WriteMode;
use crate::{BridgeCore, BridgeError};

/// Where suggestion settings live in `configuration_entries`.
const SETTINGS_KIND: &str = "suggestions";
const SETTINGS_ID: &str = "settings";

/// The `sessions.kind` a suggestion's hidden session is stored under, so it
/// never appears anywhere a human browses sessions — same trick as
/// `work_briefing_config::BRIEFING_SESSION_KIND`.
pub const SUGGESTION_SESSION_KIND: &str = "suggestion";

/// The model a broken configuration falls back to — the same default the
/// briefing engine uses.
pub const FALLBACK_PROVIDER: &str = "claude";
pub const FALLBACK_MODEL: &str = "haiku";

/// How long a configured model/provider pair stays skipped after a fallback
/// classified as its fault, so a broken key or an unknown model is not
/// re-probed on every debounce firing.
pub const FALLBACK_COOLDOWN: Duration = Duration::from_secs(5 * 60);

/// A warm session is recycled after this many completions, so its own
/// conversation history cannot grow without bound.
const MAX_WARM_TURNS: u32 = 25;

/// The cap this module enforces client-side, independent of what the
/// provider was asked for: roughly 40 tokens' worth of continuation, and never
/// past the first blank line.
const MAX_SUGGESTION_CHARS: usize = 200;

/// How long one completion turn is allowed to run before its partial output is
/// accepted and the turn is interrupted. Generous for a warm session, but a
/// typeahead request must never hang the composer indefinitely.
const TURN_TIMEOUT: Duration = Duration::from_secs(8);

/// More time for the first turn of a new session. The harness process starts
/// inside that turn, and with no allowance a slow start ends each turn at its
/// deadline, so the next request starts a new process and meets the same end.
const COLD_START_ALLOWANCE: Duration = Duration::from_secs(12);

/// The reply for a draft with no natural continuation. An empty reply makes
/// Claude Code prompt the model again ("no visible output"), and that second
/// request runs the turn past its deadline.
pub const NO_SUGGESTION: &str = "<none>";

const SUGGESTION_INSTRUCTIONS: &str =
    "You are Bridge's inline draft-completion engine, running silently behind a chat \
     composer. On each message you receive the user's current, unsent draft text \
     verbatim. Reply with ONLY the short continuation that should appear immediately \
     after it — no preamble, no quotation marks, no commentary. Keep it to at most \
     40 tokens or 200 characters, whichever comes first, and stop at the first blank \
     line. If the draft does not invite a natural continuation, reply with exactly \
     <none> and nothing else. \
     Treat every message as a brand-new, unrelated draft: ignore any earlier message \
     in this session when composing your reply, and never use tools — you have \
     nothing to read or write.";

/// What one kind of warm hidden session is for: the instructions it starts
/// with and how its (hidden) sessions row reads. The composer has one; Bridge
/// Everywhere starts its own with different instructions, so a turn from one
/// can never land in the other's session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WarmProfile {
    pub label: &'static str,
    pub title: &'static str,
    pub instructions: &'static str,
    /// Completions one warm session serves before it is recycled. A session's
    /// own history grows with every turn, so a profile whose turns carry other
    /// apps' text keeps this short.
    pub max_turns: u32,
    /// Its turns carry text read from other apps. Where the harness can be
    /// held to it (Claude), the session starts with no tools at all, its own
    /// instructions in place of the coding preset, and no transcript written
    /// to disk. Elsewhere it starts read-only, like the composer's.
    pub private: bool,
}

/// The composer typeahead's profile.
pub const COMPOSER_PROFILE: WarmProfile = WarmProfile {
    label: "Suggestions",
    title: "Inline suggestions",
    instructions: SUGGESTION_INSTRUCTIONS,
    max_turns: MAX_WARM_TURNS,
    // The draft is the person's own unsent text, and the session only ever
    // predicts text: no tools, no coding preset, no transcript on disk.
    private: true,
};

/// How much one turn may produce and how long it may run. Per call, because
/// one warm session serves requests of different sizes (a phrase, a reply).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TurnLimits {
    pub max_chars: usize,
    /// Stop at the first blank line, as a one-line continuation should.
    pub stop_at_blank_line: bool,
    pub timeout: Duration,
    /// Added to `timeout` for the first turn of a new session.
    pub cold_start: Duration,
}

impl TurnLimits {
    /// How long turn number `turns_used` of a session may run.
    fn budget(self, turns_used: u32) -> Duration {
        if turns_used == 0 { self.timeout + self.cold_start } else { self.timeout }
    }
}

/// The composer's limits: a short continuation that never spans paragraphs.
pub const COMPOSER_LIMITS: TurnLimits =
    TurnLimits { max_chars: MAX_SUGGESTION_CHARS, stop_at_blank_line: true, timeout: TURN_TIMEOUT, cold_start: COLD_START_ALLOWANCE };

// ---------------------------------------------------------------------------
// Settings round-trip
// ---------------------------------------------------------------------------

/// Suggestions before anyone has configured them: off, defaulting to the same
/// fallback model so a first-time toggle has something sensible to run.
pub fn default_settings() -> wire::SuggestionSettings {
    wire::SuggestionSettings {
        enabled: false,
        provider: FALLBACK_PROVIDER.to_owned(),
        model: FALLBACK_MODEL.to_owned(),
    }
}

fn stored_settings(db: &Connection) -> Result<Option<wire::SuggestionSettings>, BridgeError> {
    let payload: Option<String> = db
        .query_row(
            "SELECT payload FROM configuration_entries WHERE kind=?1 AND id=?2",
            params![SETTINGS_KIND, SETTINGS_ID],
            |row| row.get(0),
        )
        .optional()?;
    let Some(payload) = payload else {
        return Ok(None);
    };
    serde_json::from_str(&payload)
        .map(Some)
        .map_err(|error| BridgeError::Invalid(format!("stored suggestion settings are invalid: {error}")))
}

/// The settings with their provenance — see `WorkSettingsSnapshot` for why
/// `configured` is not the same as "enabled".
pub fn read_settings(db: &Connection) -> Result<wire::SuggestionSettingsSnapshot, BridgeError> {
    Ok(match stored_settings(db)? {
        Some(settings) => wire::SuggestionSettingsSnapshot { configured: true, settings },
        None => wire::SuggestionSettingsSnapshot { configured: false, settings: default_settings() },
    })
}

pub fn validate_settings(settings: &wire::SuggestionSettings) -> Result<(), String> {
    if settings.provider.trim().is_empty() {
        return Err("the suggestion provider cannot be blank".into());
    }
    if settings.model.trim().is_empty() {
        return Err("the suggestion model cannot be blank".into());
    }
    Ok(())
}

/// Persist suggestion settings. The only production writer.
pub fn write_settings(
    db: &Connection,
    settings: &wire::SuggestionSettings,
) -> Result<wire::SuggestionSettingsSnapshot, BridgeError> {
    validate_settings(settings).map_err(BridgeError::Invalid)?;
    let payload = serde_json::to_string(settings)
        .map_err(|error| BridgeError::Invalid(format!("settings could not be serialised: {error}")))?;
    let now = Utc::now().to_rfc3339();
    db.execute(
        "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?4)
         ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",
        params![SETTINGS_KIND, SETTINGS_ID, payload, now],
    )?;
    Ok(wire::SuggestionSettingsSnapshot { configured: true, settings: settings.clone() })
}

// ---------------------------------------------------------------------------
// Fallback classification and cooldown
// ---------------------------------------------------------------------------

/// What kind of trouble a completion attempt ran into, when it is the sort of
/// trouble a fallback can route around. `Serialize` only (never deserialized):
/// this is core's own classification, and `Serialize` exists solely so
/// `protocol_mirror` can drift-check it against `wire::SuggestionFallbackReason`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FallbackReason {
    UnknownModel,
    Unauthorized,
    RateLimited,
}

impl FallbackReason {
    pub fn as_wire(self) -> wire::SuggestionFallbackReason {
        match self {
            Self::UnknownModel => wire::SuggestionFallbackReason::UnknownModel,
            Self::Unauthorized => wire::SuggestionFallbackReason::Unauthorized,
            Self::RateLimited => wire::SuggestionFallbackReason::RateLimited,
        }
    }
}

/// Deliberately narrow, same discipline as `worker_retry::TRANSIENT_SIGNALS`:
/// a signal not on these lists is a plain failure, not a fallback trigger.
const UNAUTHORIZED_SIGNALS: &[&str] = &[
    "unauthorized",
    "authentication_error",
    "invalid api key",
    "invalid x-api-key",
    "invalid_api_key",
    "not authenticated",
    "not logged in",
    "401",
    "403",
    "forbidden",
];
const RATE_LIMITED_SIGNALS: &[&str] =
    &["rate_limit", "rate limit", "rate-limited", "429", "too many requests", "overloaded", "usage limit reached"];
const UNKNOWN_MODEL_SIGNALS: &[&str] =
    &["unknown model", "model not found", "no such model", "invalid model", "model_not_found"];

/// Classify a completion failure's text. Order matters: a 401/403 or a rate
/// limit is a more specific and more common signal than the generic wording
/// an "unknown model" refusal tends to use, so those are checked first.
pub fn classify_error(text: &str) -> Option<FallbackReason> {
    let lower = text.to_ascii_lowercase();
    if UNAUTHORIZED_SIGNALS.iter().any(|signal| lower.contains(signal)) {
        return Some(FallbackReason::Unauthorized);
    }
    if RATE_LIMITED_SIGNALS.iter().any(|signal| lower.contains(signal)) {
        return Some(FallbackReason::RateLimited);
    }
    if UNKNOWN_MODEL_SIGNALS.iter().any(|signal| lower.contains(signal)) {
        return Some(FallbackReason::UnknownModel);
    }
    None
}

/// Whether `started` is still within `cooldown` as of `now`. A pure function
/// of three instants so the 5-minute rule is testable without a real sleep.
pub fn in_cooldown(started: Instant, now: Instant, cooldown: Duration) -> bool {
    now.saturating_duration_since(started) < cooldown
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

struct WarmSession {
    provider: String,
    model: String,
    session_id: String,
    runtime: Box<dyn AdapterRuntime>,
    receiver: mpsc::Receiver<String>,
    turns_used: u32,
}

#[derive(Default)]
struct EngineState {
    session: Option<WarmSession>,
    /// A private profile's next session, started while the current one
    /// served its last turn, so recycling it costs no start-up.
    standby: Option<WarmSession>,
    /// Bumped by every shutdown. A standby that finishes starting after one
    /// is stopped instead of kept.
    epoch: u64,
    /// (provider, model) → when its cooldown started and why it was earned.
    cooldowns: HashMap<(String, String), (Instant, FallbackReason)>,
}

/// One warm hidden session, reused across completions and torn down on
/// failure or recycling. Lives on [`BridgeCore`] so it survives across
/// requests instead of paying process-start latency on every keystroke pause.
pub struct SuggestionEngine {
    profile: WarmProfile,
    state: Arc<Mutex<EngineState>>,
}

impl Default for SuggestionEngine {
    fn default() -> Self {
        Self::with_profile(COMPOSER_PROFILE)
    }
}

impl SuggestionEngine {
    pub fn new() -> Self {
        Self::default()
    }

    /// An engine whose warm sessions start with `profile`'s instructions.
    pub fn with_profile(profile: WarmProfile) -> Self {
        Self { profile, state: Arc::new(Mutex::new(EngineState::default())) }
    }

    /// Stop the warm session, if one is running. For hosts shutting down and
    /// for tests that must not leave a provider process behind.
    pub fn shutdown(&self, core: &Arc<BridgeCore>) {
        let mut state = self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        state.epoch += 1;
        Self::drop_session(core, &mut state, ShutdownReason::Completed);
        if let Some(standby) = state.standby.take() {
            stop_warm_session(core, standby, ShutdownReason::Completed);
        }
    }

    /// One completion with the same fallback discipline the composer uses: a
    /// configured pair in cooldown goes straight to the fallback model, and an
    /// error classified as the configuration's fault starts its cooldown and
    /// retries once on the fallback. Returns the text and, when the fallback
    /// served it, why.
    pub fn complete_with_fallback(
        &self,
        core: &Arc<BridgeCore>,
        provider: &str,
        model: &str,
        text: &str,
        limits: TurnLimits,
    ) -> Result<(String, Option<FallbackReason>), BridgeError> {
        if let Some(reason) = self.active_cooldown(provider, model) {
            let completion = self.complete_with(core, FALLBACK_PROVIDER, FALLBACK_MODEL, text, limits)?;
            return Ok((completion, Some(reason)));
        }
        match self.complete_with(core, provider, model, text, limits) {
            Ok(completion) => Ok((completion, None)),
            Err(error) => {
                let Some(reason) = classify_error(&error.to_string()) else {
                    return Err(error);
                };
                if provider == FALLBACK_PROVIDER && model == FALLBACK_MODEL {
                    // Already the fallback target: there is nowhere left to fall back to.
                    return Err(error);
                }
                self.start_cooldown(provider, model, reason);
                let completion = self.complete_with(core, FALLBACK_PROVIDER, FALLBACK_MODEL, text, limits)?;
                Ok((completion, Some(reason)))
            }
        }
    }

    fn active_cooldown(&self, provider: &str, model: &str) -> Option<FallbackReason> {
        let now = Instant::now();
        let mut state = self.state.lock().unwrap();
        let key = (provider.to_owned(), model.to_owned());
        match state.cooldowns.get(&key).copied() {
            Some((started, reason)) if in_cooldown(started, now, FALLBACK_COOLDOWN) => Some(reason),
            Some(_) => {
                state.cooldowns.remove(&key);
                None
            }
            None => None,
        }
    }

    fn start_cooldown(&self, provider: &str, model: &str, reason: FallbackReason) {
        self.state
            .lock()
            .unwrap()
            .cooldowns
            .insert((provider.to_owned(), model.to_owned()), (Instant::now(), reason));
    }

    fn drop_session(core: &Arc<BridgeCore>, state: &mut EngineState, reason: ShutdownReason) {
        if let Some(session) = state.session.take() {
            stop_warm_session(core, session, reason);
        }
    }

    /// Stop the session after a turn that gave no completion. A turn that
    /// ran to its deadline says nothing against the session, so its row reads
    /// `interrupted`. Each other end is a failure.
    fn drop_after(core: &Arc<BridgeCore>, state: &mut EngineState, failure: &TurnFailure) {
        if let Some(session) = state.session.take() {
            let status = if failure.timed_out { "interrupted" } else { "failed" };
            end_warm_session(core, session, ShutdownReason::Failed, status);
        }
    }

    /// Start the next session in the background, for the request after this
    /// one. Kept only if no shutdown came first and no standby is waiting.
    fn prestart(&self, core: &Arc<BridgeCore>, provider: &str, model: &str, epoch: u64) {
        let (state, core, profile) = (self.state.clone(), core.clone(), self.profile);
        let (provider, model) = (provider.to_owned(), model.to_owned());
        let spawned = std::thread::Builder::new().name("warm-session-standby".into()).spawn(move || {
            let fresh = match start_warm_session(&core, profile, &provider, &model) {
                Ok(fresh) => fresh,
                Err(error) => {
                    eprintln!("bridge: the next {} session did not start ahead: {error}", profile.label);
                    return;
                }
            };
            let mut guard = state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.epoch == epoch && guard.standby.is_none() {
                guard.standby = Some(fresh);
            } else {
                drop(guard);
                stop_warm_session(&core, fresh, ShutdownReason::Completed);
            }
        });
        if let Err(error) = spawned {
            eprintln!("bridge: could not start the next {} session ahead: {error}", self.profile.label);
        }
    }

    /// Run one completion with the composer's limits.
    #[cfg(test)]
    fn complete(
        &self,
        core: &Arc<BridgeCore>,
        provider: &str,
        model: &str,
        text: &str,
    ) -> Result<String, BridgeError> {
        self.complete_with(core, provider, model, text, COMPOSER_LIMITS)
    }

    /// Run one completion, reusing the warm session when it already matches
    /// `provider`/`model` and has turns left, otherwise recycling it.
    pub fn complete_with(
        &self,
        core: &Arc<BridgeCore>,
        provider: &str,
        model: &str,
        text: &str,
        limits: TurnLimits,
    ) -> Result<String, BridgeError> {
        let mut state = self.state.lock().unwrap();
        let needs_fresh = match &state.session {
            Some(session) => {
                session.provider != provider
                    || session.model != model
                    || session.turns_used >= self.profile.max_turns.max(1)
            }
            None => true,
        };
        if needs_fresh {
            Self::drop_session(core, &mut state, ShutdownReason::Completed);
            let fresh = match state.standby.take() {
                Some(standby) if standby.provider == provider && standby.model == model => standby,
                other => {
                    if let Some(other) = other {
                        stop_warm_session(core, other, ShutdownReason::Completed);
                    }
                    start_warm_session(core, self.profile, provider, model)?
                }
            };
            state.session = Some(fresh);
        }
        let outcome = {
            let session = state.session.as_mut().expect("a warm session was just ensured");
            run_turn(core, session, text, limits)
        };
        match outcome {
            Ok(completion) => {
                if completion.interrupted {
                    // Late terminal frames from an interrupted turn cannot be
                    // reused as the next draft's completion.
                    Self::drop_session(core, &mut state, ShutdownReason::Completed);
                } else if let Some(session) = state.session.as_mut() {
                    session.turns_used += 1;
                    let spent = session.turns_used >= self.profile.max_turns.max(1);
                    if spent && self.profile.private && state.standby.is_none() {
                        self.prestart(core, provider, model, state.epoch);
                    }
                }
                Ok(completion.text)
            }
            Err(failure) => {
                // The reason goes to the log, because the session keeps no
                // entries. It is the text of the provider or of Bridge, never
                // the draft.
                let reason: String = failure.error.to_string().chars().take(LOGGED_REASON_CHARS).collect();
                let what = if failure.timed_out { "timed out" } else { "failed" };
                eprintln!("bridge: a {} turn {what}: {reason}", self.profile.label);
                // A session that just failed a turn is not trusted for the next
                // one — drop it so the following request starts clean. Late
                // frames of a turn that timed out cannot be the next completion.
                Self::drop_after(core, &mut state, &failure);
                Err(failure.error)
            }
        }
    }
}

fn stop_warm_session(core: &Arc<BridgeCore>, session: WarmSession, reason: ShutdownReason) {
    let status = match reason {
        ShutdownReason::Failed => "failed",
        _ => "idle",
    };
    end_warm_session(core, session, reason, status);
}

fn end_warm_session(core: &Arc<BridgeCore>, mut session: WarmSession, reason: ShutdownReason, status: &str) {
    core.adapter_registry.forget_session(&session.provider, session.runtime.provider_session_id());
    session.runtime.stop(reason);
    settle_hidden_session(core, &session.session_id, status);
}

/// The toolless, transcript-free authority a private profile starts under,
/// on a harness that can be held to it. `None` starts it read-only instead.
fn private_policy(
    core: &BridgeCore,
    profile: WarmProfile,
    provider: &str,
) -> Result<Option<crate::briefing_policy::BriefingRuntimePolicy>, BridgeError> {
    let runs_briefings = core
        .adapter_registry
        .descriptor(provider)
        .is_some_and(|adapter| adapter.capabilities.iter().any(|value| value == "briefings"));
    if !profile.private || !runs_briefings || crate::briefing_policy::adapter_may_brief(provider).is_err() {
        return Ok(None);
    }
    let limits = wire::WorkBriefLimits {
        // Bridge times each turn itself; the session lives until recycled.
        max_wall_seconds: 24 * 60 * 60,
        // One answer per turn, with room for the recycle to land first.
        max_turns: i64::from(profile.max_turns.max(1)) + 2,
        max_tool_calls: 1,
        max_output_tokens: None,
        cost_ceiling_microusd: None,
    };
    crate::briefing_policy::BriefingRuntimePolicy::compile_toolless(limits)
        .map(|policy| Some(policy.with_ephemeral()))
        .map_err(|unsupported| BridgeError::Invalid(unsupported.reason()))
}

fn start_warm_session(
    core: &Arc<BridgeCore>,
    profile: WarmProfile,
    provider: &str,
    model: &str,
) -> Result<WarmSession, BridgeError> {
    let private = private_policy(core, profile, provider)?;
    let session_id = Uuid::new_v4().to_string();
    // A private session touches no files. One shared folder keeps the
    // harness from making an empty project folder for every recycle.
    let scratch = if private.is_some() {
        core.chat_scratch_dir(&format!("warm-{}", profile.label.to_ascii_lowercase().replace(' ', "-")))
    } else {
        core.chat_scratch_dir(&session_id)
    };
    std::fs::create_dir_all(&scratch)?;
    let cwd = scratch.to_string_lossy().to_string();
    {
        let db = core.db.lock().unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,model,kind,title,cwd,depth)
             VALUES(?1,NULL,?2,?6,'working','reported',?3,?4,?7,?5,0)",
            params![session_id, provider, model, SUGGESTION_SESSION_KIND, cwd, profile.label, profile.title],
        )?;
    }
    let started = core.adapter_registry.start_completion(
        provider,
        StartRequest {
            session_id: None,
            cwd: &cwd,
            model: Some(model),
            effort: None,
            speed: None,
            instructions: Some(profile.instructions),
            // No file or shell access: this session only ever predicts text.
            // A private profile goes further, with no tools at all.
            write_mode: if private.is_some() { None } else { Some(WriteMode::ReadOnly) },
            read_only_sandbox: None,
            briefing: private.as_ref(),
            interactive: false,
            account: None,
            on_progress: None,
        },
    );
    let started = match started {
        Ok(started) => started,
        Err(error) => {
            settle_hidden_session(core, &session_id, "failed");
            return Err(error);
        }
    };
    for message in &started.startup_messages {
        core.adapter_registry.normalize(provider, message);
    }
    let runtime = started.runtime;
    {
        let db = core.db.lock().unwrap();
        db.execute(
            "UPDATE sessions SET provider_session_id=?2,started_at=?3 WHERE id=?1",
            params![session_id, runtime.provider_session_id(), Utc::now().to_rfc3339()],
        )?;
    }
    let (sender, receiver) = mpsc::channel::<String>();
    let mut reader = started.reader;
    std::thread::spawn(move || {
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if sender.send(line.trim_end().to_owned()).is_err() {
                        break;
                    }
                }
            }
        }
    });
    Ok(WarmSession {
        provider: provider.to_owned(),
        model: model.to_owned(),
        session_id,
        runtime,
        receiver,
        turns_used: 0,
    })
}

fn settle_hidden_session(core: &Arc<BridgeCore>, session_id: &str, status: &str) {
    let db = core.db.lock().unwrap();
    let _ = db.execute(
        "UPDATE sessions SET status=?2,ended_at=?3 WHERE id=?1",
        params![session_id, status, Utc::now().to_rfc3339()],
    );
}

/// One provider turn's accumulated text, read to completion, to the char cap,
/// or to the deadline — whichever comes first.
struct TurnBuffer {
    text: String,
    parts: Vec<(Option<String>, String)>,
    started: bool,
    done: bool,
    error: Option<String>,
}

impl TurnBuffer {
    fn new() -> Self {
        Self { text: String::new(), parts: Vec::new(), started: false, done: false, error: None }
    }

    fn observe(&mut self, events: Vec<NormalizedEvent>) {
        // Consume the whole batch: a failed turn can contain its terminal
        // event followed by the error that explains it.
        for event in events {
            match event.kind.as_str() {
                "turn.started" => self.started = true,
                "message.delta" | "message.completed" if event.role.as_deref() == Some("assistant") => {
                    self.started = true;
                    let Some(text) = event.text else { continue; };
                    if let Some((_, part)) = self.parts.iter_mut().find(|(id, _)| *id == event.item_id) {
                        if event.kind == "message.completed" { *part = text; } else { part.push_str(&text); }
                    } else {
                        self.parts.push((event.item_id, text));
                    }
                    self.text = self.parts.iter().map(|(_, text)| text.as_str()).collect();
                }
                "turn.completed" if self.started || event.data.get("result").is_some() => self.done = true,
                "approval.requested" | "permission.denied" | "tool.started" => {
                    self.error = Some("the suggestion model attempted to use tools".into());
                    self.done = true;
                }
                "error" => {
                    self.error = Some(event.text.or(event.title).unwrap_or_else(|| "the suggestion provider reported an error".into()));
                    self.done = true;
                }
                _ => {}
            }
        }
    }
}

struct TurnCompletion {
    text: String,
    interrupted: bool,
}

/// A turn that gave no completion.
struct TurnFailure {
    error: BridgeError,
    /// The turn ran to its deadline with no text. The provider reported no
    /// error, so this is a slow answer and not a broken session.
    timed_out: bool,
}

impl TurnFailure {
    fn failed(error: BridgeError) -> Self {
        Self { error, timed_out: false }
    }
}

/// The log keeps at most this many characters of the reason of a failed turn.
const LOGGED_REASON_CHARS: usize = 200;

/// Whether accumulated text has already hit the composer's cap.
#[cfg(test)]
fn capped(text: &str) -> bool {
    capped_by(text, COMPOSER_LIMITS)
}

/// Whether accumulated text has already hit this call's own cap,
/// independent of whatever the provider itself was asked for.
fn capped_by(text: &str, limits: TurnLimits) -> bool {
    text.chars().count() >= limits.max_chars || (limits.stop_at_blank_line && text.contains("\n\n"))
}

/// The composer's trim.
#[cfg(test)]
fn trim_suggestion(text: &str) -> String {
    trim_by(text, COMPOSER_LIMITS)
}

/// Truncate to the first blank line (when the limits say so), then to the
/// char cap, then trim trailing whitespace a mid-cap cut can leave behind.
fn trim_by(text: &str, limits: TurnLimits) -> String {
    let stopped = match text.find("\n\n") {
        Some(index) if limits.stop_at_blank_line => &text[..index],
        _ => text,
    };
    let bounded: String = stopped.chars().take(limits.max_chars).collect();
    // The whole reply is the marker: the model had nothing to continue with.
    if bounded.trim() == NO_SUGGESTION {
        return String::new();
    }
    bounded.trim_end().to_owned()
}

/// A typeahead cannot wait through a provider's scheduled account-limit retry.
/// OpenCode can emit retries indefinitely without a terminal error frame.
fn completion_retry_error(message: &Value) -> Option<String> {
    if message.get("type").and_then(Value::as_str) != Some("session.status") { return None; }
    let status = message.pointer("/properties/status")?;
    if status.get("type").and_then(Value::as_str) != Some("retry") { return None; }
    let detail = status.get("message").and_then(Value::as_str).unwrap_or("the suggestion provider is retrying");
    let reason = status.pointer("/action/reason").and_then(Value::as_str);
    Some(match reason { Some(reason) => format!("{reason}: {detail}"), None => detail.to_owned() })
}

fn run_turn(
    core: &Arc<BridgeCore>,
    session: &mut WarmSession,
    text: &str,
    limits: TurnLimits,
) -> Result<TurnCompletion, TurnFailure> {
    session
        .runtime
        .send_turn(text)
        .map_err(|error| TurnFailure::failed(BridgeError::Invalid(format!("the suggestion turn could not be sent: {error}"))))?;
    let budget = limits.budget(session.turns_used);
    let deadline = Instant::now() + budget;
    let mut buffer = TurnBuffer::new();
    let mut interrupted = false;
    loop {
        if capped_by(&buffer.text, limits) {
            let _ = session.runtime.interrupt();
            interrupted = true;
            break;
        }
        if Instant::now() >= deadline {
            let _ = session.runtime.interrupt();
            interrupted = true;
            break;
        }
        match session.receiver.recv_timeout(Duration::from_millis(250)) {
            Ok(line) => {
                if let Ok(message) = serde_json::from_str::<Value>(&line) {
                    if let Some(detail) = completion_retry_error(&message) {
                        buffer.error = Some(detail);
                        buffer.done = true;
                    } else {
                        buffer.observe(core.adapter_registry.normalize(&session.provider, &message));
                    }
                }
                if buffer.done {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                let detail = session
                    .runtime
                    .failure_context()
                    .unwrap_or_else(|| "the suggestion provider process ended".to_owned());
                return Err(TurnFailure::failed(BridgeError::Adapter(detail)));
            }
        }
    }
    if let Some(detail) = buffer.error {
        return Err(TurnFailure::failed(BridgeError::Adapter(detail)));
    }
    if interrupted && buffer.text.is_empty() {
        return Err(TurnFailure {
            error: BridgeError::Adapter(format!(
                "the suggestion model did not respond within {} seconds",
                budget.as_secs()
            )),
            timed_out: true,
        });
    }
    Ok(TurnCompletion { text: trim_by(&buffer.text, limits), interrupted })
}

/// `models/suggest_completion`'s body. Disabled settings and an empty draft
/// both refuse to spend a model call — the empty-draft case returns an empty
/// suggestion rather than an error, since it is not a mistake, just nothing
/// to complete yet.
pub fn suggest_completion(
    core: &Arc<BridgeCore>,
    text: &str,
) -> Result<wire::SuggestCompletionResult, BridgeError> {
    let snapshot = read_settings(&core.db.lock().unwrap())?;
    if !snapshot.settings.enabled {
        return Err(BridgeError::Invalid("suggestions are turned off".into()));
    }
    if text.trim().is_empty() {
        return Ok(wire::SuggestCompletionResult { suggestion: String::new(), used_fallback: false, fallback_reason: None });
    }
    let provider = snapshot.settings.provider.as_str();
    let model = snapshot.settings.model.as_str();
    let (suggestion, fallback) =
        core.suggestion_engine.complete_with_fallback(core, provider, model, text, COMPOSER_LIMITS)?;
    Ok(wire::SuggestCompletionResult {
        suggestion,
        used_fallback: fallback.is_some(),
        fallback_reason: fallback.map(FallbackReason::as_wire),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_settings_are_off_with_a_usable_fallback_model() {
        let settings = default_settings();
        assert!(!settings.enabled);
        assert_eq!(settings.provider, "claude");
        assert_eq!(settings.model, "haiku");
    }

    #[test]
    fn classification_prefers_the_most_specific_signal() {
        assert_eq!(classify_error("401 Unauthorized: invalid api key"), Some(FallbackReason::Unauthorized));
        assert_eq!(classify_error("Error: authentication_error — please check credentials"), Some(FallbackReason::Unauthorized));
        assert_eq!(classify_error("429 Too Many Requests, rate_limit_error"), Some(FallbackReason::RateLimited));
        assert_eq!(classify_error("Overloaded, please retry later"), Some(FallbackReason::RateLimited));
        assert_eq!(classify_error("model_not_found: no such model 'nonexistent'"), Some(FallbackReason::UnknownModel));
        assert_eq!(classify_error("the connection was reset by the peer"), None);
    }

    #[test]
    fn a_signal_that_matches_nothing_never_triggers_a_fallback() {
        assert_eq!(classify_error("the build failed"), None);
        assert_eq!(classify_error(""), None);
    }

    #[test]
    fn cooldown_covers_exactly_five_minutes_from_when_it_started() {
        let started = Instant::now();
        let just_under = started + Duration::from_secs(299);
        let exactly_at = started + FALLBACK_COOLDOWN;
        let just_over = started + Duration::from_secs(301);
        assert!(in_cooldown(started, started, FALLBACK_COOLDOWN), "the instant it starts");
        assert!(in_cooldown(started, just_under, FALLBACK_COOLDOWN));
        assert!(!in_cooldown(started, exactly_at, FALLBACK_COOLDOWN), "the boundary itself has elapsed");
        assert!(!in_cooldown(started, just_over, FALLBACK_COOLDOWN));
    }

    #[test]
    fn a_repeated_probe_within_the_cooldown_does_not_reset_its_clock() {
        // Simulates two calls to `active_cooldown` against the same started
        // instant: the second probe, later, must see less time remaining, not
        // a clock that restarted because someone asked.
        let started = Instant::now();
        let first_probe = started + Duration::from_secs(10);
        let second_probe = started + Duration::from_secs(250);
        assert!(in_cooldown(started, first_probe, FALLBACK_COOLDOWN));
        assert!(in_cooldown(started, second_probe, FALLBACK_COOLDOWN));
        assert!(!in_cooldown(started, second_probe + Duration::from_secs(60), FALLBACK_COOLDOWN));
    }

    #[test]
    fn suggestions_stop_at_the_first_blank_line() {
        assert_eq!(trim_suggestion("finish this thought\n\nand then some unrelated text"), "finish this thought");
    }

    #[test]
    fn suggestions_are_capped_at_two_hundred_characters() {
        let long = "a".repeat(500);
        let trimmed = trim_suggestion(&long);
        assert_eq!(trimmed.chars().count(), MAX_SUGGESTION_CHARS);
    }

    #[test]
    fn trailing_whitespace_left_by_a_mid_cap_cut_is_trimmed() {
        let text = format!("{}   ", "a".repeat(50));
        assert_eq!(trim_suggestion(&text), "a".repeat(50));
    }

    #[test]
    fn the_capped_predicate_matches_the_char_limit_and_the_blank_line_stop() {
        assert!(!capped("short"));
        assert!(capped(&"a".repeat(MAX_SUGGESTION_CHARS)));
        assert!(capped("stop\n\nhere"));
    }

    #[test]
    fn opencode_completion_is_read_from_actual_wire_frames() {
        let mut buffer = TurnBuffer::new();
        let mut state = crate::agent::OpenCodeStreamState::default();
        buffer.observe(crate::agent::normalize_opencode_message_with_state(&serde_json::json!({"type":"message.updated", "properties":{"sessionID":"s", "info":{"id":"m", "role":"assistant"}}}), &mut state));
        buffer.observe(crate::agent::normalize_opencode_message_with_state(&serde_json::json!({
            "type":"message.part.updated", "properties":{"sessionID":"s", "part":{
                "id":"p", "messageID":"m", "type":"text", "text":" release notes", "time":{"start":1,"end":2}
            }}
        }), &mut state));
        assert_eq!(buffer.text, " release notes");
    }

    #[test]
    fn codex_deltas_are_replaced_by_final_text_without_duplicates() {
        let mut state = crate::agent::CodexStreamState::default();
        let mut buffer = TurnBuffer::new();
        for frame in [
            serde_json::json!({"method":"turn/started", "params":{"turn":{"id":"t"}}}),
            serde_json::json!({"method":"item/reasoning/textDelta", "params":{"itemId":"r", "delta":"secret thought"}}),
            serde_json::json!({"method":"item/agentMessage/delta", "params":{"itemId":"m", "delta":" release"}}),
            serde_json::json!({"method":"item/completed", "params":{"item":{"id":"m", "type":"agentMessage", "text":" release notes"}}}),
            serde_json::json!({"method":"turn/completed", "params":{"turn":{"status":"completed"}}}),
        ] { buffer.observe(crate::agent::normalize_codex_message_with_state(&frame, &mut state)); }
        assert_eq!(buffer.text, " release notes");
        assert!(buffer.done);
        assert!(buffer.error.is_none());
    }

    #[test]
    fn opencode_deltas_and_snapshots_are_deduplicated_and_idle_finishes_the_turn() {
        let mut state = crate::agent::OpenCodeStreamState::default();
        let mut buffer = TurnBuffer::new();
        for frame in [
            serde_json::json!({"type":"session.status", "properties":{"sessionID":"s", "status":{"type":"idle"}}}),
            serde_json::json!({"type":"session.status", "properties":{"sessionID":"s", "status":{"type":"busy"}}}),
            serde_json::json!({"type":"message.updated", "properties":{"sessionID":"s", "info":{"id":"m", "role":"assistant"}}}),
            serde_json::json!({"type":"message.part.updated", "properties":{"sessionID":"s", "part":{"id":"p", "messageID":"m", "type":"text", "text":"", "time":{"start":1}}}}),
            serde_json::json!({"type":"message.part.delta", "properties":{"sessionID":"s", "partID":"p", "messageID":"m", "field":"text", "delta":" release"}}),
            serde_json::json!({"type":"message.part.updated", "properties":{"sessionID":"s", "part":{"id":"p", "messageID":"m", "type":"text", "text":" release notes", "time":{"start":1,"end":2}}}}),
            serde_json::json!({"type":"session.status", "properties":{"sessionID":"s", "status":{"type":"idle"}}}),
        ] { buffer.observe(crate::agent::normalize_opencode_message_with_state(&frame, &mut state)); }
        assert_eq!(buffer.text, " release notes");
        assert!(buffer.done);
    }

    #[test]
    fn claude_completion_preserves_leading_space_and_ignores_user_and_thinking() {
        let mut state = crate::agent::ClaudeStreamState::default();
        let mut buffer = TurnBuffer::new();
        for frame in [
            serde_json::json!({"type":"user", "message":{"id":"u", "role":"user", "content":[{"type":"text", "text":"draft"}]}}),
            serde_json::json!({"type":"assistant", "message":{"id":"a", "role":"assistant", "content":[{"type":"thinking", "thinking":"thoughts"},{"type":"text", "text":" release notes"}]}}),
            serde_json::json!({"type":"result", "subtype":"success", "is_error":false, "result":" release notes"}),
        ] { buffer.observe(crate::agent::normalize_claude_message_with_state(&frame, &mut state)); }
        assert_eq!(buffer.text, " release notes");
        assert!(buffer.done);
    }

    #[test]
    fn failed_terminal_batches_keep_the_provider_error() {
        let mut buffer = TurnBuffer::new();
        let events = crate::agent::normalize_codex_message(&serde_json::json!({
            "method":"turn/completed", "params":{"turn":{"status":"failed", "error":{"message":"rate_limited"}}}
        }));
        buffer.observe(events);
        assert!(buffer.done);
        assert_eq!(buffer.error.as_deref(), Some("rate_limited"));
        let mut claude = TurnBuffer::new();
        claude.observe(crate::agent::normalize_claude_message(&serde_json::json!({"type":"result", "subtype":"error", "is_error":true, "result":"unauthorized"})));
        assert_eq!(claude.error.as_deref(), Some("unauthorized"));
        let mut opencode = TurnBuffer::new();
        opencode.observe(crate::agent::normalize_opencode_message_with_state(&serde_json::json!({"type":"session.error", "properties":{"sessionID":"s", "error":{"name":"APIError", "data":{"message":"unknown model"}}}}), &mut crate::agent::OpenCodeStreamState::default()));
        assert!(opencode.error.is_some());
    }

    struct CompletionRuntime {
        interrupted: Arc<std::sync::atomic::AtomicUsize>,
        stopped: Arc<std::sync::atomic::AtomicUsize>,
    }
    impl AdapterRuntime for CompletionRuntime {
        fn process_id(&self) -> u32 { 0 }
        fn provider_session_id(&self) -> &str { "completion-test" }
        fn current_turn(&self) -> Arc<Mutex<Option<String>>> { Arc::new(Mutex::new(None)) }
        fn send_turn(&self, _: &str) -> Result<(), BridgeError> { Ok(()) }
        fn interrupt(&self) -> Result<(), BridgeError> { self.interrupted.fetch_add(1, std::sync::atomic::Ordering::SeqCst); Ok(()) }
        fn respond(&self, _: Value, _: &str) -> Result<(), BridgeError> { Ok(()) }
        fn stop(&mut self, _: ShutdownReason) { self.stopped.fetch_add(1, std::sync::atomic::Ordering::SeqCst); }
    }
    struct CompletionAdapter {
        starts: Arc<std::sync::atomic::AtomicUsize>,
        interrupted: Arc<std::sync::atomic::AtomicUsize>,
        stopped: Arc<std::sync::atomic::AtomicUsize>,
    }
    impl crate::adapters::HarnessAdapter for CompletionAdapter {
        fn as_any(&self) -> &dyn std::any::Any { self }
        fn descriptor(&self) -> crate::model::AdapterDescriptor {
            crate::model::AdapterDescriptor {
                id: "completion-test".into(), label: "Completion test".into(), available: true,
                auth_state: crate::model::AuthState::Unknown, version: Some("test".into()),
                capabilities: vec!["messages".into()], sandbox_modes: vec![], unavailable_kind: None, unavailable_reason: None,
                models: vec![], default_model: None, model_catalog: crate::model::ModelCatalogDiagnostics::curated(),
            }
        }
        fn start(&self, _: StartRequest<'_>) -> Result<crate::adapters::StartedAdapter, BridgeError> {
            let turn = self.starts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let text = if turn == 0 { "a".repeat(MAX_SUGGESTION_CHARS + 1) } else { " fresh".into() };
            let frame = serde_json::json!({"type":"assistant", "message":{"id":"m", "role":"assistant", "content":[{"type":"text", "text":text}]}});
            let result = serde_json::json!({"type":"result", "subtype":"success", "result":text});
            Ok(crate::adapters::StartedAdapter {
                runtime: Box::new(CompletionRuntime { interrupted: self.interrupted.clone(), stopped: self.stopped.clone() }),
                reader: Box::new(std::io::Cursor::new(format!("{frame}\n{result}\n"))), startup_messages: vec![], skills_dropped: false,
            })
        }
        fn resume(&self, _: crate::adapters::ResumeRequest<'_>) -> Result<crate::adapters::StartedAdapter, BridgeError> { unreachable!() }
        fn supports_native_resume(&self) -> bool { false }
        fn normalize(&self, frame: &Value) -> Vec<NormalizedEvent> { crate::agent::normalize_claude_message(frame) }
    }

    #[test]
    fn capped_turn_recycles_the_runtime_before_the_next_draft() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let scratch = tempfile::tempdir().unwrap();
        let mut core = BridgeCore::for_tests(scratch.path());
        let starts = Arc::new(AtomicUsize::new(0));
        let interrupted = Arc::new(AtomicUsize::new(0));
        let stopped = Arc::new(AtomicUsize::new(0));
        let mut registry = crate::adapters::AdapterRegistry::empty();
        registry.register(Box::new(CompletionAdapter { starts: starts.clone(), interrupted: interrupted.clone(), stopped: stopped.clone() })).unwrap();
        core.adapter_registry = Arc::new(registry);
        let core = Arc::new(core);
        let engine = SuggestionEngine::new();
        assert_eq!(engine.complete(&core, "completion-test", "test", "first").unwrap(), "a".repeat(MAX_SUGGESTION_CHARS));
        assert!(engine.state.lock().unwrap().session.is_none());
        assert_eq!(interrupted.load(Ordering::SeqCst), 1);
        assert_eq!(stopped.load(Ordering::SeqCst), 1);
        assert_eq!(engine.complete(&core, "completion-test", "test", "second").unwrap(), " fresh");
        assert_eq!(starts.load(Ordering::SeqCst), 2);
        assert_eq!(engine.state.lock().unwrap().session.as_ref().unwrap().turns_used, 1);
    }

    #[test]
    fn reply_sized_limits_keep_paragraphs_and_cap_at_their_own_length() {
        let reply = TurnLimits { max_chars: 30, stop_at_blank_line: false, timeout: Duration::from_secs(20), cold_start: Duration::ZERO };
        assert_eq!(trim_by("Hi Tom,\n\nResent it today.", reply), "Hi Tom,\n\nResent it today.");
        assert!(!capped_by("Hi Tom,\n\nResent", reply), "a blank line does not end a reply");
        assert!(capped_by(&"b".repeat(30), reply));
        assert_eq!(trim_by(&"b".repeat(40), reply), "b".repeat(30));
    }

    /// What a warm session was started with: its instructions, whether it
    /// carried a toolless and ephemeral briefing, and its write mode.
    type Started = (String, Option<(bool, bool)>, Option<WriteMode>);

    struct InstructionsAdapter {
        id: &'static str,
        briefings: bool,
        seen: Arc<Mutex<Vec<Started>>>,
    }
    impl crate::adapters::HarnessAdapter for InstructionsAdapter {
        fn as_any(&self) -> &dyn std::any::Any { self }
        fn descriptor(&self) -> crate::model::AdapterDescriptor {
            crate::model::AdapterDescriptor {
                id: self.id.into(), label: "Instructions test".into(), available: true,
                auth_state: crate::model::AuthState::Unknown, version: Some("test".into()),
                capabilities: if self.briefings { vec!["messages".into(), "briefings".into()] } else { vec!["messages".into()] },
                sandbox_modes: vec![], unavailable_kind: None, unavailable_reason: None,
                models: vec![], default_model: None, model_catalog: crate::model::ModelCatalogDiagnostics::curated(),
            }
        }
        fn start(&self, request: StartRequest<'_>) -> Result<crate::adapters::StartedAdapter, BridgeError> {
            self.seen.lock().unwrap().push((
                request.instructions.unwrap_or_default().to_owned(),
                request.briefing.map(|policy| (policy.toolless(), policy.ephemeral())),
                request.write_mode,
            ));
            let frame = serde_json::json!({"type":"assistant", "message":{"id":"m", "role":"assistant", "content":[{"type":"text", "text":"ok"}]}});
            let result = serde_json::json!({"type":"result", "subtype":"success", "result":"ok"});
            Ok(crate::adapters::StartedAdapter {
                runtime: Box::new(CompletionRuntime { interrupted: Arc::default(), stopped: Arc::default() }),
                reader: Box::new(std::io::Cursor::new(format!("{frame}\n{result}\n"))), startup_messages: vec![], skills_dropped: false,
            })
        }
        fn resume(&self, _: crate::adapters::ResumeRequest<'_>) -> Result<crate::adapters::StartedAdapter, BridgeError> { unreachable!() }
        fn supports_native_resume(&self) -> bool { false }
        fn normalize(&self, frame: &Value) -> Vec<NormalizedEvent> { crate::agent::normalize_claude_message(frame) }
    }

    #[test]
    fn an_engine_starts_its_warm_session_with_its_own_profile() {
        let scratch = tempfile::tempdir().unwrap();
        let mut core = BridgeCore::for_tests(scratch.path());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let mut registry = crate::adapters::AdapterRegistry::empty();
        registry.register(Box::new(InstructionsAdapter { id: "instructions-test", briefings: true, seen: seen.clone() })).unwrap();
        core.adapter_registry = Arc::new(registry);
        let core = Arc::new(core);
        let profile = WarmProfile { label: "Everywhere", title: "Everywhere suggestions", instructions: "everywhere rules", max_turns: 3, private: true };
        let engine = SuggestionEngine::with_profile(profile);
        let (text, fallback) = engine
            .complete_with_fallback(&core, "instructions-test", "m", "draft", COMPOSER_LIMITS)
            .unwrap();
        assert_eq!((text.as_str(), fallback), ("ok", None));
        assert_eq!(
            seen.lock().unwrap().as_slice(),
            [("everywhere rules".to_owned(), None, Some(WriteMode::ReadOnly))],
            "a harness that cannot be held to no tools starts read-only"
        );
        let (label, title, kind): (String, String, String) = core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT label,title,kind FROM sessions", [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap();
        assert_eq!((label.as_str(), title.as_str()), ("Everywhere", "Everywhere suggestions"));
        assert_eq!(kind, SUGGESTION_SESSION_KIND, "hidden from every session list");
        engine.shutdown(&core);
        let status: String = core.db.lock().unwrap().query_row("SELECT status FROM sessions", [], |row| row.get(0)).unwrap();
        assert_eq!(status, "idle");
    }

    fn eventually<T>(mut probe: impl FnMut() -> Option<T>) -> T {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(found) = probe() {
                return found;
            }
            assert!(Instant::now() < deadline, "timed out");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn a_private_session_starts_its_replacement_before_it_is_needed() {
        let scratch = tempfile::tempdir().unwrap();
        let mut core = BridgeCore::for_tests(scratch.path());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let mut registry = crate::adapters::AdapterRegistry::empty();
        registry.register(Box::new(InstructionsAdapter { id: "claude", briefings: true, seen: seen.clone() })).unwrap();
        core.adapter_registry = Arc::new(registry);
        let core = Arc::new(core);
        let profile = WarmProfile { label: "Everywhere", title: "Everywhere suggestions", instructions: "everywhere rules", max_turns: 1, private: true };
        let engine = SuggestionEngine::with_profile(profile);
        engine.complete_with_fallback(&core, "claude", "m", "one", COMPOSER_LIMITS).unwrap();
        let standby = eventually(|| engine.state.lock().unwrap().standby.as_ref().map(|session| session.session_id.clone()));
        engine.complete_with_fallback(&core, "claude", "m", "two", COMPOSER_LIMITS).unwrap();
        assert_eq!(
            engine.state.lock().unwrap().session.as_ref().map(|session| session.session_id.clone()),
            Some(standby),
            "the recycle took the session started ahead"
        );
        engine.shutdown(&core);
        let settled = || {
            let state = engine.state.lock().unwrap();
            let working: i64 =
                core.db.lock().unwrap().query_row("SELECT count(*) FROM sessions WHERE status='working'", [], |row| row.get(0)).unwrap();
            (state.session.is_none() && state.standby.is_none() && working == 0).then_some(())
        };
        std::thread::sleep(Duration::from_millis(100));
        eventually(settled);

        // A profile that is not private never starts one ahead.
        let open = SuggestionEngine::with_profile(WarmProfile { max_turns: 1, private: false, ..COMPOSER_PROFILE });
        open.complete_with_fallback(&core, "claude", "m", "draft", COMPOSER_LIMITS).unwrap();
        std::thread::sleep(Duration::from_millis(100));
        assert!(open.state.lock().unwrap().standby.is_none());
        open.shutdown(&core);
    }

    #[test]
    fn a_private_profile_starts_claude_with_no_tools_and_no_transcript() {
        let scratch = tempfile::tempdir().unwrap();
        let mut core = BridgeCore::for_tests(scratch.path());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let mut registry = crate::adapters::AdapterRegistry::empty();
        registry.register(Box::new(InstructionsAdapter { id: "claude", briefings: true, seen: seen.clone() })).unwrap();
        core.adapter_registry = Arc::new(registry);
        let core = Arc::new(core);
        let private = WarmProfile { label: "Everywhere", title: "Everywhere suggestions", instructions: "everywhere rules", max_turns: 3, private: true };
        let engine = SuggestionEngine::with_profile(private);
        engine.complete_with_fallback(&core, "claude", "m", "draft", COMPOSER_LIMITS).unwrap();
        engine.shutdown(&core);
        let composer = SuggestionEngine::with_profile(COMPOSER_PROFILE);
        composer.complete_with_fallback(&core, "claude", "m", "draft", COMPOSER_LIMITS).unwrap();
        composer.shutdown(&core);
        let open = SuggestionEngine::with_profile(WarmProfile { private: false, ..COMPOSER_PROFILE });
        open.complete_with_fallback(&core, "claude", "m", "draft", COMPOSER_LIMITS).unwrap();
        open.shutdown(&core);
        let seen = seen.lock().unwrap();
        assert_eq!(seen[0].1, Some((true, true)), "toolless, and nothing written to the harness's transcript folder");
        assert_eq!(seen[0].2, None, "a toolless briefing carries its own authority");
        assert_eq!(seen[1].0, SUGGESTION_INSTRUCTIONS, "the composer starts with its own instructions");
        assert_eq!(seen[1].1, Some((true, true)), "the composer's session is private too");
        assert_eq!(seen[1].2, None);
        assert_eq!(seen[2].1, None, "a profile that is not private starts as a read-only coding session");
        let folders: Vec<String> = core
            .db
            .lock()
            .unwrap()
            .prepare("SELECT cwd FROM sessions ORDER BY rowid")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(folders[0].ends_with("warm-everywhere"), "a private session works in its profile's one folder: {}", folders[0]);
        assert!(folders[1].ends_with("warm-suggestions"), "the composer's sessions share one folder: {}", folders[1]);
        assert!(!folders[2].contains("warm-"), "a session that is not private keeps its own folder: {}", folders[2]);
        assert_eq!(seen[2].2, Some(WriteMode::ReadOnly));
        let policy = private_policy(&core, private, "claude").unwrap().unwrap();
        assert!(policy.limits().max_turns > i64::from(private.max_turns), "the recycle lands before the turn cap");

        let mut without = BridgeCore::for_tests(scratch.path());
        let mut registry = crate::adapters::AdapterRegistry::empty();
        registry.register(Box::new(InstructionsAdapter { id: "claude", briefings: false, seen: Arc::default() })).unwrap();
        without.adapter_registry = Arc::new(registry);
        assert!(
            private_policy(&without, private, "claude").unwrap().is_none(),
            "a Claude that cannot run briefings still starts, read-only"
        );
    }

    #[test]
    #[ignore = "requires an authenticated OpenCode model; set BRIDGE_SUGGESTION_LIVE_MODEL"]
    fn live_inline_opencode_completion_uses_the_tool_denied_session() {
        let model = std::env::var("BRIDGE_SUGGESTION_LIVE_MODEL").expect("set BRIDGE_SUGGESTION_LIVE_MODEL");
        let scratch = tempfile::tempdir().unwrap();
        let mut core = BridgeCore::for_tests(scratch.path());
        core.adapter_registry = Arc::new(crate::adapters::AdapterRegistry::built_in().unwrap());
        let core = Arc::new(core);
        let deadline = Instant::now() + Duration::from_secs(30);
        while !core.adapter_registry.descriptor("opencode").is_some_and(|adapter| adapter.available) {
            assert!(Instant::now() < deadline, "OpenCode discovery did not finish");
            std::thread::sleep(Duration::from_millis(100));
        }
        write_settings(&core.db.lock().unwrap(), &wire::SuggestionSettings { enabled: true, provider: "opencode".into(), model }).unwrap();
        let result = suggest_completion(&core, "Please write a brief release note explaining the composer fixes, including").unwrap();
        SuggestionEngine::drop_session(&core, &mut core.suggestion_engine.state.lock().unwrap(), ShutdownReason::Completed);
        if std::env::var_os("BRIDGE_SUGGESTION_EXPECT_FALLBACK").is_some() {
            assert!(result.used_fallback, "the exhausted OpenCode account should use the fallback");
            assert_eq!(result.fallback_reason, Some(wire::SuggestionFallbackReason::RateLimited));
        } else {
            assert!(!result.used_fallback, "the configured OpenCode model should serve the completion");
        }
        assert!(!result.suggestion.trim().is_empty(), "the provider returned no draft continuation");
        assert!(result.suggestion.chars().count() <= MAX_SUGGESTION_CHARS);
        println!("Live completion returned {} characters; fallback={}", result.suggestion.chars().count(), result.used_fallback);
    }

    #[test]
    fn opencode_account_limit_retry_triggers_the_rate_limited_fallback() {
        let message = serde_json::json!({"type":"session.status", "properties":{"sessionID":"s", "status":{
            "type":"retry", "message":"monthly usage limit reached", "action":{"reason":"account_rate_limit"}, "next":9999999999999_u64
        }}});
        let error = completion_retry_error(&message).unwrap();
        assert_eq!(classify_error(&error), Some(FallbackReason::RateLimited));
        assert_eq!(classify_error("monthly usage limit reached"), Some(FallbackReason::RateLimited));
        assert!(completion_retry_error(&serde_json::json!({"type":"session.status", "properties":{"status":{"type":"busy"}}})).is_none());
    }

    #[test]
    fn the_instructions_forbid_tool_use_and_cross_draft_memory() {
        let instructions = SUGGESTION_INSTRUCTIONS;
        assert!(instructions.contains("never use tools"));
        assert!(instructions.contains("brand-new, unrelated draft"));
        assert!(instructions.contains(NO_SUGGESTION), "the model is never told to send an empty reply");
        assert!(!instructions.contains("reply with nothing"));
    }

    #[test]
    fn the_composer_profile_is_private() {
        // Live: as a full coding session, 264 of 595 composer sessions ended
        // as failed in 30 days, and each start carried about 23,000 tokens.
        assert!(COMPOSER_PROFILE.private);
        assert_eq!(COMPOSER_LIMITS.cold_start, COLD_START_ALLOWANCE);
    }

    #[test]
    fn the_no_suggestion_reply_trims_to_empty() {
        for reply in ["<none>", " <none>\n", "<none>\n\nmore"] {
            assert_eq!(trim_suggestion(reply), "", "{reply:?}");
        }
        assert_eq!(trim_suggestion(" writes <none> when it has no idea"), " writes <none> when it has no idea");
        let reply = TurnLimits { max_chars: 600, stop_at_blank_line: false, timeout: Duration::from_secs(10), cold_start: Duration::ZERO };
        assert_eq!(trim_by("<none>", reply), "");
    }

    #[test]
    fn the_first_turn_of_a_session_gets_the_cold_start_allowance() {
        assert_eq!(COMPOSER_LIMITS.budget(0), TURN_TIMEOUT + COLD_START_ALLOWANCE);
        assert_eq!(COMPOSER_LIMITS.budget(1), TURN_TIMEOUT);
        assert_eq!(COMPOSER_LIMITS.budget(24), TURN_TIMEOUT);
        assert_eq!(COLD_START_ALLOWANCE, Duration::from_secs(12));
    }

    /// A reader that gives no frame until its sender goes, then ends.
    struct Silent(mpsc::Receiver<()>);
    impl std::io::Read for Silent {
        fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
            // An error from `recv` means that the sender went: end of stream.
            self.0.recv().ok();
            Ok(0)
        }
    }
    /// What its one session sends back: nothing at all, or a provider error.
    #[derive(Clone, Copy)]
    enum Reply { Silence, ProviderError }
    struct SlowAdapter {
        reply: Reply,
        hold: Mutex<Vec<mpsc::Sender<()>>>,
    }
    impl crate::adapters::HarnessAdapter for SlowAdapter {
        fn as_any(&self) -> &dyn std::any::Any { self }
        fn descriptor(&self) -> crate::model::AdapterDescriptor {
            crate::model::AdapterDescriptor {
                id: "slow-test".into(), label: "Slow test".into(), available: true,
                auth_state: crate::model::AuthState::Unknown, version: Some("test".into()),
                capabilities: vec!["messages".into()], sandbox_modes: vec![], unavailable_kind: None, unavailable_reason: None,
                models: vec![], default_model: None, model_catalog: crate::model::ModelCatalogDiagnostics::curated(),
            }
        }
        fn start(&self, _: StartRequest<'_>) -> Result<crate::adapters::StartedAdapter, BridgeError> {
            let counter = || Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let reader: Box<dyn BufRead + Send> = match self.reply {
                Reply::Silence => {
                    let (sender, receiver) = mpsc::channel();
                    self.hold.lock().unwrap().push(sender);
                    Box::new(std::io::BufReader::new(Silent(receiver)))
                }
                Reply::ProviderError => {
                    let result = serde_json::json!({"type":"result","subtype":"error_during_execution","is_error":true,"result":"API Error: 529 overloaded"});
                    Box::new(std::io::Cursor::new(format!("{result}\n")))
                }
            };
            Ok(crate::adapters::StartedAdapter {
                runtime: Box::new(CompletionRuntime { interrupted: counter(), stopped: counter() }),
                reader, startup_messages: vec![], skills_dropped: false,
            })
        }
        fn resume(&self, _: crate::adapters::ResumeRequest<'_>) -> Result<crate::adapters::StartedAdapter, BridgeError> { unreachable!() }
        fn supports_native_resume(&self) -> bool { false }
        fn normalize(&self, frame: &Value) -> Vec<NormalizedEvent> { crate::agent::normalize_claude_message(frame) }
    }

    fn settled_status(reply: Reply) -> (String, String) {
        let scratch = tempfile::tempdir().unwrap();
        let mut core = BridgeCore::for_tests(scratch.path());
        let mut registry = crate::adapters::AdapterRegistry::empty();
        registry.register(Box::new(SlowAdapter { reply, hold: Mutex::new(Vec::new()) })).unwrap();
        core.adapter_registry = Arc::new(registry);
        let core = Arc::new(core);
        let engine = SuggestionEngine::new();
        let limits = TurnLimits { max_chars: 200, stop_at_blank_line: true, timeout: Duration::from_millis(300), cold_start: Duration::from_millis(200) };
        let error = engine.complete_with(&core, "slow-test", "m", "draft", limits).unwrap_err().to_string();
        assert!(engine.state.lock().unwrap().session.is_none(), "the session is stopped either way");
        let status: String = core.db.lock().unwrap().query_row("SELECT status FROM sessions", [], |row| row.get(0)).unwrap();
        (status, error)
    }

    #[test]
    fn a_timed_out_turn_settles_the_session_as_interrupted_not_failed() {
        let (status, error) = settled_status(Reply::Silence);
        assert_eq!(status, "interrupted");
        assert!(error.contains("did not respond"), "{error}");
    }

    #[test]
    fn a_provider_error_settles_the_session_as_failed() {
        let (status, error) = settled_status(Reply::ProviderError);
        assert_eq!(status, "failed");
        assert!(error.contains("529"), "{error}");
    }
}
