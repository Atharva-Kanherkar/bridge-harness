// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DevCaptureInbox } from "./DevCaptureInbox";
import { DevRecordingControls } from "./DevRecordingControls";
import type { DevCaptureRecord, DevCaptureSessionSummary } from "@/devCapture/types";

vi.mock("@/devCapture/api", () => ({
  readDevCaptureImage: vi.fn().mockResolvedValue("data:image/png;base64,AA=="),
  readDevCaptureVideo: vi.fn().mockResolvedValue({
    dataBase64: "AAAA",
    mediaType: "video/mp4",
    filename: "recording.mp4",
    sizeBytes: 4096,
  }),
  videoPayloadToBlobUrl: vi.fn(() => "blob:mock-video-url"),
  readStoredIssueLabels: vi.fn(() => "ui-ux"),
  readStoredParentIssue: vi.fn(() => ""),
  writeStoredIssueLabels: vi.fn(),
  writeStoredParentIssue: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  document.body.innerHTML = "";
});

function makeRecord(overrides: Partial<DevCaptureRecord> = {}): DevCaptureRecord {
  return {
    id: "cap-1",
    createdAt: "2026-12-20T02:00:00Z",
    updatedAt: "2026-12-20T02:00:00Z",
    note: "Sidebar highlight missing on draft",
    status: "discussing",
    region: { x: 10, y: 20, width: 200, height: 30, viewportWidth: 1440, viewportHeight: 900 },
    element: null,
    appState: {
      view: "workspace",
      paradigm: "single",
      selectionSummary: "workspace-draft:wt-1",
      theme: "dark",
      workspaceName: "ui-polish",
      workspaceId: "ws-bugfix",
      sessionId: null,
      harness: "claude",
      model: null,
      gitSha: "b171871bd",
      gitBranch: "fix/ui-polish",
      windowWidth: 1440,
      windowHeight: 900,
      recentErrors: [],
    },
    thumbnailDataUri: null,
    hasAnnotated: false,
    hasCrop: false,
    sessionId: "s-run",
    sessionIds: ["s-run", "s-prev"],
    issueNumber: null,
    issueUrl: null,
    ...overrides,
  };
}

const WORKSPACES = [
  { id: "ws-main", name: "bridge-harness", path: "/Users/dev/bridge-harness", branch: "main", projectName: "bridge-harness" },
  { id: "ws-bugfix", name: "ui-polish", path: "/Users/dev/worktrees/ui-polish", branch: "fix/ui-polish", projectName: "bridge-harness" },
];

const SESSIONS: DevCaptureSessionSummary[] = [
  {
    id: "s-run",
    title: "Fix sidebar focus bug",
    status: "working",
    isRunning: true,
    isWaiting: false,
    workspaceId: "ws-bugfix",
    workspaceName: "ui-polish",
    harness: "Claude",
    startedAt: "2026-12-20T02:10:00Z",
  },
  {
    id: "s-prev",
    title: "Earlier triage chat",
    status: "idle",
    isRunning: false,
    isWaiting: false,
    workspaceId: "ws-bugfix",
    workspaceName: "ui-polish",
    harness: "Codex",
    startedAt: "2026-12-20T01:00:00Z",
  },
  {
    id: "s-other",
    title: "Running worktree audit",
    status: "working",
    isRunning: true,
    isWaiting: false,
    workspaceId: "ws-bugfix",
    workspaceName: "ui-polish",
    harness: "Claude",
    startedAt: "2026-12-20T02:15:00Z",
  },
];

function findButtonByText(text: RegExp | string): HTMLButtonElement {
  const buttons = Array.from(document.body.querySelectorAll("button"));
  const found = buttons.find(button => {
    const content = button.textContent ?? "";
    return typeof text === "string" ? content.includes(text) : text.test(content);
  });
  if (!found) throw new Error(`Button matching ${String(text)} not found`);
  return found;
}

describe("DevCaptureInbox", () => {
  it("displays the pinned single worktree path and lets you continue or link chats for a bug", async () => {
    const onOpenSession = vi.fn();
    const onOpenChange = vi.fn();
    const onLinkSession = vi.fn().mockResolvedValue(undefined);
    const onUnlinkSession = vi.fn().mockResolvedValue(undefined);
    const onAttachToSession = vi.fn().mockResolvedValue(undefined);

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    act(() => {
      root!.render(
        <DevCaptureInbox
          open
          onOpenChange={onOpenChange}
          records={[makeRecord()]}
          workspaces={WORKSPACES}
          targetWorkspaceId="ws-bugfix"
          onSelectTargetWorkspace={vi.fn()}
          sessions={SESSIONS}
          activeSessionId={null}
          bridgeRepoPath="/Users/dev/worktrees/ui-polish"
          onStartCapture={vi.fn()}
          onStartRecording={vi.fn()}
          onDiscussNewChat={vi.fn().mockResolvedValue(undefined)}
          onAttachToSession={onAttachToSession}
          onLinkSession={onLinkSession}
          onUnlinkSession={onUnlinkSession}
          onOpenSession={onOpenSession}
          onUpdateStatus={vi.fn().mockResolvedValue(undefined)}
          onUpdateNote={vi.fn().mockResolvedValue(undefined)}
          onDelete={vi.fn().mockResolvedValue(undefined)}
          onFileGithubIssue={vi.fn().mockResolvedValue(undefined)}
        />,
      );
    });

    expect(document.body.textContent).toContain("/Users/dev/worktrees/ui-polish");
    expect(document.body.textContent).toContain("Fix sidebar focus bug");
    expect(document.body.textContent).toContain("Earlier triage chat");
    expect(findButtonByText(/Resume running chat/i)).toBeTruthy();

    // Clicking a specific linked chat opens that exact chat and closes the panel.
    act(() => {
      findButtonByText("Earlier triage chat").click();
    });
    expect(onOpenSession).toHaveBeenCalledWith("s-prev");
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // Linking & opening the unlinked running chat associates it with this bug and opens it.
    await act(async () => {
      findButtonByText(/Link & open/i).click();
    });
    expect(onLinkSession).toHaveBeenCalledWith(expect.objectContaining({ id: "cap-1" }), "s-other");
    expect(onOpenSession).toHaveBeenCalledWith("s-other");
  });

  it("triggers screen recording from the header and plays back saved video captures with storyboard toggle", async () => {
    const onStartRecording = vi.fn();
    const onOpenChange = vi.fn();
    const videoRecord = makeRecord({
      id: "cap-vid",
      kind: "video",
      hasVideo: true,
      hasAnnotated: true,
      videoDurationSec: 8,
      videoFilename: "recording.mp4",
      videoMediaType: "video/mp4",
      videoPath: "/tmp/cap-vid/recording.mp4",
      note: "Hover flicker on tree row",
      sessionId: null,
      sessionIds: [],
    });

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <DevCaptureInbox
          open
          onOpenChange={onOpenChange}
          records={[videoRecord]}
          workspaces={WORKSPACES}
          targetWorkspaceId="ws-bugfix"
          onSelectTargetWorkspace={vi.fn()}
          sessions={SESSIONS}
          activeSessionId={null}
          bridgeRepoPath="/Users/dev/worktrees/ui-polish"
          onStartCapture={vi.fn()}
          onStartRecording={onStartRecording}
          onDiscussNewChat={vi.fn().mockResolvedValue(undefined)}
          onAttachToSession={vi.fn().mockResolvedValue(undefined)}
          onLinkSession={vi.fn().mockResolvedValue(undefined)}
          onUnlinkSession={vi.fn().mockResolvedValue(undefined)}
          onOpenSession={vi.fn()}
          onUpdateStatus={vi.fn().mockResolvedValue(undefined)}
          onUpdateNote={vi.fn().mockResolvedValue(undefined)}
          onDelete={vi.fn().mockResolvedValue(undefined)}
          onFileGithubIssue={vi.fn().mockResolvedValue(undefined)}
        />,
      );
    });

    expect(document.body.textContent).toContain("Video · 0:08");
    const videoEl = document.body.querySelector("video");
    expect(videoEl?.getAttribute("src")).toBe("blob:mock-video-url");

    act(() => {
      findButtonByText("Storyboard").click();
    });
    const imgEl = document.body.querySelector('img[alt="Recorded video storyboard frames"]');
    expect(imgEl?.getAttribute("src")).toBe("data:image/png;base64,AA==");

    act(() => {
      findButtonByText("Record").click();
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onStartRecording).toHaveBeenCalledWith(false);
  });
});

describe("DevRecordingControls", () => {
  it("renders the live recording bar and triggers stop and cancel actions", () => {
    const onStop = vi.fn().mockResolvedValue(undefined);
    const onCancel = vi.fn().mockResolvedValue(undefined);

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    act(() => {
      root!.render(
        <DevRecordingControls
          recording={{
            recordingId: "rec-1",
            startedAtMs: Date.now() - 3000,
            fullScreen: false,
            appState: makeRecord().appState,
          }}
          recordingBusy={null}
          pendingRecording={null}
          onStop={onStop}
          onCancel={onCancel}
          onDiscardPending={vi.fn().mockResolvedValue(undefined)}
          onCompletePending={vi.fn().mockResolvedValue(undefined)}
        />,
      );
    });

    expect(document.body.textContent).toContain("Recording window");
    act(() => {
      findButtonByText("Stop").click();
    });
    expect(onStop).toHaveBeenCalledTimes(1);

    const cancelBtn = document.body.querySelector('button[aria-label="Cancel recording"]') as HTMLButtonElement | null;
    expect(cancelBtn).toBeTruthy();
    act(() => {
      cancelBtn!.click();
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("renders the review dialog and saves or discusses a finished recording", async () => {
    const onCompletePending = vi.fn().mockResolvedValue(undefined);
    const onDiscardPending = vi.fn().mockResolvedValue(undefined);

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    act(() => {
      root!.render(
        <DevRecordingControls
          recording={null}
          recordingBusy={null}
          pendingRecording={{
            stopped: {
              recordingId: "rec-1",
              recordingToken: "tok-1",
              filename: "recording.mp4",
              mediaType: "video/mp4",
              durationSec: 6.2,
              sizeBytes: 1_500_000,
              gitSha: "b171871bd",
              gitBranch: "main",
            },
            appState: makeRecord().appState,
            videoUrl: "blob:pending-video",
            storyboardDataUri: "data:image/png;base64,BB==",
            thumbnailDataUri: "data:image/jpeg;base64,CC==",
          }}
          onStop={vi.fn().mockResolvedValue(undefined)}
          onCancel={vi.fn().mockResolvedValue(undefined)}
          onDiscardPending={onDiscardPending}
          onCompletePending={onCompletePending}
        />,
      );
    });

    expect(document.body.textContent).toContain("Save screen recording");
    expect(document.body.querySelector("video")?.getAttribute("src")).toBe("blob:pending-video");

    await act(async () => {
      findButtonByText("Save to inbox").click();
    });
    expect(onCompletePending).toHaveBeenCalledWith("", "inbox");

    await act(async () => {
      findButtonByText("Discard").click();
    });
    expect(onDiscardPending).toHaveBeenCalledTimes(1);
  });
});
