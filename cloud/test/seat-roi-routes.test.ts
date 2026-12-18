// Seat ROI (Team Dashboard 17) through the Worker: who reads it, the verdict each seeded seat gets, its reason,
// impact from the latest price, and the value multiple at list API prices.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTelemetry } from "../src/org-telemetry";
import { callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { join, manage, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const { person, organization } = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("kid-seat-roi");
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
const DAY_MS = 86_400_000;
const dayAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
const as = (who: Person) => ({ token: who.token, device: who.device });
const storeOf = (orgId: string) => env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(orgId));

interface RoiRow {
  seat_id: string;
  person_id: string;
  name: string | null;
  email: string | null;
  harness: string;
  plan: string;
  monthly_microusd: number;
  verdict: string;
  reason: string;
  best_guess: string;
  suggested_plan: string | null;
  monthly_impact_microusd: number | null;
  api_equivalent_microusd: number | null;
  seat_cost_microusd: number;
  value_multiple: number | null;
}

interface Roi {
  today: string;
  window_days: number;
  seats: RoiRow[];
  totals: { seats: number; monthly_microusd: number; monthly_impact_microusd: number };
}

async function named(who: Person, name: string) {
  await env.DB.prepare("UPDATE persons SET email = ?2, name = ?3 WHERE id = ?1").bind(who.sub, `${name.toLowerCase()}@acme.test`, name).run();
}

async function openSeat(org: Org, who: Person, plan: string, monthly: number, startedDaysAgo: number) {
  const opened = await callJson<{ seat: { seat_id: string } }>(`/v1/organizations/${org.id}/seats`, {
    method: "POST",
    ...as(org.owner),
    body: { person_id: who.sub, harness: "claude", plan, monthly_microusd: monthly, billing_source: "company_card", started_on: dayAgo(startedDaysAgo) },
  });
  expect(opened.status, JSON.stringify(opened.body)).toBe(201);
  return opened.body.seat.seat_id;
}

/** Usage days for a person on Claude: one session each, with the API-equivalent spread evenly. */
async function used(org: Org, who: Person, daysAgo: number[], apiEquivalent = 0) {
  await runInDurableObject(storeOf(org.id), (_store: OrgTelemetry, state) => {
    for (const days of daysAgo) {
      state.storage.sql.exec(
        `INSERT INTO rollup_daily (day, person_id, harness, model, repo, billing_mode, sessions, turns, estimated_microusd)
         VALUES (?, ?, 'claude', 'claude-opus-5-5', '', 'subscription', 1, 3, ?)`,
        dayAgo(days),
        who.sub,
        Math.round(apiEquivalent / daysAgo.length),
      );
    }
  });
}

async function capHits(org: Org, who: Person, count: number) {
  await runInDurableObject(storeOf(org.id), (_store: OrgTelemetry, state) => {
    for (let n = 0; n < count; n += 1) {
      state.storage.sql.exec("INSERT INTO quota_cap_hits (person_id, harness, slot, day) VALUES (?, 'claude', ?, ?)", who.sub, `slot_${n}`, dayAgo(n + 1));
    }
  });
}

const range = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, index) => from - index);

/**
 * Acme with four Claude seats: Ada on Pro, capped often (needs more); Bo on Pro for a week (thin data);
 * Cy on Pro, barely used; Dee on Max 5x, used steadily (right sized, $640 of API-equivalent).
 */
async function world() {
  const org = await organization();
  const people: Record<string, Person> = {};
  for (const name of ["Ada", "Bo", "Cy", "Dee"]) {
    const who = await person(name.toLowerCase());
    await join(org, who, org.ownerId);
    await manage(who, org.id);
    await named(who, name);
    people[name] = who;
  }
  const { Ada: ada, Bo: bo, Cy: cy, Dee: dee } = people as Record<"Ada" | "Bo" | "Cy" | "Dee", Person>;
  await openSeat(org, ada, "pro", 20 * USD, 90);
  await openSeat(org, bo, "pro", 20 * USD, 6);
  await openSeat(org, cy, "pro", 20 * USD, 90);
  await openSeat(org, dee, "max5x", 100 * USD, 90);
  await used(org, ada, [60, ...range(20, 1)]);
  await capHits(org, ada, 8);
  await used(org, bo, range(6, 0));
  await used(org, cy, [40, 12]);
  await used(org, dee, [50]);
  await used(org, dee, range(16, 1), 640 * USD);
  return { org, ada, bo, cy, dee };
}

const read = (org: Org, who: Person) => callJson<Roi>(`/v1/organizations/${org.id}/seats/roi`, as(who));
const rowOf = (roi: Roi, who: Person) => roi.seats.find((row) => row.person_id === who.sub);

describe("seat ROI", () => {
  it("gives an admin a row per open seat with names, verdicts, impact and value multiple", async () => {
    const { org, ada, bo, cy, dee } = await world();
    const answer = await read(org, org.admin);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const roi = answer.body;
    expect(roi.window_days).toBe(30);
    expect(roi.seats).toHaveLength(4);
    expect(rowOf(roi, ada)).toMatchObject({ name: "Ada", email: "ada@acme.test", verdict: "needs_more", suggested_plan: "max5x", monthly_impact_microusd: 80 * USD });
    expect(rowOf(roi, cy)).toMatchObject({ name: "Cy", verdict: "barely_used", monthly_impact_microusd: -20 * USD });
    expect(rowOf(roi, cy)?.reason).toBe("Used Claude on 1 day in the last 30 and 1 day in the 30 before.");
    const deeRow = rowOf(roi, dee);
    expect(deeRow).toMatchObject({ verdict: "right_sized", monthly_impact_microusd: null, api_equivalent_microusd: 640 * USD });
    expect(deeRow?.seat_cost_microusd).toBeGreaterThan(90 * USD);
    expect(deeRow?.value_multiple).toBe(Math.round((640 * USD * 10) / (deeRow?.seat_cost_microusd ?? 1)) / 10);
    expect(rowOf(roi, bo)?.verdict).toBe("thin_data");
    expect(roi.totals).toEqual({ seats: 4, monthly_microusd: 160 * USD, monthly_impact_microusd: 60 * USD });
  });

  it("calls a one-week seat thin data with its reason and a best guess", async () => {
    const { org, bo } = await world();
    const row = rowOf((await read(org, org.owner)).body, bo);
    expect(row).toMatchObject({ verdict: "thin_data", reason: "Only 7 days of Claude data on this seat; verdicts need 30.", best_guess: "right_sized" });
  });

  it("prices an upgrade at the latest price for the plan", async () => {
    const { org, ada } = await world();
    const eve = await person("eve");
    await join(org, eve, org.ownerId);
    const newer = await openSeat(org, eve, "max5x", 110 * USD, 1);
    await runInDurableObject(storeOf(org.id), (_store: OrgTelemetry, state) => {
      state.storage.sql.exec("UPDATE seats SET created_at = '2999-01-01T00:00:00.000Z' WHERE seat_id = ?", newer);
    });
    expect(rowOf((await read(org, org.owner)).body, ada)?.monthly_impact_microusd).toBe(90 * USD);
  });

  it("is the org admins' alone, like the rest of the seat ledger", async () => {
    const { org, ada } = await world();
    const ledger = await callJson(`/v1/organizations/${org.id}/seats`, as(org.teamAdmin));
    for (const who of [org.teamAdmin, org.member, ada]) {
      const refused = await read(org, who);
      expect([403, 404]).toContain(refused.status);
      expect(refused.status).toBe(ledger.status);
      expect(JSON.stringify(refused.body)).not.toContain("verdict");
    }
    const outsider = await person("outsider");
    expect((await read(org, outsider)).status).toBe(404);
    expect((await callJson(`/v1/organizations/${org.id}/seats/roi?from=${dayAgo(3)}`, as(org.owner))).status).toBe(400);
  });
});
