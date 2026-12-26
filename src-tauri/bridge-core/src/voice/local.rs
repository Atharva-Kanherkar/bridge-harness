//! Harness-independent streaming service. No database, adapter, credentials,
//! model download, or microphone access lives at this boundary.
use super::{
    capability, decode_audio, start_result, IDLE_LIMIT, MAX_SESSION_BYTES, RELEASE_WAIT,
    SAMPLE_RATE, TAKE_LIMIT,
};
use crate::{
    diagnostics,
    events::{CoreEvent, EventBus},
    BridgeError,
};
use bridge_protocol::messages as wire;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, Mutex, MutexGuard, PoisonError,
};
use std::time::{Duration, Instant};
use uuid::Uuid;

/// A panic elsewhere must not end dictation until the app restarts.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Deliberately bounded/sanitized: engine diagnostics may contain private text.
#[derive(Debug, Clone, Copy)]
pub enum EngineFailure {
    Unavailable,
    Inference,
}

pub trait VoiceStream: Send {
    /// A complete provisional hypothesis; it may revise earlier words.
    fn append(&mut self, pcm: &[i16]) -> Result<Option<String>, EngineFailure>;
    /// Finalize exactly once, including any trailing speech. Drop cancels.
    fn finish(&mut self) -> Result<String, EngineFailure>;
}

pub trait VoiceProvider: Send + Sync {
    /// This is metadata only: never download or load a model during a probe.
    fn supported_locales(&self) -> Vec<String>;
    /// Optional catalog model identifier backed by this provider.
    fn model_id(&self) -> Option<&str> {
        None
    }
    /// Optional language hint configured on this provider.
    fn language_hint(&self) -> Option<&str> {
        None
    }
    /// Release any resident warm helper process immediately (e.g. on switching to cloud).
    fn release_warm(&self) {}
    /// Pre-load the local engine in the background so the first take skips model load.
    fn prewarm(&self) {}
    /// Implementations must observe cancellation; a native helper must be
    /// killed/reaped before this stream is dropped. Busy ownership remains
    /// held until the worker actually returns, even after client cancellation.
    fn start(&self, cancelled: Arc<AtomicBool>) -> Result<Box<dyn VoiceStream>, EngineFailure>;
}

#[derive(Clone, Copy)]
struct Limits {
    startup: Duration,
    rpc: Duration,
    finish: Duration,
    lifetime: Duration,
    idle: Duration,
    release: Duration,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            startup: Duration::from_secs(30),
            // Both leave room for one engine restart and replay, and both
            // stay under the window's own limits (45 s and 70 s).
            rpc: Duration::from_secs(40),
            finish: Duration::from_secs(60),
            lifetime: TAKE_LIMIT,
            idle: IDLE_LIMIT,
            release: RELEASE_WAIT,
        }
    }
}

enum Command {
    Append {
        sequence: u32,
        pcm: Vec<i16>,
        reply: mpsc::Sender<Result<(), &'static str>>,
    },
    Finish {
        reply: mpsc::Sender<Result<(), &'static str>>,
    },
    Cancel,
}

struct Active {
    id: String,
    cancelled: Arc<AtomicBool>,
    commands: mpsc::SyncSender<Command>,
}

pub struct LocalVoiceService {
    provider: Arc<Mutex<Option<Arc<dyn VoiceProvider>>>>,
    active: Arc<Mutex<Option<Active>>>,
    limits: Limits,
}

impl Default for LocalVoiceService {
    fn default() -> Self {
        Self::new(None)
    }
}

fn invalid(message: &str) -> BridgeError {
    BridgeError::Invalid(message.into())
}

impl LocalVoiceService {
    pub fn new(provider: Option<Arc<dyn VoiceProvider>>) -> Self {
        Self {
            provider: Arc::new(Mutex::new(provider)),
            active: Arc::new(Mutex::new(None)),
            limits: Limits::default(),
        }
    }

    pub fn capability(&self) -> wire::VoiceProviderCapability {
        let provider = lock(&self.provider).clone();
        let (state, reason) = if provider.is_some() {
            (wire::VoiceAvailability::Ready, None)
        } else {
            (
                wire::VoiceAvailability::NeedsSetup,
                Some(
                    "Local dictation is not installed. Engine and model setup are still required."
                        .into(),
                ),
            )
        };
        let mut result = capability(wire::VoiceProviderId::Local, state, reason);
        result.supported_locales = lock(&self.provider)
            .as_ref()
            .map(|p| p.supported_locales())
            .unwrap_or_default();
        result
    }

    pub fn set_provider(&self, provider: Option<Arc<dyn VoiceProvider>>) {
        *lock(&self.provider) = provider;
    }

    pub fn active_model_id(&self) -> Option<String> {
        lock(&self.provider)
            .as_ref()
            .and_then(|p| p.model_id().map(ToOwned::to_owned))
    }

    pub fn active_language_hint(&self) -> Option<String> {
        lock(&self.provider)
            .as_ref()
            .and_then(|p| p.language_hint().map(ToOwned::to_owned))
    }

    pub fn release_warm(&self) {
        if let Some(provider) = lock(&self.provider).clone() {
            provider.release_warm();
        }
    }

    pub fn prewarm(&self) {
        if lock(&self.active).is_some() {
            return;
        }
        if let Some(provider) = lock(&self.provider).clone() {
            provider.prewarm();
        }
    }

    pub fn is_busy(&self) -> bool {
        lock(&self.active).is_some()
    }

    pub fn contains(&self, id: &str) -> bool {
        lock(&self.active)
            .as_ref()
            .is_some_and(|take| take.id == id)
    }

    pub fn start(
        &self,
        params: wire::VoiceStartParams,
        events: EventBus,
    ) -> Result<wire::VoiceStartResult, BridgeError> {
        let provider = lock(&self.provider)
            .clone()
            .ok_or_else(|| invalid("Local dictation needs engine and model setup"))?;
        let id = Uuid::new_v4().to_string();
        // Bounded even for concurrent/misbehaving clients: two queued PCM chunks.
        let (commands, incoming) = mpsc::sync_channel(2);
        let (ready, readiness) = mpsc::channel();
        let cancelled = Arc::new(AtomicBool::new(false));
        // The previous take's helper may still be exiting right after its
        // closing event; wait briefly for it instead of failing the next press.
        let release_deadline = Instant::now() + self.limits.release;
        let mut commands = Some(commands);
        loop {
            let mut active = lock(&self.active);
            if active.is_none() {
                *active = Some(Active {
                    id: id.clone(),
                    cancelled: cancelled.clone(),
                    commands: commands.take().expect("registered once"),
                });
                break;
            }
            drop(active);
            if Instant::now() >= release_deadline {
                return Err(invalid(
                    "A dictation is active or still releasing its engine",
                ));
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        let worker = Worker {
            id: id.clone(),
            params: params.clone(),
            cancelled: cancelled.clone(),
            events: events.clone(),
            active: self.active.clone(),
            lifetime: self.limits.lifetime,
            idle: self.limits.idle,
        };
        // The guard is dropped after the stream, including an unwinding worker.
        let launch = std::thread::Builder::new()
            .name("bridge-dictation".into())
            .spawn(move || {
                let _ = worker.run(provider, incoming, ready);
            });
        if launch.is_err() {
            // Builder drops its closure (and Worker guard) on spawn failure.
            return Err(invalid("Could not start the local dictation worker"));
        }
        // Admission returns the opaque ID immediately. The separate Started
        // event means model readiness; clients can cancel the admitted lease
        // while the helper is still loading, without a new protocol field.
        let timeout_id = id.clone();
        let timeout_params = params.clone();
        let active = self.active.clone();
        let startup = self.limits.startup;
        let watchdog = std::thread::Builder::new()
            .name("bridge-dictation-startup".into())
            .spawn(move || {
                if !matches!(
                    readiness.recv_timeout(startup),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ) {
                    return;
                }
                let active = lock(&active);
                if let Some(take) = active
                    .as_ref()
                    .filter(|take| take.id == timeout_id && !cancelled.load(Ordering::Acquire))
                {
                    events.publish(CoreEvent::VoiceTranscript(wire::VoiceTranscriptEvent {
                        voice_session_id: timeout_id,
                        owner_key: timeout_params.owner_key,
                        session_id: timeout_params.session_id,
                        provider: wire::VoiceProviderId::Local,
                        kind: wire::VoiceTranscriptKind::Error,
                        text: None,
                        error: Some("Local dictation did not become ready in time".into()),
                    }));
                    cancelled.store(true, Ordering::Release);
                    let _ = take.commands.try_send(Command::Cancel);
                }
            });
        if watchdog.is_err() {
            self.cancel(&id);
            return Err(invalid("Could not supervise local dictation startup"));
        }
        Ok(start_result(id, params))
    }

    fn request(
        &self,
        id: &str,
        command: Command,
        reply: mpsc::Receiver<Result<(), &'static str>>,
        timeout: Duration,
    ) -> Result<(), BridgeError> {
        let commands = {
            let active = lock(&self.active);
            let take = active
                .as_ref()
                .filter(|take| take.id == id && !take.cancelled.load(Ordering::Acquire))
                .ok_or_else(|| invalid("Voice session is no longer active"))?;
            take.commands.clone()
        };
        if commands.try_send(command).is_err() {
            self.cancel(id);
            return Err(invalid("Local dictation input queue is full or closed"));
        }
        match reply.recv_timeout(timeout) {
            Ok(result) => result.map_err(invalid),
            Err(_) => {
                self.cancel(id);
                Err(invalid("Local dictation operation timed out"))
            }
        }
    }

    pub fn append(&self, params: wire::VoiceAppendParams) -> Result<(), BridgeError> {
        let bytes = decode_audio(&params)?;
        let pcm = bytes
            .chunks_exact(2)
            .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        let (reply, received) = mpsc::channel();
        self.request(
            &params.voice_session_id,
            Command::Append {
                sequence: params.sequence,
                pcm,
                reply,
            },
            received,
            self.limits.rpc,
        )
    }

    pub fn stop(&self, id: &str) -> Result<(), BridgeError> {
        let (reply, received) = mpsc::channel();
        self.request(id, Command::Finish { reply }, received, self.limits.finish)
    }

    pub fn cancel(&self, id: &str) {
        let active = lock(&self.active);
        if let Some(take) = active.as_ref().filter(|take| take.id == id) {
            take.cancelled.store(true, Ordering::Release);
            let _ = take.commands.try_send(Command::Cancel);
        }
    }
}

impl Drop for LocalVoiceService {
    fn drop(&mut self) {
        if let Some(take) = lock(&self.active).as_ref() {
            take.cancelled.store(true, Ordering::Release);
            let _ = take.commands.try_send(Command::Cancel);
        }
    }
}

struct Worker {
    id: String,
    params: wire::VoiceStartParams,
    cancelled: Arc<AtomicBool>,
    events: EventBus,
    active: Arc<Mutex<Option<Active>>>,
    lifetime: Duration,
    idle: Duration,
}

/// The loaded engine plus the audio it was given, so a helper that crashes or
/// hangs costs a short pause instead of everything said so far.
struct Engine {
    provider: Arc<dyn VoiceProvider>,
    cancelled: Arc<AtomicBool>,
    stream: Option<Box<dyn VoiceStream>>,
    /// Bounded by the session limit the worker checks before each append.
    heard: Vec<i16>,
    restarted: bool,
}

impl Engine {
    fn start(
        provider: Arc<dyn VoiceProvider>,
        cancelled: Arc<AtomicBool>,
    ) -> Result<Self, EngineFailure> {
        let stream = provider.start(cancelled.clone())?;
        Ok(Self {
            provider,
            cancelled,
            stream: Some(stream),
            heard: Vec::new(),
            restarted: false,
        })
    }

    fn append(&mut self, pcm: &[i16]) -> Result<Option<String>, EngineFailure> {
        self.heard.extend_from_slice(pcm);
        match self.stream()?.append(pcm) {
            Ok(partial) => Ok(partial),
            Err(failure) => self.restart(failure),
        }
    }

    fn finish(&mut self) -> Result<String, EngineFailure> {
        match self.stream()?.finish() {
            Ok(text) => Ok(text),
            Err(failure) => {
                self.restart(failure)?;
                self.stream()?.finish()
            }
        }
    }

    fn stream(&mut self) -> Result<&mut Box<dyn VoiceStream>, EngineFailure> {
        self.stream.as_mut().ok_or(EngineFailure::Unavailable)
    }

    /// Replace a failed engine once and replay the take into the new one.
    fn restart(&mut self, failure: EngineFailure) -> Result<Option<String>, EngineFailure> {
        // Drop first: the old helper is killed and reaped before another
        // process loads the same model.
        self.stream = None;
        if self.restarted || self.cancelled.load(Ordering::Acquire) {
            return Err(failure);
        }
        self.restarted = true;
        diagnostics::record(&format!(
            "local dictation: engine failed ({failure:?}); restarting it and replaying {} s of audio",
            self.heard.len() / SAMPLE_RATE as usize
        ));
        let mut stream = self.provider.start(self.cancelled.clone())?;
        let mut partial = None;
        for second in self.heard.chunks(SAMPLE_RATE as usize) {
            partial = stream.append(second)?.or(partial);
        }
        self.stream = Some(stream);
        Ok(partial)
    }
}

impl Worker {
    fn check_live(&self, deadline: Instant) -> Result<(), &'static str> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err("Local dictation was cancelled");
        }
        if Instant::now() >= deadline {
            self.error("Local dictation reached its time limit");
            return Err("Local dictation reached its time limit");
        }
        Ok(())
    }

    fn emit(&self, kind: wire::VoiceTranscriptKind, text: Option<String>, error: Option<String>) {
        // Serialize emission with cancellation. Never relabel an old result
        // with a replacement take's ID, even when its owner is unchanged.
        let active = lock(&self.active);
        if self.cancelled.load(Ordering::Acquire)
            || !active.as_ref().is_some_and(|take| take.id == self.id)
        {
            return;
        }
        self.events
            .publish(CoreEvent::VoiceTranscript(wire::VoiceTranscriptEvent {
                voice_session_id: self.id.clone(),
                owner_key: self.params.owner_key.clone(),
                session_id: self.params.session_id.clone(),
                provider: wire::VoiceProviderId::Local,
                kind,
                text,
                error,
            }));
    }

    fn error(&self, message: &str) {
        self.emit(wire::VoiceTranscriptKind::Error, None, Some(message.into()));
    }

    fn run(
        &self,
        provider: Arc<dyn VoiceProvider>,
        commands: mpsc::Receiver<Command>,
        ready: mpsc::Sender<Result<(), &'static str>>,
    ) -> Result<(), ()> {
        let mut engine = match Engine::start(provider, self.cancelled.clone()) {
            Ok(engine) => engine,
            Err(_) => {
                self.error("Local dictation engine could not load");
                let _ = ready.send(Err("Local dictation engine could not load"));
                return Err(());
            }
        };
        // The take's own time starts once the model is loaded.
        let deadline = Instant::now() + self.lifetime;
        if let Err(message) = self.check_live(deadline) {
            let _ = ready.send(Err(message));
            return Err(());
        }
        self.emit(wire::VoiceTranscriptKind::Started, None, None);
        if ready.send(Ok(())).is_err() {
            return Ok(());
        }
        let mut sequence = 0;
        let mut total_bytes = 0usize;
        loop {
            if self.cancelled.load(Ordering::Acquire) {
                return Ok(());
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                self.error("Local dictation reached its time limit");
                return Err(());
            };
            let command = match commands.recv_timeout(remaining.min(self.idle)) {
                Ok(command) => command,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    self.error(if remaining <= self.idle {
                        "Local dictation reached its time limit"
                    } else {
                        "Local dictation stopped because no more audio arrived"
                    });
                    return Err(());
                }
                Err(_) => return Ok(()),
            };
            if self.cancelled.load(Ordering::Acquire) {
                return Ok(());
            }
            match command {
                Command::Cancel => return Ok(()),
                Command::Append {
                    sequence: received,
                    pcm,
                    reply,
                } => {
                    if received != sequence {
                        let _ = reply.send(Err("Voice chunk sequence is out of order"));
                        continue;
                    }
                    if total_bytes + pcm.len() * 2 > MAX_SESSION_BYTES as usize {
                        self.error("Voice session exceeds the negotiated limit");
                        let _ = reply.send(Err("Voice session exceeds the negotiated limit"));
                        return Err(());
                    }
                    match engine.append(&pcm) {
                        Ok(partial) => {
                            if let Err(message) = self.check_live(deadline) {
                                let _ = reply.send(Err(message));
                                return Err(());
                            }
                            total_bytes += pcm.len() * 2;
                            sequence += 1;
                            if let Some(text) = partial {
                                if text.len() > 64_000 {
                                    self.error("Local dictation transcript exceeded its limit");
                                    let _ = reply
                                        .send(Err("Local dictation transcript exceeded its limit"));
                                    return Err(());
                                }
                                self.emit(wire::VoiceTranscriptKind::Partial, Some(text), None);
                            }
                            let _ = reply.send(Ok(()));
                        }
                        Err(_) => {
                            self.error("Local dictation inference failed");
                            let _ = reply.send(Err("Local dictation inference failed"));
                            return Err(());
                        }
                    }
                }
                Command::Finish { reply } => match engine.finish() {
                    Ok(text) if text.len() <= 64_000 => {
                        // Finished speech is delivered even past the deadline.
                        // Cancellation is checked by every emit.
                        self.emit(wire::VoiceTranscriptKind::Final, Some(text), None);
                        self.emit(wire::VoiceTranscriptKind::Closed, None, None);
                        let _ = reply.send(Ok(()));
                        return Ok(());
                    }
                    _ => {
                        self.error("Local dictation could not finalize");
                        let _ = reply.send(Err("Local dictation could not finalize"));
                        return Err(());
                    }
                },
            }
        }
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
        let mut active = lock(&self.active);
        if active.as_ref().is_some_and(|take| take.id == self.id) {
            *active = None;
        }
    }
}

#[cfg(test)]
mod tests;
