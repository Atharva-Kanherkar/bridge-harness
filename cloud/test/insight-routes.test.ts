// Org insights (#1437) through the Worker: who may fetch a context and post or
// read a report (C4, C8), what a digest never holds (C2), the check on every
// post (C6), the digest channels and deliveries (C9, C10), and what an erase or
// a person's deletion leaves (C11).

import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { call, callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { join, manage, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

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

const SLACK = "https://hooks.slack.com/services/T0001/B0001/insightroutesecret";
const as = (who: Person) => ({ token: who.token, device: who.device });
const storeOf = (orgId: string) => env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(orgId));
const today = () => new Date().toISOString().slice(0, 10);

async function patchPolicy(org: Org, body: Record<string, unknown>) {
  const response = await call(`/v1/organizations/${org.id}/policy`, { method: "PATCH", ...as(org.owner), body });
  expect(response.status).toBe(200);
}

async function send(who: Person, events: Record<string, unknown>[]) {
  const sent = await callJson("/v1/telemetry:ingest", {
    method: "POST",
    ...as(who),
    body: { schema: 1, events: events.map((event) => ({ event_id: crypto.randomUUID(), ...event })) },
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
}

const turn = (microusd: number, session = "s_1") => [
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

interface ContextBody {
  context_id: string;
  scope: string;
  period: { from: string; to: string };
  previous: { from: string; to: string };
  level: number;
  digest: string;
  labels: string[];
  error?: string;
}

interface InsightView {
  insight_id: string;
  scope: string;
  scope_name: string;
  period: { from: string; to: string };
  report: { headline: string; summary: string };
  names: Record<string, { person_id: string; name: string | null }>;
  created_by: { person_id: string; name: string | null };
}

const context = (org: Org, who: Person, scope: string, range = `&from=${today()}&to=${today()}`) =>
  callJson<ContextBody>(`/v1/organizations/${org.id}/telemetry/insights_context?scope=${encodeURIComponent(scope)}${range}`, as(who));

const report = (summary = "Usage was steady.", headline = "Steady week") => ({
  headline,
  summary,
  highlights: [{ title: "Steady", detail: "Nothing unusual.", tone: "neutral" }],
  risks: [],
  recommendations: [],
});

const post = (org: Org, who: Person, contextId: string, body: unknown = report()) =>
  callJson<{ insight?: InsightView; delivering?: number; error?: string; numbers?: string[]; people?: string[]; reason?: string }>(
    `/v1/organizations/${org.id}/insights`,
    { method: "POST", ...as(who), body: { context_id: contextId, harness: "claude", model: "claude-haiku-5-5", report: body } },
  );

const list = (org: Org, who: Person, query = "") =>
  callJson<{ insights: InsightView[]; next_cursor: string | null; may_generate: unknown; error?: string }>(`/v1/organizations/${org.id}/insights${query}`, as(who));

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

describe("who may fetch a context (C4, C5)", () => {
  it("follows telemetry access: org admins any scope, a team admin their subtree, a member themselves", async () => {
    const { org, ada, other } = await world();
    const cases: [Person, string, number][] = [
      [org.owner, "org", 200],
      [org.admin, `team:${org.teamA}`, 200],
      [org.admin, `person:${org.member.sub}`, 200],
      [org.teamAdmin, "org", 404],
      [org.teamAdmin, `team:${org.teamA}`, 200],
      [org.teamAdmin, `team:${org.teamB}`, 404],
      [org.teamAdmin, `person:${ada.sub}`, 200],
      [org.teamAdmin, `person:${org.member.sub}`, 404],
      [org.member, "org", 404],
      [org.member, `team:${org.teamA}`, 404],
      [org.member, `person:${org.member.sub}`, 200],
      [org.member, `person:${ada.sub}`, 404],
      [other.owner, "org", 404],
      [org.owner, `team:own_${"0".repeat(32)}`, 404],
      [org.owner, "person:user_nobody", 404],
    ];
    for (const [who, scope, status] of cases) {
      expect((await context(org, who, scope)).status, `${who.sub} ${scope}`).toBe(status);
    }
    expect((await context(org, org.owner, "everyone")).status).toBe(400);
    expect((await context(org, org.owner, "org", "&from=2026-01-01&to=2026-03-01")).status).toBe(400);
  });

  it("answers 409 at capture level 0, after access is decided", async () => {
    const { org } = await world();
    await patchPolicy(org, { telemetry_level: 0 });
    const off = await context(org, org.owner, "org");
    expect([off.status, off.body.error]).toEqual([409, "insight_telemetry_off"]);
    expect((await context(org, org.teamAdmin, "org")).status).toBe(404);
  });
});

describe("what a digest holds (C1, C2)", () => {
  it("names nobody: no person id, name or email, only labels, while teams keep their names", async () => {
    const { org, ada } = await world();
    const got = await context(org, org.owner, "org");
    expect(got.status).toBe(200);
    const { digest, labels } = got.body;
    for (const who of [org.owner, org.admin, org.teamAdmin, org.member, ada]) {
      expect(digest).not.toContain(who.sub);
      expect(digest).not.toContain(`Name ${who.sub}`);
    }
    expect(digest).not.toContain("@");
    expect(JSON.stringify(got.body)).not.toContain(ada.sub);
    expect(labels.length).toBeGreaterThanOrEqual(2);
    for (const label of labels) expect(label).toMatch(/^Person \d+$/);
    expect(digest).toContain("Scope: the organization, Acme.");
    expect(digest).toContain("- Billed spend (API keys): $3.50 (previous period $0.00, new this period)");
    expect(digest).toContain("- A: 2 members;");
    // Ada spent the most, so Ada is Person 1.
    expect(digest).toMatch(/- Person 1 \(active\): 1 sessions; 1,000 tokens; billed \$2\.50;/);
  });

  it("keeps a person scope to that person", async () => {
    const { org } = await world();
    const got = await context(org, org.member, `person:${org.member.sub}`);
    expect(got.body.labels).toEqual(["Person 1"]);
    expect(got.body.digest).toContain("Scope: one person, Person 1.");
    expect(got.body.digest).toContain("- Billed spend (API keys): $1.00");
    expect(got.body.digest).not.toContain("Teams:");
  });
});

describe("posting a report (C6)", () => {
  it("stores a checked report once, by the person who fetched the context, and audits it without its text", async () => {
    const { org, ada } = await world();
    const got = await context(org, org.owner, "org");
    expect((await post(org, org.admin, got.body.context_id)).status).toBe(404);
    const posted = await post(org, org.owner, got.body.context_id, report("Person 1 spent $2.50 of the $3.50 billed."));
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    expect(posted.body.insight).toMatchObject({ scope: "org", scope_name: "Acme", period: { from: today(), to: today() } });
    expect(posted.body.insight?.names["Person 1"]).toEqual({ person_id: ada.sub, name: `Name ${ada.sub}` });
    const again = await post(org, org.owner, got.body.context_id);
    expect([again.status, again.body.error]).toEqual([404, "insight_context_not_found"]);

    const { results } = await env.DB.prepare("SELECT action, detail FROM audit_events WHERE org_id = ?1 AND action LIKE 'insight.%'")
      .bind(org.id)
      .all<{ action: string; detail: string }>();
    expect(results.map((row) => row.action)).toEqual(["insight.generate"]);
    expect(results[0]?.detail).not.toContain("spent");
    expect(JSON.parse(results[0]?.detail ?? "{}")).toMatchObject({ scope: "org", harness: "claude", model: "claude-haiku-5-5" });
  });

  it("refuses an invented figure, an unknown person and a bad shape with 422, storing nothing", async () => {
    const { org } = await world();
    const got = await context(org, org.owner, "org");
    const invented = await post(org, org.owner, got.body.context_id, report("Billed spend rose 41% to $9.99."));
    expect([invented.status, invented.body.error, invented.body.numbers]).toEqual([422, "insight_unsupported", ["9.99", "41"]]);
    const stranger = await post(org, org.owner, got.body.context_id, report("Person 40 ran everything."));
    expect([stranger.status, stranger.body.people]).toEqual([422, ["Person 40"]]);
    const shape = await post(org, org.owner, got.body.context_id, { ...report(), extra: true });
    expect([shape.status, shape.body.reason]).toEqual([422, "The report must have exactly headline, summary, highlights, risks and recommendations."]);
    expect((await list(org, org.owner)).body.insights).toEqual([]);
    // The context is still good after refusals.
    expect((await post(org, org.owner, got.body.context_id)).status).toBe(201);
  });

  it("replaces a report for the same scope and period", async () => {
    const { org } = await world();
    for (const headline of ["First", "Second"]) {
      const got = await context(org, org.owner, "org");
      expect((await post(org, org.owner, got.body.context_id, report("Usage was steady.", headline))).status).toBe(201);
    }
    expect((await list(org, org.owner)).body.insights.map((item) => item.report.headline)).toEqual(["Second"]);
  });

  it("refuses a context whose author lost the scope since", async () => {
    const { org } = await world();
    const got = await context(org, org.teamAdmin, `team:${org.teamA}`);
    await env.DB.prepare("UPDATE memberships SET role = 'member' WHERE owner_id = ?1 AND person_id = ?2").bind(org.teamA, org.teamAdmin.sub).run();
    expect((await post(org, org.teamAdmin, got.body.context_id)).status).toBe(404);
  });
});

describe("who reads reports (C7, C8)", () => {
  it("lists only readable scopes and names only people the reader may see", async () => {
    const { org, ada } = await world();
    for (const [who, scope] of [
      [org.owner, "org"],
      [org.owner, `team:${org.teamB}`],
      [org.teamAdmin, `team:${org.teamA}`],
      [org.member, `person:${org.member.sub}`],
    ] as const) {
      const got = await context(org, who, scope);
      expect((await post(org, who, got.body.context_id)).status, scope).toBe(201);
    }
    const scopes = async (who: Person) => (await list(org, who)).body.insights.map((item) => item.scope).toSorted();
    expect(await scopes(org.admin)).toEqual(["org", `person:${org.member.sub}`, `team:${org.teamA}`, `team:${org.teamB}`].toSorted());
    expect(await scopes(org.teamAdmin)).toEqual([`team:${org.teamA}`]);
    expect(await scopes(org.member)).toEqual([`person:${org.member.sub}`]);
    expect((await list(org, org.teamAdmin, "?scope=org")).status).toBe(404);
    expect((await list(org, org.owner, `?scope=team:${org.teamB}`)).body.insights.map((item) => item.scope)).toEqual([`team:${org.teamB}`]);

    const orgReport = (await list(org, org.admin, "?scope=org")).body.insights[0] as InsightView;
    expect(Object.values(orgReport.names).map((row) => row.person_id)).toContain(ada.sub);
    expect((await callJson(`/v1/organizations/${org.id}/insights/${orgReport.insight_id}`, as(org.teamAdmin))).status).toBe(404);
    expect((await callJson(`/v1/organizations/${org.id}/insights/${orgReport.insight_id}`, as(org.owner))).status).toBe(200);
  });

  it("pages newest period first", async () => {
    const { org } = await world();
    for (const day of ["2026-11-01", "2026-11-02", "2026-11-03"]) {
      const got = await context(org, org.owner, "org", `&from=${day}&to=${day}`);
      expect((await post(org, org.owner, got.body.context_id)).status).toBe(201);
    }
    const first = await list(org, org.owner, "?limit=2");
    expect(first.body.insights.map((item) => item.period.to)).toEqual(["2026-11-03", "2026-11-02"]);
    const second = await list(org, org.owner, `?limit=2&cursor=${first.body.next_cursor}`);
    expect(second.body.insights.map((item) => item.period.to)).toEqual(["2026-11-01"]);
    expect(second.body.next_cursor).toBeNull();
    expect((await list(org, org.owner, "?cursor=nope")).status).toBe(400);
  });
});

describe("the digest channels (C9, C10)", () => {
  it("are an org admin's, and an org report goes to each once while team reports go nowhere", async () => {
    const { org } = await world();
    for (const who of [org.teamAdmin, org.member]) {
      expect((await call(`/v1/organizations/${org.id}/insights/settings`, as(who))).status).toBe(404);
    }
    const put = await callJson<{ channels: { kind: string; hint?: string }[] }>(`/v1/organizations/${org.id}/insights/settings`, {
      method: "PUT",
      ...as(org.owner),
      body: { channels: [{ kind: "slack", url: SLACK }] },
    });
    expect(put.status).toBe(200);
    expect(JSON.stringify(put.body)).not.toContain("insightroutesecret");
    expect(put.body.channels[0]?.kind).toBe("slack");

    const sent: { url: string; body: string }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      sent.push({ url: String(input), body: String(init?.body) });
      return new Response("ok");
    });
    const team = await context(org, org.owner, `team:${org.teamA}`);
    expect((await post(org, org.owner, team.body.context_id)).body.delivering).toBe(0);
    const whole = await context(org, org.owner, "org");
    expect((await post(org, org.owner, whole.body.context_id, report("Usage was steady.", "Quiet in Acme"))).body.delivering).toBe(1);
    expect(await storeOf(org.id).runInsightDeliveries(org.id, Date.now())).toEqual({ sent: 1, failed: 0 });
    expect(await storeOf(org.id).runInsightDeliveries(org.id, Date.now())).toEqual({ sent: 0, failed: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(SLACK);
    const text = (JSON.parse(sent[0]?.body ?? "{}") as { text: string }).text;
    expect(text).toContain("Bridge digest: Quiet in Acme");
    expect(text).toContain(`https://admin.test/${org.id}/insights`);

    const { results } = await env.DB.prepare("SELECT detail FROM audit_events WHERE org_id = ?1 AND action = 'insight.settings'").bind(org.id).all<{ detail: string }>();
    expect(results.map((row) => JSON.parse(row.detail))).toEqual([{ channels: ["slack"] }]);
  });
});

describe("erase and person deletion (C11)", () => {
  it("an erase deletes every report and context", async () => {
    const { org } = await world();
    const got = await context(org, org.owner, "org");
    expect((await post(org, org.owner, got.body.context_id)).status).toBe(201);
    const pending = await context(org, org.owner, "org");
    const erased = await call(`/v1/organizations/${org.id}/telemetry:erase`, { method: "POST", ...as(org.owner), body: { confirm: "Acme" } });
    expect(erased.status).toBe(200);
    expect((await list(org, org.owner)).body.insights).toEqual([]);
    expect((await post(org, org.owner, pending.body.context_id)).status).toBe(404);
  });

  it("a person's deletion removes their own reports and their name from every label", async () => {
    const { org, ada } = await world();
    const whole = await context(org, org.owner, "org");
    expect((await post(org, org.owner, whole.body.context_id)).status).toBe(201);
    const theirs = await context(org, org.owner, `person:${ada.sub}`);
    expect((await post(org, org.owner, theirs.body.context_id)).status).toBe(201);
    const deleted = await call(`/v1/organizations/${org.id}/telemetry/people/${encodeURIComponent(ada.sub)}`, { method: "DELETE", ...as(org.owner) });
    expect(deleted.status).toBe(200);
    const left = (await list(org, org.owner)).body.insights;
    expect(left.map((item) => item.scope)).toEqual(["org"]);
    expect(Object.values(left[0]?.names ?? {}).map((row) => row.person_id)).not.toContain(ada.sub);
  });
});
