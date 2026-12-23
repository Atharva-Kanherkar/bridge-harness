import { afterEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "./api";
import { createChatWarmup, WARM_TOUCH_MS } from "./chatWarmup";

afterEach(() => vi.restoreAllMocks());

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
});
