import type { PagesEnv } from "./env";

/**
 * Signed cookies for the web viewer (`docs/artifacts.md`, A4): the sign-in
 * session, the sign-in handshake, and the per-artifact ticket. Each is
 * `<kid>.<payload>.<mac>`, an HMAC-SHA256 over `<kid>.<payload>` with
 * `VIEWER_TICKET_KEY`. `kid` names the key, so a rotation keeps the previous
 * key (`VIEWER_TICKET_KEY_PREV`) readable until its cookies expire.
 */

export type CookieType = "web_sess" | "auth" | "art_tkt";

export interface WebSession {
  typ: "web_sess";
  personId: string;
  sid: string;
  email: string;
  emailVerified: boolean;
  iat: number;
  exp: number;
}

export interface AuthState {
  typ: "auth";
  state: string;
  verifier: string;
  next: string;
  exp: number;
}

export interface ArtifactTicket {
  typ: "art_tkt";
  artifactId: string;
  personId: string;
  sid: string;
  /** The organization that governed it when minted; null when none did. */
  orgId: string | null;
  role: "viewer" | "commenter" | "editor" | "owner";
  grantEpoch: number;
  personEpoch: number;
  /** Null when no organization governs it. */
  policyEpoch: number | null;
  exp: number;
}

type Signed = WebSession | AuthState | ArtifactTicket;

const encoder = new TextEncoder();
const keys = new Map<string, Promise<{ kid: string; key: CryptoKey }>>();

function base64url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  try {
    const raw = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4));
    return Uint8Array.from(raw, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/** A key and its id: the first 8 hex of the key's SHA-256, never the key itself. */
function loadKey(secret: string): Promise<{ kid: string; key: CryptoKey }> {
  let loaded = keys.get(secret);
  if (!loaded) {
    loaded = (async () => {
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(`bridge-viewer-kid:${secret}`)));
      const kid = Array.from(digest.slice(0, 4), (byte) => byte.toString(16).padStart(2, "0")).join("");
      const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
      return { kid, key };
    })();
    keys.set(secret, loaded);
  }
  return loaded;
}

/** The signing key; a Worker without one cannot sign anyone in. */
function currentSecret(env: Pick<PagesEnv, "VIEWER_TICKET_KEY">): string {
  const secret = env.VIEWER_TICKET_KEY?.trim();
  if (!secret || secret.length < 32) throw new Error("viewer_ticket_key_missing");
  return secret;
}

export function ticketKeyReady(env: Pick<PagesEnv, "VIEWER_TICKET_KEY">): boolean {
  const secret = env.VIEWER_TICKET_KEY?.trim();
  return Boolean(secret && secret.length >= 32);
}

export async function sign(env: Pick<PagesEnv, "VIEWER_TICKET_KEY">, value: Signed): Promise<string> {
  const { kid, key } = await loadKey(currentSecret(env));
  const payload = base64url(encoder.encode(JSON.stringify(value)));
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`${kid}.${payload}`)));
  return `${kid}.${payload}.${base64url(mac)}`;
}

/**
 * The value, when the cookie is signed by the current or previous key, has
 * the expected type and has not expired. Anything else is null.
 */
export async function verify<T extends Signed>(
  env: Pick<PagesEnv, "VIEWER_TICKET_KEY" | "VIEWER_TICKET_KEY_PREV">,
  raw: string | null | undefined,
  typ: T["typ"],
  nowSeconds: number,
): Promise<T | null> {
  if (!raw || raw.length > 4096) return null;
  const [kid, payload, mac, extra] = raw.split(".");
  if (!kid || !payload || !mac || extra !== undefined) return null;
  const secrets = [env.VIEWER_TICKET_KEY, env.VIEWER_TICKET_KEY_PREV].map((secret) => secret?.trim()).filter((secret): secret is string => Boolean(secret && secret.length >= 32));
  for (const secret of secrets) {
    const loaded = await loadKey(secret);
    if (loaded.kid !== kid) continue;
    const signature = fromBase64url(mac);
    if (!signature) return null;
    const ok = await crypto.subtle.verify("HMAC", loaded.key, signature, encoder.encode(`${kid}.${payload}`));
    if (!ok) return null;
    const bytes = fromBase64url(payload);
    if (!bytes) return null;
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return null;
    }
    const record = value as Partial<Signed> | null;
    if (!record || typeof record !== "object" || record.typ !== typ || typeof record.exp !== "number" || record.exp <= nowSeconds) return null;
    return record as T;
  }
  return null;
}

// ---------------------------------------------------------------- cookies

export const SESSION_COOKIE = "bridge_web_session";
export const AUTH_COOKIE = "bridge_auth";
export const TICKET_COOKIE = "bridge_at";

/** Seven days, after which the reader signs in again. */
export const SESSION_TTL_S = 7 * 24 * 60 * 60;
export const AUTH_TTL_S = 600;
export const TICKET_TTL_S = 600;

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

export function setCookie(name: string, value: string, path: string, maxAge: number): string {
  return `${name}=${value}; Path=${path}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearCookie(name: string, path: string): string {
  return `${name}=; Path=${path}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}
