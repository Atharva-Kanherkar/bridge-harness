// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import { PREFETCH_INTENT_MS } from "./components/BridgeSidebar";
import type { BridgeState, Session, SessionEntry, SessionForestSnapshot, SessionHistoryPage } from "./types";

let container: HTMLDivElement;
let root: Root;
const chat = (id: string): Session => ({
  id, harness: "claude", kind: "chat", label: id, title: id,
  status: "ready", metricSource: "provider", restorationMode: "fresh",
  continuationFidelity: "native",
});

/** Entries `from..=to` of a single-chain chat whose active branch is `total` long. */
function forest(sessionId: string, from: number, to: number, total: number): SessionForestSnapshot {
  const entries: SessionEntry[] = [];
  for (let sequence = from; sequence <= to; sequence += 1) {
    entries.push({
      id: `${sessionId}-${sequence}`, sessionId, parentEntryId: sequence > 1 ? `${sessionId}-${sequence - 1}` : null,
      sequence, semanticSchemaVersion: 1, kind: sequence % 2 ? "user.message" : "assistant.message",
      payload: { text: `${sessionId} message ${sequence}` }, providerEventId: null,
      contextVisibility: "eligible", tokenEstimate: null, createdAt: "2026-11-14T00:00:00Z",
    } as SessionEntry);
  }
  const last = entries[entries.length - 1];
  return {
    sessionId, entries, activeProcessEntries: [],
    head: { sessionId, activeEntryId: last.id, nativeProviderSessionId: null, restorationMode: "fresh", resumeEligibility: "fresh", latestCheckpointEntryId: null, updatedAt: "now" },
    leaves: [last], workerLeases: [], workerRuntimes: [], workerQueue: [], usage: [], reasons: [],
    policyLimits: { maxWorkersPerTurn: 3, maxStrongWorkersPerTurn: 1, maxCapabilityUnitsPerTurn: 24 },
    repositoryDivergence: { status: "unknown", selectedState: null, currentState: { status: "unavailable" } },
    completion: null,
    entryWindow: { returned: entries.length, total, trimmedPayloads: 0 },
  } as SessionForestSnapshot;
}

/** A 2,000-event chat. History pages are cut from its newest end; the
 * details read (`limit: 1`) carries its newest entry. */
const TOTAL = 2000;
let forestCalls: Array<[string, number | undefined]>;
let historyCalls: Array<[string, string | undefined]>;
/** Held details reads (the ones that wait on Git), released by the test. */
let heldDetails: Array<() => void>;
let holdDetails: boolean;
/** Held history reads by chat, released by the test. */
let heldHistory: Map<string, Array<(error?: Error) => void>>;
let holdHistory: Set<string>;
let failHistory: Set<string>;
/** Chats whose daemon has no history pages, and chats whose snapshot fails too. */
let noHistory: Set<string>;
let failForest: Set<string>;
/** How long every chat's active branch is now; a test grows it. */
let total: number;

function historyPage(id: string, cursor: string | undefined, maxEntries = 300): SessionHistoryPage {
  const before = cursor ? Number(cursor.slice(2)) : total + 1;
  const from = Math.max(1, before - maxEntries);
  const page = forest(id, from, before - 1, total);
  return { sessionId: id, head: forest(id, 1, total, total).head, revision: `r-${id}`, entries: page.entries, olderCursor: from > 1 ? `c-${from}` : null, trimmedPayloads: 0 };
}

async function settle(ms = 20) {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
}

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key), clear: () => store.clear(),
    },
  });
  const state: BridgeState = { projects: [], workspaces: [], sessions: [chat("Alpha"), chat("Beta")], events: [] };
  vi.spyOn(bridgeApi, "state").mockImplementation(async () => state);
  vi.spyOn(bridgeApi, "sessionForestDigests").mockImplementation(async id => ({ digest: `digest-${id}-${total}`, historyDigest: `history-${id}-${total}` }));
  vi.spyOn(bridgeApi, "pendingWorkerAdoptions").mockResolvedValue([]);
  forestCalls = [];
  historyCalls = [];
  heldDetails = [];
  holdDetails = false;
  heldHistory = new Map();
  holdHistory = new Set();
  failHistory = new Set();
  noHistory = new Set();
  failForest = new Set();
  total = TOTAL;
  vi.spyOn(bridgeApi, "sessionForest").mockImplementation((id, options = {}) => {
    forestCalls.push([id, options.limit]);
    if (failForest.has(id)) return Promise.reject(new Error("database is locked"));
    const value = forest(id, total - (options.limit ?? 900) + 1, total, total);
    if (!holdDetails) return Promise.resolve(value);
    // Git on this chat's repository is stuck until the test lets it go.
    return new Promise(resolve => { heldDetails.push(() => resolve(value)); });
  });
  vi.spyOn(bridgeApi, "sessionHistory").mockImplementation((id, options = {}) => {
    historyCalls.push([id, options.cursor]);
    if (noHistory.has(id)) return Promise.reject(new Error("Method not found: sessions/get_session_history"));
    if (failHistory.has(id)) { failHistory.delete(id); return Promise.reject(new Error("database is locked")); }
    const page = historyPage(id, options.cursor, options.maxEntries);
    if (!holdHistory.has(id)) return Promise.resolve(page);
    return new Promise((resolve, reject) => {
      heldHistory.set(id, [...heldHistory.get(id) ?? [], error => error ? reject(error) : resolve(page)]);
    });
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<App />));
  await settle();
  const recommended = [...container.querySelectorAll("button")].find(button => button.textContent === "Use recommended defaults");
  if (recommended) { await act(async () => recommended.click()); await settle(); }
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const row = (name: string) => [...container.querySelectorAll<HTMLButtonElement>("button[data-tip]")].find(button => (button.dataset.tip ?? "").startsWith(`${name} —`));
const windowNotice = () => [...container.querySelectorAll('[role="status"]')].find(node => node.textContent?.includes("Showing the most recent"));
const skeleton = () => container.querySelector('[aria-label="Loading conversation"]');
/** Reads of a chat's newest page, not the older pages scrolled back for. */
const newestReads = (id: string) => historyCalls.filter(([chat, cursor]) => chat === id && cursor === undefined).length;
const release = async (id: string, error?: Error) => {
  const waiting = heldHistory.get(id) ?? [];
  heldHistory.delete(id);
  await act(async () => waiting.forEach(finish => finish(error)));
  await settle();
};

it("paints a chat's newest turns from its history while its details still wait on Git", async () => {
  holdDetails = true;
  expect(row("Alpha")).toBeTruthy();
  await act(async () => row("Alpha")!.click());
  await settle();
  // History is the paint: it went out at once and nothing waited on the
  // digest, the details read or adoptions.
  expect(historyCalls.filter(([id]) => id === "Alpha")).toEqual([["Alpha", undefined]]);
  expect(container.textContent).toContain(`Alpha message ${TOTAL}`);
  expect(skeleton()).toBeNull();
  expect(windowNotice()).toBeUndefined();
  // The details read is out, behind the digest, asking for one entry.
  expect(forestCalls.filter(([id]) => id === "Alpha")).toEqual([["Alpha", 1]]);

  await act(async () => heldDetails.forEach(resolve => resolve()));
  await settle();
  expect(container.textContent).toContain(`Alpha message ${TOTAL}`);
  // The full snapshot is never read on the open path.
  expect(forestCalls.some(([id, limit]) => id === "Alpha" && limit === undefined)).toBe(false);
});

it("scrolls a long chat back through its history, a page at a time by cursor, to its first message", async () => {
  vi.spyOn(bridgeApi, "earlierEntries").mockRejectedValue(new Error("history pages carry cursors"));
  await act(async () => row("Alpha")!.click());
  await settle();
  const first = () => container.querySelector('[data-entry-id="Alpha-1"]');
  const placeholder = () => container.querySelector('[aria-label="Loading earlier messages"]');
  for (let waited = 0; waited < 900 && (!first() || placeholder()); waited += 1) await settle(50);
  // jsdom has no layout, so the reader always measures at the top: each page
  // is asked for once the rows before it are mounted, until the root.
  expect(historyCalls.filter(([id, cursor]) => id === "Alpha" && cursor)).toEqual([
    ["Alpha", "c-1841"], ["Alpha", "c-1441"], ["Alpha", "c-1041"], ["Alpha", "c-641"], ["Alpha", "c-241"],
  ]);
  expect(bridgeApi.earlierEntries).not.toHaveBeenCalled();
  expect(first()).not.toBeNull();
  expect(container.querySelectorAll('[data-entry-id^="Alpha-"]')).toHaveLength(TOTAL);
  expect(placeholder()).toBeNull();
  expect(windowNotice()).toBeUndefined();
}, 60_000);

it("reopens an unchanged chat from the cache on the selecting commit, without reading it again", async () => {
  await act(async () => row("Alpha")!.click());
  await settle();
  // Somewhere else, then back.
  await act(async () => row("Beta")!.click());
  await settle();
  const histories = historyCalls.filter(([id]) => id === "Alpha").length;
  const details = forestCalls.filter(([id]) => id === "Alpha").length;
  holdHistory.add("Alpha");
  await act(async () => row("Alpha")!.click());
  // Painted on the selection commit, before any read resolves: no skeleton,
  // no greeting, and nothing of the chat just left.
  expect(container.textContent).toContain(`Alpha message ${TOTAL}`);
  expect(container.textContent).not.toContain(`Beta message ${TOTAL}`);
  expect(skeleton()).toBeNull();
  await settle();
  // The digest matched the cached one, so neither history nor details were read.
  expect(historyCalls.filter(([id]) => id === "Alpha").length).toBe(histories);
  expect(forestCalls.filter(([id]) => id === "Alpha").length).toBe(details);
  expect(bridgeApi.pendingWorkerAdoptions).toHaveBeenCalledWith("Alpha");
});

it("drops a reply for a chat the reader already left", async () => {
  holdHistory.add("Alpha");
  holdHistory.add("Beta");
  await act(async () => row("Alpha")!.click());
  await settle();
  await act(async () => row("Beta")!.click());
  await settle();
  // Alpha's history lands after the reader moved to Beta: it must not draw.
  await release("Alpha");
  expect(container.textContent).not.toContain(`Alpha message ${TOTAL}`);
  await release("Beta");
  expect(container.textContent).toContain(`Beta message ${TOTAL}`);
  expect(container.textContent).not.toContain(`Alpha message ${TOTAL}`);
  // And back to Alpha: its own read, drawn as soon as it lands.
  await act(async () => row("Alpha")!.click());
  await settle();
  await release("Alpha");
  expect(container.textContent).toContain(`Alpha message ${TOTAL}`);
  expect(container.textContent).not.toContain(`Beta message ${TOTAL}`);
});

it("falls back to the snapshot at once when a history read fails", async () => {
  failHistory.add("Alpha");
  await act(async () => row("Alpha")!.click());
  await settle();
  expect(container.textContent).toContain(`Alpha message ${TOTAL}`);
  expect(skeleton()).toBeNull();
  expect(forestCalls).toContainEqual(["Alpha", 160]);
});

it("opens chats on a daemon from before history pages, from the snapshot", async () => {
  noHistory.add("Alpha");
  await act(async () => row("Alpha")!.click());
  await settle();
  expect(container.textContent).toContain(`Alpha message ${TOTAL}`);
  // The harness's chats are not in the mock daemon, so its settings read
  // raises its own toast; only the transcript's failure panel matters here.
  expect(container.textContent).not.toContain("Couldn't load this conversation");
  // Later polls keep working the same way, with the snapshot as the history.
  total = TOTAL + 2;
  for (let waited = 0; waited < 100 && !container.textContent?.includes(`Alpha message ${total}`); waited += 1) await settle(50);
  expect(container.textContent).toContain(`Alpha message ${total}`);
}, 20_000);

it("says when a chat cannot be loaded instead of leaving the skeleton up, and Try again reads it again", async () => {
  noHistory.add("Alpha");
  failForest.add("Alpha");
  await act(async () => row("Alpha")!.click());
  await settle();
  const alert = () => [...container.querySelectorAll('[role="alert"]')].find(node => node.textContent?.includes("Couldn't load this conversation"));
  expect(alert()).toBeTruthy();
  expect(skeleton()).toBeNull();

  noHistory.delete("Alpha");
  failForest.delete("Alpha");
  const retry = [...alert()!.querySelectorAll("button")].find(button => button.textContent === "Try again")!;
  const histories = historyCalls.filter(([id]) => id === "Alpha").length;
  await act(async () => retry.click());
  await settle();
  // At once, not on the next poll.
  expect(historyCalls.filter(([id]) => id === "Alpha").length).toBe(histories + 1);
  expect(container.textContent).toContain(`Alpha message ${TOTAL}`);
  expect(alert()).toBeUndefined();
});

it("draws a refresh's new turns while its details still wait on Git", async () => {
  await act(async () => row("Alpha")!.click());
  await settle();
  expect(container.textContent).toContain(`Alpha message ${TOTAL}`);
  holdDetails = true;
  total = TOTAL + 2;
  for (let waited = 0; waited < 100 && !container.textContent?.includes(`Alpha message ${total}`); waited += 1) await settle(50);
  expect(container.textContent).toContain(`Alpha message ${total}`);
  // The details read that started with it is still out.
  expect(heldDetails.length).toBeGreaterThan(0);
  await act(async () => heldDetails.forEach(resolve => resolve()));
  await settle();
}, 20_000);

it("warms a chat the pointer rests on from its history, so the click paints from memory", async () => {
  await act(async () => row("Alpha")!.click());
  await settle();
  const beta = row("Beta")!;
  // A pointer passing straight over the row reads nothing.
  await act(async () => { beta.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })); beta.dispatchEvent(new MouseEvent("pointerout", { bubbles: true })); });
  await settle(PREFETCH_INTENT_MS + 30);
  expect(historyCalls.some(([id]) => id === "Beta")).toBe(false);

  // A resting pointer reads the newest turns, and nothing that touches Git.
  await act(async () => { beta.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })); });
  await settle(PREFETCH_INTENT_MS + 30);
  expect(historyCalls.filter(([id]) => id === "Beta")).toEqual([["Beta", undefined]]);
  expect(forestCalls.some(([id]) => id === "Beta")).toBe(false);

  await act(async () => beta.click());
  // On screen at once, from the warmed history.
  expect(container.textContent).toContain(`Beta message ${TOTAL}`);
  expect(skeleton()).toBeNull();
  await settle();
  // The open read its details once, never the full snapshot, and never the
  // history it already held.
  expect(forestCalls.filter(([id]) => id === "Beta")).toEqual([["Beta", 1]]);
  expect(newestReads("Beta")).toBe(1);
});

const pointAt = async (name: string) => {
  await act(async () => { row(name)!.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })); });
  await settle(PREFETCH_INTENT_MS + 30);
};

it("rereads a warmed chat that moved before it was opened", async () => {
  await act(async () => row("Alpha")!.click());
  await settle();
  await pointAt("Beta");
  total = TOTAL + 2;
  await act(async () => row("Beta")!.click());
  await settle();
  expect(container.textContent).toContain(`Beta message ${total}`);
  expect(newestReads("Beta")).toBe(2);
});

it("opens a chat from the read already out for it, rather than a second one", async () => {
  await act(async () => row("Alpha")!.click());
  await settle();
  holdHistory.add("Beta");
  await pointAt("Beta");
  await act(async () => row("Beta")!.click());
  await settle();
  expect(skeleton()).not.toBeNull();
  await release("Beta");
  expect(container.textContent).toContain(`Beta message ${TOTAL}`);
  expect(newestReads("Beta")).toBe(1);
});

it("shows what a chat gained while its warm read was still out, without waiting on Git or the old page", async () => {
  await act(async () => row("Alpha")!.click());
  await settle();
  holdHistory.add("Beta");
  await pointAt("Beta");
  // The held page was cut before these two entries.
  total = TOTAL + 2;
  holdHistory.delete("Beta");
  holdDetails = true;
  await act(async () => row("Beta")!.click());
  await settle();
  expect(container.textContent).toContain(`Beta message ${total}`);
  expect(skeleton()).toBeNull();
  expect(newestReads("Beta")).toBe(2);

  await release("Beta");
  await act(async () => heldDetails.forEach(resolve => resolve()));
  await settle();
  expect(container.textContent).toContain(`Beta message ${total}`);
  expect(newestReads("Beta")).toBe(2);
});

it("reads a chat again when its hover read fails under the click, rather than wait on Git", async () => {
  await act(async () => row("Alpha")!.click());
  await settle();
  holdHistory.add("Beta");
  await pointAt("Beta");
  holdHistory.delete("Beta");
  holdDetails = true;
  await act(async () => row("Beta")!.click());
  await settle();
  expect(skeleton()).not.toBeNull();
  await release("Beta", new Error("database is locked"));
  expect(container.textContent).toContain(`Beta message ${TOTAL}`);
  expect(skeleton()).toBeNull();
  expect(newestReads("Beta")).toBe(2);
  // Only the details read is out, still waiting on Git.
  expect(forestCalls.filter(([id]) => id === "Beta")).toEqual([["Beta", 1]]);
  await act(async () => heldDetails.forEach(resolve => resolve()));
  await settle();
});

it("goes straight to the snapshot when a hover read finds no history method", async () => {
  await act(async () => row("Alpha")!.click());
  await settle();
  holdHistory.add("Beta");
  await pointAt("Beta");
  await act(async () => row("Beta")!.click());
  await settle();
  await release("Beta", new Error("Method not found: sessions/get_session_history"));
  expect(container.textContent).toContain(`Beta message ${TOTAL}`);
  expect(newestReads("Beta")).toBe(1);
  expect(forestCalls).toContainEqual(["Beta", 160]);
});

it("warms a chat without marking it seen or opening it", async () => {
  const seen = vi.spyOn(bridgeApi, "markAttentionSeen");
  await act(async () => row("Alpha")!.click());
  await settle();
  seen.mockClear();
  await pointAt("Beta");
  expect(historyCalls.some(([id]) => id === "Beta")).toBe(true);
  expect(seen).not.toHaveBeenCalled();
  expect(row("Alpha")!.getAttribute("aria-current")).toBe("page");
  expect(row("Beta")!.getAttribute("aria-current")).toBeNull();
});
