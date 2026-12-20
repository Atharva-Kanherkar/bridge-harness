import type { DevCaptureRecord, DevCaptureSessionSummary } from "./types";
import { formatVideoDuration } from "./videoCompose";

export function isVideoCapture(record: Pick<DevCaptureRecord, "kind" | "hasVideo">): boolean {
  return record.kind === "video" || !!record.hasVideo;
}

export interface WorkspaceLike {
  id: string;
  name: string;
  path: string;
  branch?: string | null;
  projectName?: string | null;
}

/**
 * Prefers the Bridge repository workspace (`bridge-harness`) when discussing a
 * Bridge UI/UX capture, falling back to the active workspace or first available.
 */
export function findBridgeWorkspace(
  workspaces: WorkspaceLike[],
  fallbackWorkspaceId?: string | null,
): WorkspaceLike | null {
  const byRepoName = workspaces.find(ws =>
    /(?:^|\/)bridge-harness\/?$/i.test(ws.path) || ws.name.toLowerCase() === "bridge-harness",
  );
  if (byRepoName) return byRepoName;

  if (fallbackWorkspaceId) {
    const active = workspaces.find(ws => ws.id === fallbackWorkspaceId);
    if (active) return active;
  }

  return workspaces[0] ?? null;
}

/**
 * Resolves the single worktree used by all Dev Capture discussions and GitHub
 * filings: honors the user's explicit bug-panel pick first, falling back to
 * `findBridgeWorkspace` when unset or no longer present.
 */
export function resolveDevCaptureWorkspace(
  workspaces: WorkspaceLike[],
  pinnedWorkspaceId?: string | null,
  fallbackWorkspaceId?: string | null,
): WorkspaceLike | null {
  if (pinnedWorkspaceId) {
    const pinned = workspaces.find(ws => ws.id === pinnedWorkspaceId);
    if (pinned) return pinned;
  }
  return findBridgeWorkspace(workspaces, fallbackWorkspaceId);
}

/**
 * Returns all chat session IDs linked to a capture, deduped with the most
 * recently used session first. Compatible with older records that only stored
 * `sessionId`.
 */
export function getRecordSessionIds(record: Pick<DevCaptureRecord, "sessionId" | "sessionIds">): string[] {
  const ordered: string[] = [];
  const push = (raw?: string | null) => {
    const trimmed = raw?.trim();
    if (!trimmed || ordered.includes(trimmed)) return;
    ordered.push(trimmed);
  };
  for (const id of record.sessionIds ?? []) push(id);
  push(record.sessionId);
  return ordered;
}

/**
 * Orders candidate existing sessions for linking/attaching to a bug capture:
 * sessions in the pinned worktree and currently running chats come first.
 */
export function rankSessionsForCapture(
  sessions: readonly DevCaptureSessionSummary[],
  pinnedWorkspaceId: string | null,
  excludeIds: ReadonlySet<string> = new Set(),
): DevCaptureSessionSummary[] {
  const score = (item: DevCaptureSessionSummary): number => {
    let points = 0;
    if (pinnedWorkspaceId && item.workspaceId === pinnedWorkspaceId) points += 4;
    if (item.isRunning) points += 2;
    if (item.isWaiting) points += 1;
    return points;
  };
  return sessions
    .filter(item => !excludeIds.has(item.id))
    .slice()
    .sort((left, right) => {
      const diff = score(right) - score(left);
      if (diff !== 0) return diff;
      const leftTs = left.startedAt ? Date.parse(left.startedAt) : 0;
      const rightTs = right.startedAt ? Date.parse(right.startedAt) : 0;
      return (Number.isNaN(rightTs) ? 0 : rightTs) - (Number.isNaN(leftTs) ? 0 : leftTs);
    });
}

export function deriveShortTitle(note: string, fallback = "UI/UX issue captured in Bridge"): string {
  const firstLine = note
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean);
  if (!firstLine) return fallback;
  const cleaned = firstLine.replace(/^[-*#\s]+/, "").trim();
  if (!cleaned) return fallback;
  if (cleaned.length <= 72) return cleaned;
  return `${cleaned.slice(0, 71).trimEnd()}…`;
}

function formatContextLines(record: DevCaptureRecord): string[] {
  const lines: string[] = [];
  const { appState, element, region } = record;
  const metaBits = [
    `Screen: \`${appState.view}\` (${appState.selectionSummary})`,
    `Theme: ${appState.theme}`,
    `Window: ${appState.windowWidth}×${appState.windowHeight}`,
  ];
  if (appState.gitSha) {
    metaBits.push(appState.gitBranch ? `Commit: \`${appState.gitSha}\` (${appState.gitBranch})` : `Commit: \`${appState.gitSha}\``);
  }
  lines.push(`- **Context:** ${metaBits.join(" · ")}`);

  if (element) {
    const stack = element.componentStack.length > 0 ? `\`${element.componentStack.join(" > ")}\`` : `\`<${element.tagName}>\``;
    const source = element.sourceLocation ? ` (\`${element.sourceLocation}\`)` : "";
    lines.push(`- **Target:** ${stack}${source}`);
    lines.push(`- **Selector:** \`${element.selector}\``);
    if (element.ariaLabel || element.textPreview) {
      const label = element.ariaLabel ? `aria-label="${element.ariaLabel}"` : `"${element.textPreview}"`;
      lines.push(`- **Label / text:** ${label}`);
    }
  }

  if (isVideoCapture(record)) {
    const duration = formatVideoDuration(record.videoDurationSec);
    const videoBits = [`Screen recording (${duration})`];
    if (record.videoPath) {
      videoBits.push(`\`${record.videoPath}\``);
    }
    lines.push(`- **Recording:** ${videoBits.join(" · ")}`);
  } else {
    lines.push(
      `- **Selected region:** \`x:${Math.round(region.x)}, y:${Math.round(region.y)}, w:${Math.round(region.width)}, h:${Math.round(region.height)}\` (viewport ${Math.round(region.viewportWidth)}×${Math.round(region.viewportHeight)})`,
    );
  }

  if (appState.workspaceName || appState.harness) {
    const runtime = [
      appState.workspaceName ? `Workspace: ${appState.workspaceName}` : null,
      appState.harness ? `Harness: ${appState.harness}${appState.model ? ` (${appState.model})` : ""}` : null,
    ].filter(Boolean);
    if (runtime.length > 0) lines.push(`- **Active session:** ${runtime.join(" · ")}`);
  }

  if (appState.recentErrors.length > 0) {
    lines.push(`- **Recent console/window errors (${appState.recentErrors.length}):**`);
    for (const err of appState.recentErrors.slice(-5)) {
      lines.push(`  - \`${err}\``);
    }
  }

  return lines;
}

/**
 * Formats an opening discussion message for a Bridge chat so the agent
 * investigates the screenshot or recording and discusses root cause before editing or filing.
 */
export function buildDiscussPrompt(record: DevCaptureRecord): string {
  const video = isVideoCapture(record);
  const note = record.note.trim()
    || (video
      ? "(No note written — inspect the attached recording storyboard and video file.)"
      : "(No note written — inspect the highlighted region in the screenshot.)");
  const intro = video
    ? record.hasAnnotated
      ? "I recorded a UI/UX issue while using Bridge. Please inspect the attached timestamped storyboard frames (and the full local video file listed below if you need specific frames), investigate the relevant code, and let's discuss the root cause and best fix before making any edits or opening a GitHub issue."
      : "I recorded a UI/UX issue while using Bridge. Please inspect the recorded video file listed below and context, investigate the relevant code, and let's discuss the root cause and best fix before making any edits or opening a GitHub issue."
    : "I captured a UI/UX issue while using Bridge. Please inspect the attached screenshot(s) and context below, investigate the relevant code, and let's discuss the root cause and best fix before making any edits or opening a GitHub issue.";
  return [
    intro,
    "",
    `**Note:** ${note}`,
    "",
    ...formatContextLines(record),
  ].join("\n");
}

/**
 * Generates a Bridge-compliant two-audience GitHub issue body (`## For humans`
 * and `## For agents`, each >= 40 chars) ready to edit after discussion.
 */
export function buildGithubIssueDraft(record: DevCaptureRecord, parentIssue?: string | null): {
  title: string;
  body: string;
} {
  const video = isVideoCapture(record);
  const note = record.note.trim() || "Visual or interaction issue captured from Bridge dev mode.";
  const title = deriveShortTitle(note);
  const { appState, element } = record;
  const parentRef = parentIssue?.trim().replace(/^#/, "");

  const captureSummary = video
    ? `Recorded (${formatVideoDuration(record.videoDurationSec)}) on the \`${appState.view}\` screen (\`${appState.selectionSummary}\`) in ${appState.theme} mode at ${appState.windowWidth}×${appState.windowHeight}${appState.gitSha ? ` on commit \`${appState.gitSha}\`` : ""}.`
    : `Observed on the \`${appState.view}\` screen (\`${appState.selectionSummary}\`) in ${appState.theme} mode at ${appState.windowWidth}×${appState.windowHeight}${appState.gitSha ? ` on commit \`${appState.gitSha}\`` : ""}.`;

  const humanSummary = [
    note,
    "",
    captureSummary,
  ].join("\n");

  const agentLines = [
    ...formatContextLines(record),
    element?.sourceLocation
      ? `- **Starting point:** Inspect \`${element.sourceLocation}\` and the surrounding component state.`
      : video
        ? "- **Starting point:** Inspect the UI flow shown in the attached recording and screen state above."
        : "- **Starting point:** Inspect the component matching the selector and screen state above.",
    parentRef ? `- **Parent tracker:** #${parentRef}` : null,
    "- **Expected outcome:** Confirm root cause from first principles, add regression coverage, and verify in both dark and light modes.",
  ].filter(Boolean);

  const body = [
    "## For humans",
    "",
    humanSummary,
    "",
    "## For agents",
    "",
    ...agentLines,
  ].join("\n");

  return { title, body };
}
