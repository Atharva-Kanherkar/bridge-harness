import { describe, expect, it } from "vitest";
import type { ReviewJob, ReviewJobStatus } from "./protocol/generated/protocol";
import { isReviewRunning, reviewRowName, reviewSince, reviewStep, seedReviews, trackReview, type ActiveReviews } from "./activeReviews";

const job = (id: string, over: Partial<ReviewJob> = {}): ReviewJob => ({
  id, workspaceId: "w", number: 7, headSha: "abc", status: "reviewing", trigger: "manual", postMode: "draft",
  harnesses: ["claude"], findingCounts: { total: 0, critical: 0, major: 0, minor: 0, nit: 0 },
  createdAt: "2026-12-13T10:00:00.000Z", startedAt: "2026-12-13T10:00:05.000Z", ...over,
});

const ids = (map: ActiveReviews) => [...map.keys()];

describe("isReviewRunning", () => {
  it("is true while the job is queued, preparing, reviewing or posting, and false once it ends or waits on the person", () => {
    const running: ReviewJobStatus[] = ["queued", "preparing", "reviewing", "posting"];
    const ended: ReviewJobStatus[] = ["drafted", "posted", "failed", "cancelled", "interrupted"];
    for (const status of running) expect(isReviewRunning({ status }), status).toBe(true);
    for (const status of ended) expect(isReviewRunning({ status }), status).toBe(false);
  });
});

describe("trackReview", () => {
  it("adds a running job, replaces it on its next update, and drops it when it ends", () => {
    let map: ActiveReviews = new Map();
    map = trackReview(map, job("a", { status: "queued" }));
    expect(ids(map)).toEqual(["a"]);
    map = trackReview(map, job("a", { status: "reviewing" }));
    expect(map.get("a")!.status).toBe("reviewing");
    map = trackReview(map, job("a", { status: "drafted" }));
    expect(ids(map)).toEqual([]);
  });

  it("keeps the same map for an ended job it never listed, so nothing rerenders", () => {
    const map: ActiveReviews = new Map([["a", job("a")]]);
    expect(trackReview(map, job("b", { status: "posted" }))).toBe(map);
  });
});

describe("seedReviews", () => {
  it("adds the read's running jobs and leaves out the ended ones", () => {
    const map = seedReviews(new Map(), [job("run"), job("done", { status: "posted" }), job("wait", { status: "drafted" })], new Set());
    expect(ids(map)).toEqual(["run"]);
  });

  it("lets a live update that landed during the read win over the read's older copy", () => {
    // `gone` finished while the read was on its way: the read still has it as reviewing.
    // `kept` moved on to posting: the live copy stays, not the read's.
    const live: ActiveReviews = new Map([["kept", job("kept", { status: "posting" })]]);
    const map = seedReviews(live, [job("gone"), job("kept", { status: "reviewing" }), job("new")], new Set(["gone", "kept"]));
    expect(ids(map)).toEqual(["kept", "new"]);
    expect(map.get("kept")!.status).toBe("posting");
  });
});

describe("row words", () => {
  it("starts the clock when a reviewer picked the job up, else when it was queued", () => {
    expect(reviewSince(job("a"), 0)).toBe(Date.parse("2026-12-13T10:00:05.000Z"));
    expect(reviewSince(job("a", { startedAt: null }), 0)).toBe(Date.parse("2026-12-13T10:00:00.000Z"));
    expect(reviewSince(job("a", { startedAt: null, createdAt: "" }), 42)).toBe(42);
  });

  it("names the PR by number and title, and by number alone before the title is read", () => {
    expect(reviewRowName(job("a", { number: 12, prTitle: "Fix login" }))).toBe("#12 Fix login");
    expect(reviewRowName(job("a", { number: 12, prTitle: "  " }))).toBe("PR #12");
    expect(reviewRowName(job("a", { number: 12 }))).toBe("PR #12");
  });

  it("says the step in the review pane's words", () => {
    expect(reviewStep({ status: "preparing" })).toBe("Preparing the checkout");
    expect(reviewStep({ status: "reviewing" })).toBe("Reviewing");
    expect(reviewStep({ status: "posting" })).toBe("Posting");
  });
});
