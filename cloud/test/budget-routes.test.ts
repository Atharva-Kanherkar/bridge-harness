// Budgets (#1434) through the Worker: who sets and reads which budgets, what
// a body must hold, masked channels in every answer and audit row, and what a
// person's Mac reads at /v1/me/telemetry/budget.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailSender, OrgTelemetry } from "../src/org-telemetry";
import { call, callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { join, manage, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const { person, organization } = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("kid-budgets");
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

const USD = 1_000_000;
const HOOK = "https://hooks.example.com/bridge/acme-budget-7d1e";
const SLACK = "https://hooks.slack.com/services/T0001/B0001/slackroutesecret";
const as = (who: Person) => ({ token: who.token, device: who.device });
const storeOf = (orgId: string) => env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(orgId));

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

const turn = (microusd: number, billing: "api_key" | "subscription" = "api_key") => ({
  kind: "turn.usage",
  at: new Date(Date.now() - 60_000).toISOString(),
  session_id: "s_1",
  harness: "claude",
  model: "opus",
  billing_mode: billing,
  tokens: { output: 100 },
  cost: { reported_microusd: microusd },
});

interface BudgetBody {
  budget_id: string;
  target_kind: string;
  target_id: string;
  target_name: string;
  month_microusd: number;
  thresholds: number[];
  channels: { channel_id: string; kind: string; hint?: string; people?: string[] }[];
  can_edit: boolean;
  percent?: number;
  spent?: { total_microusd: number };
  fired?: number[];
}

async function create(org: Org, who: Person, body: Record<string, unknown>) {
  return callJson<{ budget: BudgetBody; signing_secrets: { channel_id: string; secret: string }[]; error?: string; detail?: string }>(
    `/v1/organizations/${org.id}/budgets`,
    { method: "POST", ...as(who), body },
  );
}

const list = (org: Org, who: Person) =>
  callJson<{
    month: string;
    budgets: BudgetBody[];
    people: Record<string, { name: string | null }>;
    may_create: Record<string, boolean>;
    choices: { people: { person_id: string }[]; teams: { id: string; name: string }[] };
  }>(
    `/v1/organizations/${org.id}/budgets`,
    as(who),
  );

/** An org at Usage with Ada in team A, and an outsider in another org. */
async function world() {
  const org = await organization();
  const ada = await person("ada");
  await join(org, ada, org.ownerId);
  await join(org, ada, org.teamA);
  for (const who of [org.owner, org.admin, org.teamAdmin, org.member, ada]) await manage(who, org.id);
  await patchPolicy(org, { telemetry_level: 1 });
  const other = await organization();
  return { org, ada, other };
}

async function auditDetails(org: Org) {
  const { results } = await env.DB.prepare("SELECT action, detail FROM audit_events WHERE org_id = ?1 AND action LIKE 'budget.%' ORDER BY at, id")
    .bind(org.id)
    .all<{ action: string; detail: string }>();
  return results;
}

describe("who sets and reads budgets", () => {
  it("lets org admins budget the org, a team or a person, and a team admin only people in their teams", async () => {
    const { org, ada, other } = await world();
    expect((await create(org, org.owner, { target_kind: "org", target_id: org.id, month_microusd: 1000 * USD })).status).toBe(201);
    expect((await create(org, org.admin, { target_kind: "team", target_id: org.teamA, month_microusd: 300 * USD })).status).toBe(201);
    const ada50 = await create(org, org.teamAdmin, { target_kind: "person", target_id: ada.sub, month_microusd: 50 * USD });
    expect(ada50.status).toBe(201);
    expect(ada50.body.budget).toMatchObject({ target_kind: "person", target_name: ada.sub, thresholds: [50, 80, 100], can_edit: true });

    const teamAdminOrg = await create(org, org.teamAdmin, { target_kind: "org", target_id: org.id, month_microusd: USD });
    expect([teamAdminOrg.status, teamAdminOrg.body.error]).toEqual([403, "budget_target_forbidden"]);
    expect((await create(org, org.teamAdmin, { target_kind: "team", target_id: org.teamA, month_microusd: USD })).status).toBe(403);
    const outside = await create(org, org.teamAdmin, { target_kind: "person", target_id: org.member.sub, month_microusd: USD });
    expect([outside.status, outside.body.detail]).toEqual([400, "body.target_id: a person in your teams"]);

    expect((await list(org, other.owner)).status).toBe(404);
    for (const who of [org.member, other.owner]) {
      expect((await create(org, who, { target_kind: "person", target_id: who.sub, month_microusd: USD })).status).toBe(404);
    }

    const admin = await list(org, org.admin);
    expect(admin.body.budgets.map((budget) => budget.target_kind)).toEqual(["org", "team", "person"]);
    expect(admin.body.budgets[1]?.target_name).toBe("A");
    expect(admin.body.may_create).toEqual({ org: true, team: true, person: true });
    const teamAdmin = await list(org, org.teamAdmin);
    expect(teamAdmin.body.budgets.map((budget) => [budget.target_kind, budget.can_edit])).toEqual([
      ["team", false],
      ["person", true],
    ]);
    expect(teamAdmin.body.may_create).toEqual({ org: false, team: false, person: true });
    expect(teamAdmin.body.choices.teams).toEqual([]);
    expect(teamAdmin.body.choices.people.map((row) => row.person_id).toSorted()).toEqual([ada.sub, org.teamAdmin.sub].toSorted());
    expect(admin.body.choices.teams.map((team) => team.name)).toEqual(["A", "B", "Parent", "Sub"]);
    expect(admin.body.choices.people.map((row) => row.person_id)).toContain(org.member.sub);

    const teamBudget = teamAdmin.body.budgets[0] as BudgetBody;
    const forbidden = await call(`/v1/organizations/${org.id}/budgets/${teamBudget.budget_id}`, { method: "PATCH", ...as(org.teamAdmin), body: { month_microusd: USD } });
    expect(forbidden.status).toBe(403);
    const orgBudget = admin.body.budgets[0] as BudgetBody;
    const hidden = await call(`/v1/organizations/${org.id}/budgets/${orgBudget.budget_id}:archive`, { method: "POST", ...as(org.teamAdmin) });
    expect(hidden.status).toBe(404);
  });

  it("shows a member the budgets that cover them, as far as totals are shared, and lets them change none", async () => {
    const { org, ada } = await world();
    for (const [kind, id] of [
      ["org", org.id],
      ["team", org.teamA],
      ["team", org.teamB],
      ["person", ada.sub],
      ["person", org.member.sub],
    ] as const) {
      const made = await create(org, org.owner, { target_kind: kind, target_id: id, month_microusd: 50 * USD, channels: [{ kind: "email", people: [org.admin.sub] }] });
      expect(made.status).toBe(201);
    }
    const targets = async () => (await list(org, ada)).body.budgets.map((budget) => [budget.target_kind, budget.target_id]);
    const own = ["person", ada.sub];
    await patchPolicy(org, { telemetry_member_visibility: "own" });
    expect(await targets()).toEqual([own]);
    await patchPolicy(org, { telemetry_member_visibility: "team_totals" });
    expect(await targets()).toEqual([["team", org.teamA], own]);
    await patchPolicy(org, { telemetry_member_visibility: "org_totals" });
    expect(await targets()).toEqual([["org", org.id], ["team", org.teamA], own]);

    const { body } = await list(org, ada);
    expect(body).toMatchObject({ may_create: { org: false, team: false, person: false }, people: {}, choices: { people: [], teams: [] } });
    for (const budget of body.budgets) {
      expect(budget.can_edit).toBe(false);
      expect(Object.keys(budget).toSorted()).toEqual(
        ["budget_id", "can_edit", "days", "fired", "forecast_microusd", "month", "month_microusd", "percent", "spent", "target_id", "target_kind", "target_name", "thresholds"],
      );
      expect(Object.keys((budget as unknown as { spent: object }).spent).toSorted()).toEqual(["total_microusd", "unpriced_turns"]);
      const path = `/v1/organizations/${org.id}/budgets/${budget.budget_id}`;
      expect((await call(path, { method: "PATCH", ...as(ada), body: { month_microusd: USD } })).status).toBe(404);
      expect((await call(`${path}:archive`, { method: "POST", ...as(ada) })).status).toBe(404);
    }
    expect(JSON.stringify(body)).not.toContain(org.admin.sub);
  });

  it("shows the budgets the caller's Mac shows: of the teams theirs sits in, and to a team admin beyond the teams they run", async () => {
    const { org, ada } = await world();
    const nested = await person("nested");
    await join(org, nested, org.ownerId);
    await join(org, nested, org.sub);
    await manage(nested, org.id);
    await join(org, org.teamAdmin, org.teamB);
    for (const [kind, id] of [
      ["org", org.id],
      ["team", org.teamA],
      ["team", org.teamB],
      ["team", org.parent],
      ["team", org.sub],
    ] as const) {
      const made = await create(org, org.owner, { target_kind: kind, target_id: id, month_microusd: 50 * USD, channels: [{ kind: "email", people: [org.admin.sub] }] });
      expect(made.status).toBe(201);
    }
    const targets = async (who: Person) => (await list(org, who)).body.budgets.map((budget) => budget.target_id).toSorted();
    const onMac = async (who: Person) => {
      const { body } = await callJson<{ budgets: { target_kind: string; name: string }[] }>("/v1/me/telemetry/budget", as(who));
      return body.budgets.map((budget) => `${budget.target_kind} ${budget.name}`).toSorted();
    };
    const inConsole = async (who: Person) => (await list(org, who)).body.budgets.map((budget) => `${budget.target_kind} ${budget.target_name}`).toSorted();

    await patchPolicy(org, { telemetry_member_visibility: "own" });
    expect([await targets(nested), await targets(org.teamAdmin)]).toEqual([[], [org.teamA]]);
    await patchPolicy(org, { telemetry_member_visibility: "team_totals" });
    expect(await targets(nested)).toEqual([org.parent, org.sub].toSorted());
    expect(await targets(org.teamAdmin)).toEqual([org.teamA, org.teamB].toSorted());
    await patchPolicy(org, { telemetry_member_visibility: "org_totals" });
    expect(await targets(nested)).toEqual([org.id, org.parent, org.sub].toSorted());
    expect(await targets(org.teamAdmin)).toEqual([org.id, org.teamA, org.teamB].toSorted());
    for (const who of [nested, ada, org.teamAdmin]) expect(await inConsole(who)).toEqual(await onMac(who));

    // The team admin runs A: only its budget says who is alerted, and nothing else here names them.
    const { budgets, people } = (await list(org, org.teamAdmin)).body;
    for (const budget of budgets) expect("channels" in budget, budget.target_name).toBe(budget.target_id === org.teamA);
    expect(Object.keys(people)).toEqual([org.admin.sub]);
    const whole = budgets.find((budget) => budget.target_kind === "org");
    expect(whole?.can_edit).toBe(false);
    expect((await call(`/v1/organizations/${org.id}/budgets/${whole?.budget_id}`, { method: "PATCH", ...as(org.teamAdmin), body: { month_microusd: USD } })).status).toBe(404);
  });

  it("checks every field and refuses a second budget for the same target", async () => {
    const { org, ada } = await world();
    const base = { target_kind: "person", target_id: ada.sub, month_microusd: 50 * USD };
    const cases: [Record<string, unknown>, string][] = [
      [{ ...base, target_kind: "repo" }, "body.target_kind"],
      [{ ...base, target_kind: "org", target_id: "org_x" }, "body.target_id"],
      [{ ...base, target_kind: "team", target_id: "own_x" }, "body.target_id"],
      [{ ...base, target_id: "user_nobody" }, "body.target_id"],
      [{ ...base, month_microusd: 0 }, "body.month_microusd"],
      [{ ...base, thresholds: [80, 80] }, "body.thresholds"],
      [{ ...base, thresholds: [] }, "body.thresholds"],
      [{ ...base, channels: Array.from({ length: 6 }, () => ({ kind: "email", people: [ada.sub] })) }, "body.channels"],
      [{ ...base, channels: [{ kind: "sms", to: "1" }] }, "body.channels[0].kind"],
      [{ ...base, channels: [{ kind: "email", people: ["user_nobody"] }] }, "body.channels"],
      [{ ...base, channels: [{ kind: "slack", url: "https://example.com/services/x" }] }, "body.channels[0].url"],
      [{ ...base, channels: [{ kind: "webhook", url: "http://hooks.example.com/x" }] }, "body.channels[0].url"],
      [{ ...base, channels: [{ kind: "webhook", url: "https://10.0.0.1/x" }] }, "body.channels[0].url"],
      [{ ...base, channels: [{ channel_id: "ch_000000000000" }] }, "body.channels[0]"],
      [{ ...base, extra: 1 }, "body"],
    ];
    for (const [body, field] of cases) {
      const refused = await create(org, org.owner, body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
      expect(refused.body.detail, JSON.stringify(body)).toContain(field);
    }
    expect((await create(org, org.owner, base)).status).toBe(201);
    const again = await create(org, org.owner, base);
    expect([again.status, again.body.error]).toEqual([409, "budget_exists"]);
    const badId = await call(`/v1/organizations/${org.id}/budgets/bud_nope`, { method: "PATCH", ...as(org.owner), body: { month_microusd: USD } });
    expect(badId.status).toBe(404);
  });
});

describe("channels and secrets", () => {
  it("shows a webhook's signing secret once, never a URL, and keeps a channel through a change", async () => {
    const { org, ada } = await world();
    const made = await create(org, org.owner, {
      target_kind: "person",
      target_id: ada.sub,
      month_microusd: 50 * USD,
      thresholds: [100, 80],
      channels: [
        { kind: "webhook", url: HOOK },
        { kind: "slack", url: SLACK },
        { kind: "email", people: [ada.sub] },
      ],
    });
    expect(made.status).toBe(201);
    expect(made.body.budget.thresholds).toEqual([80, 100]);
    const [hook, slack, email] = made.body.budget.channels;
    expect(made.body.signing_secrets).toEqual([{ channel_id: hook?.channel_id, secret: expect.stringMatching(/^whsec_/) }]);
    expect([hook?.hint, slack?.hint, email?.people]).toEqual(["hooks.example.com/…7d1e", "hooks.slack.com/…cret", [ada.sub]]);
    const secret = made.body.signing_secrets[0]?.secret as string;

    const changed = await callJson<{ budget: BudgetBody; signing_secrets: unknown[] }>(`/v1/organizations/${org.id}/budgets/${made.body.budget.budget_id}`, {
      method: "PATCH",
      ...as(org.owner),
      body: { month_microusd: 60 * USD, channels: [{ channel_id: hook?.channel_id }, { kind: "webhook", url: `${HOOK}/second` }] },
    });
    expect(changed.status).toBe(200);
    expect(changed.body.budget.channels.map((channel) => channel.kind)).toEqual(["webhook", "webhook"]);
    expect(changed.body.budget.channels[0]?.channel_id).toBe(hook?.channel_id);
    expect(changed.body.signing_secrets).toHaveLength(1);
    const unknown = await call(`/v1/organizations/${org.id}/budgets/${made.body.budget.budget_id}`, {
      method: "PATCH",
      ...as(org.owner),
      body: { channels: [{ channel_id: slack?.channel_id }] },
    });
    expect(unknown.status).toBe(400);
    const empty = await call(`/v1/organizations/${org.id}/budgets/${made.body.budget.budget_id}`, { method: "PATCH", ...as(org.owner), body: {} });
    expect(empty.status).toBe(400);

    const listed = await list(org, org.owner);
    const archived = await callJson(`/v1/organizations/${org.id}/budgets/${made.body.budget.budget_id}:archive`, { method: "POST", ...as(org.owner) });
    expect(archived.status).toBe(200);
    expect((await call(`/v1/organizations/${org.id}/budgets/${made.body.budget.budget_id}:archive`, { method: "POST", ...as(org.owner) })).status).toBe(404);
    expect((await list(org, org.owner)).body.budgets).toEqual([]);

    const audit = await auditDetails(org);
    expect(audit.map((row) => row.action)).toEqual(["budget.create", "budget.update", "budget.archive"]);
    expect(JSON.parse(audit[0]?.detail ?? "{}")).toMatchObject({ target_kind: "person", month_microusd: 50 * USD, channels: ["webhook", "slack", "email"] });
    expect(JSON.parse(audit[1]?.detail ?? "{}")).toMatchObject({ changed: ["month_microusd", "channels"] });
    const everything = JSON.stringify([made.body.budget, changed.body.budget, listed.body, archived.body, audit]);
    for (const hidden of [HOOK, SLACK, "slackroutesecret", "acme-budget", secret, "url_sealed", "secret_sealed"]) expect(everything).not.toContain(hidden);
    expect(JSON.stringify(audit)).not.toContain("hooks.");
  });

  it("emails the channel's members when email is set up", async () => {
    const { org, ada } = await world();
    await env.DB.prepare("UPDATE persons SET email = ?2 WHERE id = ?1").bind(ada.sub, "ada@acme.test").run();
    await send(ada, [turn(41 * USD)]);
    const made = await create(org, org.owner, {
      target_kind: "person",
      target_id: ada.sub,
      month_microusd: 50 * USD,
      channels: [{ kind: "email", people: [ada.sub] }],
    });
    expect(made.status).toBe(201);
    const mail: { to: string; from: string; subject: string; text: string }[] = [];
    await runInDurableObject(storeOf(org.id), (instance: OrgTelemetry) => {
      const sender: EmailSender = {
        send: async (message) => {
          mail.push({ to: message.to, from: message.from.email, subject: message.subject, text: message.text });
          return { messageId: "m_1" };
        },
      };
      Object.assign(instance, { mailer: () => ({ sender, from: "alerts@bridge.test" }) });
    });
    expect(await storeOf(org.id).runBudgets(org.id, Date.now())).toEqual({ queued: 1, sent: 1, failed: 0 });
    expect(mail).toEqual([
      {
        to: "ada@acme.test",
        from: "alerts@bridge.test",
        subject: expect.stringContaining("at 80%"),
        text: expect.stringContaining("$41.00 of $50.00"),
      },
    ]);
    const listed = await list(org, org.owner);
    expect(listed.body.budgets[0]).toMatchObject({ fired: [50, 80], sent: [80], percent: 82 });
    expect(listed.body.people[ada.sub]).toBeDefined();
  });
});

const mine = (who: Person) =>
  callJson<{ month: string; budgets: { target_kind: string; name: string; percent: number; state: string; month_microusd: number; spent_microusd: number }[] }>(
    "/v1/me/telemetry/budget",
    as(who),
  );

describe("a person's Mac", () => {
  it("reads the budgets that cover them, by the org's member visibility", async () => {
    const { org, ada } = await world();
    await send(ada, [turn(41 * USD), turn(400 * USD, "subscription")]);
    await create(org, org.owner, { target_kind: "person", target_id: ada.sub, month_microusd: 50 * USD });
    await create(org, org.owner, { target_kind: "team", target_id: org.teamA, month_microusd: 41 * USD });
    await create(org, org.owner, { target_kind: "team", target_id: org.teamB, month_microusd: USD });
    await create(org, org.owner, { target_kind: "org", target_id: org.id, month_microusd: 100 * USD });

    const own = await mine(ada);
    expect(own.status).toBe(200);
    expect(own.body.month).toBe(new Date().toISOString().slice(0, 7));
    expect(own.body.budgets).toEqual([{ target_kind: "person", name: ada.sub, percent: 82, state: "warning", month_microusd: 50 * USD, spent_microusd: 41 * USD }]);

    await patchPolicy(org, { telemetry_member_visibility: "team_totals" });
    expect((await mine(ada)).body.budgets.map((budget) => [budget.target_kind, budget.name, budget.state])).toEqual([
      ["team", "A", "over"],
      ["person", ada.sub, "warning"],
    ]);
    await patchPolicy(org, { telemetry_member_visibility: "org_totals" });
    expect((await mine(ada)).body.budgets.map((budget) => budget.target_kind)).toEqual(["team", "person", "org"]);
    // An org admin sees every budget that covers them, whatever the visibility.
    await patchPolicy(org, { telemetry_member_visibility: "own" });
    expect((await mine(org.admin)).body.budgets.map((budget) => budget.target_kind)).toEqual(["org"]);

    await patchPolicy(org, { telemetry_level: 0 });
    expect((await mine(ada)).body.budgets).toEqual([]);
  });

  it("answers nothing to a person no organization manages", async () => {
    const loner = await person("loner");
    const answer = await mine(loner);
    expect([answer.status, answer.body.budgets]).toEqual([200, []]);
  });

  it("rejects a malformed agent stamp before creating a budget or audit row", async () => {
    const { org } = await world();
    const rejected = await callJson(`/v1/organizations/${org.id}/budgets`, {
      method: "POST",
      ...as(org.owner),
      headers: { "x-bridge-via": "bridge-org" },
      body: { target_kind: "org", target_id: org.id, month_microusd: 500 * USD },
    });
    expect(rejected.status).toBe(400);
    expect((await list(org, org.owner)).body.budgets).toEqual([]);
    expect(await auditDetails(org)).toEqual([]);
  });
});
