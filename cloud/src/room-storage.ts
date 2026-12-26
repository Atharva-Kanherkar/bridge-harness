/**
 * Block storage in a page's `PageRoom` (A9): small key/value state that an
 * interactive block on the page keeps, per reader (`personal`) or for
 * everyone with access (`shared`). Rows live in the `storage` table that A0
 * pinned; this class only runs inside the room's transaction. Who may read or
 * write is decided by the Worker (`page-storage.ts`) before it gets here.
 *
 * Totals are kept as `meta` counters (`storage_bytes`, `storage_keys`,
 * `storage_personal:<personId>`) and moved by the exact difference on every
 * write, so a write never scans the table.
 */

import type { Outcome } from "./room-comments";

export type StorageScope = "personal" | "shared";

export const STORAGE_LIMITS = {
  keyBytes: 256,
  valueBytes: 256 * 1024,
  keys: 5_000,
  totalBytes: 20 * 1024 * 1024,
  personalBytes: 512 * 1024,
  listLimit: 100,
  snapshotBytes: 2 * 1024 * 1024,
} as const;

/** One row's place: `owner` is `''` for `shared` and the reader's person id for `personal`. */
export interface StorageAddress {
  blockId: string;
  scope: StorageScope;
  owner: string;
  key: string;
}

export type StorageItem = {
  key: string;
  value: string;
  rev: number;
};

export interface StorageValue {
  value: string | null;
  rev: number;
}

export interface StorageList {
  items: StorageItem[];
  cursor: string | null;
}

/** Every `shared` row, block by block, or `tooLarge` past the snapshot cap. */
export type StorageSnapshot = { tooLarge: false; blocks: Record<string, Record<string, string>> } | { tooLarge: true; bytes: number };

const encoder = new TextEncoder();
export const utf8Bytes = (text: string): number => encoder.encode(text).length;

const refuse = (status: number, error: string, extra?: Record<string, unknown>) => ({ ok: false as const, status, error, ...(extra ? { extra } : {}) });

type Row = {
  value: string;
  rev: number;
  byte_len: number;
};

export class StorageStore {
  constructor(private readonly sql: SqlStorage) {}

  private counter(key: string): number {
    const row = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0];
    return row ? Number(row.value) : 0;
  }

  private move(key: string, delta: number): void {
    if (delta === 0) return;
    const next = Math.max(0, this.counter(key) + delta);
    this.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, String(next));
  }

  private row(at: StorageAddress): Row | null {
    return (
      this.sql
        .exec<Row>(
          "SELECT value, rev, byte_len FROM storage WHERE block_id = ? AND scope = ? AND scope_owner_id = ? AND key = ?",
          at.blockId,
          at.scope,
          at.owner,
          at.key,
        )
        .toArray()[0] ?? null
    );
  }

  /** `ifRev` 0 means the key must not exist; any other value must equal its rev. */
  private conflict(existing: Row | null, ifRev: number | null) {
    if (ifRev === null) return null;
    const current = existing?.rev ?? 0;
    if (ifRev === current) return null;
    return refuse(409, "storage_conflict", { current_rev: current, current_value: existing?.value ?? null });
  }

  get(at: StorageAddress): StorageValue {
    const row = this.row(at);
    return row ? { value: row.value, rev: row.rev } : { value: null, rev: 0 };
  }

  set(at: StorageAddress, value: string, ifRev: number | null, personId: string, now: number): Outcome<{ rev: number }> {
    const existing = this.row(at);
    const conflict = this.conflict(existing, ifRev);
    if (conflict) return conflict;
    const bytes = utf8Bytes(at.key) + utf8Bytes(value);
    const delta = bytes - (existing?.byte_len ?? 0);
    const added = existing ? 0 : 1;
    const keys = this.counter("storage_keys");
    if (added > 0 && keys + added > STORAGE_LIMITS.keys) return refuse(413, "quota_exceeded", { resource: "storage_keys", limit: STORAGE_LIMITS.keys, used: keys });
    const total = this.counter("storage_bytes");
    if (delta > 0 && total + delta > STORAGE_LIMITS.totalBytes) return refuse(413, "quota_exceeded", { resource: "storage_bytes", limit: STORAGE_LIMITS.totalBytes, used: total });
    const personalKey = `storage_personal:${at.owner}`;
    if (at.scope === "personal" && delta > 0) {
      const used = this.counter(personalKey);
      if (used + delta > STORAGE_LIMITS.personalBytes) return refuse(413, "quota_exceeded", { resource: "personal_bytes", limit: STORAGE_LIMITS.personalBytes, used });
    }
    const rev = (existing?.rev ?? 0) + 1;
    this.sql.exec(
      `INSERT INTO storage (block_id, scope, scope_owner_id, key, value, rev, byte_len, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (block_id, scope, scope_owner_id, key) DO UPDATE SET
         value = excluded.value, rev = excluded.rev, byte_len = excluded.byte_len,
         updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      at.blockId,
      at.scope,
      at.owner,
      at.key,
      value,
      rev,
      bytes,
      personId,
      new Date(now).toISOString(),
    );
    this.move("storage_keys", added);
    this.move("storage_bytes", delta);
    if (at.scope === "personal") this.move(personalKey, delta);
    return { ok: true, rev };
  }

  delete(at: StorageAddress, ifRev: number | null): Outcome<{ deleted: boolean }> {
    const existing = this.row(at);
    const conflict = this.conflict(existing, ifRev);
    if (conflict) return conflict;
    if (!existing) return { ok: true, deleted: false };
    this.sql.exec("DELETE FROM storage WHERE block_id = ? AND scope = ? AND scope_owner_id = ? AND key = ?", at.blockId, at.scope, at.owner, at.key);
    this.move("storage_keys", -1);
    this.move("storage_bytes", -existing.byte_len);
    if (at.scope === "personal") this.move(`storage_personal:${at.owner}`, -existing.byte_len);
    return { ok: true, deleted: true };
  }

  /** Keys after `cursor` in byte order, optionally starting with `prefix`. */
  list(blockId: string, scope: StorageScope, owner: string, prefix: string, cursor: string | null, limit: number): StorageList {
    const rows = this.sql
      .exec<StorageItem>(
        `SELECT key, value, rev FROM storage
         WHERE block_id = ? AND scope = ? AND scope_owner_id = ? AND key > ? AND substr(key, 1, length(?)) = ?
         ORDER BY key LIMIT ?`,
        blockId,
        scope,
        owner,
        cursor ?? "",
        prefix,
        prefix,
        limit + 1,
      )
      .toArray();
    const more = rows.length > limit;
    const items = more ? rows.slice(0, limit) : rows;
    return { items, cursor: more ? (items[items.length - 1]?.key ?? null) : null };
  }

  /** Every `shared` row for a publish, sorted by block then key. */
  snapshot(): StorageSnapshot {
    const total = this.sql.exec<{ bytes: number | null }>("SELECT sum(byte_len) AS bytes FROM storage WHERE scope = 'shared'").toArray()[0]?.bytes ?? 0;
    if (total > STORAGE_LIMITS.snapshotBytes) return { tooLarge: true, bytes: total };
    const blocks: Record<string, Record<string, string>> = {};
    for (const row of this.sql.exec<{ block_id: string; key: string; value: string }>(
      "SELECT block_id, key, value FROM storage WHERE scope = 'shared' ORDER BY block_id, key",
    )) {
      (blocks[row.block_id] ??= {})[row.key] = row.value;
    }
    return { tooLarge: false, blocks };
  }
}
