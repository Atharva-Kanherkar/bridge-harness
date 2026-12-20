import { useEffect, useRef, useState } from "react";
import { MessageSquare, Save, Square, Video, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Segmented } from "@/components/ui/segmented";
import { Textarea } from "@/components/ui/textarea";
import { friendlyError } from "@/errors";
import { formatShortcut, modKey } from "@/lib/platform";
import type { ActiveRecordingSession, PendingRecordingReview } from "@/devCapture/useDevCapture";
import { formatByteSize, formatVideoDuration } from "@/devCapture/videoCompose";

interface DevRecordingControlsProps {
  recording: ActiveRecordingSession | null;
  recordingBusy: "starting" | "stopping" | null;
  pendingRecording: PendingRecordingReview | null;
  onStop: () => Promise<void>;
  onCancel: () => Promise<void>;
  onDiscardPending: () => Promise<void>;
  onCompletePending: (note: string, mode: "inbox" | "discuss") => Promise<void>;
}

function LiveRecordingPill({
  recording,
  recordingBusy,
  onStop,
  onCancel,
}: {
  recording: ActiveRecordingSession;
  recordingBusy: "starting" | "stopping" | null;
  onStop: () => Promise<void>;
  onCancel: () => Promise<void>;
}) {
  const [elapsedSec, setElapsedSec] = useState(0);
  const recordShortcut = formatShortcut({ meta: true, shift: true }, "R");

  useEffect(() => {
    const timer = window.setInterval(() => {
      setElapsedSec(Math.max(0, (Date.now() - recording.startedAtMs) / 1000));
    }, 250);
    return () => window.clearInterval(timer);
  }, [recording.startedAtMs]);

  return (
    <div
      role="status"
      aria-live="polite"
      data-dev-capture-ui=""
      className="u-overlay-strong fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2.5 rounded-float border border-border px-3 py-1.5 shadow-float"
    >
      <span className="h-2 w-2 shrink-0 rounded-full bg-destructive" aria-hidden="true" />
      <span className="text-meta font-medium text-foreground">
        {recording.fullScreen ? "Recording screen" : "Recording window"}
      </span>
      <span className="font-mono text-caption tabular-nums text-muted-foreground">
        {formatVideoDuration(elapsedSec)}
      </span>
      <span className="hidden font-mono text-micro text-muted-foreground sm:inline">
        {recordShortcut}
      </span>
      <Button
        variant="destructive"
        size="compact"
        loading={recordingBusy === "stopping"}
        disabled={recordingBusy === "stopping"}
        onClick={() => void onStop()}
      >
        <Square size={11} aria-hidden="true" />
        {recordingBusy === "stopping" ? "Finalizing" : "Stop"}
      </Button>
      <Button
        variant="ghost"
        size="icon-compact"
        tooltip="Cancel recording"
        disabled={recordingBusy === "stopping"}
        onClick={() => void onCancel()}
      >
        <X size={13} aria-hidden="true" />
      </Button>
    </div>
  );
}

function PendingRecordingDialog({
  pendingRecording,
  onDiscardPending,
  onCompletePending,
}: {
  pendingRecording: PendingRecordingReview;
  onDiscardPending: () => Promise<void>;
  onCompletePending: (note: string, mode: "inbox" | "discuss") => Promise<void>;
}) {
  const [note, setNote] = useState("");
  const [previewTab, setPreviewTab] = useState<"video" | "storyboard">("video");
  const [savingMode, setSavingMode] = useState<"inbox" | "discuss" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const id = window.requestAnimationFrame(() => textareaRef.current?.focus());
    return () => window.cancelAnimationFrame(id);
  }, []);

  const submitPending = async (mode: "inbox" | "discuss") => {
    if (savingMode) return;
    setSavingMode(mode);
    setError(null);
    try {
      await onCompletePending(note, mode);
    } catch (err) {
      setError(friendlyError(err, "Couldn't save the screen recording."));
    } finally {
      setSavingMode(null);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={nextOpen => {
        if (!nextOpen && !savingMode) {
          void onDiscardPending();
        }
      }}
    >
      <DialogContent className="max-w-2xl overflow-hidden">
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2 pr-8">
            <div className="flex items-center gap-2">
              <Video size={15} className="text-muted-foreground" aria-hidden="true" />
              <DialogTitle>Save screen recording</DialogTitle>
              <Badge variant="secondary" size="sm">
                {formatVideoDuration(pendingRecording.stopped.durationSec)}
              </Badge>
              <span className="font-mono text-micro text-muted-foreground">
                {formatByteSize(pendingRecording.stopped.sizeBytes)}
              </span>
            </div>
            {pendingRecording.storyboardDataUri && (
              <Segmented
                label="Recording preview"
                value={previewTab}
                onChange={setPreviewTab}
                options={[
                  { value: "video", label: "Video" },
                  { value: "storyboard", label: "Storyboard" },
                ]}
              />
            )}
          </div>
          <DialogDescription>
            {pendingRecording.appState.view} · {pendingRecording.appState.theme} · {pendingRecording.appState.windowWidth}×{pendingRecording.appState.windowHeight}
            {pendingRecording.appState.gitSha ? ` · ${pendingRecording.appState.gitSha}` : ""}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <div className="overflow-hidden rounded-panel border border-border bg-card">
            {previewTab === "storyboard" && pendingRecording.storyboardDataUri ? (
              <img
                src={pendingRecording.storyboardDataUri}
                alt="Recorded video storyboard frames"
                className="max-h-[300px] w-full object-contain"
              />
            ) : (
              <video
                src={pendingRecording.videoUrl}
                controls
                playsInline
                className="max-h-[300px] w-full object-contain"
              />
            )}
          </div>

          <Textarea
            ref={textareaRef}
            size="sm"
            rows={3}
            value={note}
            disabled={!!savingMode}
            onChange={event => setNote(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void submitPending("discuss");
              } else if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void submitPending("inbox");
              }
            }}
            placeholder={`What happened in this recording? (Enter saves to inbox, ${modKey("Enter")} discusses now)`}
          />

          {error && (
            <p className="text-caption text-destructive">{error}</p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-micro text-muted-foreground">
              ↵ Inbox · {modKey("↵")} Discuss
              {pendingRecording.storyboardDataUri ? " · Keyframe storyboard attaches automatically" : ""}
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                variant="ghost"
                size="compact"
                disabled={!!savingMode}
                onClick={() => void onDiscardPending()}
              >
                Discard
              </Button>
              <Button
                variant="outline"
                size="compact"
                loading={savingMode === "inbox"}
                disabled={!!savingMode}
                onClick={() => void submitPending("inbox")}
              >
                <Save size={13} aria-hidden="true" />
                Save to inbox
              </Button>
              <Button
                variant="default"
                size="compact"
                loading={savingMode === "discuss"}
                disabled={!!savingMode}
                onClick={() => void submitPending("discuss")}
              >
                <MessageSquare size={13} aria-hidden="true" />
                Discuss in new chat
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function DevRecordingControls({
  recording,
  recordingBusy,
  pendingRecording,
  onStop,
  onCancel,
  onDiscardPending,
  onCompletePending,
}: DevRecordingControlsProps) {
  return (
    <>
      {recording && (
        <LiveRecordingPill
          key={recording.recordingId}
          recording={recording}
          recordingBusy={recordingBusy}
          onStop={onStop}
          onCancel={onCancel}
        />
      )}
      {pendingRecording && (
        <PendingRecordingDialog
          key={pendingRecording.stopped.recordingToken}
          pendingRecording={pendingRecording}
          onDiscardPending={onDiscardPending}
          onCompletePending={onCompletePending}
        />
      )}
    </>
  );
}
