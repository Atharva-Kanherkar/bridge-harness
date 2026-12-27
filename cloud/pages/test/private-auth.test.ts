import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tokenHash } from "../../src/artifact-tokens";
import { safeNext } from "../src/auth";
import { markerResponse } from "../src/private";
import { SESSION_COOKIE, sign, verify, type ArtifactTicket, type WebSession } from "../src/tickets";
import { grant, joinOrg, seedArtifact, seedAsset, seedOldVersion, seedPerson, seedVersion, type Seeded } from "./seed";

const ORIGIN = "https://pages.test";
const get = (path: string, init: RequestInit = {}) => exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
const nowS = () => Math.floor(Date.now() / 1000);

async function sessionFor(personId: string, sid = `session_${personId.slice(-6)}`): Promise<string> {
  const session: WebSession = { typ: "web_sess", personId, sid, email: `${personId}@example.org`, emailVerified: true, iat: nowS(), exp: nowS() + 3600 };
  return `${SESSION_COOKIE}=${await sign(env, session)}`;
}

/** The `bridge_at` values a response sets, by path. */
function tickets(response: Response): Map<string, string> {
  const out = new Map<string, string>();
  for (const cookie of response.headers.getSetCookie()) {
    const match = /^bridge_at=([^;]*);.*Path=([^;]+)/.exec(cookie);
    if (match?.[1] !== undefined && match[2]) out.set(match[2], match[1]);
  }
  return out;
}

function bootOf(html: string): Record<string, unknown> {
  return JSON.parse(html.match(/id="bridge-boot">(.*?)<\/script>/)?.[1] ?? "null") as Record<string, unknown>;
}

/**
 * The edge cache the markers live in, as the `SELF` binding reaches it: a
 * map keyed by URL whose entries a purge by tag removes.
 */
class MarkerCache {
  readonly entries = new Map<string, { body: string; tag: string }>();
  async fetch(input: string): Promise<Response> {
    const hit = this.entries.get(input);
    if (hit) return new Response(hit.body);
    const response = await markerResponse(env, new URL(input).pathname.split("/").slice(2));
    const body = await response.text();
    if (response.ok) this.entries.set(input, { body, tag: response.headers.get("cache-tag") ?? "" });
    return new Response(body, { status: response.status });
  }
  purge(tag: string): void {
    for (const [key, entry] of this.entries) if (entry.tag.split(",").includes(tag)) this.entries.delete(key);
  }
}

/** Count D1 statements the Worker prepares, through `withSession` too. */
function countD1(): { reads: () => number; stop: () => void } {
  const real = env.DB;
  let count = 0;
  const wrap = (db: D1Database): D1Database =>
    new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "prepare") return (sql: string) => (count++, target.prepare(sql));
        if (prop === "withSession") return (constraint: string) => wrap((target as unknown as { withSession(c: string): D1Database }).withSession(constraint));
        const value = Reflect.get(target, prop, receiver) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  (env as { DB: D1Database }).DB = wrap(real);
  return { reads: () => count, stop: () => ((env as { DB: D1Database }).DB = real) };
}

let cache: MarkerCache;
beforeEach(() => {
  cache = new MarkerCache();
  (env as { SELF?: unknown }).SELF = { fetch: (input: string) => cache.fetch(input) };
});
afterEach(() => {
  delete (env as { SELF?: unknown }).SELF;
  vi.restoreAllMocks();
});

describe("signed out", () => {
  it("serves a generic shell that says nothing about an artifact with no public link", async () => {
    const seeded = await seedArtifact({ title: "Secret launch", summary: "Q3 numbers", link: false });
    for (const path of [`/a/${seeded.artifactId}`, "/a/art_000000000000000000000000", `/a/${seeded.artifactId}/v/${seeded.version}`]) {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store, no-transform");
      const html = await response.text();
      expect(html).toContain("<title>Bridge Page</title>");
      expect(html).not.toContain("Secret launch");
      expect(html).not.toContain("Q3 numbers");
      expect(html).toContain('<meta name="description" content="Sign in to Bridge to read it.">');
      expect(bootOf(html)).toEqual({ mode: "signed_out", signIn: `/auth/start?next=${encodeURIComponent(path)}` });
    }
  });

  it("drops a page's card with its cached marker when the link or the organization's policy changes", async () => {
    for (const cut of ["artifact", "org"] as const) {
      const seeded = await seedArtifact({ title: "Launch plan", org: true, policy: { artifacts: "on", artifact_audiences: ["people", "public_link"] } });
      const shown = async () => (await (await get(`/a/${seeded.artifactId}`)).text()).includes("Launch plan");
      expect(await shown()).toBe(true);
      if (cut === "org") {
        await env.DB.prepare("UPDATE organizations SET policy = ?2 WHERE id = ?1").bind(seeded.orgId, JSON.stringify({ artifacts: "on", artifact_audiences: ["people"] })).run();
        cache.purge(`org:${seeded.orgId}`);
      } else {
        await env.DB.prepare("UPDATE artifacts SET public_link_role = NULL, public_token_hash = NULL, public_token_ciphertext = NULL WHERE id = ?1").bind(seeded.artifactId).run();
        cache.purge(`a:${seeded.artifactId}`);
      }
      expect(await shown(), cut).toBe(false);
    }
  });

  it("answers data routes with a plain 404", async () => {
    const seeded = await seedArtifact();
    for (const kind of ["pointer", `bundle/${seeded.version}.json`]) {
      const response = await get(`/a/${seeded.artifactId}/${kind}`);
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("private, no-store, no-transform");
    }
  });
});

describe("sign-in", () => {
  it("accepts only private pages and invites as the place to go next", () => {
    expect(safeNext("/a/art_ABCDEFGHIJKLMNOPQRSTUVWX")).toBe("/a/art_ABCDEFGHIJKLMNOPQRSTUVWX");
    expect(safeNext(`/a/art_ABCDEFGHIJKLMNOPQRSTUVWX/v/${"a".repeat(64)}`)).toBe(`/a/art_ABCDEFGHIJKLMNOPQRSTUVWX/v/${"a".repeat(64)}`);
    expect(safeNext(`/i/ainv_${"A".repeat(43)}`)).toBe(`/i/ainv_${"A".repeat(43)}`);
    expect(safeNext(`/invite/ainv_${"A".repeat(43)}`)).toBe("/");
    for (const bad of ["//evil.example", "https://evil.example/a/x", "/a/../auth/logout", "/a/art_ABCDEFGHIJKLMNOPQRSTUVWX?x=1", "/\\evil.example", "", null, "/p/x"]) {
      expect(safeNext(bad)).toBe("/");
    }
  });

  it("runs AuthKit with PKCE and sets a signed session", async () => {
    const start = await get(`/auth/start?next=${encodeURIComponent("//evil.example")}`);
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.get("location") ?? "");
    expect(authorize.origin + authorize.pathname).toBe("https://api.workos.com/user_management/authorize");
    expect(authorize.searchParams.get("client_id")).toBe("client_pages_test");
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/callback`);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    const stateCookie = start.headers.getSetCookie().find((cookie) => cookie.startsWith("bridge_auth="));
    expect(stateCookie).toMatch(/Path=\/auth; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);
    const cookie = stateCookie?.split(";")[0] ?? "";

    const userId = `user_web${Date.now()}`;
    const calls: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      expect(url).toBe("https://api.workos.com/user_management/authenticate");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push(body);
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(body.code_verifier))));
      const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      if (challenge !== authorize.searchParams.get("code_challenge")) return new Response("bad verifier", { status: 400 });
      const claims = btoa(JSON.stringify({ sid: "session_web1" })).replace(/=+$/, "");
      return Response.json({ user: { id: userId, email: "Cy@Example.org", email_verified: true, first_name: "Cy" }, access_token: `h.${claims}.s` });
    });
    const state = authorize.searchParams.get("state") ?? "";
    const wrong = await get(`/auth/callback?code=c1&state=nope`, { headers: { cookie } });
    expect(wrong.status).toBe(400);
    const done = await get(`/auth/callback?code=c1&state=${state}`, { headers: { cookie } });
    expect(done.status).toBe(302);
    expect(done.headers.get("location")).toBe("/");
    expect(calls[0]).toMatchObject({ client_id: "client_pages_test", client_secret: "sk_test_not_a_real_key", grant_type: "authorization_code", code: "c1" });
    const sessionCookie = done.headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE}=`)) ?? "";
    expect(sessionCookie).toMatch(/Path=\/; Max-Age=604800; HttpOnly; Secure; SameSite=Lax$/);
    const session = await verify<WebSession>(env, sessionCookie.split(";")[0]?.split("=")[1], "web_sess", nowS());
    expect(session).toMatchObject({ personId: userId, sid: "session_web1", email: "cy@example.org", emailVerified: true });
    // A web-only reader gets a person row and a personal space.
    const person = await env.DB.prepare("SELECT email FROM persons WHERE id = ?1").bind(userId).first<{ email: string }>();
    expect(person?.email).toBe("Cy@Example.org");
  });

  it("logs out only from this site", async () => {
    const cookie = await sessionFor(await seedPerson());
    const cross = await get("/auth/logout", { method: "POST", headers: { cookie, origin: "https://evil.example", "sec-fetch-site": "cross-site" } });
    expect(cross.status).toBe(403);
    const ok = await get("/auth/logout", { method: "POST", headers: { cookie, origin: ORIGIN, "sec-fetch-site": "same-origin" } });
    expect(ok.status).toBe(303);
    expect(ok.headers.getSetCookie()).toContain("bridge_web_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
  });
});

describe("signed cookies", () => {
  const keyA = "key-a-0123456789abcdef0123456789abcdef";
  const keyB = "key-b-0123456789abcdef0123456789abcdef";
  const value: WebSession = { typ: "web_sess", personId: "user_1", sid: "s1", email: "a@b.c", emailVerified: true, iat: 1, exp: nowS() + 60 };

  it("keeps the previous key readable after a rotation, and refuses tampering, other types and expiry", async () => {
    const signed = await sign({ VIEWER_TICKET_KEY: keyA }, value);
    expect(await verify({ VIEWER_TICKET_KEY: keyB, VIEWER_TICKET_KEY_PREV: keyA }, signed, "web_sess", nowS())).toMatchObject({ personId: "user_1" });
    expect(await verify({ VIEWER_TICKET_KEY: keyB }, signed, "web_sess", nowS())).toBeNull();
    expect(await verify({ VIEWER_TICKET_KEY: keyA }, signed, "art_tkt", nowS())).toBeNull();
    expect(await verify({ VIEWER_TICKET_KEY: keyA }, signed, "web_sess", value.exp)).toBeNull();
    const [kid, payload, mac] = signed.split(".");
    const forged = btoa(JSON.stringify({ ...value, personId: "user_2" })).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
    expect(await verify({ VIEWER_TICKET_KEY: keyA }, `${kid}.${forged}.${mac}`, "web_sess", nowS())).toBeNull();
    expect(await verify({ VIEWER_TICKET_KEY: keyA }, `${kid}.${payload}.${mac}x`, "web_sess", nowS())).toBeNull();
    // The key id is not the key.
    expect(signed).not.toContain(keyA);
  });
});

describe("private pages", () => {
  it("opens for the owner, with a ticket scoped to the artifact's paths", async () => {
    const seeded = await seedArtifact({ title: "Launch plan" });
    const response = await get(`/a/${seeded.artifactId}`, { headers: { cookie: await sessionFor(seeded.personId) } });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store, no-transform");
    const html = await response.text();
    expect(html).toContain("<title>Launch plan</title>");
    expect(bootOf(html)).toMatchObject({ mode: "private", artifactId: seeded.artifactId, role: "owner", version: seeded.version, history: true });
    const set = tickets(response);
    expect([...set.keys()].toSorted()).toEqual([`/a/${seeded.artifactId}`, `/api/a/${seeded.artifactId}`]);
    for (const cookie of response.headers.getSetCookie()) expect(cookie).toMatch(/Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);
    const ticket = await verify<ArtifactTicket>(env, set.get(`/a/${seeded.artifactId}`), "art_tkt", nowS());
    expect(ticket).toMatchObject({ artifactId: seeded.artifactId, personId: seeded.personId, role: "owner", grantEpoch: 1, personEpoch: 1, policyEpoch: null });
  });

  it("gives two artifacts two cookies that cannot overwrite each other", async () => {
    const one = await seedArtifact();
    const two = await seedArtifact();
    await grant(two.artifactId, one.personId, "viewer", two.personId);
    const cookie = await sessionFor(one.personId);
    const paths = [...tickets(await get(`/a/${one.artifactId}`, { headers: { cookie } })).keys(), ...tickets(await get(`/a/${two.artifactId}`, { headers: { cookie } })).keys()];
    expect(new Set(paths).size).toBe(4);
  });

  it("reads nothing from D1 on a repeat visit while the ticket and markers agree", async () => {
    const seeded = await seedArtifact();
    const session = await sessionFor(seeded.personId);
    const first = await get(`/a/${seeded.artifactId}`, { headers: { cookie: session } });
    const ticket = tickets(first).get(`/a/${seeded.artifactId}`);
    const cookie = `${session}; bridge_at=${ticket}`;
    // Warm the markers, then count.
    expect((await get(`/a/${seeded.artifactId}`, { headers: { cookie } })).status).toBe(200);
    const counter = countD1();
    try {
      const again = await get(`/a/${seeded.artifactId}`, { headers: { cookie } });
      expect(again.status).toBe(200);
      expect(tickets(again).size).toBe(0);
      const bundle = await get(`/a/${seeded.artifactId}/bundle/${seeded.version}.json`, { headers: { cookie } });
      expect(await bundle.text()).toBe(seeded.bundle);
      expect(counter.reads()).toBe(0);
      // The counter does see the Worker's reads: without the ticket, D1 is asked.
      await get(`/a/${seeded.artifactId}`, { headers: { cookie: session } });
      expect(counter.reads()).toBeGreaterThan(0);
    } finally {
      counter.stop();
    }
  });

  it("opens a version published while the markers still name the one before", async () => {
    const seeded = await seedArtifact();
    const viewer = await seedPerson();
    await grant(seeded.artifactId, viewer, "viewer", seeded.personId);
    const session = await sessionFor(viewer);
    // Warm the artifact marker on V1 with a ticket visit.
    const first = await get(`/a/${seeded.artifactId}`, { headers: { cookie: session } });
    const warm = `${session}; bridge_at=${tickets(first).get(`/a/${seeded.artifactId}`)}`;
    expect((await get(`/a/${seeded.artifactId}`, { headers: { cookie: warm } })).status).toBe(200);
    // Publish V2: no epoch moves, nothing is purged.
    const v2 = await seedVersion(seeded, { current: true, markdown: "# V2" });
    // A fresh visit reads D1, so the page names V2 and mints a new ticket.
    const fresh = await get(`/a/${seeded.artifactId}`, { headers: { cookie: session } });
    expect(bootOf(await fresh.text())).toMatchObject({ version: v2, currentVersion: v2 });
    const cookie = `${session}; bridge_at=${tickets(fresh).get(`/a/${seeded.artifactId}`)}`;
    // The cached marker still says V1; the bundle request must not stop there.
    const bundle = await get(`/a/${seeded.artifactId}/bundle/${v2}.json`, { headers: { cookie } });
    expect(bundle.status).toBe(200);
    expect(await bundle.text()).toContain("# V2");
    expect((await get(`/a/${seeded.artifactId}/v/${v2}`, { headers: { cookie } })).status).toBe(200);
  });

  it("refuses at once when a revocation changes an epoch and the purge reaches the markers", async () => {
    const cases: { name: string; revoke: (seeded: Seeded, reader: string) => Promise<string>; mode: string }[] = [
      {
        name: "grant removed (grant_epoch)",
        revoke: async (seeded, reader) => {
          await env.DB.batch([
            env.DB.prepare("DELETE FROM artifact_grants WHERE artifact_id = ?1 AND principal_id = ?2").bind(seeded.artifactId, reader),
            env.DB.prepare("UPDATE artifacts SET grant_epoch = grant_epoch + 1 WHERE id = ?1").bind(seeded.artifactId),
          ]);
          return `a:${seeded.artifactId}`;
        },
        mode: "no_access",
      },
      {
        name: "session revoked (authz_epoch)",
        revoke: async (_seeded, reader) => {
          await env.DB.prepare("UPDATE persons SET authz_epoch = authz_epoch + 1 WHERE id = ?1").bind(reader).run();
          await env.DB.prepare(
            "INSERT INTO devices (id, person_id, session_id, name, platform, last_seen_at, revoked_at) VALUES (?1, ?2, ?3, 'Mac', 'macos', ?4, ?4)",
          )
            .bind(`dev_${reader.slice(-10)}`, reader, `session_${reader.slice(-6)}`, new Date().toISOString())
            .run();
          return `u:${reader}`;
        },
        mode: "signed_out",
      },
      {
        name: "artifacts off (policy_epoch)",
        revoke: async (seeded) => {
          await env.DB.prepare("UPDATE organizations SET policy = json_set(policy, '$.artifacts', 'off'), policy_epoch = policy_epoch + 1 WHERE id = ?1").bind(seeded.orgId).run();
          return `org:${seeded.orgId}`;
        },
        // A grant stops counting when artifacts are off (A3), so the grantee hears only "no access".
        mode: "no_access",
      },
      {
        name: "takedown",
        revoke: async (seeded) => {
          await env.DB.prepare("UPDATE artifacts SET takedown_at = ?2 WHERE id = ?1").bind(seeded.artifactId, new Date().toISOString()).run();
          return `a:${seeded.artifactId}`;
        },
        mode: "taken_down",
      },
      {
        name: "delete",
        revoke: async (seeded) => {
          await env.DB.prepare("UPDATE artifacts SET deleted_at = ?2 WHERE id = ?1").bind(seeded.artifactId, new Date().toISOString()).run();
          return `a:${seeded.artifactId}`;
        },
        mode: "no_access",
      },
    ];
    for (const { name, revoke, mode } of cases) {
      const seeded = await seedArtifact({ org: true });
      const reader = await seedPerson();
      await joinOrg(seeded.orgId ?? "", reader);
      await grant(seeded.artifactId, reader, "viewer", seeded.personId);
      const session = await sessionFor(reader);
      const ticket = tickets(await get(`/a/${seeded.artifactId}`, { headers: { cookie: session } })).get(`/a/${seeded.artifactId}`);
      const cookie = `${session}; bridge_at=${ticket}`;
      expect((await get(`/a/${seeded.artifactId}`, { headers: { cookie } })).status, name).toBe(200);
      const tag = await revoke(seeded, reader);
      // Until the purge, the cached markers still agree with the ticket: the 30 s bound.
      expect((await get(`/a/${seeded.artifactId}`, { headers: { cookie } })).status, `${name}: before purge`).toBe(200);
      cache.purge(tag);
      const refused = await get(`/a/${seeded.artifactId}`, { headers: { cookie } });
      if (mode === "signed_out") {
        expect(refused.status, name).toBe(302);
        expect(refused.headers.get("location")).toBe(`/auth/start?next=${encodeURIComponent(`/a/${seeded.artifactId}`)}`);
      } else {
        expect(refused.status, name).toBe(404);
        expect(bootOf(await refused.text()), name).toMatchObject({ mode });
      }
      expect(refused.headers.getSetCookie(), name).toContain(`bridge_at=; Path=/a/${seeded.artifactId}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
      if (name.startsWith("artifacts off")) {
        await joinOrg(seeded.orgId ?? "", seeded.personId);
        const owner = await get(`/a/${seeded.artifactId}`, { headers: { cookie: await sessionFor(seeded.personId) } });
        expect(bootOf(await owner.text())).toMatchObject({ mode: "policy_off" });
      }
    }
  });

  it("rechecks D1 and mints a new ticket when an epoch moved but access stays", async () => {
    const seeded = await seedArtifact();
    const session = await sessionFor(seeded.personId);
    const ticket = tickets(await get(`/a/${seeded.artifactId}`, { headers: { cookie: session } })).get(`/a/${seeded.artifactId}`);
    await env.DB.prepare("UPDATE artifacts SET grant_epoch = grant_epoch + 1 WHERE id = ?1").bind(seeded.artifactId).run();
    cache.purge(`a:${seeded.artifactId}`);
    const response = await get(`/a/${seeded.artifactId}`, { headers: { cookie: `${session}; bridge_at=${ticket}` } });
    expect(response.status).toBe(200);
    const fresh = await verify<ArtifactTicket>(env, tickets(response).get(`/a/${seeded.artifactId}`), "art_tkt", nowS());
    expect(fresh?.grantEpoch).toBe(2);
  });

  it("does not accept another reader's or another artifact's ticket", async () => {
    const seeded = await seedArtifact();
    const other = await seedArtifact();
    const owner = await sessionFor(seeded.personId);
    const ticket = tickets(await get(`/a/${seeded.artifactId}`, { headers: { cookie: owner } })).get(`/a/${seeded.artifactId}`);
    const stranger = await sessionFor(await seedPerson());
    expect((await get(`/a/${seeded.artifactId}`, { headers: { cookie: `${stranger}; bridge_at=${ticket}` } })).status).toBe(404);
    expect((await get(`/a/${other.artifactId}`, { headers: { cookie: `${owner}; bridge_at=${ticket}` } })).status).toBe(404);
  });

  it("gates history by role and allow_viewer_history, and hides a deleted version", async () => {
    const seeded = await seedArtifact();
    const old = await seedOldVersion(seeded);
    const viewer = await seedPerson();
    const editor = await seedPerson();
    await grant(seeded.artifactId, viewer, "viewer", seeded.personId);
    await grant(seeded.artifactId, editor, "editor", seeded.personId);
    const asViewer = { headers: { cookie: await sessionFor(viewer) } };
    const asEditor = { headers: { cookie: await sessionFor(editor) } };
    expect((await get(`/a/${seeded.artifactId}/bundle/${seeded.version}.json`, asViewer)).status).toBe(200);
    expect((await get(`/a/${seeded.artifactId}/bundle/${old}.json`, asViewer)).status).toBe(404);
    expect((await get(`/a/${seeded.artifactId}/v/${old}`, asViewer)).status).toBe(404);
    expect((await get(`/a/${seeded.artifactId}/bundle/${old}.json`, asEditor)).status).toBe(200);
    await env.DB.prepare("UPDATE artifacts SET allow_viewer_history = 1 WHERE id = ?1").bind(seeded.artifactId).run();
    expect((await get(`/a/${seeded.artifactId}/bundle/${old}.json`, asViewer)).status).toBe(200);
    const page = await get(`/a/${seeded.artifactId}/v/${old}`, asViewer);
    expect(bootOf(await page.text())).toMatchObject({ version: old, currentVersion: seeded.version });
    await env.DB.prepare("INSERT INTO r2_gc_queue (r2_key, owner_id, kind, not_before_at, created_at) VALUES (?1, ?2, 'version', ?3, ?3)")
      .bind(`artifacts/${seeded.artifactId}/versions/${old}.json`, seeded.ownerId, new Date().toISOString())
      .run();
    expect((await get(`/a/${seeded.artifactId}/bundle/${old}.json`, asEditor)).status).toBe(404);
  });

  it("serves listed images privately with a sandbox", async () => {
    const seeded = await seedArtifact();
    const sha = await seedAsset(seeded, { mime: "image/svg+xml" });
    const unlisted = await seedAsset(seeded, { listed: false });
    const as = { headers: { cookie: await sessionFor(seeded.personId) } };
    const response = await get(`/a/${seeded.artifactId}/assets/${sha}`, as);
    expect(response.status).toBe(200);
    // Like the bundle: nothing a revocation or a sign-out cannot reach.
    expect(response.headers.get("cache-control")).toBe("private, no-store, no-transform");
    const bundle = await get(`/a/${seeded.artifactId}/bundle/${seeded.version}.json`, as);
    expect(bundle.headers.get("cache-control")).toBe(response.headers.get("cache-control"));
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox; frame-ancestors 'none'");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await get(`/a/${seeded.artifactId}/assets/${unlisted}`, as)).status).toBe(404);
  });

  it("shows a viewer without history only the current version's images", async () => {
    const seeded = await seedArtifact();
    const current = await seedAsset(seeded);
    const draftOnly = await seedAsset(seeded, { inBundle: false });
    await seedVersion(seeded, { images: [draftOnly] });
    const viewer = await seedPerson();
    const editor = await seedPerson();
    await grant(seeded.artifactId, viewer, "viewer", seeded.personId);
    await grant(seeded.artifactId, editor, "editor", seeded.personId);
    const asViewer = { headers: { cookie: await sessionFor(viewer) } };
    const asEditor = { headers: { cookie: await sessionFor(editor) } };
    expect((await get(`/a/${seeded.artifactId}/assets/${current}`, asViewer)).status).toBe(200);
    expect((await get(`/a/${seeded.artifactId}/assets/${draftOnly}`, asViewer)).status).toBe(404);
    // History readers may open every recorded version, so its images too.
    expect((await get(`/a/${seeded.artifactId}/assets/${draftOnly}`, asEditor)).status).toBe(200);
    await env.DB.prepare("UPDATE artifacts SET allow_viewer_history = 1 WHERE id = ?1").bind(seeded.artifactId).run();
    cache.purge(`a:${seeded.artifactId}`);
    expect((await get(`/a/${seeded.artifactId}/assets/${draftOnly}`, asViewer)).status).toBe(200);
  });

  it("offers Request access only to a member of the artifact's organization", async () => {
    const seeded = await seedArtifact({ org: true, title: "Org plan" });
    const member = await seedPerson();
    const outsider = await seedPerson();
    await joinOrg(seeded.orgId ?? "", member);
    const memberPage = await (await get(`/a/${seeded.artifactId}`, { headers: { cookie: await sessionFor(member) } })).text();
    expect(bootOf(memberPage)).toEqual({ mode: "no_access", canRequest: true, artifactId: seeded.artifactId });
    expect(memberPage).not.toContain("Org plan");
    const outsiderPage = await (await get(`/a/${seeded.artifactId}`, { headers: { cookie: await sessionFor(outsider) } })).text();
    expect(bootOf(outsiderPage)).toEqual({ mode: "no_access", canRequest: false, artifactId: null });
    // The same answer as for an artifact that does not exist.
    const missing = await (await get("/a/art_000000000000000000000000", { headers: { cookie: await sessionFor(outsider) } })).text();
    expect(bootOf(missing)).toEqual(bootOf(outsiderPage));
  });

  it("keeps the markers to its own binding", async () => {
    const seeded = await seedArtifact();
    const response = await get(`/m/a/${seeded.artifactId}`);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("grantEpoch");
  });
});

/** WorkOS answering one user lookup, as invites and access requests ask. */
function workosUser(personId: string, email: string): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `https://api.workos.com/user_management/users/${personId}`) return Response.json({ id: personId, email, email_verified: true });
    return new Response("unexpected", { status: 500 });
  });
}

describe("invites and the viewer API", () => {
  it("signs in first, asks on GET, and accepts only on a same-origin POST", async () => {
    const seeded = await seedArtifact();
    const reader = await seedPerson();
    const token = `ainv_${"B".repeat(39)}${reader.slice(-4)}`;
    await env.DB.prepare(
      "INSERT INTO artifact_email_invites (id, artifact_id, email_lower, role, token_hash, invited_by, expires_at, created_at) VALUES (?1, ?2, ?3, 'commenter', ?4, ?5, ?6, ?7)",
    )
      .bind(`ainv_${"0".repeat(20)}${reader.slice(-4)}`, seeded.artifactId, "cy@example.org", await tokenHash(token), seeded.personId, new Date(Date.now() + 86_400_000).toISOString(), new Date().toISOString())
      .run();
    const invite = () => env.DB.prepare("SELECT accepted_at FROM artifact_email_invites WHERE artifact_id = ?1").bind(seeded.artifactId).first<{ accepted_at: string | null }>();
    const grantRow = () => env.DB.prepare("SELECT role FROM artifact_grants WHERE artifact_id = ?1 AND principal_id = ?2").bind(seeded.artifactId, reader).first<{ role: string }>();
    const signedOut = await get(`/i/${token}`);
    expect(signedOut.status).toBe(200);
    expect(bootOf(await signedOut.text())).toEqual({ mode: "signed_out", signIn: `/auth/start?next=${encodeURIComponent(`/i/${token}`)}` });
    workosUser(reader, "Cy@example.org");
    const cookie = await sessionFor(reader);
    // A probe or a link preview with the reader's cookies uses nothing up.
    const head = await get(`/i/${token}`, { method: "HEAD", headers: { cookie } });
    expect(head.status).toBe(405);
    expect(head.headers.get("allow")).toBe("GET, POST");
    const asked = await get(`/i/${token}`, { headers: { cookie } });
    expect(asked.status).toBe(200);
    expect(bootOf(await asked.text())).toEqual({ mode: "invite" });
    // Its one form may post back here; every other page keeps forms off.
    expect(asked.headers.get("content-security-policy")).toContain("form-action 'self'");
    expect((await get(`/a/${seeded.artifactId}`, { headers: { cookie: await sessionFor(seeded.personId) } })).headers.get("content-security-policy")).toContain("form-action 'none'");
    expect(await invite()).toEqual({ accepted_at: null });
    expect(await grantRow()).toBeNull();
    // Another site cannot accept for the reader.
    const crossSite = await get(`/i/${token}`, { method: "POST", headers: { cookie, origin: "https://evil.example", "sec-fetch-site": "cross-site" } });
    expect(crossSite.status).toBe(403);
    expect(await invite()).toEqual({ accepted_at: null });
    expect(await grantRow()).toBeNull();
    // The wrong account is refused; the reader's own POST accepts.
    const wrongPerson = await seedPerson();
    vi.restoreAllMocks();
    workosUser(wrongPerson, "someone@example.org");
    const same = { origin: ORIGIN, "sec-fetch-site": "same-origin" };
    expect((await get(`/i/${token}`, { method: "POST", headers: { cookie: await sessionFor(wrongPerson), ...same } })).status).toBe(404);
    vi.restoreAllMocks();
    workosUser(reader, "Cy@example.org");
    const accepted = await get(`/i/${token}`, { method: "POST", headers: { cookie, ...same } });
    expect(accepted.status).toBe(303);
    expect(accepted.headers.get("location")).toBe(`/a/${seeded.artifactId}`);
    expect(await grantRow()).toEqual({ role: "commenter" });
    expect((await invite())?.accepted_at).not.toBeNull();
    const audit = await env.DB.prepare("SELECT actor_device_id FROM audit_events WHERE action = 'artifact.invite_accept' AND target_id = ?1").bind(seeded.artifactId).first<{ actor_device_id: string | null }>();
    expect(audit).toEqual({ actor_device_id: null });
  });

  it("refuses a cross-site write, and files an access request from the same site", async () => {
    const seeded = await seedArtifact({ org: true });
    const member = await seedPerson();
    await joinOrg(seeded.orgId ?? "", member);
    const cookie = await sessionFor(member);
    const path = `/api/a/${seeded.artifactId}/access-requests`;
    const body = JSON.stringify({ role: "viewer", note: "for the review" });
    const attempts: Record<string, string>[] = [{ origin: "https://evil.example", "sec-fetch-site": "cross-site" }, { origin: ORIGIN, "sec-fetch-site": "same-site" }, {}];
    for (const headers of attempts) {
      const refused = await get(path, { method: "POST", body, headers: { cookie, "content-type": "application/json", ...headers } });
      expect(refused.status).toBe(403);
    }
    const upgrade = await get(path, { headers: { cookie, upgrade: "websocket", origin: "https://evil.example" } });
    expect(upgrade.status).toBe(403);
    expect((await get(path, { method: "POST", body, headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" } })).status).toBe(401);
    workosUser(member, `${member}@example.org`);
    const filed = await get(path, { method: "POST", body, headers: { cookie, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" } });
    expect(filed.status).toBe(202);
    expect(await filed.json()).toMatchObject({ request: { role: "viewer", status: "pending" } });
    const outsider = await sessionFor(await seedPerson());
    const notMember = await get(path, { method: "POST", body, headers: { cookie: outsider, origin: ORIGIN, "sec-fetch-site": "same-origin" } });
    expect(notMember.status).toBe(404);
  });
});
