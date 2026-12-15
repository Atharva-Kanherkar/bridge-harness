/**
 * Page tokens (A6, `page_tok`): a short-lived key a cloud sandbox agent
 * uses to read and write one page's updates and upload its images, and
 * nothing else. A person who can edit the page mints one for a harness; it
 * is signed (HMAC-SHA256 under `PAGE_TOKEN_KEY`), lives at most an hour,
 * and every use rechecks what minting checked, so it stops at once when the
 * minter loses the page, the organization turns agent publishing off or
 * changes policy, sharing changes, the page is taken down, or someone
 * revokes it.
 *
 * `pt1.<payload b64url>.<signature b64url>`; the signature covers
 * `pt1.<payload>`. The payload names its key (`kid`), so a rotated key
 * (`PAGE_TOKEN_KEY_PREV`) still verifies the tokens it signed, for at most
 * their hour.
 */
import { newArtifactScopedId, PAGE_TOKEN_ID } from "./artifact-ids";
import { agentApproved, agentOf, artifactPolicy, governingOrg, requireAgentAllowed } from "./artifacts";
import { iso } from "./bytes";
import { newAuditId, parsePolicy } from "./directory";
import type { Env } from "./env";
import { badRequest, HttpError, json, notFound, unauthorized } from "./http";
import { enforceNotesPolicy, getCloudPage, pageAccess, primary, type PageAccess } from "./page-access";
import { parsePageId } from "./pages";
import { publicPolicy } from "./policy";
import type { Context } from "./routes";
import { readJson, strictObject } from "./validate";

export const PAGE_TOKEN_LIMITS = {
  /** Default and longest life of a token. */
  maxTtlSeconds: 3600,
  minTtlSeconds: 60,
} as const;

export type PageScope = "page:read" | "page:write" | "asset:upload";
const SCOPES: readonly PageScope[] = ["page:read", "page:write", "asset:upload"];
const HARNESS = /^[a-z0-9_-]{1,32}$/;
const PREFIX = "pt1";
const encoder = new TextEncoder();

export interface PageToken {
  kid: string;
  jti: string;
  page_id: string;
  owner_id: string;
  /** The organization that governed the page when it was minted. */
  org_id: string | null;
  minted_by: string;
  /** `agent:<harness>`: what every push made with it is stored as. */
  actor: string;
  scopes: PageScope[];
  /** The page's artifact's grant epoch when minted; null when it had none. */
  grant_epoch: number | null;
  authz_epoch: number;
  policy_epoch: number | null;
  iat: number;
  exp: number;
}

function base64url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  try {
    const raw = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(raw, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

interface SigningKey {
  kid: string;
  key: CryptoKey;
}

async function keyFrom(secret: string | undefined): Promise<SigningKey | null> {
  if (!secret) return null;
  const bytes = fromBase64url(secret.trim().replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
  if (!bytes || bytes.length < 32) return null;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const kid = Array.from(digest.slice(0, 4), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  return { kid, key };
}

/** Whether tokens can be minted here: `PAGE_TOKEN_KEY` holds at least 32 bytes. */
export async function pageTokensReady(env: Pick<Env, "PAGE_TOKEN_KEY">): Promise<boolean> {
  return (await keyFrom(env.PAGE_TOKEN_KEY)) !== null;
}

export async function signPageToken(env: Pick<Env, "PAGE_TOKEN_KEY">, claims: Omit<PageToken, "kid">): Promise<string> {
  const signing = await keyFrom(env.PAGE_TOKEN_KEY);
  if (!signing) throw new HttpError(503, "tokens_unavailable");
  const payload = base64url(encoder.encode(JSON.stringify({ ...claims, kid: signing.kid })));
  const signed = `${PREFIX}.${payload}`;
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", signing.key, encoder.encode(signed)));
  return `${signed}.${base64url(signature)}`;
}

/** Whether this bearer value is shaped like a page token (not whether it is valid). */
export function isPageToken(bearer: string): boolean {
  return bearer.startsWith(`${PREFIX}.`);
}

function claimsOf(value: unknown): PageToken | null {
  if (typeof value !== "object" || value === null) return null;
  const claims = value as Record<string, unknown>;
  const int = (key: string) => typeof claims[key] === "number" && Number.isSafeInteger(claims[key]);
  const intOrNull = (key: string) => claims[key] === null || int(key);
  const str = (key: string) => typeof claims[key] === "string";
  const ok =
    str("kid") &&
    str("jti") &&
    PAGE_TOKEN_ID.test(claims.jti as string) &&
    str("page_id") &&
    str("owner_id") &&
    (claims.org_id === null || str("org_id")) &&
    str("minted_by") &&
    str("actor") &&
    /^agent:[a-z0-9_-]{1,32}$/.test(claims.actor as string) &&
    Array.isArray(claims.scopes) &&
    (claims.scopes as unknown[]).every((scope) => SCOPES.includes(scope as PageScope)) &&
    intOrNull("grant_epoch") &&
    int("authz_epoch") &&
    intOrNull("policy_epoch") &&
    int("iat") &&
    int("exp");
  return ok ? (claims as unknown as PageToken) : null;
}

/** A page token's claims when its signature (by the current or previous key) holds and it has not expired; else null. */
export async function verifyPageToken(env: Pick<Env, "PAGE_TOKEN_KEY" | "PAGE_TOKEN_KEY_PREV">, bearer: string, now: number): Promise<PageToken | null> {
  const parts = bearer.split(".");
  if (parts.length !== 3 || parts[0] !== PREFIX) return null;
  const payloadBytes = fromBase64url(parts[1] ?? "");
  const signature = fromBase64url(parts[2] ?? "");
  if (!payloadBytes || !signature) return null;
  let claims: PageToken | null;
  try {
    claims = claimsOf(JSON.parse(new TextDecoder().decode(payloadBytes)));
  } catch {
    return null;
  }
  if (!claims) return null;
  const keys = [await keyFrom(env.PAGE_TOKEN_KEY), await keyFrom(env.PAGE_TOKEN_KEY_PREV)];
  const signing = keys.find((key) => key?.kid === claims.kid);
  if (!signing) return null;
  const valid = await crypto.subtle.verify("HMAC", signing.key, signature, encoder.encode(`${PREFIX}.${parts[1]}`));
  if (!valid) return null;
  const seconds = Math.floor(now / 1000);
  if (claims.exp <= seconds || claims.iat > seconds + 60) return null;
  return claims;
}

/** The scope a route a page token may call needs, by its logged name. */
export function scopeFor(routeName: string): PageScope | null {
  switch (routeName) {
    case "/v1/pages/:page_id/updates:push":
      return "page:write";
    case "/v1/pages/:page_id/updates":
    case "/v1/pages/:page_id/state/:sha256":
    case "/v1/pages/:page_id/assets/:sha256":
      return "page:read";
    case "/v1/pages/:page_id/assets:presign":
    case "/v1/pages/:page_id/assets:commit":
      return "asset:upload";
    default:
      return null;
  }
}

interface Live {
  grant_epoch: number | null;
  takedown: boolean;
  authz_epoch: number | null;
  policy_epoch: number | null;
  policy: string | null;
}

/** What a token's checks compare against, read on the D1 primary. */
async function liveState(db: D1Database, pageId: string, personId: string, orgId: string | null): Promise<Live> {
  const row = await db
    .prepare(
      `SELECT
         (SELECT grant_epoch FROM artifacts WHERE page_id = ?1 AND deleted_at IS NULL) AS grant_epoch,
         (SELECT takedown_at IS NOT NULL FROM artifacts WHERE page_id = ?1 AND deleted_at IS NULL) AS takedown,
         (SELECT authz_epoch FROM persons WHERE id = ?2) AS authz_epoch,
         (SELECT policy_epoch FROM organizations WHERE id = ?3) AS policy_epoch,
         (SELECT policy FROM organizations WHERE id = ?3) AS policy`,
    )
    .bind(pageId, personId, orgId)
    .first<{ grant_epoch: number | null; takedown: number | null; authz_epoch: number | null; policy_epoch: number | null; policy: string | null }>();
  return {
    grant_epoch: row?.grant_epoch ?? null,
    takedown: row?.takedown === 1,
    authz_epoch: row?.authz_epoch ?? null,
    policy_epoch: row?.policy_epoch ?? null,
    policy: row?.policy ?? null,
  };
}

function room(env: Env, pageId: string) {
  return env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(pageId));
}

/**
 * Every use of a page token: the same checks minting made, against now.
 * Any that fails answers 401, the same for each, so a sandbox learns only
 * that its key no longer works.
 */
export async function requirePageTokenLive(env: Env, token: PageToken, pageId: string, scope: PageScope | null): Promise<void> {
  if (pageId !== token.page_id || scope === null || !token.scopes.includes(scope)) throw unauthorized();
  const db = primary(env);
  // The minter must still edit the page, its owner and governing org must not
  // have changed since minting, and its organization must still sync notes.
  let access: PageAccess;
  try {
    access = await pageAccess(env, token.minted_by, token.page_id, "editor");
    await enforceNotesPolicy(db, access);
  } catch {
    throw unauthorized();
  }
  if (access.page.owner_id !== token.owner_id) throw unauthorized();
  const orgId = await governingOrg(db, access.page.owner_id, access.page.org_id);
  if (orgId !== token.org_id) throw unauthorized();
  const live = await liveState(db, token.page_id, token.minted_by, orgId);
  const policy = orgId === null ? null : publicPolicy(parsePolicy(live.policy));
  const stale =
    live.grant_epoch !== token.grant_epoch ||
    live.takedown ||
    live.authz_epoch !== token.authz_epoch ||
    (orgId !== null && live.policy_epoch !== token.policy_epoch) ||
    policy?.artifact_agent_publish === "off";
  if (stale) throw unauthorized();
  if (await room(env, token.page_id).tokenRevoked(token.jti)) throw unauthorized();
}

function auditPage(db: D1Database, orgId: string | null, ctx: Context, action: "artifact.token_mint" | "artifact.token_revoke", pageId: string, detail: Record<string, unknown>) {
  return db
    .prepare(
      `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'page', ?6, ?7, ?8)`,
    )
    .bind(newAuditId(), orgId, ctx.caller.personId, ctx.deviceId, action, pageId, JSON.stringify(detail), iso(ctx.now));
}

/**
 * POST /v1/pages/:page_id/tokens `{harness, ttl_seconds?}`: a page token
 * for an agent, by a person who edits the page. Answers `{token, jti,
 * expires_at}` once; the token is never stored.
 */
export async function mintPageTokenHandler(ctx: Context): Promise<Response> {
  const pageId = parsePageId(ctx.params[0]);
  const body = strictObject(await readJson(ctx.request), ["harness", "ttl_seconds"], "body");
  if (typeof body.harness !== "string" || !HARNESS.test(body.harness)) throw badRequest("body.harness: lowercase letters, digits, - or _, at most 32");
  let ttl: number = PAGE_TOKEN_LIMITS.maxTtlSeconds;
  if (body.ttl_seconds !== undefined) {
    if (typeof body.ttl_seconds !== "number" || !Number.isSafeInteger(body.ttl_seconds) || body.ttl_seconds <= 0) {
      throw badRequest("body.ttl_seconds: a positive whole number");
    }
    ttl = Math.min(Math.max(body.ttl_seconds, PAGE_TOKEN_LIMITS.minTtlSeconds), PAGE_TOKEN_LIMITS.maxTtlSeconds);
  }
  if (!(await pageTokensReady(ctx.env))) throw new HttpError(503, "tokens_unavailable");
  const db = primary(ctx.env);
  const access = await pageAccess(ctx.env, ctx.caller.personId, pageId, "editor");
  await enforceNotesPolicy(db, access);
  const orgId = await governingOrg(db, access.page.owner_id, access.page.org_id);
  const policy = await artifactPolicy(db, orgId);
  if (policy?.artifact_agent_publish === "off") {
    throw new HttpError(403, "policy_agent_publish_off", "Your organization does not let agents publish or share pages.");
  }
  if (agentOf(ctx) !== null && !agentApproved(ctx)) {
    throw new HttpError(403, "policy_agent_publish_needs_approval", "Approve minting a page token in Bridge.");
  }
  const live = await liveState(db, pageId, ctx.caller.personId, orgId);
  if (live.takedown) throw new HttpError(403, "takedown_active");
  if (live.authz_epoch === null) throw notFound();
  const iat = Math.floor(ctx.now / 1000);
  const claims: Omit<PageToken, "kid"> = {
    jti: newArtifactScopedId("ptok"),
    page_id: pageId,
    owner_id: access.page.owner_id,
    org_id: orgId,
    minted_by: ctx.caller.personId,
    actor: `agent:${body.harness}`,
    scopes: [...SCOPES],
    grant_epoch: live.grant_epoch,
    authz_epoch: live.authz_epoch,
    policy_epoch: orgId === null ? null : live.policy_epoch,
    iat,
    exp: iat + ttl,
  };
  const token = await signPageToken(ctx.env, claims);
  const expiresAt = iso(claims.exp * 1000);
  await room(ctx.env, pageId).issueToken(claims.jti, ctx.caller.personId, expiresAt, iso(ctx.now));
  await auditPage(db, orgId, ctx, "artifact.token_mint", pageId, { jti: claims.jti, harness: body.harness, expires_at: expiresAt }).run();
  return json(201, { token, jti: claims.jti, expires_at: expiresAt });
}

/** Whether `personId` administers `orgId` (`org_owner` or `org_admin`). */
async function isOrgAdmin(db: D1Database, personId: string, orgId: string | null): Promise<boolean> {
  if (orgId === null) return false;
  const row = await db
    .prepare(
      `SELECT 1 AS ok FROM memberships m JOIN owners o ON o.id = m.owner_id
       WHERE m.person_id = ?1 AND o.kind = 'org' AND o.org_id = ?2 AND o.deleted_at IS NULL
         AND m.role IN ('org_owner', 'org_admin')`,
    )
    .bind(personId, orgId)
    .first();
  return row !== null;
}

/**
 * DELETE /v1/pages/:page_id/tokens/:jti: stop a page token now. Its minter
 * may, and so may the page's owner or an admin of its governing organization.
 */
export async function revokePageTokenHandler(ctx: Context): Promise<Response> {
  const pageId = parsePageId(ctx.params[0]);
  const jti = ctx.params[1] ?? "";
  if (!PAGE_TOKEN_ID.test(jti)) throw notFound();
  const db = primary(ctx.env);
  const page = await getCloudPage(db, pageId);
  if (!page) throw notFound();
  const orgId = await governingOrg(db, page.owner_id, page.org_id);
  const access = await pageAccess(ctx.env, ctx.caller.personId, pageId, "viewer").catch(() => null);
  const orgAdmin = await isOrgAdmin(db, ctx.caller.personId, orgId);
  if (!access && !orgAdmin) throw notFound();
  requireAgentAllowed(ctx, await artifactPolicy(db, orgId));
  const at = iso(ctx.now);
  const issued = await room(ctx.env, pageId).issuedToken(jti, at);
  if (!issued) throw notFound();
  if (issued.minted_by !== ctx.caller.personId && access?.role !== "owner" && !orgAdmin) throw notFound();
  await room(ctx.env, pageId).revokeToken(jti, issued.expires_at, at);
  await auditPage(db, orgId, ctx, "artifact.token_revoke", pageId, { jti }).run();
  return json(200, { revoked: true, jti });
}
