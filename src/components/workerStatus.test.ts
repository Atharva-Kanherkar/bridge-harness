import { describe, expect, it } from "vitest";
import { isBroken, isRunning, isVisibleWorker, isWaiting, workerStatus } from "./workerStatus";
import type { Session, WorkerRuntimeRecord } from "../types";

const session = (over: Partial<Session> = {}): Session => ({
  id: "w1", workspaceId: "ws", harness: "codex", label: "Implementation", status: "working",
  startedAt: null, endedAt: null, contextPercent: null, usagePercent: null, metricSource: "estimated",
  restorationMode: "fresh", continuationFidelity: "native", kind: "worker", parentSessionId: "p", ...over,
});
const runtime = (over: Partial<WorkerRuntimeRecord> = {}): WorkerRuntimeRecord => ({
  sessionId: "w1", parentSessionId: "p", lifecycleState: "working", taskFamily: "implementation",
  compatibilityKey: "k", resultStatus: "pending", retryCount: 0, warmUntil: null,
  worktreePath: null, worktreeBranch: null, lastResult: null, lastActivityAt: null, updatedAt: "now", ...over,
});

describe("workerStatus", () => {
  it("ignores a stale last result while the reused worker is pending", () => {
    const status = workerStatus(session({ status: "working" }), runtime({
      resultStatus: "pending", lifecycleState: "working",
      lastResult: { status: "completed", summary: "previous task done" },
    }));
    expect(status).toMatchObject({ tone: "working", label: "WORKING" });
  });

  it("shows the reported result once the worker has reported", () => {
    expect(workerStatus(session(), runtime({ resultStatus: "reported", lifecycleState: "completed", lastResult: { status: "completed", summary: "done" } })))
      .toMatchObject({ tone: "done", label: "DONE" });
  });

  it("distinguishes a stalled worker from an ordinary failure", () => {
    expect(workerStatus(session(), runtime({ resultStatus: "reported", failureClass: "stalled", lastResult: { status: "failed", summary: "Impl stopped responding (no output for 600s) and was stopped" } })))
      .toMatchObject({ tone: "stalled", label: "STALLED" });
    expect(workerStatus(session(), runtime({ resultStatus: "reported", failureClass: "permanent", lastResult: { status: "failed", summary: "hit a compile error" } })))
      .toMatchObject({ tone: "failed", label: "FAILED" });
  });

  // The classification is Bridge's, sent as a field. It used to be recovered
  // by running /stopped responding/i over a summary Bridge wrote itself, so
  // rewording one `format!` silently downgraded every stall.
  it("does not promote a failure to STALLED on its wording alone", () => {
    expect(workerStatus(session(), runtime({ resultStatus: "reported", lastResult: { status: "failed", summary: "the build stopped responding to signals" } })))
      .toMatchObject({ tone: "failed", label: "FAILED" });
  });

  it("reads an unreadable result as its own state, not a generic failure", () => {
    expect(workerStatus(session(), runtime({ resultStatus: "reported", failureClass: "protocol_invalid", lastResult: { status: "failed", summary: "could not be read" } })))
      .toMatchObject({ label: "UNREADABLE RESULT" });
  });

  // A stop someone chose is not a crash, and rendering it in destructive red
  // made every deliberate cancellation look like a fault.
  it("renders a cancellation as a decision rather than a failure", () => {
    const cancelled = workerStatus(session(), runtime({ resultStatus: "reported", lastResult: { status: "cancelled", summary: "stopped by the user" } }));
    expect(cancelled.label).toBe("CANCELLED");
    expect(cancelled.tone).not.toBe("failed");
  });

  it("treats reported blocked / needs_delegation as waiting, not running", () => {
    const blocked = workerStatus(session(), runtime({ resultStatus: "reported", lastResult: { status: "blocked", summary: "needs approval" } }));
    const needs = workerStatus(session(), runtime({ resultStatus: "reported", lastResult: { status: "needs_delegation", summary: "hand off to verification" } }));
    expect(isWaiting(blocked.tone)).toBe(true);
    expect(isWaiting(needs.tone)).toBe(true);
    expect(isRunning(blocked.tone)).toBe(false);
  });

  it("counts only genuinely-active workers as running and failures as broken", () => {
    expect(isRunning("working")).toBe(true);
    expect(isRunning("waiting")).toBe(false);
    expect(isBroken("stalled")).toBe(true);
    expect(isBroken("failed")).toBe(true);
    expect(isBroken("done")).toBe(false);
  });

  it("hides completed children while retaining failed children", () => {
    expect(isVisibleWorker(session({ status: "completed" }), runtime({ lifecycleState: "completed", resultStatus: "reported", lastResult: { status: "completed" } }))).toBe(false);
    expect(isVisibleWorker(session({ status: "failed" }), runtime({ lifecycleState: "failed", resultStatus: "reported", lastResult: { status: "failed" } }))).toBe(true);
  });
});

it("reads harness child status without inventing a worker runtime", () => {
  expect(workerStatus(session({kind:"harness_subagent"}))).toMatchObject({tone:"working",label:"WORKING"});
  expect(workerStatus(session({kind:"harness_subagent",status:"waiting"}))).toMatchObject({tone:"waiting"});
  expect(workerStatus(session({kind:"harness_subagent",status:"stopped"}))).toMatchObject({label:"INTERRUPTED"});
  expect(workerStatus(session())).toMatchObject({label:"STATUS UNAVAILABLE"});
});

describe("waiting detail", () => {
  it("carries the runtime's waiting reason, worded as the Agents pane words it", () => {
    expect(workerStatus(session({ status: "waiting" }), runtime({ lifecycleState: "waiting", waitingReason: "permission_requested" })))
      .toMatchObject({ tone: "waiting", label: "NEEDS YOU", detail: "waiting: permission requested" });
  });

  it("never invents a reason when the runtime recorded none", () => {
    expect(workerStatus(session({ status: "waiting" }), runtime({ lifecycleState: "waiting" })).detail).toBeUndefined();
    expect(workerStatus(session({ status: "waiting" }), runtime({ lifecycleState: "waiting", waitingReason: "  " })).detail).toBeUndefined();
  });
});
