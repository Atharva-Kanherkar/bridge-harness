import {
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  errors,
  jwtVerify,
  type JSONWebKeySet,
} from "jose";
import { HttpError } from "./http";
import { WORKOS_API } from "./workos-base";

/**
 * WorkOS access token verification. The API holds no secret from the app: it
 * trusts a token only after checking it itself against WorkOS's public keys.
 *
 * Order matters. The unverified `client_id` claim picks which key set to use,
 * and a client id outside the allowlist is refused before anything is
 * fetched. The signature is then checked against that client's JWKS, so the
 * claim that picked the keys is itself signed. AuthKit tokens carry no `aud`
 * claim by default, so none is checked.
 */

/** Keys and issuer are refreshed at least this often. */
const KEYS_MAX_AGE_MS = 60 * 60 * 1000;
/** A token with an unknown `kid` refetches the JWKS at most this often per client. */
const REFETCH_COOLDOWN_MS = 30 * 1000;
const FETCH_TIMEOUT_MS = 5_000;
const BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;
const MAX_SUBJECT_CHARS = 255;
const SESSION_ID = /^[A-Za-z0-9_]{1,128}$/;

export interface Caller {
  /** The WorkOS user id: the token's `sub`. */
  personId: string;
  /** The WorkOS session: the token's `sid`. Device revocation ends it here. */
  sessionId: string;
  clientId: string;
}

interface ClientKeys {
  jwks: JSONWebKeySet;
  issuer: string;
  fetchedAt: number;
}

const cache = new Map<string, ClientKeys>();
const inflight = new Map<string, Promise<ClientKeys>>();

/** Tests only: forget cached keys between cases. */
export function resetAuthCache(): void {
  cache.clear();
  inflight.clear();
}

export function parseAllowlist(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0),
  );
}

export const jwksUrl = (clientId: string, base = WORKOS_API) =>
  `${base}/sso/jwks/${encodeURIComponent(clientId)}`;
export const openIdConfigurationUrl = (clientId: string, base = WORKOS_API) =>
  `${base}/user_management/${encodeURIComponent(clientId)}/.well-known/openid-configuration`;

async function getJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`WorkOS answered ${response.status}`);
  return response.json();
}

async function fetchClientKeys(clientId: string, now: number, base: string): Promise<ClientKeys> {
  const [jwks, config] = await Promise.all([
    getJson(jwksUrl(clientId, base)),
    getJson(openIdConfigurationUrl(clientId, base)),
  ]);
  const keys = (jwks as { keys?: unknown } | null)?.keys;
  const issuer = (config as { issuer?: unknown } | null)?.issuer;
  if (!Array.isArray(keys) || typeof issuer !== "string" || issuer.length === 0) {
    throw new Error("WorkOS key set or issuer malformed");
  }
  return { jwks: { keys } as JSONWebKeySet, issuer, fetchedAt: now };
}

/** Fetch once per client at a time; concurrent callers share the request. */
function refresh(clientId: string, now: number, base: string): Promise<ClientKeys> {
  const slot = `${base} ${clientId}`;
  const pending = inflight.get(slot);
  if (pending) return pending;
  const request = fetchClientKeys(clientId, now, base)
    .then((keys) => {
      cache.set(slot, keys);
      return keys;
    })
    .finally(() => inflight.delete(slot));
  inflight.set(slot, request);
  return request;
}

/** Cached keys when fresh; a stale cache is kept if WorkOS cannot be reached. */
async function keysFor(clientId: string, now: number, base: string): Promise<ClientKeys> {
  const cached = cache.get(`${base} ${clientId}`);
  if (cached && now - cached.fetchedAt < KEYS_MAX_AGE_MS) return cached;
  try {
    return await refresh(clientId, now, base);
  } catch {
    if (cached) return cached;
    throw new HttpError(503, "auth_unavailable");
  }
}

function hasKid(keys: ClientKeys, kid: string): boolean {
  return keys.jwks.keys.some((key) => key.kid === kid);
}

/**
 * The caller behind an `Authorization` header, or null when the token is not
 * one this API accepts. Throws `auth_unavailable` (503) only when WorkOS
 * cannot be reached and nothing is cached.
 */
export async function verifyCaller(
  authorization: string | null,
  allowlist: Set<string>,
  now = Date.now(),
  base = WORKOS_API,
): Promise<Caller | null> {
  const token = authorization === null ? null : BEARER.exec(authorization)?.[1];
  if (!token) return null;

  let clientId: unknown;
  let kid: unknown;
  let alg: unknown;
  try {
    clientId = decodeJwt(token).client_id;
    ({ kid, alg } = decodeProtectedHeader(token));
  } catch {
    return null;
  }
  if (typeof clientId !== "string" || !allowlist.has(clientId)) return null;
  if (alg !== "RS256" || typeof kid !== "string" || kid.length === 0) return null;

  let keys = await keysFor(clientId, now, base);
  if (!hasKid(keys, kid) && now - keys.fetchedAt >= REFETCH_COOLDOWN_MS) {
    // A rotated key: refetch once. A forged kid costs at most one fetch per cooldown.
    try {
      keys = await refresh(clientId, now, base);
    } catch {
      return null;
    }
  }
  if (!hasKid(keys, kid)) return null;

  try {
    const { payload } = await jwtVerify(token, createLocalJWKSet(keys.jwks), {
      algorithms: ["RS256"],
      issuer: keys.issuer,
      requiredClaims: ["exp", "sub", "sid"],
      currentDate: new Date(now),
    });
    const { sub, sid } = payload;
    if (payload.client_id !== clientId) return null;
    if (typeof sub !== "string" || sub.length === 0 || sub.length > MAX_SUBJECT_CHARS) return null;
    if (typeof sid !== "string" || !SESSION_ID.test(sid)) return null;
    return { personId: sub, sessionId: sid, clientId };
  } catch (error) {
    if (error instanceof errors.JOSEError) return null;
    throw error;
  }
}
