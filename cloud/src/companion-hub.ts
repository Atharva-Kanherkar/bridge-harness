import { DurableObject } from "cloudflare:workers";
import type { ApnsEnvironment } from "./apns";
import type { Env } from "./env";

/**
 * One person's paired phones: one SQLite-backed Durable Object per person,
 * addressed by `idFromName(personId)`. A Mac reaches it through the person's
 * WorkOS token; a phone reaches it by the hub id it was given when it paired,
 * and proves which phone it is with its credential. The hub id is opaque: it
 * does not carry the person id.
 *
 * It trusts its caller. The Worker verifies the WorkOS token or hashes the
 * phone's secret before it calls in; only hashes reach storage. Notification
 * bodies never do: the last status keeps a headline's title, for the phone to
 * draw on open, and nothing else from a notification.
 */

export const HUB_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS pairing_codes (
    code_hash TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS companions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    platform TEXT NOT NULL,
    model TEXT,
    app_version TEXT,
    secret_hash TEXT NOT NULL,
    apns_token TEXT,
    apns_environment TEXT NOT NULL,
    activity_start_token TEXT,
    activity_token TEXT,
    activity_started_at TEXT,
    paired_at TEXT NOT NULL,
    paired_by_device TEXT NOT NULL,
    last_seen_at TEXT
  )`,
];

export const HUB_LIMITS = {
  liveCodes: 5,
  companions: 10,
  codeTtlMs: 10 * 60 * 1000,
  /** A phone that never reports its activity token is not started in a loop. */
  restartAfterMs: 10 * 60 * 1000,
  lastSeenIntervalMs: 5 * 60 * 1000,
} as const;

const STATUS_KEY = "status";

export interface PairInput {
  name: string;
  platform: string;
  model: string | null;
  app_version: string | null;
  apns_token: string | null;
  apns_environment: ApnsEnvironment;
}

export interface TokenInput {
  apns_token?: string | null;
  activity_start_token?: string | null;
  activity_token?: string | null;
}

/** A phone as the API shows it: no hash, no token. */
export interface CompanionView {
  id: string;
  name: string;
  platform: string;
  model: string | null;
  app_version: string | null;
  paired_at: string;
  last_seen_at: string | null;
  notifications: boolean;
  live_activity: boolean;
}

/** What delivery needs about one phone. Never leaves the Worker. */
export interface Target {
  id: string;
  apns_token: string | null;
  apns_environment: ApnsEnvironment;
  activity_token: string | null;
  activity_start_token: string | null;
  may_start: boolean;
}

export type TokenField = "apns_token" | "activity_start_token" | "activity_token";

export interface Settlement {
  id: string;
  /** Tokens Apple called dead; each is cleared only if it is still the one that failed. */
  dead: { field: TokenField; token: string }[];
  started: boolean;
}

interface CompanionRow extends Record<string, SqlStorageValue> {
  id: string;
  name: string;
  platform: string;
  model: string | null;
  app_version: string | null;
  secret_hash: string;
  apns_token: string | null;
  apns_environment: string;
  activity_start_token: string | null;
  activity_token: string | null;
  activity_started_at: string | null;
  paired_at: string;
  paired_by_device: string;
  last_seen_at: string | null;
}

const iso = (ms: number) => new Date(ms).toISOString();

function view(row: CompanionRow): CompanionView {
  return {
    id: row.id,
    name: row.name,
    platform: row.platform,
    model: row.model,
    app_version: row.app_version,
    paired_at: row.paired_at,
    last_seen_at: row.last_seen_at,
    notifications: row.apns_token !== null,
    live_activity: row.activity_token !== null || row.activity_start_token !== null,
  };
}

function sameBytes(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  if (left.byteLength !== right.byteLength) return false;
  return crypto.subtle.timingSafeEqual(left, right);
}

export class CompanionHub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      for (const statement of HUB_SCHEMA) ctx.storage.sql.exec(statement);
    });
  }

  private sql() {
    return this.ctx.storage.sql;
  }

  private row(id: string): CompanionRow | null {
    return this.sql().exec<CompanionRow>("SELECT * FROM companions WHERE id = ?", id).toArray()[0] ?? null;
  }

  /** Store a fresh code's hash. `too_many` while 5 unexpired codes wait. */
  async createPairing(codeHash: string, deviceId: string, now: number): Promise<{ expires_at: string } | "too_many"> {
    const sql = this.sql();
    sql.exec("DELETE FROM pairing_codes WHERE expires_at <= ?", iso(now));
    const live = sql.exec<{ n: number }>("SELECT count(*) AS n FROM pairing_codes").one().n;
    if (live >= HUB_LIMITS.liveCodes) return "too_many";
    const expires = iso(now + HUB_LIMITS.codeTtlMs);
    sql.exec(
      "INSERT INTO pairing_codes (code_hash, device_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      codeHash,
      deviceId,
      iso(now),
      expires,
    );
    return { expires_at: expires };
  }

  /**
   * Spend a code and pair a phone, in one transaction: a code pairs exactly
   * one phone. `not_found` for a code that is unknown, used or expired.
   */
  async redeem(
    codeHash: string,
    input: PairInput,
    companionId: string,
    secretHash: string,
    now: number,
  ): Promise<CompanionView | "not_found" | "too_many"> {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.sql();
      const code = sql
        .exec<{ device_id: string; expires_at: string }>(
          "SELECT device_id, expires_at FROM pairing_codes WHERE code_hash = ?",
          codeHash,
        )
        .toArray()[0];
      if (!code || code.expires_at <= iso(now)) return "not_found" as const;
      const paired = sql.exec<{ n: number }>("SELECT count(*) AS n FROM companions").one().n;
      if (paired >= HUB_LIMITS.companions) return "too_many" as const;
      sql.exec("DELETE FROM pairing_codes WHERE code_hash = ?", codeHash);
      sql.exec(
        `INSERT INTO companions (id, name, platform, model, app_version, secret_hash, apns_token,
           apns_environment, paired_at, paired_by_device, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        companionId,
        input.name,
        input.platform,
        input.model,
        input.app_version,
        secretHash,
        input.apns_token,
        input.apns_environment,
        iso(now),
        code.device_id,
        iso(now),
      );
      return view(this.row(companionId) as CompanionRow);
    });
  }

  /** The phone, if the secret's hash matches. Refreshes `last_seen_at` at most every 5 minutes. */
  async authenticate(companionId: string, secretHash: string, now: number): Promise<CompanionView | null> {
    const row = this.row(companionId);
    if (!row || !sameBytes(row.secret_hash, secretHash)) return null;
    if (row.last_seen_at === null || Date.parse(row.last_seen_at) + HUB_LIMITS.lastSeenIntervalMs <= now) {
      this.sql().exec("UPDATE companions SET last_seen_at = ? WHERE id = ?", iso(now), companionId);
      row.last_seen_at = iso(now);
    }
    return view(row);
  }

  /** Set the tokens present in `input`; null clears one. A new activity token allows the next start. */
  async setTokens(companionId: string, input: TokenInput): Promise<CompanionView | null> {
    const row = this.row(companionId);
    if (!row) return null;
    const fields: TokenField[] = ["apns_token", "activity_start_token", "activity_token"];
    for (const field of fields) {
      const value = input[field];
      if (value === undefined) continue;
      this.sql().exec(`UPDATE companions SET ${field} = ? WHERE id = ?`, value, companionId);
    }
    if (input.activity_token === null) {
      this.sql().exec("UPDATE companions SET activity_started_at = NULL WHERE id = ?", companionId);
    }
    return view(this.row(companionId) as CompanionRow);
  }

  async list(): Promise<CompanionView[]> {
    return this.sql()
      .exec<CompanionRow>("SELECT * FROM companions ORDER BY paired_at DESC, id")
      .toArray()
      .map(view);
  }

  async remove(companionId: string): Promise<CompanionView | null> {
    const row = this.row(companionId);
    if (!row) return null;
    this.sql().exec("DELETE FROM companions WHERE id = ?", companionId);
    return view(row);
  }

  async targets(now: number): Promise<Target[]> {
    return this.sql()
      .exec<CompanionRow>("SELECT * FROM companions ORDER BY paired_at, id")
      .toArray()
      .map((row) => ({
        id: row.id,
        apns_token: row.apns_token,
        apns_environment: row.apns_environment === "development" ? "development" : "production",
        activity_token: row.activity_token,
        activity_start_token: row.activity_start_token,
        may_start:
          row.activity_started_at === null ||
          Date.parse(row.activity_started_at) + HUB_LIMITS.restartAfterMs <= now,
      }));
  }

  /** Forget tokens Apple called dead, and stamp the phones an activity was started on. */
  async settle(settlements: Settlement[], now: number): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      for (const settlement of settlements) {
        for (const { field, token } of settlement.dead) {
          this.sql().exec(`UPDATE companions SET ${field} = NULL WHERE id = ? AND ${field} = ?`, settlement.id, token);
        }
        if (settlement.started) {
          this.sql().exec("UPDATE companions SET activity_started_at = ? WHERE id = ?", iso(now), settlement.id);
        }
      }
    });
  }

  async saveStatus(status: unknown): Promise<void> {
    this.ctx.storage.kv.put(STATUS_KEY, status);
  }

  async status(): Promise<unknown> {
    return this.ctx.storage.kv.get(STATUS_KEY) ?? null;
  }

  /** Delete my cloud data: every phone, code and status. */
  async wipe(): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.sql().exec("DELETE FROM pairing_codes");
      this.sql().exec("DELETE FROM companions");
    });
    this.ctx.storage.kv.delete(STATUS_KEY);
  }
}
