// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionChangesResult, SourceControlEntry, Workspace, WorkspaceSourceControlResult } from "../types";
import { CHANGES_POLL_MS, ChangesPanel, STATS_REFRESH_DEBOUNCE_MS, sameSourceControl, sinceLabel } from "./ChangesPanel";
import { bridgeApi } from "../api";

// Contract: testing/feat-files-panel.md §12 to §18.

const workspace = (overrides: Partial<Workspace> = {}): Workspace => ({
  id: "demo-1",
  projectId: "demo-project",
  city: "Kyoto",
  title: "Build session supervisor",
  branch: "feature",
  path: "/Users/you/bridge/Kyoto",
  status: "working",
  dirtyFiles: 3,
  additions: 20,
  deletions: 4,
  createdAt: new Date().toISOString(),
  ...overrides,
});

const entry = (path: string, area: SourceControlEntry["area"], status: SourceControlEntry["status"] = "modified", overrides: Partial<SourceControlEntry> = {}): SourceControlEntry => ({
  path, previousPath: null, area, status, additions: 2, deletions: 1, binary: false, ...overrides,
});

const sourceControl = (overrides: Partial<WorkspaceSourceControlResult> = {}): WorkspaceSourceControlResult => ({
  repositoryState: "normal",
  branch: "feature",
  head: "abc1234def",
  upstream: "origin/feature",
  entries: [
    entry("src/policy.rs", "staged"),
    entry("src/policy.rs", "unstaged", "modified", { additions: 1, deletions: 0 }),
    entry("src/app.tsx", "unstaged"),
    entry("notes/todo.md", "untracked", "untracked", { additions: 5, deletions: 0 }),
  ],
  entriesTruncated: false,
  compare: {
    baseRef: "origin/main",
    mergeBase: "base123",
    ahead: 2,
    behind: 3,
    entries: [entry("README.md", "committed"), entry("src/new.ts", "committed", "added", { additions: 40, deletions: 0 })],
    entriesTruncated: false,
  },
  compareUnavailable: null,
  ignored: ["target/"],
  ignoredTruncated: false,
  ...overrides,
});

let container: HTMLDivElement;
let root: Root;

async function mount(element: React.ReactElement) {
  await act(async () => root.render(element));
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

const click = async (element: Element) => {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
};

const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const sectionNames = () => [...container.querySelectorAll("section")].map(section => section.getAttribute("aria-label"));
const rowsIn = (name: string) => [...container.querySelectorAll(`section[aria-label="${name}"] button[aria-expanded]`)]
  .map(node => node.getAttribute("aria-label")).filter(label => label && !label.startsWith(name));

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("ChangesPanel", () => {
  it("names the branch, the base it is measured against, and how far apart they are (§12)", async () => {
    vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl());
    await mount(<ChangesPanel workspace={workspace()} />);
    expect(container.querySelector("[data-testid='changes-branch']")?.textContent).toBe("feature");
    expect(container.querySelector("[data-testid='changes-base']")?.textContent).toBe("origin/main");
    expect(container.textContent).toContain("↑2");
    expect(container.textContent).toContain("↓3");
  });

  it("says why there is no compare instead of a base (§12)", async () => {
    vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl({ compare: null, compareUnavailable: "No default branch to compare against." }));
    await mount(<ChangesPanel workspace={workspace()} />);
    expect(container.querySelector("[data-testid='changes-base']")).toBeNull();
    expect(container.textContent).toContain("No default branch to compare against.");
    expect(sectionNames()).toEqual(["Staged", "Changes"]);
  });

  it("shows a detached HEAD by its commit", async () => {
    vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl({ branch: null }));
    await mount(<ChangesPanel workspace={workspace()} />);
    expect(container.querySelector("[data-testid='changes-branch']")?.textContent).toBe("detached at abc1234");
  });

  it("lists staged, changed and committed files in their own sections (§13)", async () => {
    vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl());
    await mount(<ChangesPanel workspace={workspace()} />);
    expect(sectionNames()).toEqual(["Staged", "Changes", "Committed on branch"]);
    expect(rowsIn("Staged")).toEqual(["src/policy.rs, modified"]);
    expect(rowsIn("Changes")).toEqual(["notes/todo.md, untracked", "src/app.tsx, modified", "src/policy.rs, modified"]);
    expect(rowsIn("Committed on branch")).toEqual(["README.md, modified", "src/new.ts, added"]);
    expect(container.querySelector("section[aria-label='Committed on branch']")?.textContent).toContain("vs origin/main");
    // Distinct paths across every section: policy.rs counts once.
    expect(container.querySelector("[data-testid='changes-count']")?.textContent).toBe("5");
  });

  it("says when the list was cut", async () => {
    vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl({ entriesTruncated: true }));
    await mount(<ChangesPanel workspace={workspace()} />);
    expect(container.querySelector("[data-testid='changes-count']")?.textContent).toBe("5+");
    expect(container.textContent).toContain("More files changed than this list carries.");
  });

  it("hides an empty Staged section but always keeps Changes (§13)", async () => {
    vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl({ entries: [], compare: { ...sourceControl().compare!, entries: [entry("README.md", "committed")] } }));
    await mount(<ChangesPanel workspace={workspace()} />);
    expect(sectionNames()).toEqual(["Changes", "Committed on branch"]);
    expect(container.querySelector("section[aria-label='Changes']")?.textContent).toContain("Nothing here.");
  });

  it("puts conflicts first", async () => {
    vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl({ entries: [entry("a.rs", "unstaged", "conflicted"), entry("b.rs", "unstaged")] }));
    await mount(<ChangesPanel workspace={workspace()} />);
    expect(sectionNames()[0]).toBe("Conflicts");
    expect(rowsIn("Conflicts")).toEqual(["a.rs, conflict"]);
    expect(rowsIn("Changes")).toEqual(["b.rs, modified"]);
  });

  it("narrows to uncommitted files from the scope menu (§14)", async () => {
    vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl());
    await mount(<ChangesPanel workspace={workspace()} />);
    await click(button("Which changes: All changes")!);
    const uncommitted = [...document.querySelectorAll("[role='menuitemradio']")].find(item => item.textContent?.includes("Uncommitted"));
    expect(uncommitted).toBeTruthy();
    await click(uncommitted!);
    expect(sectionNames()).toEqual(["Staged", "Changes"]);
    expect(container.querySelector("[data-testid='changes-count']")?.textContent).toBe("3");
  });

  it("shows this chat's own files from the scope menu (§14)", async () => {
    vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl());
    const chat: SessionChangesResult = {
      available: true, turns: 2, since: new Date(Date.now() - 5 * 60_000).toISOString(), additions: 3, deletions: 1,
      changes: { baseCommit: null, repositoryState: "normal", totalFiles: 1, filesTruncated: false, files: [{
        path: "src/app.tsx", previousPath: null, changeKind: "modified", additions: 3, deletions: 1,
        patch: "@@ -1 +1 @@\n-old\n+new\n", patchTruncated: false, binary: false, importance: "low", labels: [], lowSignal: false,
      }] },
    };
    const sessionChanges = vi.spyOn(bridgeApi, "sessionChanges").mockResolvedValue(chat);
    await mount(<ChangesPanel workspace={workspace()} sessionId="chat-1" />);
    await click(button("Which changes: All changes")!);
    const item = [...document.querySelectorAll("[role='menuitemradio']")].find(node => node.textContent?.includes("This chat"));
    await click(item!);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(sessionChanges).toHaveBeenCalledWith("chat-1", true);
    expect(sectionNames()).toEqual(["Changed in this chat"]);
    expect(rowsIn("Changed in this chat")).toEqual(["src/app.tsx, modified"]);
    expect(container.textContent).toContain("across 2 turns");
  });

  it("offers no This chat scope without a chat", async () => {
    vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl());
    await mount(<ChangesPanel workspace={workspace()} />);
    await click(button("Which changes: All changes")!);
    const labels = [...document.querySelectorAll("[role='menuitemradio']")].map(node => node.textContent);
    expect(labels.some(label => label?.includes("This chat"))).toBe(false);
  });

  it("opens a row's diff, read in that row's own area (§15)", async () => {
    vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl());
    const diff = vi.spyOn(bridgeApi, "workspaceFileDiff").mockResolvedValue({ patch: "@@ -1 +1 @@\n-before\n+after\n", truncated: false, binary: false });
    await mount(<ChangesPanel workspace={workspace()} />);
    const committed = container.querySelector<HTMLButtonElement>("section[aria-label='Committed on branch'] button[aria-label='README.md, modified']")!;
    await click(committed);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(diff).toHaveBeenCalledWith("demo-1", "README.md", "committed", null);
    expect(committed.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("after");

    const staged = container.querySelector<HTMLButtonElement>("section[aria-label='Staged'] button[aria-label='src/policy.rs, modified']")!;
    await click(staged);
    expect(diff).toHaveBeenLastCalledWith("demo-1", "src/policy.rs", "staged", null);
  });

  it("opens a file in Files and references it in the composer (§15)", async () => {
    vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl());
    const onOpenFile = vi.fn();
    const onQuote = vi.fn();
    await mount(<ChangesPanel workspace={workspace()} onOpenFile={onOpenFile} onQuote={onQuote} />);
    await click(container.querySelector("section[aria-label='Changes'] button[aria-label='Open src/app.tsx in Files']")!);
    expect(onOpenFile).toHaveBeenCalledWith("src/app.tsx");
    await click(container.querySelector("section[aria-label='Changes'] button[aria-label='Reference src/app.tsx in the composer']")!);
    expect(onQuote).toHaveBeenCalledWith("src/app.tsx");
  });

  it("never offers to open a deleted file", async () => {
    vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl({ entries: [entry("gone.ts", "unstaged", "deleted")] }));
    await mount(<ChangesPanel workspace={workspace()} onOpenFile={vi.fn()} />);
    expect(button("Open gone.ts in Files")).toBeNull();
  });

  it("collapses and expands a section (§16)", async () => {
    vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl());
    await mount(<ChangesPanel workspace={workspace()} />);
    const header = container.querySelector<HTMLButtonElement>("section[aria-label='Committed on branch'] > button")!;
    expect(header.getAttribute("aria-expanded")).toBe("true");
    await click(header);
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(rowsIn("Committed on branch")).toEqual([]);
    await click(header);
    expect(rowsIn("Committed on branch")).toHaveLength(2);
  });

  it("shows one empty state for a clean checkout with nothing on the branch (§17)", async () => {
    vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl({ entries: [], compare: { ...sourceControl().compare!, ahead: 0, entries: [] } }));
    await mount(<ChangesPanel workspace={workspace()} />);
    expect(container.textContent).toContain("No changes");
    expect(container.textContent).toContain("nothing beyond origin/main");
    expect(sectionNames()).toEqual([]);
  });

  it("says a folder without Git has no changes view", async () => {
    vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl({ repositoryState: "not_git", branch: null, head: null, entries: [], compare: null }));
    await mount(<ChangesPanel workspace={workspace()} />);
    expect(container.textContent).toContain("No Git repository");
  });

  it("rereads after the workspace stats settle, and polls while on screen", async () => {
    vi.useFakeTimers();
    const read = vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl());
    await act(async () => root.render(<ChangesPanel workspace={workspace()} visible />));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => root.render(<ChangesPanel workspace={workspace({ dirtyFiles: 4 })} visible />));
    await act(async () => { await vi.advanceTimersByTimeAsync(STATS_REFRESH_DEBOUNCE_MS); });
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(CHANGES_POLL_MS); });
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("skips polls while the window is hidden and catches up when it is shown", async () => {
    vi.useFakeTimers();
    let state: DocumentVisibilityState = "visible";
    const visibility = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => state);
    const read = vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl());
    await act(async () => root.render(<ChangesPanel workspace={workspace()} visible />));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(read).toHaveBeenCalledTimes(1);
    state = "hidden";
    await act(async () => { await vi.advanceTimersByTimeAsync(CHANGES_POLL_MS * 5); });
    expect(read).toHaveBeenCalledTimes(1);
    state = "visible";
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await vi.advanceTimersByTimeAsync(0); });
    expect(read).toHaveBeenCalledTimes(2);
    visibility.mockRestore();
  });

  it("keeps the last good list when a poll fails", async () => {
    const read = vi.spyOn(bridgeApi, "workspaceSourceControl").mockResolvedValue(sourceControl());
    await mount(<ChangesPanel workspace={workspace()} />);
    read.mockRejectedValue(new Error("git timed out"));
    await act(async () => root.render(<ChangesPanel workspace={workspace({ dirtyFiles: 9 })} />));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, STATS_REFRESH_DEBOUNCE_MS + 20)); });
    expect(sectionNames()).toContain("Committed on branch");
    expect(container.querySelector("[role='alert']")?.textContent).toContain("git timed out");
  });
});

describe("sameSourceControl (§18)", () => {
  it("treats an identical read as the same state", () => {
    expect(sameSourceControl(sourceControl(), sourceControl())).toBe(true);
  });
  it("notices a changed count, a moved branch, and a new base", () => {
    const base = sourceControl();
    expect(sameSourceControl(base, sourceControl({ entries: [entry("src/policy.rs", "staged", "modified", { additions: 9 })] }))).toBe(false);
    expect(sameSourceControl(base, sourceControl({ branch: "other" }))).toBe(false);
    expect(sameSourceControl(base, sourceControl({ compare: { ...base.compare!, behind: 4 } }))).toBe(false);
    expect(sameSourceControl(undefined, base)).toBe(false);
  });
});

describe("sinceLabel", () => {
  it("is coarse", () => {
    const now = Date.parse("2026-12-20T10:00:00Z");
    expect(sinceLabel("2026-12-20T09:59:50Z", now)).toBe("just now");
    expect(sinceLabel("2026-12-20T09:18:00Z", now)).toBe("42 minutes ago");
    expect(sinceLabel(null, now)).toBe("");
  });
});
