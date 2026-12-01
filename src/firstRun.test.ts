import { describe, expect, it } from "vitest";
import {
  FIRST_RUN_EXAMPLE_TASK, FIRST_RUN_KEY, armFirstRun, chatRunsInWorktree, firstRunChangesMeasured, firstRunChangesReady, firstRunChat, firstRunProgress, readFirstRun, writeFirstRun,
} from "./firstRun";
import type { Session, SessionChangesResult, Workspace } from "./types";

function memory(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); }, store };
}

const workspace = (id: string, projectId: string | null, path: string | null = `/repo/${id}`): Workspace => ({
  id, projectId, path, title: id, city: "Kyoto", branch: "main", status: "idle", dirtyFiles: 0, additions: 0, deletions: 0, createdAt: "now",
});
const session = (id: string, workspaceId: string | null, extra: Partial<Session> = {}): Session => ({
  id, workspaceId, harness: "codex", label: "Orchestrator", status: "ready", metricSource: "estimated", kind: "orchestrator",
  restorationMode: "fresh", continuationFidelity: "native", activeTurnId: null, parentSessionId: null, ...extra,
});
const changes = (files: number, extra: Partial<SessionChangesResult> = {}): SessionChangesResult => ({
  available: true, turns: 1, additions: files, deletions: 0,
  changes: { baseCommit: null, repositoryState: "normal", totalFiles: files, filesTruncated: false, files: [] },
  ...extra,
});

describe("first-run storage", () => {
  it("reads nothing until armed, and only known values", () => {
    expect(readFirstRun(memory())).toBeNull();
    expect(readFirstRun(memory({ [FIRST_RUN_KEY]: "maybe" }))).toBeNull();
    expect(FIRST_RUN_KEY).toBe("bridge.first-run.v1");
  });

  it("arms an empty store", () => {
    const store = memory();
    expect(armFirstRun(store)).toBe("armed");
    expect(store.store.get(FIRST_RUN_KEY)).toBe("armed");
  });

  it("never re-arms a dismissed or finished guide", () => {
    for (const mark of ["dismissed", "done"] as const) {
      const store = memory({ [FIRST_RUN_KEY]: mark });
      expect(armFirstRun(store)).toBe(mark);
      expect(store.store.get(FIRST_RUN_KEY)).toBe(mark);
    }
  });

  it("writes a mark and survives a store that throws", () => {
    const store = memory();
    writeFirstRun("dismissed", store);
    expect(readFirstRun(store)).toBe("dismissed");
    const broken = { getItem: () => { throw new Error("no store"); }, setItem: () => { throw new Error("no store"); } };
    expect(readFirstRun(broken)).toBeNull();
    expect(() => writeFirstRun("done", broken)).not.toThrow();
  });
});

describe("first-run steps", () => {
  it("starts at the project with nothing", () => {
    expect(firstRunProgress({ workspaces: [], sessions: [], changesReady: false })).toMatchObject({ step: "project", project: null, chat: null });
  });

  it("does not count a plain folder as a project", () => {
    expect(firstRunProgress({ workspaces: [workspace("plain", null)], sessions: [], changesReady: false }).step).toBe("project");
  });

  it("moves to the task once a repository is connected", () => {
    const progress = firstRunProgress({ workspaces: [workspace("plain", null), workspace("repo", "p1")], sessions: [], changesReady: false });
    expect(progress.step).toBe("task");
    expect(progress.project?.id).toBe("repo");
  });

  it("prefers the selected project", () => {
    const progress = firstRunProgress({ workspaces: [workspace("a", "p1"), workspace("b", "p2")], sessions: [], selectedWorkspaceId: "b", changesReady: false });
    expect(progress.project?.id).toBe("b");
  });

  it("stays on the project step while the draft is on a plain folder, even with a repository connected", () => {
    const progress = firstRunProgress({ workspaces: [workspace("plain", null), workspace("repo", "p1")], sessions: [], selectedWorkspaceId: "plain", changesReady: false });
    expect(progress).toMatchObject({ step: "project", project: null });
  });

  it("moves to the review once a chat exists in a project, and says where it runs", () => {
    const repo = workspace("repo", "p1", "/repo");
    const isolated = firstRunProgress({ workspaces: [repo], sessions: [session("s1", "repo", { cwd: "/worktrees/s1" })], changesReady: false });
    expect(isolated).toMatchObject({ step: "review", chatInWorktree: true });
    expect(isolated.chat?.id).toBe("s1");
    const own = firstRunProgress({ workspaces: [repo], sessions: [session("s1", "repo", { cwd: "/repo" })], changesReady: false });
    expect(own).toMatchObject({ step: "review", chatInWorktree: false });
  });

  it("ignores workers, nested chats and chats with no project", () => {
    const workspaces = [workspace("repo", "p1"), workspace("plain", null)];
    const sessions = [
      session("w", "repo", { kind: "worker", parentSessionId: "x" }),
      session("nested", "repo", { kind: "orchestrator", parentSessionId: "x" }),
      session("loose", null, { kind: "direct" }),
      session("plain-chat", "plain", { kind: "direct" }),
    ];
    expect(firstRunChat(workspaces, sessions)).toBeNull();
    expect(firstRunProgress({ workspaces, sessions, changesReady: false }).step).toBe("task");
  });

  it("follows the first chat, not a later one", () => {
    const workspaces = [workspace("repo", "p1")];
    expect(firstRunChat(workspaces, [session("first", "repo", { kind: "direct" }), session("second", "repo")])?.id).toBe("first");
  });

  it("is done once the chat's changes are ready", () => {
    const progress = firstRunProgress({ workspaces: [workspace("repo", "p1")], sessions: [session("s1", "repo")], changesReady: true });
    expect(progress.step).toBe("done");
  });

  it("does not finish on changes without a chat", () => {
    expect(firstRunProgress({ workspaces: [workspace("repo", "p1")], sessions: [], changesReady: true }).step).toBe("task");
  });

  it("reads a worktree only when the chat's folder differs from the project's", () => {
    expect(chatRunsInWorktree({ cwd: "/wt" }, { path: "/repo" })).toBe(true);
    expect(chatRunsInWorktree({ cwd: "/repo" }, { path: "/repo" })).toBe(false);
    expect(chatRunsInWorktree({ cwd: null }, { path: "/repo" })).toBe(false);
    expect(chatRunsInWorktree({ cwd: "/wt" }, undefined)).toBe(false);
  });
});

describe("first-run changes", () => {
  const idle = { activeTurnId: null };
  it("is ready when Bridge measured changed files and no turn is running", () => {
    expect(firstRunChangesReady(changes(2), idle)).toBe(true);
  });
  it("waits while a turn is running", () => {
    expect(firstRunChangesReady(changes(2), { activeTurnId: "t1" })).toBe(false);
  });
  it("is not ready without a measure, without files, or without a turn", () => {
    expect(firstRunChangesReady(undefined, idle)).toBe(false);
    expect(firstRunChangesReady(changes(0), idle)).toBe(false);
    expect(firstRunChangesReady(changes(2, { available: false, unavailableReason: "no_turns" }), idle)).toBe(false);
    expect(firstRunChangesReady(changes(2, { turns: 0 }), idle)).toBe(false);
    expect(firstRunChangesReady(changes(2), null)).toBe(false);
  });
  it("leaves nothing to poll for once the measure shows changed files", () => {
    expect(firstRunChangesMeasured(changes(1))).toBe(true);
    expect(firstRunChangesMeasured(changes(0))).toBe(false);
    expect(firstRunChangesMeasured(changes(2, { available: false, unavailableReason: "no_turns" }))).toBe(false);
  });
});

describe("the example task", () => {
  it("is the agreed sentence", () => {
    expect(FIRST_RUN_EXAMPLE_TASK).toBe("Read this project and suggest one small improvement. Then make it.");
  });
});
