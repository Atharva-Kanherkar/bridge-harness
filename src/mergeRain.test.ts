import { describe, expect, it } from "vitest";
import type { SessionPullRequest } from "./protocol/generated/protocol";
import { LAST_DROP, MergeWatch, RAIN } from "./mergeRain";

const pr = (number: number, state: SessionPullRequest["state"]) =>
  ({ number, state, url: `https://github.com/o/r/pull/${number}` }) as SessionPullRequest;

describe("MergeWatch", () => {
  it("names only the chat whose pull request went from open to merged, once", () => {
    const watch = new MergeWatch();
    expect(watch.observe({ a: [pr(1, "open")], b: [pr(2, "open")] })).toEqual([]);
    expect(watch.observe({ a: [pr(1, "merged")], b: [pr(2, "open")] })).toEqual(["a"]);
    expect(watch.observe({ a: [pr(1, "merged")], b: [pr(2, "open")] })).toEqual([]);
  });

  it("stays quiet for a pull request first seen merged, and for one closed", () => {
    const watch = new MergeWatch();
    expect(watch.observe({ a: [pr(1, "merged"), pr(2, "open")] })).toEqual([]);
    expect(watch.observe({ a: [pr(1, "merged"), pr(2, "closed")] })).toEqual([]);
  });

  it("does not celebrate twice when an older read still says open", () => {
    const watch = new MergeWatch();
    watch.observe({ a: [pr(1, "open")] });
    expect(watch.observe({ a: [pr(1, "merged")] })).toEqual(["a"]);
    expect(watch.observe({ a: [pr(1, "open")] })).toEqual([]);
    expect(watch.observe({ a: [pr(1, "merged")] })).toEqual([]);
  });

  it("remembers a chat that drops out of a read", () => {
    const watch = new MergeWatch();
    watch.observe({ a: [pr(1, "open")] });
    watch.observe({});
    expect(watch.observe({ a: [pr(1, "merged")] })).toEqual(["a"]);
  });
});

describe("the rain", () => {
  it("ends within five seconds, on the mark that lands last", () => {
    const ends = RAIN.map(drop => drop.delayMs + drop.durationMs);
    expect(ends[LAST_DROP]).toBe(Math.max(...ends));
    expect(ends[LAST_DROP]).toBeLessThanOrEqual(5000);
  });
});
