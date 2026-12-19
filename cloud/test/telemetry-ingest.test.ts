// POST /v1/telemetry:ingest (#1426): the parser, the level filter, and the
// route against local D1 and the organization's telemetry store.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../src/http";
import worker from "../src/index";
import { EVENT_KINDS, type EventKind, type OrgTelemetry, type TelemetryEvent } from "../src/org-telemetry";
import { filterEvent, parseBatch, parseEvent } from "../src/telemetry-ingest";
import { encodeCursor } from "../src/telemetry-read";
import { call, callJson, FakeWorkOS, makeKey, overloadStore, type SigningKey } from "./helpers";
import { join, manage, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const DEVICE = "device_mac_01";

/** Every field the contract knows, for a kind. */
function full(kind: EventKind, id = crypto.randomUUID()): Record<string, unknown> {
  return {
    event_id: id,
    kind,
    at: "2026-12-09T10:00:00.123Z",
    device_id: DEVICE,
    session_id: "session_1",
    turn_id: "turn_1",
    origin: "bridge",
    harness: "claude",
    harness_version: "2.1.0",
    model: "claude-opus-5-5",
    serving_model: "claude-opus-5-5-20261101",
    tokens: { uncached_input: 10, cache_read: 20, cache_write: 30, output: 40, reasoning: 5 },
    cost: { reported_microusd: 100, estimated_microusd: 120, price_source: "list" },
    billing_mode: "subscription",
    quota: { window: "5h", used_percent: 42.5, resets_at: "2026-12-09T15:00:00+01:00", plan: "max" },
    repo: "Acme/API",
    tool: { name: "Bash", kind: "builtin", mcp_server: "github", success: true, duration_ms: 12, error_class: "timeout" },
    approval: { decision: "deny", tool: "Bash" },
    pr: { repo: "acme/api", number: 7, state: "open", findings: 3 },
    failure: { reason: "auth" },
    rules: [{ owner_id: "own_team_a", record_id: "pbk_0123" }],
    text: "hello",
  };
}

function detailOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof HttpError) return `${error.status} ${error.detail ?? error.code}`;
    throw error;
  }
  return "accepted";
}

const one = (event: Record<string, unknown>) => detailOf(() => parseEvent(event, "e", DEVICE, NOW));

const batch = (events: unknown[], extra: Record<string, unknown> = {}) =>
  detailOf(() => parseBatch({ schema: 1, events, ...extra }, DEVICE, NOW));
const parsed = (kind: EventKind, repo = "acme/api"): TelemetryEvent =>
  parseEvent({ ...full(kind), repo }, "e", DEVICE, NOW).event;
const kept = (event: TelemetryEvent) =>
  (["tool", "approval", "pr", "failure", "rules", "text"] as const).filter((key) => event[key] !== undefined);

describe("an event", () => {
  it("is accepted with every field, for each kind, normalized", () => {
    for (const kind of EVENT_KINDS) {
      const { event, dropped } = parseEvent(full(kind), "e", DEVICE, NOW);
      expect(dropped, kind).toBe(0);
      expect(event.kind).toBe(kind);
    }
    const { event } = parseEvent({ ...full("prompt", "0193A1B2-C3D4-7E5F-8A9B-0C1D2E3F4A5B") }, "e", DEVICE, NOW);
    expect(event.event_id).toBe("0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b");
    expect(event.at).toBe("2026-12-09T10:00:00.123Z");
    expect(event.repo).toBe("acme/api");
    expect(event.quota?.resets_at).toBe("2026-12-09T14:00:00.000Z");
    expect("device_id" in event).toBe(false);
  });

  it("is accepted with only the three required fields", () => {
    expect(parseEvent({ event_id: crypto.randomUUID(), kind: "presence.minute", at: "2026-12-09T10:00:00Z" }, "e", DEVICE, NOW))
      .toEqual({ event: expect.objectContaining({ kind: "presence.minute" }), dropped: 0 });
  });

  it("is refused for each field out of shape, naming the field", () => {
    const base = full("turn.usage");
    const cases: [Record<string, unknown>, string][] = [
      [{ ...base, event_id: "nope" }, "e.event_id: a UUID"],
      [{ ...base, event_id: undefined }, "e.event_id: a UUID"],
      [{ ...base, kind: "turn" }, "e.kind: one of"],
      [{ ...base, at: "2026-12-09 10:00" }, "e.at: an RFC 3339 time"],
      [{ ...base, at: "2026-12-11T10:00:00Z" }, "e.at: not more than a day ahead"],
      [{ ...base, at: "2024-12-01T10:00:00Z" }, "e.at: not older than 730 days"],
      [{ ...base, device_id: "has space" }, "e.device_id: 1 to 128"],
      [{ ...base, session_id: "" }, "e.session_id: 1 to 128"],
      [{ ...base, turn_id: "x".repeat(129) }, "e.turn_id: 1 to 128"],
      [{ ...base, origin: "cloud" }, "e.origin: one of bridge, import, otlp"],
      [{ ...base, harness: "vim" }, "e.harness: one of"],
      [{ ...base, harness_version: "x".repeat(65) }, "e.harness_version: printable text of 1 to 64"],
      [{ ...base, model: 7 }, "e.model: printable text of 1 to 128"],
      [{ ...base, serving_model: "" }, "e.serving_model: printable text of 1 to 128"],
      [{ ...base, billing_mode: "free" }, "e.billing_mode: one of"],
      [{ ...base, repo: "acme" }, "e.repo: owner/name"],
      [{ ...base, repo: "acme/api/x" }, "e.repo: owner/name"],
      [{ ...base, repo: "/Users/ada/api" }, "e.repo: owner/name"],
      [{ ...base, tokens: { output: -1 } }, "e.tokens.output: a whole number"],
      [{ ...base, tokens: { output: 1.5 } }, "e.tokens.output: a whole number"],
      [{ ...base, tokens: { thinking: 1 } }, "e.tokens: an object with only"],
      [{ ...base, tokens: [] }, "e.tokens: an object with only"],
      [{ ...base, cost: { estimated_microusd: "5" } }, "e.cost.estimated_microusd: a whole number"],
      [{ ...base, cost: { usd: 1 } }, "e.cost: an object with only"],
      [{ ...base, quota: { window: "1d" } }, "e.quota.window: one of"],
      [{ ...base, quota: { used_percent: 1001 } }, "e.quota.used_percent: a number from 0 to 1000"],
      [{ ...base, quota: { resets_at: "soon" } }, "e.quota.resets_at: an RFC 3339 time"],
      [{ ...base, tool: { kind: "plugin" } }, "e.tool.kind: one of"],
      [{ ...base, tool: { success: "yes" } }, "e.tool.success: true or false"],
      [{ ...base, tool: { input: "rm -rf" } }, "e.tool: an object with only"],
      [{ ...base, approval: { decision: "maybe" } }, "e.approval.decision: one of"],
      [{ ...base, pr: { number: 0 } }, "e.pr.number: 1 or more"],
      [{ ...base, pr: { repo: "nope" } }, "e.pr.repo: owner/name"],
      [{ ...base, failure: { reason: "aborted" } }, "e.failure.reason: one of usage_limit, rate_limit, auth,"],
      [{ ...base, failure: {} }, "e.failure.reason: one of"],
      [{ ...base, failure: { reason: "auth", text: "Please run /login" } }, "e.failure: an object with only reason"],
      [{ ...base, text: 5 }, "e.text: a string of at most 16384 bytes"],
      [{ ...base, text: "é".repeat(8193) }, "e.text: a string of at most 16384 bytes"],
      [{ ...base, tokens: null }, "e.tokens: an object with only"],
    ];
    for (const [event, detail] of cases) expect(one(event), detail).toContain(`400 ${detail}`);
  });

  it("is refused for what only looks right: a day the month lacks, hour 24, dot ids, huge counts, control characters", () => {
    const base = full("turn.usage");
    const time = "e.at: an RFC 3339 time";
    const cases: [Record<string, unknown>, string][] = [
      [{ ...base, at: "2026-02-31T10:00:00Z" }, time],
      [{ ...base, at: "2026-04-31T10:00:00Z" }, time],
      [{ ...base, at: "2026-02-29T10:00:00Z" }, time],
      [{ ...base, at: "2026-00-10T10:00:00Z" }, time],
      [{ ...base, at: "2026-12-00T10:00:00Z" }, time],
      [{ ...base, at: "2026-12-09T24:00:00Z" }, time],
      [{ ...base, at: "2026-12-09T10:60:00Z" }, time],
      [{ ...base, at: "2026-12-09T10:00:60Z" }, time],
      [{ ...base, at: "2026-12-09T10:00:00+24:00" }, time],
      [{ ...base, at: "2026-12-09T10:00:00+05:60" }, time],
      [{ ...base, quota: { resets_at: "9999-12-31T23:59:59-23:59" } }, "e.quota.resets_at: an RFC 3339 time"],
      [{ ...base, quota: { resets_at: "0000-01-01T00:00:00+00:01" } }, "e.quota.resets_at: an RFC 3339 time"],
      [{ ...base, session_id: "." }, "e.session_id: 1 to 128"],
      [{ ...base, session_id: ".." }, "e.session_id: 1 to 128"],
      [{ ...base, turn_id: ".." }, "e.turn_id: 1 to 128"],
      [{ ...base, device_id: "." }, "e.device_id: 1 to 128"],
      [{ ...base, repo: "../.." }, "e.repo: owner/name"],
      [{ ...base, repo: "./." }, "e.repo: owner/name"],
      [{ ...base, repo: "acme/.." }, "e.repo: owner/name"],
      [{ ...base, pr: { repo: "../api" } }, "e.pr.repo: owner/name"],
      [{ ...base, tokens: { output: 1_000_000_000_001 } }, "e.tokens.output: a whole number from 0 to 1000000000000"],
      [{ ...base, tokens: { cache_read: Number.MAX_SAFE_INTEGER } }, "e.tokens.cache_read: a whole number"],
      [{ ...base, cost: { reported_microusd: 1e13 } }, "e.cost.reported_microusd: a whole number"],
      [{ ...base, tool: { duration_ms: 1e13 } }, "e.tool.duration_ms: a whole number"],
      [{ ...base, pr: { number: 1e13 } }, "e.pr.number: a whole number"],
      [{ ...base, model: "  \u0000\u001b[31mred\r\n" }, "e.model: printable text"],
      [{ ...base, model: "   " }, "e.model: printable text"],
      [{ ...base, harness_version: "2.1\n" }, "e.harness_version: printable text"],
      [{ ...base, serving_model: "x\u007f" }, "e.serving_model: printable text"],
      [{ ...base, cost: { price_source: "\t" } }, "e.cost.price_source: printable text"],
      [{ ...base, quota: { plan: "max\u0000" } }, "e.quota.plan: printable text"],
      [{ ...base, tool: { name: "\u0000\n" } }, "e.tool.name: printable text"],
      [{ ...base, tool: { mcp_server: " " } }, "e.tool.mcp_server: printable text"],
      [{ ...base, tool: { error_class: "a\rb" } }, "e.tool.error_class: printable text"],
      [{ ...base, approval: { tool: "\u001b" } }, "e.approval.tool: printable text"],
      [{ ...base, pr: { state: "open\n" } }, "e.pr.state: printable text"],
      [{ ...base, pr: { findings: 10_001 } }, "e.pr.findings: a whole number from 0 to 10000"],
      [{ ...base, pr: { findings: -1 } }, "e.pr.findings: a whole number from 0 to 10000"],
      [{ ...base, pr: { findings: 1.5 } }, "e.pr.findings: a whole number from 0 to 10000"],
      [{ ...base, pr: { findings: "3" } }, "e.pr.findings: a whole number from 0 to 10000"],
    ];
    for (const [event, detail] of cases) expect(one(event), JSON.stringify(event.at ?? detail)).toContain(`400 ${detail}`);
  });

  it("is accepted at the edges of what is real", () => {
    const base = full("turn.usage");
    const edges: Record<string, unknown>[] = [
      { ...base, at: "2026-02-28T23:59:59Z" },
      { ...base, at: "2025-12-31T23:59:59.999999999+23:59" },
      { ...base, quota: { resets_at: "2028-02-29T00:00:00Z" } },
      { ...base, quota: { resets_at: "9999-12-31T23:59:59Z" } },
      { ...base, quota: { resets_at: "0000-01-01T00:00:00Z" } },
      { ...base, repo: "acme/.github", session_id: "claude:session:42", turn_id: "a.b" },
      { ...base, tokens: { output: 1_000_000_000_000 }, cost: { estimated_microusd: 1_000_000_000_000 } },
      { ...base, model: "claude opus é", text: "" },
      { ...base, pr: { repo: "acme/api", number: 7, findings: 0 } },
      { ...base, pr: { repo: "acme/api", number: 7, findings: 10_000 } },
    ];
    for (const event of edges) expect(one(event), JSON.stringify(event)).toBe("accepted");
  });

  it("counts, and does not keep, person_id, org_id, unknown keys and another device's id", () => {
    const { event, dropped } = parseEvent(
      { ...full("prompt"), person_id: "user_evil", org_id: "org_other", device_id: "device_other_9", extra: 1 },
      "e",
      DEVICE,
      NOW,
    );
    expect(dropped).toBe(4);
    expect(Object.keys(event)).not.toEqual(expect.arrayContaining(["person_id"]));
    expect(event).not.toHaveProperty("org_id");
    expect(event).not.toHaveProperty("extra");
  });
});

const deliveredRule = (n: number) => ({ owner_id: "own_team_a", record_id: `pbk_${n}` });

describe("rule.delivered (#1440)", () => {
  const base = { event_id: crypto.randomUUID(), kind: "rule.delivered", at: "2026-12-09T10:00:00.000Z" };
  const rule = deliveredRule;

  it("carries 1 to 32 rules, each an owner id and a record id", () => {
    expect(one({ ...base, rules: [rule(1)] })).toBe("accepted");
    expect(one({ ...base, rules: Array.from({ length: 32 }, (_, n) => rule(n)) })).toBe("accepted");
    expect(one({ ...base, rules: [] })).toBe("400 e.rules: 1 to 32 rules");
    expect(one({ ...base, rules: Array.from({ length: 33 }, (_, n) => rule(n)) })).toBe("400 e.rules: 1 to 32 rules");
    expect(one({ ...base, rules: { owner_id: "own_team_a", record_id: "pbk_1" } })).toBe("400 e.rules: 1 to 32 rules");
    expect(one({ ...base, rules: [{ owner_id: "own team", record_id: "pbk_1" }] })).toMatch(/^400 e\.rules\[0\]\.owner_id: /);
    expect(one({ ...base, rules: [{ owner_id: "own_team_a", record_id: ".." }] })).toMatch(/^400 e\.rules\[0\]\.record_id: /);
    expect(one({ ...base, rules: [{ owner_id: "own_team_a" }] })).toMatch(/^400 e\.rules\[0\]\.record_id: /);
    expect(one({ ...base, rules: [{ ...rule(1), body: "Never log secrets" }] })).toBe("400 e.rules[0]: an object with only owner_id, record_id");
  });
});

describe("a batch", () => {
  it("holds 1 to 500 events under schema 1 and nothing else", () => {
    expect(batch([full("prompt")])).toBe("accepted");
    expect(batch(Array.from({ length: 500 }, () => full("presence.minute")))).toBe("accepted");
    expect(batch([])).toBe("400 body.events: 1 to 500 events");
    expect(batch(Array.from({ length: 501 }, () => full("presence.minute")))).toBe("400 body.events: 1 to 500 events");
    expect(detailOf(() => parseBatch({ schema: 2, events: [full("prompt")] }, DEVICE, NOW))).toBe("400 body.schema: 1");
    expect(batch([full("prompt")], { person_id: "x" })).toBe("400 body: an object with only schema and events");
    expect(detailOf(() => parseBatch([], DEVICE, NOW))).toBe("400 body: an object with only schema and events");
  });

  it("refuses an event id twice, whatever its case", () => {
    const id = crypto.randomUUID();
    expect(batch([full("prompt", id), full("reply", id.toUpperCase())])).toBe(
      "400 body.events[1].event_id: repeated in this batch",
    );
  });

  it("names the event at fault", () => {
    expect(batch([full("prompt"), { ...full("prompt"), kind: "x" }])).toContain("400 body.events[1].kind");
  });
});

describe("the level filter", () => {
  it("keeps Usage fields at every level and adds each level's own", () => {
    const cases: [EventKind, 1 | 2 | 3 | 4, string[], number][] = [
      ["prompt", 1, [], 6],
      ["tool.completed", 1, [], 6],
      ["turn.failed", 1, [], 6],
      ["rule.delivered", 1, [], 6],
      ["rule.delivered", 2, ["tool", "approval", "pr", "failure", "rules"], 1],
      ["turn.failed", 2, ["tool", "approval", "pr", "failure", "rules"], 1],
      ["tool.completed", 2, ["tool", "approval", "pr", "failure", "rules"], 1],
      ["prompt", 2, ["tool", "approval", "pr", "failure", "rules"], 1],
      ["prompt", 3, ["tool", "approval", "pr", "failure", "rules", "text"], 0],
      ["reply", 3, ["tool", "approval", "pr", "failure", "rules"], 1],
      ["tool.io", 3, ["tool", "approval", "pr", "failure", "rules"], 1],
      ["reply", 4, ["tool", "approval", "pr", "failure", "rules", "text"], 0],
      ["tool.io", 4, ["tool", "approval", "pr", "failure", "rules", "text"], 0],
      ["turn.usage", 4, ["tool", "approval", "pr", "failure", "rules"], 1],
    ];
    for (const [kind, level, fields, dropped] of cases) {
      const result = filterEvent(parsed(kind), level, null);
      expect(kept(result.event), `${kind} at ${level}`).toEqual(fields);
      expect(result.dropped, `${kind} at ${level}`).toBe(dropped);
      expect(result.event.tokens, `${kind} at ${level}`).toBeDefined();
    }
  });

  it("keeps only Usage outside the repository scope, and when the repository is unknown", () => {
    expect(kept(filterEvent(parsed("reply", "acme/web"), 4, ["acme/api"]).event)).toEqual([]);
    expect(kept(filterEvent(parsed("reply", "acme/api"), 4, ["acme/*"]).event)).toEqual(["tool", "approval", "pr", "failure", "rules", "text"]);
    const { repo: _repo, ...noRepo } = parsed("reply");
    const result = filterEvent(noRepo, 4, ["acme/*"]);
    expect(kept(result.event)).toEqual([]);
    expect(result.dropped).toBe(6);
    expect(kept(filterEvent(noRepo, 4, null).event)).toEqual(["tool", "approval", "pr", "failure", "rules", "text"]);
    expect(kept(filterEvent(parsed("reply", "acme/web"), 4, []).event)).toEqual([]);
  });
});

// The route, against local D1 and the organization's store.

let key: SigningKey;
const { person, organization } = orgFixture(() => key);
const storeOf = (orgId: string) => env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(orgId));

beforeAll(async () => {
  key = await makeKey("kid-telemetry-ingest");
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

/** A fresh event the server will accept today. */
function fresh(kind: EventKind, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    event_id: crypto.randomUUID(),
    kind,
    at: new Date(Date.now() - 60_000).toISOString(),
    session_id: "session_1",
    harness: "claude",
    repo: "acme/api",
    ...overrides,
  };
}

/** 65 replies whose text is long enough for R2: one more than a batch may keep. */
const longReplies = () => Array.from({ length: 65 }, () => fresh("reply", { text: "r".repeat(2049) }));

const ingest = (who: Person, events: unknown[], extra: Record<string, unknown> = {}) =>
  callJson<{ accepted?: number; duplicates?: number; dropped_fields?: number; error?: string }>("/v1/telemetry:ingest", {
    method: "POST",
    token: who.token,
    device: who.device,
    body: { schema: 1, events, ...extra },
  });

async function setLevel(org: Org, level: number, body: Record<string, unknown> = {}) {
  const response = await call(`/v1/organizations/${org.id}/policy`, {
    method: "PATCH",
    token: org.owner.token,
    device: org.owner.device,
    body: { telemetry_level: level, ...body },
  });
  expect(response.status).toBe(200);
}

async function rows(orgId: string, query: string) {
  return runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => state.storage.sql.exec(query).toArray());
}

describe("POST /v1/telemetry:ingest", () => {
  it("needs a token and a registered device", async () => {
    const someone = await person();
    expect((await call("/v1/telemetry:ingest", { method: "POST", body: { schema: 1, events: [] } })).status).toBe(401);
    const unregistered = await callJson("/v1/telemetry:ingest", {
      method: "POST",
      token: someone.token,
      device: "device_never_registered",
      body: { schema: 1, events: [fresh("session.started")] },
    });
    expect(unregistered).toEqual({ status: 403, body: { error: "device_not_registered" } });
  });

  it("answers 503 telemetry_busy with Retry-After, storing nothing, when the store has too much waiting (#1541)", async () => {
    const org = await organization();
    await manage(org.member, org.id);
    await setLevel(org, 2);
    expect((await ingest(org.member, [fresh("session.started")])).status).toBe(202);
    await runInDurableObject(storeOf(org.id), (instance: OrgTelemetry) => {
      Reflect.set(instance, "waitingEvents", 1_000_000);
    });
    try {
      const response = await call("/v1/telemetry:ingest", {
        method: "POST",
        token: org.member.token,
        device: org.member.device,
        body: { schema: 1, events: [fresh("session.started", { session_id: "session_busy" })] },
      });
      expect([response.status, response.headers.get("retry-after"), await response.json()]).toEqual([503, "60", { error: "telemetry_busy" }]);
      expect(await rows(org.id, "SELECT session_id FROM events WHERE session_id = 'session_busy'")).toEqual([]);
    } finally {
      await runInDurableObject(storeOf(org.id), (instance: OrgTelemetry) => {
        Reflect.set(instance, "waitingEvents", 0);
      });
    }
    expect((await ingest(org.member, [fresh("session.started", { session_id: "session_busy" })])).status).toBe(202);
  });

  it("answers 503 telemetry_busy with Retry-After when Cloudflare turns the store away for its queue", async () => {
    const org = await organization();
    await manage(org.member, org.id);
    await setLevel(org, 2);
    const restore = await overloadStore(storeOf(org.id), "ingest");
    try {
      const response = await call("/v1/telemetry:ingest", {
        method: "POST",
        token: org.member.token,
        device: org.member.device,
        body: { schema: 1, events: [fresh("session.started", { session_id: "session_overloaded" })] },
      });
      expect([response.status, response.headers.get("retry-after"), await response.json()]).toEqual([503, "5", { error: "telemetry_busy" }]);
    } finally {
      restore();
    }
    expect((await ingest(org.member, [fresh("session.started", { session_id: "session_overloaded" })])).status).toBe(202);
  });

  it("refuses a person no organization manages, and stores nothing", async () => {
    const org = await organization();
    await setLevel(org, 4);
    // A guest: a member of the organization it does not manage.
    const answer = await ingest(org.member, [fresh("session.started")]);
    expect(answer).toEqual({ status: 403, body: { error: "not_managed" } });
    expect(await rows(org.id, "SELECT * FROM events")).toEqual([]);
  });

  it("refuses a managed person who is no longer a member", async () => {
    const org = await organization();
    await setLevel(org, 4);
    const outsider = await person("outsider");
    await manage(outsider, org.id);
    expect(await ingest(outsider, [fresh("session.started")])).toEqual({ status: 403, body: { error: "not_managed" } });
  });

  it("answers telemetry_off at level 0, including under a team ceiling of 0", async () => {
    const org = await organization();
    await manage(org.member, org.id);
    expect(await ingest(org.member, [fresh("session.started")])).toEqual({ status: 409, body: { error: "telemetry_off" } });
    await setLevel(org, 2);
    expect((await ingest(org.member, [fresh("session.started")])).status).toBe(202);
    await join(org, org.member, org.teamA);
    const capped = await call(`/v1/organizations/${org.id}/teams/${org.teamA}`, {
      method: "PATCH",
      token: org.owner.token,
      device: org.owner.device,
      body: { telemetry_level: 0 },
    });
    expect(capped.status).toBe(200);
    expect(await ingest(org.member, [fresh("session.started")])).toEqual({ status: 409, body: { error: "telemetry_off" } });
  });

  it("stores a level 1 organization's prompt and tool events without their text and tool", async () => {
    const org = await organization();
    await setLevel(org, 1);
    await manage(org.member, org.id);
    const prompt = fresh("prompt", { text: "fix the login bug" });
    const tool = fresh("tool.completed", { tool: { name: "Bash", success: false } });
    const answer = await ingest(org.member, [prompt, tool]);
    expect(answer).toEqual({ status: 202, body: { accepted: 2, duplicates: 0, dropped_fields: 2, expired: 0 } });
    expect(await rows(org.id, "SELECT kind, text_inline, text_ref, tool, level FROM events ORDER BY kind")).toEqual([
      { kind: "prompt", text_inline: null, text_ref: null, tool: null, level: 1 },
      { kind: "tool.completed", text_inline: null, text_ref: null, tool: null, level: 1 },
    ]);
    // Tool counts are Activity: a level 1 session shows none, not a call that never failed.
    const stored = await rows(org.id, "SELECT tool_calls, tool_failures, has_text FROM sessions");
    expect(stored).toEqual([{ tool_calls: 0, tool_failures: 0, has_text: 0 }]);
  });

  it("stores the rules of a rule.delivered at level 2, and none at level 1 (#1440)", async () => {
    const org = await organization();
    await setLevel(org, 2);
    await manage(org.member, org.id);
    const rules = [{ owner_id: "own_team_a", record_id: "pbk_0123" }];
    expect((await ingest(org.member, [fresh("rule.delivered", { rules })])).body).toMatchObject({ accepted: 1, dropped_fields: 0 });
    await setLevel(org, 1);
    expect((await ingest(org.member, [fresh("rule.delivered", { rules })])).body).toMatchObject({ accepted: 1, dropped_fields: 1 });
    const stored = (await rows(org.id, "SELECT kind, rules, level FROM events ORDER BY level DESC")) as { kind: string; rules: string | null; level: number }[];
    expect(stored).toEqual([
      { kind: "rule.delivered", rules: JSON.stringify(rules), level: 2 },
      { kind: "rule.delivered", rules: null, level: 1 },
    ]);
  });

  it("counts tools only where the scope keeps them, and text only when there is some", async () => {
    const org = await organization();
    await setLevel(org, 4, { telemetry_scope: { repositories: ["acme/*"] } });
    await manage(org.member, org.id);
    const failed = { name: "Bash", success: false };
    const answer = await ingest(org.member, [
      fresh("tool.completed", { session_id: "inside", tool: failed }),
      fresh("tool.completed", { session_id: "outside", repo: "personal/secret", tool: failed }),
      fresh("prompt", { session_id: "outside", repo: "acme/api", text: "" }),
    ]);
    expect(answer).toEqual({ status: 202, body: { accepted: 3, duplicates: 0, dropped_fields: 1, expired: 0 } });
    expect(await rows(org.id, "SELECT session_id, tool_calls, tool_failures, has_text FROM sessions ORDER BY session_id")).toEqual([
      { session_id: "inside", tool_calls: 1, tool_failures: 1, has_text: 0 },
      { session_id: "outside", tool_calls: 0, tool_failures: 0, has_text: 0 },
    ]);
  });

  it("keeps prompts at level 3 and stores the same batch only once", async () => {
    const org = await organization();
    await setLevel(org, 3);
    await manage(org.member, org.id);
    const events = [
      fresh("prompt", { text: "add a test" }),
      fresh("turn.usage", { tokens: { output: 50 }, cost: { estimated_microusd: 700 } }),
    ];
    expect(await ingest(org.member, events)).toEqual({
      status: 202,
      body: { accepted: 2, duplicates: 0, dropped_fields: 0, expired: 0 },
    });
    expect(await ingest(org.member, events)).toEqual({
      status: 202,
      body: { accepted: 0, duplicates: 2, dropped_fields: 0, expired: 0 },
    });
    expect(await rows(org.id, "SELECT COUNT(*) AS n FROM events")).toEqual([{ n: 2 }]);
    expect(await rows(org.id, "SELECT turns, output, estimated_microusd FROM rollup_daily WHERE turns > 0")).toEqual([
      { turns: 1, output: 50, estimated_microusd: 700 },
    ]);
    expect(await rows(org.id, "SELECT text_inline FROM events WHERE kind = 'prompt'")).toEqual([
      { text_inline: "add a test" },
    ]);
  });

  it("takes the person, organization, device and teams from the server, never the body", async () => {
    const org = await organization();
    const other = await organization();
    await setLevel(org, 1);
    await manage(org.member, org.id);
    await join(org, org.member, org.sub);
    await join(org, org.member, org.teamB);
    const answer = await ingest(org.member, [
      fresh("session.started", { person_id: org.owner.sub, org_id: other.id, device_id: "device_other_9" }),
    ]);
    expect(answer).toEqual({ status: 202, body: { accepted: 1, duplicates: 0, dropped_fields: 3, expired: 0 } });
    const [row] = await rows(org.id, "SELECT person_id, device_id, team_ids FROM events");
    expect(row).toEqual({
      person_id: org.member.sub,
      device_id: org.member.device,
      team_ids: JSON.stringify([org.parent, org.sub, org.teamB].toSorted()),
    });
    expect(await rows(other.id, "SELECT * FROM events")).toEqual([]);
  });

  it("answers 503 for a long body when the content key is not set, and stores nothing", async () => {
    const org = await organization();
    await setLevel(org, 4);
    await manage(org.member, org.id);
    const response = await worker.fetch(
      new Request("https://cloud.test/v1/telemetry:ingest", {
        method: "POST",
        headers: {
          authorization: `Bearer ${org.member.token}`,
          "x-bridge-device": org.member.device,
          "content-type": "application/json",
        },
        body: JSON.stringify({ schema: 1, events: [fresh("reply", { text: "r".repeat(3000) })] }),
      }),
      { ...env, TELEMETRY_CONTENT_KEY: undefined },
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "telemetry_content_unavailable" });
    expect(await rows(org.id, "SELECT * FROM events")).toEqual([]);
  });

  it("keeps at most 64 long texts from one batch, counted after the level filter", async () => {
    const org = await organization();
    await setLevel(org, 4);
    await manage(org.member, org.id);
    expect(await ingest(org.member, longReplies())).toEqual({
      status: 400,
      body: { error: "bad_request", detail: "body.events: at most 64 texts over 2048 bytes in one batch" },
    });
    expect(await rows(org.id, "SELECT * FROM events")).toEqual([]);
    expect((await ingest(org.member, longReplies().slice(1))).status).toBe(202);
    await setLevel(org, 1);
    expect(await ingest(org.member, longReplies())).toEqual({
      status: 202,
      body: { accepted: 65, duplicates: 0, dropped_fields: 65, expired: 0 },
    });
  });

  it("refuses a body over 1 MiB and a bad batch before reading the directory", async () => {
    const org = await organization();
    await manage(org.member, org.id);
    const huge = Array.from({ length: 70 }, () => fresh("reply", { text: "t".repeat(16_000) }));
    expect((await ingest(org.member, huge)).status).toBe(413);
    expect(await ingest(org.member, [fresh("reply", { kind: "nope" })])).toEqual({
      status: 400,
      body: { error: "bad_request", detail: "body.events[0].kind: one of session.started, session.ended, turn.usage, quota.reading, presence.minute, tool.completed, approval.decided, pr.linked, turn.failed, prompt, reply, tool.io, rule.delivered" },
    });
  });
});

// The read API: aggregates of what was ingested, for org owners and admins.

const read = <T = Record<string, unknown>>(org: Org, who: Person, path: string) =>
  callJson<T & { error?: string; detail?: string }>(`/v1/organizations/${org.id}/telemetry/${path}`, {
    token: who.token,
    device: who.device,
  });

const today = () => new Date().toISOString().slice(0, 10);
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

async function seeded() {
  const org = await organization();
  await setLevel(org, 2);
  await manage(org.member, org.id);
  await manage(org.teamAdmin, org.id);
  await join(org, org.member, org.sub);
  const member = [
    fresh("session.started", { session_id: "s_m1", at: minutesAgo(30), billing_mode: "subscription" }),
    fresh("turn.usage", {
      session_id: "s_m1",
      at: minutesAgo(29),
      billing_mode: "subscription",
      tokens: { output: 100, cache_read: 50 },
      cost: { estimated_microusd: 2000 },
    }),
    fresh("presence.minute", { session_id: "s_m1", at: minutesAgo(29) }),
    fresh("quota.reading", { session_id: undefined, at: minutesAgo(28), quota: { window: "5h", used_percent: 61, plan: "max" } }),
    fresh("session.started", { session_id: "shared", at: minutesAgo(20), repo: undefined, harness: "codex" }),
  ];
  const teamAdmin = [
    fresh("session.started", { session_id: "s_t1", at: minutesAgo(10), billing_mode: "api_key", repo: "acme/web" }),
    fresh("turn.usage", {
      session_id: "s_t1",
      at: minutesAgo(9),
      billing_mode: "api_key",
      repo: "acme/web",
      tokens: { output: 10 },
      cost: { reported_microusd: 300 },
    }),
    fresh("session.started", { session_id: "shared", at: minutesAgo(5) }),
  ];
  expect((await ingest(org.member, member)).status).toBe(202);
  expect((await ingest(org.teamAdmin, teamAdmin)).status).toBe(202);
  return org;
}

describe("GET /v1/organizations/:org_id/telemetry/...", () => {
  it("adds up the organization for an org admin", async () => {
    const org = await seeded();
    const overview = await read<{
      from: string;
      to: string;
      totals: Record<string, unknown>;
      by_harness: { harness: string | null; turns: number }[];
      by_billing_mode: { billing_mode: string | null; turns: number }[];
      people_reporting: number;
    }>(org, org.admin, "overview");
    expect(overview.status).toBe(200);
    expect(overview.body.to).toBe(today());
    expect(overview.body.totals).toEqual({
      sessions: 4,
      turns: 2,
      tokens: { uncached_input: null, cache_read: 50, cache_write: null, output: 110, reasoning: null },
      cost: { reported_microusd: 300, estimated_microusd: 2000 },
      unpriced_turns: 0,
      active_minutes: 1,
    });
    expect(overview.body.by_billing_mode.map((row) => [row.billing_mode, row.turns])).toEqual([
      [null, 0],
      ["api_key", 1],
      ["subscription", 1],
    ]);
    expect(overview.body.by_harness.map((row) => row.harness)).toEqual(["claude", "codex"]);
    expect(overview.body.people_reporting).toBe(2);
  });

  it("lists people by id with their names, and one person's page with plan readings", async () => {
    const org = await seeded();
    const people = await read<{ people: { person_id: string; turns: number; name: unknown }[]; next_cursor: unknown }>(
      org,
      org.owner,
      "people",
    );
    expect(people.body.people.map((row) => row.person_id)).toEqual([org.member.sub, org.teamAdmin.sub].toSorted());
    expect(people.body.next_cursor).toBeNull();
    const first = await read<{ people: unknown[]; next_cursor: string }>(org, org.owner, "people?limit=1");
    const second = await read<{ people: { person_id: string }[]; next_cursor: unknown }>(
      org,
      org.owner,
      `people?limit=1&cursor=${first.body.next_cursor}`,
    );
    expect(first.body.people).toHaveLength(1);
    expect(second.body.people).toHaveLength(1);
    expect(second.body.next_cursor).toBeNull();

    const page = await read<{ person: { id: string }; totals: { turns: number }; quota: unknown[] }>(
      org,
      org.admin,
      `people/${org.member.sub}`,
    );
    expect(page.status).toBe(200);
    expect(page.body.person.id).toBe(org.member.sub);
    expect(page.body.totals.turns).toBe(1);
    expect(page.body.quota).toEqual([
      expect.objectContaining({ harness: "claude", window: "5h", used_percent: 61, plan: "max" }),
    ]);
    // A member with nothing sent yet reads as zeros; a stranger is not here at all.
    expect((await read(org, org.admin, `people/${org.owner.sub}`)).status).toBe(200);
    expect((await read(org, org.admin, "people/user_somebody_else")).status).toBe(404);
  });

  it("lists sessions newest first, a page at a time, and opens one", async () => {
    const org = await seeded();
    const all = await read<{ sessions: { session_id: string; person_id: string; turns: number }[] }>(
      org,
      org.admin,
      "sessions",
    );
    expect(all.body.sessions.map((row) => row.session_id)).toEqual(["shared", "s_t1", "shared", "s_m1"]);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { body: { sessions: { session_id: string }[]; next_cursor: string | null } } = await read(
        org,
        org.admin,
        `sessions?limit=3${cursor ? `&cursor=${cursor}` : ""}`,
      );
      seen.push(...page.body.sessions.map((row) => row.session_id));
      cursor = page.body.next_cursor;
    } while (cursor);
    expect(seen).toEqual(["shared", "s_t1", "shared", "s_m1"]);
    const mine = await read<{ sessions: { session_id: string }[] }>(org, org.admin, `sessions?person_id=${org.member.sub}`);
    expect(mine.body.sessions.map((row) => row.session_id)).toEqual(["shared", "s_m1"]);

    const opened = await read<{ session: { turns: number; tokens_total: number; estimated_microusd: number } }>(
      org,
      org.admin,
      "sessions/s_m1",
    );
    expect(opened.body.session).toEqual(expect.objectContaining({ turns: 1, tokens_total: 150, estimated_microusd: 2000 }));
    // Below Prompts no row says whether it holds text.
    expect(opened.body.session).not.toHaveProperty("has_text");
    // Two people hold "shared": without a person it is no answer, with one it is theirs.
    expect((await read(org, org.admin, "sessions/shared")).status).toBe(404);
    const theirs = await read<{ session: { person_id: string; harness: string } }>(
      org,
      org.admin,
      `sessions/shared?person_id=${org.member.sub}`,
    );
    expect(theirs.body.session).toEqual(expect.objectContaining({ person_id: org.member.sub, harness: "codex" }));
    expect((await read(org, org.admin, "sessions/nope")).status).toBe(404);
  });

  it("adds up teams, counting a sub-team's people in its parent, and repositories", async () => {
    const org = await seeded();
    const teams = await read<{ teams: { team_id: string; name: string | null; turns: number }[] }>(org, org.admin, "teams");
    expect(teams.body.teams.map((row) => [row.team_id, row.name, row.turns])).toEqual(
      [
        [org.parent, "Parent", 1],
        [org.sub, "Sub", 1],
        [org.teamA, "A", 1],
      ].toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
    const repos = await read<{ repositories: { repo: string | null; turns: number; sessions: number }[] }>(
      org,
      org.admin,
      "repositories",
    );
    expect(repos.body.repositories.map((row) => [row.repo, row.turns])).toEqual([
      [null, 0],
      ["acme/api", 1],
      ["acme/web", 1],
    ]);
  });

  it("is closed to anyone outside the organization", async () => {
    // Team admins and members get their own views: telemetry-access.test.ts.
    const org = await seeded();
    const other = await organization();
    const paths = ["overview", "people", `people/${org.member.sub}`, "sessions", "sessions/s_m1", "teams", "repositories"];
    for (const path of paths) {
      expect((await read(org, other.owner, path)).status, path).toBe(404);
      expect((await read(org, org.owner, path)).status, path).toBe(200);
    }
  });

  it("refuses a malformed range, limit or cursor", async () => {
    const org = await seeded();
    const cases: [string, string][] = [
      ["overview?from=2026-13-01", "query.from: a day as YYYY-MM-DD, 1970-01-01 or later"],
      ["overview?to=0000-01-01", "query.to: a day as YYYY-MM-DD, 1970-01-01 or later"],
      ["overview?to=0000-01-29", "query.to: a day as YYYY-MM-DD, 1970-01-01 or later"],
      ["overview?to=1969-12-31", "query.to: a day as YYYY-MM-DD, 1970-01-01 or later"],
      ["overview?to=10000-01-01", "query.to: a day as YYYY-MM-DD, 1970-01-01 or later"],
      [`sessions?cursor=${encodeCursor("sessions", ["not-a-date", "a", "b"])}`, "query.cursor: not a cursor from this list"],
      [`sessions?cursor=${encodeCursor("sessions", ["2026-12-09T10:00:00.000Z", "a b", "s"])}`, "query.cursor: not a cursor from this list"],
      [`people?cursor=${encodeCursor("people", "has space")}`, "query.cursor: not a cursor from this list"],
      ["overview?from=2026-12-09&to=2026-12-01", "query.from: on or before to"],
      ["overview?from=2025-01-01&to=2026-12-01", "query.from: at most 366 days up to to"],
      ["people?limit=0", "query.limit: 1 to 200"],
      ["people?limit=201", "query.limit: 1 to 200"],
      ["people?cursor=nope", "query.cursor: not a cursor from this list"],
      ["overview?person=1", "query: unknown parameter"],
    ];
    for (const [path, detail] of cases) {
      expect(await read(org, org.admin, path), path).toEqual({ status: 400, body: { error: "bad_request", detail } });
    }
    const teams = await read<{ next_cursor: string | null }>(org, org.admin, "teams?limit=1");
    expect(await read(org, org.admin, `people?cursor=${teams.body.next_cursor}`)).toEqual({
      status: 400,
      body: { error: "bad_request", detail: "query.cursor: not a cursor from this list" },
    });
    // A good cursor with what `atob` would also take: padding, '+', '/', a space.
    const people = await read<{ next_cursor: string }>(org, org.admin, "people?limit=1");
    expect(people.body.next_cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    for (const damaged of [`${people.body.next_cursor}=`, `${people.body.next_cursor}%20`, `+${people.body.next_cursor}`, `/${people.body.next_cursor}`]) {
      expect((await read(org, org.admin, `people?limit=1&cursor=${damaged}`)).status, damaged).toBe(400);
    }
    const last = await read(org, org.admin, "overview?from=9999-12-01&to=9999-12-31");
    expect(last.status).toBe(200);
  });

  it("needs a registered device on every path", async () => {
    const org = await seeded();
    const paths = ["overview", "people", `people/${org.member.sub}`, "sessions", "sessions/s_m1", "teams", "repositories"];
    for (const path of paths) {
      const answer = await callJson(`/v1/organizations/${org.id}/telemetry/${path}`, {
        token: org.admin.token,
        device: "device_never_registered",
      });
      expect(answer, path).toEqual({ status: 403, body: { error: "device_not_registered" } });
    }
  });

  it("reads person and session ids percent-encoded, as a client's encodeURIComponent writes them", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const sso = await person("auth0|member:a");
    await join(org, sso, org.ownerId);
    await manage(sso, org.id);
    expect(sso.sub).toContain("|");
    expect((await ingest(sso, [fresh("session.started", { session_id: "claude:session:42" })])).status).toBe(202);
    const page = await read<{ person: { id: string } }>(org, org.admin, `people/${encodeURIComponent(sso.sub)}`);
    expect(page.status).toBe(200);
    expect(page.body.person.id).toBe(sso.sub);
    const session = await read<{ session: { session_id: string } }>(org, org.admin, `sessions/${encodeURIComponent("claude:session:42")}`);
    expect(session.status).toBe(200);
    expect(session.body.session.session_id).toBe("claude:session:42");
    expect((await read(org, org.admin, "sessions/claude:session:42")).status).toBe(200);
    for (const bad of ["people/%E0%A4%A", "sessions/%E0%A4%A", "sessions/%2e%2e", "people/%2e%2e"]) {
      expect((await read(org, org.admin, bad)).status, bad).toBe(404);
    }
  });

  it("accepts and validates optional account metadata at level 1", async () => {
    const org = await organization();
    await setLevel(org, 1);
    await manage(org.member, org.id);
    const bad = await ingest(org.member, [fresh("turn.usage", { account: { id: "../bad" } })]);
    expect(bad.status).toBe(400);
    const unknown = await ingest(org.member, [fresh("turn.usage", { account: { extra: "nope" } })]);
    expect(unknown.status).toBe(400);
    const ok = await ingest(org.member, [
      fresh("turn.usage", {
        harness: "claude",
        account: { id: "personal", label: "Personal", email: "Me@Example.Test" },
        tokens: { output: 12 },
      }),
      fresh("turn.usage", { harness: "claude", account: {} }),
    ]);
    expect(ok).toEqual({ status: 202, body: { accepted: 2, duplicates: 0, dropped_fields: 0, expired: 0 } });
    const page = await read<{ by_account: { account_id: string | null; account_label: string | null; account_email: string | null }[] }>(
      org,
      org.member,
      `people/${org.member.sub}`,
    );
    expect(page.status).toBe(200);
    expect(page.body.by_account.map((row) => [row.account_id, row.account_label, row.account_email])).toEqual([
      [null, null, null],
      ["personal", "Personal", "me@example.test"],
    ]);
  });
});

