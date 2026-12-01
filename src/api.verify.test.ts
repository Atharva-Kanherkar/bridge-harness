import { afterEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "./api";
import { completionVerdict } from "./completionVerdict";

afterEach(() => vi.unstubAllGlobals());

describe("verifySessionChanges in mock mode", () => {
  it("opens a fresh gate that is still verifying, with a review planned", async () => {
    const result = await bridgeApi.verifySessionChanges("mock-verify-1");
    expect(result.kind).toBe("opened");
    if (result.kind !== "opened") return;
    expect(result.completion.verdict).toBe("verifying");
    expect(result.completion.checks.map(check => check.checkId)).toEqual(["build", "tests", "scrutiny-review"]);
    expect((await bridgeApi.sessionForest("mock-verify-1")).completion?.attemptId).toBe(result.completion.attemptId);
  });

  it("with ?mockVerifyNoReviewer, refuses the review and passes checks only without claiming one", async () => {
    vi.stubGlobal("location", { search: "?mockVerifyNoReviewer" });
    const refused = await bridgeApi.verifySessionChanges("mock-verify-2");
    expect(refused).toMatchObject({ kind: "refused", reason: "no_eligible_verifier" });
    const opened = await bridgeApi.verifySessionChanges("mock-verify-2", true);
    expect(opened.kind).toBe("opened");
    if (opened.kind !== "opened") return;
    expect(opened.completion).toMatchObject({ verdict: "verified", reviewed: false });
    expect(completionVerdict(opened.completion).title).toBe("Checks passed, not reviewed");
  });
});
