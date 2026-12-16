// The hourly "Needs attention" run (#1439) in the org store, against real
// events and the local directory with a fake clock: what each rule reads from
// SQL, and a finding's life from opened to resolved.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { nextHour } from "../src/budgets";
import { DEFAULT_FINDING_SETTINGS, DETECTORS } from "../src/detectors";
import type { FindingRecord } from "../src/finding-store";
import type { OrgTelemetry, TelemetryEvent } from "../src/org-telemetry";
import { addDays } from "../src/seat-cost";
import { insightWorld, patchPolicy, storeOf } from "./insight-world";
import { join, manage, type Org, type Person } from "./org-fixture";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Noon UTC on a Wednesday to come: ahead of the real clock, so the store's own alarm never runs between steps. */
const NOW = (() => {
  const day = new Date(Date.now() + DAY);
  const noon = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 12);
  return noon + ((3 - day.getUTCDay() + 7) % 7) * DAY;
})();
const TODAY = new Date(NOW).toISOString().slice(0, 10);
const USD = 1_000_000;

const { person, organization } = insightWorld();

type Event = Omit<TelemetryEvent, "event_id" | "at"> & { at: number | string };
const iso = (at: number | string) => (typeof at === "string" ? at : new Date(at).toISOString());

async function ingest(org: Org, who: Person, ...events: Event[]) {
  const sent = events.map((event) => ({ ...event, event_id: crypto.randomUUID(), at: iso(event.at) }));
  const result = await storeOf(org.id).ingest({ orgId: org.id, personId: who.sub, deviceId: "device_mac_01", teamIds: [], level: 2 }, sent);
  expect(result).toEqual({ accepted: events.length, duplicates: 0 });
}

const failed = (at: number | string, reason: NonNullable<TelemetryEvent["failure"]>["reason"], harness = "claude", session = "s_1"): Event => ({
  kind: "turn.failed",
  at,
  harness,
  session_id: session,
  failure: { reason },
});
const turn = (at: number | string, part: Partial<Event> = {}): Event => ({ kind: "turn.usage", at, harness: "claude", session_id: "s_1", tokens: { output: 10 }, ...part });

const cost = (at: string, dollars: number, part: Partial<Event> = {}) => turn(at, { cost: { estimated_microusd: dollars * USD }, ...part });

/** A call to the Linear MCP server; its outcome unknown when not given. */
const call = (at: number, success?: boolean): Event => ({
  kind: "tool.completed",
  at,
  harness: "claude",
  session_id: "s_1",
  tool: { name: "search", kind: "mcp", mcp_server: "linear", ...(success === undefined ? {} : { success }) },
});

/** An organization at Activity with Ada and Bo, both managed and named. */
async function team() {
  const org = await organization();
  const [ada, bo] = [await person("ada"), await person("bo")];
  for (const [who, name] of [[ada, "Ada Lovelace"], [bo, "Bo Diddley"]] as const) {
    await join(org, who, org.ownerId);
    await manage(who, org.id);
    await env.DB.prepare("UPDATE persons SET name = ?2 WHERE id = ?1").bind(who.sub, name).run();
  }
  await patchPolicy(org, { telemetry_level: 2 });
  return { org, ada, bo };
}

async function run(org: Org, at: number) {
  const result = await storeOf(org.id).runFindings(org.id, at);
  if ("refused" in result) throw new Error("refused");
  return result;
}

async function all(org: Org): Promise<FindingRecord[]> {
  const result = (await storeOf(org.id).findings(org.id, { people: null, detectors: DETECTORS, openOnly: false })) as unknown as { findings: FindingRecord[] };
  return result.findings;
}

const brief = async (org: Org) => (await all(org)).map((item) => [item.detector, item.person_id, item.status, item.firing]);

const rows = (org: Org, query: string, ...binds: unknown[]) =>
  runInDurableObject(storeOf(org.id), (_instance: OrgTelemetry, state) => state.storage.sql.exec(query, ...binds).toArray());

const acknowledge = async (org: Org, findingId: string, at: number) => storeOf(org.id).setFindingStatus(org.id, findingId, "acknowledged", org.admin.sub, at);

const deliver = (org: Org, at: number) => storeOf(org.id).runInsightDeliveries(org.id, at);
const nextRun = (org: Org) => runInDurableObject(storeOf(org.id), (_instance: OrgTelemetry, state) => state.storage.kv.get<number>("findings_next_at"));

describe("what the rules read", () => {
  it("blocks on a sign-in until a turn writes something, whatever the failed turn's own usage says", async () => {
    const { org, ada } = await team();
    const at = NOW - 3 * HOUR;
    // A failed turn still writes its usage, with nothing in it.
    await ingest(org, ada, failed(at - HOUR, "auth", "claude", "s_0"), failed(at, "auth"), turn(at + 20, { tokens: { uncached_input: 5, output: 0 } }), turn(at + 5000, { tokens: {} }), turn(at + HOUR, { harness: "codex" }));
    expect(await run(org, NOW)).toEqual({ opened: 1, alerts: 0 });
    expect(await all(org)).toEqual([
      expect.objectContaining({
        detector: "login_expired",
        severity: "high",
        scope_kind: "person",
        person_id: ada.sub,
        harness: "claude",
        status: "open",
        firing: true,
        first_seen: iso(NOW),
        evidence: { failed_at: iso(at), times: 2, session_id: "s_1" },
      }),
    ]);
    await ingest(org, ada, turn(at + 2 * HOUR));
    await run(org, NOW + HOUR);
    expect(await brief(org)).toEqual([["login_expired", ada.sub, "resolved", false]]);
  });

  it("counts a sign-in's failures since it last worked, and waits from the first of them", async () => {
    const { org, ada } = await team();
    await ingest(org, ada, failed(NOW - 9 * HOUR, "auth"), turn(NOW - 8 * HOUR), failed(NOW - 20 * MINUTE, "auth"), failed(NOW - MINUTE, "auth"));
    expect(await run(org, NOW)).toEqual({ opened: 0, alerts: 0 });
    await ingest(org, ada, failed(NOW + 14 * MINUTE, "auth"));
    expect(await run(org, NOW + 15 * MINUTE)).toEqual({ opened: 1, alerts: 0 });
    expect((await all(org))[0]?.evidence).toMatchObject({ times: 3, failed_at: iso(NOW + 14 * MINUTE) });
  });

  it("forgets a block after three days", async () => {
    const { org, ada } = await team();
    await ingest(org, ada, failed(NOW - 73 * HOUR, "auth"));
    expect(await run(org, NOW)).toEqual({ opened: 0, alerts: 0 });
  });

  it("counts people a provider fails for, and names none", async () => {
    const { org, ada, bo } = await team();
    await ingest(org, ada, failed(NOW - HOUR, "server_error"), turn(NOW - HOUR + 2000));
    await ingest(org, bo, failed(NOW - 20 * MINUTE, "connection"));
    await run(org, NOW);
    const found = await all(org);
    expect(found).toEqual([
      expect.objectContaining({ detector: "provider_down", person_id: null, scope_id: "claude", evidence: { people: 2, since: iso(NOW - HOUR) } }),
    ]);
    expect(JSON.stringify(await rows(org, "SELECT * FROM findings"))).not.toContain(ada.sub);
    await ingest(org, bo, turn(NOW + 10 * MINUTE));
    await run(org, NOW + 30 * MINUTE);
    expect(await brief(org)).toEqual([["provider_down", null, "resolved", false]]);
  });

  it("counts a limit day from a failed turn and from a window that ran out, each once", async () => {
    const { org, ada } = await team();
    const day = (back: number) => `${addDays(TODAY, -back)}T09:00:00.000Z`;
    const ranOut = (back: number): Event => ({ kind: "quota.reading", at: day(back), harness: "codex", quota: { window: "5h", used_percent: 100, resets_at: day(back) } });
    await ingest(org, ada, failed(day(0), "usage_limit", "codex"), failed(day(0), "rate_limit", "codex"), ranOut(0), ranOut(3));
    await run(org, NOW);
    expect(await all(org)).toEqual([]);
    await ingest(org, ada, failed(day(6), "usage_limit", "codex"), failed(day(7), "usage_limit", "codex"));
    await run(org, NOW + HOUR);
    expect(await all(org)).toEqual([expect.objectContaining({ detector: "limit_days", harness: "codex", evidence: { days: 3, last_day: TODAY } })]);
  });

  it("finds a spend jump with the sessions that made it, at list price, with what API keys were charged", async () => {
    const { org, ada, bo } = await team();
    for (let back = 2; back < 9; back += 1) {
      await ingest(org, ada, cost(`${addDays(TODAY, -back)}T09:00:00.000Z`, 10));
      await ingest(org, bo, cost(`${addDays(TODAY, -back)}T09:00:00.000Z`, 10));
    }
    const morning = `${TODAY}T08:00:00.000Z`;
    await ingest(
      org,
      ada,
      ...[1, 2, 3, 4, 5, 6].map((n) => cost(morning, n, { session_id: `small_${n}` })),
      cost(morning, 20, { session_id: "big" }),
      cost(morning, 15, { session_id: "big", billing_mode: "api_key" }),
      turn(morning, { session_id: "free" }),
    );
    await ingest(org, bo, cost(morning, 30));
    await run(org, NOW);
    expect(await all(org)).toEqual([
      expect.objectContaining({
        detector: "spend_jump",
        person_id: ada.sub,
        evidence: {
          day: TODAY,
          microusd: 56 * USD,
          usual_microusd: 10 * USD,
          times: 5.6,
          api_key_microusd: 15 * USD,
          sessions: [["big", 35], ["small_6", 6], ["small_5", 5], ["small_4", 4], ["small_3", 3]].map(([id, dollars]) => ({ session_id: id, microusd: (dollars as number) * USD })),
        },
      }),
    ]);
  });

  it("finds an MCP server failing for two people, from today and yesterday only", async () => {
    const { org, ada, bo } = await team();
    await ingest(org, ada, ...Array.from({ length: 6 }, (_, n) => call(NOW - n * MINUTE, n % 2 === 0)), call(NOW - 3 * DAY, false), call(NOW));
    await run(org, NOW);
    expect(await all(org)).toEqual([]);
    await ingest(org, bo, ...Array.from({ length: 6 }, (_, n) => call(NOW - DAY - n * MINUTE, false)));
    await run(org, NOW + HOUR);
    expect(await all(org)).toEqual([expect.objectContaining({ detector: "tool_failing", scope_kind: "tool", scope_id: "linear", person_id: null, evidence: { calls: 12, failures: 9, people: 2 } })]);
  });

  it("finds a harness and a person who went quiet, never someone who left", async () => {
    const { org, ada, bo } = await team();
    const [cy, dee] = [await person("cy"), await person("dee")];
    for (const who of [cy, dee]) {
      await join(org, who, org.ownerId);
      await manage(who, org.id);
    }
    // Six days up to the Tuesday of last week; five full working days to this Wednesday.
    for (const who of [ada, bo, cy, dee]) {
      for (let back = 8; back < 14; back += 1) await ingest(org, who, turn(`${addDays(TODAY, -back)}T09:00:00.000Z`, { harness: "codex" }));
    }
    for (const who of [bo, dee]) await ingest(org, who, turn(`${TODAY}T09:00:00.000Z`));
    await env.DB.prepare("UPDATE persons SET managed_org_id = NULL WHERE id = ?1").bind(cy.sub).run();
    await run(org, NOW);
    expect(await all(org)).toEqual([
      expect.objectContaining({ detector: "harness_silent", scope_id: "codex", evidence: { people: 3, last_day: addDays(TODAY, -8), days: 5 } }),
      expect.objectContaining({ detector: "person_silent", person_id: ada.sub, severity: "low", evidence: { active_days: 6, last_day: addDays(TODAY, -8), days: 5 } }),
    ]);
    // With one more gone, two people are left who used Codex: too few to say it stopped. Ada is back.
    await env.DB.prepare("UPDATE persons SET managed_org_id = NULL WHERE id = ?1").bind(dee.sub).run();
    await ingest(org, ada, turn(NOW + MINUTE));
    await run(org, NOW + HOUR);
    expect((await brief(org)).map(([rule, , status]) => [rule, status]).toSorted()).toEqual([["harness_silent", "resolved"], ["person_silent", "resolved"]]);
  });

  it("finds nothing while telemetry is Off, and at Usage only what Usage records", async () => {
    const { org, ada } = await team();
    for (const back of [0, 1, 2]) await ingest(org, ada, { kind: "quota.reading", at: NOW - back * DAY, harness: "codex", quota: { window: "5h", used_percent: 100 } });
    await ingest(org, ada, failed(NOW - 2 * HOUR, "auth"));
    await patchPolicy(org, { telemetry_level: 0 });
    expect(await run(org, NOW)).toEqual({ opened: 0, alerts: 0 });
    await patchPolicy(org, { telemetry_level: 1 });
    await run(org, NOW);
    expect(await brief(org)).toEqual([["limit_days", ada.sub, "open", true]]);
    await patchPolicy(org, { telemetry_level: 2 });
    await run(org, NOW);
    expect((await brief(org)).map(([rule]) => rule)).toEqual(["login_expired", "limit_days"]);
    // Off again: what was found is over at the next run.
    await patchPolicy(org, { telemetry_level: 0 });
    await run(org, NOW + HOUR);
    expect((await brief(org)).map(([, , status]) => status)).toEqual(["resolved", "resolved"]);
  });
});

describe("a finding's life", () => {
  it("is one row, over once a turn works, and opens as new when it comes back days later", async () => {
    const { org, ada } = await team();
    await ingest(org, ada, failed(NOW - HOUR, "auth"));
    expect(await run(org, NOW)).toEqual({ opened: 1, alerts: 0 });
    expect(await run(org, NOW + HOUR)).toEqual({ opened: 0, alerts: 0 });
    const [first] = await all(org);
    expect(first).toMatchObject({ first_seen: iso(NOW), last_seen: iso(NOW + HOUR), firing: true });
    await ingest(org, ada, turn(NOW + 90 * MINUTE));
    await run(org, NOW + 2 * HOUR);
    expect(await brief(org)).toEqual([["login_expired", ada.sub, "resolved", false]]);
    const again = NOW + 10 * DAY;
    await ingest(org, ada, failed(again - HOUR, "auth"));
    expect(await run(org, again)).toEqual({ opened: 1, alerts: 0 });
    expect(await all(org)).toEqual([expect.objectContaining({ finding_id: first?.finding_id, status: "open", first_seen: iso(again), firing: true })]);
  });

  it("keeps a sign-in nothing has fixed and a spend jump for a week after they were last seen", async () => {
    const { org, ada, bo } = await team();
    await ingest(org, ada, failed(NOW - HOUR, "auth"));
    await ingest(org, bo, ...[2, 3, 4, 5, 6, 7, 8].map((back) => cost(`${addDays(TODAY, -back)}T09:00:00.000Z`, 5, { harness: "codex" })), cost(`${TODAY}T09:00:00.000Z`, 60, { harness: "codex" }));
    await run(org, NOW);
    const states = async () => (await brief(org)).filter(([rule]) => rule !== "person_silent").map(([rule, , status, firing]) => [rule, status, firing]);
    expect(await states()).toEqual([["login_expired", "open", true], ["spend_jump", "open", true]]);
    // Past three days the failure is out of reach, but nothing has worked: still broken.
    await run(org, NOW + 4 * DAY);
    expect(await states()).toEqual([["login_expired", "open", false], ["spend_jump", "open", false]]);
    await run(org, NOW + 7 * DAY + HOUR);
    expect((await states()).map(([, status]) => status)).toEqual(["resolved", "resolved"]);
  });

  it("opens again with its first day when it comes back the same day, and stays acknowledged if it was", async () => {
    const { org, ada, bo } = await team();
    const outage = (at: number) => Promise.all([ada, bo].map((who) => ingest(org, who, failed(at, "server_error"))));
    await outage(NOW - MINUTE);
    await run(org, NOW);
    await run(org, NOW + 3 * HOUR);
    expect(await brief(org)).toEqual([["provider_down", null, "resolved", false]]);
    await outage(NOW + 4 * HOUR);
    expect(await run(org, NOW + 5 * HOUR)).toEqual({ opened: 1, alerts: 0 });
    const [item] = await all(org);
    expect(item).toMatchObject({ status: "open", first_seen: iso(NOW) });
    await acknowledge(org, item?.finding_id ?? "", NOW + 5 * HOUR);
    await run(org, NOW + 8 * HOUR);
    expect((await all(org))[0]?.status).toBe("resolved");
    await outage(NOW + 9 * HOUR);
    expect(await run(org, NOW + 10 * HOUR)).toEqual({ opened: 0, alerts: 0 });
    expect((await all(org))[0]).toMatchObject({ status: "acknowledged", acknowledged_by: org.admin.sub });
  });

  it("stays acknowledged while it goes on, also across a short gap, and opens again after a quiet day", async () => {
    const { org, ada } = await team();
    await ingest(org, ada, failed(NOW - HOUR, "auth"));
    await run(org, NOW);
    const id = (await all(org))[0]?.finding_id ?? "";
    expect(await acknowledge(org, id, NOW)).toMatchObject({ changed: true, finding: { status: "acknowledged", acknowledged_by: org.admin.sub, acknowledged_at: iso(NOW) } });
    expect(await acknowledge(org, id, NOW + 1)).toMatchObject({ changed: false, finding: { acknowledged_at: iso(NOW) } });
    expect(await run(org, NOW + HOUR)).toEqual({ opened: 0, alerts: 0 });
    // Works once, then fails again the same afternoon: still the one acknowledged.
    await ingest(org, ada, turn(NOW + 2 * HOUR), failed(NOW + 3 * HOUR, "auth"));
    await run(org, NOW + 2.5 * HOUR);
    await run(org, NOW + 4 * HOUR);
    expect(await brief(org)).toEqual([["login_expired", ada.sub, "acknowledged", true]]);
    await ingest(org, ada, turn(NOW + 5 * HOUR), failed(NOW + 40 * HOUR, "auth"));
    await run(org, NOW + 6 * HOUR);
    expect(await run(org, NOW + 41 * HOUR)).toEqual({ opened: 1, alerts: 0 });
    expect(await all(org)).toEqual([expect.objectContaining({ status: "open", acknowledged_by: null, acknowledged_at: null, first_seen: iso(NOW + 41 * HOUR) })]);
  });

  it("can be opened again by hand, but not once it is over", async () => {
    const { org, ada } = await team();
    await ingest(org, ada, failed(NOW - HOUR, "auth"));
    await run(org, NOW);
    const id = (await all(org))[0]?.finding_id ?? "";
    await acknowledge(org, id, NOW);
    expect(await storeOf(org.id).setFindingStatus(org.id, id, "open", org.admin.sub, NOW)).toMatchObject({ finding: { status: "open", acknowledged_by: null } });
    await run(org, NOW + 8 * DAY);
    expect(await acknowledge(org, id, NOW + 8 * DAY)).toBe("resolved");
    expect(await acknowledge(org, "fnd_00000000000000000000000000000000", NOW)).toBeNull();
  });

  it("is over at once when its rule is turned off or its person leaves", async () => {
    const { org, ada, bo } = await team();
    await ingest(org, ada, failed(NOW - HOUR, "auth"));
    await ingest(org, bo, failed(NOW - HOUR, "auth"));
    await run(org, NOW);
    await env.DB.prepare("UPDATE persons SET managed_org_id = NULL WHERE id = ?1").bind(bo.sub).run();
    await run(org, NOW + MINUTE);
    expect((await brief(org)).toSorted()).toEqual([["login_expired", ada.sub, "open", true], ["login_expired", bo.sub, "resolved", false]].toSorted());
    expect(await storeOf(org.id).updateFindingSettings(org.id, { off: ["login_expired"] }, NOW + 2 * MINUTE)).toMatchObject({ settings: { off: ["login_expired"] } });
    expect((await brief(org)).map(([, , status]) => status)).toEqual(["resolved", "resolved"]);
  });

  it("uses a changed threshold at once, and refuses a bad one whole", async () => {
    const { org, ada } = await team();
    await ingest(org, ada, failed(NOW - 10 * MINUTE, "capacity"));
    expect(await run(org, NOW)).toEqual({ opened: 0, alerts: 0 });
    expect(await storeOf(org.id).updateFindingSettings(org.id, { outage_people: 1, limit_days: 9 }, NOW)).toEqual({ field: "limit_days", reason: "a whole number from 1 to 7" });
    expect(await storeOf(org.id).findingSettings(org.id)).toEqual(DEFAULT_FINDING_SETTINGS);
    expect(await brief(org)).toEqual([]);
    await storeOf(org.id).updateFindingSettings(org.id, { outage_people: 1 }, NOW);
    expect(await brief(org)).toEqual([["provider_down", null, "open", true]]);
  });

  it("is forgotten ninety days after it was last seen", async () => {
    const { org, ada } = await team();
    await ingest(org, ada, failed(NOW - HOUR, "auth"));
    await run(org, NOW);
    await run(org, NOW + 89 * DAY);
    expect(await all(org)).toHaveLength(1);
    await run(org, NOW + 91 * DAY);
    expect(await all(org)).toEqual([]);
  });
});

describe("alerts", () => {
  interface Sent {
    event: string | null;
    body: Record<string, unknown>;
  }
  const HOOK = "https://hooks.example.com/bridge/findings";

  /** A webhook on the digest, and every request it got. */
  async function hooked(org: Org): Promise<Sent[]> {
    const made = await storeOf(org.id).updateInsightSettings(org.id, [{ kind: "webhook", url: HOOK }]);
    expect(made).toMatchObject({ settings: { channels: [{ kind: "webhook" }] } });
    const sent: Sent[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input instanceof Request ? input.url : String(input), init);
      sent.push({ event: request.headers.get("bridge-event"), body: (await request.json()) as Record<string, unknown> });
      return new Response("ok");
    });
    return sent;
  }
  it("sends a newly opened finding once to the digest channels, only for a rule that alerts", async () => {
    const { org, ada } = await team();
    const sent = await hooked(org);
    await ingest(org, ada, failed(NOW - HOUR, "auth"));
    expect(await run(org, NOW)).toEqual({ opened: 1, alerts: 0 });
    await deliver(org, NOW);
    expect(sent).toEqual([]);

    await storeOf(org.id).updateFindingSettings(org.id, { alerts: ["login_expired"] }, NOW);
    // Already open: turning alerts on sends nothing for it.
    expect(await run(org, NOW + HOUR)).toEqual({ opened: 0, alerts: 0 });
    await ingest(org, ada, failed(NOW + HOUR, "auth", "codex"));
    expect(await run(org, NOW + 2 * HOUR)).toEqual({ opened: 1, alerts: 1 });
    expect(await run(org, NOW + 3 * HOUR)).toEqual({ opened: 0, alerts: 0 });
    expect(await deliver(org, NOW + 3 * HOUR)).toEqual({ sent: 1, failed: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.event).toBe("finding.opened");
    expect(sent[0]?.body).toMatchObject({
      type: "finding.opened",
      rule: "login_expired",
      severity: "high",
      person_id: ada.sub,
      title: "Ada Lovelace's Codex sign-in stopped working",
    });
    expect(JSON.stringify(sent[0]?.body)).not.toContain("@");
  });

  it("sends at most one a day for a finding that opens again", async () => {
    const { org, ada } = await team();
    const sent = await hooked(org);
    await storeOf(org.id).updateFindingSettings(org.id, { alerts: ["login_expired"] }, NOW);
    await ingest(org, ada, failed(NOW - HOUR, "auth"));
    expect(await run(org, NOW)).toEqual({ opened: 1, alerts: 1 });
    const off = { off: ["login_expired"] };
    const alerted = async () => (await rows(org, "SELECT 1 FROM insight_deliveries")).length;
    await storeOf(org.id).updateFindingSettings(org.id, off, NOW + HOUR);
    await storeOf(org.id).updateFindingSettings(org.id, { off: [] }, NOW + 2 * HOUR);
    expect((await brief(org)).map(([, , status]) => status)).toEqual(["open"]);
    expect(await alerted()).toBe(1);
    await storeOf(org.id).updateFindingSettings(org.id, off, NOW + 23 * HOUR);
    await storeOf(org.id).updateFindingSettings(org.id, { off: [] }, NOW + 24 * HOUR);
    expect(await alerted()).toBe(2);
    await deliver(org, NOW + 24 * HOUR);
    expect(sent).toHaveLength(2);
  });
});

describe("the hourly run", () => {
  it("is set by the first telemetry, sets its next hour, and runs from the alarm", async () => {
    const { org, ada } = await team();
    expect(await nextRun(org)).toBeUndefined();
    const real = Date.now();
    await ingest(org, ada, failed(real - HOUR, "auth"), turn(real - 2 * HOUR));
    expect(await nextRun(org)).toBe(nextHour(real));
    await runInDurableObject(storeOf(org.id), async (instance: OrgTelemetry, state) => {
      state.storage.kv.put("findings_next_at", real);
      await instance.alarm();
      expect(await state.storage.getAlarm()).toBeLessThanOrEqual(nextHour(Date.now()));
    });
    expect(await brief(org)).toEqual([["login_expired", ada.sub, "open", true]]);
    expect(await nextRun(org)).toBeGreaterThan(real);
  });

  it("stops once nothing is recent and nothing is open", async () => {
    const { org, ada } = await team();
    await ingest(org, ada, turn(NOW), failed(NOW - HOUR, "auth"));
    await run(org, NOW);
    expect(await nextRun(org)).toBe(nextHour(NOW));
    await run(org, NOW + 61 * DAY);
    expect(await nextRun(org)).toBeUndefined();
  });

  it("never stops budgets, the digest or retention when it fails", async () => {
    const { org, ada } = await team();
    await ingest(org, ada, turn(Date.now()));
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    await runInDurableObject(storeOf(org.id), async (instance: OrgTelemetry, state) => {
      state.storage.sql.exec("DROP TABLE findings");
      state.storage.kv.put("findings_next_at", 1);
      const budgets = vi.spyOn(instance, "runBudgets");
      await instance.alarm();
      expect(budgets).toHaveBeenCalledOnce();
      expect(state.storage.kv.get<number>("findings_next_at")).toBeGreaterThan(Date.now());
    });
    expect(logged.mock.calls.flat().join()).toContain('"event":"findings","code":"run_failed"');
  });
});

describe("deletion (#1436)", () => {
  const actor = { personId: "user_owner", deviceId: "device_mac_01" };

  it("takes what was found about a person, and alerts that name them, with their telemetry", async () => {
    for (const scope of ["content", "all"] as const) {
      const { org, ada, bo } = await team();
      await storeOf(org.id).updateInsightSettings(org.id, [{ kind: "webhook", url: "https://hooks.example.com/bridge/x" }]);
      await storeOf(org.id).updateFindingSettings(org.id, { alerts: ["login_expired"] }, NOW);
      await ingest(org, ada, failed(NOW - HOUR, "auth"));
      await ingest(org, bo, failed(NOW - HOUR, "auth"));
      expect(await run(org, NOW)).toEqual({ opened: 2, alerts: 2 });
      expect(await storeOf(org.id).deletePersonTelemetry(org.id, ada.sub, scope, actor, false, NOW)).toMatchObject({ pending: false });
      expect(await brief(org), scope).toEqual([["login_expired", bo.sub, "open", true]]);
      const left = JSON.stringify(await rows(org, "SELECT * FROM insight_deliveries"));
      expect(left).not.toContain("Ada Lovelace");
      expect(left).toContain("Bo Diddley");
      await run(org, NOW + HOUR);
      expect(await brief(org), scope).toEqual([["login_expired", bo.sub, "open", true]]);
    }
  });

  it("moves an acknowledgement to the tombstone when the admin who made it is deleted", async () => {
    const { org, ada } = await team();
    await ingest(org, ada, failed(NOW - HOUR, "auth"));
    await run(org, NOW);
    await acknowledge(org, (await all(org))[0]?.finding_id ?? "", NOW);
    const deleted = await storeOf(org.id).deletePersonTelemetry(org.id, org.admin.sub, "all", actor, false, NOW);
    if ("refused" in deleted) throw new Error("refused");
    expect(deleted.tombstone).toMatch(/^deleted_/);
    expect((await all(org))[0]?.acknowledged_by).toBe(deleted.tombstone);
  });

  it("empties with an erase, and keeps the settings", async () => {
    const { org, ada } = await team();
    await storeOf(org.id).updateFindingSettings(org.id, { limit_days: 5 }, NOW);
    await ingest(org, ada, failed(NOW - HOUR, "auth"));
    await run(org, NOW);
    await storeOf(org.id).eraseTelemetry(org.id, actor, NOW);
    expect(await all(org)).toEqual([]);
    expect(await storeOf(org.id).findingSettings(org.id)).toMatchObject({ limit_days: 5 });
    expect(await nextRun(org)).toBeUndefined();
  });
});
