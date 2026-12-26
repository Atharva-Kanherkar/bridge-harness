// POST /v1/otlp/v1/logs and /metrics (Team Dashboard 18), end to end against
// local D1 and the organization's telemetry store: keys, who an event is
// about, the level filter, retention, idempotency, the rollups, and reads.

import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTelemetry, TelemetryEvent } from "../src/org-telemetry";
import { decodeLogs, type LogRecord } from "../src/otlp/decode";
import { mapRecord } from "../src/otlp/map";
import { telemetrySource, telemetrySources } from "../src/directory";
import worker from "../src/index";
import { serviceId } from "../src/ingest-keys";
import { otlpLogsHandler, sessionStarts, storeCalls } from "../src/otlp/route";
import { call, callJson, FakeWorkOS, makeKey, overloadStore, type SigningKey } from "./helpers";
import codexExec from "./fixtures/otlp/codex-exec-0.172.0.json";
import { gzip, logsJson, logsProtobuf, metricsProtobuf, type Json, type RecordSpec } from "./otlp-encode";
import { join, manage, orgFixture, type Org, type Person } from "./org-fixture";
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

/** One Claude Code turn in session `s-1`, `minutes` ago. */
const sessionTurn = (tokens: bigint, minutes: number) =>
  claude([{ name: "api_request", attributes: { "session.id": "s-1", model: "claude-haiku-4-5", input_tokens: tokens } }], {}, minutes);

const inRepo = (owner: string, name: string) => ({ "vcs.owner.name": owner, "vcs.repository.name": name });

/** A prompt, a tool call, an approval and a turn, all with `where`'s attributes. */
const everyKind = (where: Json, tag: string) => [
  { name: "user_prompt", attributes: { ...where, "prompt.id": `${tag}-p`, prompt: `${tag} prompt` } },
  { name: "tool_result", attributes: { ...where, tool_name: "Bash", success: "false", call: tag } },
  { name: "tool_decision", attributes: { ...where, tool_name: "Bash", decision: "accept", call: tag } },
  { name: "api_request", attributes: { ...where, model: "claude-haiku-4-5", input_tokens: 10n, call: tag } },
];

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
    const svc = await serviceId(org.id, "ci:acme/web");
    expect(svc).toMatch(/^svc:[0-9a-f]{24}$/);
    expect(await rows(org.id, "SELECT person_id, origin, repo, harness FROM events WHERE kind = 'session.started'")).toEqual([
      { person_id: svc, origin: "otlp", repo: "acme/web", harness: "claude" },
    ]);
    expect(stored).toEqual([
      { person_id: svc, device_id: `otlp:${ci.id}`, origin: "otlp", repo: "acme/web", kind: "turn.usage", harness: "claude" },
      { person_id: svc, device_id: `otlp:${ci.id}`, origin: "otlp", repo: "acme/web", kind: "tool.completed", harness: "claude" },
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

  it("counts a busy request's unmatched records once, when the exporter sends it again", async () => {
    const org = await organization();
    await setLevel(org, 2);
    await manage(org.member, org.id);
    await setEmail(org.member, "dev@example.com");
    const box = await newKey(org, { label: "Linux box" });
    const request = claude([API_REQUEST, { name: "api_request", attributes: { "user.email": "stranger@example.com", model: "claude-haiku-4-5" } }]);
    await runInDurableObject(storeOf(org.id), (instance: OrgTelemetry) => {
      Reflect.set(instance, "waitingEvents", 1_000_000);
    });
    try {
      expect((await sendJson(box.token, request)).status).toBe(503);
    } finally {
      await runInDurableObject(storeOf(org.id), (instance: OrgTelemetry) => {
        Reflect.set(instance, "waitingEvents", 0);
      });
    }
    expect((await sendJson(box.token, request)).status).toBe(200);
    const counts = await env.DB.prepare("SELECT accepted_events, unmatched_events FROM ingest_keys WHERE id = ?1").bind(box.id).first();
    expect(counts).toEqual({ accepted_events: 1, unmatched_events: 1 });
  });

  it("keeps a turn Claude Code priced in a day's API-equivalent beside one it did not", async () => {
    const org = await organization();
    await setLevel(org, 2);
    await manage(org.member, org.id);
    await setEmail(org.member, "dev@example.com");
    const plan = await newKey(org, { label: "Plan laptops", claude_billing: "subscription" });
    // One turn Claude Code priced and one it did not, same person, model and day: 100 Haiku input tokens list at 100.
    const reported = { name: "api_request", attributes: { "user.email": "dev@example.com", model: "claude-haiku-4-5", input_tokens: 100n, cost_usd_micros: 3_000n } };
    const unreported = { name: "api_request", attributes: { "user.email": "dev@example.com", model: "claude-haiku-4-5", input_tokens: 100n, call: "2" } };
    expect((await sendJson(plan.token, claude([reported, unreported]))).status).toBe(200);
    type Kpis = { kpis: { billed_microusd: number; api_equivalent_microusd: number | null } };
    const overview = await callJson<Kpis>(`/v1/organizations/${org.id}/telemetry/overview`, { token: org.owner.token, device: org.owner.device });
    // Both turns at list price. Without the priced turn's list price beside its report, the row's sum dropped it: 100.
    expect(overview.body.kpis.api_equivalent_microusd).toBe(200);
  });

  it("answers 503 telemetry_busy when Cloudflare turns the store away mid-request, and counts each record once over the retry", async () => {
    const org = await organization();
    await setLevel(org, 2);
    await manage(org.member, org.id);
    await setEmail(org.member, "dev@example.com");
    const box = await newKey(org, { label: "Linux box" });
    // 600 turns: a first store call of 500 that lands, then one Cloudflare turns away.
    const request = claude(Array.from({ length: 600 }, (_, index) => ({ ...API_REQUEST, attributes: { ...API_REQUEST.attributes, call: String(index) } })), {}, 30);
    const restore = await overloadStore(storeOf(org.id), "ingestMany", 1);
    try {
      const response = await sendJson(box.token, request);
      expect([response.status, response.headers.get("retry-after"), await response.json()]).toEqual([503, "5", { error: "telemetry_busy" }]);
    } finally {
      restore();
    }
    const counted = () => env.DB.prepare("SELECT accepted_events, unmatched_events FROM ingest_keys WHERE id = ?1").bind(box.id).first();
    expect(await counted()).toEqual({ accepted_events: 500, unmatched_events: 0 });
    expect((await sendJson(box.token, request)).status).toBe(200);
    expect(await counted()).toEqual({ accepted_events: 600, unmatched_events: 0 });
    expect(await rows(org.id, "SELECT kind, COUNT(*) AS n FROM events GROUP BY kind ORDER BY kind")).toEqual([
      { kind: "session.started", n: 1 },
      { kind: "turn.usage", n: 600 },
    ]);
  });

  it("answers any other route 503 busy with Retry-After, not 500, while Cloudflare turns the store away", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const restore = await overloadStore(storeOf(org.id), "roster");
    try {
      const response = await call(`/v1/organizations/${org.id}/telemetry/people`, { token: org.owner.token, device: org.owner.device });
      expect([response.status, response.headers.get("retry-after"), await response.json()]).toEqual([503, "5", { error: "busy" }]);
    } finally {
      restore();
    }
  });

  it("reads D1 once for a revoked key, however often its exporter sends", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const ci = await newKey(org, { label: "Old CI", identity: "ci:old" });
    await call(`/v1/organizations/${org.id}/ingest-keys/${ci.id}`, { method: "DELETE", token: org.owner.token, device: org.owner.device });
    const { env: counted, counts } = counting(env);
    const url = new URL("https://cloud.test/v1/otlp/v1/logs");
    const send = () =>
      otlpLogsHandler({
        request: new Request(url, { method: "POST", headers: { authorization: `Bearer ${ci.token}`, "content-type": "application/json" }, body: JSON.stringify(claude([API_REQUEST])) }),
        env: counted,
        url,
        params: [],
        now: Date.now(),
      }).catch((error: unknown) => error);
    for (let index = 0; index < 5; index++) expect(await send()).toMatchObject({ status: 401 });
    expect(counts.d1).toBe(1);
  });

  it("answers 503 busy with Retry-After, not 500, when D1 is overloaded", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const ci = await newKey(org, { label: "CI", identity: "ci:busy" });
    const refusing = new Proxy(env.DB, {
      get(held, prop) {
        if (prop === "prepare") {
          return () => {
            throw new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");
          };
        }
        const value = Reflect.get(held, prop) as unknown;
        return typeof value === "function" ? value.bind(held) : value;
      },
    });
    const request = new Request<unknown, IncomingRequestCfProperties>("https://cloud.test/v1/otlp/v1/logs", {
      method: "POST",
      headers: { authorization: `Bearer ${ci.token}`, "content-type": "application/json" },
      body: JSON.stringify(claude([API_REQUEST])),
    });
    const response = await worker.fetch(request, { ...env, DB: refusing });
    expect([response.status, response.headers.get("retry-after"), await response.json()]).toEqual([503, "5", { error: "busy" }]);
  });

  it("puts Claude Code cost in API-equivalent or Billed as the key says its people pay", async () => {
    const org = await organization();
    await setLevel(org, 2);
    for (const [who, email] of [
      [org.member, "plan@example.com"],
      [org.admin, "apikey@example.com"],
      [org.teamAdmin, "unsure@example.com"],
    ] as const) {
      await manage(who, org.id);
      await setEmail(who, email);
    }
    const plan = await newKey(org, { label: "Plan laptops", claude_billing: "subscription" });
    const apiKey = await newKey(org, { label: "API laptops", claude_billing: "api_key" });
    const unsure = await newKey(org, { label: "Other laptops" });
    const turn = costedTurn;
    expect((await sendJson(plan.token, turn("plan@example.com", 3_000n))).status).toBe(200);
    expect((await sendJson(apiKey.token, turn("apikey@example.com", 5_000n))).status).toBe(200);
    expect((await sendJson(unsure.token, turn("unsure@example.com", 7_000n))).status).toBe(200);
    expect(await rows(org.id, "SELECT person_id, billing_mode FROM events WHERE kind = 'turn.usage' ORDER BY billing_mode")).toEqual([
      { person_id: org.admin.sub, billing_mode: "api_key" },
      { person_id: org.member.sub, billing_mode: "subscription" },
      { person_id: org.teamAdmin.sub, billing_mode: "unknown" },
    ]);
    type Kpis = { kpis: { billed_microusd: number; api_equivalent_microusd: number | null } };
    const overview = await callJson<Kpis>(`/v1/organizations/${org.id}/telemetry/overview`, { token: org.owner.token, device: org.owner.device });
    // Billed is what Claude Code reported; API-equivalent is the list price (10 Haiku input tokens), as for the Mac's turns.
    expect(overview.body.kpis.billed_microusd).toBe(5_000);
    expect(overview.body.kpis.api_equivalent_microusd).toBe(10);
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

  it("finds the one member with an address a leaver's row still holds", async () => {
    const org = await organization();
    await setLevel(org, 2);
    await manage(org.member, org.id);
    await setEmail(org.member, "dev@example.com");
    // Left the organization, and kept a row that names it and the same address.
    const leaver = await person("leaver");
    await manage(leaver, org.id);
    await setEmail(leaver, "dev@example.com");
    const box = await newKey(org, { label: "Linux box" });
    const response = await sendJson(box.token, claude([API_REQUEST]));
    expect(await response.json()).toEqual({});
    expect(await rows(org.id, "SELECT DISTINCT person_id FROM events")).toEqual([{ person_id: org.member.sub }]);
  });

  it("matches nobody when two members share an address", async () => {
    const org = await organization();
    await setLevel(org, 2);
    await manage(org.member, org.id);
    await manage(org.admin, org.id);
    await setEmail(org.member, "dev@example.com");
    await setEmail(org.admin, "dev@example.com");
    const box = await newKey(org, { label: "Linux box" });
    const response = await sendJson(box.token, claude([API_REQUEST]));
    expect(await response.json()).toEqual({ partialSuccess: { rejectedLogRecords: 1, errorMessage: "not stored: 1 unmatched" } });
  });

  it("counts a session once when a second key or a replacement key names it", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const first = await newKey(org, { label: "Web CI", identity: "ci:acme/web" });
    const second = await newKey(org, { label: "Web CI 2", identity: "ci:acme/web" });
    expect((await sendJson(first.token, sessionTurn(5n, 6))).status).toBe(200);
    expect((await sendJson(second.token, sessionTurn(6n, 3))).status).toBe(200);
    expect(await rows(org.id, "SELECT COUNT(*) AS n FROM events WHERE kind = 'session.started'")).toEqual([{ n: 1 }]);
    expect(await rows(org.id, "SELECT TOTAL(sessions) AS sessions, TOTAL(turns) AS turns FROM rollup_daily")).toEqual([{ sessions: 1, turns: 2 }]);
  });

  it("keeps a cost Claude Code writes in exponent form, as it does below a millionth of a dollar", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const ci = await newKey(org, { label: "CI", identity: "ci:tiny" });
    const tiny = { name: "api_request", attributes: { model: "claude-haiku-4-5", input_tokens: 1n, cost_usd: String(0.0000015) } };
    expect(String(0.0000015)).toBe("0.0000015");
    const smaller = { name: "api_request", attributes: { model: "claude-haiku-4-5", input_tokens: 1n, cost_usd: String(0.0000005), call: "2" } };
    expect(String(0.0000005)).toBe("5e-7");
    expect((await sendJson(ci.token, claude([tiny, smaller]))).status).toBe(200);
    const costs = await rows(org.id, "SELECT cost FROM events WHERE kind = 'turn.usage' ORDER BY at");
    expect(costs.map((row) => JSON.parse(row.cost as string).reported_microusd)).toEqual([2, 1]);
  });

  it("keeps the text of 64 long prompts in one request and stores the rest without theirs", async () => {
    const org = await organization();
    await setLevel(org, 3);
    const ci = await newKey(org, { label: "CI", identity: "ci:long" });
    const prompts = Array.from({ length: 65 }, (_, index) => ({ name: "user_prompt", attributes: { "prompt.id": `p-${index}`, prompt: `${index} ${"z".repeat(3000)}` } }));
    const response = await sendJson(ci.token, claude(prompts, {}, 30));
    expect(await response.json()).toEqual({});
    const stored = await rows(org.id, "SELECT turn_id, text_ref IS NOT NULL AS kept FROM events WHERE kind = 'prompt' ORDER BY at");
    expect(stored.length).toBe(65);
    expect(stored.slice(0, 64).every((row) => row.kept === 1)).toBe(true);
    expect(stored[64]).toEqual({ turn_id: "p-64", kept: 0 });
  });

  it("answers 503 telemetry_content_unavailable for long text without the content key, and stores short text without it", async () => {
    const org = await organization();
    await setLevel(org, 3);
    const ci = await newKey(org, { label: "CI", identity: "ci:nokey" });
    const send = (prompt: string) =>
      worker.fetch(
        new Request<unknown, IncomingRequestCfProperties>("https://cloud.test/v1/otlp/v1/logs", {
          method: "POST",
          headers: { authorization: `Bearer ${ci.token}`, "content-type": "application/json" },
          body: JSON.stringify(claude([{ name: "user_prompt", attributes: { "prompt.id": "p-1", prompt } }])),
        }),
        { ...env, TELEMETRY_CONTENT_KEY: undefined },
      );
    const long = await send("z".repeat(3000));
    expect([long.status, await long.json()]).toEqual([503, { error: "telemetry_content_unavailable" }]);
    expect(await rows(org.id, "SELECT COUNT(*) AS n FROM events")).toEqual([{ n: 0 }]);
    const short = await send("fix the login bug");
    expect(short.status).toBe(200);
    expect(await rows(org.id, "SELECT text_inline FROM events WHERE kind = 'prompt'")).toEqual([{ text_inline: "fix the login bug" }]);
  });

  it("stores nothing for a member under a team that captures nothing, and says so", async () => {
    const org = await organization();
    await setLevel(org, 2);
    await manage(org.member, org.id);
    await setEmail(org.member, "dev@example.com");
    await join(org, org.member, org.teamA);
    const capped = await call(`/v1/organizations/${org.id}/teams/${org.teamA}`, {
      method: "PATCH",
      token: org.owner.token,
      device: org.owner.device,
      body: { telemetry_level: 0 },
    });
    expect(capped.status).toBe(200);
    const box = await newKey(org, { label: "Linux box" });
    const response = await sendJson(box.token, claude([API_REQUEST]));
    expect(await response.json()).toEqual({ partialSuccess: { rejectedLogRecords: 1, errorMessage: "not stored: 1 capture off" } });
    expect(await rows(org.id, "SELECT COUNT(*) AS n FROM events")).toEqual([{ n: 0 }]);
  });

  it("keeps usage but no prompt, tool or approval detail for a repository outside the scope", async () => {
    const org = await organization();
    await setLevel(org, 4);
    const scoped = await call(`/v1/organizations/${org.id}/policy`, {
      method: "PATCH",
      token: org.owner.token,
      device: org.owner.device,
      body: { telemetry_scope: { repositories: ["acme/*"] } },
    });
    expect(scoped.status).toBe(200);
    const ci = await newKey(org, { label: "CI", identity: "ci:scope" });
    const request = claude([...everyKind(inRepo("acme", "api"), "in"), ...everyKind(inRepo("personal", "secret"), "out")]);
    expect((await sendJson(ci.token, request)).status).toBe(200);
    const stored = await rows(org.id, "SELECT kind, repo, text_inline, tool, approval, tokens FROM events WHERE kind != 'session.started' ORDER BY repo, kind");
    const view = stored.map((row) => [row.repo, row.kind, row.text_inline !== null, row.tool !== null, row.approval !== null, row.tokens !== null]);
    expect(view).toEqual([
      ["acme/api", "approval.decided", false, false, true, false],
      ["acme/api", "prompt", true, false, false, false],
      ["acme/api", "tool.completed", false, true, false, false],
      ["acme/api", "turn.usage", false, false, false, true],
      ["personal/secret", "approval.decided", false, false, false, false],
      ["personal/secret", "prompt", false, false, false, false],
      ["personal/secret", "tool.completed", false, false, false, false],
      ["personal/secret", "turn.usage", false, false, false, true],
    ]);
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
      const outcome = mapRecord(record, { keyRepo: "acme/api", claudeBilling: "unknown", now: Date.now() });
      return "mapped" in outcome ? [{ ...outcome.mapped.event, origin: "import", event_id: crypto.randomUUID() }] : [];
    });
    // The importer sends a start for each session it finds, as OTLP ingest makes one.
    const subject = { personId: org.admin.sub, teamIds: [], level: 4 as const, repositories: null };
    const starts = await sessionStarts(subject, events as TelemetryEvent[]);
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

/** One Claude Code turn by `email` that cost `micros`. */
const costedTurn = (email: string, micros: bigint) =>
  claude([{ name: "api_request", attributes: { "user.email": email, model: "claude-haiku-4-5", input_tokens: 10n, cost_usd_micros: micros } }]);

/** `n` events with ids `tag0`, `tag1`, ... */
const numbered = (n: number, tag: string) => Array.from({ length: n }, (_, index) => ({ event_id: `${tag}${index}` }) as TelemetryEvent);

/**
 * The Worker's env with its D1 queries and calls to the telemetry store
 * counted as Cloudflare counts them: a `batch` is one query.
 */
function counting(base: typeof env) {
  const counts = { d1: 0, store: 0 };
  const inner = new WeakMap<object, D1PreparedStatement>();
  const statement = (target: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = new Proxy(target, {
      get(held, prop) {
        if (prop === "bind") return (...values: unknown[]) => statement(held.bind(...values));
        if (prop === "first" || prop === "all" || prop === "run" || prop === "raw") {
          return (...args: unknown[]) => {
            counts.d1 += 1;
            return (held[prop] as (...a: unknown[]) => unknown).apply(held, args);
          };
        }
        const value = Reflect.get(held, prop) as unknown;
        return typeof value === "function" ? value.bind(held) : value;
      },
    });
    inner.set(wrapped, target);
    return wrapped;
  };
  const DB = new Proxy(base.DB, {
    get(held, prop) {
      if (prop === "prepare") return (query: string) => statement(held.prepare(query));
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) => {
          counts.d1 += 1;
          return held.batch(statements.map((one) => inner.get(one) ?? one));
        };
      }
      const value = Reflect.get(held, prop) as unknown;
      return typeof value === "function" ? value.bind(held) : value;
    },
  });
  const ORG_TELEMETRY = {
    idFromName: (name: string) => base.ORG_TELEMETRY.idFromName(name),
    get: (id: DurableObjectId) => {
      const stub = base.ORG_TELEMETRY.get(id);
      return new Proxy(stub, {
        get(held, prop) {
          const value = Reflect.get(held, prop) as unknown;
          if (prop !== "ingest" && prop !== "ingestMany") return value;
          return (...args: unknown[]) => {
            counts.store += 1;
            // An RPC method answers any property, `apply` included, so call it without one.
            return Reflect.apply(value as (...a: unknown[]) => unknown, held, args);
          };
        },
      });
    },
  } as unknown as typeof base.ORG_TELEMETRY;
  return { env: { ...base, DB, ORG_TELEMETRY } as typeof base, counts };
}

describe("a request naming many people", () => {
  it("finds everyone in a few D1 queries and a few store calls, where one each would pass the Worker's 1,000", async () => {
    const org = await organization();
    await setLevel(org, 2);
    const stamp = new Date().toISOString();
    const ids = Array.from({ length: 1000 }, (_, index) => `user_many_${org.id}_${index}`);
    const insert = (sql: string, bind: (id: string, index: number) => unknown[]) =>
      env.DB.batch(ids.map((id, index) => env.DB.prepare(sql).bind(...bind(id, index))));
    await insert("INSERT INTO persons (id, email, name, managed_org_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5)", (id, index) => [
      id,
      `many${index}@example.com`,
      `Many ${index}`,
      org.id,
      stamp,
    ]);
    await insert("INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES (?1, ?2, 'member', 'directory', ?3)", (id) => [
      org.ownerId,
      id,
      stamp,
    ]);
    await env.DB.batch(
      ids.slice(0, 100).map((id) =>
        env.DB.prepare("INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES (?1, ?2, 'member', 'directory', ?3)").bind(org.sub, id, stamp),
      ),
    );
    const collector = await newKey(org, { label: "Collector" });
    // 1,900 records about 1,000 people, two each for most, and 100 about nobody.
    const records = Array.from({ length: 2000 }, (_, index) => ({
      name: "api_request",
      attributes: {
        "user.email": index < 1900 ? `MANY${index % 1000}@example.com` : `nobody${index}@example.com`,
        "session.id": `s-${index % 1000}`,
        model: "claude-haiku-4-5",
        input_tokens: 10n,
      },
    }));
    const { env: counted, counts } = counting(env);
    const url = new URL("https://cloud.test/v1/otlp/v1/logs");
    const response = await otlpLogsHandler({
      request: new Request(url, {
        method: "POST",
        headers: { authorization: `Bearer ${collector.token}`, "content-type": "application/json" },
        body: JSON.stringify(claude(records, {}, 30)),
      }),
      env: counted,
      url,
      params: [],
      now: Date.now(),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ partialSuccess: { rejectedLogRecords: 100, errorMessage: "not stored: 100 unmatched" } });
    // One query per address and two per person was 3,100 here.
    expect(counts.d1).toBeLessThanOrEqual(10);
    // 1,900 events and 1,000 starts, 500 a call.
    expect(counts.store).toBe(6);
    expect(await rows(org.id, "SELECT kind, COUNT(*) AS n, COUNT(DISTINCT person_id) AS people FROM events GROUP BY kind ORDER BY kind")).toEqual([
      { kind: "session.started", n: 1000, people: 1000 },
      { kind: "turn.usage", n: 1900, people: 1000 },
    ]);
    const teams = await rows(org.id, `SELECT DISTINCT person_id, team_ids FROM events WHERE team_ids != '[]'`);
    expect(teams).toHaveLength(100);
    expect(teams.every((row) => JSON.parse(row.team_ids as string).toSorted().join() === [org.parent, org.sub].toSorted().join())).toBe(true);
    expect(await env.DB.prepare("SELECT accepted_events, unmatched_events FROM ingest_keys WHERE id = ?1").bind(collector.id).first()).toEqual({
      accepted_events: 1900,
      unmatched_events: 100,
    });
    expect(await rows(org.id, "SELECT TOTAL(sessions) AS sessions, TOTAL(turns) AS turns FROM rollup_daily")).toEqual([{ sessions: 1000, turns: 1900 }]);
  });

  it("finds each person's organization and teams as the one-person lookup does", async () => {
    const org = await organization();
    const other = await organization();
    const leaver = await person("leaver");
    const loner = await person("loner");
    for (const who of [org.owner, org.admin, org.teamAdmin, org.member, leaver]) await manage(who, org.id);
    await manage(other.member, other.id);
    await join(org, org.member, org.sub);
    await join(org, org.member, org.teamB);
    await join(org, org.admin, org.teamA);
    await env.DB.prepare("UPDATE owners SET deleted_at = ?2 WHERE id = ?1").bind(org.teamB, new Date().toISOString()).run();
    const ids = [org.owner, org.admin, org.teamAdmin, org.member, leaver, loner, other.member].map((who) => who.sub);
    const one = new Map();
    for (const id of ids) {
      const source = await telemetrySource(env.DB, id);
      if (source) one.set(id, source);
    }
    expect([...one.keys()]).toEqual([org.owner.sub, org.admin.sub, org.teamAdmin.sub, org.member.sub, other.member.sub]);
    expect(one.get(org.member.sub)?.teamIds).toEqual([org.parent, org.sub].toSorted());
    expect(await telemetrySources(env.DB, [...ids, ...ids])).toEqual(one);
  });

  it("packs pieces into calls of at most 500 events, in order", () => {
    const events = numbered;
    const calls = storeCalls([
      { tag: "a", events: events(300, "a") },
      { tag: "b", events: [] },
      { tag: "c", events: events(1200, "c") },
      { tag: "d", events: events(1, "d") },
    ]);
    expect(calls.map((batch) => batch.map((piece) => `${piece.tag}${piece.events.length}`))).toEqual([["a300"], ["c500"], ["c500"], ["c200", "d1"]]);
    expect(calls.flat().flatMap((piece) => piece.events.map((event) => event.event_id))).toEqual([
      ...events(300, "a"),
      ...events(1200, "c"),
      ...events(1, "d"),
    ].map((event) => event.event_id));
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
    const svc = await serviceId(org.id, "ci:acme/web");
    const service = people.body.people.find((row) => row.person_id === svc);
    expect(service).toMatchObject({ name: "ci:acme/web", service: true, managed: false });
    expect(people.body.people.filter((row) => row.person_id !== svc).every((row) => row.service === false)).toBe(true);

    const teamView = await callJson<{ people: PeopleRow[] }>(`/v1/organizations/${org.id}/telemetry/people`, { token: org.teamAdmin.token, device: org.teamAdmin.device });
    expect(teamView.body.people.some((row) => row.service)).toBe(false);

    type Overview = { coverage: { unmatched_events: number | null; managed: number } | null };
    const overview = await callJson<Overview>(`/v1/organizations/${org.id}/telemetry/overview`, { token: org.owner.token, device: org.owner.device });
    expect(overview.body.coverage?.unmatched_events).toBe(1);
    const teamOverview = await callJson<Overview>(`/v1/organizations/${org.id}/telemetry/overview`, { token: org.teamAdmin.token, device: org.teamAdmin.device });
    expect(teamOverview.body.coverage?.unmatched_events ?? null).toBeNull();

    const one = await callJson<{ person: { name: string; service: boolean } }>(`/v1/organizations/${org.id}/telemetry/people/${svc}`, {
      token: org.owner.token,
      device: org.owner.device,
    });
    expect(one.status).toBe(200);
    expect(one.body.person).toMatchObject({ name: "ci:acme/web", service: true });
  });

  it("keep one service row per identity, so a key made to replace another keeps its history", async () => {
    const org = await organization();
    const other = await organization();
    await setLevel(org, 2);
    await setLevel(other, 2);
    const old = await newKey(org, { label: "Web CI", identity: "ci:acme/web" });
    expect((await sendJson(old.token, claude([API_REQUEST]))).status).toBe(200);
    await call(`/v1/organizations/${org.id}/ingest-keys/${old.id}`, { method: "DELETE", token: org.owner.token, device: org.owner.device });
    const replacement = await newKey(org, { label: "Web CI 2", identity: "ci:acme/web" });
    expect((await sendJson(replacement.token, claude([{ ...API_REQUEST, attributes: { ...API_REQUEST.attributes, call: "2" } }]))).status).toBe(200);
    const elsewhere = await newKey(other, { label: "Their CI", identity: "ci:acme/web" });
    expect((await sendJson(elsewhere.token, claude([API_REQUEST]))).status).toBe(200);

    type PeopleRow = { person_id: string; name: string | null; service: boolean; turns: number };
    const people = await callJson<{ people: PeopleRow[] }>(`/v1/organizations/${org.id}/telemetry/people`, { token: org.owner.token, device: org.owner.device });
    const services = people.body.people.filter((row) => row.service);
    expect(services).toMatchObject([{ person_id: await serviceId(org.id, "ci:acme/web"), name: "ci:acme/web", turns: 2 }]);
    // The same identity in another organization is another row.
    expect(await serviceId(other.id, "ci:acme/web")).not.toBe(services[0]?.person_id);
  });
});
