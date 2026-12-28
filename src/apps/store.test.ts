// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __snapshotForTests, __statusForTests, badgesOf, COALESCE_MS, enabledApps, enabledPersonal, loadApps, pinsOf, PINS_KEY, resetAppsStore, retryApps, RETRY_DELAYS_MS, sendSetter, subscribeApps } from "./store";
import { emitMockAppsChanged, MOCK_PERSONAL_APP, mockDeletePersonalApp, mockListApps, mockSetAppEnabled, mockSetAppPinned, resetMockApps } from "../appsMock";
import { appsBadge, BUILTIN_APPS } from "./registry";
import { bridgeApi } from "../api";
import type { ListAppsResult } from "../protocol/generated/protocol";

beforeEach(() => { localStorage.clear(); resetMockApps(); resetAppsStore(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); localStorage.clear(); resetMockApps(); resetAppsStore(); });

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe("views over core's list", () => {
  it("reads as a fresh install before the first answer", () => {
    expect(enabledApps(null)).toEqual(BUILTIN_APPS.filter(app => app.id !== "bench"));
    expect(enabledApps(mockListApps().apps)).toEqual(enabledApps(null));
    expect(pinsOf(null)).toEqual([]);
    expect(badgesOf(null)).toEqual({});
  });

  it("drops apps that are off, keeps pin order, and sums the badges core sent", () => {
    mockSetAppEnabled("workflows", false);
    const apps = mockListApps({ workflows: 4, memory: 2, trails: 1 }).apps;
    expect(enabledApps(apps).map(app => app.id)).not.toContain("workflows");
    const badges = badgesOf(apps);
    expect(badges).toEqual({ memory: { count: 2 }, trails: { count: 1 } });
    expect(appsBadge(badges)?.count).toBe("3");
    const pinned = apps.map(app => app.manifest.id === "usage" ? { ...app, pinned: 1 } : app.manifest.id === "notes" ? { ...app, pinned: 0 } : app);
    expect(pinsOf(pinned)).toEqual(["notes", "usage"]);
  });
});

describe("the person's own apps", () => {
  it("share the pins with built-ins, in core's order", () => {
    mockSetAppPinned("notes", true);
    mockSetAppPinned(MOCK_PERSONAL_APP.id, true);
    mockSetAppPinned("usage", true);
    const { apps, personal } = mockListApps();
    expect(pinsOf(apps, personal)).toEqual(["notes", "personal:slack-dm", "usage"]);
    expect(pinsOf(apps), "without the personal list a personal pin is never guessed").toEqual(["notes", "usage"]);
  });

  it("leave the launcher when off or deleted, and their pin goes with them", () => {
    expect(enabledPersonal(mockListApps().personal).map(entry => entry.key)).toEqual(["personal:slack-dm"]);
    mockSetAppPinned(MOCK_PERSONAL_APP.id, true);
    mockSetAppEnabled(MOCK_PERSONAL_APP.id, false);
    const off = mockListApps();
    expect(enabledPersonal(off.personal)).toEqual([]);
    expect(pinsOf(off.apps, off.personal)).toEqual([]);
    mockSetAppEnabled(MOCK_PERSONAL_APP.id, true);
    mockDeletePersonalApp(MOCK_PERSONAL_APP.id);
    expect(mockListApps().personal).toEqual([]);
  });
});

describe("the store", () => {
  it("rereads on apps/changed, once per burst", async () => {
    const list = vi.spyOn(bridgeApi, "listApps");
    const off = subscribeApps(() => undefined);
    await flush();
    expect(list).toHaveBeenCalledTimes(1);
    vi.useFakeTimers();
    emitMockAppsChanged();
    emitMockAppsChanged();
    emitMockAppsChanged();
    vi.advanceTimersByTime(COALESCE_MS);
    vi.useRealTimers();
    await flush();
    expect(list).toHaveBeenCalledTimes(2);
    off();
  });

  it("keeps the newest answer when an older one arrives late", async () => {
    const answers: Array<(value: ListAppsResult) => void> = [];
    vi.spyOn(bridgeApi, "listApps").mockImplementation(() => new Promise(resolve => answers.push(resolve)));
    const off = subscribeApps(() => undefined);
    const older = loadApps();
    const newer = loadApps();
    const offApp = (id: string) => ({ apps: mockListApps().apps.map(app => app.manifest.id === id ? { ...app, enabled: false } : app) });
    answers[answers.length - 1](offApp("usage"));
    await newer;
    answers[answers.length - 2](offApp("notes"));
    await older;
    const seen = enabledApps(__snapshotForTests()).map(app => app.id);
    expect(seen).toContain("notes");
    expect(seen).not.toContain("usage");
    off();
  });

  it("imports slice 1 pins after the first answer", async () => {
    localStorage.setItem(PINS_KEY, JSON.stringify(["pulls"]));
    const off = subscribeApps(() => undefined);
    for (let index = 0; index < 5; index += 1) await flush();
    expect(pinsOf((await bridgeApi.listApps()).apps)).toEqual(["pulls"]);
    expect(localStorage.getItem(PINS_KEY)).toBeNull();
    off();
  });
});

describe("a read that fails", () => {
  const status = () => __statusForTests().status;

  it("is loading before the first answer, and ready after it even when the answer is empty", async () => {
    let answer!: (value: ListAppsResult) => void;
    vi.spyOn(bridgeApi, "listApps").mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    const off = subscribeApps(() => undefined);
    expect(status()).toEqual({ kind: "loading" });
    answer({ apps: [], personal: [] });
    await flush();
    expect(status()).toEqual({ kind: "ready" });
    expect(__snapshotForTests(), "an empty answer is a list, not nothing").toEqual([]);
    off();
  });

  it(`a failed first read is failed, not empty, and retries after ${RETRY_DELAYS_MS.join(", ")} ms, then stops`, async () => {
    vi.useFakeTimers();
    const list = vi.spyOn(bridgeApi, "listApps").mockRejectedValue(new Error("Bridge daemon is unreachable"));
    const off = subscribeApps(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(status()).toEqual({ kind: "failed", message: "Bridge's background service isn't responding. Try again in a moment.", stale: false });
    expect(__snapshotForTests(), "nothing pretends to be loaded").toBeNull();
    expect(list).toHaveBeenCalledTimes(1);
    let calls = 1;
    for (const wait of RETRY_DELAYS_MS) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(list).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      calls += 1;
      expect(list).toHaveBeenCalledTimes(calls);
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(list, "bounded: it stops after the last retry").toHaveBeenCalledTimes(RETRY_DELAYS_MS.length + 1);
    off();
  });

  it("a failed reread keeps the last list and says it is stale", async () => {
    const list = vi.spyOn(bridgeApi, "listApps");
    const off = subscribeApps(() => undefined);
    await flush();
    const shown = __snapshotForTests();
    expect(shown).not.toBeNull();
    list.mockRejectedValueOnce(new Error("database is locked"));
    await loadApps();
    expect(status()).toEqual({ kind: "failed", message: "Bridge is busy saving something else. Try again in a moment.", stale: true });
    expect(__snapshotForTests()).toBe(shown);
    off();
  });

  it("retryApps reads at once, and a success clears the failure and its retries", async () => {
    vi.useFakeTimers();
    const list = vi.spyOn(bridgeApi, "listApps").mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
    const off = subscribeApps(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(status().kind).toBe("failed");
    await retryApps();
    expect(list).toHaveBeenCalledTimes(2);
    expect(status().kind).toBe("failed");
    await retryApps();
    expect(list).toHaveBeenCalledTimes(3);
    expect(status()).toEqual({ kind: "ready" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(list, "no retry left over after a success").toHaveBeenCalledTimes(3);
    off();
  });

  it("an older read failing while a newer one answers changes nothing", async () => {
    const answers: Array<{ resolve: (value: ListAppsResult) => void; reject: (reason: unknown) => void }> = [];
    vi.spyOn(bridgeApi, "listApps").mockImplementation(() => new Promise((resolve, reject) => answers.push({ resolve, reject })));
    const off = subscribeApps(() => undefined);
    const newer = loadApps();
    answers[answers.length - 1].resolve(mockListApps());
    await newer;
    answers[0].reject(new Error("late failure"));
    await flush();
    expect(status()).toEqual({ kind: "ready" });
    off();
  });

  it("apps core could not read reach the store", async () => {
    vi.spyOn(bridgeApi, "listApps").mockResolvedValue({ ...mockListApps(), unreadablePersonal: [{ id: "qa-broken", version: 2 }] });
    const off = subscribeApps(() => undefined);
    await flush();
    expect(__statusForTests().unreadable).toEqual([{ id: "qa-broken", version: 2 }]);
    off();
  });
});

describe("answers settle in the order they were asked", () => {
  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  };
  const pinned = (id: string): ListAppsResult => {
    const list = mockListApps();
    return { ...list, apps: list.apps.map(app => app.manifest.id === id ? { ...app, pinned: 0 } : app) };
  };

  it("an older answer cannot clear a newer failure or cancel its retry", async () => {
    vi.useFakeTimers();
    const list = vi.spyOn(bridgeApi, "listApps");
    list.mockResolvedValueOnce(mockListApps());
    await loadApps();
    expect(__statusForTests().status).toEqual({ kind: "ready" });

    const older = deferred<ListAppsResult>();
    const newer = deferred<ListAppsResult>();
    list.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const first = loadApps();
    const second = loadApps();
    newer.reject(new Error("offline"));
    await second;
    expect(__statusForTests().status).toMatchObject({ kind: "failed", stale: true });

    older.resolve(pinned("notes"));
    await first;
    expect(__statusForTests().status, "the older list arrived after the failure").toMatchObject({ kind: "failed", stale: true });
    expect(pinsOf(__snapshotForTests()), "and did not replace the list").toEqual([]);

    list.mockResolvedValueOnce(pinned("usage"));
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0]);
    expect(list, "the failure's retry still ran").toHaveBeenCalledTimes(4);
    expect(__statusForTests().status).toEqual({ kind: "ready" });
    expect(pinsOf(__snapshotForTests())).toEqual(["usage"]);
  });

  it("an older failure says nothing once a newer read answered", async () => {
    const list = vi.spyOn(bridgeApi, "listApps");
    const older = deferred<ListAppsResult>();
    list.mockReturnValueOnce(older.promise).mockResolvedValueOnce(pinned("notes"));
    const first = loadApps();
    await loadApps();
    older.reject(new Error("offline"));
    await first;
    expect(__statusForTests().status).toEqual({ kind: "ready" });
    expect(pinsOf(__snapshotForTests())).toEqual(["notes"]);
  });

  it("overlapping setters keep the list of the one sent last", async () => {
    const early = deferred<ListAppsResult>();
    const late = deferred<ListAppsResult>();
    const first = sendSetter(() => early.promise);
    const second = sendSetter(() => late.promise);
    late.resolve(pinned("usage"));
    await second;
    early.resolve(pinned("notes"));
    await first;
    expect(pinsOf(__snapshotForTests()), "the earlier setter answered last and was dropped").toEqual(["usage"]);
  });

  it("a setter that fails rejects and leaves the list and its status alone", async () => {
    vi.spyOn(bridgeApi, "listApps").mockResolvedValueOnce(pinned("notes"));
    await loadApps();
    await expect(sendSetter(() => Promise.reject(new Error("refused")))).rejects.toThrow("refused");
    expect(__statusForTests().status).toEqual({ kind: "ready" });
    expect(pinsOf(__snapshotForTests())).toEqual(["notes"]);
  });
});
