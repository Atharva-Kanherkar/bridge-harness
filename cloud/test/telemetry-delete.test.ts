// Deleting one person's telemetry and erasing an organization's (#1436), in
// the org store: nothing of theirs is left in any table or in R2, team totals
// drop by exactly their share, records that stay carry a tombstone, a
// person's own deletion keeps the totals, search rows are found by id, and an
// erase destroys the content key before anything else.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contentObjectKey, INLINE_TEXT_BYTES, PERSON_DELETE, type Actor, type IngestSource, type OrgTelemetry, type TelemetryEvent } from "../src/org-telemetry";
import { openBody } from "../src/telemetry-content";
import { PERSON_TABLES, RETENTION } from "../src/telemetry-lifecycle";

const USD = 1_000_000;
let orgs = 0;
const newOrg = () => `org_${(orgs += 1).toString(16).padStart(28, "0")}de1e`;
const storeOf = (orgId: string) => env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(orgId));
let events = 0;
const eventId = () => `00000000-0000-7000-8de1-${(events += 1).toString(16).padStart(12, "0")}`;
const NOW = Date.now();
const at = (offsetMs = 0) => new Date(NOW + offsetMs).toISOString();
const source = (orgId: string, personId: string, teamIds = ["team_a"]): IngestSource => ({ orgId, personId, deviceId: "device_mac_01", teamIds, level: 4 });
const OWNER: Actor = { personId: "user_owner", deviceId: "device_owner_01" };
/** An org owner's deletion of everything of `personId`'s. */
const deleteAll = (orgId: string, personId: string) => storeOf(orgId).deletePersonTelemetry(orgId, personId, "all", OWNER, false, NOW);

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

const DELETION = { ...PERSON_DELETE };

afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(PERSON_DELETE, DELETION);
  RETENTION.batch = 500;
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

    const deleted = await deleteAll(orgId, "user_ada");
    expect(deleted).toMatchObject({ events: 7, bodies: 1, tombstone: null, scope: "all", pending: false });
    expect((deleted as { rollup_rows: number }).rollup_rows).toBeGreaterThan(8);

    for (const table of ["events", ...PERSON_TABLES]) expect(await count(orgId, table, "person_id = ?", "user_ada"), table).toBe(0);
    for (const table of ["events", ...PERSON_TABLES]) expect(await count(orgId, table, "person_id = ?", "user_bo"), table).toBe(boBefore[table]);
    expect((await rows(orgId, "SELECT body FROM events_fts")).map((row) => String(row.body))).toEqual([
      expect.stringContaining("user_bo"),
      expect.stringContaining("user_bo"),
    ]);
    expect(await objects(orgId)).toEqual([expect.stringContaining(`org/${orgId}/`)]);
    expect(await deleteAll(orgId, "user_ada")).toEqual({ events: 0, bodies: 0, rollup_rows: 0, tombstone: null, scope: "all", pending: false });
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
    await deleteAll(orgId, "user_ada");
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

    const deleted = (await deleteAll(orgId, "user_ada")) as { tombstone: string };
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

    expect(await store.eraseTelemetry(orgId, OWNER, NOW)).toEqual({ events: 14, bodies: 2 });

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
    expect(await store.eraseTelemetry(orgId, OWNER, NOW)).toEqual({ events: 7, bodies: 500 });
    expect(await runInDurableObject(store, (_instance: OrgTelemetry, state) => state.storage.getAlarm())).toBeLessThanOrEqual(NOW + 60_000);
    // A body written after the erase stays through the sweep.
    const bo = workOf("user_bo");
    await ingest(orgId, "user_bo", bo);
    for (let n = 0; n < 5 && (await objects(orgId)).length > 1; n += 1) {
      await runInDurableObject(store, async (instance: OrgTelemetry, state) => {
        // Not yet due: the alarm leaves it.
        const sweep = state.storage.kv.get<{ after?: string; next_at: number }>("content_sweep");
        if (n === 0) {
          await instance.alarm();
          expect(state.storage.kv.get("content_sweep")).toEqual(sweep);
        }
        if (sweep) state.storage.kv.put("content_sweep", { ...sweep, next_at: 0 });
        await instance.alarm();
      });
    }
    expect(await objects(orgId)).toEqual([contentObjectKey(orgId, bo[1] as TelemetryEvent)]);
    expect(await storeOf(orgId).readText(orgId, (bo[1] as TelemetryEvent).event_id)).toContain("user_bo asks");
    expect(await runInDurableObject(store, (_instance: OrgTelemetry, state) => state.storage.kv.get("content_sweep") ?? null)).toBeNull();
  });
});

describe("a person's own deletion, search rows and what the store forgets", () => {
  it("removes their content and keeps their daily totals, seats and budgets under their id", async () => {
    const orgId = newOrg();
    const store = storeOf(orgId);
    await ingest(orgId, "user_ada", workOf("user_ada"));
    await ingest(orgId, "user_bo", workOf("user_bo"));
    await store.openSeats(
      orgId,
      [{ person_id: "user_ada", harness: "claude", plan: "pro", plan_label: null, monthly_microusd: 20 * USD, billing_source: "company_card", payment_ref: null, started_on: at().slice(0, 10), approved_by: "user_owner", note: null }],
      at(),
    );
    await store.createBudget(orgId, { target_kind: "person", target_id: "user_ada", month_microusd: 50 * USD, thresholds: [50], channels: [] }, "user_owner", NOW);
    const kept = ["rollup_daily", "rollup_hourly", "rollup_team_person_daily", "rollup_team_daily"];
    const before: Record<string, unknown[]> = {};
    for (const table of kept) before[table] = await rows(orgId, `SELECT * FROM ${table} ORDER BY 1, 2, 3, 4`);

    const self: Actor = { personId: "user_ada", deviceId: "device_mac_01" };
    const deleted = await store.deletePersonTelemetry(orgId, "user_ada", "content", self, true, NOW);
    expect(deleted).toEqual({ events: 7, bodies: 1, rollup_rows: 1, tombstone: null, scope: "content", pending: false });

    expect(await count(orgId, "events", "person_id = ?", "user_ada")).toBe(0);
    expect(await count(orgId, "sessions", "person_id = ?", "user_ada")).toBe(0);
    expect((await rows(orgId, "SELECT body FROM events_fts")).map((row) => String(row.body)).some((body) => body.includes("user_ada"))).toBe(false);
    expect(await objects(orgId)).toHaveLength(1);
    for (const table of kept) expect(await rows(orgId, `SELECT * FROM ${table} ORDER BY 1, 2, 3, 4`), table).toEqual(before[table]);
    expect(await rows(orgId, "SELECT person_id FROM seats")).toEqual([{ person_id: "user_ada" }]);
    expect(await rows(orgId, "SELECT target_id, archived_at FROM budgets")).toEqual([{ target_id: "user_ada", archived_at: null }]);
  });

  it("an owner's deletion after a person's own removes the rest", async () => {
    const orgId = newOrg();
    await ingest(orgId, "user_ada", workOf("user_ada"));
    await storeOf(orgId).deletePersonTelemetry(orgId, "user_ada", "content", { personId: "user_ada", deviceId: "device_mac_01" }, true, NOW);
    expect(await count(orgId, "rollup_daily", "person_id = ?", "user_ada")).toBeGreaterThan(0);
    expect(await deleteAll(orgId, "user_ada")).toMatchObject({ events: 0, scope: "all", pending: false });
    for (const table of ["events", ...PERSON_TABLES]) expect(await count(orgId, table, "person_id = ?", "user_ada"), table).toBe(0);
  });

  it("finds a search row by its event, and maps a store's rows from before the map", async () => {
    const orgId = newOrg();
    const store = storeOf(orgId);
    await ingest(orgId, "user_ada", workOf("user_ada"));
    await ingest(orgId, "user_bo", workOf("user_bo"));
    const mapped = await rows(orgId, "SELECT f.event_id FROM events_fts f JOIN events_fts_ids m ON m.fts_rowid = f.rowid AND m.event_id = f.event_id");
    expect(mapped).toHaveLength(4);
    // A store from before: no map, not done.
    await runInDurableObject(store, (_instance: OrgTelemetry, state) => {
      state.storage.sql.exec("DELETE FROM events_fts_ids");
      state.storage.kv.delete("fts_ids_v1");
    });
    // Unmapped, a deletion still finds the person's rows, by a scan.
    await deleteAll(orgId, "user_ada");
    expect((await rows(orgId, "SELECT body FROM events_fts")).map((row) => String(row.body)).some((body) => body.includes("user_ada"))).toBe(false);
    const after = await runInDurableObject(store, (instance: OrgTelemetry, state) => {
      expect(state.storage.kv.get("fts_ids_v1")).toBeUndefined();
      (instance as unknown as { mapFtsRows(): void }).mapFtsRows();
      return {
        done: state.storage.kv.get("fts_ids_v1") ?? null,
        mapped: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM events_fts_ids").one().n,
        fts: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM events_fts").one().n,
      };
    });
    expect(after).toEqual({ done: 1, mapped: 2, fts: 2 });
  });

  it("forgets the person in the last decisions run; an erase clears it", async () => {
    const orgId = newOrg();
    const store = storeOf(orgId);
    await ingest(orgId, "user_ada", workOf("user_ada"));
    const report = {
      at: at(),
      today: at().slice(0, 10),
      dry_run: false,
      seats: 2,
      proposed: [{ person_id: "user_ada", kind: "cancel", reason_text: "Idle 30 days" }, { person_id: "user_bo", kind: "cancel", reason_text: "Idle" }],
      created: 2,
      updated: 0,
      expired: 0,
      skipped_counts: {},
      skipped: [{ person_id: "user_ada", seat_id: "seat_1", reason: "no_usage" }],
    };
    await runInDurableObject(store, (_instance: OrgTelemetry, state) => state.storage.kv.put("decisions_last_run", report));
    const deleted = (await deleteAll(orgId, "user_ada")) as { tombstone: string };
    expect(deleted.tombstone).toMatch(/^deleted_[0-9a-f]{16}$/);
    const lastRun = await runInDurableObject(store, (_instance: OrgTelemetry, state) => state.storage.kv.get<typeof report>("decisions_last_run"));
    expect(JSON.stringify(lastRun)).not.toContain("user_ada");
    expect(lastRun?.proposed.map((item) => item.person_id)).toEqual([deleted.tombstone, "user_bo"]);
    expect(lastRun?.skipped.map((item) => item.person_id)).toEqual([deleted.tombstone]);
    await store.eraseTelemetry(orgId, OWNER, NOW);
    expect(await runInDurableObject(store, (_instance: OrgTelemetry, state) => state.storage.kv.get("decisions_last_run") ?? null)).toBeNull();
  });

  it("never hands out a content key that was erased while it was being unwrapped", async () => {
    const orgId = newOrg();
    const long = workOf("user_ada");
    await ingest(orgId, "user_ada", long);
    const result = await runInDurableObject(storeOf(orgId), async (instance: OrgTelemetry, state) => {
      const stored = (instance as unknown as { storedContentKey(orgId: string): Promise<CryptoKey | null> }).storedContentKey.bind(instance);
      const cached = await stored(orgId);
      Reflect.set(instance, "dataKey", null);
      const racing = stored(orgId);
      // The erase's first step, between the read and the unwrap's answer.
      state.storage.kv.delete("content_key");
      return { cached: cached !== null, racing: await racing, after: await stored(orgId) };
    });
    expect(result).toEqual({ cached: true, racing: null, after: null });
    expect(await storeOf(orgId).readText(orgId, (long[1] as TelemetryEvent).event_id)).toBeNull();
  });

  it("keeps a delivery cleared during its send dropped", async () => {
    const orgId = newOrg();
    const store = storeOf(orgId);
    const made = (await store.createBudget(
      orgId,
      { target_kind: "person", target_id: "user_ada", month_microusd: 50 * USD, thresholds: [50], channels: [{ kind: "webhook", url: "https://hooks.example.com/x" }] },
      "user_owner",
      NOW,
    )) as { budget: { budget_id: string; channels: { channel_id: string }[] } };
    const status = await runInDurableObject(store, async (instance: OrgTelemetry, state) => {
      state.storage.sql.exec(
        `INSERT INTO budget_deliveries (delivery_id, budget_id, channel_id, kind, month, threshold, payload, status, attempts, next_at, created_at)
         VALUES ('del_1', ?, ?, 'webhook', '2026-12', 50, '{"target_name":"Ada Lovelace"}', 'pending', 0, 0, ?)`,
        made.budget.budget_id,
        made.budget.channels[0]?.channel_id,
        at(),
      );
      // The owner deletes the person while the webhook is being sent; the send then succeeds.
      Reflect.set(instance, "deliver", () => {
        state.storage.sql.exec("UPDATE budget_deliveries SET payload = '{}', status = 'dropped' WHERE delivery_id = 'del_1'");
        return Promise.resolve(null);
      });
      await instance.runBudgets(orgId, NOW);
      return state.storage.sql.exec("SELECT payload, status FROM budget_deliveries").toArray();
    });
    expect(status).toEqual([{ payload: "{}", status: "dropped" }]);
  });

  it("drops an email channel when pruning removes its sole recipient, along with pending deliveries and failure state", async () => {
    const orgId = newOrg();
    const store = storeOf(orgId);
    const made = (await store.createBudget(
      orgId,
      { target_kind: "org", target_id: orgId, month_microusd: 500 * USD, thresholds: [50], channels: [{ kind: "email", people: ["user_ada"] }] },
      "user_owner",
      NOW,
    )) as { budget: { budget_id: string; channels: { channel_id: string }[] } };
    const channelId = made.budget.channels[0]?.channel_id as string;
    await runInDurableObject(store, (_instance: OrgTelemetry, state) => {
      state.storage.sql.exec(
        "UPDATE budgets SET last_failure_at = ?, last_failure_channel = ?, last_failure_error = 'boom' WHERE budget_id = ?",
        at(),
        channelId,
        made.budget.budget_id,
      );
      state.storage.sql.exec(
        `INSERT INTO budget_deliveries (delivery_id, budget_id, channel_id, kind, month, threshold, payload, status, attempts, next_at, created_at)
         VALUES ('del_sole', ?, ?, 'email', '2026-12', 50, '{}', 'pending', 0, 0, ?)`,
        made.budget.budget_id,
        channelId,
        at(),
      );
    });
    await deleteAll(orgId, "user_ada");
    const [budget] = await rows(orgId, "SELECT channels, last_failure_channel, last_failure_error FROM budgets WHERE budget_id = ?", made.budget.budget_id);
    expect(JSON.parse(String(budget?.channels))).toEqual([]);
    expect(budget?.last_failure_channel).toBeNull();
    expect(budget?.last_failure_error).toBeNull();
    expect(await rows(orgId, "SELECT status FROM budget_deliveries WHERE delivery_id = 'del_sole'")).toEqual([{ status: "dropped" }]);
  });

  it("schedules the audit retry alarm when D1 fails after erase or person delete, and flushes in-flight retention audits and prompt backfill cursors", async () => {
    const now = Date.now();
    const orgId = newOrg();
    const store = storeOf(orgId);
    await ingest(orgId, "user_ada", workOf("user_ada"));
    const result = await runInDurableObject(store, async (instance: OrgTelemetry, state) => {
      state.storage.kv.put("retention_run", { due: now - 1000, retention_days: 30, cutoff: new Date(now - 30 * 86_400_000).toISOString(), events: 42, bodies: 2 });
      state.storage.kv.put("prompt_fts_after", "evt_old_cursor");
      state.storage.kv.delete("prompt_fts_v1");
      Reflect.set(instance, "env", {
        ...env,
        DB: {
          prepare: () => {
            throw new Error("D1 down");
          },
        },
      });
      await instance.eraseTelemetry(orgId, OWNER, now);
      Reflect.set(instance, "env", env);
      const audits = [...state.storage.kv.list<{ action?: string; detail: string }>({ prefix: "store_audit:" })].map(([, v]) => ({
        action: v.action,
        detail: JSON.parse(v.detail) as Record<string, unknown>,
      }));
      return {
        alarm: await state.storage.getAlarm(),
        retry: state.storage.kv.get<number>("nightly_audit_retry_at") ?? null,
        promptBackfillAfter: state.storage.kv.get("prompt_fts_after") ?? null,
        promptsIndexed: state.storage.kv.get("prompt_fts_v1") ?? null,
        audits,
      };
    });
    expect(result.retry).toBe(now + 30_000);
    expect(result.alarm).toBe(now + 30_000);
    expect(result.promptBackfillAfter).toBeNull();
    expect(result.promptsIndexed).toBe(1);
    expect(result.audits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "telemetry.retention_run", detail: expect.objectContaining({ events: 42, bodies: 2 }) }),
        expect.objectContaining({ action: "telemetry.erased", detail: { events: 7 } }),
      ]),
    );

    const org2 = newOrg();
    await ingest(org2, "user_ada", workOf("user_ada"));
    const delAlarm = await runInDurableObject(storeOf(org2), async (instance: OrgTelemetry, state) => {
      Reflect.set(instance, "env", {
        ...env,
        DB: {
          prepare: () => {
            throw new Error("D1 down");
          },
        },
      });
      await instance.deletePersonTelemetry(org2, "user_ada", "all", OWNER, false, now);
      Reflect.set(instance, "env", env);
      return await state.storage.getAlarm();
    });
    expect(delAlarm).toBe(now + 30_000);
  });

  it("preserves a pending self-delete audit when an owner upgrades it, and never leaks an owner's delete to a member", async () => {
    const now = Date.now();
    const orgId = newOrg();
    const store = storeOf(orgId);
    await ingest(orgId, "user_ada", workOf("user_ada"));
    RETENTION.batch = 2;
    PERSON_DELETE.batchesPerCall = 1;
    PERSON_DELETE.againMs = 60_000;
    const self: Actor = { personId: "user_ada", deviceId: "device_ada_01" };
    // Member starts content self-delete: 2 events deleted, 5 pending.
    const selfStart = await store.deletePersonTelemetry(orgId, "user_ada", "content", self, true, now);
    expect(selfStart).toMatchObject({ events: 2, scope: "content", pending: true });
    // Owner upgrades to full deletion: member's partial self-delete is audited separately, owner gets a fresh audit.
    PERSON_DELETE.batchesPerCall = 10;
    const ownerUpgrade = await store.deletePersonTelemetry(orgId, "user_ada", "all", OWNER, false, now + 1000);
    expect(ownerUpgrade).toMatchObject({ events: 5, scope: "all", pending: false });
    const queued = await runInDurableObject(store, (_instance: OrgTelemetry, state) =>
      [...state.storage.kv.list<{ actor_person_id?: string; detail: string }>({ prefix: "store_audit:" })].map(([, v]) => ({
        actor: v.actor_person_id,
        detail: JSON.parse(v.detail) as Record<string, unknown>,
      })),
    );
    // D1 had no org owner row in this unit store, so insert ran with 0 rows and deleted keys; inspect with D1 blocked instead on org2.
    expect(queued).toEqual([]);

    const org2 = newOrg();
    await ingest(org2, "user_ada", workOf("user_ada"));
    await storeOf(org2).openSeats(
      org2,
      [{ person_id: "user_ada", harness: "claude", plan: "pro", plan_label: null, monthly_microusd: 20 * USD, billing_source: "company_card", payment_ref: null, started_on: at().slice(0, 10), approved_by: "user_owner", note: null }],
      at(),
    );
    RETENTION.batch = 2;
    PERSON_DELETE.batchesPerCall = 1;
    // Member starts self-delete, then owner upgrades with D1 blocked so we can inspect both queued audit rows.
    const audits = await runInDurableObject(storeOf(org2), async (instance: OrgTelemetry, state) => {
      Reflect.set(instance, "env", {
        ...env,
        DB: {
          prepare: () => {
            throw new Error("D1 down");
          },
        },
      });
      await instance.deletePersonTelemetry(org2, "user_ada", "content", self, true, now);
      const ownerStart = await instance.deletePersonTelemetry(org2, "user_ada", "all", OWNER, false, now + 500);
      expect(ownerStart).toMatchObject({ events: 2, scope: "all", pending: true });
      expect((ownerStart as { tombstone: string }).tombstone).toMatch(/^deleted_[0-9a-f]{16}$/);
      // Member calls self-delete while owner's deletion is pending: no tombstone or owner scope leaked.
      const memberDuring = await instance.deletePersonTelemetry(org2, "user_ada", "content", self, true, now + 600);
      expect(memberDuring).toEqual({ events: 0, bodies: 0, rollup_rows: 0, tombstone: null, scope: "content", pending: true });
      // Finish owner deletion.
      PERSON_DELETE.batchesPerCall = 10;
      await instance.deletePersonTelemetry(org2, "user_ada", "all", OWNER, false, now + 700);
      Reflect.set(instance, "env", env);
      return [...state.storage.kv.list<{ actor_person_id?: string; detail: string }>({ prefix: "store_audit:" })].map(([, v]) => ({
        actor: v.actor_person_id,
        detail: JSON.parse(v.detail) as Record<string, unknown>,
      }));
    });
    expect(audits).toEqual(
      expect.arrayContaining([
        { actor: "user_ada", detail: { person_id: "user_ada", scope: "content", events: 2, bodies: expect.any(Number) as number, by_self: true } },
        { actor: "user_owner", detail: { person_id: "user_ada", scope: "all", events: 5, bodies: expect.any(Number) as number, by_self: false } },
      ]),
    );
  });

  it("backs off a throwing person deletion in alarm() and still finishes other queued deletions", async () => {
    const now = Date.now();
    const orgId = newOrg();
    const store = storeOf(orgId);
    await ingest(orgId, "user_ada", workOf("user_ada"));
    await ingest(orgId, "user_bo", workOf("user_bo"));
    RETENTION.batch = 2;
    PERSON_DELETE.batchesPerCall = 1;
    PERSON_DELETE.againMs = 60_000;
    await store.deletePersonTelemetry(orgId, "user_ada", "all", OWNER, false, now);
    await store.deletePersonTelemetry(orgId, "user_bo", "all", OWNER, false, now);
    PERSON_DELETE.batchesPerCall = 10;
    const logged = vi.spyOn(console, "log");
    const stateAfter = await runInDurableObject(store, async (instance: OrgTelemetry, state) => {
      for (const [k, job] of state.storage.kv.list<Record<string, unknown>>({ prefix: "person_delete:" })) {
        state.storage.kv.put(k, { ...job, next_at: 0 });
      }
      // The hourly findings check is due a minute from now, as it is in the
      // last minutes before the hour: the alarm may wake for it, not for ada.
      state.storage.kv.put("findings_next_at", now + 60_000);
      const orig = (instance as unknown as { continuePersonDeletion(o: string, k: string, n: number): Promise<unknown> }).continuePersonDeletion.bind(instance);
      Reflect.set(instance, "continuePersonDeletion", (o: string, k: string, n: number) =>
        k.endsWith("user_ada") ? Promise.reject(new Error("boom")) : orig(o, k, n),
      );
      await instance.alarm();
      return {
        adaJob: state.storage.kv.get<{ next_at: number }>("person_delete:user_ada") ?? null,
        boJob: state.storage.kv.get("person_delete:user_bo") ?? null,
        alarm: await state.storage.getAlarm(),
      };
    });
    expect(logged.mock.calls.map((args) => args[0])).toContain(JSON.stringify({ event: "person_delete", code: "run_failed" }));
    expect(stateAfter.boJob).toBeNull();
    expect(await count(orgId, "events", "person_id = ?", "user_bo")).toBe(0);
    expect(stateAfter.adaJob).not.toBeNull();
    expect(stateAfter.adaJob?.next_at).toBeGreaterThan(now + 9 * 60_000);
    expect(stateAfter.alarm).toBe(now + 60_000);
  });
});
