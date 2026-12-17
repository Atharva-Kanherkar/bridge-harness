// Shared setup for the org insights Worker tests (#1437): an org with a team
// admin, a member and Ada, telemetry at Usage, and helpers to fetch a
// context, post a report and list reports.

import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import { call, callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { join, manage, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

export const SLACK = "https://hooks.slack.com/services/T0001/B0001/insightroutesecret";
export const as = (who: Person) => ({ token: who.token, device: who.device });
export const storeOf = (orgId: string) => env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(orgId));
export const today = () => new Date().toISOString().slice(0, 10);

export interface ContextBody {
  context_id: string;
  scope: string;
  period: { from: string; to: string };
  previous: { from: string; to: string };
  level: number;
  digest: string;
  labels: string[];
  error?: string;
}

export interface InsightView {
  insight_id: string;
  scope: string;
  scope_name: string;
  period: { from: string; to: string };
  report: { headline: string; summary: string };
  names: Record<string, { person_id: string; name: string | null }>;
  created_by: { person_id: string; name: string | null };
}

export async function patchPolicy(org: Org, body: Record<string, unknown>) {
  const response = await call(`/v1/organizations/${org.id}/policy`, { method: "PATCH", ...as(org.owner), body });
  expect(response.status).toBe(200);
}

export async function send(who: Person, events: Record<string, unknown>[]) {
  const sent = await callJson("/v1/telemetry:ingest", {
    method: "POST",
    ...as(who),
    body: { schema: 1, events: events.map((event) => ({ event_id: crypto.randomUUID(), ...event })) },
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
}

export const turn = (microusd: number, session = "s_1") => [
  { kind: "session.started", at: new Date(Date.now() - 120_000).toISOString(), session_id: session, harness: "claude" },
  {
    kind: "turn.usage",
    at: new Date(Date.now() - 60_000).toISOString(),
    session_id: session,
    harness: "claude",
    model: "opus",
    billing_mode: "api_key",
    tokens: { output: 1000 },
    cost: { reported_microusd: microusd },
  },
];

export const context = (org: Org, who: Person, scope: string, range = `&from=${today()}&to=${today()}`) =>
  callJson<ContextBody>(`/v1/organizations/${org.id}/telemetry/insights_context?scope=${encodeURIComponent(scope)}${range}`, as(who));

export const report = (summary = "Usage was steady.", headline = "Steady week") => ({
  headline,
  summary,
  highlights: [{ title: "Steady", detail: "Nothing unusual.", tone: "neutral" }],
  risks: [],
  recommendations: [],
});

export const post = (org: Org, who: Person, contextId: string, body: unknown = report()) =>
  callJson<{ insight?: InsightView; delivering?: number; error?: string; numbers?: string[]; people?: string[]; reason?: string }>(
    `/v1/organizations/${org.id}/insights`,
    { method: "POST", ...as(who), body: { context_id: contextId, harness: "claude", model: "claude-haiku-5-5", report: body } },
  );

export const list = (org: Org, who: Person, query = "") =>
  callJson<{ insights: InsightView[]; next_cursor: string | null; may_generate: unknown; error?: string }>(`/v1/organizations/${org.id}/insights${query}`, as(who));

/** Signs people in against a fake WorkOS for each test; returns the org builder. */
export function insightWorld() {
  let key: SigningKey;
  const { person, organization } = orgFixture(() => key);

  beforeAll(async () => {
    key = await makeKey("kid-insights");
  });

  beforeEach(() => {
    const workos = new FakeWorkOS();
    workos.publish("client_test_primary", key);
    workos.install();
    new WorkosDirectoryFake().install(workos);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** An org at Usage with Ada in team A; names and emails in the directory for everyone. */
  async function world() {
    const org = await organization();
    const ada = await person("ada");
    await join(org, ada, org.ownerId);
    await join(org, ada, org.teamA);
    for (const who of [org.owner, org.admin, org.teamAdmin, org.member, ada]) {
      await manage(who, org.id);
      await env.DB.prepare("UPDATE persons SET name = ?2, email = ?3 WHERE id = ?1").bind(who.sub, `Name ${who.sub}`, `${who.sub}@example.org`).run();
    }
    await patchPolicy(org, { telemetry_level: 1 });
    await send(ada, turn(2_500_000));
    await send(org.member, turn(1_000_000, "s_2"));
    const other = await organization();
    return { org, ada, other };
  }

  return { person, organization, world };
}
