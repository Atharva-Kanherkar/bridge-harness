// Pictures of people's own on the list of a team or an organization
// (docs/artifacts.md, "Lists of themes"). A member sends the picture before the
// theme that uses it. Until an admin approved that theme, only the list's
// admins can open the picture.

import { ABORT } from "./artifact-share";
import { magicMatches } from "./assets-presign";
import { iso, sha256Hex } from "./bytes";
import type { Env } from "./env";
import { badRequest, HttpError, json, notFound } from "./http";
import { primary } from "./page-access";
import { currentUsage, ensureUsageRow, QuotaExceededError, reserveBytesStatement, resolveOwnerQuota } from "./quotas";
import { rateLimit } from "./rate-limit";
import type { Context } from "./routes";
import { listAccess } from "./theme-access";
import { readBody, strictQuery } from "./validate";

export const MAX_THEME_PICTURE_BYTES = 10 * 1024 * 1024;
export const THEME_PICTURES_PER_DAY = 20;
/** What one person may have on lists without a theme that uses it: five of the largest pictures. */
export const MAX_UNUSED_BYTES = 5 * MAX_THEME_PICTURE_BYTES;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** How long an upload may take before its bytes are taken for lost. */
const UPLOAD_GRACE_MS = HOUR_MS;
const SHA256 = /^[0-9a-f]{64}$/;
const NAME = /^[0-9a-f]{16}$/;
/** The types a theme can name, by the ending it names them with. */
const TYPES = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" } as const;

/** Fails the batch when this person has no room for `size` more bytes that no theme uses. */
const unusedFits = (db: D1Database, personId: string, size: number) =>
  db
    .prepare(
      `SELECT CASE WHEN ?2 + coalesce((SELECT sum(p.size_bytes) FROM theme_pictures p WHERE p.person_id = ?1
         AND NOT EXISTS (SELECT 1 FROM theme_pictures_used u WHERE u.list_id = p.list_id AND u.name = p.name)), 0) <= ?3 THEN 1 ELSE ${ABORT} END`,
    )
    .bind(personId, size, MAX_UNUSED_BYTES);

/** What a failed batch means to the person who sent the picture. */
function whyNot(error: unknown): unknown {
  const text = String(error);
  if (text.includes("theme_picture_day_limit")) return new HttpError(429, "theme_picture_day_limit", undefined, undefined, { limit: THEME_PICTURES_PER_DAY });
  if (/integer overflow/i.test(text)) return new HttpError(429, "theme_pictures_unused", undefined, undefined, { limit: MAX_UNUSED_BYTES });
  return error;
}

const held = (db: D1Database, listId: string, name: string) =>
  db.prepare("SELECT sha256 FROM theme_pictures WHERE list_id = ?1 AND name = ?2").bind(listId, name).first<{ sha256: string }>();

/** PUT /v1/owners/:owner_id/themes/pictures/:sha256: the picture's bytes. Sending it again changes nothing, and keeps it no longer. */
export async function putThemePictureHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { personId } = ctx.caller;
  await rateLimit(ctx.env.RL_PRESIGN, "RL_PRESIGN", `person:${personId}`);
  const { owner } = await listAccess(ctx, ctx.params[0] ?? "");
  const sha256 = ctx.params[1] ?? "";
  if (!SHA256.test(sha256)) throw notFound();
  const db = primary(ctx.env);
  const at = iso(ctx.now);
  const name = sha256.slice(0, 16);
  const answer = (status: number, known: { sha256: string } | null) => {
    if (known && known.sha256 !== sha256) throw new HttpError(409, "theme_picture_name");
    return json(status, { name });
  };
  const before = await held(db, owner.id, name);
  if (before) return answer(200, before);

  const bytes = await readBody(ctx.request, MAX_THEME_PICTURE_BYTES);
  const mime = Object.values(TYPES).find((type) => magicMatches(type, bytes.subarray(0, 32)));
  if (!mime) throw new HttpError(415, "unsupported_media_type");
  if ((await sha256Hex(bytes)) !== sha256) throw badRequest("body: does not hash to the picture");
  const size = bytes.byteLength;
  const quota = await resolveOwnerQuota(db, owner.id);
  const full = async (sure: boolean) => {
    const { totalBytes, pendingBytes } = await currentUsage(db, owner.id, at);
    if (sure || totalBytes + pendingBytes + size > quota.maxTotalBytes) throw new QuotaExceededError("total_bytes", quota.maxTotalBytes, totalBytes, quota.ownerKind);
  };
  await full(false);

  const key = `themes/${owner.id}/${sha256}/${crypto.randomUUID()}`;
  try {
    // Counted, and named to the collector, before there is anything to collect.
    await db.batch([
      unusedFits(db, personId, size),
      db.prepare("INSERT INTO theme_picture_days (person_id, day, used) VALUES (?1, ?2, 1) ON CONFLICT (person_id, day) DO UPDATE SET used = used + 1").bind(personId, at.slice(0, 10)),
      db
        .prepare("INSERT INTO r2_gc_queue (r2_key, owner_id, kind, size_bytes, not_before_at, created_at) VALUES (?1, ?2, 'asset', ?3, ?4, ?5)")
        .bind(key, owner.id, size, iso(ctx.now + UPLOAD_GRACE_MS), at),
      ensureUsageRow(db, owner.id, at),
    ]);
    await ctx.env.PAGES_BUCKET.put(key, bytes, { sha256, httpMetadata: { contentType: mime } });
    // The picture is kept only if its bytes were counted. Without a row the collector takes the bytes away.
    const [, , kept] = await db.batch([
      unusedFits(db, personId, size),
      reserveBytesStatement(db, owner.id, "asset_bytes", size, quota.maxTotalBytes, at),
      db
        .prepare(
          `INSERT INTO theme_pictures (list_id, name, sha256, mime, size_bytes, r2_key, person_id, created_at, sent_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8 WHERE changes() > 0`,
        )
        .bind(owner.id, name, sha256, mime, size, key, personId, at),
      db.prepare("DELETE FROM r2_gc_queue WHERE r2_key = ?1 AND EXISTS (SELECT 1 FROM theme_pictures WHERE r2_key = ?1)").bind(key),
    ]);
    if (!kept?.meta.changes) await full(true);
    return json(201, { name });
  } catch (error) {
    // The same picture came twice at once: the other one is kept, or it is another picture with this name.
    if (!String(error).includes("theme_pictures.")) throw whyNot(error);
    return answer(200, await held(db, owner.id, name));
  }
}

/** GET /v1/owners/:owner_id/themes/pictures/:name: a picture of what the list shows, and for its admins of what waits as well. */
export async function getThemePictureHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { owner, canWrite } = await listAccess(ctx, ctx.params[0] ?? "");
  const name = ctx.params[1] ?? "";
  if (!NAME.test(name)) throw notFound();
  const row = await primary(ctx.env)
    .prepare(
      `SELECT r2_key, mime, sha256 FROM theme_pictures p WHERE p.list_id = ?1 AND p.name = ?2
         AND (?3 OR EXISTS (SELECT 1 FROM theme_listings l WHERE l.list_id = ?1 AND l.shown = 1 AND substr(json_extract(l.card, '$.picture.id'), 1, 24) = 'assets/' || ?2 || '.'))`,
    )
    .bind(owner.id, name, canWrite ? 1 : 0)
    .first<{ r2_key: string; mime: string; sha256: string }>();
  const object = row && (await ctx.env.PAGES_BUCKET.get(row.r2_key));
  if (!object) throw notFound();
  return new Response(object.body, {
    headers: {
      "content-type": row.mime,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "x-bridge-sha256": row.sha256,
    },
  });
}

const partsOf = (picture: string) => {
  const [name = "", ending = ""] = picture.replace("assets/", "").split(".");
  return { name, mime: TYPES[ending as keyof typeof TYPES] };
};

/** Refuses a theme that names a picture the list does not have. */
export async function needPicture(db: D1Database, listId: string, picture: string | null): Promise<void> {
  if (!picture) return;
  const { name, mime } = partsOf(picture);
  if (await db.prepare("SELECT 1 FROM theme_pictures WHERE list_id = ?1 AND name = ?2 AND mime = ?3").bind(listId, name, mime).first()) return;
  throw new HttpError(409, "theme_picture_missing", "Send the picture of this theme first.");
}

/** The same within the batch that lists the theme, so that the sweep cannot come between: the batch fails, or the picture stays. */
export function holdPicture(db: D1Database, listId: string, picture: string | null, at: string): D1PreparedStatement[] {
  if (!picture) return [];
  const { name, mime } = partsOf(picture);
  return [
    db.prepare("UPDATE theme_pictures SET sent_at = ?4 WHERE list_id = ?1 AND name = ?2 AND mime = ?3").bind(listId, name, mime, at),
    db.prepare(`SELECT CASE WHEN changes() > 0 THEN 1 ELSE ${ABORT} END`),
  ];
}

/** Takes away the pictures no theme on their list uses any more, and gives their bytes back. Runs every hour: a run that failed is made up by the next. */
export async function sweepThemePictures(env: Env, now: number): Promise<void> {
  const db = primary(env);
  const unused = "sent_at < ?1 AND (list_id, name) NOT IN (SELECT list_id, name FROM theme_pictures_used)";
  const before = iso(now - DAY_MS);
  await db.batch([
    db.prepare(`INSERT INTO r2_gc_queue (r2_key, owner_id, kind, size_bytes, not_before_at, created_at) SELECT r2_key, list_id, 'asset', size_bytes, ?2, ?2 FROM theme_pictures WHERE ${unused} ON CONFLICT (r2_key) DO NOTHING`).bind(before, iso(now)),
    db
      .prepare(
        `UPDATE owner_usage SET asset_bytes = max(0, asset_bytes - (SELECT sum(size_bytes) FROM theme_pictures WHERE list_id = owner_id AND ${unused}))
         WHERE owner_id IN (SELECT list_id FROM theme_pictures WHERE ${unused})`,
      )
      .bind(before),
    db.prepare(`DELETE FROM theme_pictures WHERE ${unused}`).bind(before),
  ]);
}
