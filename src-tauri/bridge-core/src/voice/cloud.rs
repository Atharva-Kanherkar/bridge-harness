//! Cloud speech-to-text providers using the user's own API keys.
//!
//! - Real-time WebSocket streaming: Deepgram (`nova-3`, `nova-2`) and Soniox (`stt-rt-v4`, `stt-rt-preview`)
//! - Fast REST multipart upload: Groq, OpenAI, ElevenLabs, Mistral

use super::{
    capability, catalog, config::VoiceConfigStore, decode_audio, start_result, CHANNELS,
    IDLE_LIMIT, MAX_SESSION_BYTES, SAMPLE_RATE, TAKE_LIMIT,
};
use crate::{
    events::{CoreEvent, EventBus},
    BridgeError,
};
use bridge_protocol::messages as wire;
use reqwest::blocking::multipart::{Form, Part};
use std::{
    io::ErrorKind,
    net::{TcpStream, ToSocketAddrs},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex, MutexGuard, PoisonError,
    },
    time::{Duration, Instant},
};
use tungstenite::{
    client::IntoClientRequest,
    http::{HeaderValue, Request},
    stream::MaybeTlsStream,
    Message, WebSocket,
};
use uuid::Uuid;
use zeroize::Zeroizing;

const WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(6);
/// Two uploads plus the pause between them stay under the window's 70 s wait.
const REST_HTTP_TIMEOUT: Duration = Duration::from_secs(25);
const REST_RETRY_PAUSE: Duration = Duration::from_millis(500);
const DEEPGRAM: &str = "Deepgram";
const SONIOX: &str = "Soniox";

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

enum CloudCommand {
    Append {
        sequence: u32,
        pcm_bytes: Vec<u8>,
        reply: mpsc::Sender<Result<(), String>>,
    },
    Finish {
        reply: mpsc::Sender<Result<(), String>>,
    },
    Cancel,
}

struct ActiveCloud {
    id: String,
    cancelled: Arc<AtomicBool>,
    commands: mpsc::SyncSender<CloudCommand>,
}

#[derive(Clone, Copy)]
struct Limits {
    lifetime: Duration,
    idle: Duration,
    /// How long a streaming provider may take to send the last words.
    finalize: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            lifetime: TAKE_LIMIT,
            idle: IDLE_LIMIT,
            finalize: Duration::from_secs(15),
        }
    }
}

#[derive(Default)]
pub struct CloudVoiceService {
    active: Arc<Mutex<Option<ActiveCloud>>>,
    limits: Limits,
}

impl CloudVoiceService {
    pub fn capability(&self, config: &VoiceConfigStore) -> wire::VoiceProviderCapability {
        let cfg = config.get();
        let has_key = config.has_cloud_api_key(cfg.cloud_provider);
        let provider_spec = catalog::find_cloud_provider(cfg.cloud_provider);
        let (state, reason) = if has_key {
            (wire::VoiceAvailability::Ready, None)
        } else {
            (
                wire::VoiceAvailability::NeedsSetup,
                Some(format!(
                    "Add a {} API key in Voice settings to use cloud dictation.",
                    provider_spec.name
                )),
            )
        };
        let mut cap = capability(wire::VoiceProviderId::Cloud, state, reason);
        cap.supported_locales = vec!["auto".into(), "en".into()];
        cap
    }

    pub fn is_busy(&self) -> bool {
        lock_unpoisoned(&self.active).is_some()
    }

    pub fn contains(&self, id: &str) -> bool {
        lock_unpoisoned(&self.active)
            .as_ref()
            .is_some_and(|take| take.id == id)
    }

    pub fn start(
        &self,
        params: wire::VoiceStartParams,
        config: &VoiceConfigStore,
        events: EventBus,
    ) -> Result<wire::VoiceStartResult, BridgeError> {
        let cfg = config.get();
        let provider = cfg.cloud_provider;
        let model_id = cfg.cloud_model_id;
        let language = params
            .language
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(cfg.language);
        let provider_spec = catalog::find_cloud_provider(provider);
        let api_key = config.read_cloud_api_key(provider)?.ok_or_else(|| {
            BridgeError::Invalid(format!(
                "Add a {} API key in Voice settings first",
                provider_spec.name
            ))
        })?;
        self.start_with_endpoint(params, provider, model_id, language, api_key, events, None)
    }

    #[allow(clippy::too_many_arguments)]
    fn start_with_endpoint(
        &self,
        params: wire::VoiceStartParams,
        provider: wire::VoiceCloudProviderId,
        model_id: String,
        language: String,
        api_key: Zeroizing<String>,
        events: EventBus,
        endpoint_override: Option<String>,
    ) -> Result<wire::VoiceStartResult, BridgeError> {
        let id = Uuid::new_v4().to_string();
        let (commands, incoming) = mpsc::sync_channel(4);
        let cancelled = Arc::new(AtomicBool::new(false));
        {
            let mut active = lock_unpoisoned(&self.active);
            if active.is_some() {
                return Err(BridgeError::Invalid(
                    "A cloud dictation session is already active".into(),
                ));
            }
            *active = Some(ActiveCloud {
                id: id.clone(),
                cancelled: cancelled.clone(),
                commands,
            });
        }

        let worker = CloudWorker {
            id: id.clone(),
            params: params.clone(),
            cloud_provider: provider,
            model_id,
            language,
            api_key,
            endpoint_override,
            cancelled,
            events,
            active: self.active.clone(),
            deadline: Instant::now() + self.limits.lifetime,
            limits: self.limits,
        };
        if std::thread::Builder::new()
            .name("bridge-cloud-dictation".into())
            .spawn(move || worker.run(incoming))
            .is_err()
        {
            return Err(BridgeError::Invalid(
                "Could not start the cloud dictation worker".into(),
            ));
        }

        Ok(start_result(id, params))
    }

    pub fn append(&self, params: wire::VoiceAppendParams) -> Result<(), BridgeError> {
        let pcm_bytes = decode_audio(&params)?;
        let (reply, received) = mpsc::channel();
        self.request(
            &params.voice_session_id,
            CloudCommand::Append {
                sequence: params.sequence,
                pcm_bytes,
                reply,
            },
            received,
            Duration::from_secs(15),
        )
    }

    pub fn stop(&self, id: &str) -> Result<(), BridgeError> {
        let (reply, received) = mpsc::channel();
        self.request(
            id,
            CloudCommand::Finish { reply },
            received,
            Duration::from_secs(10),
        )
    }

    pub fn cancel(&self, id: &str) {
        // Release the active slot immediately so a stalled TCP connect or slow
        // REST upload cannot block new local or cloud dictation takes.
        let mut active = lock_unpoisoned(&self.active);
        if active.as_ref().is_some_and(|take| take.id == id) {
            if let Some(take) = active.take() {
                take.cancelled.store(true, Ordering::Release);
                drop(take.commands.try_send(CloudCommand::Cancel));
            }
        }
    }

    #[cfg(test)]
    pub(super) fn occupy_for_tests(&self) {
        *lock_unpoisoned(&self.active) = Some(ActiveCloud {
            id: "occupied".into(),
            cancelled: Arc::new(AtomicBool::new(false)),
            commands: mpsc::sync_channel(1).0,
        });
    }

    fn request(
        &self,
        id: &str,
        command: CloudCommand,
        reply: mpsc::Receiver<Result<(), String>>,
        timeout: Duration,
    ) -> Result<(), BridgeError> {
        let commands = {
            let active = lock_unpoisoned(&self.active);
            let take = active
                .as_ref()
                .filter(|take| take.id == id && !take.cancelled.load(Ordering::Acquire))
                .ok_or_else(|| BridgeError::Invalid("Voice session is no longer active".into()))?;
            take.commands.clone()
        };
        if commands.try_send(command).is_err() {
            self.cancel(id);
            return Err(BridgeError::Invalid(
                "Cloud dictation queue is full or closed".into(),
            ));
        }
        match reply.recv_timeout(timeout) {
            Ok(Ok(())) => Ok(()),
            Ok(Err(msg)) => Err(BridgeError::Invalid(msg)),
            Err(_) => {
                self.cancel(id);
                Err(BridgeError::Invalid(
                    "Cloud dictation operation timed out".into(),
                ))
            }
        }
    }
}

struct CloudWorker {
    id: String,
    params: wire::VoiceStartParams,
    cloud_provider: wire::VoiceCloudProviderId,
    model_id: String,
    language: String,
    api_key: Zeroizing<String>,
    endpoint_override: Option<String>,
    cancelled: Arc<AtomicBool>,
    events: EventBus,
    active: Arc<Mutex<Option<ActiveCloud>>>,
    deadline: Instant,
    limits: Limits,
}

impl Drop for CloudWorker {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
        let mut active = lock_unpoisoned(&self.active);
        if active.as_ref().is_some_and(|take| take.id == self.id) {
            *active = None;
        }
    }
}

impl CloudWorker {
    fn emit(&self, kind: wire::VoiceTranscriptKind, text: Option<String>, error: Option<String>) {
        let active = lock_unpoisoned(&self.active);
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
                provider: wire::VoiceProviderId::Cloud,
                kind,
                text,
                error,
            }));
    }

    fn emit_error(&self, msg: String) {
        self.emit(wire::VoiceTranscriptKind::Error, None, Some(msg));
    }

    /// Report why a take has to end on its own, if it does. Ending without an
    /// event would leave the window recording into nothing.
    fn expired(&self, last_audio: Instant) -> bool {
        let reason = if Instant::now() >= self.deadline {
            "Cloud dictation reached its time limit"
        } else if last_audio.elapsed() >= self.limits.idle {
            "Cloud dictation stopped because no more audio arrived"
        } else {
            return false;
        };
        self.emit_error(reason.into());
        true
    }

    /// Present the transcript as final only when the provider said it was done.
    fn deliver(&self, provider: &str, text: String, outcome: Result<(), String>) {
        match outcome {
            Ok(()) => {
                self.emit(wire::VoiceTranscriptKind::Final, Some(text), None);
                self.emit(wire::VoiceTranscriptKind::Closed, None, None);
            }
            Err(reason) => self.emit_error(format!(
                "{provider} did not finish the transcript, so the last words may be missing ({reason})"
            )),
        }
    }

    fn run(self, commands: mpsc::Receiver<CloudCommand>) {
        match self.cloud_provider {
            wire::VoiceCloudProviderId::Deepgram => self.run_deepgram_ws(commands),
            wire::VoiceCloudProviderId::Soniox => self.run_soniox_ws(commands),
            wire::VoiceCloudProviderId::Groq
            | wire::VoiceCloudProviderId::Openai
            | wire::VoiceCloudProviderId::Elevenlabs
            | wire::VoiceCloudProviderId::Mistral => self.run_rest(commands),
        }
    }

    fn run_deepgram_ws(&self, commands: mpsc::Receiver<CloudCommand>) {
        let Some(mut ws) = self.connect_deepgram() else {
            return;
        };
        set_ws_read_timeout(&ws, Some(Duration::from_millis(15)));
        self.emit(wire::VoiceTranscriptKind::Started, None, None);

        let mut committed = String::new();
        let mut latest_interim = String::new();
        let mut sequence = 0u32;
        let mut total_bytes = 0usize;
        let mut last_audio = Instant::now();

        loop {
            if self.cancelled.load(Ordering::Acquire) || self.expired(last_audio) {
                drop(ws.close(None));
                return;
            }
            if let Err(err) =
                drain_deepgram_messages(&mut ws, &mut committed, &mut latest_interim, |text| {
                    self.emit(wire::VoiceTranscriptKind::Partial, Some(text), None);
                })
            {
                self.emit_error(err);
                return;
            }

            match commands.recv_timeout(Duration::from_millis(20)) {
                Ok(CloudCommand::Cancel) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    drop(ws.close(None));
                    return;
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Ok(CloudCommand::Append {
                    sequence: received,
                    pcm_bytes,
                    reply,
                }) => {
                    last_audio = Instant::now();
                    if !self.handle_deepgram_append(
                        &mut ws,
                        &mut sequence,
                        &mut total_bytes,
                        received,
                        pcm_bytes,
                        &mut committed,
                        &mut latest_interim,
                        reply,
                    ) {
                        return;
                    }
                }
                Ok(CloudCommand::Finish { reply }) => {
                    self.finish_deepgram_ws(&mut ws, &mut committed, &mut latest_interim, reply);
                    return;
                }
            }
        }
    }

    fn connect_deepgram(&self) -> Option<WebSocket<MaybeTlsStream<TcpStream>>> {
        let url = self
            .endpoint_override
            .clone()
            .unwrap_or_else(|| deepgram_ws_url(&self.model_id, &self.language));
        let mut req = match url.into_client_request() {
            Ok(req) => req,
            Err(err) => {
                self.emit_error(format!("Invalid Deepgram URL: {err}"));
                return None;
            }
        };
        let auth = format!("Token {}", self.api_key.as_str());
        if let Ok(val) = HeaderValue::from_str(&auth) {
            req.headers_mut().insert("Authorization", val);
        }
        match connect_ws_with_timeout(req, WS_CONNECT_TIMEOUT) {
            Ok(ws) => Some(ws),
            Err(err) => {
                self.emit_error(format!("Deepgram connection failed: {err}"));
                None
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_deepgram_append(
        &self,
        ws: &mut WebSocket<MaybeTlsStream<TcpStream>>,
        sequence: &mut u32,
        total_bytes: &mut usize,
        received: u32,
        pcm_bytes: Vec<u8>,
        committed: &mut String,
        latest_interim: &mut String,
        reply: mpsc::Sender<Result<(), String>>,
    ) -> bool {
        if received != *sequence {
            drop(reply.send(Err("Voice chunk sequence is out of order".into())));
            return true;
        }
        if *total_bytes + pcm_bytes.len() > MAX_SESSION_BYTES as usize {
            let msg = "Voice session exceeds the negotiated limit".to_owned();
            self.emit_error(msg.clone());
            drop(reply.send(Err(msg)));
            drop(ws.close(None));
            return false;
        }
        *total_bytes += pcm_bytes.len();
        *sequence += 1;
        if let Err(err) = ws.send(Message::Binary(pcm_bytes.into())) {
            let msg = format!("Deepgram send failed: {err}");
            self.emit_error(msg.clone());
            drop(reply.send(Err(msg)));
            return false;
        }
        if let Err(err) = drain_deepgram_messages(ws, committed, latest_interim, |text| {
            self.emit(wire::VoiceTranscriptKind::Partial, Some(text), None);
        }) {
            self.emit_error(err.clone());
            drop(reply.send(Err(err)));
            return false;
        }
        drop(reply.send(Ok(())));
        true
    }

    fn finish_deepgram_ws(
        &self,
        ws: &mut WebSocket<MaybeTlsStream<TcpStream>>,
        committed: &mut String,
        latest_interim: &mut String,
        reply: mpsc::Sender<Result<(), String>>,
    ) {
        // Acknowledge stop promptly so slow flushes never trip the RPC timeout.
        drop(reply.send(Ok(())));
        let mut outcome = Err("it took too long".to_owned());
        if let Err(err) = ws.send(Message::Text(r#"{"type":"CloseStream"}"#.into())) {
            outcome = Err(connection_lost(DEEPGRAM, &err));
        } else {
            set_ws_read_timeout(ws, Some(Duration::from_millis(120)));
            let finalize_deadline = Instant::now() + self.limits.finalize;
            while Instant::now() < finalize_deadline && !self.cancelled.load(Ordering::Acquire) {
                match next_ws_event(ws, DEEPGRAM) {
                    // Keep waiting until Deepgram sends Metadata, closes the
                    // socket, or the deadline passes so trailing words are kept.
                    WsEvent::Quiet => {}
                    WsEvent::Text(text) => {
                        if is_deepgram_metadata(&text) {
                            outcome = Ok(());
                            break;
                        }
                        if let Some(combined) =
                            apply_deepgram_json(&text, committed, latest_interim)
                        {
                            self.emit(wire::VoiceTranscriptKind::Partial, Some(combined), None);
                        }
                    }
                    WsEvent::Closed => {
                        outcome = Ok(());
                        break;
                    }
                    WsEvent::Lost(reason) => {
                        outcome = Err(reason);
                        break;
                    }
                }
            }
        }
        let final_text = join_transcript(committed, latest_interim);
        self.deliver(DEEPGRAM, final_text, outcome);
        drop(ws.close(None));
    }

    fn run_soniox_ws(&self, commands: mpsc::Receiver<CloudCommand>) {
        let Some(mut ws) = self.connect_soniox() else {
            return;
        };
        set_ws_read_timeout(&ws, Some(Duration::from_millis(15)));
        self.emit(wire::VoiceTranscriptKind::Started, None, None);

        let mut committed = String::new();
        let mut provisional = String::new();
        let mut sequence = 0u32;
        let mut total_bytes = 0usize;
        let mut last_audio = Instant::now();

        loop {
            if self.cancelled.load(Ordering::Acquire) || self.expired(last_audio) {
                drop(ws.close(None));
                return;
            }
            if let Err(err) = drain_soniox_messages(&mut ws, &mut committed, &mut provisional, |t| {
                self.emit(wire::VoiceTranscriptKind::Partial, Some(t), None);
            }) {
                self.emit_error(err);
                drop(ws.close(None));
                return;
            }

            match commands.recv_timeout(Duration::from_millis(20)) {
                Ok(CloudCommand::Cancel) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    drop(ws.close(None));
                    return;
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Ok(CloudCommand::Append {
                    sequence: received,
                    pcm_bytes,
                    reply,
                }) => {
                    last_audio = Instant::now();
                    if !self.handle_soniox_append(
                        &mut ws,
                        &mut sequence,
                        &mut total_bytes,
                        received,
                        pcm_bytes,
                        &mut committed,
                        &mut provisional,
                        reply,
                    ) {
                        return;
                    }
                }
                Ok(CloudCommand::Finish { reply }) => {
                    self.finish_soniox_ws(&mut ws, &mut committed, &mut provisional, reply);
                    return;
                }
            }
        }
    }

    fn connect_soniox(&self) -> Option<WebSocket<MaybeTlsStream<TcpStream>>> {
        let url = self
            .endpoint_override
            .as_deref()
            .unwrap_or("wss://stt-rt.soniox.com/transcribe-websocket");
        let req = match url.into_client_request() {
            Ok(req) => req,
            Err(err) => {
                self.emit_error(format!("Invalid Soniox URL: {err}"));
                return None;
            }
        };
        let mut ws = match connect_ws_with_timeout(req, WS_CONNECT_TIMEOUT) {
            Ok(ws) => ws,
            Err(err) => {
                self.emit_error(format!("Soniox connection failed: {err}"));
                return None;
            }
        };
        let mut init = serde_json::json!({
            "api_key": self.api_key.as_str(),
            "model": self.model_id,
            "audio_format": "pcm_s16le",
            "sample_rate": SAMPLE_RATE,
            "num_channels": CHANNELS,
        });
        if self.language != "auto" && !self.language.is_empty() {
            init["language_hints"] = serde_json::json!([self.language]);
        }
        if let Err(err) = ws.send(Message::Text(init.to_string().into())) {
            self.emit_error(format!("Soniox handshake failed: {err}"));
            return None;
        }
        Some(ws)
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_soniox_append(
        &self,
        ws: &mut WebSocket<MaybeTlsStream<TcpStream>>,
        sequence: &mut u32,
        total_bytes: &mut usize,
        received: u32,
        pcm_bytes: Vec<u8>,
        committed: &mut String,
        provisional: &mut String,
        reply: mpsc::Sender<Result<(), String>>,
    ) -> bool {
        if received != *sequence {
            drop(reply.send(Err("Voice chunk sequence is out of order".into())));
            return true;
        }
        if *total_bytes + pcm_bytes.len() > MAX_SESSION_BYTES as usize {
            let msg = "Voice session exceeds the negotiated limit".to_owned();
            self.emit_error(msg.clone());
            drop(reply.send(Err(msg)));
            drop(ws.close(None));
            return false;
        }
        *total_bytes += pcm_bytes.len();
        *sequence += 1;
        if let Err(err) = ws.send(Message::Binary(pcm_bytes.into())) {
            let msg = format!("Soniox send failed: {err}");
            self.emit_error(msg.clone());
            drop(reply.send(Err(msg)));
            return false;
        }
        if let Err(err) = drain_soniox_messages(ws, committed, provisional, |text| {
            self.emit(wire::VoiceTranscriptKind::Partial, Some(text), None);
        }) {
            self.emit_error(err.clone());
            drop(reply.send(Err(err)));
            drop(ws.close(None));
            return false;
        }
        drop(reply.send(Ok(())));
        true
    }

    fn finish_soniox_ws(
        &self,
        ws: &mut WebSocket<MaybeTlsStream<TcpStream>>,
        committed: &mut String,
        provisional: &mut String,
        reply: mpsc::Sender<Result<(), String>>,
    ) {
        drop(reply.send(Ok(())));
        // Soniox signals end-of-audio with an empty text or binary frame.
        let mut outcome = Err("it took too long".to_owned());
        if let Err(err) = ws.send(Message::Text(String::new().into())) {
            outcome = Err(connection_lost(SONIOX, &err));
        } else {
            set_ws_read_timeout(ws, Some(Duration::from_millis(120)));
            let finalize_deadline = Instant::now() + self.limits.finalize;
            while Instant::now() < finalize_deadline && !self.cancelled.load(Ordering::Acquire) {
                match next_ws_event(ws, SONIOX) {
                    WsEvent::Quiet => {}
                    WsEvent::Text(text) => match apply_soniox_json(&text, committed, provisional) {
                        SonioxUpdate::Partial(partial) => {
                            self.emit(wire::VoiceTranscriptKind::Partial, Some(partial), None);
                        }
                        SonioxUpdate::Finished(partial) => {
                            if let Some(p) = partial {
                                self.emit(wire::VoiceTranscriptKind::Partial, Some(p), None);
                            }
                            outcome = Ok(());
                            break;
                        }
                        SonioxUpdate::Error(err) => {
                            self.emit_error(err);
                            drop(ws.close(None));
                            return;
                        }
                        SonioxUpdate::None => {}
                    },
                    WsEvent::Closed => {
                        outcome = Ok(());
                        break;
                    }
                    WsEvent::Lost(reason) => {
                        outcome = Err(reason);
                        break;
                    }
                }
            }
        }
        let final_text = format!("{committed}{provisional}").trim().to_owned();
        self.deliver(SONIOX, final_text, outcome);
        drop(ws.close(None));
    }

    fn run_rest(&self, commands: mpsc::Receiver<CloudCommand>) {
        self.emit(wire::VoiceTranscriptKind::Started, None, None);
        let mut pcm_bytes = Vec::<u8>::with_capacity(64 * 1024);
        let mut sequence = 0u32;
        let mut last_audio = Instant::now();

        loop {
            if self.cancelled.load(Ordering::Acquire) || self.expired(last_audio) {
                return;
            }
            match commands.recv_timeout(Duration::from_millis(250)) {
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Ok(CloudCommand::Cancel) | Err(mpsc::RecvTimeoutError::Disconnected) => return,
                Ok(CloudCommand::Append {
                    sequence: received,
                    pcm_bytes: chunk,
                    reply,
                }) => {
                    if received != sequence {
                        drop(reply.send(Err("Voice chunk sequence is out of order".into())));
                        continue;
                    }
                    if pcm_bytes.len() + chunk.len() > MAX_SESSION_BYTES as usize {
                        let msg = "Voice session exceeds the negotiated limit".to_owned();
                        self.emit_error(msg.clone());
                        drop(reply.send(Err(msg)));
                        return;
                    }
                    last_audio = Instant::now();
                    pcm_bytes.extend_from_slice(&chunk);
                    sequence += 1;
                    drop(reply.send(Ok(())));
                }
                Ok(CloudCommand::Finish { reply }) => {
                    // Acknowledge stop immediately so upload + transcription runs
                    // asynchronously and delivers Final/Error over the event bus.
                    drop(reply.send(Ok(())));
                    if pcm_bytes.is_empty() {
                        self.emit(wire::VoiceTranscriptKind::Final, Some(String::new()), None);
                        self.emit(wire::VoiceTranscriptKind::Closed, None, None);
                        return;
                    }
                    match transcribe_rest(
                        self.cloud_provider,
                        &self.model_id,
                        &self.language,
                        self.api_key.as_str(),
                        &pcm_bytes,
                        self.endpoint_override.as_deref(),
                        &self.cancelled,
                    ) {
                        Ok(text) => {
                            if !self.cancelled.load(Ordering::Acquire) {
                                self.emit(wire::VoiceTranscriptKind::Final, Some(text), None);
                                self.emit(wire::VoiceTranscriptKind::Closed, None, None);
                            }
                        }
                        Err(err) => {
                            if !self.cancelled.load(Ordering::Acquire) {
                                self.emit_error(err);
                            }
                        }
                    }
                    return;
                }
            }
        }
    }
}

fn connect_ws_with_timeout(
    req: Request<()>,
    timeout: Duration,
) -> Result<WebSocket<MaybeTlsStream<TcpStream>>, String> {
    let uri = req.uri();
    let host = uri
        .host()
        .ok_or_else(|| "WebSocket URL is missing a host".to_owned())?;
    let is_tls = uri.scheme_str() == Some("wss");
    let port = uri.port_u16().unwrap_or(if is_tls { 443 } else { 80 });
    let addrs: Vec<_> = (host, port)
        .to_socket_addrs()
        .map_err(|e| format!("DNS resolution failed: {e}"))?
        .collect();
    if addrs.is_empty() {
        return Err("No IP addresses resolved for host".into());
    }
    let mut last_err = None;
    let mut stream = None;
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, timeout) {
            Ok(tcp) => {
                stream = Some(tcp);
                break;
            }
            Err(err) => last_err = Some(err),
        }
    }
    let tcp = stream.ok_or_else(|| {
        last_err.map_or_else(
            || "Could not connect to server".to_owned(),
            |e| e.to_string(),
        )
    })?;
    drop(tcp.set_read_timeout(Some(timeout)));
    drop(tcp.set_write_timeout(Some(timeout)));
    let (ws, _) =
        tungstenite::client_tls(req, tcp).map_err(|e| format!("WebSocket handshake failed: {e}"))?;
    Ok(ws)
}

pub fn encode_wav_pcm16(pcm_bytes: &[u8], sample_rate: u32, channels: u16) -> Vec<u8> {
    let data_len = pcm_bytes.len() as u32;
    let byte_rate = sample_rate * channels as u32 * 2;
    let block_align = channels * 2;
    let mut out = Vec::with_capacity(44 + pcm_bytes.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36u32.saturating_add(data_len)).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    out.extend_from_slice(pcm_bytes);
    out
}

pub fn deepgram_ws_url(model_id: &str, language: &str) -> String {
    let mut url = format!(
        "wss://api.deepgram.com/v1/listen?model={model_id}&encoding=linear16&sample_rate={SAMPLE_RATE}&channels={CHANNELS}&interim_results=true&smart_format=true"
    );
    if language != "auto" && !language.is_empty() {
        url.push_str("&language=");
        url.push_str(language);
    } else if model_id.starts_with("nova-3") {
        url.push_str("&language=multi");
    }
    url
}

fn set_ws_read_timeout(ws: &WebSocket<MaybeTlsStream<TcpStream>>, timeout: Option<Duration>) {
    match ws.get_ref() {
        MaybeTlsStream::Plain(tcp) => {
            drop(tcp.set_read_timeout(timeout));
        }
        MaybeTlsStream::Rustls(tls) => {
            drop(tls.get_ref().set_read_timeout(timeout));
        }
        _ => {}
    }
}

/// One read from a provider socket, reduced to what dictation acts on.
enum WsEvent {
    /// Nothing to act on: no data yet, or a control frame.
    Quiet,
    Text(String),
    /// The provider closed the connection normally.
    Closed,
    /// The provider or the network ended it early, with a reason to show.
    Lost(String),
}

fn next_ws_event(ws: &mut WebSocket<MaybeTlsStream<TcpStream>>, provider: &str) -> WsEvent {
    match ws.read() {
        Ok(Message::Text(text)) => WsEvent::Text(text.to_string()),
        Ok(Message::Ping(payload)) => {
            drop(ws.send(Message::Pong(payload)));
            WsEvent::Quiet
        }
        Ok(Message::Close(Some(frame))) if u16::from(frame.code) != 1000 => {
            let reason: String = frame.reason.chars().take(180).collect();
            WsEvent::Lost(format!(
                "{provider} closed the connection ({}): {reason}",
                u16::from(frame.code)
            ))
        }
        Ok(Message::Close(_))
        | Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed) => {
            WsEvent::Closed
        }
        Ok(_) => WsEvent::Quiet,
        Err(tungstenite::Error::Io(ref io))
            if matches!(
                io.kind(),
                ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
            ) =>
        {
            WsEvent::Quiet
        }
        Err(err) => WsEvent::Lost(connection_lost(provider, &err)),
    }
}

fn connection_lost(provider: &str, err: &tungstenite::Error) -> String {
    let detail: String = err.to_string().chars().take(180).collect();
    format!("The {provider} connection was lost: {detail}")
}

fn join_transcript(committed: &str, interim: &str) -> String {
    let c = committed.trim();
    let i = interim.trim();
    match (c.is_empty(), i.is_empty()) {
        (true, true) => String::new(),
        (false, true) => c.to_owned(),
        (true, false) => i.to_owned(),
        (false, false) => format!("{c} {i}"),
    }
}

fn is_deepgram_metadata(raw: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(raw)
        .ok()
        .and_then(|v| v.get("type").and_then(serde_json::Value::as_str).map(str::to_owned))
        .is_some_and(|kind| kind == "Metadata")
}

pub fn apply_deepgram_json(
    raw: &str,
    committed: &mut String,
    latest_interim: &mut String,
) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(raw).ok()?;
    let transcript = value
        .pointer("/channel/alternatives/0/transcript")
        .and_then(serde_json::Value::as_str)?
        .trim();
    let is_final = value
        .get("is_final")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    if is_final {
        if !transcript.is_empty() {
            if !committed.is_empty() {
                committed.push(' ');
            }
            committed.push_str(transcript);
        }
        latest_interim.clear();
    } else {
        latest_interim.clear();
        latest_interim.push_str(transcript);
    }
    let combined = join_transcript(committed, latest_interim);
    (!combined.is_empty()).then_some(combined)
}

fn drain_deepgram_messages<F: FnMut(String)>(
    ws: &mut WebSocket<MaybeTlsStream<TcpStream>>,
    committed: &mut String,
    latest_interim: &mut String,
    mut on_partial: F,
) -> Result<(), String> {
    loop {
        match next_ws_event(ws, DEEPGRAM) {
            WsEvent::Text(text) => {
                if let Some(combined) = apply_deepgram_json(&text, committed, latest_interim) {
                    on_partial(combined);
                }
            }
            WsEvent::Quiet => return Ok(()),
            WsEvent::Closed => return Err(closed_early(DEEPGRAM)),
            WsEvent::Lost(reason) => return Err(reason),
        }
    }
}

/// A normal close is still a failure while the person is speaking.
fn closed_early(provider: &str) -> String {
    format!("{provider} closed the connection before the dictation ended")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SonioxUpdate {
    None,
    Partial(String),
    Finished(Option<String>),
    Error(String),
}

pub fn apply_soniox_json(
    raw: &str,
    committed: &mut String,
    provisional: &mut String,
) -> SonioxUpdate {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) else {
        return SonioxUpdate::None;
    };
    let error_code = value.get("error_code").and_then(|v| {
        v.as_i64()
            .map(|n| n.to_string())
            .or_else(|| v.as_str().map(ToOwned::to_owned))
    });
    let error_message = value
        .get("error_message")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if error_code.is_some() || error_message.is_some() {
        let msg = match (error_code, error_message) {
            (Some(code), Some(msg)) => format!("Soniox error ({code}): {msg}"),
            (None, Some(msg)) => format!("Soniox error: {msg}"),
            (Some(code), None) => format!("Soniox error ({code})"),
            (None, None) => "Soniox error".into(),
        };
        return SonioxUpdate::Error(msg);
    }

    let finished = value
        .get("finished")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    provisional.clear();
    if let Some(tokens) = value.get("tokens").and_then(serde_json::Value::as_array) {
        for token in tokens {
            let Some(text) = token.get("text").and_then(serde_json::Value::as_str) else {
                continue;
            };
            if token
                .get("is_final")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false)
            {
                committed.push_str(text);
            } else {
                provisional.push_str(text);
            }
        }
    }
    let combined = format!("{committed}{provisional}").trim().to_owned();
    let partial = (!combined.is_empty()).then_some(combined);
    if finished {
        SonioxUpdate::Finished(partial)
    } else if let Some(text) = partial {
        SonioxUpdate::Partial(text)
    } else {
        SonioxUpdate::None
    }
}

fn drain_soniox_messages<F: FnMut(String)>(
    ws: &mut WebSocket<MaybeTlsStream<TcpStream>>,
    committed: &mut String,
    provisional: &mut String,
    mut on_partial: F,
) -> Result<(), String> {
    loop {
        match next_ws_event(ws, SONIOX) {
            WsEvent::Text(text) => match apply_soniox_json(&text, committed, provisional) {
                SonioxUpdate::Partial(text) | SonioxUpdate::Finished(Some(text)) => {
                    on_partial(text);
                }
                SonioxUpdate::Error(err) => return Err(err),
                SonioxUpdate::None | SonioxUpdate::Finished(None) => {}
            },
            WsEvent::Quiet => return Ok(()),
            WsEvent::Closed => return Err(closed_early(SONIOX)),
            WsEvent::Lost(reason) => return Err(reason),
        }
    }
}

/// An upload that failed, and whether sending the same audio again can help.
struct UploadFailure {
    message: String,
    retry: bool,
}

/// Upload the take, trying once more when the network, a rate limit or the
/// provider failed: the audio exists nowhere else.
fn transcribe_rest(
    provider: wire::VoiceCloudProviderId,
    model_id: &str,
    language: &str,
    api_key: &str,
    pcm_bytes: &[u8],
    endpoint_override: Option<&str>,
    cancelled: &AtomicBool,
) -> Result<String, String> {
    let upload = || {
        upload_rest(
            provider,
            model_id,
            language,
            api_key,
            pcm_bytes,
            endpoint_override,
        )
    };
    let first = match upload() {
        Ok(text) => return Ok(text),
        Err(failure) => failure,
    };
    if !first.retry || cancelled.load(Ordering::Acquire) {
        return Err(first.message);
    }
    std::thread::sleep(REST_RETRY_PAUSE);
    if cancelled.load(Ordering::Acquire) {
        return Err(first.message);
    }
    upload().map_err(|failure| failure.message)
}

fn upload_rest(
    provider: wire::VoiceCloudProviderId,
    model_id: &str,
    language: &str,
    api_key: &str,
    pcm_bytes: &[u8],
    endpoint_override: Option<&str>,
) -> Result<String, UploadFailure> {
    let permanent = |message: String| UploadFailure {
        message,
        retry: false,
    };
    let transient = |message: String| UploadFailure {
        message,
        retry: true,
    };
    let wav = encode_wav_pcm16(pcm_bytes, SAMPLE_RATE, CHANNELS);
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(WS_CONNECT_TIMEOUT)
        .timeout(REST_HTTP_TIMEOUT)
        .build()
        .map_err(|e| permanent(format!("HTTP client error: {e}")))?;

    let (default_endpoint, auth_header, file_field, model_field) = match provider {
        wire::VoiceCloudProviderId::Groq => (
            "https://api.groq.com/openai/v1/audio/transcriptions",
            ("Authorization", format!("Bearer {api_key}")),
            "file",
            "model",
        ),
        wire::VoiceCloudProviderId::Openai => (
            "https://api.openai.com/v1/audio/transcriptions",
            ("Authorization", format!("Bearer {api_key}")),
            "file",
            "model",
        ),
        wire::VoiceCloudProviderId::Mistral => (
            "https://api.mistral.ai/v1/audio/transcriptions",
            ("Authorization", format!("Bearer {api_key}")),
            "file",
            "model",
        ),
        wire::VoiceCloudProviderId::Elevenlabs => (
            "https://api.elevenlabs.io/v1/speech-to-text",
            ("xi-api-key", api_key.to_owned()),
            "file",
            "model_id",
        ),
        _ => return Err(permanent("Provider uses WebSocket streaming".into())),
    };
    let endpoint = endpoint_override.unwrap_or(default_endpoint);

    let part = Part::bytes(wav)
        .file_name("audio.wav")
        .mime_str("audio/wav")
        .map_err(|e| permanent(format!("WAV multipart error: {e}")))?;
    let mut form = Form::new()
        .part(file_field, part)
        .text(model_field, model_id.to_owned());
    if language != "auto" && !language.is_empty() {
        let lang_field = if provider == wire::VoiceCloudProviderId::Elevenlabs {
            "language_code"
        } else {
            "language"
        };
        form = form.text(lang_field, language.to_owned());
    }

    let resp = client
        .post(endpoint)
        .header(auth_header.0, auth_header.1)
        .multipart(form)
        .send()
        .map_err(|e| transient(format!("Cloud transcription request failed: {e}")))?;
    let status = resp.status();
    let body = resp
        .text()
        .map_err(|e| transient(format!("Cloud transcription response error: {e}")))?;
    if !status.is_success() {
        let detail: String = body.chars().take(180).collect();
        return Err(UploadFailure {
            message: format!("Cloud transcription failed ({status}): {detail}"),
            retry: status.is_server_error() || status.as_u16() == 429,
        });
    }
    let json: serde_json::Value = serde_json::from_str(&body)
        .map_err(|e| permanent(format!("Invalid cloud response JSON: {e}")))?;
    json.get("text")
        .and_then(serde_json::Value::as_str)
        .map(|text| text.trim().to_owned())
        .ok_or_else(|| permanent("The cloud response had no transcript".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn next_voice_event(
        rx: &mut crate::events::EventReceiver,
        timeout: Duration,
    ) -> Option<wire::VoiceTranscriptEvent> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if let Ok(CoreEvent::VoiceTranscript(ev)) = rx.try_recv() {
                return Some(ev);
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        None
    }

    #[test]
    fn wav_header_matches_pcm16_mono_16khz() -> Result<(), Box<dyn std::error::Error>> {
        let pcm = vec![0u8; 320];
        let wav = encode_wav_pcm16(&pcm, 16_000, 1);
        assert_eq!(wav.len(), 44 + 320);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(&wav[36..40], b"data");
        let len_bytes: [u8; 4] = wav[40..44].try_into()?;
        assert_eq!(u32::from_le_bytes(len_bytes), 320);
        Ok(())
    }

    #[test]
    fn deepgram_url_and_transcript_accumulation() {
        assert!(deepgram_ws_url("nova-3", "auto").contains("language=multi"));
        assert!(deepgram_ws_url("nova-2", "en").contains("language=en"));

        let mut committed = String::new();
        let mut interim = String::new();
        let p1 = apply_deepgram_json(
            r#"{"is_final":false,"channel":{"alternatives":[{"transcript":"hello wor"}]}}"#,
            &mut committed,
            &mut interim,
        );
        assert_eq!(p1.as_deref(), Some("hello wor"));
        let p2 = apply_deepgram_json(
            r#"{"is_final":true,"channel":{"alternatives":[{"transcript":"hello world"}]}}"#,
            &mut committed,
            &mut interim,
        );
        assert_eq!(p2.as_deref(), Some("hello world"));
        let p3 = apply_deepgram_json(
            r#"{"is_final":false,"channel":{"alternatives":[{"transcript":"how are"}]}}"#,
            &mut committed,
            &mut interim,
        );
        assert_eq!(p3.as_deref(), Some("hello world how are"));
    }

    #[test]
    fn soniox_token_accumulation_finish_and_errors() {
        let mut committed = String::new();
        let mut provisional = String::new();
        assert_eq!(
            apply_soniox_json(
                r#"{"tokens":[{"text":"hello ","is_final":true},{"text":"wor","is_final":false}],"finished":false}"#,
                &mut committed,
                &mut provisional,
            ),
            SonioxUpdate::Partial("hello wor".into())
        );

        assert_eq!(
            apply_soniox_json(
                r#"{"tokens":[{"text":"world","is_final":true}],"finished":true}"#,
                &mut committed,
                &mut provisional,
            ),
            SonioxUpdate::Finished(Some("hello world".into()))
        );

        let mut c2 = String::new();
        let mut p2 = String::new();
        assert_eq!(
            apply_soniox_json(
                r#"{"error_code":401,"error_message":"Invalid API key"}"#,
                &mut c2,
                &mut p2,
            ),
            SonioxUpdate::Error("Soniox error (401): Invalid API key".into())
        );
    }

    #[test]
    fn deepgram_finish_waits_for_delayed_trailing_flush() -> Result<(), Box<dyn std::error::Error>>
    {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let addr = listener.local_addr()?;
        std::thread::spawn(move || {
            if let Ok((stream, _)) = listener.accept() {
                if let Ok(mut ws) = tungstenite::accept(stream) {
                    // Wait for one audio frame, send an initial final result.
                    while let Ok(msg) = ws.read() {
                        match msg {
                            Message::Binary(_) => {
                                drop(ws.send(Message::Text(
                                    r#"{"is_final":true,"channel":{"alternatives":[{"transcript":"first sentence"}]}}"#.into(),
                                )));
                            }
                            Message::Text(txt) if txt.contains("CloseStream") => {
                                // Exceed the 120 ms read timeout before flushing trailing words.
                                std::thread::sleep(Duration::from_millis(300));
                                drop(ws.send(Message::Text(
                                    r#"{"is_final":true,"channel":{"alternatives":[{"transcript":"trailing words"}]}}"#.into(),
                                )));
                                drop(ws.send(Message::Text(
                                    r#"{"type":"Metadata","duration":1.5}"#.into(),
                                )));
                                drop(ws.close(None));
                                break;
                            }
                            _ => {}
                        }
                    }
                }
            }
        });

        let bus = EventBus::default();
        let mut rx = bus.subscribe();
        let service = CloudVoiceService::default();
        let start = service.start_with_endpoint(
            wire::VoiceStartParams {
                owner_key: "draft-dg".into(),
                session_id: None,
                provider: wire::VoiceProviderId::Cloud,
                language: Some("en".into()),
            },
            wire::VoiceCloudProviderId::Deepgram,
            "nova-3".into(),
            "en".into(),
            Zeroizing::new("dg_test".into()),
            bus,
            Some(format!("ws://{addr}/listen")),
        )?;

        let started = next_voice_event(&mut rx, Duration::from_secs(2))
            .ok_or("missing started event")?;
        assert_eq!(started.kind, wire::VoiceTranscriptKind::Started);

        let pcm = vec![0u8; 320];
        service.append(wire::VoiceAppendParams {
            voice_session_id: start.voice_session_id.clone(),
            sequence: 0,
            data: STANDARD.encode(&pcm),
            samples_per_channel: 160,
        })?;
        service.stop(&start.voice_session_id)?;

        let mut final_text = None;
        for _ in 0..10 {
            let Some(ev) = next_voice_event(&mut rx, Duration::from_secs(2)) else {
                break;
            };
            if ev.kind == wire::VoiceTranscriptKind::Final {
                final_text = ev.text;
                break;
            }
        }
        assert_eq!(final_text.as_deref(), Some("first sentence trailing words"));
        Ok(())
    }

    #[test]
    fn rest_stop_acknowledges_immediately_and_cancel_releases_slot(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let addr = listener.local_addr()?;
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                drop(stream.set_read_timeout(Some(Duration::from_millis(200))));
                drop(stream.read(&mut buf));
                std::thread::sleep(Duration::from_millis(350));
                let body = r#"{"text":"delayed rest transcript"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                drop(stream.write_all(resp.as_bytes()));
                drop(stream.flush());
            }
        });

        let bus = EventBus::default();
        let mut rx = bus.subscribe();
        let service = CloudVoiceService::default();
        let start = service.start_with_endpoint(
            wire::VoiceStartParams {
                owner_key: "draft-rest".into(),
                session_id: None,
                provider: wire::VoiceProviderId::Cloud,
                language: Some("en".into()),
            },
            wire::VoiceCloudProviderId::Groq,
            "whisper-large-v3-turbo".into(),
            "en".into(),
            Zeroizing::new("gsk_test".into()),
            bus,
            Some(format!("http://{addr}/transcribe")),
        )?;
        let _ = next_voice_event(&mut rx, Duration::from_secs(2))
            .ok_or("missing started event")?;
        service.append(wire::VoiceAppendParams {
            voice_session_id: start.voice_session_id.clone(),
            sequence: 0,
            data: STANDARD.encode(vec![0u8; 320]),
            samples_per_channel: 160,
        })?;

        // stop() must acknowledge immediately without blocking for the 350 ms server delay.
        let stop_started = Instant::now();
        service.stop(&start.voice_session_id)?;
        assert!(stop_started.elapsed() < Duration::from_millis(150));

        let final_ev = next_voice_event(&mut rx, Duration::from_secs(2))
            .ok_or("missing final event")?;
        assert_eq!(final_ev.kind, wire::VoiceTranscriptKind::Final);
        assert_eq!(final_ev.text.as_deref(), Some("delayed rest transcript"));

        // Verify cancel releases the active slot immediately even while a slow HTTP request is running.
        let listener2 = TcpListener::bind("127.0.0.1:0")?;
        let addr2 = listener2.local_addr()?;
        let _server2 = std::thread::spawn(move || {
            if let Ok((_stream, _)) = listener2.accept() {
                std::thread::sleep(Duration::from_secs(5));
            }
        });
        let bus2 = EventBus::default();
        let start2 = service.start_with_endpoint(
            wire::VoiceStartParams {
                owner_key: "draft-cancel".into(),
                session_id: None,
                provider: wire::VoiceProviderId::Cloud,
                language: Some("en".into()),
            },
            wire::VoiceCloudProviderId::Deepgram,
            "nova-3".into(),
            "en".into(),
            Zeroizing::new("dg_test".into()),
            bus2,
            Some(format!("ws://{addr2}/slow")),
        )?;
        assert!(service.is_busy());
        service.cancel(&start2.voice_session_id);
        assert!(!service.is_busy());
        Ok(())
    }

    fn start_cloud(
        service: &CloudVoiceService,
        provider: wire::VoiceCloudProviderId,
        endpoint: String,
    ) -> Result<(String, crate::events::EventReceiver), Box<dyn std::error::Error>> {
        let bus = EventBus::default();
        let mut rx = bus.subscribe();
        let start = service.start_with_endpoint(
            wire::VoiceStartParams {
                owner_key: "draft".into(),
                session_id: None,
                provider: wire::VoiceProviderId::Cloud,
                language: Some("en".into()),
            },
            provider,
            "model".into(),
            "en".into(),
            Zeroizing::new("test-key".into()),
            bus,
            Some(endpoint),
        )?;
        let started =
            next_voice_event(&mut rx, Duration::from_secs(2)).ok_or("missing started event")?;
        assert_eq!(started.kind, wire::VoiceTranscriptKind::Started);
        Ok((start.voice_session_id, rx))
    }

    fn audio(id: &str) -> wire::VoiceAppendParams {
        wire::VoiceAppendParams {
            voice_session_id: id.into(),
            sequence: 0,
            data: STANDARD.encode([0u8; 320]),
            samples_per_channel: 160,
        }
    }

    /// Everything after Started, up to the event that ends the take.
    fn rest_of_take(rx: &mut crate::events::EventReceiver) -> Vec<wire::VoiceTranscriptEvent> {
        let mut seen = Vec::new();
        while let Some(event) = next_voice_event(rx, Duration::from_secs(5)) {
            let last = matches!(
                event.kind,
                wire::VoiceTranscriptKind::Error | wire::VoiceTranscriptKind::Closed
            );
            seen.push(event);
            if last {
                break;
            }
        }
        seen
    }

    /// A streaming provider that answers audio with words, then does `then`.
    fn serve_ws(
        words: &'static str,
        then: impl FnOnce(&mut WebSocket<TcpStream>) + Send + 'static,
    ) -> Result<String, Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let addr = listener.local_addr()?;
        std::thread::spawn(move || {
            let Ok((stream, _)) = listener.accept() else {
                return;
            };
            let Ok(mut ws) = tungstenite::accept(stream) else {
                return;
            };
            while let Ok(message) = ws.read() {
                if message.is_binary() {
                    drop(ws.send(Message::Text(words.into())));
                    then(&mut ws);
                    return;
                }
            }
        });
        Ok(format!("ws://{addr}/listen"))
    }

    const DEEPGRAM_WORDS: &str =
        r#"{"is_final":true,"channel":{"alternatives":[{"transcript":"kept words"}]}}"#;
    const SONIOX_WORDS: &str = r#"{"tokens":[{"text":"kept words","is_final":true}]}"#;

    #[test]
    fn a_connection_closed_mid_take_reports_the_provider_and_reason(
    ) -> Result<(), Box<dyn std::error::Error>> {
        for (provider, words, name) in [
            (
                wire::VoiceCloudProviderId::Deepgram,
                DEEPGRAM_WORDS,
                DEEPGRAM,
            ),
            (wire::VoiceCloudProviderId::Soniox, SONIOX_WORDS, SONIOX),
        ] {
            let endpoint = serve_ws(words, |ws| {
                drop(ws.close(Some(tungstenite::protocol::CloseFrame {
                    code: tungstenite::protocol::frame::coding::CloseCode::Error,
                    reason: "engine restarting".into(),
                })));
                while ws.read().is_ok() {}
            })?;
            let service = CloudVoiceService::default();
            let (id, mut rx) = start_cloud(&service, provider, endpoint)?;
            // The close may already be seen while this append is acknowledged.
            drop(service.append(audio(&id)));
            let seen = rest_of_take(&mut rx);
            assert_eq!(seen[0].text.as_deref(), Some("kept words"));
            let error = seen
                .last()
                .and_then(|event| event.error.clone())
                .ok_or("missing error")?;
            assert!(error.contains(name), "{error}");
            assert!(error.contains("(1011): engine restarting"), "{error}");
        }
        Ok(())
    }

    #[test]
    fn an_unfinished_transcript_is_not_presented_as_complete(
    ) -> Result<(), Box<dyn std::error::Error>> {
        for (provider, words) in [
            (wire::VoiceCloudProviderId::Deepgram, DEEPGRAM_WORDS),
            (wire::VoiceCloudProviderId::Soniox, SONIOX_WORDS),
        ] {
            // Stays connected but never confirms the end of the transcript.
            let endpoint = serve_ws(words, |_| std::thread::sleep(Duration::from_secs(4)))?;
            let mut service = CloudVoiceService::default();
            service.limits.finalize = Duration::from_millis(300);
            let (id, mut rx) = start_cloud(&service, provider, endpoint)?;
            service.append(audio(&id))?;
            service.stop(&id)?;
            let seen = rest_of_take(&mut rx);
            assert!(seen
                .iter()
                .all(|event| event.kind != wire::VoiceTranscriptKind::Final));
            assert!(seen
                .iter()
                .any(|event| event.text.as_deref() == Some("kept words")));
            let error = seen
                .last()
                .and_then(|event| event.error.clone())
                .ok_or("missing error")?;
            assert!(error.contains("last words may be missing"), "{error}");
        }
        Ok(())
    }

    /// Answer each request with the next status and this body, and count them.
    fn serve_statuses(
        statuses: &'static [&'static str],
        body: &'static str,
    ) -> Result<(String, Arc<std::sync::atomic::AtomicUsize>), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let addr = listener.local_addr()?;
        let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let served = count.clone();
        std::thread::spawn(move || {
            for status in statuses {
                let Ok((mut stream, _)) = listener.accept() else {
                    return;
                };
                served.fetch_add(1, Ordering::SeqCst);
                // Read the whole upload first, or closing would reset it.
                drop(stream.set_read_timeout(Some(Duration::from_millis(200))));
                let mut buffer = [0u8; 4096];
                while matches!(stream.read(&mut buffer), Ok(read) if read > 0) {}
                drop(write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                ));
            }
        });
        Ok((format!("http://{addr}/transcribe"), count))
    }

    #[test]
    fn an_upload_is_retried_once_only_when_that_can_help() -> Result<(), Box<dyn std::error::Error>>
    {
        const DOWN: &str = "503 Service Unavailable";
        let cases: [(&'static [&'static str], usize, bool); 4] = [
            (&[DOWN, "200 OK"], 2, true),
            (&["429 Too Many Requests", "200 OK"], 2, true),
            (&[DOWN, DOWN, "200 OK"], 2, false),
            (&["401 Unauthorized", "200 OK"], 1, false),
        ];
        for (statuses, requests, succeeds) in cases {
            let (endpoint, count) = serve_statuses(statuses, r#"{"text":"uploaded words"}"#)?;
            let service = CloudVoiceService::default();
            let (id, mut rx) = start_cloud(&service, wire::VoiceCloudProviderId::Groq, endpoint)?;
            service.append(audio(&id))?;
            service.stop(&id)?;
            let seen = rest_of_take(&mut rx);
            assert_eq!(
                seen.iter()
                    .any(|event| event.text.as_deref() == Some("uploaded words")),
                succeeds,
                "{statuses:?}"
            );
            assert_eq!(count.load(Ordering::SeqCst), requests, "{statuses:?}");
        }
        Ok(())
    }

    #[test]
    fn a_response_without_a_transcript_is_an_error_not_silence(
    ) -> Result<(), Box<dyn std::error::Error>> {
        for (body, succeeds) in [(r#"{"text":""}"#, true), (r#"{"status":"ok"}"#, false)] {
            let (endpoint, _) = serve_statuses(&["200 OK"], body)?;
            let service = CloudVoiceService::default();
            let (id, mut rx) = start_cloud(&service, wire::VoiceCloudProviderId::Openai, endpoint)?;
            service.append(audio(&id))?;
            service.stop(&id)?;
            let seen = rest_of_take(&mut rx);
            let ended = seen.last().ok_or("missing end of take")?;
            assert_eq!(ended.kind == wire::VoiceTranscriptKind::Closed, succeeds);
        }
        Ok(())
    }

    #[test]
    fn a_take_that_ends_on_its_own_always_says_why() -> Result<(), Box<dyn std::error::Error>> {
        let short = Duration::from_millis(100);
        let long = Duration::from_secs(60);
        for (lifetime, idle, reason) in
            [(long, short, "no more audio"), (short, long, "time limit")]
        {
            for provider in [
                wire::VoiceCloudProviderId::Groq,
                wire::VoiceCloudProviderId::Deepgram,
            ] {
                let endpoint = serve_ws(DEEPGRAM_WORDS, |_| {})?;
                let mut service = CloudVoiceService::default();
                service.limits.lifetime = lifetime;
                service.limits.idle = idle;
                let (_, mut rx) = start_cloud(&service, provider, endpoint)?;
                let seen = rest_of_take(&mut rx);
                let error = seen
                    .last()
                    .and_then(|event| event.error.clone())
                    .ok_or("missing error")?;
                assert!(error.contains(reason), "{error}");
            }
        }
        Ok(())
    }
}
