// Playbooks (Team Dashboard 16) through the Worker: who may write, propose,
// publish, dismiss, withdraw and retire; what publishing a rule writes on the
// target owner; the locks, the policy, the duplicates and the audit rows.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { OrgTelemetry } from "../src/org-telemetry";
import { bytesOf, TEAM_HEADING, teamLine } from "../src/playbook-measure";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { callJson, FakeWorkOS, makeKey, pull, push, type SigningKey } from "./helpers";
import { join, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const { person, organization } = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("kid-playbooks");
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

interface PlaybookBody {
  playbook_id: string;
  kind: string;
  source: string;
  status: string;
  target_owner_id: string;
  target_kind: string;
  title: string;
  text: string;
  rule_kind: string | null;
  path_globs: string[];
  required: boolean;
  author_person_id: string;
  decided_by: string | null;
  comment: string | null;
  published_record_id: string | null;
}

interface Answer {
  playbook: PlaybookBody;
  error?: string;
  detail?: string;
}

const as = (who: Person) => ({ token: who.token, device: who.device });

const rule = (target: string, overrides: Record<string, unknown> = {}) => ({
  kind: "rule",
  target_owner_id: target,
  title: "Use bun test",
  text: "In payments/, run tests with bun test, never npm test.",
  ...overrides,
});

const write = (org: Org, who: Person, body: Record<string, unknown>) =>
  callJson<Answer>(`/v1/organizations/${org.id}/playbooks`, { method: "POST", ...as(who), body });
const propose = (org: Org, who: Person, body: Record<string, unknown>) =>
  callJson<Answer>(`/v1/organizations/${org.id}/playbooks/proposals`, { method: "POST", ...as(who), body });
const act = (org: Org, who: Person, id: string, verb: string, body: Record<string, unknown> = {}) =>
  callJson<Answer>(`/v1/organizations/${org.id}/playbooks/${id}:${verb}`, { method: "POST", ...as(who), body });
const list = (org: Org, who: Person, status = "candidates") =>
  callJson<{ playbooks: PlaybookBody[]; scope: string; error?: string }>(`/v1/organizations/${org.id}/playbooks?status=${status}`, as(who));
const mine = (org: Org, who: Person) =>
  callJson<{ proposals: PlaybookBody[]; active: PlaybookBody[] }>(`/v1/organizations/${org.id}/playbooks/mine`, as(who));

/** Acme, with Tess and Max in team A, Bea in team B, and an outsider. */
async function world() {
  const org = await organization();
  const tess = await person("tess");
  const max = await person("max");
  const bea = await person("bea");
  for (const who of [tess, max, bea]) await join(org, who, org.ownerId);
  await join(org, tess, org.teamA);
  await join(org, max, org.teamA);
  await join(org, bea, org.teamB);
  // The fixture's team admin administers team A; make them a plain member there too, as the fixture does.
  const outsider = await person("outsider");
  return { org, tess, max, bea, outsider };
}

async function auditActions(orgOwnerId: string): Promise<{ action: string; actor: string; detail: Record<string, unknown> }[]> {
  const rows = await env.DB.prepare(
    "SELECT action, actor_person_id AS actor, detail FROM audit_events WHERE target_id = ?1 AND action LIKE 'playbook.%' ORDER BY at, id",
  )
    .bind(orgOwnerId)
    .all<{ action: string; actor: string; detail: string }>();
  return rows.results.map((row) => ({ ...row, detail: JSON.parse(row.detail) as Record<string, unknown> }));
}

describe("writing a playbook by hand", () => {
  it("lets an org admin publish a Required rule with no evidence, and locks it on the team", async () => {
    const { org, tess } = await world();
    const made = await write(org, org.admin, { ...rule(org.teamA), required: true, publish: true });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const playbook = made.body.playbook;
    expect(playbook).toMatchObject({ status: "active", source: "manual", target_kind: "team", required: true, rule_kind: "code_prefer" });
    expect(playbook.published_record_id).toBe(playbook.playbook_id);

    const pulled = await pull(tess, "", org.teamA);
    const record = pulled.body.records.find((item) => item.id === playbook.playbook_id) as unknown as {
      collection: string;
      locked: boolean;
      payload: Record<string, unknown>;
    };
    expect(record.collection).toBe("taste_rule");
    expect(record.locked).toBe(true);
    expect(record.payload).toMatchObject({ kind: "code_prefer", body: playbook.text, status: "active", provenance: "team_playbook", pinned: false });

    // A team admin cannot change it either: it is locked.
    const overwrite = await push(org.teamAdmin, [{ collection: "taste_rule", id: playbook.playbook_id, scope_key: "account", schema_version: 1, payload: { body: "x" }, base_rev: 3, deleted: false }], org.teamA);
    expect(overwrite.body.results[0]).toMatchObject({ status: "refused", reason: "locked" });
  });

  it("lets a team admin write for their own team, and not for another", async () => {
    const { org } = await world();
    const own = await write(org, org.teamAdmin, { ...rule(org.teamA), publish: true });
    expect(own.status).toBe(201);
    expect(own.body.playbook.required).toBe(false);
    // Team B is visible to nobody but its members and the org admins: 404.
    expect((await write(org, org.teamAdmin, rule(org.teamB, { text: "Another" }))).status).toBe(404);
    // The organization is visible to every member, but only admins write it: 403.
    const orgWide = await write(org, org.teamAdmin, rule(org.ownerId, { text: "Org wide" }));
    expect(orgWide.status).toBe(403);
    expect(orgWide.body.error).toBe("role_required");
  });

  it("refuses a plain member writing one, with 403 for their own team", async () => {
    const { org, tess } = await world();
    const refused = await write(org, tess, rule(org.teamA));
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe("role_required");
  });

  it("keeps a candidate when publish is not asked, and refuses an open duplicate", async () => {
    const { org } = await world();
    const first = await write(org, org.owner, rule(org.ownerId));
    expect(first.status).toBe(201);
    expect(first.body.playbook.status).toBe("candidate");
    const again = await write(org, org.admin, rule(org.ownerId, { text: "  in payments/, run tests with BUN TEST, never npm test  " }));
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("playbook_duplicate");
    expect(again.body.detail).toContain(first.body.playbook.playbook_id);
  });

  it("checks the fields", async () => {
    const { org } = await world();
    const bad = async (body: Record<string, unknown>, detail: string) => {
      const answer = await write(org, org.owner, body);
      expect(answer.status, JSON.stringify(body)).toBe(400);
      expect(answer.body.detail).toContain(detail);
    };
    await bad(rule(org.teamA, { kind: "skill" }), "skills are not available yet");
    await bad(rule(org.teamA, { kind: "mystery" }), "body.kind");
    await bad(rule(org.teamA, { title: "" }), "body.title");
    await bad(rule(org.teamA, { text: "x".repeat(2001) }), "body.text");
    await bad(rule(org.teamA, { rule_kind: "review_maybe" }), "body.rule_kind");
    await bad({ kind: "mcp_setup", target_owner_id: org.teamA, title: "Linear", text: "Connect Linear", required: true }, "only for a rule");
    await bad({ kind: "model_default", target_owner_id: org.teamA, title: "Opus for refactors", text: "Use it" }, "body.harness");
    await bad(rule(org.teamA, { primary_metric: { kind: "tool_failure_rate" } }), "primary_metric.tool");
    await bad(rule(org.teamA, { evidence: [{ kind: "session", id: "nope" }] }), "not a session you can see");
    await bad(rule(org.teamA, { via: "phone" }), "body.via");
  });

  it("publishes recommendations without writing a record", async () => {
    const { org, tess } = await world();
    const made = await write(org, org.owner, {
      kind: "model_default",
      target_owner_id: org.teamA,
      title: "Bigger model for refactors",
      text: "Use the bigger model for refactors.",
      harness: "claude",
      model: "claude-opus-5-5",
      publish: true,
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.playbook).toMatchObject({ status: "active", published_record_id: null, rule_kind: null });
    expect((await pull(tess, "", org.teamA)).body.records).toEqual([]);
    expect((await mine(org, tess)).body.active.map((item) => item.playbook_id)).toEqual([made.body.playbook.playbook_id]);
  });
});

describe("member proposals", () => {
  it("lets a team member propose, a team admin edit and publish, and audits who did what", async () => {
    const { org, tess } = await world();
    const proposed = await propose(org, tess, { ...rule(org.teamA), reason: "Our tests keep failing on npm", via: "chat" });
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
    const id = proposed.body.playbook.playbook_id;
    expect(proposed.body.playbook).toMatchObject({ status: "candidate", source: "member", author_person_id: tess.sub });

    // The proposer cannot publish their own.
    const self = await act(org, tess, id, "publish");
    expect(self.status).toBe(403);
    expect(self.body.error).toBe("role_required");

    const published = await act(org, org.teamAdmin, id, "publish", { text: "Run tests with bun test in payments/.", required: true, comment: "Thanks" });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.playbook).toMatchObject({ status: "active", text: "Run tests with bun test in payments/.", required: true, decided_by: org.teamAdmin.sub, comment: "Thanks" });

    const record = (await pull(tess, "", org.teamA)).body.records.find((item) => item.id === id) as unknown as { payload: { body: string }; locked: boolean };
    expect(record.payload.body).toBe("Run tests with bun test in payments/.");
    expect(record.locked).toBe(true);

    const actions = await auditActions(org.ownerId);
    expect(actions.map((row) => [row.action, row.actor])).toEqual([
      ["playbook.propose", tess.sub],
      ["playbook.publish", org.teamAdmin.sub],
    ]);
    expect(actions[0]?.detail).toMatchObject({ playbook_id: id, source: "member", via: "chat" });
    expect(actions[1]?.detail).toMatchObject({ edited: ["text", "required"], via: "web" });
    expect(JSON.stringify(actions)).not.toContain("bun test");
  });

  it("hides another team from a member, and lets any org member propose org-wide", async () => {
    const { org, bea } = await world();
    expect((await propose(org, bea, rule(org.teamA))).status).toBe(404);
    const orgWide = await propose(org, bea, rule(org.ownerId, { text: "Write commit messages in the imperative." }));
    expect(orgWide.status).toBe(201);
    expect(orgWide.body.playbook.target_kind).toBe("org");
    // A team admin cannot decide an org-wide one; an org admin can.
    expect((await act(org, org.teamAdmin, orgWide.body.playbook.playbook_id, "publish")).status).toBe(403);
    expect((await act(org, org.admin, orgWide.body.playbook.playbook_id, "publish")).status).toBe(200);
  });

  it("refuses someone outside the organization", async () => {
    const { org, outsider } = await world();
    expect((await propose(org, outsider, rule(org.ownerId))).status).toBe(404);
    expect((await mine(org, outsider)).status).toBe(404);
  });

  it("allows five open proposals per person, and counts withdrawn ones out", async () => {
    const { org, tess } = await world();
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const made = await propose(org, tess, rule(org.teamA, { text: `Rule number ${index}` }));
      expect(made.status).toBe(201);
      ids.push(made.body.playbook.playbook_id);
    }
    const sixth = await propose(org, tess, rule(org.teamA, { text: "Rule number 5" }));
    expect(sixth.status).toBe(409);
    expect(sixth.body.error).toBe("too_many_proposals");
    const withdrawn = await act(org, tess, ids[0] ?? "", "withdraw");
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.playbook.status).toBe("withdrawn");
    expect((await propose(org, tess, rule(org.teamA, { text: "Rule number 5" }))).status).toBe(201);
  });

  it("lets only the author withdraw, and only while it is a candidate", async () => {
    const { org, tess, max } = await world();
    const id = (await propose(org, tess, rule(org.teamA))).body.playbook.playbook_id;
    expect((await act(org, max, id, "withdraw")).status).toBe(404);
    expect((await act(org, org.teamAdmin, id, "dismiss", { comment: "We use npm on purpose" })).status).toBe(200);
    const late = await act(org, tess, id, "withdraw");
    expect(late.status).toBe(409);
    expect(late.body.error).toBe("playbook_closed");
    const theirs = (await mine(org, tess)).body.proposals.find((item) => item.playbook_id === id);
    expect(theirs).toMatchObject({ status: "dismissed", comment: "We use npm on purpose" });
  });

  it("refuses every transition once a playbook is closed", async () => {
    const { org, tess } = await world();
    const dismissed = (await propose(org, tess, rule(org.teamA))).body.playbook.playbook_id;
    expect((await act(org, org.admin, dismissed, "dismiss")).status).toBe(200);
    const retired = (await write(org, org.admin, { ...rule(org.teamA, { title: "Other", text: "Run lint before push." }), publish: true })).body.playbook.playbook_id;
    expect((await act(org, org.admin, retired, "retire")).status).toBe(200);
    for (const [id, author] of [[dismissed, tess], [retired, org.admin]] as const) {
      for (const [who, verb] of [[org.admin, "publish"], [org.admin, "dismiss"], [author, "withdraw"], [org.admin, "retire"]] as const) {
        const answer = await act(org, who, id, verb);
        expect([answer.status, answer.body.error], `${verb} ${id}`).toEqual([409, "playbook_closed"]);
      }
    }
  });

  it("takes only the proposer's own sessions as evidence", async () => {
    const { org, tess } = await world();
    const refused = await propose(org, tess, rule(org.teamA, { evidence: [{ kind: "session", id: "someone-elses" }] }));
    expect(refused.status).toBe(400);
    expect(refused.body.detail).toContain("not a session you can see");
  });
});

describe("the queue and what reaches people", () => {
  it("shows org admins everything, a team admin their teams, and a member 404", async () => {
    const { org, tess, bea } = await world();
    await propose(org, tess, rule(org.teamA));
    await propose(org, bea, rule(org.teamB, { text: "Team B rule" }));
    const all = await list(org, org.admin);
    expect(all.status).toBe(200);
    expect(all.body.scope).toBe("organization");
    expect(all.body.playbooks).toHaveLength(2);
    const teams = await list(org, org.teamAdmin);
    expect(teams.body.scope).toBe("teams");
    expect(teams.body.playbooks.map((item) => item.target_owner_id)).toEqual([org.teamA]);
    expect((await list(org, tess)).status).toBe(404);
    expect((await list(org, org.admin, "everything")).status).toBe(400);
  });

  it("gives a member the live playbooks of the organization, their teams and their parents, not other teams", async () => {
    const { org, tess } = await world();
    await join(org, tess, org.sub);
    const orgWide = await write(org, org.owner, { ...rule(org.ownerId, { text: "Org rule" }), publish: true });
    const teamA = await write(org, org.owner, { ...rule(org.teamA, { text: "Team A rule" }), publish: true });
    const parent = await write(org, org.owner, { ...rule(org.parent, { text: "Parent rule" }), publish: true });
    await write(org, org.owner, { ...rule(org.teamB, { text: "Team B rule" }), publish: true });
    await write(org, org.owner, rule(org.teamA, { text: "Not yet published" }));
    const reach = (await mine(org, tess)).body.active.map((item) => item.playbook_id).toSorted();
    expect(reach).toEqual([orgWide.body.playbook.playbook_id, teamA.body.playbook.playbook_id, parent.body.playbook.playbook_id].toSorted());
  });

  it("retires an active rule: unlocked, deleted, and gone from the member's next pull", async () => {
    const { org, tess } = await world();
    const made = await write(org, org.admin, { ...rule(org.teamA), required: true, publish: true });
    const id = made.body.playbook.playbook_id;
    expect((await act(org, tess, id, "retire")).status).toBe(403);
    const retired = await act(org, org.teamAdmin, id, "retire", { comment: "Moved to bun everywhere" });
    expect(retired.status, JSON.stringify(retired.body)).toBe(200);
    expect(retired.body.playbook.status).toBe("retired");
    const record = (await pull(tess, "", org.teamA)).body.records.find((item) => item.id === id);
    expect(record?.deleted).toBe(true);
    expect((await act(org, org.teamAdmin, id, "retire")).status).toBe(409);
    // The same rule can be written again once the first is retired.
    expect((await write(org, org.admin, { ...rule(org.teamA), publish: true })).status).toBe(201);
  });

  it("refuses to publish a rule where the organization keeps rules out, and leaves it a candidate", async () => {
    const { org } = await world();
    const patched = await callJson(`/v1/organizations/${org.id}/policy`, { method: "PATCH", ...as(org.owner), body: { collections_allowed: ["settings"] } });
    expect(patched.status).toBe(200);
    const made = await write(org, org.owner, { ...rule(org.teamA), publish: true });
    expect(made.status).toBe(403);
    expect(made.body.error).toBe("policy_collections_allowed");
    const queue = await list(org, org.owner);
    expect(queue.body.playbooks.map((item) => item.status)).toEqual(["candidate"]);
  });
});

const storeOf = (orgId: string) => env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(orgId));

/** A session of `person` in the organization's store. */
async function session(org: Org, personId: string, sessionId: string): Promise<void> {
  await runInDurableObject(storeOf(org.id), (_store: OrgTelemetry, state) => {
    const at = new Date().toISOString();
    state.storage.sql.exec(
      "INSERT INTO sessions (person_id, session_id, harness, repo, started_at, first_at, turns, tool_calls, tool_failures) VALUES (?, ?, 'claude', 'acme/web', ?, ?, 1, 0, 0)",
      personId,
      sessionId,
      at,
      at,
    );
  });
}

describe("races, refused requests and what a member is shown", () => {
  it("lets one of two concurrent publishes win, and the record holds the winner's text, locked", async () => {
    const { org, tess } = await world();
    const made = await propose(org, tess, rule(org.teamA));
    const id = made.body.playbook.playbook_id;
    const [first, second] = await Promise.all([
      act(org, org.admin, id, "publish", { text: "The org admin's wording of this rule.", required: true }),
      act(org, org.teamAdmin, id, "publish", { text: "The team admin's wording of this rule.", required: true }),
    ]);
    expect([first.status, second.status].toSorted()).toEqual([200, 409]);
    const winner = first.status === 200 ? first : second;
    const loser = first.status === 200 ? second : first;
    expect(["playbook_busy", "playbook_closed"]).toContain(loser.body.error);
    const record = (await pull(tess, "", org.teamA)).body.records.find((item) => item.id === id) as unknown as {
      deleted: boolean;
      locked: boolean;
      payload: Record<string, unknown> | null;
    };
    expect(record.deleted).toBe(false);
    expect(record.locked).toBe(true);
    expect(record.payload?.body).toBe(winner.body.playbook.text);
    const active = (await list(org, org.admin, "active")).body.playbooks.find((item) => item.playbook_id === id);
    expect(active?.text).toBe(winner.body.playbook.text);
    // A dismiss after the publish finished is refused as decided, not busy.
    expect((await act(org, org.admin, id, "dismiss")).body.error).toBe("playbook_closed");
  });

  it("changes nothing when via is not web or chat, on retire, dismiss and withdraw", async () => {
    const { org, tess } = await world();
    const live = (await write(org, org.admin, { ...rule(org.teamA), required: true, publish: true })).body.playbook;
    const open = (await propose(org, tess, rule(org.teamA, { text: "Name branches after the ticket." }))).body.playbook;
    const before = await auditActions(org.ownerId);
    for (const [who, id, verb] of [
      [org.admin, live.playbook_id, "retire"],
      [org.admin, open.playbook_id, "dismiss"],
      [tess, open.playbook_id, "withdraw"],
    ] as const) {
      const refusedVia = await act(org, who, id, verb, { via: "invalid" });
      expect(refusedVia.status, verb).toBe(400);
    }
    expect(await auditActions(org.ownerId)).toEqual(before);
    const record = (await pull(tess, "", org.teamA)).body.records.find((item) => item.id === live.playbook_id) as unknown as { deleted: boolean; locked: boolean };
    expect(record).toMatchObject({ deleted: false, locked: true });
    expect((await list(org, org.admin, "active")).body.playbooks.map((item) => item.playbook_id)).toContain(live.playbook_id);
    expect((await list(org, org.admin, "candidates")).body.playbooks.map((item) => item.playbook_id)).toContain(open.playbook_id);
  });

  it("takes only sessions in the writer's telemetry scope as evidence, refused like an unknown one", async () => {
    const { org, bea, tess } = await world();
    await callJson(`/v1/organizations/${org.id}/policy`, { method: "PATCH", ...as(org.owner), body: { telemetry_level: 2 } });
    await session(org, bea.sub, "s_team_b");
    await session(org, tess.sub, "s_team_a");
    const outOfScope = await write(org, org.teamAdmin, rule(org.teamA, { evidence: [{ kind: "session", id: "s_team_b" }] }));
    const unknown = await write(org, org.teamAdmin, rule(org.teamA, { evidence: [{ kind: "session", id: "s_nowhere" }] }));
    expect(outOfScope.status).toBe(400);
    expect(outOfScope.body.detail).toBe(unknown.body.detail);
    expect((await write(org, org.admin, rule(org.teamA, { text: "Org admins see every session.", evidence: [{ kind: "session", id: "s_team_b" }] }))).status).toBe(201);
  });

  it("shows a member the rules that reach them, never the evidence or people behind them", async () => {
    const { org, tess } = await world();
    await callJson(`/v1/organizations/${org.id}/policy`, { method: "PATCH", ...as(org.owner), body: { telemetry_level: 2 } });
    await session(org, org.admin.sub, "s_admins_own");
    const made = await write(org, org.admin, { ...rule(org.ownerId, { reason: "Seen in the admin's session.", evidence: [{ kind: "session", id: "s_admins_own" }] }), publish: true });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const reaching = (await mine(org, tess)).body.active.find((item) => item.playbook_id === made.body.playbook.playbook_id) as unknown as Record<string, unknown>;
    expect(reaching).toMatchObject({ title: "Use bun test", text: made.body.playbook.text, required: false });
    for (const field of ["evidence", "reason", "author_person_id", "decided_by", "comment", "primary_metric"]) expect(reaching, field).not.toHaveProperty(field);
    expect(JSON.stringify(reaching)).not.toContain("s_admins_own");
  });
});

describe("reviewing before publishing (#1440 P6)", () => {
  interface Review {
    reach: { sessions: number; people: number; days: number };
    context: { tokens: number; live_tokens: number; budget: number };
    conflicts: { playbook_id: string; title: string; overlap: number }[];
  }
  const review = (org: Org, who: Person, id: string) => callJson<Review>(`/v1/organizations/${org.id}/playbooks/${id}/review`, as(who));

  it("shows the context cost against the budget and the live rules it overlaps", async () => {
    const { org, tess } = await world();
    const live = await write(org, org.admin, { ...rule(org.teamA), text: "Run tests with bun test in payments, never npm test.", publish: true });
    const orgWide = await write(org, org.admin, { ...rule(org.ownerId), title: "Logs", text: "Never log secrets or tokens.", publish: true });
    const other = await write(org, org.admin, { ...rule(org.teamB), title: "B", text: "Run tests with bun test in payments, never npm.", publish: true });
    expect(other.status).toBe(201);
    const proposal = (await propose(org, tess, { ...rule(org.teamA), title: "Bun", text: "In payments run tests with bun test and never npm test." })).body.playbook;
    const answer = await review(org, org.teamAdmin, proposal.playbook_id);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.body.context).toEqual({
      tokens: Math.ceil(proposal.text.length / 4),
      live_tokens: Math.ceil(live.body.playbook.text.length / 4) + Math.ceil(orgWide.body.playbook.text.length / 4),
      budget: 2000,
    });
    expect(answer.body.conflicts.map((item) => item.playbook_id)).toEqual([live.body.playbook.playbook_id]);
    expect(answer.body.conflicts[0]?.overlap).toBeGreaterThanOrEqual(0.5);
    expect(answer.body.reach).toEqual({ sessions: 0, people: 0, days: 28 });
    expect((await review(org, tess, proposal.playbook_id)).status).toBe(404);
  });

  it("replaces a live rule on publish: the old one retires and leaves the team's records", async () => {
    const { org, tess } = await world();
    const old = (await write(org, org.admin, { ...rule(org.teamA), required: true, publish: true })).body.playbook;
    const next = (await propose(org, tess, { ...rule(org.teamA), title: "Bun everywhere", text: "Use bun test for every package." })).body.playbook;
    const published = await act(org, org.teamAdmin, next.playbook_id, "publish", { replaces: old.playbook_id });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    const replaced = (await callJson<Answer>(`/v1/organizations/${org.id}/playbooks/${old.playbook_id}`, as(org.admin))).body.playbook;
    expect(replaced.status).toBe("retired");
    const records = (await pull(tess, "", org.teamA)).body.records;
    expect(records.find((item) => item.id === old.playbook_id)?.deleted).toBe(true);
    expect(records.find((item) => item.id === next.playbook_id)?.deleted).toBeFalsy();
    const actions = await auditActions(org.ownerId);
    expect(actions.filter((item) => item.action === "playbook.retire").map((item) => item.detail.replaced_by)).toEqual([next.playbook_id]);
  });

  it("sums the desktop's team section in UTF-8 bytes, with each owner's name, as the chat will carry it", async () => {
    const { org, tess } = await world();
    const live = (await write(org, org.admin, { ...rule(org.teamA), text: "é".repeat(800), publish: true })).body.playbook;
    const orgWide = (await write(org, org.admin, { ...rule(org.ownerId), title: "Logs", text: "Never log secrets.", path_globs: ["api/**"], publish: true })).body.playbook;
    const proposal = (await propose(org, tess, { ...rule(org.teamA), title: "More", text: "Another rule." })).body.playbook;
    const answer = await callJson<{ section: { bytes: number; budget: number; owner_name: string | null } }>(
      `/v1/organizations/${org.id}/playbooks/${proposal.playbook_id}/review`,
      as(org.teamAdmin),
    );
    const names = await env.DB.prepare("SELECT id, name FROM owners WHERE id IN (?1, ?2)").bind(org.ownerId, org.teamA).all<{ id: string; name: string }>();
    const nameOf = (id: string) => names.results.find((row) => row.id === id)?.name ?? null;
    const lineOf = (item: typeof live) =>
      bytesOf(teamLine({ id: item.playbook_id, required: item.required, owner_name: nameOf(item.target_owner_id), path_globs: item.path_globs, rule_kind: item.rule_kind, text: item.text })) + 1;
    expect(answer.body.section).toEqual({ bytes: bytesOf(TEAM_HEADING) + lineOf(live) + lineOf(orgWide), budget: 2000, owner_name: nameOf(org.teamA) });
    // 800 two-byte characters: well under 2,000 tokens, but most of the section's bytes.
    expect(answer.body.section.bytes).toBeGreaterThan(1600);
  });

  it("refuses a replacement that is not live on the same team, and publishes nothing", async () => {
    const { org, tess } = await world();
    const elsewhere = (await write(org, org.admin, { ...rule(org.teamB), publish: true })).body.playbook;
    const candidate = (await propose(org, tess, { ...rule(org.teamA), title: "Other", text: "Lint before push." })).body.playbook;
    for (const replaces of [elsewhere.playbook_id, candidate.playbook_id, `pbk_${"0".repeat(32)}`]) {
      const answer = await act(org, org.admin, candidate.playbook_id, "publish", { replaces });
      expect([answer.status, answer.body.error], replaces).toEqual([409, "replaces_invalid"]);
    }
    expect((await act(org, org.admin, candidate.playbook_id, "publish", { replaces: "nope" })).status).toBe(400);
    const still = (await callJson<Answer>(`/v1/organizations/${org.id}/playbooks/${candidate.playbook_id}`, as(org.admin))).body.playbook;
    expect(still.status).toBe("candidate");
  });
});
