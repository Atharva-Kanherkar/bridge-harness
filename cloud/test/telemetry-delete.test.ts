// Deleting one person's telemetry and erasing an organization's (#1436), in
// the org store: nothing of theirs is left in any table or in R2, team totals
// drop by exactly their share, records that stay carry a tombstone, and an
// erase destroys the content key before anything else.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contentObjectKey, INLINE_TEXT_BYTES, type IngestSource, type OrgTelemetry, type TelemetryEvent } from "../src/org-telemetry";
import { openBody } from "../src/telemetry-content";
import { PERSON_TABLES } from "../src/telemetry-lifecycle";

const USD = 1_000_000;
let orgs = 0;
const newOrg = () => `org_${(orgs += 1).toString(16).padStart(28, "0")}de1e`;
const storeOf = (orgId: string) => env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(orgId));
let events = 0;
const eventId = () => `00000000-0000-7000-8de1-${(events += 1).toString(16).padStart(12, "0")}`;
const NOW = Date.now();
const at = (offsetMs = 0) => new Date(NOW + offsetMs).toISOString();
const source = (orgId: string, personId: string, teamIds = ["team_a"]): IngestSource => ({ orgId, personId, deviceId: "device_mac_01", teamIds, level: 4 });

/** A day's worth of one person's work: sessions, turns, a long prompt in R2, tools, a plan reading and active minutes. */
function workOf(person: string): TelemetryEvent[] {
  const session = `session_${person}`;
  return [
    { event_id: eventId(), kind: "session.started", at: at(), session_id: session, harness: "claude" },
    { event_id: eventId(), kind: "prompt", at: at(1000), session_id: session, harness: "claude", text: `${person} asks: ${"p".repeat(INLINE_TEXT_BYTES)}` },
    { event_id: eventId(), kind: "prompt", at: at(1500), session_id: session, harness: "claude", text: `${person} short prompt` },
    {
      event_id: eventId(),
      kind: "turn.usage",
      at: at(2000),
      session_id: session,
      harness: "claude",
      model: "opus",
      billing_mode: "api_key",
      account: { id: `acct_${person}`, email: `${person}@acme.test` },
      tokens: { output: 100 },
      cost: { reported_microusd: 2 * USD },
    },
    { event_id: eventId(), kind: "tool.completed", at: at(3000), session_id: session, harness: "claude", tool: { kind: "builtin", name: "Bash", success: true, duration_ms: 20 } },
    { event_id: eventId(), kind: "quota.reading", at: at(4000), harness: "claude", quota: { window: "5h", used_percent: 100, resets_at: at(3_600_000) } },
    { event_id: eventId(), kind: "presence.minute", at: at(5000), harness: "claude" },
  ];
}

async function ingest(orgId: string, person: string, list: TelemetryEvent[], teamIds?: string[]) {
  const result = await storeOf(orgId).ingest(source(orgId, person, teamIds), list);
  expect(result).toMatchObject({ duplicates: 0 });
}

const rows = (orgId: string, query: string, ...binds: unknown[]) =>
  runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => state.storage.sql.exec(query, ...binds).toArray());
const count = async (orgId: string, table: string, where = "1 = 1", ...binds: unknown[]) =>
  Number((await rows(orgId, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...binds))[0]?.n ?? 0);
const objects = async (orgId: string) => (await env.TELEMETRY_CONTENT.list({ prefix: `org/${orgId}/` })).objects.map((object) => object.key);

/** A bucket's member, its methods bound to the bucket, for a proxy that changes another. */
function bound(target: R2Bucket, name: string | symbol): unknown {
  const value: unknown = Reflect.get(target, name);
  return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("deleting a person's telemetry", () => {
  it("lists every table with a person_id, besides events and the records that stay", async () => {
    const orgId = newOrg();
    await ingest(orgId, "user_ada", workOf("user_ada"));
    const tables = await runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => {
      const sql = state.storage.sql;
      return sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'events_fts%' AND name NOT LIKE '\\_%' ESCAPE '\\'")
        .toArray()
        .map((row) => row.name)
        .filter((name) => sql.exec<{ name: string }>(`PRAGMA table_info(${name})`).toArray().some((column) => column.name === "person_id"));
    });
    expect(tables.filter((name) => !["events", "seats", "decisions"].includes(name)).toSorted()).toEqual([...PERSON_TABLES].toSorted());
  });

  it("leaves no event, search row, R2 body or rollup of theirs, and keeps everyone else's", async () => {
    const orgId = newOrg();
    await ingest(orgId, "user_ada", workOf("user_ada"));
    await ingest(orgId, "user_bo", workOf("user_bo"));
    const boBefore: Record<string, number> = {};
    for (const table of ["events", ...PERSON_TABLES]) boBefore[table] = await count(orgId, table, "person_id = ?", "user_bo");
    expect(await count(orgId, "events", "person_id = ?", "user_ada")).toBe(7);
    expect(await objects(orgId)).toHaveLength(2);

    const deleted = await storeOf(orgId).deletePersonTelemetry(orgId, "user_ada", NOW);
    expect(deleted).toMatchObject({ events: 7, bodies: 1, tombstone: null });
    expect((deleted as { rollup_rows: number }).rollup_rows).toBeGreaterThan(8);

    for (const table of ["events", ...PERSON_TABLES]) expect(await count(orgId, table, "person_id = ?", "user_ada"), table).toBe(0);
    for (const table of ["events", ...PERSON_TABLES]) expect(await count(orgId, table, "person_id = ?", "user_bo"), table).toBe(boBefore[table]);
    expect((await rows(orgId, "SELECT body FROM events_fts")).map((row) => String(row.body))).toEqual([
      expect.stringContaining("user_bo"),
      expect.stringContaining("user_bo"),
    ]);
    expect(await objects(orgId)).toEqual([expect.stringContaining(`org/${orgId}/`)]);
    expect(await storeOf(orgId).deletePersonTelemetry(orgId, "user_ada", NOW)).toEqual({ events: 0, bodies: 0, rollup_rows: 0, tombstone: null });
  });

  it("drops the team totals by exactly the person's share, and deletes a team day only they made", async () => {
    const orgId = newOrg();
    await ingest(orgId, "user_ada", workOf("user_ada"), ["team_a", "team_solo"]);
    await ingest(orgId, "user_bo", workOf("user_bo"), ["team_a"]);
    const sumOf = async () =>
      rows(
        orgId,
        `SELECT team_id, harness, model, billing_mode, sessions, turns, reported_microusd, output FROM rollup_team_daily ORDER BY team_id, harness, model, billing_mode`,
      );
    const boAlone = newOrg();
    await ingest(boAlone, "user_bo", workOf("user_bo"), ["team_a"]);
    const expected = await rows(
      boAlone,
      `SELECT team_id, harness, model, billing_mode, sessions, turns, reported_microusd, output FROM rollup_team_daily ORDER BY team_id, harness, model, billing_mode`,
    );
    await storeOf(orgId).deletePersonTelemetry(orgId, "user_ada", NOW);
    expect(await sumOf()).toEqual(expected);
    expect(await count(orgId, "rollup_team_daily", "team_id = 'team_solo'")).toBe(0);
    // It still equals a sum of the people left.
    expect(
      await rows(
        orgId,
        `SELECT t.team_id, t.turns, (SELECT SUM(turns) FROM rollup_team_person_daily p WHERE p.team_id = t.team_id AND p.day = t.day AND p.harness = t.harness
           AND p.model = t.model AND p.repo = t.repo AND p.billing_mode = t.billing_mode) AS people FROM rollup_team_daily t WHERE t.turns > 0`,
      ),
    ).toEqual([{ team_id: "team_a", turns: 1, people: 1 }]);
  });

  it("keeps seats and decisions with their amounts under a tombstone, archives their budget and drops them from email channels", async () => {
    const orgId = newOrg();
    const store = storeOf(orgId);
    await ingest(orgId, "user_ada", workOf("user_ada"));
    const seat = await store.openSeats(
      orgId,
      [{ person_id: "user_ada", harness: "claude", plan: "pro", plan_label: null, monthly_microusd: 20 * USD, billing_source: "company_card", payment_ref: null, started_on: at().slice(0, 10), approved_by: "user_owner", note: null }],
      at(),
    );
    expect(seat).toHaveProperty("seats");
    const asked = await store.requestDecision(
      orgId,
      { person_id: "user_ada", kind: "new_seat", harness: "codex", seat_id: null, plan: "chatgpt_plus", plan_label: null, reason: "Trying Codex" },
      NOW,
    );
    expect(asked).toHaveProperty("decision_id");
    const theirs = await store.createBudget(
      orgId,
      { target_kind: "person", target_id: "user_ada", month_microusd: 50 * USD, thresholds: [50], channels: [{ kind: "webhook", url: "https://hooks.example.com/x" }] },
      "user_owner",
      NOW,
    );
    const org = await store.createBudget(
      orgId,
      { target_kind: "org", target_id: orgId, month_microusd: 500 * USD, thresholds: [50], channels: [{ kind: "email", people: ["user_ada", "user_owner"] }] },
      "user_owner",
      NOW,
    );
    expect(theirs).toHaveProperty("budget");
    expect(org).toHaveProperty("budget");
    await runInDurableObject(store, (_instance: OrgTelemetry, state) => {
      state.storage.sql.exec(
        `INSERT INTO budget_deliveries (delivery_id, budget_id, channel_id, kind, month, threshold, payload, status, attempts, next_at, created_at)
         VALUES ('del_1', ?, 'ch_1', 'webhook', '2026-12', 50, '{"target_name":"Ada Lovelace"}', 'pending', 0, 0, ?)`,
        (theirs as { budget: { budget_id: string } }).budget.budget_id,
        at(),
      );
    });

    const deleted = (await store.deletePersonTelemetry(orgId, "user_ada", NOW)) as { tombstone: string };
    expect(deleted.tombstone).toMatch(/^deleted_[0-9a-f]{16}$/);
    expect(await rows(orgId, "SELECT person_id, harness, monthly_microusd, ended_on FROM seats")).toEqual([
      { person_id: deleted.tombstone, harness: "claude", monthly_microusd: 20 * USD, ended_on: null },
    ]);
    expect(await rows(orgId, "SELECT person_id, kind, status FROM decisions")).toEqual([{ person_id: deleted.tombstone, kind: "new_seat", status: "pending" }]);
    const budgets = await rows(orgId, "SELECT target_kind, target_id, archived_at IS NOT NULL AS archived, channels FROM budgets ORDER BY target_kind");
    expect(budgets.map((row) => ({ target_kind: row.target_kind, target_id: row.target_id, archived: row.archived }))).toEqual([
      { target_kind: "org", target_id: orgId, archived: 0 },
      { target_kind: "person", target_id: deleted.tombstone, archived: 1 },
    ]);
    expect(JSON.parse(String(budgets[0]?.channels))).toEqual([expect.objectContaining({ kind: "email", people: ["user_owner"] })]);
    expect(await rows(orgId, "SELECT payload, status FROM budget_deliveries")).toEqual([{ payload: "{}", status: "dropped" }]);
    expect(JSON.stringify(await rows(orgId, "SELECT * FROM seats"))).not.toContain("user_ada");
    expect(JSON.stringify(await rows(orgId, "SELECT * FROM decisions"))).not.toContain("user_ada");
  });
});

describe("erasing an organization's telemetry", () => {
  it("destroys the key first, empties every telemetry table and R2, and keeps seats, budgets and decisions", async () => {
    const orgId = newOrg();
    const store = storeOf(orgId);
    await ingest(orgId, "user_ada", workOf("user_ada"));
    await ingest(orgId, "user_bo", workOf("user_bo"));
    await store.openSeats(
      orgId,
      [{ person_id: "user_ada", harness: "claude", plan: "pro", plan_label: null, monthly_microusd: 20 * USD, billing_source: "company_card", payment_ref: null, started_on: at().slice(0, 10), approved_by: "user_owner", note: null }],
      at(),
    );
    await store.createBudget(orgId, { target_kind: "org", target_id: orgId, month_microusd: 500 * USD, thresholds: [50], channels: [] }, "user_owner", NOW);
    const [firstKey] = await objects(orgId);
    const sealed = new Uint8Array(await ((await env.TELEMETRY_CONTENT.get(firstKey as string)) as R2ObjectBody).arrayBuffer());

    expect(await store.eraseTelemetry(orgId, NOW)).toEqual({ events: 14, bodies: 2 });

    expect(await objects(orgId)).toEqual([]);
    for (const table of ["events", "events_fts", "rollup_team_daily", ...PERSON_TABLES]) expect(await count(orgId, table), table).toBe(0);
    expect(await count(orgId, "seats")).toBe(1);
    expect(await count(orgId, "budgets")).toBe(1);
    const state = await runInDurableObject(store, async (instance: OrgTelemetry, storage) => ({
      key: storage.storage.kv.get("content_key") ?? null,
      opened: await (instance as unknown as { storedContentKey(orgId: string): Promise<CryptoKey | null> }).storedContentKey(orgId),
      sweep: storage.storage.kv.get("content_sweep") ?? null,
    }));
    expect(state).toEqual({ key: null, opened: null, sweep: null });

    // New text makes a new key, and it does not open a body sealed before.
    await ingest(orgId, "user_ada", workOf("user_ada"));
    const reopened = await runInDurableObject(store, async (instance: OrgTelemetry) => {
      const key = await (instance as unknown as { storedContentKey(orgId: string): Promise<CryptoKey | null> }).storedContentKey(orgId);
      return key ? openBody(key, firstKey as string, sealed) : "no key";
    });
    expect(reopened).toBeNull();
    expect(await objects(orgId)).toHaveLength(1);
  });

  it("keeps sweeping R2 from the alarm until the prefix is empty, and never deletes a body written since", async () => {
    const orgId = newOrg();
    const store = storeOf(orgId);
    await ingest(orgId, "user_ada", workOf("user_ada"));
    // Bodies the store no longer knows of: as if an erase was cut short.
    for (let n = 0; n < 1200; n += 1) await env.TELEMETRY_CONTENT.put(`org/${orgId}/2026-01/orphan-${n.toString().padStart(4, "0")}`, "x");
    await runInDurableObject(store, (instance: OrgTelemetry) => {
      // Pages of 100: five now, the rest from the alarm.
      Reflect.set(instance, "env", {
        ...env,
        TELEMETRY_CONTENT: new Proxy(env.TELEMETRY_CONTENT, {
          get: (target, name) =>
            name === "list" ? (options: R2ListOptions) => target.list({ ...options, limit: 100 }) : bound(target, name),
        }),
      });
    });
    expect(await store.eraseTelemetry(orgId, NOW)).toEqual({ events: 7, bodies: 500 });
    expect(await runInDurableObject(store, (_instance: OrgTelemetry, state) => state.storage.getAlarm())).toBeLessThanOrEqual(NOW + 60_000);
    // A body written after the erase stays through the sweep.
    const bo = workOf("user_bo");
    await ingest(orgId, "user_bo", bo);
    for (let n = 0; n < 5 && (await objects(orgId)).length > 1; n += 1) {
      await runInDurableObject(store, (instance: OrgTelemetry) => instance.alarm());
    }
    expect(await objects(orgId)).toEqual([contentObjectKey(orgId, bo[1] as TelemetryEvent)]);
    expect(await storeOf(orgId).readText(orgId, (bo[1] as TelemetryEvent).event_id)).toContain("user_bo asks");
    expect(await runInDurableObject(store, (_instance: OrgTelemetry, state) => state.storage.kv.get("content_sweep") ?? null)).toBeNull();
  });
});
