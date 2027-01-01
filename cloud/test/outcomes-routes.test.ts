// Outcomes (Team Dashboard 17) through the Worker: who reads them, what a team admin is scoped to, the Activity
// gate, and the figures on a seeded organization (10 linked pull requests, 7 merged).

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTelemetry } from "../src/org-telemetry";
import { callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { join, manage, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const { person, organization } = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("kid-outcomes");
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

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const dayAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
/** Noon UTC `days` ago, plus `hours`. */
const at = (days: number, hours = 0) => new Date(Date.parse(`${dayAgo(days)}T12:00:00.000Z`) + hours * HOUR_MS).toISOString();
const as = (who: Person) => ({ token: who.token, device: who.device });
const storeOf = (orgId: string) => env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(orgId));

interface Figures {
  prs: number;
  merged: number;
  closed: number;
  open: number;
  merge_rate: number | null;
  median_hours_to_merge: number | null;
  billed_per_merged_microusd: number | null;
  api_equivalent_per_merged_microusd: number | null;
  reviewed: number;
  findings_per_reviewed: number | null;
}

interface Outcomes {
  state: string;
  level: number;
  from: string;
  to: string;
  totals: Figures;
  by_team: (Figures & { team_id: string; name: string | null })[];
  by_repo: (Figures & { repo: string })[];
  by_harness: (Figures & { harness: string })[];
}

async function world() {
  const org = await organization();
  const tess = await person("tess");
  const bea = await person("bea");
  for (const who of [tess, bea]) await join(org, who, org.ownerId);
  await join(org, tess, org.teamA);
  await join(org, bea, org.teamB);
  await level(org, 2);
  return { org, tess, bea };
}

const level = (org: Org, telemetry_level: number) =>
  callJson(`/v1/organizations/${org.id}/policy`, { method: "PATCH", ...as(org.owner), body: { telemetry_level } });

const read = (org: Org, who: Person, query = `from=${dayAgo(29)}&to=${dayAgo(0)}`) =>
  callJson<Outcomes>(`/v1/organizations/${org.id}/outcomes?${query}`, as(who));

let eventCount = 0;

interface Link {
  person: string;
  team: string;
  session: string;
  repo?: string;
  number: number;
  at: string;
  state?: string;
  findings?: number;
}

/** A session that started at `startedAt`, with one api_key turn and one subscription turn priced as given. */
async function session(org: Org, personId: string, sessionId: string, startedAt: string, billed: number | null, apiEquivalent: number | null) {
  await runInDurableObject(storeOf(org.id), (_store: OrgTelemetry, state) => {
    const sql = state.storage.sql;
    sql.exec(
      "INSERT INTO sessions (person_id, session_id, harness, repo, started_at, first_at, turns, tool_calls, tool_failures) VALUES (?, ?, 'claude', 'acme/api', ?, ?, 2, 0, 0)",
      personId,
      sessionId,
      startedAt,
      startedAt,
    );
    for (const [mode, cost] of [
      ["api_key", billed === null ? null : { reported_microusd: billed }],
      ["subscription", apiEquivalent === null ? null : { estimated_microusd: apiEquivalent }],
    ] as const) {
      if (cost === null) continue;
      sql.exec(
        `INSERT INTO events (event_id, kind, at, person_id, device_id, team_ids, session_id, harness, billing_mode, cost, level)
         VALUES (?, 'turn.usage', ?, ?, 'device_mac', '[]', ?, 'claude', ?, ?, 1)`,
        `turn_${(eventCount += 1)}`,
        startedAt,
        personId,
        sessionId,
        mode,
        JSON.stringify(cost),
      );
    }
  });
}

async function linked(org: Org, links: Link[]) {
  await runInDurableObject(storeOf(org.id), (_store: OrgTelemetry, state) => {
    for (const link of links) {
      const pr: Record<string, unknown> = { repo: link.repo ?? "acme/api", number: link.number, state: link.state ?? "open" };
      if (link.findings !== undefined) pr.findings = link.findings;
      state.storage.sql.exec(
        `INSERT INTO events (event_id, kind, at, person_id, device_id, team_ids, session_id, harness, pr, level)
         VALUES (?, 'pr.linked', ?, ?, 'device_mac', ?, ?, 'claude', ?, 2)`,
        `pr_${(eventCount += 1)}`,
        link.at,
        link.person,
        JSON.stringify([link.team]),
        link.session,
        JSON.stringify(pr),
      );
    }
  });
}

/** Ten pull requests Tess linked in team A, the first seven merged a day after their session started. */
async function tenLinked(org: Org, tess: Person) {
  const links: Link[] = [];
  for (let n = 1; n <= 10; n += 1) {
    await session(org, tess.sub, `s_${n}`, at(10), 1_000 * n, 10_000 * n);
    links.push({ person: tess.sub, team: org.teamA, session: `s_${n}`, number: n, at: at(10, 1) });
    if (n <= 7) links.push({ person: tess.sub, team: org.teamA, session: `s_${n}`, number: n, at: at(9), state: "merged" });
  }
  await linked(org, links);
}

describe("outcomes", () => {
  it("gives 10 linked and 7 merged as 70%, with billed and API-equivalent per merged PR apart", async () => {
    const { org, tess } = await world();
    await tenLinked(org, tess);
    const answer = await read(org, org.owner);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.body.state).toBe("ready");
    // Sessions 1..7 hold 28,000 billed and 280,000 API-equivalent; each over 7 merged.
    expect(answer.body.totals).toEqual({
      prs: 10,
      merged: 7,
      closed: 0,
      open: 3,
      merge_rate: 0.7,
      median_hours_to_merge: 24,
      billed_per_merged_microusd: 4_000,
      api_equivalent_per_merged_microusd: 40_000,
      reviewed: 0,
      findings_per_reviewed: null,
    });
    expect(answer.body.by_team).toEqual([expect.objectContaining({ team_id: org.teamA, name: "A", prs: 10, merged: 7, merge_rate: 0.7 })]);
    expect(answer.body.by_repo).toEqual([expect.objectContaining({ repo: "acme/api", prs: 10 })]);
    expect(answer.body.by_harness).toEqual([expect.objectContaining({ harness: "claude", prs: 10 })]);
    expect(JSON.stringify(answer.body)).not.toMatch(/lines|commit|person/i);
  });

  it("leaves out a pull request first linked before the range", async () => {
    const { org, tess } = await world();
    await session(org, tess.sub, "s_old", at(40), 500, null);
    await linked(org, [
      { person: tess.sub, team: org.teamA, session: "s_old", number: 1, at: at(40) },
      { person: tess.sub, team: org.teamA, session: "s_old", number: 1, at: at(5), state: "merged" },
      { person: tess.sub, team: org.teamA, session: "s_old", number: 2, at: at(5) },
    ]);
    const { body } = await read(org, org.owner);
    expect(body.totals).toMatchObject({ prs: 1, merged: 0, open: 1, billed_per_merged_microusd: null });
  });

  it("scopes a team admin to their people and teams, and answers 404 to guests and outsiders", async () => {
    const { org, tess, bea } = await world();
    await tenLinked(org, tess);
    await session(org, bea.sub, "s_bea", at(3), 9_000, null);
    await linked(org, [
      { person: bea.sub, team: org.teamB, session: "s_bea", number: 50, repo: "acme/web", at: at(3) },
      { person: bea.sub, team: org.teamB, session: "s_bea", number: 51, repo: "acme/web", at: at(3), state: "merged" },
    ]);
    const owner = (await read(org, org.owner)).body;
    expect(owner.totals.prs).toBe(12);
    expect(owner.by_team.map((group) => group.team_id).toSorted()).toEqual([org.teamA, org.teamB].toSorted());
    const teamAdmin = await read(org, org.teamAdmin);
    expect(teamAdmin.status).toBe(200);
    expect(teamAdmin.body.totals.prs).toBe(10);
    expect(teamAdmin.body.by_team.map((group) => group.team_id)).toEqual([org.teamA]);
    expect(teamAdmin.body.by_repo.map((group) => group.repo)).toEqual(["acme/api"]);
    // Neither is managed by the organization, so it records nothing of theirs.
    expect((await read(org, org.member)).status).toBe(404);
    expect((await read(org, tess)).status).toBe(404);
    const outsider = await person("outsider");
    expect((await read(org, outsider)).status).toBe(404);
  });

  it("gives a member their own outcomes, and the totals the organization shares", async () => {
    const { org, tess, bea } = await world();
    await manage(tess, org.id);
    await tenLinked(org, tess);
    await session(org, bea.sub, "s_bea", at(3), 9_000, null);
    await linked(org, [{ person: bea.sub, team: org.teamB, session: "s_bea", number: 50, repo: "acme/web", at: at(3), state: "merged" }]);
    const share = (telemetry_member_visibility: string) =>
      callJson(`/v1/organizations/${org.id}/policy`, { method: "PATCH", ...as(org.owner), body: { telemetry_member_visibility } });
    await share("own");
    const own = await read(org, tess);
    expect(own.status).toBe(200);
    expect(own.body.totals.prs).toBe(10);
    expect(own.body.by_repo.map((group) => group.repo)).toEqual(["acme/api"]);
    await share("org_totals");
    const shared = (await read(org, tess)).body;
    expect(shared.totals).toEqual((await read(org, org.owner)).body.totals);
    expect((await read(org, org.teamAdmin)).body.totals).toEqual(shared.totals);
    expect(shared.by_team.map((group) => group.team_id)).toEqual([org.teamA]);
    expect(JSON.stringify(shared)).not.toContain(bea.sub);
  });

  it("says Outcomes needs Activity below level 2, with no figures", async () => {
    const { org, tess } = await world();
    await tenLinked(org, tess);
    await level(org, 1);
    const { status, body } = await read(org, org.owner);
    expect(status).toBe(200);
    expect(body).toEqual({ state: "needs_activity", level: 1, from: dayAgo(29), to: dayAgo(0) });
  });

  it("times a merge from the earliest linked session and averages findings over reviewed PRs", async () => {
    const { org, tess } = await world();
    await session(org, tess.sub, "s_early", at(6), null, null);
    await session(org, tess.sub, "s_late", at(5), null, null);
    await linked(org, [
      { person: tess.sub, team: org.teamA, session: "s_late", number: 1, at: at(5, 1) },
      { person: tess.sub, team: org.teamA, session: "s_early", number: 1, at: at(5, 2), findings: 7 },
      { person: tess.sub, team: org.teamA, session: "s_late", number: 1, at: at(4), state: "merged", findings: 3 },
      { person: tess.sub, team: org.teamA, session: "s_late", number: 2, at: at(5, 1), findings: 1 },
      { person: tess.sub, team: org.teamA, session: "s_late", number: 3, at: at(5, 1) },
    ]);
    const { body } = await read(org, org.owner);
    // PR 1 merged 48 hours after s_early started, though s_late is the one that saw the merge.
    expect(body.totals.median_hours_to_merge).toBe(48);
    // PR 1's latest count is 3, PR 2's is 1; PR 3 was never reviewed.
    expect(body.totals).toMatchObject({ reviewed: 2, findings_per_reviewed: 2 });
  });

  it("refuses a range that runs backwards and an unknown query key", async () => {
    const { org } = await world();
    expect((await read(org, org.owner, `from=${dayAgo(1)}&to=${dayAgo(5)}`)).status).toBe(400);
    expect((await read(org, org.owner, "person=x")).status).toBe(400);
  });
});
