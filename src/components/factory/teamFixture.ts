// Inbox and analytics fixtures for the Factory team views' tests and
// screenshots. "Now" is 2026-12-06 09:00 UTC.
import type { AnalyticsGetResult, FactoryDecision, FactoryInboxCard, InboxResult } from "../../protocol/generated/protocol";

export const TEAM_NOW = new Date("2026-12-06T09:00:00.000Z");

function decision(id: string, fields: Partial<FactoryDecision>): FactoryDecision {
  return {
    id,
    runId: "run-checkout",
    kind: "release",
    question: "Ship it?",
    options: ["approve", "reject"],
    requiredApprovers: [],
    createdAt: "2026-12-06T06:00:00.000Z",
    ...fields,
  };
}

export function inboxFixture(): InboxResult {
  const cards: FactoryInboxCard[] = [
    {
      group: "needsApproval",
      runId: "run-checkout",
      title: "Checkout redesign",
      taskId: "t-payments",
      taskTitle: "Move card capture to the new API",
      repoId: "acme/web",
      decision: decision("d-escalated", {
        taskId: "t-payments",
        question: "Merge the payments change into main?",
        options: ["merge", "hold"],
        recommended: "merge",
        requiredRole: "maintainer",
        codeowners: ["@acme/payments"],
        escalatedAt: "2026-12-06T08:00:00.000Z",
        createdAt: "2026-12-05T07:00:00.000Z",
      }),
      canResolve: false,
      blockedReason: "Needs a member of @acme/payments.",
      since: "2026-12-05T07:00:00.000Z",
    },
    {
      group: "needsApproval",
      runId: "run-onboarding",
      title: "Onboarding in 60 seconds",
      blueprintRevisionId: "rev-7",
      blueprintSha256: "9f2c4e1ab37d5e60c0f1d2e3a4b5c6d7e8f90123456789abcdef0123456789ab",
      canResolve: true,
      since: "2026-12-06T08:15:00.000Z",
    },
    {
      group: "blocked",
      runId: "run-checkout",
      title: "Checkout redesign",
      taskId: "t-tax",
      taskTitle: "Tax line items",
      repoId: "acme/web",
      decision: decision("d-budget", {
        kind: "budget_exceeded",
        taskId: "t-tax",
        question: "The run spent its $40.00 budget. Raise it to $60.00 or stop?",
        options: ["raise", "stop"],
        createdAt: "2026-12-06T08:30:00.000Z",
      }),
      canResolve: true,
      since: "2026-12-06T08:30:00.000Z",
    },
    {
      group: "readyToMerge",
      runId: "run-checkout",
      title: "Checkout redesign",
      taskId: "t-receipts",
      taskTitle: "Email receipts",
      repoId: "acme/web",
      prNumber: 412,
      prUrl: "https://github.com/acme/web/pull/412",
      canResolve: true,
      since: "2026-12-06T07:40:00.000Z",
    },
    {
      group: "snoozed",
      runId: "run-onboarding",
      title: "Onboarding in 60 seconds",
      decision: decision("d-snoozed", {
        runId: "run-onboarding",
        question: "Use the new welcome copy?",
        options: ["yes", "no"],
        snoozeUntil: "2026-12-06T13:00:00.000Z",
      }),
      canResolve: true,
      since: "2026-12-06T06:00:00.000Z",
    },
  ];
  return { cards };
}

export function analyticsFixture(): AnalyticsGetResult {
  return {
    runs: 4,
    tasks: 11,
    pullRequests: 6,
    costCents: 8_640,
    tokens: 4_210_000,
    costPerPrCents: 1_440,
    firstPassRate: 0.625,
    holdoutCatchRate: 0.25,
    averageAttempts: 1.4,
    meanSecondsToAttested: 15_300,
    failuresByDimension: [
      { dimension: "deterministicGates", failures: 5 },
      { dimension: "securityAndSecrets", failures: 1 },
      { dimension: "correctnessAndEdgeCases", failures: 3 },
      { dimension: "holdoutScenarios", failures: 2 },
    ],
    spendByStage: [
      { key: "build", costCents: 5_210, tokens: 2_900_000, turns: 38 },
      { key: "verify", costCents: 2_130, tokens: 870_000, turns: 21 },
      { key: "blueprint", costCents: 940, tokens: 310_000, turns: 4 },
      { key: "shaping", costCents: 360, tokens: 130_000, turns: 3 },
    ],
    spendByModel: [
      { key: "anthropic/claude-opus-5-5", costCents: 6_020, tokens: 2_400_000, turns: 31 },
      { key: "openai/gpt-5.2-codex", costCents: 2_620, tokens: 1_810_000, turns: 35 },
    ],
    repos: ["acme/api", "acme/web"],
  };
}

export function emptyAnalytics(): AnalyticsGetResult {
  return {
    runs: 0,
    tasks: 0,
    pullRequests: 0,
    costCents: 0,
    tokens: 0,
    failuresByDimension: [],
    spendByStage: [],
    spendByModel: [],
    repos: [],
  };
}
