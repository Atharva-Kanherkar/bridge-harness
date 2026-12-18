// Whether a playbook helped (#1440 P6), through the Worker and the store:
// adherence from rule.delivered, the verdict from seeded rollups, flagging,
// keeping, and who may read a card. The store is seeded directly, with the
// playbook published 30 days ago, so a month of before and after exists.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTelemetry } from "../src/org-telemetry";
import type { MeasureResult } from "../src/playbook-measure";
import { callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const { organization } = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("kid-playbook-results");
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

const DAY = 86_400_000;
const as = (who: Person) => ({ token: who.token, device: who.device });
const storeOf = (orgId: string) => env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(orgId));
const dayAt = (base: number, offset: number) => new Date(base + offset * DAY).toISOString().slice(0, 10);

interface Card {
  result: MeasureResult | null;
  flag_reason: string | null;
  error?: string;
}

async function publishRule(org: Org, target: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const made = await callJson<{ playbook: { playbook_id: string } }>(`/v1/organizations/${org.id}/playbooks`, {
    method: "POST",
    ...as(org.admin),
    body: {
      kind: "rule",
      target_owner_id: target,
      title: "Wrap errors",
      text: "Wrap every error with context before returning it.",
      primary_metric: { kind: "turn_failure_rate" },
      publish: true,
      ...overrides,
    },
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body.playbook.playbook_id;
}

interface Seed {
  /** Turn failure rate of the target team before and after publishing, and of everyone else. */
  before: number;
  after: number;
  others: number;
  /** People in the target team and outside it. */
  team: number;
  rest: number;
  /** Share of the team's sessions after publishing that got the rule. */
  delivered: number;
  /** The level the team's sessions were sent at: below 2 nothing reports a delivery. Default 2. */
  level?: number;
  /** Deliveries land in a session started before publishing, not the day's own. */
  intoOldSessions?: boolean;
}

/**
 * Publish 30 days ago and seed days -56 to +29: one session of ten turns a
 * day per person, failures at the rates asked, and rule.delivered for the
 * share asked of the team's sessions since.
 */
async function seed(org: Org, playbookId: string, teamId: string, s: Seed): Promise<void> {
  await runInDurableObject(storeOf(org.id), (_store: OrgTelemetry, state) => {
    const sql = state.storage.sql;
    // Published at the start of its day, so the first day's 12:00 session is
    // after it whatever time the test runs.
    const published = Math.floor((Date.now() - 30 * DAY) / DAY) * DAY;
    const publishedIso = new Date(published).toISOString();
    sql.exec("UPDATE playbooks SET published_at = ? WHERE playbook_id = ?", publishedIso, playbookId);
    const people = [
      ...Array.from({ length: s.team }, (_, n) => ({ id: `user_team_${n}`, team: true })),
      ...Array.from({ length: s.rest }, (_, n) => ({ id: `user_rest_${n}`, team: false })),
    ];
    let event = 0;
    for (let offset = -56; offset < 30; offset += 1) {
      const day = dayAt(published, offset);
      for (const person of people) {
        sql.exec(
          `INSERT INTO rollup_daily (day, person_id, harness, model, repo, billing_mode, sessions, turns, estimated_microusd, cost_microusd)
           VALUES (?, ?, 'claude', 'm', 'acme/api', 'subscription', 1, 10, 400000, 400000)`,
          day,
          person.id,
        );
        if (person.team) {
          sql.exec(
            `INSERT INTO rollup_team_person_daily (day, team_id, person_id, harness, model, repo, billing_mode, sessions, turns)
             VALUES (?, ?, ?, 'claude', 'm', 'acme/api', 'subscription', 1, 10)`,
            day,
            teamId,
            person.id,
          );
        }
        const rate = person.team ? (offset < 0 ? s.before : s.after) : s.others;
        const at = `${day}T12:00:00.000Z`;
        // Ingest rolls failed turns up as it stores them; the seed does both.
        sql.exec("INSERT INTO rollup_outcome_daily (day, person_id, turn_failures) VALUES (?, ?, ?)", day, person.id, Math.round(rate * 10));
        for (let n = 0; n < Math.round(rate * 10); n += 1) {
          event += 1;
          sql.exec(
            "INSERT INTO events (event_id, kind, at, person_id, device_id, team_ids, level) VALUES (?, 'turn.failed', ?, ?, 'dev', '[]', 2)",
            `00000000-0000-8000-8000-${String(event).padStart(12, "0")}`,
            at,
            person.id,
          );
        }
        if (person.team && offset >= 0) {
          const session = `s_${person.id}_${offset}`;
          const level = s.level ?? 2;
          sql.exec("INSERT INTO sessions (person_id, session_id, harness, started_at, first_at) VALUES (?, ?, 'claude', ?, ?)", person.id, session, at, at);
          event += 1;
          sql.exec(
            "INSERT INTO events (event_id, kind, at, person_id, device_id, team_ids, session_id, level) VALUES (?, 'session.started', ?, ?, 'dev', '[]', ?, ?)",
            `00000000-0000-8000-8000-${String(event).padStart(12, "0")}`,
            at,
            person.id,
            session,
            level,
          );
          // The first `delivered` share of each person's days got the rule.
          if (level >= 2 && offset < Math.round(s.delivered * 30)) {
            const into = s.intoOldSessions ? `s_${person.id}_old` : session;
            if (s.intoOldSessions && offset === 0) {
              const old = new Date(published - 3 * DAY).toISOString();
              sql.exec("INSERT INTO sessions (person_id, session_id, harness, started_at, first_at) VALUES (?, ?, 'claude', ?, ?)", person.id, into, old, old);
            }
            event += 1;
            sql.exec(
              "INSERT INTO events (event_id, kind, at, person_id, device_id, team_ids, session_id, rules, level) VALUES (?, 'rule.delivered', ?, ?, 'dev', '[]', ?, ?, 2)",
              `00000000-0000-8000-8000-${String(event).padStart(12, "0")}`,
              at,
              person.id,
              into,
              JSON.stringify([{ owner_id: teamId, record_id: playbookId }]),
            );
          }
        }
      }
    }
  });
}

const card = (org: Org, who: Person, id: string) => callJson<Card>(`/v1/organizations/${org.id}/playbooks/${id}/results`, as(who));
const run = (orgId: string, nowMs: number) =>
  runInDurableObject(storeOf(orgId), (store: OrgTelemetry) => store.runPlaybookMeasure(orgId, nowMs)) as Promise<{ measured: number; flagged: number }>;
const statusOf = (org: Org, id: string) =>
  callJson<{ playbook: { status: string } }>(`/v1/organizations/${org.id}/playbooks/${id}`, as(org.admin)).then((answer) => answer.body.playbook.status);

describe("a playbook's before and after card", () => {
  it("says a rule the team got likely helped, with adherence, last use and guardrails", async () => {
    const org = await organization();
    const id = await publishRule(org, org.teamA);
    await seed(org, id, org.teamA, { before: 0.3, after: 0.1, others: 0.3, team: 6, rest: 6, delivered: 0.8 });
    const answer = await card(org, org.admin, id);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const result = answer.body.result;
    expect(result?.verdict).toBe("likely_helped");
    expect(result?.estimate).toBeCloseTo(-0.2, 5);
    expect(result?.interval?.[1]).toBeLessThan(0);
    expect(result?.adherence).toBeCloseTo(24 / 30, 5);
    expect(result?.adoption).toBe("adopted");
    expect(result?.never_used).toBe(false);
    expect(result?.last_used).toMatch(/T12:00:00.000Z$/);
    expect(result?.counts.treatment.before).toEqual({ sessions: 6 * 28, people: 6 });
    expect(result?.guardrails.cost_per_session).toEqual({ before: 400000, after: 400000 });
    expect(result?.novelty?.weeks_1_2).toBeCloseTo(0.1, 5);
  });

  it("flags a rule that likely hurt, audits it, and lets an admin keep it", async () => {
    const org = await organization();
    const id = await publishRule(org, org.teamA);
    await seed(org, id, org.teamA, { before: 0.1, after: 0.4, others: 0.1, team: 6, rest: 6, delivered: 0.9 });
    expect(await run(org.id, Date.now())).toEqual({ measured: 1, flagged: 1 });
    expect(await statusOf(org, id)).toBe("flagged");
    const stored = await card(org, org.admin, id);
    expect([stored.body.result?.verdict, stored.body.flag_reason]).toEqual(["likely_hurt", "hurt"]);
    const flag = await env.DB.prepare("SELECT actor_person_id AS actor, detail FROM audit_events WHERE action = 'playbook.flag' AND org_id = ?1").bind(org.id).first<{ actor: string | null; detail: string }>();
    expect(flag?.actor).toBeNull();
    expect(JSON.parse(flag?.detail ?? "{}")).toEqual({ playbook_id: id, reason: "hurt", verdict: "likely_hurt" });

    expect((await callJson(`/v1/organizations/${org.id}/playbooks/${id}:keep`, { method: "POST", ...as(org.member), body: {} })).status).toBe(404);
    const kept = await callJson<{ playbook: { status: string } }>(`/v1/organizations/${org.id}/playbooks/${id}:keep`, { method: "POST", ...as(org.admin), body: { comment: "A known slow week" } });
    expect(kept.body.playbook.status).toBe("active");
    expect((await card(org, org.admin, id)).body.flag_reason).toBeNull();
    const again = await callJson<{ error: string }>(`/v1/organizations/${org.id}/playbooks/${id}:keep`, { method: "POST", ...as(org.admin), body: {} });
    expect([again.status, again.body.error]).toEqual([409, "playbook_closed"]);
    const actions = await env.DB.prepare("SELECT action FROM audit_events WHERE org_id = ?1 AND action = 'playbook.keep'").bind(org.id).all();
    expect(actions.results).toHaveLength(1);
  });

  it("gives a small team not enough data, with counts and no rate", async () => {
    const org = await organization();
    const id = await publishRule(org, org.teamA);
    await seed(org, id, org.teamA, { before: 0.3, after: 0.1, others: 0.3, team: 2, rest: 6, delivered: 0.8 });
    const result = (await card(org, org.admin, id)).body.result;
    expect([result?.verdict, result?.reason]).toEqual(["not_enough_data", "too_few_people"]);
    expect(result?.estimate).toBeUndefined();
    expect(result?.interval).toBeUndefined();
    expect(result?.counts.treatment.after.people).toBe(2);
  });

  it("has no comparison for an organization-wide playbook", async () => {
    const org = await organization();
    const id = await publishRule(org, org.ownerId);
    await seed(org, id, org.teamA, { before: 0.3, after: 0.1, others: 0.3, team: 6, rest: 6, delivered: 0.8 });
    const result = (await card(org, org.admin, id)).body.result;
    expect([result?.verdict, result?.reason, result?.counts.comparison]).toEqual(["not_enough_data", "no_comparison", null]);
  });

  it("flags a rule nobody got after two weeks of a busy team", async () => {
    const org = await organization();
    const id = await publishRule(org, org.teamA);
    await seed(org, id, org.teamA, { before: 0.3, after: 0.3, others: 0.3, team: 6, rest: 6, delivered: 0 });
    expect(await run(org.id, Date.now())).toEqual({ measured: 1, flagged: 1 });
    const stored = await card(org, org.admin, id);
    expect([stored.body.flag_reason, stored.body.result?.never_used, stored.body.result?.reason]).toEqual(["unused", true, "not_adopted"]);
  });

  it("measures only live playbooks, and shows a card only to an admin of the target", async () => {
    const org = await organization();
    const candidate = await callJson<{ playbook: { playbook_id: string } }>(`/v1/organizations/${org.id}/playbooks`, {
      method: "POST",
      ...as(org.admin),
      body: { kind: "rule", target_owner_id: org.teamA, title: "Draft", text: "Not yet published." },
    });
    expect(await run(org.id, Date.now())).toEqual({ measured: 0, flagged: 0 });
    expect((await card(org, org.admin, candidate.body.playbook.playbook_id)).body.result).toBeNull();
    const id = await publishRule(org, org.teamA);
    expect((await card(org, org.teamAdmin, id)).status).toBe(200);
    expect((await card(org, org.member, id)).status).toBe(404);
    expect((await callJson(`/v1/organizations/${org.id}/playbooks/${id}/review`, as(org.member))).status).toBe(404);
  });
});

const OWNER = { personId: "user_owner", deviceId: "dev_owner" };
const resultsRows = (orgId: string) =>
  runInDurableObject(storeOf(orgId), (_store: OrgTelemetry, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM playbook_results").one().n);

describe("the #1591 review: what a card may claim", () => {

  it("drops a stored card with the telemetry it was counted from", async () => {
    const org = await organization();
    const id = await publishRule(org, org.teamA);
    await seed(org, id, org.teamA, { before: 0.3, after: 0.1, others: 0.3, team: 6, rest: 6, delivered: 0.8 });
    await run(org.id, Date.now());
    expect((await card(org, org.admin, id)).body.result?.verdict).toBe("likely_helped");
    await storeOf(org.id).eraseTelemetry(org.id, OWNER, Date.now());
    expect(await resultsRows(org.id)).toBe(0);
    const after = (await card(org, org.admin, id)).body.result;
    expect([after?.verdict, after?.reason, after?.counts.treatment.after.sessions]).toEqual(["not_enough_data", "too_few_sessions", 0]);
  });

  it("drops stored cards when one person's telemetry is deleted", async () => {
    const org = await organization();
    const id = await publishRule(org, org.teamA);
    await seed(org, id, org.teamA, { before: 0.3, after: 0.1, others: 0.3, team: 6, rest: 6, delivered: 0.8 });
    await run(org.id, Date.now());
    expect(await resultsRows(org.id)).toBe(1);
    await storeOf(org.id).deletePersonTelemetry(org.id, "user_team_0", "all", OWNER, false, Date.now());
    expect(await resultsRows(org.id)).toBe(0);
    expect((await card(org, org.admin, id)).body.result?.counts.treatment.after.people).toBe(5);
  });

  it("counts a delivery only in the session it went to, among the sessions since publishing", async () => {
    const org = await organization();
    const id = await publishRule(org, org.teamA);
    // Every delivery went into one session each person started before publishing.
    await seed(org, id, org.teamA, { before: 0.3, after: 0.1, others: 0.3, team: 6, rest: 6, delivered: 1, intoOldSessions: true });
    const result = (await card(org, org.admin, id)).body.result;
    expect([result?.adherence, result?.adoption, result?.verdict, result?.reason]).toEqual([0, "not_adopted", "not_enough_data", "not_adopted"]);
  });

  it("flags nothing unused and claims no adoption when the team sends below Activity", async () => {
    const org = await organization();
    const id = await publishRule(org, org.teamA);
    await seed(org, id, org.teamA, { before: 0.3, after: 0.3, others: 0.3, team: 6, rest: 6, delivered: 0, level: 1 });
    expect(await run(org.id, Date.now())).toEqual({ measured: 1, flagged: 0 });
    expect(await statusOf(org, id)).toBe("active");
    const result = (await card(org, org.admin, id)).body.result;
    expect([result?.adoption, result?.adherence, result?.never_used, result?.reason]).toEqual(["unknown", null, false, "delivery_unknown"]);
  });

  it("keeps the verdict when retention removes the events behind the before window", async () => {
    const org = await organization();
    const id = await publishRule(org, org.teamA);
    // The team started worse than everyone else: losing both baselines to retention would erase that.
    await seed(org, id, org.teamA, { before: 0.3, after: 0.1, others: 0.1, team: 6, rest: 6, delivered: 0.8 });
    await run(org.id, Date.now());
    const first = (await card(org, org.admin, id)).body.result;
    await runInDurableObject(storeOf(org.id), (_store: OrgTelemetry, state) => {
      // Everything before publishing expires; the after window is untouched.
      state.storage.sql.exec("DELETE FROM events WHERE at < ?", new Date(Math.floor((Date.now() - 30 * DAY) / DAY) * DAY).toISOString());
    });
    await run(org.id, Date.now());
    const later = (await card(org, org.admin, id)).body.result;
    expect(first?.verdict).toBe("likely_helped");
    expect([later?.verdict, later?.estimate]).toEqual([first?.verdict, first?.estimate]);
    expect(later?.adherence).toBeCloseTo(first?.adherence ?? -1, 5);
  });

  it("measures every live playbook over two days when there are more than the daily cap", async () => {
    const org = await organization();
    const id = await publishRule(org, org.teamA);
    await runInDurableObject(storeOf(org.id), (_store: OrgTelemetry, state) => {
      const sql = state.storage.sql;
      // Copies of the live one, each published a minute earlier, by column name.
      const changed: Record<string, string> = {
        playbook_id: "'pbk_' || printf('%032d', ?1)",
        text: "text || ?1",
        content_hash: "content_hash || ?1",
        published_at: "?2",
      };
      const columns = sql.exec<{ name: string }>("PRAGMA table_info(playbooks)").toArray().map((column) => column.name);
      const values = columns.map((name) => changed[name] ?? name);
      for (let n = 1; n <= 50; n += 1) {
        sql.exec(
          `INSERT INTO playbooks (${columns.join(", ")}) SELECT ${values.join(", ")} FROM playbooks WHERE playbook_id = ?3`,
          String(n),
          new Date(Date.now() - n * 60_000).toISOString(),
          id,
        );
      }
    });
    expect((await run(org.id, Date.now())).measured).toBe(50);
    expect((await run(org.id, Date.now() + DAY)).measured).toBe(50);
    expect(await resultsRows(org.id)).toBe(51);
  });
});
