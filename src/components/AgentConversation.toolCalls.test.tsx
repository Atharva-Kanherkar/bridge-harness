// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MotionGlobalConfig } from "framer-motion";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ToolCallsInChat } from "../protocol/generated/protocol";
import { SHOW_THINKING_EVENT, writeToolCallsInChat } from "../transcriptSettings";
import { asWireKind } from "../transcript/wire";
import type { AgentEvent, Session } from "../types";
import { AgentConversation } from "./AgentConversation";

// Contract: testing/feat-tool-calls-in-chat.md, T2 to T10 and T12, through the
// real transcript.

const session = {
  id: "s", workspaceId: "w", harness: "codex", label: "Chat", status: "working",
  startedAt: "now", endedAt: null, contextPercent: null, usagePercent: null,
  metricSource: "reported", model: "gpt-5.6-luna", restorationMode: "fresh",
  continuationFidelity: "native", kind: "chat",
} as unknown as Session;

const START = Date.now();
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();
const event = (id: number, kind: string, overrides: Partial<AgentEvent> = {}): AgentEvent => ({
  id, sessionId: "s", sequence: id, protocolVersion: 1, kind: asWireKind(kind), itemId: `i-${id}`,
  role: null, status: "completed", title: null, text: null, data: {}, providerMeta: {}, createdAt: at(id), ...overrides,
});
const ask = (id: number, text: string) => event(id, "message.completed", { role: "user", text });
const say = (id: number, text: string) => event(id, "message.completed", { role: "assistant", text });
const ran = (id: number, command: string, exitCode = 0) => event(id, "command.completed", {
  title: command, status: exitCode ? "failed" : "completed",
  data: { type: "commandExecution", command, exitCode, durationMs: 400, aggregatedOutput: "" },
});
const runs = (id: number, command: string) => event(id, "command.started", { title: command, status: "inProgress", data: { type: "commandExecution", command, status: "inProgress" } });
const edited = (id: number, path: string) => event(id, "file_change.completed", {
  title: path, data: { path, additions: 2, deletions: 1, patch: "@@ -1,1 +1,2 @@\n-a\n+b\n+c" },
});

const FIRST = [ask(1, "Fix the retry budget"), say(2, "Reading the policy first."), ran(3, "rg retry"), ran(4, "cargo test", 1), edited(5, "src/policy.rs"), say(6, "The budget is capped now.")];

let host: HTMLDivElement;
let root: Root;
const show = (events: AgentEvent[], props: Partial<Parameters<typeof AgentConversation>[0]> = {}) => act(() => {
  root.render(<AgentConversation session={session} events={events} onResolve={() => {}} working={false} {...props} />);
});
const choose = (mode: ToolCallsInChat) => act(() => { writeToolCallsInChat(mode); window.dispatchEvent(new Event(SHOW_THINKING_EVENT)); });
/** A row that left is drawn until its exit has run. */
const leave = () => act(async () => { await new Promise(done => { setTimeout(done, 60); }); });
const text = () => host.textContent ?? "";
const groups = () => host.querySelectorAll("[data-activity-group]").length;

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value), removeItem: (key: string) => store.delete(key) });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  MotionGlobalConfig.skipAnimations = true;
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

it("switches an open chat through the four modes and back", async () => {
  show(FIRST);
  expect(groups()).toBe(1);
  const before = text();

  choose("hideSuccessful");
  await leave();
  expect(groups()).toBe(1);
  expect(text()).toContain("cargo test");
  expect(text()).toContain("Reading the policy first.");

  choose("hideAll");
  await leave();
  expect(groups()).toBe(0);
  expect(text()).toContain("Reading the policy first.");
  expect(text()).toContain("The budget is capped now.");

  choose("zen");
  await leave();
  expect(groups()).toBe(0);
  expect(text()).not.toContain("Reading the policy first.");
  expect(text()).toContain("Fix the retry budget");
  expect(text()).toContain("The budget is capped now.");
  // What the turn changed is the turn's, not a tool call.
  expect(text()).toContain("policy.rs");

  choose("showAll");
  await leave();
  expect(groups()).toBe(1);
  expect(text()).toBe(before);
});

it("says Working while the turn works out of sight, and leaves nothing behind once it ends", async () => {
  writeToolCallsInChat("zen");
  const second = [...FIRST, ask(7, "Now the tests")];
  show(second, { working: true });
  expect(text()).toContain("Thinking");

  const busy = [...second, say(8, "Looking at the suite."), runs(9, "cargo test --all")];
  show(busy, { working: true });
  expect(text()).toContain("Working");
  expect(text()).not.toContain("Looking at the suite.");
  expect(text()).not.toContain("cargo test --all");
  expect(text()).toContain("The budget is capped now.");

  show([...busy, ran(10, "cargo test --all"), say(11, "All green.")], { working: false });
  await leave();
  expect(text()).toContain("All green.");
  expect(text()).not.toContain("Working");
});

it("keeps to one live row while it hides calls, thoughts at the foot of the turn included", () => {
  const thinks = (id: number, status: string) => event(id, status === "streaming" ? "reasoning.started" : "reasoning.completed", { itemId: "r", status, text: "Checking the cap" });
  const live = () => [...host.querySelectorAll("[data-live-row]")];
  for (const mode of ["hideSuccessful", "hideAll", "zen"] as const) {
    writeToolCallsInChat(mode);
    for (const more of [[], [thinks(8, "streaming")], [thinks(8, "completed")], [thinks(8, "completed"), runs(9, "git status")]]) {
      show([...FIRST, ask(7, "Now the tests"), ...more], { working: true });
      expect(live(), `${mode} after ${more.length}`).toHaveLength(1);
      expect(live()[0].hasAttribute("data-turn-status")).toBe(true);
      expect(host.querySelectorAll(".harness-mark-live")).toHaveLength(1);
      expect(text()).not.toContain("Checking the cap");
    }
  }
});

it("keeps the last answer on screen between Send and the message's own row", () => {
  writeToolCallsInChat("zen");
  show(FIRST);
  show(FIRST, { working: true, pendingMessages: [{ text: "Now the tests" }] as never });
  expect(text()).toContain("The budget is capped now.");
  expect(text()).toContain("Thinking");
});

it("gives way to a question, which is the reason the turn waits", () => {
  writeToolCallsInChat("hideAll");
  const asking = [...FIRST, ask(7, "Clean up"), runs(8, "rm -rf target"), event(9, "approval.requested", { status: "pending", title: "Run rm -rf target", data: { requestId: "r1", command: "rm -rf target" } })];
  vi.useFakeTimers({ now: Date.parse(at(60)) });
  show(asking, { working: true });
  act(() => { vi.advanceTimersByTime(3_000); });
  expect(text()).toContain("rm -rf target");
  expect(text()).not.toContain("Working");
});

it("does not call a turn quiet while a hidden call is still running", () => {
  writeToolCallsInChat("hideAll");
  vi.useFakeTimers({ now: Date.parse(at(600)) });
  show([...FIRST, ask(7, "Build it"), runs(8, "cargo build")], { working: true });
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(text()).toContain("Working");
  expect(text()).not.toContain("gone quiet");
});

it("closes a turn that left no words under the person's message", () => {
  const silent = [ask(1, "Rename it"), edited(2, "src/name.rs")];
  writeToolCallsInChat("hideAll");
  show(silent);
  expect(groups()).toBe(0);
  expect(text()).toContain("Rename it");
  expect(text()).toContain("name.rs");
});

it("takes a card of workers away whole, and keeps the worker that failed", async () => {
  const spawn = (id: number, child: string) => event(id, "delegation.spawned", { itemId: `spawn-${child}`, role: "system", status: "working", title: `Delegated to ${child}`, text: `Objective ${child}`, data: { childSessionId: child, harness: "codex" } });
  const failed = event(5, "delegation.result", { itemId: "result-c", role: "system", status: "failed", title: "Worker result", text: "The build broke", data: { childSessionId: "gamma", delivered: true, status: "failed" } });
  show([ask(1, "Split it up"), spawn(2, "alpha"), spawn(3, "beta"), spawn(4, "gamma"), failed, say(6, "One of three failed.")]);
  expect(text()).toContain("3 workers");
  choose("zen");
  await leave();
  expect(text()).not.toContain("3 workers");
  expect(text()).not.toContain("alpha");
  expect(text()).not.toContain("beta");
  expect(text()).toContain("Split it up");
  expect(text()).toMatch(/failed/i);
  expect(text()).toContain("One of three failed.");
});
