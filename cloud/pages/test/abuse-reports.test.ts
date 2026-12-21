/**
 * A12 part 3: abuse reports on public pages. Turnstile checked server-side,
 * one report per artifact and IP hash per 24 h, the raw IP never stored, and
 * the same 202 whether or not the link opens.
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportLimitKey, SITEVERIFY } from "../src/report";
import { seedArtifact } from "./seed";

const ORIGIN = "https://pages.test";
const realFetch = globalThis.fetch;
let verdict: boolean;
let verified: FormData[];
let answer: () => Response | Promise<Response>;

beforeEach(() => {
  verdict = true;
  verified = [];
  answer = () => new Response(JSON.stringify({ success: verdict, action: "report", hostname: "pages.test" }), { headers: { "content-type": "application/json" } });
  (env as { TURNSTILE_SECRET_KEY?: string }).TURNSTILE_SECRET_KEY = "turnstile-secret";
  (env as { TURNSTILE_SITE_KEY?: string }).TURNSTILE_SITE_KEY = "site-key-1";
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === SITEVERIFY) {
      verified.push(init?.body as FormData);
      return answer();
    }
    return realFetch(input, init);
  });
});

afterEach(() => vi.restoreAllMocks());

function report(token: string, body: unknown, { ip = "198.51.100.7", origin = ORIGIN }: { ip?: string; origin?: string | null } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", "cf-connecting-ip": ip, "sec-fetch-site": "same-origin" };
  if (origin) headers.origin = origin;
  return exports.default.fetch(new Request(`${ORIGIN}/p/${token}/report`, { method: "POST", headers, body: JSON.stringify(body) }));
}

const good = { reason: "phishing", detail: "asks for a bank login", turnstile: "tok" };

const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function reports(artifactId: string) {
  return (await env.DB.prepare("SELECT * FROM artifact_reports WHERE artifact_id = ?1").bind(artifactId).all<Record<string, unknown>>()).results;
}

describe("submitting", () => {
  it("stores one report with a hashed IP, and an anonymous audit row", async () => {
    const seeded = await seedArtifact();
    const response = await report(seeded.token, good);
    expect(response.status).toBe(202);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const rows = await reports(seeded.artifactId);
    expect(rows).toHaveLength(1);
    const row = rows[0] as Record<string, unknown>;
    expect(row).toMatchObject({ reason: "phishing", detail: "asks for a bank login", status: "open", org_id: null });
    expect(row.id).toMatch(/^arep_[A-Za-z0-9]{24}$/);
    expect(row.reporter_ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(rows)).not.toContain("198.51.100.7");
    const audit = await env.DB.prepare("SELECT * FROM audit_events WHERE action = 'artifact.report' AND target_id = ?1").bind(seeded.artifactId).all<Record<string, unknown>>();
    expect(audit.results).toHaveLength(1);
    expect(audit.results[0]?.actor_person_id).toBeNull();
    expect(JSON.parse(String(audit.results[0]?.detail))).toMatchObject({ actor_kind: "anonymous", reason: "phishing" });
    expect(JSON.stringify(audit.results)).not.toContain("198.51.100.7");
    expect(verified[0]?.get("secret")).toBe("turnstile-secret");
    expect(verified[0]?.get("response")).toBe("tok");
  });

  it("strips control characters from the note, keeping its lines", async () => {
    const seeded = await seedArtifact();
    expect((await report(seeded.token, { ...good, detail: "line one\n\u001b[2K\u001b]52;c;eA==\u0007fake\u009b line" })).status).toBe(202);
    expect((await reports(seeded.artifactId))[0]?.detail).toBe("line one\n[2K]52;c;eA==fake line");
  });

  it("keeps one report per IP per artifact within a day, and counts another IP", async () => {
    const seeded = await seedArtifact();
    await Promise.all([report(seeded.token, good), report(seeded.token, good), report(seeded.token, { ...good, reason: "malware" })]);
    expect(await reports(seeded.artifactId)).toHaveLength(1);
    expect((await report(seeded.token, good, { ip: "203.0.113.50" })).status).toBe(202);
    expect(await reports(seeded.artifactId)).toHaveLength(2);
    await env.DB.prepare("UPDATE artifact_reports SET created_at = '2000-01-01T00:00:00.000Z' WHERE artifact_id = ?1").bind(seeded.artifactId).run();
    expect((await report(seeded.token, good)).status).toBe(202);
    expect(await reports(seeded.artifactId)).toHaveLength(3);
  });

  it("dedupes two addresses in one IPv6 /64", async () => {
    const seeded = await seedArtifact();
    expect((await report(seeded.token, good, { ip: "2001:db8:1:2::1" })).status).toBe(202);
    expect((await report(seeded.token, good, { ip: "2001:db8:1:2:abcd:ef01:2345:6789" })).status).toBe(202);
    expect(await reports(seeded.artifactId)).toHaveLength(1);
    expect((await report(seeded.token, good, { ip: "2001:db8:1:3::1" })).status).toBe(202);
    expect(await reports(seeded.artifactId)).toHaveLength(2);
  });

  it("answers the same 202 for an unknown token, a link turned off and a page taken down, and stores nothing", async () => {
    const off = await seedArtifact({ link: false });
    const down = await seedArtifact();
    await env.DB.prepare("UPDATE artifacts SET takedown_at = '2026-01-01T00:00:00.000Z' WHERE id = ?1").bind(down.artifactId).run();
    for (const token of [`pub_${"Z".repeat(43)}`, off.token, down.token, "not-a-token"]) {
      const response = await report(token, good);
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ ok: true });
    }
    expect(await reports(off.artifactId)).toHaveLength(0);
    expect(await reports(down.artifactId)).toHaveLength(0);
  });

  it("keeps the organization on an org artifact's report", async () => {
    const seeded = await seedArtifact({ org: true, policy: { artifacts: "on", artifact_audiences: ["people", "public_link"] } });
    expect((await report(seeded.token, good)).status).toBe(202);
    expect((await reports(seeded.artifactId))[0]?.org_id).toBe(seeded.orgId);
  });

  it("refuses a failed check, a missing secret, another site and bad input, storing nothing", async () => {
    const seeded = await seedArtifact();
    verdict = false;
    const failed = await report(seeded.token, good);
    expect(failed.status).toBe(403);
    expect(await failed.json()).toEqual({ error: "turnstile_failed" });
    verdict = true;
    (env as { TURNSTILE_SECRET_KEY?: string }).TURNSTILE_SECRET_KEY = undefined;
    expect((await report(seeded.token, good)).status).toBe(503);
    (env as { TURNSTILE_SECRET_KEY?: string }).TURNSTILE_SECRET_KEY = "turnstile-secret";
    expect((await report(seeded.token, good, { origin: "https://evil.test" })).status).toBe(403);
    expect((await report(seeded.token, good, { origin: null })).status).toBe(403);
    expect((await report(seeded.token, { ...good, reason: "spam" })).status).toBe(400);
    expect((await report(seeded.token, { ...good, detail: "x".repeat(1_001) })).status).toBe(400);
    expect((await report(seeded.token, { reason: "other" })).status).toBe(400);
    expect(await reports(seeded.artifactId)).toHaveLength(0);
  });

  it("caps the body while reading it, whatever the length header says", async () => {
    const seeded = await seedArtifact();
    const big = new TextEncoder().encode(JSON.stringify({ ...good, detail: "x".repeat(20_000) }));
    const headers = { "content-type": "application/json", "cf-connecting-ip": "198.51.100.7", "sec-fetch-site": "same-origin", origin: ORIGIN };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < big.length; at += 1_024) controller.enqueue(big.slice(at, at + 1_024));
        controller.close();
      },
    });
    const chunked = await exports.default.fetch(new Request(`${ORIGIN}/p/${seeded.token}/report`, { method: "POST", headers, body: stream }));
    expect(chunked.status).toBe(413);
    expect(verified).toHaveLength(0);
    const notJson = await exports.default.fetch(
      new Request(`${ORIGIN}/p/${seeded.token}/report`, { method: "POST", headers: { ...headers, "content-type": "text/plain" }, body: JSON.stringify(good) }),
    );
    expect(notJson.status).toBe(415);
    expect(await reports(seeded.artifactId)).toHaveLength(0);
  });

  it("refuses another action or hostname, and answers 503 when siteverify is down", async () => {
    const seeded = await seedArtifact();
    answer = json({ success: true, action: "login", hostname: "pages.test" });
    expect((await report(seeded.token, good)).status).toBe(403);
    answer = json({ success: true, action: "report", hostname: "evil.test" });
    expect((await report(seeded.token, good, { ip: "203.0.113.1" })).status).toBe(403);
    answer = json({ success: true, action: "report", hostname: "example.com" });
    expect((await report(seeded.token, good, { ip: "203.0.113.2" })).status).toBe(403);
    answer = json({ error: "busy" }, 500);
    const down = await report(seeded.token, good, { ip: "203.0.113.3" });
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ error: "turnstile_unavailable" });
    answer = () => Promise.reject(new TypeError("network"));
    expect((await report(seeded.token, good, { ip: "203.0.113.4" })).status).toBe(503);
    expect(await reports(seeded.artifactId)).toHaveLength(0);
  });

  it("takes Cloudflare's own test answer only with a test secret", async () => {
    const seeded = await seedArtifact();
    // Cloudflare's documented test answer: example.com and no action.
    answer = json({ success: true, challenge_ts: "2022-02-28T15:14:30.096Z", hostname: "example.com", "error-codes": [] });
    expect((await report(seeded.token, good)).status).toBe(403);
    (env as { TURNSTILE_SECRET_KEY?: string }).TURNSTILE_SECRET_KEY = "1x0000000000000000000000000000000AA";
    expect((await report(seeded.token, good)).status).toBe(202);
    expect(await reports(seeded.artifactId)).toHaveLength(1);
    answer = json({ success: true, hostname: "example.com", action: "login" });
    expect((await report(seeded.token, good, { ip: "203.0.113.9" })).status).toBe(403);
  });

  it("answers 503 for a null body and for Cloudflare's 429", async () => {
    const seeded = await seedArtifact();
    answer = json(null);
    expect((await report(seeded.token, good)).status).toBe(503);
    answer = json({ "error-codes": ["rate-limited"] }, 429);
    expect((await report(seeded.token, good, { ip: "203.0.113.5" })).status).toBe(503);
    expect(await reports(seeded.artifactId)).toHaveLength(0);
  });

  it("answers 429 when the per-IP report limit refuses", async () => {
    const seeded = await seedArtifact();
    const spy = vi.spyOn(env.RL_REPORT as RateLimit, "limit").mockResolvedValue({ success: false });
    const response = await report(seeded.token, good);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    const key = await reportLimitKey(new Request(ORIGIN, { headers: { "cf-connecting-ip": "198.51.100.7" } }), seeded.token);
    expect(key).toMatch(/^ip:198\.51\.100\.7:tok:[0-9a-f]{16}$/);
    expect(spy).toHaveBeenCalledWith({ key });
    expect(await reports(seeded.artifactId)).toHaveLength(0);
  });

  it("limits a dead token exactly like a live one, before siteverify is called", async () => {
    const live = await seedArtifact();
    const spy = vi.spyOn(env.RL_REPORT as RateLimit, "limit").mockResolvedValue({ success: false });
    for (const token of [live.token, `pub_${"Z".repeat(43)}`, "not-a-token"]) {
      const response = await report(token, good);
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error: "rate_limited", retry_after_s: 60 });
    }
    expect(spy).toHaveBeenCalledTimes(3);
    expect(verified).toHaveLength(0);
  });
});

describe("the report page", () => {
  it("serves the form uncached with the Turnstile host allowed, and the reading page keeps its CSP", async () => {
    const seeded = await seedArtifact({ title: "Launch plan" });
    const response = await exports.default.fetch(new Request(`${ORIGIN}/p/${seeded.token}/report`));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store, no-transform");
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("script-src 'self' https://challenges.cloudflare.com");
    expect(csp).toContain("frame-src https://challenges.cloudflare.com");
    expect(csp).toContain("frame-ancestors 'none'");
    const html = await response.text();
    const boot = JSON.parse(html.match(/id="bridge-boot">(.*?)<\/script>/)?.[1] ?? "null");
    expect(boot).toEqual({ mode: "report", title: "Launch plan", siteKey: "site-key-1" });
    const reading = await exports.default.fetch(new Request(`${ORIGIN}/p/${seeded.token}`));
    expect(reading.headers.get("content-security-policy")).not.toContain("challenges.cloudflare.com");
  });

  it("hands out no site key while the secret is unset", async () => {
    const seeded = await seedArtifact();
    (env as { TURNSTILE_SECRET_KEY?: string }).TURNSTILE_SECRET_KEY = undefined;
    const html = await (await exports.default.fetch(new Request(`${ORIGIN}/p/${seeded.token}/report`))).text();
    expect(JSON.parse(html.match(/id="bridge-boot">(.*?)<\/script>/)?.[1] ?? "null")).toMatchObject({ mode: "report", siteKey: null });
  });

  it("trims the settings: a padded site key boots clean, and a blank salt falls through to the ticket key", async () => {
    const seeded = await seedArtifact();
    const target = env as { TURNSTILE_SITE_KEY?: string; REPORT_IP_SALT?: string };
    target.TURNSTILE_SITE_KEY = "site-key-1\n";
    target.REPORT_IP_SALT = "\n";
    try {
      const html = await (await exports.default.fetch(new Request(`${ORIGIN}/p/${seeded.token}/report`))).text();
      expect(JSON.parse(html.match(/id="bridge-boot">(.*?)<\/script>/)?.[1] ?? "null")).toMatchObject({ siteKey: "site-key-1" });
      expect((await report(seeded.token, good)).status).toBe(202);
      expect(await reports(seeded.artifactId)).toHaveLength(1);
    } finally {
      target.REPORT_IP_SALT = undefined;
    }
  });

  it("answers the uniform 404 when the link does not open", async () => {
    const off = await seedArtifact({ link: false });
    const response = await exports.default.fetch(new Request(`${ORIGIN}/p/${off.token}/report`));
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Not found");
  });
});
