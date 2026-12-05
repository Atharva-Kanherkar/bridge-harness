/**
 * The Factory coordinator: cards synced from a desktop, answered by role and
 * CODEOWNERS team on the server, snoozed and escalated by the cron, and never
 * visible outside their owner.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addMembership } from "../src/directory";
import { DECISION_SLA_HOURS, isOwner, slugify, sweepFactory } from "../src/factory";
import worker from "../src/index";
import { callJson, FakeWorkOS, makeKey, signIn, type SignedIn, type SigningKey } from "./helpers";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
let unique = 0;
const next = (prefix: string) => `${prefix}_${(unique += 1).toString().padStart(4, "0")}`;

interface Person extends SignedIn {
  sub: string;
}

async function person(prefix = "user"): Promise<Person> {
  const sub = next(prefix);
  return { ...(await signIn(key, sub, `${next("device")}_mac`)), sub };
}

const iso = (ms: number) => new Date(ms).toISOString();

interface Org {
  id: string;
  ownerId: string;
  teamOwnerId: string;
  owner: Person;
  admin: Person;
  lead: Person;
  member: Person;
  payer: Person;
}

/** Acme with a "Payments Core" team: lead is its team admin, member and payer are members; admin is an org admin outside it. */
async function organization(): Promise<Org> {
  const owner = await person("owner");
  const created = await callJson<{ organization: { id: string }; owner: { id: string } }>("/v1/organizations", {
    method: "POST",
    token: owner.token,
    device: owner.device,
    body: { name: "Acme" },
  });
  expect(created.status).toBe(201);
  const team = await callJson<{ team: { id: string } }>(`/v1/organizations/${created.body.organization.id}/teams`, {
    method: "POST",
    token: owner.token,
    device: owner.device,
    body: { name: "Payments Core" },
  });
  expect(team.status).toBe(201);
  const ownerId = created.body.owner.id;
  const teamOwnerId = team.body.team.id;
  const [admin, lead, member, payer] = [await person("admin"), await person("lead"), await person("member"), await person("payer")];
  const actor = { personId: owner.sub, deviceId: owner.device };
  const now = iso(Date.now());
  await addMembership(env.DB, { ownerId, personId: admin.sub, role: "org_admin", source: "manual" }, actor, now);
  for (const who of [lead, member, payer]) {
    await addMembership(env.DB, { ownerId, personId: who.sub, role: "member", source: "manual" }, actor, now);
  }
  await addMembership(env.DB, { ownerId: teamOwnerId, personId: lead.sub, role: "team_admin", source: "manual" }, actor, now);
  await addMembership(env.DB, { ownerId: teamOwnerId, personId: member.sub, role: "member", source: "manual" }, actor, now);
  await addMembership(env.DB, { ownerId: teamOwnerId, personId: payer.sub, role: "member", source: "manual" }, actor, now);
  return { id: created.body.organization.id, ownerId, teamOwnerId, owner, admin, lead, member, payer };
}

function card(id: string, runId: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    run_id: runId,
    kind: "release",
    question: "Ship it?",
    options: ["approve", "reject"],
    required_approvers: [],
    codeowners: [],
    created_at: iso(Date.now() - 60_000),
    ...extra,
  };
}

const run = (id: string) => ({ id, title: "Ship onboarding", stage: "build", overlay: "running", spent_cents: 120 });

function sync(who: Person, ownerId: string, body: Record<string, unknown>) {
  return callJson<{ resolutions: { id: string; answer: string; answered_by: string }[]; cards: { id: string; snooze_until: string | null; escalated_at: string | null }[]; error?: string }>(
    `/v1/owners/${ownerId}/factory/sync`,
    { method: "POST", token: who.token, device: who.device, body },
  );
}

function act(who: Person, ownerId: string, decisionId: string, verb: "resolve" | "snooze" | "escalate", body: Record<string, unknown> = {}) {
  return callJson<{ decision: { answer: string | null; answered_by: string | null; snooze_until: string | null; escalated_at: string | null }; error?: string }>(
    `/v1/owners/${ownerId}/factory/decisions/${decisionId}/${verb}`,
    { method: "POST", token: who.token, device: who.device, body },
  );
}

interface InboxCard {
  group: string;
  can_resolve: boolean;
  blocked_reason: string | null;
  decision: { id: string; escalated_at: string | null };
}

async function inbox(who: Person, ownerId: string): Promise<{ status: number; cards: InboxCard[] }> {
  const answer = await callJson<{ cards: InboxCard[] }>(`/v1/owners/${ownerId}/factory/inbox`, { token: who.token, device: who.device });
  return { status: answer.status, cards: answer.body.cards ?? [] };
}

beforeAll(async () => {
  key = await makeKey("kid-factory");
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

describe("who may answer", () => {
  it("a maintainer card refuses a member and takes the team admin or an org admin", async () => {
    const org = await organization();
    expect((await sync(org.lead, org.teamOwnerId, { runs: [run("run-1")], decisions: [card("d-1", "run-1", { required_role: "maintainer" })] })).status).toBe(200);
    const refused = await act(org.member, org.teamOwnerId, "d-1", "resolve", { answer: "approve" });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe("not_an_approver");
    expect((await act(org.lead, org.teamOwnerId, "d-1", "resolve", { answer: "maybe" })).status).toBe(400);
    const answered = await act(org.lead, org.teamOwnerId, "d-1", "resolve", { answer: "approve" });
    expect(answered.status).toBe(200);
    expect(answered.body.decision).toMatchObject({ answer: "approve", answered_by: `person:${org.lead.sub}` });
    expect((await act(org.admin, org.teamOwnerId, "d-1", "resolve", { answer: "reject" })).status).toBe(409);

    await sync(org.lead, org.teamOwnerId, { decisions: [card("d-2", "run-1", { required_role: "admin" })] });
    expect((await act(org.lead, org.teamOwnerId, "d-2", "resolve", { answer: "approve" })).status).toBe(403);
    expect((await act(org.admin, org.teamOwnerId, "d-2", "resolve", { answer: "approve" })).status).toBe(200);
    expect((await sync(org.lead, org.teamOwnerId, { decisions: [card("d-3", "run-1", { required_role: "release-manager" })] })).status).toBe(400);
  });

  it("a CODEOWNERS card takes only a member of the owning team; people-only entries need an admin", async () => {
    const org = await organization();
    await sync(org.member, org.ownerId, {
      runs: [run("run-1")],
      decisions: [card("d-team", "run-1", { codeowners: ["@acme/payments-core", "@alice"] }), card("d-people", "run-1", { codeowners: ["@alice", "bob@acme.com"] })],
    });
    expect((await act(org.admin, org.ownerId, "d-team", "resolve", { answer: "approve" })).status).toBe(403);
    expect((await act(org.member, org.ownerId, "d-team", "snooze", { until: iso(Date.now() + 3_600_000) })).status).toBe(200);
    const cards = (await inbox(org.admin, org.ownerId)).cards;
    const team = cards.find((one) => one.decision.id === "d-team");
    expect(team).toMatchObject({ group: "snoozed", can_resolve: false, blocked_reason: "Needs a member of @acme/payments-core." });
    expect((await act(org.payer, org.ownerId, "d-team", "resolve", { answer: "approve" })).status).toBe(200);

    expect((await act(org.payer, org.ownerId, "d-people", "resolve", { answer: "approve" })).status).toBe(403);
    expect((await act(org.owner, org.ownerId, "d-people", "resolve", { answer: "approve" })).status).toBe(200);
    expect((await sync(org.member, org.ownerId, { decisions: [card("d-bad", "run-1", { codeowners: ["payments"] })] })).status).toBe(400);
  });

  it("matches owners and slugs as the desktop does", () => {
    expect(isOwner("@octo-org/octocats")).toBe(true);
    expect(isOwner("docs@example.com")).toBe(true);
    for (const bad of ["@", "@org/", "octocat", "a@b", "@a/b/c"]) expect(isOwner(bad), bad).toBe(false);
    expect(slugify("Web / Mobile")).toBe("web-mobile");
    expect(slugify("Payments Core")).toBe("payments-core");
  });
});

describe("snooze and escalation", () => {
  it("a snoozed card hides until due, the cron brings it back, and an overdue card escalates once", async () => {
    const org = await organization();
    const created = Date.now() - 60_000;
    await sync(org.member, org.ownerId, {
      runs: [run("run-1")],
      decisions: [card("d-1", "run-1", { created_at: iso(created) }), card("d-2", "run-1", { created_at: iso(created), codeowners: ["@acme/payments-core"] })],
    });
    expect((await act(org.member, org.ownerId, "d-1", "snooze", { until: iso(Date.now() - 1) })).status).toBe(400);
    expect((await act(org.member, org.ownerId, "d-1", "snooze", { until: iso(Date.now() + 8 * 86_400_000) })).status).toBe(400);
    expect((await act(org.admin, org.ownerId, "d-2", "snooze", { until: iso(Date.now() + 3_600_000) })).status).toBe(403);
    const snoozed = await act(org.member, org.ownerId, "d-1", "snooze", { until: iso(Date.now() + 3_600_000) });
    expect(snoozed.status).toBe(200);
    const groups = async () => Object.fromEntries((await inbox(org.member, org.ownerId)).cards.map((one) => [one.decision.id, one.group]));
    expect(await groups()).toEqual({ "d-1": "snoozed", "d-2": "needsApproval" });

    expect(await sweepFactory(env, Date.now())).toMatchObject({ resurfaced: 0 });
    const later = Date.now() + 2 * 3_600_000;
    expect(await sweepFactory(env, later)).toMatchObject({ resurfaced: 1 });
    expect((await groups())["d-1"]).toBe("needsApproval");

    const overdue = created + (DECISION_SLA_HOURS + 1) * 3_600_000;
    const swept = await sweepFactory(env, overdue);
    expect(swept.escalated).toBeGreaterThanOrEqual(2);
    expect((await sweepFactory(env, overdue + 1)).escalated).toBe(0);
    const cards = (await inbox(org.admin, org.ownerId)).cards;
    expect(cards.every((one) => one.decision.escalated_at !== null)).toBe(true);
    // Escalated, the CODEOWNERS card opens to an org admin.
    expect(cards.find((one) => one.decision.id === "d-2")?.can_resolve).toBe(true);
    expect((await act(org.admin, org.ownerId, "d-2", "resolve", { answer: "approve" })).status).toBe(200);

    const { results } = await env.DB.prepare("SELECT detail FROM audit_events WHERE org_id = ?1 AND action = 'factory.decision'").bind(org.id).all<{ detail: string }>();
    const events = results.map((row) => (JSON.parse(row.detail) as { event: string }).event);
    expect(events).toEqual(expect.arrayContaining(["snoozed", "resurfaced", "escalated", "resolved"]));
  });

  it("escalates by hand for anyone in the owner, and the 15-minute cron sweeps", async () => {
    const org = await organization();
    await sync(org.member, org.ownerId, { runs: [run("run-1")], decisions: [card("d-1", "run-1", { required_role: "admin", created_at: iso(Date.now() - (DECISION_SLA_HOURS + 1) * 3_600_000) }), card("d-2", "run-1")] });
    const raised = await act(org.member, org.ownerId, "d-2", "escalate");
    expect(raised.status).toBe(200);
    const first = raised.body.decision.escalated_at;
    expect(first).not.toBeNull();
    expect((await act(org.member, org.ownerId, "d-2", "escalate")).body.decision.escalated_at).toBe(first);
    const controller = { scheduledTime: Date.now(), cron: "*/15 * * * *", noRetry() {} } as ScheduledController;
    await worker.scheduled(controller, env);
    const row = await env.DB.prepare("SELECT escalated_at FROM factory_decisions WHERE owner_id = ?1 AND id = 'd-1'").bind(org.ownerId).first<{ escalated_at: string | null }>();
    expect(row?.escalated_at).not.toBeNull();
  });
});

describe("tenancy", () => {
  it("another organization sees and answers nothing, and only the run's person syncs it", async () => {
    const a = await organization();
    const b = await organization();
    await sync(a.member, a.ownerId, { runs: [run("run-a")], decisions: [card("d-a", "run-a")] });
    await sync(b.member, b.ownerId, { runs: [run("run-b")], decisions: [card("d-b", "run-b")] });
    expect((await inbox(b.owner, a.ownerId)).status).toBe(404);
    expect((await sync(b.member, a.ownerId, { runs: [run("run-x")] })).status).toBe(404);
    for (const verb of ["resolve", "snooze", "escalate"] as const) {
      const body = verb === "resolve" ? { answer: "approve" } : verb === "snooze" ? { until: iso(Date.now() + 60_000) } : {};
      expect((await act(b.owner, a.ownerId, "d-a", verb, body)).status, verb).toBe(404);
      expect((await act(a.owner, a.ownerId, "d-b", verb, body)).status, `${verb} across ids`).toBe(404);
    }
    expect((await inbox(b.member, b.ownerId)).cards.map((one) => one.decision.id)).toEqual(["d-b"]);
    // A teammate cannot take over someone else's run.
    const taken = await sync(a.lead, a.ownerId, { runs: [run("run-a")] });
    expect(taken.status).toBe(409);
    expect(taken.body.error).toBe("run_conflict");
    expect((await sync(a.lead, a.ownerId, { decisions: [card("d-new", "run-a")] })).status).toBe(409);
    expect((await sync(a.lead, a.ownerId, { decisions: [card("d-new", "run-never")] })).status).toBe(400);
  });
});

describe("desktop sync", () => {
  it("hands cloud answers back until the desktop applies them, and the desktop's answer stands", async () => {
    const org = await organization();
    const desktop = org.member;
    expect((await sync(desktop, org.ownerId, { runs: [run("run-1")], decisions: [card("d-1", "run-1")] })).body).toEqual({ resolutions: [], cards: [] });
    await act(org.admin, org.ownerId, "d-1", "resolve", { answer: "reject" });
    const pending = await sync(desktop, org.ownerId, {});
    expect(pending.body.resolutions).toEqual([expect.objectContaining({ id: "d-1", answer: "reject", answered_by: `person:${org.admin.sub}` })]);
    // A sync without an answer keeps the cloud's.
    await sync(desktop, org.ownerId, { decisions: [card("d-1", "run-1")] });
    const kept = await env.DB.prepare("SELECT answer, undelivered FROM factory_decisions WHERE owner_id = ?1 AND id = 'd-1'").bind(org.ownerId).first();
    expect(kept).toEqual({ answer: "reject", undelivered: 1 });
    // Answered on the desktop in the same minute: the run went its way.
    await sync(desktop, org.ownerId, { decisions: [card("d-1", "run-1", { answer: "approve", answered_by: `person:${desktop.sub}`, answered_at: iso(Date.now()) })] });
    const row = await env.DB.prepare("SELECT answer, answered_by, undelivered FROM factory_decisions WHERE owner_id = ?1 AND id = 'd-1'").bind(org.ownerId).first();
    expect(row).toEqual({ answer: "approve", answered_by: `person:${desktop.sub}`, undelivered: 0 });
    expect((await sync(desktop, org.ownerId, {})).body.resolutions).toEqual([]);

    // Cloud snoozes and escalations ride along on the next sync.
    await sync(desktop, org.ownerId, { decisions: [card("d-2", "run-1")] });
    const until = iso(Date.now() + 3_600_000);
    await act(org.member, org.ownerId, "d-2", "snooze", { until });
    expect((await sync(desktop, org.ownerId, { decisions: [card("d-2", "run-1")] })).body.cards).toEqual([{ id: "d-2", snooze_until: until, escalated_at: null }]);
    // A finished run's cards leave the inbox.
    await sync(desktop, org.ownerId, { runs: [{ ...run("run-1"), stage: "done" }] });
    expect((await inbox(desktop, org.ownerId)).cards).toEqual([]);
    expect((await act(org.admin, org.ownerId, "d-2", "resolve", { answer: "approve" })).status).toBe(409);
  });
});
