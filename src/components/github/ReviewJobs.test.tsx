// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import type { ReviewJob, ReviewJobDetail } from "../../protocol/generated/protocol";
import { formatElapsed, LastReviewLine, ReviewJobs, ReviewStatusLine, type PullRequestReviews } from "./ReviewJobs";

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const flush = async () => { for (let index = 0; index < 5; index += 1) await Promise.resolve(); };

export const reviewJob = (over: Partial<ReviewJob> = {}): ReviewJob => ({
  id: "job-1", workspaceId: "w", number: 7, headSha: "abc", status: "reviewing", trigger: "manual", postMode: "draft",
  harnesses: ["claude"], findingCounts: { total: 0, critical: 0, major: 0, minor: 0, nit: 0 },
  createdAt: "2026-11-24T10:00:00.000Z", startedAt: "2026-11-24T10:00:00.000Z", ...over,
});

const emptyDetail = (job: ReviewJob): ReviewJobDetail => ({ job, passes: [], findings: [] });

function listen() {
  const handlers: Array<(payload: { job: ReviewJob }) => void> = [];
  vi.spyOn(bridgeApi, "onReviewJobUpdated").mockImplementation(async handler => { handlers.push(handler); return () => {}; });
  return (job: ReviewJob) => act(() => { handlers.forEach(handler => handler({ job })); });
}

async function mount(element: React.ReactElement) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(element); await flush(); });
}

const row = (id: string) => host!.querySelector<HTMLElement>(`[data-review-job="${id}"]`);
const button = (scope: HTMLElement, name: string) => [...scope.querySelectorAll("button")].find(item => item.textContent?.includes(name))!;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("ReviewJobs", () => {
  it("lists the PR's jobs and applies live updates, ignoring other PRs", async () => {
    const emit = listen();
    vi.spyOn(bridgeApi, "listReviews").mockResolvedValue({ jobs: [reviewJob({ id: "old", status: "posted", postedReviewUrl: "https://github.com/o/r/pull/7#pullrequestreview-1", createdAt: "2026-11-24T09:00:00.000Z", finishedAt: "2026-11-24T09:02:05.000Z", startedAt: "2026-11-24T09:00:00.000Z", findingCounts: { total: 2, critical: 1, major: 0, minor: 1, nit: 0 } })] });
    vi.spyOn(bridgeApi, "getReview").mockImplementation(async id => emptyDetail(reviewJob({ id, status: "drafted" })));
    await mount(<ReviewJobs workspaceId="w" number={7} />);
    const posted = row("old")!;
    expect(posted.textContent).toContain("Posted");
    expect(posted.textContent, "a finished job says when, not how long").not.toContain("2m 05s");
    expect(posted.textContent).toContain("1 critical");
    expect(posted.querySelector("a")!.getAttribute("href")).toBe("https://github.com/o/r/pull/7#pullrequestreview-1");

    // A job started elsewhere appears, newest first, and moves on as it runs.
    emit(reviewJob({ id: "new", status: "queued", createdAt: "2026-11-24T10:00:00.000Z" }));
    expect([...host!.querySelectorAll("[data-review-job]")].map(item => item.getAttribute("data-review-job"))).toEqual(["new", "old"]);
    expect(row("new")!.textContent).toContain("Queued");
    emit(reviewJob({ id: "new", status: "reviewing", harnesses: ["claude", "codex"] }));
    expect(row("new")!.textContent).toContain("Reviewing");
    expect(row("new")!.textContent).toContain("Codex");
    // Another PR's job, or another workspace's, never shows here.
    emit(reviewJob({ id: "elsewhere", number: 8 }));
    emit(reviewJob({ id: "other-workspace", workspaceId: "w2" }));
    expect(row("elsewhere")).toBeNull();
    expect(row("other-workspace")).toBeNull();
    // A draft opens its triage.
    await act(async () => { emit(reviewJob({ id: "new", status: "drafted" })); await flush(); });
    expect(host!.querySelector('[data-review-draft="new"]')).not.toBeNull();
  });

  it("cancels a running job, retries a failed one, and shows the reason", async () => {
    listen();
    vi.spyOn(bridgeApi, "listReviews").mockResolvedValue({ jobs: [
      reviewJob({ id: "running", status: "reviewing" }),
      reviewJob({ id: "failed", status: "failed", error: "claude could not review: signed out", createdAt: "2026-11-24T09:00:00.000Z" }),
    ] });
    const cancel = vi.spyOn(bridgeApi, "cancelReview").mockResolvedValue({ job: reviewJob({ id: "running", status: "cancelled" }) });
    const retry = vi.spyOn(bridgeApi, "retryReview").mockResolvedValue({ job: reviewJob({ id: "retry", status: "queued", retryOf: "failed", createdAt: "2026-11-24T11:00:00.000Z" }) });
    await mount(<ReviewJobs workspaceId="w" number={7} />);
    expect(row("failed")!.querySelector('[role="alert"]')!.textContent).toBe("Claude could not review.");
    expect(button(row("failed")!, "Cancel")).toBeUndefined();

    await act(async () => { button(row("running")!, "Cancel").click(); await flush(); });
    expect(cancel).toHaveBeenCalledWith("running");
    expect(row("running")!.textContent).toContain("Cancelled");
    expect(button(row("running")!, "Retry")).toBeDefined();

    await act(async () => { button(row("failed")!, "Retry").click(); await flush(); });
    expect(retry).toHaveBeenCalledWith("failed");
    expect(row("retry")!.textContent).toContain("Queued");
  });

  it("shows a job the pane just started, and ticks while it runs", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    vi.setSystemTime(new Date("2026-11-24T10:00:05.000Z"));
    listen();
    vi.spyOn(bridgeApi, "listReviews").mockResolvedValue({ jobs: [] });
    const element = (started?: ReviewJob) => <ReviewJobs workspaceId="w" number={7} started={started} />;
    await mount(element());
    expect(host!.textContent).toBe("");
    await act(async () => { root!.render(element(reviewJob({ id: "mine", status: "preparing" }))); await flush(); });
    expect(row("mine")!.textContent).toContain("5s");
    await act(async () => { vi.advanceTimersByTime(3000); await flush(); });
    expect(row("mine")!.textContent).toContain("8s");
  });

  it("keeps a finished job's time ageing with nothing running, and gives a posting job no clock", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    vi.setSystemTime(new Date("2026-11-24T09:01:10.000Z"));
    const emit = listen();
    vi.spyOn(bridgeApi, "listReviews").mockResolvedValue({ jobs: [
      reviewJob({ id: "done", status: "posted", startedAt: "2026-11-24T09:00:00.000Z", finishedAt: "2026-11-24T09:01:10.000Z" }),
    ] });
    await mount(<ReviewJobs workspaceId="w" number={7} />);
    expect(row("done")!.textContent).toContain("just now");
    await act(async () => { vi.advanceTimersByTime(3 * 60 * 60 * 1000); await flush(); });
    expect(row("done")!.textContent).toContain("3h ago");
    // The review began two hours ago; the post did not.
    emit(reviewJob({ id: "posting", status: "posting", startedAt: "2026-11-24T10:01:10.000Z", createdAt: "2026-11-24T10:01:10.000Z" }));
    expect(row("posting")!.textContent).toContain("Posting");
    expect(row("posting")!.textContent).not.toMatch(/\d+[hms]/);
  });

  it("never lets the list undo a live update that arrived first", async () => {
    const emit = listen();
    let resolve!: (value: { jobs: ReviewJob[] }) => void;
    vi.spyOn(bridgeApi, "listReviews").mockReturnValue(new Promise(done => { resolve = done; }));
    vi.spyOn(bridgeApi, "getReview").mockImplementation(async id => emptyDetail(reviewJob({ id, status: "drafted" })));
    await mount(<ReviewJobs workspaceId="w" number={7} />);
    await act(async () => { emit(reviewJob({ id: "j", status: "drafted" })); await flush(); });
    // The list read the job a moment before it drafted.
    await act(async () => { resolve({ jobs: [reviewJob({ id: "j", status: "reviewing" }), reviewJob({ id: "older", status: "posted", createdAt: "2026-11-24T08:00:00.000Z" })] }); await flush(); });
    expect(row("j")!.textContent).toContain("Draft ready");
    expect(row("older"), "the list still fills in what no event touched").not.toBeNull();
  });

  it("announces the status, not the clock", async () => {
    listen();
    vi.spyOn(bridgeApi, "listReviews").mockResolvedValue({ jobs: [reviewJob({ id: "running", status: "reviewing" })] });
    await mount(<ReviewJobs workspaceId="w" number={7} />);
    const live = row("running")!.querySelectorAll('[role="status"]');
    expect(live).toHaveLength(1);
    expect(live[0].textContent).toBe("Reviewing");
  });

  it("always shows jobs that need the person, and folds older finished ones", async () => {
    listen();
    const finished = Array.from({ length: 12 }, (_, index) => reviewJob({
      id: `posted-${index}`, status: "posted", createdAt: `2026-11-24T10:${String(10 + index).padStart(2, "0")}:00.000Z`,
    }));
    const draft = reviewJob({ id: "draft", status: "drafted", createdAt: "2026-11-24T09:00:00.000Z" });
    vi.spyOn(bridgeApi, "listReviews").mockResolvedValue({ jobs: [...finished, draft] });
    vi.spyOn(bridgeApi, "getReview").mockImplementation(async id => emptyDetail(reviewJob({ id, status: "drafted" })));
    await mount(<ReviewJobs workspaceId="w" number={7} />);
    expect(row("draft"), "the oldest job still waits for triage").not.toBeNull();
    expect(host!.querySelectorAll("[data-review-job]")).toHaveLength(11);
    await act(async () => { button(host!, "Show 2 more").click(); await flush(); });
    expect(host!.querySelectorAll("[data-review-job]")).toHaveLength(13);
  });

  it("says when a job was started by a push and what a re-review covers", async () => {
    listen();
    vi.spyOn(bridgeApi, "listReviews").mockResolvedValue({ jobs: [
      reviewJob({ id: "again", status: "reviewing", trigger: "push", incrementalFromSha: "abcdef1234567890" }),
      reviewJob({ id: "whole", status: "reviewing", createdAt: "2026-11-24T09:00:00.000Z" }),
      reviewJob({ id: "second", status: "reviewing", headSha: "abc", incrementalFromSha: "abc", createdAt: "2026-11-24T08:00:00.000Z" }),
    ] });
    await mount(<ReviewJobs workspaceId="w" number={7} />);
    expect(row("second")!.textContent).toContain("Second look");
    expect(row("second")!.textContent).not.toContain("Re-review");
    expect(row("again")!.textContent).toContain("On push");
    expect(row("again")!.textContent).toContain("Re-review since abcdef1");
    expect(row("whole")!.textContent).not.toContain("Re-review");
    expect(row("whole")!.textContent).not.toContain("On push");
  });

  it("formats elapsed time", () => {
    expect(formatElapsed(42_000)).toBe("42s");
    expect(formatElapsed(65_000)).toBe("1m 05s");
    expect(formatElapsed(3_780_000)).toBe("1h 03m");
  });
});

describe("ReviewStatusLine", () => {
  const reviews = (jobs: ReviewJob[], update = vi.fn()): PullRequestReviews => ({ jobs, loaded: true, error: undefined, now: Date.parse("2026-11-24T10:05:00.000Z"), update });
  const line = () => host!.querySelector<HTMLElement>("[data-review-status]");

  it("names a running review with its clock, and a ready draft with Triage", async () => {
    const onShow = vi.fn();
    await mount(<ReviewStatusLine onShow={onShow} reviews={reviews([
      reviewJob({ id: "run", status: "reviewing", harnesses: ["claude", "codex"] }),
      reviewJob({ id: "draft", status: "drafted", harnesses: ["opencode"], findingCounts: { total: 2, critical: 0, major: 1, minor: 1, nit: 0 } }),
    ])} />);
    expect(line()!.textContent).toContain("Claude and Codex are reviewing");
    expect(line()!.textContent).toContain("5m 00s");
    expect(line()!.textContent).toContain("Draft ready from OpenCode: 2 findings to triage");
    act(() => button(line()!, "Triage").click());
    expect(onShow).toHaveBeenCalled();
  });

  it("offers Retry on a fresh failure, and forgets one a day old", async () => {
    const update = vi.fn();
    const retried = reviewJob({ id: "again", status: "queued" });
    const retry = vi.spyOn(bridgeApi, "retryReview").mockResolvedValue({ job: retried });
    await mount(<ReviewStatusLine onShow={vi.fn()} reviews={reviews([reviewJob({ id: "bad", status: "failed", error: "Codex is signed out", harnesses: ["codex"], finishedAt: "2026-11-24T10:04:00.000Z" })], update)} />);
    expect(line()!.textContent).toContain("Review with Codex failed. Codex is signed out.");
    await act(async () => { button(line()!, "Retry").click(); await flush(); });
    expect(retry).toHaveBeenCalledWith("bad");
    expect(update).toHaveBeenCalledWith(retried);
    act(() => root?.unmount());
    host!.remove();
    await mount(<ReviewStatusLine onShow={vi.fn()} reviews={reviews([reviewJob({ id: "old", status: "failed", finishedAt: "2026-11-22T10:00:00.000Z" })])} />);
    expect(line(), "an old failure is not news").toBeNull();
  });

  it("shows a failure's reason as one plain sentence, never the parser's report", async () => {
    await mount(<ReviewStatusLine onShow={vi.fn()} reviews={reviews([reviewJob({ id: "bad", status: "failed", error: "The reviewer's answer did not follow the findings contract: The final message has no fenced ```json block.", harnesses: ["codex"], finishedAt: "2026-11-24T10:04:00.000Z" })])} />);
    expect(line()!.textContent).toContain("Review with Codex failed. The reviewer's answer did not follow the findings contract.");
    expect(line()!.textContent).not.toContain("```json");
    act(() => root?.unmount());
    host!.remove();
    await mount(<ReviewStatusLine onShow={vi.fn()} reviews={reviews([reviewJob({ id: "code", status: "failed", error: "{\"code\":1001,\"kind\":\"io\",\"message\":\"serde_json::Error at line 1 column 4\"}", harnesses: ["codex"], finishedAt: "2026-11-24T10:04:00.000Z" })])} />);
    expect(line()!.querySelector(".truncate")!.textContent, "a reason that reads like code is dropped").toBe("Review with Codex failed.");
  });

  it("says nothing when no review is running, waiting or newly failed", async () => {
    await mount(<ReviewStatusLine onShow={vi.fn()} reviews={reviews([reviewJob({ status: "posted" })])} />);
    expect(line()).toBeNull();
  });
});

describe("LastReviewLine", () => {
  const reviews = (jobs: ReviewJob[]): PullRequestReviews => ({ jobs, loaded: true, error: undefined, now: Date.parse("2026-11-24T12:00:00.000Z"), update: vi.fn() });
  const posted = (over: Partial<ReviewJob> = {}) => reviewJob({ id: "last", status: "posted", headSha: "abc1234def", harnesses: ["codex"], finishedAt: "2026-11-24T10:00:00.000Z", ...over });
  const line = () => host!.querySelector<HTMLElement>("[data-last-review]");
  const show = (jobs: ReviewJob[], commits: string[], onStart = vi.fn()) =>
    mount(<LastReviewLine reviews={reviews(jobs)} commits={commits.map(oid => ({ oid }))} busy={false} onStart={onStart} />);

  it.each([
    [["base", "abc1234def", "one", "two"], "2 new commits"],
    [["abc1234def", "one"], "1 new commit"],
    [["base", "abc1234def"], "no new commits"],
    [["rewritten"], "the branch has changed since"],
  ])("says when the PR was reviewed and what came since (%s)", async (commits, since) => {
    await show([posted()], commits);
    expect(line()!.textContent).toContain(`Last reviewed at abc1234 by Codex 2h ago · ${since}`);
  });

  it("starts either kind of review with the last review's harnesses", async () => {
    const onStart = vi.fn();
    await show([posted({ harnesses: ["claude", "codex"] })], ["abc1234def"], onStart);
    act(() => button(line()!, "Re-review").click());
    expect(onStart).toHaveBeenLastCalledWith(["claude", "codex"], false);
    act(() => button(line()!, "Fresh review").click());
    expect(onStart).toHaveBeenLastCalledWith(["claude", "codex"], true);
  });

  it("shows after a failed review, and not while one runs, waits, or none was posted", async () => {
    await show([reviewJob({ id: "bad", status: "failed" }), posted()], ["abc1234def"]);
    expect(line()).not.toBeNull();
    for (const jobs of [[reviewJob({ id: "run", status: "reviewing" }), posted()], [reviewJob({ id: "draft", status: "drafted" }), posted()], [reviewJob({ status: "cancelled" })]]) {
      act(() => root?.unmount());
      host!.remove();
      await show(jobs, ["abc1234def"]);
      expect(line()).toBeNull();
    }
  });
});
