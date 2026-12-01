import { describe, expect, it } from "vitest";
import { completionReviewed, completionVerdict, NOT_REVIEWED_NOTE, NOT_REVIEWED_TITLE } from "./completionVerdict";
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

  it("never says Verified for checks that passed with no review, and says why", () => {
    const wording = completionVerdict({ verdict: "verified", checks: [shell("build"), shell("tests")], reviewed: false });
    expect(wording).toEqual({ title: NOT_REVIEWED_TITLE, tone: "passed", note: NOT_REVIEWED_NOTE });
    expect(wording.title).toBe("Checks passed, not reviewed");
    expect(wording.note).toBe("No agent from another model family was signed in, so no review ran.");
  });

  it("does not blame a missing family when a review was planned but did not pass", () => {
    const wording = completionVerdict({ verdict: "verified", checks: [shell("build"), review({ status: "pending", verifierFamily: null })], reviewed: false });
    expect(wording).toEqual({ title: NOT_REVIEWED_TITLE, tone: "passed" });
  });

  it("trusts the host's reviewed flag over the checks", () => {
    expect(completionVerdict({ verdict: "verified", checks: [review()], reviewed: false }).title).toBe(NOT_REVIEWED_TITLE);
  });

  it("derives reviewed from the checks for a host older than the flag", () => {
    expect(completionReviewed({ verdict: "verified", checks: [shell("build"), review()] })).toBe(true);
    expect(completionReviewed({ verdict: "verified", checks: [shell("build")] })).toBe(false);
    expect(completionReviewed({ verdict: "verified", checks: [review({ verifierFamily: " " })] })).toBe(false);
    expect(completionReviewed({ verdict: "verified", checks: [review({ executor: "bridge.system" })] })).toBe(false);
    expect(completionVerdict({ verdict: "verified", checks: [shell("build")] }).title).toBe(NOT_REVIEWED_TITLE);
  });

  it("words every other verdict without claiming a pass", () => {
    expect(completionVerdict({ verdict: "verifying", checks: [] })).toEqual({ title: "Verifying", tone: "pending" });
    expect(completionVerdict({ verdict: "failed", checks: [] })).toEqual({ title: "Verification failed", tone: "failed" });
    expect(completionVerdict({ verdict: "changes_requested", checks: [] })).toEqual({ title: "Changes requested", tone: "failed" });
    expect(completionVerdict({ verdict: "superseded", checks: [] })).toEqual({ title: "Evidence superseded", tone: "pending" });
    expect(completionVerdict({ verdict: "waived", checks: [] })).toEqual({ title: "Verified with waiver", tone: "waived" });
  });
});
