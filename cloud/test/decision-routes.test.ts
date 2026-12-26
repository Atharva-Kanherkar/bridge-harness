// The plan decision queue (#1435) through the Worker: who reads and decides,
// who may request, what a body must hold, the 409s, and the audit rows.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import type { OrgTelemetry } from "../src/org-telemetry";
import { plansFor } from "../src/plans";
import { call, callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { join, manage, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const { person, organization } = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("kid-decisions");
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
const TODAY = () => dayAgo(0);
const as = (who: Person) => ({ token: who.token, device: who.device });

interface Decision {
  decision_id: string;
  kind: string;
  source: string;
  status: string;
  person_id: string | null;
  harness: string | null;
  seat_id: string | null;
  plan: string | null;
  plan_label: string | null;
  monthly_microusd: number | null;
  reason_text: string;
  decided_by: string | null;
  comment: string | null;
}

interface SeatBody {
  seat_id: string;
  person_id: string;
  harness: string;
  plan: string;
  monthly_microusd: number;
  billing_source: string;
  payment_ref: string | null;
  started_on: string;
  ended_on: string | null;
  approved_by: string | null;
}

interface Answer {
  decision: Decision;
  error?: string;
  detail?: string;
}

async function named(who: Person, name: string) {
  await env.DB.prepare("UPDATE persons SET email = ?2, name = ?3 WHERE id = ?1").bind(who.sub, `${name.toLowerCase()}@acme.test`, name).run();
}

/** Acme with Ada and Bo as members, an outsider org beside it. */
async function world() {
  const org = await organization();
  const ada = await person("ada");
  const bo = await person("bo");
  for (const [who, name] of [
    [ada, "Ada"],
    [bo, "Bo"],
  ] as const) {
    await join(org, who, org.ownerId);
    await manage(who, org.id);
    await named(who, name);
  }
  await named(org.owner, "Olu");
  const other = await organization();
  return { org, ada, bo, other };
}

async function openSeat(org: Org, who: Person, overrides: Record<string, unknown> = {}) {
  const opened = await callJson<{ seat: SeatBody }>(`/v1/organizations/${org.id}/seats`, {
    method: "POST",
    ...as(org.owner),
    body: { person_id: who.sub, harness: "claude", plan: "pro", monthly_microusd: 20 * USD, billing_source: "company_card", payment_ref: "PO-1", ...overrides },
  });
  expect(opened.status, JSON.stringify(opened.body)).toBe(201);
  return opened.body.seat;
}

const ask = (org: Org, who: Person, body: Record<string, unknown>) =>
  callJson<Answer>(`/v1/organizations/${org.id}/decisions/requests`, { method: "POST", ...as(who), body });

const act = (org: Org, who: Person, id: string, verb: string, body: Record<string, unknown> = {}) =>
  callJson<Answer & { ended: SeatBody | null; seat: SeatBody | null }>(`/v1/organizations/${org.id}/decisions/${id}:${verb}`, {
    method: "POST",
    ...as(who),
    body,
  });

async function queue(org: Org, status = "open", who: Person = org.owner) {
  const listed = await callJson<{ decisions: Decision[]; last_run: { dry_run: boolean; seats: number } | null; people: Record<string, { name: string | null }> }>(
    `/v1/organizations/${org.id}/decisions?status=${status}`,
    as(who),
  );
  expect(listed.status).toBe(200);
  return listed.body;
}

async function openSeats(org: Org) {
  const listed = await callJson<{ seats: SeatBody[] }>(`/v1/organizations/${org.id}/seats`, as(org.owner));
  expect(listed.status).toBe(200);
  return listed.body.seats;
}

async function audits(org: Org) {
  const { results } = await env.DB.prepare("SELECT action, actor_person_id, detail FROM audit_events WHERE org_id = ?1 AND action LIKE 'decision.%' ORDER BY at, id")
    .bind(org.id)
    .all<{ action: string; actor_person_id: string; detail: string }>();
  return results.map((row) => ({ ...row, detail: JSON.parse(row.detail) as Record<string, unknown> }));
}

describe("who reads and decides", () => {
  it("answers the admin routes for org owners and admins only, and the request routes for any member", async () => {
    const { org, ada, other } = await world();
    const asked = await ask(org, ada, { kind: "new_seat", harness: "claude", plan: "pro", reason: "Starting on the agent work" });
    expect(asked.status).toBe(201);
    const id = asked.body.decision.decision_id;
    const admin: [string, string, unknown][] = [
      ["GET", `/v1/organizations/${org.id}/decisions`, undefined],
      ["POST", `/v1/organizations/${org.id}/decisions:run?dry_run=1`, undefined],
      ["GET", `/v1/organizations/${org.id}/decisions/settings`, undefined],
      ["PUT", `/v1/organizations/${org.id}/decisions/settings`, { upgrade_cap_hits: 5 }],
      ["POST", `/v1/organizations/${org.id}/decisions/${id}:approve`, { monthly_microusd: 1, billing_source: "personal" }],
      ["POST", `/v1/organizations/${org.id}/decisions/${id}:hold`, {}],
      ["POST", `/v1/organizations/${org.id}/decisions/${id}:dismiss`, {}],
    ];
    for (const who of [org.teamAdmin, org.member, ada, other.owner, other.admin]) {
      for (const [method, path, body] of admin) {
        const response = await call(path, { method, ...as(who), body });
        expect(response.status, `${method} ${path} for ${who.sub}`).toBe(404);
      }
    }
    const memberRoutes: [string, string][] = [
      ["GET", `/v1/organizations/${org.id}/decisions/mine`],
      ["POST", `/v1/organizations/${org.id}/decisions/requests`],
      ["POST", `/v1/organizations/${org.id}/decisions/${id}:withdraw`],
    ];
    for (const [method, path] of memberRoutes) {
      const response = await call(path, { method, ...as(other.owner), body: method === "POST" ? {} : undefined });
      expect(response.status, `${method} ${path} for an outsider`).toBe(404);
    }
    expect((await queue(org, "open", org.admin)).decisions.map((item) => item.decision_id)).toEqual([id]);
    expect((await callJson(`/v1/organizations/${org.id}/decisions/mine`, as(org.member))).status).toBe(200);
    expect((await call(`/v1/organizations/${org.id}/decisions/dec_nothex:approve`, { method: "POST", ...as(org.owner), body: {} })).status).toBe(404);
    expect((await call(`/v1/organizations/${org.id}/decisions/dec_${"0".repeat(32)}:hold`, { method: "POST", ...as(org.owner), body: {} })).status).toBe(404);
    expect((await call(`/v1/organizations/${org.id}/decisions?status=all`, as(org.owner))).status).toBe(400);
    // Nothing the outsiders tried reached the queue or the ledger.
    expect((await queue(org)).decisions[0]?.status).toBe("pending");
    expect(await openSeats(org)).toEqual([]);
  });
});

describe("seat requests", () => {
  it("checks a request's body and names the field", async () => {
    const { org, ada, bo } = await world();
    const bos = await openSeat(org, bo);
    const cases: [Record<string, unknown>, number, string][] = [
      [{ kind: "upgrade", harness: "claude", plan: "pro", reason: "x" }, 400, "body.kind"],
      [{ kind: "new_seat", harness: "claude", plan: "pro" }, 400, "body.reason"],
      [{ kind: "new_seat", harness: "claude", plan: "pro", reason: "   " }, 400, "body.reason"],
      [{ kind: "new_seat", harness: "claude", plan: "pro", reason: "x".repeat(501) }, 400, "body.reason"],
      [{ kind: "new_seat", harness: "vim", plan: "pro", reason: "x" }, 400, "body.harness"],
      [{ kind: "new_seat", harness: "claude", plan: "chatgpt_pro", reason: "x" }, 400, "body.plan"],
      [{ kind: "new_seat", harness: "cursor", plan: "other", reason: "x" }, 400, "body.plan_label"],
      [{ kind: "new_seat", harness: "claude", plan: "pro", reason: "x", extra: 1 }, 400, "body"],
      [{ kind: "change", plan: "max5x", reason: "x" }, 400, "body.seat_id"],
      [{ kind: "change", seat_id: bos.seat_id, plan: "max5x", reason: "x" }, 404, ""],
      [{ kind: "cancel", seat_id: bos.seat_id, reason: "x" }, 404, ""],
    ];
    for (const [body, status, field] of cases) {
      const answer = await ask(org, ada, body);
      expect(answer.status, JSON.stringify(body)).toBe(status);
      if (status === 400) expect(answer.body.detail, JSON.stringify(body)).toMatch(new RegExp(`^${field.replace(".", "\\.")}`));
    }
    expect((await queue(org)).decisions).toEqual([]);
    const other = await ask(org, ada, { kind: "new_seat", harness: "cursor", plan: "other", plan_label: "Cursor Ultra", reason: "Tab completion" });
    expect(other.status).toBe(201);
    expect(other.body.decision).toMatchObject({ kind: "new_seat", source: "request", status: "pending", harness: "cursor", plan: "other", plan_label: "Cursor Ultra" });
  });

  it("keeps one open request per person and harness, and refuses a new seat beside an open one", async () => {
    const { org, ada, bo } = await world();
    const first = await ask(org, ada, { kind: "new_seat", harness: "claude", plan: "pro", reason: "Starting on the agent work" });
    expect(first.status).toBe(201);
    const again = await ask(org, ada, { kind: "new_seat", harness: "claude", plan: "max5x", reason: "Actually bigger" });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("decision_pending");
    // A held request still counts as open.
    expect((await act(org, org.owner, first.body.decision.decision_id, "hold")).status).toBe(200);
    expect((await ask(org, ada, { kind: "new_seat", harness: "claude", plan: "max5x", reason: "Still" })).body.error).toBe("decision_pending");
    // Another harness, or another person, is fine.
    expect((await ask(org, ada, { kind: "new_seat", harness: "codex", plan: "chatgpt_plus", reason: "For reviews" })).status).toBe(201);
    await openSeat(org, bo);
    const beside = await ask(org, bo, { kind: "new_seat", harness: "claude", plan: "max5x", reason: "More room" });
    expect(beside.status).toBe(409);
    expect(beside.body.error).toBe("seat_open");
  });

  it("lists a member's seats, requests newest first and the plans, and lets them withdraw only their own", async () => {
    const { org, ada, bo } = await world();
    const seat = await openSeat(org, ada);
    const change = await ask(org, ada, { kind: "change", seat_id: seat.seat_id, plan: "max5x", reason: "Hitting the weekly limit" });
    expect(change.status).toBe(201);
    expect(change.body.decision).toMatchObject({ kind: "change", harness: "claude", seat_id: seat.seat_id, plan: "max5x" });
    const codex = await ask(org, ada, { kind: "new_seat", harness: "codex", plan: "chatgpt_plus", reason: "For reviews" });
    const mine = await callJson<{ seats: SeatBody[]; requests: Decision[]; plans: Record<string, string[]> }>(`/v1/organizations/${org.id}/decisions/mine`, as(ada));
    expect(mine.status).toBe(200);
    expect(mine.body.seats.map((row) => row.seat_id)).toEqual([seat.seat_id]);
    expect(mine.body.requests.map((row) => row.decision_id)).toEqual([codex.body.decision.decision_id, change.body.decision.decision_id]);
    expect(mine.body.plans.claude).toEqual(plansFor("claude"));
    expect(mine.body.plans.claude).toContain("max5x");
    expect(mine.body.plans.other).toEqual(["other"]);
    const bos = await callJson<{ seats: SeatBody[]; requests: Decision[] }>(`/v1/organizations/${org.id}/decisions/mine`, as(bo));
    expect(bos.body).toMatchObject({ seats: [], requests: [] });

    const id = change.body.decision.decision_id;
    expect((await act(org, bo, id, "withdraw")).status).toBe(404);
    expect((await act(org, org.owner, id, "withdraw")).status).toBe(404);
    const withdrawn = await act(org, ada, id, "withdraw");
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.decision.status).toBe("withdrawn");
    const twice = await act(org, ada, id, "withdraw");
    expect(twice.status).toBe(409);
    expect(twice.body.error).toBe("decision_closed");
    // Withdrawn frees the harness for a new request.
    expect((await ask(org, ada, { kind: "cancel", seat_id: seat.seat_id, reason: "Moving teams" })).status).toBe(201);
  });
});

describe("deciding", () => {
  it("approves a new seat with the plan, price and payer given, and names the approver", async () => {
    const { org, ada } = await world();
    const asked = await ask(org, ada, { kind: "new_seat", harness: "claude", plan: "max5x", reason: "Starting on the agent work" });
    const id = asked.body.decision.decision_id;
    const unpaid = await act(org, org.owner, id, "approve", {});
    expect(unpaid.status).toBe(400);
    expect(unpaid.body.detail).toMatch(/^body\.monthly price/);
    const noPayer = await act(org, org.owner, id, "approve", { monthly_microusd: 100 * USD });
    expect(noPayer.body.detail).toMatch(/^body\.billing_source/);
    expect((await act(org, org.owner, id, "approve", { plan: "chatgpt_pro", monthly_microusd: 1, billing_source: "personal" })).body.detail).toMatch(/^body\.plan/);
    expect((await act(org, org.owner, id, "approve", { on: "yesterday", monthly_microusd: 1, billing_source: "personal" })).body.detail).toMatch(/^body\.on/);
    expect((await queue(org)).decisions[0]?.status).toBe("pending");

    const approved = await act(org, org.owner, id, "approve", {
      plan: "max20x",
      monthly_microusd: 200 * USD,
      billing_source: "company_card",
      payment_ref: "PO-9",
      note: "Approved for the migration",
      comment: "Go ahead",
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.decision).toMatchObject({ status: "approved", decided_by: org.owner.sub, comment: "Go ahead", plan: "max20x", monthly_microusd: 200 * USD });
    expect(approved.body.ended).toBeNull();
    expect(approved.body.seat).toMatchObject({
      person_id: ada.sub,
      harness: "claude",
      plan: "max20x",
      monthly_microusd: 200 * USD,
      billing_source: "company_card",
      payment_ref: "PO-9",
      started_on: TODAY(),
      approved_by: "Olu",
    });
    expect((await openSeats(org)).map((seat) => seat.seat_id)).toEqual([approved.body.seat?.seat_id]);
    // The decision now names the seat it opened, as History shows it.
    expect(approved.body.decision.seat_id).toBe(approved.body.seat?.seat_id);
    expect((await queue(org, "history")).decisions[0]).toMatchObject({ seat_id: approved.body.seat?.seat_id, seat: { plan: "max20x", ended_on: null } });
    const twice = await act(org, org.owner, id, "approve", { monthly_microusd: 1, billing_source: "personal" });
    expect(twice.status).toBe(409);
    expect(twice.body.error).toBe("decision_closed");
    expect((await queue(org)).decisions).toEqual([]);
    expect((await queue(org, "history")).decisions.map((item) => item.decision_id)).toEqual([id]);
  });

  it("refuses a new seat when one opened meanwhile or its person left, and a change whose seat ended meanwhile", async () => {
    const { org, ada, bo } = await world();
    const asked = await ask(org, ada, { kind: "new_seat", harness: "claude", plan: "pro", reason: "Starting" });
    await openSeat(org, ada);
    const opened = await act(org, org.owner, asked.body.decision.decision_id, "approve", { monthly_microusd: 20 * USD, billing_source: "personal" });
    expect(opened.status).toBe(409);
    expect(opened.body.error).toBe("seat_open");

    const leaving = await ask(org, bo, { kind: "new_seat", harness: "codex", plan: "chatgpt_plus", reason: "For reviews" });
    await env.DB.prepare("DELETE FROM memberships WHERE owner_id = ?1 AND person_id = ?2").bind(org.ownerId, bo.sub).run();
    const left = await act(org, org.owner, leaving.body.decision.decision_id, "approve", { monthly_microusd: 20 * USD, billing_source: "personal" });
    expect(left.status).toBe(409);
    expect(left.body.error).toBe("person_left");
    await join(org, bo, org.ownerId);

    const seat = await openSeat(org, bo);
    const change = await ask(org, bo, { kind: "change", seat_id: seat.seat_id, plan: "max5x", reason: "More room" });
    expect((await call(`/v1/organizations/${org.id}/seats/${seat.seat_id}:end`, { method: "POST", ...as(org.owner), body: {} })).status).toBe(200);
    const ended = await act(org, org.owner, change.body.decision.decision_id, "approve", { monthly_microusd: 100 * USD });
    expect(ended.status).toBe(409);
    expect(ended.body.error).toBe("seat_ended");
    expect((await queue(org)).decisions.map((item) => item.status)).toEqual(["pending", "pending", "pending"]);
  });

  it("refuses a change for someone who left, leaving the seat and request as they were, and still ends their seat", async () => {
    const { org, ada } = await world();
    const claude = await openSeat(org, ada, { started_on: dayAgo(10) });
    const codex = await openSeat(org, ada, { harness: "codex", plan: "chatgpt_plus", started_on: dayAgo(10) });
    const change = await ask(org, ada, { kind: "change", seat_id: claude.seat_id, plan: "max5x", reason: "More room" });
    const cancel = await ask(org, ada, { kind: "cancel", seat_id: codex.seat_id, reason: "Not using it" });
    await env.DB.prepare("DELETE FROM memberships WHERE owner_id = ?1 AND person_id = ?2").bind(org.ownerId, ada.sub).run();

    const refused = await act(org, org.owner, change.body.decision.decision_id, "approve", { monthly_microusd: 100 * USD, billing_source: "company_card" });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe("person_left");
    expect((await openSeats(org)).filter((seat) => seat.harness === "claude")).toEqual([expect.objectContaining({ seat_id: claude.seat_id, plan: "pro", ended_on: null })]);
    expect((await queue(org)).decisions.find((item) => item.decision_id === change.body.decision.decision_id)).toMatchObject({ status: "pending", seat_id: claude.seat_id });

    const ended = await act(org, org.owner, cancel.body.decision.decision_id, "approve", { on: TODAY() });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect(ended.body.ended).toMatchObject({ seat_id: codex.seat_id, ended_on: TODAY() });
  });

  it("prices another plan than proposed on its own latest seat, and asks for a price when it has none", async () => {
    const { org, ada, bo } = await world();
    await openSeat(org, bo, { plan: "max20x", monthly_microusd: 200 * USD, started_on: dayAgo(20) });
    await openSeat(org, org.admin, { started_on: dayAgo(20) });
    const asked = await ask(org, ada, { kind: "new_seat", harness: "claude", plan: "pro", reason: "Starting" });
    expect(asked.body.decision.monthly_microusd).toBe(20 * USD);
    const approved = await act(org, org.owner, asked.body.decision.decision_id, "approve", { plan: "max20x", billing_source: "company_card" });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.seat).toMatchObject({ plan: "max20x", monthly_microusd: 200 * USD });

    const codex = await ask(org, bo, { kind: "new_seat", harness: "codex", plan: "chatgpt_plus", reason: "For reviews" });
    const unpriced = await act(org, org.owner, codex.body.decision.decision_id, "approve", { plan: "chatgpt_pro", billing_source: "company_card" });
    expect(unpriced.status).toBe(400);
    expect(unpriced.body.detail).toMatch(/^body\.monthly_microusd/);
    expect((await openSeats(org)).filter((seat) => seat.harness === "codex")).toEqual([]);
    const priced = await act(org, org.owner, codex.body.decision.decision_id, "approve", { plan: "chatgpt_pro", monthly_microusd: 200 * USD, billing_source: "company_card" });
    expect(priced.status).toBe(200);
    expect(priced.body.seat).toMatchObject({ plan: "chatgpt_pro", monthly_microusd: 200 * USD });
  });

  it("approves a change on the organization's latest price and the seat's payer by default", async () => {
    const { org, ada, bo } = await world();
    await openSeat(org, bo, { plan: "max5x", monthly_microusd: 100 * USD, started_on: dayAgo(20) });
    const seat = await openSeat(org, ada, { started_on: dayAgo(40) });
    const change = await ask(org, ada, { kind: "change", seat_id: seat.seat_id, plan: "max5x", reason: "Hitting the weekly limit" });
    expect(change.body.decision.monthly_microusd).toBe(100 * USD);
    const approved = await act(org, org.admin, change.body.decision.decision_id, "approve", {});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.ended).toMatchObject({ seat_id: seat.seat_id, ended_on: TODAY() });
    expect(approved.body.seat).toMatchObject({ person_id: ada.sub, plan: "max5x", monthly_microusd: 100 * USD, billing_source: "company_card", payment_ref: "PO-1", started_on: TODAY() });
    const seats = await openSeats(org);
    expect(seats.filter((row) => row.person_id === ada.sub).map((row) => row.plan)).toEqual(["max5x"]);
  });

  it("ends a seat on the day given for a cancel, and refuses a day before it started", async () => {
    const { org, ada } = await world();
    const seat = await openSeat(org, ada, { started_on: dayAgo(10) });
    const cancel = await ask(org, ada, { kind: "cancel", seat_id: seat.seat_id, reason: "Moving teams" });
    const id = cancel.body.decision.decision_id;
    const early = await act(org, org.owner, id, "approve", { on: dayAgo(11) });
    expect(early.status).toBe(400);
    expect(early.body.detail).toMatch(/^body\.on/);
    const approved = await act(org, org.owner, id, "approve", { on: dayAgo(2) });
    expect(approved.status).toBe(200);
    expect(approved.body.ended).toMatchObject({ seat_id: seat.seat_id, ended_on: dayAgo(2) });
    expect(approved.body.seat).toBeNull();
    expect(await openSeats(org)).toEqual([]);
  });

  it("holds a pending decision and dismisses a held one with a comment", async () => {
    const { org, ada } = await world();
    const asked = await ask(org, ada, { kind: "new_seat", harness: "claude", plan: "pro", reason: "Starting" });
    const id = asked.body.decision.decision_id;
    expect((await act(org, org.owner, id, "hold", { comment: "x" })).status).toBe(400);
    const held = await act(org, org.owner, id, "hold");
    expect(held.body.decision.status).toBe("held");
    const again = await act(org, org.owner, id, "hold");
    expect(again.status).toBe(409);
    expect((await queue(org)).decisions.map((item) => item.status)).toEqual(["held"]);
    expect((await act(org, org.owner, id, "dismiss", { comment: "x".repeat(501) })).status).toBe(400);
    const dismissed = await act(org, org.owner, id, "dismiss", { comment: "Use the shared pool" });
    expect(dismissed.status).toBe(200);
    expect(dismissed.body.decision).toMatchObject({ status: "dismissed", decided_by: org.owner.sub, comment: "Use the shared pool" });
    expect((await act(org, org.owner, id, "dismiss")).body.error).toBe("decision_closed");
  });
});

describe("runs and settings", () => {
  it("previews a run without writing, applies one and keeps its report", async () => {
    const { org, ada } = await world();
    await openSeat(org, ada, { started_on: dayAgo(60) });
    const preview = await callJson<{ report: { dry_run: boolean; seats: number; skipped_counts: Record<string, number>; skipped: { person_id: string; reason: string }[] }; people: Record<string, { name: string }> }>(
      `/v1/organizations/${org.id}/decisions:run?dry_run=1`,
      { method: "POST", ...as(org.owner) },
    );
    expect(preview.status).toBe(200);
    expect(preview.body.report).toMatchObject({ dry_run: true, seats: 1, skipped_counts: { not_seen: 1, stalled: 0, cooldown: 0 } });
    expect(preview.body.report.skipped).toEqual([expect.objectContaining({ person_id: ada.sub, reason: "not_seen" })]);
    expect(preview.body.people[ada.sub]?.name).toBe("Ada");
    expect((await queue(org)).last_run).toBeNull();
    expect(await audits(org)).toEqual([]);
    expect((await call(`/v1/organizations/${org.id}/decisions:run?dry_run=2`, { method: "POST", ...as(org.owner) })).status).toBe(400);

    const applied = await callJson<{ report: { dry_run: boolean } }>(`/v1/organizations/${org.id}/decisions:run`, { method: "POST", ...as(org.admin) });
    expect(applied.status).toBe(200);
    expect(applied.body.report.dry_run).toBe(false);
    const listed = await queue(org);
    expect(listed.last_run).toMatchObject({ dry_run: false, seats: 1 });
    expect(listed.people[ada.sub]?.name).toBe("Ada");
    expect((await audits(org)).map((row) => [row.action, row.actor_person_id])).toEqual([["decision.run", org.admin.sub]]);
  });

  it("audits each nightly run once with no actor, even when its alarm runs again", async () => {
    const { org, ada } = await world();
    await openSeat(org, ada, { started_on: dayAgo(60) });
    const store = env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(org.id));
    const due = Date.now() - 1000;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await runInDurableObject(store, async (instance: OrgTelemetry, state) => {
        state.storage.kv.put("decisions_next_at", due);
        await instance.alarm();
      });
    }
    expect(await audits(org)).toEqual([
      {
        action: "decision.run",
        actor_person_id: null,
        detail: { nightly: true, scheduled_at: new Date(due).toISOString(), created: 0, updated: 0, expired: 0, skipped: { not_seen: 1, stalled: 0, cooldown: 0 } },
      },
    ]);
    expect((await queue(org)).last_run).toMatchObject({ dry_run: false, seats: 1 });
  });

  it("keeps a nightly audit row D1 refused and writes it once, with its first counts, when D1 is back", async () => {
    const { org, ada } = await world();
    await openSeat(org, ada, { started_on: dayAgo(60) });
    const store = env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(org.id));
    const logged = vi.spyOn(console, "log");
    const due = Date.now() - 1000;
    const before = Date.now();
    // D1 refuses the store's writes while the run is applied.
    const held = await runInDurableObject(store, async (instance: OrgTelemetry, state) => {
      const target = instance as unknown as { env: Env };
      target.env = { ...target.env, DB: { prepare: () => { throw new Error("D1 unavailable: id org_x, row aud_y"); } } as unknown as D1Database };
      state.storage.kv.put("decisions_next_at", due);
      await instance.alarm();
      target.env = env;
      return {
        queued: [...state.storage.kv.list({ prefix: "nightly_audit:" })].length,
        next: state.storage.kv.get<number>("decisions_next_at"),
        alarm: await state.storage.getAlarm(),
      };
    });
    expect(await audits(org)).toEqual([]);
    expect(held.queued).toBe(1);
    expect(held.next).toBeGreaterThan(due);
    expect(held.alarm).toBeLessThanOrEqual(Date.now() + 30_000);
    expect(held.alarm).toBeGreaterThanOrEqual(before + 30_000);
    expect(logged.mock.calls.map((args) => args[0])).toContain(JSON.stringify({ event: "org_store", code: "audit_failed" }));
    const lastRun = (await queue(org)).last_run;
    // The alarm again: the row goes, the run is not applied again.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await runInDurableObject(store, async (instance: OrgTelemetry) => {
        await instance.alarm();
      });
    }
    expect(await audits(org)).toEqual([
      {
        action: "decision.run",
        actor_person_id: null,
        detail: { nightly: true, scheduled_at: new Date(due).toISOString(), created: 0, updated: 0, expired: 0, skipped: { not_seen: 1, stalled: 0, cooldown: 0 } },
      },
    ]);
    expect((await queue(org)).last_run).toEqual(lastRun);
    expect(
      await runInDurableObject(store, (_instance: OrgTelemetry, state) => ({
        queued: [...state.storage.kv.list({ prefix: "nightly_audit:" })].length,
        retry: state.storage.kv.get("nightly_audit_retry_at") ?? null,
      })),
    ).toEqual({ queued: 0, retry: null });
  });

  it("logs a failed nightly run by its code alone and still sets the next one", async () => {
    const { org, ada } = await world();
    await openSeat(org, ada, { started_on: dayAgo(60) });
    const store = env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(org.id));
    const logged = vi.spyOn(console, "log");
    const due = Date.now() - 1000;
    const next = await runInDurableObject(store, async (instance: OrgTelemetry, state) => {
      (instance as unknown as { applyRun: () => never }).applyRun = () => {
        throw new Error(`no such table: decisions (org ${org.id})`);
      };
      state.storage.kv.put("decisions_next_at", due);
      await instance.alarm();
      return state.storage.kv.get<number>("decisions_next_at");
    });
    expect(next).toBeGreaterThan(Date.now());
    expect(await audits(org)).toEqual([]);
    const lines = logged.mock.calls.map((args) => String(args[0]));
    expect(lines).toContain(JSON.stringify({ event: "decisions", code: "run_failed" }));
    expect(lines.filter((line) => line.includes(org.id) || line.includes("no such table"))).toEqual([]);
  });

  it("reads and changes settings, naming a bad field", async () => {
    const { org } = await world();
    const read = await callJson<{ settings: Record<string, unknown> }>(`/v1/organizations/${org.id}/decisions/settings`, as(org.owner));
    expect(read.body.settings).toMatchObject({ time_zone: "UTC", upgrade_peak_percent: 90, upgrade_peak_weeks: 3, cancel_active_days: 4 });
    const put = (body: Record<string, unknown>) => callJson<{ settings: Record<string, unknown>; detail?: string }>(`/v1/organizations/${org.id}/decisions/settings`, { method: "PUT", ...as(org.owner), body });
    expect((await put({ upgrade_peak_weeks: 5 })).body.detail).toMatch(/^body\.upgrade_peak_weeks: /);
    expect((await put({ time_zone: "Mars/Olympus" })).body.detail).toMatch(/^body\.time_zone: /);
    expect((await put({ nightly_hour: 3 })).status).toBe(400);
    const changed = await put({ time_zone: "Asia/Tokyo", upgrade_cap_hits: 4 });
    expect(changed.status).toBe(200);
    expect(changed.body.settings).toMatchObject({ time_zone: "Asia/Tokyo", upgrade_cap_hits: 4, upgrade_peak_percent: 90 });
    const audit = await audits(org);
    expect(audit.map((row) => row.action)).toEqual(["decision.settings"]);
    expect(audit[0]?.detail.changed).toEqual(["time_zone", "upgrade_cap_hits"]);
  });
});

describe("the audit log", () => {
  it("records each request, withdraw, hold, dismiss and approve with who did it", async () => {
    const { org, ada } = await world();
    const seat = await openSeat(org, ada);
    const a = (await ask(org, ada, { kind: "change", seat_id: seat.seat_id, plan: "max5x", reason: "More room" })).body.decision.decision_id;
    await act(org, ada, a, "withdraw");
    const b = (await ask(org, ada, { kind: "change", seat_id: seat.seat_id, plan: "max5x", reason: "More room, really" })).body.decision.decision_id;
    await act(org, org.owner, b, "hold");
    await act(org, org.owner, b, "dismiss", { comment: "Next quarter" });
    const c = (await ask(org, ada, { kind: "cancel", seat_id: seat.seat_id, reason: "Leaving" })).body.decision.decision_id;
    expect((await act(org, org.owner, c, "approve")).status).toBe(200);
    const rows = await audits(org);
    expect(rows.map((row) => [row.action, row.actor_person_id])).toEqual([
      ["decision.request", ada.sub],
      ["decision.withdraw", ada.sub],
      ["decision.request", ada.sub],
      ["decision.hold", org.owner.sub],
      ["decision.dismiss", org.owner.sub],
      ["decision.request", ada.sub],
      ["decision.approve", org.owner.sub],
    ]);
    expect(rows[0]?.detail).toMatchObject({ decision_id: a, kind: "change", source: "request", person_id: ada.sub, harness: "claude", seat_id: seat.seat_id, plan: "max5x" });
    expect(rows[4]?.detail).toMatchObject({ decision_id: b, status: "dismissed", comment: "Next quarter" });
    expect(rows[6]?.detail).toMatchObject({ decision_id: c, kind: "cancel", status: "approved", ended: { seat_id: seat.seat_id, ended_on: TODAY() }, opened: null });
    // A reason a member typed is theirs to see in the queue, never copied into the log.
    expect(JSON.stringify(rows)).not.toContain("More room");
  });

  it("rejects a malformed agent stamp before closing a decision or ending its seat", async () => {
    const { org, ada } = await world();
    const seat = await openSeat(org, ada);
    const id = (await ask(org, ada, { kind: "cancel", seat_id: seat.seat_id, reason: "Leaving" })).body.decision.decision_id;
    const rejected = await callJson(`/v1/organizations/${org.id}/decisions/${id}:approve`, {
      method: "POST",
      ...as(org.owner),
      headers: { "x-bridge-via": "bridge-org" },
      body: {},
    });
    expect(rejected.status).toBe(400);
    expect((await queue(org, "open")).decisions.map((item) => [item.decision_id, item.status])).toEqual([[id, "pending"]]);
    expect((await openSeats(org)).find((row) => row.seat_id === seat.seat_id)?.ended_on).toBeNull();
    expect((await audits(org)).filter((row) => row.action === "decision.approve")).toEqual([]);
  });
});
