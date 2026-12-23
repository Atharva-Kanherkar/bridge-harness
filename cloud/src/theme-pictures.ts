// Pictures of people's own on the list of a team or an organization
// (docs/artifacts.md, "Lists of themes"). A member sends the picture before the
// theme that uses it. Until an admin approved that theme, only the list's
// admins can open the picture.

import { magicMatches } from "./assets-presign";
import { iso, sha256Hex } from "./bytes";
import type { Env } from "./env";
import { badRequest, HttpError, json, notFound } from "./http";
import { primary } from "./page-access";
import { currentUsage, ensureUsageRow, QuotaExceededError, reserveBytesStatement, resolveOwnerQuota } from "./quotas";
import type { Context } from "./routes";
import { listAccess } from "./theme-access";
import { readBody, strictQuery } from "./validate";

export const MAX_THEME_PICTURE_BYTES = 10 * 1024 * 1024;
export const THEME_PICTURES_PER_DAY = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
const SHA256 = /^[0-9a-f]{64}$/;
const NAME = /^[0-9a-f]{16}$/;
/** The types a theme can name, by the ending it names them with. */
const TYPES = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" } as const;

/** PUT /v1/owners/:owner_id/themes/pictures/:sha256: the picture's bytes. Sending it again only says that it is still wanted. */
export async function putThemePictureHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { owner } = await listAccess(ctx, ctx.params[0] ?? "");
  const sha256 = ctx.params[1] ?? "";
  if (!SHA256.test(sha256)) throw notFound();
  const db = primary(ctx.env);
  const at = iso(ctx.now);
  const name = sha256.slice(0, 16);
  const again = await db.prepare("UPDATE theme_pictures SET sent_at = ?3 WHERE list_id = ?1 AND sha256 = ?2 AND name = substr(?2, 1, 16)").bind(owner.id, sha256, at).run();
  if (again.meta.changes > 0) return json(200, { name });

  const today = await db.prepare("SELECT count(*) AS n FROM theme_pictures WHERE person_id = ?1 AND created_at >= ?2").bind(ctx.caller.personId, at.slice(0, 10)).first<{ n: number }>();
  if ((today?.n ?? 0) >= THEME_PICTURES_PER_DAY) throw new HttpError(429, "theme_picture_day_limit", undefined, undefined, { limit: THEME_PICTURES_PER_DAY });
  const bytes = await readBody(ctx.request, MAX_THEME_PICTURE_BYTES);
  const mime = Object.values(TYPES).find((type) => magicMatches(type, bytes.subarray(0, 32)));
  if (!mime) throw new HttpError(415, "unsupported_media_type");
  if ((await sha256Hex(bytes)) !== sha256) throw badRequest("body: does not hash to the picture");

  const quota = await resolveOwnerQuota(db, owner.id);
  const key = `themes/${owner.id}/${sha256}/${crypto.randomUUID()}`;
  await ctx.env.PAGES_BUCKET.put(key, bytes, { sha256, httpMetadata: { contentType: mime } });
  try {
    // The picture is kept only if its bytes were counted.
    const [, , kept] = await db.batch([
      ensureUsageRow(db, owner.id, at),
      reserveBytesStatement(db, owner.id, "asset_bytes", bytes.byteLength, quota.maxTotalBytes, at),
      db
        .prepare(
          `INSERT INTO theme_pictures (list_id, name, sha256, mime, size_bytes, r2_key, person_id, created_at, sent_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8 WHERE changes() > 0`,
        )
        .bind(owner.id, name, sha256, mime, bytes.byteLength, key, ctx.caller.personId, at),
    ]);
    if (kept?.meta.changes) return json(201, { name });
    const { totalBytes } = await currentUsage(db, owner.id);
    throw new QuotaExceededError("total_bytes", quota.maxTotalBytes, totalBytes, quota.ownerKind);
  } catch (error) {
    // No row names these bytes: the collector takes them away.
    await db
      .prepare("INSERT INTO r2_gc_queue (r2_key, owner_id, kind, size_bytes, not_before_at, created_at) VALUES (?1, ?2, 'asset', ?3, ?4, ?4) ON CONFLICT (r2_key) DO NOTHING")
      .bind(key, owner.id, bytes.byteLength, at)
      .run()
      .catch(() => {});
    // The same picture came twice at once: the other one is kept, or it is another picture with this name.
    if (!String(error).includes("theme_pictures.")) throw error;
    const other = await db.prepare("SELECT sha256 FROM theme_pictures WHERE list_id = ?1 AND name = ?2").bind(owner.id, name).first<{ sha256: string }>();
    if (other?.sha256 === sha256) return json(200, { name });
    throw new HttpError(409, "theme_picture_name");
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

/** Refuses a theme that names a picture the list does not have. */
export async function needPicture(db: D1Database, listId: string, picture: string | null): Promise<void> {
  if (!picture) return;
  const [name, ending] = picture.replace("assets/", "").split(".");
  const row = await db.prepare("SELECT mime FROM theme_pictures WHERE list_id = ?1 AND name = ?2").bind(listId, name).first<{ mime: string }>();
  if (!row || row.mime !== TYPES[ending as keyof typeof TYPES]) throw new HttpError(409, "theme_picture_missing", "Send the picture of this theme first.");
}

/** Takes away the pictures no theme on their list uses any more, and gives their bytes back. */
export async function sweepThemePictures(env: Env, now: number): Promise<void> {
  const db = primary(env);
  const unused = "sent_at < ?1 AND (list_id, name) NOT IN (SELECT list_id, name FROM theme_pictures_used)";
  const before = iso(now - DAY_MS);
  await db.batch([
    db.prepare(`INSERT INTO r2_gc_queue (r2_key, owner_id, kind, size_bytes, not_before_at, created_at) SELECT r2_key, list_id, 'asset', size_bytes, ?2, ?2 FROM theme_pictures WHERE ${unused}`).bind(before, iso(now)),
    db
      .prepare(
        `UPDATE owner_usage SET asset_bytes = max(0, asset_bytes - (SELECT sum(size_bytes) FROM theme_pictures WHERE list_id = owner_id AND ${unused}))
         WHERE owner_id IN (SELECT list_id FROM theme_pictures WHERE ${unused})`,
      )
      .bind(before),
    db.prepare(`DELETE FROM theme_pictures WHERE ${unused}`).bind(before),
  ]);
}
