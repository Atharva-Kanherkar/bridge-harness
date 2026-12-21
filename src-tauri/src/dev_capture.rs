//! Developer-mode visual capture, local bug inbox storage, and GitHub sub-issue filing.
//!
//! Shell-only commands routed directly in `lib.rs` (outside the daemon protocol
//! boundary, alongside `nightly_updater` and `preview_isolation`).

use base64::Engine as _;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

pub const COMMANDS: &[&str] = &[
    "dev_capture_window",
    "dev_capture_start_recording",
    "dev_capture_stop_recording",
    "dev_capture_cancel_recording",
    "dev_capture_discard_pending_recording",
    "dev_capture_list",
    "dev_capture_save",
    "dev_capture_update",
    "dev_capture_delete",
    "dev_capture_read_image",
    "dev_capture_read_video",
    "dev_capture_read_pending_video",
    "dev_capture_file_github_issue",
];

fn default_capture_kind() -> String {
    "screenshot".to_string()
}

struct ActiveRecording {
    id: String,
    child: Child,
    temp_path: PathBuf,
    started_at: Instant,
    repo_path: Option<String>,
}

struct PendingRecording {
    path: PathBuf,
    filename: String,
    media_type: String,
    duration_sec: f64,
}

fn active_recording_slot() -> &'static Mutex<Option<ActiveRecording>> {
    static SLOT: OnceLock<Mutex<Option<ActiveRecording>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

fn pending_recordings_map() -> &'static Mutex<HashMap<String, PendingRecording>> {
    static MAP: OnceLock<Mutex<HashMap<String, PendingRecording>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CaptureRegion {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub viewport_width: f64,
    pub viewport_height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ElementRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ElementContext {
    pub component_stack: Vec<String>,
    pub source_location: Option<String>,
    pub selector: String,
    pub tag_name: String,
    pub role: Option<String>,
    pub aria_label: Option<String>,
    pub text_preview: Option<String>,
    pub rect: ElementRect,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppStateContext {
    pub view: String,
    pub paradigm: String,
    pub selection_summary: String,
    pub theme: String,
    pub workspace_name: Option<String>,
    pub workspace_id: Option<String>,
    pub session_id: Option<String>,
    pub harness: Option<String>,
    pub model: Option<String>,
    pub git_sha: Option<String>,
    pub git_branch: Option<String>,
    pub window_width: u32,
    pub window_height: u32,
    pub recent_errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DevCaptureRecord {
    pub id: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default = "default_capture_kind")]
    pub kind: String,
    pub note: String,
    pub status: String,
    pub region: CaptureRegion,
    pub element: Option<ElementContext>,
    pub app_state: AppStateContext,
    pub thumbnail_data_uri: Option<String>,
    pub has_annotated: bool,
    pub has_crop: bool,
    #[serde(default)]
    pub has_video: bool,
    #[serde(default)]
    pub video_filename: Option<String>,
    #[serde(default)]
    pub video_media_type: Option<String>,
    #[serde(default)]
    pub video_duration_sec: Option<f64>,
    #[serde(default)]
    pub video_path: Option<String>,
    pub session_id: Option<String>,
    #[serde(default)]
    pub session_ids: Vec<String>,
    pub issue_number: Option<u64>,
    pub issue_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowSnapshot {
    pub data_uri: String,
    pub git_sha: Option<String>,
    pub git_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartedRecording {
    pub recording_id: String,
    pub started_at: String,
    pub git_sha: Option<String>,
    pub git_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoppedRecording {
    pub recording_id: String,
    pub recording_token: String,
    pub filename: String,
    pub media_type: String,
    pub duration_sec: f64,
    pub size_bytes: u64,
    pub git_sha: Option<String>,
    pub git_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoPayload {
    pub data_base64: String,
    pub media_type: String,
    pub filename: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveDevCapturePayload {
    pub id: Option<String>,
    pub kind: Option<String>,
    pub note: String,
    pub status: Option<String>,
    pub region: CaptureRegion,
    pub element: Option<ElementContext>,
    pub app_state: AppStateContext,
    pub annotated_data_uri: Option<String>,
    pub crop_data_uri: Option<String>,
    pub thumbnail_data_uri: Option<String>,
    pub recording_token: Option<String>,
    pub video_duration_sec: Option<f64>,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDevCapturePatch {
    pub note: Option<String>,
    pub status: Option<String>,
    pub session_id: Option<Option<String>>,
    pub session_ids: Option<Vec<String>>,
    pub issue_number: Option<Option<u64>>,
    pub issue_url: Option<Option<String>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileGithubIssueRequest {
    pub id: String,
    pub title: String,
    pub body: String,
    pub parent_issue: Option<String>,
    pub repo: Option<String>,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub include_crop: bool,
    pub cwd: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FiledGithubIssue {
    pub number: Option<u64>,
    pub url: String,
    pub record: DevCaptureRecord,
}

fn captures_root(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve app data dir: {error}"))?
        .join("dev-captures");
    fs::create_dir_all(&dir)
        .map_err(|error| format!("Could not create dev-captures dir: {error}"))?;
    Ok(dir)
}

fn validate_capture_id(id: &str) -> Result<(), String> {
    let valid = !id.is_empty()
        && id.len() <= 80
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_');
    if !valid {
        return Err("Invalid capture id".into());
    }
    Ok(())
}

fn validate_status(status: &str) -> Result<(), String> {
    if matches!(
        status,
        "inbox" | "discussing" | "tracked" | "fixed" | "dismissed"
    ) {
        Ok(())
    } else {
        Err(format!("Unsupported capture status: {status}"))
    }
}

fn validate_kind(kind: &str) -> Result<(), String> {
    if matches!(kind, "screenshot" | "video") {
        Ok(())
    } else {
        Err(format!("Unsupported capture kind: {kind}"))
    }
}

fn format_screencapture_rect(x: f64, y: f64, width: f64, height: f64) -> Result<String, String> {
    let w = width.round() as i64;
    let h = height.round() as i64;
    if w <= 0 || h <= 0 {
        return Err("Window size is too small to record.".into());
    }
    Ok(format!("{},{},{},{}", x.round() as i64, y.round() as i64, w, h))
}

fn safe_video_filename(filename: &str) -> Option<&str> {
    match filename {
        "recording.mp4" | "recording.mov" => Some(filename),
        _ => None,
    }
}

fn dedupe_session_ids(ids: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw in ids {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    out
}

fn prepend_session_id(existing: &[String], session_id: &str) -> Vec<String> {
    let mut next = Vec::with_capacity(existing.len() + 1);
    next.push(session_id.to_string());
    next.extend(existing.iter().cloned());
    dedupe_session_ids(next)
}

fn index_path(root: &Path) -> PathBuf {
    root.join("index.json")
}

fn load_index(root: &Path) -> Result<Vec<DevCaptureRecord>, String> {
    let path = index_path(root);
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&path)
        .map_err(|error| format!("Could not read dev-captures index: {error}"))?;
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str(&raw)
        .map_err(|error| format!("Could not parse dev-captures index: {error}"))
}

fn save_index(root: &Path, records: &[DevCaptureRecord]) -> Result<(), String> {
    let path = index_path(root);
    let tmp = root.join(format!("index.{}.tmp", Uuid::new_v4()));
    let encoded = serde_json::to_string_pretty(records)
        .map_err(|error| format!("Could not serialize dev-captures index: {error}"))?;
    fs::write(&tmp, encoded)
        .map_err(|error| format!("Could not write dev-captures index: {error}"))?;
    fs::rename(&tmp, &path)
        .map_err(|error| format!("Could not commit dev-captures index: {error}"))?;
    Ok(())
}

fn decode_data_uri(data_uri: &str) -> Result<Vec<u8>, String> {
    let Some((_, payload)) = data_uri.split_once(',') else {
        return Err("Expected a base64 data URI".into());
    };
    base64::engine::general_purpose::STANDARD
        .decode(payload.trim())
        .map_err(|error| format!("Could not decode image data URI: {error}"))
}

fn encode_image_data_uri(bytes: &[u8]) -> String {
    let media_type = if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else {
        "image/png"
    };
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    format!("data:{media_type};base64,{encoded}")
}

fn read_git_info(repo_path: Option<&str>) -> (Option<String>, Option<String>) {
    let dir = repo_path
        .map(PathBuf::from)
        .filter(|path| path.is_dir())
        .or_else(|| std::env::current_dir().ok());
    let Some(dir) = dir else {
        return (None, None);
    };
    let sha = run_git(&dir, &["rev-parse", "--short", "HEAD"]);
    let branch = run_git(&dir, &["rev-parse", "--abbrev-ref", "HEAD"]);
    (sha, branch)
}

fn run_git(dir: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new("git").args(args).current_dir(dir).output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

#[cfg(target_os = "macos")]
fn main_window_cg_id(window: &tauri::WebviewWindow) -> Result<i64, String> {
    let (tx, rx) = std::sync::mpsc::sync_channel::<Result<i64, String>>(1);
    let owned = window.clone();
    window
        .run_on_main_thread(move || {
            let result = (|| -> Result<i64, String> {
                let handle = owned
                    .ns_window()
                    .map_err(|error| format!("Could not read native window handle: {error}"))?;
                if handle.is_null() {
                    return Err("Native window handle is null".into());
                }
                let ns_window: &objc2_app_kit::NSWindow =
                    unsafe { &*handle.cast::<objc2_app_kit::NSWindow>() };
                let number = ns_window.windowNumber();
                if number <= 0 {
                    return Err("Window number is not assigned yet".into());
                }
                Ok(number as i64)
            })();
            tx.send(result).ok();
        })
        .map_err(|error| format!("Could not dispatch to main thread: {error}"))?;
    rx.recv()
        .map_err(|error| format!("Window lookup channel closed: {error}"))?
}

#[cfg(target_os = "macos")]
fn capture_macos_window_png(window_id: i64) -> Result<Vec<u8>, String> {
    let tmp = std::env::temp_dir().join(format!("bridge-dev-capture-{}.png", Uuid::new_v4()));
    let output = Command::new("/usr/sbin/screencapture")
        .args(["-l", &window_id.to_string(), "-x", "-o"])
        .arg(&tmp)
        .output()
        .map_err(|error| format!("Failed to invoke screencapture: {error}"))?;

    if !output.status.success() {
        fs::remove_file(&tmp).ok();
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let detail = if stderr.is_empty() {
            "Grant Screen Recording permission in System Settings → Privacy & Security → Screen Recording, then retry."
                .to_string()
        } else {
            format!("{stderr} — grant Screen Recording permission in System Settings if needed.")
        };
        return Err(format!("Window screenshot failed: {detail}"));
    }

    let bytes = fs::read(&tmp)
        .map_err(|error| format!("Could not read captured screenshot: {error}"));
    fs::remove_file(&tmp).ok();
    let bytes = bytes?;
    if bytes.is_empty() {
        return Err(
            "Captured screenshot was empty. Grant Screen Recording permission in System Settings → Privacy & Security → Screen Recording."
                .into(),
        );
    }
    Ok(bytes)
}

#[tauri::command]
async fn dev_capture_window(
    window: tauri::WebviewWindow,
    repo_path: Option<String>,
) -> Result<WindowSnapshot, String> {
    #[cfg(target_os = "macos")]
    {
        let window_id = main_window_cg_id(&window)?;
        tauri::async_runtime::spawn_blocking(move || {
            let bytes = capture_macos_window_png(window_id)?;
            let (git_sha, git_branch) = read_git_info(repo_path.as_deref());
            Ok(WindowSnapshot {
                data_uri: encode_image_data_uri(&bytes),
                git_sha,
                git_branch,
            })
        })
        .await
        .map_err(|error| format!("Screenshot worker panicked: {error}"))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, repo_path);
        Err("Native window screenshot capture is currently supported on macOS only.".into())
    }
}

#[cfg(target_os = "macos")]
fn main_window_logical_rect(window: &tauri::WebviewWindow) -> Result<String, String> {
    let scale = window
        .scale_factor()
        .map_err(|error| format!("Could not read window scale factor: {error}"))?;
    let pos = window
        .outer_position()
        .map_err(|error| format!("Could not read window position: {error}"))?
        .to_logical::<f64>(scale);
    let size = window
        .outer_size()
        .map_err(|error| format!("Could not read window size: {error}"))?
        .to_logical::<f64>(scale);
    format_screencapture_rect(pos.x, pos.y, size.width, size.height)
}

#[cfg(target_os = "macos")]
fn send_sigint(pid: u32) {
    let _ = Command::new("/bin/kill")
        .args(["-INT", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(target_os = "macos")]
fn wait_for_recording_exit(child: &mut Child, max_wait: Duration) -> Option<std::process::ExitStatus> {
    let deadline = Instant::now() + max_wait;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    return None;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => return None,
        }
    }
}

#[cfg(target_os = "macos")]
fn remux_mov_to_mp4(mov_path: &Path) -> Option<PathBuf> {
    let mp4_path = mov_path.with_extension("mp4");
    let status = Command::new("ffmpeg")
        .args([
            "-y",
            "-loglevel",
            "error",
            "-i",
        ])
        .arg(mov_path)
        .args(["-c", "copy", "-movflags", "+faststart"])
        .arg(&mp4_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .ok()?;
    if status.success()
        && fs::metadata(&mp4_path)
            .map(|meta| meta.len() > 0)
            .unwrap_or(false)
    {
        fs::remove_file(mov_path).ok();
        Some(mp4_path)
    } else {
        fs::remove_file(&mp4_path).ok();
        None
    }
}

const MAX_INLINE_VIDEO_BYTES: u64 = 150 * 1024 * 1024;

fn read_video_payload(path: &Path, filename: String, media_type: String) -> Result<VideoPayload, String> {
    let meta = fs::metadata(path)
        .map_err(|error| format!("Could not read recorded video metadata: {error}"))?;
    let size_bytes = meta.len();
    if size_bytes == 0 {
        return Err("Recorded video file is empty.".into());
    }
    if size_bytes > MAX_INLINE_VIDEO_BYTES {
        return Err(format!(
            "Recorded video is too large to preview inline ({:.1} MB).",
            size_bytes as f64 / (1024.0 * 1024.0)
        ));
    }
    let bytes = fs::read(path)
        .map_err(|error| format!("Could not read recorded video: {error}"))?;
    let data_base64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(VideoPayload {
        data_base64,
        media_type,
        filename,
        size_bytes,
    })
}

#[tauri::command]
async fn dev_capture_start_recording(
    window: tauri::WebviewWindow,
    repo_path: Option<String>,
    full_screen: Option<bool>,
) -> Result<StartedRecording, String> {
    #[cfg(target_os = "macos")]
    {
        {
            let guard = active_recording_slot()
                .lock()
                .map_err(|_| "Recording state lock poisoned".to_string())?;
            if guard.is_some() {
                return Err("A screen recording is already in progress.".into());
            }
        }

        let rect_arg = if full_screen.unwrap_or(false) {
            None
        } else {
            Some(main_window_logical_rect(&window)?)
        };

        tauri::async_runtime::spawn_blocking(move || {
            let id = Uuid::new_v4().to_string();
            let temp_path = std::env::temp_dir().join(format!("bridge-dev-rec-{id}.mov"));
            let mut cmd = Command::new("/usr/sbin/screencapture");
            cmd.args(["-v", "-x", "-C", "-k"]);
            if let Some(rect) = rect_arg.as_deref() {
                cmd.args(["-R", rect]);
            }
            cmd.arg(&temp_path)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped());

            let mut child = cmd
                .spawn()
                .map_err(|error| format!("Failed to start screen recording: {error}"))?;

            std::thread::sleep(Duration::from_millis(180));
            if let Ok(Some(status)) = child.try_wait() {
                let mut stderr_text = String::new();
                if let Some(mut stderr) = child.stderr.take() {
                    use std::io::Read as _;
                    let _ = stderr.read_to_string(&mut stderr_text);
                }
                fs::remove_file(&temp_path).ok();
                let trimmed = stderr_text.trim();
                let detail = if trimmed.is_empty() {
                    format!(
                        "screencapture exited early ({status}). Grant Screen Recording permission in System Settings → Privacy & Security → Screen Recording, then retry."
                    )
                } else {
                    format!("{trimmed} — grant Screen Recording permission in System Settings if needed.")
                };
                return Err(format!("Screen recording failed to start: {detail}"));
            }

            let started_at_iso = Utc::now().to_rfc3339();
            let (git_sha, git_branch) = read_git_info(repo_path.as_deref());

            let mut guard = active_recording_slot()
                .lock()
                .map_err(|_| "Recording state lock poisoned".to_string())?;
            if guard.is_some() {
                send_sigint(child.id());
                let _ = wait_for_recording_exit(&mut child, Duration::from_secs(2));
                fs::remove_file(&temp_path).ok();
                return Err("A screen recording is already in progress.".into());
            }
            *guard = Some(ActiveRecording {
                id: id.clone(),
                child,
                temp_path,
                started_at: Instant::now(),
                repo_path,
            });

            Ok(StartedRecording {
                recording_id: id,
                started_at: started_at_iso,
                git_sha,
                git_branch,
            })
        })
        .await
        .map_err(|error| format!("Recording worker panicked: {error}"))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, repo_path, full_screen);
        Err("Native screen recording is currently supported on macOS only.".into())
    }
}

#[tauri::command]
async fn dev_capture_stop_recording() -> Result<StoppedRecording, String> {
    #[cfg(target_os = "macos")]
    {
        let active = {
            let mut guard = active_recording_slot()
                .lock()
                .map_err(|_| "Recording state lock poisoned".to_string())?;
            guard
                .take()
                .ok_or_else(|| "No screen recording is currently running.".to_string())?
        };

        tauri::async_runtime::spawn_blocking(move || {
            let mut child = active.child;
            let duration_sec = active.started_at.elapsed().as_secs_f64().max(0.1);

            if matches!(child.try_wait(), Ok(None)) {
                send_sigint(child.id());
                if wait_for_recording_exit(&mut child, Duration::from_secs(8)).is_none() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }

            let mut stderr_text = String::new();
            if let Some(mut stderr) = child.stderr.take() {
                use std::io::Read as _;
                let _ = stderr.read_to_string(&mut stderr_text);
            }

            let mov_size = fs::metadata(&active.temp_path)
                .map(|meta| meta.len())
                .unwrap_or(0);
            if mov_size == 0 {
                fs::remove_file(&active.temp_path).ok();
                let trimmed = stderr_text.trim();
                let detail = if trimmed.is_empty() {
                    "Grant Screen Recording permission in System Settings → Privacy & Security → Screen Recording, then retry."
                        .to_string()
                } else {
                    trimmed.to_string()
                };
                return Err(format!("Screen recording produced an empty file: {detail}"));
            }

            let (final_path, filename, media_type) = match remux_mov_to_mp4(&active.temp_path) {
                Some(mp4_path) => (mp4_path, "recording.mp4".to_string(), "video/mp4".to_string()),
                None => (
                    active.temp_path.clone(),
                    "recording.mov".to_string(),
                    "video/quicktime".to_string(),
                ),
            };

            let size_bytes = fs::metadata(&final_path)
                .map_err(|error| format!("Could not stat recorded video: {error}"))?
                .len();
            let (git_sha, git_branch) = read_git_info(active.repo_path.as_deref());
            let token = Uuid::new_v4().to_string();

            {
                let mut map = pending_recordings_map()
                    .lock()
                    .map_err(|_| "Pending recordings lock poisoned".to_string())?;
                map.insert(
                    token.clone(),
                    PendingRecording {
                        path: final_path,
                        filename: filename.clone(),
                        media_type: media_type.clone(),
                        duration_sec,
                    },
                );
            }

            Ok(StoppedRecording {
                recording_id: active.id,
                recording_token: token,
                filename,
                media_type,
                duration_sec,
                size_bytes,
                git_sha,
                git_branch,
            })
        })
        .await
        .map_err(|error| format!("Recording stop worker panicked: {error}"))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("Native screen recording is currently supported on macOS only.".into())
    }
}

#[tauri::command]
async fn dev_capture_cancel_recording() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let active = {
            let mut guard = active_recording_slot()
                .lock()
                .map_err(|_| "Recording state lock poisoned".to_string())?;
            guard.take()
        };
        let Some(active) = active else {
            return Ok(());
        };
        tauri::async_runtime::spawn_blocking(move || {
            let mut child = active.child;
            if matches!(child.try_wait(), Ok(None)) {
                send_sigint(child.id());
                if wait_for_recording_exit(&mut child, Duration::from_secs(2)).is_none() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
            fs::remove_file(&active.temp_path).ok();
            fs::remove_file(active.temp_path.with_extension("mp4")).ok();
        })
        .await
        .map_err(|error| format!("Recording cancel worker panicked: {error}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(())
    }
}

#[tauri::command]
fn dev_capture_discard_pending_recording(recording_token: String) -> Result<(), String> {
    let pending = pending_recordings_map()
        .lock()
        .map_err(|_| "Pending recordings lock poisoned".to_string())?
        .remove(&recording_token);
    if let Some(pending) = pending {
        fs::remove_file(&pending.path).ok();
    }
    Ok(())
}

#[tauri::command]
async fn dev_capture_read_pending_video(recording_token: String) -> Result<VideoPayload, String> {
    let (path, filename, media_type) = {
        let map = pending_recordings_map()
            .lock()
            .map_err(|_| "Pending recordings lock poisoned".to_string())?;
        let pending = map
            .get(&recording_token)
            .ok_or_else(|| "Recorded video is no longer available.".to_string())?;
        (
            pending.path.clone(),
            pending.filename.clone(),
            pending.media_type.clone(),
        )
    };
    tauri::async_runtime::spawn_blocking(move || read_video_payload(&path, filename, media_type))
        .await
        .map_err(|error| format!("Video reader panicked: {error}"))?
}

#[tauri::command]
async fn dev_capture_read_video(app: AppHandle, id: String) -> Result<VideoPayload, String> {
    validate_capture_id(&id)?;
    let root = captures_root(&app)?;
    let records = load_index(&root)?;
    let item_dir = root.join(&id);
    let record = records.into_iter().find(|item| item.id == id);

    let (filename, media_type) = if let Some(ref rec) = record {
        if let Some(name) = rec.video_filename.as_deref().and_then(safe_video_filename) {
            let media = rec
                .video_media_type
                .clone()
                .unwrap_or_else(|| {
                    if name.ends_with(".mp4") {
                        "video/mp4".to_string()
                    } else {
                        "video/quicktime".to_string()
                    }
                });
            (name.to_string(), media)
        } else if item_dir.join("recording.mp4").exists() {
            ("recording.mp4".to_string(), "video/mp4".to_string())
        } else if item_dir.join("recording.mov").exists() {
            ("recording.mov".to_string(), "video/quicktime".to_string())
        } else {
            return Err(format!("Capture {id} does not have a recorded video."));
        }
    } else if item_dir.join("recording.mp4").exists() {
        ("recording.mp4".to_string(), "video/mp4".to_string())
    } else if item_dir.join("recording.mov").exists() {
        ("recording.mov".to_string(), "video/quicktime".to_string())
    } else {
        return Err(format!("Capture {id} does not have a recorded video."));
    };

    let path = item_dir.join(&filename);
    tauri::async_runtime::spawn_blocking(move || read_video_payload(&path, filename, media_type))
        .await
        .map_err(|error| format!("Video reader panicked: {error}"))?
}

#[tauri::command]
fn dev_capture_list(app: AppHandle) -> Result<Vec<DevCaptureRecord>, String> {
    let root = captures_root(&app)?;
    load_index(&root)
}

#[tauri::command]
fn dev_capture_save(
    app: AppHandle,
    payload: SaveDevCapturePayload,
) -> Result<DevCaptureRecord, String> {
    let root = captures_root(&app)?;
    let id = payload.id.unwrap_or_else(|| Uuid::new_v4().to_string());
    validate_capture_id(&id)?;
    let status = payload.status.unwrap_or_else(|| "inbox".to_string());
    validate_status(&status)?;

    let item_dir = root.join(&id);
    fs::create_dir_all(&item_dir)
        .map_err(|error| format!("Could not create capture directory: {error}"))?;

    let mut has_annotated = false;
    if let Some(annotated) = payload.annotated_data_uri.as_deref() {
        let bytes = decode_data_uri(annotated)?;
        fs::write(item_dir.join("annotated.png"), bytes)
            .map_err(|error| format!("Could not write annotated.png: {error}"))?;
        has_annotated = true;
    }

    let mut has_crop = false;
    if let Some(crop) = payload.crop_data_uri.as_deref() {
        let bytes = decode_data_uri(crop)?;
        fs::write(item_dir.join("crop.png"), bytes)
            .map_err(|error| format!("Could not write crop.png: {error}"))?;
        has_crop = true;
    }

    let mut has_video = false;
    let mut video_filename = None;
    let mut video_media_type = None;
    let mut video_duration_sec = payload.video_duration_sec;
    let mut video_path = None;
    if let Some(token) = payload.recording_token.as_deref() {
        let pending = pending_recordings_map()
            .lock()
            .map_err(|_| "Pending recordings lock poisoned".to_string())?
            .remove(token)
            .ok_or_else(|| "Recorded video expired or was already saved.".to_string())?;
        let safe_name = safe_video_filename(&pending.filename)
            .ok_or_else(|| format!("Unsupported video filename: {}", pending.filename))?
            .to_string();
        let dest = item_dir.join(&safe_name);
        if fs::rename(&pending.path, &dest).is_err() {
            fs::copy(&pending.path, &dest)
                .map_err(|error| format!("Could not save recorded video: {error}"))?;
            fs::remove_file(&pending.path).ok();
        }
        has_video = true;
        video_filename = Some(safe_name);
        video_media_type = Some(pending.media_type);
        video_duration_sec = video_duration_sec.or(Some(pending.duration_sec));
        video_path = Some(dest.to_string_lossy().to_string());
    }

    let kind = if let Some(explicit) = payload.kind {
        validate_kind(&explicit)?;
        explicit
    } else if has_video {
        "video".to_string()
    } else {
        default_capture_kind()
    };

    let now = Utc::now().to_rfc3339();
    let session_ids = payload
        .session_id
        .as_deref()
        .map(|id| dedupe_session_ids([id.to_string()]))
        .unwrap_or_default();
    let session_id = session_ids.first().cloned();
    let record = DevCaptureRecord {
        id: id.clone(),
        created_at: now.clone(),
        updated_at: now,
        kind,
        note: payload.note,
        status,
        region: payload.region,
        element: payload.element,
        app_state: payload.app_state,
        thumbnail_data_uri: payload.thumbnail_data_uri,
        has_annotated,
        has_crop,
        has_video,
        video_filename,
        video_media_type,
        video_duration_sec,
        video_path,
        session_id,
        session_ids,
        issue_number: None,
        issue_url: None,
    };

    let mut records = load_index(&root)?;
    records.retain(|existing| existing.id != id);
    records.insert(0, record.clone());
    save_index(&root, &records)?;
    Ok(record)
}

#[tauri::command]
fn dev_capture_update(
    app: AppHandle,
    id: String,
    patch: UpdateDevCapturePatch,
) -> Result<DevCaptureRecord, String> {
    validate_capture_id(&id)?;
    if let Some(status) = patch.status.as_deref() {
        validate_status(status)?;
    }
    let root = captures_root(&app)?;
    let mut records = load_index(&root)?;
    let Some(record) = records.iter_mut().find(|item| item.id == id) else {
        return Err(format!("Capture {id} not found"));
    };
    if let Some(note) = patch.note {
        record.note = note;
    }
    if let Some(status) = patch.status {
        record.status = status;
    }
    if let Some(session_ids) = patch.session_ids {
        let deduped = dedupe_session_ids(session_ids);
        record.session_id = deduped.first().cloned();
        record.session_ids = deduped;
    } else if let Some(session_id) = patch.session_id {
        if let Some(id) = session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let mut merged = record.session_ids.clone();
            if let Some(prev) = record.session_id.clone() {
                merged.push(prev);
            }
            record.session_ids = prepend_session_id(&merged, id);
            record.session_id = Some(id.to_string());
        } else {
            record.session_id = None;
        }
    }
    if let Some(issue_number) = patch.issue_number {
        record.issue_number = issue_number;
    }
    if let Some(issue_url) = patch.issue_url {
        record.issue_url = issue_url;
    }
    record.updated_at = Utc::now().to_rfc3339();
    let updated = record.clone();
    save_index(&root, &records)?;
    Ok(updated)
}

#[tauri::command]
fn dev_capture_delete(app: AppHandle, id: String) -> Result<(), String> {
    validate_capture_id(&id)?;
    let root = captures_root(&app)?;
    let mut records = load_index(&root)?;
    records.retain(|item| item.id != id);
    save_index(&root, &records)?;
    let item_dir = root.join(&id);
    if item_dir.exists() {
        fs::remove_dir_all(&item_dir)
            .map_err(|error| format!("Could not remove capture files: {error}"))?;
    }
    Ok(())
}

#[tauri::command]
fn dev_capture_read_image(app: AppHandle, id: String, kind: String) -> Result<String, String> {
    validate_capture_id(&id)?;
    let filename = match kind.as_str() {
        "annotated" => "annotated.png",
        "crop" => "crop.png",
        _ => return Err(format!("Unsupported image kind: {kind}")),
    };
    let path = captures_root(&app)?.join(&id).join(filename);
    let bytes = fs::read(&path)
        .map_err(|error| format!("Could not read {filename} for capture {id}: {error}"))?;
    Ok(encode_image_data_uri(&bytes))
}

fn normalize_parent_issue(parent: Option<&str>) -> Option<String> {
    let trimmed = parent?.trim().trim_start_matches('#');
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn parse_github_issue_url(stdout: &str) -> Option<(String, Option<u64>)> {
    let url = stdout
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| line.starts_with("https://") || line.starts_with("http://"))?
        .to_string();
    let number = url
        .rsplit('/')
        .next()
        .and_then(|segment| segment.parse::<u64>().ok());
    Some((url, number))
}

#[tauri::command]
async fn dev_capture_file_github_issue(
    app: AppHandle,
    request: FileGithubIssueRequest,
) -> Result<FiledGithubIssue, String> {
    validate_capture_id(&request.id)?;
    let title = request.title.trim().to_string();
    if title.is_empty() {
        return Err("Issue title cannot be empty".into());
    }
    let root = captures_root(&app)?;
    let item_dir = root.join(&request.id);
    let annotated_path = item_dir.join("annotated.png");
    let crop_path = item_dir.join("crop.png");
    let video_path = ["recording.mp4", "recording.mov"]
        .into_iter()
        .map(|name| item_dir.join(name))
        .find(|path| path.exists());

    let body_tmp = std::env::temp_dir().join(format!("bridge-dev-issue-{}.md", Uuid::new_v4()));
    fs::write(&body_tmp, &request.body)
        .map_err(|error| format!("Could not write temporary issue body: {error}"))?;

    let mut args: Vec<String> = vec![
        "issue".into(),
        "create".into(),
        "--title".into(),
        title,
        "--body-file".into(),
        body_tmp.to_string_lossy().to_string(),
    ];

    if let Some(repo) = request.repo.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--repo".into());
        args.push(repo.to_string());
    }
    if let Some(parent) = normalize_parent_issue(request.parent_issue.as_deref()) {
        args.push("--parent".into());
        args.push(parent);
    }
    for label in &request.labels {
        let trimmed = label.trim();
        if !trimmed.is_empty() {
            args.push("--label".into());
            args.push(trimmed.to_string());
        }
    }
    if let Some(video_path) = video_path {
        args.push("--attach".into());
        args.push(format!("{}#Bridge screen recording", video_path.display()));
    } else {
        if annotated_path.exists() {
            args.push("--attach".into());
            args.push(format!("{}#Annotated Bridge capture", annotated_path.display()));
        }
        if request.include_crop && crop_path.exists() {
            args.push("--attach".into());
            args.push(format!("{}#Cropped region", crop_path.display()));
        }
    }

    let cwd = request
        .cwd
        .as_deref()
        .map(PathBuf::from)
        .filter(|path| path.is_dir());

    let output = tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new("gh");
        cmd.args(&args);
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        let result = cmd.output();
        fs::remove_file(&body_tmp).ok();
        result
    })
    .await
    .map_err(|error| format!("GitHub CLI task failed: {error}"))?
    .map_err(|error| format!("Could not run `gh`: {error}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "gh issue create failed".into()
        } else {
            stderr
        });
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let (url, number) = parse_github_issue_url(&stdout)
        .ok_or_else(|| format!("Unexpected `gh issue create` output: {}", stdout.trim()))?;

    let mut records = load_index(&root)?;
    let Some(record) = records.iter_mut().find(|item| item.id == request.id) else {
        return Err(format!("Capture {} not found", request.id));
    };
    record.status = "tracked".to_string();
    record.issue_number = number;
    record.issue_url = Some(url.clone());
    record.updated_at = Utc::now().to_rfc3339();
    let updated = record.clone();
    save_index(&root, &records)?;

    Ok(FiledGithubIssue {
        number,
        url,
        record: updated,
    })
}

pub fn commands(invoke: tauri::ipc::Invoke<tauri::Wry>) -> bool {
    let handler: Box<dyn Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync> =
        Box::new(tauri::generate_handler![
            dev_capture_window,
            dev_capture_start_recording,
            dev_capture_stop_recording,
            dev_capture_cancel_recording,
            dev_capture_discard_pending_recording,
            dev_capture_list,
            dev_capture_save,
            dev_capture_update,
            dev_capture_delete,
            dev_capture_read_image,
            dev_capture_read_video,
            dev_capture_read_pending_video,
            dev_capture_file_github_issue,
        ]);
    handler(invoke)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_capture_ids_against_path_traversal() {
        assert!(validate_capture_id("abc-123_XYZ").is_ok());
        assert!(validate_capture_id("").is_err());
        assert!(validate_capture_id("../escape").is_err());
        assert!(validate_capture_id("a/b").is_err());
    }

    #[test]
    fn normalizes_parent_issue_numbers() {
        assert_eq!(normalize_parent_issue(Some("#1620")), Some("1620".into()));
        assert_eq!(normalize_parent_issue(Some(" 42 ")), Some("42".into()));
        assert_eq!(normalize_parent_issue(Some("  #  ")), None);
        assert_eq!(normalize_parent_issue(None), None);
    }

    #[test]
    fn parses_gh_issue_create_url_and_number() {
        let stdout = "Creating issue in owner/repo\nhttps://github.com/owner/repo/issues/1625\n";
        let (url, number) = parse_github_issue_url(stdout).expect("parses url");
        assert_eq!(url, "https://github.com/owner/repo/issues/1625");
        assert_eq!(number, Some(1625));
    }

    #[test]
    fn decodes_and_encodes_png_data_uris() {
        let original = b"\x89PNG\r\n\x1a\nhello";
        let uri = encode_image_data_uri(original);
        assert!(uri.starts_with("data:image/png;base64,"));
        let decoded = decode_data_uri(&uri).expect("decodes");
        assert_eq!(decoded, original);
    }

    #[test]
    fn prepends_and_dedupes_linked_session_ids() {
        let initial = vec!["s-1".to_string(), "s-2".to_string()];
        assert_eq!(
            prepend_session_id(&initial, "s-2"),
            vec!["s-2".to_string(), "s-1".to_string()]
        );
        assert_eq!(
            prepend_session_id(&initial, "s-3"),
            vec!["s-3".to_string(), "s-1".to_string(), "s-2".to_string()]
        );
    }

    #[test]
    fn validates_capture_kinds_and_video_filenames() {
        assert!(validate_kind("screenshot").is_ok());
        assert!(validate_kind("video").is_ok());
        assert!(validate_kind("audio").is_err());

        assert_eq!(safe_video_filename("recording.mp4"), Some("recording.mp4"));
        assert_eq!(safe_video_filename("recording.mov"), Some("recording.mov"));
        assert_eq!(safe_video_filename("../recording.mp4"), None);
        assert_eq!(safe_video_filename("other.mp4"), None);
    }

    #[test]
    fn formats_screencapture_window_rect() {
        assert_eq!(
            format_screencapture_rect(120.4, 44.6, 1380.2, 860.8).unwrap(),
            "120,45,1380,861"
        );
        assert!(format_screencapture_rect(0.0, 0.0, 0.0, 400.0).is_err());
    }
}
