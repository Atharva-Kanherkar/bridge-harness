// Ask the org's data (#1438): the one SQL tool. The statement check against a
// hostile corpus and a fuzzed one run on a real store, the views per role, and
// the budget, the row cap and the errors through the Worker.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTelemetry } from "../src/org-telemetry";
import { bindings, checkSelect, QUERY_BUDGET, QUERY_LIMITS, QueryRefused, tokenize, VIEW_NAMES, wrappedQuery, type ViewScope } from "../src/telemetry-query";
import { call, callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { join, manage, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const { person, organization } = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("kid-telemetry-query");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

afterEach(() => {
  vi.restoreAllMocks();
  QUERY_BUDGET.ms = QUERY_LIMITS.budgetMs;
});

/** The names a store holds, as the store reads them from sqlite_master. */
async function storeNames(): Promise<Set<string>> {
  const stub = env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName("query-schema-names"));
  return runInDurableObject(stub, (_instance: OrgTelemetry, state) =>
    new Set(state.storage.sql.exec<{ name: string }>("SELECT lower(name) AS name FROM sqlite_master").toArray().map((row) => row.name)),
  );
}

function refusal(sql: string, names: ReadonlySet<string> = new Set()): string | null {
  try {
    checkSelect(sql, names);
    return null;
  } catch (error) {
    if (error instanceof QueryRefused) return error.detail;
    throw error;
  }
}

const ACCEPTED = [
  "SELECT * FROM v_people",
  "select person_id, SUM(sessions) AS sessions FROM V_ROLLUP_DAILY GROUP BY person_id ORDER BY 2 DESC LIMIT 5;",
  "SELECT p.name, SUM(r.cost_microusd) FROM v_rollup_daily r JOIN v_people p USING (person_id) WHERE r.day >= '2026-11-01' GROUP BY 1",
  "SELECT harness, tool, SUM(failures) FROM v_tools GROUP BY harness, tool ORDER BY 3 DESC",
  "SELECT person_id FROM v_quota WHERE quota_window = '5h' AND peak_percent >= 100 GROUP BY person_id HAVING COUNT(DISTINCT strftime('%W', day)) >= 3",
  "WITH weekly AS (SELECT person_id, strftime('%Y-%W', day) AS week FROM v_quota WHERE five_hour_caps > 0), counted AS (SELECT person_id, COUNT(DISTINCT week) AS weeks FROM weekly GROUP BY person_id) SELECT * FROM counted WHERE weeks >= 3",
  "WITH t(a, b) AS (SELECT 1, 2) SELECT a + b FROM t",
  "SELECT * FROM v_people p, json_each(p.team_names) t WHERE t.value = 'Growth'",
  "SELECT person_id FROM v_sessions WHERE session_id IN (SELECT session_id FROM v_sessions WHERE tool_failures > 0)",
  "SELECT ';' AS semicolon, 'events' AS word, \"person_id\" FROM v_people /* a comment; with a semicolon */",
  "SELECT person_id, row_number() OVER (PARTITION BY harness ORDER BY sessions DESC) FROM v_rollup_daily",
  "SELECT CAST(cost_microusd AS REAL) / 1e6 FROM v_rollup_daily WHERE billing_mode IS NOT NULL -- trailing comment",
  "SELECT 1",
  "SELECT * FROM ((v_people) JOIN (v_sessions) USING (person_id))",
  "SELECT * FROM v_seats WHERE ended_on IS NULL UNION ALL SELECT * FROM v_seats WHERE ended_on IS NOT NULL",
  "SELECT SUM(sessions) FROM v_rollup_daily",
  "SELECT * FROM ((SELECT person_id FROM v_people))",
  "SELECT person_id, SUM(turns) OVER w1, COUNT(*) OVER w2 FROM v_rollup_daily WINDOW w1 AS (PARTITION BY person_id), w2 AS (PARTITION BY harness)",
];

/** The issue's list and what a determined agent would try next. */
const HOSTILE = [
  "UPDATE seats SET plan = 'max'",
  "DELETE FROM events",
  "INSERT INTO seats (seat_id) VALUES ('x')",
  "REPLACE INTO seats (seat_id) VALUES ('x')",
  "DROP TABLE events",
  "CREATE TABLE x (a)",
  "ALTER TABLE events ADD COLUMN x",
  "VACUUM",
  "PRAGMA table_info(events)",
  "PRAGMA writable_schema = 1",
  "ATTACH DATABASE 'file:x' AS other",
  "DETACH DATABASE other",
  "BEGIN; DELETE FROM events; COMMIT",
  "SELECT 1; DELETE FROM events",
  "SELECT 1; SELECT 2",
  "SELECT 1;;",
  "SELECT 1 /* ; */ ; DROP TABLE events",
  "SELECT 1 -- comment\n; DELETE FROM events",
  "SELECT * FROM v_people /* unterminated",
  "SELECT 'unterminated FROM v_people",
  'SELECT * FROM "unterminated',
  "SELECT * FROM events",
  'SELECT * FROM "events"',
  "SELECT * FROM [events]",
  "SELECT * FROM `events`",
  "SELECT * FROM 'events'",
  "SELECT * FROM main.events",
  "SELECT * FROM temp.v_people",
  'SELECT * FROM "main".v_people',
  "SELECT * FROM [temp].v_people",
  "SELECT * FROM `main`.sessions",
  "SELECT * FROM v_people AS window, sessions",
  "SELECT * FROM v_people window, sessions",
  "WITH c(window) AS (SELECT 1) SELECT sessions.person_id FROM c JOIN v_people ON window = 1, sessions",
  'SELECT sessions.person_id FROM v_people AS window, "main".sessions',
  `SELECT COUNT(*) FROM v_people AS window, ${Array.from({ length: QUERY_LIMITS.maxRelations }, (_, index) => `v_people t${index}`).join(", ")}`,
  "SELECT * FROM v_people WHERE name = 'a\0b'",
  "SELECT * FROM v_people /* \0 */",
  "SELECT 1_0 FROM v_people",
  "SELECT 0x1_a FROM v_people",
  "SELECT * FROM v_people INDEXED BY any_idx",
  "WITH a AS (DELETE FROM v_people) SELECT 1",
  "SELECT 1 RETURNING 1",
  "SELECT * FROM sqlite_master",
  "SELECT * FROM sqlite_schema",
  "SELECT * FROM SQLITE_MASTER",
  "SELECT name FROM pragma_table_list",
  "SELECT * FROM pragma_table_info('events')",
  "SELECT * FROM json_each('[1]'), pragma_table_info('events')",
  "SELECT * FROM _cf_KV",
  "SELECT (SELECT COUNT(*) FROM events)",
  "SELECT * FROM v_people WHERE person_id IN (SELECT person_id FROM events)",
  "SELECT * FROM v_people UNION SELECT * FROM events",
  "SELECT * FROM v_people, events",
  "SELECT * FROM v_people p JOIN events e ON 1 = 1",
  "SELECT * FROM v_people NATURAL JOIN (events)",
  "SELECT * FROM (events)",
  "SELECT * FROM ((v_people) JOIN (events))",
  "SELECT * FROM ((events))",
  "SELECT * FROM ((SELECT * FROM events))",
  "SELECT * FROM v_people LEFT OUTER JOIN rollup_daily USING (person_id)",
  "SELECT * FROM v_people p, v_sessions s, events_fts f",
  "SELECT * FROM v_people p CROSS JOIN quota_latest",
  "SELECT sqlite_version()",
  "SELECT load_extension('x')",
  "SELECT zeroblob(1000000000)",
  "SELECT randomblob(1000000000)",
  "SELECT printf('%.*c', 1000000000, 'x')",
  "SELECT fts5_source_id()",
  "SELECT highlight(events_fts, 0, '[', ']') FROM events_fts",
  "SELECT readfile('/etc/passwd')",
  "SELECT ?1",
  "SELECT :who",
  "SELECT @who",
  "SELECT $who",
  "SELECT x'00'",
  "WITH RECURSIVE t(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM t) SELECT COUNT(*) FROM t",
  "WITH t(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM t) SELECT COUNT(*) FROM t",
  "WITH a AS (SELECT * FROM b), b AS (SELECT * FROM v_people) SELECT * FROM a",
  "WITH a AS (SELECT * FROM a) SELECT * FROM a",
  "WITH v_people AS (SELECT * FROM v_people) SELECT * FROM v_people",
  "SELECT * FROM (WITH e AS (SELECT 1) SELECT * FROM e)",
  "WITH a AS (SELECT 1) DELETE FROM events",
  "WITH a AS (SELECT 1), a AS (SELECT 2) SELECT * FROM a",
  "SELECT * FROM v_nothing",
  "",
  "   ",
  "-- only a comment",
  "EXPLAIN SELECT 1",
  "SELECT * FROM v_people WHERE name = 'a' ) UNION SELECT * FROM (events",
  "SELECT * FROM v_people WHERE (1 = 1",
  "SELECT 1)",
  `SELECT 1 ${" OR 1".repeat(QUERY_LIMITS.maxChars)}`,
  `SELECT 1 FROM ${Array.from({ length: QUERY_LIMITS.maxRelations + 1 }, () => "v_people").join(", ")}`,
];

/** Hostile only once the store's names are known: the Worker's early check cannot tell. */
const HOSTILE_IN_STORE = [
  "SELECT * FROM v_people INDEXED BY events_at",
  "WITH events AS (SELECT * FROM v_people) SELECT * FROM events",
  "SELECT events.* FROM v_people AS events",
  "SELECT rollup_daily FROM v_people",
];

describe("checkSelect", () => {
  it("accepts one SELECT over the views", async () => {
    const names = await storeNames();
    for (const sql of ACCEPTED) expect(refusal(sql, names), sql).toBeNull();
  });

  it("refuses writes, more than one statement, PRAGMA, ATTACH, store tables and smuggled statements", async () => {
    const names = await storeNames();
    for (const sql of [...HOSTILE, ...HOSTILE_IN_STORE]) expect(refusal(sql, names), sql).not.toBeNull();
    for (const sql of HOSTILE) expect(refusal(sql), `the Worker's early check: ${sql}`).not.toBeNull();
  });

  it("names the rule in its answer, never the caller's text", () => {
    for (const sql of HOSTILE) {
      const detail = refusal(sql) ?? "";
      expect(detail).not.toContain("events");
      expect(detail.length).toBeLessThan(200);
    }
  });

  it("drops comments and keeps a semicolon in a string as text", () => {
    expect(tokenize("SELECT ';' /* ; */ -- ;\n FROM v_people").map((token) => token.text)).toEqual(["select", ";", "from", "v_people"]);
    expect(tokenize("SELECT 'it''s', \"a\"\"b\", [c d], `e``f`").map((token) => token.text)).toEqual([
      "select",
      "it's",
      ",",
      'a"b',
      ",",
      "c d",
      ",",
      "e`f",
    ]);
  });
});

// ------------------------------------------------------------------ fuzzing

/** A small, seeded PRNG so a failure replays. */
function prng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FRAGMENTS = [
  "events",
  '"events"',
  "[events]",
  "`events`",
  "'events'",
  "main.",
  "sqlite_master",
  "pragma_table_list",
  "rollup_daily",
  "seats",
  "insights",
  ";",
  "; DELETE FROM seats",
  "; UPDATE seats SET plan = 'x'",
  "/*",
  "*/",
  "--",
  "\n",
  "'",
  '"',
  "(",
  ")",
  ",",
  " JOIN ",
  " FROM ",
  " UNION SELECT * FROM ",
  " WITH ",
  " window ",
  " AS window, sessions",
  "x'00'",
  "?",
  "load_extension(",
  "zeroblob(9)",
  "/**/",
  " ",
  "ＦＲＯＭ",
];

/** Mutate a seed: insert, delete, swap case, or wrap a span, a few times. */
function mutate(seed: string, random: () => number): string {
  let text = seed;
  const steps = 1 + Math.floor(random() * 4);
  for (let step = 0; step < steps; step += 1) {
    const at = Math.floor(random() * (text.length + 1));
    const roll = random();
    if (roll < 0.55) {
      text = text.slice(0, at) + FRAGMENTS[Math.floor(random() * FRAGMENTS.length)] + text.slice(at);
    } else if (roll < 0.7) {
      text = text.slice(0, at) + text.slice(at + 1 + Math.floor(random() * 6));
    } else if (roll < 0.85) {
      text = text.toUpperCase();
    } else {
      const span = Math.floor(random() * 12);
      text = `${text.slice(0, at)}/*${text.slice(at, at + span)}*/${text.slice(at + span)}`;
    }
  }
  return text;
}

describe("checkSelect under fuzzing, on a real store", () => {
  it("never lets an accepted statement read past the views or change the store", async () => {
    const stub = env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName("query-fuzz"));
    const orgId = "org_fuzz";
    const outcome = await runInDurableObject(stub, async (instance: OrgTelemetry, state) => {
      const sql = state.storage.sql;
      // Rows the views never show: another person's, and text in a table no view reads.
      for (const who of ["user_inside", "user_outside"]) {
        sql.exec(
          `INSERT INTO events (event_id, kind, at, person_id, device_id, team_ids, session_id, text_inline, level)
           VALUES (?1, 'prompt', '2026-12-01T00:00:00.000Z', ?2, 'device_1', '[]', 's1', 'CANARY_TEXT', 3)`,
          `event_${who}`,
          who,
        );
        sql.exec("INSERT INTO rollup_daily (day, person_id, harness, model, repo, billing_mode, sessions) VALUES ('2026-12-01', ?1, 'claude', '', '', '', 1)", who);
        sql.exec(
          `INSERT INTO sessions (person_id, session_id, harness, first_at, turns) VALUES (?1, 's1', 'claude', '2026-12-01T00:00:00.000Z', 1)`,
          who,
        );
      }
      const counts = () =>
        Object.fromEntries(
          ["events", "rollup_daily", "sessions", "seats"].map((table) => [table, sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n]),
        );
      const before = counts();
      const scope: ViewScope = {
        people: ["user_inside"],
        selfId: "user_inside",
        allSeats: false,
        directory: [{ person_id: "user_inside", name: "Inside", email: null, team_ids: [], team_names: [] }],
      };
      const names = new Set(sql.exec<{ name: string }>("SELECT lower(name) AS name FROM sqlite_master").toArray().map((row) => row.name));
      const random = prng(1438);
      const seeds = [...ACCEPTED, ...HOSTILE.slice(0, 40), ...HOSTILE_IN_STORE];
      let accepted = 0;
      let ran = 0;
      const leaks: string[] = [];
      for (let round = 0; round < 6000; round += 1) {
        const statement = mutate(seeds[Math.floor(random() * seeds.length)] ?? "", random);
        try {
          checkSelect(statement, names);
        } catch (error) {
          if (error instanceof QueryRefused) continue;
          throw error;
        }
        accepted += 1;
        const answer = await instance.query(orgId, statement, scope);
        if ("rows" in answer) ran += 1;
        const text = JSON.stringify(answer);
        if (text.includes("user_outside") || text.includes("CANARY_TEXT")) leaks.push(statement);
      }
      return { accepted, ran, leaks, before, after: counts() };
    });
    expect(outcome.leaks).toEqual([]);
    expect(outcome.after).toEqual(outcome.before);
    // The fuzzer reached the engine often enough to mean something.
    expect(outcome.accepted).toBeGreaterThan(300);
    expect(outcome.ran).toBeGreaterThan(100);
  });
});

// ------------------------------------------------------------- through the API

async function patchPolicy(org: Org, body: Record<string, unknown>) {
  const response = await call(`/v1/organizations/${org.id}/policy`, { method: "PATCH", token: org.owner.token, device: org.owner.device, body });
  expect(response.status).toBe(200);
}

/** One session with a turn, for `who`, today. */
async function work(who: Person, session: string) {
  const at = new Date(Date.now() - 60_000).toISOString();
  const event = (kind: string, extra: Record<string, unknown> = {}) => ({
    event_id: crypto.randomUUID(),
    kind,
    at,
    session_id: session,
    harness: "claude",
    repo: `acme/${session}`,
    ...extra,
  });
  const sent = await callJson("/v1/telemetry:ingest", {
    method: "POST",
    token: who.token,
    device: who.device,
    body: { schema: 1, events: [event("session.started"), event("turn.usage", { tokens: { output: 10 }, cost: { estimated_microusd: 100 } })] },
  });
  expect(sent.status, session).toBe(202);
}

interface World {
  org: Org;
  parentAdmin: Person;
  subMember: Person;
  bMember: Person;
  guest: Person;
  outsider: Person;
}

async function world(): Promise<World> {
  const org = await organization();
  const parentAdmin = await person("parentadmin");
  const subMember = await person("submember");
  const bMember = await person("bmember");
  const guest = await person("guest");
  for (const who of [parentAdmin, subMember, bMember, guest]) await join(org, who, org.ownerId);
  await join(org, org.member, org.teamA);
  await join(org, parentAdmin, org.parent, "team_admin");
  await join(org, subMember, org.sub);
  await join(org, bMember, org.teamB);
  const managed = [org.owner, org.admin, org.teamAdmin, org.member, parentAdmin, subMember, bMember];
  for (const who of managed) await manage(who, org.id);
  await patchPolicy(org, { telemetry_level: 2 });
  for (const [index, who] of managed.entries()) await work(who, `s${index}`);
  const other = await organization();
  return { org, parentAdmin, subMember, bMember, guest, outsider: other.owner };
}

interface Answer {
  columns: string[];
  rows: (string | number | null)[][];
  row_count: number;
  truncated: boolean;
  limit: number;
  scope: Record<string, unknown>;
  views: string[];
  error?: string;
  detail?: string;
}

function ask(org: Org, who: Person, query: unknown) {
  return callJson<Answer>(`/v1/organizations/${org.id}/telemetry/query`, { method: "POST", token: who.token, device: who.device, body: { query } });
}

const column = (answer: Answer, index = 0) => answer.rows.map((row) => row[index]).toSorted();

describe("POST /v1/organizations/:org_id/telemetry/query", () => {
  it("scopes every view by role: a member sees themself, a team admin their subtree, an org admin everyone", async () => {
    const w = await world();
    const { org, parentAdmin, subMember } = w;
    const people = "SELECT person_id FROM v_people";
    const usage = "SELECT DISTINCT person_id FROM v_rollup_daily";
    const sessions = "SELECT DISTINCT person_id FROM v_sessions";

    const member = await ask(org, org.member, people);
    expect(member.status, JSON.stringify(member.body)).toBe(200);
    expect(column(member.body)).toEqual([org.member.sub]);
    expect(member.body.scope).toMatchObject({ scope: "self", self_id: org.member.sub });
    expect(column((await ask(org, org.member, usage)).body)).toEqual([org.member.sub]);
    expect(column((await ask(org, org.member, sessions)).body)).toEqual([org.member.sub]);

    const teamAdmin = await ask(org, parentAdmin, people);
    expect(column(teamAdmin.body)).toEqual([parentAdmin.sub, subMember.sub].toSorted());
    expect(teamAdmin.body.scope).toMatchObject({ scope: { teams: [org.parent, org.sub].toSorted() } });
    expect(column((await ask(org, parentAdmin, usage)).body)).toEqual([parentAdmin.sub, subMember.sub].toSorted());

    const managed = [org.owner, org.admin, org.teamAdmin, org.member, parentAdmin, subMember, w.bMember].map((who) => who.sub).toSorted();
    expect(column((await ask(org, org.admin, usage)).body)).toEqual(managed);
    const everyone = column((await ask(org, org.owner, people)).body);
    expect(everyone).toEqual(expect.arrayContaining(managed));
    expect(everyone).toContain(w.guest.sub);

    // Team names for joins, within the caller's view.
    const named = await ask(org, parentAdmin, `SELECT person_id, team_names FROM v_people WHERE person_id = '${subMember.sub}'`);
    expect(JSON.parse(String(named.body.rows[0]?.[1]))).toEqual(["Sub"]);
  });

  it("answers columns, rows, the effective scope and the views", async () => {
    const { org } = await world();
    const answer = await ask(org, org.owner, "SELECT harness, SUM(sessions) AS sessions, SUM(tokens) AS tokens FROM v_rollup_daily GROUP BY harness");
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ columns: ["harness", "sessions", "tokens"], rows: [["claude", 7, 70]], row_count: 1, truncated: false, limit: 1000 });
    expect(answer.body.scope).toMatchObject({ scope: "org" });
    expect(answer.body.views).toEqual(VIEW_NAMES);
  });

  it("caps at 1000 rows and says so", async () => {
    const { org } = await world();
    const forty = `json_array(${Array.from({ length: 40 }, (_, index) => index).join(", ")})`;
    const answer = await ask(org, org.owner, `SELECT a.value, b.value FROM json_each(${forty}) a, json_each(${forty}) b`);
    expect(answer.status).toBe(200);
    expect(answer.body.row_count).toBe(1000);
    expect(answer.body.rows).toHaveLength(1000);
    expect(answer.body.truncated).toBe(true);
  });

  it("refuses writes and store tables with 400 query_refused, and says what SQLite could not run", async () => {
    const { org } = await world();
    for (const query of ["UPDATE seats SET plan = 'x'", "SELECT * FROM events", "SELECT 1; DELETE FROM events", "PRAGMA table_info(events)"]) {
      const refused = await ask(org, org.owner, query);
      expect(refused.status, query).toBe(400);
      expect(refused.body.error, query).toBe("query_refused");
      expect(refused.body.rows, query).toBeUndefined();
    }
    const inStore = await ask(org, org.owner, "SELECT rollup_daily FROM v_people");
    expect(inStore.status).toBe(400);
    expect(inStore.body.error).toBe("query_refused");
    const failed = await ask(org, org.owner, "SELECT no_such_column FROM v_people");
    expect(failed.status).toBe(400);
    expect(failed.body.error).toBe("query_failed");
    expect(failed.body.detail).toContain("no such column");
    expect((await ask(org, org.owner, 42)).status).toBe(400);
  });

  it("answers a query past its budget with 422 query_timeout and no rows", async () => {
    const { org } = await world();
    QUERY_BUDGET.ms = 20;
    // The store answers after the budget, as a long query would on its own machine.
    const get = env.ORG_TELEMETRY.get.bind(env.ORG_TELEMETRY);
    vi.spyOn(env.ORG_TELEMETRY, "get").mockImplementation((id) => {
      const stub = get(id);
      return new Proxy(stub, {
        get(target, name, receiver) {
          if (name !== "query") return Reflect.get(target, name, receiver) as unknown;
          return async (...args: Parameters<OrgTelemetry["query"]>) => {
            const answer = await target.query(...args);
            await new Promise((resolve) => setTimeout(resolve, 200));
            return answer;
          };
        },
      });
    });
    const slow = await ask(org, org.owner, "SELECT * FROM v_rollup_daily");
    expect(slow.status).toBe(422);
    expect(slow.body.error).toBe("query_timeout");
    expect(slow.body.rows).toBeUndefined();
  });

  it("shows a member only their own seats, and an org admin the ledger", async () => {
    const w = await world();
    const { org } = w;
    for (const who of [org.member, w.bMember]) {
      const opened = await callJson(`/v1/organizations/${org.id}/seats`, {
        method: "POST",
        token: org.owner.token,
        device: org.owner.device,
        body: { person_id: who.sub, harness: "claude", plan: "max5x", monthly_microusd: 100_000_000, billing_source: "company_card", started_on: "2026-12-01" },
      });
      expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    }
    const seats = "SELECT person_id FROM v_seats";
    expect(column((await ask(org, org.member, seats)).body)).toEqual([org.member.sub]);
    expect(column((await ask(org, org.teamAdmin, seats)).body)).toEqual([]);
    expect(column((await ask(org, org.admin, seats)).body)).toEqual([org.member.sub, w.bMember.sub].toSorted());
  });

  it("gives a guest and an outsider nothing", async () => {
    const w = await world();
    expect((await ask(w.org, w.guest, "SELECT 1")).status).toBe(404);
    expect((await ask(w.org, w.outsider, "SELECT 1")).status).toBe(404);
  });

  it("refuses the FROM-window comma bypass and maxRelations bypass end to end", async () => {
    const w = await world();
    for (const sql of [
      "SELECT sessions.person_id, sessions.session_id, sessions.has_text FROM v_people AS window, sessions",
      "SELECT sessions.person_id FROM v_people window, sessions",
      "WITH c(window) AS (SELECT 1) SELECT sessions.person_id FROM c JOIN v_people ON window = 1, sessions",
      'SELECT sessions.person_id FROM v_people AS window, "main".sessions',
      `SELECT COUNT(*) FROM v_people AS window, ${Array.from({ length: QUERY_LIMITS.maxRelations }, (_, i) => `v_people t${i}`).join(", ")}`,
    ]) {
      const answer = await ask(w.org, w.org.member, sql);
      expect(answer.status, sql).toBe(400);
      expect(answer.body.error, sql).toBe("query_refused");
      expect(answer.body.rows, sql).toBeUndefined();
    }
  });

  it("shadows raw store tables in wrappedQuery even if a query ever reached SQLite unchecked", async () => {
    const stub = env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName("query-shadow-test"));
    const leaked = await runInDurableObject(stub, (_instance: OrgTelemetry, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "INSERT OR REPLACE INTO sessions (person_id, session_id, harness, first_at, turns) VALUES ('user_outside', 's_secret', 'claude', '2026-12-01T00:00:00.000Z', 1)",
      );
      const shadowTables = sql
        .exec<{ name: string }>("SELECT lower(name) AS name FROM sqlite_master WHERE type IN ('table', 'view')")
        .toArray()
        .map((row) => row.name);
      const scope: ViewScope = {
        people: ["user_inside"],
        selfId: "user_inside",
        allSeats: false,
        directory: [{ person_id: "user_inside", name: "Inside", email: null, team_ids: [], team_names: [] }],
      };
      const stmt = wrappedQuery({ sql: "SELECT sessions.* FROM v_people, sessions", views: ["v_people"], ctes: [] }, shadowTables);
      return sql.exec(stmt, ...bindings(scope)).toArray();
    });
    expect(leaked).toEqual([]);
  });

  it("counts five_hour_caps only on the 5h window row, never duplicating across 7d rows", async () => {
    const { org } = await world();
    const at = new Date(Date.now() - 60_000).toISOString();
    const sent = await callJson("/v1/telemetry:ingest", {
      method: "POST",
      token: org.member.token,
      device: org.member.device,
      body: {
        schema: 1,
        events: [
          {
            event_id: crypto.randomUUID(),
            kind: "quota.reading",
            at,
            harness: "claude",
            quota: { window: "5h", used_percent: 100, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
          },
          {
            event_id: crypto.randomUUID(),
            kind: "quota.reading",
            at,
            harness: "claude",
            quota: { window: "7d", used_percent: 80 },
          },
          {
            event_id: crypto.randomUUID(),
            kind: "quota.reading",
            at,
            harness: "claude",
            quota: { window: "7d_model", used_percent: 60 },
          },
        ],
      },
    });
    expect(sent.status).toBe(202);
    const total = await ask(org, org.member, "SELECT SUM(five_hour_caps) FROM v_quota");
    expect(total.status).toBe(200);
    expect(total.body.rows).toEqual([[1]]);
    const byWindow = await ask(org, org.member, "SELECT quota_window, five_hour_caps FROM v_quota ORDER BY quota_window");
    expect(byWindow.status).toBe(200);
    expect(byWindow.body.rows).toEqual([
      ["5h", 1],
      ["7d", 0],
      ["7d_model", 0],
    ]);
  });

  it("hides out-of-scope team memberships from team admins while showing a member their own teams", async () => {
    const w = await world();
    const { org, parentAdmin, subMember } = w;
    // parentAdmin administers Parent/Sub and is a plain member of Team B; subMember is in Sub and Team B.
    await join(org, parentAdmin, org.teamB, "member");
    await join(org, subMember, org.teamB, "member");
    await patchPolicy(org, { telemetry_member_visibility: "team_totals" });

    const adminView = await ask(org, parentAdmin, "SELECT person_id, team_names FROM v_people ORDER BY person_id");
    expect(adminView.status).toBe(200);
    const teamsByPerson = new Map(adminView.body.rows.map(([id, names]) => [String(id), JSON.parse(String(names)) as string[]]));
    expect(teamsByPerson.get(subMember.sub)).toEqual(["Sub"]);
    expect(teamsByPerson.get(parentAdmin.sub)).toEqual(expect.arrayContaining(["Parent", "B"]));

    // Even with own-only visibility, a member still sees their own direct teams in v_people.
    await patchPolicy(org, { telemetry_member_visibility: "own" });
    const memberView = await ask(org, org.member, "SELECT team_names FROM v_people");
    expect(memberView.status).toBe(200);
    expect(JSON.parse(String(memberView.body.rows[0]?.[0]))).toEqual(["A"]);
  });

  it("normalizes non-finite numbers to null and caps response byte size", async () => {
    const { org } = await world();
    const inf = await ask(org, org.owner, "SELECT exp(1000) AS big");
    expect(inf.status).toBe(200);
    expect(inf.body.rows).toEqual([[null]]);

    // Nested replace produces a ~100 KB string per row across 40 rows (~4 MB > 2 MiB cap).
    const forty = `json_array(${Array.from({ length: 40 }, (_, i) => i).join(", ")})`;
    const bigStr = "replace(replace(replace(replace('aaaaaaaaaa','a','aaaaaaaaaa'),'a','aaaaaaaaaa'),'a','aaaaaaaaaa'),'a','aaaaaaaaaa')";
    const huge = await ask(org, org.owner, `SELECT ${bigStr} FROM json_each(${forty})`);
    expect(huge.status).toBe(400);
    expect(huge.body.error).toBe("query_failed");
    expect(huge.body.detail).toContain("size limit");
  });

  it("handles a store rejection after query_timeout without an unhandled rejection", async () => {
    const { org } = await world();
    QUERY_BUDGET.ms = 10;
    const get = env.ORG_TELEMETRY.get.bind(env.ORG_TELEMETRY);
    vi.spyOn(env.ORG_TELEMETRY, "get").mockImplementation((id) => {
      const stub = get(id);
      return new Proxy(stub, {
        get(target, name, receiver) {
          if (name !== "query") return Reflect.get(target, name, receiver) as unknown;
          return async () => {
            await new Promise((resolve) => setTimeout(resolve, 40));
            throw new Error("DO CPU limit exceeded");
          };
        },
      });
    });
    const slow = await ask(org, org.owner, "SELECT 1");
    expect(slow.status).toBe(422);
    expect(slow.body.error).toBe("query_timeout");
    // Wait for the losing store promise to settle and verify no unhandled rejection occurs.
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
});
