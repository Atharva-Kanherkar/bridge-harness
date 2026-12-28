import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockBenchCandidates, mockBenchResult, mockBenchRun, mockCancelBench, mockListBenchRuns, mockStartBench, onMockBenchProgress, resetMockBench } from "./benchMock";
import type { BenchProgress } from "./bench";

const PACE = 10;
beforeEach(() => { vi.useFakeTimers(); resetMockBench(PACE); });
afterEach(() => { resetMockBench(); vi.useRealTimers(); });
const start = (taskIds: string[], budgetCents = 5_000) => mockStartBench({ taskIds, harness: "codex", model: "gpt-5.6-terra", budgetCents }).run.runId;

describe("the preview's benchmark", () => {
  it("walks every phase and finishes", () => {
    const seen: BenchProgress[] = [];
    onMockBenchProgress(progress => seen.push(progress));
    const runId = start(["task-1", "task-3"]);
    vi.advanceTimersByTime(PACE * 20);
    expect(seen.filter(entry => entry.taskId === "task-1").map(entry => entry.phase)).toEqual(["preparing", "replaying", "grading", "done"]);
    const { run, results } = mockBenchRun(runId);
    expect(run.status).toBe("completed");
    expect(run.report).toMatchObject({ tasks: 2, resolved: 1, unresolved: 1, pending: 0, successBps: 5_000 });
    expect(run.spentMicrousd).toBe(results.reduce((sum, result) => sum + result.costMicrousd, 0));
  });

  it("searches for a counterexample only when asked, and never after a failure", () => {
    const { runId } = mockStartBench({ taskIds: ["task-1", "task-3", "task-4"], harness: "codex", model: "gpt-5.6-terra", budgetCents: 5_000 }, true).run;
    vi.advanceTimersByTime(PACE * 30);
    const { run, results } = mockBenchRun(runId);
    expect(results.map(result => [result.verdict, result.tier, result.tiers.length])).toEqual([["resolved", "proof", 4], ["unresolved", "reference_review", 3], ["counterexample", "proof", 4]]);
    expect(run.report).toMatchObject({ resolved: 1, unresolved: 1, counterexamples: 1, successBps: 3_333, resolvedByTier: [{ tier: "proof", results: 1 }] });
    expect(run.tiers).toContain("proof");
    expect(mockListBenchRuns().runs.at(-1)!.tiers).not.toContain("proof");
  });

  it("stops when cancelled and grades nothing more", () => {
    const runId = start(["task-1", "task-2", "task-3"]);
    vi.advanceTimersByTime(PACE * 5);
    expect(mockCancelBench(runId).run.status).toBe("cancelled");
    const { report } = mockBenchRun(runId).run;
    vi.advanceTimersByTime(PACE * 50);
    expect(mockBenchRun(runId).run.report).toEqual(report);
    expect(report.pending).toBe(2);
  });

  it("stops at its limit", () => {
    const runId = start(["task-1", "task-2", "task-3"], 100);
    vi.advanceTimersByTime(PACE * 50);
    expect(mockBenchRun(runId).run).toMatchObject({ status: "budget_reached", report: { pending: 2 } });
  });

  it("runs one at a time, and answers only for what it knows", () => {
    start(["task-1"]);
    expect(() => start(["task-2"])).toThrow(/already running/);
    expect(() => mockBenchRun("nope")).toThrow();
    expect(() => mockBenchResult("run-opus", "nope")).toThrow();
    expect(mockListBenchRuns().runs[0].status).toBe("running");
  });

  it("filters chats to the ones asked for", () => {
    const found = mockBenchCandidates({ sessionIds: ["session-1", "session-interrupted", "unknown"] });
    expect(found.tasks.map(task => task.sessionId)).toEqual(["session-1"]);
    expect(found.excluded.map(chat => chat.reason)).toEqual(["no_outcome"]);
  });
});
