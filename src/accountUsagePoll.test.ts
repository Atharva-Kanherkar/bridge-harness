import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_USAGE_INTERVAL_MS, startAccountUsagePoll } from "./accountUsagePoll";

const MINUTE = 60_000;

function fakeWindow() {
  const listeners = new Map<string, () => void>();
  const target = {
    visibilityState: "visible" as DocumentVisibilityState,
    addEventListener: (type: string, listener: () => void) => { listeners.set(type, listener); },
    removeEventListener: (type: string) => { listeners.delete(type); },
  };
  return {
    target,
    show(state: DocumentVisibilityState) {
      target.visibilityState = state;
      listeners.get("visibilitychange")?.();
    },
  };
}

describe("startAccountUsagePoll", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("asks once at the start and then every ten minutes", async () => {
    const refresh = vi.fn(async () => {});
    const stop = startAccountUsagePoll(refresh, { doc: fakeWindow().target, win: null });
    await vi.advanceTimersByTimeAsync(ACCOUNT_USAGE_INTERVAL_MS - 1);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("never asks while hidden, and catches up when shown again", async () => {
    const refresh = vi.fn(async () => {});
    const page = fakeWindow();
    const stop = startAccountUsagePoll(refresh, { doc: page.target, win: null });
    await vi.advanceTimersByTimeAsync(0);
    page.show("hidden");
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(refresh).toHaveBeenCalledTimes(1);
    page.show("visible");
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(2);
    stop();
  });

  it("does not ask again each time the window is shown", async () => {
    const refresh = vi.fn(async () => {});
    const page = fakeWindow();
    const stop = startAccountUsagePoll(refresh, { doc: page.target, win: null });
    for (let turn = 0; turn < 5; turn += 1) {
      page.show("hidden");
      await vi.advanceTimersByTimeAsync(MINUTE);
      page.show("visible");
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(refresh).toHaveBeenCalledTimes(1);
    stop();
  });
});
