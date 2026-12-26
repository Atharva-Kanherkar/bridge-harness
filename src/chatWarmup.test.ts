// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "./api";
import { createChatWarmup, lastUsedAt, useWarmOpenChat, WARM_OPEN_MS, WARM_TOUCH_MS } from "./chatWarmup";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("chat warm-up", () => {
  it("calls on the first keystroke, then once per window, and at once in another chat", () => {
    const warm = vi.spyOn(bridgeApi, "warmChat").mockResolvedValue(true);
    let now = 1_000;
    const warmup = createChatWarmup(() => now);
    warmup.typed("a");
    now += WARM_TOUCH_MS - 1;
    warmup.typed("a");
    expect(warm.mock.calls).toEqual([["a"]]);
    now += 1;
    warmup.typed("a");
    warmup.typed("b");
    expect(warm.mock.calls).toEqual([["a"], ["a"], ["b"]]);
  });

  it("stops asking a host that has no such method", async () => {
    const warm = vi.spyOn(bridgeApi, "warmChat").mockResolvedValue(false);
    const warmup = createChatWarmup();
    warmup.typed("a");
    await Promise.resolve();
    warmup.typed("b");
    expect(warm).toHaveBeenCalledTimes(1);
  });

  it("dates a chat by its last use, not by a start that no message followed", () => {
    const entry = (kind: string, createdAt: string) => ({ kind, createdAt });
    const turn = [entry("user.message", "09:00"), entry("assistant.message", "09:01"), entry("usage.updated", "09:02"), entry("session.status", "09:03")];
    expect(lastUsedAt([...turn, entry("session.started", "12:00"), entry("commands.updated", "12:01")])).toBe("09:01");
    expect(lastUsedAt([...turn, entry("tool.completed", "12:00")])).toBe("12:00");
    expect(lastUsedAt([entry("session.started", "12:00")])).toBeUndefined();
    expect(lastUsedAt(undefined)).toBeUndefined();
  });

  it("starts the agent of a recent chat that stays on screen, once, and none on the way past", () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    const warm = vi.spyOn(bridgeApi, "warmChat").mockResolvedValue(true);
    const warmup = createChatWarmup();
    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    const root = createRoot(document.createElement("div"));
    const Probe = ({ chat, activeAt }: { chat?: string; activeAt?: string }) => {
      useWarmOpenChat(warmup, chat, activeAt);
      return null;
    };
    const show = (chat: string | undefined, activeAt: string | undefined, ms: number) => {
      act(() => root.render(createElement(Probe, { chat, activeAt })));
      act(() => { vi.advanceTimersByTime(ms); });
    };
    show("passed", ago(1), WARM_OPEN_MS - 1);
    show("old", ago(25), WARM_OPEN_MS);
    // Its history is still loading, so its age is not known yet.
    show("stays", undefined, WARM_OPEN_MS);
    expect(warm).not.toHaveBeenCalled();
    show("stays", ago(1), WARM_OPEN_MS);
    expect(warm.mock.calls).toEqual([["stays"]]);
    // A reply arrives in it, then the first keystroke comes.
    show("stays", ago(0), WARM_OPEN_MS);
    warmup.typed("stays");
    expect(warm).toHaveBeenCalledTimes(1);
    // The person leaves the window and comes back to paste and send.
    show(undefined, undefined, WARM_TOUCH_MS);
    show("stays", ago(0), WARM_OPEN_MS);
    expect(warm.mock.calls).toEqual([["stays"], ["stays"]]);
    act(() => root.unmount());
  });
});
