// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { buildElementSelector, extractReactInfo } from "./domInspect";
import { createErrorBuffer } from "./errorBuffer";
import {
  buildDiscussPrompt,
  buildGithubIssueDraft,
  deriveShortTitle,
  findBridgeWorkspace,
  getRecordSessionIds,
  isVideoCapture,
  rankSessionsForCapture,
  resolveDevCaptureWorkspace,
} from "./formatters";
import {
  formatByteSize,
  formatVideoDuration,
  formatVideoTimestamp,
  selectStoryboardTimestamps,
} from "./videoCompose";
import type { DevCaptureRecord, DevCaptureSessionSummary } from "./types";

function sampleRecord(overrides: Partial<DevCaptureRecord> = {}): DevCaptureRecord {
  return {
    id: "cap-1",
    createdAt: "2026-12-20T02:00:00Z",
    updatedAt: "2026-12-20T02:00:00Z",
    note: "Clicking + on a worktree does not highlight it while draft is open.",
    status: "inbox",
    region: { x: 18, y: 244, width: 224, height: 29, viewportWidth: 1440, viewportHeight: 900 },
    element: {
      componentStack: ["BridgeSidebar", "SidebarProjectTree", "TreeRow"],
      sourceLocation: "src/components/SidebarProjectTree.tsx:468",
      selector: 'button[data-key="workspace:wt-1"]',
      tagName: "button",
      role: "treeitem",
      ariaLabel: "Spike worktree",
      textPreview: "Spike",
      rect: { x: 18, y: 244, width: 224, height: 29 },
    },
    appState: {
      view: "workspace",
      paradigm: "single",
      selectionSummary: "workspace-draft:wt-1",
      theme: "dark",
      workspaceName: "bridge-harness",
      workspaceId: "ws-bridge",
      sessionId: null,
      harness: "claude",
      model: "claude-sonnet-5",
      gitSha: "b171871bd",
      gitBranch: "main",
      windowWidth: 1440,
      windowHeight: 900,
      recentErrors: ["TypeError: Cannot read properties of undefined"],
    },
    thumbnailDataUri: null,
    hasAnnotated: true,
    hasCrop: true,
    sessionId: null,
    issueNumber: null,
    issueUrl: null,
    ...overrides,
  };
}

describe("devCapture formatters", () => {
  it("prefers the bridge-harness workspace over fallback workspaces", () => {
    const workspaces = [
      { id: "ws-1", name: "portfolio", path: "/Users/me/code/portfolio" },
      { id: "ws-2", name: "bridge-harness", path: "/Users/me/code/bridge-harness" },
    ];
    expect(findBridgeWorkspace(workspaces, "ws-1")?.id).toBe("ws-2");
    expect(findBridgeWorkspace([workspaces[0]], "ws-1")?.id).toBe("ws-1");
    expect(findBridgeWorkspace([], "ws-1")).toBeNull();
  });

  it("derives clean single-line titles from notes", () => {
    expect(deriveShortTitle("  - Sidebar overlap\nmore details")).toBe("Sidebar overlap");
    expect(deriveShortTitle("   ")).toBe("UI/UX issue captured in Bridge");
    expect(deriveShortTitle("a".repeat(100)).length).toBeLessThanOrEqual(72);
  });

  it("frames discussion prompts around root-cause investigation before edits or filing", () => {
    const prompt = buildDiscussPrompt(sampleRecord());
    expect(prompt).toContain("discuss the root cause");
    expect(prompt).toContain("before making any edits or opening a GitHub issue");
    expect(prompt).toContain("`BridgeSidebar > SidebarProjectTree > TreeRow` (`src/components/SidebarProjectTree.tsx:468`)");
    expect(prompt).toContain("`workspace` (workspace-draft:wt-1)");
    expect(prompt).toContain("TypeError: Cannot read properties of undefined");
  });

  it("generates GitHub issue drafts that satisfy Bridge's two-audience issue-format gate", () => {
    const { title, body } = buildGithubIssueDraft(sampleRecord(), "#1620");
    expect(title).toBe("Clicking + on a worktree does not highlight it while draft is open.");

    const humansIdx = body.indexOf("## For humans");
    const agentsIdx = body.indexOf("## For agents");
    expect(humansIdx).toBeGreaterThanOrEqual(0);
    expect(agentsIdx).toBeGreaterThan(humansIdx);

    const humansSection = body.slice(humansIdx + "## For humans".length, agentsIdx).trim();
    const agentsSection = body.slice(agentsIdx + "## For agents".length).trim();
    expect(humansSection.length).toBeGreaterThanOrEqual(40);
    expect(agentsSection.length).toBeGreaterThanOrEqual(40);
    expect(agentsSection).toContain("src/components/SidebarProjectTree.tsx:468");
    expect(agentsSection).toContain("#1620");
  });

  it("honors the user's pinned single worktree before falling back to bridge-harness", () => {
    const workspaces = [
      { id: "ws-main", name: "bridge-harness", path: "/Users/me/code/bridge-harness", branch: "main" },
      { id: "ws-bugfix", name: "ui-polish", path: "/Users/me/worktrees/ui-polish", branch: "fix/ui-polish" },
    ];
    expect(resolveDevCaptureWorkspace(workspaces, "ws-bugfix", "ws-main")?.id).toBe("ws-bugfix");
    expect(resolveDevCaptureWorkspace(workspaces, "ws-deleted", "ws-bugfix")?.id).toBe("ws-main");
    expect(resolveDevCaptureWorkspace(workspaces, null, "ws-bugfix")?.id).toBe("ws-main");
  });

  it("merges and deduplicates linked session IDs with backward compatibility for single sessionId", () => {
    expect(getRecordSessionIds({ sessionId: "s-1" })).toEqual(["s-1"]);
    expect(getRecordSessionIds({ sessionId: "s-2", sessionIds: ["s-3", "s-2", "s-1", "s-3"] })).toEqual([
      "s-3",
      "s-2",
      "s-1",
    ]);
    expect(getRecordSessionIds({ sessionId: null, sessionIds: [] })).toEqual([]);
  });

  it("ranks candidate sessions prioritizing running chats in the pinned worktree", () => {
    const sessions: DevCaptureSessionSummary[] = [
      {
        id: "s-other-idle",
        title: "Other idle",
        status: "idle",
        isRunning: false,
        isWaiting: false,
        workspaceId: "ws-other",
        workspaceName: "other",
        harness: "Claude",
        startedAt: "2026-12-20T03:00:00Z",
      },
      {
        id: "s-pinned-idle",
        title: "Pinned idle",
        status: "idle",
        isRunning: false,
        isWaiting: false,
        workspaceId: "ws-pinned",
        workspaceName: "ui-polish",
        harness: "Claude",
        startedAt: "2026-12-20T01:00:00Z",
      },
      {
        id: "s-pinned-running",
        title: "Pinned running",
        status: "working",
        isRunning: true,
        isWaiting: false,
        workspaceId: "ws-pinned",
        workspaceName: "ui-polish",
        harness: "Codex",
        startedAt: "2026-12-20T02:00:00Z",
      },
      {
        id: "s-other-running",
        title: "Other running",
        status: "working",
        isRunning: true,
        isWaiting: false,
        workspaceId: "ws-other",
        workspaceName: "other",
        harness: "Claude",
        startedAt: "2026-12-20T04:00:00Z",
      },
    ];
    const ranked = rankSessionsForCapture(sessions, "ws-pinned", new Set(["s-other-idle"]));
    expect(ranked.map(item => item.id)).toEqual([
      "s-pinned-running",
      "s-pinned-idle",
      "s-other-running",
    ]);
  });

  it("formats video recording prompts and GitHub drafts with duration and local video path", () => {
    const videoRecord = sampleRecord({
      kind: "video",
      hasVideo: true,
      hasAnnotated: true,
      hasCrop: false,
      element: null,
      videoDurationSec: 12.4,
      videoPath: "/Users/dev/Library/Application Support/dev.bridge.deck/dev-captures/cap-1/recording.mp4",
      note: "Scroll jumps back to the top while streaming a long reply.",
    });

    expect(isVideoCapture(videoRecord)).toBe(true);
    expect(isVideoCapture(sampleRecord())).toBe(false);

    const prompt = buildDiscussPrompt(videoRecord);
    expect(prompt).toContain("recorded a UI/UX issue");
    expect(prompt).toContain("timestamped storyboard frames");
    expect(prompt).toContain("Screen recording (0:12)");
    expect(prompt).toContain("recording.mp4");
    expect(prompt).not.toContain("Selected region");

    const { body } = buildGithubIssueDraft(videoRecord, "1620");
    const humansIdx = body.indexOf("## For humans");
    const agentsIdx = body.indexOf("## For agents");
    expect(humansIdx).toBeGreaterThanOrEqual(0);
    expect(agentsIdx).toBeGreaterThan(humansIdx);
    expect(body.slice(humansIdx + "## For humans".length, agentsIdx).trim().length).toBeGreaterThanOrEqual(40);
    expect(body.slice(agentsIdx + "## For agents".length).trim().length).toBeGreaterThanOrEqual(40);
    expect(body).toContain("Recorded (0:12)");
    expect(body).toContain("recording.mp4");
  });
});

describe("devCapture video helpers", () => {
  it("formats durations, timestamps, and byte sizes cleanly", () => {
    expect(formatVideoDuration(0)).toBe("0:00");
    expect(formatVideoDuration(8.4)).toBe("0:08");
    expect(formatVideoDuration(65.6)).toBe("1:06");
    expect(formatVideoDuration(null)).toBe("0:00");

    expect(formatVideoTimestamp(0)).toBe("0:00.0");
    expect(formatVideoTimestamp(4.25)).toBe("0:04.3");
    expect(formatVideoTimestamp(72.1)).toBe("1:12.1");

    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(2048)).toBe("2.0 KB");
    expect(formatByteSize(2.5 * 1024 * 1024)).toBe("2.5 MB");
  });

  it("picks 1 frame for tiny clips, 4 for short clips, and 6 for longer clips", () => {
    expect(selectStoryboardTimestamps(0.2)).toEqual([0]);
    const shortClip = selectStoryboardTimestamps(5);
    expect(shortClip).toHaveLength(4);
    expect(shortClip[0]).toBeGreaterThanOrEqual(0);
    expect(shortClip[3]).toBeLessThanOrEqual(5);

    const longClip = selectStoryboardTimestamps(15);
    expect(longClip).toHaveLength(6);
    expect(longClip[0]).toBeLessThan(longClip[5]);
  });
});

describe("devCapture dom inspection", () => {
  it("extracts component stacks and normalized src/ source locations from React fibers", () => {
    function BridgeSidebar() { return null; }
    function TreeRow() { return null; }
    const fiber = {
      type: "button",
      _debugSource: {
        fileName: "/Users/dev/code/bridge-harness/src/components/SidebarProjectTree.tsx",
        lineNumber: 468,
      },
      return: {
        type: TreeRow,
        return: {
          type: { displayName: "ContextProvider" },
          return: {
            type: BridgeSidebar,
            return: null,
          },
        },
      },
    };
    const info = extractReactInfo(fiber);
    expect(info.componentStack).toEqual(["BridgeSidebar", "TreeRow"]);
    expect(info.sourceLocation).toBe("src/components/SidebarProjectTree.tsx:468");
  });

  it("builds readable CSS selectors prioritizing data-key and data-testid", () => {
    const root = document.createElement("div");
    root.setAttribute("data-testid", "sidebar-tree");
    const button = document.createElement("button");
    button.setAttribute("data-key", "workspace:wt-1");
    root.appendChild(button);
    expect(buildElementSelector(button)).toBe('button[data-key="workspace:wt-1"]');
  });
});

describe("devCapture error ring buffer", () => {
  it("caps stored errors and normalizes whitespace", () => {
    const buffer = createErrorBuffer(3);
    buffer.push("first\n  error");
    buffer.push("second");
    buffer.push("third");
    buffer.push("fourth");
    expect(buffer.snapshot()).toEqual(["second", "third", "fourth"]);
  });
});
