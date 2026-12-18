import { sha256Hex } from "./bytes";
import { ownerAccess, parsePolicy } from "./directory";
import type { Env } from "./env";
import { badRequest, HttpError, json } from "./http";
import { atLeast, enforceNotesPolicy, grantRole, highest, inheritedRole, pageAccess, primary, type CloudPage, type PageRole } from "./page-access";
import type { MentionPlan, PageRoom } from "./page-room";
import { displayName, parsePageId } from "./pages";
import { publicPolicy } from "./policy";
import { COMMENT_LIMITS, type AddCommentResult, type CommentAnchor, type DispatchView, type StoredComment, type ThreadView } from "./room-comments";
import type { Context } from "./routes";
import { readJson, strictObject, strictQuery } from "./validate";

/**
 * Comments on a synced page and the agent requests they raise (A8). Design
 * in `docs/artifacts.md`. The rows live in the page's `PageRoom`
 * (`room-comments.ts`); this module checks who may do what and shapes the
 * answers. `bridge-cloud` serves it at `/v1/pages/:page_id/comments*` and
 * `bridge-pages` at `/api/a/:id/comments*`, each after its own sign-in check.
 */

export type AgentCommentsPolicy = "off" | "owner_approve" | "page_only";

/** The page facts every comment call needs, read once from the primary. */
export interface CommentFacts {
  /** Whose agent answers: the page owner when that is a person, else who registered the page. */
  agentPersonId: string;
  agentComments: AgentCommentsPolicy;
  agentPublishOff: boolean;
  pageTitle: string;
}

/** A signed-in person acting on one page at their role. */
export interface CommentScope {
  db: D1Database;
  room: DurableObjectStub<PageRoom>;
  page: CloudPage;
  artifactId: string | null;
  personId: string;
  role: PageRole;
  facts: CommentFacts;
}

export async function commentFacts(db: D1Database, page: CloudPage, artifactId: string | null): Promise<CommentFacts> {
  const row = await db
    .prepare(
      `SELECT o.kind,
         (SELECT m.person_id FROM memberships m WHERE m.owner_id = o.id ORDER BY m.created_at LIMIT 1) AS member,
         org.policy AS policy,
         (SELECT published_title FROM artifacts WHERE id = ?2) AS title
       FROM owners o LEFT JOIN organizations org ON org.id = coalesce(o.org_id, ?3)
       WHERE o.id = ?1`,
    )
    .bind(page.owner_id, artifactId, page.org_id)
    .first<{ kind: string; member: string | null; policy: string | null; title: string | null }>();
  const policy = row && (row.policy !== null || page.org_id !== null) ? publicPolicy(parsePolicy(row.policy)) : null;
  return {
    agentPersonId: row?.kind === "person" && row.member ? row.member : page.created_by,
    agentComments: policy?.artifact_agent_comments ?? "owner_approve",
    agentPublishOff: policy?.artifact_agent_publish === "off",
    pageTitle: row?.title ?? "",
  };
}

/** Why this person may not ask the agent, or null when they may. */
export function dispatchRefusal(personId: string, role: PageRole, facts: CommentFacts): string | null {
  if (!atLeast(role, "editor")) return "forbidden";
  if (personId === facts.agentPersonId) return facts.agentPublishOff ? "policy_refused" : null;
  return facts.agentComments === "off" ? "policy_refused" : null;
}

// ---------------------------------------------------------------- input

const STICKY = /^[A-Za-z0-9+/]+={0,2}$/;
const HEADING_SLUG = /^[a-z0-9][a-z0-9-]{0,199}$/;
const VERSION_HASH = /^[0-9a-f]{64}$/;
const ROW_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AGENT_ACTOR = /^agent:[a-z0-9_-]{1,32}$/;
/** `@[Name](person:<id>)`: the only mention syntax. */
const MENTION = /@\[([^\]\n]{1,100})\]\(person:([A-Za-z0-9_.:-]{1,128})\)/g;
const MAX_MENTIONS = 20;
const ERROR_CODE = /^[a-z0-9_]{1,64}$/;

function text(value: unknown, max: number, where: string, min = 0): string {
  if (typeof value !== "string") throw badRequest(`${where}: expected a string`);
  if (value.length < min || value.length > max) throw badRequest(`${where}: ${min} to ${max} characters`);
  return value;
}

/** Plain text with Markdown, 1 to 4,000 characters; no control characters but tab and newlines. */
export function parseCommentBody(value: unknown, where = "body.body"): string {
  const body = text(value, COMMENT_LIMITS.maxBodyChars, where, 1);
  if (body.trim().length === 0) throw badRequest(`${where}: empty`);
  for (let i = 0; i < body.length; i += 1) {
    const code = body.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) throw badRequest(`${where}: control characters`);
  }
  return body;
}

function offset(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 50_000_000) throw badRequest(`${where}: a whole number`);
  return value;
}

export function parseAnchor(value: unknown): CommentAnchor {
  const obj = strictObject(value, ["exact", "prefix", "suffix", "start_utf16", "end_utf16", "version_hash", "heading_slug"], "body.anchor");
  const anchor: CommentAnchor = {
    exact: text(obj.exact, COMMENT_LIMITS.maxExactChars, "body.anchor.exact", 1),
    prefix: text(obj.prefix ?? "", COMMENT_LIMITS.maxContextChars, "body.anchor.prefix"),
    suffix: text(obj.suffix ?? "", COMMENT_LIMITS.maxContextChars, "body.anchor.suffix"),
    start_utf16: offset(obj.start_utf16, "body.anchor.start_utf16"),
    end_utf16: offset(obj.end_utf16, "body.anchor.end_utf16"),
  };
  if (anchor.end_utf16 < anchor.start_utf16) throw badRequest("body.anchor.end_utf16: before start_utf16");
  if (obj.version_hash !== undefined && obj.version_hash !== null) {
    if (typeof obj.version_hash !== "string" || !VERSION_HASH.test(obj.version_hash)) throw badRequest("body.anchor.version_hash: invalid");
    anchor.version_hash = obj.version_hash;
  }
  if (obj.heading_slug !== undefined && obj.heading_slug !== null) {
    if (typeof obj.heading_slug !== "string" || !HEADING_SLUG.test(obj.heading_slug)) throw badRequest("body.anchor.heading_slug: invalid");
    anchor.heading_slug = obj.heading_slug;
  }
  return anchor;
}

export function parseSticky(value: unknown, where: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > COMMENT_LIMITS.maxStickyChars || !STICKY.test(value)) {
    throw badRequest(`${where}: base64, at most 256 bytes`);
  }
  return value;
}

function rowId(value: unknown, where: string): string {
  if (typeof value !== "string" || !ROW_ID.test(value)) throw badRequest(`${where}: invalid`);
  return value;
}

export function parseRowId(raw: string | undefined): string {
  let id: string;
  try {
    id = decodeURIComponent(raw ?? "");
  } catch {
    throw new HttpError(404, "comment_not_found");
  }
  if (!ROW_ID.test(id)) throw new HttpError(404, "comment_not_found");
  return id;
}

/** The highest role a person holds on the page, or null: what a mention checks. */
async function readerRole(db: D1Database, personId: string, page: CloudPage, artifactId: string | null): Promise<PageRole | null> {
  const owner = await ownerAccess(db, personId, page.owner_id);
  return highest(inheritedRole(owner), artifactId ? await grantRole(db, artifactId, personId) : null);
}

/**
 * Keep mentions of people who can read the page; anyone else's turns into
 * plain `@Name` text and is told nothing.
 */
async function resolveMentions(scope: CommentScope, body: string): Promise<{ body: string; personIds: string[] }> {
  const candidates = [...new Set([...body.matchAll(MENTION)].map((match) => match[2] ?? ""))].slice(0, MAX_MENTIONS);
  const readers = new Set<string>();
  for (const personId of candidates) {
    if (personId && atLeast(await readerRole(scope.db, personId, scope.page, scope.artifactId), "viewer")) readers.add(personId);
  }
  const rewritten = body.replace(MENTION, (whole, name: string, personId: string) => (readers.has(personId) ? whole : `@${name}`));
  readers.delete(scope.personId);
  return { body: rewritten, personIds: [...readers] };
}

// ---------------------------------------------------------------- answers

/**
 * The room's answer, or its refusal as an HTTP error. RPC typing loses the
 * `ok` discriminant, so each call site names what a success carries.
 */
function settled<T>(outcome: unknown): T {
  const value = outcome as { ok: boolean; status?: number; error?: string };
  if (!value.ok) throw new HttpError(value.status ?? 500, value.error ?? "failed");
  return outcome as T;
}

/** A refusal's extra fields, such as a rate limit's scope and wait. */
function refusalOf(outcome: unknown): { error: string; extra: Record<string, unknown> } | null {
  const value = outcome as { ok: boolean; error?: string; extra?: Record<string, unknown> };
  return value.ok ? null : { error: value.error ?? "failed", extra: value.extra ?? {} };
}

async function names(db: D1Database, ids: Iterable<string>): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  const out = new Map<string, string>();
  for (let index = 0; index < unique.length; index += 50) {
    const chunk = unique.slice(index, index + 50);
    const rows = await db
      .prepare(`SELECT id, name, email FROM persons WHERE id IN (${chunk.map(() => "?").join(", ")})`)
      .bind(...chunk)
      .all<{ id: string; name: string | null; email: string | null }>();
    for (const row of rows.results) out.set(row.id, displayName(row));
  }
  return out;
}

/** `Claude via Alice` for an agent's comment, the person's name otherwise. */
export function commentLabel(actor: string, authorName: string): string {
  if (!AGENT_ACTOR.test(actor)) return authorName;
  const harness = actor.slice("agent:".length);
  return `${harness.charAt(0).toUpperCase()}${harness.slice(1)} via ${authorName}`;
}

function commentOut(comment: StoredComment, viewer: string, nameOf: (id: string) => string) {
  const authorName = nameOf(comment.author_person_id);
  return { ...comment, author_name: authorName, label: commentLabel(comment.actor, authorName), mine: comment.author_person_id === viewer };
}

function dispatchOut(dispatch: DispatchView, scope: CommentScope, nameOf: (id: string) => string) {
  const waitingForOwner =
    dispatch.status === "queued" && scope.facts.agentComments === "owner_approve" && dispatch.requested_by !== scope.facts.agentPersonId;
  return {
    ...dispatch,
    requested_by_name: nameOf(dispatch.requested_by),
    waiting_for_owner: waitingForOwner,
    waiting_for_you: waitingForOwner && scope.personId === scope.facts.agentPersonId,
  };
}

async function namer(scope: CommentScope, threads: ThreadView[], extra: string[] = []) {
  const ids = [scope.personId, ...extra];
  for (const thread of threads) {
    for (const comment of thread.comments) ids.push(comment.author_person_id);
    if (thread.resolved_by) ids.push(thread.resolved_by);
    if (thread.dispatch) ids.push(thread.dispatch.requested_by);
  }
  const found = await names(scope.db, ids);
  return (id: string) => found.get(id) ?? "Someone";
}

/** Everything a reader at this role sees, and what they may do. */
export async function listComments(scope: CommentScope): Promise<Record<string, unknown>> {
  const listed = settled<{ threads: ThreadView[] }>(await scope.room.listComments(scope.page.owner_id));
  const nameOf = await namer(scope, listed.threads);
  return {
    page_id: scope.page.page_id,
    role: scope.role,
    can_comment: atLeast(scope.role, "commenter"),
    can_resolve_any: atLeast(scope.role, "editor"),
    can_send_to_agent: dispatchRefusal(scope.personId, scope.role, scope.facts) === null,
    is_agent_person: scope.personId === scope.facts.agentPersonId,
    agent_comments: scope.facts.agentComments,
    threads: listed.threads.map((thread) => ({
      ...thread,
      resolved_by_name: thread.resolved_by ? nameOf(thread.resolved_by) : null,
      comments: thread.comments.map((comment) => commentOut(comment, scope.personId, nameOf)),
      dispatch: thread.dispatch ? dispatchOut(thread.dispatch, scope, nameOf) : null,
    })),
  };
}

const ADD_KEYS = ["body", "thread_id", "parent_id", "anchor", "yjs_start", "yjs_end", "send_to_agent", "actor", "dispatch_id", "claim_token"] as const;

/**
 * POST comments: a new thread, a reply, or the agent's reply under a claimed
 * request. Answers `{status, body}`; a request over a cap is `429` with the
 * comment saved.
 */
export async function addComment(scope: CommentScope, raw: unknown, hash: (value: string) => Promise<string>): Promise<{ status: number; body: Record<string, unknown> }> {
  const obj = strictObject(raw, ADD_KEYS, "body");
  if (!atLeast(scope.role, "commenter")) throw new HttpError(403, "forbidden");
  let body = parseCommentBody(obj.body);
  const threadId = obj.thread_id === undefined || obj.thread_id === null ? null : rowId(obj.thread_id, "body.thread_id");
  const parentId = obj.parent_id === undefined || obj.parent_id === null ? null : rowId(obj.parent_id, "body.parent_id");
  if (parentId && !threadId) throw badRequest("body.parent_id: needs thread_id");
  const anchor = obj.anchor === undefined || obj.anchor === null ? null : parseAnchor(obj.anchor);
  const yjsStart = obj.yjs_start === undefined || obj.yjs_start === null ? null : parseSticky(obj.yjs_start, "body.yjs_start");
  const yjsEnd = obj.yjs_end === undefined || obj.yjs_end === null ? null : parseSticky(obj.yjs_end, "body.yjs_end");
  if ((yjsStart === null) !== (yjsEnd === null)) throw badRequest("body.yjs_start: both or neither");
  if (threadId && (anchor || yjsStart)) throw badRequest("body.anchor: only a new thread has one");
  if (yjsStart && !anchor) throw badRequest("body.yjs_start: needs an anchor");
  if (obj.send_to_agent !== undefined && typeof obj.send_to_agent !== "boolean") throw badRequest("body.send_to_agent: expected a boolean");
  const sendToAgent = obj.send_to_agent === true;
  let actor = "person";
  if (obj.actor !== undefined && obj.actor !== "person") {
    if (typeof obj.actor !== "string" || !AGENT_ACTOR.test(obj.actor)) throw badRequest("body.actor: person or agent:<harness>");
    // Only the agent's own person writes as their agent.
    if (scope.personId !== scope.facts.agentPersonId || !atLeast(scope.role, "editor")) throw new HttpError(403, "forbidden");
    actor = obj.actor;
  }
  let reply: { dispatchId: string; tokenHash: string } | null = null;
  if (obj.dispatch_id !== undefined || obj.claim_token !== undefined) {
    if (scope.personId !== scope.facts.agentPersonId) throw new HttpError(403, "forbidden");
    const dispatchId = rowId(obj.dispatch_id, "body.dispatch_id");
    const token = text(obj.claim_token, 64, "body.claim_token", 16);
    if (threadId || anchor || sendToAgent) throw badRequest("body.dispatch_id: a reply under a request takes only body and actor");
    reply = { dispatchId, tokenHash: await hash(token) };
  }
  if (sendToAgent) {
    const refusal = dispatchRefusal(scope.personId, scope.role, scope.facts);
    if (refusal) throw new HttpError(403, refusal);
  }
  const mentioned = await resolveMentions(scope, body);
  body = mentioned.body;
  const nameOf = await names(scope.db, [scope.personId, scope.facts.agentPersonId]);
  const actorName = nameOf.get(scope.personId) ?? "Someone";
  const mentions: MentionPlan | null = mentioned.personIds.length > 0 ? { personIds: mentioned.personIds, pageTitle: scope.facts.pageTitle, actorName } : null;
  const outcome = settled<AddCommentResult>(await scope.room.addComment(
    scope.page.owner_id,
    {
      threadId,
      parentId,
      anchor,
      yjsStart,
      yjsEnd,
      body,
      personId: scope.personId,
      actor,
      dispatch: sendToAgent ? { agentPersonId: scope.facts.agentPersonId } : null,
      reply,
    },
    mentions,
  ));
  const lookup = (id: string) => nameOf.get(id) ?? "Someone";
  const comment = commentOut(outcome.comment, scope.personId, lookup);
  if (outcome.rateLimited) {
    return {
      status: 429,
      body: { error: "dispatch_rate_limited", retry_after_seconds: outcome.rateLimited.retry_after_seconds, scope: outcome.rateLimited.scope, comment },
    };
  }
  return { status: 201, body: { comment, dispatch: outcome.dispatch ? dispatchOut(outcome.dispatch, scope, lookup) : null } };
}

export async function editComment(scope: CommentScope, id: string, raw: unknown): Promise<Record<string, unknown>> {
  const obj = strictObject(raw, ["body"], "body");
  if (!atLeast(scope.role, "commenter")) throw new HttpError(403, "forbidden");
  const { body } = await resolveMentions(scope, parseCommentBody(obj.body));
  const outcome = settled<{ comment: StoredComment }>(await scope.room.editComment(scope.page.owner_id, id, scope.personId, body));
  const found = await names(scope.db, [scope.personId]);
  return { comment: commentOut(outcome.comment, scope.personId, (person) => found.get(person) ?? "Someone") };
}

export async function deleteComment(scope: CommentScope, id: string): Promise<Record<string, unknown>> {
  if (!atLeast(scope.role, "commenter")) throw new HttpError(403, "forbidden");
  const outcome = settled<{ comment: StoredComment }>(await scope.room.deleteComment(scope.page.owner_id, id, scope.personId));
  return { deleted: true, thread_id: outcome.comment.thread_id };
}

export async function resolveThread(scope: CommentScope, threadId: string, raw: unknown): Promise<Record<string, unknown>> {
  const obj = strictObject(raw, ["resolved"], "body");
  if (typeof obj.resolved !== "boolean") throw badRequest("body.resolved: expected a boolean");
  if (!atLeast(scope.role, "commenter")) throw new HttpError(403, "forbidden");
  const outcome = settled<{ thread_id: string }>(
    await scope.room.resolveThread(scope.page.owner_id, threadId, scope.personId, obj.resolved, atLeast(scope.role, "editor")),
  );
  return { thread_id: outcome.thread_id, resolved: obj.resolved };
}

/** POST .../comments/:id/dispatch: ask the agent about an existing comment. */
export async function requestDispatch(scope: CommentScope, commentId: string, raw: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  strictObject(raw, [], "body");
  const refusal = dispatchRefusal(scope.personId, scope.role, scope.facts);
  if (refusal) throw new HttpError(403, refusal);
  const answer = await scope.room.requestDispatch(scope.page.owner_id, commentId, scope.personId, scope.facts.agentPersonId);
  const refused = refusalOf(answer);
  if (refused?.error === "dispatch_rate_limited") return { status: 429, body: { error: "dispatch_rate_limited", ...refused.extra } };
  const outcome = settled<{ dispatch: DispatchView }>(answer);
  const found = await names(scope.db, [scope.personId]);
  return { status: 201, body: { dispatch: dispatchOut(outcome.dispatch, scope, (person) => found.get(person) ?? "Someone") } };
}

// ---------------------------------------------------------------- bridge-cloud routes

/** A claim token is stored and compared only as its SHA-256. */
export const hashClaimToken = (token: string): Promise<string> => sha256Hex(new TextEncoder().encode(token));

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

const roomOf = (env: Pick<Env, "PAGE_ROOM">, pageId: string) => env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(pageId));

/** The signed-in caller on `/v1/pages/:page_id/...`, at any role from viewer up. */
async function cloudScope(ctx: Context): Promise<CommentScope> {
  const pageId = parsePageId(ctx.params[0]);
  const db = primary(ctx.env);
  const access = await pageAccess(ctx.env, ctx.caller.personId, pageId, "viewer");
  await enforceNotesPolicy(db, access);
  return {
    db,
    room: roomOf(ctx.env, pageId),
    page: access.page,
    artifactId: access.artifactId,
    personId: ctx.caller.personId,
    role: access.role,
    facts: await commentFacts(db, access.page, access.artifactId),
  };
}

async function jsonBody(ctx: Context): Promise<unknown> {
  return readJson(ctx.request, 64 * 1024);
}

/** A body that may be left off: `{}` then. */
async function optionalBody(ctx: Context): Promise<unknown> {
  if (!ctx.request.body || ctx.request.headers.get("content-length") === "0") return {};
  return jsonBody(ctx);
}

export async function listCommentsHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  return json(200, await listComments(await cloudScope(ctx)));
}

export async function addCommentHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const scope = await cloudScope(ctx);
  const answer = await addComment(scope, await jsonBody(ctx), hashClaimToken);
  return json(answer.status, answer.body);
}

export async function editCommentHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const scope = await cloudScope(ctx);
  return json(200, await editComment(scope, parseRowId(ctx.params[1]), await jsonBody(ctx)));
}

export async function deleteCommentHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const scope = await cloudScope(ctx);
  return json(200, await deleteComment(scope, parseRowId(ctx.params[1])));
}

export async function resolveCommentHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const scope = await cloudScope(ctx);
  return json(200, await resolveThread(scope, parseRowId(ctx.params[1]), await jsonBody(ctx)));
}

export async function dispatchCommentHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const scope = await cloudScope(ctx);
  const answer = await requestDispatch(scope, parseRowId(ctx.params[1]), await optionalBody(ctx));
  return json(answer.status, answer.body);
}

/** PATCH .../comments/:id/anchor: an editor's Bridge attaches sticky indexes to a thread it matched. */
export async function anchorCommentHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const scope = await cloudScope(ctx);
  if (!atLeast(scope.role, "editor")) throw new HttpError(403, "forbidden");
  const obj = strictObject(await jsonBody(ctx), ["yjs_start", "yjs_end"], "body");
  const outcome = settled<{ thread_id: string }>(
    await scope.room.anchorComment(scope.page.owner_id, parseRowId(ctx.params[1]), parseSticky(obj.yjs_start, "body.yjs_start"), parseSticky(obj.yjs_end, "body.yjs_end")),
  );
  return json(200, { thread_id: outcome.thread_id });
}

/** The agent's person only: their Bridge runs the requests. */
async function agentScope(ctx: Context): Promise<CommentScope> {
  const scope = await cloudScope(ctx);
  if (scope.personId !== scope.facts.agentPersonId || !atLeast(scope.role, "editor")) throw new HttpError(403, "not_agent_person");
  return scope;
}

export async function listDispatchesHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const scope = await agentScope(ctx);
  const outcome = settled<{ dispatches: DispatchView[] }>(await scope.room.openDispatches(scope.page.owner_id));
  const requesters = [...new Set(outcome.dispatches.map((dispatch) => dispatch.requested_by))];
  const found = await names(scope.db, requesters);
  // The agent's turn tells the model who asked and at what role.
  const roles = new Map(await Promise.all(requesters.map(async (person) => [person, await readerRole(scope.db, person, scope.page, scope.artifactId)] as const)));
  return json(200, {
    agent_comments: scope.facts.agentComments,
    dispatches: outcome.dispatches.map((dispatch) => ({
      ...dispatchOut(dispatch, scope, (person) => found.get(person) ?? "Someone"),
      requested_by_role: roles.get(dispatch.requested_by) ?? null,
    })),
  });
}

export async function claimDispatchHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const scope = await agentScope(ctx);
  strictObject(await optionalBody(ctx), [], "body");
  const token = randomToken();
  const outcome = settled<{ dispatch: DispatchView }>(
    await scope.room.claimDispatch(scope.page.owner_id, parseRowId(ctx.params[1]), ctx.deviceId, await hashClaimToken(token)),
  );
  const found = await names(scope.db, [outcome.dispatch.requested_by]);
  return json(200, { dispatch: dispatchOut(outcome.dispatch, scope, (person) => found.get(person) ?? "Someone"), claim_token: token });
}

export async function heartbeatDispatchHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const scope = await agentScope(ctx);
  const obj = strictObject(await jsonBody(ctx), ["claim_token"], "body");
  const token = text(obj.claim_token, 64, "body.claim_token", 16);
  const outcome = settled<{ dispatch: DispatchView }>(await scope.room.heartbeatDispatch(scope.page.owner_id, parseRowId(ctx.params[1]), await hashClaimToken(token)));
  return json(200, { dispatch: { id: outcome.dispatch.id, status: outcome.dispatch.status, lease_expires_at: outcome.dispatch.lease_expires_at } });
}

export async function finishDispatchHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const scope = await agentScope(ctx);
  const obj = strictObject(await jsonBody(ctx), ["claim_token", "status", "error_code"], "body");
  if (obj.status !== "failed" && obj.status !== "canceled") throw badRequest("body.status: failed or canceled");
  const token = obj.claim_token === undefined || obj.claim_token === null ? null : text(obj.claim_token, 64, "body.claim_token", 16);
  let errorCode: string | null = null;
  if (obj.error_code !== undefined && obj.error_code !== null) {
    if (typeof obj.error_code !== "string" || !ERROR_CODE.test(obj.error_code)) throw badRequest("body.error_code: invalid");
    errorCode = obj.error_code;
  }
  const outcome = settled<{ dispatch: DispatchView }>(
    await scope.room.finishDispatch(scope.page.owner_id, parseRowId(ctx.params[1]), token === null ? null : await hashClaimToken(token), obj.status, errorCode),
  );
  return json(200, { dispatch: { id: outcome.dispatch.id, status: outcome.dispatch.status, error_code: outcome.dispatch.error_code } });
}
