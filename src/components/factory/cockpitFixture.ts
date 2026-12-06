// Test and preview fixtures for the Run Cockpit.
import type { FactoryBudgetScope, FactoryRun, FactoryScopeSpend, FactoryTask, RunCockpitResult } from "../../protocol/generated/protocol";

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

/** A run in build: two lanes busy, one free, a stacked child, a queue. */
export function cockpitFixture(): RunCockpitResult {
  return {
    run: { ...run },
    tasks: [
      taskFixture({ id: "t-setup", key: "setup", title: "Set up the workspace", state: "merged", attempt: 1 }),
      taskFixture({ id: "t-schema", key: "schema", title: "Add the accounts schema", state: "prOpen", attempt: 1, prNumber: 41, prUrl: "https://github.com/acme/app/pull/41", branch: "factory/run-1/schema", integrationState: "pending" }),
      taskFixture({ id: "t-api", key: "api", title: "Serve the accounts API", state: "running", attempt: 2, laneId: "lane-1", stackedOn: "schema", branch: "factory/run-1/api", repoId: "acme/app" }),
      taskFixture({ id: "t-web", key: "web", title: "Build the sign-up screen", state: "verifying", attempt: 1, laneId: "lane-2", branch: "factory/run-1/web", repoId: "acme/web", integrationState: "conflict" }),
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
