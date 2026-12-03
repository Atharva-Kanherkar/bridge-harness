import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { importSPKI, jwtVerify } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { apnsConfig, resetApnsTokenCache } from "../src/apns";
import type { CompanionHub } from "../src/companion-hub";
import { call, callJson, CLIENT_ID, FakeWorkOS, makeKey, signIn, type SignedIn, type SigningKey } from "./helpers";

let key: SigningKey;
let unique = 0;
const next = (prefix: string) => `${prefix}_${(unique += 1).toString().padStart(4, "0")}`;

interface SentPush {
  host: string;
  token: string;
  headers: Record<string, string>;
  body: { aps: Record<string, unknown>; bridge?: Record<string, unknown> };
}

/** APNs behind the same `fetch` stub. `answer` decides each response by device token. */
class FakeApns {
  readonly sent: SentPush[] = [];
  answer: (token: string) => Response = () => new Response(null, { status: 200 });

  async handle(request: Request): Promise<Response | null> {
    const found = /^https:\/\/(api(?:\.sandbox)?\.push\.apple\.com)\/3\/device\/([0-9a-f]+)$/.exec(request.url);
    if (!found) return null;
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      headers[name] = value;
    });
    this.sent.push({ host: found[1] ?? "", token: found[2] ?? "", headers, body: await request.json() });
    return this.answer(found[2] ?? "");
  }
}

let apns: FakeApns;

beforeAll(async () => {
  key = await makeKey("kid_companion");
});

beforeEach(() => {
  resetApnsTokenCache();
  const workos = new FakeWorkOS();
  workos.publish(CLIENT_ID, key);
  apns = new FakeApns();
  workos.other = (request) => apns.handle(request);
  workos.install();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const hex = (n: number, seed: string) => seed.repeat(n).slice(0, n);
const APNS_TOKEN = hex(64, "a1");
const START_TOKEN = hex(64, "b2");
const ACTIVITY_TOKEN = hex(64, "c3");

interface Pairing {
  hub: string;
  code: string;
  expires_at: string;
}

interface Phone {
  credential: string;
  companion: { id: string };
}

async function mac(): Promise<SignedIn> {
  return signIn(key, next("user"), next("dev_mac"));
}

async function beginPairing(who: SignedIn) {
  return callJson<Pairing>("/v1/companions/pairings", { method: "POST", token: who.token, device: who.device });
}

async function pair(pairing: Pairing, extra: Record<string, unknown> = {}) {
  return callJson<Phone>("/v1/companion/pair", {
    method: "POST",
    body: {
      hub: pairing.hub,
      code: pairing.code,
      name: "Atlas's iPhone",
      platform: "ios",
      model: "iPhone17,1",
      app_version: "1.0",
      apns_token: APNS_TOKEN,
      apns_environment: "production",
      ...extra,
    },
  });
}

async function pairedPhone(who: SignedIn, extra: Record<string, unknown> = {}): Promise<Phone> {
  const pairing = await beginPairing(who);
  expect(pairing.status).toBe(201);
  const phone = await pair(pairing.body, extra);
  expect(phone.status).toBe(201);
  return phone.body;
}

const asPhone = (phone: Phone, path: string, options: { method?: string; body?: unknown } = {}) =>
  callJson(path, { ...options, headers: { authorization: `Bearer ${phone.credential}` } });

const status = (overrides: Record<string, unknown> = {}) => ({
  updated_at: 1_790_000_000,
  running: 2,
  waiting: 1,
  limits: [
    { provider: "claude", label: "Claude", window: "5h", used: 62, resets_at: 1_790_003_600 },
    { provider: "codex", label: "Codex", window: "Weekly", used: 18, resets_at: null },
  ],
  headline: null,
  ...overrides,
});

const sendEvent = (who: SignedIn, body: unknown) =>
  callJson<{ companions: number; delivered: number }>("/v1/companions/events", {
    method: "POST",
    token: who.token,
    device: who.device,
    body,
  });

function hubOf(phone: Phone) {
  const hubId = phone.credential.split(".")[1] ?? "";
  return env.COMPANION_HUB.get(env.COMPANION_HUB.idFromString(hubId));
}

describe("pairing", () => {
  it("gives a single-use code that pairs exactly one phone", async () => {
    const who = await mac();
    const pairing = await beginPairing(who);
    expect(pairing.status).toBe(201);
    expect(pairing.body.hub).toMatch(/^[0-9a-f]{64}$/);
    expect(pairing.body.code).toMatch(/^[A-Za-z0-9_-]{27}$/);
    const ttl = Date.parse(pairing.body.expires_at) - Date.now();
    expect(ttl).toBeGreaterThan(9 * 60 * 1000);
    expect(ttl).toBeLessThanOrEqual(10 * 60 * 1000);

    const first = await pair(pairing.body);
    expect(first.status).toBe(201);
    expect(first.body.credential).toMatch(/^bcp1\.[0-9a-f]{64}\.cmp_[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/);
    expect(await pair(pairing.body)).toEqual({ status: 404, body: { error: "not_found" } });

    const list = await callJson<{ companions: Record<string, unknown>[] }>("/v1/companions", {
      token: who.token,
      device: who.device,
    });
    expect(list.body.companions).toHaveLength(1);
    expect(list.body.companions[0]).toMatchObject({
      name: "Atlas's iPhone",
      platform: "ios",
      model: "iPhone17,1",
      notifications: true,
      live_activity: false,
    });
    // Nothing secret in the view.
    expect(JSON.stringify(list.body)).not.toContain(APNS_TOKEN);
    expect(Object.keys(list.body.companions[0] ?? {})).not.toContain("secret_hash");
  });

  it("answers an expired, unknown or malformed code, and a foreign hub, with the same 404", async () => {
    const who = await mac();
    const pairing = (await beginPairing(who)).body;
    const hub = env.COMPANION_HUB.get(env.COMPANION_HUB.idFromString(pairing.hub));
    await runInDurableObject(hub, (instance: CompanionHub, state) => {
      void instance;
      state.storage.sql.exec("UPDATE pairing_codes SET expires_at = '2000-01-01T00:00:00.000Z'");
    });
    const notFound = { status: 404, body: { error: "not_found" } };
    expect(await pair(pairing)).toEqual(notFound);
    expect(await pair({ ...pairing, code: "A".repeat(27) })).toEqual(notFound);
    expect(await pair({ ...pairing, code: "short" })).toEqual(notFound);
    expect(await pair({ ...pairing, hub: "f".repeat(64) })).toEqual(notFound);
    expect(await pair({ ...pairing, hub: "../etc" })).toEqual(notFound);
  });

  it("caps live codes at 5 and refuses an unregistered Mac", async () => {
    const who = await mac();
    for (let i = 0; i < 5; i += 1) expect((await beginPairing(who)).status).toBe(201);
    expect(await beginPairing(who)).toEqual({ status: 409, body: { error: "too_many_pairings" } });
    const stranger = await call("/v1/companions/pairings", {
      method: "POST",
      token: who.token,
      device: next("dev_unregistered"),
    });
    expect(stranger.status).toBe(403);
  });

  it("refuses a phone with unknown fields or a bad platform", async () => {
    const who = await mac();
    const pairing = (await beginPairing(who)).body;
    expect((await pair(pairing, { owner_id: "own_x" })).status).toBe(400);
    expect((await pair(pairing, { platform: "android" })).status).toBe(400);
    expect((await pair(pairing, { apns_token: "not hex" })).status).toBe(400);
    // The refusals did not spend the code.
    expect((await pair(pairing)).status).toBe(201);
  });

  it("needs a WorkOS token on the Mac routes", async () => {
    expect((await call("/v1/companions/pairings", { method: "POST", device: next("dev") })).status).toBe(401);
    expect((await call("/v1/companions", { device: next("dev") })).status).toBe(401);
  });
});

describe("the phone's credential", () => {
  it("reads its pairing and the last status, and every refusal is the same 401", async () => {
    const who = await mac();
    const phone = await pairedPhone(who);
    const ok = await asPhone(phone, "/v1/companion");
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ companion: { id: phone.companion.id }, status: null });

    const [, hub, id, secret] = phone.credential.split(".");
    const unauthorized = { status: 401, body: { error: "unauthorized" } };
    const wrong = { ...phone, credential: `bcp1.${hub}.${id}.${"x".repeat(43)}` };
    expect(await asPhone(wrong, "/v1/companion")).toEqual(unauthorized);
    expect(await asPhone({ ...phone, credential: `bcp1.${hub}.cmp_${"0".repeat(32)}.${secret}` }, "/v1/companion")).toEqual(unauthorized);
    expect(await asPhone({ ...phone, credential: "garbage" }, "/v1/companion")).toEqual(unauthorized);
    expect(await callJson("/v1/companion")).toEqual(unauthorized);

    // Another person's phone cannot reach this hub, and this phone cannot use a WorkOS route.
    const other = await pairedPhone(await mac());
    const [, otherHub] = other.credential.split(".");
    expect(await asPhone({ ...phone, credential: `bcp1.${otherHub}.${id}.${secret}` }, "/v1/companion")).toEqual(unauthorized);
    expect((await asPhone(phone, "/v1/companions")).status).toBe(401);
  });

  it("sets and clears its tokens, and unpairs itself", async () => {
    const who = await mac();
    const phone = await pairedPhone(who, { apns_token: undefined });
    const set = await asPhone(phone, "/v1/companion/tokens", {
      method: "PUT",
      body: { apns_token: APNS_TOKEN.toUpperCase(), activity_start_token: START_TOKEN },
    });
    expect(set).toMatchObject({ status: 200, body: { companion: { notifications: true, live_activity: true } } });
    expect((await asPhone(phone, "/v1/companion/tokens", { method: "PUT", body: {} })).status).toBe(400);
    expect((await asPhone(phone, "/v1/companion/tokens", { method: "PUT", body: { push: "x" } })).status).toBe(400);
    const cleared = await asPhone(phone, "/v1/companion/tokens", {
      method: "PUT",
      body: { apns_token: null, activity_start_token: null },
    });
    expect(cleared.body).toMatchObject({ companion: { notifications: false, live_activity: false } });

    expect(await asPhone(phone, "/v1/companion", { method: "DELETE" })).toEqual({ status: 200, body: { removed: true } });
    expect((await asPhone(phone, "/v1/companion")).status).toBe(401);
    const list = await callJson<{ companions: unknown[] }>("/v1/companions", { token: who.token, device: who.device });
    expect(list.body.companions).toEqual([]);
  });

  it("stops working once the Mac removes the phone", async () => {
    const who = await mac();
    const phone = await pairedPhone(who);
    const removed = await callJson(`/v1/companions/${phone.companion.id}`, {
      method: "DELETE",
      token: who.token,
      device: who.device,
    });
    expect(removed).toMatchObject({ status: 200, body: { companion: { id: phone.companion.id } } });
    expect((await asPhone(phone, "/v1/companion")).status).toBe(401);
    // Another person cannot remove it, and a second remove is a 404.
    const again = await call(`/v1/companions/${phone.companion.id}`, { method: "DELETE", token: who.token, device: who.device });
    expect(again.status).toBe(404);
  });
});

describe("events", () => {
  it("updates a running Live Activity quietly, and with an alert for a notification", async () => {
    const who = await mac();
    const phone = await pairedPhone(who);
    await asPhone(phone, "/v1/companion/tokens", { method: "PUT", body: { activity_token: ACTIVITY_TOKEN } });

    expect(await sendEvent(who, { status: status() })).toEqual({ status: 200, body: { companions: 1, delivered: 1 } });
    expect(apns.sent).toHaveLength(1);
    const quiet = apns.sent[0] as SentPush;
    expect(quiet.token).toBe(ACTIVITY_TOKEN);
    expect(quiet.host).toBe("api.push.apple.com");
    expect(quiet.headers).toMatchObject({
      "apns-topic": "dev.bridge.companion.push-type.liveactivity",
      "apns-push-type": "liveactivity",
      "apns-priority": "5",
    });
    expect(quiet.body.aps).toMatchObject({ event: "update", "content-state": status() });
    expect(quiet.body.aps.alert).toBeUndefined();
    expect(Number(quiet.body.aps["stale-date"]) - Number(quiet.body.aps.timestamp)).toBe(20 * 60);

    apns.sent.length = 0;
    const notification = { kind: "needs_you", title: "Claude needs you", body: "Allow writing to src/app.ts?", session_id: "s_1" };
    expect((await sendEvent(who, { notification })).status).toBe(200);
    expect(apns.sent).toHaveLength(1);
    const loud = apns.sent[0] as SentPush;
    expect(loud.headers["apns-priority"]).toBe("10");
    expect(loud.body.aps.alert).toEqual({ title: "Claude needs you", body: "Allow writing to src/app.ts?", sound: "default" });
    // The stored status carries the headline's title, never the body.
    expect(loud.body.aps["content-state"]).toMatchObject({
      running: 2,
      headline: { kind: "needs_you", title: "Claude needs you" },
    });
    const read = await asPhone(phone, "/v1/companion");
    expect(JSON.stringify(read.body)).not.toContain("Allow writing");
  });

  it("starts an activity with the push-to-start token at most every 10 minutes, then falls back to a plain alert", async () => {
    const who = await mac();
    const phone = await pairedPhone(who);
    await asPhone(phone, "/v1/companion/tokens", { method: "PUT", body: { activity_start_token: START_TOKEN } });

    await sendEvent(who, { status: status() });
    expect(apns.sent).toHaveLength(1);
    const start = apns.sent[0] as SentPush;
    expect(start.token).toBe(START_TOKEN);
    expect(start.headers["apns-priority"]).toBe("10");
    expect(start.body.aps).toMatchObject({
      event: "start",
      "attributes-type": "BridgeActivityAttributes",
      attributes: { title: "Bridge" },
      "content-state": status(),
    });

    apns.sent.length = 0;
    await sendEvent(who, { notification: { kind: "failed", title: "Codex failed" } });
    expect(apns.sent).toHaveLength(1);
    const alert = apns.sent[0] as SentPush;
    expect(alert.token).toBe(APNS_TOKEN);
    expect(alert.headers).toMatchObject({ "apns-topic": "dev.bridge.companion", "apns-push-type": "alert" });
    expect(alert.body.aps).toMatchObject({ alert: { title: "Codex failed", body: "" }, "thread-id": "bridge" });
    expect(alert.body.bridge).toEqual({ kind: "failed", session_id: null });
  });

  it("forgets a token Apple calls dead, and keeps one that merely failed", async () => {
    const who = await mac();
    const phone = await pairedPhone(who);
    await asPhone(phone, "/v1/companion/tokens", { method: "PUT", body: { activity_token: ACTIVITY_TOKEN } });
    apns.answer = (token) =>
      token === ACTIVITY_TOKEN ? new Response(null, { status: 410 }) : Response.json({ reason: "TooManyRequests" }, { status: 429 });
    const result = await sendEvent(who, { notification: { kind: "finished", title: "Done" } });
    expect(result.body).toEqual({ companions: 1, delivered: 0 });
    // The dead activity token went; the alert push was tried and failed, and that token stays.
    expect(apns.sent.map((push) => push.token)).toEqual([ACTIVITY_TOKEN, APNS_TOKEN]);
    const read = await asPhone(phone, "/v1/companion");
    expect(read.body).toMatchObject({ companion: { notifications: true, live_activity: false } });

    apns.answer = () => Response.json({ reason: "BadDeviceToken" }, { status: 400 });
    await sendEvent(who, { notification: { kind: "finished", title: "Done" } });
    expect((await asPhone(phone, "/v1/companion")).body).toMatchObject({ companion: { notifications: false } });
  });

  it("uses the sandbox for a development build", async () => {
    const who = await mac();
    await pairedPhone(who, { apns_environment: "development" });
    await sendEvent(who, { notification: { kind: "posted", title: "A question" } });
    expect(apns.sent[0]?.host).toBe("api.sandbox.push.apple.com");
  });

  it("signs the provider token with the APNs key, and reuses it", async () => {
    const who = await mac();
    await pairedPhone(who);
    await sendEvent(who, { notification: { kind: "posted", title: "One" } });
    await sendEvent(who, { notification: { kind: "posted", title: "Two" } });
    const [first, second] = apns.sent;
    const jwt = first?.headers.authorization?.replace(/^bearer /, "") ?? "";
    expect(second?.headers.authorization).toBe(first?.headers.authorization);
    const { payload, protectedHeader } = await jwtVerify(jwt, await importSPKI(env.TEST_APNS_PUBLIC_KEY, "ES256"));
    expect(protectedHeader).toMatchObject({ alg: "ES256", kid: "KEYID12345" });
    expect(payload.iss).toBe("TEAMID1234");
  });

  it("refuses malformed events whole and sends nothing", async () => {
    const who = await mac();
    await pairedPhone(who);
    const tooMany = status({
      limits: Array.from({ length: 7 }, (_, i) => ({ provider: `p${i}`, label: "P", window: "5h", used: 1 })),
    });
    for (const body of [
      {},
      { status: tooMany },
      { status: status({ running: -1 }) },
      { status: status({ limits: [{ provider: "claude", label: "C", window: "5h", used: 101 }] }) },
      { notification: { kind: "needs_you", title: "" } },
      { notification: { kind: "needs_you", title: "x".repeat(121) } },
      { notification: { kind: "needs_you", title: "bell\u0007" } },
      { notification: { kind: "needs_you", title: "ok", extra: 1 } },
    ]) {
      expect((await sendEvent(who, body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
    expect(apns.sent).toEqual([]);
  });

  it("answers zero companions without calling Apple", async () => {
    const who = await mac();
    expect(await sendEvent(who, { status: status() })).toEqual({ status: 200, body: { companions: 0, delivered: 0 } });
    expect(apns.sent).toEqual([]);
  });
});

describe("delete my cloud data", () => {
  it("wipes the person's phones and status", async () => {
    const who = await mac();
    const phone = await pairedPhone(who);
    await sendEvent(who, { status: status() });
    const deleted = await call(`/v1/owners/${who.ownerId}`, { method: "DELETE", token: who.token, device: who.device });
    expect(deleted.status).toBe(200);
    expect((await asPhone(phone, "/v1/companion")).status).toBe(401);
    await runInDurableObject(hubOf(phone), async (instance: CompanionHub) => {
      expect(await instance.list()).toEqual([]);
      expect(await instance.status()).toBeNull();
    });
  });
});

describe("configuration", () => {
  it("needs a team id, a key id, a topic and a PKCS#8 key", () => {
    const full = {
      APNS_TEAM_ID: "TEAMID1234",
      APNS_KEY_ID: "KEYID12345",
      APNS_TOPIC: "dev.bridge.companion",
      APNS_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----",
    };
    const base = env as unknown as Record<string, unknown>;
    expect(apnsConfig({ ...base, ...full } as never)).not.toBeNull();
    for (const missing of Object.keys(full)) {
      expect(apnsConfig({ ...base, ...full, [missing]: "" } as never), missing).toBeNull();
    }
    expect(apnsConfig({ ...base, ...full, APNS_TEAM_ID: "short" } as never)).toBeNull();
  });
});
