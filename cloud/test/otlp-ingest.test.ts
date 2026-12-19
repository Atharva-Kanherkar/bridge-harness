// POST /v1/otlp/v1/logs and /metrics (Team Dashboard 18), end to end against
// local D1 and the organization's telemetry store: keys, who an event is
// about, the level filter, retention, idempotency, the rollups, and reads.

import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTelemetry, TelemetryEvent } from "../src/org-telemetry";
import { decodeLogs, type LogRecord } from "../src/otlp/decode";
import { mapRecord } from "../src/otlp/map";
import { sessionStarts } from "../src/otlp/route";
import { call, callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import codexExec from "./fixtures/otlp/codex-exec-0.172.0.json";
import { gzip, logsJson, logsProtobuf, metricsProtobuf, type Json, type RecordSpec } from "./otlp-encode";
import { manage, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const { organization, person } = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("kid-otlp-ingest");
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

const storeOf = (orgId: string) => env.ORG_TELEMETRY.get(env.ORG_TELEMETRY.idFromName(orgId));

async function rows(orgId: string, query: string) {
  return runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) => state.storage.sql.exec(query).toArray());
}

async function setLevel(org: Org, level: number) {
  const response = await call(`/v1/organizations/${org.id}/policy`, {
    method: "PATCH",
    token: org.owner.token,
    device: org.owner.device,
    body: { telemetry_level: level },
  });
  expect(response.status).toBe(200);
}

async function newKey(org: Org, body: Json = { label: "CI" }): Promise<{ id: string; token: string }> {
  const made = await callJson<{ key: { id: string }; token: string }>(`/v1/organizations/${org.id}/ingest-keys`, {
    method: "POST",
    token: org.owner.token,
    device: org.owner.device,
    body,
  });
  expect(made.status).toBe(201);
  return { id: made.body.key.id, token: made.body.token };
}

async function setEmail(who: Person, email: string) {
  await env.DB.prepare("UPDATE persons SET email = ?2 WHERE id = ?1").bind(who.sub, email).run();
}

function post(path: string, token: string | null, body: Uint8Array, type = "application/x-protobuf", headers: Record<string, string> = {}) {
  const all = new Headers({ "content-type": type, ...headers });
  if (token !== null) all.set("authorization", `Bearer ${token}`);
  return exports.default.fetch(new Request(`https://cloud.test${path}`, { method: "POST", headers: all, body }));
}

const sendJson = (token: string, request: Json) => post("/v1/otlp/v1/logs", token, new TextEncoder().encode(JSON.stringify(request)), "application/json");
const sendProtobuf = (token: string, request: Json) => post("/v1/otlp/v1/logs", token, logsProtobuf(request));

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

/** Claude Code records as its exporter sends them, `minutes` ago. */
function claude(records: { name: string; attributes: Json }[], resource: Json = {}, minutes = 5): Json {
  const specs: RecordSpec[] = records.map((record, index) => ({
    name: record.name,
    at: minutesAgo(minutes - index / 100),
    attributes: { "session.id": "claude-session-1", "app.version": "2.1.352", ...record.attributes },
  }));
  return logsJson({ "service.name": "claude-code", ...resource }, specs);
}

/** The recorded Codex run, moved so its last record is a minute ago. */
function codexNow(): Json {
  const copy = structuredClone(codexExec) as Json;
  let latest = 0n;
  for (const resourceLogs of copy.resourceLogs as Json[]) {
    for (const scope of resourceLogs.scopeLogs as Json[]) {
      for (const record of scope.logRecords as Json[]) {
        const time = BigInt(record.timeUnixNano as string);
        if (time > latest) latest = time;
      }
    }
  }
  const shift = BigInt(Date.now() - 60_000) * 1_000_000n - latest;
  for (const resourceLogs of copy.resourceLogs as Json[]) {
    for (const scope of resourceLogs.scopeLogs as Json[]) {
      for (const record of scope.logRecords as Json[]) record.timeUnixNano = String(BigInt(record.timeUnixNano as string) + shift);
    }
  }
  return copy;
}

const API_REQUEST = { name: "api_request", attributes: { "user.email": "dev@example.com", model: "claude-haiku-4-5", input_tokens: 100n, output_tokens: 50n, cost_usd_micros: 900n } };

describe("POST /v1/otlp/v1/logs", () => {
  it("answers 401, the same way, for a missing, malformed, unknown, wrong or revoked key", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const live = await newKey(org);
    const body = logsProtobuf(claude([API_REQUEST]));
    const revoked = await newKey(org, { label: "old" });
    await call(`/v1/organizations/${org.id}/ingest-keys/${revoked.id}`, { method: "DELETE", token: org.owner.token, device: org.owner.device });
    const wrong = `${live.token.slice(0, -1)}${live.token.endsWith("A") ? "B" : "A"}`;
    for (const token of [null, "nope", `bik1.ik_${"0".repeat(24)}.${"A".repeat(43)}`, wrong, revoked.token, org.owner.token]) {
      const response = await post("/v1/otlp/v1/logs", token, body);
      expect([response.status, await response.json()], String(token)).toEqual([401, { error: "unauthorized" }]);
    }
    expect(await rows(org.id, "SELECT * FROM events")).toEqual([]);
  });

  it("takes the bearer scheme in any case, since people type it into exporter settings", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const { token } = await newKey(org, { label: "CI", identity: "ci:acme/web" });
    for (const scheme of ["bearer", "BEARER", "Bearer"]) {
      const response = await post("/v1/otlp/v1/logs", null, logsProtobuf(claude([API_REQUEST])), "application/x-protobuf", { authorization: `${scheme} ${token}` });
      expect(response.status, scheme).toBe(200);
    }
    const basic = await post("/v1/otlp/v1/logs", null, logsProtobuf(claude([API_REQUEST])), "application/x-protobuf", { authorization: `Basic ${token}` });
    expect(basic.status).toBe(401);
  });

  it("answers 401 for a live key once its organization is deleted", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const { token } = await newKey(org, { label: "CI", identity: "ci:acme/web" });
    await env.DB.prepare("UPDATE organizations SET deleted_at = ?2 WHERE id = ?1").bind(org.id, new Date().toISOString()).run();
    const response = await sendProtobuf(token, claude([API_REQUEST]));
    expect([response.status, await response.json()]).toEqual([401, { error: "unauthorized" }]);
  });

  it("answers 409 telemetry_off when the organization captures nothing", async () => {
    const org = await organization();
    const { token } = await newKey(org, { label: "CI", identity: "ci:acme/web" });
    const response = await sendProtobuf(token, claude([API_REQUEST]));
    expect([response.status, await response.json()]).toEqual([409, { error: "telemetry_off" }]);
  });

  it("answers 415 for another content type and 400 for a body that does not decode, storing nothing", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const { token } = await newKey(org, { label: "CI", identity: "ci:acme/web" });
    expect((await post("/v1/otlp/v1/logs", token, new Uint8Array([1]), "text/plain")).status).toBe(415);
    expect((await post("/v1/otlp/v1/logs", token, new Uint8Array([0x0a, 0x09, 0x00]))).status).toBe(400);
    expect((await post("/v1/otlp/v1/logs", token, new TextEncoder().encode("{"), "application/json")).status).toBe(400);
    expect(await rows(org.id, "SELECT * FROM events")).toEqual([]);
  });

  it("puts a service key's events on its service row with the key's repository, gzip or not", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const ci = await newKey(org, { label: "Web CI", identity: "ci:acme/web", repo: "acme/web" });
    const request = claude([API_REQUEST, { name: "tool_result", attributes: { tool_name: "Bash", success: "true" } }]);
    const response = await post("/v1/otlp/v1/logs", ci.token, await gzip(logsProtobuf(request)), "application/x-protobuf", { "content-encoding": "gzip" });
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array());
    const stored = await rows(org.id, "SELECT person_id, device_id, origin, repo, kind, harness FROM events WHERE kind != 'session.started' ORDER BY at");
    expect(await rows(org.id, "SELECT person_id, origin, repo, harness FROM events WHERE kind = 'session.started'")).toEqual([
      { person_id: `svc:${ci.id}`, origin: "otlp", repo: "acme/web", harness: "claude" },
    ]);
    expect(stored).toEqual([
      { person_id: `svc:${ci.id}`, device_id: `otlp:${ci.id}`, origin: "otlp", repo: "acme/web", kind: "turn.usage", harness: "claude" },
      { person_id: `svc:${ci.id}`, device_id: `otlp:${ci.id}`, origin: "otlp", repo: "acme/web", kind: "tool.completed", harness: "claude" },
    ]);
    const persons = await env.DB.prepare("SELECT COUNT(*) AS n FROM persons WHERE id LIKE 'svc:%'").first<{ n: number }>();
    expect(persons?.n).toBe(0);

    const used = await env.DB.prepare("SELECT accepted_events, unmatched_events, last_used_at FROM ingest_keys WHERE id = ?1").bind(ci.id).first<Record<string, unknown>>();
    expect(used).toMatchObject({ accepted_events: 2, unmatched_events: 0 });
    expect(used?.last_used_at).not.toBeNull();
  });

  it("attributes an email to the managed member with it, and nobody else's events to anyone", async () => {
    const org = await organization();
    await setLevel(org, 2);
    await manage(org.member, org.id);
    await setEmail(org.member, "Dev@Example.com");
    const other = await organization();
    await manage(other.member, other.id);
    await setEmail(other.member, "elsewhere@example.com");
    const box = await newKey(org, { label: "Linux box" });

    const request = claude([
      API_REQUEST,
      { name: "api_request", attributes: { "user.email": "stranger@example.com", model: "claude-haiku-4-5" } },
      { name: "api_request", attributes: { "user.email": "elsewhere@example.com", model: "claude-haiku-4-5" } },
      { name: "api_request", attributes: { model: "claude-haiku-4-5" } },
      { name: "api_error", attributes: { "user.email": "dev@example.com" } },
    ]);
    const response = await sendJson(box.token, request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ partialSuccess: { rejectedLogRecords: 4, errorMessage: "not stored: 3 unmatched, 1 unknown event" } });
    expect(await rows(org.id, "SELECT DISTINCT person_id FROM events")).toEqual([{ person_id: org.member.sub }]);
    expect(await rows(other.id, "SELECT * FROM events")).toEqual([]);
    const persons = await env.DB.prepare("SELECT COUNT(*) AS n FROM persons WHERE email IN ('stranger@example.com')").first<{ n: number }>();
    expect(persons?.n).toBe(0);
    const counts = await env.DB.prepare("SELECT accepted_events, unmatched_events FROM ingest_keys WHERE id = ?1").bind(box.id).first();
    expect(counts).toEqual({ accepted_events: 1, unmatched_events: 3 });
  });

  it("does not attribute to a managed person who left the organization", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const leaver = await person("leaver");
    await manage(leaver, org.id);
    await setEmail(leaver, "leaver@example.com");
    const box = await newKey(org, { label: "Linux box" });
    const response = await sendJson(box.token, claude([{ name: "api_request", attributes: { "user.email": "leaver@example.com" } }]));
    expect(await response.json()).toEqual({ partialSuccess: { rejectedLogRecords: 1, errorMessage: "not stored: 1 unmatched" } });
  });

  it("keeps no prompt text and no tool details below the levels that allow them", async () => {
    const org = await organization();
    await setLevel(org, 1);
    const ci = await newKey(org, { label: "CI", identity: "ci:acme/web", repo: "acme/web" });
    const request = claude([
      { name: "user_prompt", attributes: { prompt: "the secret plan" } },
      { name: "tool_result", attributes: { tool_name: "Bash", success: "false" } },
      { name: "tool_decision", attributes: { tool_name: "Bash", decision: "reject" } },
    ]);
    expect((await sendProtobuf(ci.token, request)).status).toBe(200);
    const stored = await rows(org.id, "SELECT kind, text_inline, text_ref, tool, approval FROM events WHERE kind != 'session.started' ORDER BY at");
    expect(stored).toEqual([
      { kind: "prompt", text_inline: null, text_ref: null, tool: null, approval: null },
      { kind: "tool.completed", text_inline: null, text_ref: null, tool: null, approval: null },
      { kind: "approval.decided", text_inline: null, text_ref: null, tool: null, approval: null },
    ]);
  });

  it("stores each event once when an exporter sends the same request again", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const ci = await newKey(org, { label: "CI", identity: "ci:acme/web" });
    const request = claude([API_REQUEST, { name: "tool_result", attributes: { tool_name: "Bash" } }]);
    expect((await sendProtobuf(ci.token, request)).status).toBe(200);
    expect((await sendJson(ci.token, request)).status).toBe(200);
    // Two records and their session's one start.
    expect(await rows(org.id, "SELECT kind, COUNT(*) AS n FROM events GROUP BY kind ORDER BY kind")).toEqual([
      { kind: "session.started", n: 1 },
      { kind: "tool.completed", n: 1 },
      { kind: "turn.usage", n: 1 },
    ]);
    expect(await env.DB.prepare("SELECT accepted_events FROM ingest_keys WHERE id = ?1").bind(ci.id).first()).toEqual({ accepted_events: 2 });
  });

  it("leaves out an event past the retention window", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const ci = await newKey(org, { label: "CI", identity: "ci:acme/web" });
    const old = claude([API_REQUEST], {}, 200 * 24 * 60);
    expect(await (await sendJson(ci.token, old)).json()).toEqual({ partialSuccess: { rejectedLogRecords: 1, errorMessage: "not stored: 1 expired" } });
    expect(await rows(org.id, "SELECT * FROM events")).toEqual([]);
  });

  it("answers 503 with Retry-After when the store is busy, and the resend stores everything once", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const ci = await newKey(org, { label: "CI", identity: "ci:acme/web" });
    await runInDurableObject(storeOf(org.id), (instance: OrgTelemetry) => {
      Reflect.set(instance, "waitingEvents", 1_000_000);
    });
    const request = claude([API_REQUEST]);
    try {
      const busy = await sendProtobuf(ci.token, request);
      expect([busy.status, busy.headers.get("retry-after"), await busy.json()]).toEqual([503, "60", { error: "telemetry_busy" }]);
      expect(await rows(org.id, "SELECT * FROM events")).toEqual([]);
    } finally {
      await runInDurableObject(storeOf(org.id), (instance: OrgTelemetry) => {
        Reflect.set(instance, "waitingEvents", 0);
      });
    }
    expect((await sendProtobuf(ci.token, request)).status).toBe(200);
    expect(await rows(org.id, "SELECT kind, COUNT(*) AS n FROM events GROUP BY kind ORDER BY kind")).toEqual([
      { kind: "session.started", n: 1 },
      { kind: "turn.usage", n: 1 },
    ]);
  });

  it("stores 2,000 records from one request", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const ci = await newKey(org, { label: "CI", identity: "ci:acme/web" });
    const many = claude(Array.from({ length: 2000 }, (_, index) => ({ name: "tool_result", attributes: { tool_name: "Bash", call: String(index) } })), {}, 30);
    const response = await sendProtobuf(ci.token, many);
    expect(response.status).toBe(200);
    expect(await rows(org.id, "SELECT kind, COUNT(*) AS n FROM events GROUP BY kind ORDER BY kind")).toEqual([
      { kind: "session.started", n: 1 },
      { kind: "tool.completed", n: 2000 },
    ]);
  });

  it("takes the recorded Codex run as protobuf and reports what it dropped", async () => {
    const org = await organization();
    await setLevel(org, 3);
    await manage(org.member, org.id);
    await setEmail(org.member, "dev@example.com");
    const box = await newKey(org, { label: "Linux box", repo: "acme/api" });
    const response = await sendProtobuf(box.token, codexNow());
    expect(response.status).toBe(200);
    // partial_success { rejected_log_records: 21, error_message: "not stored: 21 unknown event" }
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(new TextDecoder().decode(bytes.subarray(6))).toBe("not stored: 21 unknown event");
    expect(await rows(org.id, "SELECT COUNT(*) AS n FROM events WHERE kind = 'session.started'")).toEqual([{ n: 1 }]);
    const kinds = await rows(org.id, "SELECT kind, harness, billing_mode, repo FROM events WHERE kind != 'session.started' ORDER BY at");
    expect(kinds.map((row) => row.kind)).toEqual(["turn.usage", "prompt", "turn.usage", "approval.decided", "tool.completed", "tool.completed", "turn.usage"]);
    expect(kinds.every((row) => row.harness === "codex" && row.billing_mode === "subscription" && row.repo === "acme/api")).toBe(true);
  });
});

describe("the rollups", () => {
  it("are the same as the equivalent device events give, outside-Bridge ledger included", async () => {
    const org = await organization();
    await setLevel(org, 4);
    await manage(org.member, org.id);
    await setEmail(org.member, "dev@example.com");
    await manage(org.admin, org.id);
    const box = await newKey(org, { label: "Linux box", repo: "acme/api" });

    const codex = codexNow();
    const claudeRun = claude([API_REQUEST, { name: "api_request", attributes: { "user.email": "dev@example.com", model: "claude-opus-5-5", input_tokens: 7n, cache_read_tokens: 9n, output_tokens: 3n } }]);
    expect((await sendProtobuf(box.token, codex)).status).toBe(200);
    expect((await sendJson(box.token, claudeRun)).status).toBe(200);

    // The same turns, sent by the admin's Mac as imported transcripts.
    const records = [codex, claudeRun].flatMap((request) => decodeLogs(new TextEncoder().encode(JSON.stringify(request)), "json"));
    const events = records.flatMap((record: LogRecord) => {
      const outcome = mapRecord(record, { keyRepo: "acme/api", now: Date.now() });
      return "mapped" in outcome ? [{ ...outcome.mapped.event, origin: "import", event_id: crypto.randomUUID() }] : [];
    });
    // The importer sends a start for each session it finds, as OTLP ingest makes one.
    const subject = { personId: org.admin.sub, teamIds: [], level: 4 as const, repositories: null };
    const starts = await sessionStarts("device", subject, events as TelemetryEvent[]);
    expect(starts.length).toBe(2);
    events.push(...starts.map((start) => ({ ...start, origin: "import" as const, event_id: crypto.randomUUID() })));
    const device = await callJson("/v1/telemetry:ingest", {
      method: "POST",
      token: org.admin.token,
      device: org.admin.device,
      body: { schema: 1, events },
    });
    expect(device.status).toBe(202);

    const daily = async (personId: string) =>
      (await rows(org.id, `SELECT * FROM rollup_daily WHERE person_id = '${personId}' ORDER BY harness, model`)).map(({ person_id: _person, ...row }) => row);
    const mine = await daily(org.member.sub);
    // gpt-6-luna, claude-haiku-4-5 and claude-opus-5-5, and each harness's session start (no model), as the importer's.
    expect(mine.map((row) => `${row.harness}:${row.model}`)).toEqual(["claude:", "claude:claude-haiku-4-5", "claude:claude-opus-5-5", "codex:", "codex:gpt-6-luna"]);
    expect(mine).toEqual(await daily(org.admin.sub));
    expect(mine.every((row) => row.outside_turns === row.turns)).toBe(true);
    expect(mine.filter((row) => row.model !== "").every((row) => (row.turns as number) > 0)).toBe(true);
    const sessions = await rows(org.id, `SELECT TOTAL(sessions) AS n FROM rollup_daily WHERE person_id = '${org.member.sub}'`);
    expect(sessions).toEqual([{ n: 2 }]);
  });

  it("count each session once, started at its earliest event, however many requests name it", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const ci = await newKey(org, { label: "CI", identity: "ci:acme/web" });
    const later = claude([{ name: "api_request", attributes: { "session.id": "s-1", model: "claude-haiku-4-5", input_tokens: 5n } }], {}, 2);
    const earlier = claude([{ name: "api_request", attributes: { "session.id": "s-1", model: "claude-haiku-4-5", input_tokens: 6n } }], {}, 9);
    const other = claude([{ name: "api_request", attributes: { "session.id": "s-2", model: "claude-haiku-4-5", input_tokens: 7n } }], {}, 4);
    for (const request of [later, earlier, other]) expect((await sendJson(ci.token, request)).status).toBe(200);
    expect(await rows(org.id, "SELECT session_id, origin FROM events WHERE kind = 'session.started' ORDER BY session_id")).toEqual([
      { session_id: "s-1", origin: "otlp" },
      { session_id: "s-2", origin: "otlp" },
    ]);
    expect(await rows(org.id, "SELECT TOTAL(sessions) AS sessions, TOTAL(turns) AS turns FROM rollup_daily")).toEqual([{ sessions: 2, turns: 3 }]);
    expect(await env.DB.prepare("SELECT accepted_events FROM ingest_keys WHERE id = ?1").bind(ci.id).first()).toEqual({ accepted_events: 3 });
  });
});

describe("POST /v1/otlp/v1/metrics", () => {
  it("reads the data points and stores none of them", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const ci = await newKey(org, { label: "CI", identity: "ci:acme/web" });
    const response = await post("/v1/otlp/v1/metrics", ci.token, metricsProtobuf(3));
    expect(response.status).toBe(200);
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.subarray(0, 4)]).toEqual([0x0a, bytes[1], 0x08, 0x03]);
    expect(new TextDecoder().decode(bytes.subarray(6))).toBe("Bridge reads usage from logs; metrics are not stored");
    const asJson = await post("/v1/otlp/v1/metrics", ci.token, new TextEncoder().encode('{"resourceMetrics":[]}'), "application/json");
    expect(await asJson.json()).toEqual({});
    expect(await rows(org.id, "SELECT * FROM events")).toEqual([]);
    expect((await post("/v1/otlp/v1/metrics", "nope", metricsProtobuf(1))).status).toBe(401);
  });
});

describe("the reads", () => {
  it("list a service row as a service with the key's identity, to org admins only, and count unmatched events", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const ci = await newKey(org, { label: "Web CI", identity: "ci:acme/web", repo: "acme/web" });
    const box = await newKey(org, { label: "Linux box" });
    expect((await sendProtobuf(ci.token, claude([API_REQUEST]))).status).toBe(200);
    expect((await sendJson(box.token, claude([{ name: "api_request", attributes: { "user.email": "nobody@example.com" } }]))).status).toBe(200);

    type PeopleRow = { person_id: string; name: string | null; service: boolean; managed: boolean };
    const people = await callJson<{ people: PeopleRow[] }>(`/v1/organizations/${org.id}/telemetry/people`, { token: org.owner.token, device: org.owner.device });
    expect(people.status).toBe(200);
    const service = people.body.people.find((row) => row.person_id === `svc:${ci.id}`);
    expect(service).toMatchObject({ name: "ci:acme/web", service: true, managed: false });
    expect(people.body.people.filter((row) => row.person_id !== `svc:${ci.id}`).every((row) => row.service === false)).toBe(true);

    const teamView = await callJson<{ people: PeopleRow[] }>(`/v1/organizations/${org.id}/telemetry/people`, { token: org.teamAdmin.token, device: org.teamAdmin.device });
    expect(teamView.body.people.some((row) => row.service)).toBe(false);

    type Overview = { coverage: { unmatched_events: number | null; managed: number } | null };
    const overview = await callJson<Overview>(`/v1/organizations/${org.id}/telemetry/overview`, { token: org.owner.token, device: org.owner.device });
    expect(overview.body.coverage?.unmatched_events).toBe(1);
    const teamOverview = await callJson<Overview>(`/v1/organizations/${org.id}/telemetry/overview`, { token: org.teamAdmin.token, device: org.teamAdmin.device });
    expect(teamOverview.body.coverage?.unmatched_events ?? null).toBeNull();

    const one = await callJson<{ person: { name: string; service: boolean } }>(`/v1/organizations/${org.id}/telemetry/people/svc:${ci.id}`, {
      token: org.owner.token,
      device: org.owner.device,
    });
    expect(one.status).toBe(200);
    expect(one.body.person).toMatchObject({ name: "ci:acme/web", service: true });
  });
});
