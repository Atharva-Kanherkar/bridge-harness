import { beforeEach, describe, expect, it } from "vitest";
import { chatFolder, MAX_FILE_LISTS, MENTION_MAX_AGE_MS, SWITCH_MAX_AGE_MS, WorkspaceFileCache } from "./workspaceFiles";

const flush = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); };
const chat = (id: string, cwd: string) => ({ id, cwd, workspaceId: null });

let clock: number;
let scans: string[];
let out: Array<{ land: (files: string[]) => Promise<void>; fail: () => Promise<void> }>;
let updates: number;
let cache: WorkspaceFileCache;

beforeEach(() => {
  clock = 1_000_000;
  scans = [];
  out = [];
  updates = 0;
  cache = new WorkspaceFileCache(sessionId => {
    scans.push(sessionId);
    return new Promise((resolve, reject) => {
      out.push({
        land: async files => { resolve(files); await flush(); },
        fail: async () => { reject(new Error("offline")); await flush(); },
      });
    });
  }, () => clock);
  cache.subscribe(() => { updates += 1; });
});

describe("chatFolder", () => {
  it("is the chat's own directory, then its workspace's, as the core resolves it", () => {
    expect(chatFolder({ cwd: "/wt" }, { path: "/repo" })).toBe("/wt");
    expect(chatFolder({ cwd: null }, { path: "/repo" })).toBe("/repo");
    expect(chatFolder({ cwd: null }, undefined)).toBeUndefined();
    expect(chatFolder(undefined, { path: "/repo" })).toBeUndefined();
  });
});

describe("WorkspaceFileCache", () => {
  it("shares one list and one scan between chats in a folder", async () => {
    const leave = cache.watch("/repo", "a");
    cache.watch("/repo", "b");
    expect(scans).toEqual(["a"]);
    await out[0].land(["x.ts"]);
    leave();
    cache.watch("/repo", "c");
    expect(cache.files("/repo")).toEqual(["x.ts"]);
    expect(scans).toEqual(["a"]);
  });

  it("scans an old list again at a switch, with the old one still shown", async () => {
    cache.watch("/repo", "a")();
    await out[0].land(["x.ts"]);
    clock += SWITCH_MAX_AGE_MS;
    cache.watch("/repo", "b")();
    expect(scans).toEqual(["a"]);
    clock += 1;
    cache.watch("/repo", "b")();
    expect(scans).toEqual(["a", "b"]);
    expect(cache.files("/repo")).toEqual(["x.ts"]);
    await out[1].land(["y.ts"]);
    expect(cache.files("/repo")).toEqual(["y.ts"]);
  });

  it("holds a mention to a shorter age than a switch", async () => {
    cache.watch("/repo", "a");
    await out[0].land(["x.ts"]);
    clock += MENTION_MAX_AGE_MS + 1;
    cache.freshen("/repo", "a", SWITCH_MAX_AGE_MS);
    expect(scans).toHaveLength(1);
    cache.freshen("/repo", "a", MENTION_MAX_AGE_MS);
    expect(scans).toHaveLength(2);
  });

  it("scans a shown folder when a signal moves, not when it is first seen or repeated", async () => {
    cache.watch("/repo", "a");
    cache.observe("/repo", "git", "main:0");
    await out[0].land(["old.ts"]);
    cache.observe("/repo", "git", "main:0");
    cache.observe("/repo", "chat:a", "1:0");
    expect(scans).toHaveLength(1);
    // A rename: one path gone, one added.
    cache.observe("/repo", "git", "main:2");
    expect(scans).toHaveLength(2);
    await out[1].land(["new.ts"]);
    expect(cache.files("/repo")).toEqual(["new.ts"]);
  });

  it("scans a folder that changed off screen when it is shown again", async () => {
    cache.watch("/repo", "a")();
    cache.observe("/repo", "git", "main:0");
    await out[0].land(["x.ts"]);
    cache.observe("/repo", "git", "main:1");
    expect(scans).toHaveLength(1);
    cache.watch("/repo", "a");
    expect(scans).toHaveLength(2);
  });

  it("runs exactly one more scan for the changes reported during one", async () => {
    cache.watch("/repo", "a");
    for (const files of [0, 1, 2, 3]) cache.observe("/repo", "git", `main:${files}`);
    expect(scans).toHaveLength(1);
    await out[0].land(["x.ts"]);
    expect(scans).toHaveLength(2);
    await out[1].land(["x.ts", "y.ts"]);
    expect(scans).toHaveLength(2);
    expect(cache.files("/repo")).toEqual(["x.ts", "y.ts"]);
  });

  it("keeps the same array, and tells nobody, when a scan finds the same files", async () => {
    cache.watch("/repo", "a");
    await out[0].land(["x.ts"]);
    const files = cache.files("/repo");
    cache.expire();
    await out[1].land(["x.ts"]);
    expect(cache.files("/repo")).toBe(files);
    expect(updates).toBe(1);
  });

  it("never answers one folder with another's list", async () => {
    cache.watch("/repo", "a");
    cache.watch("/worktree", "b");
    expect(scans).toEqual(["a", "b"]);
    await out[0].land(["repo.ts"]);
    expect(cache.files("/worktree")).toEqual([]);
    await out[1].land(["worktree.ts"]);
    expect(cache.files("/repo")).toEqual(["repo.ts"]);
    expect(cache.files("/worktree")).toEqual(["worktree.ts"]);
    expect(cache.files(undefined)).toEqual([]);
  });

  it("drops a folder no chat uses, and ignores the scan that was out for it", async () => {
    cache.watch("/repo", "a")();
    await out[0].land(["x.ts"]);
    cache.expire();
    cache.watch("/repo", "a")();
    cache.sync([chat("b", "/other")], []);
    expect(cache.files("/repo")).toEqual([]);
    await out[1].land(["x.ts"]);
    expect(cache.files("/repo")).toEqual([]);
  });

  it("keeps a folder other chats use when the chat that listed it is gone", async () => {
    cache.watch("/repo", "a")();
    await out[0].land(["x.ts"]);
    cache.sync([{ id: "b", cwd: null, workspaceId: "w" }], [{ id: "w", path: "/repo" }]);
    expect(cache.files("/repo")).toEqual(["x.ts"]);
    expect(scans).toHaveLength(1);
  });

  it("drops what a chat listed when it moved to another folder, and lists the first one again", async () => {
    cache.watch("/repo", "a")();
    cache.watch("/repo", "b");
    cache.observe("/repo", "git", "main:0");
    cache.sync([chat("a", "/worktree"), chat("b", "/repo")], []);
    expect(scans).toEqual(["a", "b"]);
    await out[0].land(["worktree.ts"]);
    expect(cache.files("/repo")).toEqual([]);
    await out[1].land(["repo.ts"]);
    expect(cache.files("/repo")).toEqual(["repo.ts"]);
    // The signals seen before still count.
    cache.observe("/repo", "git", "main:1");
    expect(scans).toHaveLength(3);
  });

  it("keeps the last list through a failed scan, and tries again at the next use", async () => {
    cache.watch("/repo", "a");
    await out[0].land(["x.ts"]);
    cache.expire();
    await out[1].fail();
    expect(cache.files("/repo")).toEqual(["x.ts"]);
    expect(scans).toHaveLength(2);
    cache.freshen("/repo", "a", SWITCH_MAX_AGE_MS);
    expect(scans).toHaveLength(3);
    // A folder that can no longer be read is answered with nothing.
    await out[2].land([]);
    expect(cache.files("/repo")).toEqual([]);
  });

  it("scans once more after a failed scan when a change was reported during it", async () => {
    cache.watch("/repo", "a");
    cache.expire();
    cache.expire();
    expect(scans).toHaveLength(1);
    await out[0].fail();
    expect(scans).toHaveLength(2);
    await out[1].land(["x.ts"]);
    expect(cache.files("/repo")).toEqual(["x.ts"]);
    // Nothing new was reported: a failure alone is not tried again and again.
    cache.expire();
    await out[2].fail();
    expect(scans).toHaveLength(3);
  });

  it("does not scan a dropped folder again after a failed scan", async () => {
    cache.watch("/repo", "a")();
    cache.expire();
    cache.sync([chat("b", "/other")], []);
    await out[0].fail();
    expect(scans).toHaveLength(1);
  });

  it("keeps a bounded number of folders, the least recently used first out", async () => {
    for (let index = 0; index < MAX_FILE_LISTS; index += 1) {
      cache.watch(`/repo-${index}`, `chat-${index}`)();
      await out[index].land([`file-${index}.ts`]);
    }
    cache.watch("/repo-0", "chat-0")();
    cache.watch("/one-more", "other")();
    expect(cache.files("/repo-0")).toEqual(["file-0.ts"]);
    expect(cache.files("/repo-1")).toEqual([]);
  });
});
