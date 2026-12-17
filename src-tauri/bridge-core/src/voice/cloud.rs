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
    net::TcpStream,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tungstenite::{
    client::IntoClientRequest,
    http::HeaderValue,
    stream::MaybeTlsStream,
    Message, WebSocket,
};
use uuid::Uuid;
use zeroize::Zeroizing;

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
        self.active.lock().unwrap().is_some()
    }

    pub fn contains(&self, id: &str) -> bool {
        self.active
            .lock()
            .unwrap()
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
        let api_key = config
            .read_cloud_api_key(provider)?
            .ok_or_else(|| {
                BridgeError::Invalid(format!(
                    "Add a {} API key in Voice settings first",
                    provider_spec.name
                ))
            })?;

        let id = Uuid::new_v4().to_string();
        let (commands, incoming) = mpsc::sync_channel(4);
        let cancelled = Arc::new(AtomicBool::new(false));
        {
            let mut active = self.active.lock().unwrap();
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
            cancelled: cancelled.clone(),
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
            Duration::from_secs(30),
        )
    }

    pub fn cancel(&self, id: &str) {
        let active = self.active.lock().unwrap();
        if let Some(take) = active.as_ref().filter(|take| take.id == id) {
            take.cancelled.store(true, Ordering::Release);
            let _ = take.commands.try_send(CloudCommand::Cancel);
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
            let active = self.active.lock().unwrap();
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
    cancelled: Arc<AtomicBool>,
    events: EventBus,
    active: Arc<Mutex<Option<ActiveCloud>>>,
    deadline: Instant,
}

impl Drop for CloudWorker {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
        let mut active = self.active.lock().unwrap();
        if active.as_ref().is_some_and(|take| take.id == self.id) {
            *active = None;
        }
    }
}

impl CloudWorker {
    fn emit(&self, kind: wire::VoiceTranscriptKind, text: Option<String>, error: Option<String>) {
        let active = self.active.lock().unwrap();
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
        let url = deepgram_ws_url(&self.model_id, &self.language);
        let mut req = match url.into_client_request() {
            Ok(req) => req,
            Err(err) => {
                self.emit(
                    wire::VoiceTranscriptKind::Error,
                    None,
                    Some(format!("Invalid Deepgram URL: {err}")),
                );
                return;
            }
        };
        let auth = format!("Token {}", self.api_key.as_str());
        if let Ok(val) = HeaderValue::from_str(&auth) {
            req.headers_mut().insert("Authorization", val);
        }

        let (mut ws, _) = match tungstenite::connect(req) {
            Ok(pair) => pair,
            Err(err) => {
                self.emit(
                    wire::VoiceTranscriptKind::Error,
                    None,
                    Some(format!("Deepgram connection failed: {err}")),
                );
                return;
            }
        };
        set_ws_read_timeout(&ws, Some(Duration::from_millis(15)));
        self.emit(wire::VoiceTranscriptKind::Started, None, None);

        let mut committed = String::new();
        let mut latest_interim = String::new();
        let mut sequence = 0u32;
        let mut total_bytes = 0usize;

        loop {
            if self.cancelled.load(Ordering::Acquire) || Instant::now() >= self.deadline {
                let _ = ws.close(None);
                return;
            }
            // Drain any available Deepgram messages non-blockingly.
            drain_deepgram_messages(&mut ws, &mut committed, &mut latest_interim, |text| {
                self.emit(wire::VoiceTranscriptKind::Partial, Some(text), None);
            });

            match commands.recv_timeout(Duration::from_millis(20)) {
                Ok(CloudCommand::Cancel) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    let _ = ws.close(None);
                    return;
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Ok(CloudCommand::Append {
                    sequence: received,
                    pcm_bytes,
                    reply,
                }) => {
                    if received != sequence {
                        let _ = reply.send(Err("Voice chunk sequence is out of order".into()));
                        continue;
                    }
                    if total_bytes + pcm_bytes.len() > MAX_SESSION_BYTES as usize {
                        self.emit(
                            wire::VoiceTranscriptKind::Error,
                            None,
                            Some("Voice session exceeds the negotiated limit".into()),
                        );
                        let _ = reply.send(Err("Voice session exceeds the negotiated limit".into()));
                        let _ = ws.close(None);
                        return;
                    }
                    total_bytes += pcm_bytes.len();
                    sequence += 1;
                    if let Err(err) = ws.send(Message::Binary(pcm_bytes.into())) {
                        let msg = format!("Deepgram send failed: {err}");
                        self.emit(wire::VoiceTranscriptKind::Error, None, Some(msg.clone()));
                        let _ = reply.send(Err(msg));
                        return;
                    }
                    drain_deepgram_messages(&mut ws, &mut committed, &mut latest_interim, |text| {
                        self.emit(wire::VoiceTranscriptKind::Partial, Some(text), None);
                    });
                    let _ = reply.send(Ok(()));
                }
                Ok(CloudCommand::Finish { reply }) => {
                    let _ = ws.send(Message::Text(r#"{"type":"CloseStream"}"#.into()));
                    set_ws_read_timeout(&ws, Some(Duration::from_millis(120)));
                    let finalize_deadline = Instant::now() + Duration::from_secs(4);
                    while Instant::now() < finalize_deadline && !self.cancelled.load(Ordering::Acquire) {
                        match ws.read() {
                            Ok(Message::Text(text)) => {
                                if let Some(combined) =
                                    apply_deepgram_json(&text, &mut committed, &mut latest_interim)
                                {
                                    self.emit(wire::VoiceTranscriptKind::Partial, Some(combined), None);
                                }
                            }
                            Ok(Message::Close(_)) => break,
                            Err(tungstenite::Error::Io(ref io))
                                if matches!(
                                    io.kind(),
                                    ErrorKind::WouldBlock | ErrorKind::TimedOut
                                ) =>
                            {
                                // Wait briefly for final utterance flush.
                                if !committed.is_empty() && latest_interim.is_empty() {
                                    break;
                                }
                            }
                            Err(_) => break,
                            _ => {}
                        }
                    }
                    let final_text = join_transcript(&committed, &latest_interim);
                    self.emit(wire::VoiceTranscriptKind::Final, Some(final_text), None);
                    self.emit(wire::VoiceTranscriptKind::Closed, None, None);
                    let _ = ws.close(None);
                    let _ = reply.send(Ok(()));
                    return;
                }
            }
        }
    }

    fn run_soniox_ws(&self, commands: mpsc::Receiver<CloudCommand>) {
        let req = match "wss://stt-rt.soniox.com/transcribe-websocket".into_client_request() {
            Ok(req) => req,
            Err(err) => {
                self.emit(
                    wire::VoiceTranscriptKind::Error,
                    None,
                    Some(format!("Invalid Soniox URL: {err}")),
                );
                return;
            }
        };
        let (mut ws, _) = match tungstenite::connect(req) {
            Ok(pair) => pair,
            Err(err) => {
                self.emit(
                    wire::VoiceTranscriptKind::Error,
                    None,
                    Some(format!("Soniox connection failed: {err}")),
                );
                return;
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
            self.emit(
                wire::VoiceTranscriptKind::Error,
                None,
                Some(format!("Soniox handshake failed: {err}")),
            );
            return;
        }

        set_ws_read_timeout(&ws, Some(Duration::from_millis(15)));
        self.emit(wire::VoiceTranscriptKind::Started, None, None);

        let mut committed = String::new();
        let mut provisional = String::new();
        let mut sequence = 0u32;
        let mut total_bytes = 0usize;

        loop {
            if self.cancelled.load(Ordering::Acquire) || Instant::now() >= self.deadline {
                let _ = ws.close(None);
                return;
            }
            drain_soniox_messages(&mut ws, &mut committed, &mut provisional, |text| {
                self.emit(wire::VoiceTranscriptKind::Partial, Some(text), None);
            });

            match commands.recv_timeout(Duration::from_millis(20)) {
                Ok(CloudCommand::Cancel) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    let _ = ws.close(None);
                    return;
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Ok(CloudCommand::Append {
                    sequence: received,
                    pcm_bytes,
                    reply,
                }) => {
                    if received != sequence {
                        let _ = reply.send(Err("Voice chunk sequence is out of order".into()));
                        continue;
                    }
                    if total_bytes + pcm_bytes.len() > MAX_SESSION_BYTES as usize {
                        self.emit(
                            wire::VoiceTranscriptKind::Error,
                            None,
                            Some("Voice session exceeds the negotiated limit".into()),
                        );
                        let _ = reply.send(Err("Voice session exceeds the negotiated limit".into()));
                        let _ = ws.close(None);
                        return;
                    }
                    total_bytes += pcm_bytes.len();
                    sequence += 1;
                    if let Err(err) = ws.send(Message::Binary(pcm_bytes.into())) {
                        let msg = format!("Soniox send failed: {err}");
                        self.emit(wire::VoiceTranscriptKind::Error, None, Some(msg.clone()));
                        let _ = reply.send(Err(msg));
                        return;
                    }
                    drain_soniox_messages(&mut ws, &mut committed, &mut provisional, |text| {
                        self.emit(wire::VoiceTranscriptKind::Partial, Some(text), None);
                    });
                    let _ = reply.send(Ok(()));
                }
                Ok(CloudCommand::Finish { reply }) => {
                    // Soniox signals end-of-audio with an empty text or binary frame.
                    let _ = ws.send(Message::Text(String::new().into()));
                    set_ws_read_timeout(&ws, Some(Duration::from_millis(120)));
                    let finalize_deadline = Instant::now() + Duration::from_secs(4);
                    while Instant::now() < finalize_deadline && !self.cancelled.load(Ordering::Acquire) {
                        match ws.read() {
                            Ok(Message::Text(text)) => {
                                let (combined, finished) =
                                    apply_soniox_json(&text, &mut committed, &mut provisional);
                                if let Some(partial) = combined {
                                    self.emit(wire::VoiceTranscriptKind::Partial, Some(partial), None);
                                }
                                if finished {
                                    break;
                                }
                            }
                            Ok(Message::Close(_)) => break,
                            Err(tungstenite::Error::Io(ref io))
                                if matches!(
                                    io.kind(),
                                    ErrorKind::WouldBlock | ErrorKind::TimedOut
                                ) =>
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
                    let _ = ws.close(None);
                    let _ = reply.send(Ok(()));
                    return;
                }
            }
        }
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
                self.emit(
                    wire::VoiceTranscriptKind::Error,
                    None,
                    Some("Cloud dictation reached its time limit".into()),
                );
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
                        let _ = reply.send(Err("Voice chunk sequence is out of order".into()));
                        continue;
                    }
                    if pcm_bytes.len() + chunk.len() > MAX_SESSION_BYTES as usize {
                        self.emit(
                            wire::VoiceTranscriptKind::Error,
                            None,
                            Some("Voice session exceeds the negotiated limit".into()),
                        );
                        let _ = reply.send(Err("Voice session exceeds the negotiated limit".into()));
                        return;
                    }
                    pcm_bytes.extend_from_slice(&chunk);
                    sequence += 1;
                    let _ = reply.send(Ok(()));
                }
                Ok(CloudCommand::Finish { reply }) => {
                    if pcm_bytes.is_empty() {
                        self.emit(wire::VoiceTranscriptKind::Final, Some(String::new()), None);
                        self.emit(wire::VoiceTranscriptKind::Closed, None, None);
                        let _ = reply.send(Ok(()));
                        return;
                    }
                    match transcribe_rest(
                        self.cloud_provider,
                        &self.model_id,
                        &self.language,
                        self.api_key.as_str(),
                        &pcm_bytes,
                    ) {
                        Ok(text) => {
                            if !self.cancelled.load(Ordering::Acquire) {
                                self.emit(wire::VoiceTranscriptKind::Final, Some(text), None);
                                self.emit(wire::VoiceTranscriptKind::Closed, None, None);
                            }
                            let _ = reply.send(Ok(()));
                        }
                        Err(err) => {
                            self.emit(wire::VoiceTranscriptKind::Error, None, Some(err.clone()));
                            let _ = reply.send(Err(err));
                        }
                    }
                    return;
                }
            }
        }
    }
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
            let _ = tcp.set_read_timeout(timeout);
        }
        MaybeTlsStream::Rustls(tls) => {
            let _ = tls.get_ref().set_read_timeout(timeout);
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
                let _ = ws.send(Message::Pong(payload));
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

pub fn apply_soniox_json(
    raw: &str,
    committed: &mut String,
    provisional: &mut String,
) -> (Option<String>, bool) {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) else {
        return (None, false);
    };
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
    (partial, finished)
}

fn drain_soniox_messages<F: FnMut(String)>(
    ws: &mut WebSocket<MaybeTlsStream<TcpStream>>,
    committed: &mut String,
    provisional: &mut String,
    mut on_partial: F,
) {
    loop {
        match ws.read() {
            Ok(Message::Text(text)) => {
                let (partial, _) = apply_soniox_json(&text, committed, provisional);
                if let Some(text) = partial {
                    on_partial(text);
                }
            }
            Ok(Message::Ping(payload)) => {
                let _ = ws.send(Message::Pong(payload));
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

fn transcribe_rest(
    provider: wire::VoiceCloudProviderId,
    model_id: &str,
    language: &str,
    api_key: &str,
    pcm_bytes: &[u8],
) -> Result<String, String> {
    let wav = encode_wav_pcm16(pcm_bytes, SAMPLE_RATE, CHANNELS);
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(25))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let (endpoint, auth_header, file_field, model_field) = match provider {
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

    #[test]
    fn wav_header_matches_pcm16_mono_16khz() {
        let pcm = vec![0u8; 320];
        let wav = encode_wav_pcm16(&pcm, 16_000, 1);
        assert_eq!(wav.len(), 44 + 320);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(&wav[36..40], b"data");
        assert_eq!(u32::from_le_bytes(wav[40..44].try_into().unwrap()), 320);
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
    fn soniox_token_accumulation_and_finish() {
        let mut committed = String::new();
        let mut provisional = String::new();
        let (p1, f1) = apply_soniox_json(
            r#"{"tokens":[{"text":"hello ","is_final":true},{"text":"wor","is_final":false}],"finished":false}"#,
            &mut committed,
            &mut provisional,
        );
        assert_eq!(p1.as_deref(), Some("hello wor"));
        assert!(!f1);

        let (p2, f2) = apply_soniox_json(
            r#"{"tokens":[{"text":"world","is_final":true}],"finished":true}"#,
            &mut committed,
            &mut provisional,
        );
        assert_eq!(p2.as_deref(), Some("hello world"));
        assert!(f2);
    }
}
