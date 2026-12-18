import { decodeUpdate } from "yjs";
import { PAGE_ID } from "./artifact-ids";
import { fromBase64, iso, toBase64, updateIdOf } from "./bytes";
import { ownerAccess } from "./directory";
import { badRequest, HttpError, json, notFound } from "./http";
import { peerColor } from "./live-frames";
import { MAX_CHANGES_LIMIT } from "./owner-catalog";
import {
  enforceNotesPolicy,
  getCloudPage,
  inheritedRole,
  notesPolicyCheck,
  pageAccess,
  primary,
  registerPage,
  type CloudPage,
} from "./page-access";
import { LIVE_IDENTITY_HEADER, type LiveIdentity, type PushUpdate } from "./page-room";
import type { Context } from "./routes";
import { LIMITS, OWNER_ID, queryInt, readJson, strictObject, strictQuery } from "./validate";

/**
 * Notes sync over Bridge Cloud (A1): push and pull a page's Yjs updates
 * through its `PageRoom`, read compacted state, and follow an owner's
 * `OwnerCatalog` feed. Design in `docs/artifacts.md` and issue #1457.
 */

export const PAGE_LIMITS = {
  maxUpdatesPerPush: 50,
  maxUpdateBytes: 512 * 1024,
  maxPushBytes: 4 * 1024 * 1024,
  /** Base64 grows 4/3, plus the JSON envelope. */
  maxPushBodyBytes: 6 * 1024 * 1024,
  maxPullLimit: 200,
  maxPullBytes: LIMITS.maxPullBytes,
  /** Metadata stamped more than this far ahead of the server clock is clamped to now. */
  maxClockSkewMs: 60_000,
} as const;

/** `<13-digit ms>-<6-digit counter>-<node>`, as `notes/doc.rs` stamps it. */
export const HLC = /^(\d{13})-\d{6}-[A-Za-z0-9._:-]{1,64}$/;
/** What may cross to Cloud as an actor: never a local session id. */
export const ACTOR = /^(person|system|agent:[a-z0-9_-]{1,32})$/;
const UPDATE_ID = /^[0-9a-f]{32}$/;

export function parsePageId(raw: string | undefined): string {
  let pageId: string;
  try {
    pageId = decodeURIComponent(raw ?? "");
  } catch {
    throw notFound();
  }
  if (!PAGE_ID.test(pageId)) throw notFound();
  return pageId;
}

/** Clamp an HLC whose wall clock runs more than a minute ahead of ours. */
export function clampHlc(hlc: string, now: number): string {
  const match = HLC.exec(hlc);
  if (!match) throw badRequest("updates[].hlc: invalid");
  const wall = Number(match[1]);
  if (wall <= now + PAGE_LIMITS.maxClockSkewMs) return hlc;
  return `${String(now).padStart(13, "0")}${hlc.slice(13)}`;
}

interface PushBody {
  owner_id: string;
  updates: PushUpdate[];
}

/** Parse and verify a push: every id recomputed, every update parsed, before the room sees any of it. */
export async function parsePushBody(body: unknown, now: number): Promise<PushBody> {
  const obj = strictObject(body, ["owner_id", "updates"], "body");
  const ownerId = obj.owner_id;
  if (typeof ownerId !== "string" || !OWNER_ID.test(ownerId)) throw badRequest("body.owner_id: invalid");
  const raw = obj.updates;
  if (!Array.isArray(raw) || raw.length === 0) throw badRequest("body.updates: expected a non-empty list");
  if (raw.length > PAGE_LIMITS.maxUpdatesPerPush) {
    throw badRequest(`body.updates: at most ${PAGE_LIMITS.maxUpdatesPerPush} per push`);
  }
  const updates: PushUpdate[] = [];
  let total = 0;
  for (const [index, item] of raw.entries()) {
    const where = `body.updates[${index}]`;
    const update = strictObject(item, ["update_id", "bytes", "hlc", "actor"], where);
    if (typeof update.update_id !== "string" || !UPDATE_ID.test(update.update_id)) {
      throw badRequest(`${where}.update_id: invalid`);
    }
    const bytes = typeof update.bytes === "string" ? fromBase64(update.bytes) : null;
    if (!bytes || bytes.byteLength === 0) throw badRequest(`${where}.bytes: expected base64`);
    if (bytes.byteLength > PAGE_LIMITS.maxUpdateBytes) throw new HttpError(413, "update_too_large");
    total += bytes.byteLength;
    if (total > PAGE_LIMITS.maxPushBytes) throw new HttpError(413, "body_too_large");
    if (typeof update.hlc !== "string" || update.hlc.length > 100) throw badRequest(`${where}.hlc: invalid`);
    const hlc = clampHlc(update.hlc, now);
    if (typeof update.actor !== "string" || !ACTOR.test(update.actor)) throw badRequest(`${where}.actor: invalid`);
    // The id names the bytes: a client cannot claim another update's id and
    // have a different update deduplicated away.
    if ((await updateIdOf(bytes)) !== update.update_id) throw badRequest(`${where}.update_id: does not match bytes`);
    try {
      decodeUpdate(bytes);
    } catch {
      throw badRequest(`${where}.bytes: not a Yjs v1 update`);
    }
    updates.push({ update_id: update.update_id, bytes, hlc, actor: update.actor });
  }
  return { owner_id: ownerId, updates };
}

function room(ctx: Context, pageId: string) {
  return ctx.env.PAGE_ROOM.get(ctx.env.PAGE_ROOM.idFromName(pageId));
}

/** POST /v1/pages/:page_id/updates:push */
export async function pushUpdatesHandler(ctx: Context): Promise<Response> {
  const pageId = parsePageId(ctx.params[0]);
  const input = await parsePushBody(await readJson(ctx.request, PAGE_LIMITS.maxPushBodyBytes), ctx.now);
  const db = primary(ctx.env);
  let page: CloudPage | null = await getCloudPage(db, pageId);
  const token = ctx.pageToken ?? null;
  if (token) {
    // A page token writes only the page it was minted for, which exists,
    // and every update it pushes is the agent's, whatever the body says.
    if (!page || page.owner_id !== input.owner_id || token.owner_id !== page.owner_id) throw notFound();
    input.updates = input.updates.map((update) => ({ ...update, actor: token.actor }));
  }
  if (page) {
    // Someone else's page id answers exactly like a page that does not exist.
    if (page.owner_id !== input.owner_id) throw notFound();
    const access = await pageAccess(ctx.env, ctx.caller.personId, pageId, "editor");
    await enforceNotesPolicy(db, access);
  } else {
    page = (await registerPage(ctx.env, ctx.caller.personId, pageId, input.owner_id, iso(ctx.now))).page;
  }
  const outcome = await room(ctx, pageId).push({
    pageId,
    ownerId: page.owner_id,
    orgId: page.org_id,
    personId: ctx.caller.personId,
    deviceId: ctx.deviceId,
    updates: input.updates,
    now: ctx.now,
  });
  if (!outcome.ok) throw notFound();
  return json(200, { results: outcome.results, head_seq: outcome.head_seq });
}

/** GET /v1/pages/:page_id/updates?after=&limit= */
export async function pullUpdatesHandler(ctx: Context): Promise<Response> {
  const pageId = parsePageId(ctx.params[0]);
  const query = strictQuery(ctx.url, ["after", "limit"]);
  const after = queryInt(query.get("after"), 0, "after");
  const limit = Math.min(queryInt(query.get("limit"), PAGE_LIMITS.maxPullLimit, "limit"), PAGE_LIMITS.maxPullLimit);
  const access = await pageAccess(ctx.env, ctx.caller.personId, pageId, "editor");
  await enforceNotesPolicy(primary(ctx.env), access);
  const outcome = await room(ctx, pageId).pull(access.page.owner_id, after, Math.max(1, limit), PAGE_LIMITS.maxPullBytes);
  if (!outcome.ok) throw notFound();
  if (outcome.compacted) {
    const { r2_key: _key, ...snapshot } = outcome.snapshot;
    return json(200, {
      compacted: true,
      head_seq: outcome.head_seq,
      snapshot: { ...snapshot, url_path: `/v1/pages/${pageId}/state/${snapshot.sha256}` },
    });
  }
  return json(200, {
    compacted: false,
    head_seq: outcome.head_seq,
    has_more: outcome.has_more,
    updates: outcome.updates.map((update) => ({ ...update, bytes: toBase64(update.bytes) })),
  });
}

/** GET /v1/pages/:page_id/state/:sha256: a compacted snapshot's bytes. */
export async function pageStateHandler(ctx: Context): Promise<Response> {
  const pageId = parsePageId(ctx.params[0]);
  const sha256 = ctx.params[1] ?? "";
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw notFound();
  const access = await pageAccess(ctx.env, ctx.caller.personId, pageId, "editor");
  await enforceNotesPolicy(primary(ctx.env), access);
  const snapshot = await room(ctx, pageId).snapshot(access.page.owner_id, sha256);
  if (!snapshot) throw notFound();
  const object = await ctx.env.PAGES_BUCKET.get(snapshot.r2_key);
  if (!object) throw notFound();
  return new Response(object.body, {
    status: 200,
    headers: {
      "content-type": "application/octet-stream",
      "cache-control": "private, no-store",
      "x-bridge-upto-seq": String(snapshot.upto_seq),
    },
  });
}

/** GET /v1/owners/:owner_id/pages/changes?after=&limit=: the owner's feed. Touches no room. */
export async function pageChangesHandler(ctx: Context): Promise<Response> {
  const ownerId = ctx.params[0] ?? "";
  if (!OWNER_ID.test(ownerId)) throw notFound();
  const query = strictQuery(ctx.url, ["after", "limit"]);
  const after = queryInt(query.get("after"), 0, "after");
  const limit = queryInt(query.get("limit"), MAX_CHANGES_LIMIT, "limit");
  const owner = await ownerAccess(primary(ctx.env), ctx.caller.personId, ownerId);
  // Syncing a space means editing it; a reader of an org space sees its
  // published artifacts instead (D5).
  const role = inheritedRole(owner);
  if (role !== "editor" && role !== "owner") throw notFound();
  notesPolicyCheck(owner);
  const catalog = ctx.env.OWNER_CATALOG.get(ctx.env.OWNER_CATALOG.idFromName(ownerId));
  return json(200, await catalog.changes(after, Math.max(1, limit)));
}

/** How a person is named on someone else's screen: their name, else their address's local part. */
export function displayName(row: { name: string | null; email: string | null } | null): string {
  const name = row?.name?.trim();
  if (name) return name.slice(0, 80);
  const local = row?.email?.split("@")[0]?.trim();
  return local ? local.slice(0, 80) : "Someone";
}

/**
 * GET /v1/pages/:page_id/ws: the page's live lane (A7). Only an editor or
 * owner of a registered page gets through, checked on the primary before the
 * room is touched; the room takes the verified identity from this handler
 * alone.
 */
export async function liveSocketHandler(ctx: Context): Promise<Response> {
  if (ctx.request.headers.get("upgrade")?.toLowerCase() !== "websocket") throw new HttpError(426, "upgrade_required");
  const pageId = parsePageId(ctx.params[0]);
  strictQuery(ctx.url, []);
  const db = primary(ctx.env);
  const access = await pageAccess(ctx.env, ctx.caller.personId, pageId, "editor");
  await enforceNotesPolicy(db, access);
  const facts = await db
    .prepare(
      `SELECT p.name, p.email, p.authz_epoch,
         (SELECT grant_epoch FROM artifacts WHERE id = ?2) AS grant_epoch,
         (SELECT policy_epoch FROM organizations WHERE id = ?3) AS policy_epoch
       FROM persons p WHERE p.id = ?1`,
    )
    .bind(ctx.caller.personId, access.artifactId, access.page.org_id)
    .first<{ name: string | null; email: string | null; authz_epoch: number; grant_epoch: number | null; policy_epoch: number | null }>();
  const identity: LiveIdentity = {
    personId: ctx.caller.personId,
    displayName: displayName(facts),
    color: peerColor(ctx.caller.personId),
    deviceId: ctx.deviceId,
    sessionId: ctx.caller.sessionId,
    role: access.role === "owner" ? "owner" : "editor",
    grantEpoch: facts?.grant_epoch ?? 0,
    personEpoch: facts?.authz_epoch ?? 0,
    policyEpoch: facts?.policy_epoch ?? 0,
    pageId,
    ownerId: access.page.owner_id,
  };
  const headers = new Headers({ upgrade: "websocket", [LIVE_IDENTITY_HEADER]: JSON.stringify(identity) });
  return room(ctx, pageId).fetch(new Request("https://page-room/live", { headers }));
}

/**
 * Check open live sockets on a page again after its access changed (A7):
 * whoever lost editing is closed `4403`. Best effort: a room that cannot be
 * reached is caught by its own 60 s recheck.
 */
export async function recheckLive(env: Pick<Context["env"], "PAGE_ROOM">, pageId: string | null, reason: string): Promise<void> {
  if (!pageId) return;
  try {
    await env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(pageId)).revoke({ recheckAll: true, reason });
  } catch {
    console.log(JSON.stringify({ event: "live", code: "recheck_failed" }));
  }
}
