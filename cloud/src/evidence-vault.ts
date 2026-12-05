import type { PublicContext } from "./companion";
import { ownerAccess, type OwnerAccess } from "./directory";
import type { Env } from "./env";
import { badRequest, HttpError, json, notFound } from "./http";
import { DEFAULT_EVIDENCE_RETENTION_DAYS, EVIDENCE_RETENTION_CHOICES } from "./policy";
import type { Context } from "./routes";
import { OWNER_ID, readBody, strictQuery } from "./validate";

/**
 * The evidence vault: scrubbed Factory verifier artifacts (logs, reports,
 * screenshots, traces) a desktop uploads, kept in R2 for the retention its
 * organization's policy sets, and read through short-lived signed links.
 *
 * Objects live at `ttl-<days>/<owner_id>/<sha256>` so an R2 lifecycle rule
 * per prefix can expire them (cloud/README.md). Lifecycle deletion lags by up
 * to a day, so every read also checks the object's own `expiresAt` and the
 * daily cron (`purgeExpiredEvidence`) deletes whatever is past it.
 *
 * Links are HMAC-SHA256 over the owner, the digest and the link's expiry,
 * after Cloudflare's "Sign requests" Workers example: checked with
 * `crypto.subtle.verify`, which compares in constant time.
 */

export const MAX_EVIDENCE_BYTES = 25 * 1024 * 1024;
/** The longest a link lives. */
export const MAX_LINK_SECONDS = 15 * 60;
const SHA256 = /^[0-9a-f]{64}$/;
const KINDS = new Set(["log", "junit", "sast", "trace", "har", "cast", "screenshot", "video", "archive"]);
const CONTENT_TYPES = new Set([
  "text/plain",
  "application/json",
  "application/xml",
  "text/xml",
  "application/x-asciicast",
  "image/png",
  "image/jpeg",
  "video/webm",
  "video/mp4",
  "application/zip",
]);

function vault(env: Env): { bucket: R2Bucket; secret: string } {
  if (!env.EVIDENCE || !env.EVIDENCE_LINK_SECRET) throw new HttpError(503, "evidence_unavailable");
  return { bucket: env.EVIDENCE, secret: env.EVIDENCE_LINK_SECRET };
}

/** The owner in the path, or the 404 an unknown owner gets. */
async function access(ctx: Context): Promise<OwnerAccess> {
  const ownerId = ctx.params[0] ?? "";
  if (!OWNER_ID.test(ownerId)) throw notFound();
  const found = await ownerAccess(ctx.env.DB, ctx.caller.personId, ownerId);
  if (!found) throw notFound();
  return found;
}

function digestParam(value: string | undefined): string {
  if (!value || !SHA256.test(value)) throw notFound();
  return value;
}

export function retentionDays(found: OwnerAccess): number {
  const days = found.owner.org_id === null ? DEFAULT_EVIDENCE_RETENTION_DAYS : found.policy?.evidence_retention_days;
  return EVIDENCE_RETENTION_CHOICES.includes(days as never) ? (days as number) : DEFAULT_EVIDENCE_RETENTION_DAYS;
}

const keyFor = (days: number, ownerId: string, sha256: string) => `ttl-${days}/${ownerId}/${sha256}`;

/** The stored object for an owner's digest, under whichever retention it was given. */
async function find(bucket: R2Bucket, ownerId: string, sha256: string): Promise<R2Object | null> {
  for (const days of EVIDENCE_RETENTION_CHOICES) {
    const head = await bucket.head(keyFor(days, ownerId, sha256));
    if (head) return head;
  }
  return null;
}

function expiresAt(object: R2Object): number {
  const at = Date.parse(object.customMetadata?.expiresAt ?? "");
  return Number.isFinite(at) ? at : 0;
}

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * PUT /v1/owners/:owner_id/evidence/:sha256 from a registered device that
 * may write to the owner. The body is the scrubbed artifact; its SHA-256
 * must be the one in the path.
 */
export async function putEvidence(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const found = await access(ctx);
  if (!found.canWrite) throw new HttpError(403, "role_required");
  const sha256 = digestParam(ctx.params[1]);
  const { bucket } = vault(ctx.env);
  const contentType = (ctx.request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!CONTENT_TYPES.has(contentType)) throw badRequest("content-type: not an evidence type");
  const kind = ctx.request.headers.get("x-bridge-evidence-kind") ?? "";
  if (!KINDS.has(kind)) throw badRequest("x-bridge-evidence-kind: not an evidence kind");
  const body = await readBody(ctx.request, MAX_EVIDENCE_BYTES);
  if (hex(await crypto.subtle.digest("SHA-256", body)) !== sha256) {
    throw new HttpError(400, "digest_mismatch", "The body's SHA-256 is not the one in the path.");
  }
  const days = retentionDays(found);
  const expires = new Date(ctx.now + days * 86_400_000).toISOString();
  await bucket.put(keyFor(days, found.owner.id, sha256), body, {
    httpMetadata: { contentType },
    customMetadata: { expiresAt: expires, orgId: found.owner.org_id ?? "", kind },
  });
  // The retention changed since an earlier upload: one copy, the new one.
  const stale = EVIDENCE_RETENTION_CHOICES.filter((other) => other !== days).map((other) => keyFor(other, found.owner.id, sha256));
  await bucket.delete(stale);
  return json(201, { sha256, size: body.byteLength, retention_days: days, expires_at: expires });
}

async function linkKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

const signed = (ownerId: string, sha256: string, exp: number) => new TextEncoder().encode(`${ownerId}\n${sha256}\n${exp}`);

function base64url(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(text)) return null;
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/") + "=");
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/**
 * POST /v1/owners/:owner_id/evidence/:sha256/link from any member: a link
 * that reads the object without a token for at most 15 minutes, and never
 * past the object's own expiry.
 */
export async function linkEvidence(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const found = await access(ctx);
  const sha256 = digestParam(ctx.params[1]);
  const { bucket, secret } = vault(ctx.env);
  const object = await find(bucket, found.owner.id, sha256);
  if (!object) throw notFound();
  const objectExpiry = expiresAt(object);
  if (objectExpiry <= ctx.now) throw new HttpError(410, "evidence_expired");
  const exp = Math.floor(Math.min(ctx.now + MAX_LINK_SECONDS * 1000, objectExpiry) / 1000);
  const sig = base64url(await crypto.subtle.sign("HMAC", await linkKey(secret), signed(found.owner.id, sha256, exp)));
  const origin = ctx.env.API_ORIGIN ?? ctx.url.origin;
  const url = `${origin}/v1/evidence/${found.owner.id}/${sha256}?exp=${exp}&sig=${sig}`;
  return json(200, { url, expires_at: new Date(exp * 1000).toISOString() });
}

/**
 * GET /v1/evidence/:owner_id/:sha256?exp=&sig=, no token: the bytes, when the
 * signature holds and neither the link nor the object has expired.
 */
export async function readEvidence(ctx: PublicContext): Promise<Response> {
  const query = strictQuery(ctx.url, ["exp", "sig"]);
  const ownerId = ctx.params[0] ?? "";
  const sha256 = ctx.params[1] ?? "";
  if (!OWNER_ID.test(ownerId) || !SHA256.test(sha256)) throw notFound();
  const { bucket, secret } = vault(ctx.env);
  const expText = query.get("exp") ?? "";
  const sig = fromBase64url(query.get("sig") ?? "");
  const exp = /^\d{1,12}$/.test(expText) ? Number(expText) : Number.NaN;
  if (!sig || !Number.isSafeInteger(exp)) throw new HttpError(403, "invalid_signature");
  const valid = await crypto.subtle.verify("HMAC", await linkKey(secret), sig, signed(ownerId, sha256, exp));
  if (!valid) throw new HttpError(403, "invalid_signature");
  if (exp * 1000 <= ctx.now) throw new HttpError(410, "link_expired");
  const head = await find(bucket, ownerId, sha256);
  if (!head) throw notFound();
  if (expiresAt(head) <= ctx.now) throw new HttpError(410, "evidence_expired");
  const object = await bucket.get(head.key);
  if (!object) throw notFound();
  return new Response(object.body, {
    status: 200,
    headers: {
      "content-type": object.httpMetadata?.contentType ?? "application/octet-stream",
      "content-length": String(object.size),
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
    },
  });
}

/** The most objects one cron run lists, so a run stays inside its limits. */
const PURGE_PAGE_LIMIT = 20;

/**
 * Delete objects past their `expiresAt`. The daily cron; R2 lifecycle rules
 * do the same, a day or so later. Returns how many went.
 */
export async function purgeExpiredEvidence(env: Env, now: number): Promise<number> {
  if (!env.EVIDENCE) return 0;
  let deleted = 0;
  for (const days of EVIDENCE_RETENTION_CHOICES) {
    let cursor: string | undefined;
    for (let page = 0; page < PURGE_PAGE_LIMIT; page += 1) {
      const listed = await env.EVIDENCE.list({ prefix: `ttl-${days}/`, cursor, include: ["customMetadata"] });
      const expired = listed.objects.filter((object) => expiresAt(object) <= now).map((object) => object.key);
      if (expired.length > 0) {
        await env.EVIDENCE.delete(expired);
        deleted += expired.length;
      }
      if (!listed.truncated) break;
      cursor = listed.cursor;
    }
  }
  return deleted;
}
