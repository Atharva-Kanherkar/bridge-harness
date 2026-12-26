/**
 * The hourly artifact collector (A11). Five bounded passes, each on its own:
 * a pass that throws is logged and the next one still runs.
 *
 * It never destroys a PageRoom. A room is the page's own sync store and the
 * artifact is only laid over it; nothing deletes a cloud page yet, so erasing
 * the room when an artifact goes would erase the owner's synced page.
 */
import { artifactPrefix, releaseStatements, room, type ArtifactRow } from "./artifacts";
import { assetKey } from "./assets-presign";
import { iso } from "./bytes";
import { parsePolicy } from "./directory";
import type { Env } from "./env";
import { runBatched, softDeleteArtifact } from "./org-artifacts";
import { primary } from "./page-access";
import { publicPolicy } from "./policy";

export const GC_LIMITS = {
  expire: 500,
  hardDelete: 200,
  uploads: 500,
  drain: 2000,
  r2Batch: 1000,
  drift: 100,
  maxAttempts: 10,
} as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** How long a soft-deleted artifact waits before its row goes. */
export const HARD_DELETE_AFTER_MS = 30 * DAY_MS;
const MAX_BACKOFF_MS = 7 * DAY_MS;
const RELEASE_BATCH_LIMIT = 100;

export interface GcReport {
  expired: number;
  hardDeleted: number;
  uploads: number;
  drained: number;
  kept: number;
  failed: number;
  drifted: number;
  errors: string[];
}

/** A pass's own failure, logged, never thrown to the next pass. */
async function pass(report: GcReport, name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch {
    report.errors.push(name);
    // A constant code and the pass's name only: an error's text can carry keys or ids.
    console.log(JSON.stringify({ event: "artifact_gc", code: "pass_failed", pass: name }));
  }
}

export async function runArtifactGc(env: Env, now: number): Promise<GcReport> {
  const report: GcReport = { expired: 0, hardDeleted: 0, uploads: 0, drained: 0, kept: 0, failed: 0, drifted: 0, errors: [] };
  await pass(report, "expire", () => expire(env, now, report));
  await pass(report, "hard_delete", () => hardDelete(env, now, report));
  await pass(report, "uploads", () => abandonedUploads(env, now, report));
  await pass(report, "drain", () => drain(env, now, report));
  await pass(report, "drift", () => drift(env, now, report));
  const { errors, hardDeleted, ...counts } = report;
  console.log(JSON.stringify({ event: "artifact_gc", code: "run", ...counts, hard_deleted: hardDeleted, failed_passes: errors.length }));
  return report;
}

/**
 * An artifact is shared when anyone but its owner can reach it: a grant, an
 * open invite, a public link, or a team or organization owner.
 */
const SHARED_SQL = `(ow.kind IN ('team', 'org') OR a.public_link_role IS NOT NULL
  OR EXISTS (SELECT 1 FROM artifact_grants g WHERE g.artifact_id = a.id)
  OR EXISTS (SELECT 1 FROM artifact_email_invites i WHERE i.artifact_id = a.id AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?5))`;
const CLOCK_SQL = "coalesce(a.last_published_at, a.updated_at, a.created_at)";

async function expire(env: Env, now: number, report: GcReport): Promise<void> {
  const db = primary(env);
  const at = iso(now);
  const orgs = await db
    .prepare(
      `SELECT id, policy FROM organizations WHERE deleted_at IS NULL
         AND (json_extract(policy, '$.artifact_retention_days_private') IS NOT NULL
           OR json_extract(policy, '$.artifact_retention_days_shared') IS NOT NULL)
       ORDER BY id`,
    )
    .all<{ id: string; policy: string }>();
  let failed = false;
  for (const org of orgs.results) {
    if (report.expired >= GC_LIMITS.expire) break;
    const policy = publicPolicy(parsePolicy(org.policy));
    const privateDays = policy.artifact_retention_days_private;
    const sharedDays = policy.artifact_retention_days_shared;
    if (privateDays === null && sharedDays === null) continue;
    const due = await db
      .prepare(
        `SELECT a.*, CASE WHEN ${SHARED_SQL} THEN 'shared' ELSE 'private' END AS gc_class
         FROM artifacts a LEFT JOIN owners ow ON ow.id = a.owner_id
         WHERE coalesce(ow.org_id, a.org_id) = ?1 AND a.deleted_at IS NULL
           AND ((?2 IS NOT NULL AND ${SHARED_SQL} AND ${CLOCK_SQL} < ?2)
             OR (?3 IS NOT NULL AND NOT ${SHARED_SQL} AND ${CLOCK_SQL} < ?3))
         ORDER BY ${CLOCK_SQL}, a.id
         LIMIT ?4`,
      )
      .bind(
        org.id,
        sharedDays === null ? null : iso(now - sharedDays * DAY_MS),
        privateDays === null ? null : iso(now - privateDays * DAY_MS),
        GC_LIMITS.expire - report.expired,
        at,
      )
      .all<ArtifactRow & { gc_class: "shared" | "private" }>();
    for (const { gc_class: kind, ...artifact } of due.results) {
      const days = kind === "shared" ? sharedDays : privateDays;
      try {
        const done = await softDeleteArtifact(
          env,
          { ...artifact, org_id: org.id },
          { action: "artifact.expire", actorPersonId: null, deviceId: null, detail: { class: kind, days } },
          now,
          {
            updatedAt: artifact.updated_at,
            lastPublishedAt: artifact.last_published_at,
            ...(kind === "private" ? { expectPrivateAt: at } : {}),
          },
        );
        if (done) report.expired += 1;
      } catch {
        failed = true;
      }
    }
  }
  if (failed) throw new Error("expire_item_failed");
}

async function hardDelete(env: Env, now: number, report: GcReport): Promise<void> {
  const db = primary(env);
  const at = iso(now);
  const cutoff = iso(now - HARD_DELETE_AFTER_MS);
  // Keep rows carrying a takedown: ensureArtifactHandler checks them to keep
  // a deleted, taken-down page from minting a fresh artifact on the same page.
  const gone = await db
    .prepare(
      `SELECT * FROM artifacts
       WHERE deleted_at IS NOT NULL AND deleted_at <= ?1 AND takedown_at IS NULL
       ORDER BY deleted_at, id LIMIT ?2`,
    )
    .bind(cutoff, GC_LIMITS.hardDelete)
    .all<ArtifactRow>();
  let failed = false;
  for (const artifact of gone.results) {
    try {
      // Anything still in the room for this artifact goes first; the room's page stays.
      const removed = await room(env, artifact.page_id).clearVersions(artifact.owner_id, artifactPrefix(artifact.id));
      const releases = releaseStatements(db, artifact, removed, now);
      const tail = [
        db
          .prepare(
            `INSERT INTO r2_gc_queue (r2_key, owner_id, kind, size_bytes, not_before_at, created_at)
             SELECT 'artifacts/' || id || '/og/' || og_image_hash || '.png', owner_id, 'og', 0, ?3, ?3
             FROM artifacts WHERE id = ?1 AND deleted_at IS NOT NULL AND deleted_at <= ?2 AND takedown_at IS NULL AND og_image_hash IS NOT NULL
             ON CONFLICT (r2_key) DO NOTHING`,
          )
          .bind(artifact.id, cutoff, at),
        db
          .prepare("DELETE FROM artifacts WHERE id = ?1 AND deleted_at IS NOT NULL AND deleted_at <= ?2 AND takedown_at IS NULL")
          .bind(artifact.id, cutoff),
      ];
      let results: D1Result[];
      if (releases.length <= RELEASE_BATCH_LIMIT) {
        results = await db.batch([...releases, ...tail]);
      } else {
        await runBatched(db, releases);
        results = await db.batch(tail);
      }
      if ((results.at(-1)?.meta.changes ?? 0) > 0) report.hardDeleted += 1;
    } catch {
      failed = true;
    }
  }
  if (failed) throw new Error("hard_delete_item_failed");
}

async function abandonedUploads(env: Env, now: number, report: GcReport): Promise<void> {
  const db = primary(env);
  const at = iso(now);
  const gone = await db
    .prepare(
      `DELETE FROM owner_assets WHERE status = 'pending' AND expires_at <= ?1
         AND rowid IN (SELECT rowid FROM owner_assets WHERE status = 'pending' AND expires_at <= ?1 ORDER BY expires_at LIMIT ?2)
       RETURNING owner_id, sha256, size_bytes`,
    )
    .bind(at, GC_LIMITS.uploads)
    .all<{ owner_id: string; sha256: string; size_bytes: number }>();
  if (gone.results.length === 0) return;
  const rows = gone.results.map((row) => ({ ...row, key: assetKey(row.owner_id, row.sha256) }));
  for (let i = 0; i < rows.length; i += GC_LIMITS.r2Batch) {
    const chunk = rows.slice(i, i + GC_LIMITS.r2Batch);
    try {
      await env.PAGES_BUCKET.delete(chunk.map((row) => row.key));
      report.uploads += chunk.length;
    } catch (error) {
      // The pending rows are already gone from owner_assets: queue every
      // remaining key for retry so R2 objects are never orphaned on downtime.
      const remaining = rows.slice(i);
      const reason = String(error).slice(0, 300);
      const retryAt = nextTry(0, now);
      const statements = remaining.map((row) =>
        db
          .prepare(
            `INSERT INTO r2_gc_queue (r2_key, owner_id, kind, size_bytes, not_before_at, attempts, last_error, created_at)
             VALUES (?1, ?2, 'asset', ?3, ?4, 1, ?5, ?6) ON CONFLICT (r2_key) DO NOTHING`,
          )
          .bind(row.key, row.owner_id, row.size_bytes, retryAt, reason, at),
      );
      await runBatched(db, statements).catch(() => {});
      throw error;
    }
  }
}

interface QueueRow {
  id: number;
  r2_key: string;
  attempts: number;
  live: number;
}

/**
 * Delete due keys from R2. A key something live still names is dropped from
 * the queue and kept in R2. Usage is not touched here: it came off when the
 * key was queued.
 */
async function drain(env: Env, now: number, report: GcReport): Promise<void> {
  const db = primary(env);
  const rows = await db
    .prepare(
      `SELECT q.id, q.r2_key, q.attempts,
         CASE
           WHEN q.kind = 'version' THEN EXISTS (
             SELECT 1 FROM artifacts a
             WHERE a.id = substr(q.r2_key, 11, instr(substr(q.r2_key, 11), '/') - 1) AND a.deleted_at IS NULL
               AND (q.r2_key = 'artifacts/' || a.id || '/versions/' || a.current_version || '.json'
                 OR q.r2_key = 'artifacts/' || a.id || '/versions/' || a.pinned_version || '.json'))
           WHEN q.kind = 'og' THEN EXISTS (
             SELECT 1 FROM artifacts a
             WHERE a.id = substr(q.r2_key, 11, instr(substr(q.r2_key, 11), '/') - 1) AND a.deleted_at IS NULL
               AND q.r2_key = 'artifacts/' || a.id || '/og/' || a.og_image_hash || '.png')
           WHEN q.r2_key LIKE 'themes/%' THEN EXISTS (SELECT 1 FROM theme_pictures p WHERE p.r2_key = q.r2_key)
           WHEN q.kind = 'asset' THEN EXISTS (
             SELECT 1 FROM owner_assets o
             WHERE o.owner_id = substr(q.r2_key, 8, instr(substr(q.r2_key, 8), '/') - 1)
               AND o.sha256 = substr(q.r2_key, instr(q.r2_key, '/assets/') + 8)
               AND (o.status = 'committed' OR (o.status = 'pending' AND o.expires_at > ?1)))
           OR EXISTS (
             SELECT 1 FROM artifact_assets r
             WHERE r.owner_id = substr(q.r2_key, 8, instr(substr(q.r2_key, 8), '/') - 1)
               AND r.sha256 = substr(q.r2_key, instr(q.r2_key, '/assets/') + 8))
           ELSE 0
         END AS live
       FROM r2_gc_queue q
       WHERE q.not_before_at <= ?1 AND q.attempts < ?2
       ORDER BY q.not_before_at, q.id
       LIMIT ?3`,
    )
    .bind(iso(now), GC_LIMITS.maxAttempts, GC_LIMITS.drain)
    .all<QueueRow>();
  const live = rows.results.filter((row) => row.live === 1);
  if (live.length > 0) {
    await db.prepare("DELETE FROM r2_gc_queue WHERE id IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(live.map((row) => row.id))).run();
    report.kept += live.length;
  }
  const dead = rows.results.filter((row) => row.live !== 1);
  for (let i = 0; i < dead.length; i += GC_LIMITS.r2Batch) {
    const chunk = dead.slice(i, i + GC_LIMITS.r2Batch);
    try {
      await env.PAGES_BUCKET.delete(chunk.map((row) => row.r2_key));
      await db.prepare("DELETE FROM r2_gc_queue WHERE id IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(chunk.map((row) => row.id))).run();
      report.drained += chunk.length;
    } catch (error) {
      report.failed += chunk.length;
      await backOff(db, chunk, String(error).slice(0, 300), now);
    }
  }
}

/** Each row waits `1 h * 2^attempts` (at most 7 days) before the next try. */
export function nextTry(attempts: number, now: number): string {
  return iso(now + Math.min(HOUR_MS * 2 ** attempts, MAX_BACKOFF_MS));
}

async function backOff(db: D1Database, rows: QueueRow[], error: string, now: number): Promise<void> {
  const byAttempts = new Map<number, number[]>();
  for (const row of rows) byAttempts.set(row.attempts, [...(byAttempts.get(row.attempts) ?? []), row.id]);
  await db.batch(
    [...byAttempts].map(([attempts, ids]) =>
      db
        .prepare("UPDATE r2_gc_queue SET attempts = attempts + 1, last_error = ?2, not_before_at = ?3 WHERE id IN (SELECT value FROM json_each(?1))")
        .bind(JSON.stringify(ids), error, nextTry(attempts, now)),
    ),
  );
  const exhausted = rows.filter((row) => row.attempts + 1 >= GC_LIMITS.maxAttempts).length;
  if (exhausted > 0) console.log(JSON.stringify({ event: "artifact_gc", code: "gave_up", keys: exhausted }));
}

/** Put the oldest-checked owners' counts back to what the rows say. */
async function drift(env: Env, now: number, report: GcReport): Promise<void> {
  const db = primary(env);
  const live = "(SELECT count(*) FROM artifacts a WHERE a.owner_id = u.owner_id AND a.deleted_at IS NULL)";
  const bytes = `((SELECT coalesce(sum(o.size_bytes), 0) FROM owner_assets o WHERE o.owner_id = u.owner_id AND o.status = 'committed')
    + (SELECT coalesce(sum(p.size_bytes), 0) FROM theme_pictures p WHERE p.list_id = u.owner_id))`;
  const oldest = "SELECT owner_id FROM owner_usage ORDER BY updated_at, owner_id LIMIT ?1";
  const [counted] = await db.batch([
    db.prepare(`SELECT count(*) AS n FROM owner_usage u WHERE u.owner_id IN (${oldest}) AND (u.artifact_count <> ${live} OR u.asset_bytes <> ${bytes})`).bind(GC_LIMITS.drift),
    db
      .prepare(
        `UPDATE owner_usage AS u SET artifact_count = ${live}, asset_bytes = ${bytes}, updated_at = ?2
         WHERE u.owner_id IN (${oldest})`,
      )
      .bind(GC_LIMITS.drift, iso(now)),
  ]);
  report.drifted += (counted?.results?.[0] as { n: number } | undefined)?.n ?? 0;
}
