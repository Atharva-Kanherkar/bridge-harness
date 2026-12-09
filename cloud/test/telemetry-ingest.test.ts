// POST /v1/telemetry:ingest (#1426): the parser, the level filter, and the
// route against local D1 and the organization's telemetry store.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../src/http";
import worker from "../src/index";
import { EVENT_KINDS, type EventKind, type OrgTelemetry, type TelemetryEvent } from "../src/org-telemetry";
import { filterEvent, parseBatch, parseEvent } from "../src/telemetry-ingest";
import { call, callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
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
    pr: { repo: "acme/api", number: 7, state: "open" },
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
  (["tool", "approval", "pr", "text"] as const).filter((key) => event[key] !== undefined);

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
      [{ ...base, harness_version: "x".repeat(65) }, "e.harness_version: a string of 1 to 64"],
      [{ ...base, model: 7 }, "e.model: a string of 1 to 128"],
      [{ ...base, serving_model: "" }, "e.serving_model: a string of 1 to 128"],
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
      [{ ...base, text: 5 }, "e.text: a string of at most 16384 bytes"],
      [{ ...base, text: "é".repeat(8193) }, "e.text: a string of at most 16384 bytes"],
      [{ ...base, tokens: null }, "e.tokens: an object with only"],
    ];
    for (const [event, detail] of cases) expect(one(event), detail).toContain(`400 ${detail}`);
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
      ["prompt", 1, [], 4],
      ["tool.completed", 1, [], 4],
      ["tool.completed", 2, ["tool", "approval", "pr"], 1],
      ["prompt", 2, ["tool", "approval", "pr"], 1],
      ["prompt", 3, ["tool", "approval", "pr", "text"], 0],
      ["reply", 3, ["tool", "approval", "pr"], 1],
      ["tool.io", 3, ["tool", "approval", "pr"], 1],
      ["reply", 4, ["tool", "approval", "pr", "text"], 0],
      ["tool.io", 4, ["tool", "approval", "pr", "text"], 0],
      ["turn.usage", 4, ["tool", "approval", "pr"], 1],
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
    expect(kept(filterEvent(parsed("reply", "acme/api"), 4, ["acme/*"]).event)).toEqual(["tool", "approval", "pr", "text"]);
    const { repo: _repo, ...noRepo } = parsed("reply");
    const result = filterEvent(noRepo, 4, ["acme/*"]);
    expect(kept(result.event)).toEqual([]);
    expect(result.dropped).toBe(4);
    expect(kept(filterEvent(noRepo, 4, null).event)).toEqual(["tool", "approval", "pr", "text"]);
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
    expect(answer).toEqual({ status: 202, body: { accepted: 2, duplicates: 0, dropped_fields: 2 } });
    expect(await rows(org.id, "SELECT kind, text_inline, text_ref, tool, level FROM events ORDER BY kind")).toEqual([
      { kind: "prompt", text_inline: null, text_ref: null, tool: null, level: 1 },
      { kind: "tool.completed", text_inline: null, text_ref: null, tool: null, level: 1 },
    ]);
    const stored = await rows(org.id, "SELECT tool_calls, tool_failures, has_text FROM sessions");
    expect(stored).toEqual([{ tool_calls: 1, tool_failures: 0, has_text: 0 }]);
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
      body: { accepted: 2, duplicates: 0, dropped_fields: 0 },
    });
    expect(await ingest(org.member, events)).toEqual({
      status: 202,
      body: { accepted: 0, duplicates: 2, dropped_fields: 0 },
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
    expect(answer).toEqual({ status: 202, body: { accepted: 1, duplicates: 0, dropped_fields: 3 } });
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

  it("refuses a body over 1 MiB and a bad batch before reading the directory", async () => {
    const org = await organization();
    await manage(org.member, org.id);
    const huge = Array.from({ length: 70 }, () => fresh("reply", { text: "t".repeat(16_000) }));
    expect((await ingest(org.member, huge)).status).toBe(413);
    expect(await ingest(org.member, [fresh("reply", { kind: "nope" })])).toEqual({
      status: 400,
      body: { error: "bad_request", detail: "body.events[0].kind: one of session.started, session.ended, turn.usage, quota.reading, presence.minute, tool.completed, approval.decided, pr.linked, prompt, reply, tool.io" },
    });
  });
});
