import type { ReviewJob, ReviewJobStatus } from "./protocol/generated/protocol";
import { harnessLabel } from "./components/github/reviewLabels";
import { friendlyError } from "./errors";

export type ReviewNotice = { key: string; headline: string; detail: string; tone: "ready" | "done" | "failure" };

const harnesses = (job: ReviewJob) => job.harnesses.map(harnessLabel).join(" and ");
const findings = (count: number) => `${count} ${count === 1 ? "finding" : "findings"}`;

export function reviewNotice(previous: ReviewJobStatus | undefined, job: ReviewJob): ReviewNotice | null {
  if (previous === undefined || previous === job.status) return null;
  const pr = `PR #${job.number}`;
  switch (job.status) {
    case "drafted":
      if (previous === "posting") {
        return { key: `${job.id}:post-failed`, headline: `Posting the review on ${pr} failed`, detail: job.error ? friendlyError(job.error, "Open the draft to try again.") : "Open the draft to try again.", tone: "failure" };
      }
      if (job.postMode === "auto") return null;
      return {
        key: `${job.id}:drafted`,
        headline: `Review ready on ${pr}`,
        detail: job.findingCounts.total === 0
          ? `${harnesses(job)} found nothing to flag`
          : `${findings(job.findingCounts.total)} to triage from ${harnesses(job)}`,
        tone: "ready",
      };
    case "posted":
      return { key: `${job.id}:posted`, headline: `Review posted on ${pr}`, detail: "Posted as one comment review", tone: "done" };
    case "failed":
      return { key: `${job.id}:failed`, headline: `Review failed on ${pr}`, detail: job.error ? friendlyError(job.error, "Open the pull request to retry.") : "Open the pull request to retry.", tone: "failure" };
    default:
      return null;
  }
}
