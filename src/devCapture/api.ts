import { invoke } from "@tauri-apps/api/core";
import type {
  DevCaptureRecord,
  FileGithubIssueRequest,
  FiledGithubIssue,
  SaveDevCapturePayload,
  StartedRecording,
  StoppedRecording,
  UpdateDevCapturePatch,
  VideoPayload,
  WindowSnapshot,
} from "./types";

const DEV_CAPTURE_FLAG_KEY = "bridge.devCapture.enabled";
const DEV_CAPTURE_PARENT_KEY = "bridge.devCapture.parentIssue";
const DEV_CAPTURE_LABELS_KEY = "bridge.devCapture.labels";
const DEV_CAPTURE_WORKSPACE_KEY = "bridge.devCapture.workspaceId";

export function isTauriShell(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * Dev Capture Mode is active automatically in Vite dev builds (`tauri dev` /
 * `bun run dev`), or can be opted into explicitly via localStorage.
 */
export function isDevCaptureEnabled(): boolean {
  if (import.meta.env.DEV) return true;
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(DEV_CAPTURE_FLAG_KEY) === "1";
  } catch {
    return false;
  }
}

export function readStoredParentIssue(): string {
  try {
    return localStorage.getItem(DEV_CAPTURE_PARENT_KEY) ?? "";
  } catch {
    return "";
  }
}

export function writeStoredParentIssue(value: string): void {
  try {
    const trimmed = value.trim();
    if (trimmed) localStorage.setItem(DEV_CAPTURE_PARENT_KEY, trimmed);
    else localStorage.removeItem(DEV_CAPTURE_PARENT_KEY);
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

export function readStoredIssueLabels(): string {
  try {
    return localStorage.getItem(DEV_CAPTURE_LABELS_KEY) ?? "ui-ux";
  } catch {
    return "ui-ux";
  }
}

export function writeStoredIssueLabels(value: string): void {
  try {
    localStorage.setItem(DEV_CAPTURE_LABELS_KEY, value.trim());
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

export function readStoredDevWorkspaceId(): string | null {
  try {
    const raw = localStorage.getItem(DEV_CAPTURE_WORKSPACE_KEY)?.trim();
    return raw ? raw : null;
  } catch {
    return null;
  }
}

export function writeStoredDevWorkspaceId(workspaceId: string | null): void {
  try {
    const trimmed = workspaceId?.trim();
    if (trimmed) localStorage.setItem(DEV_CAPTURE_WORKSPACE_KEY, trimmed);
    else localStorage.removeItem(DEV_CAPTURE_WORKSPACE_KEY);
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

export async function captureWindow(repoPath?: string | null): Promise<WindowSnapshot> {
  return invoke<WindowSnapshot>("dev_capture_window", { repoPath: repoPath ?? null });
}

export async function startDevCaptureRecording(
  repoPath?: string | null,
  fullScreen = false,
): Promise<StartedRecording> {
  return invoke<StartedRecording>("dev_capture_start_recording", {
    repoPath: repoPath ?? null,
    fullScreen,
  });
}

export async function stopDevCaptureRecording(): Promise<StoppedRecording> {
  return invoke<StoppedRecording>("dev_capture_stop_recording");
}

export async function cancelDevCaptureRecording(): Promise<void> {
  return invoke<void>("dev_capture_cancel_recording");
}

export async function discardPendingDevRecording(recordingToken: string): Promise<void> {
  return invoke<void>("dev_capture_discard_pending_recording", { recordingToken });
}

export async function listDevCaptures(): Promise<DevCaptureRecord[]> {
  if (!isTauriShell()) return [];
  return invoke<DevCaptureRecord[]>("dev_capture_list");
}

export async function saveDevCapture(payload: SaveDevCapturePayload): Promise<DevCaptureRecord> {
  return invoke<DevCaptureRecord>("dev_capture_save", { payload });
}

export async function updateDevCapture(id: string, patch: UpdateDevCapturePatch): Promise<DevCaptureRecord> {
  return invoke<DevCaptureRecord>("dev_capture_update", { id, patch });
}

export async function deleteDevCapture(id: string): Promise<void> {
  return invoke<void>("dev_capture_delete", { id });
}

export async function readDevCaptureImage(id: string, kind: "annotated" | "crop"): Promise<string> {
  return invoke<string>("dev_capture_read_image", { id, kind });
}

export async function readDevCaptureVideo(id: string): Promise<VideoPayload> {
  return invoke<VideoPayload>("dev_capture_read_video", { id });
}

export async function readPendingDevCaptureVideo(recordingToken: string): Promise<VideoPayload> {
  return invoke<VideoPayload>("dev_capture_read_pending_video", { recordingToken });
}

export function videoPayloadToBlobUrl(payload: VideoPayload): string {
  const binary = atob(payload.dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: payload.mediaType || "video/mp4" });
  return URL.createObjectURL(blob);
}

export async function fileDevCaptureGithubIssue(request: FileGithubIssueRequest): Promise<FiledGithubIssue> {
  return invoke<FiledGithubIssue>("dev_capture_file_github_issue", { request });
}
