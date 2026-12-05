// Test and preview fixtures for the Run Cockpit.
import type { EvidenceGetResult, FactoryBudgetScope, FactoryCheck, FactoryEvidence, FactoryRun, FactoryScopeSpend, FactoryTask, ProofGetResult, RunCockpitResult, VerificationGetResult } from "../../protocol/generated/protocol";

export function taskFixture(overrides: Partial<FactoryTask>): FactoryTask {
  return {
    id: "t-x", runId: "run-1", key: "x", title: "Task", riskClass: "medium", dependsOn: [], state: "pending",
    attempt: 0, maxAttempts: 3, updatedAt: "2026-12-06T10:00:00Z",
    ...overrides,
  };
}

export function spend(scope: FactoryBudgetScope, overrides: Partial<FactoryScopeSpend> = {}): FactoryScopeSpend {
  return { scope, scopeId: `${scope}-1`, monthly: false, spentMicrousd: 0, spentTokens: 0, spentRuntimeMs: 0, ...overrides };
}

const run: FactoryRun = {
  id: "run-1", initiativeId: "init-1", ownerId: "owner", stage: "build", overlay: "running", autonomyTier: "l2", autonomyCeiling: "l3",
  policyHash: "h", baseBranch: "main", spentTokens: 0, spentUsdCents: 0, createdAt: "2026-12-06T09:00:00Z", createdBy: "person:me", updatedAt: "2026-12-06T10:00:00Z",
};

export const SCHEMA_HEAD = "4f1c2a9be07d5e8813c6f0a2d9b47e15c3a8f60d";
export const WEB_HEAD = "9a7e3b1c0d2f4e6a8b9c1d3e5f7a9b0c2d4e6f81";

export function checkFixture(overrides: Partial<FactoryCheck> & Pick<FactoryCheck, "dimension" | "name">): FactoryCheck {
  return {
    id: `check-${overrides.dimension}-${overrides.name}`, runId: "run-1", taskId: "t-x", commitSha: SCHEMA_HEAD, kind: "deterministic", status: "passed",
    summary: "", findings: [], artifactRefs: [], createdAt: "2026-12-06T10:00:00Z",
    ...overrides,
  };
}

/** What the verifier found on a task's head: `schema` is attested, `web` is
 *  held for a person with a failed holdout, the rest have no head yet. */
export function verificationFixture(taskId: string): VerificationGetResult {
  if (taskId === "t-schema") {
    const on = { taskId, commitSha: SCHEMA_HEAD };
    return {
      commitSha: SCHEMA_HEAD,
      checks: [
        checkFixture({ ...on, dimension: "deterministicGates", name: "unit", summary: "The command passed." }),
        checkFixture({ ...on, dimension: "deterministicGates", name: "ci", kind: "deterministic", summary: "4 check run(s) and 1 status(es) passed." }),
        checkFixture({ ...on, dimension: "securityAndSecrets", name: "secrets", summary: "No secrets in the added lines." }),
        checkFixture({ ...on, dimension: "accessControlAndTenancy", name: "review", kind: "specialist", modelFamily: "openai", summary: "Every query is scoped by owner." }),
        checkFixture({ ...on, dimension: "architectureAndTaste", name: "review", kind: "specialist", modelFamily: "openai", summary: "Fits the store's patterns." }),
        checkFixture({ ...on, dimension: "correctnessAndEdgeCases", name: "test_mutation", kind: "signal", summary: "No existing test was weakened." }),
        checkFixture({ ...on, dimension: "correctnessAndEdgeCases", name: "review", kind: "specialist", modelFamily: "openai", summary: "Edge cases are covered." }),
        checkFixture({ ...on, dimension: "performanceAndRegression", name: "review", kind: "specialist", status: "skipped", summary: "No reviewer is set up for this dimension." }),
        checkFixture({ ...on, dimension: "designAndLiveAppQa", name: "review", kind: "specialist", status: "skipped", summary: "No reviewer is set up for this dimension." }),
        checkFixture({ ...on, dimension: "releaseAndRollback", name: "review", kind: "specialist", modelFamily: "openai", summary: "The migration is additive." }),
        checkFixture({ ...on, dimension: "holdoutScenarios", name: "duplicate-emails", kind: "holdout", summary: "Two accounts with the same email are refused." }),
      ],
      signals: [],
      attestation: { id: "att-1", taskId, commitSha: SCHEMA_HEAD, payloadSha256: "e".repeat(64), keyId: "7c3f9a12d4e8b6a05f1e2d3c4b5a69788796a5b4c3d2e1f00112233445566778", stale: false, createdAt: "2026-12-06T10:05:00Z" },
    };
  }
  if (taskId === "t-web") {
    const on = { taskId, commitSha: WEB_HEAD };
    return {
      commitSha: WEB_HEAD,
      checks: [
        checkFixture({ ...on, dimension: "deterministicGates", name: "unit", summary: "The command passed." }),
        checkFixture({ ...on, dimension: "securityAndSecrets", name: "secrets", summary: "No secrets in the added lines." }),
        checkFixture({
          ...on, dimension: "correctnessAndEdgeCases", name: "test_mutation", kind: "signal", status: "failed",
          summary: "1 change(s) weaken existing tests; a person must accept them.",
          findings: [{ severity: "warning", message: "An assertion was removed from an existing test.", path: "web/signup.test.tsx", line: 42 }],
        }),
        checkFixture({ ...on, dimension: "holdoutScenarios", name: "signup-with-plus-address", kind: "holdout", status: "failed", summary: "Signing up with a plus address shows a blank screen." }),
      ],
      signals: ["test_mutation"],
    };
  }
  return { checks: [], signals: [] };
}

/** A run in build: two lanes busy, one free, a stacked child, a queue. */
export function cockpitFixture(): RunCockpitResult {
  return {
    run: { ...run },
    tasks: [
      taskFixture({ id: "t-setup", key: "setup", title: "Set up the workspace", state: "merged", attempt: 1 }),
      taskFixture({ id: "t-schema", key: "schema", title: "Add the accounts schema", state: "prOpen", attempt: 1, prNumber: 41, prUrl: "https://github.com/acme/app/pull/41", branch: "factory/run-1/schema", integrationState: "pending", headSha: SCHEMA_HEAD }),
      taskFixture({ id: "t-api", key: "api", title: "Serve the accounts API", state: "running", attempt: 2, laneId: "lane-1", stackedOn: "schema", branch: "factory/run-1/api", repoId: "acme/app" }),
      taskFixture({ id: "t-web", key: "web", title: "Build the sign-up screen", state: "verifying", attempt: 1, laneId: "lane-2", branch: "factory/run-1/web", repoId: "acme/web", integrationState: "conflict", headSha: WEB_HEAD }),
      taskFixture({ id: "t-docs", key: "docs", title: "Document the flow", state: "pending", dependsOn: ["api", "web"] }),
    ],
    lanes: { runCap: 3, cap: 3, held: [{ laneId: "lane-1", taskId: "t-api" }, { laneId: "lane-2", taskId: "t-web" }] },
    routes: [
      { stage: "shaping", purpose: "planner", provider: "claude", model: "claude-opus-5-5" },
      { stage: "build", purpose: "implementer", provider: "claude", model: "claude-sonnet-5-5" },
      { stage: "rebaseConflict", purpose: "implementer", provider: "claude", model: "claude-sonnet-5-5" },
      { stage: "verify", purpose: "verifier" },
    ],
    budgets: [
      spend("run", { scopeId: "run-1", limitUsdCents: 2_000, spentMicrousd: 4_200_000, spentTokens: 182_000, spentRuntimeMs: 1_860_000 }),
      spend("initiative", { scopeId: "init-1", spentMicrousd: 4_200_000, spentTokens: 182_000 }),
      spend("team", { scopeId: "owner", monthly: true, limitTokens: 1_000_000, spentTokens: 410_000 }),
    ],
    decisions: [],
  };
}

export const PUSHED_HEAD = "b2d4f6a8c0e1f3a5b7c9d0e2f4a6b8c0d1e3f5a7";

export function evidenceFixture(overrides: Partial<FactoryEvidence> & Pick<FactoryEvidence, "id" | "name" | "kind" | "contentType">): FactoryEvidence {
  return {
    runId: "run-1", taskId: "t-schema", commitSha: SCHEMA_HEAD, sha256: "5e3c".padEnd(64, "0"), size: 2048, redactions: {},
    remote: "uploaded", expiresAt: "2027-01-05T10:05:00Z", createdAt: "2026-12-06T10:05:00Z",
    ...overrides,
  };
}

/** The `schema` task's proof: attested and signed; `stale` when a push moved
 *  its pull request past the signed commit. */
export function proofFixture(stale = false): ProofGetResult {
  const checks = verificationFixture("t-schema").checks;
  return {
    task: taskFixture({ id: "t-schema", key: "schema", title: "Add the accounts table", state: "prOpen", headSha: stale ? PUSHED_HEAD : SCHEMA_HEAD, prNumber: 412, branch: "factory/run-1/schema" }),
    commitSha: SCHEMA_HEAD,
    checks,
    signals: [],
    attestation: { id: "att-1", taskId: "t-schema", commitSha: SCHEMA_HEAD, payloadSha256: "e".repeat(64), keyId: "7c3f9a12d4e8b6a05f1e2d3c4b5a69788796a5b4c3d2e1f00112233445566778", stale, createdAt: "2026-12-06T10:05:00Z" },
    attestationValid: true,
    stale,
    prHeadSha: stale ? PUSHED_HEAD : SCHEMA_HEAD,
    artifacts: [
      evidenceFixture({ id: "ev-log", name: "gate-unit.log", kind: "log", contentType: "text/plain", size: 1843, redactions: { known: 1, email: 1 } }),
      evidenceFixture({ id: "ev-junit", name: "junit.xml", kind: "junit", contentType: "application/xml", size: 6210, remote: "local" }),
      evidenceFixture({ id: "ev-shot", name: "signup.png", kind: "screenshot", contentType: "image/png", size: 48211 }),
      evidenceFixture({ id: "ev-video", name: "checkout.webm", kind: "video", contentType: "video/webm", size: 912_384, remote: "pending" }),
      evidenceFixture({ id: "ev-trace", name: "trace.zip", kind: "archive", contentType: "application/zip", size: 3_288_120, remote: "failed" }),
    ],
  };
}

export const GATE_LOG = [
  "$ cargo test -p accounts",
  "exit: 0",
  "",
  "--- stdout ---",
  "running 14 tests",
  "test accounts::create_refuses_duplicate_email ... ok",
  "test accounts::proxy_login_uses [redacted] ... ok",
  "test accounts::welcome_mail_to [redacted:email] ... ok",
  "test result: ok. 14 passed; 0 failed",
  "--- stderr ---",
  "",
].join("\n");

/** An artifact's bytes as `factory/evidence_get` answers them. `png` is the
 *  base64 of an image for the screenshot. */
export function evidenceBytesFixture(artifact: FactoryEvidence, png = "iVBORw0KGgo="): EvidenceGetResult {
  const text = artifact.kind === "junit" ? "<testsuite name=\"accounts\" tests=\"14\" failures=\"0\"/>\n" : GATE_LOG;
  const data = artifact.contentType === "image/png" ? png : artifact.contentType.startsWith("video/") || artifact.contentType === "application/zip" ? "AAAA" : btoa(text);
  return { artifact, contentType: artifact.contentType, dataBase64: data };
}
