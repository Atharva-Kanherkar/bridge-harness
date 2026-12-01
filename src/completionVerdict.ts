/**
 * How a completion gate's verdict reads, everywhere it is shown. The one place
 * that may say "Verified": only when the checks passed and a reviewer from
 * another model family read the change. Checks that pass on their own read as
 * "Checks passed, not reviewed".
 */

import type { CompletionSummary } from "./types";

export type VerdictTone = "passed" | "failed" | "waived" | "pending";

export type VerdictWording = {
  title: string;
  tone: VerdictTone;
  /** One line under the title, when the title alone could mislead. */
  note?: string;
};

type VerdictInput = Pick<CompletionSummary, "verdict" | "checks"> & { reviewed?: boolean | null };

const SCRIPTED_EXECUTORS = new Set(["bridge.shell", "bridge.system"]);

/**
 * Whether anyone other than a script read the change. The host derives this;
 * a host older than the field leaves it out, so the same rule runs here.
 */
export function completionReviewed(summary: VerdictInput): boolean {
  if (typeof summary.reviewed === "boolean") return summary.reviewed;
  return summary.checks.some(check => check.status === "passed"
    && !SCRIPTED_EXECUTORS.has(check.executor)
    && !!check.verifierFamily?.trim());
}

export const NOT_REVIEWED_TITLE = "Checks passed, not reviewed";
export const NOT_REVIEWED_NOTE = "No agent from another model family was signed in, so no review ran.";

export function completionVerdict(summary: VerdictInput): VerdictWording {
  switch (summary.verdict) {
    case "verified":
      if (completionReviewed(summary)) return { title: "Verified", tone: "passed" };
      // A gate that planned a review and still reads unreviewed was settled by
      // something other than a reviewer; only a gate with no review planned at
      // all is explained by the missing family.
      return summary.checks.every(check => SCRIPTED_EXECUTORS.has(check.executor))
        ? { title: NOT_REVIEWED_TITLE, tone: "passed", note: NOT_REVIEWED_NOTE }
        : { title: NOT_REVIEWED_TITLE, tone: "passed" };
    case "waived":
      return { title: "Verified with waiver", tone: "waived" };
    case "changes_requested":
      return { title: "Changes requested", tone: "failed" };
    case "failed":
      return { title: "Verification failed", tone: "failed" };
    case "superseded":
      return { title: "Evidence superseded", tone: "pending" };
    default:
      return { title: "Verifying", tone: "pending" };
  }
}
