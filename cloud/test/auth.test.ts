import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose";
import {
  call,
  callJson,
  CLIENT_ID,
  directoryRowCount,
  FakeWorkOS,
  makeKey,
  mintToken,
  OTHER_ALLOWED_CLIENT_ID,
  type SigningKey,
} from "./helpers";

const DEVICE = "dev_auth_0001";

let key: SigningKey;
let rotated: SigningKey;
let attacker: SigningKey;
let workos: FakeWorkOS;

beforeAll(async () => {
  [key, rotated, attacker] = await Promise.all([
    makeKey("kid_current"),
    makeKey("kid_rotated"),
    makeKey("kid_current"), // same kid as the real key, different key material
  ]);
});

beforeEach(() => {
  workos = new FakeWorkOS();
  workos.publish(CLIENT_ID, key);
  workos.publish(OTHER_ALLOWED_CLIENT_ID, key);
  workos.install();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Every refused token gets the same 401 and leaves the directory untouched. */
async function expectRefused(token: string | null, authorization?: string) {
  const before = await directoryRowCount();
  const headers = authorization ? { authorization } : undefined;
  const response = await callJson("/v1/me", { token, device: DEVICE, headers });
  expect(response).toEqual({ status: 401, body: { error: "unauthorized" } });
  expect(await directoryRowCount()).toBe(before);
}

describe("token verification", () => {
  it("accepts a valid token and creates the person", async () => {
    const token = await mintToken({ key, sub: "user_auth_valid" });
    const { status, body } = await callJson<{ person: { id: string } }>("/v1/me", {
      token,
      device: DEVICE,
    });
    expect(status).toBe(200);
    expect(body.person.id).toBe("user_auth_valid");
  });

  it("refuses a forged signature", async () => {
    await expectRefused(await mintToken({ key: attacker, sub: "user_forged" }));
  });

  it("refuses a token whose payload was edited after signing", async () => {
    const token = await mintToken({ key, sub: "user_victim" });
    const [header, , signature] = token.split(".");
    const edited = btoa(
      JSON.stringify({ sub: "user_attacker", client_id: CLIENT_ID, exp: 9_999_999_999 }),
    )
      .replace(/=+$/, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    await expectRefused(`${header}.${edited}.${signature}`);
  });

  it("refuses an expired token", async () => {
    await expectRefused(await mintToken({ key, sub: "user_expired", expiresIn: -10 }));
  });

  it("refuses a wrong issuer", async () => {
    await expectRefused(
      await mintToken({ key, sub: "user_wrong_iss", issuer: "https://evil.example/user_management" }),
    );
  });

  it("refuses a token signed for another allowlisted client's issuer", async () => {
    await expectRefused(
      await mintToken({
        key,
        sub: "user_cross_client",
        clientId: CLIENT_ID,
        issuer: `https://api.workos.com/user_management/${OTHER_ALLOWED_CLIENT_ID}`,
      }),
    );
  });

  it("refuses a client_id outside the allowlist without calling WorkOS", async () => {
    workos.publish("client_not_allowed", key);
    await expectRefused(
      await mintToken({ key, sub: "user_other_client", clientId: "client_not_allowed" }),
    );
    expect(workos.requests).toEqual([]);
  });

  it("refuses a missing or malformed Authorization header", async () => {
    await expectRefused(null);
    await expectRefused(null, "Bearer not-a-jwt");
    await expectRefused(null, "Basic dXNlcjpwYXNz");
    const token = await mintToken({ key, sub: "user_lowercase" });
    await expectRefused(null, `bearer ${token}`);
  });

  it("refuses a token without sub, sid or exp, or with a malformed sid", async () => {
    await expectRefused(await mintToken({ key, sub: null }));
    await expectRefused(await mintToken({ key, sub: "user_no_exp", expiresIn: null }));
    await expectRefused(await mintToken({ key, sub: "user_no_sid", sid: null }));
    await expectRefused(await mintToken({ key, sub: "user_bad_sid", sid: "session/../x" }));
  });

  it("refuses an HS256 token even when signed with a published key's bytes", async () => {
    const secret = new TextEncoder().encode(JSON.stringify(key.publicJwk));
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ client_id: CLIENT_ID })
      .setProtectedHeader({ alg: "HS256", kid: key.kid })
      .setSubject("user_hs256")
      .setIssuer(`https://api.workos.com/user_management/${CLIENT_ID}`)
      .setExpirationTime(now + 300)
      .sign(secret);
    await expectRefused(token);
  });

  it("refuses every token when the allowlist is empty", async () => {
    const { verifyCaller } = await import("../src/auth");
    const token = await mintToken({ key, sub: "user_empty_allowlist" });
    expect(await verifyCaller(`Bearer ${token}`, new Set())).toBeNull();
    expect(workos.requests).toEqual([]);
  });
});

describe("key caching", () => {
  it("fetches the key set once across requests", async () => {
    for (const sub of ["user_cache_a", "user_cache_b", "user_cache_c"]) {
      const response = await call("/v1/me", { token: await mintToken({ key, sub }), device: DEVICE });
      expect(response.status).toBe(200);
    }
    expect(workos.jwksRequests()).toBe(1);
  });

  it("refetches once on an unknown kid, then accepts a rotated key", async () => {
    const { verifyCaller } = await import("../src/auth");
    const allow = new Set([CLIENT_ID]);
    const start = Date.now();
    const first = await mintToken({ key, sub: "user_rotate" });
    expect(await verifyCaller(`Bearer ${first}`, allow, start)).not.toBeNull();
    expect(workos.jwksRequests()).toBe(1);

    workos.publish(CLIENT_ID, key, rotated);
    const next = await mintToken({ key: rotated, sub: "user_rotate" });
    // Inside the cooldown an unknown kid is refused without a refetch.
    expect(await verifyCaller(`Bearer ${next}`, allow, start + 1_000)).toBeNull();
    expect(workos.jwksRequests()).toBe(1);
    // After it, one refetch picks the rotated key up.
    expect(await verifyCaller(`Bearer ${next}`, allow, start + 31_000)).not.toBeNull();
    expect(workos.jwksRequests()).toBe(2);
  });

  it("refuses an unknown kid after one refetch, and rate limits further refetches", async () => {
    const { verifyCaller } = await import("../src/auth");
    const allow = new Set([CLIENT_ID]);
    const start = Date.now();
    const good = await mintToken({ key, sub: "user_kid" });
    expect(await verifyCaller(`Bearer ${good}`, allow, start)).not.toBeNull();
    const forged = await mintToken({ key: attacker, sub: "user_kid", kid: "kid_made_up" });
    expect(await verifyCaller(`Bearer ${forged}`, allow, start + 31_000)).toBeNull();
    expect(workos.jwksRequests()).toBe(2);
    for (let i = 0; i < 5; i += 1) {
      expect(await verifyCaller(`Bearer ${forged}`, allow, start + 32_000 + i)).toBeNull();
    }
    expect(workos.jwksRequests()).toBe(2);
  });

  it("answers 503 and writes nothing when WorkOS is down and nothing is cached", async () => {
    workos.down = true;
    const before = await directoryRowCount();
    const response = await callJson("/v1/me", {
      token: await mintToken({ key, sub: "user_workos_down" }),
      device: DEVICE,
    });
    expect(response).toEqual({ status: 503, body: { error: "auth_unavailable" } });
    expect(await directoryRowCount()).toBe(before);
  });

  it("keeps using stale keys when WorkOS is down", async () => {
    const { verifyCaller } = await import("../src/auth");
    const allow = new Set([CLIENT_ID]);
    const start = Date.now();
    const token = await mintToken({ key, sub: "user_stale", expiresIn: 3 * 60 * 60 });
    expect(await verifyCaller(`Bearer ${token}`, allow, start)).not.toBeNull();
    workos.down = true;
    expect(await verifyCaller(`Bearer ${token}`, allow, start + 2 * 60 * 60 * 1000)).not.toBeNull();
  });
});
