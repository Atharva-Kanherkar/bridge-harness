// Export, person deletion and erase (#1436), through the Worker: who may call
// each, what each answers, the audit row behind each, an export streamed
// across pages and held to its limits, and the policy keys only an org owner
// may change.

import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { csvCell } from "../src/audit";
import { EXPORT_LIMITS, INLINE_TEXT_BYTES, PERSON_DELETE, ROLLUP_EXPORT_COLUMNS, type OrgTelemetry } from "../src/org-telemetry";
import { RETENTION } from "../src/telemetry-lifecycle";
import { call, callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { join, manage, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const { person, organization } = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("kid-telemetry-admin");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

const LIMITS = { ...EXPORT_LIMITS };
const DELETION = { ...PERSON_DELETE };

afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(EXPORT_LIMITS, LIMITS);
  Object.assign(PERSON_DELETE, DELETION);
  RETENTION.batch = 500;
});

const DAY_MS = 86_400_000;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const enc = encodeURIComponent;

async function patchPolicy(org: Org, body: Record<string, unknown>, who: Person = org.owner) {
  const response = await call(`/v1/organizations/${org.id}/policy`, { method: "PATCH", token: who.token, device: who.device, body });
  expect(response.status).toBe(200);
}

async function send(who: Person, batch: Record<string, unknown>[]) {
  for (let from = 0; from < batch.length; from += 500) {
    const sent = await callJson("/v1/telemetry:ingest", {
      method: "POST",
      token: who.token,
      device: who.device,
      body: { schema: 1, events: batch.slice(from, from + 500).map((event) => ({ event_id: crypto.randomUUID(), ...event })) },
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  }
}

/** A short session: a prompt, a reply and a turn's usage, `minutesAgo` before now. */
function session(id: string, minutesAgo = 30, words = "deploy the billing worker") {
  const start = Date.now() - minutesAgo * 60_000;
  const at = (offset: number) => new Date(start + offset).toISOString();
  const base = { session_id: id, harness: "claude", repo: "acme/api" };
  const turn = { ...base, turn_id: `${id}_t1` };
  return [
    { kind: "session.started", at: at(0), ...base },
    { kind: "prompt", at: at(1000), ...turn, text: `${words} prompt` },
    { kind: "reply", at: at(2000), ...turn, text: `${words} reply` },
    { kind: "turn.usage", at: at(3000), ...turn, model: "opus", billing_mode: "subscription", tokens: { output: 100 }, cost: { estimated_microusd: 1000 } },
  ];
}

interface World {
  org: Org;
  bo: Person;
  outsider: Person;
}

/** Owner, org admin, member and Bo, all managed; captured at Transcripts; the member and Bo each sent one session. */
async function world(): Promise<World> {
  const org = await organization();
  const bo = await person("bo");
  await join(org, bo, org.ownerId);
  await join(org, org.member, org.teamA);
  for (const who of [org.owner, org.admin, org.teamAdmin, org.member, bo]) await manage(who, org.id);
  await patchPolicy(org, { telemetry_level: 4 });
  await send(org.member, session("s_member"));
  await send(bo, session("s_bo", 20, "rotate the signing key"));
  const outsider = (await organization()).owner;
  return { org, bo, outsider };
}

interface AuditRow {
  actor_person_id: string;
  actor_device_id: string | null;
  target_id: string;
  detail: Record<string, unknown>;
  at: string;
}

async function auditRows(org: Org, action: string): Promise<AuditRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT actor_person_id, actor_device_id, target_id, detail, at FROM audit_events WHERE org_id = ?1 AND action = ?2 ORDER BY at, id",
  )
    .bind(org.id, action)
    .all<{ actor_person_id: string; actor_device_id: string | null; target_id: string; detail: string; at: string }>();
  return results.map((row) => ({ ...row, detail: JSON.parse(row.detail) as Record<string, unknown> }));
}

const stubOf = (org: Org) => env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(org.id));

/** Rows of a table in the organization's store. */
async function storeCount(org: Org, table: string, where = "1 = 1", ...binds: unknown[]): Promise<number> {
  return runInDurableObject(stubOf(org), (_instance: OrgTelemetry, state) =>
    state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...binds).one().n,
  );
}

function exportOf(org: Org, who: Person, query: string) {
  return call(`/v1/organizations/${org.id}/telemetry/export?${query}`, { token: who.token, device: who.device });
}

/** The body as text; `.text()` warns on a JSON lines body. */
const bodyText = async (response: Response) => new TextDecoder().decode(await response.arrayBuffer());

async function lines(response: Response): Promise<Record<string, unknown>[]> {
  const text = await bodyText(response);
  return text === "" ? [] : text.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

function deletePerson(org: Org, who: Person, personId: string) {
  return callJson<{
    deleted?: { events: number; bodies: number; rollup_rows: number };
    tombstone?: string | null;
    scope?: "content" | "all";
    pending?: boolean;
    error?: string;
  }>(
    `/v1/organizations/${org.id}/telemetry/people/${enc(personId)}`,
    { method: "DELETE", token: who.token, device: who.device },
  );
}

function erase(org: Org, who: Person, body: unknown) {
  return callJson<{ erased?: { events: number; bodies: number }; error?: string; detail?: string }>(`/v1/organizations/${org.id}/telemetry:erase`, {
    method: "POST",
    token: who.token,
    device: who.device,
    body,
  });
}

describe("telemetry export", () => {
  it("streams every event as JSON lines to the org owner, with no text unless asked, and audits it first", async () => {
    const { org, bo } = await world();
    const today = dayOf(Date.now());
    const response = await exportOf(org, org.owner, "data=events");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    const from = dayOf(Date.now() - 29 * DAY_MS);
    expect(response.headers.get("content-disposition")).toBe(`attachment; filename="bridge-telemetry-events-${from}-${today}.jsonl"`);
    // The audit row is written before the body is read.
    const audits = await auditRows(org, "telemetry.exported");
    expect(audits).toEqual([
      {
        actor_person_id: org.owner.sub,
        actor_device_id: org.owner.device,
        target_id: org.ownerId,
        detail: { data: "events", from, to: today, kinds: null, text: false },
        at: expect.any(String) as string,
      },
    ]);
    const events = await lines(response);
    expect(events).toHaveLength(await storeCount(org, "events"));
    expect(events).toHaveLength(8);
    expect(new Set(events.map((event) => event.person_id))).toEqual(new Set([org.member.sub, bo.sub]));
    const times = events.map((event) => `${String(event.at)} ${String(event.event_id)}`);
    expect(times).toEqual(times.toSorted());
    for (const event of events) {
      expect(event).not.toHaveProperty("text");
      expect(event).not.toHaveProperty("text_ref");
      expect(event).not.toHaveProperty("account_email");
      expect(event).not.toHaveProperty("account_id");
      expect(event).not.toHaveProperty("account_label");
    }
    const usage = events.find((event) => event.kind === "turn.usage" && event.person_id === bo.sub);
    expect(usage).toMatchObject({ session_id: "s_bo", harness: "claude", model: "opus", tokens: { output: 100 }, cost: { estimated_microusd: 1000 } });
  });

  it("filters by kind and carries text when asked, and audits what was asked", async () => {
    const { org, bo } = await world();
    const response = await exportOf(org, org.owner, "data=events&kinds=prompt,reply&text=true");
    expect(response.status).toBe(200);
    const events = await lines(response);
    expect(events.map((event) => event.kind).toSorted()).toEqual(["prompt", "prompt", "reply", "reply"]);
    const bos = events.filter((event) => event.person_id === bo.sub).map((event) => event.text);
    expect(bos.toSorted()).toEqual(["rotate the signing key prompt", "rotate the signing key reply"]);
    const [audit] = await auditRows(org, "telemetry.exported");
    expect(audit?.detail).toMatchObject({ kinds: ["prompt", "reply"], text: true });
  });

  it("carries only the text the organization's level shows today", async () => {
    const { org } = await world();
    await patchPolicy(org, { telemetry_level: 3 });
    let events = await lines(await exportOf(org, org.owner, "data=events&kinds=prompt,reply&text=true"));
    expect(events.filter((event) => event.kind === "prompt").every((event) => typeof event.text === "string")).toBe(true);
    expect(events.filter((event) => event.kind === "reply").some((event) => "text" in event)).toBe(false);
    await patchPolicy(org, { telemetry_level: 2 });
    events = await lines(await exportOf(org, org.owner, "data=events&kinds=prompt,reply&text=true"));
    expect(events).toHaveLength(4);
    expect(events.some((event) => "text" in event)).toBe(false);
    const audits = await auditRows(org, "telemetry.exported");
    expect(audits.map((row) => row.detail.text)).toEqual([true, false]);
  });

  it("intersects textKinds with requested kinds so non-text or level-blocked kinds audit text:false and use maxEvents", async () => {
    const { org } = await world();
    await patchPolicy(org, { telemetry_level: 3 });
    EXPORT_LIMITS.maxEventsWithText = 1;
    EXPORT_LIMITS.maxEvents = 10;
    // At Prompts (level 3), replies have no text; requesting kinds=reply&text=true must use maxEvents and audit text:false.
    const replies = await exportOf(org, org.owner, "data=events&kinds=reply&text=true");
    expect(replies.status).toBe(200);
    expect(await lines(replies)).toHaveLength(2);
    const audits = await auditRows(org, "telemetry.exported");
    expect(audits.map((row) => row.detail.text)).toEqual([false]);
  });

  it("handles to=9999-12-31 without overflowing the upper bound and neutralizes leading newlines in CSV cells", async () => {
    const { org } = await world();
    const res = await exportOf(org, org.owner, "data=events&from=9999-12-01&to=9999-12-31");
    expect(res.status).toBe(200);
    expect(await lines(res)).toEqual([]);
    expect(csvCell("\n=1+1")).toBe(`"'\n=1+1"`);
    expect(csvCell("\nhello")).toBe(`"'\nhello"`);
  });

  it("marks text_unavailable when R2 get() throws instead of aborting the export stream", async () => {
    const { org } = await world();
    const long = "z".repeat(INLINE_TEXT_BYTES + 10);
    await send(org.member, [{ kind: "prompt", at: new Date(Date.now() - 5 * 60_000).toISOString(), session_id: "s_r2err", turn_id: "t1", harness: "claude", text: long }]);
    await runInDurableObject(stubOf(org), (instance: OrgTelemetry) => {
      const refusing = new Proxy(env.TELEMETRY_CONTENT, {
        get: (target, name) => (name === "get" ? () => Promise.reject(new Error("R2 read failed")) : Reflect.get(target, name)),
      });
      Reflect.set(instance, "env", { ...env, TELEMETRY_CONTENT: refusing });
    });
    const res = await exportOf(org, org.owner, "data=events&kinds=prompt&text=true");
    expect(res.status).toBe(200);
    const events = await lines(res);
    expect(events.find((event) => event.session_id === "s_r2err")).toMatchObject({ text: null, text_unavailable: true });
    await runInDurableObject(stubOf(org), (instance: OrgTelemetry) => {
      Reflect.set(instance, "env", env);
    });
  });

  it("answers 500 rather than a broken 200 stream when page 1 fails in the store", async () => {
    const { org } = await world();
    await runInDurableObject(stubOf(org), (_instance: OrgTelemetry, state) => {
      // Corrupt a stored JSON column so exportCount succeeds and exportEvents fails on page 1.
      state.storage.sql.exec("UPDATE events SET team_ids = '{bad' WHERE rowid = (SELECT MIN(rowid) FROM events)");
    });
    const res = await exportOf(org, org.owner, "data=events");
    expect(res.status).toBe(500);
  });

  it("decrypts a body kept in R2, and marks one that no longer opens", async () => {
    const { org } = await world();
    const long = "x".repeat(INLINE_TEXT_BYTES + 10);
    const start = Date.now() - 10 * 60_000;
    await send(org.member, [{ kind: "prompt", at: new Date(start).toISOString(), session_id: "s_long", turn_id: "t1", harness: "claude", text: long }]);
    let events = await lines(await exportOf(org, org.owner, "data=events&kinds=prompt&text=true"));
    expect(events.find((event) => event.session_id === "s_long")?.text).toBe(long);
    const listed = await env.TELEMETRY_CONTENT.list({ prefix: `org/${org.id}/` });
    expect(listed.objects).toHaveLength(1);
    for (const object of listed.objects) await env.TELEMETRY_CONTENT.delete(object.key);
    events = await lines(await exportOf(org, org.owner, "data=events&kinds=prompt&text=true"));
    expect(events.find((event) => event.session_id === "s_long")).toMatchObject({ text: null, text_unavailable: true });
    expect(events.filter((event) => event.text_unavailable === true)).toHaveLength(1);
  });

  it("pages a long export without losing or repeating an event", async () => {
    const { org } = await world();
    EXPORT_LIMITS.eventPage = 50;
    const start = Date.now() - 3 * 60 * 60_000;
    const many = Array.from({ length: 120 }, (_, index) => ({
      kind: "turn.usage",
      at: new Date(start + index * 1000).toISOString(),
      session_id: "s_long",
      turn_id: `t_${index}`,
      harness: "claude",
      model: "opus",
      billing_mode: "subscription",
      tokens: { output: 1 },
    }));
    await send(org.member, many);
    const events = await lines(await exportOf(org, org.owner, "data=events&kinds=turn.usage"));
    expect(events).toHaveLength(122);
    expect(new Set(events.map((event) => event.event_id)).size).toBe(122);
  });

  it("ends a page with text early once its text passes the byte cap, losing nothing", async () => {
    const { org } = await world();
    EXPORT_LIMITS.textPage = 4;
    EXPORT_LIMITS.pageTextBytes = 30;
    const start = Date.now() - 60 * 60_000;
    await send(
      org.member,
      Array.from({ length: 9 }, (_, index) => ({
        kind: "prompt",
        at: new Date(start + index * 1000).toISOString(),
        session_id: "s_many",
        turn_id: `t_${index}`,
        harness: "claude",
        text: `prompt number ${index} with words`,
      })),
    );
    const events = await lines(await exportOf(org, org.owner, "data=events&kinds=prompt&text=true"));
    expect(events).toHaveLength(11);
    expect(new Set(events.map((event) => event.event_id)).size).toBe(11);
    expect(events.filter((event) => event.session_id === "s_many").map((event) => event.text)).toEqual(
      Array.from({ length: 9 }, (_, index) => `prompt number ${index} with words`),
    );
  });

  it("refuses an export past its limits before writing an audit row", async () => {
    const { org } = await world();
    EXPORT_LIMITS.maxEvents = 7;
    EXPORT_LIMITS.maxEventsWithText = 3;
    EXPORT_LIMITS.maxRollups = 1;
    const refusals: [string, string][] = [
      ["data=events", "query.from: this range holds more than 7 events; export a shorter one"],
      ["data=events&kinds=prompt,reply&text=true", "query.from: this range holds more than 3 events; export a shorter one"],
      ["data=rollups", "query.from: this range holds more than 1 rows; export a shorter one"],
    ];
    for (const [query, detail] of refusals) {
      const response = await exportOf(org, org.owner, query);
      expect(response.status, query).toBe(400);
      expect(((await response.json()) as { detail?: string }).detail, query).toBe(detail);
    }
    expect(await auditRows(org, "telemetry.exported")).toEqual([]);
    expect((await exportOf(org, org.owner, "data=events&kinds=prompt,reply")).status).toBe(200);
  });

  it("writes a rollup cell a spreadsheet would run as a formula as text", async () => {
    const { org } = await world();
    await runInDurableObject(stubOf(org), (_instance: OrgTelemetry, state) => {
      state.storage.sql.exec(
        "UPDATE rollup_daily SET model = '=HYPERLINK(\"https://evil.test\",\"x\")', repo = '@SUM(A1)' WHERE person_id = ?",
        org.member.sub,
      );
    });
    const text = await bodyText(await exportOf(org, org.owner, "data=rollups"));
    expect(text).toContain(`"'=HYPERLINK(""https://evil.test"",""x"")"`);
    expect(text).toContain("'@SUM(A1)");
    expect(text).not.toMatch(/(^|,)[=@]/m);
  });

  it("streams the daily rollups as CSV with a header", async () => {
    const { org, bo } = await world();
    const response = await exportOf(org, org.owner, "data=rollups");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(response.headers.get("content-disposition")).toMatch(/^attachment; filename="bridge-telemetry-rollups-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.csv"$/);
    const rows = (await bodyText(response)).trimEnd().split("\r\n");
    expect(rows[0]).toBe(ROLLUP_EXPORT_COLUMNS.join(","));
    expect(rows).toHaveLength(1 + (await storeCount(org, "rollup_daily")));
    const cost = ROLLUP_EXPORT_COLUMNS.indexOf("cost_microusd");
    const spend: Record<string, number> = {};
    for (const row of rows.slice(1)) {
      const fields = row.split(",");
      spend[fields[1] ?? ""] = (spend[fields[1] ?? ""] ?? 0) + Number(fields[cost]);
    }
    expect(spend).toEqual({ [bo.sub]: 1000, [org.member.sub]: 1000 });
    const [audit] = await auditRows(org, "telemetry.exported");
    expect(audit?.detail).toMatchObject({ data: "rollups", kinds: null, text: false });
  });

  it("answers 404 to everyone but the org owner, and writes nothing", async () => {
    const { org, bo, outsider } = await world();
    for (const who of [org.admin, org.teamAdmin, org.member, bo, outsider]) {
      expect((await exportOf(org, who, "data=events")).status).toBe(404);
    }
    expect(await auditRows(org, "telemetry.exported")).toEqual([]);
  });

  it("refuses a bad query before writing an audit row", async () => {
    const { org } = await world();
    const refusals: [string, string][] = [
      ["", "query.data: events or rollups"],
      ["data=sessions", "query.data: events or rollups"],
      ["data=events&kinds=prompt,login", "query.kinds: event kinds, comma-separated"],
      ["data=events&text=yes", "query.text: true or false"],
      ["data=rollups&kinds=prompt", "query.kinds: only for data=events"],
      ["data=rollups&text=true", "query.text: only for data=events"],
      ["data=events&from=2026-01-01&to=2027-02-05", "query.from: at most 400 days up to to"],
      ["data=events&limit=5", "query: unknown parameter"],
    ];
    for (const [query, detail] of refusals) {
      const response = await exportOf(org, org.owner, query);
      expect(response.status, query).toBe(400);
      expect(((await response.json()) as { detail?: string }).detail, query).toBe(detail);
    }
    expect((await exportOf(org, org.owner, "data=events&from=2026-01-01&to=2027-02-04")).status).toBe(200);
    expect(await auditRows(org, "telemetry.exported")).toHaveLength(1);
  });
});

describe("person deletion", () => {
  it("lets the org owner delete anyone's agent data, audits it, and answers zeros the second time", async () => {
    const { org, bo } = await world();
    const deleted = await deletePerson(org, org.owner, bo.sub);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toMatchObject({ deleted: { events: 4 }, tombstone: null, scope: "all", pending: false });
    expect(deleted.body.deleted?.rollup_rows).toBeGreaterThan(0);
    expect(await storeCount(org, "rollup_daily", "person_id = ?", bo.sub)).toBe(0);
    const events = await lines(await exportOf(org, org.owner, "data=events"));
    expect(events.some((event) => event.person_id === bo.sub)).toBe(false);
    expect(events).toHaveLength(4);

    const again = await deletePerson(org, org.owner, bo.sub);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ deleted: { events: 0, bodies: 0, rollup_rows: 0 }, tombstone: null, scope: "all", pending: false });
    const audits = await auditRows(org, "telemetry.person_deleted");
    expect(audits.map((row) => row.detail).toSorted((a, b) => Number(b.events) - Number(a.events))).toEqual([
      { person_id: bo.sub, scope: "all", events: 4, bodies: deleted.body.deleted?.bodies, by_self: false },
      { person_id: bo.sub, scope: "all", events: 0, bodies: 0, by_self: false },
    ]);
    expect(
      audits.every((row) => row.actor_person_id === org.owner.sub && row.actor_device_id === org.owner.device && row.target_id === org.ownerId),
    ).toBe(true);
  });

  it("deletes a large share in batches, answers pending, and audits it once the alarm finishes", async () => {
    const { org, bo } = await world();
    RETENTION.batch = 2;
    PERSON_DELETE.batchesPerCall = 1;
    const first = await deletePerson(org, org.owner, bo.sub);
    expect(first.body).toMatchObject({ deleted: { events: 2 }, scope: "all", pending: true });
    expect(await auditRows(org, "telemetry.person_deleted")).toEqual([]);
    const alarm = await runInDurableObject(stubOf(org), (_instance: OrgTelemetry, state) => state.storage.getAlarm());
    expect(alarm).toBeLessThanOrEqual(Date.now() + PERSON_DELETE.againMs);
    PERSON_DELETE.batchesPerCall = 10;
    await runInDurableObject(stubOf(org), async (instance: OrgTelemetry, state) => {
      for (const [jobKey, job] of state.storage.kv.list<Record<string, unknown>>({ prefix: "person_delete:" })) state.storage.kv.put(jobKey, { ...job, next_at: 0 });
      await instance.alarm();
    });
    expect(await storeCount(org, "events", "person_id = ?", bo.sub)).toBe(0);
    const audits = await auditRows(org, "telemetry.person_deleted");
    expect(audits.map((row) => row.detail)).toEqual([{ person_id: bo.sub, scope: "all", events: 4, bodies: 0, by_self: false }]);
    expect(await runInDurableObject(stubOf(org), (_instance: OrgTelemetry, state) => [...state.storage.kv.list({ prefix: "person_delete:" })])).toEqual([]);
  });

  it("lets a person delete their own only when the policy allows, and no one else's", async () => {
    const { org, bo } = await world();
    expect((await deletePerson(org, org.member, org.member.sub)).status).toBe(404);
    await patchPolicy(org, { telemetry_self_delete: true });
    const [change] = await auditRows(org, "policy.telemetry_changed").then((rows) => rows.slice(-1));
    expect(change?.detail).toMatchObject({ before: { telemetry_self_delete: false }, after: { telemetry_self_delete: true } });
    expect((await deletePerson(org, org.member, bo.sub)).status).toBe(404);
    const spendBefore = await storeCount(org, "rollup_daily", "person_id = ?", org.member.sub);
    const own = await deletePerson(org, org.member, org.member.sub);
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({ deleted: { events: 4 }, tombstone: null, scope: "content", pending: false });
    // Content only: their events, search rows and sessions go; the daily totals budgets and seats rest on stay.
    expect(await storeCount(org, "events", "person_id = ?", org.member.sub)).toBe(0);
    expect(await storeCount(org, "sessions", "person_id = ?", org.member.sub)).toBe(0);
    expect(await storeCount(org, "events_fts", "body LIKE '%deploy the billing worker%'")).toBe(0);
    expect(spendBefore).toBeGreaterThan(0);
    expect(await storeCount(org, "rollup_daily", "person_id = ?", org.member.sub)).toBe(spendBefore);
    const [audit] = await auditRows(org, "telemetry.person_deleted");
    expect(audit).toMatchObject({
      actor_person_id: org.member.sub,
      actor_device_id: org.member.device,
      detail: { person_id: org.member.sub, scope: "content", events: 4, by_self: true },
    });
  });

  it("leaves turning self-delete on or off, and shortening retention, to the org owner", async () => {
    const { org } = await world();
    const patch = (body: Record<string, unknown>, who: Person) =>
      callJson<{ error?: string }>(`/v1/organizations/${org.id}/policy`, { method: "PATCH", token: who.token, device: who.device, body });
    for (const body of [{ telemetry_self_delete: true }, { telemetry_retention_days: 90 }]) {
      const refused = await patch(body, org.admin);
      expect(refused.status, JSON.stringify(body)).toBe(403);
      expect(refused.body.error).toBe("role_required");
    }
    expect((await patch({ telemetry_retention_days: 365 }, org.admin)).status).toBe(200);
    await patchPolicy(org, { telemetry_retention_days: 30, telemetry_self_delete: true });
    // Turning it off is the owner's too; leaving it as it is is not a change.
    expect((await patch({ telemetry_self_delete: false }, org.admin)).status).toBe(403);
    expect((await patch({ telemetry_self_delete: true, telemetry_retention_days: 30 }, org.admin)).status).toBe(200);
  });

  it("answers 404 to an org admin, a team admin, an outsider and a malformed id", async () => {
    const { org, bo, outsider } = await world();
    for (const who of [org.admin, org.teamAdmin, outsider]) expect((await deletePerson(org, who, bo.sub)).status).toBe(404);
    expect((await deletePerson(org, org.owner, "bad id")).status).toBe(404);
    expect((await deletePerson(org, org.owner, "%E0%A4%A")).status).toBe(404);
    expect((await deletePerson(org, org.owner, "deleted_0123456789abcdef")).status).toBe(404);
    expect(await auditRows(org, "telemetry.person_deleted")).toEqual([]);
    expect(await lines(await exportOf(org, org.owner, "data=events"))).toHaveLength(8);
  });

  it("keeps former members reachable on their person page and marked reported after events expire", async () => {
    const { org, bo } = await world();
    // Remove bo from org membership and delete only bo's events (as retention or self-delete would), keeping rollups.
    await env.DB.prepare("DELETE FROM memberships WHERE person_id = ?1").bind(bo.sub).run();
    await runInDurableObject(stubOf(org), (_instance: OrgTelemetry, state) => {
      state.storage.sql.exec("DELETE FROM events WHERE person_id = ?", bo.sub);
    });
    const personRes = await callJson(`/v1/organizations/${org.id}/telemetry/people/${enc(bo.sub)}`, {
      token: org.owner.token,
      device: org.owner.device,
    });
    expect(personRes.status).toBe(200);
    // For a current member whose events expired outside the selected range, roster must not mark them never_reported.
    await runInDurableObject(stubOf(org), (_instance: OrgTelemetry, state) => {
      state.storage.sql.exec("DELETE FROM events WHERE person_id = ?", org.member.sub);
      state.storage.sql.exec("UPDATE rollup_daily SET day = '2026-01-01' WHERE person_id = ?", org.member.sub);
    });
    const listRes = await callJson<{ people: { person_id: string; status: string }[] }>(
      `/v1/organizations/${org.id}/telemetry/people?from=2026-12-01&to=2026-12-13`,
      { token: org.owner.token, device: org.owner.device },
    );
    expect(listRes.status).toBe(200);
    const listedMember = listRes.body.people.find((row) => row.person_id === org.member.sub);
    expect(listedMember?.status).toBe("not_reporting");
  });
});

describe("ingest past the retention window", () => {
  it("keeps no event already older than the window, and counts it as expired", async () => {
    const { org } = await world();
    await patchPolicy(org, { telemetry_retention_days: 30 });
    const old = new Date(Date.now() - 40 * DAY_MS).toISOString();
    const recent = new Date(Date.now() - 20 * DAY_MS).toISOString();
    const base = { session_id: "s_back", harness: "claude", model: "opus", billing_mode: "subscription", tokens: { output: 1 } };
    const sent = await callJson("/v1/telemetry:ingest", {
      method: "POST",
      token: org.member.token,
      device: org.member.device,
      body: {
        schema: 1,
        events: [
          { event_id: crypto.randomUUID(), kind: "turn.usage", at: old, turn_id: "t_old", ...base },
          { event_id: crypto.randomUUID(), kind: "turn.usage", at: recent, turn_id: "t_recent", ...base },
        ],
      },
    });
    expect(sent).toEqual({ status: 202, body: { accepted: 1, duplicates: 0, dropped_fields: 0, expired: 1 } });
    const onlyOld = await callJson("/v1/telemetry:ingest", {
      method: "POST",
      token: org.member.token,
      device: org.member.device,
      body: { schema: 1, events: [{ event_id: crypto.randomUUID(), kind: "turn.usage", at: old, turn_id: "t_old_2", ...base }] },
    });
    expect(onlyOld).toEqual({ status: 202, body: { accepted: 0, duplicates: 0, dropped_fields: 0, expired: 1 } });
    expect(await storeCount(org, "events", "session_id = 's_back'")).toBe(1);
  });
});

describe("erase", () => {
  it("erases every event for the org owner who types the organization's name, and audits it", async () => {
    const { org } = await world();
    const erased = await erase(org, org.owner, { confirm: "Acme" });
    expect(erased.status).toBe(200);
    expect(erased.body.erased?.events).toBe(8);
    expect(await lines(await exportOf(org, org.owner, "data=events"))).toEqual([]);
    const rollups = (await bodyText(await exportOf(org, org.owner, "data=rollups"))).trimEnd().split("\r\n");
    expect(rollups).toEqual([ROLLUP_EXPORT_COLUMNS.join(",")]);
    const [audit] = await auditRows(org, "telemetry.erased");
    expect(audit).toMatchObject({ actor_person_id: org.owner.sub, actor_device_id: org.owner.device, target_id: org.ownerId, detail: { events: 8 } });
    const overview = await callJson<{ kpis: { sessions: number } }>(`/v1/organizations/${org.id}/telemetry/overview`, {
      token: org.owner.token,
      device: org.owner.device,
    });
    expect(overview.status).toBe(200);
    expect(overview.body.kpis.sessions).toBe(0);
  });

  it("refuses the wrong name, and anyone but the org owner, erasing nothing", async () => {
    const { org, outsider } = await world();
    for (const body of [{ confirm: "acme" }, { confirm: "" }, {}, { confirm: "Acme", now: true }]) {
      expect((await erase(org, org.owner, body)).status).toBe(400);
    }
    expect((await erase(org, org.owner, { confirm: "A".repeat(5000) })).status).toBe(413);
    for (const who of [org.admin, org.member, outsider]) expect((await erase(org, who, { confirm: "Acme" })).status).toBe(404);
    expect(await auditRows(org, "telemetry.erased")).toEqual([]);
    expect(await lines(await exportOf(org, org.owner, "data=events"))).toHaveLength(8);
  });
});
