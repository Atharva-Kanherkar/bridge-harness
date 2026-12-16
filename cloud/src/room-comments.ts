/**
 * Comments and agent requests on one page (A8), stored in its `PageRoom`'s
 * `comments` and `agent_dispatches` tables. Design in `docs/artifacts.md`.
 *
 * Everything here runs inside one room transaction and trusts its caller:
 * the Worker (`page-comments.ts`) or the web viewer's Worker has already
 * checked the person's role, the policy and the body. The room keeps the
 * rules that need its rows: caps, one winner per claim, a reply that lands
 * once, and the rate limit counted in the same transaction as the insert.
 */

export const COMMENT_LIMITS = {
  maxBodyChars: 4000,
  maxRepliesPerThread: 200,
  maxOpenThreads: 1000,
  maxExactChars: 500,
  maxContextChars: 32,
  /** A sticky index, base64; 256 bytes decoded. */
  maxStickyChars: 344,
  dispatchesPerHourPerPage: 60,
  dispatchesPerHourPerRequester: 10,
  leaseMs: 120_000,
  maxAttempts: 3,
  dispatchTtlMs: 24 * 60 * 60 * 1000,
  hourMs: 60 * 60 * 1000,
} as const;

export interface CommentAnchor {
  exact: string;
  prefix: string;
  suffix: string;
  start_utf16: number;
  end_utf16: number;
  version_hash?: string;
  heading_slug?: string;
}

export interface StoredComment {
  id: string;
  thread_id: string;
  parent_id: string | null;
  body: string;
  author_person_id: string;
  actor: string;
  deleted: boolean;
  created_at: string;
  updated_at: string;
}

export type DispatchStatus = "queued" | "claimed" | "running" | "replied" | "failed" | "canceled" | "expired";

export interface DispatchView {
  id: string;
  thread_id: string;
  comment_id: string;
  status: DispatchStatus;
  requested_by: string;
  attempts: number;
  error_code: string | null;
  reply_comment_id: string | null;
  lease_expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ThreadView {
  thread_id: string;
  anchor: CommentAnchor | null;
  yjs_start: string | null;
  yjs_end: string | null;
  resolved: boolean;
  resolved_by: string | null;
  resolved_at: string | null;
  comments: StoredComment[];
  /** The thread's latest agent request, if any. */
  dispatch: DispatchView | null;
}

/** A refusal the Worker turns into an HTTP error. */
export interface Refusal {
  ok: false;
  status: number;
  error: string;
  extra?: Record<string, unknown>;
}

export type Outcome<T> = ({ ok: true } & T) | Refusal;

const refuse = (status: number, error: string, extra?: Record<string, unknown>): Refusal => ({ ok: false, status, error, ...(extra ? { extra } : {}) });

export interface AddCommentInput {
  threadId: string | null;
  parentId: string | null;
  anchor: CommentAnchor | null;
  yjsStart: string | null;
  yjsEnd: string | null;
  body: string;
  personId: string;
  actor: string;
  /** Ask the agent to answer this comment (`send_to_agent`). */
  dispatch: { agentPersonId: string } | null;
  /** A reply under a claimed request: lands once, marks it `replied`. */
  reply: { dispatchId: string; tokenHash: string } | null;
}

export interface AddCommentResult {
  comment: StoredComment;
  dispatch: DispatchView | null;
  /** Set when the comment was saved but the request went over a cap. */
  rateLimited: { scope: "page" | "requester"; retry_after_seconds: number } | null;
}

type CommentRow = {
  id: string;
  thread_id: string;
  parent_id: string | null;
  anchor_quote_json: string | null;
  yjs_rel_start: ArrayBuffer | null;
  yjs_rel_end: ArrayBuffer | null;
  body: string;
  author_person_id: string;
  actor: string;
  resolved_by: string | null;
  resolved_at: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
};

type DispatchRow = {
  id: string;
  thread_id: string;
  comment_id: string;
  requested_by_person_id: string;
  status: DispatchStatus;
  claimed_by_device_id: string | null;
  claim_token: string | null;
  lease_expires_at: string | null;
  attempts: number;
  error_code: string | null;
  reply_comment_id: string | null;
  created_at: string;
  updated_at: string;
};

const OPEN: readonly DispatchStatus[] = ["queued", "claimed", "running"];

const iso = (ms: number) => new Date(ms).toISOString();

function toBase64(buffer: ArrayBuffer | null): string | null {
  if (!buffer) return null;
  let binary = "";
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(text: string | null): Uint8Array | null {
  if (text === null) return null;
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

function commentView(row: CommentRow): StoredComment {
  const deleted = row.deleted_at !== null;
  return {
    id: row.id,
    thread_id: row.thread_id,
    parent_id: row.parent_id,
    body: deleted ? "" : row.body,
    author_person_id: row.author_person_id,
    actor: row.actor,
    deleted,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function dispatchView(row: DispatchRow): DispatchView {
  return {
    id: row.id,
    thread_id: row.thread_id,
    comment_id: row.comment_id,
    status: row.status,
    requested_by: row.requested_by_person_id,
    attempts: row.attempts,
    error_code: row.error_code,
    reply_comment_id: row.reply_comment_id,
    lease_expires_at: row.lease_expires_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** The room's comment rows. One instance per call; it holds no state of its own. */
export class CommentStore {
  constructor(private readonly sql: SqlStorage) {}

  private comment(id: string): CommentRow | null {
    return this.sql.exec<CommentRow>("SELECT * FROM comments WHERE id = ?", id).toArray()[0] ?? null;
  }

  private dispatch(id: string): DispatchRow | null {
    return this.sql.exec<DispatchRow>("SELECT * FROM agent_dispatches WHERE id = ?", id).toArray()[0] ?? null;
  }

  /** Requests past their 24 hours read as `expired`; written here, lazily, never by an alarm. */
  expire(now: number): number {
    const cutoff = iso(now - COMMENT_LIMITS.dispatchTtlMs);
    return this.sql.exec(
      `UPDATE agent_dispatches SET status = 'expired', claim_token = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE status IN ('queued', 'claimed', 'running') AND created_at < ?`,
      iso(now),
      cutoff,
    ).rowsWritten;
  }

  /** Requests still open: the count the owner's feed carries. */
  pendingCount(): number {
    return Number(
      this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM agent_dispatches WHERE status IN ('queued', 'claimed', 'running')").one().n,
    );
  }

  threads(): ThreadView[] {
    const rows = this.sql.exec<CommentRow>("SELECT * FROM comments ORDER BY created_at, id").toArray();
    const latest = new Map<string, DispatchRow>();
    for (const row of this.sql.exec<DispatchRow>("SELECT * FROM agent_dispatches ORDER BY created_at, id").toArray()) {
      latest.set(row.thread_id, row);
    }
    const threads = new Map<string, ThreadView>();
    for (const row of rows) {
      if (row.parent_id === null) {
        threads.set(row.id, {
          thread_id: row.id,
          anchor: row.anchor_quote_json ? (JSON.parse(row.anchor_quote_json) as CommentAnchor) : null,
          yjs_start: toBase64(row.yjs_rel_start),
          yjs_end: toBase64(row.yjs_rel_end),
          resolved: row.resolved_at !== null,
          resolved_by: row.resolved_by,
          resolved_at: row.resolved_at,
          comments: [],
          dispatch: null,
        });
      }
    }
    for (const row of rows) threads.get(row.thread_id)?.comments.push(commentView(row));
    for (const [threadId, dispatch] of latest) {
      const thread = threads.get(threadId);
      if (thread) thread.dispatch = dispatchView(dispatch);
    }
    // A root deleted with no replies left is gone from the page.
    return [...threads.values()].filter((thread) => thread.comments.some((comment) => !comment.deleted));
  }

  add(input: AddCommentInput, now: number): Outcome<AddCommentResult> {
    const at = iso(now);
    let threadId: string;
    let parentId: string | null = null;
    if (input.reply) {
      const dispatch = this.dispatch(input.reply.dispatchId);
      if (!dispatch || dispatch.claim_token === null && dispatch.reply_comment_id === null) return refuse(409, "claim_lost");
      if (dispatch.status === "replied" && dispatch.reply_comment_id) {
        // A retry of a reply that already landed: the same reply, nothing new.
        const existing = this.comment(dispatch.reply_comment_id);
        if (existing && dispatch.claim_token === input.reply.tokenHash) {
          return { ok: true, comment: commentView(existing), dispatch: dispatchView(dispatch), rateLimited: null };
        }
        return refuse(409, "claim_lost");
      }
      if (dispatch.claim_token !== input.reply.tokenHash || (dispatch.status !== "claimed" && dispatch.status !== "running")) {
        return refuse(409, "claim_lost");
      }
      threadId = dispatch.thread_id;
      parentId = dispatch.comment_id;
    } else if (input.threadId) {
      const root = this.comment(input.threadId);
      if (!root || root.parent_id !== null) return refuse(404, "thread_not_found");
      threadId = root.id;
      parentId = root.id;
      if (input.parentId) {
        const parent = this.comment(input.parentId);
        if (!parent || parent.thread_id !== threadId) return refuse(404, "comment_not_found");
        parentId = parent.id;
      }
    } else {
      threadId = "";
    }
    if (threadId) {
      const replies = Number(this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM comments WHERE thread_id = ? AND parent_id IS NOT NULL", threadId).one().n);
      if (replies >= COMMENT_LIMITS.maxRepliesPerThread) return refuse(409, "thread_full");
    } else {
      const open = Number(
        this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM comments WHERE parent_id IS NULL AND resolved_at IS NULL AND deleted_at IS NULL").one().n,
      );
      if (open >= COMMENT_LIMITS.maxOpenThreads) return refuse(409, "too_many_threads");
    }
    const id = crypto.randomUUID();
    if (!threadId) threadId = id;
    this.sql.exec(
      `INSERT INTO comments (id, thread_id, parent_id, anchor_quote_json, yjs_rel_start, yjs_rel_end, body, author_person_id, actor, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      threadId,
      parentId,
      parentId === null && input.anchor ? JSON.stringify(input.anchor) : null,
      parentId === null ? fromBase64(input.yjsStart) : null,
      parentId === null ? fromBase64(input.yjsEnd) : null,
      input.body,
      input.personId,
      input.actor,
      at,
      at,
    );
    const comment = this.comment(id);
    if (!comment) return refuse(500, "comment_lost");
    if (input.reply) {
      this.sql.exec(
        "UPDATE agent_dispatches SET status = 'replied', reply_comment_id = ?, lease_expires_at = NULL, updated_at = ? WHERE id = ?",
        id,
        at,
        input.reply.dispatchId,
      );
      const dispatch = this.dispatch(input.reply.dispatchId);
      return { ok: true, comment: commentView(comment), dispatch: dispatch ? dispatchView(dispatch) : null, rateLimited: null };
    }
    if (input.dispatch) {
      const requested = this.request(comment, input.personId, input.dispatch.agentPersonId, now);
      if (!requested.ok) {
        if (requested.error === "dispatch_rate_limited") {
          const extra = requested.extra as { scope: "page" | "requester"; retry_after_seconds: number };
          return { ok: true, comment: commentView(comment), dispatch: null, rateLimited: extra };
        }
        return requested;
      }
      return { ok: true, comment: commentView(comment), dispatch: requested.dispatch, rateLimited: null };
    }
    return { ok: true, comment: commentView(comment), dispatch: null, rateLimited: null };
  }

  edit(id: string, personId: string, body: string, now: number): Outcome<{ comment: StoredComment }> {
    const row = this.comment(id);
    if (!row || row.deleted_at !== null) return refuse(404, "comment_not_found");
    if (row.author_person_id !== personId) return refuse(403, "not_your_comment");
    this.sql.exec("UPDATE comments SET body = ?, updated_at = ? WHERE id = ?", body, iso(now), id);
    const updated = this.comment(id);
    return updated ? { ok: true, comment: commentView(updated) } : refuse(404, "comment_not_found");
  }

  remove(id: string, personId: string, now: number): Outcome<{ comment: StoredComment }> {
    const row = this.comment(id);
    if (!row || row.deleted_at !== null) return refuse(404, "comment_not_found");
    if (row.author_person_id !== personId) return refuse(403, "not_your_comment");
    this.sql.exec("UPDATE comments SET body = '', deleted_at = ?, updated_at = ? WHERE id = ?", iso(now), iso(now), id);
    // A request on a comment that is gone has nothing left to answer.
    this.sql.exec(
      `UPDATE agent_dispatches SET status = 'canceled', error_code = 'comment_deleted', claim_token = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE comment_id = ? AND status IN ('queued', 'claimed', 'running')`,
      iso(now),
      id,
    );
    const updated = this.comment(id);
    return updated ? { ok: true, comment: commentView(updated) } : refuse(404, "comment_not_found");
  }

  /** Attach sticky indexes to a thread's anchor; an editor's Bridge does this once it matched the quote. */
  anchor(id: string, yjsStart: string, yjsEnd: string, now: number): Outcome<{ thread_id: string }> {
    const row = this.comment(id);
    if (!row || row.parent_id !== null || row.deleted_at !== null) return refuse(404, "thread_not_found");
    this.sql.exec(
      "UPDATE comments SET yjs_rel_start = ?, yjs_rel_end = ?, updated_at = ? WHERE id = ?",
      fromBase64(yjsStart),
      fromBase64(yjsEnd),
      iso(now),
      id,
    );
    return { ok: true, thread_id: id };
  }

  resolve(threadId: string, personId: string, resolved: boolean, canResolveAny: boolean, now: number): Outcome<{ thread_id: string }> {
    const root = this.comment(threadId);
    if (!root || root.parent_id !== null) return refuse(404, "thread_not_found");
    if (!canResolveAny && root.author_person_id !== personId) return refuse(403, "not_your_thread");
    if (resolved) this.sql.exec("UPDATE comments SET resolved_by = ?, resolved_at = ?, updated_at = ? WHERE id = ?", personId, iso(now), iso(now), threadId);
    else this.sql.exec("UPDATE comments SET resolved_by = NULL, resolved_at = NULL, updated_at = ? WHERE id = ?", iso(now), threadId);
    return { ok: true, thread_id: threadId };
  }

  /** Ask the agent about an existing comment (`.../dispatch`). */
  requestFor(commentId: string, requestedBy: string, agentPersonId: string, now: number): Outcome<{ dispatch: DispatchView }> {
    const comment = this.comment(commentId);
    if (!comment || comment.deleted_at !== null) return refuse(404, "comment_not_found");
    return this.request(comment, requestedBy, agentPersonId, now);
  }

  /**
   * One request, counted against the caps in this same transaction. Requests
   * by the agent's own person are not counted and do not count. A thread
   * with an open request answers that request instead of a second one.
   */
  private request(comment: CommentRow, requestedBy: string, agentPersonId: string, now: number): Outcome<{ dispatch: DispatchView }> {
    this.expire(now);
    const open = this.sql
      .exec<DispatchRow>(
        "SELECT * FROM agent_dispatches WHERE thread_id = ? AND status IN ('queued', 'claimed', 'running') ORDER BY created_at DESC LIMIT 1",
        comment.thread_id,
      )
      .toArray()[0];
    if (open) return { ok: true, dispatch: dispatchView(open) };
    if (requestedBy !== agentPersonId) {
      const since = iso(now - COMMENT_LIMITS.hourMs);
      const counted = (where: string, ...binds: unknown[]) =>
        this.sql
          .exec<{ n: number; oldest: string | null }>(
            `SELECT count(*) AS n, min(created_at) AS oldest FROM agent_dispatches
             WHERE created_at >= ? AND requested_by_person_id <> ? ${where}`,
            since,
            agentPersonId,
            ...binds,
          )
          .one();
      const retryAfter = (oldest: string | null) =>
        Math.max(1, Math.ceil(((oldest ? Date.parse(oldest) : now) + COMMENT_LIMITS.hourMs - now) / 1000));
      const page = counted("");
      if (Number(page.n) >= COMMENT_LIMITS.dispatchesPerHourPerPage) {
        return refuse(429, "dispatch_rate_limited", { scope: "page", retry_after_seconds: retryAfter(page.oldest) });
      }
      const mine = counted("AND requested_by_person_id = ?", requestedBy);
      if (Number(mine.n) >= COMMENT_LIMITS.dispatchesPerHourPerRequester) {
        return refuse(429, "dispatch_rate_limited", { scope: "requester", retry_after_seconds: retryAfter(mine.oldest) });
      }
    }
    const id = crypto.randomUUID();
    this.sql.exec(
      `INSERT INTO agent_dispatches (id, thread_id, comment_id, requested_by_person_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'queued', ?, ?)`,
      id,
      comment.thread_id,
      comment.id,
      requestedBy,
      iso(now),
      iso(now),
    );
    const row = this.dispatch(id);
    return row ? { ok: true, dispatch: dispatchView(row) } : refuse(500, "dispatch_lost");
  }

  /** Open requests, oldest first, for the agent's person's Bridge. */
  openDispatches(now: number): DispatchView[] {
    this.expire(now);
    return this.sql
      .exec<DispatchRow>("SELECT * FROM agent_dispatches WHERE status IN ('queued', 'claimed', 'running') ORDER BY created_at, id")
      .toArray()
      .map(dispatchView);
  }

  /**
   * Claim a request for `leaseMs`. One winner: a `queued` row, or a claimed
   * or running row whose lease ran out, while it has attempts left and is
   * under a day old.
   */
  claim(id: string, deviceId: string, tokenHash: string, now: number): Outcome<{ dispatch: DispatchView }> {
    this.expire(now);
    const row = this.dispatch(id);
    if (!row) return refuse(404, "dispatch_not_found");
    if (row.status === "expired") return refuse(409, "dispatch_expired");
    if (!OPEN.includes(row.status)) return refuse(409, "dispatch_closed");
    const leaseOver = row.lease_expires_at === null || row.lease_expires_at <= iso(now);
    if (row.status !== "queued" && !leaseOver) return refuse(409, "already_claimed");
    if (row.attempts >= COMMENT_LIMITS.maxAttempts) {
      this.sql.exec(
        "UPDATE agent_dispatches SET status = 'failed', error_code = 'attempts_exhausted', claim_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?",
        iso(now),
        id,
      );
      return refuse(409, "attempts_exhausted");
    }
    this.sql.exec(
      `UPDATE agent_dispatches SET status = 'claimed', claim_token = ?, claimed_by_device_id = ?, lease_expires_at = ?,
         attempts = attempts + 1, updated_at = ? WHERE id = ?`,
      tokenHash,
      deviceId,
      iso(now + COMMENT_LIMITS.leaseMs),
      iso(now),
      id,
    );
    const claimed = this.dispatch(id);
    return claimed ? { ok: true, dispatch: dispatchView(claimed) } : refuse(404, "dispatch_not_found");
  }

  heartbeat(id: string, tokenHash: string, now: number): Outcome<{ dispatch: DispatchView }> {
    this.expire(now);
    const row = this.dispatch(id);
    if (!row) return refuse(404, "dispatch_not_found");
    if (row.claim_token !== tokenHash || (row.status !== "claimed" && row.status !== "running")) return refuse(409, "claim_lost");
    this.sql.exec(
      "UPDATE agent_dispatches SET status = 'running', lease_expires_at = ?, updated_at = ? WHERE id = ?",
      iso(now + COMMENT_LIMITS.leaseMs),
      iso(now),
      id,
    );
    const updated = this.dispatch(id);
    return updated ? { ok: true, dispatch: dispatchView(updated) } : refuse(404, "dispatch_not_found");
  }

  /**
   * End a request as `failed` or `canceled`. With the claim token, a claimed
   * or running one; without, only a `queued` one, which is the agent's
   * person dismissing it (the Worker checks who).
   */
  finish(id: string, tokenHash: string | null, status: "failed" | "canceled", errorCode: string | null, now: number): Outcome<{ dispatch: DispatchView }> {
    this.expire(now);
    const row = this.dispatch(id);
    if (!row) return refuse(404, "dispatch_not_found");
    if (tokenHash === null) {
      if (row.status !== "queued" || status !== "canceled") return refuse(409, "dispatch_not_queued");
    } else if (row.claim_token !== tokenHash || (row.status !== "claimed" && row.status !== "running")) {
      return refuse(409, "claim_lost");
    }
    this.sql.exec(
      "UPDATE agent_dispatches SET status = ?, error_code = ?, lease_expires_at = NULL, updated_at = ? WHERE id = ?",
      status,
      errorCode,
      iso(now),
      id,
    );
    const updated = this.dispatch(id);
    return updated ? { ok: true, dispatch: dispatchView(updated) } : refuse(404, "dispatch_not_found");
  }
}
