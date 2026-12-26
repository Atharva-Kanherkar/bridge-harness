//! Supervised persistent-warm bridge to the local Apple Silicon Metal speech runtime.
//!
//! Detection is metadata-only. Models are downloaded explicitly with SHA-256
//! verification and stored per model under `<data_dir>/voice/local/models/<id>/`
//! sharing one checksum-pinned `libtranscribe.dylib` Metal runtime.
//!
//! Once a model is loaded in `bridge-voice-helper`, the helper process stays
//! warm across takes until an idle timeout or provider switch so subsequent
//! dictations start in < 1 ms without holding RAM forever.

use super::{
    catalog,
    local::{EngineFailure, LocalVoiceService, VoiceProvider, VoiceStream},
};
use crate::{adapters, diagnostics, process_ledger, BridgeError};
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
    mpsc, Arc, Condvar, Mutex, MutexGuard, PoisonError,
};
use std::thread;
use std::time::{Duration, Instant};

const READY_TIMEOUT: Duration = Duration::from_secs(25);
const INFERENCE_TIMEOUT: Duration = Duration::from_secs(12);
const FINISH_TIMEOUT: Duration = Duration::from_secs(25);
const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const MIN_IDLE_TIMEOUT_SECS: u64 = 30;
const MAX_IDLE_TIMEOUT_SECS: u64 = 3600;
const MAX_FRAME_BYTES: usize = 64 * 1024;

fn configured_idle_timeout() -> Duration {
    std::env::var("BRIDGE_VOICE_IDLE_TIMEOUT_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|secs| Duration::from_secs(secs.clamp(MIN_IDLE_TIMEOUT_SECS, MAX_IDLE_TIMEOUT_SECS)))
        .unwrap_or(DEFAULT_IDLE_TIMEOUT)
}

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
const RESPONSE_ERROR: u8 = 0xff;

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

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
        drop(write_frame(&mut self.stdin, COMMAND_SHUTDOWN, &[]));
        drop(self.stdin);
        let pid = self.child.id();
        let deadline = Instant::now() + Duration::from_millis(300);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            thread::sleep(Duration::from_millis(15));
        }
        let _ = adapters::terminate_process_group(pid);
        drop(self.child.kill());
        drop(self.child.wait());
    }

    fn kill_and_reap(mut self) {
        drop(self.stdin);
        let pid = self.child.id();
        let _ = adapters::terminate_process_group(pid);
        drop(self.child.kill());
        drop(self.child.wait());
    }
}

struct WarmSlot {
    helper: WarmHelper,
    returned_at: Instant,
}

struct WarmPoolState {
    slot: Option<WarmSlot>,
    closed: bool,
    reaper_running: bool,
    warming: bool,
    prewarm_cancel: Option<Arc<AtomicBool>>,
}

struct WarmPool {
    inner: Mutex<WarmPoolState>,
    cv: Condvar,
    idle_timeout: Duration,
}

impl WarmPool {
    fn new(idle_timeout: Duration) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(WarmPoolState {
                slot: None,
                closed: false,
                reaper_running: false,
                warming: false,
                prewarm_cancel: None,
            }),
            cv: Condvar::new(),
            idle_timeout,
        })
    }

    fn take_or_wait(&self, cancelled: &Arc<AtomicBool>) -> Option<WarmHelper> {
        let mut state = lock_unpoisoned(&self.inner);
        loop {
            if let Some(slot) = state.slot.take() {
                self.cv.notify_all();
                return Some(slot.helper);
            }
            if !state.warming || state.closed || cancelled.load(Ordering::Acquire) {
                return None;
            }
            let (guard, _) = self
                .cv
                .wait_timeout(state, Duration::from_millis(50))
                .unwrap_or_else(PoisonError::into_inner);
            state = guard;
        }
    }

    fn begin_prewarm(&self) -> Option<Arc<AtomicBool>> {
        let mut state = lock_unpoisoned(&self.inner);
        if state.closed || state.slot.is_some() || state.warming {
            return None;
        }
        let cancel = Arc::new(AtomicBool::new(false));
        state.warming = true;
        state.prewarm_cancel = Some(Arc::clone(&cancel));
        Some(cancel)
    }

    fn finish_prewarm(self: &Arc<Self>, helper: Option<WarmHelper>) {
        let Some(helper) = helper else {
            let mut state = lock_unpoisoned(&self.inner);
            state.warming = false;
            state.prewarm_cancel = None;
            self.cv.notify_all();
            return;
        };
        let mut state = lock_unpoisoned(&self.inner);
        state.warming = false;
        state.prewarm_cancel = None;
        if state.closed {
            self.cv.notify_all();
            drop(state);
            helper.shutdown_and_reap();
            return;
        }
        let displaced = state.slot.replace(WarmSlot {
            helper,
            returned_at: Instant::now(),
        });
        let spawn_reaper = !state.reaper_running;
        if spawn_reaper {
            state.reaper_running = true;
        }
        self.cv.notify_all();
        drop(state);

        if let Some(old) = displaced {
            old.helper.shutdown_and_reap();
        }
        if spawn_reaper {
            self.spawn_reaper();
        }
    }

    fn spawn_reaper(self: &Arc<Self>) {
        let pool = Arc::clone(self);
        if thread::Builder::new()
            .name("bridge-voice-idle-reaper".into())
            .spawn(move || pool.reaper_loop())
            .is_err()
        {
            lock_unpoisoned(&self.inner).reaper_running = false;
        }
    }

    fn put(self: &Arc<Self>, helper: WarmHelper) {
        let mut state = lock_unpoisoned(&self.inner);
        if state.closed {
            drop(state);
            helper.shutdown_and_reap();
            return;
        }
        let displaced = state.slot.replace(WarmSlot {
            helper,
            returned_at: Instant::now(),
        });
        let spawn_reaper = !state.reaper_running;
        if spawn_reaper {
            state.reaper_running = true;
        }
        self.cv.notify_all();
        drop(state);

        if let Some(old) = displaced {
            old.helper.shutdown_and_reap();
        }
        if spawn_reaper {
            self.spawn_reaper();
        }
    }

    fn release(&self, close: bool) {
        let displaced = {
            let mut state = lock_unpoisoned(&self.inner);
            if close {
                state.closed = true;
            }
            if let Some(cancel) = state.prewarm_cancel.as_ref() {
                cancel.store(true, Ordering::Release);
            }
            let slot = state.slot.take();
            self.cv.notify_all();
            slot
        };
        if let Some(slot) = displaced {
            slot.helper.shutdown_and_reap();
        }
    }

    fn reaper_loop(&self) {
        let mut state = lock_unpoisoned(&self.inner);
        loop {
            if state.closed {
                let slot = state.slot.take();
                state.reaper_running = false;
                drop(state);
                if let Some(slot) = slot {
                    slot.helper.shutdown_and_reap();
                }
                return;
            }
            let Some(returned_at) = state.slot.as_ref().map(|slot| slot.returned_at) else {
                state.reaper_running = false;
                return;
            };
            let remaining = self.idle_timeout.saturating_sub(returned_at.elapsed());
            if remaining.is_zero() {
                let slot = state.slot.take();
                drop(state);
                if let Some(slot) = slot {
                    slot.helper.shutdown_and_reap();
                }
                state = lock_unpoisoned(&self.inner);
                continue;
            }
            let (guard, _) = self
                .cv
                .wait_timeout(state, remaining)
                .unwrap_or_else(PoisonError::into_inner);
            state = guard;
        }
    }
}

pub struct MetalHelperProvider {
    model_id: String,
    helper: PathBuf,
    runtime_lib: PathBuf,
    model_path: PathBuf,
    languages: Vec<String>,
    language_hint: Option<String>,
    supervised: bool,
    warm: Arc<WarmPool>,
}

impl Drop for MetalHelperProvider {
    fn drop(&mut self) {
        self.warm.release(true);
    }
}

impl MetalHelperProvider {
    pub fn discover(data_dir: &Path, model_id: &str, language: Option<String>) -> Option<Self> {
        let spec = catalog::find_local_model(model_id)?;
        let helper = resolve_helper()?;
        let runtime_lib = runtime_dir(data_dir).join("lib");
        let model_path = model_gguf_path(data_dir, spec);
        if !executable(&helper) || !runtime_installed(data_dir) || !model_installed(data_dir, spec)
        {
            return None;
        }
        Some(Self {
            model_id: spec.id.to_owned(),
            helper,
            runtime_lib,
            model_path,
            languages: spec.languages.iter().map(|s| (*s).to_owned()).collect(),
            language_hint: normalize_language_hint(language),
            supervised: true,
            warm: WarmPool::new(configured_idle_timeout()),
        })
    }

    #[cfg(test)]
    fn for_test(helper: PathBuf, runtime_lib: PathBuf, model_path: PathBuf) -> Self {
        Self::for_test_with_idle(helper, runtime_lib, model_path, DEFAULT_IDLE_TIMEOUT)
    }

    #[cfg(test)]
    fn for_test_with_idle(
        helper: PathBuf,
        runtime_lib: PathBuf,
        model_path: PathBuf,
        idle_timeout: Duration,
    ) -> Self {
        Self {
            model_id: catalog::DEFAULT_LOCAL_MODEL_ID.to_owned(),
            helper,
            runtime_lib,
            model_path,
            languages: vec!["en".into()],
            language_hint: None,
            supervised: false,
            warm: WarmPool::new(idle_timeout),
        }
    }

    fn spawn_warm(&self, cancelled: &Arc<AtomicBool>) -> Result<WarmHelper, EngineFailure> {
        spawn_warm_helper(
            &self.helper,
            &self.runtime_lib,
            &self.model_path,
            self.supervised,
            cancelled,
        )
    }
}

fn spawn_warm_helper(
    helper_path: &Path,
    runtime_lib: &Path,
    model_path: &Path,
    supervised: bool,
    cancelled: &Arc<AtomicBool>,
) -> Result<WarmHelper, EngineFailure> {
    let mut command = std::process::Command::new(helper_path);
    command
        .arg(runtime_lib)
        .arg(model_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    adapters::configure_process_group(&mut command);

    let mut child = command.spawn().map_err(|_| EngineFailure::Unavailable)?;
    let launch = supervised.then(|| {
        let model_label = model_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("local-model");
        process_ledger::record_launch("voice_helper", model_label, child.id())
    });

    let Some(stdin) = child.stdin.take() else {
        terminate_and_reap(&mut child);
        return Err(EngineFailure::Unavailable);
    };
    let Some(stdout) = child.stdout.take() else {
        terminate_and_reap(&mut child);
        return Err(EngineFailure::Unavailable);
    };

    let (tx, rx) = mpsc::channel();
    if thread::Builder::new()
        .name("bridge-voice-helper-stdout".into())
        .spawn(move || read_frames_loop(stdout, tx))
        .is_err()
    {
        drop(stdin);
        terminate_and_reap(&mut child);
        return Err(EngineFailure::Unavailable);
    }

    let helper = WarmHelper {
        child,
        stdin,
        frames: rx,
        _launch: launch,
    };

    // Wait for RESPONSE_READY while observing cancellation.
    let deadline = Instant::now() + READY_TIMEOUT;
    loop {
        if cancelled.load(Ordering::Acquire) {
            helper.kill_and_reap();
            return Err(EngineFailure::Unavailable);
        }
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            helper.kill_and_reap();
            return Err(EngineFailure::Unavailable);
        };
        match helper
            .frames
            .recv_timeout(remaining.min(Duration::from_millis(50)))
        {
            Ok(Ok(HelperFrame::Ready)) => return Ok(helper),
            Ok(Ok(_)) | Ok(Err(_)) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                helper.kill_and_reap();
                return Err(EngineFailure::Unavailable);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
        }
    }
}

pub fn normalize_language_hint(language: Option<String>) -> Option<String> {
    language
        .map(|l| l.trim().to_owned())
        .filter(|l| !l.is_empty() && l != "auto")
}

fn terminate_and_reap(child: &mut Child) {
    let _ = adapters::terminate_process_group(child.id());
    drop(child.kill());
    drop(child.wait());
}

impl VoiceProvider for MetalHelperProvider {
    fn supported_locales(&self) -> Vec<String> {
        self.languages.clone()
    }

    fn model_id(&self) -> Option<&str> {
        Some(&self.model_id)
    }

    fn language_hint(&self) -> Option<&str> {
        self.language_hint.as_deref()
    }

    fn release_warm(&self) {
        self.warm.release(false);
    }

    fn prewarm(&self) {
        let Some(cancel) = self.warm.begin_prewarm() else {
            return;
        };
        let helper_path = self.helper.clone();
        let runtime_lib = self.runtime_lib.clone();
        let model_path = self.model_path.clone();
        let supervised = self.supervised;
        let pool = Arc::clone(&self.warm);
        if thread::Builder::new()
            .name("bridge-voice-prewarm".into())
            .spawn(move || {
                let helper = spawn_warm_helper(
                    &helper_path,
                    &runtime_lib,
                    &model_path,
                    supervised,
                    &cancel,
                )
                .ok();
                pool.finish_prewarm(helper);
            })
            .is_err()
        {
            self.warm.finish_prewarm(None);
        }
    }

    fn start(&self, cancelled: Arc<AtomicBool>) -> Result<Box<dyn VoiceStream>, EngineFailure> {
        // Reuse an already-warm helper (or await an in-flight pre-warm); otherwise spawn fresh.
        let mut helper = match self.warm.take_or_wait(&cancelled) {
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

        let lang_bytes = self.language_hint.as_deref().unwrap_or("").as_bytes();
        if write_frame(&mut helper.stdin, COMMAND_START, lang_bytes).is_err()
            || !matches!(
                recv_with_cancel(&helper.frames, &cancelled, INFERENCE_TIMEOUT),
                Ok(HelperFrame::StreamStarted)
            )
        {
            helper.kill_and_reap();
            if cancelled.load(Ordering::Acquire) {
                return Err(EngineFailure::Unavailable);
            }
            helper = self.spawn_warm(&cancelled)?;
            if write_frame(&mut helper.stdin, COMMAND_START, lang_bytes).is_err()
                || !matches!(
                    recv_with_cancel(&helper.frames, &cancelled, INFERENCE_TIMEOUT),
                    Ok(HelperFrame::StreamStarted)
                )
            {
                helper.kill_and_reap();
                return Err(EngineFailure::Inference);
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
    pool: Arc<WarmPool>,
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
            Err(err) => {
                self.healthy = false;
                Err(err)
            }
            Ok(_) => {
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
            helper.kill_and_reap();
            return Err(EngineFailure::Inference);
        }
        let text = match recv_with_cancel(&helper.frames, &self.cancelled, FINISH_TIMEOUT) {
            Ok(HelperFrame::Final(text)) => text,
            _ => {
                helper.kill_and_reap();
                return Err(EngineFailure::Inference);
            }
        };
        match recv_with_cancel(&helper.frames, &self.cancelled, INFERENCE_TIMEOUT) {
            Ok(HelperFrame::Closed) => {
                self.pool.put(helper);
                Ok(text)
            }
            _ => {
                helper.kill_and_reap();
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
        // Only try a fast reset if the stream is healthy; an interrupted
        // inference clears that flag and is killed and reaped immediately. A
        // cancel between chunks keeps the loaded model for the next take.
        if self.healthy
            && write_frame(&mut helper.stdin, COMMAND_CANCEL, &[]).is_ok()
            && matches!(
                helper.frames.recv_timeout(Duration::from_millis(500)),
                Ok(Ok(HelperFrame::Closed))
            )
        {
            self.pool.put(helper);
            return;
        }
        helper.kill_and_reap();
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
            drop(tx.send(Err(EngineFailure::Inference)));
            return;
        }
        let kind = header[0];
        let len = u32::from_le_bytes([header[1], header[2], header[3], header[4]]) as usize;
        if len > MAX_FRAME_BYTES {
            drop(tx.send(Err(EngineFailure::Inference)));
            return;
        }
        let mut payload = vec![0u8; len];
        if len > 0 && stdout.read_exact(&mut payload).is_err() {
            drop(tx.send(Err(EngineFailure::Inference)));
            return;
        }
        let frame = match kind {
            RESPONSE_READY => Ok(HelperFrame::Ready),
            RESPONSE_STREAM_STARTED => Ok(HelperFrame::StreamStarted),
            RESPONSE_ACK => Ok(HelperFrame::Ack),
            RESPONSE_CLOSED => Ok(HelperFrame::Closed),
            RESPONSE_PARTIAL => Ok(HelperFrame::Partial(decode_text(&payload))),
            RESPONSE_FINAL => Ok(HelperFrame::Final(decode_text(&payload))),
            RESPONSE_ERROR => {
                diagnostics::record(&format!(
                    "local dictation: helper reported {}",
                    error_code(&payload)
                ));
                Err(EngineFailure::Inference)
            }
            _ => Err(EngineFailure::Inference),
        };
        let err = frame.is_err();
        if tx.send(frame).is_err() || err {
            return;
        }
    }
}

/// A streaming model can end a hypothesis inside a multi-byte character. The
/// next one completes it, so show the text without the broken tail.
fn decode_text(payload: &[u8]) -> String {
    String::from_utf8_lossy(payload)
        .trim_end_matches(char::REPLACEMENT_CHARACTER)
        .to_owned()
}

/// The helper sends fixed identifiers here. Keep only identifier characters so
/// a damaged frame can never put transcript text in the log.
fn error_code(payload: &[u8]) -> String {
    payload
        .iter()
        .map(|byte| char::from(*byte))
        .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
        .take(64)
        .collect()
}

fn recv_with_cancel(
    rx: &mpsc::Receiver<Result<HelperFrame, EngineFailure>>,
    cancelled: &Arc<AtomicBool>,
    timeout: Duration,
) -> Result<HelperFrame, EngineFailure> {
    let deadline = Instant::now() + timeout;
    loop {
        if cancelled.load(Ordering::Acquire) {
            return Err(EngineFailure::Unavailable);
        }
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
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

/// Remove the pre-Metal sherpa-onnx layout (`voice/local/installs` and
/// `voice/local/active.json`) so upgrades do not strand ~662 MiB on disk.
pub fn cleanup_legacy_installs(data_dir: &Path) {
    let root = voice_local_root(data_dir);
    let legacy_installs = root.join("installs");
    if legacy_installs.exists() {
        drop(fs::remove_dir_all(&legacy_installs));
    }
    let legacy_active = root.join("active.json");
    if legacy_active.exists() {
        drop(fs::remove_file(&legacy_active));
    }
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
        cleanup_legacy_installs(&data_dir);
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
        let state = lock_unpoisoned(&self.state).clone();
        if is_in_flight(state.phase) {
            return status_from_state(&state, spec);
        }
        let Some(data_dir) = self.data_dir.as_deref() else {
            return unsupported_status(spec, "Local voice storage is not configured");
        };
        if catalog::METAL_RUNTIME.is_none() || resolve_helper().is_none() {
            return unsupported_status(
                spec,
                "Local Metal dictation requires Apple Silicon macOS with bridge-voice-helper",
            );
        }
        if state.phase == SetupPhase::Failed {
            let failed_spec = catalog::find_local_model(&state.model_id).unwrap_or(spec);
            let runtime_bytes = if runtime_installed(data_dir) {
                0
            } else {
                catalog::METAL_RUNTIME.map_or(0, |r| r.bytes)
            };
            return wire::VoiceLocalStatusResult {
                state: wire::VoiceLocalSetupState::Failed,
                engine_version: catalog::ENGINE_VERSION.to_owned(),
                model_id: failed_spec.id.to_owned(),
                locale: failed_spec
                    .languages
                    .first()
                    .copied()
                    .unwrap_or("en")
                    .to_owned(),
                download_bytes: failed_spec.download_bytes + runtime_bytes,
                installed_bytes: failed_spec.download_bytes + runtime_bytes,
                downloaded_bytes: 0,
                reason: state.reason,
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
            state: wire::VoiceLocalSetupState::NotInstalled,
            engine_version: catalog::ENGINE_VERSION.to_owned(),
            model_id: spec.id.to_owned(),
            locale: spec.languages.first().copied().unwrap_or("en").to_owned(),
            download_bytes: spec.download_bytes + runtime_bytes,
            installed_bytes: spec.download_bytes + runtime_bytes,
            downloaded_bytes: 0,
            reason: None,
        }
    }

    pub fn start_setup(
        &self,
        model_id: &str,
        active_model_id: &str,
        on_ready: Arc<dyn Fn() + Send + Sync>,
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
            {
                let mut state = lock_unpoisoned(&self.state);
                if state.phase == SetupPhase::Failed && state.model_id == spec.id {
                    state.phase = SetupPhase::Ready;
                    state.reason = None;
                }
            }
            on_ready();
            return Ok(self.status(active_model_id));
        }

        let need_runtime = !runtime_installed(&data_dir);
        let total_bytes = spec.download_bytes + if need_runtime { runtime_asset.bytes } else { 0 };
        let in_flight_model = {
            let mut state = lock_unpoisoned(&self.state);
            if is_in_flight(state.phase) {
                Some(state.model_id.clone())
            } else {
                state.phase = if need_runtime {
                    SetupPhase::DownloadingRuntime
                } else {
                    SetupPhase::DownloadingModel
                };
                state.model_id = spec.id.to_owned();
                state.download_bytes = total_bytes;
                state.downloaded_bytes = 0;
                state.reason = None;
                None
            }
        };
        if let Some(existing_model) = in_flight_model {
            return Ok(self.status(&existing_model));
        }

        let state_arc = self.state.clone();
        if thread::Builder::new()
            .name("bridge-voice-install".into())
            .spawn(move || {
                let result = run_install(&data_dir, spec, need_runtime, &state_arc, &*on_ready);
                let mut state = lock_unpoisoned(&state_arc);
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
            .is_err()
        {
            let mut state = lock_unpoisoned(&self.state);
            state.phase = SetupPhase::Failed;
            state.reason = Some("Could not start local voice installer".into());
            return Err(BridgeError::Invalid(
                "Could not start local voice installer".into(),
            ));
        }

        Ok(self.status(active_model_id))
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
            let state = lock_unpoisoned(&self.state);
            if is_in_flight(state.phase) {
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
                if id == active_model_id || service.active_model_id().as_deref() == Some(id) {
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
        {
            let mut state = lock_unpoisoned(&self.state);
            state.phase = SetupPhase::NotInstalled;
            state.downloaded_bytes = 0;
            state.reason = None;
        }
        Ok(self.status(active_model_id))
    }
}

fn is_in_flight(phase: SetupPhase) -> bool {
    matches!(
        phase,
        SetupPhase::DownloadingRuntime | SetupPhase::DownloadingModel | SetupPhase::Installing
    )
}

fn status_from_state(
    state: &SetupState,
    fallback_spec: &catalog::LocalModelSpec,
) -> wire::VoiceLocalStatusResult {
    let spec = catalog::find_local_model(&state.model_id).unwrap_or(fallback_spec);
    wire::VoiceLocalStatusResult {
        state: phase_to_wire(state.phase),
        engine_version: catalog::ENGINE_VERSION.to_owned(),
        model_id: state.model_id.clone(),
        locale: spec.languages.first().copied().unwrap_or("en").to_owned(),
        download_bytes: state.download_bytes,
        installed_bytes: state.download_bytes,
        downloaded_bytes: state.downloaded_bytes,
        reason: state.reason.clone(),
    }
}

fn unsupported_status(
    spec: &catalog::LocalModelSpec,
    reason: &str,
) -> wire::VoiceLocalStatusResult {
    wire::VoiceLocalStatusResult {
        state: wire::VoiceLocalSetupState::Unsupported,
        engine_version: catalog::ENGINE_VERSION.to_owned(),
        model_id: spec.id.to_owned(),
        locale: spec.languages.first().copied().unwrap_or("en").to_owned(),
        download_bytes: spec.download_bytes,
        installed_bytes: spec.download_bytes,
        downloaded_bytes: 0,
        reason: Some(reason.into()),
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
    on_ready: &(dyn Fn() + Send + Sync),
) -> Result<(), String> {
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        // Applies to each read, not the whole download: a slow connection may
        // take as long as it needs, a stalled one fails.
        .timeout(Duration::from_secs(60))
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
                lock_unpoisoned(state).downloaded_bytes = n;
            },
        )?;
        base_downloaded = asset.bytes;
        extract_metal_runtime(&tgz_path, &runtime_dir(data_dir), &asset)?;
    }

    {
        let mut s = lock_unpoisoned(state);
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
            lock_unpoisoned(state).downloaded_bytes = base_downloaded + n;
        },
    )?;

    {
        lock_unpoisoned(state).phase = SetupPhase::Installing;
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

    cleanup_legacy_installs(data_dir);
    on_ready();
    Ok(())
}

/// Download to `dest`, leaving no partial file behind on any failure.
fn download_verified<F: FnMut(u64)>(
    client: &reqwest::blocking::Client,
    url: &str,
    dest: &Path,
    expected_bytes: u64,
    expected_sha256: &str,
    on_progress: F,
) -> Result<(), String> {
    let result = fetch_verified(
        client,
        url,
        dest,
        expected_bytes,
        expected_sha256,
        on_progress,
    );
    if result.is_err() {
        drop(fs::remove_file(dest));
    }
    result
}

fn fetch_verified<F: FnMut(u64)>(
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
        written += n as u64;
        if written > expected_bytes {
            return Err(format!(
                "Downloaded file exceeded expected size ({expected_bytes} bytes)"
            ));
        }
        file.write_all(&buf[..n])
            .map_err(|e| format!("Write failed: {e}"))?;
        hasher.update(&buf[..n]);
        on_progress(written);
    }
    file.flush().map_err(|e| e.to_string())?;
    if written != expected_bytes {
        return Err(format!(
            "Downloaded size mismatch (expected {expected_bytes} bytes, got {written} bytes)"
        ));
    }
    let actual_hash = format!("{:x}", hasher.finalize());
    if actual_hash != expected_sha256 {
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
    use std::net::TcpListener;

    fn write_executable_script(path: &Path, body: &str) -> Result<(), Box<dyn std::error::Error>> {
        fs::write(path, body)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o755))?;
        }
        Ok(())
    }

    fn seed_runtime_and_model(
        data_dir: &Path,
        model_id: &str,
    ) -> Result<(), Box<dyn std::error::Error>> {
        if let Some(asset) = catalog::METAL_RUNTIME {
            let lib_dir = runtime_dir(data_dir).join("lib");
            fs::create_dir_all(&lib_dir)?;
            fs::write(lib_dir.join("libtranscribe.dylib"), b"fake-dylib")?;
            let manifest = RuntimeManifest {
                schema_version: 2,
                engine_version: catalog::ENGINE_VERSION.to_owned(),
                runtime_sha256: asset.sha256.to_owned(),
            };
            fs::write(
                runtime_dir(data_dir).join("runtime.json"),
                serde_json::to_vec(&manifest)?,
            )?;
        }
        let spec = catalog::find_local_model(model_id).ok_or("unknown model")?;
        let dir = model_dir(data_dir, spec.id);
        fs::create_dir_all(&dir)?;
        fs::write(model_gguf_path(data_dir, spec), b"fake-gguf")?;
        let manifest = ModelManifest {
            schema_version: 2,
            model_id: spec.id.to_owned(),
            file_name: spec.file_name.to_owned(),
            sha256: spec.sha256.to_owned(),
        };
        fs::write(dir.join("model.json"), serde_json::to_vec(&manifest)?)?;
        Ok(())
    }

    fn serve_once(body: Vec<u8>) -> Result<String, Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let addr = listener.local_addr()?;
        thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req_buf = [0u8; 1024];
                drop(stream.read(&mut req_buf));
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                drop(stream.write_all(header.as_bytes()));
                drop(stream.write_all(&body));
                drop(stream.flush());
            }
        });
        Ok(format!("http://{addr}/asset"))
    }

    #[test]
    fn frame_protocol_roundtrip_with_fake_warm_helper() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let script = dir.path().join("fake-helper.py");
        write_executable_script(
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
        )?;
        let provider = MetalHelperProvider::for_test(
            script,
            dir.path().join("lib.dylib"),
            dir.path().join("model.gguf"),
        );

        let cancel1 = Arc::new(AtomicBool::new(false));
        let mut s1 = provider
            .start(cancel1)
            .map_err(|_| "start take 1 failed")?;
        assert_eq!(
            s1.append(&[0i16; 160])
                .map_err(|_| "append 1 failed")?
                .as_deref(),
            Some("hello")
        );
        assert_eq!(s1.finish().map_err(|_| "finish 1 failed")?, "hello world");

        assert!(lock_unpoisoned(&provider.warm.inner).slot.is_some());
        let cancel2 = Arc::new(AtomicBool::new(false));
        let mut s2 = provider
            .start(cancel2)
            .map_err(|_| "start take 2 failed")?;
        assert_eq!(
            s2.append(&[0i16; 160])
                .map_err(|_| "append 2 failed")?
                .as_deref(),
            Some("hello")
        );
        assert_eq!(s2.finish().map_err(|_| "finish 2 failed")?, "hello world");
        Ok(())
    }

    #[test]
    fn start_setup_while_downloading_returns_promptly_without_deadlock(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let manager = Arc::new(InstallManager::new(dir.path().to_path_buf()));
        {
            let mut state = lock_unpoisoned(&manager.state);
            state.phase = SetupPhase::DownloadingModel;
            state.model_id = "sense-voice-small".into();
            state.download_bytes = 1000;
            state.downloaded_bytes = 400;
        }
        let mgr_clone = Arc::clone(&manager);
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let res = mgr_clone.start_setup(
                "whisper-tiny",
                catalog::DEFAULT_LOCAL_MODEL_ID,
                Arc::new(|| {}),
            );
            drop(tx.send(res));
        });
        let outcome = rx.recv_timeout(Duration::from_secs(2))?;
        if catalog::METAL_RUNTIME.is_some() && resolve_helper().is_some() {
            let status = outcome?;
            assert_eq!(status.state, wire::VoiceLocalSetupState::DownloadingModel);
            assert_eq!(status.model_id, "sense-voice-small");
            assert_eq!(status.downloaded_bytes, 400);
        }
        Ok(())
    }

    #[test]
    fn failed_non_active_model_install_is_reported_in_status(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        seed_runtime_and_model(dir.path(), catalog::DEFAULT_LOCAL_MODEL_ID)?;
        let manager = InstallManager::new(dir.path().to_path_buf());
        {
            let mut state = lock_unpoisoned(&manager.state);
            state.phase = SetupPhase::Failed;
            state.model_id = "sense-voice-small".into();
            state.reason = Some("Checksum mismatch".into());
        }
        let status = manager.status(catalog::DEFAULT_LOCAL_MODEL_ID);
        if catalog::METAL_RUNTIME.is_some() && resolve_helper().is_some() {
            assert_eq!(status.state, wire::VoiceLocalSetupState::Failed);
            assert_eq!(status.model_id, "sense-voice-small");
            assert_eq!(status.reason.as_deref(), Some("Checksum mismatch"));
        }
        Ok(())
    }

    #[test]
    fn remove_clears_provider_when_slot_holds_removed_model(
    ) -> Result<(), Box<dyn std::error::Error>> {
        struct StubProvider(&'static str);
        impl VoiceProvider for StubProvider {
            fn supported_locales(&self) -> Vec<String> {
                vec!["en".into()]
            }
            fn model_id(&self) -> Option<&str> {
                Some(self.0)
            }
            fn start(
                &self,
                _cancelled: Arc<AtomicBool>,
            ) -> Result<Box<dyn VoiceStream>, EngineFailure> {
                Err(EngineFailure::Unavailable)
            }
        }

        let dir = tempfile::tempdir()?;
        seed_runtime_and_model(dir.path(), "sense-voice-small")?;
        let manager = InstallManager::new(dir.path().to_path_buf());
        let service = LocalVoiceService::new(Some(Arc::new(StubProvider("sense-voice-small"))));

        // Active config says default model, but the live provider slot holds sense-voice-small.
        drop(manager.remove(
            Some("sense-voice-small"),
            catalog::DEFAULT_LOCAL_MODEL_ID,
            &service,
        )?);
        assert!(service.active_model_id().is_none());
        assert!(!model_dir(dir.path(), "sense-voice-small").exists());
        Ok(())
    }

    #[test]
    fn download_verified_rejects_wrong_size_and_wrong_digest(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()?;

        let payload = b"hello verified voice asset".to_vec();
        let good_sha = format!("{:x}", Sha256::digest(&payload));

        // 1. Happy path
        let url_ok = serve_once(payload.clone())?;
        let dest_ok = dir.path().join("ok.bin");
        let mut last_progress = 0u64;
        download_verified(
            &client,
            &url_ok,
            &dest_ok,
            payload.len() as u64,
            &good_sha,
            |n| last_progress = n,
        )?;
        assert_eq!(last_progress, payload.len() as u64);
        assert!(dest_ok.is_file());

        // 2. Wrong digest (exact size)
        let url_bad_sha = serve_once(payload.clone())?;
        let dest_bad_sha = dir.path().join("bad-sha.bin");
        let err_sha = download_verified(
            &client,
            &url_bad_sha,
            &dest_bad_sha,
            payload.len() as u64,
            "0000000000000000000000000000000000000000000000000000000000000000",
            |_| {},
        );
        assert!(err_sha.is_err());
        assert!(!dest_bad_sha.exists());

        // 3. Oversized payload
        let url_big = serve_once(vec![b'x'; 64])?;
        let dest_big = dir.path().join("big.bin");
        let err_big = download_verified(&client, &url_big, &dest_big, 16, &good_sha, |_| {});
        assert!(err_big.is_err());
        assert!(!dest_big.exists());

        // 4. Truncated payload
        let url_short = serve_once(b"short".to_vec())?;
        let dest_short = dir.path().join("short.bin");
        let err_short = download_verified(&client, &url_short, &dest_short, 32, &good_sha, |_| {});
        assert!(err_short.is_err());
        assert!(!dest_short.exists());
        Ok(())
    }

    #[test]
    fn an_interrupted_download_leaves_no_partial_file() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_millis(300))
            .build()?;
        // `hold` keeps the connection open and silent; otherwise it drops early.
        for hold in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0")?;
            let addr = listener.local_addr()?;
            thread::spawn(move || {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut request = [0u8; 1024];
                    drop(stream.read(&mut request));
                    drop(stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 64\r\n\r\npartial"));
                    drop(stream.flush());
                    if hold {
                        thread::sleep(Duration::from_secs(3));
                    }
                }
            });
            let dest = dir.path().join("model.part");
            let started = Instant::now();
            let result = download_verified(
                &client,
                &format!("http://{addr}/model"),
                &dest,
                64,
                "unused",
                |_| {},
            );
            assert!(result.is_err());
            assert!(started.elapsed() < Duration::from_secs(2));
            assert!(!dest.exists());
        }
        Ok(())
    }

    #[test]
    fn helper_text_and_error_codes_are_decoded_safely() {
        assert_eq!(decode_text("日本".as_bytes()), "日本");
        assert_eq!(decode_text(&"日本".as_bytes()[..4]), "日");
        assert_eq!(decode_text(b""), "");
        assert_eq!(error_code(b"stream_feed_failed"), "stream_feed_failed");
        assert_eq!(error_code(b"code then spoken words"), "code");
        assert_eq!(error_code(&[b'x'; 500]).len(), 64);
    }

    #[test]
    fn cancelling_between_chunks_keeps_the_loaded_model() -> Result<(), Box<dyn std::error::Error>>
    {
        let dir = tempfile::tempdir()?;
        let script = dir.path().join("cut-character-helper.py");
        write_executable_script(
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
    if length:
        sys.stdin.buffer.read(length)
    if cmd == 5:
        break
    elif cmd == 4:
        send(0x84)
    elif cmd == 1:
        send(0x81, "caf\u00e9".encode()[:-1]) # cut inside the last character
    elif cmd == 3:
        send(0x83)
"#,
        )?;
        let provider = MetalHelperProvider::for_test(
            script,
            dir.path().join("lib.dylib"),
            dir.path().join("model.gguf"),
        );
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut stream = provider
            .start(cancelled.clone())
            .map_err(|_| "start failed")?;
        assert_eq!(
            stream
                .append(&[0i16; 160])
                .map_err(|_| "a cut character failed the take")?
                .as_deref(),
            Some("caf")
        );
        cancelled.store(true, Ordering::Release);
        drop(stream);
        assert!(lock_unpoisoned(&provider.warm.inner).slot.is_some());
        Ok(())
    }

    #[test]
    fn cancel_kills_and_reaps_helper_blocked_in_inference(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let script = dir.path().join("blocking-helper.py");
        let pid_file = dir.path().join("helper.pid");
        write_executable_script(
            &script,
            &format!(
                r#"#!/usr/bin/env python3
import os, struct, sys, time

with open({pid_path:?}, "w") as f:
    f.write(str(os.getpid()))

def send(kind, payload=b""):
    sys.stdout.buffer.write(struct.pack("<BI", kind, len(payload)) + payload)
    sys.stdout.buffer.flush()

send(0x80) # READY
while True:
    hdr = sys.stdin.buffer.read(5)
    if len(hdr) < 5:
        break
    cmd, length = struct.unpack("<BI", hdr)
    if length:
        sys.stdin.buffer.read(length)
    if cmd == 4:
        send(0x84)
    elif cmd == 1:
        time.sleep(30)
"#,
                pid_path = pid_file
            ),
        )?;
        let provider = MetalHelperProvider::for_test(
            script,
            dir.path().join("lib.dylib"),
            dir.path().join("model.gguf"),
        );
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut stream = provider
            .start(Arc::clone(&cancelled))
            .map_err(|_| "start failed")?;
        let canceller = Arc::clone(&cancelled);
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(80));
            canceller.store(true, Ordering::Release);
        });
        let started = Instant::now();
        let res = stream.append(&[0i16; 160]);
        assert!(res.is_err());
        drop(stream);
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(lock_unpoisoned(&provider.warm.inner).slot.is_none());

        #[cfg(unix)]
        {
            let pid: i32 = fs::read_to_string(&pid_file)?.trim().parse()?;
            // Process must be dead and reaped (ESRCH).
            let alive = std::process::Command::new("kill")
                .args(["-0", &pid.to_string()])
                .status()?
                .success();
            assert!(!alive, "blocked helper process {pid} was not killed/reaped");
        }
        Ok(())
    }

    #[test]
    fn oversized_helper_frame_is_rejected() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let script = dir.path().join("oversized-helper.py");
        write_executable_script(
            &script,
            &format!(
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
    if length:
        sys.stdin.buffer.read(length)
    if cmd == 4:
        send(0x84)
    elif cmd == 1:
        sys.stdout.buffer.write(struct.pack("<BI", 0x81, {}))
        sys.stdout.buffer.flush()
"#,
                MAX_FRAME_BYTES + 1
            ),
        )?;
        let provider = MetalHelperProvider::for_test(
            script,
            dir.path().join("lib.dylib"),
            dir.path().join("model.gguf"),
        );
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut stream = provider.start(cancelled).map_err(|_| "start failed")?;
        assert!(stream.append(&[0i16; 160]).is_err());
        Ok(())
    }

    #[test]
    fn warm_helper_is_reaped_after_idle_timeout() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let script = dir.path().join("idle-helper.py");
        let pid_file = dir.path().join("idle.pid");
        write_executable_script(
            &script,
            &format!(
                r#"#!/usr/bin/env python3
import os, struct, sys

with open({pid_path:?}, "w") as f:
    f.write(str(os.getpid()))

def send(kind, payload=b""):
    sys.stdout.buffer.write(struct.pack("<BI", kind, len(payload)) + payload)
    sys.stdout.buffer.flush()

send(0x80)
while True:
    hdr = sys.stdin.buffer.read(5)
    if len(hdr) < 5:
        break
    cmd, length = struct.unpack("<BI", hdr)
    if length:
        sys.stdin.buffer.read(length)
    if cmd == 5:
        break
    elif cmd == 4:
        send(0x84)
    elif cmd == 2:
        send(0x82, b"ok")
        send(0x83)
"#,
                pid_path = pid_file
            ),
        )?;
        let provider = MetalHelperProvider::for_test_with_idle(
            script,
            dir.path().join("lib.dylib"),
            dir.path().join("model.gguf"),
            Duration::from_millis(80),
        );
        let mut stream = provider
            .start(Arc::new(AtomicBool::new(false)))
            .map_err(|_| "start failed")?;
        assert_eq!(stream.finish().map_err(|_| "finish failed")?, "ok");
        assert!(lock_unpoisoned(&provider.warm.inner).slot.is_some());

        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            let state = lock_unpoisoned(&provider.warm.inner);
            if state.slot.is_none() && !state.reaper_running {
                break;
            }
            drop(state);
            thread::sleep(Duration::from_millis(20));
        }
        let state = lock_unpoisoned(&provider.warm.inner);
        assert!(state.slot.is_none());
        assert!(!state.reaper_running);
        drop(state);
        #[cfg(unix)]
        {
            let pid: i32 = fs::read_to_string(&pid_file)?.trim().parse()?;
            let alive = std::process::Command::new("kill")
                .args(["-0", &pid.to_string()])
                .status()?
                .success();
            assert!(!alive, "idle helper {pid} should have been reaped");
        }
        Ok(())
    }

    #[test]
    fn legacy_installs_and_active_json_are_cleaned_up() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = voice_local_root(dir.path());
        let legacy_dir = root.join("installs/old-uuid");
        fs::create_dir_all(&legacy_dir)?;
        fs::write(legacy_dir.join("encoder.onnx"), b"legacy-onnx")?;
        fs::write(root.join("active.json"), b"{}")?;
        let keep_dir = model_dir(dir.path(), catalog::DEFAULT_LOCAL_MODEL_ID);
        fs::create_dir_all(&keep_dir)?;
        fs::write(keep_dir.join("model.json"), b"{}")?;

        let _mgr = InstallManager::new(dir.path().to_path_buf());
        assert!(!root.join("installs").exists());
        assert!(!root.join("active.json").exists());
        assert!(keep_dir.join("model.json").exists());
        Ok(())
    }

    #[test]
    fn installing_non_active_model_preserves_active_provider_and_cloud_switch_releases_warm(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let released = Arc::new(AtomicBool::new(false));
        struct TrackingProvider {
            id: &'static str,
            released: Arc<AtomicBool>,
        }
        impl VoiceProvider for TrackingProvider {
            fn supported_locales(&self) -> Vec<String> {
                vec!["en".into()]
            }
            fn model_id(&self) -> Option<&str> {
                Some(self.id)
            }
            fn release_warm(&self) {
                self.released.store(true, Ordering::Release);
            }
            fn start(
                &self,
                _cancelled: Arc<AtomicBool>,
            ) -> Result<Box<dyn VoiceStream>, EngineFailure> {
                Err(EngineFailure::Unavailable)
            }
        }

        let dir = tempfile::tempdir()?;
        seed_runtime_and_model(dir.path(), catalog::DEFAULT_LOCAL_MODEL_ID)?;
        seed_runtime_and_model(dir.path(), "sense-voice-small")?;
        let voice = super::super::VoiceService::for_data_dir(dir.path());
        voice.local.set_provider(Some(Arc::new(TrackingProvider {
            id: catalog::DEFAULT_LOCAL_MODEL_ID,
            released: Arc::clone(&released),
        })));

        // Calling start_setup on an already-installed non-active model must keep active model A.
        let voice_ref = &voice;
        let result = voice.local_install.start_setup(
            "sense-voice-small",
            catalog::DEFAULT_LOCAL_MODEL_ID,
            Arc::new(|| {}),
        );
        if catalog::METAL_RUNTIME.is_some() && resolve_helper().is_some() {
            assert!(result.is_ok());
            voice_ref.refresh_local_provider();
            assert_eq!(
                voice.local.active_model_id().as_deref(),
                Some(catalog::DEFAULT_LOCAL_MODEL_ID)
            );
            assert!(!released.load(Ordering::Acquire));

            // Switching to cloud releases any resident warm helper.
            voice.config.update(wire::VoiceConfigSetParams {
                provider: Some(wire::VoiceProviderId::Cloud),
                local_model_id: None,
                cloud_provider: None,
                cloud_model_id: None,
                language: None,
            })?;
            voice.refresh_local_provider();
            assert!(released.load(Ordering::Acquire));
        }
        Ok(())
    }

    #[test]
    fn prewarm_loads_helper_ahead_of_first_take_and_reuses_same_process(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let spawns_file = dir.path().join("spawns.log");
        let script = dir.path().join("prewarm-helper.py");
        write_executable_script(
            &script,
            &format!(
                r#"#!/usr/bin/env python3
import os, struct, sys

with open({:?}, "a") as f:
    f.write(f"{{os.getpid()}}\n")

def send(kind, payload=b""):
    sys.stdout.buffer.write(struct.pack("<BI", kind, len(payload)) + payload)
    sys.stdout.buffer.flush()

send(0x80) # READY
while True:
    hdr = sys.stdin.buffer.read(5)
    if len(hdr) < 5:
        break
    cmd, length = struct.unpack("<BI", hdr)
    _payload = sys.stdin.buffer.read(length) if length else b""
    if cmd == 4:
        send(0x84) # STREAM_STARTED
    elif cmd == 1:
        send(0x81, b"prewarmed partial")
    elif cmd == 2:
        send(0x82, b"prewarmed final")
        send(0x83) # CLOSED
    elif cmd == 3:
        send(0x83) # CLOSED
    elif cmd == 5:
        break
"#,
                spawns_file.to_string_lossy()
            ),
        )?;

        let provider = MetalHelperProvider::for_test(
            script,
            dir.path().to_path_buf(),
            dir.path().join("model.gguf"),
        );
        provider.prewarm();
        // Second call while warming or warm must be a no-op.
        provider.prewarm();

        let deadline = Instant::now() + Duration::from_secs(5);
        while !spawns_file.exists() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        assert!(spawns_file.exists(), "prewarm must spawn helper in background");

        let mut stream = provider
            .start(Arc::new(AtomicBool::new(false)))
            .map_err(|e| format!("{e:?}"))?;
        assert_eq!(
            stream.append(&[0i16; 160]).map_err(|e| format!("{e:?}"))?.as_deref(),
            Some("prewarmed partial")
        );
        assert_eq!(
            stream.finish().map_err(|e| format!("{e:?}"))?,
            "prewarmed final"
        );
        drop(stream);

        let lines: Vec<String> = fs::read_to_string(&spawns_file)?
            .lines()
            .map(ToOwned::to_owned)
            .collect();
        assert_eq!(
            lines.len(),
            1,
            "first take after prewarm must reuse the single pre-warmed helper process"
        );
        Ok(())
    }

    #[cfg(target_os = "macos")]
    const MOCK_SLOW_TRANSCRIBE_C: &str = r#"
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <stdbool.h>
#include "transcribe.h"

static int run_count = 0;
static char text_buf[64];

void transcribe_log_set(transcribe_log_callback cb, void *ud) { (void)cb; (void)ud; }
transcribe_status transcribe_init_backends(const char *dir) { (void)dir; return TRANSCRIBE_OK; }
void transcribe_model_load_params_init(struct transcribe_model_load_params *p) { memset(p, 0, sizeof *p); }
transcribe_status transcribe_model_load_file(const char *path, const struct transcribe_model_load_params *p, struct transcribe_model **out) {
    (void)path; (void)p; *out = (struct transcribe_model *)1; return TRANSCRIBE_OK;
}
void transcribe_model_free(struct transcribe_model *m) { (void)m; }
void transcribe_capabilities_init(struct transcribe_capabilities *c) { memset(c, 0, sizeof *c); }
transcribe_status transcribe_model_get_capabilities(const struct transcribe_model *m, struct transcribe_capabilities *c) {
    (void)m; memset(c, 0, sizeof *c); c->supports_streaming = false; return TRANSCRIBE_OK;
}
bool transcribe_model_accepts_ext_kind(const struct transcribe_model *m, transcribe_ext_slot slot, uint32_t kind) {
    (void)m; (void)slot; (void)kind; return false;
}
void transcribe_session_params_init(struct transcribe_session_params *p) { memset(p, 0, sizeof *p); }
transcribe_status transcribe_session_init(struct transcribe_model *m, const struct transcribe_session_params *p, struct transcribe_session **out) {
    (void)m; (void)p; *out = (struct transcribe_session *)1; return TRANSCRIBE_OK;
}
void transcribe_session_free(struct transcribe_session *s) { (void)s; }
void transcribe_run_params_init(struct transcribe_run_params *p) { memset(p, 0, sizeof *p); }
transcribe_status transcribe_run(struct transcribe_session *s, const float *pcm, int n, const struct transcribe_run_params *p) {
    (void)s; (void)pcm; (void)p;
    if (n <= 2560) { return TRANSCRIBE_OK; } // pre-warmup pass
    run_count++;
    if (run_count == 1) {
        usleep(250000); // 250ms > OFFLINE_PARTIAL_MAX_MS (220ms) -> backs off 500ms -> 1000ms
    }
    snprintf(text_buf, sizeof(text_buf), "partial-%d", run_count);
    return TRANSCRIBE_OK;
}
const char *transcribe_full_text(const struct transcribe_session *s) { (void)s; return text_buf; }
void transcribe_stream_params_init(struct transcribe_stream_params *p) { memset(p, 0, sizeof *p); }
void transcribe_stream_update_init(struct transcribe_stream_update *p) { memset(p, 0, sizeof *p); }
void transcribe_stream_text_init(struct transcribe_stream_text *p) { memset(p, 0, sizeof *p); }
transcribe_status transcribe_stream_begin(struct transcribe_session *s, const struct transcribe_run_params *rp, const struct transcribe_stream_params *sp) {
    (void)s; (void)rp; (void)sp; return TRANSCRIBE_OK;
}
transcribe_status transcribe_stream_feed(struct transcribe_session *s, const float *pcm, int n, struct transcribe_stream_update *u) {
    (void)s; (void)pcm; (void)n; (void)u; return TRANSCRIBE_OK;
}
transcribe_status transcribe_stream_finalize(struct transcribe_session *s, struct transcribe_stream_update *u) {
    (void)s; (void)u; return TRANSCRIBE_OK;
}
void transcribe_stream_reset(struct transcribe_session *s) { (void)s; }
transcribe_status transcribe_stream_get_text(const struct transcribe_session *s, struct transcribe_stream_text *t) {
    (void)s; (void)t; return TRANSCRIBE_OK;
}
"#;

    #[cfg(target_os = "macos")]
    #[test]
    fn real_helper_backs_off_offline_partial_stride_instead_of_stopping_after_slow_decode(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let mock_c = dir.path().join("mock_transcribe.c");
        let mock_dylib = dir.path().join("libtranscribe.dylib");
        let fake_model = dir.path().join("fake.gguf");
        fs::write(&fake_model, b"fake")?;
        let helper_inc = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../voice-helper");
        // Build the helper from source rather than trusting `binaries/`: the
        // Tauri build script stages an `exit 1` placeholder there on a fresh
        // checkout (CI), and that placeholder answers every start Unavailable.
        let helper = dir.path().join("bridge-voice-helper");
        let built = std::process::Command::new("cc")
            .args(["-std=c11", "-O2", "-I", helper_inc.to_str().ok_or("inc path")?])
            .arg(helper_inc.join("main.c"))
            .arg("-o")
            .arg(&helper)
            .status()?;
        assert!(built.success(), "cc failed to build the voice helper");
        fs::write(&mock_c, MOCK_SLOW_TRANSCRIBE_C)?;
        let status = std::process::Command::new("cc")
            .args([
                "-dynamiclib",
                "-O2",
                "-I",
                helper_inc.to_str().ok_or("inc path")?,
                mock_c.to_str().ok_or("path")?,
                "-o",
                mock_dylib.to_str().ok_or("path")?,
            ])
            .status()?;
        assert!(status.success(), "cc failed to build mock libtranscribe.dylib");

        let provider = MetalHelperProvider::for_test(helper, dir.path().to_path_buf(), fake_model);
        let mut stream = provider
            .start(Arc::new(AtomicBool::new(false)))
            .map_err(|e| format!("{e:?}"))?;
        // 500 ms (8000 samples) triggers partial #1 which takes 250 ms (> 220 ms) -> stride doubles to 1000 ms.
        assert_eq!(
            stream
                .append(&vec![0i16; 8000])
                .map_err(|e| format!("{e:?}"))?
                .as_deref(),
            Some("partial-1")
        );
        // Next 500 ms (8000 samples) must NOT decode yet because stride backed off to 1000 ms.
        assert_eq!(
            stream
                .append(&vec![0i16; 8000])
                .map_err(|e| format!("{e:?}"))?,
            None
        );
        // Another 500 ms reaches 1000 ms stride -> partial #2 MUST emit (not disabled!).
        assert_eq!(
            stream
                .append(&vec![0i16; 8000])
                .map_err(|e| format!("{e:?}"))?
                .as_deref(),
            Some("partial-2")
        );
        assert_eq!(
            stream.finish().map_err(|e| format!("{e:?}"))?,
            "partial-3"
        );
        Ok(())
    }
}
