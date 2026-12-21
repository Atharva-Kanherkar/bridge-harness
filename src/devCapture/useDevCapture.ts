import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComposerAttachment } from "@/pasteAttachments";
import { friendlyError } from "@/errors";
import {
  cancelDevCaptureRecording,
  captureWindow,
  deleteDevCapture,
  discardPendingDevRecording,
  fileDevCaptureGithubIssue,
  isDevCaptureEnabled,
  listDevCaptures,
  readDevCaptureImage,
  readPendingDevCaptureVideo,
  readStoredDevWorkspaceId,
  saveDevCapture,
  startDevCaptureRecording,
  stopDevCaptureRecording,
  updateDevCapture,
  videoPayloadToBlobUrl,
  writeStoredDevWorkspaceId,
} from "./api";
import { installDevErrorBuffer } from "./errorBuffer";
import {
  buildDiscussPrompt,
  getRecordSessionIds,
  resolveDevCaptureWorkspace,
  type WorkspaceLike,
} from "./formatters";
import { extractVideoArtifacts } from "./videoCompose";
import type {
  AppStateContext,
  DevCaptureRecord,
  DevCaptureStatus,
  FileGithubIssueRequest,
  SaveDevCapturePayload,
  StoppedRecording,
} from "./types";

interface ActiveCaptureSession {
  snapshotDataUri: string;
  appState: AppStateContext;
}

export interface ActiveRecordingSession {
  recordingId: string;
  startedAtMs: number;
  appState: AppStateContext;
  fullScreen: boolean;
}

export interface PendingRecordingReview {
  stopped: StoppedRecording;
  appState: AppStateContext;
  videoUrl: string;
  storyboardDataUri: string | null;
  thumbnailDataUri: string | null;
}

export interface UseDevCaptureOptions {
  workspaces: WorkspaceLike[];
  activeWorkspaceId: string | null;
  activeSessionId: string | null;
  snapshotAppState: () => Omit<AppStateContext, "gitSha" | "gitBranch">;
  onCreateDiscussionChat: (
    workspaceId: string | null,
    prompt: string,
    attachments: ComposerAttachment[],
  ) => Promise<string | undefined>;
  onAttachToSession: (sessionId: string, prompt: string, attachments: ComposerAttachment[]) => void;
  onError: (message: string) => void;
}

function mediaTypeFromDataUri(dataUri: string): string {
  return dataUri.startsWith("data:image/jpeg") ? "image/jpeg" : "image/png";
}

async function loadCaptureAttachments(record: DevCaptureRecord): Promise<ComposerAttachment[]> {
  const attachments: ComposerAttachment[] = [];
  if (record.hasAnnotated) {
    try {
      const dataUri = await readDevCaptureImage(record.id, "annotated");
      attachments.push({
        id: `dev-capture-${record.id}-annotated`,
        mediaType: mediaTypeFromDataUri(dataUri),
        dataUri,
      });
    } catch {
      // Fall back to thumbnail if full PNG is missing on disk.
    }
  }
  if (record.hasCrop) {
    try {
      const dataUri = await readDevCaptureImage(record.id, "crop");
      attachments.push({
        id: `dev-capture-${record.id}-crop`,
        mediaType: mediaTypeFromDataUri(dataUri),
        dataUri,
      });
    } catch {
      // Crop is optional.
    }
  }
  if (attachments.length === 0 && record.thumbnailDataUri) {
    attachments.push({
      id: `dev-capture-${record.id}-thumb`,
      mediaType: mediaTypeFromDataUri(record.thumbnailDataUri),
      dataUri: record.thumbnailDataUri,
    });
  }
  return attachments;
}

export function useDevCapture({
  workspaces,
  activeWorkspaceId,
  activeSessionId,
  snapshotAppState,
  onCreateDiscussionChat,
  onAttachToSession,
  onError,
}: UseDevCaptureOptions) {
  const enabled = isDevCaptureEnabled();
  const [records, setRecords] = useState<DevCaptureRecord[]>([]);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [activeCapture, setActiveCapture] = useState<ActiveCaptureSession | null>(null);
  const [recording, setRecording] = useState<ActiveRecordingSession | null>(null);
  const [recordingBusy, setRecordingBusy] = useState<"starting" | "stopping" | null>(null);
  const [pendingRecording, setPendingRecording] = useState<PendingRecordingReview | null>(null);
  const [pinnedWorkspaceId, setPinnedWorkspaceId] = useState<string | null>(readStoredDevWorkspaceId);

  const targetWorkspace = useMemo(
    () => resolveDevCaptureWorkspace(workspaces, pinnedWorkspaceId, activeWorkspaceId),
    [activeWorkspaceId, pinnedWorkspaceId, workspaces],
  );

  const selectTargetWorkspace = useCallback((workspaceId: string) => {
    const trimmed = workspaceId.trim();
    const next = trimmed ? trimmed : null;
    writeStoredDevWorkspaceId(next);
    setPinnedWorkspaceId(next);
  }, []);

  // Keep latest callbacks in refs so the global hotkeys never rebind unnecessarily.
  const latestRef = useRef({
    snapshotAppState,
    targetWorkspace,
    onError,
    activeCapture,
    recording,
    pendingRecording,
  });
  useEffect(() => {
    latestRef.current = {
      snapshotAppState,
      targetWorkspace,
      onError,
      activeCapture,
      recording,
      pendingRecording,
    };
  });
  const capturingRef = useRef(false);
  const recordingBusyRef = useRef(false);
  const pendingUrlRef = useRef<string | null>(null);

  useEffect(() => {
    pendingUrlRef.current = pendingRecording?.videoUrl ?? null;
  }, [pendingRecording]);

  useEffect(() => () => {
    if (pendingUrlRef.current) {
      URL.revokeObjectURL?.(pendingUrlRef.current);
      pendingUrlRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const uninstall = installDevErrorBuffer();
    void listDevCaptures()
      .then(setRecords)
      .catch(() => undefined);
    return uninstall;
  }, [enabled]);

  const startCapture = useCallback(async () => {
    if (
      !enabled
      || capturingRef.current
      || recordingBusyRef.current
      || latestRef.current.activeCapture
      || latestRef.current.recording
      || latestRef.current.pendingRecording
    ) return;
    capturingRef.current = true;
    setCapturing(true);
    setInboxOpen(false);
    try {
      const baseState = latestRef.current.snapshotAppState();
      const snap = await captureWindow(latestRef.current.targetWorkspace?.path ?? null);
      setActiveCapture({
        snapshotDataUri: snap.dataUri,
        appState: {
          ...baseState,
          gitSha: snap.gitSha,
          gitBranch: snap.gitBranch,
        },
      });
    } catch (error) {
      latestRef.current.onError(friendlyError(error, "Couldn't capture the Bridge window."));
    } finally {
      capturingRef.current = false;
      setCapturing(false);
    }
  }, [enabled]);

  const startRecording = useCallback(async (fullScreen = false) => {
    if (
      !enabled
      || capturingRef.current
      || recordingBusyRef.current
      || latestRef.current.activeCapture
      || latestRef.current.recording
      || latestRef.current.pendingRecording
    ) return;
    recordingBusyRef.current = true;
    setRecordingBusy("starting");
    setInboxOpen(false);
    try {
      const baseState = latestRef.current.snapshotAppState();
      const started = await startDevCaptureRecording(
        latestRef.current.targetWorkspace?.path ?? null,
        fullScreen,
      );
      setRecording({
        recordingId: started.recordingId,
        startedAtMs: Date.now(),
        fullScreen,
        appState: {
          ...baseState,
          gitSha: started.gitSha,
          gitBranch: started.gitBranch,
        },
      });
    } catch (error) {
      latestRef.current.onError(friendlyError(error, "Couldn't start screen recording."));
    } finally {
      recordingBusyRef.current = false;
      setRecordingBusy(null);
    }
  }, [enabled]);

  const stopRecording = useCallback(async () => {
    const active = latestRef.current.recording;
    if (!enabled || !active || recordingBusyRef.current) return;
    recordingBusyRef.current = true;
    setRecordingBusy("stopping");
    try {
      const stopped = await stopDevCaptureRecording();
      const latestState = latestRef.current.snapshotAppState();
      const payload = await readPendingDevCaptureVideo(stopped.recordingToken);
      const videoUrl = videoPayloadToBlobUrl(payload);
      const artifacts = await extractVideoArtifacts(videoUrl, stopped.durationSec);

      const mergedErrors = Array.from(
        new Set([...active.appState.recentErrors, ...latestState.recentErrors]),
      ).slice(-12);

      setRecording(null);
      setPendingRecording({
        stopped,
        videoUrl,
        storyboardDataUri: artifacts.storyboardDataUri,
        thumbnailDataUri: artifacts.thumbnailDataUri,
        appState: {
          ...latestState,
          gitSha: stopped.gitSha ?? active.appState.gitSha,
          gitBranch: stopped.gitBranch ?? active.appState.gitBranch,
          recentErrors: mergedErrors,
        },
      });
    } catch (error) {
      setRecording(null);
      latestRef.current.onError(friendlyError(error, "Couldn't finish screen recording."));
    } finally {
      recordingBusyRef.current = false;
      setRecordingBusy(null);
    }
  }, [enabled]);

  const cancelRecording = useCallback(async () => {
    if (!latestRef.current.recording || recordingBusyRef.current) return;
    recordingBusyRef.current = true;
    setRecordingBusy("stopping");
    try {
      await cancelDevCaptureRecording();
    } catch {
      // Best-effort cancel.
    } finally {
      setRecording(null);
      recordingBusyRef.current = false;
      setRecordingBusy(null);
    }
  }, []);

  const discardPendingRecording = useCallback(async () => {
    const pending = latestRef.current.pendingRecording;
    if (!pending) return;
    URL.revokeObjectURL?.(pending.videoUrl);
    setPendingRecording(null);
    try {
      await discardPendingDevRecording(pending.stopped.recordingToken);
    } catch {
      // Best-effort cleanup of temp video file.
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const meta = event.metaKey || event.ctrlKey;
      if (!meta || !event.shiftKey || event.altKey) return;
      const lower = event.key.toLowerCase();
      if (lower === "b" || event.code === "KeyB") {
        event.preventDefault();
        event.stopPropagation();
        void startCapture();
        return;
      }
      if (lower === "r" || event.code === "KeyR") {
        event.preventDefault();
        event.stopPropagation();
        if (latestRef.current.recording) {
          void stopRecording();
        } else {
          void startRecording(false);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [enabled, startCapture, startRecording, stopRecording]);

  const discussInNewChat = useCallback(async (record: DevCaptureRecord) => {
    const attachments = await loadCaptureAttachments(record);
    const prompt = buildDiscussPrompt(record);
    const targetWorkspaceId = targetWorkspace?.id ?? activeWorkspaceId ?? null;
    const createdSessionId = await onCreateDiscussionChat(targetWorkspaceId, prompt, attachments);
    if (!createdSessionId) return;
    const updated = await updateDevCapture(record.id, {
      status: "discussing",
      sessionId: createdSessionId,
    });
    setRecords(prev => prev.map(item => (item.id === updated.id ? updated : item)));
  }, [activeWorkspaceId, onCreateDiscussionChat, targetWorkspace?.id]);

  const attachToSession = useCallback(async (record: DevCaptureRecord, sessionId: string) => {
    const attachments = await loadCaptureAttachments(record);
    const prompt = buildDiscussPrompt(record);
    onAttachToSession(sessionId, prompt, attachments);
    const updated = await updateDevCapture(record.id, {
      status: record.status === "inbox" ? "discussing" : record.status,
      sessionId,
    });
    setRecords(prev => prev.map(item => (item.id === updated.id ? updated : item)));
  }, [onAttachToSession]);

  const attachToCurrentChat = useCallback(async (record: DevCaptureRecord) => {
    if (!activeSessionId) return;
    await attachToSession(record, activeSessionId);
  }, [activeSessionId, attachToSession]);

  const linkSession = useCallback(async (record: DevCaptureRecord, sessionId: string) => {
    const updated = await updateDevCapture(record.id, {
      status: record.status === "inbox" ? "discussing" : record.status,
      sessionId,
    });
    setRecords(prev => prev.map(item => (item.id === updated.id ? updated : item)));
  }, []);

  const unlinkSession = useCallback(async (record: DevCaptureRecord, sessionId: string) => {
    const remaining = getRecordSessionIds(record).filter(id => id !== sessionId);
    const updated = await updateDevCapture(record.id, {
      sessionIds: remaining,
    });
    setRecords(prev => prev.map(item => (item.id === updated.id ? updated : item)));
  }, []);

  const completeCapture = useCallback(async (
    payload: SaveDevCapturePayload,
    mode: "inbox" | "discuss",
  ) => {
    const saved = await saveDevCapture(payload);
    setRecords(prev => [saved, ...prev.filter(item => item.id !== saved.id)]);
    setActiveCapture(null);
    if (mode === "discuss") {
      await discussInNewChat(saved);
    }
  }, [discussInNewChat]);

  const completeRecording = useCallback(async (
    note: string,
    mode: "inbox" | "discuss",
  ) => {
    const pending = latestRef.current.pendingRecording;
    if (!pending) return;
    const viewportWidth = pending.appState.windowWidth || (typeof window !== "undefined" ? window.innerWidth : 0);
    const viewportHeight = pending.appState.windowHeight || (typeof window !== "undefined" ? window.innerHeight : 0);
    const saved = await saveDevCapture({
      kind: "video",
      note: note.trim(),
      status: mode === "discuss" ? "discussing" : "inbox",
      region: {
        x: 0,
        y: 0,
        width: viewportWidth,
        height: viewportHeight,
        viewportWidth,
        viewportHeight,
      },
      element: null,
      appState: pending.appState,
      annotatedDataUri: pending.storyboardDataUri,
      thumbnailDataUri: pending.thumbnailDataUri,
      recordingToken: pending.stopped.recordingToken,
      videoDurationSec: pending.stopped.durationSec,
    });
    URL.revokeObjectURL?.(pending.videoUrl);
    setPendingRecording(null);
    setRecords(prev => [saved, ...prev.filter(item => item.id !== saved.id)]);
    if (mode === "discuss") {
      await discussInNewChat(saved);
    }
  }, [discussInNewChat]);

  const updateStatus = useCallback(async (id: string, status: DevCaptureStatus) => {
    const updated = await updateDevCapture(id, { status });
    setRecords(prev => prev.map(item => (item.id === updated.id ? updated : item)));
  }, []);

  const updateNote = useCallback(async (id: string, note: string) => {
    const updated = await updateDevCapture(id, { note });
    setRecords(prev => prev.map(item => (item.id === updated.id ? updated : item)));
  }, []);

  const removeCapture = useCallback(async (id: string) => {
    await deleteDevCapture(id);
    setRecords(prev => prev.filter(item => item.id !== id));
  }, []);

  const fileGithubIssue = useCallback(async (request: FileGithubIssueRequest) => {
    const filed = await fileDevCaptureGithubIssue(request);
    setRecords(prev => prev.map(item => (item.id === filed.record.id ? filed.record : item)));
  }, []);

  const openCount = useMemo(
    () => records.filter(item => item.status === "inbox" || item.status === "discussing").length,
    [records],
  );

  return {
    enabled,
    records,
    openCount,
    inboxOpen,
    setInboxOpen,
    capturing,
    activeCapture,
    cancelCapture: () => setActiveCapture(null),
    startCapture,
    completeCapture,
    recording,
    recordingBusy,
    pendingRecording,
    startRecording,
    stopRecording,
    cancelRecording,
    discardPendingRecording,
    completeRecording,
    discussInNewChat,
    attachToSession,
    attachToCurrentChat,
    linkSession,
    unlinkSession,
    updateStatus,
    updateNote,
    removeCapture,
    fileGithubIssue,
    targetWorkspace,
    targetWorkspaceId: targetWorkspace?.id ?? null,
    selectTargetWorkspace,
    bridgeRepoPath: targetWorkspace?.path ?? null,
  };
}
