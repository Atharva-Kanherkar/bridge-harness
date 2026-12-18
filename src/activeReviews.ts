import type { ReviewJob } from "./protocol/generated/protocol";
import { REVIEW_STATUS } from "./components/github/reviewLabels";

export type ActiveReviews = ReadonlyMap<string, ReviewJob>;

export function isReviewRunning(job: Pick<ReviewJob, "status">): boolean {
  return REVIEW_STATUS[job.status]?.tone === "running";
}

export function trackReview(current: ActiveReviews, job: ReviewJob): ActiveReviews {
  const running = isReviewRunning(job);
  if (!running && !current.has(job.id)) return current;
  const next = new Map(current);
  if (running) next.set(job.id, job);
  else next.delete(job.id);
  return next;
}

export function seedReviews(current: ActiveReviews, jobs: readonly ReviewJob[], touched: ReadonlySet<string>): ActiveReviews {
  const fresh = jobs.filter(job => isReviewRunning(job) && !touched.has(job.id) && !current.has(job.id));
  if (fresh.length === 0) return current;
  const next = new Map(current);
  for (const job of fresh) next.set(job.id, job);
  return next;
}

export function reviewSince(job: Pick<ReviewJob, "startedAt" | "createdAt">, now: number): number {
  for (const stamp of [job.startedAt, job.createdAt]) {
    const at = Date.parse(stamp ?? "");
    if (Number.isFinite(at)) return at;
  }
  return now;
}

export function reviewRowName(job: Pick<ReviewJob, "number" | "prTitle">): string {
  const title = job.prTitle?.trim();
  return title ? `#${job.number} ${title}` : `PR #${job.number}`;
}

export function reviewStep(job: Pick<ReviewJob, "status">): string {
  return REVIEW_STATUS[job.status]?.label ?? "Reviewing";
}
