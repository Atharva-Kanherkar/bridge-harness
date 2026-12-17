import { expect, it } from "vitest";
import { archiveProjectNotice, archiveProjectPrompt, projectFamily, unarchiveProjectNote } from "./projectArchive";

it("asks first, naming the project, its chats and what is kept", () => {
  const prompt = archiveProjectPrompt("harness", 3);
  expect(prompt).toMatch(/^Archive harness and its 3 chats\?/);
  expect(prompt).toContain("Running chats stop");
  expect(prompt).toContain("History is kept in Settings > Archived chats");
  expect(prompt).toContain("only if nothing is unsaved there");
  expect(prompt).toContain("The project folder is not touched");
  expect(archiveProjectPrompt("harness", 1)).toMatch(/^Archive harness and its 1 chat\?/);
  expect(archiveProjectPrompt("empty", 0)).toMatch(/^Archive empty\?/);
});

it("reports what the archive did, and warns when a worktree was kept", () => {
  expect(archiveProjectNotice("harness", { archivedChats: 2, bytesFreed: 0, worktreesKept: 0 })).toEqual({
    message: "harness was archived with 2 chats. Restore it from Settings > Archived chats.",
    retained: false,
  });
  const kept = archiveProjectNotice("harness", { archivedChats: 3, bytesFreed: 2_500_000, worktreesKept: 1 });
  expect(kept.retained).toBe(true);
  expect(kept.message).toBe("harness was archived with 3 chats. Freed 2.5 MB. One worktree was kept because it has unsaved work. Restore it from Settings > Archived chats.");
  expect(archiveProjectNotice("harness", { archivedChats: 4, bytesFreed: 0, worktreesKept: 2 }).message).toContain("2 worktrees were kept because they have unsaved work.");
  expect(archiveProjectNotice("empty", { archivedChats: 0, bytesFreed: 0, worktreesKept: 0 }).message).toBe("empty was archived. Restore it from Settings > Archived chats.");
});

it("counts the workspaces when a repository goes with all of them", () => {
  expect(archiveProjectPrompt("web-app", 5, 3)).toMatch(/^Archive web-app, its 3 workspaces and their 5 chats\?/);
  expect(archiveProjectNotice("web-app", { archivedChats: 5, bytesFreed: 0, worktreesKept: 0 }, 3).message)
    .toBe("web-app was archived with 3 workspaces and 5 chats. Restore each workspace from Settings > Archived chats.");
  expect(archiveProjectNotice("web-app", { archivedChats: 0, bytesFreed: 0, worktreesKept: 0 }, 2).message).toMatch(/^web-app was archived with 2 workspaces\./);
});

it("says how many chats a restore brought back", () => {
  expect(unarchiveProjectNote("harness", { restoredChats: 2 })).toBe("harness is back with 2 chats. Worktrees were not restored.");
  expect(unarchiveProjectNote("harness", { restoredChats: 0 })).toBe("harness is back.");
});

it("hides a project's sessions and every worker under them, and nothing else", () => {
  const family = projectFamily([
    { id: "root", workspaceId: "ws-1", parentSessionId: null },
    { id: "worker", workspaceId: "ws-1", parentSessionId: "root" },
    { id: "deep", workspaceId: null, parentSessionId: "worker" },
    { id: "other", workspaceId: "ws-2", parentSessionId: null },
    { id: "other-worker", workspaceId: "ws-2", parentSessionId: "other" },
  ], "ws-1");
  expect([...family].sort()).toEqual(["deep", "root", "worker"]);
});
