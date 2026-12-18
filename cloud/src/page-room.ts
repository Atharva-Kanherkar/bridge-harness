import { DurableObject } from "cloudflare:workers";
import { decodeUpdate, mergeUpdates } from "yjs";
import { iso, sha256Hex, updateIdOf } from "./bytes";
import { getDevice, sessionRevoked } from "./directory";
import type { Env } from "./env";
import { notifyMention } from "./companion";
import { decodeFrame, encodeFrame, KIND } from "./live-frames";
import { enforceNotesPolicy, pageAccess, primary } from "./page-access";
import { ACTOR, clampHlc, PAGE_LIMITS } from "./pages";
import { CommentStore, type AddCommentInput, type AddCommentResult, type DispatchView, type Outcome, type StoredComment, type ThreadView } from "./room-comments";
import { StorageStore, type StorageAddress, type StorageList, type StorageScope, type StorageSnapshot, type StorageValue } from "./room-storage";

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

export const ROOM_LIMITS = {
  compactRows: 500,
  compactBytes: 1024 * 1024,
  stepRows: 250,
  stepBytes: 1024 * 1024,
  maxSnapshotBytes: 16 * 1024 * 1024,
  compactDelayMs: 5_000,
  bumpWindowMs: 3_000,
  backoffMs: [30_000, 120_000, 600_000, 3_600_000],
  maxCompactionFailures: 5,
  snapshotGraceMs: 60 * 60 * 1000,
  keepUnnamedVersions: 50,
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

export interface RemovedVersion {
  hash: string;
  r2_key: string;
  size_bytes: number;
  images: string[];
}

const ACTIVE_SNAPSHOT = "SELECT * FROM snapshots WHERE superseded_at IS NULL ORDER BY upto_seq DESC LIMIT 1";

export const LIVE_LIMITS = {
  maxSockets: 100,
  recheckMs: 60_000,
  maxAwarenessBytes: 4096,
  awarenessPerSecond: 10,
  maxStep2Bytes: 1024 * 1024,
  step2Rows: 200,
} as const;

export interface LiveIdentity {
  personId: string;
  displayName: string;
  color: string;
  deviceId: string;
  sessionId: string;
  role: "editor" | "owner";
  grantEpoch: number;
  personEpoch: number;
  policyEpoch: number;
  pageId: string;
  ownerId: string;
}

export interface LiveAttachment extends LiveIdentity {
  recheckAfter: number;
  awarenessClientId: string | null;
  windowStartMs: number;
  awarenessCount: number;
}

export const LIVE_IDENTITY_HEADER = "x-bridge-live-identity";

export interface MentionPlan {
  personIds: string[];
  pageTitle: string;
  actorName: string;
}

export interface RevokeLive {
  personId?: string;
  sessionId?: string;
  recheckAll?: boolean;
  reason: string;
}

const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const STICKY = /^[A-Za-z0-9+/=]{0,512}$/;
const sticky = (value: unknown) => (typeof value === "string" && STICKY.test(value) ? value : null);

export class PageRoom extends DurableObject<Env> {
  private lastBumpAt = 0;

  liveMessages = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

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

  head(ownerId: string): { head_seq: number } | null {
    if (this.meta("owner_id") !== ownerId) return null;
    return { head_seq: this.headSeq() };
  }

  issueToken(jti: string, mintedBy: string, expiresAt: string, now: string): void {
    this.ctx.storage.sql.exec("DELETE FROM issued_tokens WHERE expires_at <= ?", now);
    this.ctx.storage.sql.exec("DELETE FROM revoked_tokens WHERE expires_at <= ?", now);
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO issued_tokens (jti, minted_by, expires_at) VALUES (?, ?, ?)", jti, mintedBy, expiresAt);
  }

  issuedToken(jti: string, now: string): { minted_by: string; expires_at: string } | null {
    const row = this.ctx.storage.sql
      .exec<{ minted_by: string; expires_at: string }>("SELECT minted_by, expires_at FROM issued_tokens WHERE jti = ?", jti)
      .toArray()[0];
    return row && row.expires_at > now ? row : null;
  }

  tokenRevoked(jti: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM revoked_tokens WHERE jti = ?", jti).toArray().length > 0;
  }

  revokeToken(jti: string, expiresAt: string, now: string): void {
    this.ctx.storage.sql.exec("DELETE FROM revoked_tokens WHERE expires_at <= ?", now);
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO revoked_tokens (jti, expires_at) VALUES (?, ?)", jti, expiresAt);
  }

  async push(input: PushInput): Promise<PushOutcome> {
    const outcome = await this.applyPush(input);
    if (outcome.ok) await this.broadcastApplied(input, outcome, null);
    return outcome;
  }

  private async applyPush(input: PushInput): Promise<PushOutcome> {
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

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("upgrade_required", { status: 426 });
    let identity: LiveIdentity;
    try {
      identity = JSON.parse(request.headers.get(LIVE_IDENTITY_HEADER) ?? "") as LiveIdentity;
    } catch {
      return new Response("not_found", { status: 404 });
    }
    if (!identity?.personId || this.meta("owner_id") !== identity.ownerId) return new Response("not_found", { status: 404 });
    if (this.ctx.getWebSockets().length >= LIVE_LIMITS.maxSockets) {
      return new Response(JSON.stringify({ error: "room_full" }), { status: 503, headers: { "content-type": "application/json" } });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [`p:${identity.personId}`, `sid:${identity.sessionId}`, `d:${identity.deviceId}`].map((tag) => tag.slice(0, 256)));
    const attachment: LiveAttachment = {
      ...identity,
      recheckAfter: Date.now() + LIVE_LIMITS.recheckMs,
      awarenessClientId: null,
      windowStartMs: 0,
      awarenessCount: 0,
    };
    server.serializeAttachment(attachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  private attachment(ws: WebSocket): LiveAttachment | null {
    return (ws.deserializeAttachment() as LiveAttachment | null) ?? null;
  }

  private send(ws: WebSocket, frame: Uint8Array): void {
    try {
      ws.send(frame);
    } catch {
    }
  }

  private refuse(ws: WebSocket, code: string, message: string): void {
    this.send(ws, encodeFrame(KIND.error, { code, message }));
  }

  private async stillAllowed(attachment: LiveAttachment): Promise<boolean> {
    try {
      const db = primary(this.env);
      if (await sessionRevoked(db, attachment.sessionId)) return false;
      const device = await getDevice(db, attachment.deviceId);
      if (!device || device.person_id !== attachment.personId || device.revoked_at !== null) return false;
      const access = await pageAccess(this.env, attachment.personId, attachment.pageId, "editor");
      await enforceNotesPolicy(db, access);
      return access.page.owner_id === attachment.ownerId;
    } catch {
      return false;
    }
  }

  private closeForAccess(ws: WebSocket, reason: string): void {
    const attachment = this.attachment(ws);
    try {
      ws.close(4403, reason.slice(0, 120));
    } catch {
    }
    if (attachment?.awarenessClientId) this.broadcast(encodeFrame(KIND.awarenessRemove, { clientId: attachment.awarenessClientId }), ws);
  }

  private async recheckIfDue(ws: WebSocket, now: number): Promise<boolean> {
    const attachment = this.attachment(ws);
    if (!attachment) return false;
    if (now < attachment.recheckAfter) return true;
    if (!(await this.stillAllowed(attachment))) {
      this.closeForAccess(ws, "access_ended");
      return false;
    }
    ws.serializeAttachment({ ...attachment, recheckAfter: now + LIVE_LIMITS.recheckMs });
    return true;
  }

  private broadcast(frame: Uint8Array, except: WebSocket | null): void {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws !== except) this.send(ws, frame);
    }
  }

  private async broadcastContent(frame: Uint8Array, except: WebSocket | null): Promise<void> {
    const now = Date.now();
    const targets = this.ctx.getWebSockets().filter((ws) => ws !== except);
    const allowed = await Promise.all(targets.map((ws) => this.recheckIfDue(ws, now)));
    targets.forEach((ws, index) => {
      if (allowed[index]) this.send(ws, frame);
    });
  }

  private async broadcastApplied(input: PushInput, outcome: Extract<PushOutcome, { ok: true }>, except: WebSocket | null): Promise<void> {
    if (this.ctx.getWebSockets().length === 0) return;
    for (const [index, result] of outcome.results.entries()) {
      const update = input.updates[index];
      if (result.status !== "applied" || !update) continue;
      const header = { seq: result.seq, updateId: update.update_id, hlc: update.hlc, personId: input.personId, actor: update.actor, deviceId: input.deviceId };
      await this.broadcastContent(encodeFrame(KIND.syncBroadcast, header, update.bytes), except);
    }
  }

  notifyComments(threadId: string | null): void {
    this.broadcast(encodeFrame(KIND.commentsChanged, { threadId }), null);
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.liveMessages += 1;
    const now = Date.now();
    if (!(await this.recheckIfDue(ws, now))) return;
    if (typeof message === "string") {
      this.refuse(ws, "bad_frame", "Text messages other than ping are not frames.");
      return;
    }
    const frame = decodeFrame(message);
    const attachment = this.attachment(ws);
    if (!frame || !attachment) {
      this.refuse(ws, "bad_frame", "Not a frame this room reads.");
      return;
    }
    switch (frame.kind) {
      case KIND.syncStep1:
        return this.answerStep1(ws, attachment, frame.header);
      case KIND.syncUpdate:
        return this.liveUpdate(ws, attachment, frame.header, frame.body, now);
      case KIND.awareness:
        return this.awareness(ws, attachment, frame.header, message.byteLength, now);
      case KIND.awarenessRemove:
        if (attachment.awarenessClientId) {
          this.broadcast(encodeFrame(KIND.awarenessRemove, { clientId: attachment.awarenessClientId }), ws);
          ws.serializeAttachment({ ...attachment, awarenessClientId: null });
        }
        return;
      default:
        this.refuse(ws, "bad_frame", "Unknown frame kind.");
    }
  }

  private answerStep1(ws: WebSocket, attachment: LiveAttachment, header: Record<string, unknown>): void {
    const lastSeq = header.lastSeq;
    if (typeof lastSeq !== "number" || !Number.isInteger(lastSeq) || lastSeq < 0) {
      this.refuse(ws, "bad_frame", "sync_step1.lastSeq must be a whole number.");
      return;
    }
    let after = lastSeq;
    for (;;) {
      const outcome = this.pull(attachment.ownerId, after, LIVE_LIMITS.step2Rows, LIVE_LIMITS.maxStep2Bytes);
      if (!outcome.ok) {
        this.closeForAccess(ws, "not_found");
        return;
      }
      if (outcome.compacted) {
        const { r2_key: _key, ...snapshot } = outcome.snapshot;
        const pointer = { ...snapshot, url_path: `/v1/pages/${attachment.pageId}/state/${snapshot.sha256}` };
        this.send(ws, encodeFrame(KIND.syncStep2, { headSeq: outcome.head_seq, updates: [], snapshot: pointer, more: false }));
        return;
      }
      const rows = outcome.updates.map((update) => ({
        seq: update.seq,
        updateId: update.update_id,
        hlc: update.hlc,
        personId: update.person_id,
        actor: update.actor,
        len: update.bytes.byteLength,
      }));
      const body = new Uint8Array(outcome.updates.reduce((sum, update) => sum + update.bytes.byteLength, 0));
      let offset = 0;
      for (const update of outcome.updates) {
        body.set(update.bytes, offset);
        offset += update.bytes.byteLength;
      }
      this.send(ws, encodeFrame(KIND.syncStep2, { headSeq: outcome.head_seq, updates: rows, more: outcome.has_more }, body));
      if (!outcome.has_more || outcome.updates.length === 0) return;
      after = outcome.updates.at(-1)?.seq ?? after;
    }
  }

  private async liveUpdate(ws: WebSocket, attachment: LiveAttachment, header: Record<string, unknown>, bytes: Uint8Array, now: number): Promise<void> {
    const { updateId, hlc, actor } = header;
    const fail = (message: string) => this.refuse(ws, "bad_update", message);
    if (typeof updateId !== "string" || !/^[0-9a-f]{32}$/.test(updateId)) return fail("sync_update.updateId: invalid");
    if (bytes.byteLength === 0) return fail("sync_update: no update bytes");
    if (bytes.byteLength > PAGE_LIMITS.maxUpdateBytes) return fail("sync_update: larger than 512 KB");
    if (typeof actor !== "string" || !ACTOR.test(actor)) return fail("sync_update.actor: invalid");
    if (typeof hlc !== "string" || hlc.length > 100) return fail("sync_update.hlc: invalid");
    let stamp: string;
    try {
      stamp = clampHlc(hlc, now);
    } catch {
      return fail("sync_update.hlc: invalid");
    }
    if ((await updateIdOf(bytes)) !== updateId) return fail("sync_update.updateId: does not match bytes");
    try {
      decodeUpdate(bytes);
    } catch {
      return fail("sync_update: not a Yjs v1 update");
    }
    const input: PushInput = {
      pageId: attachment.pageId,
      ownerId: attachment.ownerId,
      orgId: this.meta("org_id") || null,
      personId: attachment.personId,
      deviceId: attachment.deviceId,
      updates: [{ update_id: updateId, bytes, hlc: stamp, actor }],
      now,
    };
    const outcome = await this.applyPush(input);
    if (!outcome.ok) {
      this.closeForAccess(ws, "not_found");
      return;
    }
    const result = outcome.results[0];
    if (result) this.send(ws, encodeFrame(KIND.syncAck, { updateId, seq: result.seq, status: result.status, headSeq: outcome.head_seq }));
    await this.broadcastApplied(input, outcome, ws);
  }

  private awareness(ws: WebSocket, attachment: LiveAttachment, header: Record<string, unknown>, size: number, now: number): void {
    if (size > LIVE_LIMITS.maxAwarenessBytes) return;
    const windowStartMs = now - attachment.windowStartMs >= 1000 ? now : attachment.windowStartMs;
    const awarenessCount = (windowStartMs === attachment.windowStartMs ? attachment.awarenessCount : 0) + 1;
    if (awarenessCount > LIVE_LIMITS.awarenessPerSecond) {
      ws.serializeAttachment({ ...attachment, windowStartMs, awarenessCount });
      return;
    }
    const { clientId, anchor, head, blockHint } = header;
    if (typeof clientId !== "string" || !CLIENT_ID.test(clientId)) return;
    const hint = typeof blockHint === "string" && /^[a-z]{1,16}$/.test(blockHint) ? blockHint : null;
    ws.serializeAttachment({ ...attachment, windowStartMs, awarenessCount, awarenessClientId: clientId });
    this.broadcast(
      encodeFrame(KIND.awareness, {
        clientId,
        anchor: sticky(anchor),
        head: sticky(head),
        blockHint: hint,
        personId: attachment.personId,
        displayName: attachment.displayName,
        color: attachment.color,
      }),
      ws,
    );
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const attachment = this.attachment(ws);
    if (attachment?.awarenessClientId) this.broadcast(encodeFrame(KIND.awarenessRemove, { clientId: attachment.awarenessClientId }), ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    const attachment = this.attachment(ws);
    if (attachment?.awarenessClientId) this.broadcast(encodeFrame(KIND.awarenessRemove, { clientId: attachment.awarenessClientId }), ws);
  }

  async revoke(input: RevokeLive): Promise<number> {
    const reason = input.reason.slice(0, 120) || "access_ended";
    let closed = 0;
    const tagged = [
      ...(input.personId ? this.ctx.getWebSockets(`p:${input.personId}`) : []),
      ...(input.sessionId ? this.ctx.getWebSockets(`sid:${input.sessionId}`) : []),
    ];
    for (const ws of new Set(tagged)) {
      this.closeForAccess(ws, reason);
      closed += 1;
    }
    if (input.recheckAll) {
      const open = this.ctx.getWebSockets().filter((ws) => !tagged.includes(ws));
      const verdicts = await Promise.all(open.map(async (ws) => {
        const attachment = this.attachment(ws);
        return attachment !== null && (await this.stillAllowed(attachment));
      }));
      open.forEach((ws, index) => {
        if (verdicts[index]) {
          const attachment = this.attachment(ws);
          if (attachment) ws.serializeAttachment({ ...attachment, recheckAfter: Date.now() + LIVE_LIMITS.recheckMs });
        } else {
          this.closeForAccess(ws, reason);
          closed += 1;
        }
      });
    }
    return closed;
  }

  liveCount(): number {
    return this.ctx.getWebSockets().length;
  }

  private async comments<T>(ownerId: string, thread: (value: T) => string | null, change: (store: CommentStore, now: number) => Outcome<T>): Promise<Outcome<T>> {
    if (this.meta("owner_id") !== ownerId) return { ok: false, status: 404, error: "not_found" };
    const now = Date.now();
    const before = this.meta("pending_dispatches");
    const outcome = this.ctx.storage.transactionSync(() => change(new CommentStore(this.ctx.storage.sql), now));
    if (outcome.ok) this.notifyComments(thread(outcome as T));
    await this.syncPending(before, now);
    return outcome;
  }

  async listComments(ownerId: string): Promise<Outcome<{ threads: ThreadView[] }>> {
    if (this.meta("owner_id") !== ownerId) return { ok: false, status: 404, error: "not_found" };
    const now = Date.now();
    const before = this.meta("pending_dispatches");
    const threads = this.ctx.storage.transactionSync(() => {
      const store = new CommentStore(this.ctx.storage.sql);
      store.expire(now);
      return store.threads();
    });
    await this.syncPending(before, now);
    return { ok: true, threads };
  }

  async addComment(ownerId: string, input: AddCommentInput, mentions: MentionPlan | null = null): Promise<Outcome<AddCommentResult>> {
    const outcome = await this.comments<AddCommentResult>(ownerId, (value) => value.comment.thread_id, (store, now) => store.add(input, now));
    if (outcome.ok && mentions && mentions.personIds.length > 0) {
      const pageId = this.meta("page_id") ?? "";
      const { comment } = outcome;
      const pushes = mentions.personIds.map((personId) =>
        notifyMention(
          this.env,
          personId,
          { pageId, threadId: comment.thread_id, commentId: comment.id, pageTitle: mentions.pageTitle, actorName: mentions.actorName },
          Date.now(),
        ).catch(() => 0),
      );
      this.ctx.waitUntil(Promise.all(pushes));
    }
    return outcome;
  }

  editComment(ownerId: string, id: string, personId: string, body: string): Promise<Outcome<{ comment: StoredComment }>> {
    return this.comments(ownerId, (value) => value.comment.thread_id, (store, now) => store.edit(id, personId, body, now));
  }

  deleteComment(ownerId: string, id: string, personId: string): Promise<Outcome<{ comment: StoredComment }>> {
    return this.comments(ownerId, (value) => value.comment.thread_id, (store, now) => store.remove(id, personId, now));
  }

  anchorComment(ownerId: string, id: string, yjsStart: string, yjsEnd: string): Promise<Outcome<{ thread_id: string }>> {
    return this.comments(ownerId, (value) => value.thread_id, (store, now) => store.anchor(id, yjsStart, yjsEnd, now));
  }

  resolveThread(ownerId: string, threadId: string, personId: string, resolved: boolean, canResolveAny: boolean): Promise<Outcome<{ thread_id: string }>> {
    return this.comments(ownerId, (value) => value.thread_id, (store, now) => store.resolve(threadId, personId, resolved, canResolveAny, now));
  }

  requestDispatch(ownerId: string, commentId: string, requestedBy: string, agentPersonId: string): Promise<Outcome<{ dispatch: DispatchView }>> {
    return this.comments(ownerId, (value) => value.dispatch.thread_id, (store, now) => store.requestFor(commentId, requestedBy, agentPersonId, now));
  }

  async openDispatches(ownerId: string): Promise<Outcome<{ dispatches: DispatchView[] }>> {
    if (this.meta("owner_id") !== ownerId) return { ok: false, status: 404, error: "not_found" };
    const now = Date.now();
    const before = this.meta("pending_dispatches");
    const dispatches = this.ctx.storage.transactionSync(() => new CommentStore(this.ctx.storage.sql).openDispatches(now));
    await this.syncPending(before, now);
    return { ok: true, dispatches };
  }

  claimDispatch(ownerId: string, id: string, deviceId: string, tokenHash: string): Promise<Outcome<{ dispatch: DispatchView }>> {
    return this.comments(ownerId, (value) => value.dispatch.thread_id, (store, now) => store.claim(id, deviceId, tokenHash, now));
  }

  heartbeatDispatch(ownerId: string, id: string, tokenHash: string): Promise<Outcome<{ dispatch: DispatchView }>> {
    return this.comments(ownerId, (value) => value.dispatch.thread_id, (store, now) => store.heartbeat(id, tokenHash, now));
  }

  finishDispatch(
    ownerId: string,
    id: string,
    tokenHash: string | null,
    status: "failed" | "canceled",
    errorCode: string | null,
  ): Promise<Outcome<{ dispatch: DispatchView }>> {
    return this.comments(ownerId, (value) => value.dispatch.thread_id, (store, now) => store.finish(id, tokenHash, status, errorCode, now));
  }

  private async syncPending(before: string | null, now: number): Promise<void> {
    const count = new CommentStore(this.ctx.storage.sql).pendingCount();
    if (before !== null && Number(before) === count && this.meta("dirty_pending") !== "1") return;
    if (before === null && count === 0) return;
    this.setMeta("pending_dispatches", String(count));
    if (!(await this.flushPending())) {
      this.setMeta("dirty_pending", "1");
      await this.armAlarm(now + ROOM_LIMITS.bumpWindowMs);
    }
  }

  private async flushPending(): Promise<boolean> {
    const owner = this.meta("owner_id");
    const pageId = this.meta("page_id");
    if (!owner || !pageId) return true;
    const count = Number(this.meta("pending_dispatches") ?? "0");
    try {
      const catalog = this.env.OWNER_CATALOG.get(this.env.OWNER_CATALOG.idFromName(owner));
      await catalog.setPending(pageId, count);
      this.setMeta("dirty_pending", "0");
      return true;
    } catch {
      return false;
    }
  }

  private storage<T>(ownerId: string, run: (store: StorageStore) => T): T | { ok: false; status: number; error: string } {
    if (this.meta("owner_id") !== ownerId) return { ok: false, status: 404, error: "not_found" };
    return this.ctx.storage.transactionSync(() => run(new StorageStore(this.ctx.storage.sql)));
  }

  async storageGet(ownerId: string, at: StorageAddress): Promise<Outcome<StorageValue>> {
    return this.storage(ownerId, (store) => ({ ok: true as const, ...store.get(at) }));
  }

  async storageSet(ownerId: string, at: StorageAddress, value: string, ifRev: number | null, personId: string): Promise<Outcome<{ rev: number }>> {
    return this.storage(ownerId, (store) => store.set(at, value, ifRev, personId, Date.now()));
  }

  async storageDelete(ownerId: string, at: StorageAddress, ifRev: number | null): Promise<Outcome<{ deleted: boolean }>> {
    return this.storage(ownerId, (store) => store.delete(at, ifRev));
  }

  async storageList(ownerId: string, blockId: string, scope: StorageScope, owner: string, prefix: string, cursor: string | null, limit: number): Promise<Outcome<StorageList>> {
    return this.storage(ownerId, (store) => ({ ok: true as const, ...store.list(blockId, scope, owner, prefix, cursor, limit) }));
  }

  async storageSnapshot(ownerId: string): Promise<Outcome<{ snapshot: StorageSnapshot }>> {
    return this.storage(ownerId, (store) => ({ ok: true as const, snapshot: store.snapshot() }));
  }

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
    if (this.meta("dirty_pending") === "1" && !(await this.flushPending())) {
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
    if (this.meta("dirty_catalog") === "1") {
      want(Math.max(Date.now(), this.lastBumpAt + ROOM_LIMITS.bumpWindowMs));
    }
    if (next !== null) await this.ctx.storage.setAlarm(next);
    else await this.ctx.storage.deleteAlarm();
  }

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
