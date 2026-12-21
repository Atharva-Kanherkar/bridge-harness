import { DurableObject } from "cloudflare:workers";
import type { AuditAction } from "./audit";
import { newAuditId } from "./directory";
import type { Env } from "./env";
import { policyRefusal, type PublicPolicy } from "./policy";
import { LIMITS, refusalFor, sharedRefusalFor, type Change, type Refusal } from "./validate";

/**
 * One owner's records: one SQLite-backed Durable Object per owner, addressed
 * by the owner id. It stores whatever collection it is handed and knows
 * nothing about what a collection means.
 *
 * It trusts its caller. The Worker checks membership in the directory before
 * it ever reaches a stub, so nothing here decides who may read or write.
 */

/** Exported so a test can pin it: a new collection never changes it (rule 7). */
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS records (
    collection TEXT NOT NULL,
    id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    schema_version INTEGER NOT NULL,
    payload TEXT,
    rev INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    locked INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    updated_by_person TEXT NOT NULL,
    updated_by_device TEXT NOT NULL,
    deleted_at TEXT,
    PRIMARY KEY (collection, id)
  )`,
  "CREATE UNIQUE INDEX IF NOT EXISTS records_seq ON records (seq)",
  `CREATE TABLE IF NOT EXISTS blobs (
    key TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    content_type TEXT NOT NULL,
    record_collection TEXT NOT NULL,
    record_id TEXT NOT NULL
  )`,
];

/** The last `seq` handed out. Kept apart from the rows so it only goes up. */
const SEQ_KEY = "seq";
/** Set once the owner's storage is wiped; the store then refuses everything. */
const WIPED_KEY = "wiped_at";
/** Audit rows written here with the records and not yet in D1, by event id. */
const AUDIT_PREFIX = "audit:";
/** How long a failed audit delivery waits before the alarm tries again. */
export const AUDIT_RETRY_MS = 30_000;

export interface Writer {
  personId: string;
  deviceId: string;
  /**
   * Set for an owner inside an organization. A push that applies anything
   * then leaves one `audit_events` row (rule 12).
   */
  audit: {
    orgId: string;
    ownerId: string;
    share?: { sourceOwnerId: string; sourceRecordId: string };
    /**
     * The row a route names itself (a skill's publish, update or remove),
     * instead of `records.push`. Written only when a change applied.
     */
    event?: { action: AuditAction; detail: Record<string, unknown> };
  } | null;
  /**
   * Checked in the same transaction as the write, so two writers racing
   * cannot both pass: `unique` names a top-level payload field no other live
   * record of the collection may share (`duplicate`), and `maxLive` caps the
   * collection's live records when a change would add one (`limit_reached`).
   */
  guard?: { unique?: string; maxLive?: number };
}

/** One live record's fields, read without its payload (`summaries`). */
export interface RecordSummary {
  id: string;
  rev: number;
  seq: number;
  locked: boolean;
  updated_at: string;
  updated_by_person: string;
  /** The stored payload's UTF-8 size. */
  bytes: number;
  /** Each asked-for top-level field, as `json_extract` gives it: an array or object comes as its JSON text. */
  fields: Record<string, unknown>;
  /** Each asked-for top-level array field's length: 0 for a value that is not an array, null when absent. */
  lengths: Record<string, number | null>;
  /** Each asked-for top-level array's total UTF-8 bytes of its items' `text`: 0 when absent or not an array. */
  text_bytes: Record<string, number>;
}

/** A top-level payload key `summaries` may read. */
const FIELD = /^[a-z][a-z0-9_]{0,31}$/;

/** One `audit_events` row, as it waits here for D1. */
interface PendingAudit {
  id: string;
  org_id: string;
  actor_person_id: string;
  actor_device_id: string;
  action: AuditAction;
  target_kind: string;
  target_id: string;
  detail: string;
  at: string;
}

export type ChangeResult =
  | { status: "applied"; collection: string; id: string; rev: number; seq: number }
  | { status: "stale"; collection: string; id: string; rev: number }
  | { status: "refused"; collection: string; id: string; reason: Refusal };

export interface StoredRecord {
  collection: string;
  id: string;
  scope_key: string;
  schema_version: number;
  /**
   * The payload as the JSON text it was stored as; null on a tombstone. The
   * Worker splices it into the response instead of parsing it again.
   */
  payload_json: string | null;
  rev: number;
  seq: number;
  locked: boolean;
  deleted: boolean;
  deleted_at: string | null;
  updated_at: string;
  updated_by_person: string;
  updated_by_device: string;
}

/** A record's lock as `setLocked` answers it. */
export interface LockState {
  collection: string;
  id: string;
  rev: number;
  seq: number;
  locked: boolean;
}

export interface Page {
  records: StoredRecord[];
  next_after: number;
  has_more: boolean;
}

/** Answers from a store whose owner was deleted. The Worker maps it to 404. */
export interface Gone {
  gone: true;
}

type RecordRow = {
  collection: string;
  id: string;
  scope_key: string;
  schema_version: number;
  payload: string | null;
  rev: number;
  seq: number;
  locked: number;
  updated_at: string;
  updated_by_person: string;
  updated_by_device: string;
  deleted_at: string | null;
};

export class OwnerStore extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (!this.wiped()) this.migrate();
  }

  private migrate(): void {
    for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
  }

  private wiped(): boolean {
    return this.ctx.storage.kv.get(WIPED_KEY) !== undefined;
  }

  private nextSeq(): number {
    const next = (this.ctx.storage.kv.get<number>(SEQ_KEY) ?? 0) + 1;
    this.ctx.storage.kv.put(SEQ_KEY, next);
    return next;
  }

  /**
   * Apply changes in order. Each answers on its own; one bad change blocks
   * none. For an owner inside an organization, the audit row for what
   * applied commits here in the same transaction as the records, then goes
   * to D1 before this answers. If D1 cannot take it, an alarm retries until
   * it does, so no audited write is ever left without its row.
   */
  async push(writer: Writer, changes: Change[], now = new Date().toISOString()): Promise<ChangeResult[] | Gone> {
    if (this.wiped()) return { gone: true };
    const results = this.ctx.storage.transactionSync(() => {
      const applied = this.apply(writer, changes, now);
      if (writer.audit) this.queueAudit(writer, changes, applied, now);
      return applied;
    });
    if (writer.audit) await this.deliverAudit();
    return results;
  }

  private apply(writer: Writer, changes: Change[], now: string): ChangeResult[] {
    const sql = this.ctx.storage.sql;
    return changes.map((change): ChangeResult => {
      const { collection, id } = change;
      // An owner inside an organization is exactly one whose writes are
      // audited, and only there are a workflow's grants refused (T3).
      const reason = refusalFor(change) ?? (writer.audit ? sharedRefusalFor(change) : null);
      if (reason) return { status: "refused", collection, id, reason };

      const current = sql
        .exec<{ rev: number; locked: number }>(
          "SELECT rev, locked FROM records WHERE collection = ? AND id = ?",
          collection,
          id,
        )
        .toArray()[0];
      if (current?.locked) return { status: "refused", collection, id, reason: "locked" };
      const currentRev = current?.rev ?? 0;
      if (change.base_rev !== currentRev) {
        return { status: "stale", collection, id, rev: currentRev };
      }
      const guarded = change.deleted ? null : this.guardRefusal(writer.guard, change);
      if (guarded) return { status: "refused", collection, id, reason: guarded };

      const rev = currentRev + 1;
      const seq = this.nextSeq();
      sql.exec(
        `INSERT INTO records (collection, id, scope_key, schema_version, payload, rev, seq,
           updated_at, updated_by_person, updated_by_device, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (collection, id) DO UPDATE SET
           scope_key = excluded.scope_key,
           schema_version = excluded.schema_version,
           payload = excluded.payload,
           rev = excluded.rev,
           seq = excluded.seq,
           updated_at = excluded.updated_at,
           updated_by_person = excluded.updated_by_person,
           updated_by_device = excluded.updated_by_device,
           deleted_at = excluded.deleted_at`,
        collection,
        id,
        change.scope_key,
        change.schema_version,
        // A tombstone keeps no payload.
        change.deleted ? null : JSON.stringify(change.payload),
        rev,
        seq,
        now,
        writer.personId,
        writer.deviceId,
        change.deleted ? now : null,
      );
      return { status: "applied", collection, id, rev, seq };
    });
  }

  private guardRefusal(guard: Writer["guard"], change: Change): Refusal | null {
    if (!guard) return null;
    const sql = this.ctx.storage.sql;
    const { collection, id } = change;
    if (guard.unique !== undefined) {
      if (!FIELD.test(guard.unique)) throw new Error(`not a payload field: ${guard.unique}`);
      const value = (change.payload as Record<string, unknown> | null)?.[guard.unique];
      if (typeof value === "string" || typeof value === "number") {
        const taken = sql
          .exec(
            `SELECT 1 FROM records WHERE collection = ? AND id != ? AND deleted_at IS NULL
               AND json_extract(payload, '$.${guard.unique}') = ? LIMIT 1`,
            collection,
            id,
            value,
          )
          .toArray();
        if (taken.length > 0) return "duplicate";
      }
    }
    if (guard.maxLive !== undefined) {
      const live = sql
        .exec<{ live: number }>(
          "SELECT EXISTS (SELECT 1 FROM records WHERE collection = ? AND id = ? AND deleted_at IS NULL) AS live",
          collection,
          id,
        )
        .one().live;
      if (!live) {
        const count = sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM records WHERE collection = ? AND deleted_at IS NULL", collection)
          .one().n;
        if (count >= guard.maxLive) return "limit_reached";
      }
    }
    return null;
  }

  /** Queue one audit row for the changes that applied. Never a payload. */
  private queueAudit(writer: Writer, changes: Change[], results: ChangeResult[], now: string): void {
    const audit = writer.audit;
    if (!audit) return;
    const applied = results.flatMap((result, index) =>
      result.status === "applied"
        ? [{ collection: result.collection, id: result.id, rev: result.rev, deleted: changes[index]?.deleted ?? false }]
        : [],
    );
    const first = applied[0];
    if (!first) return;
    const event: PendingAudit = {
      id: newAuditId(),
      org_id: audit.orgId,
      actor_person_id: writer.personId,
      actor_device_id: writer.deviceId,
      action: audit.event?.action ?? (audit.share ? "record.share" : "records.push"),
      target_kind: "owner",
      target_id: audit.ownerId,
      detail: JSON.stringify(audit.event ? audit.event.detail : audit.share ? {
        collection: first.collection,
        record_id: first.id,
        source_owner_id: audit.share.sourceOwnerId,
        source_record_id: audit.share.sourceRecordId,
      } : { changes: applied }),
      at: now,
    };
    this.ctx.storage.kv.put(`${AUDIT_PREFIX}${event.id}`, event);
  }

  /**
   * Write every queued audit row to D1, each idempotent on its id, and drop
   * it here once D1 has it. On a failure the rest wait for the alarm.
   */
  private async deliverAudit(): Promise<void> {
    const pending = [...this.ctx.storage.kv.list<PendingAudit>({ prefix: AUDIT_PREFIX })];
    for (const [key, event] of pending) {
      try {
        await this.env.DB.prepare(
          `INSERT INTO audit_events
             (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
           ON CONFLICT (id) DO NOTHING`,
        )
          .bind(
            event.id,
            event.org_id,
            event.actor_person_id,
            event.actor_device_id,
            event.action,
            event.target_kind,
            event.target_id,
            event.detail,
            event.at,
          )
          .run();
      } catch {
        await this.ctx.storage.setAlarm(Date.now() + AUDIT_RETRY_MS);
        return;
      }
      this.ctx.storage.kv.delete(key);
    }
  }

  /** Retry audit rows D1 did not take, until it takes them all. */
  override async alarm(): Promise<void> {
    await this.deliverAudit();
  }

  /**
   * Records with `seq` greater than `after`, ascending, tombstones included.
   * A page ends at `limit` records or once its payloads pass
   * `LIMITS.maxPullBytes`, whichever comes first, and always holds at least
   * one record when there is one. Sizes are read first, without payloads, so
   * nothing past the page is loaded.
   */
  pull(after: number, limit: number, exclude: readonly string[] = []): Page | Gone {
    if (this.wiped()) return { gone: true };
    const sql = this.ctx.storage.sql;
    const excluded = JSON.stringify(exclude);
    const sizes = sql
      .exec<{ seq: number; bytes: number | null }>(
        `SELECT seq, length(CAST(payload AS BLOB)) AS bytes FROM records
         WHERE seq > ? AND collection NOT IN (SELECT value FROM json_each(?)) ORDER BY seq LIMIT ?`,
        after,
        excluded,
        limit + 1,
      )
      .toArray();
    let take = 0;
    let bytes = 0;
    for (const row of sizes) {
      const size = row.bytes ?? 0;
      if (take === limit || (take > 0 && bytes + size > LIMITS.maxPullBytes)) break;
      bytes += size;
      take += 1;
    }
    const last = sizes[take - 1]?.seq;
    if (last === undefined) return { records: [], next_after: after, has_more: false };
    const rows = sql
      .exec<RecordRow>(
        `SELECT collection, id, scope_key, schema_version, payload, rev, seq, locked,
                updated_at, updated_by_person, updated_by_device, deleted_at
         FROM records WHERE seq > ? AND seq <= ? AND collection NOT IN (SELECT value FROM json_each(?))
         ORDER BY seq`,
        after,
        last,
        excluded,
      )
      .toArray();
    const hasMore = sizes.length > take;
    const records = rows.map(
      (row): StoredRecord => ({
        collection: row.collection,
        id: row.id,
        scope_key: row.scope_key,
        schema_version: row.schema_version,
        payload_json: row.payload,
        rev: row.rev,
        seq: row.seq,
        locked: row.locked !== 0,
        deleted: row.deleted_at !== null,
        deleted_at: row.deleted_at,
        updated_at: row.updated_at,
        updated_by_person: row.updated_by_person,
        updated_by_device: row.updated_by_device,
      }),
    );
    return { records, next_after: records.at(-1)?.seq ?? after, has_more: hasMore };
  }

  /**
   * Every live record of one collection, newest change first, with the
   * top-level payload `fields` and array `lengths` asked for, read in SQL so
   * no payload is loaded into the isolate. A list of shared skills is a few
   * hundred bytes a row, not every skill's files.
   */
  summaries(
    collection: string,
    fields: readonly string[],
    lengths: readonly string[] = [],
    textTotals: readonly string[] = [],
  ): RecordSummary[] | Gone {
    if (this.wiped()) return { gone: true };
    for (const name of [...fields, ...lengths, ...textTotals]) {
      if (!FIELD.test(name)) throw new Error(`not a payload field: ${name}`);
    }
    const picks = [
      ...fields.map((name, index) => `json_extract(payload, '$.${name}') AS f${index}`),
      ...lengths.map((name, index) => `json_array_length(payload, '$.${name}') AS l${index}`),
      ...textTotals.map(
        (name, index) =>
          `(SELECT coalesce(sum(length(CAST(json_extract(item.value, '$.text') AS BLOB))), 0)
            FROM json_each(payload, '$.${name}') AS item
            WHERE json_type(payload, '$.${name}') = 'array') AS t${index}`,
      ),
    ];
    const rows = this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT id, rev, seq, locked, updated_at, updated_by_person,
                length(CAST(payload AS BLOB)) AS bytes${picks.length ? `, ${picks.join(", ")}` : ""}
         FROM records WHERE collection = ? AND deleted_at IS NULL ORDER BY seq DESC`,
        collection,
      )
      .toArray();
    return rows.map((row) => ({
      id: String(row.id),
      rev: Number(row.rev),
      seq: Number(row.seq),
      locked: Number(row.locked) !== 0,
      updated_at: String(row.updated_at),
      updated_by_person: String(row.updated_by_person),
      bytes: Number(row.bytes ?? 0),
      fields: Object.fromEntries(fields.map((name, index) => [name, row[`f${index}`] ?? null])),
      lengths: Object.fromEntries(lengths.map((name, index) => {
        const value = row[`l${index}`];
        return [name, value === null || value === undefined ? null : Number(value)];
      })),
      text_bytes: Object.fromEntries(textTotals.map((name, index) => [name, Number(row[`t${index}`] ?? 0)])),
    }));
  }

  /**
   * Read one live (non-deleted) record by collection and id, for sharing a
   * copy to a team. Returns null when absent or already tombstoned.
   */
  get(collection: string, id: string): StoredRecord | null | Gone {
    if (this.wiped()) return { gone: true };
    const row = this.ctx.storage.sql
      .exec<RecordRow>(
        `SELECT collection, id, scope_key, schema_version, payload, rev, seq, locked,
                updated_at, updated_by_person, updated_by_device, deleted_at
         FROM records WHERE collection = ? AND id = ? AND deleted_at IS NULL`,
        collection,
        id,
      )
      .toArray()[0];
    if (!row) return null;
    return {
      collection: row.collection,
      id: row.id,
      scope_key: row.scope_key,
      schema_version: row.schema_version,
      payload_json: row.payload,
      rev: row.rev,
      seq: row.seq,
      locked: row.locked !== 0,
      deleted: false,
      deleted_at: null,
      updated_at: row.updated_at,
      updated_by_person: row.updated_by_person,
      updated_by_device: row.updated_by_device,
    };
  }

  /**
   * Lock or unlock one live record. A change bumps its rev and seq, so the
   * next pull carries the flag, and queues one `record.lock` or
   * `record.unlock` audit row in the same transaction. Setting the state it
   * already has changes nothing and audits nothing. Null when the record is
   * missing or deleted.
   */
  async setLocked(
    writer: Writer,
    collection: string,
    id: string,
    locked: boolean,
    now = new Date().toISOString(),
  ): Promise<{ record: LockState; changed: boolean } | null | Gone> {
    if (this.wiped()) return { gone: true };
    const sql = this.ctx.storage.sql;
    const outcome = this.ctx.storage.transactionSync(() => {
      const row = sql
        .exec<{ rev: number; seq: number; locked: number }>(
          "SELECT rev, seq, locked FROM records WHERE collection = ? AND id = ? AND deleted_at IS NULL",
          collection,
          id,
        )
        .toArray()[0];
      if (!row) return null;
      if ((row.locked !== 0) === locked) {
        return { record: { collection, id, rev: row.rev, seq: row.seq, locked }, changed: false };
      }
      const rev = row.rev + 1;
      const seq = this.nextSeq();
      sql.exec(
        `UPDATE records
         SET locked = ?, rev = ?, seq = ?, updated_at = ?, updated_by_person = ?, updated_by_device = ?
         WHERE collection = ? AND id = ?`,
        locked ? 1 : 0,
        rev,
        seq,
        now,
        writer.personId,
        writer.deviceId,
        collection,
        id,
      );
      const audit = writer.audit;
      if (audit) {
        const event: PendingAudit = {
          id: newAuditId(),
          org_id: audit.orgId,
          actor_person_id: writer.personId,
          actor_device_id: writer.deviceId,
          action: locked ? "record.lock" : "record.unlock",
          target_kind: "owner",
          target_id: audit.ownerId,
          detail: JSON.stringify({ collection, record_id: id }),
          at: now,
        };
        this.ctx.storage.kv.put(`${AUDIT_PREFIX}${event.id}`, event);
      }
      return { record: { collection, id, rev, seq, locked }, changed: true };
    });
    if (outcome?.changed && writer.audit) await this.deliverAudit();
    return outcome;
  }

  /**
   * Tombstone every live record in this store (used by cascading team delete),
   * dropping payloads while preserving tombstones and advancing rev/seq.
   */
  tombstoneAll(writer: Writer, now = new Date().toISOString()): number | Gone {
    if (this.wiped()) return { gone: true };
    return this.ctx.storage.transactionSync(() => this.tombstone(this.liveRows(), writer, now).length);
  }

  /**
   * Tombstone every live record `policy` keeps out of this owner, which is
   * of `kind` inside the policy's organization. Each tombstone gets a new
   * rev and seq, so devices drop the record on their next pull. Answers the
   * count per collection.
   */
  removeForbidden(
    writer: Writer,
    policy: PublicPolicy,
    kind: "person" | "team" | "org",
    now = new Date().toISOString(),
  ): Record<string, number> | Gone {
    if (this.wiped()) return { gone: true };
    return this.ctx.storage.transactionSync(() => {
      const forbidden = this.liveRows().filter((row) => policyRefusal(policy, kind, row.collection) !== null);
      const counts: Record<string, number> = {};
      for (const row of this.tombstone(forbidden, writer, now)) {
        counts[row.collection] = (counts[row.collection] ?? 0) + 1;
      }
      return counts;
    });
  }

  private liveRows(): { collection: string; id: string; rev: number }[] {
    return this.ctx.storage.sql
      .exec<{ collection: string; id: string; rev: number }>(
        "SELECT collection, id, rev FROM records WHERE deleted_at IS NULL ORDER BY seq",
      )
      .toArray();
  }

  /** Tombstone `rows`, in the caller's transaction. */
  private tombstone<Row extends { collection: string; id: string; rev: number }>(
    rows: Row[],
    writer: Writer,
    now: string,
  ): Row[] {
    const sql = this.ctx.storage.sql;
    for (const row of rows) {
      sql.exec(
        `UPDATE records
         SET payload = NULL, locked = 0, rev = ?, seq = ?, updated_at = ?,
             updated_by_person = ?, updated_by_device = ?, deleted_at = ?
         WHERE collection = ? AND id = ?`,
        row.rev + 1,
        this.nextSeq(),
        now,
        writer.personId,
        writer.deviceId,
        now,
        row.collection,
        row.id,
      );
    }
    return rows;
  }

  /**
   * Delete the owner as a whole: every record and blob, then the storage
   * itself. A marker stays behind so a push racing the directory update
   * cannot land in a fresh, empty store. Safe to call twice.
   */
  async wipe(now = new Date().toISOString()): Promise<void> {
    if (!this.wiped()) {
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec("DELETE FROM records");
        this.ctx.storage.sql.exec("DELETE FROM blobs");
      });
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.ctx.storage.kv.put(WIPED_KEY, now);
  }
}
