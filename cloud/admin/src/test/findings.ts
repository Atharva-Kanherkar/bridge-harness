import type { Finding, FindingList } from "../api";

/** What the findings API answers, for screens that show the "Needs attention" list. */

export const FINDINGS = "GET /v1/organizations/org_1/telemetry/findings";

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const base = {
  status: "open" as const,
  firing: true,
  harness: null,
  tool: null,
  first_seen: minutesAgo(185),
  last_seen: minutesAgo(12),
  acknowledged: null,
};

export const signIn = (change: Partial<Finding> = {}): Finding =>
  ({
    ...base,
    finding_id: "fnd_signin",
    rule: "login_expired",
    severity: "high",
    person: { person_id: "p_ada", name: "Ada Lovelace" },
    harness: "claude",
    title: "Ada Lovelace's Claude sign-in stopped working",
    detail: "The last turn failed on sign-in 3 hours ago, and nothing has worked since.",
    fix: "Ask them to sign in to Claude again in Bridge, under Settings, Coding agents.",
    evidence: { session_id: "s_1" },
    ...change,
  }) as Finding;

export const outage = (change: Partial<Finding> = {}): Finding =>
  ({
    ...base,
    finding_id: "fnd_outage",
    rule: "provider_down",
    severity: "high",
    person: null,
    harness: "codex",
    title: "Codex is failing for 3 people",
    detail: "Their last turns ended in a provider error or a lost connection.",
    fix: "Check Codex's status page.",
    evidence: { people: 3 },
    ...change,
  }) as Finding;

export const spend = (change: Partial<Finding> = {}): Finding =>
  ({
    ...base,
    finding_id: "fnd_spend",
    rule: "spend_jump",
    severity: "medium",
    person: { person_id: "p_cy", name: "Cy Young" },
    title: "Cy Young used 6 times their usual day",
    detail: "$180.00 at list price on 15 Dec, against a usual $30.00. None of it was charged to an API key.",
    fix: "Open the sessions that used the most and check the work was worth it.",
    evidence: { sessions: [{ session_id: "s_big", microusd: 120_000_000 }] },
    ...change,
  }) as Finding;

export const limits = (change: Partial<Finding> = {}): Finding =>
  ({
    ...base,
    finding_id: "fnd_limits",
    rule: "limit_days",
    severity: "medium",
    person: { person_id: "p_cy", name: "Cy Young" },
    harness: "claude",
    title: "Cy Young ran out of Claude on 4 of the last 7 days",
    detail: "They hit the plan limit and had to wait.",
    fix: "Look at their seat.",
    evidence: { days: 4 },
    ...change,
  }) as Finding;

export const findingList = (findings: Finding[], change: Partial<FindingList> = {}): FindingList => ({
  level: 2,
  last_run: minutesAgo(12),
  needs_activity: [],
  may_acknowledge: true,
  may_configure: true,
  findings,
  ...change,
});
