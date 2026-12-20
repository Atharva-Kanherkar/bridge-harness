import { toHex } from "./bytes";
import { auditStatement, parsePolicy, type OrgPolicy } from "./directory";
import { badRequest, HttpError, json, notFound } from "./http";
import { requireOrgAdminView } from "./orgs";
import type { Context } from "./routes";
import { readJson, strictQuery } from "./validate";

/**
 * Ingest keys (Team Dashboard 18): what CI and machines without Bridge send
 * OpenTelemetry with. An org owner or admin creates one; its token is shown
 * once, and D1 keeps only the SHA-256 of its secret. A key with an `identity`
 * reports as one service row per identity (`svc:<hash>`); without one, each event must name
 * a managed person by email. Org owners and admins only: anyone else gets the
 * same 404 as on Seats.
 */

export const MAX_LIVE_KEYS = 50;
const TOKEN = /^bik1\.(ik_[0-9a-f]{24})\.([A-Za-z0-9_-]{43})$/;
const KEY_ID = /^ik_[0-9a-f]{24}$/;
const IDENTITY = /^[A-Za-z0-9._:/-]{1,64}$/;
const REPO = /^([A-Za-z0-9._-]{1,100})\/([A-Za-z0-9._-]{1,100})$/;
const CREATE_KEYS = ["label", "identity", "repo", "claude_billing"];
/** How the people behind a key pay for Claude Code, which its telemetry does not say. */
export const CLAUDE_BILLING = ["subscription", "api_key", "unknown"] as const;
export type ClaudeBilling = (typeof CLAUDE_BILLING)[number];

/**
 * The person row a key with an identity reports as: one per identity in the
 * organization, so a new key for the same identity keeps its history. A hash,
 * because an identity may hold '/', which a URL path segment cannot.
 */
export async function serviceId(orgId: string, identity: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${orgId}\n${identity}`));
  return `svc:${toHex(digest).slice(0, 24)}`;
}
export const isServiceId = (personId: string) => personId.startsWith("svc:");

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hashSecret(secret: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)));
}

function printable(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return value.trim().length > 0;
}

export interface IngestKeyInput {
  label: string;
  identity: string | null;
  repo: string | null;
  claudeBilling: ClaudeBilling;
}

export function parseKeyInput(body: unknown): IngestKeyInput {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw badRequest("body: an object");
  const raw = body as Record<string, unknown>;
  const extra = Object.keys(raw).find((key) => !CREATE_KEYS.includes(key));
  if (extra !== undefined) throw badRequest("body: only label, identity, repo and claude_billing");
  const { label, identity, repo, claude_billing: billing } = raw;
  if (typeof label !== "string" || label.length === 0 || label.length > 64 || !printable(label)) {
    throw badRequest("body.label: printable text of 1 to 64 characters");
  }
  if (identity !== undefined && (typeof identity !== "string" || !IDENTITY.test(identity))) {
    throw badRequest("body.identity: 1 to 64 of letters, digits, '.', '_', ':', '/' or '-'");
  }
  let repository: string | null = null;
  if (repo !== undefined) {
    const match = typeof repo === "string" ? REPO.exec(repo) : null;
    if (!match || match.slice(1).some((part) => part === "." || part === "..")) throw badRequest("body.repo: owner/name");
    repository = match[0].toLowerCase();
  }
  if (billing !== undefined && !CLAUDE_BILLING.includes(billing as ClaudeBilling)) {
    throw badRequest("body.claude_billing: subscription, api_key or unknown");
  }
  return {
    label,
    identity: typeof identity === "string" ? identity : null,
    repo: repository,
    claudeBilling: billing === undefined ? "unknown" : (billing as ClaudeBilling),
  };
}

interface KeyRow {
  id: string;
  label: string;
  identity: string | null;
  repo: string | null;
  claude_billing: ClaudeBilling;
  created_by: string;
  created_by_name: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  accepted_events: number;
  unmatched_events: number;
}

const VIEW_COLUMNS = `k.id, k.label, k.identity, k.repo, k.claude_billing, k.created_by, p.name AS created_by_name, k.created_at,
  k.last_used_at, k.revoked_at, k.accepted_events, k.unmatched_events`;

async function keyView(db: D1Database, orgId: string, keyId: string): Promise<KeyRow | null> {
  return db
    .prepare(`SELECT ${VIEW_COLUMNS} FROM ingest_keys k LEFT JOIN persons p ON p.id = k.created_by WHERE k.id = ?1 AND k.org_id = ?2`)
    .bind(keyId, orgId)
    .first<KeyRow>();
}

const nowIso = (ctx: Context) => new Date(ctx.now).toISOString();

/** GET /v1/organizations/:org_id/ingest-keys: every key, live and revoked, newest first. */
export async function listIngestKeysHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOrgAdminView(ctx);
  const { results } = await ctx.env.DB.prepare(
    `SELECT ${VIEW_COLUMNS} FROM ingest_keys k LEFT JOIN persons p ON p.id = k.created_by
     WHERE k.org_id = ?1 ORDER BY k.created_at DESC, k.id DESC`,
  )
    .bind(access.org.id)
    .all<KeyRow>();
  return json(200, { keys: results });
}

/** POST /v1/organizations/:org_id/ingest-keys: the key and its token, which no later answer repeats. */
export async function createIngestKeyHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOrgAdminView(ctx);
  const input = parseKeyInput(await readJson(ctx.request, 4096));
  const orgId = access.org.id;
  const id = `ik_${toHex(crypto.getRandomValues(new Uint8Array(12)))}`;
  const secret = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const now = nowIso(ctx);
  const db = ctx.env.DB;
  // The limit is checked in the same statement as the insert, so two creates at once cannot pass it together.
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO ingest_keys (id, org_id, label, identity, repo, claude_billing, secret_hash, created_by, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?10, ?6, ?7, ?8
         WHERE (SELECT COUNT(*) FROM ingest_keys WHERE org_id = ?2 AND revoked_at IS NULL) < ?9`,
      )
      .bind(id, orgId, input.label, input.identity, input.repo, await hashSecret(secret), ctx.caller.personId, now, MAX_LIVE_KEYS, input.claudeBilling),
    auditStatement(
      db,
      { action: "ingest_key.create", targetId: access.orgOwnerId, detail: { key_id: id, label: input.label, identity: input.identity, repo: input.repo, claude_billing: input.claudeBilling } },
      { personId: ctx.caller.personId, deviceId: ctx.deviceId },
      now,
      // The key id is generated here, never read from the request.
      `EXISTS (SELECT 1 FROM ingest_keys WHERE id = '${id}')`,
    ),
  ]);
  if ((inserted?.meta.changes ?? 0) === 0) throw new HttpError(409, "too_many_keys");
  const view = await keyView(db, orgId, id);
  return json(201, { key: view, token: `bik1.${id}.${secret}` });
}

/** DELETE /v1/organizations/:org_id/ingest-keys/:key_id */
export async function revokeIngestKeyHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await requireOrgAdminView(ctx);
  const keyId = ctx.params[1] ?? "";
  if (!KEY_ID.test(keyId)) throw notFound();
  const orgId = access.org.id;
  const db = ctx.env.DB;
  const now = nowIso(ctx);
  const held = await db
    .prepare("SELECT label, identity, revoked_at FROM ingest_keys WHERE id = ?1 AND org_id = ?2")
    .bind(keyId, orgId)
    .first<{ label: string; identity: string | null; revoked_at: string | null }>();
  if (!held) throw notFound();
  if (held.revoked_at !== null) throw new HttpError(409, "key_revoked");
  // The revoke and its audit row commit together, or neither does: a retry after a failure finds the key live.
  const [updated] = await db.batch([
    db
      .prepare("UPDATE ingest_keys SET revoked_at = ?3, revoked_by = ?4 WHERE id = ?1 AND org_id = ?2 AND revoked_at IS NULL")
      .bind(keyId, orgId, now, ctx.caller.personId),
    auditStatement(
      db,
      { action: "ingest_key.revoke", targetId: access.orgOwnerId, detail: { key_id: keyId, label: held.label, identity: held.identity } },
      { personId: ctx.caller.personId, deviceId: ctx.deviceId },
      now,
      "changes() = 1",
    ),
  ]);
  // Another admin's revoke landed between the read and the batch.
  if ((updated?.meta.changes ?? 0) === 0) throw new HttpError(409, "key_revoked");
  return json(200, { key: await keyView(db, orgId, keyId) });
}

/** A live key and its organization, as a request with its token may use them. */
export interface IngestKey {
  id: string;
  orgId: string;
  identity: string | null;
  repo: string | null;
  claudeBilling: ClaudeBilling;
  policy: OrgPolicy;
}

/**
 * Key ids this Worker instance found revoked, unknown, or of a deleted
 * organization. None of them comes back, so an exporter still sending with
 * one costs no D1 read after its first. Cleared when full, so it stays small.
 */
const DEAD_KEYS = new Set<string>();
const DEAD_KEYS_MAX = 10_000;
function rememberDead(id: string): void {
  if (DEAD_KEYS.size >= DEAD_KEYS_MAX) DEAD_KEYS.clear();
  DEAD_KEYS.add(id);
}

/**
 * The live key a bearer token names, or null: a missing, malformed, unknown or
 * revoked key, a wrong secret, or a deleted organization all look the same.
 */
export async function authenticateIngestKey(db: D1Database, authorization: string | null): Promise<IngestKey | null> {
  // People type this header into exporter settings by hand, and the scheme is case-insensitive (RFC 9110).
  const bearer = /^bearer\s/i.test(authorization ?? "") ? (authorization ?? "").slice(7).trim() : "";
  const match = TOKEN.exec(bearer);
  if (!match) return null;
  const [, id, secret] = match as unknown as [string, string, string];
  if (DEAD_KEYS.has(id)) return null;
  const row = await db
    .prepare(
      `SELECT k.id, k.org_id, k.identity, k.repo, k.claude_billing, k.secret_hash, org.policy
       FROM ingest_keys k JOIN organizations org ON org.id = k.org_id AND org.deleted_at IS NULL
       WHERE k.id = ?1 AND k.revoked_at IS NULL`,
    )
    .bind(id)
    .first<{
      id: string;
      org_id: string;
      identity: string | null;
      repo: string | null;
      claude_billing: ClaudeBilling;
      secret_hash: string;
      policy: string | null;
    }>();
  if (!row) rememberDead(id);
  const presented = new TextEncoder().encode(await hashSecret(secret));
  const stored = new TextEncoder().encode(row?.secret_hash ?? "0".repeat(64));
  const same = presented.byteLength === stored.byteLength && crypto.subtle.timingSafeEqual(presented, stored);
  if (!row || !same) return null;
  return { id: row.id, orgId: row.org_id, identity: row.identity, repo: row.repo, claudeBilling: row.claude_billing, policy: parsePolicy(row.policy) };
}

/** What one request did with a key's events. */
export async function recordKeyUse(db: D1Database, keyId: string, now: string, accepted: number, unmatched: number): Promise<void> {
  await db
    .prepare(
      `UPDATE ingest_keys SET last_used_at = ?2, accepted_events = accepted_events + ?3, unmatched_events = unmatched_events + ?4
       WHERE id = ?1`,
    )
    .bind(keyId, now, accepted, unmatched)
    .run();
}

/** The identities of the organization's service rows among `personIds`, by row id. */
export async function serviceNames(db: D1Database, orgId: string, personIds: string[]): Promise<Map<string, string>> {
  const wanted = new Set(personIds.filter(isServiceId));
  if (wanted.size === 0) return new Map();
  const { results } = await db
    .prepare("SELECT DISTINCT identity FROM ingest_keys WHERE org_id = ?1 AND identity IS NOT NULL")
    .bind(orgId)
    .all<{ identity: string }>();
  const names = new Map<string, string>();
  for (const { identity } of results) {
    const id = await serviceId(orgId, identity);
    if (wanted.has(id)) names.set(id, identity);
  }
  return names;
}

/** Events the organization's keys could not attribute to anyone, all time. */
export async function unmatchedEvents(db: D1Database, orgId: string): Promise<number> {
  const row = await db
    .prepare("SELECT TOTAL(unmatched_events) AS total FROM ingest_keys WHERE org_id = ?1")
    .bind(orgId)
    .first<{ total: number }>();
  return row?.total ?? 0;
}
