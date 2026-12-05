import type { ConsoleConfig } from "./config";

/**
 * Sign-in with AuthKit as a public client: authorization code with PKCE (S256).
 *
 * Only the verifier, the state and the page to come back to cross the
 * redirect, in `sessionStorage`, and the callback removes them. The access and
 * refresh tokens live in this module's memory and nowhere else: a reload signs
 * in again through AuthKit, which remembers the person on its own domain.
 */

export const PENDING_KEY = "bridge-admin-sign-in";
/** Where WorkOS sends the browser after sign-out. */
export const SIGNED_OUT_PATH = "/signed-out";
/** Refresh this long before the access token expires. */
const REFRESH_MARGIN_MS = 60_000;

export interface SignedInUser {
  id: string;
  email: string;
  name: string;
}

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
  sessionId: string;
  user: SignedInUser;
}

interface Pending {
  state: string;
  verifier: string;
  returnTo: string;
}

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function randomString(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** The S256 challenge for a verifier. */
export async function challengeFor(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

export function authorizeUrl(config: ConsoleConfig, state: string, challenge: string): string {
  const url = new URL("/user_management/authorize", config.workos);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: `${config.origin}/callback`,
    provider: "authkit",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  return url.toString();
}

/** Only paths on this origin come back from the callback. */
function safeReturn(path: string): string {
  return path.startsWith("/") && !path.startsWith("//") && path !== "/callback" && path !== SIGNED_OUT_PATH ? path : "/";
}

/** Send the browser to AuthKit, remembering where to come back to. */
export async function beginSignIn(
  config: ConsoleConfig,
  returnTo: string,
  storage: Storage = sessionStorage,
  go: (url: string) => void = (url) => window.location.assign(url),
): Promise<void> {
  const pending: Pending = { state: randomString(16), verifier: randomString(32), returnTo: safeReturn(returnTo) };
  storage.setItem(PENDING_KEY, JSON.stringify(pending));
  go(authorizeUrl(config, pending.state, await challengeFor(pending.verifier)));
}

export class SignInError extends Error {}

/** WorkOS did not answer at all: the session may still be good. */
export class WorkosUnreachable extends SignInError {}

/** The token's claims, read as UTF-8 JSON. */
export function decodeClaims(token: string): Record<string, unknown> {
  const part = token.split(".")[1];
  if (!part) throw new SignInError("The sign-in answer was not a token.");
  try {
    const binary = atob(part.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const claims: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (typeof claims !== "object" || claims === null || Array.isArray(claims)) throw new Error("not an object");
    return claims as Record<string, unknown>;
  } catch {
    throw new SignInError("The sign-in answer was not a token.");
  }
}

function tokensFrom(body: unknown): Tokens {
  const data = body as {
    access_token?: unknown;
    refresh_token?: unknown;
    user?: { id?: unknown; email?: unknown; first_name?: unknown; last_name?: unknown };
  };
  if (typeof data.access_token !== "string" || typeof data.refresh_token !== "string" || !data.user) {
    throw new SignInError("WorkOS did not finish signing you in.");
  }
  const claims = decodeClaims(data.access_token);
  if (typeof claims.exp !== "number" || typeof claims.sid !== "string") {
    throw new SignInError("WorkOS did not finish signing you in.");
  }
  const name = [data.user.first_name, data.user.last_name].filter((part) => typeof part === "string" && part).join(" ");
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: claims.exp * 1000,
    sessionId: claims.sid,
    user: {
      id: String(data.user.id ?? ""),
      email: typeof data.user.email === "string" ? data.user.email : "",
      name,
    },
  };
}

async function authenticate(config: ConsoleConfig, body: Record<string, string>, fetchImpl: typeof fetch): Promise<Tokens> {
  let response: Response;
  try {
    response = await fetchImpl(new URL("/user_management/authenticate", config.workos).toString(), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ client_id: config.clientId, ...body }),
    });
  } catch {
    throw new WorkosUnreachable("WorkOS could not be reached. Check your connection.");
  }
  if (!response.ok) throw new SignInError("WorkOS did not accept the sign-in. Sign in again.");
  return tokensFrom(await response.json());
}

/** Finish the redirect: check `state`, forget the pending sign-in, swap the code. */
export async function completeSignIn(
  config: ConsoleConfig,
  search: URLSearchParams,
  storage: Storage = sessionStorage,
  fetchImpl: typeof fetch = fetch,
): Promise<{ tokens: Tokens; returnTo: string }> {
  const raw = storage.getItem(PENDING_KEY);
  storage.removeItem(PENDING_KEY);
  let pending: Pending | null = null;
  try {
    pending = raw ? (JSON.parse(raw) as Pending) : null;
  } catch {
    pending = null;
  }
  const code = search.get("code");
  if (!pending || !code || search.get("state") !== pending.state) {
    throw new SignInError("That sign-in link was not started here. Sign in again.");
  }
  const tokens = await authenticate(
    config,
    { grant_type: "authorization_code", code, code_verifier: pending.verifier },
    fetchImpl,
  );
  return { tokens, returnTo: safeReturn(pending.returnTo) };
}

/** The signed-in session: tokens in memory, refreshed before they expire. */
export class Session {
  #tokens: Tokens;
  #refreshing: Promise<void> | null = null;

  constructor(
    private readonly config: ConsoleConfig,
    tokens: Tokens,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    this.#tokens = tokens;
  }

  get user(): SignedInUser {
    return this.#tokens.user;
  }

  async accessToken(): Promise<string> {
    if (this.#tokens.expiresAt - this.now() <= REFRESH_MARGIN_MS) await this.refresh();
    return this.#tokens.accessToken;
  }

  /** One refresh at a time; callers in flight share it. */
  refresh(): Promise<void> {
    this.#refreshing ??= authenticate(
      this.config,
      { grant_type: "refresh_token", refresh_token: this.#tokens.refreshToken },
      this.fetchImpl,
    )
      .then((tokens) => {
        this.#tokens = tokens;
      })
      .finally(() => {
        this.#refreshing = null;
      });
    return this.#refreshing;
  }

  /**
   * WorkOS's sign-out, which ends the session and comes back to a page that
   * waits for the person, so an identity provider that still remembers them
   * cannot sign them straight back in.
   */
  signOutUrl(): string {
    const url = new URL("/user_management/sessions/logout", this.config.workos);
    url.search = new URLSearchParams({
      session_id: this.#tokens.sessionId,
      return_to: `${this.config.origin}${SIGNED_OUT_PATH}`,
    }).toString();
    return url.toString();
  }
}
