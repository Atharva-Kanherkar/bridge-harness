import { HttpError } from "./http";

/**
 * Per-owner limits on shared pages (A12). Usage lives in D1 `owner_usage` and
 * only ever changes through one conditional statement inside a batch, so two
 * requests racing for the last slot cannot both get it. `owner_quotas` holds
 * per-owner overrides; a null column falls back to the default here.
 */

export const QUOTA_DEFAULTS = {
  personal: { maxArtifacts: 200, maxTotalBytes: 512 * 1024 * 1024 },
  shared: { maxArtifacts: 2_000, maxTotalBytes: 5 * 1024 * 1024 * 1024 },
  /** Uploads presigned but not yet committed, per owner. */
  maxPendingUploads: 50,
} as const;

export type QuotaResource = "artifacts" | "total_bytes" | "pending_uploads";
export type UsageColumn = "asset_bytes" | "bundle_bytes" | "snapshot_bytes";

export interface OwnerQuota {
  personal: boolean;
  maxArtifacts: number;
  maxTotalBytes: number;
  maxPendingUploads: number;
}

/** Bytes in the largest unit that reads as at least one. */
export function sizeText(bytes: number): string {
  for (const [unit, size] of [["GB", 1024 ** 3], ["MB", 1024 ** 2], ["KB", 1024]] as const) {
    const value = bytes / size;
    if (value >= 1) return `${Number.isInteger(value) ? value : value.toFixed(1)} ${unit}`;
  }
  return `${bytes} bytes`;
}

function quotaMessage(resource: QuotaResource, limit: number, personal: boolean): string {
  const who = personal ? "You have" : "This team has";
  switch (resource) {
    case "artifacts":
      return `${who} reached the limit of ${limit} shared pages. Delete one to share another.`;
    case "total_bytes":
      return `${who} used all ${sizeText(limit)} of storage for shared pages.`;
    case "pending_uploads":
      return `Too many images are still uploading (${limit} at most). Wait for them to finish and try again.`;
  }
}

/** A refused reservation: `402` for storage and page count, `429` for pending uploads. */
export class QuotaExceededError extends HttpError {
  constructor(readonly resource: QuotaResource, readonly limit: number, readonly used: number, personal: boolean) {
    super(resource === "pending_uploads" ? 429 : 402, "quota_exceeded", undefined, undefined, {
      resource,
      limit,
      used,
      message: quotaMessage(resource, limit, personal),
    });
  }
}

/** The owner's limits: overrides from `owner_quotas`, else the defaults for its kind. */
export async function resolveOwnerQuota(db: D1Database, ownerId: string): Promise<OwnerQuota> {
  const row = await db
    .prepare(
      `SELECT o.kind, q.max_artifacts, q.max_total_bytes FROM owners o
       LEFT JOIN owner_quotas q ON q.owner_id = o.id WHERE o.id = ?1`,
    )
    .bind(ownerId)
    .first<{ kind: string; max_artifacts: number | null; max_total_bytes: number | null }>();
  const personal = (row?.kind ?? "person") === "person";
  const base = personal ? QUOTA_DEFAULTS.personal : QUOTA_DEFAULTS.shared;
  return {
    personal,
    maxArtifacts: row?.max_artifacts ?? base.maxArtifacts,
    maxTotalBytes: row?.max_total_bytes ?? base.maxTotalBytes,
    maxPendingUploads: QUOTA_DEFAULTS.maxPendingUploads,
  };
}

/** Makes the usage row so a conditional UPDATE has something to match. */
export function ensureUsageRow(db: D1Database, ownerId: string, at: string): D1PreparedStatement {
  return db.prepare("INSERT OR IGNORE INTO owner_usage (owner_id, updated_at) VALUES (?1, ?2)").bind(ownerId, at);
}

const TOTAL = "(asset_bytes + bundle_bytes + snapshot_bytes)";

/** Adds `bytes` to `column` only while the owner's total stays within `limit`. */
export function reserveBytesStatement(db: D1Database, ownerId: string, column: UsageColumn, bytes: number, limit: number, at: string): D1PreparedStatement {
  return db
    .prepare(`UPDATE owner_usage SET ${column} = ${column} + ?2, updated_at = ?4 WHERE owner_id = ?1 AND ${TOTAL} + ?2 <= ?3`)
    .bind(ownerId, bytes, limit, at);
}

/** Gives bytes back, never below zero. */
export function releaseBytesStatement(db: D1Database, ownerId: string, column: UsageColumn, bytes: number, at: string): D1PreparedStatement {
  return db
    .prepare(`UPDATE owner_usage SET ${column} = max(0, ${column} - ?2), updated_at = ?3 WHERE owner_id = ?1`)
    .bind(ownerId, bytes, at);
}

/** What the owner holds now, for a refusal's `used`. */
export async function currentUsage(db: D1Database, ownerId: string): Promise<{ artifacts: number; totalBytes: number }> {
  const row = await db
    .prepare(`SELECT artifact_count, ${TOTAL} AS total FROM owner_usage WHERE owner_id = ?1`)
    .bind(ownerId)
    .first<{ artifact_count: number; total: number }>();
  return { artifacts: row?.artifact_count ?? 0, totalBytes: row?.total ?? 0 };
}

/** Reserves `bytes` in `column`, or throws `quota_exceeded`. */
export async function reserveOwnerBytes(db: D1Database, ownerId: string, column: UsageColumn, bytes: number, at: string): Promise<void> {
  const quota = await resolveOwnerQuota(db, ownerId);
  const [, reserved] = await db.batch([ensureUsageRow(db, ownerId, at), reserveBytesStatement(db, ownerId, column, bytes, quota.maxTotalBytes, at)]);
  if ((reserved?.meta.changes ?? 0) === 1) return;
  const used = await currentUsage(db, ownerId);
  throw new QuotaExceededError("total_bytes", quota.maxTotalBytes, used.totalBytes, quota.personal);
}

export async function releaseOwnerBytes(db: D1Database, ownerId: string, column: UsageColumn, bytes: number, at: string): Promise<void> {
  await releaseBytesStatement(db, ownerId, column, bytes, at).run();
}
