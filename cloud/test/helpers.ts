import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { vi } from "vitest";
import { resetAuthCache } from "../src/auth";
import type { OrgTelemetry } from "../src/org-telemetry";
import type { Change } from "../src/validate";

export const CLIENT_ID = "client_test_primary";
export const OTHER_ALLOWED_CLIENT_ID = "client_test_secondary";
export const issuerFor = (clientId: string) => `https://api.workos.com/user_management/${clientId}`;

export interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JWK;
}

export async function makeKey(kid: string): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const publicJwk = { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" };
  return { kid, privateKey, publicJwk };
}

/**
 * A stand-in for api.workos.com behind a `fetch` stub. The Worker runs in the
 * test isolate, so the stub is what it reaches. Any other outbound request
 * fails the test: the API must call nothing else.
 */
export class FakeWorkOS {
  readonly published = new Map<string, JWK[]>();
  readonly requests: string[] = [];
  down = false;
  /** Another service a test stands in for (APNs). Answers null for a URL it does not serve. */
  other: ((request: Request) => Promise<Response | null>) | null = null;

  publish(clientId: string, ...keys: SigningKey[]): void {
    this.published.set(clientId, keys.map((key) => key.publicJwk));
  }

  install(): void {
    resetAuthCache();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const answered = this.other ? await this.other(new Request(input, init)) : null;
      if (answered) return answered;
      this.requests.push(url);
      if (this.down) return new Response("unavailable", { status: 503 });
      const jwks = /^https:\/\/api\.workos\.com\/sso\/jwks\/([^/]+)$/.exec(url);
      if (jwks?.[1]) {
        return Response.json({ keys: this.published.get(decodeURIComponent(jwks[1])) ?? [] });
      }
      const config =
        /^https:\/\/api\.workos\.com\/user_management\/([^/]+)\/\.well-known\/openid-configuration$/.exec(
          url,
        );
      if (config?.[1]) {
        const clientId = decodeURIComponent(config[1]);
        return Response.json({
          issuer: issuerFor(clientId),
          jwks_uri: `https://api.workos.com/sso/jwks/${clientId}`,
        });
      }
      throw new Error(`unexpected outbound request in a test: ${url}`);
    });
  }

  jwksRequests(): number {
    return this.requests.filter((url) => url.includes("/sso/jwks/")).length;
  }
}

export interface TokenOptions {
  sub?: string | null;
  clientId?: string;
  issuer?: string;
  /** Seconds from now; negative is expired. null omits `exp`. */
  expiresIn?: number | null;
  key: SigningKey;
  kid?: string;
  /** The WorkOS session. Defaults to one per person; null omits `sid`. */
  sid?: string | null;
}

/** One session per person unless a test asks for another. */
export const defaultSession = (sub: string) => `session_${sub.replace(/[^A-Za-z0-9_]/g, "_")}`;

export async function mintToken(options: TokenOptions): Promise<string> {
  const clientId = options.clientId ?? CLIENT_ID;
  const now = Math.floor(Date.now() / 1000);
  const sid = options.sid === undefined ? defaultSession(options.sub ?? "user_test_default") : options.sid;
  const claims: Record<string, unknown> = { client_id: clientId };
  if (sid !== null) claims.sid = sid;
  const jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: options.kid ?? options.key.kid, typ: "JWT" })
    .setIssuer(options.issuer ?? issuerFor(clientId))
    .setIssuedAt(now - 5);
  if (options.sub !== null) jwt.setSubject(options.sub ?? "user_test_default");
  if (options.expiresIn !== null) jwt.setExpirationTime(now + (options.expiresIn ?? 300));
  return jwt.sign(options.key.privateKey);
}

export interface CallOptions {
  method?: string;
  token?: string | null;
  device?: string | null;
  body?: unknown;
  /** Sent as they are, instead of a body in JSON. */
  bytes?: Uint8Array<ArrayBuffer>;
  headers?: Record<string, string>;
}

export async function call(path: string, options: CallOptions = {}): Promise<Response> {
  const headers = new Headers(options.headers);
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  if (options.device) headers.set("x-bridge-device", options.device);
  let body: string | Uint8Array<ArrayBuffer> | undefined = options.bytes;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(options.body);
  }
  return exports.default.fetch(
    new Request(`https://cloud.test${path}`, { method: options.method ?? "GET", headers, body }),
  );
}

export async function callJson<T = Record<string, unknown>>(
  path: string,
  options: CallOptions = {},
): Promise<{ status: number; body: T }> {
  const response = await call(path, options);
  return { status: response.status, body: (await response.json()) as T };
}

export interface MeBody {
  person: { id: string; email: string | null; name: string | null };
  owners: { id: string; kind: string; name: string; org_id: string | null; role: string }[];
  devices: { id: string; name: string; revoked_at: string | null }[];
}

export interface SignedIn {
  token: string;
  device: string;
  ownerId: string;
}

/** Sign a person in on one device: `/me`, then register the device. */
export async function signIn(
  key: SigningKey,
  sub: string,
  device: string,
  sid?: string,
): Promise<SignedIn> {
  const token = await mintToken({ key, sub, sid });
  const me = await callJson<MeBody>("/v1/me", { token, device });
  if (me.status !== 200) throw new Error(`/me answered ${me.status}`);
  const personal = me.body.owners.find((owner) => owner.kind === "person");
  if (!personal) throw new Error("no personal owner");
  const registered = await call("/v1/devices", {
    method: "POST",
    token,
    device,
    body: { id: device, name: "Test Mac", platform: "macos" },
  });
  if (registered.status !== 201 && registered.status !== 200) {
    throw new Error(`device registration answered ${registered.status}`);
  }
  return { token, device, ownerId: personal.id };
}

export async function count(table: string, where = "1 = 1", ...binds: unknown[]): Promise<number> {
  const row = await env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`)
    .bind(...binds)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Rows in every directory table: proof a refused request wrote nothing. */
export async function directoryRowCount(): Promise<number> {
  const tables = ["persons", "owners", "memberships", "devices", "audit_events", "organizations"];
  const counts = await Promise.all(tables.map((table) => count(table)));
  return counts.reduce((sum, n) => sum + n, 0);
}

export function change(overrides: Partial<Change> = {}): Change {
  return {
    collection: "settings",
    id: "theme",
    scope_key: "account",
    schema_version: 1,
    payload: { value: "dark" },
    base_rev: 0,
    deleted: false,
    ...overrides,
  };
}

export async function push(who: SignedIn, changes: Change[], ownerId = who.ownerId) {
  return callJson<{ results: Record<string, unknown>[] }>(`/v1/owners/${ownerId}/records:push`, {
    method: "POST",
    token: who.token,
    device: who.device,
    body: { device_id: who.device, changes },
  });
}

export interface PulledRecord {
  collection: string;
  id: string;
  payload: unknown;
  rev: number;
  seq: number;
  deleted: boolean;
  deleted_at: string | null;
  updated_by_device: string;
}

export async function pull(who: SignedIn, query = "", ownerId = who.ownerId) {
  return callJson<{ records: PulledRecord[]; next_after: number; has_more: boolean }>(
    `/v1/owners/${ownerId}/records${query}`,
    { token: who.token, device: who.device },
  );
}

/**
 * Stand in for `bridge-pages`' revocation queue (`PAGES_PURGE`) and record
 * every batch of tags `bridge-cloud` sends it. Call the returned function to
 * remove it again.
 */
export function recordPurges(): { tags: string[][]; stop: () => void } {
  const target = env as unknown as { PAGES_PURGE?: { enqueueTags(tags: string[]): Promise<void> } };
  const tags: string[][] = [];
  target.PAGES_PURGE = {
    enqueueTags: async (batch: string[]) => {
      tags.push([...batch]);
    },
  };
  return { tags, stop: () => delete target.PAGES_PURGE };
}

/**
 * Makes a telemetry store's `method` throw what Cloudflare throws when the
 * object's queue is too long, after `passing` calls that run, until the
 * returned function puts it back. RPC finds methods on the class, so the
 * prototype is what changes.
 */
export async function overloadStore(stub: DurableObjectStub<OrgTelemetry>, method: "ingest" | "ingestMany" | "roster", passing = 0): Promise<() => void> {
  let prototype: OrgTelemetry | null = null;
  await runInDurableObject(stub, (instance: OrgTelemetry) => {
    prototype = Object.getPrototypeOf(instance) as OrgTelemetry;
  });
  if (prototype === null) throw new Error("no telemetry store");
  const original = Reflect.get(prototype, method) as (...args: unknown[]) => unknown;
  let calls = 0;
  const spy = vi.spyOn(prototype as OrgTelemetry, method).mockImplementation(function (this: OrgTelemetry, ...args: unknown[]) {
    calls += 1;
    if (calls <= passing) return Reflect.apply(original, this, args) as never;
    throw new Error("Durable Object is overloaded. Requests queued for too long.");
  });
  return () => spy.mockRestore();
}
