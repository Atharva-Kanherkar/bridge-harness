// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArrangeChatsParams, ChatLayout } from "./protocol/generated/protocol";

const api = vi.hoisted(() => ({
  getChatLayout: vi.fn<() => Promise<ChatLayout>>(),
  arrangeChats: vi.fn<(params: ArrangeChatsParams) => Promise<ChatLayout>>(),
  onChatLayoutChanged: vi.fn<(handler: () => void) => Promise<() => void>>(),
  hint: undefined as undefined | (() => void),
}));

vi.mock("./api", () => ({ bridgeApi: api }));

import { arrangeChats, COALESCE_MS, resetChatLayoutStore, useChatLayout } from "./chatLayout";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
/** Draws the layout as JSON, so a test reads what a component sees. */
function Probe() {
  return createElement("pre", null, JSON.stringify(useChatLayout()));
}

const drawn = (): ChatLayout => JSON.parse(host.textContent ?? "null") as ChatLayout;

async function settle() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

beforeEach(async () => {
  resetChatLayoutStore();
  api.getChatLayout.mockReset().mockResolvedValue({ pinned: ["a"], order: ["b"] });
  api.arrangeChats.mockReset();
  api.onChatLayoutChanged.mockReset().mockImplementation(async handler => { api.hint = handler; return () => { api.hint = undefined; }; });
  host = document.createElement("div");
  root = createRoot(host);
  await act(async () => root.render(createElement(Probe)));
  await settle();
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe("chat layout store", () => {
  it("loads core's layout on first use", () => {
    expect(api.getChatLayout).toHaveBeenCalledTimes(1);
    expect(drawn()).toEqual({ pinned: ["a"], order: ["b"] });
  });

  it("rereads once per burst of hints", async () => {
    vi.useFakeTimers();
    api.getChatLayout.mockResolvedValue({ pinned: [], order: ["c"] });
    act(() => { api.hint?.(); api.hint?.(); api.hint?.(); });
    await act(async () => { vi.advanceTimersByTime(COALESCE_MS); });
    vi.useRealTimers();
    await settle();
    expect(api.getChatLayout).toHaveBeenCalledTimes(2);
    expect(drawn()).toEqual({ pinned: [], order: ["c"] });
  });

  it("shows an arrange at once, then keeps core's answer", async () => {
    let answer!: (layout: ChatLayout) => void;
    api.arrangeChats.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    let pending!: ReturnType<typeof arrangeChats>;
    act(() => { pending = arrangeChats({ pinned: ["a", "z"] }); });
    expect(drawn()).toEqual({ pinned: ["a", "z"], order: ["b"] });
    await act(async () => { answer({ pinned: ["a"], order: ["b"] }); await pending; });
    expect(drawn()).toEqual({ pinned: ["a"], order: ["b"] });
    expect(await pending).toEqual({ ok: true });
  });

  it("reads core's layout again when an arrange is refused", async () => {
    api.arrangeChats.mockRejectedValue(new Error("You can pin up to 500 chats."));
    let result!: Awaited<ReturnType<typeof arrangeChats>>;
    await act(async () => { result = await arrangeChats({ order: ["b", "a"] }); });
    await settle();
    expect(result.ok).toBe(false);
    expect(api.getChatLayout).toHaveBeenCalledTimes(2);
    expect(drawn()).toEqual({ pinned: ["a"], order: ["b"] });
  });

  it("undoes a refused arrange even when the reread fails too", async () => {
    api.arrangeChats.mockRejectedValue(new Error("Method not found"));
    api.getChatLayout.mockRejectedValue(new Error("Method not found"));
    let result!: Awaited<ReturnType<typeof arrangeChats>>;
    await act(async () => { result = await arrangeChats({ pinned: ["a", "z"] }); });
    await settle();
    expect(result.ok).toBe(false);
    expect(drawn()).toEqual({ pinned: ["a"], order: ["b"] });
  });

  it("keeps a newer arrange when an older one is refused", async () => {
    let refuse!: (error: Error) => void;
    api.arrangeChats
      .mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }))
      .mockResolvedValueOnce({ pinned: ["a", "y"], order: ["b"] });
    api.getChatLayout.mockRejectedValue(new Error("offline"));
    let first!: ReturnType<typeof arrangeChats>;
    act(() => { first = arrangeChats({ pinned: ["a", "z"] }); });
    await act(async () => { await arrangeChats({ pinned: ["a", "y"] }); });
    await act(async () => { refuse(new Error("refused")); await first; });
    await settle();
    expect(drawn()).toEqual({ pinned: ["a", "y"], order: ["b"] });
  });
});
