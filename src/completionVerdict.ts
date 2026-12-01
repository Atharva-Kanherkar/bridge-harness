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

type VerdictInput = Pick<CompletionSummary, "verdict" | "checks"> & {
  reviewed?: boolean | null;
  implementerFamily?: string | null;
};

const SCRIPTED_EXECUTORS = new Set(["bridge.shell", "bridge.system"]);

const family = (value: string | null | undefined) => value?.trim().toLowerCase() || undefined;

/**
 * Whether someone other than a script and other than the author read the
 * change. The host derives this; a host older than the field leaves it out, so
 * the same rule runs here: a passing non-scripted check whose verifier family
 * differs, without regard to case, from the family that made the change. With
 * no recorded implementer nothing proves the reader was someone else.
 */
export function completionReviewed(summary: VerdictInput): boolean {
  if (typeof summary.reviewed === "boolean") return summary.reviewed;
  const implementer = family(summary.implementerFamily);
  if (!implementer) return false;
  return summary.checks.some(check => {
    const verifier = family(check.verifierFamily);
    return check.status === "passed" && !SCRIPTED_EXECUTORS.has(check.executor) && !!verifier && verifier !== implementer;
  });
}

export const NOT_REVIEWED_TITLE = "Checks passed, not reviewed";
/** Shown only where a review was asked for and could not be planned. */
export const NOT_REVIEWED_NOTE = "No agent from another model family was signed in, so no review ran.";
/** A gate with checks planned and none of them a build or test command. */
export const NO_COMMANDS_NOTE = "No build or test command was found for these files.";

/** A gate closed because its reviewer never ran: nothing was found wrong. */
export const REVIEW_NOT_STARTED_TITLE = "Review could not start";
const NOT_STARTED_PREFIX = "The reviewer could not start: ";

/**
 * The reason a gate's reviewer never started, or undefined when it did. The
 * host closes such a gate by blocking its review with this detail; an empty
 * string means it said so without a reason.
 */
function reviewerNeverStarted(summary: VerdictInput): string | undefined {
  const blocked = summary.checks.find(check => check.kind === "scrutiny" && check.status === "blocked" && check.detail?.startsWith(NOT_STARTED_PREFIX));
  if (!blocked?.detail) return undefined;
  const reason = blocked.detail.slice(NOT_STARTED_PREFIX.length).trim();
  return reason ? reason.charAt(0).toUpperCase() + reason.slice(1) : "";
}

/** The gate planned checks, and none of them runs a command. */
function plannedNoCommand(summary: VerdictInput): boolean {
  return summary.checks.length > 0 && !summary.checks.some(check => check.executor === "bridge.shell");
}

export function completionVerdict(summary: VerdictInput): VerdictWording {
  const wording = verdictWording(summary);
  if (!wording.note && summary.verdict !== "superseded" && plannedNoCommand(summary)) return { ...wording, note: NO_COMMANDS_NOTE };
  return wording;
}

function verdictWording(summary: VerdictInput): VerdictWording {
  switch (summary.verdict) {
    case "verified":
      return completionReviewed(summary) ? { title: "Verified", tone: "passed" } : { title: NOT_REVIEWED_TITLE, tone: "passed" };
    case "waived":
      return { title: "Verified with waiver", tone: "waived" };
    case "changes_requested":
      return { title: "Changes requested", tone: "failed" };
    case "failed": {
      const cause = reviewerNeverStarted(summary);
      return cause === undefined
        ? { title: "Verification failed", tone: "failed" }
        : { title: REVIEW_NOT_STARTED_TITLE, tone: "failed", ...(cause ? { note: cause } : {}) };
    }
    case "superseded":
      return { title: "Evidence superseded", tone: "pending" };
    default:
      return { title: "Verifying", tone: "pending" };
  }
}
