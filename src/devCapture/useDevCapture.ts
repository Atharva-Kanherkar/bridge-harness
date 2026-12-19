import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComposerAttachment } from "@/pasteAttachments";
import { friendlyError } from "@/errors";
import {
  captureWindow,
  deleteDevCapture,
  fileDevCaptureGithubIssue,
  isDevCaptureEnabled,
  listDevCaptures,
  readDevCaptureImage,
  readStoredDevWorkspaceId,
  saveDevCapture,
  updateDevCapture,
  writeStoredDevWorkspaceId,
} from "./api";
import { installDevErrorBuffer } from "./errorBuffer";
import {
  buildDiscussPrompt,
  getRecordSessionIds,
  resolveDevCaptureWorkspace,
  type WorkspaceLike,
} from "./formatters";
import type {
  AppStateContext,
  DevCaptureRecord,
  DevCaptureStatus,
  FileGithubIssueRequest,
  SaveDevCapturePayload,
} from "./types";

interface ActiveCaptureSession {
  snapshotDataUri: string;
  appState: AppStateContext;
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

async function loadCaptureAttachments(record: DevCaptureRecord): Promise<ComposerAttachment[]> {
  const attachments: ComposerAttachment[] = [];
  if (record.hasAnnotated) {
    try {
      const dataUri = await readDevCaptureImage(record.id, "annotated");
      attachments.push({
        id: `dev-capture-${record.id}-annotated`,
        mediaType: "image/png",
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
        mediaType: "image/png",
        dataUri,
      });
    } catch {
      // Crop is optional.
    }
  }
  if (attachments.length === 0 && record.thumbnailDataUri) {
    attachments.push({
      id: `dev-capture-${record.id}-thumb`,
      mediaType: record.thumbnailDataUri.startsWith("data:image/jpeg") ? "image/jpeg" : "image/png",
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

  // Keep latest callbacks in refs so the global hotkey never rebinds unnecessarily.
  const latestRef = useRef({
    snapshotAppState,
    targetWorkspace,
    onError,
    activeCapture,
  });
  useEffect(() => {
    latestRef.current = {
      snapshotAppState,
      targetWorkspace,
      onError,
      activeCapture,
    };
  });
  const capturingRef = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    const uninstall = installDevErrorBuffer();
    void listDevCaptures()
      .then(setRecords)
      .catch(() => undefined);
    return uninstall;
  }, [enabled]);

  const startCapture = useCallback(async () => {
    if (!enabled || capturingRef.current || latestRef.current.activeCapture) return;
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

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const meta = event.metaKey || event.ctrlKey;
      if (!meta || !event.shiftKey || event.altKey) return;
      if (event.key.toLowerCase() !== "b" && event.code !== "KeyB") return;
      event.preventDefault();
      event.stopPropagation();
      void startCapture();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [enabled, startCapture]);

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
