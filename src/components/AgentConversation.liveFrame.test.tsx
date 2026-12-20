// @vitest-environment jsdom
import { act, createElement, forwardRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MotionGlobalConfig } from "framer-motion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REVEAL_MS } from "./smoothText";
import { asWireKind } from "../transcript/wire";
import type { AgentEvent, Session, SessionEntry } from "../types";

/**
 * What a live frame costs a long chat.
 *
 * A streaming reply lands twenty times a second, and each frame hands the
 * transcript fresh row wrappers, a fresh fan-out context and a new clock. The
 * row contents were already memoized (see AgentConversation.memo.test.tsx),
 * but every row's animated wrapper still re-rendered: hundreds of framer
 * components per token in a long chat, which is what kept the composer
 * waiting. A row's wrapper is the `motion.div` carrying `data-entry-id`, so
 * the test counts those renders.
 */

const renders = vi.hoisted(() => ({ historyRows: 0 }));

vi.mock("framer-motion", async importOriginal => {
  const actual = await importOriginal<typeof import("framer-motion")>();
  const Div = actual.motion.div;
  const Counted = forwardRef<HTMLDivElement, Record<string, unknown>>((props, ref) => {
    if (props["data-entry-id"] !== undefined) renders.historyRows += 1;
    return createElement(Div, { ...props, ref });
  });
  return { ...actual, motion: new Proxy(actual.motion, { get: (target, key) => key === "div" ? Counted : Reflect.get(target, key) }) };
});

const { AgentConversation } = await import("./AgentConversation");

const session: Session = { id: "s", workspaceId: "w", harness: "codex", label: "Chat", status: "working", startedAt: "now", endedAt: null, contextPercent: null, usagePercent: null, metricSource: "reported", model: "gpt-5.6-luna", restorationMode: "fresh", continuationFidelity: "native", kind: "direct" };

const HISTORY = 300;
const history: SessionEntry[] = Array.from({ length: HISTORY }, (_, index) => ({
  id: `h${index}`, sessionId: "s", parentEntryId: index === 0 ? null : `h${index - 1}`, sequence: index + 1,
  semanticSchemaVersion: 2, kind: index % 2 === 0 ? "user.message" : "assistant.message",
  payload: { text: `Message ${index}` }, providerEventId: null, contextVisibility: "eligible",
  tokenEstimate: null, createdAt: "now",
}));

const delta = (id: number, text: string): AgentEvent => ({
  id, sessionId: "s", sequence: HISTORY + id, protocolVersion: 1, kind: asWireKind("message.delta"),
  itemId: "live-reply", role: "assistant", status: "inProgress", title: null, text,
  data: {}, providerMeta: {}, createdAt: "now",
});

// Run idle hydration slices by hand, so the whole history is mounted before counting.
const pendingIdle = new Map<number, () => void>();
let nextIdleId = 1;

let host: HTMLDivElement;
let root: Root;

const onResolve = () => {};

function draw(events: AgentEvent[]) {
  act(() => root.render(<AgentConversation session={session} onResolve={onResolve} forestEntries={history} activeLeafId={`h${HISTORY - 1}`} events={events}/>));
}

async function drainHydration() {
  for (let guard = 0; pendingIdle.size > 0 && guard < 100; guard += 1) {
    const [id, task] = pendingIdle.entries().next().value!;
    pendingIdle.delete(id);
    await act(async () => { task(); });
  }
  if (pendingIdle.size > 0) throw new Error("hydration did not finish");
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  MotionGlobalConfig.skipAnimations = true;
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
  vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) => {
    const id = nextIdleId++;
    pendingIdle.set(id, () => callback({ didTimeout: false, timeRemaining: () => 50 }));
    return id;
  });
  vi.stubGlobal("cancelIdleCallback", (id: number) => { pendingIdle.delete(id); });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  pendingIdle.clear();
  MotionGlobalConfig.skipAnimations = false;
});

describe("a live frame in a long chat", () => {
  it("re-renders none of the history rows above the streaming reply", async () => {
    draw([delta(1, "Reading ")]);
    await drainHydration();
    expect(host.querySelectorAll("[data-entry-id]")).toHaveLength(HISTORY);

    renders.historyRows = 0;
    const lastReply = () => [...host.querySelectorAll(".md")].at(-1)?.parentElement ?? null;
    const reply = lastReply();
    expect(reply).not.toBeNull();
    draw([delta(1, "Reading "), delta(2, "the store.")]);
    draw([delta(1, "Reading "), delta(2, "the store."), delta(3, " Then the callers.")]);
    // Because the streaming row stays mounted across deltas instead of
    // remounting, `useSmoothText` drains the newly appended text over REVEAL_MS.
    for (let elapsed = 0; elapsed <= REVEAL_MS + 16; elapsed += 16) {
      await act(async () => { vi.advanceTimersByTime(16); });
    }
    expect(lastReply()).toBe(reply);
    expect(host.textContent).toContain("Reading the store. Then the callers.");
    expect(renders.historyRows).toBe(0);
  });
});
