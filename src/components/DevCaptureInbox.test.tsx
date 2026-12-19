// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DevCaptureInbox } from "./DevCaptureInbox";
import type { DevCaptureRecord, DevCaptureSessionSummary } from "@/devCapture/types";

vi.mock("@/devCapture/api", () => ({
  readDevCaptureImage: vi.fn().mockResolvedValue("data:image/png;base64,AA=="),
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
});
