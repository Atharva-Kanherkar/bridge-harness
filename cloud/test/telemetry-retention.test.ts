// Retention (#1436) in the org store, driven with a fake clock: events past
// the organization's window go with their R2 bodies and search rows, in
// batches; rollups and session summaries stay; each finished run is audited
// once; nothing goes until the switch is on; a deleted organization's run
// erases it; the hourly cron wakes each store once a day.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { contentObjectKey, INLINE_TEXT_BYTES, type IngestSource, type OrgTelemetry, type TelemetryEvent } from "../src/org-telemetry";
import { wakeHourOf, wakeTelemetryStores } from "../src/telemetry-cron";
import { nextRetentionAt, RETENTION } from "../src/telemetry-lifecycle";

const DAY_MS = 86_400_000;
let orgs = 0;
const newOrgId = () => `org_${(orgs += 1).toString(16).padStart(28, "0")}7e7a`;
const storeOf = (orgId: string) => env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(orgId));
let events = 0;
const eventId = () => `00000000-0000-7000-8e7a-${(events += 1).toString(16).padStart(12, "0")}`;
const source = (orgId: string, personId = "user_ada"): IngestSource => ({ orgId, personId, deviceId: "device_mac_01", teamIds: ["team_a"], level: 4 });

/** An organization in D1 with this retention window, and its org owner, so audit rows land. */
async function organization(days = 30): Promise<string> {
  const orgId = newOrgId();
  const at = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO organizations (id, name, policy, created_at) VALUES (?1, 'Acme', ?2, ?3)").bind(
      orgId,
      JSON.stringify({ version: 1, telemetry_level: 4, telemetry_retention_days: days }),
      at,
    ),
    env.DB.prepare("INSERT INTO owners (id, kind, name, org_id, created_at) VALUES (?1, 'org', 'Acme', ?2, ?3)").bind(`own_${orgId}`, orgId, at),
  ]);
  return orgId;
}

const prompt = (at: number, text: string, session = "session_1"): TelemetryEvent => ({
  event_id: eventId(),
  kind: "prompt",
  at: new Date(at).toISOString(),
  session_id: session,
  harness: "claude",
  text,
});

const turn = (at: number, session = "session_1"): TelemetryEvent => ({
  event_id: eventId(),
  kind: "turn.usage",
  at: new Date(at).toISOString(),
  session_id: session,
  harness: "claude",
  model: "opus",
  billing_mode: "api_key",
  tokens: { output: 100 },
  cost: { reported_microusd: 1_000_000 },
});

async function ingest(orgId: string, list: TelemetryEvent[], personId?: string) {
  expect(await storeOf(orgId).ingest(source(orgId, personId), list)).toMatchObject({ accepted: list.length });
}

const rows = (orgId: string, query: string, ...binds: unknown[]) =>
  runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => state.storage.sql.exec(query, ...binds).toArray());
const kvOf = <T>(orgId: string, key: string) =>
  runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => state.storage.kv.get<T>(key) ?? null);
/** When the store's first retention run is set for: the next 03:00 UTC after its first events. */
const dueOf = async (orgId: string) => {
  const due = await kvOf<number>(orgId, "retention_next_at");
  if (due === null) throw new Error("no retention run set");
  return due;
};
const objectExists = async (key: string) => (await env.TELEMETRY_CONTENT.head(key)) !== null;
const audits = async (orgId: string) =>
  (
    await env.DB.prepare("SELECT action, actor_person_id, detail FROM audit_events WHERE org_id = ?1 AND action = 'telemetry.retention_run' ORDER BY at")
      .bind(orgId)
      .all<{ action: string; actor_person_id: string | null; detail: string }>()
  ).results.map((row) => ({ ...row, detail: JSON.parse(row.detail) as Record<string, unknown> }));
/** Send the store's queued audit rows, as its alarm does. */
const flushAudits = (orgId: string) =>
  runInDurableObject(storeOf(orgId), async (instance: OrgTelemetry) => {
    await (instance as unknown as { sendStoreAudits(nowMs: number): Promise<void> }).sendStoreAudits(Date.now());
  });

afterEach(() => {
  vi.restoreAllMocks();
  RETENTION.batch = 500;
  RETENTION.batchesPerRun = 10;
});

describe("the daily run", () => {
  it("sets the first run at the next 03:00 UTC once a store holds events", async () => {
    const orgId = await organization();
    expect(await kvOf(orgId, "retention_next_at")).toBeNull();
    const before = Date.now();
    await ingest(orgId, [turn(before)]);
    const due = await dueOf(orgId);
    expect(due).toBe(nextRetentionAt(due - 1));
    expect(new Date(due).getUTCHours()).toBe(3);
    expect(due).toBeGreaterThan(before);
    expect(due - before).toBeLessThanOrEqual(DAY_MS);
    const alarm = await runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => state.storage.getAlarm());
    expect(alarm).toBeLessThanOrEqual(due);
  });

  it("removes day-31 events with their R2 bodies and search rows, keeps day-29 events and every rollup", async () => {
    const orgId = await organization(30);
    await ingest(orgId, [turn(Date.now())]);
    const due = await dueOf(orgId);
    const old = due - 31 * DAY_MS;
    const recent = due - 29 * DAY_MS;
    const long = prompt(old, "an old long prompt ".repeat(Math.ceil(INLINE_TEXT_BYTES / 10)), "session_old");
    const short = prompt(old, "an old short prompt", "session_old");
    const kept = prompt(recent, "a recent prompt", "session_new");
    await ingest(orgId, [long, short, turn(old, "session_old"), kept, turn(recent, "session_new")]);
    const longKey = contentObjectKey(orgId, long);
    expect(await objectExists(longKey)).toBe(true);
    const rollupsBefore = await rows(orgId, "SELECT * FROM rollup_daily ORDER BY day, person_id");
    const teamBefore = await rows(orgId, "SELECT * FROM rollup_team_daily ORDER BY day");
    const sessionsBefore = await rows(orgId, "SELECT session_id, turns FROM sessions ORDER BY session_id");

    expect(await storeOf(orgId).runRetention(orgId, due)).toEqual({ events: 3, bodies: 1, done: true });

    expect(await objectExists(longKey)).toBe(false);
    expect(await rows(orgId, "SELECT event_id FROM events WHERE at < ?", new Date(due - 30 * DAY_MS).toISOString())).toEqual([]);
    expect((await rows(orgId, "SELECT event_id FROM events ORDER BY at")).map((row) => row.event_id)).toContain(kept.event_id);
    expect((await rows(orgId, "SELECT event_id FROM events_fts")).map((row) => row.event_id)).toEqual([kept.event_id]);
    expect(await rows(orgId, "SELECT * FROM rollup_daily ORDER BY day, person_id")).toEqual(rollupsBefore);
    expect(await rows(orgId, "SELECT * FROM rollup_team_daily ORDER BY day")).toEqual(teamBefore);
    expect(await rows(orgId, "SELECT session_id, turns FROM sessions ORDER BY session_id")).toEqual(sessionsBefore);
    // Done: the next run is the following 03:00.
    expect(await kvOf(orgId, "retention_next_at")).toBe(due + DAY_MS);
    expect(await kvOf(orgId, "retention_run")).toBeNull();
  });

  it("clears has_text on a session whose text expired, even if an empty-string text remains, and keeps it on one with text left", async () => {
    const orgId = await organization(30);
    await ingest(orgId, [turn(Date.now())]);
    const due = await dueOf(orgId);
    const old = due - 40 * DAY_MS;
    await ingest(orgId, [
      prompt(old, "gone", "session_gone"),
      prompt(due - DAY_MS, "", "session_gone"),
      prompt(old, "gone too", "session_mixed"),
      prompt(due - DAY_MS, "still here", "session_mixed"),
    ]);
    await storeOf(orgId).runRetention(orgId, due);
    expect(await rows(orgId, "SELECT session_id, has_text FROM sessions WHERE session_id LIKE 'session_%' ORDER BY session_id")).toEqual([
      { session_id: "session_1", has_text: 0 },
      { session_id: "session_gone", has_text: 0 },
      { session_id: "session_mixed", has_text: 1 },
    ]);
  });

  it("takes three batches for 1200 expired events, each next run within a minute, then the following 03:00", async () => {
    const orgId = await organization(30);
    await ingest(orgId, [turn(Date.now())]);
    const due = await dueOf(orgId);
    const old = due - 60 * DAY_MS;
    await ingest(orgId, Array.from({ length: 1200 }, (_, n) => turn(old + n * 1000, `s${n % 7}`)));
    RETENTION.batchesPerRun = 1;
    const store = storeOf(orgId);
    let at = due;
    const runs: unknown[] = [];
    for (let n = 0; n < 3; n += 1) {
      runs.push(await store.runRetention(orgId, at));
      const next = await kvOf<number>(orgId, "retention_next_at");
      if (n < 2) {
        expect(next).toBe(at + 60_000);
        at = next as number;
      } else {
        expect(next).toBe(nextRetentionAt(at));
      }
    }
    expect(runs).toEqual([
      { events: 500, bodies: 0, done: false },
      { events: 500, bodies: 0, done: false },
      { events: 200, bodies: 0, done: true },
    ]);
    // Not due yet: nothing happens.
    expect(await store.runRetention(orgId, at)).toEqual({ events: 0, bodies: 0, done: true });
    await flushAudits(orgId);
    expect(await audits(orgId)).toEqual([
      {
        action: "telemetry.retention_run",
        actor_person_id: null,
        detail: { retention_days: 30, cutoff: new Date(due - 30 * DAY_MS).toISOString(), events: 1200, bodies: 0 },
      },
    ]);
  });

  it("keeps the rows when R2 refuses the delete, and removes them on a later run", async () => {
    const orgId = await organization(30);
    await ingest(orgId, [turn(Date.now())]);
    const due = await dueOf(orgId);
    const long = prompt(due - 45 * DAY_MS, "x".repeat(INLINE_TEXT_BYTES + 10));
    await ingest(orgId, [long]);
    const logged = vi.spyOn(console, "log");
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry) => {
      const bucket = env.TELEMETRY_CONTENT;
      const refusing = new Proxy(bucket, {
        get: (target, name) => (name === "delete" ? () => Promise.reject(new Error("R2 down")) : Reflect.get(target, name)),
      });
      Reflect.set(instance, "env", { ...env, TELEMETRY_CONTENT: refusing });
    });
    expect(await storeOf(orgId).runRetention(orgId, due)).toEqual({ events: 0, bodies: 0, done: false });
    expect(await rows(orgId, "SELECT event_id FROM events WHERE event_id = ?", long.event_id)).toHaveLength(1);
    expect(await objectExists(contentObjectKey(orgId, long))).toBe(true);
    expect(await kvOf(orgId, "retention_next_at")).toBe(due + 10 * 60_000);
    expect(logged.mock.calls.map((args) => args[0])).toContain(JSON.stringify({ event: "retention", code: "bodies_failed" }));
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry) => {
      Reflect.set(instance, "env", env);
    });
    expect(await storeOf(orgId).runRetention(orgId, due + 10 * 60_000)).toEqual({ events: 1, bodies: 1, done: true });
    expect(await objectExists(contentObjectKey(orgId, long))).toBe(false);
  });

  it("audits a finished run once across retried alarms, and a run that removes nothing not at all", async () => {
    const orgId = await organization(30);
    await ingest(orgId, [turn(Date.now())]);
    const due = await dueOf(orgId);
    await ingest(orgId, [turn(due - 31 * DAY_MS)]);
    await storeOf(orgId).runRetention(orgId, due);
    await flushAudits(orgId);
    await flushAudits(orgId);
    // The same run's row queued again, as a retried alarm would: still one.
    await runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => {
      state.storage.kv.put(`store_audit:retention_${due}`, {
        id: `aud_retention_${orgId}_${due}`,
        org_id: orgId,
        action: "telemetry.retention_run",
        detail: "{}",
        at: new Date().toISOString(),
      });
    });
    await flushAudits(orgId);
    expect(await audits(orgId)).toHaveLength(1);
    // The next day nothing has expired: no row.
    expect(await storeOf(orgId).runRetention(orgId, due + DAY_MS)).toEqual({ events: 0, bodies: 0, done: true });
    await flushAudits(orgId);
    expect(await audits(orgId)).toHaveLength(1);
  });

  it("deletes nothing and keeps the schedule when D1 cannot give the window", async () => {
    const orgId = await organization(30);
    await ingest(orgId, [turn(Date.now())]);
    const due = await dueOf(orgId);
    await ingest(orgId, [turn(due - 90 * DAY_MS)]);
    const logged = vi.spyOn(console, "log");
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry) => {
      const failing = {
        prepare: () => {
          throw new Error("D1 unavailable");
        },
      };
      Reflect.set(instance, "env", { ...env, DB: failing });
    });
    expect(await storeOf(orgId).runRetention(orgId, due)).toEqual({ events: 0, bodies: 0, done: true });
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry) => {
      Reflect.set(instance, "env", env);
    });
    expect(await rows(orgId, "SELECT COUNT(*) AS n FROM events")).toEqual([{ n: 2 }]);
    expect(await kvOf(orgId, "retention_next_at")).toBe(due + DAY_MS);
    expect(logged.mock.calls.map((args) => args[0])).toContain(JSON.stringify({ event: "retention", code: "policy_unavailable" }));
  });

  it("uses the organization's own window", async () => {
    const orgId = await organization(90);
    await ingest(orgId, [turn(Date.now())]);
    const due = await dueOf(orgId);
    await ingest(orgId, [turn(due - 89 * DAY_MS), turn(due - 91 * DAY_MS)]);
    expect(await storeOf(orgId).runRetention(orgId, due)).toEqual({ events: 1, bodies: 0, done: true });
  });

  it("sets a run for a store from before, in the alarm", async () => {
    const orgId = await organization(30);
    await ingest(orgId, [turn(Date.now())]);
    const due = await runInDurableObject(storeOf(orgId), async (instance: OrgTelemetry, state) => {
      state.storage.kv.delete("retention_next_at");
      await instance.alarm();
      return state.storage.kv.get<number>("retention_next_at");
    });
    expect(due).toBe(nextRetentionAt(Date.now()));
  });

  it("deletes nothing until TELEMETRY_RETENTION is on, and waits a day", async () => {
    const orgId = await organization(30);
    await ingest(orgId, [turn(Date.now())]);
    const due = await dueOf(orgId);
    await ingest(orgId, [turn(due - 90 * DAY_MS)]);
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry) => {
      Reflect.set(instance, "env", { ...env, TELEMETRY_RETENTION: undefined });
    });
    expect(await storeOf(orgId).runRetention(orgId, due)).toEqual({ events: 0, bodies: 0, done: true });
    expect(await rows(orgId, "SELECT COUNT(*) AS n FROM events")).toEqual([{ n: 2 }]);
    expect(await kvOf(orgId, "retention_next_at")).toBe(due + DAY_MS);
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry) => {
      Reflect.set(instance, "env", env);
    });
    expect(await storeOf(orgId).runRetention(orgId, due + DAY_MS)).toEqual({ events: 1, bodies: 0, done: true });
  });

  it("erases a deleted organization's telemetry at its run, with an audit row", async () => {
    const orgId = await organization(30);
    const long = prompt(Date.now(), "y".repeat(INLINE_TEXT_BYTES + 10));
    await ingest(orgId, [turn(Date.now()), long]);
    const due = await dueOf(orgId);
    await env.DB.prepare("UPDATE organizations SET deleted_at = ?1 WHERE id = ?2").bind(new Date().toISOString(), orgId).run();
    expect(await storeOf(orgId).runRetention(orgId, due)).toEqual({ events: 2, bodies: 1, done: true });
    expect(await rows(orgId, "SELECT COUNT(*) AS n FROM rollup_daily")).toEqual([{ n: 0 }]);
    expect(await objectExists(contentObjectKey(orgId, long))).toBe(false);
    expect(await kvOf(orgId, "content_key")).toBeNull();
    expect(await kvOf(orgId, "retention_next_at")).toBeNull();
    const { results } = await env.DB.prepare("SELECT actor_person_id, detail FROM audit_events WHERE org_id = ?1 AND action = 'telemetry.erased'")
      .bind(orgId)
      .all<{ actor_person_id: string | null; detail: string }>();
    expect(results.map((row) => ({ ...row, detail: JSON.parse(row.detail) as unknown }))).toEqual([
      { actor_person_id: null, detail: { events: 2, organization_deleted: true } },
    ]);
  });

  it("runs between ingests: a run and an ingest that overlap leave nothing past the window", async () => {
    const orgId = await organization(30);
    await ingest(orgId, [turn(Date.now())]);
    const due = await dueOf(orgId);
    await ingest(orgId, Array.from({ length: 50 }, (_, n) => turn(due - 40 * DAY_MS + n * 1000)));
    const late = Array.from({ length: 20 }, (_, n) => turn(due - 35 * DAY_MS + n * 1000));
    const [run] = await Promise.all([storeOf(orgId).runRetention(orgId, due), storeOf(orgId).ingest(source(orgId), late)]);
    expect(run).toMatchObject({ done: true });
    const left = await rows(orgId, "SELECT COUNT(*) AS n FROM events WHERE at < ?", new Date(due - 30 * DAY_MS).toISOString());
    // The ingest ran wholly before the run or wholly after it.
    expect([0, 20]).toContain(left[0]?.n);
  });

  it("audits already-deleted events if the kill switch turns off mid-run", async () => {
    const orgId = await organization(30);
    await ingest(orgId, [turn(Date.now())]);
    const due = await dueOf(orgId);
    const old = due - 60 * DAY_MS;
    await ingest(orgId, Array.from({ length: 12 }, (_, n) => turn(old + n * 1000)));
    RETENTION.batch = 5;
    RETENTION.batchesPerRun = 1;
    expect(await storeOf(orgId).runRetention(orgId, due)).toEqual({ events: 5, bodies: 0, done: false });
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry) => {
      Reflect.set(instance, "env", { ...env, TELEMETRY_RETENTION: undefined });
    });
    expect(await storeOf(orgId).runRetention(orgId, due + 60_000)).toEqual({ events: 0, bodies: 0, done: true });
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry) => {
      Reflect.set(instance, "env", env);
    });
    await flushAudits(orgId);
    expect(await audits(orgId)).toEqual([
      {
        action: "telemetry.retention_run",
        actor_person_id: null,
        detail: { retention_days: 30, cutoff: new Date(due - 30 * DAY_MS).toISOString(), events: 5, bodies: 0 },
      },
    ]);
    expect(await rows(orgId, "SELECT COUNT(*) AS n FROM events WHERE at < ?", new Date(due - 30 * DAY_MS).toISOString())).toEqual([{ n: 7 }]);
  });

  it("re-reads policy on resumed batches so raising retention halts further deletion, and pauses on D1 failure", async () => {
    const orgId = await organization(30);
    await ingest(orgId, [turn(Date.now())]);
    const due = await dueOf(orgId);
    const old = due - 60 * DAY_MS;
    await ingest(orgId, Array.from({ length: 12 }, (_, n) => turn(old + n * 1000)));
    RETENTION.batch = 5;
    RETENTION.batchesPerRun = 1;
    expect(await storeOf(orgId).runRetention(orgId, due)).toEqual({ events: 5, bodies: 0, done: false });
    // D1 fails mid-run: pauses without losing the run or deleting anything.
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry) => {
      Reflect.set(instance, "env", {
        ...env,
        DB: {
          prepare: () => {
            throw new Error("D1 unavailable");
          },
        },
      });
    });
    expect(await storeOf(orgId).runRetention(orgId, due + 60_000)).toEqual({ events: 0, bodies: 0, done: false });
    expect(await kvOf(orgId, "retention_run")).not.toBeNull();
    expect(await kvOf(orgId, "retention_next_at")).toBe(due + 60_000 + 10 * 60_000);
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry) => {
      Reflect.set(instance, "env", env);
    });
    // Admin raises retention to 365 days: remaining 60-day-old events are now kept.
    await env.DB.prepare("UPDATE organizations SET policy = ?1 WHERE id = ?2")
      .bind(JSON.stringify({ version: 1, telemetry_level: 4, telemetry_retention_days: 365 }), orgId)
      .run();
    expect(await storeOf(orgId).runRetention(orgId, due + 60_000 + 10 * 60_000)).toEqual({ events: 0, bodies: 0, done: true });
    expect(await rows(orgId, "SELECT COUNT(*) AS n FROM events WHERE at < ?", new Date(due - 30 * DAY_MS).toISOString())).toEqual([{ n: 7 }]);
    await flushAudits(orgId);
    expect(await audits(orgId)).toHaveLength(1);
  });

  it("schedules retention and erases a deleted organization even when only rollups remain", async () => {
    const orgId = await organization(30);
    await ingest(orgId, [turn(Date.now())]);
    // Self-delete removes events, leaving rollups behind.
    await storeOf(orgId).deletePersonTelemetry(orgId, "user_ada", "content", { personId: "user_ada", deviceId: "device_mac_01" }, true, Date.now());
    expect(await rows(orgId, "SELECT COUNT(*) AS n FROM events")).toEqual([{ n: 0 }]);
    expect(await rows(orgId, "SELECT COUNT(*) AS n FROM rollup_daily")).toEqual([{ n: 1 }]);
    await runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => {
      state.storage.kv.delete("retention_next_at");
    });
    const now = Date.now();
    await storeOf(orgId).wake(orgId, now);
    const due = await dueOf(orgId);
    await env.DB.prepare("UPDATE organizations SET deleted_at = ?1 WHERE id = ?2").bind(new Date().toISOString(), orgId).run();
    expect(await storeOf(orgId).runRetention(orgId, due)).toEqual({ events: 0, bodies: 0, done: true });
    expect(await rows(orgId, "SELECT COUNT(*) AS n FROM rollup_daily")).toEqual([{ n: 0 }]);
  });

  it("still schedules retry alarms in alarm() if runBudgets throws", async () => {
    const orgId = await organization(30);
    await ingest(orgId, [turn(Date.now())]);
    const alarm = await runInDurableObject(storeOf(orgId), async (instance: OrgTelemetry, state) => {
      state.storage.kv.put("store_audit:test_1", {
        id: "aud_test_1",
        org_id: orgId,
        action: "telemetry.erased",
        detail: "{}",
        at: new Date().toISOString(),
      });
      // Both D1 (in sendStoreAudits) and runBudgets fail.
      const failingDb = {
        prepare: () => {
          throw new Error("D1 down");
        },
      };
      Reflect.set(instance, "env", { ...env, DB: failingDb });
      Reflect.set(instance, "runBudgets", () => Promise.reject(new Error("budget boom")));
      await expect(instance.alarm()).rejects.toThrow("budget boom");
      Reflect.set(instance, "env", env);
      return state.storage.getAlarm();
    });
    expect(alarm).not.toBeNull();
    expect(alarm as number).toBeLessThanOrEqual(Date.now() + 31_000);
  });
});

describe("the hourly cron", () => {
  it("wakes a store from before into setting its run, and writes nothing to a store never used", async () => {
    const orgId = await organization(30);
    await ingest(orgId, [turn(Date.now())]);
    await runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => {
      state.storage.kv.delete("retention_next_at");
    });
    const now = Date.now();
    expect(await storeOf(orgId).wake(orgId, now)).toBeUndefined();
    expect(await kvOf(orgId, "retention_next_at")).toBe(nextRetentionAt(now));
    const unused = newOrgId();
    await storeOf(unused).wake(unused, now);
    // Only the store's own start-up markers: no organization claimed, no job, no alarm.
    const untouched = await runInDurableObject(storeOf(unused), async (_instance: OrgTelemetry, state) => ({
      claimed: state.storage.kv.get("org_id") ?? null,
      retention: state.storage.kv.get("retention_next_at") ?? null,
      alarm: await state.storage.getAlarm(),
    }));
    expect(untouched).toEqual({ claimed: null, retention: null, alarm: null });
  });

  it("wakes each organization in the one UTC hour its id hashes to", async () => {
    const ids = Array.from({ length: 200 }, (_, n) => `org_${n.toString(16).padStart(32, "0")}`);
    const hours = ids.map(wakeHourOf);
    expect(hours.every((hour) => Number.isInteger(hour) && hour >= 0 && hour < 24)).toBe(true);
    expect(new Set(hours).size).toBe(24);
    expect(ids.map(wakeHourOf)).toEqual(hours);

    const orgId = await organization(30);
    await ingest(orgId, [turn(Date.now())]);
    await runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => {
      state.storage.kv.delete("retention_next_at");
    });
    const hour = wakeHourOf(orgId);
    // A day ahead of the real clock: a past one fires the store's alarm at once and moves the run.
    const day = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 7 * 86_400_000;
    await wakeTelemetryStores(env, day + ((hour + 1) % 24) * 3_600_000);
    expect(await kvOf(orgId, "retention_next_at")).toBeNull();
    const woken = await wakeTelemetryStores(env, day + hour * 3_600_000);
    expect(woken.failed).toBe(0);
    expect(woken.woken).toBeGreaterThan(0);
    expect(await kvOf(orgId, "retention_next_at")).toBe(nextRetentionAt(day + hour * 3_600_000));
  });

  it("logs wake_failed when D1 fails or a store refuses its organization id", async () => {
    const logged = vi.spyOn(console, "log");
    const dbFailure = await wakeTelemetryStores(
      {
        ...env,
        DB: {
          prepare: () => {
            throw new Error("D1 down");
          },
        } as unknown as D1Database,
      },
      Date.UTC(2026, 11, 13, 5),
    );
    expect(dbFailure).toEqual({ woken: 0, failed: 1 });
    expect(logged.mock.calls.map((args) => args[0])).toContain(JSON.stringify({ event: "telemetry_wake", code: "wake_failed" }));

    const orgId = await organization(30);
    const hour = wakeHourOf(orgId);
    const refused = await wakeTelemetryStores(
      {
        ...env,
        ORG_TELEMETRY: {
          idFromName: (name: string) => env.ORG_TELEMETRY.idFromName(name),
          get: () => ({ wake: () => Promise.resolve({ refused: "another_organization" as const }) }),
        } as unknown as Env["ORG_TELEMETRY"],
      },
      Date.UTC(2026, 11, 13, hour),
    );
    expect(refused.failed).toBeGreaterThan(0);
    expect(refused.woken).toBe(0);
  });
});
