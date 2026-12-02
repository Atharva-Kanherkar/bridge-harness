import { describe, expect, it } from "vitest";
import { completionReviewed, completionVerdict, NO_COMMANDS_NOTE, NOT_REVIEWED_TITLE, REVIEW_NOT_STARTED_TITLE } from "./completionVerdict";
import type { CompletionSummary } from "./types";

type Check = CompletionSummary["checks"][number];

const shell = (checkId: string): Check => ({
  checkId, kind: "deterministic", required: true, status: "passed", executor: "bridge.shell", command: `run ${checkId}`,
  verifierFamily: null, detail: null, outputDigest: "d", artifactRefs: [],
});
const review = (over: Partial<Check> = {}): Check => ({
  checkId: "scrutiny-review", kind: "scrutiny", required: true, status: "passed", executor: "bridge.worker", command: null,
  verifierFamily: "claude", detail: null, outputDigest: "d", artifactRefs: [], ...over,
});

describe("completionVerdict", () => {
  it("says Verified only when a reviewer from another family passed the change", () => {
    expect(completionVerdict({ verdict: "verified", checks: [shell("build"), review()], reviewed: true })).toEqual({ title: "Verified", tone: "passed" });
  });

  it("never says Verified for checks that passed with no review, and does not guess why", () => {
    const wording = completionVerdict({ verdict: "verified", checks: [shell("build"), shell("tests")], reviewed: false });
    expect(wording).toEqual({ title: NOT_REVIEWED_TITLE, tone: "passed" });
    expect(wording.title).toBe("Checks passed, not reviewed");
  });

  it("does not blame a missing family on an older gate", () => {
    const wording = completionVerdict({ verdict: "verified", checks: [shell("build"), review({ status: "pending", verifierFamily: null })], reviewed: false });
    expect(wording).toEqual({ title: NOT_REVIEWED_TITLE, tone: "passed" });
    expect(JSON.stringify(wording)).not.toContain("signed in");
  });

  it("trusts the host's reviewed flag over the checks", () => {
    expect(completionVerdict({ verdict: "verified", checks: [shell("build"), review()], reviewed: false }).title).toBe(NOT_REVIEWED_TITLE);
  });

  it("derives reviewed for a host older than the flag only from a family other than the implementer's", () => {
    expect(completionReviewed({ verdict: "verified", checks: [shell("build"), review()], implementerFamily: "codex" })).toBe(true);
    // The implementer's own family, in any letter case, is not a review.
    expect(completionReviewed({ verdict: "verified", checks: [review({ verifierFamily: "Codex" })], implementerFamily: "codex" })).toBe(false);
    expect(completionReviewed({ verdict: "verified", checks: [review({ verifierFamily: "claude" })], implementerFamily: " CLAUDE " })).toBe(false);
    // With no recorded implementer, nothing proves the reader was someone else.
    expect(completionReviewed({ verdict: "verified", checks: [review()] })).toBe(false);
    expect(completionReviewed({ verdict: "verified", checks: [shell("build")], implementerFamily: "codex" })).toBe(false);
    expect(completionReviewed({ verdict: "verified", checks: [review({ verifierFamily: " " })], implementerFamily: "codex" })).toBe(false);
    expect(completionReviewed({ verdict: "verified", checks: [review({ executor: "bridge.system" })], implementerFamily: "codex" })).toBe(false);
    expect(completionVerdict({ verdict: "verified", checks: [shell("build")] }).title).toBe(NOT_REVIEWED_TITLE);
  });

  it("says plainly when no build or test command was found", () => {
    expect(completionVerdict({ verdict: "verifying", checks: [review({ status: "pending", verifierFamily: null })] }))
      .toEqual({ title: "Verifying", tone: "pending", note: NO_COMMANDS_NOTE });
    expect(NO_COMMANDS_NOTE).toBe("No build or test command was found for these files.");
    expect(completionVerdict({ verdict: "verified", checks: [review()], reviewed: true }).note).toBe(NO_COMMANDS_NOTE);
    expect(completionVerdict({ verdict: "verifying", checks: [shell("build"), review({ status: "pending" })] }).note).toBeUndefined();
  });

  it("says the review could not start, with the reason, for a gate closed before any reviewer ran", () => {
    const blocked = (detail: string) => review({ status: "blocked", executor: "bridge.system", verifierFamily: null, detail });
    const notRun = { ...shell("build"), status: "blocked" as const, executor: "bridge.system", detail: "Not run: the reviewer could not start, so Bridge closed this gate." };
    expect(completionVerdict({ verdict: "failed", checks: [notRun, blocked("The reviewer could not start: no reviewer from another family is signed in")] }))
      .toEqual({ title: REVIEW_NOT_STARTED_TITLE, tone: "failed", note: "No reviewer from another family is signed in" });
    expect(REVIEW_NOT_STARTED_TITLE).toBe("Review could not start");
    // A review that ran and found problems is still a failed verification.
    expect(completionVerdict({ verdict: "failed", checks: [shell("build"), review({ status: "failed", detail: "The change breaks login" })] }).title).toBe("Verification failed");
    expect(completionVerdict({ verdict: "failed", checks: [notRun] }).title).toBe("Verification failed");
  });

  it("words every other verdict without claiming a pass", () => {
    expect(completionVerdict({ verdict: "verifying", checks: [] })).toEqual({ title: "Verifying", tone: "pending" });
    expect(completionVerdict({ verdict: "failed", checks: [] })).toEqual({ title: "Verification failed", tone: "failed" });
    expect(completionVerdict({ verdict: "changes_requested", checks: [] })).toEqual({ title: "Changes requested", tone: "failed" });
    expect(completionVerdict({ verdict: "superseded", checks: [] })).toEqual({ title: "Evidence superseded", tone: "pending" });
    expect(completionVerdict({ verdict: "waived", checks: [] })).toEqual({ title: "Verified with waiver", tone: "waived" });
  });
});
