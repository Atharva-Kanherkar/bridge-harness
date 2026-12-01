import { describe, expect, it } from "vitest";
import { NOT_REVIEWED_NOTE } from "../completionVerdict";
import type { CompletionSummary } from "../types";
import { verifyStatus } from "./VerifyChanges";

const opened = (over: Partial<CompletionSummary> = {}) => ({
  kind: "opened" as const,
  completion: {
    attemptId: "gate-1", contractId: "c", verdict: "verifying" as const, markdownCommitted: false, waiverReason: null,
    repository: { head: "abc", dirtyDigest: "d" }, passedRequired: 0, totalRequired: 2, checks: [], ...over,
  },
});

describe("verifyStatus", () => {
  it("tells a new gate from the one the chat already showed", () => {
    expect(verifyStatus(opened(), undefined, false, undefined).message).toBe("Verification started.");
    expect(verifyStatus(opened(), undefined, true, undefined).message).toBe("The checks started.");
    expect(verifyStatus(opened(), "gate-1", false, undefined).message).toBe("These changes are already being verified.");
    expect(verifyStatus(opened({ verdict: "verified" }), "gate-1", true, undefined).message).toBe("These changes were already checked.");
    expect(verifyStatus(opened({ verdict: "failed" }), undefined, false, undefined).message).toContain("could not start");
  });

  it("explains a missing review only after a review was asked for and could not be planned", () => {
    expect(verifyStatus(opened(), undefined, true, "no_eligible_verifier").note).toBe(NOT_REVIEWED_NOTE);
    expect(verifyStatus(opened(), undefined, true, "mixed_authors").note).toContain("more than one model family");
    expect(verifyStatus(opened(), undefined, true, undefined).note).toBeUndefined();
    expect(verifyStatus(opened(), undefined, false, "no_eligible_verifier").note).toBeUndefined();
  });
});
