import { describe, expect, it } from "vitest";
import {
  canBenchmark, compareRuns, decidingTier, estimateWords, evidenceShort, incomparable, parseLimit, patchFiles, PHASE_LABEL, roughly, seconds, shareCard, shareText, successWords, suggestedLimitCents, TIER_LABEL, TIER_SHORT, VERDICT_LABEL,
} from "./bench";
import { mockBenchRun, resetMockBench } from "./benchMock";
import type { BenchEstimate, BenchPhase, BenchResult, BenchRun, BenchRunDetail, BenchTier, BenchTierStatus, BenchVerdict } from "./protocol/generated/protocol";

resetMockBench();
const opus = () => mockBenchRun("run-opus");
const estimate = (over: Partial<BenchEstimate> = {}): BenchEstimate => ({ tokens: 2_000_000, costMicrousd: 4_000_000, wallMs: 600_000, guessedTasks: 0, judge: null, ...over });

describe("what can be compared", () => {
  const base = opus().run;
  const other = (over: Partial<BenchRun>): BenchRun => ({ ...base, runId: "other", ...over });

  it("allows the same chats and grader, whoever reviewed", () => {
    expect(incomparable(base, other({}))).toBeNull();
    expect(incomparable(base, other({ comparisonKey: "another reviewer" }))).toBeNull();
  });

  it("refuses other chats, another grader, a live run and a run with no verdicts", () => {
    expect(incomparable(base, other({ taskSetKey: "x" }))).toBe("Ran on other chats");
    // A grader change also changes the task key; the reason names the cause.
    expect(incomparable(base, other({ taskSetKey: "x", graderVersion: 2 }))).toMatch(/another version/);
    expect(incomparable(base, other({ status: "running" }))).toBe("Still running");
    expect(incomparable(base, other({ report: { ...base.report, resolved: 0, unresolved: 0, infraErrors: 8 } }))).toBe("It has no verdicts");
  });
});

/** A run from `verdict` and tiers per chat: `null` is a chat never graded. */
function run(id: string, comparisonKey: string, chats: ([BenchVerdict, Partial<Record<BenchTier, BenchTierStatus>>] | null)[]): BenchRunDetail {
  const from = opus();
  const results = chats.map((chat, at): BenchResult => ({
    ...from.results[at], verdict: chat?.[0] ?? null, phase: chat ? "done" : "queued", costMicrousd: chat ? 1_000_000 * (at + 1) : 0, wallMs: chat ? 60_000 : 0, correctiveTurns: 1,
    tiers: Object.entries(chat?.[1] ?? {}).map(([tier, status]) => ({ tier: tier as BenchTier, status, summary: "" })),
  }));
  return { run: { ...from.run, runId: id, comparisonKey }, results };
}

describe("side by side", () => {
  it("counts only the chats every run gave a verdict on", () => {
    // Stopped after two easy chats, the second run must not read as 100%.
    const all = run("a", "k", [["resolved", {}], ["resolved", {}], ["unresolved", {}], ["unresolved", {}]]);
    const stopped = run("b", "k", [["resolved", {}], ["resolved", {}], null, ["infra_error", {}]]);
    const result = compareRuns([all, stopped]);
    expect(result.basis).toBe("verdicts");
    expect(result.tasks).toHaveLength(2);
    expect(result.left).toBe(2);
    expect(result.runs.map(entry => entry.resolved)).toEqual([2, 2]);
    expect(result.runs[0]).toMatchObject({ costMicrousd: 1_500_000, wallMs: 60_000, correctiveTurns: 2 });
  });

  it("falls back to the tests both runs have when the reviewers differ", () => {
    const left = run("a", "opus judged", [
      ["unresolved", { checks: "passed", hidden_tests: "passed", reference_review: "failed" }],
      ["resolved", { checks: "passed", hidden_tests: "passed", reference_review: "passed" }],
      ["resolved", { checks: "unavailable", hidden_tests: "unavailable", reference_review: "passed" }],
      ["resolved", { checks: "passed", hidden_tests: "unavailable" }],
    ]);
    const right = run("b", "gpt judged", [
      ["resolved", { checks: "passed", hidden_tests: "passed", reference_review: "passed" }],
      ["unresolved", { checks: "passed", hidden_tests: "failed", reference_review: "failed" }],
      ["resolved", { checks: "passed", reference_review: "passed" }],
      ["unresolved", { checks: "passed", hidden_tests: "failed" }],
    ]);
    const { basis, tasks, left: dropped } = compareRuns([left, right]);
    expect(basis).toBe("tests");
    // Chat 3 has no test both could use. Chat 4 compares on checks alone: the
    // hidden tests failed in one run but were unusable in the other.
    expect(tasks.map(entry => entry.verdicts)).toEqual([["resolved", "resolved"], ["resolved", "unresolved"], ["resolved", "resolved"]]);
    expect(dropped).toBe(1);
  });

  it("never takes a test result from a chat with no verdict", () => {
    const broken = run("a", "x", [["infra_error", { checks: "passed" }]]);
    const fine = run("b", "y", [["resolved", { checks: "passed" }]]);
    expect(compareRuns([broken, fine]).tasks).toEqual([]);
  });

  it("has nothing to say about no runs", () => expect(compareRuns([])).toEqual({ basis: "verdicts", tasks: [], runs: [], left: 0 }));
});

describe("the estimate in words", () => {
  it("never shows an unknown cost as free", () => {
    expect(estimateWords(estimate({ tokens: 0, costMicrousd: null, guessedTasks: 3 }), 3)).toMatchObject({ cost: "Unknown", tokens: "Unknown" });
    expect(estimateWords(estimate({ costMicrousd: 0, guessedTasks: 3 }), 3).cost).toBe("Unknown");
    const unpriced = estimateWords(estimate({ costMicrousd: null }), 3);
    expect(unpriced.cost).toBe("Unknown");
    expect(unpriced.tokens).toBe("2M");
    expect(unpriced.note).toMatch(/no price/);
  });

  it("says when some chats are guessed", () => {
    expect(estimateWords(estimate(), 3)).toEqual({ cost: "$4.00", tokens: "2M", note: undefined });
    expect(estimateWords(estimate({ guessedTasks: 1 }), 3).note).toBe("1 chat recorded no usage and counts as typical.");
  });

  it("leaves room above it and never suggests less than a dollar", () => {
    expect(suggestedLimitCents(estimate(), 3)).toBe(600);
    expect(suggestedLimitCents(estimate({ costMicrousd: 10 }), 3)).toBe(100);
    expect(suggestedLimitCents(estimate({ costMicrousd: null }), 3)).toBe(500);
    expect(suggestedLimitCents(undefined, 3)).toBe(500);
  });

  it("reads a typed limit and refuses what is not one", () => {
    expect([parseLimit("2"), parseLimit("$2.50"), parseLimit(" 1 ")]).toEqual([200, 250, 100]);
    for (const text of ["", "0", "0.99", "-3", "1e3", "2.505", "two", "99999999", "NaN"]) expect(parseLimit(text), text).toBeNull();
  });
});

describe("the tier a verdict comes from", () => {
  const tiers = (...statuses: [BenchTier, BenchTierStatus][]) => statuses.map(([tier, status]) => ({ tier, status, summary: "" }));

  it("is the failed one, not a stronger one that passed", () => {
    expect(decidingTier({ verdict: "unresolved", tier: "reference_review", tiers: tiers(["checks", "passed"], ["hidden_tests", "failed"], ["reference_review", "passed"]) })).toBe("hidden_tests");
    expect(decidingTier({ verdict: "unresolved", tier: "reference_review", tiers: tiers(["hidden_tests", "failed"], ["reference_review", "failed"]) })).toBe("reference_review");
    expect(decidingTier({ verdict: "unresolved", tier: "hidden_tests", tiers: tiers(["hidden_tests", "failed"], ["reference_review", "unavailable"]) })).toBe("hidden_tests");
  });

  it("is the strongest that passed, and nothing without a verdict", () => {
    expect(decidingTier({ verdict: "resolved", tier: "hidden_tests", tiers: tiers(["checks", "passed"], ["hidden_tests", "passed"], ["reference_review", "unavailable"]) })).toBe("hidden_tests");
    expect(decidingTier({ verdict: "infra_error", tier: null, tiers: tiers(["checks", "unavailable"]) })).toBeNull();
    expect(decidingTier({ verdict: null, tier: null, tiers: [] })).toBeNull();
  });
});

describe("words", () => {
  it("has one for every phase and verdict, and none of them claims proof", () => {
    const phases: BenchPhase[] = ["queued", "preparing", "replaying", "grading", "done", "failed"];
    expect(phases.map(phase => PHASE_LABEL[phase])).toEqual(["Waiting", "Making a copy", "Working", "Grading", "Done", "Failed"]);
    expect(VERDICT_LABEL.infra_error).toBe("No verdict");
    expect(JSON.stringify([PHASE_LABEL, VERDICT_LABEL, Object.values(TIER_LABEL), Object.values(TIER_SHORT)])).not.toMatch(/prov|verif/i);
  });

  it("states a success rate with what it is out of", () => {
    const { run: base } = opus();
    expect(successWords(base)).toEqual({ rate: "88%", of: "7 of 8 chats" });
    const infra = { ...base, report: { ...base.report, resolved: 1, unresolved: 0, infraErrors: 7 } };
    expect(successWords(infra)).toEqual({ rate: "100%", of: "1 of 1 chat" });
    expect(successWords({ ...base, report: { ...base.report, resolved: 0, unresolved: 0 } }).rate).toBe("None yet");
  });

  it("formats time", () => {
    expect([seconds(900), seconds(61_000), seconds(3_660_000)]).toEqual(["1s", "1m 01s", "1h 01m"]);
    expect([roughly(1_000), roughly(1_920_000), roughly(5_400_000), roughly(7_200_000)]).toEqual(["About 1 min", "About 32 min", "About 1 h 30 min", "About 2 h"]);
  });

  it("offers a benchmark only where Bridge can isolate the agent", () => {
    expect(["codex", "claude", "opencode"].every(canBenchmark)).toBe(true);
    expect(["cursor", "grok", "antigravity", ""].some(canBenchmark)).toBe(false);
  });
});

describe("the shared card", () => {
  it("carries nothing of the person's work, whatever the run holds", () => {
    const secret = "/Users/ada/secret-repo/src/launch.ts";
    const { run: base } = opus();
    const hostile: BenchRun = { ...base, error: `failed at ${secret}`, taskSetKey: secret, comparisonKey: secret, model: secret, judge: { harness: "codex", model: "C:\\Users\\ada\\judge.gguf" } };
    const text = shareText(shareCard(hostile, [], harness => harness));
    expect(text).not.toMatch(/ada|secret-repo|\/Users|src\/|\\/);
    expect(text).toContain("launch.ts (claude, high effort): 7 of 8 resolved");
    expect(text).toContain("Reviewed by judge.gguf.");
  });

  it("keeps a provider's model id, which has a slash but is not a path", () => {
    const { run: base } = opus();
    expect(shareCard({ ...base, model: "openai/gpt-5.4-mini" }, [], harness => harness).model).toBe("openai/gpt-5.4-mini");
  });

  it("says what is weak or missing, and that it is not proof", () => {
    const card = shareCard(mockBenchRun("run-sonnet").run, [], harness => harness);
    expect(card.facts).toContainEqual({ label: "Resolved, checks only", value: "1" });
    expect(card.facts).toContainEqual({ label: "No verdict", value: "1" });
    expect(card.note).toMatch(/not proof/);
  });
});

describe("patches by file", () => {
  it("splits on file headers and keeps each whole", () => {
    const one = "diff --git a/src/a b.ts b/src/a b.ts\n--- a/src/a b.ts\n+++ b/src/a b.ts\n@@ -1 +1 @@\n-x\n+y";
    const two = "diff --git a/old.rs b/new.rs\nrename from old.rs\nrename to new.rs";
    expect([...patchFiles(`${one}\n${two}\n`)]).toEqual([["src/a b.ts", one], ["new.rs", `${two}\n`]]);
    expect(patchFiles("").size).toBe(0);
  });

  it("is not fooled by a header inside a changed line", () => {
    const patch = "diff --git a/x b/x\n@@ -1 +1 @@\n+diff --git a/y b/y";
    expect([...patchFiles(patch).keys()]).toEqual(["x"]);
  });
});

describe("a counterexample", () => {
  const base = opus().run;
  const report = { ...base.report, resolved: 3, unresolved: 0, counterexamples: 1, resolvedByTier: [{ tier: "proof" as const, results: 3 }] };

  it("counts in the success rate, on the run, the card and a comparison", () => {
    expect(successWords({ ...base, report })).toEqual({ rate: "75%", of: "3 of 4 chats" });
    const card = shareCard({ ...base, report }, [], harness => harness);
    expect(card.headline).toBe("3 of 4 resolved");
    expect(card.facts).toContainEqual({ label: "Resolved, no counterexample found", value: "3" });
    expect(incomparable(base, { ...base, report: { ...report, resolved: 0 } })).toBeNull();
    const result = compareRuns([run("a", "k", [["counterexample", { proof: "failed" }]]), run("b", "k", [["resolved", { proof: "passed" }]])]);
    expect(result.tasks[0].verdicts).toEqual(["unresolved", "resolved"]);
  });

  it("is decided by the search, and a row never says none was found", () => {
    const found = { verdict: "counterexample" as const, tier: "proof" as const, tiers: [{ tier: "checks" as const, status: "passed" as const, summary: "" }, { tier: "proof" as const, status: "failed" as const, summary: "" }] };
    expect(decidingTier(found)).toBe("proof");
    expect(evidenceShort(found)).toBe("A failing test");
    expect(evidenceShort({ verdict: "resolved", tier: "proof" })).toBe("No counterexample found");
    expect(evidenceShort({ verdict: "infra_error", tier: null })).toBeNull();
  });
});
