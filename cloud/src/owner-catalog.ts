import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

/**
 * One owner's change feed for synced pages: a SQLite-backed Durable Object per
 * owner (a person, a team or an organization), addressed by
 * `idFromName(ownerId)`. Design in `docs/artifacts.md` (D2).
 *
 * A `PageRoom` bumps its page's head here, coalesced, after a write. A Mac
 * polls (or listens to) one feed per owner and wakes a room only when that
 * page's head actually moved, so 500 idle pages cost zero room requests.
 * It is separate from `OwnerStore` on purpose: that object's schema is pinned
 * and stays untouched.
 *
 * Contract only for now: the class makes its tables and does nothing else.
 * A1 adds the `OWNER_CATALOG` binding and the wrangler migration with the
 * behavior.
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

export class OwnerCatalog extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
  }
}
