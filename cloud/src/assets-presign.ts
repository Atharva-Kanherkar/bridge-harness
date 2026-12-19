import { AwsClient } from "aws4fetch";
import { recordEvent } from "./artifact-events";
import { iso, sha256Hex } from "./bytes";
import type { Env } from "./env";
import { badRequest, HttpError, json, notFound } from "./http";
import { atLeast, enforceNotesPolicy, pageAccess, primary } from "./page-access";
import { parsePageId } from "./pages";
import { rateLimit } from "./rate-limit";
import { currentUsage, ensureUsageRow, type OwnerQuota, QuotaExceededError, resolveOwnerQuota } from "./quotas";
import type { Context } from "./routes";
import { readJson, strictObject } from "./validate";

/**
 * Images for synced pages (A1, D10). The Mac uploads straight to R2 through a
 * presigned PUT that signs the exact type, length and `If-None-Match: *`, then
 * calls `:commit`, which checks what actually landed before the image counts.
 * Images are deduplicated per owner by full SHA-256 and served with headers
 * that keep an SVG from running script.
 */

export const ASSET_LIMITS = {
  maxBytes: 20 * 1024 * 1024,
  maxSvgBytes: 2 * 1024 * 1024,
  presignSeconds: 300,
  pendingMs: 60 * 60 * 1000,
} as const;

export const ASSET_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"] as const;
export type AssetMime = (typeof ASSET_MIMES)[number];

const SHA256 = /^[0-9a-f]{64}$/;
const ASSET_PREFIX = /^[0-9a-f]{16}$/;

export const assetKey = (ownerId: string, sha256: string) =>
  `owners/${encodeURIComponent(ownerId)}/assets/${encodeURIComponent(sha256)}`;

/** Whether the first bytes are what `mime` promises. */
export function magicMatches(mime: AssetMime, head: Uint8Array): boolean {
  const starts = (...bytes: number[]) => bytes.every((byte, i) => head[i] === byte);
  switch (mime) {
    case "image/png":
      return starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case "image/jpeg":
      return starts(0xff, 0xd8, 0xff);
    case "image/gif":
      return starts(0x47, 0x49, 0x46, 0x38) && (head[4] === 0x37 || head[4] === 0x39) && head[5] === 0x61;
    case "image/webp":
      return starts(0x52, 0x49, 0x46, 0x46) && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50;
    case "image/svg+xml": {
      const text = new TextDecoder().decode(head).replace(/^﻿/, "").trimStart().toLowerCase();
      return text.startsWith("<svg") || text.startsWith("<?xml") || text.startsWith("<!--") || text.startsWith("<!doctype svg");
    }
  }
}

/** An SVG that could run script or load foreign content when opened directly. */
export function hostileSvg(text: string): boolean {
  const decoded = text
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);?/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
  const lower = decoded.toLowerCase();
  const compact = Array.from(lower, (ch) => (ch.charCodeAt(0) <= 0x20 ? "" : ch)).join("");
  return (
    lower.includes("<script") ||
    lower.includes("<foreignobject") ||
    lower.includes("<iframe") ||
    lower.includes("<embed") ||
    lower.includes("<object") ||
    lower.includes("<?xml-stylesheet") ||
    compact.includes("javascript:") ||
    compact.includes("vbscript:") ||
    compact.includes("data:text/html") ||
    /[\s/]on[a-z]+\s*=/.test(lower)
  );
}

function parseAssetInput(body: unknown): { sha256: string; mime: AssetMime; size_bytes: number } {
  const obj = strictObject(body, ["sha256", "mime", "size_bytes"], "body");
  if (typeof obj.sha256 !== "string" || !SHA256.test(obj.sha256)) throw badRequest("body.sha256: invalid");
  if (typeof obj.mime !== "string" || !(ASSET_MIMES as readonly string[]).includes(obj.mime)) {
    throw new HttpError(415, "unsupported_media_type");
  }
  const size = obj.size_bytes;
  if (typeof size !== "number" || !Number.isInteger(size) || size <= 0) throw badRequest("body.size_bytes: invalid");
  const max = obj.mime === "image/svg+xml" ? ASSET_LIMITS.maxSvgBytes : ASSET_LIMITS.maxBytes;
  if (size > max) throw new HttpError(413, "asset_too_large");
  return { sha256: obj.sha256, mime: obj.mime as AssetMime, size_bytes: size };
}

function presigner(env: Env): AwsClient | null {
  if (!env.R2_ACCOUNT_ID || !env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY || !env.PAGES_BUCKET_NAME) return null;
  return new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    service: "s3",
    region: "auto",
  });
}

/** Answers a presign whose conditional insert touched no rows. */
async function resolvePresignMiss(db: D1Database, ownerId: string, sha256: string, quota: OwnerQuota, nowMs: number): Promise<Response> {
  const committed = await db.prepare("SELECT status FROM owner_assets WHERE owner_id = ?1 AND sha256 = ?2").bind(ownerId, sha256).first<{ status: string }>();
  if (committed?.status === "committed") return json(200, { status: "exists" });
  const now = iso(nowMs);
  const pending = await db
    .prepare(
      `SELECT count(*) AS n,
              coalesce(sum(CASE WHEN sha256 = ?2 THEN 1 ELSE 0 END), 0) AS mine,
              coalesce(sum(size_bytes), 0) AS pending_bytes,
              min(expires_at) AS earliest_exp
       FROM owner_assets WHERE owner_id = ?1 AND status = 'pending' AND expires_at > ?3`,
    )
    .bind(ownerId, sha256, now)
    .first<{ n: number; mine: number; pending_bytes: number; earliest_exp: string | null }>();
  if ((pending?.mine ?? 0) === 0 && (pending?.n ?? 0) >= quota.maxPendingUploads) {
    const earliestMs = pending?.earliest_exp ? Date.parse(pending.earliest_exp) : Number.NaN;
    const retryAfter = Number.isFinite(earliestMs) ? Math.max(1, Math.ceil((earliestMs - nowMs) / 1000)) : 60;
    throw new QuotaExceededError("pending_uploads", quota.maxPendingUploads, pending?.n ?? 0, quota.ownerKind, retryAfter);
  }
  const used = await currentUsage(db, ownerId);
  throw new QuotaExceededError("total_bytes", quota.maxTotalBytes, used.totalBytes + (pending?.pending_bytes ?? 0), quota.ownerKind);
}

/** POST /v1/pages/:page_id/assets:presign */
export async function presignAssetHandler(ctx: Context): Promise<Response> {
  const pageId = parsePageId(ctx.params[0]);
  const input = parseAssetInput(await readJson(ctx.request));
  const access = await pageAccess(ctx.env, ctx.caller.personId, pageId, "editor");
  const db = primary(ctx.env);
  await enforceNotesPolicy(db, access);
  const ownerId = access.page.owner_id;
  const existing = await db
    .prepare("SELECT status, size_bytes, mime FROM owner_assets WHERE owner_id = ? AND sha256 = ?")
    .bind(ownerId, input.sha256)
    .first<{ status: string; size_bytes: number; mime: string }>();
  if (existing?.status === "committed") return json(200, { status: "exists" });
  // Counted only for an upload that will really be presigned, so
  // republishing a page of known images never runs into it.
  await rateLimit(ctx.env.RL_PRESIGN, "RL_PRESIGN", `owner:${ownerId}`);
  const client = presigner(ctx.env);
  if (!client) throw new HttpError(503, "assets_unavailable");
  // One statement checks and writes: at most `maxPendingUploads` live pending
  // rows (this hash already pending does not add one), and committed plus live
  // pending bytes plus this upload within the owner's byte limit.
  const quota = await resolveOwnerQuota(db, ownerId);
  const written = await db
    .prepare(
      `INSERT INTO owner_assets (owner_id, sha256, mime, size_bytes, status, uploaded_by, expires_at, created_at)
       SELECT ?1, ?2, ?3, ?4, 'pending', ?5, ?6, ?7
       WHERE (EXISTS (SELECT 1 FROM owner_assets WHERE owner_id = ?1 AND sha256 = ?2 AND status = 'pending' AND expires_at > ?7)
              OR (SELECT count(*) FROM owner_assets WHERE owner_id = ?1 AND status = 'pending' AND expires_at > ?7) < ?8)
         AND coalesce((SELECT asset_bytes + bundle_bytes + snapshot_bytes FROM owner_usage WHERE owner_id = ?1), 0)
           + coalesce((SELECT sum(size_bytes) FROM owner_assets WHERE owner_id = ?1 AND status = 'pending' AND expires_at > ?7 AND sha256 <> ?2), 0)
           + ?4 <= ?9
       ON CONFLICT (owner_id, sha256) DO UPDATE SET mime = excluded.mime, size_bytes = excluded.size_bytes,
         uploaded_by = excluded.uploaded_by, expires_at = excluded.expires_at
       WHERE owner_assets.status = 'pending'`,
    )
    .bind(
      ownerId,
      input.sha256,
      input.mime,
      input.size_bytes,
      ctx.caller.personId,
      iso(ctx.now + ASSET_LIMITS.pendingMs),
      iso(ctx.now),
      quota.maxPendingUploads,
      quota.maxTotalBytes,
    )
    .run();
  if ((written.meta.changes ?? 0) === 0) return resolvePresignMiss(db, ownerId, input.sha256, quota, ctx.now);
  const url = new URL(
    `https://${ctx.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${ctx.env.PAGES_BUCKET_NAME}/${assetKey(ownerId, input.sha256)}`,
  );
  url.searchParams.set("X-Amz-Expires", String(ASSET_LIMITS.presignSeconds));
  const headers = {
    "content-type": input.mime,
    "content-length": String(input.size_bytes),
    "if-none-match": "*",
  };
  const signed = await client.sign(new Request(url, { method: "PUT", headers }), {
    aws: { signQuery: true, allHeaders: true },
  });
  return json(200, { status: "upload", url: signed.url, method: "PUT", headers, expires_in: ASSET_LIMITS.presignSeconds });
}

/** POST /v1/pages/:page_id/assets:commit: check what landed in R2, then count it. */
export async function commitAssetHandler(ctx: Context): Promise<Response> {
  const pageId = parsePageId(ctx.params[0]);
  const obj = strictObject(await readJson(ctx.request), ["sha256"], "body");
  if (typeof obj.sha256 !== "string" || !SHA256.test(obj.sha256)) throw badRequest("body.sha256: invalid");
  const sha256 = obj.sha256;
  const access = await pageAccess(ctx.env, ctx.caller.personId, pageId, "editor");
  const db = primary(ctx.env);
  await enforceNotesPolicy(db, access);
  const ownerId = access.page.owner_id;
  const row = await db
    .prepare("SELECT status, size_bytes, mime FROM owner_assets WHERE owner_id = ? AND sha256 = ?")
    .bind(ownerId, sha256)
    .first<{ status: string; size_bytes: number; mime: AssetMime }>();
  if (!row) throw notFound();
  if (row.status === "committed") return json(200, { status: "committed" });
  const key = assetKey(ownerId, sha256);
  const object = await ctx.env.PAGES_BUCKET.get(key, { range: { offset: 0, length: 32 } });
  const refuse = async (code: string) => {
    const deleted = await db
      .prepare("DELETE FROM owner_assets WHERE owner_id = ?1 AND sha256 = ?2 AND status = 'pending' AND mime = ?3 AND size_bytes = ?4")
      .bind(ownerId, sha256, row.mime, row.size_bytes)
      .run();
    // Only delete from R2 if this call actually retired the matching pending row.
    if ((deleted.meta.changes ?? 0) > 0) {
      await ctx.env.PAGES_BUCKET.delete(key);
    }
    throw new HttpError(422, code);
  };
  if (!object) throw new HttpError(409, "asset_not_uploaded");
  if (object.size !== row.size_bytes) return refuse("asset_size_mismatch");
  if (!magicMatches(row.mime, new Uint8Array(await object.arrayBuffer()))) return refuse("asset_type_mismatch");
  // The whole object is hashed before commit so the stored bytes always match the declared key.
  const whole = await ctx.env.PAGES_BUCKET.get(key);
  if (!whole) throw new HttpError(409, "asset_not_uploaded");
  const bytes = new Uint8Array(await whole.arrayBuffer());
  if ((await sha256Hex(bytes)) !== sha256) return refuse("asset_hash_mismatch");
  if (row.mime === "image/svg+xml" && hostileSvg(new TextDecoder().decode(bytes))) return refuse("asset_svg_refused");
  const at = iso(ctx.now);
  // The bytes are counted only within the limit, and the image turns committed
  // only when they were. A refused image retires its pending row and R2 object
  // so it does not wedge pending quota or leak uncounted bytes.
  const quota = await resolveOwnerQuota(db, ownerId);
  const [, reserved, updated] = await db.batch([
    ensureUsageRow(db, ownerId, at),
    db
      .prepare(
        `UPDATE owner_usage SET asset_bytes = asset_bytes + ?2, updated_at = ?3
         WHERE owner_id = ?1 AND asset_bytes + bundle_bytes + snapshot_bytes + ?2 <= ?4
           AND EXISTS (SELECT 1 FROM owner_assets WHERE owner_id = ?1 AND sha256 = ?5 AND status = 'pending' AND mime = ?6 AND size_bytes = ?2)`,
      )
      .bind(ownerId, row.size_bytes, at, quota.maxTotalBytes, sha256, row.mime),
    db
      .prepare(
        "UPDATE owner_assets SET status = 'committed', expires_at = NULL WHERE owner_id = ?1 AND sha256 = ?2 AND status = 'pending' AND mime = ?3 AND size_bytes = ?4 AND changes() > 0",
      )
      .bind(ownerId, sha256, row.mime, row.size_bytes),
  ]);
  if ((updated?.meta.changes ?? 0) === 0) {
    const current = await db
      .prepare("SELECT status, mime, size_bytes FROM owner_assets WHERE owner_id = ?1 AND sha256 = ?2")
      .bind(ownerId, sha256)
      .first<{ status: string; mime: string; size_bytes: number }>();
    if (current?.status === "committed") return json(200, { status: "committed" });
    const unchanged = current?.status === "pending" && current.mime === row.mime && current.size_bytes === row.size_bytes;
    if (unchanged && (reserved?.meta.changes ?? 0) === 0) {
      const deleted = await db
        .prepare("DELETE FROM owner_assets WHERE owner_id = ?1 AND sha256 = ?2 AND status = 'pending' AND mime = ?3 AND size_bytes = ?4")
        .bind(ownerId, sha256, row.mime, row.size_bytes)
        .run();
      if ((deleted.meta.changes ?? 0) > 0) {
        await ctx.env.PAGES_BUCKET.delete(key);
      }
      const used = await currentUsage(db, ownerId);
      throw new QuotaExceededError("total_bytes", quota.maxTotalBytes, used.totalBytes, quota.ownerKind);
    }
    throw new HttpError(409, "asset_upload_changed");
  }
  recordEvent(ctx.env, "asset_commit", { owner: ownerId, org: access.page.org_id, status: 200, bytesIn: row.size_bytes });
  return json(200, { status: "committed" });
}

/** GET /v1/pages/:page_id/assets/:sha256 */
export async function getAssetHandler(ctx: Context): Promise<Response> {
  const pageId = parsePageId(ctx.params[0]);
  // The full hash, or the 16 hex digits a page's `assets/<hash>.<ext>` names.
  const hash = ctx.params[1] ?? "";
  if (!SHA256.test(hash) && !ASSET_PREFIX.test(hash)) throw notFound();
  const access = await pageAccess(ctx.env, ctx.caller.personId, pageId, "viewer");
  const db = primary(ctx.env);
  await enforceNotesPolicy(db, access);
  const ownerId = access.page.owner_id;
  // Readers without edit access may only fetch assets referenced by this page's live artifact.
  let results: { sha256: string; mime: string }[];
  if (atLeast(access.role, "editor")) {
    ({ results } = await db
      .prepare("SELECT sha256, mime FROM owner_assets WHERE owner_id = ? AND substr(sha256, 1, ?) = ? AND status = 'committed' LIMIT 2")
      .bind(ownerId, hash.length, hash)
      .all<{ sha256: string; mime: string }>());
  } else {
    if (!access.artifactId) throw notFound();
    ({ results } = await db
      .prepare(
        `SELECT oa.sha256, oa.mime FROM owner_assets oa
         JOIN artifact_assets aa ON aa.owner_id = oa.owner_id AND aa.sha256 = oa.sha256
         WHERE aa.artifact_id = ?1 AND oa.owner_id = ?2 AND substr(oa.sha256, 1, ?3) = ?4 AND oa.status = 'committed'
         LIMIT 2`,
      )
      .bind(access.artifactId, ownerId, hash.length, hash)
      .all<{ sha256: string; mime: string }>());
  }
  const row = results[0];
  if (!row) throw notFound();
  if (results.length > 1) throw new HttpError(409, "asset_ambiguous", "Two images share that short name; ask by the full hash.");
  const sha256 = row.sha256;
  const object = await ctx.env.PAGES_BUCKET.get(assetKey(ownerId, sha256));
  if (!object) throw notFound();
  return new Response(object.body, {
    status: 200,
    headers: {
      "content-type": row.mime,
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "x-bridge-sha256": sha256,
    },
  });
}
