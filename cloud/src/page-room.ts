import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

/**
 * One shared page's write authority: a SQLite-backed Durable Object per page,
 * addressed by `idFromName(pageId)`. Design in `docs/artifacts.md` (D2).
 *
 * It holds the uncompacted Yjs tail, pointers to compacted state in R2, the
 * version list, comment threads, agent dispatch tickets, interactive-block
 * storage and revoked sandbox tokens. It sleeps whenever nobody is editing:
 * no timers, hibernating WebSockets only, and Macs learn that a page moved
 * from the owner's `OwnerCatalog`, never by polling a room.
 *
 * Contract only for now: the class makes its tables and does nothing else.
 * It has no binding yet; A1 adds the `PAGE_ROOM` binding and the wrangler
 * migration together with the behavior.
 */

/**
 * Exported so a test can pin it. Additive only: a column or table is added,
 * never changed.
 *
 * `meta` keys: `owner_id`, `org_id`, `artifact_id`, `seq`, `encoding`
 * (`yjs-v1`), `compaction_failures`, `storage_bytes`, `storage_keys`,
 * `last_editor_actor`, `last_editor_person_id`, `last_editor_hlc`.
 */
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS updates (
    seq INTEGER PRIMARY KEY,
    update_id TEXT NOT NULL UNIQUE,
    bytes BLOB NOT NULL,
    hlc TEXT NOT NULL,
    person_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    device_id TEXT NOT NULL,
    at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS snapshots (
    sha256 TEXT PRIMARY KEY,
    upto_seq INTEGER NOT NULL,
    r2_key TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    last_actor TEXT NOT NULL,
    last_person_id TEXT,
    last_hlc TEXT NOT NULL,
    superseded_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS versions (
    hash TEXT PRIMARY KEY,
    room_seq INTEGER NOT NULL,
    r2_key TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    og_image_hash TEXT,
    name TEXT,
    author_person_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS comments (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    parent_id TEXT,
    anchor_quote_json TEXT,
    yjs_rel_start BLOB,
    yjs_rel_end BLOB,
    body TEXT NOT NULL,
    author_person_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    resolved_by TEXT,
    resolved_at TEXT,
    deleted_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS comments_thread ON comments (thread_id, created_at)",
  `CREATE TABLE IF NOT EXISTS agent_dispatches (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    comment_id TEXT NOT NULL REFERENCES comments (id),
    requested_by_person_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'claimed', 'running', 'replied', 'failed', 'canceled', 'expired')),
    claimed_by_device_id TEXT,
    claim_token TEXT,
    lease_expires_at TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    error_code TEXT,
    reply_comment_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS agent_dispatches_status ON agent_dispatches (status, created_at)",
  "CREATE INDEX IF NOT EXISTS agent_dispatches_requester ON agent_dispatches (created_at, requested_by_person_id)",
  `CREATE TABLE IF NOT EXISTS storage (
    block_id TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('personal', 'shared')),
    scope_owner_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    rev INTEGER NOT NULL DEFAULT 1,
    byte_len INTEGER NOT NULL,
    updated_by TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (block_id, scope, scope_owner_id, key),
    CHECK ((scope = 'shared' AND scope_owner_id = '') OR (scope = 'personal' AND scope_owner_id <> ''))
  )`,
  `CREATE TABLE IF NOT EXISTS revoked_tokens (
    jti TEXT PRIMARY KEY,
    expires_at TEXT NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS revoked_tokens_expiry ON revoked_tokens (expires_at)",
];

export class PageRoom extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
  }
}
