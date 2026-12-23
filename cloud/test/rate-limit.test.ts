/**
 * A12 part 2: edge rate limits. Staging and production declare every limit
 * with a 10 or 60 second period and the numbers in `src/rate-limit.ts`; API
 * buckets key on the person, owner or artifact; a refusal is a `429` with
 * `Retry-After` and `retry_after_s`.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ipKey, RATE_LIMITS } from "../src/rate-limit";
import CLOUD_CONFIG from "../wrangler.jsonc?raw";
import PAGES_CONFIG from "../pages/wrangler.jsonc?raw";
import { call, callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { orgFixture } from "./org-fixture";
import { newPageId, Page, pushPage, wireUpdate } from "./pages-fixture";

let key: SigningKey;
const fixture = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("rate-limit-key");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
});

afterEach(() => vi.restoreAllMocks());

/** JSONC to JSON: drops `//` comments outside strings and trailing commas. */
function parseJsonc(text: string): Record<string, unknown> {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i] as string;
    if (inString) {
      out += char;
      if (char === "\\") out += text[++i] ?? "";
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      out += char;
    } else if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else out += char;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1")) as Record<string, unknown>;
}

interface Limit {
  name: string;
  namespace_id: string;
  simple: { limit: number; period: number };
}

const WORKERS = [
  { label: "bridge-cloud", config: parseJsonc(CLOUD_CONFIG), names: ["RL_PRESIGN", "RL_PUBLISH", "RL_INVITE", "RL_TOKEN_MINT", "RL_THEMES"] },
  { label: "bridge-pages", config: parseJsonc(PAGES_CONFIG), names: ["RL_AUTH", "RL_PUBLIC_MISS", "RL_INVITE", "RL_TOKEN_MINT", "RL_REPORT"] },
] as const;

const at = (ip: string) => ipKey(new Request("https://x.test", { headers: { "cf-connecting-ip": ip } }));
const refuse = (binding: RateLimit | undefined) => vi.spyOn(binding as RateLimit, "limit").mockResolvedValue({ success: false });

/** A published-to artifact `who` owns. */
async function artifactOf(who: Awaited<ReturnType<typeof fixture.person>>): Promise<string> {
  const pageId = newPageId();
  expect((await pushPage(who, pageId, who.ownerId, [await wireUpdate(new Page().type("# Plan"))])).status).toBe(200);
  const made = await callJson<{ artifact: { id: string } }>(`/v1/pages/${pageId}/artifact`, { method: "POST", token: who.token, device: who.device });
  expect(made.status).toBe(201);
  return made.body.artifact.id;
}

async function expectLimited(response: Response) {
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("60");
  expect(await response.json()).toEqual({ error: "rate_limited", retry_after_s: 60 });
}

describe("config", () => {
  it("declares every limit per environment with the numbers in src/rate-limit.ts and a 10 or 60 s period", () => {
    for (const worker of WORKERS) {
      const envs = worker.config.env as Record<string, { ratelimits?: Limit[] }>;
      for (const name of ["staging", "production"]) {
        const limits = envs[name]?.ratelimits ?? [];
        expect(limits.map((limit) => limit.name).toSorted(), `${worker.label} ${name}`).toEqual([...worker.names].toSorted());
        for (const limit of limits) {
          expect([10, 60]).toContain(limit.simple.period);
          expect(limit.simple, `${worker.label} ${name} ${limit.name}`).toEqual(RATE_LIMITS[limit.name as keyof typeof RATE_LIMITS]);
        }
      }
      const local = (worker.config.ratelimits as Limit[]).map((limit) => limit.name).toSorted();
      expect(local).toEqual([...worker.names].toSorted());
    }
  });

  it("gives every binding in every environment its own namespace", () => {
    const ids = WORKERS.flatMap((worker) => [
      ...(worker.config.ratelimits as Limit[]),
      ...Object.values(worker.config.env as Record<string, { ratelimits?: Limit[] }>).flatMap((e) => e.ratelimits ?? []),
    ]).map((limit) => limit.namespace_id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("keys", () => {
  it("buckets IPv4 whole and IPv6 by its /64", () => {
    expect(at("203.0.113.9")).toBe("ip:203.0.113.9");
    expect(at("2001:DB8:aa:bb:1:2:3:4")).toBe("ip6:2001:db8:aa:bb");
    expect(at("2001:db8::1")).toBe("ip6:2001:db8:0:0");
    expect(at("2001:db8::2")).toBe(at("2001:db8::1"));
    // `::` inside the prefix: the real /64, one bucket per network.
    expect(at("2001::1:a:b:c:d")).toBe("ip6:2001:0:0:1");
    expect(at("2001::1:a:b:c:d")).toBe(at("2001:0:0:1::1"));
    expect(at("2001::1:a:b:c:d")).not.toBe(at("2001::2:a:b:c:d"));
    expect(at("2001:0db8::1")).toBe(at("2001:db8::1"));
    expect(at("::1")).toBe("ip6:0:0:0:0");
    expect(ipKey(new Request("https://x.test"))).toBe("ip:none");
  });
});

describe("routes", () => {
  it("limits a publish per artifact, only after the caller may publish there", async () => {
    const alice = await fixture.person("alice");
    const id = await artifactOf(alice);
    const spy = refuse(env.RL_PUBLISH);
    // A stranger who knows the id gets 404 and never spends its budget.
    const bob = await fixture.person("bob");
    expect((await call(`/v1/artifacts/${id}/versions/${"0".repeat(64)}`, { method: "PUT", token: bob.token, device: bob.device, body: {} })).status).toBe(404);
    expect(spy).not.toHaveBeenCalled();
    await expectLimited(await call(`/v1/artifacts/${id}/versions/${"0".repeat(64)}`, { method: "PUT", token: alice.token, device: alice.device, body: {} }));
    expect(spy).toHaveBeenCalledWith({ key: `art:${id}` });
  });

  it("limits invites, access requests and page token mints per person", async () => {
    const alice = await fixture.person("alice");
    const invite = refuse(env.RL_INVITE);
    const id = "art_" + "b".repeat(24);
    await expectLimited(await call(`/v1/artifacts/${id}/invites`, { method: "POST", token: alice.token, device: alice.device, body: {} }));
    await expectLimited(await call(`/v1/artifacts/${id}/access-requests`, { method: "POST", token: alice.token, device: alice.device, body: {} }));
    await expectLimited(await call("/v1/artifact-invites/accept", { method: "POST", token: alice.token, device: alice.device, body: {} }));
    expect(invite.mock.calls.map(([options]) => options.key)).toEqual([`person:${alice.sub}`, `person:${alice.sub}`, `person:${alice.sub}`]);
    const mint = refuse(env.RL_TOKEN_MINT);
    await expectLimited(await call(`/v1/pages/${newPageId()}/tokens`, { method: "POST", token: alice.token, device: alice.device, body: {} }));
    expect(mint).toHaveBeenCalledWith({ key: `person:${alice.sub}` });
  });

  it("limits invites sent through /share, and never a share change without invites", async () => {
    const alice = await fixture.person("alice");
    const id = await artifactOf(alice);
    const spy = refuse(env.RL_INVITE);
    const share = (body: unknown) => call(`/v1/artifacts/${id}/share`, { method: "POST", token: alice.token, device: alice.device, body });
    await expectLimited(await share({ invites: [{ email: "guest@example.com", role: "viewer" }] }));
    expect(spy).toHaveBeenCalledWith({ key: `person:${alice.sub}` });
    spy.mockClear();
    expect((await share({ public_link_role: null })).status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
  });

  it("limits presign per owner, after access is checked", async () => {
    const alice = await fixture.person("alice");
    const pageId = newPageId();
    expect((await pushPage(alice, pageId, alice.ownerId, [await wireUpdate(new Page().type("hi"))])).status).toBe(200);
    const spy = refuse(env.RL_PRESIGN);
    const body = { sha256: "c".repeat(64), mime: "image/png", size_bytes: 10 };
    await expectLimited(await call(`/v1/pages/${pageId}/assets:presign`, { method: "POST", token: alice.token, device: alice.device, body }));
    expect(spy).toHaveBeenCalledWith({ key: `owner:${alice.ownerId}` });
    // Someone with no access to the page never reaches the limiter.
    const bob = await fixture.person("bob");
    spy.mockClear();
    expect((await call(`/v1/pages/${pageId}/assets:presign`, { method: "POST", token: bob.token, device: bob.device, body })).status).toBe(404);
    expect(spy).not.toHaveBeenCalled();
  });

  it("never limits a presign for an image already stored, so republishing known images passes", async () => {
    const alice = await fixture.person("alice");
    const pageId = newPageId();
    expect((await pushPage(alice, pageId, alice.ownerId, [await wireUpdate(new Page().type("hi"))])).status).toBe(200);
    const sha256 = "e".repeat(64);
    await env.DB.prepare(
      "INSERT INTO owner_assets (owner_id, sha256, mime, size_bytes, status, uploaded_by, created_at) VALUES (?1, ?2, 'image/png', 10, 'committed', ?3, ?4)",
    )
      .bind(alice.ownerId, sha256, alice.sub, new Date().toISOString())
      .run();
    const spy = refuse(env.RL_PRESIGN);
    const answer = await call(`/v1/pages/${pageId}/assets:presign`, { method: "POST", token: alice.token, device: alice.device, body: { sha256, mime: "image/png", size_bytes: 10 } });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ status: "exists" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("lets calls through under the limit", async () => {
    const alice = await fixture.person("alice");
    const id = await artifactOf(alice);
    const spy = vi.spyOn(env.RL_PUBLISH as RateLimit, "limit");
    const response = await call(`/v1/artifacts/${id}/versions/${"0".repeat(64)}`, { method: "PUT", token: alice.token, device: alice.device, body: {} });
    expect(response.status).not.toBe(429);
    expect(spy).toHaveBeenCalledOnce();
  });
});
