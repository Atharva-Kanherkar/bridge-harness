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

  it("returns the open gate to a second request, and opens a full gate over a checks-only one", async () => {
    const checks = await bridgeApi.verifySessionChanges("mock-verify-3", true);
    const again = await bridgeApi.verifySessionChanges("mock-verify-3", true);
    if (checks.kind !== "opened" || again.kind !== "opened") throw new Error("expected gates");
    expect(again.completion.attemptId).toBe(checks.completion.attemptId);
    const full = await bridgeApi.verifySessionChanges("mock-verify-3");
    if (full.kind !== "opened") throw new Error("expected a gate");
    expect(full.completion.attemptId).not.toBe(checks.completion.attemptId);
    expect(full.completion.checks.some(check => check.checkId === "scrutiny-review")).toBe(true);
    const fullAgain = await bridgeApi.verifySessionChanges("mock-verify-3");
    expect(fullAgain.kind === "opened" && fullAgain.completion.attemptId).toBe(full.completion.attemptId);
  });

  it("refuses a worker chat", async () => {
    const state = await bridgeApi.state();
    const worker = state.sessions.find(session => session.parentSessionId);
    expect(worker).toBeDefined();
    expect(await bridgeApi.verifySessionChanges(worker!.id)).toMatchObject({ kind: "refused", reason: "not_top_level" });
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
