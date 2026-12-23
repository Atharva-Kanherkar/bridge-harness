// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MotionGlobalConfig } from "framer-motion";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { asWireKind } from "../transcript/wire";
import type { AgentEvent, Session } from "../types";
import { AgentConversation } from "./AgentConversation";

// The "gone quiet" notice speaks about the running turn, never about how long
// the chat rested before it.

const session = {
  id: "s", workspaceId: "w", harness: "claude", label: "Chat", status: "working",
  startedAt: "now", endedAt: null, contextPercent: null, usagePercent: null,
  metricSource: "reported", model: "opus", restorationMode: "fresh",
  continuationFidelity: "native", kind: "chat",
} as unknown as Session;

const START = Date.parse("2026-12-23T05:00:00Z");
const MINUTE = 60;
const event = (id: number, seconds: number, kind: string, overrides: Partial<AgentEvent> = {}): AgentEvent => ({
  id, sessionId: "s", sequence: id, protocolVersion: 1, kind: asWireKind(kind), itemId: `i-${id}`,
  role: null, status: "completed", title: null, text: null, data: {}, providerMeta: {},
  createdAt: new Date(START + seconds * 1_000).toISOString(), ...overrides,
});
const ask = (id: number, seconds: number, text: string) => event(id, seconds, "message.completed", { role: "user", text });
const say = (id: number, seconds: number, text: string) => event(id, seconds, "message.completed", { role: "assistant", text });
const SETTLED = [ask(1, 0, "Fix the retry budget"), say(2, 5, "It is capped now.")];

let host: HTMLDivElement;
let root: Root;
const show = (events: AgentEvent[], props: Partial<Parameters<typeof AgentConversation>[0]> = {}) => act(() => {
  root.render(<AgentConversation session={session} events={events} onResolve={() => {}} working={false} {...props} />);
});
const pass = (seconds: number) => act(() => { vi.advanceTimersByTime(seconds * 1_000); });
const quiet = () => (host.textContent ?? "").includes("gone quiet");

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value), removeItem: (key: string) => store.delete(key) });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  MotionGlobalConfig.skipAnimations = true;
  vi.useFakeTimers({ now: START + 10 * MINUTE * 1_000 });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  MotionGlobalConfig.skipAnimations = false;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("does not call a message sent after a long rest quiet", () => {
  show(SETTLED);
  show(SETTLED, { working: true, pendingMessages: [{ text: "Now the tests" }] as never });
  pass(1);
  expect(quiet()).toBe(false);
  pass(40);
  expect(quiet()).toBe(false);
});

it("does not call the first message of a chat left open quiet", () => {
  const opened = [event(1, 0, "session.model_changed", { title: "Model changed" })];
  show(opened);
  show(opened, { working: true, pendingMessages: [{ text: "Hello" }] as never });
  pass(1);
  expect(quiet()).toBe(false);
});

it("says so once the running turn itself has been silent long enough", () => {
  show(SETTLED);
  show(SETTLED, { working: true, pendingMessages: [{ text: "Now the tests" }] as never });
  pass(47);
  expect(quiet()).toBe(true);
});

it("counts again from the turn's newest event", () => {
  show(SETTLED);
  show(SETTLED, { working: true });
  pass(30);
  const replied = [...SETTLED, ask(3, 10 * MINUTE, "Now the tests"), say(4, 10 * MINUTE + 30, "Looking.")];
  show(replied, { working: true });
  pass(30);
  expect(quiet()).toBe(false);
  pass(20);
  expect(quiet()).toBe(true);
});

it("starts over in another chat", () => {
  show(SETTLED, { working: true });
  pass(47);
  expect(quiet()).toBe(true);
  const other = { ...session, id: "other" } as Session;
  show(SETTLED.map(item => ({ ...item, sessionId: "other" })), { session: other, working: true });
  pass(1);
  expect(quiet()).toBe(false);
});

it("stays silent while the turn waits for the reader's answer", () => {
  const asking = [...SETTLED, ask(3, 10 * MINUTE, "Clean up"), event(4, 10 * MINUTE, "approval.requested", { status: "pending", title: "Run rm -rf target", data: { requestId: "r1", command: "rm -rf target" } })];
  show(asking, { working: true });
  pass(5 * MINUTE);
  expect(host.textContent).toContain("rm -rf target");
  expect(quiet()).toBe(false);
});

it("stays silent while the context compacts", () => {
  show([...SETTLED, event(3, 10 * MINUTE, "context.compacting", { status: "running", data: { harness: "claude" } })], { working: true });
  pass(2 * MINUTE);
  expect(host.textContent).toContain("Compacting context");
  expect(quiet()).toBe(false);
});
