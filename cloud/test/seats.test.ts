// The seat ledger (#1431), through the Worker: who reaches it, one open seat
// per person and harness, ending and changing, the CSV import that refuses a
// whole file for one bad row, detected seats, flags, prorated cost, audit.

import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTelemetry } from "../src/org-telemetry";
import { seatCostIn } from "../src/seat-cost";
import { call, callJson, count, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { join, manage, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const { person, organization } = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("kid-seats");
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

const DAY_MS = 86_400_000;
const TODAY = () => new Date().toISOString().slice(0, 10);
const dayAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
const HEADER = "email,harness,plan,monthly_usd,billing_source,payment_ref,started_on,approved_by,note";

interface SeatBody {
  seat_id: string;
  person_id: string;
  harness: string;
  plan: string;
  plan_label: string | null;
  monthly_microusd: number;
  started_on: string;
  ended_on: string | null;
  last_seen?: string | null;
  flag?: string | null;
  name?: string | null;
  email?: string | null;
}

interface ListBody {
  seats: SeatBody[];
  summary: { open: number; monthly_microusd: number; stale: number; unconfirmed: number };
  next_cursor: string | null;
}

interface World {
  org: Org;
  ada: Person;
  bo: Person;
  cy: Person;
}

async function setEmail(who: Person, email: string, name: string) {
  await env.DB.prepare("UPDATE persons SET email = ?2, name = ?3 WHERE id = ?1").bind(who.sub, email, name).run();
}

/** Acme with Ada, Bo and Cy as members, each managed, capture at Usage. */
async function world(): Promise<World> {
  const org = await organization();
  const ada = await person("ada");
  const bo = await person("bo");
  const cy = await person("cy");
  for (const [who, email, name] of [
    [ada, "ada@acme.test", "Ada"],
    [bo, "bo@acme.test", "Bo"],
    [cy, "cy@acme.test", "Cy"],
  ] as const) {
    await join(org, who, org.ownerId);
    await manage(who, org.id);
    await setEmail(who, email, name);
  }
  const policy = await call(`/v1/organizations/${org.id}/policy`, {
    method: "PATCH",
    token: org.owner.token,
    device: org.owner.device,
    body: { telemetry_level: 1 },
  });
  expect(policy.status).toBe(200);
  return { org, ada, bo, cy };
}

const as = (who: Person) => ({ token: who.token, device: who.device });

function seatBody(who: Person, overrides: Record<string, unknown> = {}) {
  return { person_id: who.sub, harness: "claude", plan: "max20x", monthly_microusd: 200_000_000, billing_source: "company_card", ...overrides };
}

async function openSeat(org: Org, body: Record<string, unknown>, by: Person = org.owner) {
  return callJson<{ seat: SeatBody } & { error?: string }>(`/v1/organizations/${org.id}/seats`, { method: "POST", ...as(by), body });
}

async function list(org: Org, status = "open", by: Person = org.owner) {
  const listed = await callJson<ListBody>(`/v1/organizations/${org.id}/seats?status=${status}`, as(by));
  expect(listed.status).toBe(200);
  return listed.body;
}

async function importCsv(org: Org, csv: string, dryRun: boolean) {
  const response = await exports.default.fetch(
    new Request(`https://cloud.test/v1/organizations/${org.id}/seats:import${dryRun ? "?dry_run=1" : ""}`, {
      method: "POST",
      headers: { authorization: `Bearer ${org.owner.token}`, "x-bridge-device": org.owner.device, "content-type": "text/csv" },
      body: csv,
    }),
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function send(who: Person, events: Record<string, unknown>[]) {
  const sent = await callJson("/v1/telemetry:ingest", {
    method: "POST",
    ...as(who),
    body: { schema: 1, events: events.map((event) => ({ event_id: crypto.randomUUID(), ...event })) },
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
}

const turn = (daysAgo: number, harness: string) => ({
  kind: "turn.usage",
  at: new Date(Date.now() - daysAgo * DAY_MS - 60_000).toISOString(),
  session_id: `s_${harness}_${daysAgo}`,
  harness,
  billing_mode: "subscription",
  model: "opus",
  tokens: { output: 10 },
});

describe("the seat ledger", () => {
  it("answers only the org owner and org admins; everyone else gets 404 on every route", async () => {
    const { org, ada } = await world();
    const { seat } = (await openSeat(org, seatBody(ada))).body;
    const other = await organization();
    const routes: [string, string, unknown][] = [
      ["GET", `/v1/organizations/${org.id}/seats`, undefined],
      ["POST", `/v1/organizations/${org.id}/seats`, seatBody(ada, { harness: "codex", plan: "chatgpt_pro" })],
      ["POST", `/v1/organizations/${org.id}/seats/${seat.seat_id}:end`, {}],
      ["POST", `/v1/organizations/${org.id}/seats/${seat.seat_id}:change`, { plan: "pro", monthly_microusd: 1, billing_source: "personal" }],
      ["GET", `/v1/organizations/${org.id}/seats/detected`, undefined],
      ["GET", `/v1/organizations/${org.id}/seats/cost`, undefined],
    ];
    for (const who of [org.teamAdmin, org.member, ada, other.owner, other.admin]) {
      for (const [method, path, body] of routes) {
        const response = await call(path, { method, ...as(who), body });
        expect(response.status, `${method} ${path} for ${who.sub}`).toBe(404);
      }
      const imported = await exports.default.fetch(
        new Request(`https://cloud.test/v1/organizations/${org.id}/seats:import?dry_run=1`, {
          method: "POST",
          headers: { authorization: `Bearer ${who.token}`, "x-bridge-device": who.device, "content-type": "text/csv" },
          body: `${HEADER}\n`,
        }),
      );
      expect(imported.status, `import for ${who.sub}`).toBe(404);
    }
    for (const who of [org.owner, org.admin]) {
      expect((await call(`/v1/organizations/${org.id}/seats`, as(who))).status).toBe(200);
      expect((await call(`/v1/organizations/${org.id}/seats/detected`, as(who))).status).toBe(200);
    }
    expect((await call(`/v1/organizations/${org.id}/seats`)).status).toBe(401);
  });

  it("refuses a second open seat for the same person and harness with 409, and audits each write", async () => {
    const { org, ada, bo } = await world();
    const first = await openSeat(org, seatBody(ada, { started_on: "2026-11-01", payment_ref: "PO-7", note: "Platform lead" }));
    expect(first.status).toBe(201);
    expect(first.body.seat).toMatchObject({ person_id: ada.sub, harness: "claude", plan: "max20x", started_on: "2026-11-01", ended_on: null });
    const again = await openSeat(org, seatBody(ada, { plan: "pro", monthly_microusd: 20_000_000 }));
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("seat_open");
    expect((await openSeat(org, seatBody(ada, { harness: "codex", plan: "chatgpt_pro" }), org.admin)).status).toBe(201);
    expect((await openSeat(org, seatBody(bo, { started_on: undefined }))).body.seat.started_on).toBe(TODAY());
    const outsider = await person("outsider");
    expect((await openSeat(org, seatBody(outsider))).status).toBe(400);
    expect(await count("audit_events", "action = 'seat.create' AND org_id = ?", org.id)).toBe(3);
    const audit = await env.DB.prepare("SELECT detail, actor_person_id FROM audit_events WHERE action = 'seat.create' AND org_id = ? ORDER BY at").bind(org.id).all<{ detail: string; actor_person_id: string }>();
    expect(JSON.parse(audit.results[0]?.detail ?? "{}")).toMatchObject({ person_id: ada.sub, harness: "claude", plan: "max20x", monthly_microusd: 200_000_000 });
    expect(audit.results[1]?.actor_person_id).toBe(org.admin.sub);
  });

  it("refuses bad input with 400 and names the field", async () => {
    const { org, ada } = await world();
    const cases: [Record<string, unknown>, string][] = [
      [seatBody(ada, { extra: 1 }), "body: unknown field"],
      [seatBody(ada, { harness: "codex" }), "body.plan: for codex"],
      [seatBody(ada, { harness: "cursor", plan: "other" }), "body.plan_label: needed"],
      [seatBody(ada, { monthly_microusd: 10_000_000_001 }), "body.monthly price"],
      [seatBody(ada, { monthly_microusd: 1.5 }), "body.monthly price"],
      [seatBody(ada, { billing_source: "cash" }), "body.billing_source"],
      [seatBody(ada, { started_on: "2026-02-30" }), "body.started_on"],
      [seatBody(ada, { person_id: 7 }), "body.person_id"],
    ];
    for (const [body, detail] of cases) {
      const response = await callJson<{ error: string; detail: string }>(`/v1/organizations/${org.id}/seats`, { method: "POST", ...as(org.owner), body });
      expect(response.status, detail).toBe(400);
      expect(response.body.detail.startsWith(detail), `${response.body.detail} starts with ${detail}`).toBe(true);
    }
    expect((await call(`/v1/organizations/${org.id}/seats?status=closed`, as(org.owner))).status).toBe(400);
    expect((await call(`/v1/organizations/${org.id}/seats/seat_${"0".repeat(32)}:end`, { method: "POST", ...as(org.owner), body: {} })).status).toBe(404);
    expect(await count("audit_events", "action LIKE 'seat.%' AND org_id = ?", org.id)).toBe(0);
  });

  it("ends a seat: it leaves the open seats and the monthly total and stays in History", async () => {
    const { org, ada, bo } = await world();
    const a = (await openSeat(org, seatBody(ada, { started_on: dayAgo(40) }))).body.seat;
    await openSeat(org, seatBody(bo, { harness: "codex", plan: "chatgpt_plus", monthly_microusd: 20_000_000 }));
    expect((await list(org)).summary).toMatchObject({ open: 2, monthly_microusd: 220_000_000 });
    const early = await call(`/v1/organizations/${org.id}/seats/${a.seat_id}:end`, { method: "POST", ...as(org.owner), body: { ended_on: dayAgo(41) } });
    expect(early.status).toBe(400);
    const ended = await callJson<{ seat: SeatBody }>(`/v1/organizations/${org.id}/seats/${a.seat_id}:end`, { method: "POST", ...as(org.owner), body: {} });
    expect(ended.status).toBe(200);
    expect(ended.body.seat.ended_on).toBe(TODAY());
    const open = await list(org);
    expect(open.summary).toMatchObject({ open: 1, monthly_microusd: 20_000_000 });
    expect(open.seats.map((seat) => seat.person_id)).toEqual([bo.sub]);
    const history = await list(org, "ended");
    expect(history.seats.map((seat) => [seat.seat_id, seat.ended_on, seat.flag, seat.name])).toEqual([[a.seat_id, TODAY(), null, "Ada"]]);
    expect((await list(org, "all")).seats).toHaveLength(2);
    const twice = await callJson<{ error: string }>(`/v1/organizations/${org.id}/seats/${a.seat_id}:end`, { method: "POST", ...as(org.owner), body: {} });
    expect([twice.status, twice.body.error]).toEqual([409, "seat_ended"]);
    expect(await count("audit_events", "action = 'seat.end' AND org_id = ?", org.id)).toBe(1);
  });

  it("changes a plan in one step: the old seat ends that day and its successor opens", async () => {
    const { org, ada } = await world();
    const before = (await openSeat(org, seatBody(ada, { plan: "max5x", monthly_microusd: 100_000_000, started_on: dayAgo(30) }))).body.seat;
    const on = dayAgo(5);
    const changed = await callJson<{ ended: SeatBody; seat: SeatBody }>(`/v1/organizations/${org.id}/seats/${before.seat_id}:change`, {
      method: "POST",
      ...as(org.owner),
      body: { on, plan: "max20x", monthly_microusd: 200_000_000, billing_source: "company_card", note: "Upgraded" },
    });
    expect(changed.status).toBe(200);
    expect(changed.body.ended).toMatchObject({ seat_id: before.seat_id, ended_on: on });
    expect(changed.body.seat).toMatchObject({ person_id: ada.sub, harness: "claude", plan: "max20x", started_on: on, ended_on: null });
    expect((await list(org)).seats.map((seat) => seat.plan)).toEqual(["max20x"]);
    expect((await list(org, "ended")).seats.map((seat) => seat.plan)).toEqual(["max5x"]);
    const stale = await call(`/v1/organizations/${org.id}/seats/${before.seat_id}:change`, {
      method: "POST",
      ...as(org.owner),
      body: { plan: "pro", monthly_microusd: 1, billing_source: "personal" },
    });
    expect(stale.status).toBe(409);
    const wrongPlan = await call(`/v1/organizations/${org.id}/seats/${changed.body.seat.seat_id}:change`, {
      method: "POST",
      ...as(org.owner),
      body: { plan: "chatgpt_pro", monthly_microusd: 1, billing_source: "personal" },
    });
    expect(wrongPlan.status).toBe(400);
    const audit = await env.DB.prepare("SELECT detail FROM audit_events WHERE action = 'seat.change' AND org_id = ?").bind(org.id).all<{ detail: string }>();
    expect(audit.results.map((row) => JSON.parse(row.detail).opened.plan)).toEqual(["max20x"]);
  });

  it("leaves a seat open and nothing new when the second half of a change fails", async () => {
    const { org, ada } = await world();
    const seat = (await openSeat(org, seatBody(ada))).body.seat;
    const store = env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(org.id));
    const change = { plan: "pro", plan_label: null, monthly_microusd: -1, billing_source: "personal", payment_ref: null, approved_by: null, note: null };
    // Inside the object, so the refusal reaches the test instead of the runtime.
    await runInDurableObject(store, async (instance: OrgTelemetry) => {
      await expect(instance.changeSeat(org.id, seat.seat_id, TODAY(), change, new Date().toISOString())).rejects.toThrow(/CHECK constraint/);
    });
    const after = await list(org, "all");
    expect(after.seats.map((row) => [row.seat_id, row.ended_on])).toEqual([[seat.seat_id, null]]);
  });

  it("imports nothing when one row is bad, names every bad row, then imports a fixed file at once", async () => {
    const { org, ada, bo, cy } = await world();
    await openSeat(org, seatBody(cy, { harness: "codex", plan: "chatgpt_plus", monthly_microusd: 20_000_000 }));
    const bad = [
      HEADER,
      "ada@acme.test,claude,max20x,200,company_card,PO-1,2026-11-01,Grace,",
      "bo@acme.test,codex,max20x,200,company_card,,,,",
      "nobody@acme.test,claude,pro,20,personal,,,,",
      "ada@acme.test,claude,pro,20,personal,,,,",
      "cy@acme.test,codex,chatgpt_pro,200,company_card,,,,",
      "bo@acme.test,cursor,other:Cursor Business,40,reimbursed,,,,",
    ].join("\r\n");
    const preview = await importCsv(org, bad, true);
    expect(preview.status).toBe(200);
    expect(preview.body.valid).toBe(false);
    const rows = preview.body.rows as { row: number; errors: string[]; person_id: string | null; name: string | null }[];
    expect(rows.map((row) => [row.row, row.errors.length > 0])).toEqual([
      [2, false],
      [3, true],
      [4, true],
      [5, true],
      [6, true],
      [7, false],
    ]);
    expect(rows[1]?.errors[0]).toMatch(/^plan: for codex/);
    expect(rows[2]?.errors).toEqual(["email: not a member of this organization"]);
    expect(rows[3]?.errors).toEqual(["another seat for this person and harness on row 2"]);
    expect(rows[4]?.errors).toEqual(["this person already has an open seat for this harness"]);
    expect(rows[0]).toMatchObject({ person_id: ada.sub, name: "Ada" });

    const refused = await importCsv(org, bad, false);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe("invalid_rows");
    expect((refused.body.rows as { row: number }[]).map((row) => row.row)).toEqual([3, 4, 5, 6]);
    expect((await list(org)).summary.open).toBe(1);
    expect(await count("audit_events", "action = 'seat.import' AND org_id = ?", org.id)).toBe(0);

    const fixed = [HEADER, "ada@acme.test,claude,max20x,200,company_card,PO-1,2026-11-01,Grace,", `bo@acme.test,cursor,"other:Cursor Business",40,reimbursed,,,,"Team, design"`].join("\n");
    const imported = await importCsv(org, `\uFEFF${fixed}\n`, false);
    expect(imported.status).toBe(201);
    expect(imported.body.imported).toBe(2);
    const open = await list(org);
    expect(open.summary).toMatchObject({ open: 3, monthly_microusd: 260_000_000 });
    expect(open.seats.find((seat) => seat.person_id === bo.sub)).toMatchObject({ harness: "cursor", plan: "other", plan_label: "Cursor Business" });
    expect(await count("audit_events", "action = 'seat.import' AND org_id = ?", org.id)).toBe(1);

    const wrongType = await call(`/v1/organizations/${org.id}/seats:import`, { method: "POST", ...as(org.owner), body: { csv: fixed } });
    expect(wrongType.status).toBe(415);
    const noHeader = await importCsv(org, "ada@acme.test,claude,pro,20,personal,,,,\n", true);
    expect([noHeader.status, noHeader.body.error]).toEqual([400, "invalid_file"]);
  });

  it("detects a person with a plan reading and no open seat, prefills the latest price, and drops them once added", async () => {
    const { org, ada, bo } = await world();
    await openSeat(org, seatBody(bo, { plan: "max20x", monthly_microusd: 180_000_000 }));
    await send(ada, [
      { kind: "quota.reading", at: new Date(Date.now() - 60_000).toISOString(), harness: "claude", quota: { window: "7d", used_percent: 40, plan: "Max (20x)" } },
      { kind: "quota.reading", at: new Date(Date.now() - 60_000).toISOString(), harness: "codex", quota: { window: "5h", used_percent: 10, plan: "plus" } },
    ]);
    // Bo has a reading too, but already a seat for it.
    await send(bo, [{ kind: "quota.reading", at: new Date(Date.now() - 60_000).toISOString(), harness: "claude", quota: { window: "7d", used_percent: 5, plan: "Max (20x)" } }]);
    const detected = await callJson<{ detected: Record<string, unknown>[] }>(`/v1/organizations/${org.id}/seats/detected`, as(org.owner));
    expect(detected.body.detected).toEqual([
      expect.objectContaining({ person_id: ada.sub, harness: "claude", reading_plan: "Max (20x)", plan: "max20x", monthly_microusd: 180_000_000, name: "Ada", email: "ada@acme.test" }),
      expect.objectContaining({ person_id: ada.sub, harness: "codex", reading_plan: "plus", plan: "chatgpt_plus", monthly_microusd: null }),
    ]);
    await openSeat(org, seatBody(ada));
    const after = await callJson<{ detected: { harness: string }[] }>(`/v1/organizations/${org.id}/seats/detected`, as(org.owner));
    expect(after.body.detected.map((row) => row.harness)).toEqual(["codex"]);
  });

  it("flags open seats unconfirmed when never seen and stale when unused for 14 days", async () => {
    const { org, ada, bo, cy } = await world();
    await send(ada, [turn(0, "claude")]);
    await send(bo, [turn(20, "claude")]);
    await send(cy, [turn(0, "codex")]);
    for (const who of [ada, bo, cy]) await openSeat(org, seatBody(who));
    const listed = await list(org);
    const flag = (who: Person) => listed.seats.find((seat) => seat.person_id === who.sub);
    expect(flag(ada)).toMatchObject({ flag: null, last_seen: TODAY() });
    expect(flag(bo)).toMatchObject({ flag: "stale", last_seen: dayAgo(20) });
    // Cy used Codex, not Claude: the Claude seat is unconfirmed.
    expect(flag(cy)).toMatchObject({ flag: "unconfirmed", last_seen: null });
    expect(listed.summary).toMatchObject({ open: 3, stale: 1, unconfirmed: 1 });
  });

  it("prorates seat cost by day over a range, per harness and per person", async () => {
    const { org, ada, bo } = await world();
    const a = (await openSeat(org, seatBody(ada, { started_on: dayAgo(45) }))).body.seat;
    const b = (await openSeat(org, seatBody(bo, { harness: "codex", plan: "chatgpt_pro", monthly_microusd: 200_000_000, started_on: dayAgo(10) }))).body.seat;
    await call(`/v1/organizations/${org.id}/seats/${b.seat_id}:end`, { method: "POST", ...as(org.owner), body: { ended_on: dayAgo(3) } });
    const [from, to] = [dayAgo(29), TODAY()];
    const cost = await callJson<{ total_microusd: number; by_harness: { harness: string; microusd: number }[]; by_person: { person_id: string; microusd: number }[] }>(
      `/v1/organizations/${org.id}/seats/cost?from=${from}&to=${to}`,
      as(org.owner),
    );
    expect(cost.status).toBe(200);
    const adaCost = seatCostIn(a, from, to, TODAY());
    const boCost = seatCostIn({ ...b, ended_on: dayAgo(3) }, from, to, TODAY());
    expect(adaCost).toBeGreaterThan(0);
    expect(boCost).toBeGreaterThan(0);
    expect(cost.body.total_microusd).toBe(adaCost + boCost);
    expect(cost.body.by_harness).toEqual([
      { harness: "claude", microusd: adaCost },
      { harness: "codex", microusd: boCost },
    ]);
    expect(cost.body.by_person.map((row) => row.person_id).toSorted()).toEqual([ada.sub, bo.sub].toSorted());
  });

  it("pages the ledger with a cursor bound to its status", async () => {
    const { org, ada, bo, cy } = await world();
    for (const who of [ada, bo, cy]) await openSeat(org, seatBody(who));
    const first = await callJson<ListBody>(`/v1/organizations/${org.id}/seats?limit=2`, as(org.owner));
    expect(first.body.seats).toHaveLength(2);
    expect(first.body.summary.open).toBe(3);
    const cursor = first.body.next_cursor as string;
    const second = await callJson<ListBody>(`/v1/organizations/${org.id}/seats?limit=2&cursor=${cursor}`, as(org.owner));
    expect(second.body.seats).toHaveLength(1);
    expect(second.body.next_cursor).toBeNull();
    expect(new Set([...first.body.seats, ...second.body.seats].map((seat) => seat.person_id)).size).toBe(3);
    expect((await call(`/v1/organizations/${org.id}/seats?status=ended&cursor=${cursor}`, as(org.owner))).status).toBe(400);
    const other = await organization();
    expect((await call(`/v1/organizations/${other.id}/seats?limit=2&cursor=${cursor}`, as(other.owner))).status).toBe(400);
  });

  it("returns 404 before query or media-type validation for unauthorized callers", async () => {
    const { org } = await world();
    expect((await call(`/v1/organizations/${org.id}/seats?status=bogus`, as(org.member))).status).toBe(404);
    expect((await call(`/v1/organizations/${org.id}/seats:import`, { method: "POST", ...as(org.member), body: { wrong: true } })).status).toBe(404);
    expect((await call(`/v1/organizations/${org.id}/seats/cost?from=not-a-day`, as(org.teamAdmin))).status).toBe(404);
    expect(
      (
        await exports.default.fetch(
          new Request(`https://cloud.test/v1/organizations/${org.id}/seats`, {
            method: "POST",
            headers: { authorization: `Bearer ${org.member.token}`, "x-bridge-device": org.member.device, "content-type": "text/plain" },
            body: "not json",
          }),
        )
      ).status,
    ).toBe(404);
  });

  it("ignores harnessless readings in detected, breaks equal-timestamp ties by event_id, and counts plan-only readings as seen", async () => {
    const { org, ada } = await world();
    const at = new Date(Date.now() - 60_000).toISOString();
    await send(ada, [
      { event_id: "00000000-0000-4000-8000-000000000001", kind: "quota.reading", at, quota: { window: "7d", plan: "Pro" } },
      { event_id: "00000000-0000-4000-8000-000000000002", kind: "quota.reading", at, harness: "claude", quota: { window: "5h", plan: "Pro" } },
      { event_id: "00000000-0000-4000-8000-000000000003", kind: "quota.reading", at, harness: "claude", quota: { window: "7d", plan: "Max (20x)" } },
    ]);
    const detected = await callJson<{ detected: { harness: string; plan: string }[] }>(`/v1/organizations/${org.id}/seats/detected`, as(org.owner));
    expect(detected.body.detected).toEqual([expect.objectContaining({ harness: "claude", plan: "max20x" })]);
    await openSeat(org, seatBody(ada));
    const listed = await list(org);
    expect(listed.seats[0]).toMatchObject({ last_seen: at.slice(0, 10), flag: null });
  });

  it("flags ambiguous member emails and reports duplicates and clashes even alongside other row errors", async () => {
    const { org, bo } = await world();
    const twin = await person("ada-twin");
    await join(org, twin, org.ownerId);
    await setEmail(twin, "ADA@acme.test", "Ada Two");
    await openSeat(org, seatBody(bo, { harness: "claude" }));
    const csv = [
      HEADER,
      "ada@acme.test,claude,pro,20,company_card,,,,",
      "bo@acme.test,claude,pro,20,company_card,,2026-02-30,,",
      "bo@acme.test,claude,max5x,100,company_card,,,,",
    ].join("\n");
    const preview = await importCsv(org, csv, true);
    expect(preview.status).toBe(200);
    expect(preview.body.valid).toBe(false);
    const rows = preview.body.rows as { row: number; errors: string[] }[];
    expect(rows[0]?.errors).toEqual(["email: matches more than one member; add this seat individually"]);
    expect(rows[1]?.errors).toContain("this person already has an open seat for this harness");
    expect(rows[2]?.errors).toEqual(["another seat for this person and harness on row 3"]);
  });

  it("returns clashes instead of throwing when openSeats receives duplicate person and harness entries", async () => {
    const { org, ada } = await world();
    const store = env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(org.id));
    const entry = {
      person_id: ada.sub,
      harness: "claude",
      plan: "pro",
      plan_label: null,
      monthly_microusd: 20_000_000,
      billing_source: "company_card",
      payment_ref: null,
      started_on: TODAY(),
      approved_by: null,
      note: null,
    };
    const result = await store.openSeats(org.id, [entry, entry], new Date().toISOString());
    expect(result).toEqual({ clashes: [1] });
    expect((await list(org)).seats).toEqual([]);
  });

  it("keeps keyset pagination free of duplicates when a newer seat is opened between pages", async () => {
    const { org, ada, bo, cy } = await world();
    await openSeat(org, seatBody(ada, { started_on: dayAgo(3) }));
    await openSeat(org, seatBody(bo, { started_on: dayAgo(2) }));
    const first = await callJson<ListBody>(`/v1/organizations/${org.id}/seats?limit=1`, as(org.owner));
    expect(first.body.seats.map((seat) => seat.person_id)).toEqual([bo.sub]);
    await openSeat(org, seatBody(cy, { started_on: dayAgo(1) }));
    const second = await callJson<ListBody>(`/v1/organizations/${org.id}/seats?limit=2&cursor=${first.body.next_cursor}`, as(org.owner));
    expect(second.body.seats.map((seat) => seat.person_id)).toEqual([ada.sub]);
  });
});
