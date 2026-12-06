// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  authorizeUrl,
  beginSignIn,
  challengeFor,
  completeSignIn,
  decodeClaims,
  PENDING_KEY,
  Session,
  SignInError,
  type Tokens,
  WorkosUnreachable,
} from "./auth";
import type { ConsoleConfig } from "./config";

const config: ConsoleConfig = {
  api: "https://api.test",
  clientId: "client_test",
  workos: "https://workos.test",
  origin: "https://admin.test",
};

const b64 = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, "");
const jwt = (claims: object) => `${b64({ alg: "RS256" })}.${b64(claims)}.signature`;

function workosAnswer(exp: number, refresh = "refresh_1") {
  return Response.json({
    access_token: jwt({ exp, sid: "session_1", sub: "user_1" }),
    refresh_token: refresh,
    user: { id: "user_1", email: "ada@acme.test", first_name: "Ada", last_name: "Lovelace" },
  });
}

afterEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("sign-in", () => {
  it("uses S256 of the verifier as the challenge", async () => {
    // RFC 7636, appendix B.
    expect(await challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("sends AuthKit every parameter and keeps only the pending sign-in in sessionStorage", async () => {
    let went = "";
    await beginSignIn(config, "/org_1/audit", sessionStorage, (url) => {
      went = url;
    });
    const url = new URL(went);
    expect(url.origin + url.pathname).toBe("https://workos.test/user_management/authorize");
    const pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) ?? "{}") as { state: string; verifier: string; returnTo: string };
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      client_id: "client_test",
      redirect_uri: "https://admin.test/callback",
      provider: "authkit",
      state: pending.state,
      code_challenge: await challengeFor(pending.verifier),
      code_challenge_method: "S256",
    });
    expect(pending.returnTo).toBe("/org_1/audit");
    expect(authorizeUrl(config, "s", "c")).toContain("state=s");
  });

  it("refuses a callback whose state is not the one it started, and forgets the pending sign-in", async () => {
    await beginSignIn(config, "/", sessionStorage, () => {});
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      completeSignIn(config, new URLSearchParams({ code: "c", state: "other" }), sessionStorage, fetchImpl),
    ).rejects.toThrow("was not started here");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(PENDING_KEY)).toBeNull();
  });

  it("swaps the code with the verifier and keeps the tokens out of web storage", async () => {
    await beginSignIn(config, "//evil.test/x", sessionStorage, () => {});
    const pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) ?? "{}") as { state: string; verifier: string };
    const fetchImpl = vi.fn<typeof fetch>(async () => workosAnswer(Math.floor(Date.now() / 1000) + 300));
    const { tokens, returnTo } = await completeSignIn(
      config,
      new URLSearchParams({ code: "code_1", state: pending.state }),
      sessionStorage,
      fetchImpl,
    );
    expect(returnTo).toBe("/");
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe("https://workos.test/user_management/authenticate");
    expect(JSON.parse(String(init?.body))).toEqual({
      client_id: "client_test",
      grant_type: "authorization_code",
      code: "code_1",
      code_verifier: pending.verifier,
    });
    expect(tokens.user).toEqual({ id: "user_1", email: "ada@acme.test", name: "Ada Lovelace" });
    expect(tokens.sessionId).toBe("session_1");
    const stored = [
      ...Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.getItem(sessionStorage.key(i) ?? "")),
      ...Array.from({ length: localStorage.length }, (_, i) => localStorage.getItem(localStorage.key(i) ?? "")),
      document.cookie,
    ].join(" ");
    expect(stored).not.toContain(tokens.accessToken);
    expect(stored).not.toContain("refresh_1");
  });
});

describe("session", () => {
  const tokens = (expiresAt: number): Tokens => ({
    accessToken: "access_old",
    refreshToken: "refresh_old",
    expiresAt,
    sessionId: "session_1",
    user: { id: "user_1", email: "ada@acme.test", name: "Ada" },
  });

  it("refreshes a minute before the access token expires, once for callers in flight", async () => {
    let now = 1_000_000;
    const fetchImpl = vi.fn<typeof fetch>(async () => workosAnswer(Math.floor(now / 1000) + 300, "refresh_new"));
    const session = new Session(config, tokens(now + 120_000), fetchImpl, () => now);
    expect(await session.accessToken()).toBe("access_old");
    expect(fetchImpl).not.toHaveBeenCalled();
    now += 61_000;
    const [a, b] = await Promise.all([session.accessToken(), session.accessToken()]);
    expect(a).toBe(b);
    expect(a).not.toBe("access_old");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toEqual({
      client_id: "client_test",
      grant_type: "refresh_token",
      refresh_token: "refresh_old",
    });
  });

  it("signs out through WorkOS and comes back to the console", () => {
    const session = new Session(config, tokens(Date.now() + 300_000));
    const url = new URL(session.signOutUrl());
    expect(url.origin + url.pathname).toBe("https://workos.test/user_management/sessions/logout");
    expect(Object.fromEntries(url.searchParams)).toEqual({ session_id: "session_1", return_to: "https://admin.test/signed-out" });
  });

  it("says WorkOS was unreachable apart from WorkOS refusing the refresh", async () => {
    const down = new Session(config, tokens(0), vi.fn<typeof fetch>(async () => Promise.reject(new TypeError("offline"))));
    await expect(down.accessToken()).rejects.toBeInstanceOf(WorkosUnreachable);
    const refused = new Session(config, tokens(0), vi.fn<typeof fetch>(async () => Response.json({ error: "invalid_grant" }, { status: 400 })));
    const failure = await refused.accessToken().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SignInError);
    expect(failure).not.toBeInstanceOf(WorkosUnreachable);
  });
});

describe("claims", () => {
  it("reads claims as UTF-8 and calls anything else a sign-in error", () => {
    const utf8 = (value: object) => {
      const bytes = new TextEncoder().encode(JSON.stringify(value));
      return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    };
    expect(decodeClaims(`h.${utf8({ name: "Zoë Ångström 李" })}.s`)).toEqual({ name: "Zoë Ångström 李" });
    for (const token of ["nodots", "h.!!!.s", `h.${btoa("not json")}.s`, `h.${btoa("[1]")}.s`, `h.${btoa("\xff\xfe")}.s`]) {
      expect(() => decodeClaims(token), token).toThrow(SignInError);
    }
  });
});
