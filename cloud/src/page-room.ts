import { DurableObject } from "cloudflare:workers";
import { mergeUpdates } from "yjs";
import { iso, sha256Hex } from "./bytes";
import type { Env } from "./env";

/**
 * One shared page's write authority: a SQLite-backed Durable Object per page,
 * addressed by `idFromName(pageId)`. Design in `docs/artifacts.md` (D2).
 *
 * It holds the uncompacted Yjs tail, pointers to compacted state in R2, the
 * version list, and (in later slices) comment threads, agent dispatch tickets,
 * interactive-block storage and revoked sandbox tokens. It sleeps whenever
 * nobody is editing: its one alarm clears itself, and Macs learn that a page
 * moved from the owner's `OwnerCatalog`, never by polling a room.
 *
 * The Worker checks who may reach the room (`pages.ts`) and validates every
 * update before it gets here; the room checks again that the caller names the
 * owner it was first written for.
 */

/**
 * Exported so a test can pin it. Additive only: a column or table is added,
 * never changed.
 *
 * `meta` keys: `owner_id`, `org_id`, `page_id`, `artifact_id`, `seq`,
 * `encoding` (`yjs-v1`), `compaction_failures`, `compaction_status`,
 * `dirty_catalog`, `storage_bytes`, `storage_keys`, `last_editor_actor`,
 * `last_editor_person_id`, `last_editor_hlc`.
 *
 * `version_images` (A2) lists the image hashes each version references, so
 * deleting or pruning a version can release exactly its images.
 * `issued_tokens` (A6) records who minted each page token for this page, so
 * its minter can revoke it; the token itself is never stored.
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
  `CREATE TABLE IF NOT EXISTS version_images (
    hash TEXT NOT NULL REFERENCES versions (hash) ON DELETE CASCADE,
    sha256 TEXT NOT NULL,
    PRIMARY KEY (hash, sha256)
  )`,
  `CREATE TABLE IF NOT EXISTS issued_tokens (
    jti TEXT PRIMARY KEY,
    minted_by TEXT NOT NULL,
    expires_at TEXT NOT NULL
  )`,
];

/** Limits on the tail and its compaction. */
export const ROOM_LIMITS = {
  /** Compact once the tail holds this many rows... */
  compactRows: 500,
  /** ...or more bytes than this. */
  compactBytes: 1024 * 1024,
  /** One compaction step folds at most this many rows... */
  stepRows: 250,
  /** ...or this many bytes. */
  stepBytes: 1024 * 1024,
  /** A merged snapshot larger than this stops compaction instead of risking the isolate. */
  maxSnapshotBytes: 16 * 1024 * 1024,
  /** Delay before the first compaction step after the tail crosses a limit. */
  compactDelayMs: 5_000,
  /** At most one catalog bump per page in this window; the rest coalesce. */
  bumpWindowMs: 3_000,
  /** Retry delays after a failed compaction step; the fifth failure stops it. */
  backoffMs: [30_000, 120_000, 600_000, 3_600_000],
  maxCompactionFailures: 5,
  /** A superseded snapshot stays readable this long before R2 cleanup may take it. */
  snapshotGraceMs: 60 * 60 * 1000,
  /** Unnamed versions kept per artifact besides current, pinned and named ones. */
  keepUnnamedVersions: 50,
  /** A pruned or deleted version's R2 object waits this long before cleanup. */
  versionGraceMs: 24 * 60 * 60 * 1000,
} as const;

export interface PushUpdate {
  update_id: string;
  bytes: Uint8Array;
  hlc: string;
  actor: string;
}

export interface PushInput {
  pageId: string;
  ownerId: string;
  orgId: string | null;
  personId: string;
  deviceId: string;
  updates: PushUpdate[];
  now: number;
}

export type PushOutcome =
  | { ok: true; results: { update_id: string; seq: number; status: "applied" | "duplicate" }[]; head_seq: number }
  | { ok: false; reason: "owner_mismatch" };

export interface PulledUpdate {
  seq: number;
  update_id: string;
  bytes: Uint8Array;
  hlc: string;
  person_id: string;
  actor: string;
  at: string;
}

export type SnapshotMeta = {
  sha256: string;
  upto_seq: number;
  size_bytes: number;
  last_actor: string;
  last_person_id: string | null;
  last_hlc: string;
  r2_key: string;
};

export type PullOutcome =
  | { ok: true; compacted: false; updates: PulledUpdate[]; head_seq: number; has_more: boolean }
  | { ok: true; compacted: true; snapshot: SnapshotMeta; head_seq: number }
  | { ok: false; reason: "owner_mismatch" };

export type VersionRow = {
  hash: string;
  room_seq: number;
  r2_key: string;
  size_bytes: number;
  og_image_hash: string | null;
  name: string | null;
  author_person_id: string;
  actor: string;
  created_at: string;
};

export interface RecordVersionInput {
  hash: string;
  roomSeq: number;
  r2Key: string;
  sizeBytes: number;
  name: string | null;
  authorPersonId: string;
  actor: string;
  createdAt: string;
  images: string[];
}

/** A version taken out of the room, with the images it referenced. */
export interface RemovedVersion {
  hash: string;
  r2_key: string;
  size_bytes: number;
  images: string[];
}

const ACTIVE_SNAPSHOT = "SELECT * FROM snapshots WHERE superseded_at IS NULL ORDER BY upto_seq DESC LIMIT 1";

export class PageRoom extends DurableObject<Env> {
  /** When this isolate last bumped the catalog; lost on eviction, which only means one early bump. */
  private lastBumpAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
  }

  // ---------------------------------------------------------------- meta

  private meta(key: string): string | null {
    const row = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0];
    return row ? row.value : null;
  }

  private setMeta(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  private headSeq(): number {
    return Number(this.meta("seq") ?? "0");
  }

  /**
   * Pin the room to its owner on first use; afterwards refuse any caller that
   * names another owner. The Worker's `cloud_pages` check comes first; this is
   * the second wall.
   */
  private claim(pageId: string, ownerId: string, orgId: string | null): boolean {
    const existing = this.meta("owner_id");
    if (existing === null) {
      this.setMeta("owner_id", ownerId);
      this.setMeta("org_id", orgId ?? "");
      this.setMeta("page_id", pageId);
      this.setMeta("encoding", "yjs-v1");
      this.setMeta("seq", "0");
      return true;
    }
    return existing === ownerId;
  }

  /** The room's head, for the Worker. Null before the first write. */
  head(ownerId: string): { head_seq: number } | null {
    if (this.meta("owner_id") !== ownerId) return null;
    return { head_seq: this.headSeq() };
  }

  // ---------------------------------------------------------------- page tokens (A6)

  /** Record a page token minted for this page, dropping expired records. */
  issueToken(jti: string, mintedBy: string, expiresAt: string): void {
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec("DELETE FROM issued_tokens WHERE expires_at <= ?", now);
    this.ctx.storage.sql.exec("DELETE FROM revoked_tokens WHERE expires_at <= ?", now);
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO issued_tokens (jti, minted_by, expires_at) VALUES (?, ?, ?)", jti, mintedBy, expiresAt);
  }

  /** A live token minted here, or null. */
  issuedToken(jti: string): { minted_by: string; expires_at: string } | null {
    const row = this.ctx.storage.sql
      .exec<{ minted_by: string; expires_at: string }>("SELECT minted_by, expires_at FROM issued_tokens WHERE jti = ?", jti)
      .toArray()[0];
    return row && row.expires_at > new Date().toISOString() ? row : null;
  }

  tokenRevoked(jti: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM revoked_tokens WHERE jti = ?", jti).toArray().length > 0;
  }

  /** Stop a token now; kept until it would have expired anyway. */
  revokeToken(jti: string, expiresAt: string, now: string): void {
    this.ctx.storage.sql.exec("DELETE FROM revoked_tokens WHERE expires_at <= ?", now);
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO revoked_tokens (jti, expires_at) VALUES (?, ?)", jti, expiresAt);
  }

  // ---------------------------------------------------------------- push and pull

  /**
   * Store new updates. Already-stored ids answer `duplicate` with their
   * original sequence, so a retried push never doubles a row. The Worker has
   * already recomputed every `update_id` and parsed every update.
   */
  async push(input: PushInput): Promise<PushOutcome> {
    const at = iso(input.now);
    const outcome = this.ctx.storage.transactionSync((): PushOutcome => {
      if (!this.claim(input.pageId, input.ownerId, input.orgId)) return { ok: false, reason: "owner_mismatch" };
      let seq = this.headSeq();
      const results: { update_id: string; seq: number; status: "applied" | "duplicate" }[] = [];
      for (const update of input.updates) {
        const existing = this.ctx.storage.sql
          .exec<{ seq: number }>("SELECT seq FROM updates WHERE update_id = ?", update.update_id)
          .toArray()[0];
        if (existing) {
          results.push({ update_id: update.update_id, seq: existing.seq, status: "duplicate" });
          continue;
        }
        // A row folded into a snapshot is gone from the tail; its content is in
        // the snapshot, so a retry of it is harmless to store again (Yjs
        // ignores items it has already applied).
        seq += 1;
        this.ctx.storage.sql.exec(
          `INSERT INTO updates (seq, update_id, bytes, hlc, person_id, actor, device_id, at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          seq,
          update.update_id,
          update.bytes,
          update.hlc,
          input.personId,
          update.actor,
          input.deviceId,
          at,
        );
        results.push({ update_id: update.update_id, seq, status: "applied" });
        this.setMeta("last_editor_actor", update.actor);
        this.setMeta("last_editor_person_id", input.personId);
        this.setMeta("last_editor_hlc", update.hlc);
      }
      this.setMeta("seq", String(seq));
      return { ok: true, results, head_seq: seq };
    });
    if (outcome.ok && outcome.results.some((result) => result.status === "applied")) {
      await this.afterWrite(input.now);
    }
    return outcome;
  }

  /**
   * Updates after `after`, oldest first, stopping at `limit` rows or
   * `maxBytes` (always at least one row). When `after` predates the tail
   * because it was compacted, answers the snapshot to start from instead.
   */
  pull(ownerId: string, after: number, limit: number, maxBytes: number): PullOutcome {
    const owner = this.meta("owner_id");
    if (owner === null) return { ok: true, compacted: false, updates: [], head_seq: 0, has_more: false };
    if (owner !== ownerId) return { ok: false, reason: "owner_mismatch" };
    const head = this.headSeq();
    const snapshot = this.ctx.storage.sql.exec<SnapshotMeta & { superseded_at: string | null }>(ACTIVE_SNAPSHOT).toArray()[0];
    if (snapshot && after < snapshot.upto_seq) {
      const { sha256, upto_seq, size_bytes, last_actor, last_person_id, last_hlc, r2_key } = snapshot;
      return {
        ok: true,
        compacted: true,
        snapshot: { sha256, upto_seq, size_bytes, last_actor, last_person_id, last_hlc, r2_key },
        head_seq: head,
      };
    }
    const updates: PulledUpdate[] = [];
    let bytes = 0;
    const cursor = this.ctx.storage.sql.exec<{
      seq: number;
      update_id: string;
      bytes: ArrayBuffer;
      hlc: string;
      person_id: string;
      actor: string;
      at: string;
    }>(
      "SELECT seq, update_id, bytes, hlc, person_id, actor, at FROM updates WHERE seq > ? ORDER BY seq LIMIT ?",
      after,
      limit,
    );
    for (const row of cursor) {
      const size = row.bytes.byteLength;
      if (updates.length > 0 && bytes + size > maxBytes) break;
      bytes += size;
      updates.push({ ...row, bytes: new Uint8Array(row.bytes) });
    }
    const last = updates.at(-1)?.seq ?? after;
    return { ok: true, compacted: false, updates, head_seq: head, has_more: last < head };
  }

  /** A snapshot of this room, active or still inside its grace hour. */
  snapshot(ownerId: string, sha256: string): SnapshotMeta | null {
    if (this.meta("owner_id") !== ownerId) return null;
    return (
      this.ctx.storage.sql
        .exec<SnapshotMeta>(
          `SELECT sha256, upto_seq, size_bytes, last_actor, last_person_id, last_hlc, r2_key
           FROM snapshots WHERE sha256 = ?`,
          sha256,
        )
        .toArray()[0] ?? null
    );
  }

  // ---------------------------------------------------------------- catalog and alarm

  private async afterWrite(now: number): Promise<void> {
    if (now - this.lastBumpAt >= ROOM_LIMITS.bumpWindowMs) {
      await this.flushCatalog(now);
    } else {
      this.setMeta("dirty_catalog", "1");
      await this.armAlarm(this.lastBumpAt + ROOM_LIMITS.bumpWindowMs);
    }
    if (this.needsCompaction() && this.meta("compaction_status") === null) {
      await this.armAlarm(now + ROOM_LIMITS.compactDelayMs);
    }
  }

  /** Tell the owner's catalog where this page's head is. A failure or newer write leaves the flag for the alarm. */
  private async flushCatalog(now: number): Promise<boolean> {
    const owner = this.meta("owner_id");
    const pageId = this.meta("page_id");
    if (!owner || !pageId) return true;
    const seq = this.headSeq();
    this.lastBumpAt = now;
    this.setMeta("dirty_catalog", "1");
    try {
      const catalog = this.env.OWNER_CATALOG.get(this.env.OWNER_CATALOG.idFromName(owner));
      await catalog.bump(pageId, seq, this.meta("last_editor_hlc") ?? "", iso(now));
      if (this.headSeq() === seq) {
        this.setMeta("dirty_catalog", "0");
        return true;
      }
      await this.armAlarm(now + ROOM_LIMITS.bumpWindowMs);
      return false;
    } catch {
      await this.armAlarm(now + ROOM_LIMITS.bumpWindowMs);
      return false;
    }
  }

  /** Arm the room's one alarm for `at`, unless an earlier one is already set. */
  private async armAlarm(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  private tailSize(): { rows: number; bytes: number } {
    const row = this.ctx.storage.sql
      .exec<{ rows: number; bytes: number | null }>("SELECT count(*) AS rows, sum(length(bytes)) AS bytes FROM updates")
      .toArray()[0];
    return { rows: row?.rows ?? 0, bytes: row?.bytes ?? 0 };
  }

  private needsCompaction(): boolean {
    const { rows, bytes } = this.tailSize();
    return rows >= ROOM_LIMITS.compactRows || bytes > ROOM_LIMITS.compactBytes;
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    let next: number | null = null;
    const want = (at: number) => {
      next = next === null ? at : Math.min(next, at);
    };
    if (this.meta("dirty_catalog") === "1" && !(await this.flushCatalog(now))) {
      want(now + ROOM_LIMITS.bumpWindowMs);
    }
    if (this.meta("compaction_status") === null && this.needsCompaction()) {
      try {
        await this.compactStep(now);
        this.setMeta("compaction_failures", "0");
        if (this.meta("compaction_status") === null && this.needsCompaction()) want(now + 1_000);
      } catch {
        const failures = Number(this.meta("compaction_failures") ?? "0") + 1;
        this.setMeta("compaction_failures", String(failures));
        if (failures >= ROOM_LIMITS.maxCompactionFailures) {
          this.setMeta("compaction_status", "failed");
          console.log(JSON.stringify({ event: "page_room", code: "compaction_failed", failures }));
        } else {
          want(now + (ROOM_LIMITS.backoffMs[failures - 1] ?? 3_600_000));
        }
      }
    }
    // Re-check after awaits so a write that arrived mid-alarm keeps its wakeup.
    if (this.meta("dirty_catalog") === "1") {
      want(Math.max(Date.now(), this.lastBumpAt + ROOM_LIMITS.bumpWindowMs));
    }
    // The alarm that is running is already spent; set the next one or none.
    if (next !== null) await this.ctx.storage.setAlarm(next);
    else await this.ctx.storage.deleteAlarm();
  }

  /**
   * Fold the oldest tail rows into the active snapshot. Order matters for a
   * crash: the new snapshot is in R2 before any row is deleted, and the old
   * one stays readable for an hour so a reader mid-download finishes.
   */
  private async compactStep(now: number): Promise<void> {
    const pageId = this.meta("page_id");
    const owner = this.meta("owner_id");
    if (!pageId || !owner) return;
    const rows: { seq: number; bytes: Uint8Array; actor: string; person_id: string; hlc: string }[] = [];
    let bytes = 0;
    const cursor = this.ctx.storage.sql.exec<{ seq: number; bytes: ArrayBuffer; actor: string; person_id: string; hlc: string }>(
      "SELECT seq, bytes, actor, person_id, hlc FROM updates ORDER BY seq LIMIT ?",
      ROOM_LIMITS.stepRows,
    );
    for (const row of cursor) {
      if (rows.length > 0 && bytes + row.bytes.byteLength > ROOM_LIMITS.stepBytes) break;
      bytes += row.bytes.byteLength;
      rows.push({ ...row, bytes: new Uint8Array(row.bytes) });
    }
    const last = rows.at(-1);
    if (!last) return;
    const prior = this.ctx.storage.sql.exec<SnapshotMeta>(ACTIVE_SNAPSHOT).toArray()[0];
    const parts: Uint8Array[] = [];
    if (prior) {
      const object = await this.env.PAGES_BUCKET.get(prior.r2_key);
      if (!object) throw new Error("snapshot missing");
      parts.push(new Uint8Array(await object.arrayBuffer()));
    }
    for (const row of rows) parts.push(row.bytes);
    const merged = mergeUpdates(parts);
    if (merged.byteLength > ROOM_LIMITS.maxSnapshotBytes) {
      this.setMeta("compaction_status", "too_large");
      return;
    }
    const sha256 = await sha256Hex(merged);
    const r2Key = `pages/${pageId}/state/${sha256}.yjs`;
    await this.env.PAGES_BUCKET.put(r2Key, merged, { sha256 });
    const at = iso(now);
    this.ctx.storage.transactionSync(() => {
      // Advance upto_seq even when merging a retried update yields the prior snapshot hash.
      this.ctx.storage.sql.exec(
        `INSERT INTO snapshots
           (sha256, upto_seq, r2_key, size_bytes, last_actor, last_person_id, last_hlc, superseded_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT (sha256) DO UPDATE SET
           upto_seq = max(snapshots.upto_seq, excluded.upto_seq),
           last_actor = excluded.last_actor,
           last_person_id = excluded.last_person_id,
           last_hlc = excluded.last_hlc,
           superseded_at = NULL`,
        sha256,
        last.seq,
        r2Key,
        merged.byteLength,
        last.actor,
        last.person_id,
        last.hlc,
        at,
      );
      if (prior && prior.sha256 !== sha256) {
        this.ctx.storage.sql.exec("UPDATE snapshots SET superseded_at = ? WHERE sha256 = ?", at, prior.sha256);
      }
      this.ctx.storage.sql.exec("DELETE FROM updates WHERE seq <= ?", last.seq);
    });
    const delta = merged.byteLength - (prior?.size_bytes ?? 0);
    const statements = [
      this.env.DB.prepare("DELETE FROM r2_gc_queue WHERE r2_key = ?1").bind(r2Key),
      this.env.DB.prepare(
        `INSERT INTO owner_usage (owner_id, snapshot_bytes, updated_at) VALUES (?1, max(0, ?2), ?3)
         ON CONFLICT (owner_id) DO UPDATE SET snapshot_bytes = max(0, snapshot_bytes + ?2), updated_at = ?3`,
      ).bind(owner, delta, at),
    ];
    if (prior && prior.sha256 !== sha256) {
      statements.push(
        this.env.DB.prepare(
          `INSERT INTO r2_gc_queue (r2_key, owner_id, kind, size_bytes, not_before_at, created_at)
           VALUES (?1, ?2, 'snapshot', ?3, ?4, ?5) ON CONFLICT (r2_key) DO NOTHING`,
        ).bind(prior.r2_key, owner, prior.size_bytes, iso(now + ROOM_LIMITS.snapshotGraceMs), at),
      );
    }
    await this.env.DB.batch(statements);
  }

  // ---------------------------------------------------------------- versions (A2)

  /** Record a published version scoped to `keyPrefix`. Clears leftover rows from a previously deleted artifact on this page. */
  recordVersion(ownerId: string, keyPrefix: string, input: RecordVersionInput): { created: boolean; version: VersionRow } | null {
    if (this.meta("owner_id") !== ownerId) return null;
    return this.ctx.storage.transactionSync(() => {
      const existing = this.versionRow(input.hash);
      if (existing && existing.r2_key.startsWith(keyPrefix)) return { created: false, version: existing };
      const stale = this.ctx.storage.sql
        .exec<{ hash: string; r2_key: string }>("SELECT hash, r2_key FROM versions")
        .toArray()
        .filter((row) => !row.r2_key.startsWith(keyPrefix));
      for (const row of stale) this.takeVersion(row.hash);
      this.ctx.storage.sql.exec(
        `INSERT INTO versions (hash, room_seq, r2_key, size_bytes, og_image_hash, name, author_person_id, actor, created_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
        input.hash,
        input.roomSeq,
        input.r2Key,
        input.sizeBytes,
        input.name,
        input.authorPersonId,
        input.actor,
        input.createdAt,
      );
      for (const sha of new Set(input.images)) {
        this.ctx.storage.sql.exec("INSERT INTO version_images (hash, sha256) VALUES (?, ?)", input.hash, sha);
      }
      const version = this.versionRow(input.hash);
      if (!version) throw new Error("version row missing after insert");
      return { created: true, version };
    });
  }

  private versionRow(hash: string): VersionRow | null {
    return this.ctx.storage.sql.exec<VersionRow>("SELECT * FROM versions WHERE hash = ?", hash).toArray()[0] ?? null;
  }

  getVersion(ownerId: string, keyPrefix: string, hash: string): VersionRow | null {
    if (this.meta("owner_id") !== ownerId) return null;
    const row = this.versionRow(hash);
    return row && row.r2_key.startsWith(keyPrefix) ? row : null;
  }

  /** Newest first. `before` is the `created_at|hash` of the last row a reader saw. */
  listVersions(ownerId: string, keyPrefix: string, limit: number, before: string | null): { versions: VersionRow[]; next: string | null } {
    if (this.meta("owner_id") !== ownerId) return { versions: [], next: null };
    const [beforeAt, beforeHash] = before ? before.split("|") : [null, null];
    const rows = this.ctx.storage.sql
      .exec<VersionRow>(
        `SELECT * FROM versions
         WHERE substr(r2_key, 1, ?1) = ?2
           AND (?3 IS NULL OR created_at < ?3 OR (created_at = ?3 AND hash < ?4))
         ORDER BY created_at DESC, hash DESC LIMIT ?5`,
        keyPrefix.length,
        keyPrefix,
        beforeAt,
        beforeHash,
        limit + 1,
      )
      .toArray();
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return { versions: page, next: rows.length > limit && last ? `${last.created_at}|${last.hash}` : null };
  }

  nameVersion(ownerId: string, keyPrefix: string, hash: string, name: string | null): VersionRow | null {
    if (this.meta("owner_id") !== ownerId) return null;
    const existing = this.versionRow(hash);
    if (!existing || !existing.r2_key.startsWith(keyPrefix)) return null;
    this.ctx.storage.sql.exec("UPDATE versions SET name = ? WHERE hash = ?", name, hash);
    return this.versionRow(hash);
  }

  private takeVersion(hash: string): (RemovedVersion & { version: VersionRow }) | null {
    const row = this.versionRow(hash);
    if (!row) return null;
    const images = this.ctx.storage.sql
      .exec<{ sha256: string }>("SELECT sha256 FROM version_images WHERE hash = ?", hash)
      .toArray()
      .map((image) => image.sha256);
    this.ctx.storage.sql.exec("DELETE FROM version_images WHERE hash = ?", hash);
    this.ctx.storage.sql.exec("DELETE FROM versions WHERE hash = ?", hash);
    return { hash, r2_key: row.r2_key, size_bytes: row.size_bytes, images, version: row };
  }

  deleteVersion(ownerId: string, keyPrefix: string, hash: string): (RemovedVersion & { version: VersionRow }) | null {
    if (this.meta("owner_id") !== ownerId) return null;
    return this.ctx.storage.transactionSync(() => {
      const existing = this.versionRow(hash);
      if (!existing || !existing.r2_key.startsWith(keyPrefix)) return null;
      return this.takeVersion(hash);
    });
  }

  /** Re-insert a version row if the matching D1 delete guard rejected the removal. */
  restoreVersion(ownerId: string, version: VersionRow, images: string[]): void {
    if (this.meta("owner_id") !== ownerId) return;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO versions (hash, room_seq, r2_key, size_bytes, og_image_hash, name, author_person_id, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        version.hash,
        version.room_seq,
        version.r2_key,
        version.size_bytes,
        version.og_image_hash,
        version.name,
        version.author_person_id,
        version.actor,
        version.created_at,
      );
      for (const sha of new Set(images)) {
        this.ctx.storage.sql.exec("INSERT OR IGNORE INTO version_images (hash, sha256) VALUES (?, ?)", version.hash, sha);
      }
    });
  }

  /** Drop every version recorded under `keyPrefix` when its artifact is deleted. */
  clearVersions(ownerId: string, keyPrefix: string): RemovedVersion[] {
    if (this.meta("owner_id") !== ownerId) return [];
    return this.ctx.storage.transactionSync(() => {
      const hashes = this.ctx.storage.sql
        .exec<{ hash: string }>("SELECT hash FROM versions WHERE substr(r2_key, 1, ?1) = ?2", keyPrefix.length, keyPrefix)
        .toArray()
        .map((row) => row.hash);
      const removed: RemovedVersion[] = [];
      for (const hash of hashes) {
        const taken = this.takeVersion(hash);
        if (taken) removed.push({ hash: taken.hash, r2_key: taken.r2_key, size_bytes: taken.size_bytes, images: taken.images });
      }
      return removed;
    });
  }

  /**
   * Drop unnamed versions past the newest `keepUnnamed`, never touching a hash
   * in `keep` (the current and pinned versions) or a named one.
   */
  pruneVersions(ownerId: string, keyPrefix: string, keep: string[], keepUnnamed: number): RemovedVersion[] {
    if (this.meta("owner_id") !== ownerId) return [];
    return this.ctx.storage.transactionSync(() => {
      const unnamed = this.ctx.storage.sql
        .exec<{ hash: string }>(
          "SELECT hash FROM versions WHERE substr(r2_key, 1, ?1) = ?2 AND name IS NULL ORDER BY created_at DESC, hash DESC",
          keyPrefix.length,
          keyPrefix,
        )
        .toArray()
        .map((row) => row.hash)
        .filter((hash) => !keep.includes(hash));
      const removed: RemovedVersion[] = [];
      for (const hash of unnamed.slice(keepUnnamed)) {
        const taken = this.takeVersion(hash);
        if (taken) removed.push({ hash: taken.hash, r2_key: taken.r2_key, size_bytes: taken.size_bytes, images: taken.images });
      }
      return removed;
    });
  }
}
