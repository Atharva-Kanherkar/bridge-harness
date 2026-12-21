/**
 * A12 part 4: the pages Worker's usage events. Only paths where this code runs
 * write: a public page built on a cache miss, a private view, a ticket mint
 * after the full check, and a stored report. Checks from
 * `testing/feat-artifacts.md` (A12 part 4 test plan).
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventDataset } from "../../src/artifact-events";
import { markerResponse } from "../src/private";
import { SITEVERIFY } from "../src/report";
import { SESSION_COOKIE, sign, type WebSession } from "../src/tickets";
import { seedArtifact } from "./seed";

interface Point {
  blobs?: string[];
  doubles?: number[];
  indexes?: string[];
}

class FakeDataset implements EventDataset {
  points: Point[] = [];
  writeDataPoint(point: Point): void {
    this.points.push(point);
  }
  names(): string[] {
    return this.points.map((point) => point.blobs?.[1] ?? "");
  }
}

type AeEnv = { ARTIFACTS_AE?: EventDataset; ARTIFACTS_ENV?: string; TURNSTILE_SECRET_KEY?: string };

const ORIGIN = "https://pages.test";
const realFetch = globalThis.fetch;
let dataset: FakeDataset;

beforeEach(() => {
  dataset = new FakeDataset();
  (env as AeEnv).ARTIFACTS_AE = dataset;
  (env as AeEnv).ARTIFACTS_ENV = "test";
  (env as AeEnv).TURNSTILE_SECRET_KEY = "turnstile-secret";
  // The markers as the `SELF` binding serves them (see private-auth.test.ts).
  (env as { SELF?: unknown }).SELF = { fetch: (input: string) => markerResponse(env, new URL(input).pathname.split("/").slice(2)) };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === SITEVERIFY) return new Response(JSON.stringify({ success: true, action: "report", hostname: new URL(ORIGIN).hostname }), { headers: { "content-type": "application/json" } });
    return realFetch(input, init);
  });
});

afterEach(() => {
  (env as AeEnv).ARTIFACTS_AE = undefined;
  (env as AeEnv).ARTIFACTS_ENV = undefined;
  (env as AeEnv).TURNSTILE_SECRET_KEY = undefined;
  delete (env as { SELF?: unknown }).SELF;
  vi.restoreAllMocks();
});

const get = (path: string, init: RequestInit = {}) => exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
const nowS = () => Math.floor(Date.now() / 1000);

async function sessionFor(personId: string): Promise<string> {
  const session: WebSession = { typ: "web_sess", personId, sid: `session_${personId.slice(-6)}`, email: `${personId}@example.org`, emailVerified: true, iat: nowS(), exp: nowS() + 3600 };
  return `${SESSION_COOKIE}=${await sign(env, session)}`;
}

describe("pages events", () => {
  it("records a public page built on a miss, with its owner and bytes", async () => {
    const seeded = await seedArtifact();
    const response = await get(`/p/${seeded.token}`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(dataset.points).toEqual([
      { blobs: ["test", "public_cache_miss", seeded.ownerId, "none", "2xx"], doubles: [1, html.length, 0, 0], indexes: [seeded.ownerId] },
    ]);
  });

  it("writes nothing for a junk query hop or an unknown link", async () => {
    const seeded = await seedArtifact();
    expect((await get(`/p/${seeded.token}?utm_source=x`)).status).toBe(301);
    expect((await get(`/p/${"A".repeat(32)}`)).status).toBe(404);
    expect(dataset.points).toEqual([]);
  });

  it("records a ticket mint on the first private view and only the view after it", async () => {
    const seeded = await seedArtifact();
    const cookie = await sessionFor(seeded.personId);
    const first = await get(`/a/${seeded.artifactId}`, { headers: { cookie } });
    expect(first.status).toBe(200);
    expect(dataset.names()).toEqual(["private_ticket_mint", "private_view"]);
    const ticket = first.headers.getSetCookie().find((c) => c.startsWith("bridge_at=") && c.includes(`Path=/a/${seeded.artifactId}`))?.split(";")[0] ?? "";
    expect(ticket).not.toBe("");
    dataset.points = [];
    expect((await get(`/a/${seeded.artifactId}`, { headers: { cookie: `${cookie}; ${ticket}` } })).status).toBe(200);
    expect(dataset.names()).toEqual(["private_view"]);
    expect(dataset.points[0]?.blobs).toEqual(["test", "private_view", "-", "none", "2xx"]);
  });

  it("records a stored report once, not its duplicate", async () => {
    const seeded = await seedArtifact();
    const send = () =>
      exports.default.fetch(
        new Request(`${ORIGIN}/p/${seeded.token}/report`, {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.9", "sec-fetch-site": "same-origin", origin: ORIGIN },
          body: JSON.stringify({ reason: "phishing", detail: "", turnstile: "tok" }),
        }),
      );
    expect((await send()).status).toBe(202);
    expect((await send()).status).toBe(202);
    expect(dataset.points).toEqual([{ blobs: ["test", "report_submit", seeded.ownerId, "none", "2xx"], doubles: [1, 0, 0, 0], indexes: [seeded.ownerId] }]);
  });
});
