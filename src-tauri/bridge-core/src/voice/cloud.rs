//! Cloud speech-to-text providers using the user's own API keys.
//!
//! - Real-time WebSocket streaming: Deepgram (`nova-3`, `nova-2`) and Soniox (`stt-rt-v4`, `stt-rt-preview`)
//! - Fast REST multipart upload: Groq, OpenAI, ElevenLabs, Mistral

use super::{
    capability, catalog, config::VoiceConfigStore, decode_audio, start_result, CHANNELS,
    MAX_SESSION_BYTES, SAMPLE_RATE,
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
const WS_FINALIZE_TIMEOUT: Duration = Duration::from_secs(4);
const REST_HTTP_TIMEOUT: Duration = Duration::from_secs(25);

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

#[derive(Default)]
pub struct CloudVoiceService {
    active: Arc<Mutex<Option<ActiveCloud>>>,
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
            deadline: Instant::now() + Duration::from_secs(180),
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

        loop {
            if self.cancelled.load(Ordering::Acquire) || Instant::now() >= self.deadline {
                drop(ws.close(None));
                return;
            }
            drain_deepgram_messages(&mut ws, &mut committed, &mut latest_interim, |text| {
                self.emit(wire::VoiceTranscriptKind::Partial, Some(text), None);
            });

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
        drain_deepgram_messages(ws, committed, latest_interim, |text| {
            self.emit(wire::VoiceTranscriptKind::Partial, Some(text), None);
        });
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
        drop(ws.send(Message::Text(r#"{"type":"CloseStream"}"#.into())));
        set_ws_read_timeout(ws, Some(Duration::from_millis(120)));
        let finalize_deadline = Instant::now() + WS_FINALIZE_TIMEOUT;
        while Instant::now() < finalize_deadline && !self.cancelled.load(Ordering::Acquire) {
            match ws.read() {
                Ok(Message::Text(text)) => {
                    if is_deepgram_metadata(&text) {
                        break;
                    }
                    if let Some(combined) =
                        apply_deepgram_json(&text, committed, latest_interim)
                    {
                        self.emit(wire::VoiceTranscriptKind::Partial, Some(combined), None);
                    }
                }
                Ok(Message::Ping(payload)) => {
                    drop(ws.send(Message::Pong(payload)));
                }
                Ok(Message::Close(_)) => break,
                Err(tungstenite::Error::Io(ref io))
                    if matches!(io.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
                {
                    // Keep waiting until Deepgram sends Metadata, closes the socket,
                    // or the finalize deadline passes so trailing words are not dropped.
                }
                Err(_) => break,
                _ => {}
            }
        }
        let final_text = join_transcript(committed, latest_interim);
        self.emit(wire::VoiceTranscriptKind::Final, Some(final_text), None);
        self.emit(wire::VoiceTranscriptKind::Closed, None, None);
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

        loop {
            if self.cancelled.load(Ordering::Acquire) || Instant::now() >= self.deadline {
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
        drop(ws.send(Message::Text(String::new().into())));
        set_ws_read_timeout(ws, Some(Duration::from_millis(120)));
        let finalize_deadline = Instant::now() + WS_FINALIZE_TIMEOUT;
        while Instant::now() < finalize_deadline && !self.cancelled.load(Ordering::Acquire) {
            match ws.read() {
                Ok(Message::Text(text)) => match apply_soniox_json(&text, committed, provisional) {
                    SonioxUpdate::Partial(partial) => {
                        self.emit(wire::VoiceTranscriptKind::Partial, Some(partial), None);
                    }
                    SonioxUpdate::Finished(partial) => {
                        if let Some(p) = partial {
                            self.emit(wire::VoiceTranscriptKind::Partial, Some(p), None);
                        }
                        break;
                    }
                    SonioxUpdate::Error(err) => {
                        self.emit_error(err);
                        drop(ws.close(None));
                        return;
                    }
                    SonioxUpdate::None => {}
                },
                Ok(Message::Ping(payload)) => {
                    drop(ws.send(Message::Pong(payload)));
                }
                Ok(Message::Close(_)) => break,
                Err(tungstenite::Error::Io(ref io))
                    if matches!(io.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
                {
                    continue;
                }
                Err(_) => break,
                _ => {}
            }
        }
        let final_text = format!("{committed}{provisional}").trim().to_owned();
        self.emit(wire::VoiceTranscriptKind::Final, Some(final_text), None);
        self.emit(wire::VoiceTranscriptKind::Closed, None, None);
        drop(ws.close(None));
    }

    fn run_rest(&self, commands: mpsc::Receiver<CloudCommand>) {
        self.emit(wire::VoiceTranscriptKind::Started, None, None);
        let mut pcm_bytes = Vec::<u8>::with_capacity(64 * 1024);
        let mut sequence = 0u32;

        loop {
            if self.cancelled.load(Ordering::Acquire) || Instant::now() >= self.deadline {
                return;
            }
            let Some(remaining) = self.deadline.checked_duration_since(Instant::now()) else {
                self.emit_error("Cloud dictation reached its time limit".into());
                return;
            };
            match commands.recv_timeout(remaining) {
                Ok(CloudCommand::Cancel) | Err(_) => return,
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
) {
    loop {
        match ws.read() {
            Ok(Message::Text(text)) => {
                if let Some(combined) = apply_deepgram_json(&text, committed, latest_interim) {
                    on_partial(combined);
                }
            }
            Ok(Message::Ping(payload)) => {
                drop(ws.send(Message::Pong(payload)));
            }
            Err(tungstenite::Error::Io(ref io))
                if matches!(io.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
            {
                break;
            }
            _ => break,
        }
    }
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
        match ws.read() {
            Ok(Message::Text(text)) => match apply_soniox_json(&text, committed, provisional) {
                SonioxUpdate::Partial(text) | SonioxUpdate::Finished(Some(text)) => {
                    on_partial(text);
                }
                SonioxUpdate::Error(err) => return Err(err),
                SonioxUpdate::None | SonioxUpdate::Finished(None) => {}
            },
            Ok(Message::Ping(payload)) => {
                drop(ws.send(Message::Pong(payload)));
            }
            Err(tungstenite::Error::Io(ref io))
                if matches!(io.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
            {
                return Ok(());
            }
            _ => return Ok(()),
        }
    }
}

fn transcribe_rest(
    provider: wire::VoiceCloudProviderId,
    model_id: &str,
    language: &str,
    api_key: &str,
    pcm_bytes: &[u8],
    endpoint_override: Option<&str>,
) -> Result<String, String> {
    let wav = encode_wav_pcm16(pcm_bytes, SAMPLE_RATE, CHANNELS);
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(WS_CONNECT_TIMEOUT)
        .timeout(REST_HTTP_TIMEOUT)
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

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
        _ => return Err("Provider uses WebSocket streaming".into()),
    };
    let endpoint = endpoint_override.unwrap_or(default_endpoint);

    let part = Part::bytes(wav)
        .file_name("audio.wav")
        .mime_str("audio/wav")
        .map_err(|e| format!("WAV multipart error: {e}"))?;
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
        .map_err(|e| format!("Cloud transcription request failed: {e}"))?;
    let status = resp.status();
    let body = resp
        .text()
        .map_err(|e| format!("Cloud transcription response error: {e}"))?;
    if !status.is_success() {
        let detail: String = body.chars().take(180).collect();
        return Err(format!("Cloud transcription failed ({status}): {detail}"));
    }
    let json: serde_json::Value =
        serde_json::from_str(&body).map_err(|e| format!("Invalid cloud response JSON: {e}"))?;
    let text = json
        .get("text")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_owned();
    Ok(text)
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
}
