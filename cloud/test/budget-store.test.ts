// Budgets (#1434) in the org store, driven directly with a fake clock: billed
// spend only, each threshold once a month, deliveries that retry and record
// their failure, the alarm's schedule, and channel URLs sealed at rest.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nextHour, signatureOf } from "../src/budgets";
import type { BudgetStatus, ChannelInput } from "../src/budget-store";
import type { EmailSender, IngestSource, OrgTelemetry, TelemetryEvent } from "../src/org-telemetry";
import { seatCostIn } from "../src/seat-cost";

const USD = 1_000_000;
let orgs = 0;
const newOrg = () => `org_${(orgs += 1).toString(16).padStart(28, "0")}b0d6`;
const storeOf = (orgId: string) => env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(orgId));
let events = 0;
const eventId = () => `00000000-0000-7000-8b0d-${(events += 1).toString(16).padStart(12, "0")}`;

const NOW = Date.now();
const TODAY = new Date(NOW).toISOString().slice(0, 10);
const MONTH_START = `${TODAY.slice(0, 7)}-01`;
/** Noon UTC on the 1st of next month. */
const NEXT_MONTH = (() => {
  const day = new Date(NOW);
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 1, 12);
})();
const HOOK = "https://hooks.example.com/bridge/budget-hook-9f2c";
const SLACK = "https://hooks.slack.com/services/T0001/B0001/slacksecretXYZ";

function source(orgId: string, personId: string): IngestSource {
  return { orgId, personId, deviceId: "device_mac_01", teamIds: [], level: 1 };
}

function turn(costMicrousd: number, billing: "api_key" | "subscription", at = new Date(NOW).toISOString(), priced = true): TelemetryEvent {
  return {
    event_id: eventId(),
    kind: "turn.usage",
    at,
    session_id: "session_1",
    harness: "claude",
    model: "opus",
    billing_mode: billing,
    tokens: { output: 100 },
    ...(priced ? { cost: { reported_microusd: costMicrousd } } : {}),
  };
}

/** An `api_key` turn with exactly these prices. */
const priced = (cost: { reported_microusd?: number; estimated_microusd?: number }): TelemetryEvent => ({ ...turn(0, "api_key"), cost });

async function spend(orgId: string, personId: string, ...turns: TelemetryEvent[]) {
  const result = await storeOf(orgId).ingest(source(orgId, personId), turns);
  expect(result).toMatchObject({ accepted: turns.length });
}

async function budget(orgId: string, input: Partial<{ target_kind: "org" | "team" | "person"; target_id: string; month_microusd: number; thresholds: number[]; channels: ChannelInput[] }>) {
  const made = await storeOf(orgId).createBudget(
    orgId,
    { target_kind: "person", target_id: "user_ada", month_microusd: 50 * USD, thresholds: [50, 80, 100], channels: [], ...input },
    "user_admin",
    NOW,
  );
  if (typeof made !== "object" || !("budget" in made)) throw new Error(`no budget: ${JSON.stringify(made)}`);
  return made;
}

interface Sent {
  url: string;
  headers: Headers;
  body: string;
}

/** Stub outbound fetch: every request is recorded and answered with `status`. */
function hooks(status: (url: string, n: number) => number = () => 200) {
  const sent: Sent[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const request = new Request(url, init);
    sent.push({ url, headers: request.headers, body: await request.text() });
    return new Response("ok", { status: status(url, sent.length) });
  });
  return sent;
}

/** Stub outbound fetch so the first request waits until `release()`; every request answers `status`. */
function heldHooks(status: number) {
  const urls: string[] = [];
  const gate: { open?: () => void } = {};
  const held = new Promise<void>((done) => {
    gate.open = done;
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    urls.push(input instanceof Request ? input.url : String(input));
    if (urls.length === 1) await held;
    return new Response("ok", { status });
  });
  return { urls, release: () => gate.open?.() };
}

const rows = (orgId: string, query: string, ...binds: unknown[]) =>
  runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => state.storage.sql.exec(query, ...binds).toArray());

afterEach(() => {
  vi.restoreAllMocks();
});

describe("billed spend and thresholds", () => {
  it("fires the 80% alert once for $41 of $50, one delivery per channel", async () => {
    const orgId = newOrg();
    await spend(orgId, "user_ada", turn(30 * USD, "api_key"), turn(11 * USD, "api_key"));
    const made = await budget(orgId, { channels: [{ kind: "webhook", url: HOOK }, { kind: "slack", url: SLACK }] });
    const sent = hooks();

    expect(await storeOf(orgId).runBudgets(orgId, NOW)).toEqual({ queued: 2, sent: 2, failed: 0 });
    expect(await rows(orgId, "SELECT threshold FROM budget_alerts ORDER BY threshold")).toEqual([{ threshold: 50 }, { threshold: 80 }]);
    const deliveries = await rows(orgId, "SELECT kind, threshold, status, attempts FROM budget_deliveries ORDER BY kind");
    expect(deliveries).toEqual([
      { kind: "slack", threshold: 80, status: "delivered", attempts: 1 },
      { kind: "webhook", threshold: 80, status: "delivered", attempts: 1 },
    ]);
    expect(sent.map((item) => item.url).toSorted()).toEqual([HOOK, SLACK]);

    const hook = sent.find((item) => item.url === HOOK) as Sent;
    expect(hook.headers.get("bridge-event")).toBe("budget.threshold_crossed");
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(hook.headers.get("bridge-signature") ?? "") ?? [];
    const secret = made.signing_secrets[0]?.secret as string;
    expect(v1).toBe(await signatureOf(secret, Number(t), hook.body));
    expect(JSON.parse(hook.body)).toMatchObject({
      type: "budget.threshold_crossed",
      threshold: 80,
      percent: 82,
      spent: { api_key_microusd: 41 * USD, seats_microusd: 0, total_microusd: 41 * USD },
      unpriced_turns: 0,
      budget: { target_kind: "person", target_id: "user_ada", month_microusd: 50 * USD },
    });
    const slack = JSON.parse((sent.find((item) => item.url === SLACK) as Sent).body) as { text: string };
    expect(slack.text).toContain("has used 82% of the agent budget");
    expect(slack.text).toContain("$41.00 of $50.00");

    // The same spend an hour later fires nothing more.
    expect(await storeOf(orgId).runBudgets(orgId, NOW + 3_600_000)).toEqual({ queued: 0, sent: 0, failed: 0 });
    expect(sent).toHaveLength(2);
    // 50% was reached, 80% was sent.
    const listed = (await storeOf(orgId).budgetList(orgId, NOW, { org: true, teams: null, people: null })) as BudgetStatus[];
    expect(listed[0]).toMatchObject({ fired: [50, 80], sent: [80] });
  });

  it("adds each turn's own price: $7 estimated and $4 reported are $11, and a turn with both counts its reported price", async () => {
    const orgId = newOrg();
    await spend(orgId, "user_ada", priced({ estimated_microusd: 7 * USD }));
    const made = await budget(orgId, { month_microusd: 10 * USD, channels: [{ kind: "webhook", url: HOOK }] });
    const sent = hooks();
    await storeOf(orgId).runBudgets(orgId, NOW);
    await spend(orgId, "user_ada", priced({ reported_microusd: 4 * USD }));
    await spend(orgId, "user_ada", priced({ reported_microusd: 3 * USD, estimated_microusd: 5 * USD }));
    // One rollup row holds all three turns.
    expect(await rows(orgId, "SELECT COUNT(*) AS n FROM rollup_daily")).toEqual([{ n: 1 }]);

    const [listed] = (await storeOf(orgId).budgetList(orgId, NOW, { org: true, teams: null, people: null })) as BudgetStatus[];
    expect(listed?.spent).toMatchObject({ api_key_microusd: 14 * USD, total_microusd: 14 * USD });
    expect(listed?.percent).toBe(140);
    expect(listed?.days.at(-1)).toEqual({ day: TODAY, total_microusd: 14 * USD });
    expect(listed?.forecast_microusd).toBeGreaterThanOrEqual(14 * USD);
    expect(await storeOf(orgId).coveringBudgets(orgId, "user_ada", NOW, { teams: true, org: true })).toMatchObject([
      { budget_id: made.budget.budget_id, percent: 140 },
    ]);
    expect(await storeOf(orgId).runBudgets(orgId, NOW)).toMatchObject({ queued: 1, sent: 1 });
    expect((JSON.parse(sent.at(-1)?.body ?? "{}") as { threshold: number; spent: unknown }).threshold).toBe(100);
  });

  it("fills each turn's price into the rollup of a store from before, once", async () => {
    const orgId = newOrg();
    await spend(orgId, "user_ada", priced({ estimated_microusd: 7 * USD }), priced({ reported_microusd: 4 * USD }));
    await spend(orgId, "user_ben", priced({ estimated_microusd: 2 * USD }));
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry, state) => {
      const sql = state.storage.sql;
      sql.exec("ALTER TABLE rollup_daily DROP COLUMN cost_microusd");
      // A row whose events are gone keeps its old figure.
      sql.exec("DELETE FROM events WHERE person_id = 'user_ben'");
      state.storage.kv.delete("rollup_cost_v1");
      (instance as unknown as { fillRollupCost(): void }).fillRollupCost();
    });
    expect(await rows(orgId, "SELECT person_id, cost_microusd FROM rollup_daily ORDER BY person_id")).toEqual([
      { person_id: "user_ada", cost_microusd: 11 * USD },
      { person_id: "user_ben", cost_microusd: 2 * USD },
    ]);
    await spend(orgId, "user_ada", priced({ reported_microusd: 1 * USD }));
    expect(await rows(orgId, "SELECT cost_microusd FROM rollup_daily WHERE person_id = 'user_ada'")).toEqual([{ cost_microusd: 12 * USD }]);
  });

  it("never counts subscription usage: $500 of it fires nothing", async () => {
    const orgId = newOrg();
    await spend(orgId, "user_ada", turn(500 * USD, "subscription"));
    await budget(orgId, { channels: [{ kind: "webhook", url: HOOK }] });
    const sent = hooks();
    expect(await storeOf(orgId).runBudgets(orgId, NOW)).toEqual({ queued: 0, sent: 0, failed: 0 });
    expect(await rows(orgId, "SELECT * FROM budget_alerts")).toEqual([]);
    expect(sent).toEqual([]);
    const [status] = (await storeOf(orgId).budgetList(orgId, NOW, { org: true, teams: null, people: null })) as { spent: unknown; percent: number }[];
    expect(status?.spent).toEqual({ api_key_microusd: 0, seats_microusd: 0, total_microusd: 0, unpriced_turns: 0 });
  });

  it("counts other people's spend only in the org budget, and says how many turns had no price", async () => {
    const orgId = newOrg();
    await spend(orgId, "user_ada", turn(10 * USD, "api_key"), turn(0, "api_key", undefined, false));
    await spend(orgId, "user_ben", turn(20 * USD, "api_key"));
    await budget(orgId, {});
    await budget(orgId, { target_kind: "org", target_id: orgId, month_microusd: 100 * USD });
    const list = (await storeOf(orgId).budgetList(orgId, NOW, { org: true, teams: null, people: null })) as {
      target_kind: string;
      spent: { total_microusd: number; unpriced_turns: number };
      percent: number;
    }[];
    const byKind = Object.fromEntries(list.map((item) => [item.target_kind, item]));
    expect(byKind.person?.spent).toMatchObject({ total_microusd: 10 * USD, unpriced_turns: 1 });
    expect(byKind.org?.spent).toMatchObject({ total_microusd: 30 * USD, unpriced_turns: 1 });
    expect(byKind.org?.percent).toBe(30);
  });

  it("prorates the person's seats into spend and the forecast", async () => {
    const orgId = newOrg();
    const store = storeOf(orgId);
    const opened = await store.openSeats(
      orgId,
      [
        {
          person_id: "user_ada",
          harness: "claude",
          plan: "max20x",
          plan_label: null,
          monthly_microusd: 200 * USD,
          billing_source: "company_card",
          payment_ref: null,
          started_on: MONTH_START,
          approved_by: null,
          note: null,
        },
      ],
      new Date(NOW).toISOString(),
    );
    expect(opened).toHaveProperty("seats");
    await spend(orgId, "user_ada", turn(7 * USD, "api_key"));
    await budget(orgId, { month_microusd: 1000 * USD });
    const [status] = (await store.budgetList(orgId, NOW, { org: true, teams: null, people: null })) as {
      spent: { seats_microusd: number; api_key_microusd: number; total_microusd: number };
      forecast_microusd: number;
      days: { day: string; total_microusd: number }[];
    }[];
    const seat = { started_on: MONTH_START, ended_on: null, monthly_microusd: 200 * USD };
    expect(status?.spent.seats_microusd).toBe(seatCostIn(seat, MONTH_START, TODAY, TODAY));
    expect(status?.spent.api_key_microusd).toBe(7 * USD);
    expect(status?.days.at(-1)).toEqual({ day: TODAY, total_microusd: status?.spent.total_microusd });
    expect(status?.days[0]?.day).toBe(MONTH_START);
    // The whole month of the seat, plus a week's pace of $1 a day for each day left.
    const daysInMonth = Number(new Date(Date.UTC(Number(TODAY.slice(0, 4)), Number(TODAY.slice(5, 7)), 0)).getUTCDate());
    const left = daysInMonth - Number(TODAY.slice(8, 10));
    expect(status?.forecast_microusd).toBe(200 * USD + 7 * USD + Math.round(USD * left));
  });

  it("fires again in a new month", async () => {
    const orgId = newOrg();
    await spend(orgId, "user_ada", turn(41 * USD, "api_key"), turn(45 * USD, "api_key", new Date(NEXT_MONTH - 3_600_000).toISOString()));
    await budget(orgId, { channels: [{ kind: "webhook", url: HOOK }] });
    const sent = hooks();
    await storeOf(orgId).runBudgets(orgId, NOW);
    expect(await storeOf(orgId).runBudgets(orgId, NEXT_MONTH)).toEqual({ queued: 1, sent: 1, failed: 0 });
    expect(sent.map((item) => (JSON.parse(item.body) as { month: string; threshold: number }).threshold)).toEqual([80, 80]);
    expect((JSON.parse(sent[1]?.body ?? "{}") as { month: string }).month).toBe(new Date(NEXT_MONTH).toISOString().slice(0, 7));
  });

  it("alerts on spend in a month's last hour at the next month's first run, once, under that month", async () => {
    const orgId = newOrg();
    const lastHour = Date.UTC(new Date(NOW).getUTCFullYear(), new Date(NOW).getUTCMonth() + 1, 1) - 3_600_000;
    await budget(orgId, { channels: [{ kind: "webhook", url: HOOK }] });
    const sent = hooks();
    const store = storeOf(orgId);
    expect(await store.runBudgets(orgId, lastHour)).toMatchObject({ queued: 0 });
    await spend(orgId, "user_ada", turn(41 * USD, "api_key", new Date(lastHour + 30 * 60_000).toISOString()));
    const midnight = lastHour + 3_600_000;
    expect(await store.runBudgets(orgId, midnight)).toEqual({ queued: 1, sent: 1, failed: 0 });
    const month = TODAY.slice(0, 7);
    expect(await rows(orgId, "SELECT month, threshold FROM budget_alerts ORDER BY threshold")).toEqual([
      { month, threshold: 50 },
      { month, threshold: 80 },
    ]);
    expect(JSON.parse(sent[0]?.body ?? "{}")).toMatchObject({ month, threshold: 80, percent: 82 });
    // A retry of the same run, and the next hour's, send nothing more.
    expect(await store.runBudgets(orgId, midnight)).toMatchObject({ queued: 0 });
    expect(await store.runBudgets(orgId, midnight + 3_600_000)).toMatchObject({ queued: 0 });
    expect(sent).toHaveLength(1);
  });

  it("never judges a budget on the month before it was made", async () => {
    const orgId = newOrg();
    const lastHour = Date.UTC(new Date(NOW).getUTCFullYear(), new Date(NOW).getUTCMonth() + 1, 1) - 3_600_000;
    const store = storeOf(orgId);
    await spend(orgId, "user_ada", turn(41 * USD, "api_key", new Date(lastHour + 30 * 60_000).toISOString()));
    await budget(orgId, { target_id: "user_ben" });
    expect(await store.runBudgets(orgId, lastHour)).toMatchObject({ queued: 0 });
    const made = await store.createBudget(
      orgId,
      { target_kind: "person", target_id: "user_ada", month_microusd: 50 * USD, thresholds: [50, 80, 100], channels: [] },
      "user_admin",
      lastHour + 70 * 60_000,
    );
    expect(made).toHaveProperty("budget");
    expect(await store.runBudgets(orgId, lastHour + 71 * 60_000)).toMatchObject({ queued: 0 });
    expect(await rows(orgId, "SELECT threshold FROM budget_alerts")).toEqual([]);
  });

  it("alerts on a store's first budget, made in its month's last minute, with no run before", async () => {
    const orgId = newOrg();
    const midnight = Date.UTC(new Date(NOW).getUTCFullYear(), new Date(NOW).getUTCMonth() + 1, 1);
    const store = storeOf(orgId);
    const made = await store.createBudget(
      orgId,
      { target_kind: "person", target_id: "user_ada", month_microusd: 50 * USD, thresholds: [50, 80, 100], channels: [{ kind: "webhook", url: HOOK }] },
      "user_admin",
      midnight - 30_000,
    );
    expect(made).toHaveProperty("budget");
    await spend(orgId, "user_ada", turn(41 * USD, "api_key", new Date(midnight - 15_000).toISOString()));
    const sent = hooks();
    expect(await store.runBudgets(orgId, midnight + 30_000)).toEqual({ queued: 1, sent: 1, failed: 0 });
    expect(JSON.parse(sent[0]?.body ?? "{}")).toMatchObject({ month: TODAY.slice(0, 7), threshold: 80, percent: 82 });
    expect(await store.runBudgets(orgId, midnight + 3_600_000)).toMatchObject({ queued: 0 });
    expect(sent).toHaveLength(1);
  });

  it("lets a threshold fire again after the amount goes up, and not before", async () => {
    const orgId = newOrg();
    await spend(orgId, "user_ada", turn(41 * USD, "api_key"));
    const made = await budget(orgId, { channels: [{ kind: "webhook", url: HOOK }] });
    const sent = hooks();
    const store = storeOf(orgId);
    await store.runBudgets(orgId, NOW);
    await store.updateBudget(orgId, made.budget.budget_id, { month_microusd: 100 * USD }, NOW);
    expect(await rows(orgId, "SELECT threshold FROM budget_alerts")).toEqual([]);
    expect(await store.runBudgets(orgId, NOW)).toMatchObject({ queued: 0 });
    await store.updateBudget(orgId, made.budget.budget_id, { month_microusd: 50 * USD }, NOW);
    expect(await store.runBudgets(orgId, NOW)).toMatchObject({ queued: 1, sent: 1 });
    expect(sent).toHaveLength(2);
  });
});

describe("deliveries", () => {
  it("says sent only for the crossing that stands: not after a reset, not when the new crossing's webhook fails", async () => {
    const orgId = newOrg();
    await spend(orgId, "user_ada", turn(41 * USD, "api_key"));
    const made = await budget(orgId, { channels: [{ kind: "webhook", url: HOOK }] });
    let status = 200;
    hooks(() => status);
    const store = storeOf(orgId);
    const listed = async () => ((await store.budgetList(orgId, NOW, { org: true, teams: null, people: null })) as BudgetStatus[])[0];
    await store.runBudgets(orgId, NOW);
    expect(await listed()).toMatchObject({ fired: [50, 80], sent: [80] });
    await store.updateBudget(orgId, made.budget.budget_id, { month_microusd: 100 * USD }, NOW + 1000);
    expect(await listed()).toMatchObject({ percent: 41, fired: [], sent: [] });
    await spend(orgId, "user_ada", turn(41 * USD, "api_key"));
    status = 500;
    expect(await store.runBudgets(orgId, NOW + 2000)).toMatchObject({ queued: 1, sent: 0, failed: 1 });
    expect(await listed()).toMatchObject({ percent: 82, fired: [50, 80], sent: [] });
    // The first crossing's delivery is kept.
    expect(await rows(orgId, "SELECT threshold, status FROM budget_deliveries ORDER BY created_at")).toEqual([
      { threshold: 80, status: "delivered" },
      { threshold: 80, status: "pending" },
    ]);
  });

  it("retries a failing webhook with backoff and records the failure on the budget", async () => {
    const orgId = newOrg();
    await spend(orgId, "user_ada", turn(41 * USD, "api_key"));
    const made = await budget(orgId, { channels: [{ kind: "webhook", url: HOOK }] });
    const sent = hooks(() => 500);
    const store = storeOf(orgId);

    expect(await store.runBudgets(orgId, NOW)).toEqual({ queued: 1, sent: 0, failed: 1 });
    let [delivery] = await rows(orgId, "SELECT status, attempts, next_at, last_error FROM budget_deliveries");
    expect(delivery).toEqual({ status: "pending", attempts: 1, next_at: NOW + 60_000, last_error: "The webhook answered 500." });
    const listed = (await store.budgetList(orgId, NOW, { org: true, teams: null, people: null })) as { last_failure: unknown }[];
    expect(listed[0]?.last_failure).toEqual({
      at: new Date(NOW).toISOString(),
      channel_id: made.budget.channels[0]?.channel_id,
      kind: "webhook",
      error: "The webhook answered 500.",
    });

    // Not before its wait is over.
    await store.runBudgets(orgId, NOW + 30_000);
    expect(sent).toHaveLength(1);
    let at = NOW;
    for (const wait of [1, 4, 16, 64, 256]) {
      at += wait * 60_000;
      await store.runBudgets(orgId, at);
    }
    expect(sent).toHaveLength(6);
    [delivery] = await rows(orgId, "SELECT status, attempts FROM budget_deliveries");
    expect(delivery).toEqual({ status: "failed", attempts: 6 });
    await store.runBudgets(orgId, at + 24 * 3_600_000);
    expect(sent).toHaveLength(6);
  });

  it("clears the budget's last failure when a later delivery goes", async () => {
    const orgId = newOrg();
    await spend(orgId, "user_ada", turn(41 * USD, "api_key"));
    await budget(orgId, { channels: [{ kind: "webhook", url: HOOK }] });
    hooks((_url, n) => (n === 1 ? 503 : 200));
    const store = storeOf(orgId);
    await store.runBudgets(orgId, NOW);
    await store.runBudgets(orgId, NOW + 60_000);
    expect(await rows(orgId, "SELECT status FROM budget_deliveries")).toEqual([{ status: "delivered" }]);
    expect(await rows(orgId, "SELECT last_failure_at, last_failure_error FROM budgets")).toEqual([{ last_failure_at: null, last_failure_error: null }]);
  });

  it("drops a removed channel's waiting delivery and an archived budget's", async () => {
    const orgId = newOrg();
    await spend(orgId, "user_ada", turn(41 * USD, "api_key"));
    const made = await budget(orgId, { channels: [{ kind: "webhook", url: HOOK }, { kind: "slack", url: SLACK }] });
    const sent = hooks(() => 500);
    const store = storeOf(orgId);
    await store.runBudgets(orgId, NOW);
    const slack = made.budget.channels.find((channel) => channel.kind === "slack")?.channel_id as string;
    await store.updateBudget(orgId, made.budget.budget_id, { channels: [{ channel_id: slack }] }, NOW);
    expect(await rows(orgId, "SELECT kind, status FROM budget_deliveries ORDER BY kind")).toEqual([
      { kind: "slack", status: "pending" },
      { kind: "webhook", status: "dropped" },
    ]);
    await store.archiveBudget(orgId, made.budget.budget_id, NOW);
    expect(await rows(orgId, "SELECT status FROM budget_deliveries WHERE kind = 'slack'")).toEqual([{ status: "dropped" }]);
    await store.runBudgets(orgId, NOW + 3_600_000);
    expect(sent).toHaveLength(2);
  });

  it("sends nothing more once the budget is archived mid-run, and a failure in flight stays dropped", async () => {
    const orgId = newOrg();
    await spend(orgId, "user_ada", turn(41 * USD, "api_key"));
    const made = await budget(orgId, { channels: [{ kind: "webhook", url: HOOK }, { kind: "slack", url: SLACK }] });
    const { urls, release } = heldHooks(500);
    const store = storeOf(orgId);
    const run = store.runBudgets(orgId, NOW);
    await vi.waitFor(() => expect(urls).toHaveLength(1));
    await store.archiveBudget(orgId, made.budget.budget_id, NOW);
    release();
    expect(await run).toEqual({ queued: 2, sent: 0, failed: 1 });
    expect(urls).toHaveLength(1);
    expect(await rows(orgId, "SELECT status FROM budget_deliveries")).toEqual([{ status: "dropped" }, { status: "dropped" }]);
    expect(await rows(orgId, "SELECT last_failure_error FROM budgets")).toEqual([{ last_failure_error: null }]);
    await store.runBudgets(orgId, NOW + 3_600_000);
    expect(urls).toHaveLength(1);
  });

  it("never sends to a channel removed mid-run, and records the one in flight as delivered", async () => {
    const orgId = newOrg();
    await spend(orgId, "user_ada", turn(41 * USD, "api_key"));
    const made = await budget(orgId, { channels: [{ kind: "webhook", url: HOOK }, { kind: "slack", url: SLACK }] });
    const { urls, release } = heldHooks(200);
    const store = storeOf(orgId);
    const run = store.runBudgets(orgId, NOW);
    await vi.waitFor(() => expect(urls).toHaveLength(1));
    const inFlight = urls[0] === HOOK ? "webhook" : "slack";
    const kept = made.budget.channels.find((channel) => channel.kind === inFlight)?.channel_id as string;
    await store.updateBudget(orgId, made.budget.budget_id, { channels: [{ channel_id: kept }] }, NOW);
    release();
    expect(await run).toEqual({ queued: 2, sent: 1, failed: 0 });
    expect(urls).toHaveLength(1);
    expect(await rows(orgId, "SELECT kind, status FROM budget_deliveries ORDER BY status")).toEqual([
      { kind: inFlight, status: "delivered" },
      { kind: inFlight === "webhook" ? "slack" : "webhook", status: "dropped" },
    ]);
  });

  it("fails an email alert with 'Email is not set up' when the binding is missing", async () => {
    const orgId = newOrg();
    await spend(orgId, "user_ada", turn(41 * USD, "api_key"));
    await budget(orgId, { channels: [{ kind: "email", people: ["user_ada"] }] });
    expect(await storeOf(orgId).runBudgets(orgId, NOW)).toEqual({ queued: 1, sent: 0, failed: 1 });
    expect(await rows(orgId, "SELECT last_failure_error FROM budgets")).toEqual([{ last_failure_error: "Email is not set up." }]);
    const listed = (await storeOf(orgId).budgetList(orgId, NOW, { org: true, teams: null, people: null })) as BudgetStatus[];
    expect(listed[0]).toMatchObject({ fired: [50, 80], sent: [] });
  });

  it("emails only the channel's people who are members, when email is set up", async () => {
    const orgId = newOrg();
    await spend(orgId, "user_ada", turn(41 * USD, "api_key"));
    await budget(orgId, { channels: [{ kind: "email", people: ["user_ada"] }] });
    const mail: { to: string; subject: string }[] = [];
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry) => {
      const sender: EmailSender = {
        send: async (message) => {
          mail.push({ to: message.to, subject: message.subject });
          return {};
        },
      };
      Object.assign(instance, { mailer: () => ({ sender, from: "alerts@bridge.test" }) });
    });
    // user_ada is not in the directory as a member of this org: nobody to send to.
    expect(await storeOf(orgId).runBudgets(orgId, NOW)).toEqual({ queued: 1, sent: 0, failed: 1 });
    expect(mail).toEqual([]);
    expect(await rows(orgId, "SELECT last_failure_error FROM budgets")).toEqual([
      { last_failure_error: "No one on this channel has an email address in the organization." },
    ]);
  });
});

describe("alarm and secrets", () => {
  it("wakes within a minute of a new budget, then hourly, and not at all with nothing to do", async () => {
    const orgId = newOrg();
    const made = await budget(orgId, {});
    const alarmOf = () => runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => state.storage.getAlarm());
    expect(await alarmOf()).toBeLessThanOrEqual(NOW + 60_000);
    await storeOf(orgId).runBudgets(orgId, NOW);
    expect(await alarmOf()).toBe(nextHour(NOW));
    await storeOf(orgId).archiveBudget(orgId, made.budget.budget_id, NOW);
    await storeOf(orgId).runBudgets(orgId, NOW);
    expect(await alarmOf()).toBeNull();
  });

  it("checks again within a minute when a budget changes while a run reads the directory", async () => {
    const orgId = newOrg();
    await spend(orgId, "user_ada", turn(41 * USD, "api_key"));
    const made = await budget(orgId, { channels: [{ kind: "webhook", url: HOOK }] });
    const store = storeOf(orgId);
    const gate: { open?: () => void; reading: boolean } = { reading: false };
    const held = new Promise<void>((done) => {
      gate.open = done;
    });
    await runInDurableObject(store, (instance: OrgTelemetry) => {
      const target = instance as unknown as { targetName: (...args: unknown[]) => Promise<string> };
      const original = target.targetName.bind(instance);
      target.targetName = async (...args) => {
        gate.reading = true;
        await held;
        return original(...args);
      };
    });
    const sent = hooks();
    const at = NOW + 60_000;
    const run = store.runBudgets(orgId, at);
    await vi.waitFor(() => expect(gate.reading).toBe(true));
    // The run read $41 of $50; the amount changes before it records anything.
    await store.updateBudget(orgId, made.budget.budget_id, { month_microusd: 45 * USD }, at);
    gate.open?.();
    expect(await run).toEqual({ queued: 0, sent: 0, failed: 0 });
    const alarm = await runInDurableObject(store, (_instance: OrgTelemetry, state) => state.storage.getAlarm());
    expect(alarm).toBeLessThanOrEqual(at + 60_000);
    expect(await store.runBudgets(orgId, at + 60_000)).toEqual({ queued: 1, sent: 1, failed: 0 });
    expect(JSON.parse(sent[0]?.body ?? "{}")).toMatchObject({ threshold: 80, percent: 91 });
  });

  it("puts the check deadline back when a run throws", async () => {
    const orgId = newOrg();
    await budget(orgId, {});
    const store = storeOf(orgId);
    const deadline = () => runInDurableObject(store, (_instance: OrgTelemetry, state) => state.storage.kv.get<number>("budget_check_at"));
    expect(await deadline()).toBe(NOW + 60_000);
    const thrown = await runInDurableObject(store, async (instance: OrgTelemetry) => {
      (instance as unknown as { evaluateBudgets: () => Promise<number> }).evaluateBudgets = () => Promise.reject(new Error("read failed"));
      return instance.runBudgets(orgId, NOW + 60_000).then(
        () => null,
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
    });
    expect(thrown).toBe("read failed");
    expect(await deadline()).toBe(NOW + 60_000);
  });

  it("wakes for a delivery waiting to retry before the next hour", async () => {
    const orgId = newOrg();
    await spend(orgId, "user_ada", turn(41 * USD, "api_key"));
    await budget(orgId, { channels: [{ kind: "webhook", url: HOOK }] });
    hooks(() => 500);
    await storeOf(orgId).runBudgets(orgId, NOW);
    const alarm = await runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => state.storage.getAlarm());
    expect(alarm).toBe(Math.min(NOW + 60_000, nextHour(NOW)));
  });

  it("keeps URLs and secrets sealed at rest and out of every answer", async () => {
    const orgId = newOrg();
    const made = await budget(orgId, { channels: [{ kind: "webhook", url: HOOK }, { kind: "slack", url: SLACK }] });
    const secret = made.signing_secrets[0]?.secret as string;
    expect(secret).toMatch(/^whsec_/);
    const answer = JSON.stringify(made.budget);
    for (const hidden of [HOOK, SLACK, "slacksecret", "budget-hook", secret]) expect(answer).not.toContain(hidden);
    expect(made.budget.channels.map((channel) => ("hint" in channel ? channel.hint : null))).toEqual(["hooks.example.com/…9f2c", "hooks.slack.com/…tXYZ"]);
    const [stored] = (await rows(orgId, "SELECT channels FROM budgets")) as { channels: string }[];
    for (const hidden of [HOOK, SLACK, "slacksecret", secret]) expect(stored?.channels).not.toContain(hidden);
    const listed = JSON.stringify(await storeOf(orgId).budgetList(orgId, NOW, { org: true, teams: null, people: null }));
    for (const hidden of [HOOK, SLACK, "slacksecret", secret, "url_sealed", "secret_sealed"]) expect(listed).not.toContain(hidden);
  });

  it("refuses Slack and webhook channels when the wrapping secret is unset, and still takes email", async () => {
    const orgId = newOrg();
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry) => {
      const own = (instance as unknown as { env: typeof env }).env;
      Object.assign(instance, { env: { ...own, TELEMETRY_CONTENT_KEY: undefined } });
    });
    const store = storeOf(orgId);
    const input = { target_kind: "person" as const, target_id: "user_ada", month_microusd: USD, thresholds: [80] };
    expect(await store.createBudget(orgId, { ...input, channels: [{ kind: "slack", url: SLACK }] }, "user_admin", NOW)).toBe("secrets_unavailable");
    expect(await store.createBudget(orgId, { ...input, channels: [{ kind: "webhook", url: HOOK }] }, "user_admin", NOW)).toBe("secrets_unavailable");
    expect(await store.createBudget(orgId, { ...input, channels: [{ kind: "email", people: ["user_ada"] }] }, "user_admin", NOW)).toHaveProperty("budget");
  });

  it("refuses a second active budget for the same target", async () => {
    const orgId = newOrg();
    await budget(orgId, {});
    expect(
      await storeOf(orgId).createBudget(
        orgId,
        { target_kind: "person", target_id: "user_ada", month_microusd: USD, thresholds: [80], channels: [] },
        "user_admin",
        NOW,
      ),
    ).toBe("budget_exists");
  });
});
