import { describe, expect, it } from "vitest";
import { artifactView, attestationState, cockpitColumns, formatRuntime, formatSize, formatTokens, formatUsd, proofBadge, redactionText, repoLabel, runControls, spendLevel, spendMeters, verificationRows } from "./factoryCockpit";
import { checkFixture, cockpitFixture, proofFixture, spend, taskFixture, verificationFixture } from "./components/factory/cockpitFixture";

describe("cockpit columns", () => {
  it("puts each lane's task in its lane, keeps free lanes up to the cap, and sorts the rest", () => {
    const columns = cockpitColumns(cockpitFixture());
    expect(columns.map(column => [column.id, column.tasks.map(task => task.key)])).toEqual([
      ["lane-1", ["api"]],
      ["lane-2", ["web"]],
      ["lane-3", []],
      ["review", ["schema"]],
      ["queued", ["docs"]],
      ["finished", ["setup"]],
    ]);
  });

  it("shows a lane held above the cap rather than hiding its task", () => {
    const cockpit = cockpitFixture();
    cockpit.lanes = { runCap: 1, cap: 1, held: [{ laneId: "lane-2", taskId: "t-web" }] };
    expect(cockpitColumns(cockpit).slice(0, 2).map(column => [column.id, column.tasks.map(task => task.key)])).toEqual([["lane-1", []], ["lane-2", ["web"]]]);
  });
});

describe("spend", () => {
  it("is normal below 80%, warning from 80% and exhausted at the limit", () => {
    expect([0, 0.79, 0.8, 0.99, 1, 1.5].map(spendLevel)).toEqual(["normal", "normal", "warning", "warning", "exhausted", "exhausted"]);
  });

  it("meters each limited dimension against its tightest scope", () => {
    const meters = spendMeters([
      spend("run", { limitUsdCents: 1_000, spentMicrousd: 5_000_000, limitTokens: 100_000, spentTokens: 10_000 }),
      spend("team", { monthly: true, limitUsdCents: 2_000, spentMicrousd: 19_000_000 }),
      spend("project", { monthly: true, limitRuntimeSeconds: 0 }),
    ]);
    expect(meters.map(meter => [meter.dimension, meter.scope, meter.level, meter.spent, meter.limit])).toEqual([
      ["usd", "team", "warning", "$19.00", "$20.00"],
      ["tokens", "run", "normal", "10k", "100k"],
      ["runtime", "project", "exhausted", "0s", "0s"],
    ]);
    expect(spendMeters([spend("run")])).toEqual([]);
  });

  it("formats money up to the cent, tokens and runtime", () => {
    expect([formatUsd(0), formatUsd(1), formatUsd(12_345_678)]).toEqual(["$0.00", "$0.01", "$12.35"]);
    expect([formatTokens(950), formatTokens(12_345), formatTokens(4_100_000), formatTokens(250_000)]).toEqual(["950", "12.3k", "4.1M", "250k"]);
    expect([formatRuntime(45_000), formatRuntime(12 * 60_000), formatRuntime(125 * 60_000), formatRuntime(120 * 60_000)]).toEqual(["45s", "12m", "2h 5m", "2h"]);
  });
});

describe("tasks and controls", () => {
  it("names a task's repository from its id or its pull request", () => {
    expect(repoLabel(taskFixture({ repoId: "acme/api" }))).toBe("acme/api");
    expect(repoLabel(taskFixture({ prUrl: "https://github.com/acme/web/pull/4" }))).toBe("acme/web");
    expect(repoLabel(taskFixture({}))).toBeUndefined();
  });

  it("offers pause while running, resume while paused, and nothing once finished", () => {
    const cockpit = cockpitFixture();
    expect(runControls(cockpit)).toEqual({ pause: true, resume: false, stop: true });
    cockpit.run = { ...cockpit.run, overlay: "paused" };
    expect(runControls(cockpit)).toEqual({ pause: false, resume: true, stop: true });
    cockpit.run = { ...cockpit.run, overlay: "stopped" };
    expect(runControls(cockpit)).toEqual({ pause: false, resume: false, stop: false });
    cockpit.run = { ...cockpit.run, overlay: "running", stage: "done" };
    expect(runControls(cockpit)).toEqual({ pause: false, resume: false, stop: false });
  });
});

describe("verification", () => {
  it("gives every dimension a row in run order with its worst check", () => {
    const rows = verificationRows([
      checkFixture({ dimension: "holdoutScenarios", name: "a", kind: "holdout", status: "passed" }),
      checkFixture({ dimension: "holdoutScenarios", name: "b", kind: "holdout", status: "failed" }),
      checkFixture({ dimension: "correctnessAndEdgeCases", name: "test_mutation", kind: "signal", status: "failed" }),
      checkFixture({ dimension: "correctnessAndEdgeCases", name: "review", kind: "specialist", status: "passed" }),
      checkFixture({ dimension: "deterministicGates", name: "ci", status: "pending" }),
      checkFixture({ dimension: "deterministicGates", name: "unit", status: "error" }),
    ]);
    expect(rows.map(row => [row.dimension, row.tone])).toEqual([
      ["deterministicGates", "error"],
      ["securityAndSecrets", "none"],
      ["accessControlAndTenancy", "none"],
      ["architectureAndTaste", "none"],
      ["correctnessAndEdgeCases", "flagged"],
      ["performanceAndRegression", "none"],
      ["designAndLiveAppQa", "none"],
      ["releaseAndRollback", "none"],
      ["holdoutScenarios", "failed"],
    ]);
  });

  it("says whether a commit is attested, stale, waiting or not attested", () => {
    expect(attestationState(undefined).label).toBe("No commit yet");
    expect(attestationState(verificationFixture("t-none")).label).toBe("No commit yet");
    expect(attestationState(verificationFixture("t-schema"))).toEqual({ tone: "success", label: "Attested" });
    const stale = verificationFixture("t-schema");
    stale.attestation!.stale = true;
    expect(attestationState(stale)).toEqual({ tone: "warning", label: "Attestation stale" });
    expect(attestationState(verificationFixture("t-web"))).toEqual({ tone: "warning", label: "Waiting on you" });
    const waiting = { commitSha: "a".repeat(40), checks: [checkFixture({ dimension: "deterministicGates", name: "ci", status: "pending" })], signals: [] };
    expect(attestationState(waiting).label).toBe("Waiting for CI");
    expect(attestationState({ commitSha: "a".repeat(40), checks: [], signals: [] }).label).toBe("Not attested");
  });
});

describe("proof", () => {
  it("views artifacts by content type and sizes them for people", () => {
    expect(["image/png", "video/mp4", "application/zip", "text/plain", "application/json"].map(artifactView)).toEqual(["image", "video", "archive", "text", "text"]);
    expect([512, 3_482, 1_258_291].map(formatSize)).toEqual(["512 B", "3.4 KB", "1.2 MB"]);
  });

  it("names redactions by kind and count, and nothing when there were none", () => {
    expect(redactionText({ known: 1, email: 2, card: 0 })).toBe("3 redacted (email, known)");
    expect(redactionText({})).toBeUndefined();
  });

  it("badges the proved commit as attested, stale, unsigned or not attested", () => {
    expect(proofBadge(undefined).label).toBe("No commit yet");
    expect(proofBadge(proofFixture())).toEqual({ tone: "success", label: "Attested" });
    expect(proofBadge(proofFixture(true))).toEqual({ tone: "warning", label: "Attestation stale" });
    const bad = proofFixture();
    bad.attestationValid = false;
    expect(proofBadge(bad).label).toBe("Signature does not check out");
    const none = proofFixture();
    none.attestation = undefined;
    expect(proofBadge(none).label).toBe("Not attested");
  });
});
