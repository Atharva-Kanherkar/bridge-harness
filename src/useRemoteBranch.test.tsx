// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { bridgeApi } from "./api";
import type { BaseBranchDivergence } from "./types";
import { remoteBranchReady, useRemoteBranch } from "./useRemoteBranch";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const divergence = (over: Partial<BaseBranchDivergence> = {}): BaseBranchDivergence => ({ branch: "feat/x", baseRef: "origin/feat/x", head: "abc", baseCommit: "abc", ahead: 0, behind: 0, dirty: false, fetchAttempted: false, fetched: false, ...over });
let cleanup: (() => void) | undefined;
afterEach(() => { cleanup?.(); cleanup = undefined; vi.restoreAllMocks(); });
function setup() {
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node);
  cleanup = () => { act(() => root.unmount()); node.remove(); };
  function View({ session, workspace, branch }: { session: string; workspace: string; branch: string }) {
    const { ready, refresh } = useRemoteBranch(session, workspace, branch, true);
    return <><span data-result>{String(ready)}</span><button onClick={refresh}>refresh</button></>;
  }
  return { node, render: async (session = "one", workspace = "w1", branch = "feat/x") => act(async () => root.render(<View session={session} workspace={workspace} branch={branch} />)) };
}

it("seeds a reopened chat from its same-branch upstream and rereads without fetching", async () => {
  const read = vi.spyOn(bridgeApi, "sessionCheckoutDivergence").mockResolvedValue(divergence());
  const view = setup(); await view.render();
  expect(read).toHaveBeenCalledWith("one");
  expect(view.node.querySelector("[data-result]")?.textContent).toBe("true");
  await act(async () => view.node.querySelector("button")!.click());
  expect(read).toHaveBeenCalledTimes(2);
});

it("does not confuse default or missing refs with a same-branch upstream", async () => {
  const read = vi.spyOn(bridgeApi, "sessionCheckoutDivergence");
  const view = setup();
  read.mockResolvedValue(divergence()); await view.render();
  for (const answer of [divergence({ baseRef: "origin/main" }), divergence({ baseRef: "main" }), divergence({ baseRef: null }), divergence({ baseCommit: null }), divergence({ branch: "other" })]) {
    read.mockResolvedValueOnce(answer);
    await act(async () => view.node.querySelector("button")!.click());
    expect(view.node.querySelector("[data-result]")?.textContent).toBe("undefined");
  }
});

it("says push first only for a different commit at the matching ref", async () => {
  vi.spyOn(bridgeApi, "sessionCheckoutDivergence").mockResolvedValue(divergence({ baseCommit: "def" }));
  const view = setup(); await view.render();
  expect(view.node.querySelector("[data-result]")?.textContent).toBe("false");
});

it("ignores a late response after switching workspaces", async () => {
  let finish!: (value: BaseBranchDivergence) => void;
  vi.spyOn(bridgeApi, "sessionCheckoutDivergence").mockImplementation(session => session === "one" ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(divergence({ baseCommit: "def" })));
  const view = setup(); await view.render(); await view.render("two", "w2");
  await act(async () => finish(divergence()));
  expect(view.node.querySelector("[data-result]")?.textContent).toBe("false");
});

it("ignores an older read after a refresh on the same workspace", async () => {
  let finish!: (value: BaseBranchDivergence) => void;
  vi.spyOn(bridgeApi, "sessionCheckoutDivergence").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(divergence({ baseCommit: "def" }));
  const view = setup(); await view.render();
  await act(async () => view.node.querySelector("button")!.click());
  await act(async () => finish(divergence()));
  expect(view.node.querySelector("[data-result]")?.textContent).toBe("false");
});

it("accepts qualified remote refs but not qualified local refs", async () => {
  const read = vi.spyOn(bridgeApi, "sessionCheckoutDivergence").mockResolvedValue(divergence({ baseRef: "refs/remotes/origin/feat/x" }));
  const view = setup(); await view.render();
  expect(view.node.querySelector("[data-result]")?.textContent).toBe("true");
  read.mockResolvedValue(divergence({ baseRef: "refs/heads/origin/feat/x" }));
  await act(async () => view.node.querySelector("button")!.click());
  expect(view.node.querySelector("[data-result]")?.textContent).toBe("undefined");
});

it("does not use workspace-root divergence for a separate session checkout", async () => {
  const rootRead = vi.spyOn(bridgeApi, "workspaceBaseDivergence");
  const read = vi.spyOn(bridgeApi, "sessionCheckoutDivergence").mockResolvedValue(divergence());
  const view = setup(); await view.render("one", "w1", "main");
  expect(read).toHaveBeenCalledWith("one");
  expect(rootRead).not.toHaveBeenCalled();
  expect(view.node.querySelector("[data-result]")?.textContent).toBe("true");
});

it("classifies randomized branch and commit boundaries conservatively", () => {
  let seed = 1294;
  for (let index = 0; index < 256; index++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const branch = `feat/${seed.toString(36)}/${index}`;
    const head = `sha${seed.toString(36)}`;
    expect(remoteBranchReady(divergence({ branch, baseRef: `origin/${branch}`, head, baseCommit: head }), branch)).toBe(true);
    expect(remoteBranchReady(divergence({ branch, baseRef: `origin/${branch}`, head, baseCommit: `${head}x` }), branch)).toBe(false);
    expect(remoteBranchReady(divergence({ branch, baseRef: "origin/main", head, baseCommit: head }), branch)).toBeUndefined();
    expect(remoteBranchReady(divergence({ branch, baseRef: null, head, baseCommit: head }), branch)).toBeUndefined();
  }
});

it("does not poll git while the window is hidden, and rereads once when it is shown", async () => {
  vi.useFakeTimers();
  try {
    let state: DocumentVisibilityState = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => state);
    const read = vi.spyOn(bridgeApi, "sessionCheckoutDivergence").mockResolvedValue(divergence());
    const view = setup(); await view.render();
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(read).toHaveBeenCalledTimes(2);
    state = "hidden";
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(read).toHaveBeenCalledTimes(2);
    state = "visible";
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(read).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});
