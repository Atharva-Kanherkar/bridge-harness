import { PUBLIC_TOKEN } from "./artifact-ids";
import { tokenHash } from "./artifact-tokens";
import { accessOf, artifactView } from "./artifacts";
import type { Env } from "./env";
import { badRequest, json, notFound } from "./http";
import { highest, linkCounts, primary } from "./page-access";
import type { Context } from "./routes";
import { queryInt, readJson, strictObject, strictQuery } from "./validate";

/**
 * The lists behind Notes' **Shared** section and the app's link opener
 * (artifacts A5, `docs/artifacts.md`). Every row goes through the same access
 * check and view as `GET /v1/artifacts/:id`, on the primary; only the scan
 * for candidates may read a replica. Nothing here touches a page room.
 */

/** Rows one list page builds at most: each costs about six D1 queries, and a Worker may run 1000. */
export const LIST_PAGE_ROWS = 50;
const MAX_LIMIT = 200;
const CURSOR = /^([0-9TZ:.-]{24})\|(art_[A-Za-z0-9]{24})$/;

type Filter = "mine" | "shared_with_me";

function replica(env: Pick<Env, "DB">): D1Database {
  const db = env.DB as D1Database & { withSession?: (constraint: string) => unknown };
  return (db.withSession ? db.withSession("first-unconstrained") : db) as D1Database;
}

const AFTER = "(?2 IS NULL OR a.updated_at < ?2 OR (a.updated_at = ?2 AND a.id < ?3))";

/** Spaces the person belongs to, in any role. */
const SPACES = `
    SELECT o.id FROM owners o JOIN memberships m ON m.owner_id = o.id AND m.person_id = ?1
    WHERE o.deleted_at IS NULL`;

/** Spaces the person administers: their own, a team they lead, any team or the space of an organization they run. */
const ADMINISTERED = `
    SELECT o.id FROM owners o JOIN memberships m ON m.owner_id = o.id AND m.person_id = ?1
    WHERE o.deleted_at IS NULL AND (o.kind = 'person' OR (o.kind = 'team' AND m.role = 'team_admin'))
    UNION
    SELECT o.id FROM owners o
    JOIN owners org ON org.kind = 'org' AND org.org_id = o.org_id AND org.deleted_at IS NULL
    JOIN memberships m ON m.owner_id = org.id AND m.person_id = ?1 AND m.role IN ('org_owner', 'org_admin')
    WHERE o.deleted_at IS NULL AND o.kind IN ('team', 'org')`;

/** Artifacts in a space the person administers, and those they made in a space they belong to. */
const MINE = `
  SELECT a.id, a.updated_at FROM artifacts a
  WHERE a.deleted_at IS NULL AND a.owner_id IN (${SPACES} UNION ${ADMINISTERED})
    AND (a.created_by = ?1 OR a.owner_id IN (${ADMINISTERED})) AND ${AFTER}
  ORDER BY a.updated_at DESC, a.id DESC LIMIT ?4`;

/**
 * Published artifacts in a team or organization the person belongs to, or with
 * a grant naming them, a team of theirs or their organization. `MINE` is left
 * out here, not only by `listed`: an admin's own pages would otherwise fill
 * list pages that then come back empty.
 */
const SHARED = `
  SELECT a.id, a.updated_at FROM artifacts a
  WHERE a.deleted_at IS NULL AND a.current_version IS NOT NULL AND a.takedown_at IS NULL AND a.id IN (
    SELECT s.id FROM artifacts s WHERE s.deleted_at IS NULL AND s.owner_id IN (${SPACES})
    UNION
    SELECT artifact_id FROM artifact_grants WHERE principal_kind = 'person' AND principal_id = ?1
    UNION
    SELECT g.artifact_id FROM memberships m
    JOIN owners o ON o.id = m.owner_id AND o.kind = 'team' AND o.deleted_at IS NULL
    JOIN artifact_grants g ON g.principal_kind = 'team' AND g.principal_id = o.id
    WHERE m.person_id = ?1
    UNION
    SELECT g.artifact_id FROM memberships m
    JOIN owners o ON o.id = m.owner_id AND o.kind = 'org' AND o.deleted_at IS NULL
    JOIN artifact_grants g ON g.principal_kind = 'organization' AND g.principal_id = o.org_id
    WHERE m.person_id = ?1
  ) AND a.owner_id NOT IN (${ADMINISTERED})
    AND NOT (a.created_by = ?1 AND a.owner_id IN (${SPACES})) AND ${AFTER}
  ORDER BY a.updated_at DESC, a.id DESC LIMIT ?4`;

/**
 * GET /v1/artifacts?filter=mine|shared_with_me&cursor=&limit=. `mine` is
 * every live artifact the caller owns or administers, or made in a space they
 * belong to, published or not; `shared_with_me` is every live, published
 * artifact in a team or organization of theirs, or reached through a grant
 * that still counts, minus `mine`. A page can come back short, with a
 * `next_cursor`, when candidates fail the access check.
 */
export async function listArtifactsHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, ["filter", "cursor", "limit"]);
  const filter = query.get("filter");
  if (filter !== "mine" && filter !== "shared_with_me") throw badRequest("filter: expected mine or shared_with_me");
  const asked = queryInt(query.get("limit"), LIST_PAGE_ROWS, "limit");
  if (asked < 1 || asked > MAX_LIMIT) throw badRequest(`limit: expected 1 to ${MAX_LIMIT}`);
  const limit = Math.min(asked, LIST_PAGE_ROWS);
  const raw = query.get("cursor");
  const after = raw === undefined ? null : CURSOR.exec(raw);
  if (raw !== undefined && after === null) throw badRequest("cursor: invalid");
  const person = ctx.caller.personId;
  const candidates = await replica(ctx.env)
    .prepare(filter === "mine" ? MINE : SHARED)
    .bind(person, after?.[1] ?? null, after?.[2] ?? null, limit + 1)
    .all<{ id: string; updated_at: string }>();
  const page = candidates.results.slice(0, limit);
  const artifacts: Record<string, unknown>[] = [];
  for (const candidate of page) {
    const access = await accessOf(ctx.env, person, candidate.id);
    if (!access || access.role === null || !listed(filter, person, access)) continue;
    artifacts.push(await artifactView(ctx.env, { ...access, role: access.role }, { now: ctx.now }));
  }
  const last = page.at(-1);
  const nextCursor = candidates.results.length > limit && last ? `${last.updated_at}|${last.id}` : null;
  return json(200, { artifacts, next_cursor: nextCursor });
}

function listed(filter: Filter, personId: string, access: NonNullable<Awaited<ReturnType<typeof accessOf>>>): boolean {
  // Whoever made a page keeps it here only while they are still in its space.
  const mine = access.inherited === "owner" || (access.inherited !== null && access.artifact.created_by === personId);
  if (filter === "mine") return mine;
  return !mine && access.artifact.current_version !== null && access.artifact.takedown_at === null;
}

/**
 * POST /v1/artifacts:resolve `{public_token}`: the artifact a public link
 * opens, as the caller sees it, at least a viewer. The token travels in the
 * body so it never lands in a URL or a log. A bad, reset, off, suspended,
 * taken-down, deleted or unpublished link is one uniform 404.
 */
export async function resolveLinkHandler(ctx: Context): Promise<Response> {
  const body = strictObject(await readJson(ctx.request, 1024), ["public_token"], "body");
  const token = body.public_token;
  if (typeof token !== "string") throw badRequest("public_token: expected a string");
  if (!PUBLIC_TOKEN.test(token)) throw notFound();
  const row = await primary(ctx.env)
    .prepare("SELECT id FROM artifacts WHERE public_token_hash = ?1 AND deleted_at IS NULL")
    .bind(await tokenHash(token))
    .first<{ id: string }>();
  if (!row) throw notFound();
  const access = await accessOf(ctx.env, ctx.caller.personId, row.id);
  if (!access) throw notFound();
  const { artifact } = access;
  const opens =
    artifact.takedown_at === null && artifact.public_link_role === "viewer" && artifact.current_version !== null && linkCounts(access.policy);
  if (!opens) throw notFound();
  const role = highest(access.role, "viewer") ?? "viewer";
  return json(200, { artifact: await artifactView(ctx.env, { ...access, role }, { now: ctx.now }) });
}
