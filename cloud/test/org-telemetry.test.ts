// The per-organization telemetry store (#1426), driven directly: its schema,
// rollups that always equal a recount of the events, and long bodies in R2.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import {
  contentObjectKey,
  EVENT_KINDS,
  FAILURE_REASONS,
  type ExportedEvent,
  INGEST_QUEUE,
  INLINE_TEXT_BYTES,
  PROMPT_BACKFILL,
  SCHEMA,
  zoneSlot,
  type BoardFilter,
  type EventKind,
  type IngestSource,
  type OrgTelemetry,
  type TelemetryEvent,
} from "../src/org-telemetry";

let orgs = 0;
const newOrg = () => `org_${(orgs += 1).toString(16).padStart(32, "0")}`;
const storeOf = (orgId: string) => env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(orgId));

const eventId = (n: number) => `00000000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;

function source(orgId: string, personId = "user_a", teamIds: string[] = []): IngestSource {
  return { orgId, personId, deviceId: "device_mac_01", teamIds, level: 4 };
}

/** A small seeded generator, so a failing batch can be replayed. */
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (max: number) => Math.floor(next() * max);
  const pick = <T>(items: readonly T[]): T => items[int(items.length)] as T;
  const maybe = <T>(value: T): T | undefined => (next() < 0.5 ? value : undefined);
  /** The same items in a seeded random order, so ids do not arrive in the order they were made. */
  const shuffled = <T>(items: readonly T[]): T[] => {
    const out = [...items];
    for (let index = out.length - 1; index > 0; index -= 1) {
      const other = int(index + 1);
      [out[index], out[other]] = [out[other] as T, out[index] as T];
    }
    return out;
  };
  return { int, pick, maybe, shuffled, chance: (p: number) => next() < p };
}

type Random = ReturnType<typeof random>;

function randomEvent(rng: Random, n: number): TelemetryEvent {
  const kind: EventKind = rng.pick(EVENT_KINDS);
  const minute = rng.int(4 * 24 * 60);
  const at = new Date(Date.UTC(2026, 11, 1) + minute * 60_000 + rng.int(60) * 1000).toISOString();
  const event: TelemetryEvent = { event_id: eventId(n), kind, at };
  const set = <K extends keyof TelemetryEvent>(key: K, value: TelemetryEvent[K] | undefined) => {
    if (value !== undefined) event[key] = value;
  };
  set("session_id", rng.maybe(`session_${rng.int(6)}`));
  set("harness", rng.maybe(rng.pick(["claude", "codex", "opencode"])));
  set("model", rng.maybe(rng.pick(["opus", "gpt", "sonnet"])));
  set("repo", rng.maybe(rng.pick(["acme/api", "acme/web"])));
  set("billing_mode", rng.maybe(rng.pick(["subscription", "api_key"] as const)));
  if (kind === "turn.usage") {
    const tokens: Record<string, number> = {};
    for (const field of ["uncached_input", "cache_read", "cache_write", "output", "reasoning"]) {
      if (rng.chance(0.6)) tokens[field] = rng.int(5000);
    }
    if (rng.chance(0.8)) event.tokens = tokens;
    const cost: Record<string, number> = {};
    if (rng.chance(0.4)) cost.reported_microusd = rng.int(100_000);
    if (rng.chance(0.5)) cost.estimated_microusd = rng.int(100_000);
    if (rng.chance(0.8)) event.cost = cost;
  }
  if (kind === "quota.reading") {
    event.quota = { plan: "max" };
    if (rng.chance(0.9)) event.quota.used_percent = rng.chance(0.5) ? 100 : rng.int(101);
    if (rng.chance(0.85)) event.quota.window = rng.pick(["5h", "7d", "7d_model"] as const);
    if (rng.chance(0.6)) event.quota.resets_at = rng.pick(["2026-12-01T15:00:00.000Z", "2026-12-02T20:00:00.000Z"]);
    // Readings that share a moment, so ties are decided too.
    if (rng.chance(0.3)) event.at = "2026-12-02T10:00:00.000Z";
  }
  if (kind === "tool.completed" && rng.chance(0.8)) {
    const tool = rng.pick([
      { name: "Bash", kind: "builtin" },
      { name: "search", kind: "mcp", mcp_server: "linear" },
      { name: "review", kind: "skill" },
      { kind: "subagent" },
    ] as const);
    event.tool = { ...tool };
    if (rng.chance(0.8)) event.tool.success = rng.chance(0.7);
    if (rng.chance(0.8)) event.tool.duration_ms = rng.int(900);
  }
  if (kind === "approval.decided" && rng.chance(0.8)) {
    event.approval = { decision: rng.pick(["allow", "deny", "auto"] as const), tool: "Bash" };
  }
  if (kind === "turn.failed") event.failure = { reason: rng.pick(FAILURE_REASONS) };
  if ((kind === "prompt" || kind === "reply") && rng.chance(0.7)) event.text = rng.chance(0.1) ? "" : `text ${n}`;
  return event;
}

const SUM_TOKEN = (field: string) => `json_extract(tokens, '$.${field}')`;
const TOKEN_TOTAL = `CASE WHEN ${["uncached_input", "cache_read", "cache_write", "output", "reasoning"]
  .map((field) => `${SUM_TOKEN(field)} IS NULL`)
  .join(" AND ")} THEN NULL ELSE ${["uncached_input", "cache_read", "cache_write", "output", "reasoning"]
  .map((field) => `COALESCE(${SUM_TOKEN(field)}, 0)`)
  .join(" + ")} END`;

const MEASURE_RECOUNT = `
  SUM(kind = 'session.started') AS sessions,
  SUM(kind = 'turn.usage') AS turns,
  ${["uncached_input", "cache_read", "cache_write", "output", "reasoning"]
    .map((field) => `SUM(CASE WHEN kind = 'turn.usage' THEN ${SUM_TOKEN(field)} END) AS ${field}`)
    .join(",\n  ")},
  SUM(CASE WHEN kind = 'turn.usage' THEN json_extract(cost, '$.reported_microusd') END) AS reported_microusd,
  SUM(CASE WHEN kind = 'turn.usage' THEN json_extract(cost, '$.estimated_microusd') END) AS estimated_microusd,
  SUM(kind = 'turn.usage' AND json_extract(cost, '$.reported_microusd') IS NULL
      AND json_extract(cost, '$.estimated_microusd') IS NULL) AS unpriced_turns,
  SUM(kind = 'presence.minute') AS active_minutes`;
const MEASURE_COLUMNS = `sessions, turns, uncached_input, cache_read, cache_write, output, reasoning,
  reported_microusd, estimated_microusd, unpriced_turns, active_minutes`;
const ROLLED_KINDS = "kind IN ('turn.usage', 'session.started', 'presence.minute')";

/** Each derived table next to the same table recounted from `events`. */
const PAIRS: [string, string][] = [
  // Turns from agents run outside Bridge, their cost, and their sessions (#1540).
  [
    `SELECT day, person_id, harness, model, repo, billing_mode, outside_turns, outside_microusd
     FROM rollup_daily WHERE outside_turns > 0 ORDER BY 1, 2, 3, 4, 5, 6`,
    `SELECT substr(at, 1, 10) AS day, person_id, COALESCE(harness, '') AS harness, COALESCE(model, '') AS model,
       COALESCE(repo, '') AS repo, COALESCE(billing_mode, '') AS billing_mode, COUNT(*) AS outside_turns,
       SUM(COALESCE(json_extract(cost, '$.reported_microusd'), json_extract(cost, '$.estimated_microusd'))) AS outside_microusd
     FROM events WHERE kind = 'turn.usage' AND origin = 'import' GROUP BY 1, 2, 3, 4, 5, 6 ORDER BY 1, 2, 3, 4, 5, 6`,
  ],
  [
    "SELECT person_id, session_id FROM sessions WHERE outside = 1 ORDER BY 1, 2",
    "SELECT DISTINCT person_id, session_id FROM events WHERE origin = 'import' AND session_id IS NOT NULL ORDER BY 1, 2",
  ],
  // The search index holds exactly the prompts with text (#1432).
  [
    "SELECT event_id, body FROM events_fts ORDER BY 1",
    `SELECT event_id, text_inline AS body FROM events
     WHERE kind = 'prompt' AND COALESCE(text_inline, '') <> '' ORDER BY 1`,
  ],
  [
    `SELECT day, person_id, harness, model, repo, billing_mode, ${MEASURE_COLUMNS}
     FROM rollup_daily ORDER BY 1, 2, 3, 4, 5, 6`,
    `SELECT substr(at, 1, 10) AS day, person_id, COALESCE(harness, '') AS harness, COALESCE(model, '') AS model,
       COALESCE(repo, '') AS repo, COALESCE(billing_mode, '') AS billing_mode, ${MEASURE_RECOUNT}
     FROM events WHERE ${ROLLED_KINDS} GROUP BY 1, 2, 3, 4, 5, 6 ORDER BY 1, 2, 3, 4, 5, 6`,
  ],
  [
    `SELECT day, team_id, harness, model, repo, billing_mode, ${MEASURE_COLUMNS}
     FROM rollup_team_daily ORDER BY 1, 2, 3, 4, 5, 6`,
    `SELECT substr(at, 1, 10) AS day, team.value AS team_id, COALESCE(harness, '') AS harness,
       COALESCE(model, '') AS model, COALESCE(repo, '') AS repo, COALESCE(billing_mode, '') AS billing_mode,
       ${MEASURE_RECOUNT}
     FROM events, json_each(events.team_ids) AS team WHERE ${ROLLED_KINDS}
     GROUP BY 1, 2, 3, 4, 5, 6 ORDER BY 1, 2, 3, 4, 5, 6`,
  ],
  [
    `SELECT day, team_id, person_id, harness, model, repo, billing_mode, ${MEASURE_COLUMNS}
     FROM rollup_team_person_daily ORDER BY 1, 2, 3, 4, 5, 6, 7`,
    `SELECT substr(at, 1, 10) AS day, team.value AS team_id, person_id, COALESCE(harness, '') AS harness,
       COALESCE(model, '') AS model, COALESCE(repo, '') AS repo, COALESCE(billing_mode, '') AS billing_mode,
       ${MEASURE_RECOUNT}
     FROM events, json_each(events.team_ids) AS team WHERE ${ROLLED_KINDS}
     GROUP BY 1, 2, 3, 4, 5, 6, 7 ORDER BY 1, 2, 3, 4, 5, 6, 7`,
  ],
  [
    "SELECT hour, person_id, harness, sessions, turns, tokens FROM rollup_hourly ORDER BY 1, 2, 3",
    `SELECT substr(at, 1, 13) AS hour, person_id, COALESCE(harness, '') AS harness,
       SUM(kind = 'session.started') AS sessions, SUM(kind = 'turn.usage') AS turns,
       SUM(CASE WHEN kind = 'turn.usage' THEN ${TOKEN_TOTAL} END) AS tokens
     FROM events WHERE kind IN ('session.started', 'turn.usage') GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
  ],
  [
    "SELECT hour, person_id, harness, minutes FROM rollup_hourly_presence ORDER BY 1, 2, 3",
    `SELECT substr(at, 1, 13) AS hour, person_id, COALESCE(harness, '') AS harness, COUNT(*) AS minutes
     FROM events WHERE kind = 'presence.minute' GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
  ],
  [
    `SELECT person_id, harness, "window", used_percent, resets_at, plan, at, event_id
     FROM quota_latest ORDER BY 1, 2, 3`,
    `SELECT person_id, COALESCE(harness, '') AS harness, json_extract(quota, '$.window') AS "window",
       json_extract(quota, '$.used_percent') AS used_percent, json_extract(quota, '$.resets_at') AS resets_at,
       json_extract(quota, '$.plan') AS plan, at, event_id
     FROM events AS e
     WHERE kind = 'quota.reading' AND json_extract(quota, '$.window') IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM events AS f
       WHERE f.kind = 'quota.reading' AND f.person_id = e.person_id
         AND COALESCE(f.harness, '') = COALESCE(e.harness, '')
         AND json_extract(f.quota, '$.window') = json_extract(e.quota, '$.window')
         AND (f.at > e.at OR (f.at = e.at AND f.event_id > e.event_id)))
     ORDER BY 1, 2, 3`,
  ],
  [
    `SELECT person_id, session_id, harness, repo, started_at, first_at, ended_at, turns, tokens_total,
       estimated_microusd, tool_calls, tool_failures, denials, has_text
     FROM sessions ORDER BY 1, 2`,
    `SELECT person_id, session_id,
       (SELECT h.harness FROM events AS h WHERE h.person_id = e.person_id AND h.session_id = e.session_id
          AND h.harness IS NOT NULL ORDER BY h.rowid LIMIT 1) AS harness,
       (SELECT r.repo FROM events AS r WHERE r.person_id = e.person_id AND r.session_id = e.session_id
          AND r.repo IS NOT NULL ORDER BY r.rowid LIMIT 1) AS repo,
       MIN(CASE WHEN kind = 'session.started' THEN at END) AS started_at,
       MIN(at) AS first_at,
       MAX(CASE WHEN kind = 'session.ended' THEN at END) AS ended_at,
       SUM(kind = 'turn.usage') AS turns,
       SUM(CASE WHEN kind = 'turn.usage' THEN ${TOKEN_TOTAL} END) AS tokens_total,
       SUM(CASE WHEN kind = 'turn.usage' THEN json_extract(cost, '$.estimated_microusd') END) AS estimated_microusd,
       SUM(kind = 'tool.completed' AND tool IS NOT NULL) AS tool_calls,
       COALESCE(SUM(kind = 'tool.completed' AND json_extract(tool, '$.success') = 0), 0) AS tool_failures,
       COALESCE(SUM(kind = 'approval.decided' AND json_extract(approval, '$.decision') = 'deny'), 0) AS denials,
       MAX(COALESCE(text_inline, '') != '' OR text_ref IS NOT NULL) AS has_text
     FROM events AS e WHERE session_id IS NOT NULL GROUP BY person_id, session_id ORDER BY 1, 2`,
  ],
  [
    `SELECT day, person_id, harness, kind, server, name, calls, failures, outcomes, duration_ms, timed
     FROM rollup_tool_daily ORDER BY 1, 2, 3, 4, 5, 6`,
    `SELECT substr(at, 1, 10) AS day, person_id, COALESCE(harness, '') AS harness,
       COALESCE(json_extract(tool, '$.kind'), '') AS kind, COALESCE(json_extract(tool, '$.mcp_server'), '') AS server,
       COALESCE(json_extract(tool, '$.name'), '') AS name, COUNT(*) AS calls,
       SUM(json_extract(tool, '$.success') IS 0) AS failures, SUM(json_extract(tool, '$.success') IS NOT NULL) AS outcomes,
       TOTAL(json_extract(tool, '$.duration_ms')) AS duration_ms, COUNT(json_extract(tool, '$.duration_ms')) AS timed
     FROM events WHERE kind = 'tool.completed' AND tool IS NOT NULL GROUP BY 1, 2, 3, 4, 5, 6 ORDER BY 1, 2, 3, 4, 5, 6`,
  ],
  [
    "SELECT day, person_id, turn_failures, approvals, denials FROM rollup_outcome_daily ORDER BY 1, 2",
    `SELECT substr(at, 1, 10) AS day, person_id, SUM(kind = 'turn.failed') AS turn_failures, SUM(kind = 'approval.decided') AS approvals,
       SUM(kind = 'approval.decided' AND json_extract(approval, '$.decision') = 'deny') AS denials
     FROM events WHERE kind = 'turn.failed' OR (kind = 'approval.decided' AND approval IS NOT NULL) GROUP BY 1, 2 ORDER BY 1, 2`,
  ],
  [
    `SELECT day, person_id, harness, "window", readings, peak FROM rollup_quota_daily ORDER BY 1, 2, 3, 4`,
    `SELECT substr(at, 1, 10) AS day, person_id, COALESCE(harness, '') AS harness, json_extract(quota, '$.window') AS "window",
       COUNT(*) AS readings, MAX(json_extract(quota, '$.used_percent')) AS peak
     FROM events WHERE kind = 'quota.reading' AND json_extract(quota, '$.window') IS NOT NULL
       AND json_extract(quota, '$.used_percent') IS NOT NULL
     GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4`,
  ],
  [
    "SELECT person_id, harness, slot, day FROM quota_cap_hits ORDER BY 1, 2, 3, 4",
    `SELECT DISTINCT person_id, COALESCE(harness, '') AS harness,
       COALESCE(json_extract(quota, '$.resets_at'), substr(at, 1, 13)) AS slot, substr(at, 1, 10) AS day
     FROM events WHERE kind = 'quota.reading' AND json_extract(quota, '$.window') = '5h'
       AND json_extract(quota, '$.used_percent') >= 100
     ORDER BY 1, 2, 3, 4`,
  ],
];

async function expectRollupsMatchEvents(orgId: string) {
  await runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => {
    for (const [stored, recount] of PAIRS) {
      expect(state.storage.sql.exec(stored).toArray(), stored).toEqual(state.storage.sql.exec(recount).toArray());
    }
  });
}

async function rowCount(orgId: string, table: string): Promise<number> {
  return runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) =>
    Number(state.storage.sql.exec(`SELECT COUNT(*) AS n FROM ${table}`).one().n),
  );
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("the store's schema", () => {
  // Additive only. A change here is deliberate: add, never alter, then update the pin.
  const ORG_TELEMETRY_SCHEMA_SHA256 = "fc97473c3a91bb74cd72157601412a9ded9377fd4804161f39e61b8bfcd6fe38";

  it("is pinned", async () => {
    expect(await sha256(SCHEMA.join("\n"))).toBe(ORG_TELEMETRY_SCHEMA_SHA256);
  });
});

const contextInput = (scope: string) => ({ scope, period: { from: "2026-12-07", to: "2026-12-13" }, digest: "Scope: the organization.", labels: {}, created_by: "user_a" });

describe("org insight contexts (#1437)", () => {
  it("are swept once expired, when the next context is saved", async () => {
    const orgId = newOrg();
    const store = storeOf(orgId);
    const at = Date.parse("2026-12-14T09:00:00Z");
    const day = 24 * 60 * 60 * 1000;
    const first = (await store.saveInsightContext(orgId, contextInput("org"), at, day)) as { context_id: string };
    const second = (await store.saveInsightContext(orgId, contextInput("team:team_a"), at + day / 2, day)) as { context_id: string };
    const kept = () =>
      runInDurableObject(store, (_instance: OrgTelemetry, state) =>
        state.storage.sql.exec<{ context_id: string }>("SELECT context_id FROM insight_contexts ORDER BY created_at").toArray().map((row) => row.context_id),
      );
    expect(await kept()).toEqual([first.context_id, second.context_id]);
    // A day after the first: it has expired, the second has not.
    const third = (await store.saveInsightContext(orgId, contextInput("org"), at + day, day)) as { context_id: string };
    expect(await kept()).toEqual([second.context_id, third.context_id]);
  });
});

const reading = (n: number, at: string, used: number): TelemetryEvent => ({
  event_id: eventId(n),
  kind: "quota.reading",
  at,
  harness: "claude",
  quota: { window: "5h", used_percent: used },
});

describe("rollups", () => {
  it("equal a recount of the events for random batches with repeats", async () => {
    const filled = new Map<string, number>();
    for (let seed = 1; seed <= 20; seed += 1) {
      const orgId = newOrg();
      const rng = random(seed);
      const people = ["user_a", "user_b", "user_c"];
      const teams = ["own_team_1", "own_team_2", "own_team_3"];
      const sent: TelemetryEvent[] = [];
      let n = seed * 10_000;
      for (let batch = 0; batch < 6; batch += 1) {
        const events: TelemetryEvent[] = [];
        for (let index = 0; index < 1 + rng.int(40); index += 1) events.push(randomEvent(rng, (n += 1)));
        // Some ids sent before come back, a few with a different body: the first stays.
        for (const earlier of sent) {
          if (rng.chance(0.1)) events.push(rng.chance(0.5) ? earlier : { ...earlier, kind: "turn.usage", tokens: { output: 9 } });
        }
        const person = rng.pick(people);
        const memberOf = teams.filter(() => rng.chance(0.5));
        const result = await storeOf(orgId).ingest(source(orgId, person, memberOf), rng.shuffled(events));
        if ("refused" in result || "busy" in result) throw new Error("refused");
        expect(result.accepted + result.duplicates, `seed ${seed}`).toBe(events.length);
        sent.push(...events.filter((event) => !sent.some((other) => other.event_id === event.event_id)));
      }
      expect(await rowCount(orgId, "events"), `seed ${seed}`).toBe(sent.length);
      await expectRollupsMatchEvents(orgId);
      for (const table of [
        "rollup_daily",
        "rollup_team_daily",
        "rollup_team_person_daily",
        "rollup_hourly",
        "rollup_hourly_presence",
        "quota_latest",
        "sessions",
        "rollup_tool_daily",
        "rollup_quota_daily",
        "quota_cap_hits",
        "events_fts",
      ]) {
        filled.set(table, (filled.get(table) ?? 0) + (await rowCount(orgId, table)));
      }
    }
    // Every derived table was exercised, so the comparison above is not vacuous.
    // Cap hits are rare by design: a 5-hour window at 100%, once per reset.
    for (const [table, rows] of filled) expect(rows, table).toBeGreaterThan(table === "quota_cap_hits" ? 5 : 20);
  });

  it("change nothing when the same event comes twice", async () => {
    const orgId = newOrg();
    const turn: TelemetryEvent = {
      event_id: eventId(1),
      kind: "turn.usage",
      at: "2026-12-03T09:00:00.000Z",
      session_id: "session_1",
      harness: "claude",
      tokens: { output: 40 },
      cost: { estimated_microusd: 1200 },
    };
    expect(await storeOf(orgId).ingest(source(orgId), [turn])).toEqual({ accepted: 1, duplicates: 0 });
    expect(await storeOf(orgId).ingest(source(orgId), [turn, { ...turn, tokens: { output: 999 } }])).toEqual({
      accepted: 0,
      duplicates: 2,
    });
    await runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => {
      expect(state.storage.sql.exec("SELECT turns, output, estimated_microusd FROM rollup_daily").toArray()).toEqual([
        { turns: 1, output: 40, estimated_microusd: 1200 },
      ]);
    });
  });

  it("keep the latest plan reading, and on a tie the larger event id, whichever arrives first", async () => {
    const orgId = newOrg();
    const tie = "2026-12-03T09:00:00.000Z";
    await storeOf(orgId).ingest(source(orgId), [reading(9, tie, 90), reading(3, tie, 30)]);
    await storeOf(orgId).ingest(source(orgId), [reading(1, "2026-12-03T08:00:00.000Z", 10)]);
    await runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => {
      expect(state.storage.sql.exec('SELECT "window", used_percent, event_id FROM quota_latest').toArray()).toEqual([
        { window: "5h", used_percent: 90, event_id: eventId(9) },
      ]);
    });
    await storeOf(orgId).ingest(source(orgId), [reading(2, "2026-12-03T10:00:00.000Z", 20)]);
    await runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => {
      expect(state.storage.sql.exec("SELECT used_percent FROM quota_latest").one().used_percent).toBe(20);
    });
  });

  it("keep a measure nobody reported as unknown, never zero", async () => {
    const orgId = newOrg();
    await storeOf(orgId).ingest(source(orgId), [
      { event_id: eventId(1), kind: "turn.usage", at: "2026-12-03T09:00:00.000Z", tokens: { output: 5 } },
      { event_id: eventId(2), kind: "turn.usage", at: "2026-12-03T09:01:00.000Z", tokens: { output: 7 } },
    ]);
    await runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => {
      expect(
        state.storage.sql
          .exec(
            "SELECT harness, turns, output, cache_read, reported_microusd, estimated_microusd, unpriced_turns FROM rollup_daily",
          )
          .toArray(),
      ).toEqual([
        {
          harness: "",
          turns: 2,
          output: 12,
          cache_read: null,
          reported_microusd: null,
          estimated_microusd: null,
          unpriced_turns: 2,
        },
      ]);
    });
  });
});

async function objectBytes(key: string): Promise<Uint8Array> {
  const object = await env.TELEMETRY_CONTENT.get(key);
  if (!object) throw new Error(`no object at ${key}`);
  return new Uint8Array(await object.arrayBuffer());
}

describe("long bodies", () => {
  const marker = "TOP-SECRET-PROMPT-MARKER";

  it("go to R2 encrypted, and read back whole", async () => {
    const orgId = newOrg();
    const text = `${marker} ${"x".repeat(3000)}`;
    const event: TelemetryEvent = { event_id: eventId(1), kind: "prompt", at: "2026-12-03T09:00:00.000Z", text };
    await storeOf(orgId).ingest(source(orgId), [event]);
    const key = contentObjectKey(orgId, event);
    expect(key).toBe(`org/${orgId}/2026-12/${eventId(1)}`);
    const bytes = await objectBytes(key);
    expect(new TextDecoder("latin1").decode(bytes)).not.toContain(marker);
    await runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => {
      expect(state.storage.sql.exec("SELECT text_inline, text_ref FROM events").toArray()).toEqual([
        { text_inline: null, text_ref: key },
      ]);
    });
    expect(await storeOf(orgId).readText(orgId, eventId(1))).toBe(text);
  });

  it("read as nothing once tampered with", async () => {
    const orgId = newOrg();
    const event: TelemetryEvent = { event_id: eventId(1), kind: "reply", at: "2026-12-03T09:00:00.000Z", text: "y".repeat(5000) };
    await storeOf(orgId).ingest(source(orgId), [event]);
    const key = contentObjectKey(orgId, event);
    const bytes = await objectBytes(key);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
    await env.TELEMETRY_CONTENT.put(key, bytes);
    expect(await storeOf(orgId).readText(orgId, eventId(1))).toBeNull();
  });

  it("read as nothing, and make no key, once the key is gone or the secret does not open it", async () => {
    const orgId = newOrg();
    const event: TelemetryEvent = { event_id: eventId(1), kind: "reply", at: "2026-12-03T09:00:00.000Z", text: "q".repeat(3000) };
    await storeOf(orgId).ingest(source(orgId), [event]);
    const otherSecret = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    for (const secret of [undefined, otherSecret, env.TELEMETRY_CONTENT_KEY]) {
      const read = await runInDurableObject(storeOf(orgId), async (instance: OrgTelemetry) => {
        // A fresh start under this secret: nothing cached from before.
        Reflect.set(instance, "dataKey", null);
        Reflect.set(instance, "env", { ...env, TELEMETRY_CONTENT_KEY: secret });
        return instance.readText(orgId, eventId(1));
      });
      expect(read, secret === undefined ? "no secret" : secret).toBe(secret === env.TELEMETRY_CONTENT_KEY ? event.text : null);
    }
    // Deleting the key shreds every body (#1436); reading must not make a new one.
    const shredded = await runInDurableObject(storeOf(orgId), async (instance: OrgTelemetry, state) => {
      Reflect.set(instance, "dataKey", null);
      state.storage.kv.delete("content_key");
      const text = await instance.readText(orgId, eventId(1));
      return { text, key: state.storage.kv.get("content_key") ?? null };
    });
    expect(shredded).toEqual({ text: null, key: null });
  });

  it("an erase while a body is being written: the body is sealed again under the new key, so it still reads", async () => {
    const orgId = newOrg();
    const event: TelemetryEvent = { event_id: eventId(1), kind: "prompt", at: "2026-12-03T09:00:00.000Z", text: "e".repeat(4000) };
    const read = await runInDurableObject(storeOf(orgId), async (instance: OrgTelemetry) => {
      // Make the data key first, so the erase has one to delete.
      await instance.ingest(source(orgId), [{ event_id: eventId(9), kind: "prompt", at: event.at, text: "k".repeat(3000) }]);
      const r2 = gatedBucket();
      Reflect.set(instance, "env", { ...env, TELEMETRY_CONTENT: r2.bucket });
      const writing = instance.ingest(source(orgId), [event]);
      await r2.waitForPut();
      await instance.eraseTelemetry(orgId, { personId: "user_admin", deviceId: "device_admin" }, Date.now());
      r2.open();
      expect(await writing).toEqual({ accepted: 1, duplicates: 0 });
      Reflect.set(instance, "env", env);
      return instance.readText(orgId, eventId(1));
    });
    expect(read).toBe(event.text);
  });

  it(`stay in the row up to ${INLINE_TEXT_BYTES} bytes`, async () => {
    const orgId = newOrg();
    const text = "z".repeat(INLINE_TEXT_BYTES);
    const event: TelemetryEvent = { event_id: eventId(1), kind: "prompt", at: "2026-12-03T09:00:00.000Z", text };
    await storeOf(orgId).ingest(source(orgId), [event]);
    expect(await env.TELEMETRY_CONTENT.get(contentObjectKey(orgId, event))).toBeNull();
    expect(await storeOf(orgId).readText(orgId, eventId(1))).toBe(text);
  });
});

describe("the organization", () => {
  it("is fixed by the first call: another organization's batch is refused", async () => {
    const orgId = newOrg();
    const event: TelemetryEvent = { event_id: eventId(1), kind: "session.started", at: "2026-12-03T09:00:00.000Z" };
    await storeOf(orgId).ingest(source(orgId), [event]);
    expect(await storeOf(orgId).ingest(source(newOrg()), [{ ...event, event_id: eventId(2) }])).toEqual({
      refused: "another_organization",
    });
    expect(await storeOf(orgId).readText(newOrg(), eventId(1))).toBeNull();
    expect(await rowCount(orgId, "events")).toBe(1);
  });
});

const minuteOn3rd = (minute: number) => new Date(Date.UTC(2026, 11, 3, 9) + minute * 60_000).toISOString();

describe("a session's timeline and prompt search (#1432)", () => {
  const at = minuteOn3rd;
  const ALL: EventKind[] = ["session.started", "session.ended", "turn.usage", "tool.completed", "prompt", "reply"];

  it("pages one session's events in time order, only the kinds asked for, and never text", async () => {
    const orgId = newOrg();
    const events: TelemetryEvent[] = [
      { event_id: eventId(5), kind: "turn.usage", at: at(2), session_id: "s1", turn_id: "t1", model: "opus", tokens: { output: 9 } },
      { event_id: eventId(1), kind: "session.started", at: at(0), session_id: "s1" },
      { event_id: eventId(3), kind: "prompt", at: at(1), session_id: "s1", turn_id: "t1", text: "secret plan" },
      { event_id: eventId(2), kind: "prompt", at: at(1), session_id: "s1", turn_id: "t1" },
      { event_id: eventId(4), kind: "tool.completed", at: at(1), session_id: "s1", tool: { name: "Bash", success: false } },
      { event_id: eventId(6), kind: "presence.minute", at: at(2), session_id: "s1" },
      { event_id: eventId(7), kind: "turn.usage", at: at(3), session_id: "s2" },
    ];
    await storeOf(orgId).ingest(source(orgId), events);
    const seen: string[] = [];
    let after: [string, string] | null = null;
    do {
      const page = await storeOf(orgId).timeline(orgId, "user_a", "s1", ALL, after, 2);
      if ("refused" in page) throw new Error("refused");
      for (const row of page.rows) expect(row).not.toHaveProperty("text");
      seen.push(...page.rows.map((row) => `${row.kind}${row.has_text ? "+text" : ""}`));
      // The stub's types widen the key tuple to an array.
      after = page.next as [string, string] | null;
    } while (after);
    expect(seen).toEqual(["session.started", "prompt", "prompt+text", "tool.completed", "turn.usage"]);
    const usage = await storeOf(orgId).timeline(orgId, "user_a", "s1", ["turn.usage"], null, 10);
    if ("refused" in usage) throw new Error("refused");
    expect(usage.rows).toEqual([
      { event_id: eventId(5), kind: "turn.usage", at: at(2), turn_id: "t1", model: "opus", tokens: { output: 9 }, has_text: false },
    ]);
    expect(await storeOf(orgId).timeline(orgId, "user_b", "s1", ALL, null, 10)).toEqual({ rows: [], next: null });
  });

  it("gives an event's text only for its own person and session, from R2 too", async () => {
    const orgId = newOrg();
    const long = `long ${"w".repeat(3000)}`;
    await storeOf(orgId).ingest(source(orgId), [
      { event_id: eventId(1), kind: "prompt", at: at(0), session_id: "s1", text: "short one" },
      { event_id: eventId(2), kind: "reply", at: at(1), session_id: "s1", text: long },
      { event_id: eventId(3), kind: "prompt", at: at(2), session_id: "s1" },
    ]);
    const store = storeOf(orgId);
    expect(await store.eventText(orgId, "user_a", "s1", eventId(1))).toEqual({ kind: "prompt", text: "short one" });
    expect(await store.eventText(orgId, "user_a", "s1", eventId(2))).toEqual({ kind: "reply", text: long });
    expect(await store.eventText(orgId, "user_a", "s1", eventId(3))).toBeNull();
    expect(await store.eventText(orgId, "user_a", "s2", eventId(1))).toBeNull();
    expect(await store.eventText(orgId, "user_b", "s1", eventId(1))).toBeNull();
    expect(await store.eventText(newOrg(), "user_a", "s1", eventId(1))).toEqual({ refused: "another_organization" });
  });

  it("finds prompts, long ones too, among the people and days asked for, with the matches marked", async () => {
    const orgId = newOrg();
    const store = storeOf(orgId);
    await store.ingest(source(orgId, "user_a"), [
      { event_id: eventId(1), kind: "prompt", at: at(0), session_id: "s1", text: "Refactor the billing worker" },
      { event_id: eventId(2), kind: "prompt", at: at(5), session_id: "s1", text: `${"pad ".repeat(800)}billing again` },
      { event_id: eventId(3), kind: "reply", at: at(6), session_id: "s1", text: "billing reply is not searched" },
      // Stray snippet markers in the text never reach the index.
      { event_id: eventId(4), kind: "prompt", at: at(7), session_id: "s1", text: "\u0002billing\u0003 marked" },
    ]);
    await store.ingest(source(orgId, "user_b"), [{ event_id: eventId(5), kind: "prompt", at: at(8), session_id: "s9", text: "billing for b" }]);
    const range = { from: "2026-12-03", to: "2026-12-03" };
    const everyone = await store.searchPrompts(orgId, '"billing"', range, null, null, 10);
    if ("refused" in everyone) throw new Error("refused");
    expect(everyone.total).toBe(4);
    expect(everyone.page.rows.map((row) => row.event_id)).toEqual([eventId(5), eventId(4), eventId(2), eventId(1)]);
    expect(everyone.page.rows.at(-1)?.snippet).toBe("Refactor the \u0002billing\u0003 worker");
    expect(everyone.page.rows[1]?.snippet).toBe("\u0002billing\u0003 marked");
    const onlyA = await store.searchPrompts(orgId, '"billing"', range, ["user_a"], null, 2);
    if ("refused" in onlyA) throw new Error("refused");
    expect(onlyA.total).toBe(3);
    expect(onlyA.page.rows.map((row) => row.event_id)).toEqual([eventId(4), eventId(2)]);
    const next = await store.searchPrompts(orgId, '"billing"', range, ["user_a"], onlyA.page.next, 2);
    if ("refused" in next) throw new Error("refused");
    expect(next.page).toEqual({ rows: [expect.objectContaining({ event_id: eventId(1), session_id: "s1", person_id: "user_a" })], next: null });
    const otherDay = await store.searchPrompts(orgId, '"billing"', { from: "2026-12-04", to: "2026-12-05" }, null, null, 10);
    expect(otherDay).toEqual({ total: 0, page: { rows: [], next: null } });
  });

  it("indexes prompts stored before the index, once, and skips a body that no longer opens", async () => {
    const orgId = newOrg();
    const store = storeOf(orgId);
    const gone: TelemetryEvent = { event_id: eventId(3), kind: "prompt", at: at(2), session_id: "s1", text: `gone ${"g".repeat(3000)} zebra` };
    await store.ingest(source(orgId), [
      { event_id: eventId(1), kind: "prompt", at: at(0), session_id: "s1", text: "zebra inline" },
      { event_id: eventId(2), kind: "prompt", at: at(1), session_id: "s1", text: `${"l".repeat(3000)} zebra long` },
      gone,
      { event_id: eventId(4), kind: "prompt", at: at(3), session_id: "s1", text: "zebra indexed already" },
    ]);
    // As a store from before the index: nothing indexed but the last prompt, and no mark that it ran.
    await runInDurableObject(store, (_instance: OrgTelemetry, state) => {
      state.storage.sql.exec("DELETE FROM events_fts WHERE event_id <> ?", eventId(4));
      state.storage.kv.delete("prompt_fts_v1");
    });
    await env.TELEMETRY_CONTENT.delete(contentObjectKey(orgId, gone));
    const range = { from: "2026-12-03", to: "2026-12-03" };
    for (let round = 0; round < 2; round += 1) {
      const found = await store.searchPrompts(orgId, '"zebra"', range, null, null, 10);
      if ("refused" in found) throw new Error("refused");
      expect(found.page.rows.map((row) => row.event_id), `round ${round}`).toEqual([eventId(4), eventId(2), eventId(1)]);
    }
    expect(await rowCount(orgId, "events_fts")).toBe(3);
  });

  it("reads at most a budget of long prompts per search, resumes from its cursor, and is never blocked by a body that is gone", async () => {
    const orgId = newOrg();
    const store = storeOf(orgId);
    const long = (n: number): TelemetryEvent => ({ event_id: eventId(n), kind: "prompt", at: at(n), session_id: "s1", text: `${"l".repeat(3000)} yak ${n}` });
    await store.ingest(source(orgId), [
      { event_id: eventId(1), kind: "prompt", at: at(0), session_id: "s1", text: "yak inline" },
      long(2),
      long(3),
      long(4),
      long(5),
    ]);
    await runInDurableObject(store, (_instance: OrgTelemetry, state) => {
      state.storage.sql.exec("DELETE FROM events_fts");
      state.storage.kv.delete("prompt_fts_v1");
    });
    // The first body in cursor order no longer opens; the rest must still be indexed after it.
    await env.TELEMETRY_CONTENT.delete(contentObjectKey(orgId, long(2)));
    const range = { from: "2026-12-03", to: "2026-12-03" };
    const before = PROMPT_BACKFILL.longPerCall;
    PROMPT_BACKFILL.longPerCall = 2;
    try {
      const seen: number[] = [];
      for (let round = 0; round < 4; round += 1) {
        const found = await store.searchPrompts(orgId, '"yak"', range, null, null, 10);
        if ("refused" in found) throw new Error("refused");
        seen.push(found.total);
      }
      // Inline at once; two long ones a search (2 gone, 3), then (4, 5), then none left: done.
      expect(seen).toEqual([2, 4, 4, 4]);
      const state = await runInDurableObject(store, (_instance: OrgTelemetry, s) => ({
        done: s.storage.kv.get("prompt_fts_v1"),
        cursor: s.storage.kv.get("prompt_fts_after"),
      }));
      expect(state).toEqual({ done: 1, cursor: undefined });
      expect(await rowCount(orgId, "events_fts")).toBe(4);
    } finally {
      PROMPT_BACKFILL.longPerCall = before;
    }
  });
});

/** A turn and an active minute as a busy Usage-level day sends them. */
const usageTurn = (n: number, minute: number): TelemetryEvent => ({
  event_id: eventId(n),
  kind: "turn.usage",
  at: new Date(Date.UTC(2026, 11, 3, 9) + minute * 60_000).toISOString(),
  session_id: `session_${Math.floor(minute / 60)}`,
  turn_id: `turn_${n}`,
  origin: "bridge",
  harness: "claude",
  harness_version: "2.1.0",
  model: "claude-opus-5-5",
  serving_model: "claude-opus-5-5-20261101",
  billing_mode: "subscription",
  repo: "acme/api",
  tokens: { uncached_input: 1200, cache_read: 45_000, cache_write: 3000, output: 900, reasoning: 200 },
  cost: { estimated_microusd: 81_000, price_source: "list" },
});
const usageMinute = (n: number, at: number): TelemetryEvent => ({
  event_id: eventId(n),
  kind: "presence.minute",
  at: new Date(Date.UTC(2026, 11, 3, 9) + at * 60_000).toISOString(),
  session_id: `session_${Math.floor(at / 60)}`,
  harness: "claude",
  repo: "acme/api",
});

describe("reads", () => {
  it("page through 120 people 50 at a time, each once", async () => {
    const orgId = newOrg();
    const people = Array.from({ length: 120 }, (_, index) => `user_${index.toString().padStart(3, "0")}`);
    let n = 0;
    for (const personId of people) {
      await storeOf(orgId).ingest(source(orgId, personId), [
        { event_id: eventId((n += 1)), kind: "session.started", at: "2026-12-03T09:00:00.000Z" },
      ]);
    }
    const range = { from: "2026-12-01", to: "2026-12-31" };
    const seen: string[] = [];
    const sizes: number[] = [];
    let after: string | null = null;
    do {
      const page = await storeOf(orgId).people(orgId, range, after, 50);
      if ("refused" in page) throw new Error("refused");
      sizes.push(page.rows.length);
      seen.push(...page.rows.map((row) => row.person_id));
      after = page.next;
    } while (after !== null);
    expect(sizes).toEqual([50, 50, 20]);
    expect(seen).toEqual(people);
  });

  it("still add up when a sum passes the 64-bit integer range", async () => {
    const orgId = newOrg();
    // The Worker caps each count at 10^12. The store trusts its caller, so go
    // past that: 1100 rows of 2^53 - 1 add up past 2^63, where SUM() throws.
    const events: TelemetryEvent[] = Array.from({ length: 1100 }, (_, index) => ({
      event_id: eventId(index + 1),
      kind: "turn.usage",
      at: "2026-12-03T09:00:00.000Z",
      model: `model_${index}`,
      repo: "acme/api",
      tokens: { output: Number.MAX_SAFE_INTEGER },
    }));
    await storeOf(orgId).ingest(source(orgId, "user_a", ["team_1"]), events);
    const store = storeOf(orgId);
    const range = { from: "2026-12-01", to: "2026-12-31" };
    const answers = [
      await store.overview(orgId, range),
      await store.person(orgId, range, "user_a"),
      await store.people(orgId, range, null, 10),
      await store.teams(orgId, range, null, 10),
      await store.repositories(orgId, range, null, 10),
    ];
    for (const answer of answers) {
      if ("refused" in answer) throw new Error("refused");
      const totals = "rows" in answer ? answer.rows[0] : answer.totals;
      expect(totals?.turns).toBe(1100);
      expect(totals?.tokens.output).toBeGreaterThan(2 ** 63);
      expect(totals?.tokens.reasoning).toBeNull();
    }
  });

  it("find a session that started on the last day a range can name", async () => {
    const orgId = newOrg();
    await storeOf(orgId).ingest(source(orgId), [
      { event_id: eventId(1), kind: "session.started", at: "9999-12-31T23:59:59.999Z", session_id: "last" },
    ]);
    const page = await storeOf(orgId).sessions(orgId, { from: "9999-12-01", to: "9999-12-31" }, { people: null }, null, 10);
    if ("refused" in page) throw new Error("refused");
    expect(page.rows.map((row) => row.session_id)).toEqual(["last"]);
  });

  it("take under 1 KiB of storage per event for a typical Usage day, the README's figure", async () => {
    const orgId = newOrg();
    const empty = await runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => state.storage.sql.databaseSize);
    let n = 0;
    for (let batch = 0; batch < 4; batch += 1) {
      const events: TelemetryEvent[] = [];
      for (let index = 0; index < 250; index += 1) {
        const at = batch * 250 + index;
        events.push(usageTurn((n += 1), at), usageMinute((n += 1), at));
      }
      await storeOf(orgId).ingest(source(orgId, "user_a", ["own_team_1"]), events);
    }
    const full = await runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => state.storage.sql.databaseSize);
    const perEvent = (full - empty) / n;
    expect(perEvent).toBeLessThan(1024);
  });
});

describe("the hourly rollup", () => {
  it("fills once from the events of a store that predates it", async () => {
    const orgId = newOrg();
    const rng = random(77);
    const events = Array.from({ length: 300 }, (_, index) => randomEvent(rng, 900_000 + index));
    await storeOf(orgId).ingest(source(orgId), events);
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry, state) => {
      // As a store from before the table: no rows, no mark.
      state.storage.sql.exec("DELETE FROM rollup_hourly");
      state.storage.kv.delete("rollup_hourly_filled");
      (instance as unknown as { fillHourly(): void }).fillHourly();
      // A second start adds nothing.
      (instance as unknown as { fillHourly(): void }).fillHourly();
    });
    expect(await rowCount(orgId, "rollup_hourly")).toBeGreaterThan(0);
    await expectRollupsMatchEvents(orgId);
  });
});

describe("zone slots", () => {
  it("place a UTC hour on the zone's weekday and hour, across daylight saving", () => {
    const berlin = zoneSlot("Europe/Berlin");
    // Monday 2026-12-07 23:00 UTC is Tuesday 00:00 in Berlin (UTC+1).
    expect(berlin("2026-12-07T23")).toEqual({ weekday: 1, hour: 0 });
    // Summer time ends 2026-10-25 at 01:00 UTC: 00:00 and 01:00 UTC both read 02:00 then 02:00 local.
    expect(berlin("2026-10-25T00")).toEqual({ weekday: 6, hour: 2 });
    expect(berlin("2026-10-25T01")).toEqual({ weekday: 6, hour: 2 });
    // Summer time starts 2026-03-29 at 01:00 UTC: local 02:00 never happens.
    expect(berlin("2026-03-29T00")).toEqual({ weekday: 6, hour: 1 });
    expect(berlin("2026-03-29T01")).toEqual({ weekday: 6, hour: 3 });
    expect(zoneSlot("UTC")("2026-12-06T13")).toEqual({ weekday: 6, hour: 13 });
  });
});

const filter = (over: Partial<BoardFilter> = {}): BoardFilter => ({
  people: null,
  teams: null,
  harness: null,
  tz: "UTC",
  names: true,
  coverage: null,
  ...over,
});

describe("the overview board", () => {
  const PEOPLE = ["user_a", "user_b", "user_c", "user_d"];
  const TEAMS: Record<string, string[]> = { user_a: ["own_t1"], user_b: ["own_t1", "own_t2"], user_c: ["own_t2"], user_d: [] };

  async function seeded(seed: number) {
    const orgId = newOrg();
    const rng = random(seed);
    let n = seed * 100_000;
    for (const person of PEOPLE) {
      const events = Array.from({ length: 250 }, () => randomEvent(rng, (n += 1)));
      await storeOf(orgId).ingest(source(orgId, person, TEAMS[person]), events);
    }
    return orgId;
  }

  const WHERE = `substr(at, 1, 10) BETWEEN ?1 AND ?2 AND (?3 IS NULL OR person_id IN (SELECT value FROM json_each(?3)))
    AND (?4 IS NULL OR harness = ?4)`;
  const ROW_COST = (pick: "reported" | "estimated") =>
    `SELECT COALESCE(SUM(json_extract(cost, '$.${pick}_microusd')), SUM(json_extract(cost, '$.${pick === "reported" ? "estimated" : "reported"}_microusd'))) AS c
     FROM events WHERE kind = 'turn.usage' AND ${WHERE} AND billing_mode = ?5
     GROUP BY substr(at, 1, 10), person_id, COALESCE(harness, ''), COALESCE(model, ''), COALESCE(repo, '')`;

  /** The board's numbers counted straight from `events`. */
  async function recount(orgId: string, from: string, to: string, people: string[] | null, harness: string | null, tz: string) {
    return runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => {
      const sql = state.storage.sql;
      const binds = [from, to, people === null ? null : JSON.stringify(people), harness];
      const head = sql
        .exec(
          `SELECT SUM(kind = 'session.started') AS sessions,
             SUM(CASE WHEN kind = 'turn.usage' THEN ${TOKEN_TOTAL} END) AS tokens,
             COUNT(DISTINCT CASE WHEN kind = 'session.started' THEN person_id END) AS active_people
           FROM events WHERE ${WHERE}`,
          ...binds,
        )
        .one();
      const billed = sql.exec(`SELECT TOTAL(c) AS v FROM (${ROW_COST("reported")})`, ...binds, "api_key").one().v;
      const equivalent = sql
        .exec(`SELECT CASE WHEN COUNT(c) > 0 THEN TOTAL(c) END AS v FROM (${ROW_COST("estimated")})`, ...binds, "subscription")
        .one().v;
      const hourly = sql
        .exec<{ hour: string; person_id: string; kind: string; tokens: number | null }>(
          `SELECT substr(at, 1, 13) AS hour, person_id, kind, CASE WHEN kind = 'turn.usage' THEN ${TOKEN_TOTAL} END AS tokens
           FROM events WHERE kind IN ('session.started', 'turn.usage', 'presence.minute') AND ${WHERE}`,
          ...binds,
        )
        .toArray();
      const peaks = sql
        .exec<{ person_id: string; harness: string | null; peak: number | null; hits: number }>(
          `SELECT person_id, harness,
             MAX(CASE WHEN json_extract(quota, '$.window') = '7d' THEN json_extract(quota, '$.used_percent') END) AS peak,
             COUNT(DISTINCT CASE WHEN json_extract(quota, '$.window') = '5h' AND json_extract(quota, '$.used_percent') >= 100
               THEN COALESCE(json_extract(quota, '$.resets_at'), substr(at, 1, 13)) END) AS hits
           FROM events WHERE kind = 'quota.reading' AND ${WHERE} GROUP BY person_id, harness`,
          ...binds,
        )
        .toArray()
        .filter((row) => (row.peak ?? 0) >= 90 || row.hits > 0);
      const topTokens = sql
        .exec<{ person_id: string; v: number }>(
          `SELECT person_id, SUM(CASE WHEN kind = 'turn.usage' THEN ${TOKEN_TOTAL} END) AS v
           FROM events WHERE ${WHERE} GROUP BY person_id HAVING v > 0 ORDER BY v DESC, person_id LIMIT 10`,
          ...binds,
        )
        .toArray();
      const slot = zoneSlot(tz);
      const cells = new Map<string, { sessions: number; active_minutes: number; tokens: number | null }>();
      for (const row of hourly) {
        const at = slot(row.hour);
        const key = `${at.weekday}:${at.hour}`;
        const cell = cells.get(key) ?? { sessions: 0, active_minutes: 0, tokens: null };
        if (row.kind === "session.started") cell.sessions += 1;
        if (row.kind === "presence.minute") cell.active_minutes += 1;
        if (row.tokens !== null) cell.tokens = (cell.tokens ?? 0) + row.tokens;
        cells.set(key, cell);
      }
      return {
        kpis: {
          sessions: Number(head.sessions ?? 0),
          tokens: head.tokens === null ? null : Number(head.tokens),
          active_people: Number(head.active_people),
          billed_microusd: Number(billed),
          api_equivalent_microusd: equivalent === null ? null : Number(equivalent),
        },
        cells,
        pressure: peaks.map((row) => ({ person_id: row.person_id, harness: row.harness, peak: row.peak, hits: row.hits })),
        topTokens: topTokens.map((row) => ({ person_id: row.person_id, value: Number(row.v) })),
      };
    });
  }

  it("equals a direct sum over the events for every filter", async () => {
    const orgId = await seeded(5);
    const range = { from: "2026-12-01", to: "2026-12-03" };
    let compared = 0;
    for (const people of [null, ["user_a", "user_b"], ["user_d"], []]) {
      for (const harness of [null, "claude", "nobody"]) {
        for (const tz of ["UTC", "Asia/Tokyo", "America/Los_Angeles"]) {
          const board = await storeOf(orgId).board(orgId, range, filter({ people, harness, tz }));
          if ("refused" in board) throw new Error("refused");
          const want = await recount(orgId, range.from, range.to, people, harness, tz);
          const label = JSON.stringify({ people, harness, tz });
          expect(
            {
              sessions: board.kpis.sessions,
              tokens: board.kpis.tokens,
              active_people: board.kpis.active_people,
              billed_microusd: board.kpis.billed_microusd,
              api_equivalent_microusd: board.kpis.api_equivalent_microusd,
            },
            label,
          ).toEqual(want.kpis);
          const cells = new Map(
            board.heatmap.cells.map((cell) => [
              `${cell.weekday}:${cell.hour}`,
              { sessions: cell.sessions, active_minutes: cell.active_minutes, tokens: cell.tokens },
            ]),
          );
          expect(cells, label).toEqual(want.cells);
          expect(
            (board.pressure?.people ?? []).map((row) => ({
              person_id: row.person_id,
              harness: row.harness,
              peak: row.peak_7d,
              hits: row.five_hour_hits,
            })).toSorted((a, b) => `${a.person_id}${a.harness}`.localeCompare(`${b.person_id}${b.harness}`)),
            label,
          ).toEqual(want.pressure.toSorted((a, b) => `${a.person_id}${a.harness}`.localeCompare(`${b.person_id}${b.harness}`)));
          expect(board.top?.people.tokens, label).toEqual(want.topTokens);
          // The trend adds up to the totals, harness by harness.
          expect(board.trend.reduce((sum, row) => sum + row.sessions, 0), label).toBe(board.kpis.sessions);
          compared += want.kpis.sessions;
        }
      }
    }
    expect(compared).toBeGreaterThan(50);
  });

  it("names nobody for a caller who may not see names", async () => {
    const orgId = await seeded(6);
    const board = await storeOf(orgId).board(orgId, { from: "2026-12-01", to: "2026-12-04" }, filter({ names: false }));
    if ("refused" in board) throw new Error("refused");
    expect(board.kpis.sessions).toBeGreaterThan(0);
    expect(board.top).toBeNull();
    expect(board.pressure).toBeNull();
    expect(board.heatmap.cells.length).toBeGreaterThan(0);
    expect(board.heatmap.cells.some((cell) => "top" in cell)).toBe(false);
  });

  it("ranks teams within the teams asked about, and says who reported", async () => {
    const orgId = await seeded(7);
    const board = await storeOf(orgId).board(
      orgId,
      { from: "2026-12-01", to: "2026-12-04" },
      filter({ teams: ["own_t2"], coverage: ["user_a", "user_d", "user_z"] }),
    );
    if ("refused" in board) throw new Error("refused");
    expect(new Set(Object.values(board.top?.teams ?? {}).flat().map((row) => row.team_id))).toEqual(new Set(["own_t2"]));
    expect(board.reporting).toEqual({ recent: ["user_a", "user_d"], ever: ["user_a", "user_d"] });
  });

  it("keeps a harness in not_measured when its quota reading omits used_percent", async () => {
    const orgId = newOrg();
    await storeOf(orgId).ingest(source(orgId, "user_a"), [
      { event_id: eventId(950_001), kind: "session.started", at: "2026-12-02T10:00:00.000Z", session_id: "s1", harness: "codex" },
      { event_id: eventId(950_002), kind: "quota.reading", at: "2026-12-02T10:01:00.000Z", harness: "codex", quota: { window: "7d", plan: "pro" } },
    ]);
    const board = await storeOf(orgId).board(orgId, { from: "2026-12-01", to: "2026-12-04" }, filter());
    if ("refused" in board) throw new Error("refused");
    expect(board.pressure?.not_measured).toEqual(["codex"]);
  });
});

describe("per-account rollups", () => {
  it("separates accounts and swapped emails, keeps latest label, and hides superseded legacy quota", async () => {
    const orgId = newOrg();
    await storeOf(orgId).ingest(source(orgId, "user_a"), [
      {
        event_id: eventId(960_001),
        kind: "turn.usage",
        at: "2026-12-01T10:00:00.000Z",
        harness: "claude",
        account: { id: "default", label: "Work old", email: "Work@Acme.Test" },
        tokens: { uncached_input: 100 },
      },
      {
        event_id: eventId(960_002),
        kind: "turn.usage",
        at: "2026-12-02T10:00:00.000Z",
        harness: "claude",
        account: { id: "default", label: "Work new", email: "work@acme.test" },
        tokens: { uncached_input: 200 },
      },
      {
        event_id: eventId(960_003),
        kind: "turn.usage",
        at: "2026-12-02T11:00:00.000Z",
        harness: "claude",
        account: { id: "default", label: "Work new", email: "swapped@home.test" },
        tokens: { uncached_input: 50 },
      },
      {
        event_id: eventId(960_004),
        kind: "quota.reading",
        at: "2026-12-01T09:00:00.000Z",
        harness: "claude",
        quota: { window: "5h", used_percent: 10 },
      },
      {
        event_id: eventId(960_005),
        kind: "quota.reading",
        at: "2026-12-02T09:00:00.000Z",
        harness: "claude",
        account: { id: "default", label: "Work new", email: "work@acme.test" },
        quota: { window: "5h", used_percent: 40 },
      },
      {
        event_id: eventId(960_006),
        kind: "quota.reading",
        at: "2026-12-02T09:05:00.000Z",
        harness: "claude",
        account: { id: "personal", label: "Personal", email: "me@home.test" },
        quota: { window: "5h", used_percent: 75 },
      },
    ]);
    const view = await storeOf(orgId).person(orgId, { from: "2026-12-01", to: "2026-12-04" }, "user_a");
    if ("refused" in view) throw new Error("refused");
    expect(
      view.by_account.map((row) => ({
        harness: row.harness,
        id: row.account_id,
        label: row.account_label,
        email: row.account_email,
        turns: row.turns,
        input: row.tokens.uncached_input,
      })),
    ).toEqual([
      { harness: "claude", id: "default", label: "Work new", email: "swapped@home.test", turns: 1, input: 50 },
      { harness: "claude", id: "default", label: "Work new", email: "work@acme.test", turns: 2, input: 300 },
    ]);
    expect(view.quota.map((row) => ({ id: row.account_id, email: row.account_email, used: row.used_percent }))).toEqual([
      { id: "default", email: "work@acme.test", used: 40 },
      { id: "personal", email: "me@home.test", used: 75 },
    ]);
  });

  it("backfills rollup_account_daily and quota_account_latest when migrating earlier events", async () => {
    const orgId = newOrg();
    await storeOf(orgId).ingest(source(orgId, "user_a"), [
      {
        event_id: eventId(961_001),
        kind: "turn.usage",
        at: "2026-12-01T10:00:00.000Z",
        harness: "codex",
        account: { id: "personal", label: "Personal", email: "me@example.test" },
        tokens: { uncached_input: 42 },
      },
      {
        event_id: eventId(961_002),
        kind: "quota.reading",
        at: "2026-12-01T10:05:00.000Z",
        harness: "codex",
        account: { id: "personal", label: "Personal", email: "me@example.test" },
        quota: { window: "7d", used_percent: 33 },
      },
    ]);
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry, state) => {
      state.storage.sql.exec("DELETE FROM rollup_account_daily");
      state.storage.sql.exec("DELETE FROM quota_account_latest");
      state.storage.kv.delete("account_rollups_v1");
      (instance as unknown as { migrateAccounts(): void }).migrateAccounts();
    });
    const view = await storeOf(orgId).person(orgId, { from: "2026-12-01", to: "2026-12-02" }, "user_a");
    if ("refused" in view) throw new Error("refused");
    expect(view.by_account).toHaveLength(1);
    expect(view.by_account[0]?.tokens.uncached_input).toBe(42);
    expect(view.by_account[0]?.account_label).toBe("Personal");
    expect(view.quota).toHaveLength(1);
    expect(view.quota[0]?.used_percent).toBe(33);
  });
});

describe("the tool and plan-reading rollups", () => {
  it("fill once from the events of a store that predates them", async () => {
    const orgId = newOrg();
    const rng = random(91);
    const events = Array.from({ length: 600 }, (_, index) => randomEvent(rng, 950_000 + index));
    await storeOf(orgId).ingest(source(orgId), events);
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry, state) => {
      for (const table of ["rollup_tool_daily", "rollup_quota_daily", "quota_cap_hits"]) state.storage.sql.exec(`DELETE FROM ${table}`);
      state.storage.kv.delete("people_rollups_v1");
      (instance as unknown as { fillPeopleRollups(): void }).fillPeopleRollups();
      (instance as unknown as { fillPeopleRollups(): void }).fillPeopleRollups();
    });
    expect(await rowCount(orgId, "rollup_tool_daily")).toBeGreaterThan(0);
    expect(await rowCount(orgId, "rollup_quota_daily")).toBeGreaterThan(0);
    await expectRollupsMatchEvents(orgId);
  });
});

describe("the team and person rollup (#1433)", () => {
  it("fills once from the events of a store that predates it, by the teams each event recorded", async () => {
    const orgId = newOrg();
    const rng = random(133);
    for (const [index, teams] of [["own_team_1"], ["own_team_1", "own_team_2"], []].entries()) {
      const events = Array.from({ length: 200 }, (_, n) => randomEvent(rng, 960_000 + index * 1000 + n));
      await storeOf(orgId).ingest(source(orgId, `user_${index}`, teams), events);
    }
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry, state) => {
      state.storage.sql.exec("DELETE FROM rollup_team_person_daily");
      state.storage.kv.delete("team_person_rollups_v1");
      (instance as unknown as { fillTeamPeople(): void }).fillTeamPeople();
      // A second start adds nothing.
      (instance as unknown as { fillTeamPeople(): void }).fillTeamPeople();
    });
    expect(await rowCount(orgId, "rollup_team_person_daily")).toBeGreaterThan(0);
    await expectRollupsMatchEvents(orgId);
  });
});

/** A December 2026 time, as `MM-DD` and `HH:MM:SS`. */
const at = (day: string, time = "10:00:00") => `2026-${day}T${time}.000Z`;

/** Billed or API-equivalent per person and harness, added up the way rollup rows add: COALESCE per row, then a sum. */
const rowCost = (mode: string, first: string, second: string) =>
  `SELECT person_id, harness, CASE WHEN COUNT(c) > 0 THEN TOTAL(c) END AS v FROM (
     SELECT person_id, COALESCE(harness, '') AS harness,
       COALESCE(SUM(json_extract(cost, '$.${first}')), SUM(json_extract(cost, '$.${second}'))) AS c
     FROM events WHERE kind = 'turn.usage' AND substr(at, 1, 10) BETWEEN ?1 AND ?2 AND billing_mode = '${mode}'
     GROUP BY substr(at, 1, 10), person_id, COALESCE(harness, ''), COALESCE(model, ''), COALESCE(repo, ''))
   GROUP BY person_id, harness`;

describe("the people list and person page", () => {
  const RANGE = { from: "2026-12-01", to: "2026-12-31" };
  let n = 7_000_000;
  const ev = (kind: EventKind, when: string, extra: Partial<TelemetryEvent> = {}): TelemetryEvent => ({
    event_id: eventId((n += 1)),
    kind,
    at: when,
    ...extra,
  });
  const turn = (when: string, session: string, harness: string, extra: Partial<TelemetryEvent>) =>
    ev("turn.usage", when, { session_id: session, harness, ...extra });

  /** Six people whose statuses and figures are worked out by hand below. */
  async function scenario() {
    const orgId = newOrg();
    const send = async (person: string, events: TelemetryEvent[]) => {
      const result = await storeOf(orgId).ingest(source(orgId, person), events);
      if ("refused" in result) throw new Error("refused");
    };
    const codex = { harness: "codex", billing_mode: "api_key", model: "gpt-5.5" } as const;
    await send("user_codex", [
      ev("session.started", at("12-30"), { session_id: "c1", ...codex }),
      turn(at("12-30", "10:01:00"), "c1", "codex", { ...codex, tokens: { output: 100 }, cost: { reported_microusd: 1000 } }),
      turn(at("12-30", "10:02:00"), "c1", "codex", { ...codex, tokens: { output: 100 }, cost: { reported_microusd: 1000 } }),
      // A session that never called a model: not counted.
      ev("session.started", at("12-29"), { session_id: "c2", ...codex }),
    ]);
    const claude = { harness: "claude", billing_mode: "subscription" } as const;
    await send("user_claude", [
      ev("session.started", at("12-20"), { session_id: "k1", ...claude }),
      turn(at("12-20", "10:01:00"), "k1", "claude", { ...claude, model: "opus", tokens: { output: 500 }, cost: { estimated_microusd: 3000 } }),
      ev("session.started", at("12-21"), { session_id: "k2", ...claude }),
      turn(at("12-21", "10:01:00"), "k2", "claude", { ...claude, model: "sonnet", tokens: { output: 300 }, cost: { estimated_microusd: 1000 } }),
      ev("quota.reading", at("12-20", "09:00:00"), { harness: "claude", quota: { window: "7d", used_percent: 95 } }),
      ev("quota.reading", at("12-21", "09:00:00"), { harness: "claude", quota: { window: "7d", used_percent: 80 } }),
      ev("quota.reading", at("12-20", "10:00:00"), { harness: "claude", quota: { window: "5h", used_percent: 100, resets_at: at("12-20", "14:00:00") } }),
      ev("quota.reading", at("12-20", "11:00:00"), { harness: "claude", quota: { window: "5h", used_percent: 100, resets_at: at("12-20", "14:00:00") } }),
      ev("quota.reading", at("12-21", "11:00:00"), { harness: "claude", quota: { window: "5h", used_percent: 100, resets_at: at("12-21", "15:00:00") } }),
      ev("quota.reading", at("12-21", "16:00:00"), { harness: "claude", quota: { window: "5h", used_percent: 50 } }),
      // No value: does not count as a reading.
      ev("quota.reading", at("12-21", "17:00:00"), { harness: "claude", quota: { window: "7d" } }),
      ev("tool.completed", at("12-20", "10:03:00"), { session_id: "k1", harness: "claude", tool: { name: "Bash", kind: "builtin", success: true, duration_ms: 100 } }),
      ev("tool.completed", at("12-20", "10:04:00"), { session_id: "k1", harness: "claude", tool: { name: "Bash", kind: "builtin", success: false, duration_ms: 300 } }),
      ev("tool.completed", at("12-20", "10:05:00"), { session_id: "k1", harness: "claude", tool: { name: "search", kind: "mcp", mcp_server: "linear", success: true } }),
      ev("tool.completed", at("12-21", "10:05:00"), { session_id: "k2", harness: "claude", tool: { name: "review", kind: "skill" } }),
      ev("tool.completed", at("12-21", "10:06:00"), { session_id: "k2", harness: "claude", tool: { kind: "subagent", duration_ms: 5000 } }),
    ]);
    await send("user_quiet", [
      ev("session.started", at("12-05"), { session_id: "q1", harness: "codex" }),
      turn(at("12-05", "10:01:00"), "q1", "codex", { tokens: { output: 10 } }),
      // In the last 14 days: a minute in a chat and a session with no model call.
      ev("presence.minute", at("12-25"), { harness: "claude" }),
      ev("session.started", at("12-25"), { session_id: "q2", harness: "claude" }),
    ]);
    await send("user_gone", [
      ev("session.started", at("12-02"), { session_id: "g1", harness: "codex" }),
      turn(at("12-02", "10:01:00"), "g1", "codex", { tokens: { output: 10 } }),
    ]);
    await send("user_old", [ev("session.started", "2026-11-01T10:00:00.000Z", { session_id: "o1", harness: "codex" })]);
    return orgId;
  }

  const rosterOf = async (orgId: string, people: string[] | null, also: string[]) => {
    const rows = await storeOf(orgId).roster(orgId, RANGE, people, also);
    if ("refused" in rows) throw new Error("refused");
    return new Map(rows.map((row) => [row.person_id, row]));
  };

  it("gives each person the figures and the facts their status is read from", async () => {
    const orgId = await scenario();
    const rows = await rosterOf(orgId, null, ["user_never", "user_old", "user_codex"]);
    expect([...rows.keys()]).toEqual(["user_claude", "user_codex", "user_gone", "user_never", "user_old", "user_quiet"]);

    expect(rows.get("user_codex")).toEqual({
      person_id: "user_codex",
      active_days: 1,
      sessions: 1,
      turns: 2,
      top_model: "gpt-5.5",
      recent: true,
      recent_session: true,
      ever: true,
      by_harness: [
        {
          harness: "codex",
          sessions: 1,
          turns: 2,
          tokens: 200,
          billed_microusd: 2000,
          api_equivalent_microusd: null,
          api_key_turns: 2,
          subscription_turns: 0,
          peak_7d: null,
          five_hour_hits: null,
        },
      ],
    });
    expect(rows.get("user_claude")).toMatchObject({
      active_days: 2,
      sessions: 2,
      top_model: "opus",
      recent: true,
      recent_session: true,
      by_harness: [
        {
          harness: "claude",
          tokens: 800,
          billed_microusd: null,
          api_equivalent_microusd: 4000,
          subscription_turns: 2,
          peak_7d: 95,
          five_hour_hits: 2,
        },
      ],
    });
    expect(rows.get("user_quiet")).toMatchObject({ sessions: 1, active_days: 1, recent: true, recent_session: false, ever: true });
    // A minute in Claude is a harness entry with no turns and no plan reading.
    expect(rows.get("user_quiet")?.by_harness.map((row) => [row.harness, row.turns, row.peak_7d])).toEqual([
      ["claude", 0, null],
      ["codex", 1, null],
    ]);
    expect(rows.get("user_gone")).toMatchObject({ recent: false, ever: true, sessions: 1 });
    expect(rows.get("user_old")).toMatchObject({ recent: false, ever: true, sessions: 0, by_harness: [] });
    expect(rows.get("user_never")).toMatchObject({ recent: false, ever: false, sessions: 0, active_days: 0, by_harness: [] });
  });

  it("lists only the people asked about", async () => {
    const orgId = await scenario();
    const rows = await rosterOf(orgId, ["user_codex", "user_never"], ["user_never", "user_claude"]);
    expect([...rows.keys()]).toEqual(["user_codex", "user_never"]);
  });

  it("adds up to a direct count over the events for random usage", async () => {
    const orgId = newOrg();
    const rng = random(404);
    let m = 8_000_000;
    for (const person of ["user_a", "user_b", "user_c"]) {
      const events = Array.from({ length: 300 }, () => randomEvent(rng, (m += 1)));
      await storeOf(orgId).ingest(source(orgId, person), events);
    }
    const range = { from: "2026-12-01", to: "2026-12-03" };
    const roster = await storeOf(orgId).roster(orgId, range, null, []);
    if ("refused" in roster) throw new Error("refused");
    const expected = await runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => {
      const sql = state.storage.sql;
      const by = (query: string) =>
        new Map(
          sql
            .exec<{ person_id: string; harness: string; v: number | null }>(query, range.from, range.to)
            .toArray()
            .map((row) => [`${row.person_id}/${row.harness}`, row.v]),
        );
      return {
        turns: by(
          `SELECT person_id, COALESCE(harness, '') AS harness, SUM(kind = 'turn.usage') AS v FROM events
           WHERE ${ROLLED_KINDS} AND substr(at, 1, 10) BETWEEN ?1 AND ?2 GROUP BY 1, 2`,
        ),
        tokens: by(
          `SELECT person_id, COALESCE(harness, '') AS harness, SUM(CASE WHEN kind = 'turn.usage' THEN ${TOKEN_TOTAL} END) AS v
           FROM events WHERE ${ROLLED_KINDS} AND substr(at, 1, 10) BETWEEN ?1 AND ?2 GROUP BY 1, 2`,
        ),
        billed: by(rowCost("api_key", "reported_microusd", "estimated_microusd")),
        equivalent: by(rowCost("subscription", "estimated_microusd", "reported_microusd")),
        days: new Map(
          sql
            .exec<{ person_id: string; v: number }>(
              `SELECT person_id, COUNT(DISTINCT substr(at, 1, 10)) AS v FROM events
               WHERE kind = 'turn.usage' AND substr(at, 1, 10) BETWEEN ?1 AND ?2 GROUP BY 1`,
              range.from,
              range.to,
            )
            .toArray()
            .map((row) => [row.person_id, row.v]),
        ),
      };
    });
    let compared = 0;
    for (const row of roster) {
      expect(row.active_days, row.person_id).toBe(expected.days.get(row.person_id) ?? 0);
      for (const entry of row.by_harness) {
        const key = `${row.person_id}/${entry.harness ?? ""}`;
        if (!expected.turns.has(key)) continue;
        expect(entry.turns, key).toBe(expected.turns.get(key));
        expect(entry.tokens, key).toBe(expected.tokens.get(key) ?? null);
        expect(entry.billed_microusd, key).toBe(expected.billed.get(key) ?? null);
        expect(entry.api_equivalent_microusd, key).toBe(expected.equivalent.get(key) ?? null);
        compared += 1;
      }
    }
    expect(compared).toBeGreaterThan(6);
  });

  it("gives the person page its sections", async () => {
    const orgId = await scenario();
    const view = await storeOf(orgId).person(orgId, RANGE, "user_claude");
    if ("refused" in view) throw new Error("refused");
    expect(view.kpis).toEqual({
      sessions: 2,
      turns: 2,
      tokens: 800,
      billed_microusd: null,
      api_equivalent_microusd: 4000,
      unpriced_turns: 0,
      active_minutes: 0,
      active_days: 2,
      ledgers: { bridge_microusd: 4000, all_microusd: 4000, outside_microusd: null, outside_turns: 0 },
    });
    expect(view.trend.map((row) => [row.day, row.harness, row.sessions, row.turns, row.tokens, row.api_equivalent_microusd])).toEqual([
      ["2026-12-20", "claude", 1, 1, 500, 3000],
      ["2026-12-21", "claude", 1, 1, 300, 1000],
    ]);
    expect(view.models.map((row) => [row.model, row.tokens, row.api_equivalent_microusd, row.billed_microusd])).toEqual([
      ["opus", 500, 3000, null],
      ["sonnet", 300, 1000, null],
    ]);
    expect(view.tools).toEqual([
      { kind: "builtin", server: null, name: "Bash", calls: 2, failures: 1, outcomes: 2, mean_duration_ms: 200 },
      { kind: "subagent", server: null, name: null, calls: 1, failures: 0, outcomes: 0, mean_duration_ms: 5000 },
      { kind: "skill", server: null, name: "review", calls: 1, failures: 0, outcomes: 0, mean_duration_ms: null },
      { kind: "mcp", server: "linear", name: "search", calls: 1, failures: 0, outcomes: 1, mean_duration_ms: null },
    ]);
    expect(view.pressure).toEqual([
      {
        harness: "claude",
        measured: true,
        daily: [
          { day: "2026-12-20", peak_7d: 95, peak_5h: 100 },
          { day: "2026-12-21", peak_7d: 80, peak_5h: 100 },
        ],
        // 2026-12-20 is a Sunday: its week starts on Monday the 14th.
        weekly: [
          { week: "2026-12-14", peak_7d: 95 },
          { week: "2026-12-21", peak_7d: 80 },
        ],
        five_hour_hits: 2,
        hit_days: [
          { day: "2026-12-20", hits: 1 },
          { day: "2026-12-21", hits: 1 },
        ],
      },
    ]);

    const codex = await storeOf(orgId).person(orgId, RANGE, "user_codex");
    if ("refused" in codex) throw new Error("refused");
    expect(codex.kpis).toMatchObject({ sessions: 1, billed_microusd: 2000, api_equivalent_microusd: null });
    expect(codex.pressure).toEqual([{ harness: "codex", measured: false, daily: [], weekly: [], five_hour_hits: null, hit_days: [] }]);
  });

  it("lists only sessions that called a model when asked", async () => {
    const orgId = await scenario();
    const all = await storeOf(orgId).sessions(orgId, RANGE, { people: null, personId: "user_codex" }, null, 10);
    const called = await storeOf(orgId).sessions(orgId, RANGE, { people: null, personId: "user_codex", calledModel: true }, null, 10);
    if ("refused" in all || "refused" in called) throw new Error("refused");
    expect(all.rows.map((row) => row.session_id)).toEqual(["c1", "c2"]);
    expect(called.rows.map((row) => row.session_id)).toEqual(["c1"]);
  });

  it("bases recent status on turns and tool calls inside the 14-day window, and deduplicates cross-midnight hit_days", async () => {
    const orgId = newOrg();
    const send = async (person: string, events: TelemetryEvent[]) => {
      const result = await storeOf(orgId).ingest(source(orgId, person), events);
      if ("refused" in result) throw new Error("refused");
    };
    await send("user_long_session", [
      ev("session.started", "2026-11-20T10:00:00.000Z", { session_id: "long_1", harness: "claude" }),
      turn(at("12-30"), "long_1", "claude", { tokens: { output: 50 } }),
    ]);
    await send("user_future_turn", [
      ev("session.started", at("12-25"), { session_id: "fut_1", harness: "claude" }),
      turn("2027-01-05T10:00:00.000Z", "fut_1", "claude", { tokens: { output: 50 } }),
    ]);
    await send("user_tool_only", [
      ev("session.started", "2026-11-20T10:00:00.000Z", { session_id: "tool_1", harness: "claude" }),
      ev("tool.completed", at("12-29"), { session_id: "tool_1", harness: "claude", tool: { name: "Bash", kind: "builtin" } }),
    ]);
    await send("user_midnight", [
      ev("quota.reading", at("12-20", "23:50:00"), { harness: "claude", quota: { window: "5h", used_percent: 100, resets_at: at("12-21", "02:00:00") } }),
      ev("quota.reading", at("12-21", "00:10:00"), { harness: "claude", quota: { window: "5h", used_percent: 100, resets_at: at("12-21", "02:00:00") } }),
    ]);
    const rows = await rosterOf(orgId, null, ["user_long_session", "user_future_turn", "user_tool_only"]);
    expect(rows.get("user_long_session")).toMatchObject({ recent: true, recent_session: true });
    expect(rows.get("user_future_turn")).toMatchObject({ recent: true, recent_session: false });
    expect(rows.get("user_tool_only")).toMatchObject({ recent: true, recent_session: false });

    const view = await storeOf(orgId).person(orgId, RANGE, "user_midnight");
    if ("refused" in view) throw new Error("refused");
    expect(view.pressure).toEqual([
      expect.objectContaining({
        harness: "claude",
        five_hour_hits: 1,
        hit_days: [{ day: "2026-12-20", hits: 1 }],
      }),
    ]);
  });

  it("reads the page of a person with 50,000 turns in under a second", async () => {
    const orgId = newOrg();
    const heavy = "user_heavy";
    const models = ["opus", "sonnet", "haiku"];
    let batch: TelemetryEvent[] = [];
    let m = 9_000_000;
    const flush = async () => {
      if (batch.length === 0) return;
      const result = await storeOf(orgId).ingest(source(orgId, heavy), batch);
      if ("refused" in result) throw new Error("refused");
      batch = [];
    };
    for (let index = 0; index < 50_000; index += 1) {
      const day = 1 + (index % 30);
      const session = `h${Math.floor(index / 100)}`;
      const when = new Date(Date.UTC(2026, 11, day, 9, 0, 0) + (index % 1000) * 1000).toISOString();
      if (index % 100 === 0) batch.push({ event_id: eventId((m += 1)), kind: "session.started", at: when, session_id: session, harness: "claude" });
      batch.push({
        event_id: eventId((m += 1)),
        kind: "turn.usage",
        at: when,
        session_id: session,
        harness: "claude",
        billing_mode: "subscription",
        model: models[index % 3],
        tokens: { uncached_input: 100, output: 20 },
        cost: { estimated_microusd: 50 },
      });
      if (index % 10 === 0) {
        batch.push({
          event_id: eventId((m += 1)),
          kind: "tool.completed",
          at: when,
          session_id: session,
          harness: "claude",
          tool: { name: "Bash", kind: "builtin", success: true, duration_ms: 40 },
        });
      }
      if (batch.length >= 500) await flush();
    }
    await flush();
    const timings: number[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const started = performance.now();
      const view = await storeOf(orgId).person(orgId, RANGE, heavy);
      timings.push(performance.now() - started);
      if ("refused" in view) throw new Error("refused");
      expect(view.kpis.turns).toBe(50_000);
      expect(view.kpis.tokens).toBe(50_000 * 120);
      expect(view.kpis.sessions).toBe(500);
      expect(view.tools[0]?.calls).toBe(5_000);
    }
    const roster = await storeOf(orgId).roster(orgId, RANGE, null, []);
    if ("refused" in roster) throw new Error("refused");
    expect(roster[0]?.by_harness[0]?.turns).toBe(50_000);
    expect(Math.max(...timings), timings.map((ms) => Math.round(ms)).join(", ")).toBeLessThan(1000);
  }, 120_000);
});

/**
 * The R2 bucket with `put` held at a gate until `open()`, counting puts. A
 * `failNext` put throws instead.
 */
function gatedBucket() {
  const gate = latch();
  const arrived = latch();
  const state = { puts: 0, failNext: false };
  const bucket = {
    put: async (...args: Parameters<R2Bucket["put"]>) => {
      state.puts += 1;
      arrived.open();
      await gate.opened;
      if (state.failNext) {
        state.failNext = false;
        throw new Error("r2 down");
      }
      return env.TELEMETRY_CONTENT.put(...args);
    },
    get: (...args: Parameters<R2Bucket["get"]>) => env.TELEMETRY_CONTENT.get(...args),
    delete: (...args: Parameters<R2Bucket["delete"]>) => env.TELEMETRY_CONTENT.delete(...args),
    list: (...args: Parameters<R2Bucket["list"]>) => env.TELEMETRY_CONTENT.list(...args),
  };
  return { bucket, state, open: gate.open, waitForPut: () => arrived.opened };
}

/** A promise that settles when `open` is called. */
function latch(): { opened: Promise<void>; open: () => void } {
  const handle = { open: () => undefined as void };
  const opened = new Promise<void>((resolve) => {
    handle.open = resolve;
  });
  return { opened, open: () => handle.open() };
}

/** Whichever comes first: the promise, or `"still waiting"` after `ms`. */
const within = <T>(promise: Promise<T>, ms: number): Promise<T | "still waiting"> =>
  Promise.race([promise, new Promise<"still waiting">((resolve) => setTimeout(() => resolve("still waiting"), ms))]);

const long = (n: number, text = "p".repeat(3000)): TelemetryEvent => ({ event_id: eventId(n), kind: "prompt", at: "2026-12-03T09:00:00.000Z", text });
const turn = (n: number): TelemetryEvent => ({
  event_id: eventId(n),
  kind: "turn.usage",
  at: "2026-12-03T09:00:00.000Z",
  harness: "claude",
  model: "claude-sonnet-4-5",
  tokens: { output: 10 },
});

describe("a burst of batches (#1541)", () => {

  it("a batch without long text is stored while another batch's R2 writes are slow", async () => {
    const orgId = newOrg();
    const outcome = await runInDurableObject(storeOf(orgId), async (instance: OrgTelemetry) => {
      const r2 = gatedBucket();
      Reflect.set(instance, "env", { ...env, TELEMETRY_CONTENT: r2.bucket });
      const slow = instance.ingest(source(orgId), [long(1)]);
      await r2.waitForPut();
      const quick = await within(instance.ingest(source(orgId, "user_b"), [turn(2)]), 2000);
      r2.open();
      const slowDone = await slow;
      Reflect.set(instance, "env", env);
      return { quick, slowDone, text: await instance.readText(orgId, eventId(1)) };
    });
    expect(outcome).toEqual({ quick: { accepted: 1, duplicates: 0 }, slowDone: { accepted: 1, duplicates: 0 }, text: long(1).text });
  });

  it("turns a batch away, storing nothing, when more events wait than the store can take in time", async () => {
    const orgId = newOrg();
    const before = INGEST_QUEUE.maxWaitingEvents;
    INGEST_QUEUE.maxWaitingEvents = 3;
    try {
      const outcome = await runInDurableObject(storeOf(orgId), async (instance: OrgTelemetry, state) => {
        const r2 = gatedBucket();
        Reflect.set(instance, "env", { ...env, TELEMETRY_CONTENT: r2.bucket });
        const waiting = instance.ingest(source(orgId), [long(1), turn(2)]);
        await r2.waitForPut();
        const turnedAway = await instance.ingest(source(orgId), [turn(3), turn(4)]);
        const small = await within(instance.ingest(source(orgId), [turn(5)]), 2000);
        r2.open();
        const first = await waiting;
        Reflect.set(instance, "env", env);
        const stored = state.storage.sql.exec<{ event_id: string }>("SELECT event_id FROM events ORDER BY event_id").toArray();
        return { turnedAway, small, first, stored: stored.map((row) => row.event_id) };
      });
      expect(outcome).toEqual({
        turnedAway: { busy: true, retry_after_s: 5 },
        small: { accepted: 1, duplicates: 0 },
        first: { accepted: 2, duplicates: 0 },
        stored: [eventId(1), eventId(2), eventId(5)],
      });
    } finally {
      INGEST_QUEUE.maxWaitingEvents = before;
    }
  });

  it("counts every event in an ingestMany call against the queue, and stores the call in one transaction", async () => {
    const orgId = newOrg();
    const before = INGEST_QUEUE.maxWaitingEvents;
    INGEST_QUEUE.maxWaitingEvents = 4;
    try {
      const outcome = await runInDurableObject(storeOf(orgId), async (instance: OrgTelemetry, state) => {
        const r2 = gatedBucket();
        Reflect.set(instance, "env", { ...env, TELEMETRY_CONTENT: r2.bucket });
        const waiting = instance.ingest(source(orgId), [long(1)]);
        await r2.waitForPut();
        // 1 waiting: three people's batches of 2 are each small enough, together not.
        const many = [source(orgId, "user_a"), source(orgId, "user_b"), source(orgId, "user_c")].map((from, index) => ({
          source: from,
          events: [turn(10 + index * 2), turn(11 + index * 2)],
        }));
        const turnedAway = await instance.ingestMany(many);
        r2.open();
        await waiting;
        Reflect.set(instance, "env", env);
        const afterBusy = state.storage.sql.exec("SELECT COUNT(*) AS n FROM events").one().n;
        const transactions = vi.spyOn(state.storage, "transactionSync");
        const stored = await instance.ingestMany(many);
        return { turnedAway, afterBusy, stored, transactions: transactions.mock.calls.length };
      });
      expect(outcome).toEqual({
        turnedAway: { accepted: [], busy: { busy: true, retry_after_s: 5 } },
        afterBusy: 1,
        stored: { accepted: [2, 2, 2], busy: null },
        transactions: 1,
      });
    } finally {
      INGEST_QUEUE.maxWaitingEvents = before;
    }
  });

  it("writes a body two batches both carry once, and stores the event once", async () => {
    const orgId = newOrg();
    const outcome = await runInDurableObject(storeOf(orgId), async (instance: OrgTelemetry) => {
      const r2 = gatedBucket();
      Reflect.set(instance, "env", { ...env, TELEMETRY_CONTENT: r2.bucket });
      const first = instance.ingest(source(orgId), [long(1)]);
      await r2.waitForPut();
      const second = instance.ingest(source(orgId), [long(1), turn(2)]);
      r2.open();
      const results = await Promise.all([first, second]);
      Reflect.set(instance, "env", env);
      // Either batch may reach the queue first; between them, 2 events stored and 1 duplicate.
      const sum = (field: "accepted" | "duplicates") => results.reduce((total, result) => total + ("accepted" in result ? result[field] : 0), 0);
      return { stored: sum("accepted"), duplicates: sum("duplicates"), puts: r2.state.puts, text: await instance.readText(orgId, eventId(1)) };
    });
    expect(outcome).toEqual({
      stored: 2,
      duplicates: 1,
      puts: 1,
      text: long(1).text,
    });
  });

  it("fails every batch waiting on a body R2 would not take, stores none of them, and takes the next try", async () => {
    const orgId = newOrg();
    const outcome = await runInDurableObject(storeOf(orgId), async (instance: OrgTelemetry, state) => {
      const r2 = gatedBucket();
      r2.state.failNext = true;
      Reflect.set(instance, "env", { ...env, TELEMETRY_CONTENT: r2.bucket });
      const first = instance.ingest(source(orgId), [long(1)]).then(() => "stored", (error: Error) => error.message);
      await r2.waitForPut();
      const second = instance.ingest(source(orgId), [long(1), turn(2)]).then(() => "stored", (error: Error) => error.message);
      r2.open();
      const failed = await Promise.all([first, second]);
      const rowsAfterFailure = state.storage.sql.exec("SELECT event_id FROM events").toArray().length;
      const retried = await instance.ingest(source(orgId), [long(1), turn(2)]);
      Reflect.set(instance, "env", env);
      return { failed, rowsAfterFailure, retried, inFlight: (Reflect.get(instance, "bodies") as Map<string, unknown>).size };
    });
    expect(outcome).toEqual({ failed: ["r2 down", "r2 down"], rowsAfterFailure: 0, retried: { accepted: 2, duplicates: 0 }, inFlight: 0 });
  });

  it("a content sweep leaves a body whose batch has not stored its row yet", async () => {
    const orgId = newOrg();
    const survivors = await runInDurableObject(storeOf(orgId), async (instance: OrgTelemetry, state) => {
      await instance.ingest(source(orgId), [turn(1)]);
      const key = contentObjectKey(orgId, long(2));
      await env.TELEMETRY_CONTENT.put(key, new Uint8Array([1, 2, 3]));
      const bodies = Reflect.get(instance, "bodies") as Map<string, Promise<void>>;
      const sweep = Reflect.get(instance, "sweepContent") as (orgId: string, nowMs: number) => Promise<number>;
      bodies.set(key, Promise.resolve());
      state.storage.kv.put("content_sweep", { next_at: 0 });
      await sweep.call(instance, orgId, Date.now());
      const whileWriting = (await env.TELEMETRY_CONTENT.get(key)) !== null;
      bodies.delete(key);
      state.storage.kv.put("content_sweep", { next_at: 0 });
      await sweep.call(instance, orgId, Date.now());
      return { whileWriting, after: (await env.TELEMETRY_CONTENT.get(key)) !== null };
    });
    expect(survivors).toEqual({ whileWriting: true, after: false });
  });
});

describe("two cost ledgers: Bridge, and all agents with those run outside Bridge (#1540)", () => {
  const day = "2026-12-03";
  const minuteOf = (minute: number) => `${day}T09:${String(minute).padStart(2, "0")}:00.000Z`;
  const range = { from: "2026-12-01", to: "2026-12-04" };
  const boardOf = (orgId: string) =>
    storeOf(orgId).board(orgId, range, { people: null, teams: null, harness: null, tz: "UTC", names: true, coverage: null });

  it("splits cost by where the agent ran, and labels sessions from outside Bridge", async () => {
    const orgId = newOrg();
    const events: TelemetryEvent[] = [
      { event_id: eventId(1), kind: "session.started", at: minuteOf(0), session_id: "in_bridge", origin: "bridge", harness: "claude" },
      { event_id: eventId(2), kind: "turn.usage", at: minuteOf(1), session_id: "in_bridge", origin: "bridge", harness: "claude",
        model: "claude-sonnet-5", billing_mode: "api_key", tokens: { output: 10 }, cost: { estimated_microusd: 100 } },
      { event_id: eventId(3), kind: "session.started", at: minuteOf(2), session_id: "terminal", origin: "import", harness: "claude" },
      { event_id: eventId(4), kind: "turn.usage", at: minuteOf(3), session_id: "terminal", origin: "import", harness: "claude",
        model: "claude-sonnet-5", billing_mode: "unknown", tokens: { output: 4 }, cost: { estimated_microusd: 40, price_source: "model_priced" } },
      // A model with no rate: counted as a turn from outside Bridge, priced nowhere.
      { event_id: eventId(5), kind: "turn.usage", at: minuteOf(4), session_id: "terminal", origin: "import", harness: "claude",
        model: "mystery", billing_mode: "unknown", tokens: { output: 2 } },
    ];
    await storeOf(orgId).ingest(source(orgId), events);

    const board = await boardOf(orgId);
    if ("refused" in board) throw new Error("refused");
    expect(board.kpis.ledgers).toEqual({ bridge_microusd: 100, all_microusd: 140, outside_microusd: 40, outside_turns: 2 });
    // The billed figure is unchanged: it never counted turns of unknown billing.
    expect(board.kpis.billed_microusd).toBe(100);
    expect(board.kpis.unpriced_turns).toBe(1);

    const person = await storeOf(orgId).person(orgId, range, "user_a");
    if ("refused" in person) throw new Error("refused");
    expect(person.kpis.ledgers).toEqual(board.kpis.ledgers);

    const page = await storeOf(orgId).sessions(orgId, range, { people: null }, null, 10);
    if ("refused" in page) throw new Error("refused");
    expect(Object.fromEntries(page.rows.map((row) => [row.session_id, row.outside]))).toEqual({ in_bridge: false, terminal: true });
    await expectRollupsMatchEvents(orgId);
  });

  it("leaves the ledgers empty, not zero, when nothing was priced", async () => {
    const orgId = newOrg();
    await storeOf(orgId).ingest(source(orgId), [
      { event_id: eventId(1), kind: "turn.usage", at: minuteOf(1), origin: "bridge", harness: "codex", tokens: { output: 1 } },
    ]);
    const board = await boardOf(orgId);
    if ("refused" in board) throw new Error("refused");
    expect(board.kpis.ledgers).toEqual({ bridge_microusd: null, all_microusd: null, outside_microusd: null, outside_turns: 0 });
  });

  it("adds up for random usage: Bridge plus outside is all, and each equals a recount", async () => {
    const orgId = newOrg();
    const rng = random(1540);
    const events = Array.from({ length: 400 }, (_, index) => {
      const event = randomEvent(rng, 1_540_000 + index);
      return { ...event, origin: index % 3 === 0 ? ("import" as const) : ("bridge" as const) };
    });
    await storeOf(orgId).ingest(source(orgId), events);
    await expectRollupsMatchEvents(orgId);
    const board = await boardOf(orgId);
    if ("refused" in board) throw new Error("refused");
    const recount = await runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) =>
      state.storage.sql
        .exec<{ all: number; outside: number; outside_turns: number }>(
          `SELECT SUM(${EVENT_COST}) AS "all",
             SUM(CASE WHEN origin = 'import' THEN ${EVENT_COST} END) AS outside,
             SUM(origin = 'import') AS outside_turns
           FROM events WHERE kind = 'turn.usage' AND substr(at, 1, 10) BETWEEN ? AND ?`,
          range.from,
          range.to,
        )
        .one(),
    );
    expect(board.kpis.ledgers).toEqual({
      bridge_microusd: recount.all - recount.outside,
      all_microusd: recount.all,
      outside_microusd: recount.outside,
      outside_turns: recount.outside_turns,
    });
  });

  it("fills once from the events of a store that predates the outside columns", async () => {
    const orgId = newOrg();
    const rng = random(1541);
    const events = Array.from({ length: 300 }, (_, index) => ({ ...randomEvent(rng, 1_541_000 + index), origin: index % 2 ? ("import" as const) : undefined }));
    await storeOf(orgId).ingest(source(orgId), events);
    const before = await boardOf(orgId);
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry, state) => {
      // As a store from before the columns: none of them, and no mark.
      const sql = state.storage.sql;
      sql.exec("ALTER TABLE rollup_daily DROP COLUMN outside_turns");
      sql.exec("ALTER TABLE rollup_daily DROP COLUMN outside_microusd");
      sql.exec("ALTER TABLE sessions DROP COLUMN outside");
      state.storage.kv.delete("rollup_outside_v1");
      const fill = () => (instance as unknown as { fillOutside(): void }).fillOutside();
      fill();
      // A second start adds nothing.
      fill();
    });
    await expectRollupsMatchEvents(orgId);
    expect(await boardOf(orgId)).toEqual(before);
  });
});

describe("failed turns and approvals by day (#1440 review)", () => {
  it("a store from before the rollup fills it once from its events, and ingest keeps it", async () => {
    const orgId = newOrg();
    const when = "2026-12-01T10:00:00.000Z";
    const failed: TelemetryEvent = { event_id: eventId(1_440_001), kind: "turn.failed", at: when, session_id: "s", failure: { reason: "auth" } };
    const denied: TelemetryEvent = { event_id: eventId(1_440_002), kind: "approval.decided", at: when, session_id: "s", approval: { decision: "deny" } } as TelemetryEvent;
    await storeOf(orgId).ingest(source(orgId), [failed, denied]);
    const rows = () =>
      runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) =>
        state.storage.sql.exec("SELECT day, turn_failures, approvals, denials FROM rollup_outcome_daily").toArray(),
      );
    expect(await rows()).toEqual([{ day: "2026-12-01", turn_failures: 1, approvals: 1, denials: 1 }]);
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry, state) => {
      state.storage.sql.exec("DELETE FROM rollup_outcome_daily");
      state.storage.kv.delete("rollup_outcome_v1");
      const fill = () => (instance as unknown as { fillOutcomes(): void }).fillOutcomes();
      fill();
      fill();
    });
    expect(await rows()).toEqual([{ day: "2026-12-01", turn_failures: 1, approvals: 1, denials: 1 }]);
  });
});

describe("why a turn failed (#1439)", () => {
  it("is kept on the event, and a store from before it gains the column and keeps its rows", async () => {
    const orgId = newOrg();
    const worked: TelemetryEvent = { event_id: eventId(1_439_001), kind: "turn.usage", at: "2026-12-01T10:00:00.000Z", session_id: "s", harness: "codex" };
    await storeOf(orgId).ingest(source(orgId), [worked]);
    await runInDurableObject(storeOf(orgId), (instance: OrgTelemetry, state) => {
      state.storage.sql.exec("ALTER TABLE events DROP COLUMN failure");
      state.storage.kv.delete("events_failure_v1");
      const add = () => (instance as unknown as { addFailureColumn(): void }).addFailureColumn();
      add();
      add();
    });
    const failed: TelemetryEvent = { ...worked, event_id: eventId(1_439_002), at: "2026-12-01T10:05:00.000Z", kind: "turn.failed", failure: { reason: "auth" } };
    expect(await storeOf(orgId).ingest(source(orgId), [failed])).toEqual({ accepted: 1, duplicates: 0 });
    const page = (await storeOf(orgId).exportEvents(orgId, { from: "2026-12-01", to: "2026-12-01", kinds: null, textKinds: [] }, null)) as unknown as {
      events: ExportedEvent[];
    };
    expect(page.events.map((event) => [event.kind, event.failure])).toEqual([["turn.usage", null], ["turn.failed", { reason: "auth" }]]);
  });
});

const EVENT_COST = "COALESCE(json_extract(cost, '$.reported_microusd'), json_extract(cost, '$.estimated_microusd'))";
