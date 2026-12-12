import { ARTIFACT_ID, CONTENT_HASH } from "../../src/artifact-ids";
import { INVITE_TOKEN } from "../../src/artifact-tokens";
import { iso } from "../../src/bytes";
import { ensurePersonAndOwner } from "../../src/directory";
import { primary } from "../../src/page-access";
import { workosApiBase } from "../../src/workos-base";
import type { PagesEnv } from "./env";
import { DATA_CSP, PRIVATE_CACHE, SECURITY_HEADERS } from "./http";
import {
  AUTH_COOKIE,
  AUTH_TTL_S,
  SESSION_COOKIE,
  SESSION_TTL_S,
  clearCookie,
  readCookie,
  setCookie,
  sign,
  verify,
  type AuthState,
  type WebSession,
} from "./tickets";

/**
 * Browser sign-in for private pages (`docs/artifacts.md`, A4): WorkOS AuthKit,
 * authorization code with PKCE. `/auth/start` keeps the state, the verifier
 * and where to go next in a signed cookie for ten minutes; `/auth/callback`
 * trades the code for the user with the server-side API key and sets the
 * signed `bridge_web_session` cookie. No WorkOS token reaches the browser.
 */

const FETCH_TIMEOUT_MS = 10_000;

/** Where sign-in may send the reader afterwards: a private page or an invite, never anywhere else. */
export function safeNext(raw: string | null): string {
  if (!raw || raw.length > 200) return "/";
  const parts = raw.split("/");
  if (parts[0] !== "") return "/";
  if (parts[1] === "a" && ARTIFACT_ID.test(parts[2] ?? "")) {
    if (parts.length === 3) return raw;
    if (parts.length === 5 && parts[3] === "v" && CONTENT_HASH.test(parts[4] ?? "")) return raw;
  }
  if (parts[1] === "invite" && parts.length === 3 && INVITE_TOKEN.test(parts[2] ?? "")) return raw;
  return "/";
}

export function signInPath(next: string): string {
  return `/auth/start?next=${encodeURIComponent(next)}`;
}

export function origin(env: PagesEnv, url: URL): string {
  return env.PAGES_ORIGIN ?? url.origin;
}

function randomToken(bytes = 32): string {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  let text = "";
  for (const byte of raw) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function challengeOf(verifier: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  let text = "";
  for (const byte of digest) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

function plain(status: number, text: string, extra: Record<string, string> = {}): Response {
  return new Response(text, {
    status,
    headers: { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8", "cache-control": PRIVATE_CACHE, "content-security-policy": DATA_CSP, ...extra },
  });
}

function redirect(location: string, cookies: string[] = [], status = 302): Response {
  const headers = new Headers({ ...SECURITY_HEADERS, location, "cache-control": PRIVATE_CACHE });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status, headers });
}

/** The signed-in reader, or null. Signature and expiry only; revocation is checked per artifact. */
export async function readSession(env: PagesEnv, request: Request): Promise<WebSession | null> {
  const session = await verify<WebSession>(env, readCookie(request, SESSION_COOKIE), "web_sess", nowSeconds());
  return session && typeof session.personId === "string" && typeof session.sid === "string" ? session : null;
}

/** A POST from this site's own pages, never from another one (CSRF). */
export function sameOrigin(env: PagesEnv, request: Request, url: URL): boolean {
  const site = request.headers.get("sec-fetch-site");
  return request.headers.get("origin") === origin(env, url) && (site === null || site === "same-origin");
}

export async function authRoute(request: Request, env: PagesEnv, url: URL, action: string | undefined): Promise<Response> {
  if (action === "start" && request.method === "GET") return start(env, url);
  if (action === "callback" && request.method === "GET") return callback(request, env, url);
  if (action === "logout" && request.method === "POST") {
    if (!sameOrigin(env, request, url)) return plain(403, "Forbidden");
    return redirect("/", [clearCookie(SESSION_COOKIE, "/")], 303);
  }
  return plain(404, "Not found");
}

async function start(env: PagesEnv, url: URL): Promise<Response> {
  if (!env.WORKOS_CLIENT_ID) return plain(503, "Sign-in is not set up");
  const next = safeNext(url.searchParams.get("next"));
  const state: AuthState = { typ: "auth", state: randomToken(), verifier: randomToken(), next, exp: nowSeconds() + AUTH_TTL_S };
  const query = new URLSearchParams({
    response_type: "code",
    client_id: env.WORKOS_CLIENT_ID,
    redirect_uri: `${origin(env, url)}/auth/callback`,
    provider: "authkit",
    state: state.state,
    code_challenge: await challengeOf(state.verifier),
    code_challenge_method: "S256",
  });
  return redirect(`${workosApiBase(env)}/user_management/authorize?${query.toString()}`, [
    setCookie(AUTH_COOKIE, await sign(env, state), "/auth", AUTH_TTL_S),
  ]);
}

interface WorkosAuthentication {
  user?: { id?: unknown; email?: unknown; email_verified?: unknown; first_name?: unknown; last_name?: unknown; profile_picture_url?: unknown };
  access_token?: unknown;
}

/** The `sid` claim of WorkOS's access token. It came straight from WorkOS over TLS, so it is read, not verified. */
function sessionIdOf(accessToken: unknown): string | null {
  if (typeof accessToken !== "string") return null;
  const payload = accessToken.split(".")[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (payload.length % 4)) % 4))) as { sid?: unknown };
    return typeof claims.sid === "string" && /^[A-Za-z0-9_]{1,128}$/.test(claims.sid) ? claims.sid : null;
  } catch {
    return null;
  }
}

async function callback(request: Request, env: PagesEnv, url: URL): Promise<Response> {
  const clearState = clearCookie(AUTH_COOKIE, "/auth");
  const saved = await verify<AuthState>(env, readCookie(request, AUTH_COOKIE), "auth", nowSeconds());
  const code = url.searchParams.get("code");
  if (!saved || !code || url.searchParams.get("state") !== saved.state) {
    return plain(400, "Sign-in expired. Open the link again.", { "set-cookie": clearState });
  }
  if (!env.WORKOS_CLIENT_ID || !env.WORKOS_API_KEY) return plain(503, "Sign-in is not set up");
  let body: WorkosAuthentication;
  try {
    const response = await fetch(`${workosApiBase(env)}/user_management/authenticate`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_id: env.WORKOS_CLIENT_ID,
        client_secret: env.WORKOS_API_KEY,
        grant_type: "authorization_code",
        code,
        code_verifier: saved.verifier,
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return plain(400, "Sign-in failed. Open the link again.", { "set-cookie": clearState });
    body = (await response.json()) as WorkosAuthentication;
  } catch {
    return plain(502, "Sign-in is unavailable. Try again shortly.", { "set-cookie": clearState });
  }
  const user = body.user;
  const sid = sessionIdOf(body.access_token);
  if (!user || typeof user.id !== "string" || user.id.length === 0 || user.id.length > 128 || typeof user.email !== "string" || !sid) {
    return plain(400, "Sign-in failed. Open the link again.", { "set-cookie": clearState });
  }
  // A reader who never installed Bridge still gets a person row, as the API gives a first call.
  const name = [user.first_name, user.last_name].filter((part): part is string => typeof part === "string" && part.length > 0).join(" ");
  await ensurePersonAndOwner(
    primary(env),
    user.id,
    { email: user.email, name: name || null, avatar_url: typeof user.profile_picture_url === "string" ? user.profile_picture_url : null },
    iso(Date.now()),
  );
  const issued = nowSeconds();
  const session: WebSession = {
    typ: "web_sess",
    personId: user.id,
    sid,
    email: user.email.toLowerCase(),
    emailVerified: user.email_verified === true,
    iat: issued,
    exp: issued + SESSION_TTL_S,
  };
  return redirect(saved.next, [clearState, setCookie(SESSION_COOKIE, await sign(env, session), "/", SESSION_TTL_S)]);
}
