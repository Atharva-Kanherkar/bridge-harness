import { describe, expect, it, vi } from "vitest";
import { backgroundOutcome, createBackgroundWorkStore, describeBackgroundTask, formatElapsed, liveBackgroundItems, redirectTargets, runtimeIsActive } from "./backgroundTasks";
import { reduceConversation, type ConversationItem } from "./conversation";
import { asWireKind } from "./transcript/wire";
import type { AgentEvent } from "./types";

const NOW = Date.parse("2026-11-12T10:00:00Z");
const SHELL = "bun install >/tmp/bu-install.log 2>&1; (bun run build > /tmp/bu-build.log 2>&1; bun run test > /tmp/bu-test.log 2>&1)";

const event = (id: number, kind: string, overrides: Partial<AgentEvent> = {}): AgentEvent => ({
  id, sessionId: "s", sequence: id, protocolVersion: 1, kind: asWireKind(kind), itemId: `i-${id}`,
  role: null, status: "completed", title: null, text: null, data: {}, providerMeta: {},
  createdAt: "2026-11-12T09:55:46Z", ...overrides,
});

const task = (itemId: string, overrides: Partial<AgentEvent> = {}, data: Record<string, unknown> = {}): AgentEvent => event(1, "tool.started", {
  itemId, title: "Install, build and test", status: "inProgress", ...overrides,
  data: { type: "backgroundTask", backgroundTask: true, background: true, command: SHELL, ...data },
});

const item = (...events: AgentEvent[]): ConversationItem => {
  const items = reduceConversation(events);
  return items[items.length - 1];
};

describe("background task helpers", () => {
  it("reads the files a shell command writes into, without /dev/null or fd copies", () => {
    expect(redirectTargets(SHELL)).toEqual(["/tmp/bu-install.log", "/tmp/bu-build.log", "/tmp/bu-test.log"]);
    expect(redirectTargets("until grep -q done /tmp/x.log 2>/dev/null; do sleep 20; done")).toEqual([]);
    expect(redirectTargets("echo \"build exit $?\" >> /tmp/bu-build.log")).toEqual(["/tmp/bu-build.log"]);
    expect(redirectTargets(undefined)).toEqual([]);
  });

  it("formats elapsed time at the grain a person reads it", () => {
    expect(formatElapsed(0)).toBe("0s");
    expect(formatElapsed(59_900)).toBe("59s");
    expect(formatElapsed(61_000)).toBe("1m 01s");
    expect(formatElapsed(3_725_000)).toBe("1h 02m");
  });

  it("names the task's own item for a Stop, even when its key is the launcher's", () => {
    const view = describeBackgroundTask(item(task("background-task:b1", {}, { sourceCallId: "toolu_launch", taskId: "b1" })), NOW);
    expect(view.key).toBe("toolu_launch");
    expect(view.itemId).toBe("background-task:b1");
    expect(view.stopFailure).toBeUndefined();
    const refused = describeBackgroundTask(item(task("exec", {}, { stopError: "Process is not running", stopFailedAt: "2026-12-16T10:00:00Z" })), NOW);
    expect(refused.stopFailure).toEqual({ reason: "Process is not running", at: "2026-12-16T10:00:00Z" });
  });

  it("names a task by what it is for, not by its shell", () => {
    const view = describeBackgroundTask(item(task("t")), NOW);
    expect(view.label).toBe("Install, build and test");
    expect(view.elapsedMs).toBe(254_000);
    expect(view.detail).toBe("Writing to bu-test.log");
    expect(view.logFiles).toEqual(["bu-install.log", "bu-build.log", "bu-test.log"]);
  });

  it("falls back past a provider's tool name to the command", () => {
    const view = describeBackgroundTask(item(task("t", { title: "Bash" }, { command: "cargo test --workspace" })), NOW);
    expect(view.label).toBe("cargo test --workspace");
  });

  it("prefers reported progress, then the newest output line, and drops news that repeats the label", () => {
    expect(describeBackgroundTask(item(task("t", {}, { progress: "Running bridge-core tests" })), NOW).detail).toBe("Running bridge-core tests");
    expect(describeBackgroundTask(item(task("t", { text: "one\ntwo\n" }, { aggregatedOutput: "one\ntwo\n" })), NOW).detail).toBe("two");
    expect(describeBackgroundTask(item(task("t", {}, { command: "sleep 60", progress: "Install, build and test" })), NOW).detail).toBeUndefined();
  });

  it("calls a passive watcher watching", () => {
    expect(describeBackgroundTask(item(task("w", {}, { passive: true })), NOW).kind).toBe("watching");
  });

  it("announces only outcomes the runtime reported", () => {
    const ended = (status: string, data: Record<string, unknown> = {}) => backgroundOutcome(item(task("t"), event(2, "tool.completed", { itemId: "t", status, data: { background: false, ...data } })));
    expect(ended("completed")).toBe("done");
    expect(ended("failed")).toBe("failed");
    expect(ended("completed", { exitCode: 1 })).toBe("failed");
    expect(ended("stopped")).toBe("stopped");
    // A stop the person asked for exits non-zero; it is still their stop.
    expect(ended("stopped", { exitCode: 143, stopped: true })).toBe("stopped");
    expect(ended("unknown")).toBeUndefined();
    expect(ended("backgrounded")).toBeUndefined();
    expect(backgroundOutcome(item(task("t")))).toBeUndefined();
  });
});

describe("live background work", () => {
  const live = { turnActive: false, latestTurn: 0, runtimeActive: true };

  it("treats an ended or read-only chat as having no running work", () => {
    expect(runtimeIsActive("running")).toBe(true);
    expect(runtimeIsActive(null)).toBe(true);
    for (const status of ["stopped", "failed", "completed", "cancelled"]) expect(runtimeIsActive(status)).toBe(false);
    expect(runtimeIsActive("running", true)).toBe(false);
  });

  it("keeps running background tasks once each, and drops finished ones", () => {
    const running = item(task("a"));
    const finished = item(task("b"), event(2, "tool.completed", { itemId: "b", status: "completed", data: { background: false } }));
    const launcher = item(task("background-task:c", {}, { sourceCallId: "toolu_c" }));
    const sibling = item(task("toolu_c", {}, { sourceCallId: "toolu_c" }));
    expect(liveBackgroundItems([running, finished, launcher, sibling], live).map(entry => entry.identity)).toEqual(["a", "toolu_c"]);
  });

  it("shows nothing once the runtime is gone, and honours the caller's filter", () => {
    const running = item(task("a"));
    expect(liveBackgroundItems([running], { ...live, runtimeActive: false })).toEqual([]);
    expect(liveBackgroundItems([running], live, () => false)).toEqual([]);
  });
});

describe("background work store", () => {
  const work = (scope: string, signature: string, outcome?: "done") => ({ scope, items: [], signature, outcomeOf: () => outcome });

  it("wakes readers only when the task list changes", () => {
    const store = createBackgroundWorkStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.publish(work("s", "a"));
    expect(listener).toHaveBeenCalledTimes(1);
    store.publish(work("s", "a", "done"));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.read()?.outcomeOf("k")).toBe("done");
    store.publish(work("s", "b"));
    expect(listener).toHaveBeenCalledTimes(2);
    store.publish(work("other", "b"));
    expect(listener).toHaveBeenCalledTimes(3);
    expect(store.read()?.scope).toBe("other");
  });

  it("stops calling a reader that unsubscribed", () => {
    const store = createBackgroundWorkStore();
    const listener = vi.fn();
    store.subscribe(listener)();
    store.publish(work("s", "a"));
    expect(listener).not.toHaveBeenCalled();
  });
});
