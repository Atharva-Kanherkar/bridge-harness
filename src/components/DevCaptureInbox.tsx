import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Crosshair,
  ExternalLink,
  GitBranch,
  GitPullRequestCreate,
  Link2,
  MessageSquare,
  Paperclip,
  Plus,
  Trash2,
  Video,
  X,
  XCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { RowButton } from "@/components/ui/row";
import { Segmented } from "@/components/ui/segmented";
import { SelectField, type SelectFieldOption } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { friendlyError } from "@/errors";
import { formatShortcut } from "@/lib/platform";
import {
  readDevCaptureImage,
  readDevCaptureVideo,
  readStoredIssueLabels,
  readStoredParentIssue,
  videoPayloadToBlobUrl,
  writeStoredIssueLabels,
  writeStoredParentIssue,
} from "@/devCapture/api";
import {
  buildGithubIssueDraft,
  deriveShortTitle,
  getRecordSessionIds,
  isVideoCapture,
  rankSessionsForCapture,
  type WorkspaceLike,
} from "@/devCapture/formatters";
import { formatVideoDuration } from "@/devCapture/videoCompose";
import type {
  DevCaptureRecord,
  DevCaptureSessionSummary,
  DevCaptureStatus,
  FileGithubIssueRequest,
} from "@/devCapture/types";
import { cn } from "@/lib/utils";

type FilterBucket = "open" | "all" | "tracked" | "done";

interface DevCaptureInboxProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  records: DevCaptureRecord[];
  workspaces: WorkspaceLike[];
  targetWorkspaceId: string | null;
  onSelectTargetWorkspace: (workspaceId: string) => void;
  sessions: DevCaptureSessionSummary[];
  activeSessionId: string | null;
  bridgeRepoPath: string | null;
  recordingActive?: boolean;
  onStartCapture: () => void;
  onStartRecording: (fullScreen?: boolean) => void;
  onDiscussNewChat: (record: DevCaptureRecord) => Promise<void>;
  onAttachToSession: (record: DevCaptureRecord, sessionId: string) => Promise<void>;
  onLinkSession: (record: DevCaptureRecord, sessionId: string) => Promise<void>;
  onUnlinkSession: (record: DevCaptureRecord, sessionId: string) => Promise<void>;
  onOpenSession: (sessionId: string) => void;
  onUpdateStatus: (id: string, status: DevCaptureStatus) => Promise<void>;
  onUpdateNote: (id: string, note: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onFileGithubIssue: (request: FileGithubIssueRequest) => Promise<void>;
}

const STATUS_LABELS: Record<DevCaptureStatus, string> = {
  inbox: "Inbox",
  discussing: "Discussing",
  tracked: "Tracked",
  fixed: "Fixed",
  dismissed: "Dismissed",
};

function statusVariant(status: DevCaptureStatus): "outline" | "secondary" | "info" | "success" {
  switch (status) {
    case "inbox":
      return "secondary";
    case "discussing":
      return "info";
    case "tracked":
      return "outline";
    case "fixed":
      return "success";
    case "dismissed":
      return "outline";
  }
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function matchesBucket(record: DevCaptureRecord, bucket: FilterBucket): boolean {
  switch (bucket) {
    case "open":
      return record.status === "inbox" || record.status === "discussing";
    case "tracked":
      return record.status === "tracked";
    case "done":
      return record.status === "fixed" || record.status === "dismissed";
    case "all":
      return true;
  }
}

function formatWorkspaceLabel(ws: WorkspaceLike): string {
  const branch = ws.branch?.trim();
  if (branch && branch.toLowerCase() !== ws.name.trim().toLowerCase()) {
    return `${ws.name} (${branch})`;
  }
  return ws.name || ws.path;
}

export function DevCaptureInbox({
  open,
  onOpenChange,
  records,
  workspaces,
  targetWorkspaceId,
  onSelectTargetWorkspace,
  sessions,
  activeSessionId,
  bridgeRepoPath,
  recordingActive = false,
  onStartCapture,
  onStartRecording,
  onDiscussNewChat,
  onAttachToSession,
  onLinkSession,
  onUnlinkSession,
  onOpenSession,
  onUpdateStatus,
  onUpdateNote,
  onDelete,
  onFileGithubIssue,
}: DevCaptureInboxProps) {
  const [bucket, setBucket] = useState<FilterBucket>("open");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [imageView, setImageView] = useState<"annotated" | "crop">("annotated");
  const [videoView, setVideoView] = useState<"video" | "storyboard">("video");
  const [loadedImages, setLoadedImages] = useState<Record<string, string>>({});
  const [loadedVideos, setLoadedVideos] = useState<Record<string, string>>({});
  const [videoLoadFailed, setVideoLoadFailed] = useState<Record<string, boolean>>({});
  const loadedVideosRef = useRef<Record<string, string>>({});
  const [editedNotes, setEditedNotes] = useState<Record<string, string>>({});
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pickedChatId, setPickedChatId] = useState<string>("");

  const [githubFormOpen, setGithubFormOpen] = useState(false);
  const [issueTitle, setIssueTitle] = useState("");
  const [issueParent, setIssueParent] = useState(readStoredParentIssue);
  const [issueLabels, setIssueLabels] = useState(readStoredIssueLabels);
  const [issueBody, setIssueBody] = useState("");

  const sessionsById = useMemo(
    () => new Map(sessions.map(item => [item.id, item])),
    [sessions],
  );

  const selectedWorkspace = useMemo(
    () => workspaces.find(ws => ws.id === targetWorkspaceId) ?? null,
    [targetWorkspaceId, workspaces],
  );

  const workspaceOptions = useMemo<SelectFieldOption[]>(() => {
    const distinctProjects = new Set(workspaces.map(ws => ws.projectName).filter(Boolean));
    const useGroups = distinctProjects.size > 1;
    return workspaces.map(ws => ({
      value: ws.id,
      label: formatWorkspaceLabel(ws),
      ...(useGroups ? { group: ws.projectName ?? "Folders" } : {}),
    }));
  }, [workspaces]);

  const visibleRecords = useMemo(
    () => records.filter(record => matchesBucket(record, bucket)),
    [bucket, records],
  );

  const selected = useMemo(
    () => visibleRecords.find(item => item.id === selectedId) ?? visibleRecords[0] ?? null,
    [selectedId, visibleRecords],
  );

  const selectedLinkedChats = useMemo(() => {
    if (!selected) return [] as DevCaptureSessionSummary[];
    return getRecordSessionIds(selected)
      .map(id => sessionsById.get(id))
      .filter((item): item is DevCaptureSessionSummary => !!item);
  }, [selected, sessionsById]);

  const primaryLinkedChat = useMemo(
    () => selectedLinkedChats.find(chat => chat.isRunning) ?? selectedLinkedChats[0] ?? null,
    [selectedLinkedChats],
  );

  const unlinkedCandidateChats = useMemo(() => {
    if (!selected) return [] as DevCaptureSessionSummary[];
    const linked = new Set(selectedLinkedChats.map(chat => chat.id));
    return rankSessionsForCapture(sessions, targetWorkspaceId, linked);
  }, [selected, selectedLinkedChats, sessions, targetWorkspaceId]);

  const candidateChatOptions = useMemo<SelectFieldOption[]>(() => (
    unlinkedCandidateChats.map(chat => {
      const inTarget = !!targetWorkspaceId && chat.workspaceId === targetWorkspaceId;
      const group = inTarget
        ? (chat.isRunning ? "Running in this worktree" : "In this worktree")
        : (chat.isRunning ? "Running (other worktrees)" : "Other worktrees");
      const suffix = chat.isRunning ? " · Running" : chat.isWaiting ? " · Waiting" : "";
      const wsLabel = !inTarget && chat.workspaceName ? ` · ${chat.workspaceName}` : "";
      return {
        value: chat.id,
        label: `${chat.title}${suffix}${wsLabel}`,
        group,
      };
    })
  ), [targetWorkspaceId, unlinkedCandidateChats]);

  const resolvedPickedChatId = unlinkedCandidateChats.some(chat => chat.id === pickedChatId)
    ? pickedChatId
    : (unlinkedCandidateChats[0]?.id ?? "");

  const noteDraft = selected ? (editedNotes[selected.id] ?? selected.note) : "";
  const setNoteDraft = (value: string) => {
    if (!selected) return;
    setEditedNotes(prev => ({ ...prev, [selected.id]: value }));
  };

  const selectCapture = (id: string) => {
    setSelectedId(id);
    setImageView("annotated");
    setVideoView("video");
    setGithubFormOpen(false);
    setActionError(null);
    setPickedChatId("");
  };

  const changeBucket = (next: FilterBucket) => {
    setBucket(next);
    setImageView("annotated");
    setVideoView("video");
    setGithubFormOpen(false);
    setActionError(null);
    setPickedChatId("");
  };

  useEffect(() => () => {
    for (const url of Object.values(loadedVideosRef.current)) {
      URL.revokeObjectURL?.(url);
    }
    loadedVideosRef.current = {};
  }, []);

  // Lazily load full-resolution annotated / cropped PNG (or storyboard) for the selected capture.
  useEffect(() => {
    if (!open || !selected) return;
    const isVideo = isVideoCapture(selected);
    const kind = !isVideo && imageView === "crop" && selected.hasCrop ? "crop" : "annotated";
    if (kind === "annotated" && !selected.hasAnnotated) return;
    const cacheKey = `${selected.id}:${kind}`;
    if (loadedImages[cacheKey]) return;
    let cancelled = false;
    void readDevCaptureImage(selected.id, kind)
      .then(uri => {
        if (!cancelled) setLoadedImages(prev => ({ ...prev, [cacheKey]: uri }));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [imageView, loadedImages, open, selected]);

  // Lazily load saved recording bytes into a revocable Blob URL for inline playback.
  useEffect(() => {
    if (!open || !selected || !isVideoCapture(selected)) return;
    if (loadedVideos[selected.id] || videoLoadFailed[selected.id]) return;
    let cancelled = false;
    void readDevCaptureVideo(selected.id)
      .then(payload => {
        const url = videoPayloadToBlobUrl(payload);
        if (cancelled) {
          URL.revokeObjectURL?.(url);
          return;
        }
        loadedVideosRef.current[selected.id] = url;
        setLoadedVideos(prev => ({ ...prev, [selected.id]: url }));
      })
      .catch(() => {
        if (!cancelled) {
          setVideoLoadFailed(prev => ({ ...prev, [selected.id]: true }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [loadedVideos, open, selected, videoLoadFailed]);

  const openGithubForm = () => {
    if (!selected) return;
    const storedParent = readStoredParentIssue();
    const draft = buildGithubIssueDraft({ ...selected, note: noteDraft }, storedParent);
    setIssueParent(storedParent);
    setIssueLabels(readStoredIssueLabels());
    setIssueTitle(draft.title);
    setIssueBody(draft.body);
    setActionError(null);
    setGithubFormOpen(true);
  };

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyAction(key);
    setActionError(null);
    try {
      await fn();
    } catch (error) {
      setActionError(friendlyError(error, "Couldn't complete that capture action."));
    } finally {
      setBusyAction(null);
    }
  };

  const saveNoteIfDirty = async (record: DevCaptureRecord): Promise<DevCaptureRecord> => {
    const trimmed = noteDraft.trim();
    if (trimmed === record.note.trim()) return record;
    await onUpdateNote(record.id, trimmed);
    return { ...record, note: trimmed };
  };

  const captureShortcut = formatShortcut({ meta: true, shift: true }, "B");
  const recordShortcut = formatShortcut({ meta: true, shift: true }, "R");
  const selectedIsVideo = selected ? isVideoCapture(selected) : false;
  const activeImageKey = selected
    ? `${selected.id}:${!selectedIsVideo && imageView === "crop" && selected.hasCrop ? "crop" : "annotated"}`
    : "";
  const previewSrc = (activeImageKey && loadedImages[activeImageKey]) || selected?.thumbnailDataUri || null;
  const activeVideoUrl = selected && selectedIsVideo ? loadedVideos[selected.id] ?? null : null;
  const activeVideoFailed = selected && selectedIsVideo ? !!videoLoadFailed[selected.id] : false;
  const openCount = records.filter(item => item.status === "inbox" || item.status === "discussing").length;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-5xl overflow-hidden">
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-3 pr-8">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <DialogTitle>Dev capture inbox</DialogTitle>
                <Badge variant="secondary" size="sm">{openCount} open</Badge>
              </div>
              <DialogDescription>
                Screenshot ({captureShortcut}) or record ({recordShortcut}), work in one pinned worktree, and resume any bug&apos;s chat from here.
              </DialogDescription>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Segmented
                label="Filter captures"
                value={bucket}
                onChange={changeBucket}
                options={[
                  { value: "open", label: "Open" },
                  { value: "tracked", label: "Tracked" },
                  { value: "done", label: "Done" },
                  { value: "all", label: "All" },
                ]}
              />
              <Button
                variant="outline"
                size="compact"
                disabled={recordingActive}
                tooltip={`Record Bridge window (${recordShortcut})`}
                onClick={() => {
                  onOpenChange(false);
                  onStartRecording(false);
                }}
              >
                <Video size={13} aria-hidden="true" />
                Record
              </Button>
              <Button
                variant="default"
                size="compact"
                tooltip={`Capture screenshot (${captureShortcut})`}
                onClick={() => {
                  onOpenChange(false);
                  onStartCapture();
                }}
              >
                <Crosshair size={13} aria-hidden="true" />
                Capture
              </Button>
            </div>
          </div>

          {/* Single worktree bar: every bug discussion & GitHub filing follows this directory */}
          <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-border pt-2.5">
            <div className="flex shrink-0 items-center gap-1.5 text-caption font-medium text-foreground">
              <GitBranch size={13} className="text-muted-foreground" aria-hidden="true" />
              <span>Bug worktree</span>
            </div>
            <div className="w-[240px] shrink-0">
              <SelectField
                label="Bug worktree"
                size="sm"
                value={targetWorkspaceId ?? ""}
                placeholder="Choose a worktree"
                options={workspaceOptions}
                disabled={workspaces.length === 0}
                onChange={onSelectTargetWorkspace}
              />
            </div>
            {selectedWorkspace?.path && (
              <span className="min-w-0 flex-1 truncate font-mono text-micro text-muted-foreground">
                {selectedWorkspace.path}
              </span>
            )}
          </div>
        </DialogHeader>

        <div className="grid h-[min(68vh,600px)] min-h-[380px] grid-cols-1 border-t border-border sm:grid-cols-[270px_1fr]">
          {/* Left capture list */}
          <div className="flex min-h-0 flex-col border-b border-border sm:border-r sm:border-b-0">
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              {visibleRecords.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 px-4 py-8 text-center">
                  <p className="text-meta text-muted-foreground">No captures in this view.</p>
                  <p className="text-caption text-muted-foreground/80">
                    Press {captureShortcut} for a screenshot or {recordShortcut} to record the Bridge window.
                  </p>
                </div>
              ) : (
                <div className="flex flex-col gap-1">
                  {visibleRecords.map(item => {
                    const isSelected = selected?.id === item.id;
                    const itemIsVideo = isVideoCapture(item);
                    const title = deriveShortTitle(
                      item.note,
                      itemIsVideo ? `Recording on ${item.appState.view}` : `Capture on ${item.appState.view}`,
                    );
                    const itemChats = getRecordSessionIds(item)
                      .map(id => sessionsById.get(id))
                      .filter((chat): chat is DevCaptureSessionSummary => !!chat);
                    const hasRunningChat = itemChats.some(chat => chat.isRunning);
                    return (
                      <RowButton
                        key={item.id}
                        tone="selection"
                        shape="card"
                        size="card"
                        active={isSelected}
                        onClick={() => selectCapture(item.id)}
                      >
                        <div className="flex w-full flex-col gap-1.5">
                          <div className="flex items-start gap-2">
                            {item.thumbnailDataUri ? (
                              <img
                                src={item.thumbnailDataUri}
                                alt=""
                                className="h-10 w-14 shrink-0 rounded-sm border border-border object-cover"
                              />
                            ) : itemIsVideo ? (
                              <div className="flex h-10 w-14 shrink-0 items-center justify-center rounded-sm border border-border bg-card text-muted-foreground">
                                <Video size={14} aria-hidden="true" />
                              </div>
                            ) : null}
                            <div className="min-w-0 flex-1">
                              <p className="line-clamp-2 text-meta font-medium leading-snug">{title}</p>
                              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                <Badge variant={statusVariant(item.status)} size="sm">
                                  {STATUS_LABELS[item.status]}
                                </Badge>
                                {itemIsVideo && (
                                  <Badge variant="outline" size="sm">
                                    Video · {formatVideoDuration(item.videoDurationSec)}
                                  </Badge>
                                )}
                                {hasRunningChat ? (
                                  <Badge variant="info" size="sm">Running</Badge>
                                ) : itemChats.length > 0 ? (
                                  <span className="text-micro text-muted-foreground">
                                    {itemChats.length} {itemChats.length === 1 ? "chat" : "chats"}
                                  </span>
                                ) : null}
                                {item.issueNumber && (
                                  <span className="font-mono text-micro text-muted-foreground">#{item.issueNumber}</span>
                                )}
                              </div>
                            </div>
                          </div>
                          <div className="flex items-center justify-between gap-2 text-micro text-muted-foreground">
                            <span className="truncate font-mono">
                              {item.element?.componentStack.slice(-1)[0] ?? item.appState.view}
                            </span>
                            <span className="shrink-0">{formatTimestamp(item.createdAt)}</span>
                          </div>
                        </div>
                      </RowButton>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Right detail pane */}
          <div className="flex min-h-0 flex-col overflow-y-auto p-4">
            {!selected ? (
              <div className="flex h-full items-center justify-center text-meta text-muted-foreground">
                Select a capture to inspect or discuss.
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {/* Action bar */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {primaryLinkedChat ? (
                      <>
                        <Button
                          variant="default"
                          size="compact"
                          onClick={() => {
                            onOpenSession(primaryLinkedChat.id);
                            onOpenChange(false);
                          }}
                        >
                          <MessageSquare size={13} aria-hidden="true" />
                          {primaryLinkedChat.isRunning ? "Resume running chat" : "Continue chat"}
                        </Button>
                        <Button
                          variant="outline"
                          size="compact"
                          loading={busyAction === "discuss"}
                          disabled={!!busyAction}
                          onClick={() => void runAction("discuss", async () => {
                            const fresh = await saveNoteIfDirty(selected);
                            await onDiscussNewChat(fresh);
                            onOpenChange(false);
                          })}
                        >
                          <Plus size={13} aria-hidden="true" />
                          New chat
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant="default"
                        size="compact"
                        loading={busyAction === "discuss"}
                        disabled={!!busyAction}
                        onClick={() => void runAction("discuss", async () => {
                          const fresh = await saveNoteIfDirty(selected);
                          await onDiscussNewChat(fresh);
                          onOpenChange(false);
                        })}
                      >
                        <MessageSquare size={13} aria-hidden="true" />
                        Discuss in new chat
                      </Button>
                    )}
                    {activeSessionId && (
                      <Button
                        variant="outline"
                        size="compact"
                        loading={busyAction === "attach-current"}
                        disabled={!!busyAction}
                        onClick={() => void runAction("attach-current", async () => {
                          const fresh = await saveNoteIfDirty(selected);
                          await onAttachToSession(fresh, activeSessionId);
                          onOpenChange(false);
                        })}
                      >
                        <Paperclip size={13} aria-hidden="true" />
                        Attach to current chat
                      </Button>
                    )}
                  </div>

                  <div className="flex items-center gap-1">
                    {selected.issueUrl ? (
                      <Button
                        variant="outline"
                        size="compact"
                        onClick={() => window.open(selected.issueUrl!, "_blank", "noopener,noreferrer")}
                      >
                        <ExternalLink size={13} aria-hidden="true" />
                        Issue {selected.issueNumber ? `#${selected.issueNumber}` : ""}
                      </Button>
                    ) : (
                      <Button
                        variant="outline"
                        size="compact"
                        disabled={!!busyAction}
                        onClick={() => (githubFormOpen ? setGithubFormOpen(false) : openGithubForm())}
                      >
                        <GitPullRequestCreate size={13} aria-hidden="true" />
                        File GitHub issue
                      </Button>
                    )}
                    {selected.status !== "fixed" && (
                      <Button
                        variant="ghost"
                        size="icon-compact"
                        tooltip="Mark fixed"
                        disabled={!!busyAction}
                        onClick={() => void runAction("fixed", () => onUpdateStatus(selected.id, "fixed"))}
                      >
                        <Check size={14} aria-hidden="true" />
                      </Button>
                    )}
                    {selected.status !== "dismissed" && (
                      <Button
                        variant="ghost"
                        size="icon-compact"
                        tooltip="Dismiss"
                        disabled={!!busyAction}
                        onClick={() => void runAction("dismissed", () => onUpdateStatus(selected.id, "dismissed"))}
                      >
                        <XCircle size={14} aria-hidden="true" />
                      </Button>
                    )}
                    <Button
                      variant="destructive-ghost"
                      size="icon-compact"
                      tooltip="Delete capture"
                      disabled={!!busyAction}
                      onClick={() => void runAction("delete", () => onDelete(selected.id))}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </Button>
                  </div>
                </div>

                {actionError && (
                  <div className="rounded-panel border border-destructive/40 bg-destructive/10 px-3 py-2 text-caption text-destructive">
                    {actionError}
                  </div>
                )}

                {/* Per-bug linked & attachable chats */}
                <div className="flex flex-col gap-2 rounded-panel border border-border bg-card p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-caption font-medium text-foreground">
                      Chats for this bug
                    </span>
                    <span className="text-micro text-muted-foreground">
                      {selectedLinkedChats.length > 0
                        ? `${selectedLinkedChats.length} linked`
                        : "Select a chat to continue or link"}
                    </span>
                  </div>

                  {selectedLinkedChats.length > 0 && (
                    <div className="flex flex-col gap-1">
                      {selectedLinkedChats.map(chat => {
                        const differentWorktree = !!targetWorkspaceId && !!chat.workspaceId && chat.workspaceId !== targetWorkspaceId;
                        return (
                          <div key={chat.id} className="flex items-center gap-1">
                            <RowButton
                              tone="selection"
                              shape="rounded"
                              size="sm"
                              active={chat.id === activeSessionId}
                              className="min-w-0 flex-1"
                              onClick={() => {
                                onOpenSession(chat.id);
                                onOpenChange(false);
                              }}
                            >
                              <div className="flex w-full min-w-0 items-center justify-between gap-2">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <MessageSquare size={12} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                                  <span className="truncate text-meta font-medium">{chat.title}</span>
                                </div>
                                <div className="flex shrink-0 items-center gap-1.5">
                                  {chat.isRunning && <Badge variant="info" size="sm">Running</Badge>}
                                  {!chat.isRunning && chat.isWaiting && <Badge variant="secondary" size="sm">Waiting</Badge>}
                                  {differentWorktree && chat.workspaceName && (
                                    <Badge variant="outline" size="sm">{chat.workspaceName}</Badge>
                                  )}
                                  <span className="font-mono text-micro text-muted-foreground">{chat.harness}</span>
                                </div>
                              </div>
                            </RowButton>
                            <Button
                              variant="ghost"
                              size="icon-compact"
                              tooltip="Attach capture to this chat"
                              disabled={!!busyAction}
                              onClick={() => void runAction(`attach-${chat.id}`, async () => {
                                const fresh = await saveNoteIfDirty(selected);
                                await onAttachToSession(fresh, chat.id);
                                onOpenChange(false);
                              })}
                            >
                              <Paperclip size={13} aria-hidden="true" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-compact"
                              tooltip="Unlink chat"
                              disabled={!!busyAction}
                              onClick={() => void runAction(`unlink-${chat.id}`, () => onUnlinkSession(selected, chat.id))}
                            >
                              <X size={13} aria-hidden="true" />
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {candidateChatOptions.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <div className="min-w-[200px] flex-1">
                        <SelectField
                          label="Select an existing chat"
                          size="sm"
                          value={resolvedPickedChatId}
                          placeholder="Choose an existing chat"
                          options={candidateChatOptions}
                          onChange={setPickedChatId}
                        />
                      </div>
                      <Button
                        variant="secondary"
                        size="compact"
                        loading={busyAction === "link-open"}
                        disabled={!!busyAction || !resolvedPickedChatId}
                        onClick={() => void runAction("link-open", async () => {
                          await onLinkSession(selected, resolvedPickedChatId);
                          onOpenSession(resolvedPickedChatId);
                          onOpenChange(false);
                        })}
                      >
                        <Link2 size={13} aria-hidden="true" />
                        Link & open
                      </Button>
                      <Button
                        variant="outline"
                        size="compact"
                        loading={busyAction === "attach-picked"}
                        disabled={!!busyAction || !resolvedPickedChatId}
                        onClick={() => void runAction("attach-picked", async () => {
                          const fresh = await saveNoteIfDirty(selected);
                          await onAttachToSession(fresh, resolvedPickedChatId);
                          onOpenChange(false);
                        })}
                      >
                        <Paperclip size={13} aria-hidden="true" />
                        Attach
                      </Button>
                    </div>
                  )}
                </div>

                {/* Screenshot or screen recording preview */}
                {(selectedIsVideo || previewSrc) && (
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-caption text-muted-foreground">
                        {selectedIsVideo ? `Recording (${formatVideoDuration(selected.videoDurationSec)}) · ` : ""}
                        {selected.appState.view} · {selected.appState.theme} · {selected.appState.windowWidth}×{selected.appState.windowHeight}
                        {selected.appState.gitSha ? ` · ${selected.appState.gitSha}` : ""}
                      </span>
                      {selectedIsVideo ? (
                        selected.hasAnnotated && (
                          <Segmented
                            label="Recording view"
                            value={videoView}
                            onChange={setVideoView}
                            options={[
                              { value: "video", label: "Video" },
                              { value: "storyboard", label: "Storyboard" },
                            ]}
                          />
                        )
                      ) : selected.hasCrop ? (
                        <Segmented
                          label="Screenshot view"
                          value={imageView}
                          onChange={setImageView}
                          options={[
                            { value: "annotated", label: "Full window" },
                            { value: "crop", label: "Crop" },
                          ]}
                        />
                      ) : null}
                    </div>
                    <div className="overflow-hidden rounded-panel border border-border bg-card">
                      {selectedIsVideo ? (
                        videoView === "storyboard" && previewSrc ? (
                          <img
                            src={previewSrc}
                            alt="Recorded video storyboard frames"
                            className="max-h-[260px] w-full object-contain"
                          />
                        ) : activeVideoUrl ? (
                          <video
                            src={activeVideoUrl}
                            controls
                            playsInline
                            className="max-h-[260px] w-full object-contain"
                          />
                        ) : activeVideoFailed ? (
                          <div className="flex h-[180px] flex-col items-center justify-center gap-1 px-4 text-center text-caption text-muted-foreground">
                            <span>Couldn&apos;t load the saved recording file.</span>
                            {selected.videoPath && (
                              <span className="max-w-full truncate font-mono text-micro">{selected.videoPath}</span>
                            )}
                          </div>
                        ) : (
                          <div className="flex h-[180px] items-center justify-center text-caption text-muted-foreground">
                            Loading recording…
                          </div>
                        )
                      ) : previewSrc ? (
                        <img
                          src={previewSrc}
                          alt="Captured Bridge screen"
                          className="max-h-[260px] w-full object-contain"
                        />
                      ) : null}
                    </div>
                  </div>
                )}

                {/* Editable note */}
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-caption font-medium text-foreground">Note</span>
                    {noteDraft.trim() !== selected.note.trim() && (
                      <Button
                        variant="secondary"
                        size="compact"
                        loading={busyAction === "note"}
                        disabled={!!busyAction}
                        onClick={() => void runAction("note", () => onUpdateNote(selected.id, noteDraft.trim()))}
                      >
                        Save note
                      </Button>
                    )}
                  </div>
                  <Textarea
                    size="sm"
                    rows={2}
                    value={noteDraft}
                    onChange={event => setNoteDraft(event.target.value)}
                    placeholder="Add observations or conclusions from discussion"
                  />
                </div>

                {/* Inline GitHub sub-issue drawer (used only after discussion confirms root cause) */}
                {githubFormOpen && (
                  <div className="flex flex-col gap-2.5 rounded-panel border border-border bg-card p-3">
                    <div className="flex items-center justify-between">
                      <span className="text-meta font-medium text-foreground">File verified GitHub sub-issue</span>
                      <span className="text-micro text-muted-foreground">
                        {selectedIsVideo ? "Attaches recording & storyboard via gh CLI" : "Attaches annotated PNG via gh CLI"}
                      </span>
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_130px_140px]">
                      <Input
                        size="sm"
                        value={issueTitle}
                        onChange={event => setIssueTitle(event.target.value)}
                        placeholder="Issue title"
                      />
                      <Input
                        size="sm"
                        mono
                        value={issueParent}
                        onChange={event => setIssueParent(event.target.value)}
                        placeholder="Parent # (epic)"
                      />
                      <Input
                        size="sm"
                        mono
                        value={issueLabels}
                        onChange={event => setIssueLabels(event.target.value)}
                        placeholder="Labels (comma)"
                      />
                    </div>
                    <Textarea
                      size="sm"
                      rows={8}
                      value={issueBody}
                      onChange={event => setIssueBody(event.target.value)}
                    />
                    <div className="flex items-center justify-end gap-2">
                      <Button variant="ghost" size="compact" onClick={() => setGithubFormOpen(false)} disabled={!!busyAction}>
                        Cancel
                      </Button>
                      <Button
                        variant="default"
                        size="compact"
                        loading={busyAction === "github"}
                        disabled={!!busyAction || !issueTitle.trim()}
                        onClick={() => void runAction("github", async () => {
                          writeStoredParentIssue(issueParent);
                          writeStoredIssueLabels(issueLabels);
                          const labels = issueLabels
                            .split(",")
                            .map(part => part.trim())
                            .filter(Boolean);
                          await onFileGithubIssue({
                            id: selected.id,
                            title: issueTitle.trim(),
                            body: issueBody,
                            parentIssue: issueParent.trim() || null,
                            labels,
                            includeCrop: false,
                            cwd: bridgeRepoPath,
                          });
                          setGithubFormOpen(false);
                        })}
                      >
                        Create sub-issue
                      </Button>
                    </div>
                  </div>
                )}

                {/* Auto-captured technical metadata */}
                <div className="flex flex-col gap-1 rounded-panel border border-border bg-card px-3 py-2 text-caption">
                  <span className="font-medium text-foreground">Captured context</span>
                  {selected.element ? (
                    <>
                      <p className="font-mono text-muted-foreground">
                        {selected.element.componentStack.length > 0
                          ? selected.element.componentStack.join(" › ")
                          : `<${selected.element.tagName}>`}
                        {selected.element.sourceLocation ? ` (${selected.element.sourceLocation})` : ""}
                      </p>
                      <p className="truncate font-mono text-micro text-muted-foreground/80">
                        {selected.element.selector}
                      </p>
                    </>
                  ) : selectedIsVideo ? (
                    <>
                      <p className="text-muted-foreground">
                        Screen recording ({formatVideoDuration(selected.videoDurationSec)})
                      </p>
                      {selected.videoPath && (
                        <p className="truncate font-mono text-micro text-muted-foreground/80">
                          {selected.videoPath}
                        </p>
                      )}
                    </>
                  ) : (
                    <p className="text-muted-foreground">Full window capture</p>
                  )}
                  <p className="text-micro text-muted-foreground">
                    Selection: {selected.appState.selectionSummary}
                    {selected.appState.workspaceName ? ` · Workspace: ${selected.appState.workspaceName}` : ""}
                    {selected.appState.harness ? ` · ${selected.appState.harness}` : ""}
                  </p>
                  {selected.appState.recentErrors.length > 0 && (
                    <div className="mt-1 border-t border-border pt-1">
                      <p className="text-micro font-medium text-destructive">
                        Recent errors ({selected.appState.recentErrors.length})
                      </p>
                      <ul className="mt-0.5 flex flex-col gap-0.5 font-mono text-micro text-muted-foreground">
                        {selected.appState.recentErrors.slice(-3).map((line, index) => (
                          <li key={index} className={cn("truncate")}>{line}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
