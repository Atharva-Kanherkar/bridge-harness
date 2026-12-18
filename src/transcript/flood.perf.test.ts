import { cpuUsage } from "node:process";
import { describe, expect, it } from "vitest";
import { normalizeAgentEvent } from "./codec";
import { groupItems } from "./grouping";
import { reduceTranscript } from "./reducer";
import { floodStream, FLOOD_STEPS } from "./fixtures/codexFlood";

const BUDGET_MS = 50;
const PASSES = 5;
const WARMUP_PASSES = 3;
const BATCH_SIZE = 10;

function flushWork(steps: number) {
  const events = floodStream(steps).map(normalizeAgentEvent);
  return () => groupItems(reduceTranscript(events));
}

function sampleMs(work: () => unknown): number {
  const started = cpuUsage();
  for (let run = 0; run < BATCH_SIZE; run += 1) work();
  const elapsed = cpuUsage(started);
  return (elapsed.user + elapsed.system) / 1000 / BATCH_SIZE;
}

function median(samples: number[]): number {
  return samples.sort((left, right) => left - right)[Math.floor(samples.length / 2)];
}

function medianMs(work: () => unknown): number {
  for (let pass = 0; pass < WARMUP_PASSES; pass += 1) work();
  return median(Array.from({ length: PASSES }, () => sampleMs(work)));
}

function growthRatio(smallWork: () => unknown, largeWork: () => unknown): number {
  for (let pass = 0; pass < WARMUP_PASSES; pass += 1) {
    smallWork();
    largeWork();
  }
  return median(Array.from({ length: PASSES }, (_, pass) => {
    let small: number;
    let large: number;
    if (pass % 2 === 0) {
      small = sampleMs(smallWork);
      large = sampleMs(largeWork);
    } else {
      large = sampleMs(largeWork);
      small = sampleMs(smallWork);
    }
    return large / Math.max(small, 0.5);
  }));
}

describe("a hundred-step turn, reduced and grouped", () => {
  it("stays bounded in top-level rows as the steps pile up", () => {
    for (const steps of [10, 100, 400, 1000]) {
      const rows = groupItems(reduceTranscript(floodStream(steps).map(normalizeAgentEvent)));
      expect(rows, `${steps} steps drew ${rows.length} top-level rows`).toHaveLength(5);
    }
  });

  it("puts every call in the one group rather than losing any", () => {
    const rows = groupItems(reduceTranscript(floodStream().map(normalizeAgentEvent)));
    const group = rows.find(row => row.kind === "group");
    expect(group?.kind).toBe("group");
    expect(group && group.kind === "group" && group.items).toHaveLength(FLOOD_STEPS * 2 - 1);
  });

  it("does one flush's work well inside the budget", () => {
    const elapsed = medianMs(flushWork(FLOOD_STEPS));
    expect(elapsed, `reduce + group of ${FLOOD_STEPS} steps took ${elapsed.toFixed(1)}ms`).toBeLessThan(BUDGET_MS);
  });

  it("grows with the turn rather than with the square of it", () => {
    const ratio = growthRatio(flushWork(100), flushWork(1000));
    expect(ratio, `1000 steps cost ${ratio.toFixed(1)}x the CPU time that 100 did`).toBeLessThan(30);
  });
});
