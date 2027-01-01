import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OwnerStore } from "../src/owner-store";
import {
  call,
  callJson,
  change,
  CLIENT_ID,
  count,
  FakeWorkOS,
  makeKey,
  mintToken,
  pull,
  push,
  signIn,
  type MeBody,
  type SignedIn,
  type SigningKey,
} from "./helpers";

let key: SigningKey;
let unique = 0;
/** Storage is shared within a file, so every test uses its own people and devices. */
const next = (prefix: string) => `${prefix}_${(unique += 1).toString().padStart(4, "0")}`;
const person = () => next("user");
const device = () => next("dev_api");

beforeAll(async () => {
  key = await makeKey("kid_api");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish(CLIENT_ID, key);
  workos.install();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const NOW = "2026-11-29T00:00:00.000Z";

/** The same 404 a random owner id gets: nothing tells a non-member it exists. */
const NOT_FOUND = { status: 404, body: { error: "not_found" } };
const randomOwnerId = () => `own_${crypto.randomUUID().replace(/-/g, "")}`;

/** The same person on a second Mac: its own device id and its own WorkOS session. */
async function secondDevice(who: SignedIn): Promise<SignedIn> {
  const other = device();
  const sub = (await callJson<MeBody>("/v1/me", { token: who.token, device: who.device })).body.person.id;
  const token = await mintToken({ key, sub, sid: `session_${other}` });
  const response = await call("/v1/devices", {
    method: "POST",
    token,
    device: other,
    body: { id: other, name: "Second Mac", platform: "macos" },
  });
  expect(response.status).toBe(201);
  return { ...who, token, device: other };
}

/** About 60 KB of UTF-8; the arrows make the string two bytes per character in V8. */
const bigPayload = (i: number) => ({ i, text: "→".repeat(200) + "a".repeat(60 * 1024 - 700) });

function base64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  return btoa(String.fromCharCode(...bytes))
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

describe("GET /v1/me", () => {
  it("creates one person, one personal owner and one membership across two calls", async () => {
    const sub = person();
    const token = await mintToken({ key, sub });
    const dev = device();
    const first = await callJson<MeBody>("/v1/me", { token, device: dev });
    const second = await callJson<MeBody>("/v1/me", { token, device: dev });
    expect(first.status).toBe(200);
    expect(second.body.owners).toEqual(first.body.owners);
    expect(first.body.owners).toEqual([
      { id: expect.stringMatching(/^own_[0-9a-f]{32}$/), kind: "person", name: "Personal", org_id: null, role: "member" },
    ]);
    expect(await count("persons", "id = ?1", sub)).toBe(1);
    expect(await count("memberships", "person_id = ?1", sub)).toBe(1);
    expect(await count("owners", "id = ?1", first.body.owners[0]?.id)).toBe(1);
  });

  it("creates exactly one owner when first calls race", async () => {
    const sub = person();
    const token = await mintToken({ key, sub });
    const dev = device();
    const responses = await Promise.all(
      Array.from({ length: 8 }, () => callJson<MeBody>("/v1/me", { token, device: dev })),
    );
    expect(responses.every((r) => r.status === 200)).toBe(true);
    const ids = new Set(responses.flatMap((r) => r.body.owners.map((o) => o.id)));
    expect(ids.size).toBe(1);
    expect(await count("memberships", "person_id = ?1", sub)).toBe(1);
  });

  it("stores display hints from X-Bridge-Profile and keeps them when later calls omit them", async () => {
    const sub = person();
    const token = await mintToken({ key, sub });
    const dev = device();
    const profile = base64Url(
      JSON.stringify({ email: "ana@example.com", name: "Ana Núñez", avatar_url: "https://img.example/a.png" }),
    );
    const first = await callJson<MeBody>("/v1/me", {
      token,
      device: dev,
      headers: { "x-bridge-profile": profile },
    });
    expect(first.body.person).toMatchObject({ id: sub, email: "ana@example.com", name: "Ana Núñez" });
    const second = await callJson<MeBody>("/v1/me", { token, device: dev });
    expect(second.body.person).toMatchObject({ email: "ana@example.com", name: "Ana Núñez" });
  });

  it("refuses a malformed profile header", async () => {
    const token = await mintToken({ key, sub: person() });
    for (const bad of [
      "not base64!",
      base64Url("not json"),
      base64Url(JSON.stringify({ email: "x@example.com", role: "admin" })),
      base64Url(JSON.stringify({ avatar_url: "http://insecure.example/a.png" })),
      base64Url(JSON.stringify({ email: 42 })),
    ]) {
      const response = await callJson("/v1/me", {
        token,
        device: device(),
        headers: { "x-bridge-profile": bad },
      });
      expect(response).toEqual({ status: 400, body: { error: "invalid_profile" } });
    }
  });

  it("lists the caller's devices", async () => {
    const who = await signIn(key, person(), device());
    const me = await callJson<MeBody>("/v1/me", { token: who.token, device: who.device });
    expect(me.body.devices.map((d) => d.id)).toEqual([who.device]);
  });

  it("refuses an unknown query parameter", async () => {
    const token = await mintToken({ key, sub: person() });
    const response = await callJson("/v1/me?debug=1", { token, device: device() });
    expect(response.status).toBe(400);
  });
});

describe("device header", () => {
  it("is required and must be well formed", async () => {
    const token = await mintToken({ key, sub: person() });
    expect((await call("/v1/me", { token })).status).toBe(400);
    expect((await call("/v1/me", { token, device: "short" })).status).toBe(400);
    expect((await call("/v1/me", { token, device: "has spaces in it" })).status).toBe(400);
  });

  it("must be registered for owner routes", async () => {
    const who = await signIn(key, person(), device());
    const stranger = { ...who, device: device() };
    expect(await pull(stranger)).toEqual({ status: 403, body: { error: "device_not_registered" } });
  });

  it("must match the body's device_id on push", async () => {
    const who = await signIn(key, person(), device());
    const response = await callJson(`/v1/owners/${who.ownerId}/records:push`, {
      method: "POST",
      token: who.token,
      device: who.device,
      body: { device_id: "dev_someone_else", changes: [change()] },
    });
    expect(response.status).toBe(400);
  });
});

describe("last_seen_at", () => {
  it("is refreshed on use, at most every 5 minutes", async () => {
    const who = await signIn(key, person(), device());
    const read = async () =>
      (
        await env.DB.prepare("SELECT last_seen_at FROM devices WHERE id = ?1")
          .bind(who.device)
          .first<{ last_seen_at: string }>()
      )?.last_seen_at;
    const old = "2026-01-01T00:00:00.000Z";
    await env.DB.prepare("UPDATE devices SET last_seen_at = ?2 WHERE id = ?1").bind(who.device, old).run();
    await call("/v1/devices", { token: who.token, device: who.device });
    const refreshed = await read();
    expect(refreshed).not.toBe(old);
    expect(Date.now() - Date.parse(refreshed ?? "")).toBeLessThan(60_000);

    // A recent value is left alone: no write on every request.
    const recent = new Date(Date.now() - 60_000).toISOString();
    await env.DB.prepare("UPDATE devices SET last_seen_at = ?2 WHERE id = ?1").bind(who.device, recent).run();
    await call("/v1/devices", { token: who.token, device: who.device });
    expect(await read()).toBe(recent);
  });
});

describe("devices", () => {
  it("registers idempotently and renames on a repeat", async () => {
    const sub = person();
    const token = await mintToken({ key, sub });
    const id = device();
    const created = await callJson<{ device: { name: string } }>("/v1/devices", {
      method: "POST",
      token,
      device: id,
      body: { id, name: "Mac", platform: "macos" },
    });
    expect(created.status).toBe(201);
    const again = await callJson<{ device: { name: string } }>("/v1/devices", {
      method: "POST",
      token,
      device: id,
      body: { id, name: "Work Mac", platform: "macos" },
    });
    expect(again.status).toBe(200);
    expect(again.body.device.name).toBe("Work Mac");
    expect(await count("devices", "id = ?1", id)).toBe(1);
  });

  it("refuses a device id bound to another person, on register and as a header", async () => {
    const ana = await signIn(key, person(), device());
    const benToken = await mintToken({ key, sub: person() });
    const unauthorized = { status: 401, body: { error: "unauthorized" } };
    const register = await callJson("/v1/devices", {
      method: "POST",
      token: benToken,
      device: ana.device,
      body: { id: ana.device, name: "Mine now", platform: "macos" },
    });
    expect(register).toEqual(unauthorized);
    expect(await callJson("/v1/me", { token: benToken, device: ana.device })).toEqual(unauthorized);
    const row = await env.DB.prepare("SELECT name FROM devices WHERE id = ?1").bind(ana.device).first();
    expect(row).toEqual({ name: "Test Mac" });
  });

  it("revokes a device: 401 on every later call, and it cannot register again", async () => {
    const who = await signIn(key, person(), device());
    const other = await secondDevice(who);
    await push(who, [change({ id: "before_revoke" })]);

    const revoked = await callJson<{ device: { revoked_at: string | null } }>(
      `/v1/devices/${who.device}`,
      { method: "DELETE", token: other.token, device: other.device },
    );
    expect(revoked.status).toBe(200);
    expect(revoked.body.device.revoked_at).toEqual(expect.any(String));

    // Their own revoked device is told why, not just refused.
    const revokedAnswer = { status: 401, body: { error: "device_revoked" } };
    expect(await callJson("/v1/me", { token: who.token, device: who.device })).toEqual(revokedAnswer);
    expect(await callJson("/v1/devices", { token: who.token, device: who.device })).toEqual(revokedAnswer);
    expect(await pull(who)).toEqual(revokedAnswer);
    expect(await push(who, [change({ id: "after_revoke" })])).toEqual(revokedAnswer);
    expect(
      await callJson("/v1/devices", {
        method: "POST",
        token: who.token,
        device: who.device,
        body: { id: who.device, name: "Back", platform: "macos" },
      }),
    ).toEqual(revokedAnswer);

    // Even a session that still works cannot bring the revoked id back.
    expect(
      await callJson("/v1/devices", {
        method: "POST",
        token: other.token,
        device: who.device,
        body: { id: who.device, name: "Back", platform: "macos" },
      }),
    ).toEqual(revokedAnswer);

    // Revoking twice is fine and keeps the first timestamp.
    const again = await callJson<{ device: { revoked_at: string } }>(`/v1/devices/${who.device}`, {
      method: "DELETE",
      token: other.token,
      device: other.device,
    });
    expect(again.body.device.revoked_at).toBe(revoked.body.device.revoked_at);

    // The list keeps it, marked revoked.
    const list = await callJson<{ devices: { id: string; revoked_at: string | null }[] }>(
      "/v1/devices",
      { token: other.token, device: other.device },
    );
    expect(list.body.devices.find((d) => d.id === who.device)?.revoked_at).toEqual(expect.any(String));
    // Its records are untouched.
    const records = await pull(other);
    expect(records.body.records.map((r) => r.id)).toEqual(["before_revoke"]);
  });

  it("ends the revoked device's session: a new device id with the same token gets 401", async () => {
    const who = await signIn(key, person(), device());
    const other = await secondDevice(who);
    const revoked = await call(`/v1/devices/${who.device}`, {
      method: "DELETE",
      token: other.token,
      device: other.device,
    });
    expect(revoked.status).toBe(200);

    const fresh = device();
    const revokedAnswer = { status: 401, body: { error: "device_revoked" } };
    expect(await callJson("/v1/me", { token: who.token, device: fresh })).toEqual(revokedAnswer);
    expect(
      await callJson("/v1/devices", {
        method: "POST",
        token: who.token,
        device: fresh,
        body: { id: fresh, name: "New id", platform: "macos" },
      }),
    ).toEqual(revokedAnswer);
    expect(await pull({ ...who, device: fresh })).toEqual(revokedAnswer);
    expect(await count("devices", "id = ?1", fresh)).toBe(0);
    // The other Mac's session is untouched.
    expect((await pull(other)).status).toBe(200);
  });

  it("keeps a device working when it signs back in, and revocation follows the new session", async () => {
    const sub = person();
    const id = device();
    const first = await signIn(key, sub, id, "session_first_sign_in");
    const again = await mintToken({ key, sub, sid: "session_second_sign_in" });
    expect((await call("/v1/me", { token: again, device: id })).status).toBe(200);
    const row = await env.DB.prepare("SELECT session_id FROM devices WHERE id = ?1").bind(id).first();
    expect(row).toEqual({ session_id: "session_second_sign_in" });
    expect((await pull({ ...first, token: again })).status).toBe(200);

    expect((await call(`/v1/devices/${id}`, { method: "DELETE", token: again, device: id })).status).toBe(200);
    expect((await call("/v1/me", { token: again, device: device() })).status).toBe(401);
  });

  it("forgets the person's idle browser sign-ins when a new one registers, and nothing else", async () => {
    const who = await signIn(key, person(), device());
    const ben = await signIn(key, person(), device());
    const sub = (await callJson<MeBody>("/v1/me", { token: who.token, device: who.device })).body.person.id;
    const register = async (from: SignedIn, platform: string) => {
      const id = device();
      const response = await call("/v1/devices", {
        method: "POST",
        token: from.token,
        device: id,
        body: { id, name: "Admin console", platform },
      });
      expect(response.status).toBe(201);
      return id;
    };
    const day = 24 * 60 * 60 * 1000;
    const seen = (id: string, days: number) =>
      env.DB.prepare("UPDATE devices SET last_seen_at = ?2 WHERE id = ?1")
        .bind(id, new Date(Date.now() - days * day).toISOString())
        .run();

    const idle = await register(who, "web");
    const recent = await register(who, "web");
    const oldMac = await register(who, "macos");
    const bens = await register(ben, "web");
    await env.DB.prepare(
      `INSERT INTO devices (id, person_id, name, platform, session_id, last_seen_at, revoked_at)
       VALUES (?1, ?2, 'Admin console', 'web', 'session_revoked_tab', ?3, ?3)`,
    )
      .bind("web_revoked_tab", sub, new Date(Date.now() - 30 * day).toISOString())
      .run();
    await seen(idle, 8);
    await seen(recent, 6);
    await seen(oldMac, 30);
    await seen(bens, 30);

    // A Mac registering clears nothing.
    await register(who, "macos");
    expect(await count("devices", "id = ?1", idle)).toBe(1);

    const fresh = await register(who, "web");
    expect(await count("devices", "id = ?1", idle)).toBe(0);
    for (const kept of [recent, oldMac, bens, "web_revoked_tab", fresh]) {
      expect(await count("devices", "id = ?1", kept)).toBe(1);
    }
    // The sign-in itself still works: the idle entry was forgotten, not revoked.
    expect((await call("/v1/me", { token: who.token, device: fresh })).status).toBe(200);
    // The revoked tab's session is still refused.
    const back = await mintToken({ key, sub, sid: "session_revoked_tab" });
    expect((await call("/v1/me", { token: back, device: device() })).status).toBe(401);
  });

  it("registers only the calling device", async () => {
    const token = await mintToken({ key, sub: person() });
    const header = device();
    const response = await callJson("/v1/devices", {
      method: "POST",
      token,
      device: header,
      body: { id: device(), name: "Someone else", platform: "macos" },
    });
    expect(response.status).toBe(400);
    expect(await count("devices", "id = ?1", header)).toBe(0);
  });

  it("cannot revoke someone else's device", async () => {
    const ana = await signIn(key, person(), device());
    const ben = await signIn(key, person(), device());
    expect(
      await callJson(`/v1/devices/${ana.device}`, { method: "DELETE", token: ben.token, device: ben.device }),
    ).toEqual(NOT_FOUND);
    expect(await count("devices", "id = ?1 AND revoked_at IS NULL", ana.device)).toBe(1);
  });

  it("refuses unknown and missing body fields", async () => {
    const token = await mintToken({ key, sub: person() });
    const id = device();
    const extra = await callJson("/v1/devices", {
      method: "POST",
      token,
      device: id,
      body: { id, name: "Mac", platform: "macos", admin: true },
    });
    expect(extra.status).toBe(400);
    const missing = await callJson("/v1/devices", {
      method: "POST",
      token,
      device: id,
      body: { id, name: "Mac" },
    });
    expect(missing.status).toBe(400);
  });
});

describe("push and pull", () => {
  it("returns on a second device the same records, in seq order", async () => {
    const mac1 = await signIn(key, person(), device());
    const mac2 = await secondDevice(mac1);
    const pushed = await push(mac1, [
      change({ collection: "settings", id: "theme", payload: { value: "dark" } }),
      change({ collection: "taste_rule", id: "r1", scope_key: "project:acme/api", payload: { text: "early returns" } }),
      change({ collection: "settings", id: "font", payload: { size: 13, family: "Geist Mono" } }),
    ]);
    expect(pushed.status).toBe(200);
    expect(pushed.body.results.map((r) => [r.status, r.rev, r.seq])).toEqual([
      ["applied", 1, 1],
      ["applied", 1, 2],
      ["applied", 1, 3],
    ]);

    const pulled = await pull(mac2);
    expect(pulled.status).toBe(200);
    expect(pulled.body.records.map((r) => [r.collection, r.id, r.seq, r.payload])).toEqual([
      ["settings", "theme", 1, { value: "dark" }],
      ["taste_rule", "r1", 2, { text: "early returns" }],
      ["settings", "font", 3, { size: 13, family: "Geist Mono" }],
    ]);
    expect(pulled.body.records.every((r) => r.updated_by_device === mac1.device)).toBe(true);
    expect(pulled.body).toMatchObject({ next_after: 3, has_more: false });

    // Pulling after the cursor returns nothing new.
    const after = await pull(mac2, "?after=3");
    expect(after.body).toEqual({ records: [], next_after: 3, has_more: false });
  });

  it("pages with limit, next_after and has_more", async () => {
    const who = await signIn(key, person(), device());
    await push(who, Array.from({ length: 5 }, (_, i) => change({ id: `p${i}` })));
    const first = await pull(who, "?limit=2");
    expect(first.body.records.map((r) => r.id)).toEqual(["p0", "p1"]);
    expect(first.body).toMatchObject({ next_after: 2, has_more: true });
    const second = await pull(who, `?after=${first.body.next_after}&limit=2`);
    expect(second.body.records.map((r) => r.id)).toEqual(["p2", "p3"]);
    const last = await pull(who, `?after=${second.body.next_after}&limit=2`);
    expect(last.body.records.map((r) => r.id)).toEqual(["p4"]);
    expect(last.body.has_more).toBe(false);
  });

  it("answers a stale base_rev with stale and changes nothing", async () => {
    const who = await signIn(key, person(), device());
    await push(who, [change({ id: "s", payload: { v: 1 } })]);
    await push(who, [change({ id: "s", base_rev: 1, payload: { v: 2 } })]);
    const stale = await push(who, [change({ id: "s", base_rev: 1, payload: { v: "lost" } })]);
    expect(stale.body.results).toEqual([{ status: "stale", collection: "settings", id: "s", rev: 2 }]);
    const createAgain = await push(who, [change({ id: "s", base_rev: 0, payload: { v: "dup" } })]);
    expect(createAgain.body.results[0]).toMatchObject({ status: "stale", rev: 2 });
    const unknown = await push(who, [change({ id: "never", base_rev: 4 })]);
    expect(unknown.body.results[0]).toMatchObject({ status: "stale", rev: 0 });

    const pulled = await pull(who);
    expect(pulled.body.records.map((r) => [r.id, r.rev, r.payload])).toEqual([["s", 2, { v: 2 }]]);
  });

  it("writes a delete as a tombstone that a later pull returns", async () => {
    const mac1 = await signIn(key, person(), device());
    const mac2 = await secondDevice(mac1);
    await push(mac1, [change({ id: "gone", payload: { v: 1 } })]);
    const synced = await pull(mac2);
    const deleted = await push(mac1, [change({ id: "gone", base_rev: 1, deleted: true, payload: null })]);
    expect(deleted.body.results[0]).toMatchObject({ status: "applied", rev: 2, seq: 2 });

    const later = await pull(mac2, `?after=${synced.body.next_after}`);
    expect(later.body.records).toHaveLength(1);
    expect(later.body.records[0]).toMatchObject({
      id: "gone",
      rev: 2,
      deleted: true,
      deleted_at: expect.any(String),
      payload: null,
    });
    // The tombstone's rev revives it.
    const revived = await push(mac2, [change({ id: "gone", base_rev: 2, payload: { v: 3 } })]);
    expect(revived.body.results[0]).toMatchObject({ status: "applied", rev: 3 });
  });

  it("gives one of two interleaved pushes to a record applied and the other stale", async () => {
    const mac1 = await signIn(key, person(), device());
    const mac2 = await secondDevice(mac1);
    await push(mac1, [change({ id: "race", payload: { v: 0 } })]);
    const [a, b] = await Promise.all([
      push(mac1, [change({ id: "race", base_rev: 1, payload: { v: "mac1" } })]),
      push(mac2, [change({ id: "race", base_rev: 1, payload: { v: "mac2" } })]),
    ]);
    const statuses = [a.body.results[0]?.status, b.body.results[0]?.status].toSorted();
    expect(statuses).toEqual(["applied", "stale"]);
    const winner = a.body.results[0]?.status === "applied" ? "mac1" : "mac2";
    const pulled = await pull(mac1);
    expect(pulled.body.records[0]).toMatchObject({ id: "race", rev: 2, payload: { v: winner } });
  });

  it("refuses an oversize payload and accepts one exactly at the limit", async () => {
    const who = await signIn(key, person(), device());
    // {"blob":"…"} is 11 bytes of envelope around the string.
    const atLimit = { blob: "a".repeat(64 * 1024 - 11) };
    const overLimit = { blob: "a".repeat(64 * 1024 - 10) };
    const multiByte = { blob: "é".repeat(40 * 1024) }; // 80 KB in UTF-8, 40 K characters
    const response = await push(who, [
      change({ id: "at_limit", payload: atLimit }),
      change({ id: "over_limit", payload: overLimit }),
      change({ id: "multi_byte", payload: multiByte }),
    ]);
    expect(response.body.results.map((r) => [r.id, r.status, r.reason])).toEqual([
      ["at_limit", "applied", undefined],
      ["over_limit", "refused", "payload_too_large"],
      ["multi_byte", "refused", "payload_too_large"],
    ]);
  });

  it("refuses a bad collection name, id, scope, version or missing payload, change by change", async () => {
    const who = await signIn(key, person(), device());
    const response = await push(who, [
      change({ collection: "Settings", id: "a" }),
      change({ collection: "x", id: "b" }),
      change({ collection: "a".repeat(33), id: "c" }),
      change({ collection: "../etc", id: "d" }),
      change({ id: "../../passwd" }),
      change({ id: "ok_scope_project", scope_key: "project:acme/api.v2" }),
      change({ id: "bad_scope", scope_key: "workspace:123" }),
      change({ id: "bad_scope_2", scope_key: "project:acme/../x" }),
      change({ id: "bad_scope_3", scope_key: "account:local" }),
      change({ id: "bad_version", schema_version: 0 }),
      change({ id: "bad_rev", base_rev: -1 }),
      change({ id: "no_payload", payload: null }),
      change({ id: "fine" }),
    ]);
    expect(response.status).toBe(200);
    expect(response.body.results.map((r) => r.reason ?? r.status)).toEqual([
      "invalid_collection",
      "invalid_collection",
      "invalid_collection",
      "invalid_collection",
      "invalid_id",
      "applied",
      "invalid_scope_key",
      "invalid_scope_key",
      "invalid_scope_key",
      "invalid_schema_version",
      "invalid_base_rev",
      "payload_required",
      "applied",
    ]);
  });

  it("caps a page by bytes, so large payloads with wide characters still page", async () => {
    const who = await signIn(key, person(), device());
    for (let batch = 0; batch < 3; batch += 1) {
      const changes = Array.from({ length: 100 }, (_, j) =>
        change({ id: `big${batch * 100 + j}`, payload: bigPayload(batch * 100 + j) }),
      );
      const pushed = await push(who, changes);
      expect(pushed.body.results.every((r) => r.status === "applied")).toBe(true);
    }

    const first = await call(`/v1/owners/${who.ownerId}/records`, { token: who.token, device: who.device });
    expect(first.status).toBe(200);
    const text = await first.text();
    expect(new TextEncoder().encode(text).byteLength).toBeLessThan(5 * 1024 * 1024);
    const page = JSON.parse(text) as { records: { id: string; payload: { i: number; text: string } }[]; next_after: number; has_more: boolean };
    expect(page.has_more).toBe(true);
    expect(page.records.length).toBeGreaterThan(1);
    expect(page.records.length).toBeLessThan(300);
    expect(page.records[0]?.payload).toEqual(bigPayload(0));

    const seen = page.records.map((r) => r.id);
    let cursor = page.next_after;
    for (let more = page.has_more; more; ) {
      const following = await pull(who, `?after=${cursor}`);
      expect(following.status).toBe(200);
      seen.push(...following.body.records.map((r) => r.id));
      cursor = following.body.next_after;
      more = following.body.has_more;
    }
    expect(seen).toEqual(Array.from({ length: 300 }, (_, i) => `big${i}`));
  });

  it("refuses more than 100 changes and accepts exactly 100", async () => {
    const who = await signIn(key, person(), device());
    const hundred = Array.from({ length: 100 }, (_, i) => change({ id: `c${i}` }));
    expect((await push(who, hundred)).status).toBe(200);
    const over = await push(who, [...hundred, change({ id: "c100" })]);
    expect(over.status).toBe(400);
    expect((await pull(who, "?after=100")).body.records).toEqual([]);
  });

  it("refuses a pull limit over 500 and other bad query values", async () => {
    const who = await signIn(key, person(), device());
    expect((await pull(who, "?limit=500")).status).toBe(200);
    for (const query of ["?limit=501", "?limit=0", "?after=-1", "?after=abc", "?after=1&after=2", "?cursor=1"]) {
      expect((await pull(who, query)).status, query).toBe(400);
    }
  });

  it("refuses unknown fields in the body and in a change, and a non-JSON body", async () => {
    const who = await signIn(key, person(), device());
    const path = `/v1/owners/${who.ownerId}/records:push`;
    const base = { method: "POST", token: who.token, device: who.device };
    const topLevel = await callJson(path, {
      ...base,
      body: { device_id: who.device, changes: [], owner_id: "own_x" },
    });
    expect(topLevel.status).toBe(400);
    const inChange = await callJson(path, {
      ...base,
      body: { device_id: who.device, changes: [{ ...change(), locked: true }] },
    });
    expect(inChange.status).toBe(400);
    const wrongType = await callJson(path, {
      ...base,
      body: { device_id: who.device, changes: [{ ...change(), base_rev: "0" }] },
    });
    expect(wrongType.status).toBe(400);
    const notJson = await call(path, {
      ...base,
      headers: { "content-type": "application/json" },
      body: undefined,
    });
    expect(notJson.status).toBe(400);
    const wrongMedia = await call(path, { ...base, headers: { "content-type": "text/plain" } });
    expect(wrongMedia.status).toBe(415);
    expect((await pull(who)).body.records).toEqual([]);
  });
});

describe("tenancy", () => {
  it("hides person B's owner from person A on every owner route", async () => {
    const ana = await signIn(key, person(), device());
    const ben = await signIn(key, person(), device());
    await push(ben, [change({ id: "bens", payload: { private: true } })]);

    const asAna = { ...ana, ownerId: ben.ownerId };
    const random = { ...ana, ownerId: randomOwnerId() };
    const malformed = { ...ana, ownerId: "not-an-owner" };
    for (const target of [asAna, random, malformed]) {
      expect(await pull(ana, "", target.ownerId)).toEqual(NOT_FOUND);
      expect(await push(ana, [change({ id: "intrusion" })], target.ownerId)).toEqual(NOT_FOUND);
      expect(
        await callJson(`/v1/owners/${target.ownerId}`, { method: "DELETE", token: ana.token, device: ana.device }),
      ).toEqual(NOT_FOUND);
    }
    const bens = await pull(ben);
    expect(bens.body.records.map((r) => r.id)).toEqual(["bens"]);
    const me = await callJson<MeBody>("/v1/me", { token: ana.token, device: ana.device });
    expect(me.body.owners.map((o) => o.id)).toEqual([ana.ownerId]);
  });

  it("serves an organization's owner only to a member of that organization", async () => {
    const ana = await signIn(key, person(), device());
    const sub = (await callJson<MeBody>("/v1/me", { token: ana.token, device: ana.device })).body.person.id;
    const orgId = next("org");
    const orgOwner = randomOwnerId();
    const team = randomOwnerId();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO organizations (id, name, created_at) VALUES (?1, 'Acme', ?2)").bind(orgId, NOW),
      env.DB.prepare(
        "INSERT INTO owners (id, kind, name, org_id, created_at) VALUES (?1, 'org', 'Acme', ?2, ?3)",
      ).bind(orgOwner, orgId, NOW),
      env.DB.prepare(
        "INSERT INTO owners (id, kind, name, org_id, parent_owner_id, created_at) VALUES (?1, 'team', 'Store 12', ?2, ?3, ?4)",
      ).bind(team, orgId, orgOwner, NOW),
      // A team membership without the organization membership rule 3 requires.
      env.DB.prepare(
        "INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES (?1, ?2, 'member', 'manual', ?3)",
      ).bind(team, sub, NOW),
    ]);
    let me = await callJson<MeBody>("/v1/me", { token: ana.token, device: ana.device });
    expect(me.body.owners.map((o) => o.id)).toEqual([ana.ownerId]);
    expect(await pull(ana, "", team)).toEqual(NOT_FOUND);

    await env.DB.prepare(
      "INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES (?1, ?2, 'member', 'manual', ?3)",
    )
      .bind(orgOwner, sub, NOW)
      .run();
    me = await callJson<MeBody>("/v1/me", { token: ana.token, device: ana.device });
    expect(me.body.owners.map((o) => o.id).toSorted()).toEqual([ana.ownerId, orgOwner, team].toSorted());
    expect((await pull(ana, "", team)).status).toBe(200);

    // A plain member reads a team and does not write to it.
    expect(await push(ana, [change({ id: "team_rule" })], team)).toEqual({
      status: 403,
      body: { error: "role_required" },
    });
    // Only a personal owner can be deleted through this route.
    expect(
      await callJson(`/v1/owners/${team}`, { method: "DELETE", token: ana.token, device: ana.device }),
    ).toEqual({ status: 403, body: { error: "not_personal" } });
  });
});

describe("DELETE /v1/owners/{id}", () => {
  it("refuses a personal owner inside an organization and keeps its records", async () => {
    const who = await signIn(key, person(), device());
    const sub = (await callJson<MeBody>("/v1/me", { token: who.token, device: who.device })).body.person.id;
    const orgId = next("org");
    const orgOwner = randomOwnerId();
    const managed = randomOwnerId();
    const member = (owner: string) =>
      env.DB.prepare(
        "INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES (?1, ?2, 'member', 'manual', ?3)",
      ).bind(owner, sub, NOW);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO organizations (id, name, created_at) VALUES (?1, 'Acme', ?2)").bind(orgId, NOW),
      env.DB.prepare(
        "INSERT INTO owners (id, kind, name, org_id, created_at) VALUES (?1, 'org', 'Acme', ?2, ?3)",
      ).bind(orgOwner, orgId, NOW),
      env.DB.prepare(
        "INSERT INTO owners (id, kind, name, org_id, created_at) VALUES (?1, 'person', 'Managed', ?2, ?3)",
      ).bind(managed, orgId, NOW),
      member(orgOwner),
      member(managed),
    ]);
    // Seed a record straight into the store.
    const stub = env.OWNER_STORE.get(env.OWNER_STORE.idFromName(managed));
    await stub.push({ personId: sub, deviceId: who.device, audit: null }, [change({ id: "kept" })]);

    expect(
      await callJson(`/v1/owners/${managed}`, { method: "DELETE", token: who.token, device: who.device }),
    ).toEqual({ status: 403, body: { error: "org_managed" } });
    const left = await pull(who, "", managed);
    expect(left.body.records.map((r) => r.id)).toEqual(["kept"]);
    expect(await count("owners", "id = ?1 AND deleted_at IS NULL", managed)).toBe(1);
  });

  it("leaves no record for the owner, and the person and devices stay", async () => {
    const mac1 = await signIn(key, person(), device());
    const mac2 = await secondDevice(mac1);
    await push(mac1, [change({ id: "a" }), change({ id: "b" }), change({ id: "c", payload: { v: 1 } })]);
    await push(mac1, [change({ id: "c", base_rev: 1, deleted: true, payload: null })]);

    const deleted = await callJson(`/v1/owners/${mac1.ownerId}`, {
      method: "DELETE",
      token: mac1.token,
      device: mac1.device,
    });
    expect(deleted).toEqual({ status: 200, body: { deleted: true, owner_id: mac1.ownerId } });

    const stub = env.OWNER_STORE.get(env.OWNER_STORE.idFromName(mac1.ownerId));
    const left = await runInDurableObject(stub, (_instance: OwnerStore, state) =>
      state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('records', 'blobs')",
        )
        .toArray(),
    );
    expect(left).toEqual([]);
    expect(await pull(mac2, "", mac1.ownerId)).toEqual(NOT_FOUND);
    expect(await push(mac2, [change({ id: "late" })], mac1.ownerId)).toEqual(NOT_FOUND);
    expect(await count("memberships", "owner_id = ?1", mac1.ownerId)).toBe(0);
    expect(await count("owners", "id = ?1 AND deleted_at IS NOT NULL", mac1.ownerId)).toBe(1);

    // The person and both devices stay; the next /me starts a fresh owner.
    const me = await callJson<MeBody>("/v1/me", { token: mac1.token, device: mac1.device });
    expect(me.body.devices.map((d) => d.id).toSorted()).toEqual([mac1.device, mac2.device].toSorted());
    expect(me.body.owners).toHaveLength(1);
    expect(me.body.owners[0]?.id).not.toBe(mac1.ownerId);
    const fresh = await pull({ ...mac1, ownerId: me.body.owners[0]?.id ?? "" });
    expect(fresh.body.records).toEqual([]);
  });

  it("gives the person a fresh personal owner that a push succeeds under", async () => {
    const mac1 = await signIn(key, person(), device());
    await push(mac1, [change({ id: "a" })]);
    const deleted = await callJson(`/v1/owners/${mac1.ownerId}`, {
      method: "DELETE",
      token: mac1.token,
      device: mac1.device,
    });
    expect(deleted.status).toBe(200);

    const me = await callJson<MeBody>("/v1/me", { token: mac1.token, device: mac1.device });
    const personal = me.body.owners.filter((owner) => owner.kind === "person");
    expect(personal).toHaveLength(1);
    const ownerId = personal[0]?.id ?? "";
    expect(ownerId).not.toBe(mac1.ownerId);
    // The same device pushes again from rev 0, and the record starts over.
    const again = await push({ ...mac1, ownerId }, [change({ id: "a" })]);
    expect(again.status).toBe(200);
    expect(again.body.results[0]).toMatchObject({ status: "applied", rev: 1, seq: 1 });
    const pulled = await pull({ ...mac1, ownerId });
    expect(pulled.body.records.map((r) => r.id)).toEqual(["a"]);
    // A second /me does not make yet another owner.
    const twice = await callJson<MeBody>("/v1/me", { token: mac1.token, device: mac1.device });
    expect(twice.body.owners.map((owner) => owner.id)).toEqual([ownerId]);
  });
});

describe("routing", () => {
  it("answers an unknown path with 404 and a wrong method with 405", async () => {
    expect(await callJson("/v1/nope")).toEqual(NOT_FOUND);
    expect(await callJson("/")).toEqual(NOT_FOUND);
    const wrong = await call("/v1/me", { method: "PUT" });
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get("allow")).toBe("GET");
  });

  it("checks the token before anything else", async () => {
    const response = await callJson(`/v1/owners/${randomOwnerId()}/records`, { device: device() });
    expect(response).toEqual({ status: 401, body: { error: "unauthorized" } });
  });
});
