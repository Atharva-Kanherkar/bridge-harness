import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

/**
 * One owner's change feed for synced pages: a SQLite-backed Durable Object per
 * owner (a person, a team or an organization), addressed by
 * `idFromName(ownerId)`. Design in `docs/artifacts.md` (D2).
 *
 * A `PageRoom` bumps its page's head here, coalesced, after a write. A Mac
 * polls one feed per owner and wakes a room only when that page's head
 * actually moved, so 500 idle pages cost zero room requests. It is separate
 * from `OwnerStore` on purpose: that object's schema is pinned and stays
 * untouched.
 */

/**
 * Exported so a test can pin it. Additive only. `meta` holds `feed_seq`, the
 * last sequence handed out; every head change takes the next one, so a
 * reader resumes from the highest `feed_seq` it has seen.
 */
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS page_heads (
    page_id TEXT PRIMARY KEY,
    head_seq INTEGER NOT NULL,
    head_hlc TEXT NOT NULL,
    head_at TEXT NOT NULL,
    pending_dispatches INTEGER NOT NULL DEFAULT 0,
    feed_seq INTEGER NOT NULL UNIQUE,
    deleted_at TEXT
  )`,
];

export type PageHead = {
  page_id: string;
  head_seq: number;
  head_hlc: string;
  head_at: string;
  /** Agent requests on the page still open (A8); the agent's person's Bridge reads them when this is above 0. */
  pending_dispatches: number;
  feed_seq: number;
};

export interface Changes {
  changes: PageHead[];
  /** The highest `feed_seq` returned, or `after` when there was nothing new. */
  feed_seq: number;
  has_more: boolean;
  /**
   * The feed's newest sequence. Below a reader's `after` only if the feed was
   * reset, and then the reader starts again from 0.
   */
  latest_feed_seq: number;
}

export const MAX_CHANGES_LIMIT = 200;

export class OwnerCatalog extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
  }

  private feedSeq(): number {
    const row = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'feed_seq'").toArray()[0];
    return row ? Number(row.value) : 0;
  }

  /**
   * Record that `pageId` reached `headSeq`. A head that did not move forward
   * changes nothing, so a retried or reordered bump never rewinds the feed.
   * Answers whether the feed moved.
   */
  bump(pageId: string, headSeq: number, headHlc: string, headAt: string): boolean {
    return this.ctx.storage.transactionSync(() => {
      const current = this.ctx.storage.sql
        .exec<{ head_seq: number }>("SELECT head_seq FROM page_heads WHERE page_id = ?", pageId)
        .toArray()[0];
      if (current && current.head_seq >= headSeq) return false;
      const next = this.feedSeq() + 1;
      this.ctx.storage.sql.exec(
        "INSERT INTO meta (key, value) VALUES ('feed_seq', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        String(next),
      );
      this.ctx.storage.sql.exec(
        `INSERT INTO page_heads (page_id, head_seq, head_hlc, head_at, feed_seq)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (page_id) DO UPDATE SET
           head_seq = excluded.head_seq, head_hlc = excluded.head_hlc,
           head_at = excluded.head_at, feed_seq = excluded.feed_seq`,
        pageId,
        headSeq,
        headHlc,
        headAt,
        next,
      );
      return true;
    });
  }

  /**
   * Record how many agent requests are open on `pageId` (A8). A change
   * moves the feed and leaves the head where it is, so a reader sees the
   * page again without pulling updates it already has. Answers whether the
   * feed moved.
   */
  setPending(pageId: string, pending: number): boolean {
    return this.ctx.storage.transactionSync(() => {
      const current = this.ctx.storage.sql
        .exec<{ pending_dispatches: number }>("SELECT pending_dispatches FROM page_heads WHERE page_id = ?", pageId)
        .toArray()[0];
      if (current && current.pending_dispatches === pending) return false;
      if (!current && pending === 0) return false;
      const next = this.feedSeq() + 1;
      this.ctx.storage.sql.exec(
        "INSERT INTO meta (key, value) VALUES ('feed_seq', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        String(next),
      );
      this.ctx.storage.sql.exec(
        `INSERT INTO page_heads (page_id, head_seq, head_hlc, head_at, pending_dispatches, feed_seq)
         VALUES (?1, 0, '', '', ?2, ?3)
         ON CONFLICT (page_id) DO UPDATE SET pending_dispatches = excluded.pending_dispatches, feed_seq = excluded.feed_seq`,
        pageId,
        pending,
        next,
      );
      return true;
    });
  }

  /** Page heads that moved after `after`, oldest change first. */
  changes(after: number, limit: number): Changes {
    const capped = Math.max(1, Math.min(limit, MAX_CHANGES_LIMIT));
    const rows = this.ctx.storage.sql
      .exec<PageHead>(
        `SELECT page_id, head_seq, head_hlc, head_at, pending_dispatches, feed_seq FROM page_heads
         WHERE feed_seq > ? AND deleted_at IS NULL ORDER BY feed_seq LIMIT ?`,
        after,
        capped + 1,
      )
      .toArray();
    const page = rows.slice(0, capped);
    const last = page.at(-1);
    return {
      changes: page,
      feed_seq: last ? last.feed_seq : after,
      has_more: rows.length > capped,
      latest_feed_seq: this.feedSeq(),
    };
  }
}
