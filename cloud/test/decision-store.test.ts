// The plan decision queue (#1435) in the org store, with a fake clock: what a
// rule run adds, updates and expires, what it leaves alone, requests, and
// approvals that change the seat ledger in one transaction or not at all.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { nextHour } from "../src/budgets";
import { nextLocalRun } from "../src/decision-rules";
import type { DecisionApproval, DecisionView, IngestSource, OrgTelemetry, TelemetryEvent } from "../src/org-telemetry";
import type { RunReport } from "../src/decision-store";
import type { Seat, SeatInput } from "../src/seat-cost";

const USD = 1_000_000;
const DAY = 86_400_000;
let orgs = 0;
const newOrg = () => `org_${(orgs += 1).toString(16).padStart(28, "0")}dec1`;
const storeOf = (orgId: string) => env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(orgId));
let events = 0;
const eventId = () => `00000000-0000-7000-8dec-${(events += 1).toString(16).padStart(12, "0")}`;

const NOW = Date.now();
const TODAY = new Date(NOW).toISOString().slice(0, 10);
const dayAgo = (n: number) => new Date(NOW - n * DAY).toISOString().slice(0, 10);
/** A moment `n` days ago: noon that day, or a minute ago for today. */
const ago = (n: number) => (n === 0 ? new Date(NOW - 60_000).toISOString() : `${dayAgo(n)}T12:00:00.000Z`);

const source = (orgId: string, personId: string): IngestSource => ({ orgId, personId, deviceId: "device_mac_01", teamIds: [], level: 1 });

function turnOn(daysAgo: number, harness = "claude"): TelemetryEvent {
  return { event_id: eventId(), kind: "turn.usage", at: ago(daysAgo), session_id: "session_1", harness, model: "opus", tokens: { output: 10 } };
}

function weekly(daysAgo: number, percent: number, harness = "claude"): TelemetryEvent {
  return { event_id: eventId(), kind: "quota.reading", at: ago(daysAgo), harness, quota: { window: "7d", used_percent: percent, plan: "max" } };
}

async function send(orgId: string, personId: string, list: TelemetryEvent[]) {
  expect(await storeOf(orgId).ingest(source(orgId, personId), list)).toMatchObject({ accepted: list.length });
}

const seatInput = (over: Partial<SeatInput>): SeatInput => ({
  person_id: "user_ada",
  harness: "claude",
  plan: "max5x",
  plan_label: null,
  monthly_microusd: 100 * USD,
  billing_source: "company_card",
  payment_ref: null,
  started_on: dayAgo(90),
  approved_by: null,
  note: null,
  ...over,
});

/** What a store method answers for its own organization, typed as the store declares it. */
const answer = async <T>(pending: Promise<unknown>): Promise<T> => (await pending) as T;

/** The value, or a failed test when there is none. */
function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected a value");
  return value;
}

async function openSeat(orgId: string, over: Partial<SeatInput>): Promise<Seat> {
  const result = await answer<{ seats: Seat[] } | { clashes: number[] }>(storeOf(orgId).openSeats(orgId, [seatInput(over)], new Date(NOW).toISOString()));
  if (!("seats" in result)) throw new Error(`seat refused: ${JSON.stringify(result)}`);
  return must(result.seats[0]);
}

const run = (orgId: string, dryRun = false, at = NOW) => answer<RunReport>(storeOf(orgId).runDecisions(orgId, at, dryRun));

const queue = (orgId: string, status: "open" | "history" = "open") =>
  answer<{ decisions: DecisionView[]; last_run: RunReport | null }>(storeOf(orgId).decisionList(orgId, status));

type Approved = { decision: DecisionView; ended: Seat | null; seat: Seat | null };
const approve = (orgId: string, decisionId: string, approval: DecisionApproval, comment: string | null = null) =>
  answer<Approved | string>(storeOf(orgId).approveDecision(orgId, decisionId, approval, "user_admin", comment, NOW));

const upgrade = (on = TODAY): DecisionApproval => ({
  kind: "change",
  on,
  change: { plan: "max5x", plan_label: null, monthly_microusd: 100 * USD, billing_source: "company_card", payment_ref: null, approved_by: "Ada Admin", note: null },
});

const ask = (orgId: string, over: Partial<Parameters<OrgTelemetry["requestDecision"]>[1]>) =>
  answer<DecisionView | string>(
    storeOf(orgId).requestDecision(
      orgId,
      { person_id: "user_hal", kind: "new_seat", harness: "claude", seat_id: null, plan: "pro", plan_label: null, reason: "Joining the agent team", ...over },
      NOW,
    ),
  );

const nextAt = (orgId: string) => runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => state.storage.kv.get<number>("decisions_next_at"));

const days = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

/**
 * Bob on Pro, busy, at the weekly limit 3 of 4 weeks; Ada on Max 5x, idle for
 * 40 days; Cy on Pro, never seen; Dee on Pro since 10 days ago; Fay on a Codex
 * seat nobody has used for 10 days; Gus on Max 5x since 5 days ago.
 */
async function world() {
  const orgId = newOrg();
  await send(orgId, "user_bob", [...days(0, 21).map((n) => turnOn(n)), weekly(1, 95), weekly(8, 91), weekly(15, 60), weekly(22, 100)]);
  await send(orgId, "user_ada", [turnOn(45), turnOn(50)]);
  await send(orgId, "user_dee", [turnOn(2)]);
  await send(orgId, "user_fay", [turnOn(10, "codex"), turnOn(12, "codex")]);
  await send(orgId, "user_gus", [turnOn(1)]);
  const bob = await openSeat(orgId, { person_id: "user_bob", plan: "pro", monthly_microusd: 20 * USD });
  const ada = await openSeat(orgId, { person_id: "user_ada" });
  const cy = await openSeat(orgId, { person_id: "user_cy", plan: "pro", monthly_microusd: 20 * USD });
  const dee = await openSeat(orgId, { person_id: "user_dee", plan: "pro", monthly_microusd: 20 * USD, started_on: dayAgo(10) });
  const fay = await openSeat(orgId, { person_id: "user_fay", harness: "codex", plan: "chatgpt_plus", monthly_microusd: 20 * USD });
  // A Max 5x seat elsewhere sets the price an upgrade suggests.
  await openSeat(orgId, { person_id: "user_gus", plan: "max5x", monthly_microusd: 100 * USD, started_on: dayAgo(5) });
  return { orgId, bob, ada, cy, dee, fay };
}

const byKind = (list: { decisions: DecisionView[] }, kind: string, seatId: string | null) =>
  list.decisions.find((item) => item.kind === kind && item.seat_id === seatId);

describe("a rule run", () => {
  it("proposes, lists every skip with its reason, and keeps its report", async () => {
    const { orgId, bob, ada, cy, dee, fay } = await world();
    const report = await run(orgId);
    expect(report.proposed.map((item) => [item.kind, item.seat_id, item.plan, item.monthly_microusd, item.action])).toEqual([
      ["cancel", ada.seat_id, null, null, "create"],
      ["upgrade", bob.seat_id, "max5x", 100 * USD, "create"],
    ]);
    expect(report.skipped_counts).toEqual({ not_seen: 1, stalled: 1, cooldown: 2 });
    expect(report.skipped).toEqual(
      expect.arrayContaining([
        { seat_id: cy.seat_id, person_id: "user_cy", harness: "claude", reason: "not_seen" },
        { seat_id: dee.seat_id, person_id: "user_dee", harness: "claude", reason: "cooldown" },
        { seat_id: fay.seat_id, person_id: "user_fay", harness: "codex", reason: "stalled" },
      ]),
    );
    const list = await queue(orgId);
    expect(list.decisions).toHaveLength(2);
    expect(byKind(list, "upgrade", bob.seat_id)).toMatchObject({
      status: "pending",
      source: "rule",
      person_id: "user_bob",
      plan: "max5x",
      evidence: { peak_weeks: 3, rate_limit_days_30d: null, active_days_30d: 22 },
      reason_text: expect.stringContaining("3 of the last 4 weeks"),
      seat: { seat_id: bob.seat_id, plan: "pro" },
    });
    expect(list.last_run).toMatchObject({ created: 2, dry_run: false, today: TODAY });
  });

  it("writes nothing on a dry run", async () => {
    const { orgId } = await world();
    const report = await run(orgId, true);
    expect(report).toMatchObject({ dry_run: true, created: 2 });
    expect(await queue(orgId)).toEqual({ decisions: [], last_run: null });
  });

  it("updates instead of duplicating, expires what it no longer proposes, keeps held items and requests", async () => {
    const { orgId, bob, ada } = await world();
    const eve = await openSeat(orgId, { person_id: "user_eve" });
    await send(orgId, "user_eve", [turnOn(40)]);
    await run(orgId);
    expect((await queue(orgId)).decisions.map((item) => item.kind).toSorted()).toEqual(["cancel", "cancel", "upgrade"]);
    const request = await storeOf(orgId).requestDecision(
      orgId,
      { person_id: "user_bob", kind: "change", harness: null, seat_id: bob.seat_id, plan: "max20x", plan_label: null, reason: "Big launch" },
      NOW,
    );
    expect(request).toMatchObject({ status: "pending", source: "request", kind: "change", harness: "claude" });
    const adaCancel = must(byKind(await queue(orgId), "cancel", ada.seat_id));
    expect(await storeOf(orgId).closeDecision(orgId, adaCancel.decision_id, "held", "user_admin", null, NOW)).toMatchObject({ status: "held" });

    // Ada and Eve come back: neither cancel holds any more.
    await send(orgId, "user_ada", days(1, 5).map((n) => turnOn(n)));
    await send(orgId, "user_eve", days(1, 5).map((n) => turnOn(n)));
    const second = await run(orgId, false, NOW + 60_000);
    expect(second).toMatchObject({ created: 0, updated: 1, expired: 1 });
    const list = await queue(orgId);
    expect(byKind(list, "cancel", eve.seat_id)).toBeUndefined();
    expect(byKind(list, "cancel", ada.seat_id)).toMatchObject({ status: "held" });
    expect(byKind(list, "upgrade", bob.seat_id)).toMatchObject({ status: "pending", updated_at: new Date(NOW + 60_000).toISOString() });
    expect(list.decisions.find((item) => item.source === "request")).toMatchObject({ status: "pending", plan: "max20x", reason_text: "Big launch" });
    expect((await queue(orgId, "history")).decisions).toEqual([expect.objectContaining({ seat_id: eve.seat_id, status: "expired" })]);
  });

  it("warns when open seats reach 80% of the organization budget", async () => {
    const { orgId } = await world();
    await storeOf(orgId).createBudget(orgId, { target_kind: "org", target_id: orgId, month_microusd: 350 * USD, thresholds: [100], channels: [] }, "user_admin", NOW);
    const report = await run(orgId);
    // 20 + 100 + 20 + 20 + 20 + 100 = 280 of 350: 80%.
    expect(report.proposed.find((item) => item.kind === "budget_warning")).toMatchObject({
      seat_id: null,
      reason_text: "Open seats cost $280.00 a month, 80% of the organization's $350.00 budget.",
    });
    const warning = must(byKind(await queue(orgId), "budget_warning", null));
    const approved = await approve(orgId, warning.decision_id, { kind: "acknowledge" });
    expect(approved).toMatchObject({ decision: { status: "approved" }, ended: null, seat: null });
  });
});

describe("deciding", () => {
  it("approves an upgrade: the seat ends and its successor opens, and the next run leaves it alone", async () => {
    const { orgId, bob } = await world();
    await run(orgId);
    const item = must(byKind(await queue(orgId), "upgrade", bob.seat_id));
    const result = await approve(orgId, item.decision_id, upgrade(), "Fair");
    if (typeof result === "string") throw new Error(result);
    expect(result.ended).toMatchObject({ seat_id: bob.seat_id, ended_on: TODAY });
    expect(result.seat).toMatchObject({ person_id: "user_bob", plan: "max5x", monthly_microusd: 100 * USD, started_on: TODAY, approved_by: "Ada Admin" });
    expect(result.decision).toMatchObject({ status: "approved", decided_by: "user_admin", comment: "Fair", plan: "max5x" });
    expect(await approve(orgId, item.decision_id, upgrade())).toBe("decision_closed");
    const next = await run(orgId, true);
    expect(next.skipped).toEqual(expect.arrayContaining([expect.objectContaining({ person_id: "user_bob", reason: "cooldown" })]));
  });

  it("changes nothing when the approval fails halfway", async () => {
    const { orgId, bob } = await world();
    await run(orgId);
    const item = must(byKind(await queue(orgId), "upgrade", bob.seat_id));
    await runInDurableObject(storeOf(orgId), async (instance: OrgTelemetry) => {
      Object.assign(instance, {
        insertSeat: () => {
          throw new Error("forced failure after the old seat ended");
        },
      });
      await expect(instance.approveDecision(orgId, item.decision_id, upgrade(), "user_admin", null, NOW)).rejects.toThrow("forced failure");
    });
    const seat = await storeOf(orgId).seat(orgId, bob.seat_id);
    expect(seat).toMatchObject({ ended_on: null, plan: "pro" });
    expect(byKind(await queue(orgId), "upgrade", bob.seat_id)).toMatchObject({ status: "pending", decided_at: null });
  });

  it("ends a seat on a cancel, refuses one that ended meanwhile, and a day before it started", async () => {
    const { orgId, ada } = await world();
    await run(orgId);
    const item = must(byKind(await queue(orgId), "cancel", ada.seat_id));
    expect(await approve(orgId, item.decision_id, { kind: "end", on: dayAgo(200) })).toBe("before_start");
    await storeOf(orgId).endSeat(orgId, ada.seat_id, TODAY, new Date(NOW).toISOString());
    expect(await approve(orgId, item.decision_id, { kind: "end", on: TODAY })).toBe("seat_ended");
    expect(byKind(await queue(orgId), "cancel", ada.seat_id)).toMatchObject({ status: "pending" });
  });

  it("holds, then dismisses with a comment, and the dismissal cools the seat down", async () => {
    const { orgId, ada } = await world();
    await run(orgId);
    const item = must(byKind(await queue(orgId), "cancel", ada.seat_id));
    const store = storeOf(orgId);
    expect(await store.closeDecision(orgId, item.decision_id, "held", "user_admin", null, NOW)).toMatchObject({ status: "held" });
    expect(await store.closeDecision(orgId, item.decision_id, "held", "user_admin", null, NOW)).toBe("decision_closed");
    expect(await store.closeDecision(orgId, item.decision_id, "dismissed", "user_admin", "On leave", NOW)).toMatchObject({
      status: "dismissed",
      comment: "On leave",
      decided_by: "user_admin",
    });
    const next = await run(orgId, true);
    expect(next.proposed.find((proposal) => proposal.seat_id === ada.seat_id)).toBeUndefined();
    expect(next.skipped).toEqual(expect.arrayContaining([expect.objectContaining({ seat_id: ada.seat_id, reason: "cooldown" })]));
  });
});

describe("requests", () => {
  it("takes one open request per person and harness, and only for their own seats", async () => {
    const { orgId, bob } = await world();
    const first = await ask(orgId, {});
    expect(first).toMatchObject({ kind: "new_seat", status: "pending", harness: "claude", seat_id: null, plan: "pro" });
    expect(await ask(orgId, { plan: "max5x" })).toBe("decision_pending");
    expect(await ask(orgId, { person_id: "user_bob" })).toBe("seat_open");
    expect(await ask(orgId, { kind: "cancel", seat_id: bob.seat_id, harness: null })).toBe("not_found");
    expect(await ask(orgId, { person_id: "user_bob", kind: "cancel", seat_id: bob.seat_id, harness: null, plan: "pro" })).toMatchObject({
      kind: "cancel",
      seat_id: bob.seat_id,
      plan: null,
    });
    // A codex request is its own harness.
    expect(await ask(orgId, { harness: "codex", plan: "chatgpt_plus" })).toMatchObject({ status: "pending" });
  });

  it("lets the person withdraw their own open request, and nobody else", async () => {
    const { orgId } = await world();
    const made = (await ask(orgId, {})) as DecisionView;
    const store = storeOf(orgId);
    expect(await store.withdrawDecision(orgId, made.decision_id, "user_bob", NOW)).toBe("not_found");
    expect(await store.withdrawDecision(orgId, made.decision_id, "user_hal", NOW)).toMatchObject({ status: "withdrawn" });
    expect(await store.withdrawDecision(orgId, made.decision_id, "user_hal", NOW)).toBe("decision_closed");
    // Withdrawn frees the slot for a new one.
    expect(await ask(orgId, { plan: "max5x" })).toMatchObject({ status: "pending" });
    const mine = await answer<{ seats: Seat[]; requests: DecisionView[] }>(store.myDecisions(orgId, "user_hal"));
    expect(mine.seats).toEqual([]);
    expect(mine.requests.map((item) => `${item.status} ${item.plan}`).toSorted()).toEqual(["pending max5x", "withdrawn pro"]);
  });

  it("lists every open request however many closed ones are newer", async () => {
    const { orgId } = await world();
    const store = storeOf(orgId);
    const claude = (await ask(orgId, {})) as DecisionView;
    for (let n = 0; n < 51; n += 1) {
      const codex = (await ask(orgId, { harness: "codex", plan: "chatgpt_plus" })) as DecisionView;
      expect(await store.withdrawDecision(orgId, codex.decision_id, "user_hal", NOW)).toMatchObject({ status: "withdrawn" });
    }
    const mine = await answer<{ requests: DecisionView[] }>(store.myDecisions(orgId, "user_hal"));
    expect(mine.requests).toHaveLength(51);
    expect(mine.requests.filter((item) => item.status === "pending").map((item) => item.decision_id)).toEqual([claude.decision_id]);
    expect(mine.requests.filter((item) => item.status === "withdrawn")).toHaveLength(50);
  });

  it("opens the requested seat on approval, and refuses when one is open by then", async () => {
    const { orgId } = await world();
    const made = (await ask(orgId, {})) as DecisionView;
    const open: DecisionApproval = { kind: "open", seat: seatInput({ person_id: "user_hal", plan: "pro", monthly_microusd: 20 * USD, started_on: TODAY }) };
    const store = storeOf(orgId);
    const other = (await ask(orgId, { harness: "codex", plan: "chatgpt_plus" })) as DecisionView;
    await openSeat(orgId, { person_id: "user_hal", harness: "codex", plan: "chatgpt_plus", monthly_microusd: 20 * USD, started_on: TODAY });
    const clash: DecisionApproval = { kind: "open", seat: seatInput({ person_id: "user_hal", harness: "codex", plan: "chatgpt_plus", started_on: TODAY }) };
    expect(await approve(orgId, other.decision_id, clash)).toBe("seat_open");
    expect(await approve(orgId, made.decision_id, open)).toMatchObject({
      decision: { status: "approved", monthly_microusd: 20 * USD },
      seat: { person_id: "user_hal", harness: "claude", plan: "pro" },
    });
    expect(await store.myDecisions(orgId, "user_hal")).toMatchObject({ seats: [{ harness: "claude" }, { harness: "codex" }] });
  });
});

describe("the nightly run", () => {
  it("is set for 04:00 in the organization's time zone once a seat opens, and moves with the time zone", async () => {
    const orgId = newOrg();
    expect(await nextAt(orgId)).toBeUndefined();
    await openSeat(orgId, { person_id: "user_bob" });
    const utc = nextLocalRun(NOW, "UTC");
    expect(await nextAt(orgId)).toBe(utc);
    const alarm = await runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => state.storage.getAlarm());
    expect(alarm).toBeLessThanOrEqual(utc);
    expect(await storeOf(orgId).updateDecisionSettings(orgId, { time_zone: "Asia/Kolkata" }, NOW)).toMatchObject({ settings: { time_zone: "Asia/Kolkata" } });
    expect(await nextAt(orgId)).toBe(nextLocalRun(NOW, "Asia/Kolkata"));
    expect(await storeOf(orgId).updateDecisionSettings(orgId, { upgrade_peak_weeks: 9 }, NOW)).toEqual({ field: "upgrade_peak_weeks", reason: "a whole number from 1 to 4" });
  });

  it("never moves a new budget's first check past its minute when a seat opens or the settings change", async () => {
    const orgId = newOrg();
    const alarmOf = () => runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => state.storage.getAlarm());
    const made = await storeOf(orgId).createBudget(
      orgId,
      { target_kind: "person", target_id: "user_bob", month_microusd: 50 * USD, thresholds: [50, 80, 100], channels: [] },
      "user_admin",
      NOW,
    );
    expect(made).toHaveProperty("budget");
    expect(await alarmOf()).toBe(NOW + 60_000);
    // At most the minute: the next hour may come sooner.
    await openSeat(orgId, { person_id: "user_bob" });
    expect(await alarmOf()).toBeLessThanOrEqual(NOW + 60_000);
    await storeOf(orgId).updateDecisionSettings(orgId, { time_zone: "Asia/Tokyo" }, NOW + 10_000);
    expect(await alarmOf()).toBeLessThanOrEqual(NOW + 60_000);
    // Checked: the next alarm is the next hour or the night, whichever is first.
    await storeOf(orgId).runBudgets(orgId, NOW + 60_000);
    expect(await alarmOf()).toBe(Math.min(nextHour(NOW + 60_000), nextLocalRun(NOW + 10_000, "Asia/Tokyo")));
  });

  it("sets the nightly run for a store whose seats predate it, on start or from the alarm, with no budget", async () => {
    const orgId = newOrg();
    await openSeat(orgId, { person_id: "user_bob" });
    await runInDurableObject(storeOf(orgId), async (instance: OrgTelemetry, state) => {
      // Storage as it was before the queue: an open seat, no nightly run, no alarm.
      state.storage.kv.delete("decisions_next_at");
      await state.storage.deleteAlarm();
      await (instance as unknown as { ensureNightly(nowMs: number): Promise<void> }).ensureNightly(NOW);
      expect(state.storage.kv.get<number>("decisions_next_at")).toBe(nextLocalRun(NOW, "UTC"));
      expect(await state.storage.getAlarm()).toBe(nextLocalRun(NOW, "UTC"));

      state.storage.kv.delete("decisions_next_at");
      await state.storage.deleteAlarm();
      await instance.alarm();
      expect(state.storage.kv.get<number>("decisions_next_at")).toBeGreaterThan(Date.now());
      expect(await state.storage.getAlarm()).toBe(state.storage.kv.get<number>("decisions_next_at"));
    });
    // No open seat: nothing to schedule.
    const empty = newOrg();
    await runInDurableObject(storeOf(empty), async (instance: OrgTelemetry, state) => {
      await (instance as unknown as { ensureNightly(nowMs: number): Promise<void> }).ensureNightly(NOW);
      expect(state.storage.kv.get<number>("decisions_next_at")).toBeUndefined();
    });
  });

  it("runs from the alarm when due, keeps the report and sets the next night", async () => {
    const { orgId } = await world();
    await runInDurableObject(storeOf(orgId), async (instance: OrgTelemetry, state) => {
      state.storage.kv.put("decisions_next_at", Date.now() - 1000);
      await instance.alarm();
      expect(state.storage.kv.get<number>("decisions_next_at")).toBeGreaterThan(Date.now());
    });
    const list = await queue(orgId);
    expect(list.last_run).toMatchObject({ created: 2, dry_run: false });
    expect(list.decisions).toHaveLength(2);
  });
});
