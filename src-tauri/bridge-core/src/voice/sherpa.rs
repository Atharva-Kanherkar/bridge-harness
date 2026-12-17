//! Supervised persistent-warm bridge to the local Apple Silicon Metal speech runtime.
//!
//! Detection is metadata-only. Models are downloaded explicitly with SHA-256
//! verification and stored per model under `<data_dir>/voice/local/models/<id>/`
//! sharing one checksum-pinned `libtranscribe.dylib` Metal runtime.
//!
//! Once a model is loaded in `bridge-voice-helper`, the helper process stays
//! warm across takes so subsequent dictations start in < 1 ms instead of
//! cold-loading the model every time.

use super::{
    catalog,
    local::{EngineFailure, LocalVoiceService, VoiceProvider, VoiceStream},
};
use crate::{adapters, process_ledger, BridgeError};
use bridge_protocol::messages as wire;
use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, Mutex,
};
use std::thread;
use std::time::Duration;

const READY_TIMEOUT: Duration = Duration::from_secs(25);
const INFERENCE_TIMEOUT: Duration = Duration::from_secs(12);
const MAX_FRAME_BYTES: usize = 64 * 1024;

const COMMAND_APPEND: u8 = 1;
const COMMAND_FINISH: u8 = 2;
const COMMAND_CANCEL: u8 = 3;
const COMMAND_START: u8 = 4;
const COMMAND_SHUTDOWN: u8 = 5;

const RESPONSE_READY: u8 = 0x80;
const RESPONSE_PARTIAL: u8 = 0x81;
const RESPONSE_FINAL: u8 = 0x82;
const RESPONSE_CLOSED: u8 = 0x83;
const RESPONSE_STREAM_STARTED: u8 = 0x84;
const RESPONSE_ACK: u8 = 0x85;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RuntimeManifest {
    schema_version: u32,
    engine_version: String,
    runtime_sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ModelManifest {
    schema_version: u32,
    model_id: String,
    file_name: String,
    sha256: String,
}

#[derive(Debug)]
enum HelperFrame {
    Ready,
    StreamStarted,
    Ack,
    Partial(String),
    Final(String),
    Closed,
}

struct WarmHelper {
    child: Child,
    stdin: ChildStdin,
    frames: mpsc::Receiver<Result<HelperFrame, EngineFailure>>,
    _launch: Option<process_ledger::LaunchGuard>,
}

impl WarmHelper {
    fn shutdown_and_reap(mut self) {
        let _ = write_frame(&mut self.stdin, COMMAND_SHUTDOWN, &[]);
        drop(self.stdin);
        let pid = self.child.id();
        let deadline = std::time::Instant::now() + Duration::from_millis(300);
        while std::time::Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            thread::sleep(Duration::from_millis(15));
        }
        let _ = adapters::terminate_process_group(pid);
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub struct MetalHelperProvider {
    helper: PathBuf,
    runtime_lib: PathBuf,
    model_path: PathBuf,
    languages: Vec<String>,
    language_hint: Option<String>,
    supervised: bool,
    warm: Arc<Mutex<Option<WarmHelper>>>,
}

impl Drop for MetalHelperProvider {
    fn drop(&mut self) {
        if let Some(helper) = self.warm.lock().unwrap().take() {
            helper.shutdown_and_reap();
        }
    }
}

impl MetalHelperProvider {
    pub fn discover(data_dir: &Path, model_id: &str, language: Option<String>) -> Option<Self> {
        let spec = catalog::find_local_model(model_id)?;
        let helper = resolve_helper()?;
        let runtime_lib = runtime_dir(data_dir).join("lib");
        let model_path = model_gguf_path(data_dir, spec);
        if !executable(&helper) || !runtime_installed(data_dir) || !model_installed(data_dir, spec) {
            return None;
        }
        Some(Self {
            helper,
            runtime_lib,
            model_path,
            languages: spec.languages.iter().map(|s| (*s).to_owned()).collect(),
            language_hint: language.filter(|l| !l.trim().is_empty() && l != "auto"),
            supervised: true,
            warm: Arc::new(Mutex::new(None)),
        })
    }

    #[cfg(test)]
    fn for_test(helper: PathBuf, runtime_lib: PathBuf, model_path: PathBuf) -> Self {
        Self {
            helper,
            runtime_lib,
            model_path,
            languages: vec!["en".into()],
            language_hint: None,
            supervised: false,
            warm: Arc::new(Mutex::new(None)),
        }
    }

    fn spawn_warm(&self, cancelled: &Arc<AtomicBool>) -> Result<WarmHelper, EngineFailure> {
        let mut command = std::process::Command::new(&self.helper);
        command
            .arg(&self.runtime_lib)
            .arg(&self.model_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        adapters::configure_process_group(&mut command);

        let mut child = command.spawn().map_err(|_| EngineFailure::Unavailable)?;
        let launch = self.supervised.then(|| {
            let model_label = self
                .model_path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("local-model");
            process_ledger::record_launch("voice_helper", model_label, child.id())
        });

        let Some(stdin) = child.stdin.take() else {
            let _ = adapters::terminate_process_group(child.id());
            let _ = child.kill();
            let _ = child.wait();
            return Err(EngineFailure::Unavailable);
        };
        let Some(stdout) = child.stdout.take() else {
            let _ = adapters::terminate_process_group(child.id());
            let _ = child.kill();
            let _ = child.wait();
            return Err(EngineFailure::Unavailable);
        };

        let (tx, rx) = mpsc::channel();
        thread::Builder::new()
            .name("bridge-voice-helper-stdout".into())
            .spawn(move || read_frames_loop(stdout, tx))
            .map_err(|_| EngineFailure::Unavailable)?;

        let helper = WarmHelper {
            child,
            stdin,
            frames: rx,
            _launch: launch,
        };

        // Wait for RESPONSE_READY while observing cancellation.
        let deadline = std::time::Instant::now() + READY_TIMEOUT;
        loop {
            if cancelled.load(Ordering::Acquire) {
                helper.shutdown_and_reap();
                return Err(EngineFailure::Unavailable);
            }
            let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now()) else {
                helper.shutdown_and_reap();
                return Err(EngineFailure::Unavailable);
            };
            match helper
                .frames
                .recv_timeout(remaining.min(Duration::from_millis(50)))
            {
                Ok(Ok(HelperFrame::Ready)) => return Ok(helper),
                Ok(Ok(_)) | Ok(Err(_)) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    helper.shutdown_and_reap();
                    return Err(EngineFailure::Unavailable);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
            }
        }
    }
}

impl VoiceProvider for MetalHelperProvider {
    fn supported_locales(&self) -> Vec<String> {
        self.languages.clone()
    }

    fn start(&self, cancelled: Arc<AtomicBool>) -> Result<Box<dyn VoiceStream>, EngineFailure> {
        // Reuse an already-warm helper if healthy; otherwise spawn fresh.
        let mut helper = match self.warm.lock().unwrap().take() {
            Some(mut existing) => {
                if matches!(existing.child.try_wait(), Ok(None)) {
                    existing
                } else {
                    existing.shutdown_and_reap();
                    self.spawn_warm(&cancelled)?
                }
            }
            None => self.spawn_warm(&cancelled)?,
        };

        let lang_bytes = self
            .language_hint
            .as_deref()
            .unwrap_or("")
            .as_bytes();
        if write_frame(&mut helper.stdin, COMMAND_START, lang_bytes).is_err()
            || !matches!(
                recv_with_cancel(&helper.frames, &cancelled, INFERENCE_TIMEOUT),
                Ok(HelperFrame::StreamStarted)
            )
        {
            // Warm helper may have gone stale; kill and retry once cleanly.
            helper.shutdown_and_reap();
            if cancelled.load(Ordering::Acquire) {
                return Err(EngineFailure::Unavailable);
            }
            helper = self.spawn_warm(&cancelled)?;
            write_frame(&mut helper.stdin, COMMAND_START, lang_bytes)
                .map_err(|_| EngineFailure::Inference)?;
            match recv_with_cancel(&helper.frames, &cancelled, INFERENCE_TIMEOUT) {
                Ok(HelperFrame::StreamStarted) => {}
                _ => {
                    helper.shutdown_and_reap();
                    return Err(EngineFailure::Inference);
                }
            }
        }

        Ok(Box::new(MetalHelperStream {
            helper: Some(helper),
            pool: self.warm.clone(),
            cancelled,
            healthy: true,
        }))
    }
}

struct MetalHelperStream {
    helper: Option<WarmHelper>,
    pool: Arc<Mutex<Option<WarmHelper>>>,
    cancelled: Arc<AtomicBool>,
    healthy: bool,
}

impl VoiceStream for MetalHelperStream {
    fn append(&mut self, pcm: &[i16]) -> Result<Option<String>, EngineFailure> {
        let Some(helper) = self.helper.as_mut() else {
            return Err(EngineFailure::Inference);
        };
        let mut bytes = Vec::with_capacity(pcm.len() * 2);
        for &sample in pcm {
            bytes.extend_from_slice(&sample.to_le_bytes());
        }
        if write_frame(&mut helper.stdin, COMMAND_APPEND, &bytes).is_err() {
            self.healthy = false;
            return Err(EngineFailure::Inference);
        }
        match recv_with_cancel(&helper.frames, &self.cancelled, INFERENCE_TIMEOUT) {
            Ok(HelperFrame::Partial(text)) => Ok(Some(text)),
            Ok(HelperFrame::Ack) => Ok(None),
            _ => {
                self.healthy = false;
                Err(EngineFailure::Inference)
            }
        }
    }

    fn finish(&mut self) -> Result<String, EngineFailure> {
        let Some(mut helper) = self.helper.take() else {
            return Err(EngineFailure::Inference);
        };
        if write_frame(&mut helper.stdin, COMMAND_FINISH, &[]).is_err() {
            helper.shutdown_and_reap();
            return Err(EngineFailure::Inference);
        }
        let text = match recv_with_cancel(&helper.frames, &self.cancelled, INFERENCE_TIMEOUT) {
            Ok(HelperFrame::Final(text)) => text,
            _ => {
                helper.shutdown_and_reap();
                return Err(EngineFailure::Inference);
            }
        };
        match recv_with_cancel(&helper.frames, &self.cancelled, INFERENCE_TIMEOUT) {
            Ok(HelperFrame::Closed) => {
                // Return the live helper to the warm pool for < 1 ms next start!
                let mut pool = self.pool.lock().unwrap();
                if let Some(old) = pool.replace(helper) {
                    old.shutdown_and_reap();
                }
                Ok(text)
            }
            _ => {
                helper.shutdown_and_reap();
                Err(EngineFailure::Inference)
            }
        }
    }
}

impl Drop for MetalHelperStream {
    fn drop(&mut self) {
        let Some(mut helper) = self.helper.take() else {
            return;
        };
        // If the stream was cancelled while healthy, try a fast in-process reset
        // so the model stays warm; otherwise kill and reap immediately.
        if self.healthy
            && write_frame(&mut helper.stdin, COMMAND_CANCEL, &[]).is_ok()
            && matches!(
                helper.frames.recv_timeout(Duration::from_millis(500)),
                Ok(Ok(HelperFrame::Closed))
            )
        {
            let mut pool = self.pool.lock().unwrap();
            if let Some(old) = pool.replace(helper) {
                old.shutdown_and_reap();
            }
            return;
        }
        helper.shutdown_and_reap();
    }
}

fn write_frame(stdin: &mut ChildStdin, cmd: u8, payload: &[u8]) -> std::io::Result<()> {
    let len = payload.len() as u32;
    let header = [
        cmd,
        (len & 0xff) as u8,
        ((len >> 8) & 0xff) as u8,
        ((len >> 16) & 0xff) as u8,
        ((len >> 24) & 0xff) as u8,
    ];
    stdin.write_all(&header)?;
    if !payload.is_empty() {
        stdin.write_all(payload)?;
    }
    stdin.flush()
}

fn read_frames_loop(
    mut stdout: std::process::ChildStdout,
    tx: mpsc::Sender<Result<HelperFrame, EngineFailure>>,
) {
    let mut header = [0u8; 5];
    loop {
        if stdout.read_exact(&mut header).is_err() {
            let _ = tx.send(Err(EngineFailure::Inference));
            return;
        }
        let kind = header[0];
        let len = u32::from_le_bytes([header[1], header[2], header[3], header[4]]) as usize;
        if len > MAX_FRAME_BYTES {
            let _ = tx.send(Err(EngineFailure::Inference));
            return;
        }
        let mut payload = vec![0u8; len];
        if len > 0 && stdout.read_exact(&mut payload).is_err() {
            let _ = tx.send(Err(EngineFailure::Inference));
            return;
        }
        let frame = match kind {
            RESPONSE_READY => Ok(HelperFrame::Ready),
            RESPONSE_STREAM_STARTED => Ok(HelperFrame::StreamStarted),
            RESPONSE_ACK => Ok(HelperFrame::Ack),
            RESPONSE_CLOSED => Ok(HelperFrame::Closed),
            RESPONSE_PARTIAL => String::from_utf8(payload)
                .map(HelperFrame::Partial)
                .map_err(|_| EngineFailure::Inference),
            RESPONSE_FINAL => String::from_utf8(payload)
                .map(HelperFrame::Final)
                .map_err(|_| EngineFailure::Inference),
            _ => Err(EngineFailure::Inference),
        };
        let err = frame.is_err();
        if tx.send(frame).is_err() || err {
            return;
        }
    }
}

fn recv_with_cancel(
    rx: &mpsc::Receiver<Result<HelperFrame, EngineFailure>>,
    cancelled: &Arc<AtomicBool>,
    timeout: Duration,
) -> Result<HelperFrame, EngineFailure> {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if cancelled.load(Ordering::Acquire) {
            return Err(EngineFailure::Unavailable);
        }
        let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now()) else {
            return Err(EngineFailure::Inference);
        };
        match rx.recv_timeout(remaining.min(Duration::from_millis(50))) {
            Ok(result) => return result,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => return Err(EngineFailure::Inference),
        }
    }
}

fn executable(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(path).is_ok_and(|metadata| metadata.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn resolve_helper() -> Option<PathBuf> {
    if let Some(override_path) = std::env::var_os("BRIDGE_VOICE_HELPER") {
        let p = PathBuf::from(override_path);
        if executable(&p) {
            return Some(p);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let bundled = dir.join("bridge-voice-helper");
            if executable(&bundled) {
                return Some(bundled);
            }
        }
    }
    let arch = match std::env::consts::ARCH {
        "aarch64" => "aarch64",
        "x86_64" => "x86_64",
        _ => return None,
    };
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join(format!("../binaries/bridge-voice-helper-{arch}-apple-darwin"));
    executable(&dev).then_some(dev)
}

fn voice_local_root(data_dir: &Path) -> PathBuf {
    data_dir.join("voice/local")
}

fn runtime_dir(data_dir: &Path) -> PathBuf {
    voice_local_root(data_dir).join("runtime")
}

fn runtime_lib_path(data_dir: &Path) -> PathBuf {
    runtime_dir(data_dir).join("lib/libtranscribe.dylib")
}

fn model_dir(data_dir: &Path, model_id: &str) -> PathBuf {
    voice_local_root(data_dir).join("models").join(model_id)
}

fn model_gguf_path(data_dir: &Path, spec: &catalog::LocalModelSpec) -> PathBuf {
    model_dir(data_dir, spec.id).join(spec.file_name)
}

pub fn runtime_installed(data_dir: &Path) -> bool {
    let Some(asset) = catalog::METAL_RUNTIME else {
        return false;
    };
    let manifest_path = runtime_dir(data_dir).join("runtime.json");
    let Ok(bytes) = fs::read(&manifest_path) else {
        return false;
    };
    let Ok(manifest) = serde_json::from_slice::<RuntimeManifest>(&bytes) else {
        return false;
    };
    manifest.schema_version == 2
        && manifest.engine_version == catalog::ENGINE_VERSION
        && manifest.runtime_sha256 == asset.sha256
        && runtime_lib_path(data_dir).is_file()
}

pub fn model_installed(data_dir: &Path, spec: &catalog::LocalModelSpec) -> bool {
    let manifest_path = model_dir(data_dir, spec.id).join("model.json");
    let Ok(bytes) = fs::read(&manifest_path) else {
        return false;
    };
    let Ok(manifest) = serde_json::from_slice::<ModelManifest>(&bytes) else {
        return false;
    };
    manifest.schema_version == 2
        && manifest.model_id == spec.id
        && manifest.file_name == spec.file_name
        && manifest.sha256 == spec.sha256
        && model_gguf_path(data_dir, spec).is_file()
}

pub fn is_model_installed(data_dir: &Path, model_id: &str) -> bool {
    catalog::find_local_model(model_id)
        .is_some_and(|spec| runtime_installed(data_dir) && model_installed(data_dir, spec))
}

pub fn installed_provider(
    data_dir: &Path,
    active_model_id: &str,
    language: Option<String>,
) -> Option<Arc<dyn VoiceProvider>> {
    MetalHelperProvider::discover(data_dir, active_model_id, language)
        .map(|p| Arc::new(p) as Arc<dyn VoiceProvider>)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SetupPhase {
    NotInstalled,
    DownloadingRuntime,
    DownloadingModel,
    Installing,
    Ready,
    Failed,
}

#[derive(Debug, Clone)]
struct SetupState {
    phase: SetupPhase,
    model_id: String,
    download_bytes: u64,
    downloaded_bytes: u64,
    reason: Option<String>,
}

impl Default for SetupState {
    fn default() -> Self {
        let model = catalog::default_local_model();
        Self {
            phase: SetupPhase::NotInstalled,
            model_id: model.id.to_owned(),
            download_bytes: model.download_bytes,
            downloaded_bytes: 0,
            reason: None,
        }
    }
}

pub struct InstallManager {
    data_dir: Option<PathBuf>,
    state: Arc<Mutex<SetupState>>,
}

impl Default for InstallManager {
    fn default() -> Self {
        Self {
            data_dir: None,
            state: Arc::new(Mutex::new(SetupState::default())),
        }
    }
}

impl InstallManager {
    pub fn new(data_dir: PathBuf) -> Self {
        Self {
            data_dir: Some(data_dir),
            state: Arc::new(Mutex::new(SetupState::default())),
        }
    }

    pub fn is_model_installed(&self, model_id: &str) -> bool {
        self.data_dir
            .as_deref()
            .is_some_and(|dir| is_model_installed(dir, model_id))
    }

    pub fn status(&self, active_model_id: &str) -> wire::VoiceLocalStatusResult {
        let spec = catalog::find_local_model(active_model_id)
            .unwrap_or_else(catalog::default_local_model);
        let state = self.state.lock().unwrap().clone();
        let in_flight = matches!(
            state.phase,
            SetupPhase::DownloadingRuntime | SetupPhase::DownloadingModel | SetupPhase::Installing
        );
        if in_flight {
            return wire::VoiceLocalStatusResult {
                state: phase_to_wire(state.phase),
                engine_version: catalog::ENGINE_VERSION.to_owned(),
                model_id: state.model_id,
                locale: spec.languages.first().copied().unwrap_or("en").to_owned(),
                download_bytes: state.download_bytes,
                installed_bytes: state.download_bytes,
                downloaded_bytes: state.downloaded_bytes,
                reason: state.reason,
            };
        }
        let Some(data_dir) = self.data_dir.as_deref() else {
            return wire::VoiceLocalStatusResult {
                state: wire::VoiceLocalSetupState::Unsupported,
                engine_version: catalog::ENGINE_VERSION.to_owned(),
                model_id: spec.id.to_owned(),
                locale: spec.languages.first().copied().unwrap_or("en").to_owned(),
                download_bytes: spec.download_bytes,
                installed_bytes: spec.download_bytes,
                downloaded_bytes: 0,
                reason: Some("Local voice storage is not configured".into()),
            };
        };
        if catalog::METAL_RUNTIME.is_none() || resolve_helper().is_none() {
            return wire::VoiceLocalStatusResult {
                state: wire::VoiceLocalSetupState::Unsupported,
                engine_version: catalog::ENGINE_VERSION.to_owned(),
                model_id: spec.id.to_owned(),
                locale: spec.languages.first().copied().unwrap_or("en").to_owned(),
                download_bytes: spec.download_bytes,
                installed_bytes: spec.download_bytes,
                downloaded_bytes: 0,
                reason: Some("Local Metal dictation requires Apple Silicon macOS with bridge-voice-helper".into()),
            };
        }
        if is_model_installed(data_dir, spec.id) {
            return wire::VoiceLocalStatusResult {
                state: wire::VoiceLocalSetupState::Ready,
                engine_version: catalog::ENGINE_VERSION.to_owned(),
                model_id: spec.id.to_owned(),
                locale: spec.languages.first().copied().unwrap_or("en").to_owned(),
                download_bytes: spec.download_bytes,
                installed_bytes: spec.download_bytes,
                downloaded_bytes: spec.download_bytes,
                reason: None,
            };
        }
        let runtime_bytes = if runtime_installed(data_dir) {
            0
        } else {
            catalog::METAL_RUNTIME.map_or(0, |r| r.bytes)
        };
        wire::VoiceLocalStatusResult {
            state: if state.phase == SetupPhase::Failed && state.model_id == spec.id {
                wire::VoiceLocalSetupState::Failed
            } else {
                wire::VoiceLocalSetupState::NotInstalled
            },
            engine_version: catalog::ENGINE_VERSION.to_owned(),
            model_id: spec.id.to_owned(),
            locale: spec.languages.first().copied().unwrap_or("en").to_owned(),
            download_bytes: spec.download_bytes + runtime_bytes,
            installed_bytes: spec.download_bytes + runtime_bytes,
            downloaded_bytes: 0,
            reason: if state.phase == SetupPhase::Failed && state.model_id == spec.id {
                state.reason
            } else {
                None
            },
        }
    }

    pub fn start_setup(
        &self,
        model_id: &str,
        language: Option<String>,
        provider_slot: Arc<Mutex<Option<Arc<dyn VoiceProvider>>>>,
    ) -> Result<wire::VoiceLocalStatusResult, BridgeError> {
        let spec = catalog::find_local_model(model_id)
            .ok_or_else(|| BridgeError::Invalid(format!("Unknown local model: {model_id}")))?;
        let Some(data_dir) = self.data_dir.clone() else {
            return Err(BridgeError::Invalid(
                "Local voice storage is not configured".into(),
            ));
        };
        let Some(runtime_asset) = catalog::METAL_RUNTIME else {
            return Err(BridgeError::Invalid(
                "Local Metal dictation is only supported on Apple Silicon macOS".into(),
            ));
        };
        if resolve_helper().is_none() {
            return Err(BridgeError::Invalid(
                "Local voice helper binary is missing from this build".into(),
            ));
        }

        if is_model_installed(&data_dir, spec.id) {
            if let Some(provider) = installed_provider(&data_dir, spec.id, language) {
                *provider_slot.lock().unwrap() = Some(provider);
            }
            return Ok(self.status(spec.id));
        }

        let need_runtime = !runtime_installed(&data_dir);
        let total_bytes = spec.download_bytes + if need_runtime { runtime_asset.bytes } else { 0 };
        {
            let mut state = self.state.lock().unwrap();
            if matches!(
                state.phase,
                SetupPhase::DownloadingRuntime
                    | SetupPhase::DownloadingModel
                    | SetupPhase::Installing
            ) {
                return Ok(self.status(&state.model_id));
            }
            state.phase = if need_runtime {
                SetupPhase::DownloadingRuntime
            } else {
                SetupPhase::DownloadingModel
            };
            state.model_id = spec.id.to_owned();
            state.download_bytes = total_bytes;
            state.downloaded_bytes = 0;
            state.reason = None;
        }

        let state_arc = self.state.clone();
        thread::Builder::new()
            .name("bridge-voice-install".into())
            .spawn(move || {
                let result = run_install(
                    &data_dir,
                    spec,
                    need_runtime,
                    &state_arc,
                    language,
                    provider_slot,
                );
                let mut state = state_arc.lock().unwrap();
                match result {
                    Ok(()) => {
                        state.phase = SetupPhase::Ready;
                        state.downloaded_bytes = state.download_bytes;
                        state.reason = None;
                    }
                    Err(err) => {
                        state.phase = SetupPhase::Failed;
                        state.reason = Some(err);
                    }
                }
            })
            .map_err(|_| BridgeError::Invalid("Could not start local voice installer".into()))?;

        Ok(self.status(spec.id))
    }

    pub fn remove(
        &self,
        model_id: Option<&str>,
        active_model_id: &str,
        service: &LocalVoiceService,
    ) -> Result<wire::VoiceLocalStatusResult, BridgeError> {
        if service.is_busy() {
            return Err(BridgeError::Invalid(
                "Finish or cancel dictation before removing local speech files".into(),
            ));
        }
        {
            let state = self.state.lock().unwrap();
            if matches!(
                state.phase,
                SetupPhase::DownloadingRuntime
                    | SetupPhase::DownloadingModel
                    | SetupPhase::Installing
            ) {
                return Err(BridgeError::Invalid(
                    "Wait for the active download to finish before removing files".into(),
                ));
            }
        }
        let Some(data_dir) = self.data_dir.as_deref() else {
            return Ok(self.status(active_model_id));
        };

        match model_id {
            Some(id) => {
                if catalog::find_local_model(id).is_none() {
                    return Err(BridgeError::Invalid(format!("Unknown local model: {id}")));
                }
                if id == active_model_id {
                    service.set_provider(None);
                }
                let dir = model_dir(data_dir, id);
                if dir.exists() {
                    fs::remove_dir_all(&dir)?;
                }
            }
            None => {
                service.set_provider(None);
                let root = voice_local_root(data_dir);
                if root.exists() {
                    fs::remove_dir_all(&root)?;
                }
            }
        }
        let mut state = self.state.lock().unwrap();
        state.phase = SetupPhase::NotInstalled;
        state.downloaded_bytes = 0;
        state.reason = None;
        drop(state);
        Ok(self.status(active_model_id))
    }
}

fn phase_to_wire(phase: SetupPhase) -> wire::VoiceLocalSetupState {
    match phase {
        SetupPhase::NotInstalled => wire::VoiceLocalSetupState::NotInstalled,
        SetupPhase::DownloadingRuntime => wire::VoiceLocalSetupState::DownloadingRuntime,
        SetupPhase::DownloadingModel => wire::VoiceLocalSetupState::DownloadingModel,
        SetupPhase::Installing => wire::VoiceLocalSetupState::Installing,
        SetupPhase::Ready => wire::VoiceLocalSetupState::Ready,
        SetupPhase::Failed => wire::VoiceLocalSetupState::Failed,
    }
}

fn run_install(
    data_dir: &Path,
    spec: &catalog::LocalModelSpec,
    need_runtime: bool,
    state: &Arc<Mutex<SetupState>>,
    language: Option<String>,
    provider_slot: Arc<Mutex<Option<Arc<dyn VoiceProvider>>>>,
) -> Result<(), String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|e| format!("HTTP client setup failed: {e}"))?;

    let mut base_downloaded = 0u64;
    if need_runtime {
        let asset = catalog::METAL_RUNTIME.ok_or("Unsupported platform")?;
        let tmp_dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let tgz_path = tmp_dir.path().join("metal-runtime.tgz");
        download_verified(
            &client,
            asset.url,
            &tgz_path,
            asset.bytes,
            asset.sha256,
            |n| {
                state.lock().unwrap().downloaded_bytes = n;
            },
        )?;
        base_downloaded = asset.bytes;
        extract_metal_runtime(&tgz_path, &runtime_dir(data_dir), &asset)?;
    }

    {
        let mut s = state.lock().unwrap();
        s.phase = SetupPhase::DownloadingModel;
        s.downloaded_bytes = base_downloaded;
    }

    let dest_dir = model_dir(data_dir, spec.id);
    fs::create_dir_all(&dest_dir).map_err(|e| format!("Could not create model dir: {e}"))?;
    let tmp_model = dest_dir.join(format!("{}.part", spec.file_name));
    download_verified(
        &client,
        spec.url,
        &tmp_model,
        spec.download_bytes,
        spec.sha256,
        |n| {
            state.lock().unwrap().downloaded_bytes = base_downloaded + n;
        },
    )?;

    {
        state.lock().unwrap().phase = SetupPhase::Installing;
    }

    let final_model = model_gguf_path(data_dir, spec);
    fs::rename(&tmp_model, &final_model).map_err(|e| format!("Could not commit model: {e}"))?;
    let manifest = ModelManifest {
        schema_version: 2,
        model_id: spec.id.to_owned(),
        file_name: spec.file_name.to_owned(),
        sha256: spec.sha256.to_owned(),
    };
    let manifest_bytes = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
    fs::write(dest_dir.join("model.json"), manifest_bytes)
        .map_err(|e| format!("Could not write model manifest: {e}"))?;

    if let Some(provider) = installed_provider(data_dir, spec.id, language) {
        *provider_slot.lock().unwrap() = Some(provider);
    }
    Ok(())
}

fn download_verified<F: FnMut(u64)>(
    client: &reqwest::blocking::Client,
    url: &str,
    dest: &Path,
    expected_bytes: u64,
    expected_sha256: &str,
    mut on_progress: F,
) -> Result<(), String> {
    let mut response = client
        .get(url)
        .send()
        .map_err(|e| format!("Download failed: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("Download returned HTTP {}", response.status()));
    }
    let mut file = File::create(dest).map_err(|e| format!("Could not create temp file: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut written = 0u64;
    loop {
        let n = response
            .read(&mut buf)
            .map_err(|e| format!("Download interrupted: {e}"))?;
        if n == 0 {
            break;
        }
        file.write_all(&buf[..n])
            .map_err(|e| format!("Write failed: {e}"))?;
        hasher.update(&buf[..n]);
        written += n as u64;
        if written > expected_bytes + 1024 * 1024 {
            let _ = fs::remove_file(dest);
            return Err("Downloaded file exceeded expected size".into());
        }
        on_progress(written);
    }
    file.flush().map_err(|e| e.to_string())?;
    let actual_hash = format!("{:x}", hasher.finalize());
    if actual_hash != expected_sha256 {
        let _ = fs::remove_file(dest);
        return Err(format!(
            "Checksum mismatch (expected {expected_sha256}, got {actual_hash})"
        ));
    }
    Ok(())
}

fn extract_metal_runtime(
    tgz_path: &Path,
    dest_root: &Path,
    asset: &catalog::RuntimeAsset,
) -> Result<(), String> {
    let file = File::open(tgz_path).map_err(|e| e.to_string())?;
    let mut archive = tar::Archive::new(GzDecoder::new(file));
    let lib_dir = dest_root.join("lib");
    fs::create_dir_all(&lib_dir).map_err(|e| e.to_string())?;
    let mut found = false;
    for entry in archive.entries().map_err(|e| e.to_string())? {
        let mut entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path().map_err(|e| e.to_string())?;
        let path_str = path.to_string_lossy();
        if let Some(rel) = path_str.strip_prefix("package/") {
            if rel.is_empty()
                || rel.contains("..")
                || rel.contains('/')
                || rel.contains('\\')
                || !rel.ends_with(".dylib")
            {
                continue;
            }
            if path_str == asset.lib_entry {
                found = true;
            }
            let out_path = lib_dir.join(rel);
            let mut out = File::create(&out_path).map_err(|e| e.to_string())?;
            std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
        }
    }
    if !found {
        return Err("Metal runtime library missing from archive".into());
    }
    let manifest = RuntimeManifest {
        schema_version: 2,
        engine_version: catalog::ENGINE_VERSION.to_owned(),
        runtime_sha256: asset.sha256.to_owned(),
    };
    let bytes = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
    fs::write(dest_root.join("runtime.json"), bytes).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_protocol_roundtrip_with_fake_warm_helper() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("fake-helper.py");
        fs::write(
            &script,
            r#"#!/usr/bin/env python3
import struct, sys

def send(kind, payload=b""):
    sys.stdout.buffer.write(struct.pack("<BI", kind, len(payload)) + payload)
    sys.stdout.buffer.flush()

send(0x80) # READY
while True:
    hdr = sys.stdin.buffer.read(5)
    if len(hdr) < 5:
        break
    cmd, length = struct.unpack("<BI", hdr)
    data = sys.stdin.buffer.read(length) if length else b""
    if cmd == 5: # SHUTDOWN
        break
    elif cmd == 4: # START
        send(0x84) # STREAM_STARTED
    elif cmd == 1: # APPEND
        send(0x81, b"hello") # PARTIAL
    elif cmd == 2: # FINISH
        send(0x82, b"hello world") # FINAL
        send(0x83) # CLOSED
    elif cmd == 3: # CANCEL
        send(0x83) # CLOSED
"#,
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let provider = MetalHelperProvider::for_test(
            script,
            dir.path().join("lib.dylib"),
            dir.path().join("model.gguf"),
        );

        // Take 1: spawns warm helper
        let cancel1 = Arc::new(AtomicBool::new(false));
        let mut s1 = provider.start(cancel1).unwrap();
        assert_eq!(s1.append(&[0i16; 160]).unwrap().as_deref(), Some("hello"));
        assert_eq!(s1.finish().unwrap(), "hello world");

        // Take 2: reuses the SAME warm helper process!
        assert!(provider.warm.lock().unwrap().is_some());
        let cancel2 = Arc::new(AtomicBool::new(false));
        let mut s2 = provider.start(cancel2).unwrap();
        assert_eq!(s2.append(&[0i16; 160]).unwrap().as_deref(), Some("hello"));
        assert_eq!(s2.finish().unwrap(), "hello world");
    }
}
