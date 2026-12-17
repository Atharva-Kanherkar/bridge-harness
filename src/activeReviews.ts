import type { ReviewJob } from "./protocol/generated/protocol";
import { REVIEW_STATUS } from "./components/github/reviewLabels";

// Which PR reviews the sidebar's Active group lists. A review runs as a hidden
// reviewer session with no `sessions` row, so the chat-based Running view
// cannot see it; the app follows `reviews/job_updated` itself and keeps the
// jobs still at work here, by id.

export type ActiveReviews = ReadonlyMap<string, ReviewJob>;

/** Queued, preparing, reviewing or posting: the statuses the review pane shows as running. */
export function isReviewRunning(job: Pick<ReviewJob, "status">): boolean {
  return REVIEW_STATUS[job.status]?.tone === "running";
}

/** The map after one live update: a running job is added or replaced, an ended one dropped. */
export function trackReview(current: ActiveReviews, job: ReviewJob): ActiveReviews {
  const running = isReviewRunning(job);
  if (!running && !current.has(job.id)) return current;
  const next = new Map(current);
  if (running) next.set(job.id, job);
  else next.delete(job.id);
  return next;
}

/**
 * The map after the start-up read: its running jobs join, except any a live
 * update already touched while the read was on its way. That update is newer
 * than the read's copy, whether it kept the job or dropped it.
 */
export function seedReviews(current: ActiveReviews, jobs: readonly ReviewJob[], touched: ReadonlySet<string>): ActiveReviews {
  const fresh = jobs.filter(job => isReviewRunning(job) && !touched.has(job.id) && !current.has(job.id));
  if (fresh.length === 0) return current;
  const next = new Map(current);
  for (const job of fresh) next.set(job.id, job);
  return next;
}

/** Epoch ms the review started: when a reviewer picked it up, else when it was queued. */
export function reviewSince(job: Pick<ReviewJob, "startedAt" | "createdAt">, now: number): number {
  for (const stamp of [job.startedAt, job.createdAt]) {
    const at = Date.parse(stamp ?? "");
    if (Number.isFinite(at)) return at;
  }
  return now;
}

/** The row's name: the PR's number, and its title when the review has read it. */
export function reviewRowName(job: Pick<ReviewJob, "number" | "prTitle">): string {
  const title = job.prTitle?.trim();
  return title ? `#${job.number} ${title}` : `PR #${job.number}`;
}

/** The step in flight, in the review pane's own words. */
export function reviewStep(job: Pick<ReviewJob, "status">): string {
  return REVIEW_STATUS[job.status]?.label ?? "Reviewing";
}
