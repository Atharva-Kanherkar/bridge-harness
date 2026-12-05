/**
 * Slice O4: the admin console's hosting. The Worker serves the console's files
 * on its own origin with strict headers, never serves the API there or the
 * console on the API's origin, and lets the console's origin, and no other,
 * call the authenticated API from a browser.
 */
import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyCaller } from "../src/auth";
import { workosApiBase } from "../src/workos-base";
import { CLIENT_ID, FakeWorkOS, makeKey, mintToken, signIn, type SigningKey } from "./helpers";

const CONSOLE = "https://admin.test";
const API = "https://cloud.test";

let key: SigningKey;
let unique = 0;
const next = (prefix: string) => `${prefix}_${(unique += 1).toString().padStart(4, "0")}`;

function fetchAt(url: string, init: RequestInit = {}) {
  return exports.default.fetch(new Request(url, init));
}

function preflightFrom(origin: string, path = "/v1/me", method = "GET") {
  return fetchAt(`${API}${path}`, {
    method: "OPTIONS",
    headers: { origin, "access-control-request-method": method, "access-control-request-headers": "authorization" },
  });
}

beforeAll(async () => {
  key = await makeKey("kid-admin-console");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish(CLIENT_ID, key);
  workos.install();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("console hostname", () => {
  it("serves the app on every page path with strict headers and its config", async () => {
    for (const path of ["/", "/teams", "/org_123/audit"]) {
      const response = await fetchAt(`${CONSOLE}${path}`);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-type")).toMatch(/^text\/html/);
      const csp = response.headers.get("content-security-policy") ?? "";
      expect(csp).toBe(
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; " +
          `connect-src ${API} https://api.workos.com; base-uri 'none'; form-action 'none'; ` +
          "frame-ancestors 'none'; manifest-src 'self'",
      );
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin");
      expect(response.headers.get("permissions-policy")).toBe("camera=(), microphone=(), geolocation=()");
      expect(response.headers.get("strict-transport-security")).toBe("max-age=31536000");
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
      const html = await response.text();
      const content = /<meta name="bridge-console" content="([^"]*)"/.exec(html)?.[1] ?? "";
      expect(JSON.parse(content.replaceAll("&quot;", '"'))).toEqual({
        api: API,
        client_id: CLIENT_ID,
        workos: "https://api.workos.com",
      });
    }
  });

  it("serves the console's own scripts with the same headers", async () => {
    const response = await fetchAt(`${CONSOLE}/assets/app.js`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("console");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("answers only GET and HEAD", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const response = await fetchAt(`${CONSOLE}/`, { method });
      expect(response.status, method).toBe(405);
      expect(response.headers.get("allow")).toBe("GET, HEAD");
      expect(response.headers.get("content-security-policy")).not.toBeNull();
    }
    expect((await fetchAt(`${CONSOLE}/`, { method: "HEAD" })).status).toBe(200);
  });

  it("never serves the API, so a token sent there reaches no handler", async () => {
    const person = await signIn(key, next("user"), `${next("device")}_mac`);
    for (const path of ["/v1", "/v1/me", "/v1/organizations"]) {
      const response = await fetchAt(`${CONSOLE}${path}`, {
        headers: { authorization: `Bearer ${person.token}`, "x-bridge-device": person.device },
      });
      expect(response.status, path).toBe(404);
      expect(await response.text()).toBe("Not found");
    }
  });
});

describe("API hostname", () => {
  it("never serves a console file", async () => {
    for (const path of ["/", "/index.html", "/assets/app.js", "/teams"]) {
      const response = await fetchAt(`${API}${path}`);
      expect(response.status, path).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
  });
});

describe("CORS", () => {
  it("answers the console's preflight with the methods that path serves", async () => {
    const response = await preflightFrom(CONSOLE, "/v1/organizations/org_1/policy", "PATCH");
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe(CONSOLE);
    expect(response.headers.get("access-control-allow-methods")).toBe("GET, PATCH");
    expect(response.headers.get("access-control-allow-headers")).toBe("authorization, content-type, x-bridge-device");
    expect(response.headers.get("access-control-max-age")).toBe("600");
    expect(response.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("gives any other origin no CORS header at all", async () => {
    for (const origin of ["https://evil.example", "https://admin.test.evil.example", "http://admin.test", "null"]) {
      const response = await preflightFrom(origin);
      expect(response.status, origin).toBe(405);
      expect(response.headers.get("access-control-allow-origin"), origin).toBeNull();
      const person = await signIn(key, next("user"), `${next("device")}_mac`);
      const real = await fetchAt(`${API}/v1/me`, {
        headers: { origin, authorization: `Bearer ${person.token}`, "x-bridge-device": person.device },
      });
      expect(real.status).toBe(200);
      expect(real.headers.get("access-control-allow-origin"), origin).toBeNull();
    }
  });

  it("lets the console read answers and refusals alike", async () => {
    const person = await signIn(key, next("user"), `${next("device")}_mac`);
    const ok = await fetchAt(`${API}/v1/me`, {
      headers: { origin: CONSOLE, authorization: `Bearer ${person.token}`, "x-bridge-device": person.device },
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe(CONSOLE);
    expect(ok.headers.get("access-control-expose-headers")).toBe("content-disposition");
    expect(ok.headers.get("vary")).toContain("Origin");
    const refused = await fetchAt(`${API}/v1/me`, { headers: { origin: CONSOLE } });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("access-control-allow-origin")).toBe(CONSOLE);
  });

  it("never opens phone routes or the WorkOS webhook to a browser", async () => {
    for (const [path, method] of [
      ["/v1/companion/pair", "POST"],
      ["/v1/companion", "GET"],
      ["/v1/companion/tokens", "PUT"],
      ["/v1/webhooks/workos", "POST"],
    ] as const) {
      const pre = await preflightFrom(CONSOLE, path, method);
      expect(pre.status, path).toBe(405);
      expect(pre.headers.get("access-control-allow-origin"), path).toBeNull();
      const real = await fetchAt(`${API}${path}`, { method, headers: { origin: CONSOLE } });
      expect(real.headers.get("access-control-allow-origin"), path).toBeNull();
    }
  });
});

describe("WorkOS stand-in", () => {
  it("is honoured only on plain-http loopback", () => {
    expect(workosApiBase({})).toBe("https://api.workos.com");
    for (const base of ["http://127.0.0.1:8788", "http://localhost:9000", "http://[::1]:8788", "http://127.0.0.1:8788/"]) {
      expect(workosApiBase({ WORKOS_API_BASE: base }), base).toBe(new URL(base).origin);
    }
    for (const base of [
      "https://127.0.0.1:8788",
      "http://evil.example",
      "https://evil.example",
      "http://127.0.0.1.evil.example",
      "http://user:pw@127.0.0.1:8788",
      "http://127.0.0.1:8788/prefix",
      "not a url",
      "",
    ]) {
      expect(workosApiBase({ WORKOS_API_BASE: base }), base).toBe("https://api.workos.com");
    }
  });

  it("is where token keys come from when set", async () => {
    vi.restoreAllMocks();
    const seen: string[] = [];
    const stand = "http://127.0.0.1:8788";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      seen.push(url);
      if (url.endsWith("/.well-known/openid-configuration")) {
        return Response.json({ issuer: `https://api.workos.com/user_management/${CLIENT_ID}` });
      }
      return Response.json({ keys: [key.publicJwk] });
    });
    const token = await mintToken({ key, sub: next("user"), sid: "session_standin" });
    expect(await verifyCaller(`Bearer ${token}`, new Set([CLIENT_ID]), Date.now(), stand)).not.toBeNull();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((url) => url.startsWith(`${stand}/`))).toBe(true);
  });
});
