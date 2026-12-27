/** A12 part 2: per-IP limits on bridge-pages, which only run when the cache missed. */
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { markerResponse } from "../src/private";
import { sign, SESSION_COOKIE, type WebSession } from "../src/tickets";
import { seedArtifact, seedPerson } from "./seed";

const get = (path: string, ip = "203.0.113.7") => exports.default.fetch(new Request(`https://pages.test${path}`, { headers: { "cf-connecting-ip": ip } }));

afterEach(() => vi.restoreAllMocks());

async function expectLimited(response: Response) {
  expect(response.status).toBe(429);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("retry-after")).toBe("60");
  expect(await response.json()).toEqual({ error: "rate_limited", retry_after_s: 60 });
}

describe("public misses", () => {
  it("answers 429, never cached, past the per-IP limit, keyed by IP", async () => {
    const seeded = await seedArtifact({ title: "Plan", summary: "s" });
    const spy = vi.spyOn(env.RL_PUBLIC_MISS as RateLimit, "limit").mockResolvedValue({ success: false });
    await expectLimited(await get(`/p/${seeded.token}`));
    await expectLimited(await get(`/p/${"x".repeat(43)}`));
    expect(spy).toHaveBeenCalledWith({ key: "ip:203.0.113.7" });
  });

  it("serves normally under the limit", async () => {
    const seeded = await seedArtifact({ title: "Plan", summary: "s" });
    const spy = vi.spyOn(env.RL_PUBLIC_MISS as RateLimit, "limit");
    expect((await get(`/p/${seeded.token}`)).status).toBe(200);
    expect(spy).toHaveBeenCalledOnce();
  });

  it("leaves health and the viewer's files alone", async () => {
    const spy = vi.spyOn(env.RL_PUBLIC_MISS as RateLimit, "limit").mockResolvedValue({ success: false });
    expect((await get("/health")).status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
  });

  it("never refuses a signed-out /a/ page past the limit, and tells it nothing", async () => {
    const seeded = await seedArtifact({ title: "Launch plan" });
    vi.spyOn(env.RL_PUBLIC_MISS as RateLimit, "limit").mockResolvedValue({ success: false });
    const response = await get(`/a/${seeded.artifactId}`);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("Launch plan");
  });
});

describe("sign-in", () => {
  it("limits /auth/* per IP and keys IPv6 by its /64", async () => {
    const spy = vi.spyOn(env.RL_AUTH as RateLimit, "limit").mockResolvedValue({ success: false });
    await expectLimited(await get("/auth/start?return_to=%2F", "2001:db8:1:2::9"));
    await expectLimited(await get("/auth/callback?code=x&state=y", "2001:db8:1:2::9"));
    expect(spy).toHaveBeenCalledWith({ key: "ip6:2001:db8:1:2" });
  });

  it("never refuses signing out, and leaves unknown /auth paths unmetered", async () => {
    const spy = vi.spyOn(env.RL_AUTH as RateLimit, "limit").mockResolvedValue({ success: false });
    const out = await exports.default.fetch(new Request("https://pages.test/auth/logout", { method: "POST", headers: { origin: "https://pages.test", "sec-fetch-site": "same-origin" }, redirect: "manual" }));
    expect(out.status).not.toBe(429);
    expect((await get("/auth/nope")).status).not.toBe(429);
    expect(spy).not.toHaveBeenCalled();
  });
});

const ORIGIN = "https://pages.test";

async function sessionFor(personId: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const session: WebSession = { typ: "web_sess", personId, sid: `session_${personId.slice(-6)}`, email: `${personId}@example.org`, emailVerified: true, iat: now, exp: now + 3600 };
  return `${SESSION_COOKIE}=${await sign(env, session)}`;
}

describe("invites and access requests from the web", () => {
  it("limits access requests and invite accepts per person", async () => {
    const seeded = await seedArtifact({ org: true });
    const person = await seedPerson();
    const cookie = await sessionFor(person);
    const spy = vi.spyOn(env.RL_INVITE as RateLimit, "limit").mockResolvedValue({ success: false });
    const headers = { cookie, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" };
    const asked = await exports.default.fetch(new Request(`${ORIGIN}/api/a/${seeded.artifactId}/access-requests`, { method: "POST", headers, body: JSON.stringify({ role: "viewer" }) }));
    expect(asked.status).toBe(429);
    expect(asked.headers.get("retry-after")).toBe("60");
    expect(await asked.json()).toEqual({ error: "rate_limited", retry_after_s: 60 });
    const accepted = await exports.default.fetch(new Request(`${ORIGIN}/i/ainv_${"x".repeat(43)}`, { method: "POST", headers, redirect: "manual" }));
    expect(accepted.status).toBe(429);
    expect(spy.mock.calls.map(([options]) => options.key)).toEqual([`person:${person}`, `person:${person}`]);
  });
});

describe("private gate", () => {
  it("meters the primary recheck per person and answers 429", async () => {
    const seeded = await seedArtifact({ org: true });
    const person = await seedPerson();
    const spy = vi.spyOn(env.RL_TOKEN_MINT as RateLimit, "limit").mockResolvedValue({ success: false });
    const response = await exports.default.fetch(new Request(`${ORIGIN}/a/${seeded.artifactId}`, { headers: { cookie: await sessionFor(person) }, redirect: "manual" }));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(spy).toHaveBeenCalledWith({ key: `person:${person}` });
  });
});

const withCookie = (path: string, cookie: string) => exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", headers: { cookie, "cf-connecting-ip": "203.0.113.9" } }));

describe("private rechecks", () => {
  afterEach(() => {
    delete (env as { SELF?: unknown }).SELF;
  });

  it("answers 429 on a page and a data route when the full check is past the per-person limit", async () => {
    const seeded = await seedArtifact();
    const cookie = await sessionFor(seeded.personId);
    const spy = vi.spyOn(env.RL_TOKEN_MINT as RateLimit, "limit").mockResolvedValue({ success: false });
    await expectLimited(await withCookie(`/a/${seeded.artifactId}`, cookie));
    await expectLimited(await withCookie(`/a/${seeded.artifactId}/pointer`, cookie));
    expect(spy).toHaveBeenCalledWith({ key: `person:${seeded.personId}` });
  });

  it("never asks the limiter while the reader's ticket holds", async () => {
    const seeded = await seedArtifact();
    // The markers as the `SELF` binding serves them (see private-auth.test.ts).
    (env as { SELF?: unknown }).SELF = { fetch: (input: string) => markerResponse(env, new URL(input).pathname.split("/").slice(2)) };
    const cookie = await sessionFor(seeded.personId);
    const first = await withCookie(`/a/${seeded.artifactId}/pointer`, cookie);
    expect(first.status).toBe(200);
    const ticket = first.headers.getSetCookie().find((c) => c.startsWith("bridge_at=") && c.includes(`Path=/a/${seeded.artifactId}`))?.split(";")[0] ?? "";
    expect(ticket).not.toBe("");
    const spy = vi.spyOn(env.RL_TOKEN_MINT as RateLimit, "limit").mockResolvedValue({ success: false });
    for (let i = 0; i < 3; i += 1) expect((await withCookie(`/a/${seeded.artifactId}/pointer`, `${cookie}; ${ticket}`)).status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
  });
});
