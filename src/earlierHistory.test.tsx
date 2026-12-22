// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "./api";
import { selectActiveBranch } from "./conversation";
import { EARLIER_PAGE_ENTRIES, earlierAnchor, mergeEntries, useEarlierHistory, type EarlierHistory } from "./earlierHistory";
import { READING_FROM, chatViewState } from "./chatViewState";
import { HistoryCursors, RETAINED_HISTORY_ENTRIES } from "./sessionHistory";
import type { EarlierEntries, SessionEntry } from "./types";

const chain = (sessionId: string, count: number): SessionEntry[] => Array.from({ length: count }, (_, index) => ({
  id: `${sessionId}-${index}`, sessionId, parentEntryId: index === 0 ? null : `${sessionId}-${index - 1}`, sequence: index + 1,
  semanticSchemaVersion: 2, kind: "assistant.message", payload: { text: `Message ${index}` }, providerEventId: null,
  contextVisibility: "eligible", tokenEstimate: null, createdAt: "now",
}));

/** What the daemon would answer for a chat whose whole branch is `all`. */
function pageOf(all: readonly SessionEntry[], beforeEntryId: string, limit = EARLIER_PAGE_ENTRIES): EarlierEntries {
  const index = all.findIndex(entry => entry.id === beforeEntryId);
  const entries = index <= 0 ? [] : all.slice(Math.max(0, index - limit), index);
  return { entries, hasMore: !!entries[0]?.parentEntryId, trimmedPayloads: 0 };
}

const seen: { current?: EarlierHistory } = {};
function Probe({ sessionId, entries, leaf, ready = true, cursors }: { sessionId?: string; entries?: SessionEntry[]; leaf?: string | null; ready?: boolean; cursors?: HistoryCursors }) {
  const value = useEarlierHistory(sessionId, entries, leaf, ready, cursors);
  useEffect(() => { seen.current = value; });
  return null;
}
const latest = new Proxy({} as EarlierHistory, { get: (_target, key) => seen.current![key as keyof EarlierHistory] });

async function mount(props: Parameters<typeof Probe>[0]) {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe {...props}/>));
  return {
    update: (next: Parameters<typeof Probe>[0]) => act(async () => root.render(<Probe {...next}/>)),
    unmount: () => act(async () => root.unmount()),
  };
}

const load = () => act(async () => { latest.load(); await Promise.resolve(); });
/** A load whose reply takes a few more turns of the microtask queue. */
const loadAndSettle = async () => { await load(); await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const branchLength = (leaf: string) => selectActiveBranch(latest.entries ?? [], leaf).length;

afterEach(() => { vi.restoreAllMocks(); });

/** Asks from a child's effect, once, when a page becomes available: what the
 * transcript does in a chat too short to scroll. */
function AsksOnce({ load }: { load?: () => void }) {
  useEffect(() => { load?.(); }, [load]);
  return null;
}
function ShortChat({ entries, leaf }: { entries?: SessionEntry[]; leaf: string }) {
  const value = useEarlierHistory("s", entries, leaf, !!entries);
  return <AsksOnce load={value.available && !value.loading ? value.load : undefined}/>;
}

it("pages in what is above on the commit that finds it, with nothing asking twice", async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const all = chain("s", 10);
  const read = vi.spyOn(bridgeApi, "earlierEntries").mockImplementation(async (_id, before) => pageOf(all, before));
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<ShortChat leaf="s-9"/>));
  expect(read).not.toHaveBeenCalled();
  await act(async () => root.render(<ShortChat entries={all.slice(4)} leaf="s-9"/>));
  expect(read.mock.calls.map(([id, before]) => [id, before])).toEqual([["s", "s-4"]]);
  await act(async () => root.unmount());
});

describe("mergeEntries", () => {
  it("orders by sequence and keeps the incoming copy of an entry held twice", () => {
    const [a, b, c] = chain("s", 3);
    const fresher = { ...b!, payload: { text: "fresher" } };
    expect(mergeEntries([c!, b!], [fresher, a!]).map(entry => [entry.id, entry.payload.text])).toEqual([
      ["s-0", "Message 0"], ["s-1", "fresher"], ["s-2", "Message 2"],
    ]);
  });
});

describe("earlierAnchor", () => {
  const all = chain("s", 10);
  it("is the oldest entry the branch reaches when its parent is not held", () => {
    expect(earlierAnchor(all.slice(4), "s-9")).toBe("s-4");
  });
  it("is nothing once the branch reaches its root", () => {
    expect(earlierAnchor(all, "s-9")).toBeNull();
  });
  it("is nothing without a branch to walk", () => {
    expect(earlierAnchor(undefined, "s-9")).toBeNull();
    expect(earlierAnchor(all, null)).toBeNull();
    expect(earlierAnchor(all, "missing")).toBeNull();
  });
  it("follows the active branch, not the oldest entry held", () => {
    // A sibling branch reaching further back is not this branch's history.
    const sibling = { ...all[2]!, id: "sib", parentEntryId: "s-1", sequence: 20 };
    expect(earlierAnchor([...all.slice(1, 3), sibling, ...all.slice(5)], "s-9")).toBe("s-5");
  });
  it("stops on a parent cycle instead of spinning", () => {
    const a = { ...all[0]!, id: "a", parentEntryId: "b" };
    const b = { ...all[1]!, id: "b", parentEntryId: "a" };
    expect(earlierAnchor([a, b], "b")).toBeNull();
  });
});

describe("useEarlierHistory", () => {
  const all = chain("s", 1000);
  const window = all.slice(-300);

  it("passes the window through untouched until a page is held", async () => {
    const probe = await mount({ sessionId: "s", entries: window, leaf: "s-999" });
    expect(latest.entries).toBe(window);
    expect(latest.available).toBe(true);
    await probe.unmount();
  });

  it("offers nothing while the chat is still on its first page", async () => {
    const probe = await mount({ sessionId: "s", entries: window.slice(-50), leaf: "s-999", ready: false });
    expect(latest.available).toBe(false);
    await probe.unmount();
  });

  it("offers nothing for a chat whose whole branch is held", async () => {
    const probe = await mount({ sessionId: "s", entries: all.slice(0, 20), leaf: "s-19" });
    expect(latest.available).toBe(false);
    await probe.unmount();
  });

  it("pages back from the oldest held entry until the root", async () => {
    const fetch = vi.spyOn(bridgeApi, "earlierEntries").mockImplementation(async (_sessionId, before, limit) => pageOf(all, before, limit));
    const probe = await mount({ sessionId: "s", entries: window, leaf: "s-999" });
    await load();
    expect(fetch).toHaveBeenLastCalledWith("s", "s-700", EARLIER_PAGE_ENTRIES);
    expect(latest.entries).toHaveLength(700);
    expect(latest.loading).toBe(false);
    expect(latest.available).toBe(true);
    await load();
    expect(fetch).toHaveBeenLastCalledWith("s", "s-300", EARLIER_PAGE_ENTRIES);
    expect(latest.entries).toHaveLength(1000);
    expect(branchLength("s-999")).toBe(1000);
    expect(latest.available).toBe(false);
    await load();
    expect(fetch).toHaveBeenCalledTimes(2);
    await probe.unmount();
  });

  it("asks once however many times the reader nears the top while a page is out", async () => {
    let answer: (page: EarlierEntries) => void = () => undefined;
    const fetch = vi.spyOn(bridgeApi, "earlierEntries").mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    const probe = await mount({ sessionId: "s", entries: window, leaf: "s-999" });
    await load();
    expect(latest.loading).toBe(true);
    await load();
    await load();
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => { answer(pageOf(all, "s-700")); });
    expect(latest.loading).toBe(false);
    expect(latest.entries).toHaveLength(700);
    await probe.unmount();
  });

  it("keeps the branch whole while the live window slides past the pages held", async () => {
    const live = chain("s", 2000);
    vi.spyOn(bridgeApi, "earlierEntries").mockImplementation(async (_sessionId, before, limit) => pageOf(live, before, limit));
    const probe = await mount({ sessionId: "s", entries: live.slice(700, 1000), leaf: "s-999" });
    await load();
    expect(branchLength("s-999")).toBe(700);
    // The chat keeps running: each poll's window is the newest 300 entries.
    for (const end of [1100, 1250, 1400, 1600]) {
      await probe.update({ sessionId: "s", entries: live.slice(end - 300, end), leaf: `s-${end - 1}` });
      expect(branchLength(`s-${end - 1}`)).toBe(end - 300);
    }
    await probe.unmount();
  });

  it("holds a bounded history after a page is loaded while the reader follows the newest", async () => {
    const live = chain("s", 6000);
    vi.spyOn(bridgeApi, "earlierEntries").mockImplementation(async (_sessionId, before, limit) => pageOf(live, before, limit));
    const probe = await mount({ sessionId: "s", entries: live.slice(700, 1000), leaf: "s-999" });
    await load();
    expect(branchLength("s-999")).toBe(700);
    // A hundred polls of a chat growing by 40 entries each: the pages held
    // used to keep every one of them.
    let end = 1000;
    for (let poll = 0; poll < 100; poll += 1) {
      end += 40;
      await probe.update({ sessionId: "s", entries: live.slice(end - 300, end), leaf: `s-${end - 1}` });
    }
    expect(latest.entries).toHaveLength(RETAINED_HISTORY_ENTRIES);
    expect(latest.entries!.at(-1)!.id).toBe(`s-${end - 1}`);
    expect(branchLength(`s-${end - 1}`)).toBe(RETAINED_HISTORY_ENTRIES);
    // Nothing is lost for good: the oldest held entry pages back again.
    expect(latest.available).toBe(true);
    await probe.unmount();
  });

  it("keeps the rows a reader scrolled back to, and bounds them once the reader comes down", async () => {
    const live = chain("s", 6000);
    vi.spyOn(bridgeApi, "earlierEntries").mockImplementation(async (_sessionId, before, limit) => pageOf(live, before, limit));
    const probe = await mount({ sessionId: "s", entries: live.slice(700, 1000), leaf: "s-999" });
    await load();
    // The reader is on entry 450, in the page they loaded.
    chatViewState.set("s", READING_FROM, "s-450");
    let end = 1000;
    for (let poll = 0; poll < 50; poll += 1) {
      end += 40;
      await probe.update({ sessionId: "s", entries: live.slice(end - 300, end), leaf: `s-${end - 1}` });
    }
    // Everything from a little above their row stays, so their screen never
    // loses a row, and the branch never has a gap.
    expect(latest.entries![0]!.id).toBe("s-300");
    expect(branchLength(`s-${end - 1}`)).toBe(end - 300);
    // Back at the newest message: the next poll trims to the bound.
    chatViewState.set("s", READING_FROM, undefined);
    end += 40;
    await probe.update({ sessionId: "s", entries: live.slice(end - 300, end), leaf: `s-${end - 1}` });
    expect(latest.entries).toHaveLength(RETAINED_HISTORY_ENTRIES);
    expect(latest.entries!.at(-1)!.id).toBe(`s-${end - 1}`);
    await probe.unmount();
  });

  it("stops at an empty page, even when the oldest entry still names a parent", async () => {
    const fetch = vi.spyOn(bridgeApi, "earlierEntries").mockResolvedValue({ entries: [], hasMore: false, trimmedPayloads: 0 });
    const probe = await mount({ sessionId: "s", entries: window, leaf: "s-999" });
    await load();
    expect(latest.available).toBe(false);
    await load();
    expect(fetch).toHaveBeenCalledTimes(1);
    await probe.unmount();
  });

  it("says a page failed and tries again only when asked", async () => {
    const fetch = vi.spyOn(bridgeApi, "earlierEntries").mockRejectedValueOnce(new Error("socket closed"))
      .mockImplementation(async (_sessionId, before, limit) => pageOf(all, before, limit));
    const probe = await mount({ sessionId: "s", entries: window, leaf: "s-999" });
    await load();
    expect(latest.failed).toBe(true);
    expect(latest.loading).toBe(false);
    expect(latest.available).toBe(true);
    await load();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(latest.failed).toBe(false);
    expect(latest.entries).toHaveLength(700);
    await probe.unmount();
  });

  it("drops a page for a chat the reader has left", async () => {
    let answer: (page: EarlierEntries) => void = () => undefined;
    vi.spyOn(bridgeApi, "earlierEntries").mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    const other = chain("t", 10);
    const probe = await mount({ sessionId: "s", entries: window, leaf: "s-999" });
    await load();
    await probe.update({ sessionId: "t", entries: other, leaf: "t-9" });
    await act(async () => { answer(pageOf(all, "s-700")); });
    expect(latest.entries).toBe(other);
    expect(latest.loading).toBe(false);
    // Coming back starts from the snapshot again, not from a page fetched for it while away.
    await probe.update({ sessionId: "s", entries: window, leaf: "s-999" });
    expect(latest.entries).toBe(window);
    await probe.unmount();
  });

  it("never folds another chat's window into the pages held", async () => {
    vi.spyOn(bridgeApi, "earlierEntries").mockImplementation(async (_sessionId, before, limit) => pageOf(all, before, limit));
    const probe = await mount({ sessionId: "s", entries: window, leaf: "s-999" });
    await load();
    // The session swaps a commit before its forest does.
    await probe.update({ sessionId: "s", entries: chain("t", 10), leaf: "t-9" });
    expect(latest.entries?.every(entry => entry.sessionId === "s")).toBe(true);
    await probe.unmount();
  });

  it("pages back by the cursor a history page brought, and by entry id once it is refused", async () => {
    const all = chain("s", 1000);
    const cursors = new HistoryCursors();
    cursors.remember("s", { entries: all.slice(700), olderCursor: "c-700" });
    const history = vi.spyOn(bridgeApi, "sessionHistory").mockImplementation(async (_sessionId, options = {}) => {
      if (options.cursor !== "c-700") throw new Error("history cursor is not one this daemon issued");
      return { sessionId: "s", head: null, revision: "r", entries: all.slice(300, 700), olderCursor: "c-300", trimmedPayloads: 0 };
    });
    const earlier = vi.spyOn(bridgeApi, "earlierEntries").mockImplementation(async (_sessionId, before, limit) => pageOf(all, before, limit));
    const probe = await mount({ sessionId: "s", entries: all.slice(700), leaf: "s-999", cursors });
    await loadAndSettle();
    expect(history).toHaveBeenCalledWith("s", expect.objectContaining({ cursor: "c-700" }));
    expect(branchLength("s-999")).toBe(700);
    expect(cursors.get("s", "s-300")).toBe("c-300");
    // The daemon refuses the next cursor (the chat was rewound elsewhere).
    history.mockRejectedValueOnce(new Error("history cursor names an entry this chat does not have"));
    await loadAndSettle();
    expect(latest.failed).toBe(true);
    expect(cursors.get("s", "s-300")).toBeUndefined();
    await loadAndSettle();
    expect(earlier).toHaveBeenCalledWith("s", "s-300", EARLIER_PAGE_ENTRIES);
    expect(branchLength("s-999")).toBe(1000);
    await probe.unmount();
  });

  it("starts over from a window that does not join the pages held, never leaving a gap", async () => {
    const live = chain("s", 3000);
    vi.spyOn(bridgeApi, "earlierEntries").mockImplementation(async (_sessionId, before, limit) => pageOf(live, before, limit));
    const probe = await mount({ sessionId: "s", entries: live.slice(700, 1000), leaf: "s-999" });
    await loadAndSettle();
    expect(branchLength("s-999")).toBe(700);
    // The chat ran far past what was held while the reader was elsewhere.
    await probe.update({ sessionId: "s", entries: live.slice(2700), leaf: "s-2999" });
    expect(latest.entries?.map(entry => entry.sequence)).toEqual(live.slice(2700).map(entry => entry.sequence));
    expect(latest.available).toBe(true);
    await probe.unmount();
  });
});
