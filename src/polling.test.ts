import { describe, expect, it, vi } from "vitest";
import { createCoalescedRefresh, startSerialPoll, subscribeWindowWake } from "./polling";

describe("createCoalescedRefresh", () => {
  it("rests after a slow read as long as it took, up to maxPauseMs, and answers everything asked meanwhile with one read", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      const started: number[] = [];
      let duration = 1000;
      const task = vi.fn(async () => {
        started.push(Date.now());
        await new Promise(resolve => setTimeout(resolve, duration));
      });
      const refresh = createCoalescedRefresh(task, { maxPauseMs: 750 });

      const first = refresh();
      await vi.advanceTimersByTimeAsync(0);
      expect(started).toEqual([0]);

      // Ten chats' notifications during the read: one more read, after the rest.
      const burst = Array.from({ length: 10 }, () => refresh());
      await vi.advanceTimersByTimeAsync(1000 + 749);
      expect(task).toHaveBeenCalledTimes(1);
      duration = 100;
      await vi.advanceTimersByTimeAsync(1);
      expect(started).toEqual([0, 1750]);
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all([first, ...burst]);

      // A quick read rests only as long as it took.
      const next = refresh();
      await vi.advanceTimersByTimeAsync(99);
      expect(task).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(started).toEqual([0, 1750, 1950]);
      await vi.advanceTimersByTimeAsync(100);
      await next;
    } finally {
      vi.useRealTimers();
    }
  });

  it("never rests after an instant read", async () => {
    const task = vi.fn(async () => {});
    const refresh = createCoalescedRefresh(task, { maxPauseMs: 750 });
    await refresh();
    const started = Date.now();
    await refresh();
    expect(Date.now() - started).toBeLessThan(50);
    expect(task).toHaveBeenCalledTimes(2);
  });

  it("merges a notification burst and still reads changes arriving mid-flight", async () => {
    const finish: Array<() => void> = [];
    let source = 0;
    let displayed = -1;
    const task = vi.fn(() => {
      const snapshot = source;
      return new Promise<void>(resolve => finish.push(() => { displayed = snapshot; resolve(); }));
    });
    const refresh = createCoalescedRefresh(task);
    const initial = refresh();
    await Promise.resolve();
    expect(task).toHaveBeenCalledTimes(1);

    source = 1;
    const burst = Array.from({ length: 60 }, () => refresh());
    expect(task).toHaveBeenCalledTimes(1);
    finish.shift()!();
    await Promise.resolve();
    expect(task).toHaveBeenCalledTimes(2);
    expect(displayed).toBe(0);
    finish.shift()!();
    await Promise.all([initial, ...burst]);
    expect(displayed).toBe(1);
    expect(task).toHaveBeenCalledTimes(2);
  });

  it("can refresh again after a failure without retrying forever", async () => {
    const failure = new Error("disconnected");
    const task = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined);
    const refresh = createCoalescedRefresh(task);
    await expect(refresh()).rejects.toBe(failure);
    await expect(refresh()).resolves.toBeUndefined();
    expect(task).toHaveBeenCalledTimes(2);
  });

  it("drains notifications received during a failed read", async () => {
    let rejectFirst!: (error: Error) => void;
    let displayed = "stale";
    const task = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(async () => { displayed = "fresh"; });
    const refresh = createCoalescedRefresh(task);
    const initial = refresh();
    await Promise.resolve();
    const pending = Array.from({ length: 60 }, () => refresh());
    expect(task).toHaveBeenCalledTimes(1);

    const settled = Promise.allSettled([initial, ...pending]);
    rejectFirst(new Error("disconnected"));
    const results = await settled;
    expect(task).toHaveBeenCalledTimes(2);
    expect(displayed).toBe("fresh");
    expect(results.every(result => result.status === "fulfilled")).toBe(true);
  });

  it("reports the last failure after draining pending notifications, then stops", async () => {
    let rejectFirst!: (error: Error) => void;
    const lastFailure = new Error("still disconnected");
    const task = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectFirst = reject; }))
      .mockRejectedValueOnce(lastFailure)
      .mockResolvedValue(undefined);
    const refresh = createCoalescedRefresh(task);
    const initial = refresh();
    await Promise.resolve();
    const pending = refresh();
    const settled = Promise.allSettled([initial, pending]);
    rejectFirst(new Error("first disconnect"));
    expect(await settled).toEqual([
      { status: "rejected", reason: lastFailure },
      { status: "rejected", reason: lastFailure },
    ]);
    expect(task).toHaveBeenCalledTimes(2);
    await expect(refresh()).resolves.toBeUndefined();
    expect(task).toHaveBeenCalledTimes(3);
  });

  it("carries a with-config request through a burst of sessions-only hints", async () => {
    const finish: Array<() => void> = [];
    const seen: boolean[] = [];
    const task = vi.fn((withConfig: boolean) => {
      seen.push(withConfig);
      return new Promise<void>(resolve => finish.push(resolve));
    });
    const refresh = createCoalescedRefresh<boolean>(task, {
      merge: (pending, incoming) => Boolean(pending || incoming),
    });

    const first = refresh(false);
    await Promise.resolve();
    expect(seen).toEqual([false]);

    // A config save lands mid-flight, followed by several sessions-only hints.
    const burst = [refresh(false), refresh(true), refresh(false), refresh(false)];
    finish.shift()!();
    await Promise.resolve();
    expect(seen).toEqual([false, true]);
    finish.shift()!();
    await Promise.all([first, ...burst]);

    // The next sessions-only hint after the burst no longer carries config.
    const after = refresh(false);
    await Promise.resolve();
    expect(seen).toEqual([false, true, false]);
    finish.shift()!();
    await after;
  });

  it("preserves a failed with-config request when a sessions-only hint triggers the follow-up", async () => {
    let rejectFirst!: (error: Error) => void;
    const seen: boolean[] = [];
    const task = vi.fn()
      .mockImplementationOnce((withConfig: boolean) => {
        seen.push(withConfig);
        return new Promise<void>((_, reject) => { rejectFirst = reject; });
      })
      .mockImplementationOnce(async (withConfig: boolean) => { seen.push(withConfig); });
    const refresh = createCoalescedRefresh<boolean>(task, {
      merge: (pending, incoming) => Boolean(pending || incoming),
    });

    const first = refresh(true);
    await Promise.resolve();
    const followUp = refresh(false);
    rejectFirst(new Error("transient"));
    await Promise.all([first, followUp]);
    expect(seen).toEqual([true, true]);
  });
});

describe("startSerialPoll", () => {
  it("never overlaps a slow poll with the next interval", async () => {
    let resolveCurrent: (() => void) | undefined;
    let active = 0;
    let peakActive = 0;
    const task = vi.fn(() => new Promise<void>(resolve => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      resolveCurrent = () => { active -= 1; resolve(); };
    }));
    const scheduled: Array<() => void> = [];
    const stop = startSerialPoll(task, 3_000, callback => {
      scheduled.push(callback);
      return scheduled.length as unknown as ReturnType<typeof setTimeout>;
    }, () => undefined);

    expect(task).toHaveBeenCalledTimes(1);
    expect(scheduled).toHaveLength(0);
    await Promise.resolve();
    expect(scheduled).toHaveLength(0);

    resolveCurrent?.();
    await Promise.resolve();
    expect(scheduled).toHaveLength(1);
    scheduled.shift()?.();
    expect(task).toHaveBeenCalledTimes(2);
    expect(peakActive).toBe(1);
    stop();
    resolveCurrent?.();
  });

  it("stops scheduling after cleanup while a poll is in flight", async () => {
    let resolveCurrent: (() => void) | undefined;
    const task = () => new Promise<void>(resolve => { resolveCurrent = resolve; });
    const schedule = vi.fn(() => 1 as unknown as ReturnType<typeof setTimeout>);
    const stop = startSerialPoll(task, 5_000, schedule, () => undefined);

    stop();
    resolveCurrent?.();
    await Promise.resolve();
    expect(schedule).not.toHaveBeenCalled();
  });

  it("keeps polling after a transient task failure", async () => {
    const scheduled: Array<() => void> = [];
    const task = vi.fn().mockRejectedValueOnce(new Error("temporary")).mockResolvedValue(undefined);
    const stop = startSerialPoll(task, 3_000, callback => {
      scheduled.push(callback);
      return scheduled.length as unknown as ReturnType<typeof setTimeout>;
    }, () => undefined);

    await Promise.resolve();
    await Promise.resolve();
    expect(scheduled).toHaveLength(1);
    scheduled.shift()?.();
    await Promise.resolve();
    expect(task).toHaveBeenCalledTimes(2);
    stop();
  });

  it("slows down while hidden, catches up once on visible or focus, and never overlaps", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      const docListeners = new Map<string, Set<() => void>>();
      const winListeners = new Map<string, Set<() => void>>();
      let visibilityState: DocumentVisibilityState = "visible";
      const doc = {
        get visibilityState() { return visibilityState; },
        addEventListener: (type: string, fn: () => void) => {
          if (!docListeners.has(type)) docListeners.set(type, new Set());
          docListeners.get(type)!.add(fn);
        },
        removeEventListener: (type: string, fn: () => void) => {
          docListeners.get(type)?.delete(fn);
        },
      };
      const win = {
        addEventListener: (type: string, fn: () => void) => {
          if (!winListeners.has(type)) winListeners.set(type, new Set());
          winListeners.get(type)!.add(fn);
        },
        removeEventListener: (type: string, fn: () => void) => {
          winListeners.get(type)?.delete(fn);
        },
      };
      const setVisibility = (next: DocumentVisibilityState) => {
        visibilityState = next;
        for (const fn of docListeners.get("visibilitychange") ?? []) fn();
      };
      const fireFocus = () => {
        for (const fn of winListeners.get("focus") ?? []) fn();
      };

      let externalWake: (() => void) | undefined;
      let active = 0;
      let peakActive = 0;
      let holdNext: (() => void) | undefined;
      let shouldHold = false;
      const task = vi.fn(() => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        if (!shouldHold) {
          active -= 1;
          return Promise.resolve();
        }
        return new Promise<void>(resolve => {
          holdNext = () => {
            active -= 1;
            resolve();
          };
        });
      });

      const stop = startSerialPoll(task, 3_000, {
        hiddenIntervalMs: 15_000,
        wakeOnFocus: true,
        onWake: wake => { externalWake = wake; return () => { externalWake = undefined; }; },
        doc,
        win,
      });

      // Immediate first poll while visible.
      await vi.advanceTimersByTimeAsync(0);
      expect(task).toHaveBeenCalledTimes(1);

      // Visible cadence: 3 s.
      await vi.advanceTimersByTimeAsync(3_000);
      expect(task).toHaveBeenCalledTimes(2);

      // Hide window mid-interval: backs off to 15 s immediately.
      await vi.advanceTimersByTimeAsync(1_000);
      setVisibility("hidden");
      await vi.advanceTimersByTimeAsync(14_999);
      expect(task).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(task).toHaveBeenCalledTimes(3);

      // Become visible + immediate focus: exactly one catch-up poll.
      await vi.advanceTimersByTimeAsync(2_000);
      setVisibility("visible");
      await vi.advanceTimersByTimeAsync(10);
      fireFocus();
      await vi.advanceTimersByTimeAsync(0);
      expect(task).toHaveBeenCalledTimes(4);

      // Later window focus after dedupe window wakes immediately.
      await vi.advanceTimersByTimeAsync(1_000);
      fireFocus();
      await vi.advanceTimersByTimeAsync(0);
      expect(task).toHaveBeenCalledTimes(5);

      // Wake arriving while a poll is in flight never overlaps; runs once on settle.
      shouldHold = true;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(task).toHaveBeenCalledTimes(6);
      expect(active).toBe(1);
      externalWake?.();
      fireFocus();
      await vi.advanceTimersByTimeAsync(500);
      expect(task).toHaveBeenCalledTimes(6);
      shouldHold = false;
      holdNext?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(task).toHaveBeenCalledTimes(7);
      expect(peakActive).toBe(1);

      // Cancellation removes listeners and stops further runs.
      stop();
      setVisibility("hidden");
      setVisibility("visible");
      fireFocus();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(task).toHaveBeenCalledTimes(7);
      expect(docListeners.get("visibilitychange")?.size ?? 0).toBe(0);
      expect(winListeners.get("focus")?.size ?? 0).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("subscribeWindowWake", () => {
  it("ignores focus while hidden and deduplicates visibilitychange + focus", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const docListeners = new Set<() => void>();
      const winListeners = new Set<() => void>();
      let visibilityState: DocumentVisibilityState = "hidden";
      const doc = {
        get visibilityState() { return visibilityState; },
        addEventListener: (_: string, fn: () => void) => { docListeners.add(fn); },
        removeEventListener: (_: string, fn: () => void) => { docListeners.delete(fn); },
      };
      const win = {
        addEventListener: (_: string, fn: () => void) => { winListeners.add(fn); },
        removeEventListener: (_: string, fn: () => void) => { winListeners.delete(fn); },
      };
      const onWake = vi.fn();
      const off = subscribeWindowWake(onWake, { doc, win });

      for (const fn of winListeners) fn();
      expect(onWake).not.toHaveBeenCalled();

      visibilityState = "visible";
      for (const fn of docListeners) fn();
      vi.advanceTimersByTime(50);
      for (const fn of winListeners) fn();
      expect(onWake).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(300);
      for (const fn of winListeners) fn();
      expect(onWake).toHaveBeenCalledTimes(2);

      off();
      expect(docListeners.size).toBe(0);
      expect(winListeners.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
