// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RECALL_PAGE_SIZE, RECALL_UNAVAILABLE, SessionRecallSearch, recallPosition, recallRole, recallTime } from "./SessionRecallSearch";
import type { SearchSessionEntriesResult, SessionRecallHit } from "../types";

let container: HTMLDivElement;
let root: Root;

type Search = (sessionId: string, query: string, limit?: number | null, offset?: number | null) => Promise<SearchSessionEntriesResult>;

function mount(search: Search, onJump: (entryId: string) => boolean | void | Promise<boolean | void> = vi.fn()) {
  act(() => {
    root.render(
      <SessionRecallSearch
        sessionId="chat-a"
        search={search}
        onClose={() => undefined}
        onJump={onJump}
      />,
    );
  });
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

function typeQuery(value: string) {
  const input = container.querySelector<HTMLInputElement>("input")!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("SessionRecallSearch", () => {
  it("searches only the session it was opened on", async () => {
    const search = vi.fn(async (sessionId: string) => ({
      sessionId,
      query: "cookie",
      hits: [{ entryId: "e1", kind: "user.message", sequence: 1, snippet: "cookie in a", createdAt: "now" }],
      offset: 0,
      hasMore: false,
    }));
    mount(search);
    typeQuery("cookie");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(search).toHaveBeenCalledWith("chat-a", "cookie", RECALL_PAGE_SIZE, 0);
    expect(container.textContent).toContain("cookie in a");
    expect(container.textContent).toContain("This chat only");
  });

  it("jumps to a hit in this chat", async () => {
    const onJump = vi.fn();
    mount(async () => ({
      sessionId: "chat-a",
      query: "cookie",
      hits: [{ entryId: "e1", kind: "user.message", sequence: 1, snippet: "cookie in a", createdAt: "now" }],
      offset: 0,
      hasMore: false,
    }), onJump);
    typeQuery("cookie");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    const hit = [...container.querySelectorAll("button")].find(button => button.textContent?.includes("cookie in a"));
    expect(hit).toBeTruthy();
    act(() => {
      hit!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onJump).toHaveBeenCalledWith("e1");
  });

  // Contract: testing/feat-session-observability.md §D1–D4 (issue #446).

  const page = (offset: number, count: number): SessionRecallHit[] =>
    Array.from({ length: count }, (_, index) => ({
      entryId: `e${offset + index}`,
      kind: "user.message",
      sequence: offset + index,
      snippet: `hit ${offset + index}`,
      createdAt: "now",
    }));

  it("offers another page only when the server says one exists", async () => {
    const search = vi.fn(async (sessionId: string, query: string, _limit?: number | null, offset?: number | null) => ({
      sessionId, query, offset: offset ?? 0, hits: page(offset ?? 0, RECALL_PAGE_SIZE), hasMore: (offset ?? 0) === 0,
    }));
    mount(search);
    typeQuery("hit");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });

    const showMore = () => [...container.querySelectorAll("button")].find(button => button.textContent === "Show more");
    expect(showMore()).toBeTruthy();

    await act(async () => {
      showMore()!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    // Appended, not replaced: paging is reading further, not searching again.
    expect(search).toHaveBeenLastCalledWith("chat-a", "hit", RECALL_PAGE_SIZE, RECALL_PAGE_SIZE);
    expect(container.querySelectorAll("li")).toHaveLength(RECALL_PAGE_SIZE * 2);
    expect(container.textContent).toContain("hit 0");
    expect(container.textContent).toContain(`hit ${RECALL_PAGE_SIZE}`);
    expect(showMore()).toBeUndefined();
  });

  it("does not offer another page for a short result", async () => {
    mount(async (sessionId, query) => ({ sessionId, query, hits: page(0, 3), offset: 0, hasMore: false }));
    typeQuery("hit");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect([...container.querySelectorAll("button")].some(button => button.textContent === "Show more")).toBe(false);
  });

  it("treats a daemon that predates paging as having no further page", async () => {
    // An app talking to an older bridged gets no flag. Offering Show more
    // there would lead to nothing; the honest reading is that this is all.
    mount(async (sessionId, query) => ({ sessionId, query, hits: page(0, RECALL_PAGE_SIZE) } as SearchSessionEntriesResult));
    typeQuery("hit");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect([...container.querySelectorAll("button")].some(button => button.textContent === "Show more")).toBe(false);
  });

  it("says plainly when nothing matched", async () => {
    mount(async (sessionId, query) => ({ sessionId, query, hits: [], offset: 0, hasMore: false }));
    typeQuery("nothing");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(container.textContent).toContain("No matches in this chat.");
  });

  it("drops a page that arrives after the query changed", async () => {
    // Show more, then edit the query before the page lands. Appending the old
    // query's hits would make the new search appear to find things it did not.
    let releaseFirstPage: ((value: SearchSessionEntriesResult) => void) | undefined;
    const search = vi.fn((sessionId: string, query: string, _limit?: number | null, offset?: number | null) => {
      if (query === "alpha" && offset === RECALL_PAGE_SIZE) {
        return new Promise<SearchSessionEntriesResult>(resolve => { releaseFirstPage = resolve; });
      }
      return Promise.resolve({
        sessionId,
        query,
        offset: offset ?? 0,
        hits: query === "alpha" ? page(0, RECALL_PAGE_SIZE) : [
          { entryId: "beta-1", kind: "user.message", sequence: 1, snippet: "beta only", createdAt: "now" },
        ],
        hasMore: query === "alpha",
      });
    });
    mount(search);

    typeQuery("alpha");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    const showMore = [...container.querySelectorAll("button")].find(button => button.textContent === "Show more")!;
    await act(async () => { showMore.dispatchEvent(new MouseEvent("click", { bubbles: true })); });

    // The query moves on while that page is still in flight.
    typeQuery("beta");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(container.textContent).toContain("beta only");

    await act(async () => {
      releaseFirstPage!({ sessionId: "chat-a", query: "alpha", offset: RECALL_PAGE_SIZE, hits: page(RECALL_PAGE_SIZE, RECALL_PAGE_SIZE), hasMore: false });
      await Promise.resolve();
    });

    // Still only beta's single hit, and no Show more borrowed from alpha.
    expect(container.querySelectorAll("li")).toHaveLength(1);
    expect(container.textContent).toContain("beta only");
    expect(container.textContent).not.toContain(`hit ${RECALL_PAGE_SIZE}`);
    expect([...container.querySelectorAll("button")].some(button => button.textContent === "Show more")).toBe(false);
  });

  // Issue #1547: a changed query or chat retires the old rows at once.
  const slow = () => {
    const pending: Array<{ query: string; sessionId: string; resolve: () => void }> = [];
    const search = vi.fn((sessionId: string, query: string) => new Promise<SearchSessionEntriesResult>(resolve => {
      pending.push({ query, sessionId, resolve: () => resolve({ sessionId, query, offset: 0, hasMore: query === "alpha", hits: [{ entryId: `${sessionId}-${query}`, kind: "assistant.message", sequence: 1, snippet: `${query} in ${sessionId}`, createdAt: "now" }] }) });
    }));
    return { search, pending };
  };
  const rows = () => [...container.querySelectorAll("li")].map(item => item.textContent ?? "");
  const button = (label: string) => [...container.querySelectorAll("button")].find(item => item.textContent === label);

  it("retires the old rows and Show more the moment the query changes", async () => {
    const { search, pending } = slow();
    mount(search);
    typeQuery("alpha");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    await act(async () => { pending[0].resolve(); await Promise.resolve(); });
    expect(rows().join()).toContain("alpha in chat-a");
    expect(button("Show more")).toBeTruthy();
    typeQuery("beta");
    expect(rows()).toEqual([]);
    expect(button("Show more")).toBeUndefined();
    expect(container.querySelector('[role="status"][aria-label="Searching this chat"]')).not.toBeNull();
  });

  it("goes A to B to A with only the newest answer on screen, whatever order the answers land in", async () => {
    const { search, pending } = slow();
    mount(search);
    typeQuery("alpha");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    typeQuery("beta");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    typeQuery("alpha");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(pending.map(item => item.query)).toEqual(["alpha", "beta", "alpha"]);
    await act(async () => { pending[2].resolve(); await Promise.resolve(); });
    await act(async () => { pending[1].resolve(); await Promise.resolve(); });
    await act(async () => { pending[0].resolve(); await Promise.resolve(); });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain("alpha in chat-a");
  });

  it("clears every row when the field is emptied", async () => {
    const { search, pending } = slow();
    mount(search);
    typeQuery("alpha");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    await act(async () => { pending[0].resolve(); await Promise.resolve(); });
    typeQuery("");
    expect(rows()).toEqual([]);
    expect(button("Show more")).toBeUndefined();
  });

  it("drops the last chat's rows when the search moves to another chat", async () => {
    const { search, pending } = slow();
    mount(search);
    typeQuery("alpha");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    await act(async () => { pending[0].resolve(); await Promise.resolve(); });
    act(() => { root.render(<SessionRecallSearch sessionId="chat-b" search={search} onClose={() => undefined} onJump={vi.fn()} />); });
    expect(rows()).toEqual([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    await act(async () => { pending[1].resolve(); await Promise.resolve(); });
    expect(rows()[0]).toContain("alpha in chat-b");
  });

  // Issue #1547 §5: step through the matches with Enter and Shift+Enter.
  const field = () => container.querySelector<HTMLInputElement>('input[aria-label="Search this chat"]')!;
  const key = async (shiftKey = false) => {
    await act(async () => { field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey, bubbles: true })); });
    await act(async () => { await Promise.resolve(); });
  };
  const position = () => container.querySelector('[aria-live="polite"]')?.textContent ?? null;
  const current = () => container.querySelector('li [aria-current="true"]')?.textContent ?? null;
  const control = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const three: SessionRecallHit[] = [
    { entryId: "a83", kind: "assistant.message", sequence: 83, snippet: "Keep the rollback window open", createdAt: "2026-12-15T10:00:00Z" },
    { entryId: "u56", kind: "user.message", sequence: 56, snippet: "Who owns the Rollback if error rates climb?", createdAt: "2026-12-15T08:00:00Z" },
    { entryId: "a19", kind: "assistant.message", sequence: 19, snippet: "The checklist now includes a rollback owner.", createdAt: "2026-12-12T08:00:00Z" },
  ];
  const ready = async (hits: SessionRecallHit[], onJump: (entryId: string) => boolean | void | Promise<boolean | void> = vi.fn()) => {
    mount(async (sessionId, query) => ({ sessionId, query, hits, offset: 0, hasMore: false }), onJump);
    typeQuery("rollback");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  };

  it("names who spoke instead of the raw kind, keeps the sequence, and marks the words", async () => {
    await ready(three);
    const rows = [...container.querySelectorAll("li")].map(item => item.textContent ?? "");
    expect(rows[0]).toMatch(/^Assistant·.+#83Keep the rollback window open$/);
    expect(rows[1]).toMatch(/^You·.+#56/);
    expect(container.textContent).not.toContain("assistant.message");
    expect([...container.querySelectorAll("li mark")].map(mark => mark.textContent)).toEqual(["rollback", "Rollback", "rollback"]);
  });

  it("moves with Enter and Shift+Enter, wraps at the ends, and reveals each match", async () => {
    const onJump = vi.fn(() => true);
    await ready(three, onJump);
    expect(position()).toBe("3 matches");
    await key();
    expect(position()).toBe("1 of 3");
    await key();
    expect(position()).toBe("2 of 3");
    expect(current()).toContain("Who owns the Rollback");
    expect(onJump).toHaveBeenLastCalledWith("u56");
    await key(true);
    await key(true);
    expect(position(), "Shift+Enter wraps to the last match").toBe("3 of 3");
    await key();
    expect(position(), "Enter wraps to the first").toBe("1 of 3");
    expect(document.activeElement).toBe(field());
  });

  it("moves with the named Previous and Next buttons", async () => {
    const onJump = vi.fn(() => true);
    await ready(three, onJump);
    await act(async () => { control("Next match").click(); });
    await act(async () => { control("Next match").click(); });
    await act(async () => { control("Previous match").click(); });
    expect(position()).toBe("1 of 3");
    expect(onJump.mock.calls.map(call => (call as unknown[])[0])).toEqual(["a83", "u56", "a83"]);
  });

  it("disables both moves when nothing matched, and stays on a single match", async () => {
    await ready([]);
    expect(container.textContent).toContain("No matches in this chat.");
    expect(control("Next match").disabled).toBe(true);
    expect(control("Previous match").disabled).toBe(true);
    await key();
    expect(position()).toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    const onJump = vi.fn(() => true);
    await ready(three.slice(0, 1), onJump);
    await key();
    await key();
    expect(position()).toBe("1 of 1");
    expect(onJump).toHaveBeenCalledTimes(2);
  });

  it("says when a match cannot be shown in this view, without moving anywhere", async () => {
    await ready(three, vi.fn(async () => false));
    await key();
    await act(async () => { await Promise.resolve(); });
    expect(container.textContent).toContain(RECALL_UNAVAILABLE);
    expect(position()).toBe("1 of 3");
  });

  it("reads one more page at the last loaded match, and says how many are loaded", async () => {
    const onJump = vi.fn(() => true);
    const search = vi.fn(async (sessionId: string, query: string, _limit?: number | null, offset?: number | null) => ({
      sessionId, query, offset: offset ?? 0, hits: page(offset ?? 0, offset ? 1 : RECALL_PAGE_SIZE), hasMore: !offset,
    }));
    mount(search, onJump);
    typeQuery("hit");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(position()).toBe("20 loaded");
    for (let index = 0; index < RECALL_PAGE_SIZE; index++) await key();
    expect(position()).toBe("20 of 20 loaded");
    await key();
    await act(async () => { await Promise.resolve(); });
    expect(search).toHaveBeenLastCalledWith("chat-a", "hit", RECALL_PAGE_SIZE, RECALL_PAGE_SIZE);
    expect(position()).toBe("21 of 21");
    expect(onJump).toHaveBeenLastCalledWith("e20");
  });

  it("keeps the current match and Show more when the next page fails", async () => {
    const search = vi.fn(async (sessionId: string, query: string, _limit?: number | null, offset?: number | null) => {
      if (offset) throw new Error("The chat database is busy.");
      return { sessionId, query, offset: 0, hits: page(0, RECALL_PAGE_SIZE), hasMore: true };
    });
    mount(search, vi.fn(() => true));
    typeQuery("hit");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    for (let index = 0; index < RECALL_PAGE_SIZE; index++) await key();
    await key();
    await act(async () => { await Promise.resolve(); });
    expect(container.textContent).toContain("The chat database is busy.");
    expect(position()).toBe("20 of 20 loaded");
    expect(current()).toContain(`hit ${RECALL_PAGE_SIZE - 1}`);
    expect([...container.querySelectorAll("button")].some(button => button.textContent === "Show more")).toBe(true);
  });
});

describe("recall labels", () => {
  it("names each indexed kind and falls back for an unfamiliar one", () => {
    expect(recallRole("user.message")).toBe("You");
    expect(recallRole("assistant.message")).toBe("Assistant");
    expect(recallRole("worker.result")).toBe("Worker result");
    expect(recallRole("branch.summary")).toBe("Branch summary");
    expect(recallRole("tool.output.v9")).toBe("Event");
  });

  it("says how long ago in the reader's language", () => {
    const now = Date.parse("2026-12-15T12:00:00Z");
    expect(recallTime("2026-12-15T11:48:00Z", now, "en")).toBe("12 minutes ago");
    expect(recallTime("2026-12-15T10:00:00Z", now, "en")).toBe("2 hours ago");
    expect(recallTime("2026-12-12T12:00:00Z", now, "en")).toBe("3 days ago");
    expect(recallTime("not a date", now, "en")).toBe("");
  });

  it("counts loaded matches while more pages exist", () => {
    expect(recallPosition(1, 3, false)).toBe("2 of 3");
    expect(recallPosition(1, 20, true)).toBe("2 of 20 loaded");
    expect(recallPosition(-1, 1, false)).toBe("1 match");
  });
});
