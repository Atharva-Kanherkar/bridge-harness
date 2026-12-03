// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyReviewOverview } from "../../api";
import type { ReviewJob, ReviewOverviewStats } from "../../protocol/generated/protocol";
import { buildActivityBuckets, buildRepositoryBreakdown, ReviewInsights } from "./ReviewInsights";

let root: Root | undefined;
let host: HTMLDivElement | undefined;

const makeJob = (over: Partial<ReviewJob> = {}): ReviewJob => ({
  id: "job-1",
  workspaceId: "w",
  number: 7,
  headSha: "abc",
  status: "posted",
  trigger: "manual",
  postMode: "draft",
  harnesses: ["claude"],
  findingCounts: { total: 2, critical: 1, major: 1, minor: 0, nit: 0 },
  createdAt: "2026-11-24T10:00:00.000Z",
  startedAt: "2026-11-24T10:00:00.000Z",
  repoOwner: "octo",
  repoName: "api",
  prTitle: "Parse input",
  ...over,
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe("buildActivityBuckets", () => {
  const now = Date.parse("2026-11-24T18:00:00.000Z");

  it("creates 7 daily buckets and sums review statuses and findings by severity", () => {
    const jobs = [
      makeJob({ id: "j1", status: "posted", createdAt: "2026-11-24T08:00:00.000Z", findingCounts: { total: 2, critical: 1, major: 1, minor: 0, nit: 0 } }),
      makeJob({ id: "j2", status: "drafted", createdAt: "2026-11-24T12:00:00.000Z", findingCounts: { total: 1, critical: 0, major: 0, minor: 1, nit: 0 } }),
      makeJob({ id: "j3", status: "failed", createdAt: "2026-11-22T09:00:00.000Z", findingCounts: { total: 0, critical: 0, major: 0, minor: 0, nit: 0 } }),
    ];
    const buckets = buildActivityBuckets(jobs, 7, now);
    expect(buckets).toHaveLength(7);
    const today = buckets[buckets.length - 1];
    expect(today.key).toBe("2026-11-24");
    expect(today.reviews).toBe(2);
    expect(today.posted).toBe(1);
    expect(today.waiting).toBe(1);
    expect(today.findings).toEqual({ total: 3, critical: 1, major: 1, minor: 1, nit: 0 });
    const twoDaysAgo = buckets[buckets.length - 3];
    expect(twoDaysAgo.key).toBe("2026-11-22");
    expect(twoDaysAgo.failed).toBe(1);
  });

  it("caps long all-time spans into at most 24 buckets", () => {
    const jobs = [
      makeJob({ id: "old", createdAt: "2026-01-01T10:00:00.000Z" }),
      makeJob({ id: "new", createdAt: "2026-11-24T10:00:00.000Z" }),
    ];
    const buckets = buildActivityBuckets(jobs, "all", now);
    expect(buckets.length).toBeLessThanOrEqual(24);
    expect(buckets.reduce((sum, bucket) => sum + bucket.reviews, 0)).toBe(2);
  });
});

describe("buildRepositoryBreakdown", () => {
  it("groups and sorts repositories by review count then finding count", () => {
    const jobs = [
      makeJob({ id: "1", repoOwner: "octo", repoName: "web", findingCounts: { total: 1, critical: 0, major: 1, minor: 0, nit: 0 } }),
      makeJob({ id: "2", repoOwner: "octo", repoName: "api", findingCounts: { total: 3, critical: 1, major: 2, minor: 0, nit: 0 } }),
      makeJob({ id: "3", repoOwner: "octo", repoName: "api", status: "drafted", findingCounts: { total: 1, critical: 0, major: 0, minor: 1, nit: 0 } }),
    ];
    expect(buildRepositoryBreakdown(jobs)).toEqual([
      { repo: "octo/api", reviews: 2, findings: 4, critical: 1, waiting: 1 },
      { repo: "octo/web", reviews: 1, findings: 1, critical: 0, waiting: 0 },
    ]);
  });
});

describe("ReviewInsights", () => {
  const stats: ReviewOverviewStats = {
    ...emptyReviewOverview().stats,
    reviews: 3,
    posted: 2,
    waiting: 1,
    findings: { total: 5, critical: 1, major: 2, minor: 1, nit: 1 },
    kept: 2,
    edited: 1,
    dropped: 1,
    pending: 1,
  };

  it("switches between Reviews and Findings chart metrics and filters by clicking a top repository", () => {
    const onSelectRepository = vi.fn();
    const jobs = [
      makeJob({ id: "1", repoOwner: "octo", repoName: "api" }),
      makeJob({ id: "2", repoOwner: "octo", repoName: "api" }),
      makeJob({ id: "3", repoOwner: "octo", repoName: "web" }),
    ];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        <ReviewInsights
          jobs={jobs}
          stats={stats}
          period={7}
          now={Date.parse("2026-11-24T18:00:00.000Z")}
          selectedRepository=""
          onSelectRepository={onSelectRepository}
        />,
      );
    });

    expect(host.querySelector('[role="img"][aria-label="Reviews over time"]')).not.toBeNull();
    const findingsToggle = [...host.querySelectorAll("button")].find(button => button.textContent === "Findings")!;
    act(() => findingsToggle.click());
    expect(host.querySelector('[role="img"][aria-label="Findings over time"]')).not.toBeNull();

    const apiLeader = host.querySelector<HTMLButtonElement>('[data-repo-leader="octo/api"]')!;
    act(() => apiLeader.click());
    expect(onSelectRepository).toHaveBeenCalledWith("octo/api");
  });

  it("shows triage outcomes when scoped to a single repository", () => {
    const jobs = [makeJob({ id: "1", repoOwner: "octo", repoName: "api" })];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        <ReviewInsights
          jobs={jobs}
          stats={stats}
          period={7}
          now={Date.parse("2026-11-24T18:00:00.000Z")}
          selectedRepository="octo/api"
          onSelectRepository={vi.fn()}
        />,
      );
    });
    expect(host.textContent).toContain("Triage outcomes");
    expect(host.textContent).toContain("Kept");
    expect(host.querySelector("[data-repo-leader]")).toBeNull();
  });

  it("renders nothing when there are no jobs", () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        <ReviewInsights
          jobs={[]}
          stats={emptyReviewOverview().stats}
          period={30}
          now={Date.parse("2026-11-24T18:00:00.000Z")}
          selectedRepository=""
          onSelectRepository={vi.fn()}
        />,
      );
    });
    expect(host.innerHTML).toBe("");
  });
});
