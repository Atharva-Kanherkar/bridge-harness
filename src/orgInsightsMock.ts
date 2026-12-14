import type {
  ListOrgInsightsParams,
  OrgInsight,
  OrgInsightScope,
  RunOrgInsightParams,
  UsageListOrgInsightsResult,
  UsageRunOrgInsightResult,
} from "./protocol/generated/protocol";

/**
 * Org insights in mock mode (#1437): what `usage/run_org_insight` and
 * `usage/list_org_insights` answer without a daemon. A run takes a moment and
 * keeps one report per scope; nothing is fetched or posted.
 */

let mockInsights: OrgInsight[] = [];

const scopeKey = (scope: OrgInsightScope) =>
  scope.kind === "org" ? "org" : scope.kind === "team" ? `team:${scope.teamId}` : `person:${scope.personId ?? "person_me"}`;

const scopeName = (key: string) => (key === "org" ? "Acme" : key.startsWith("team:") ? (key === "team:own_team_eng" ? "Engineering" : "Platform") : "You");

function lastWeek(): { from: string; to: string } {
  const day = 86_400_000;
  const today = Date.now() - (Date.now() % day);
  return { from: new Date(today - 7 * day).toISOString().slice(0, 10), to: new Date(today - day).toISOString().slice(0, 10) };
}

export function mockRunOrgInsight(params: RunOrgInsightParams): Promise<UsageRunOrgInsightResult> {
  const key = scopeKey(params.scope);
  const insight: OrgInsight = {
    insightId: `ins_mock_${key.replace(/[^a-z0-9]/g, "")}`,
    scope: key,
    scopeName: scopeName(key),
    period: { from: params.from ?? lastWeek().from, to: params.to ?? lastWeek().to },
    harness: "claude",
    model: "claude-sonnet-5-5",
    report: {
      headline: "Sessions up 50% as Codex use grows",
      summary: "Sessions rose from 80 to 120. Person 1 led with 30 sessions, and Platform hit its 7-day plan limit on 2 days.",
      highlights: [
        { title: "Codex is catching on", detail: "Person 2 ran 12 Codex sessions, up from none.", tone: "good" },
        { title: "Platform at its limit", detail: "2 of 5 Platform members peaked at 95% of their 7-day plan.", tone: "watch" },
      ],
      risks: [{ title: "One person never reported", detail: "1 managed person has never reported agent usage." }],
      recommendations: [
        { title: "Raise Platform's Claude plan", why: "2 members peaked at 95% of their 7-day plan.", action: "Ask for Max seats for Platform in Plan decisions.", target: "Platform" },
      ],
    },
    names: { "Person 1": { personId: "user_ada", name: "Ada Lovelace" } },
    createdBy: { personId: "person_me", name: "You" },
    createdAt: new Date().toISOString(),
  };
  return new Promise(resolve =>
    setTimeout(() => {
      mockInsights = [insight, ...mockInsights.filter(item => item.scope !== key)];
      resolve({ status: "ready", insight: structuredClone(insight) });
    }, 900),
  );
}

export function mockListOrgInsights(params: ListOrgInsightsParams): UsageListOrgInsightsResult {
  const key = params.scope ? scopeKey(params.scope) : null;
  return {
    level: 2,
    mayGenerate: { org: true },
    insights: mockInsights.filter(item => key === null || item.scope === key).map(item => structuredClone(item)),
  };
}

/** Forget every mock report (tests). */
export function resetMockOrgInsights(): void {
  mockInsights = [];
}
