import { DurableObject } from "cloudflare:workers";
import type { PagesEnv } from "./env";

/**
 * Revocation cache tags waiting to be purged (`docs/artifacts.md`, D9). One
 * instance (`idFromName("global")`) for the account: Workers Cache purges run
 * under a 5-a-minute limit whatever the plan, so tags are pooled and sent at
 * most 100 at a time, at least 12 s apart. A tag that cannot be purged for 60 s
 * is dropped: by then `s-maxage=30` has already expired what it named.
 */

export const PURGE_LIMITS = {
  batch: 100,
  spacingMs: 12_000,
  retryMs: 15_000,
  giveUpMs: 60_000,
  tagBytes: 1_024,
  /** The `Cache-Tag` budget a purge accepts, with room to spare. */
  batchBytes: 15_000,
} as const;

export type PurgeResult = { success: boolean; errors: { code: number; message: string }[] };

/** A tag the cache accepts: printable ASCII with no spaces or commas, at most 1,024 bytes. */
export function validTag(tag: string): boolean {
  return tag.length > 0 && tag.length <= PURGE_LIMITS.tagBytes && /^[\x21-\x7e]+$/.test(tag) && !tag.includes(",");
}

export class PurgeQueue extends DurableObject<PagesEnv> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: PagesEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // `gen` counts enqueues of a waiting tag, so a flush deletes only what it
    // sent; `last_at` is the latest enqueue, which the give-up counts from.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS pending_tags (tag TEXT PRIMARY KEY, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL DEFAULT 0, gen INTEGER NOT NULL DEFAULT 0)`);
    // A queue made before generations: add the columns once.
    for (const column of ["last_at", "gen"]) {
      try {
        this.sql.exec(`ALTER TABLE pending_tags ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
        if (column === "last_at") this.sql.exec("UPDATE pending_tags SET last_at = first_at");
      } catch {
        // Already there.
      }
    }
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`);
  }

  /** The purge itself, through `PublicPages`. Tests replace it. */
  purger: (tags: string[]) => Promise<PurgeResult> = async (tags) => {
    if (!this.env.SELF) {
      console.log(JSON.stringify({ event: "purge_skipped", reason: "no_self_binding", tags: tags.length }));
      return { success: true, errors: [] };
    }
    return this.env.SELF.purgeNow(tags);
  };

  private lastFlush(): number {
    return this.sql.exec<{ value: number }>("SELECT value FROM meta WHERE key = 'last_flush'").toArray()[0]?.value ?? 0;
  }

  pending(): number {
    return this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM pending_tags").one().n;
  }

  /**
   * Add tags. A tag already waiting is not added twice, but its generation
   * moves on, so a purge already in flight for it does not take this one with
   * it. Invalid tags are refused.
   */
  async enqueue(tags: string[], now = Date.now()): Promise<number> {
    const before = this.pending();
    for (const tag of new Set(tags)) {
      if (!validTag(tag)) continue;
      this.sql.exec(
        `INSERT INTO pending_tags (tag, first_at, last_at, gen) VALUES (?1, ?2, ?2, 0)
         ON CONFLICT (tag) DO UPDATE SET gen = gen + 1, last_at = excluded.last_at`,
        tag,
        now,
      );
    }
    const added = this.pending() - before;
    if (this.pending() > 0 && (await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Math.max(now, this.lastFlush() + PURGE_LIMITS.spacingMs));
    }
    return added;
  }

  override async alarm(): Promise<void> {
    await this.flush();
  }

  /** Purge one batch, then arm the next alarm, or none once the queue is empty. */
  async flush(now = Date.now()): Promise<{ sent: string[]; dropped: number }> {
    const before = this.pending();
    this.sql.exec("DELETE FROM pending_tags WHERE last_at <= ?", now - PURGE_LIMITS.giveUpMs);
    const dropped = before - this.pending();
    if (dropped > 0) console.log(JSON.stringify({ event: "purge_dropped", tags: dropped }));
    const batch: string[] = [];
    const generations = new Map<string, number>();
    let bytes = 0;
    for (const { tag, gen } of this.sql.exec<{ tag: string; gen: number }>("SELECT tag, gen FROM pending_tags ORDER BY first_at, tag LIMIT ?", PURGE_LIMITS.batch)) {
      if (bytes + tag.length + 1 > PURGE_LIMITS.batchBytes) break;
      batch.push(tag);
      generations.set(tag, gen);
      bytes += tag.length + 1;
    }
    let retryLater = false;
    if (batch.length > 0) {
      let result: PurgeResult;
      try {
        result = await this.purger(batch);
      } catch (error) {
        result = { success: false, errors: [{ code: 0, message: String(error) }] };
      }
      if (result.success) {
        // Only the generation sent: one enqueued while the purge ran waits for the next.
        for (const tag of batch) this.sql.exec("DELETE FROM pending_tags WHERE tag = ? AND gen = ?", tag, generations.get(tag) ?? 0);
        this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_flush', ?)", now);
      } else {
        retryLater = true;
        console.log(JSON.stringify({ event: "purge_failed", tags: batch.length, codes: result.errors.map((error) => error.code) }));
      }
    }
    if (this.pending() > 0) {
      await this.ctx.storage.setAlarm(now + (retryLater ? PURGE_LIMITS.retryMs : PURGE_LIMITS.spacingMs));
    } else {
      await this.ctx.storage.deleteAlarm();
    }
    return { sent: retryLater ? [] : batch, dropped };
  }
}
