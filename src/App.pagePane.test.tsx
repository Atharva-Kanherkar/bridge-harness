// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import { resetChatPagesCache } from "./chatPages";
import { resetAddedPanesCache } from "./dockVisibility";
import { installExternalLinkHandler } from "./externalLinks";
import { mockCreatePage, mockMarkShared, mockNotesAgentWrite, resetMockNotes } from "./notesMock";
import type { AgentArtifactChange, BridgeState, Session, SessionEntry, SessionForestSnapshot } from "./types";

// The note a chat writes, beside it (A15 slice 3): from an agent's write to
// the open pane, in the real App.

vi.mock("@xterm/xterm", () => ({ Terminal: class { options = {}; open() {} loadAddon() {} dispose() {} onData() { return { dispose() {} }; } write() {} writeln() {} } }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));

let width = 1280;
class WideResizeObserver {
  callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) { this.callback = callback; }
  observe() { this.callback([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
  unobserve() {}
  disconnect() {}
}

let container: HTMLDivElement;
let root: Root;
let linked: string;
/** A sharing request for the linked page, left waiting by the chat's reply. */
let asksToShare = false;
const SHARE = "achg_0123456789abcdef0123456789abcdef";
let state: BridgeState;

const chat = (id: string): Session => ({
  id, harness: "claude", kind: "chat", label: id, title: id, activeTurnId: "turn-1",
  status: "ready", metricSource: "provider", restorationMode: "fresh", continuationFidelity: "native",
});

/** One reply that names a note, the way an agent does when it is done. */
function forest(sessionId: string): SessionForestSnapshot {
  const entry = {
    id: `${sessionId}-1`, sessionId, parentEntryId: null, sequence: 1, semanticSchemaVersion: 1, kind: "assistant.message",
    payload: { text: `I wrote [the page](bridge://p/${linked}).` }, providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "2026-12-14T00:00:00Z",
  } as SessionEntry;
  const request = {
    ...entry, id: `${sessionId}-2`, parentEntryId: entry.id, sequence: 2, semanticSchemaVersion: 2, kind: "tool.completed",
    payload: {
      itemId: "share", role: null, status: "completed", title: "notes_publish", text: null,
      data: { type: "tool_use", id: "share", name: "mcp__bridge__notes_publish", input: {}, content: JSON.stringify({ status: "needs_approval", approvalId: SHARE }) },
    },
  } as SessionEntry;
  const entries = asksToShare ? [entry, request] : [entry];
  const leaf = entries[entries.length - 1];
  return {
    sessionId, entries, activeProcessEntries: [],
    head: { sessionId, activeEntryId: leaf.id, nativeProviderSessionId: null, restorationMode: "fresh", resumeEligibility: "fresh", latestCheckpointEntryId: null, updatedAt: "now" },
    leaves: [leaf], workerLeases: [], workerRuntimes: [], workerQueue: [], usage: [], reasons: [],
    policyLimits: { maxWorkersPerTurn: 3, maxStrongWorkersPerTurn: 1, maxCapabilityUnitsPerTurn: 24 },
    repositoryDivergence: { status: "unknown", selectedState: null, currentState: { status: "unavailable" } },
    completion: null, entryWindow: { returned: entries.length, total: entries.length, trimmedPayloads: 0 },
  } as SessionForestSnapshot;
}

const settle = async (ms = 20) => { await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); }); };
const until = async (done: () => boolean) => { for (let tries = 0; tries < 150 && !done(); tries += 1) await settle(); };
const pane = () => container.querySelector("[data-page-pane]");
const title = () => pane()?.querySelector<HTMLTextAreaElement>("textarea[aria-label='Title']")?.value;
const tabs = () => [...container.querySelectorAll("[role='tablist'][aria-label='Dock panes'] [role='tab']")].map(tab => tab.getAttribute("aria-label"));
const activeTab = () => container.querySelector("[aria-label='Dock panes'] [role='tab'][aria-selected='true']")?.getAttribute("aria-label");
const row = (name: string) => [...container.querySelectorAll<HTMLButtonElement>("button[data-tip]")].find(button => (button.dataset.tip ?? "").startsWith(`${name} —`))!;
const agentWrites = async (page: string | null, text: string, by = "Alpha") => {
  let id = "";
  await act(async () => { id = mockNotesAgentWrite(page, text, by).id; });
  await settle();
  return id;
};
const closeDock = async () => { await act(async () => container.querySelector<HTMLButtonElement>("aside[aria-label='Dock'] button[aria-label='Close dock']")!.click()); };

const start = async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", WideResizeObserver);
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value), removeItem: (key: string) => store.delete(key), clear: () => store.clear() },
  });
  resetMockNotes();
  resetChatPagesCache();
  resetAddedPanesCache();
  installExternalLinkHandler();
  linked = mockCreatePage({ title: "Linked page", content: "Named in the chat.\n" }).id;
  state = { projects: [], workspaces: [], sessions: [chat("Alpha"), chat("Beta")], events: [] };
  vi.spyOn(bridgeApi, "state").mockImplementation(async () => state);
  vi.spyOn(bridgeApi, "pendingWorkerAdoptions").mockResolvedValue([]);
  vi.spyOn(bridgeApi, "sessionForestDigest").mockImplementation(async id => `digest-${id}`);
  vi.spyOn(bridgeApi, "sessionForest").mockImplementation(async id => forest(id));
  vi.spyOn(bridgeApi, "sessionHistory").mockImplementation(async id => {
    const full = forest(id);
    return { sessionId: id, head: full.head, revision: `r-${id}`, entries: full.entries, olderCursor: null, trimmedPayloads: 0 };
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<App />));
  await settle();
  const recommended = [...container.querySelectorAll("button")].find(button => button.textContent === "Use recommended defaults");
  if (recommended) { await act(async () => recommended.click()); await settle(); }
  await act(async () => row("Alpha").click());
  await settle();
};

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => { width = 1280; asksToShare = false; });

it("opens the note this chat writes, and stays closed for the rest of the turn once closed", { timeout: 20_000 }, async () => {
  await start();
  expect(tabs()).not.toContain("Page");
  const id = await agentWrites(null, "How caching works\n");
  await until(() => pane() !== null && pane()!.textContent!.includes("How caching works"));
  expect(activeTab()).toBe("Page");
  expect(pane()!.textContent).toContain("How caching works");

  await closeDock();
  await agentWrites(id, "More.\n");
  await settle(100);
  expect(activeTab()).toBeUndefined();
});

it("keeps another chat's note in that chat's own tab", { timeout: 20_000 }, async () => {
  await start();
  await agentWrites(null, "Beta's page\n", "Beta");
  await settle(100);
  expect(pane()).toBeNull();
  expect(activeTab()).toBeUndefined();
});

it("leaves the pane alone while the person is working in the dock", { timeout: 20_000 }, async () => {
  await start();
  await agentWrites(null, "First page\n");
  await until(() => pane()?.textContent?.includes("First page") ?? false);
  const field = pane()!.querySelector<HTMLTextAreaElement>("textarea[aria-label='Title']")!;
  await act(async () => field.focus());
  await agentWrites(null, "Second page\n");
  await settle(100);
  expect(pane()!.textContent).toContain("First page");
  expect(pane()!.textContent).not.toContain("Second page");
});

const chatLink = () => container.querySelector<HTMLAnchorElement>(`[data-conversation-content] a[href="bridge://p/${linked}"]`);

it("leaves the page being edited alone when the dock is a sheet", { timeout: 20_000 }, async () => {
  width = 650;
  await start();
  await until(() => chatLink() !== null);
  await act(async () => { chatLink()!.click(); });
  await until(() => title() === "Linked page");
  await act(async () => pane()!.querySelector<HTMLTextAreaElement>("textarea[aria-label='Title']")!.focus());
  await agentWrites(null, "Second page\n");
  await settle(100);
  expect(title()).toBe("Linked page");
  expect(pane()!.contains(document.activeElement)).toBe(true);
});

it("keeps the link the person opened over an agent's page still being looked up", { timeout: 20_000 }, async () => {
  await start();
  await until(() => chatLink() !== null);
  const real = bridgeApi.readNotePage;
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(bridgeApi, "readNotePage").mockImplementation(async id => {
    if (id !== linked) await held;
    return real(id);
  });
  await agentWrites(null, "Slow page\n");
  await act(async () => { chatLink()!.click(); });
  await until(() => title() === "Linked page");
  await act(async () => { release(); await held; });
  await settle(100);
  expect(title()).toBe("Linked page");
});

it("keeps a shared copy's block paused through Open in Notes, its organization unknown", { timeout: 30_000 }, async () => {
  await start();
  await act(async () => { mockNotesAgentWrite(linked, "```html\n<p>theirs</p>\n```\n", "Beta"); });
  mockMarkShared(linked);
  await until(() => chatLink() !== null);
  await act(async () => { chatLink()!.click(); });
  const paused = () => container.querySelector("[data-paused]")?.getAttribute("data-paused");
  await until(() => paused() === "outside");
  expect(pane()!.querySelector("[data-paused='outside']")).not.toBeNull();
  await act(async () => { [...pane()!.querySelectorAll("button")].find(button => button.textContent?.trim() === "Open in Notes")!.click(); });
  await until(() => container.querySelector("aside[aria-label='Notes list']") !== null && paused() !== undefined);
  expect(paused()).toBe("outside");
  expect(container.querySelector("[data-interactive-block]:not([data-paused])")).toBeNull();
  expect(container.querySelector('[role="region"][aria-label="Shared page"]')).not.toBeNull();
  expect([...container.querySelectorAll("button")].some(button => button.textContent?.trim() === "Publish")).toBe(false);
});

it("opens the page approved at the message box beside the chat", { timeout: 30_000 }, async () => {
  asksToShare = true;
  const change: AgentArtifactChange = {
    id: SHARE, sessionId: "Alpha", pageId: "", pageTitle: "Linked page", artifactId: "art_1", harness: "claude",
    changes: ["Anyone on the internet with the link can view"], status: "pending", error: null,
    createdAt: "2026-12-14T00:00:00Z", expiresAt: "2026-12-14T00:30:00Z",
  };
  vi.spyOn(bridgeApi, "getAgentArtifactChange").mockImplementation(async () => ({ ...change, pageId: linked }));
  vi.spyOn(bridgeApi, "decideAgentArtifactChange").mockImplementation(async () => ({ ...change, pageId: linked, status: "approved" }));
  await start();
  const dock = () => container.querySelector("[data-approval-dock]");
  await until(() => dock() !== null);
  await act(async () => { [...dock()!.querySelectorAll("button")].find(button => button.textContent?.includes("Approve and share"))!.click(); });
  await until(() => dock()?.querySelector("a") != null);
  await act(async () => { dock()!.querySelector<HTMLAnchorElement>("a")!.click(); });
  await until(() => title() === "Linked page");
  expect(activeTab()).toBe("Page");
  expect(dock()).not.toBeNull();
});

it("opens a note link from the chat beside it, and in Notes with Command", { timeout: 30_000 }, async () => {
  await start();
  const link = () => container.querySelector<HTMLAnchorElement>(`[data-conversation-content] a[href="bridge://p/${linked}"]`);
  await until(() => link() !== null);
  const press = async (init: MouseEventInit = {}) => { await act(async () => { link()!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init })); }); };
  await press();
  await until(() => title() === "Linked page");
  expect(title()).toBe("Linked page");
  expect(container.querySelector("aside[aria-label='Notes list']")).toBeNull();

  await press({ metaKey: true });
  await until(() => container.querySelector("aside[aria-label='Notes list']") !== null);
  expect(container.querySelector("aside[aria-label='Notes list']")).not.toBeNull();
});
