import type { Env } from "./env";
import { badRequest, HttpError, json } from "./http";
import { atLeast, enforceNotesPolicy, pageAccess, primary, type CloudPage, type PageRole } from "./page-access";
import type { PageRoom } from "./page-room";
import { parsePageId } from "./pages";
import { STORAGE_LIMITS, utf8Bytes, type StorageAddress, type StorageList, type StorageScope, type StorageSnapshot, type StorageValue } from "./room-storage";
import type { Context } from "./routes";
import { readJson, strictObject, strictQuery } from "./validate";

/**
 * Block storage on a synced page (A9). Design in `docs/artifacts.md` (D5's
 * matrix, D10). Rows live in the page's `PageRoom` (`room-storage.ts`); this
 * module checks who may read or write and the shape of every call.
 * `bridge-cloud` serves it at `/v1/pages/:page_id/storage*` and
 * `bridge-pages` at `/api/a/:id/storage`, each after its own sign-in check.
 *
 * Any reader reads `shared` and their own `personal` rows. `shared` writes
 * need a commenter or above, or a viewer when the artifact opts in
 * (`allow_viewer_shared_storage`). A `personal` row is always the verified
 * caller's: nobody, the owner included, reads another person's.
 */

/** A signed-in person acting on one page's block storage at their role. */
export interface StorageCaller {
  room: DurableObjectStub<PageRoom>;
  page: CloudPage;
  personId: string;
  role: PageRole;
  /** The artifact lets viewers write `shared` state. */
  viewerSharedWrites: boolean;
}

export const BLOCK_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A PUT body: a 256 KiB value may grow six times when JSON escapes it. */
export const BODY_BYTES = STORAGE_LIMITS.valueBytes * 6 + 4096;

/** A JSON answer with its status, for both Workers to send as they like. */
export interface StorageAnswer {
  status: number;
  body: Record<string, unknown>;
}

function scopeOf(value: unknown): StorageScope {
  if (value === "personal" || value === "shared") return value;
  throw badRequest("scope");
}

function blockOf(value: unknown): string {
  if (typeof value !== "string" || !BLOCK_ID.test(value)) throw badRequest("block_id");
  return value;
}

function keyOf(value: unknown, field = "key"): string {
  if (typeof value !== "string" || value.length === 0 || utf8Bytes(value) > STORAGE_LIMITS.keyBytes) throw badRequest(field);
  return value;
}

/** `if_rev` as a query value or a JSON number: a whole number from 0, or absent. */
function ifRevOf(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const number = typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 0) throw badRequest("if_rev");
  return number;
}

function address(caller: StorageCaller, blockId: string, scope: StorageScope, key: string): StorageAddress {
  return { blockId, scope, owner: scope === "personal" ? caller.personId : "", key };
}

function mayWrite(caller: StorageCaller, scope: StorageScope): boolean {
  if (scope === "personal") return true;
  return atLeast(caller.role, "commenter") || (caller.role === "viewer" && caller.viewerSharedWrites);
}

/** The room's answer, or its refusal with any extra fields as the body. */
function answer<T extends object>(outcome: unknown, shape: (value: T) => Record<string, unknown>): StorageAnswer {
  const value = outcome as { ok: boolean; status?: number; error?: string; extra?: Record<string, unknown> };
  if (!value.ok) return { status: value.status ?? 500, body: { error: value.error ?? "failed", ...value.extra } };
  return { status: 200, body: shape(outcome as T) };
}

/** `GET ?block_id&scope&key` reads one key; without `key` it lists (`prefix`, `cursor`, `limit`). */
export async function readStorage(caller: StorageCaller, url: URL): Promise<StorageAnswer> {
  const query = strictQuery(url, ["block_id", "scope", "key", "prefix", "cursor", "limit"]);
  const blockId = blockOf(query.get("block_id"));
  const scope = scopeOf(query.get("scope"));
  const owner = caller.page.owner_id;
  if (query.has("key")) {
    if (query.has("prefix") || query.has("cursor") || query.has("limit")) throw badRequest("key");
    const at = address(caller, blockId, scope, keyOf(query.get("key")));
    return answer<StorageValue>(await caller.room.storageGet(owner, at), (value) => ({ value: value.value, rev: value.rev }));
  }
  const prefix = query.has("prefix") ? (query.get("prefix") ?? "") : "";
  if (utf8Bytes(prefix) > STORAGE_LIMITS.keyBytes) throw badRequest("prefix");
  const cursor = query.has("cursor") ? keyOf(query.get("cursor"), "cursor") : null;
  const rawLimit = query.get("limit");
  const limit = rawLimit === undefined ? STORAGE_LIMITS.listLimit : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > STORAGE_LIMITS.listLimit) throw badRequest("limit");
  const listed = await caller.room.storageList(owner, blockId, scope, scope === "personal" ? caller.personId : "", prefix, cursor, limit);
  return answer<StorageList>(listed, (value) => ({ items: value.items, cursor: value.cursor }));
}

/** `PUT {block_id, scope, key, value, if_rev?}`. */
export async function writeStorage(caller: StorageCaller, body: unknown): Promise<StorageAnswer> {
  const obj = strictObject(body, ["block_id", "scope", "key", "value", "if_rev"], "body");
  const blockId = blockOf(obj.block_id);
  const scope = scopeOf(obj.scope);
  const key = keyOf(obj.key);
  if (typeof obj.value !== "string" || utf8Bytes(obj.value) > STORAGE_LIMITS.valueBytes) throw badRequest("value");
  const ifRev = ifRevOf(obj.if_rev);
  if (!mayWrite(caller, scope)) throw new HttpError(403, "storage_write_refused");
  const set = await caller.room.storageSet(caller.page.owner_id, address(caller, blockId, scope, key), obj.value, ifRev, caller.personId);
  return answer<{ rev: number }>(set, (value) => ({ rev: value.rev }));
}

/** `DELETE ?block_id&scope&key&if_rev`. */
export async function deleteStorage(caller: StorageCaller, url: URL): Promise<StorageAnswer> {
  const query = strictQuery(url, ["block_id", "scope", "key", "if_rev"]);
  const blockId = blockOf(query.get("block_id"));
  const scope = scopeOf(query.get("scope"));
  const key = keyOf(query.get("key"));
  const ifRev = ifRevOf(query.get("if_rev"));
  if (!mayWrite(caller, scope)) throw new HttpError(403, "storage_write_refused");
  const deleted = await caller.room.storageDelete(caller.page.owner_id, address(caller, blockId, scope, key), ifRev);
  return answer<{ deleted: boolean }>(deleted, (value) => ({ deleted: value.deleted }));
}

/** Every `shared` row, for an editor or owner publishing the page. */
export async function snapshotStorage(caller: StorageCaller): Promise<StorageAnswer> {
  if (!atLeast(caller.role, "editor")) throw new HttpError(403, "storage_write_refused");
  const taken = await caller.room.storageSnapshot(caller.page.owner_id);
  return answer<{ snapshot: StorageSnapshot }>(taken, (value) =>
    value.snapshot.tooLarge ? { too_large: true, bytes: value.snapshot.bytes } : { too_large: false, blocks: value.snapshot.blocks },
  );
}

// ---------------------------------------------------------------- bridge-cloud

const roomOf = (env: Pick<Env, "PAGE_ROOM">, pageId: string) => env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(pageId));

/** Whether an artifact lets viewers write `shared` block state. */
export async function viewerSharedWrites(db: D1Database, artifactId: string | null): Promise<boolean> {
  if (!artifactId) return false;
  const row = await db.prepare("SELECT allow_viewer_shared_storage AS allow FROM artifacts WHERE id = ?").bind(artifactId).first<{ allow: number }>();
  return row?.allow === 1;
}

/** The signed-in caller on `/v1/pages/:page_id/storage*`, at any role from viewer up. */
async function cloudCaller(ctx: Context): Promise<StorageCaller> {
  const pageId = parsePageId(ctx.params[0]);
  const db = primary(ctx.env);
  const access = await pageAccess(ctx.env, ctx.caller.personId, pageId, "viewer");
  await enforceNotesPolicy(db, access);
  return {
    room: roomOf(ctx.env, pageId),
    page: access.page,
    personId: ctx.caller.personId,
    role: access.role,
    viewerSharedWrites: await viewerSharedWrites(db, access.artifactId),
  };
}

const send = (reply: StorageAnswer) => json(reply.status, reply.body);

export async function readStorageHandler(ctx: Context): Promise<Response> {
  return send(await readStorage(await cloudCaller(ctx), ctx.url));
}

export async function writeStorageHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const caller = await cloudCaller(ctx);
  return send(await writeStorage(caller, await readJson(ctx.request, BODY_BYTES)));
}

export async function deleteStorageHandler(ctx: Context): Promise<Response> {
  return send(await deleteStorage(await cloudCaller(ctx), ctx.url));
}

export async function snapshotStorageHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  return send(await snapshotStorage(await cloudCaller(ctx)));
}
