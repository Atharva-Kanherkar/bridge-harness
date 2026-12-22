// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentConversation } from "./AgentConversation";
import { INITIAL_TRANSCRIPT_ROWS, TRANSCRIPT_HYDRATE_CHUNK } from "./transcriptWindow";
import { asWireKind } from "../transcript/wire";
import type { AgentEvent, Session, SessionEntry } from "../types";
import type { SessionEntryWindowSummary } from "../protocol/generated/protocol";

const session: Session = { id: "s", workspaceId: "w", harness: "codex", label: "Chat", status: "idle", startedAt: "now", endedAt: null, contextPercent: null, usagePercent: null, metricSource: "reported", model: "gpt-5.6-luna", restorationMode: "fresh", continuationFidelity: "native", kind: "direct" };

const entry: SessionEntry = { id: "e1", sessionId: "s", parentEntryId: null, sequence: 1, semanticSchemaVersion: 2, kind: "assistant.message", payload: { text: "history" }, providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "now" };

const window_ = (returned: number, total: number): SessionEntryWindowSummary => ({ returned, total, trimmedPayloads: 0 });

async function render(node: React.ReactElement) {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(node));
  return { container, root, cleanup: () => act(async () => root.unmount()) };
}

const history = (count: number): SessionEntry[] => Array.from({ length: count }, (_, index) => ({
  id: `h${index}`, sessionId: "s", parentEntryId: index === 0 ? null : `h${index - 1}`, sequence: index + 1,
  semanticSchemaVersion: 2, kind: index % 2 === 0 ? "user.message" : "assistant.message",
  payload: { text: `Message ${index}` }, providerEventId: null, contextVisibility: "eligible",
  tokenEstimate: null, createdAt: "now",
}));

const chat = (id: string): Session => ({ ...session, id });

const historyFor = (sessionId: string, count: number): SessionEntry[] => Array.from({ length: count }, (_, index) => ({
  id: `${sessionId}${index}`, sessionId, parentEntryId: index === 0 ? null : `${sessionId}${index - 1}`, sequence: index + 1,
  semanticSchemaVersion: 2, kind: index % 2 === 0 ? "user.message" : "assistant.message",
  payload: { text: `Message ${index}` }, providerEventId: null, contextVisibility: "eligible",
  tokenEstimate: null, createdAt: "now",
}));

const rowCount = (container: HTMLElement) => container.querySelectorAll("[data-entry-id]").length;

/// The idle fallback is a frame-spaced timeout, so a real 40ms wait lets one
/// hydration slice commit.
const settle = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); }); };

/// A manual idle queue. The opening window is asserted on the first commit, so
/// the slice must not fire from a timer racing the assertion: capture the
/// callbacks and run exactly one per `slice()`.
const pendingIdle = new Map<number, () => void>();
let nextIdleId = 1;

function manualIdle() {
  vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) => {
    const id = nextIdleId++;
    pendingIdle.set(id, () => callback({ didTimeout: false, timeRemaining: () => 50 }));
    return id;
  });
  vi.stubGlobal("cancelIdleCallback", (id: number) => { pendingIdle.delete(id); });
}

async function slice() {
  const next = pendingIdle.entries().next();
  if (next.done) throw new Error("no idle slice was scheduled");
  const [id, task] = next.value;
  pendingIdle.delete(id);
  await act(async () => { task(); });
}

async function drain() {
  for (let guard = 0; pendingIdle.size > 0 && guard < 100; guard += 1) await slice();
  if (pendingIdle.size > 0) throw new Error("hydration did not finish");
}

afterEach(() => {
  vi.unstubAllGlobals();
  pendingIdle.clear();
});

describe("AgentConversation history loading", () => {
  it("shows a skeleton while an empty transcript's history is in flight", async () => {
    const { container, cleanup } = await render(
      <AgentConversation session={session} onResolve={() => undefined} />,
    );
    try {
      expect(container.querySelector("[aria-label=\"Loading conversation\"]")).not.toBeNull();
    } finally {
      await cleanup();
    }
  });

  it("drops the skeleton once history arrives", async () => {
    const { container, cleanup } = await render(
      <AgentConversation session={session} onResolve={() => undefined}
        forestEntries={[entry]} activeLeafId="e1" entryWindow={window_(1, 1)} />,
    );
    try {
      // A poll that refreshes an already-rendered transcript must not flicker
      // it back to a placeholder.
      expect(container.querySelector("[aria-label=\"Loading conversation\"]")).toBeNull();
      expect(container.textContent).toContain("history");
    } finally {
      await cleanup();
    }
  });

  it("says how much of a long chat is rendered rather than passing a tail off as the whole thing", async () => {
    const { container, cleanup } = await render(
      <AgentConversation session={session} onResolve={() => undefined}
        forestEntries={[entry]} activeLeafId="e1" entryWindow={window_(1500, 7344)} />,
    );
    try {
      expect(container.textContent).toContain("most recent 1,500 of 7,344 events");
      expect(container.textContent).toContain("5,844 earlier events are");
    } finally {
      await cleanup();
    }
  });

  it("stays silent when the whole conversation fits in the window", async () => {
    const { container, cleanup } = await render(
      <AgentConversation session={session} onResolve={() => undefined}
        forestEntries={[entry]} activeLeafId="e1" entryWindow={window_(1, 1)} />,
    );
    try {
      expect(container.textContent).not.toContain("most recent");
    } finally {
      await cleanup();
    }
  });

  it("mounts only the newest rows on the first commit", async () => {
    manualIdle();
    const entries = history(300);
    const { container, cleanup } = await render(
      <AgentConversation session={session} onResolve={() => undefined}
        forestEntries={entries} activeLeafId="h299" />,
    );
    try {
      expect(rowCount(container)).toBe(INITIAL_TRANSCRIPT_ROWS);
      // The newest row is painted; the oldest is not mounted yet.
      expect(container.querySelector('[data-entry-id="h299"]')).not.toBeNull();
      expect(container.querySelector('[data-entry-id="h0"]')).toBeNull();
    } finally {
      await cleanup();
    }
  });

  it("hydrates older rows one idle slice at a time", async () => {
    manualIdle();
    const entries = history(300);
    const { container, cleanup } = await render(
      <AgentConversation session={session} onResolve={() => undefined}
        forestEntries={entries} activeLeafId="h299" />,
    );
    try {
      expect(rowCount(container)).toBe(INITIAL_TRANSCRIPT_ROWS);
      await slice();
      expect(rowCount(container)).toBe(INITIAL_TRANSCRIPT_ROWS + TRANSCRIPT_HYDRATE_CHUNK);
      await slice();
      expect(rowCount(container)).toBe(INITIAL_TRANSCRIPT_ROWS + 2 * TRANSCRIPT_HYDRATE_CHUNK);
      expect(container.querySelector('[data-entry-id="h219"]')).not.toBeNull();
    } finally {
      await cleanup();
    }
  });

  it("mounts every row at once for a highlighted entry", async () => {
    const entries = history(300);
    const { container, cleanup } = await render(
      <AgentConversation session={session} onResolve={() => undefined}
        forestEntries={entries} activeLeafId="h299" highlightEntryId="h0" />,
    );
    try {
      expect(rowCount(container)).toBe(300);
      expect(container.querySelector('#forest-entry-h0')).not.toBeNull();
    } finally {
      await cleanup();
    }
  });

  it("keeps an already-hydrated row mounted when a live row arrives", async () => {
    const entries = history(300);
    const message: AgentEvent = {
      id: 900, sessionId: "s", sequence: 901, protocolVersion: 1, kind: asWireKind("message.completed"),
      itemId: "live-1", role: "assistant", status: "completed", title: null, text: "Streamed reply",
      data: {}, providerMeta: {}, createdAt: "now",
    };
    const props = { session, onResolve: () => undefined, forestEntries: entries, activeLeafId: "h299" };
    const { container, root, cleanup } = await render(<AgentConversation {...props} events={[]} />);
    try {
      await settle();
      const hydrated = container.querySelector('[data-entry-id="h250"]');
      expect(hydrated).not.toBeNull();
      await act(async () => root.render(<AgentConversation {...props} events={[message]} />));
      expect(container.textContent).toContain("Streamed reply");
      // The row the slice mounted is the same node: a tail arrival must not
      // remount history that is already on screen.
      expect(container.querySelector('[data-entry-id="h250"]')).toBe(hydrated);
    } finally {
      await cleanup();
    }
  });

  it("opens a long chat on its newest rows when switching from a short one", async () => {
    manualIdle();
    const short = historyFor("a", 10);
    const long = historyFor("b", 300);
    const props = { onResolve: () => undefined };
    const { container, root, cleanup } = await render(
      <AgentConversation {...props} session={chat("a")} forestEntries={short} activeLeafId="a9" />,
    );
    try {
      // The session swaps one commit before the new forest does.
      await act(async () => root.render(
        <AgentConversation {...props} session={chat("b")} forestEntries={short} activeLeafId="a9" />,
      ));
      await act(async () => root.render(
        <AgentConversation {...props} session={chat("b")} forestEntries={long} activeLeafId="b299" />,
      ));
      // Rows from the previous chat can still be exiting; count only the new
      // chat's rows.
      const longRows = () => container.querySelectorAll('[data-entry-id^="b"]').length;
      expect(longRows()).toBe(INITIAL_TRANSCRIPT_ROWS);
      expect(container.querySelector('[data-entry-id="b299"]')).not.toBeNull();
      expect(container.querySelector('[data-entry-id="b0"]')).toBeNull();

      await drain();
      expect(longRows()).toBe(300);
      expect(container.querySelector('[data-entry-id="b0"]')).not.toBeNull();
    } finally {
      await cleanup();
    }
  });

  it("finishes hydrating after the branch shrinks past the stored start", async () => {
    manualIdle();
    const long = historyFor("b", 600);
    const short = historyFor("b", 200);
    const props = { onResolve: () => undefined, session: chat("b") };
    const { container, root, cleanup } = await render(
      <AgentConversation {...props} forestEntries={long} activeLeafId="b599" />,
    );
    try {
      expect(rowCount(container)).toBe(INITIAL_TRANSCRIPT_ROWS);
      await act(async () => root.render(
        <AgentConversation {...props} forestEntries={short} activeLeafId="b199" />,
      ));
      // Still the newest rows of the shorter branch, not the rows that used
      // to sit at the old start and no longer exist.
      expect(container.querySelector('[data-entry-id="b199"]')).not.toBeNull();
      expect(container.querySelector('[data-entry-id="b0"]')).toBeNull();

      await drain();
      // Reaching the first row proves the idle queue advanced from the
      // clamped start instead of stalling on the old 568.
      expect(container.querySelector('[data-entry-id="b0"]')).not.toBeNull();
    } finally {
      await cleanup();
    }
  });

  it("keeps the history mounted after a search highlight clears", async () => {
    const entries = history(300);
    const props = { session, onResolve: () => undefined, forestEntries: entries, activeLeafId: "h299" };
    const { container, root, cleanup } = await render(<AgentConversation {...props} highlightEntryId="h0" />);
    try {
      expect(rowCount(container)).toBe(300);
      await act(async () => root.render(<AgentConversation {...props} highlightEntryId={null} />));
      // Clearing the highlight must not collapse the window and yank the row
      // the reader jumped to.
      expect(rowCount(container)).toBe(300);
    } finally {
      await cleanup();
    }
  });

  const earlier = (container: HTMLElement) => container.querySelector('[aria-label="Loading earlier messages"]');
  const head = <div data-testid="chat-head">Recalled 3 memories</div>;

  it("holds the head of the chat back and draws earlier rows while older history hydrates", async () => {
    manualIdle();
    const { container, cleanup } = await render(
      <AgentConversation session={session} onResolve={() => undefined}
        forestEntries={history(300)} activeLeafId="h299" leading={head} />,
    );
    try {
      expect(earlier(container)).not.toBeNull();
      expect(container.querySelector('[data-testid="chat-head"]')).toBeNull();
      await drain();
      expect(rowCount(container)).toBe(300);
      expect(earlier(container)).toBeNull();
      expect(container.querySelector('[data-testid="chat-head"]')).not.toBeNull();
    } finally {
      await cleanup();
    }
  });

  it("keeps drawing earlier rows while the rest of a chat opened on its newest page is fetched", async () => {
    manualIdle();
    const page = history(300).slice(-10);
    const { container, root, cleanup } = await render(
      <AgentConversation session={session} onResolve={() => undefined}
        forestEntries={page} activeLeafId="h299" leading={head} olderPending />,
    );
    try {
      // Every row of the page is mounted, so nothing is hydrating, and the
      // page's first row is still not the start of the chat.
      expect(rowCount(container)).toBe(10);
      expect(earlier(container)).not.toBeNull();
      expect(container.querySelector('[data-testid="chat-head"]')).toBeNull();
      await act(async () => root.render(
        <AgentConversation session={session} onResolve={() => undefined}
          forestEntries={history(300)} activeLeafId="h299" leading={head} />,
      ));
      // The full window arrived above the page: the placeholder stays while it hydrates.
      expect(earlier(container)).not.toBeNull();
      await drain();
      expect(earlier(container)).toBeNull();
      expect(container.querySelector('[data-testid="chat-head"]')).not.toBeNull();
    } finally {
      await cleanup();
    }
  });

  it("draws the head of a short chat right away, with no earlier rows", async () => {
    const { container, cleanup } = await render(
      <AgentConversation session={session} onResolve={() => undefined}
        forestEntries={history(6)} activeLeafId="h5" leading={head} />,
    );
    try {
      expect(earlier(container)).toBeNull();
      expect(container.querySelector('[data-testid="chat-head"]')).not.toBeNull();
    } finally {
      await cleanup();
    }
  });

  describe("earlier history past the snapshot window", () => {
    const control = (overrides: Partial<{ available: boolean; loading: boolean; failed: boolean }> = {}) => {
      const load = vi.fn();
      return { load, earlier: { available: true, loading: false, failed: false, load, ...overrides } };
    };

    it("pages earlier history in instead of saying it is not rendered", async () => {
      const { earlier: paging } = control();
      const { container, cleanup } = await render(
        <AgentConversation session={session} onResolve={() => undefined}
          forestEntries={history(6)} activeLeafId="h5" entryWindow={window_(1500, 7344)} earlier={paging} leading={head} />,
      );
      try {
        expect(container.textContent).not.toContain("most recent");
        expect(container.textContent).not.toContain("not rendered");
        // More exists above the first row: the placeholder, not the head of the chat.
        expect(earlier(container)).not.toBeNull();
        expect(container.querySelector('[data-testid="chat-head"]')).toBeNull();
      } finally {
        await cleanup();
      }
    });

    it("draws no placeholder above a chat whose first message is already live on screen, and still pages the rest in", async () => {
      const { load, earlier: paging } = control();
      const live = history(6).map((entry): AgentEvent => ({
        id: entry.sequence, protocolVersion: 1, sessionId: "s", sequence: entry.sequence,
        kind: asWireKind("message.completed"), itemId: entry.id, role: entry.kind === "user.message" ? "user" : "assistant",
        status: "completed", title: null, text: String(entry.payload.text), data: {}, providerMeta: {}, createdAt: "now",
      }));
      const { container, cleanup } = await render(
        <AgentConversation session={session} onResolve={() => undefined} events={live}
          forestEntries={history(6).slice(3)} activeLeafId="h5" earlier={paging} />,
      );
      try {
        expect(container.textContent).toContain("Message 0");
        expect(earlier(container)).toBeNull();
        expect(load).toHaveBeenCalled();
      } finally {
        await cleanup();
      }
    });

    it("asks for the next page only once the rows it holds are mounted", async () => {
      manualIdle();
      const { load, earlier: paging } = control();
      const { container, cleanup } = await render(
        <AgentConversation session={session} onResolve={() => undefined}
          forestEntries={history(300)} activeLeafId="h299" earlier={paging} />,
      );
      try {
        // jsdom has no layout, so the reader always measures at the top: only
        // the hydration gate holds the request back.
        expect(load).not.toHaveBeenCalled();
        await drain();
        expect(rowCount(container)).toBe(300);
        expect(load).toHaveBeenCalledTimes(1);
        expect(earlier(container)).not.toBeNull();
      } finally {
        await cleanup();
      }
    });

    it("keeps every mounted row when an earlier page lands above them, and hydrates the page", async () => {
      manualIdle();
      const all = history(300);
      const { earlier: paging } = control();
      const { container, root, cleanup } = await render(
        <AgentConversation session={session} onResolve={() => undefined}
          forestEntries={all.slice(-100)} activeLeafId="h299" earlier={{ ...paging, loading: true }} />,
      );
      try {
        await drain();
        expect(rowCount(container)).toBe(100);
        const newest = container.querySelector('[data-entry-id="h299"]');
        const oldestHeld = container.querySelector('[data-entry-id="h200"]');
        await act(async () => root.render(
          <AgentConversation session={session} onResolve={() => undefined}
            forestEntries={all} activeLeafId="h299" earlier={{ ...paging, available: false }} />,
        ));
        // The page does not mount all at once on top of the reader.
        expect(rowCount(container)).toBe(100);
        expect(container.querySelector('[data-entry-id="h299"]')).toBe(newest);
        expect(container.querySelector('[data-entry-id="h200"]')).toBe(oldestHeld);
        expect(earlier(container)).not.toBeNull();
        await drain();
        expect(rowCount(container)).toBe(300);
        expect(container.querySelector('[data-entry-id="h0"]')).not.toBeNull();
        expect(earlier(container)).toBeNull();
      } finally {
        await cleanup();
      }
    });

    it("offers a retry when an earlier page fails", async () => {
      const { load, earlier: paging } = control({ failed: true });
      const { container, cleanup } = await render(
        <AgentConversation session={session} onResolve={() => undefined}
          forestEntries={history(6)} activeLeafId="h5" earlier={paging} leading={head} />,
      );
      try {
        const alert = container.querySelector('[role="alert"]');
        expect(alert?.textContent).toContain("Couldn't load earlier messages.");
        expect(earlier(container)).toBeNull();
        expect(container.querySelector('[data-testid="chat-head"]')).toBeNull();
        // A failed page is not retried behind the reader's back.
        expect(load).not.toHaveBeenCalled();
        const retry = [...container.querySelectorAll("button")].find(button => button.textContent === "Try again");
        await act(async () => { retry?.click(); });
        expect(load).toHaveBeenCalledTimes(1);
      } finally {
        await cleanup();
      }
    });

    it("draws the head of the chat once earlier history runs out", async () => {
      const { load, earlier: paging } = control({ available: false });
      const { container, cleanup } = await render(
        <AgentConversation session={session} onResolve={() => undefined}
          forestEntries={history(6)} activeLeafId="h5" earlier={paging} leading={head} />,
      );
      try {
        expect(earlier(container)).toBeNull();
        expect(container.querySelector('[data-testid="chat-head"]')).not.toBeNull();
        expect(load).not.toHaveBeenCalled();
      } finally {
        await cleanup();
      }
    });
  });
});

