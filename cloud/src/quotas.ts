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

export type OwnerKind = "person" | "team" | "org";
export type QuotaResource = "artifacts" | "total_bytes" | "pending_uploads";
export type UsageColumn = "asset_bytes" | "bundle_bytes" | "snapshot_bytes";

export interface OwnerQuota {
  ownerKind: OwnerKind;
  maxArtifacts: number;
  maxTotalBytes: number;
  maxPendingUploads: number;
}

/** Bytes in the largest unit that reads as at least one, promoting at rounded unit boundaries. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return bytes === 1 ? "1 byte" : `${bytes} bytes`;
  const units = ["KB", "MB", "GB"] as const;
  let value = bytes / 1024;
  let i = 0;
  while (i < units.length - 1 && Math.round(value * 10) >= 10240) {
    value /= 1024;
    i++;
  }
  const tenths = Math.round(value * 10);
  return tenths % 10 === 0 ? `${tenths / 10} ${units[i]}` : `${(tenths / 10).toFixed(1)} ${units[i]}`;
}

function quotaMessage(resource: QuotaResource, limit: number, ownerKind: OwnerKind): string {
  const who = ownerKind === "person" ? "You have" : ownerKind === "org" ? "This organization has" : "This team has";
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
  constructor(
    readonly resource: QuotaResource,
    readonly limit: number,
    readonly used: number,
    ownerKind: OwnerKind,
    retryAfterSeconds?: number,
  ) {
    super(
      resource === "pending_uploads" ? 429 : 402,
      "quota_exceeded",
      undefined,
      retryAfterSeconds !== undefined ? { "retry-after": String(Math.max(1, Math.ceil(retryAfterSeconds))) } : undefined,
      {
        resource,
        limit,
        used,
        message: quotaMessage(resource, limit, ownerKind),
      },
    );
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
  const ownerKind: OwnerKind = row?.kind === "team" || row?.kind === "org" ? row.kind : "person";
  const base = ownerKind === "person" ? QUOTA_DEFAULTS.personal : QUOTA_DEFAULTS.shared;
  return {
    ownerKind,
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
const PENDING_BYTES =
  "coalesce((SELECT sum(size_bytes) FROM owner_assets WHERE owner_id = ?1 AND status = 'pending' AND expires_at > ?4), 0)";

function assertNonNegativeBytes(bytes: number): void {
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new RangeError(`quota bytes must be a non-negative safe integer, got ${bytes}`);
  }
}

/** Adds `bytes` to `column` only while committed plus live pending bytes stay within `limit`. */
export function reserveBytesStatement(db: D1Database, ownerId: string, column: UsageColumn, bytes: number, limit: number, at: string): D1PreparedStatement {
  assertNonNegativeBytes(bytes);
  return db
    .prepare(`UPDATE owner_usage SET ${column} = ${column} + ?2, updated_at = ?4 WHERE owner_id = ?1 AND ${TOTAL} + ${PENDING_BYTES} + ?2 <= ?3`)
    .bind(ownerId, bytes, limit, at);
}

/** Gives bytes back, never below zero. */
export function releaseBytesStatement(db: D1Database, ownerId: string, column: UsageColumn, bytes: number, at: string): D1PreparedStatement {
  assertNonNegativeBytes(bytes);
  return db
    .prepare(`UPDATE owner_usage SET ${column} = max(0, ${column} - ?2), updated_at = ?3 WHERE owner_id = ?1`)
    .bind(ownerId, bytes, at);
}

/** What the owner holds now, for a refusal's `used`. */
export async function currentUsage(
  db: D1Database,
  ownerId: string,
  now?: string,
): Promise<{ artifacts: number; totalBytes: number; pendingBytes: number }> {
  const row = now
    ? await db
        .prepare(
          `SELECT coalesce((SELECT artifact_count FROM owner_usage WHERE owner_id = ?1), 0) AS artifact_count,
                  coalesce((SELECT ${TOTAL} FROM owner_usage WHERE owner_id = ?1), 0) AS total,
                  coalesce((SELECT sum(size_bytes) FROM owner_assets WHERE owner_id = ?1 AND status = 'pending' AND expires_at > ?2), 0) AS pending`,
        )
        .bind(ownerId, now)
        .first<{ artifact_count: number; total: number; pending: number }>()
    : await db
        .prepare(`SELECT artifact_count, ${TOTAL} AS total, 0 AS pending FROM owner_usage WHERE owner_id = ?1`)
        .bind(ownerId)
        .first<{ artifact_count: number; total: number; pending: number }>();
  return {
    artifacts: row?.artifact_count ?? 0,
    totalBytes: row?.total ?? 0,
    pendingBytes: row?.pending ?? 0,
  };
}

/** Reserves `bytes` in `column`, or throws `quota_exceeded`. */
export async function reserveOwnerBytes(db: D1Database, ownerId: string, column: UsageColumn, bytes: number, at: string): Promise<void> {
  assertNonNegativeBytes(bytes);
  const quota = await resolveOwnerQuota(db, ownerId);
  const [, reserved] = await db.batch([ensureUsageRow(db, ownerId, at), reserveBytesStatement(db, ownerId, column, bytes, quota.maxTotalBytes, at)]);
  if ((reserved?.meta.changes ?? 0) === 1) return;
  const used = await currentUsage(db, ownerId, at);
  throw new QuotaExceededError("total_bytes", quota.maxTotalBytes, used.totalBytes + used.pendingBytes, quota.ownerKind);
}

export async function releaseOwnerBytes(db: D1Database, ownerId: string, column: UsageColumn, bytes: number, at: string): Promise<void> {
  await releaseBytesStatement(db, ownerId, column, bytes, at).run();
}
