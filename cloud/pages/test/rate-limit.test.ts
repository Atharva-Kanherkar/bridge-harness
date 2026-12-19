/** A12 part 2: per-IP limits on bridge-pages, which only run when the cache missed. */
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { seedArtifact } from "./seed";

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

  it("leaves private pages, health and the viewer's files alone", async () => {
    const spy = vi.spyOn(env.RL_PUBLIC_MISS as RateLimit, "limit").mockResolvedValue({ success: false });
    expect((await get("/health")).status).toBe(200);
    expect((await get(`/a/art_${"a".repeat(24)}`)).status).not.toBe(429);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("sign-in", () => {
  it("limits /auth/* per IP and keys IPv6 by its /64", async () => {
    const spy = vi.spyOn(env.RL_AUTH as RateLimit, "limit").mockResolvedValue({ success: false });
    await expectLimited(await get("/auth/start?return_to=%2F", "2001:db8:1:2::9"));
    await expectLimited(await get("/auth/callback?code=x&state=y", "2001:db8:1:2::9"));
    expect(spy).toHaveBeenCalledWith({ key: "ip6:2001:db8:1:2" });
  });
});
