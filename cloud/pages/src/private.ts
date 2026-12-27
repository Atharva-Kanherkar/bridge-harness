import { recordEvent } from "../../src/artifact-events";
import { ARTIFACT_ID, CONTENT_HASH } from "../../src/artifact-ids";
import { acceptInvite, requestAccess, type ActingWith } from "../../src/artifact-share";
import { INVITE_TOKEN } from "../../src/artifact-tokens";
import { loadGoverned } from "../../src/artifacts";
import { ownerAccess, sessionRevoked } from "../../src/directory";
import { HttpError } from "../../src/http";
import { atLeast, getCloudPage, grantRole, highest, inheritedRole, linkCounts, primary, type PageRole } from "../../src/page-access";
import {
  addComment,
  commentFacts,
  deleteComment,
  editComment,
  hashClaimToken,
  listComments,
  parseRowId,
  requestDispatch,
  resolveThread,
  type CommentScope,
} from "../../src/page-comments";
import { BODY_BYTES as STORAGE_BODY_BYTES, deleteStorage, readStorage, writeStorage, type StorageAnswer, type StorageCaller } from "../../src/page-storage";
import { ipKey, RATE_LIMITS, rateLimit, type RateLimitName } from "../../src/rate-limit";
import { readJson } from "../../src/validate";
import { readSession, sameOrigin, signInPath } from "./auth";
import type { PagesEnv } from "./env";
import { cardText, fallbackImage, genericCard, inviteCard, renderShell, signedOutOgImage, viewerTemplate, type Card } from "./html";
import { ASSET_CSP, DATA_CSP, INVITE_CSP, PRIVATE_CACHE, SECURITY_HEADERS, sandboxOrigin, viewerCsp } from "./http";
import { assetOf, versionImages } from "./public";
import { TICKET_COOKIE, TICKET_TTL_S, clearCookie, readCookie, setCookie, sign, verify, type ArtifactTicket, type WebSession } from "./tickets";

/**
 * Private pages (`/a/<artifactId>`), for signed-in readers only, never cached
 * by anyone. A reader allowed in gets a ten-minute ticket cookie scoped to the
 * artifact's path. While it lasts, a request is checked against three small
 * markers (the artifact's, the reader's and the organization's epochs) that
 * the Workers Cache keeps for 30 s and a revocation purges by tag, so a
 * repeat visit reads nothing from D1. Any mismatch rechecks D1.
 */

const MARKER_CACHE = "public, max-age=0, s-maxage=30";
const SUBJECT = /^[A-Za-z0-9_-]{1,128}$/;
const nowSeconds = () => Math.floor(Date.now() / 1000);

// ---------------------------------------------------------------- markers

export interface ArtifactMarker {
  live: boolean;
  takedown: boolean;
  grantEpoch: number;
  orgId: string | null;
  currentVersion: string | null;
  allowViewerHistory: boolean;
  /** Viewers may write `shared` block state (A9). Absent in a marker cached before A9: no. */
  allowViewerSharedStorage?: boolean;
  title: string;
  summary: string;
  /** Anyone may read the page through its public link now. Absent in a marker cached before link previews: no. */
  publicLink?: boolean;
  ogImageHash?: string | null;
}

export interface PersonMarker {
  authzEpoch: number;
  sessionRevoked: boolean;
}

export interface OrgMarker {
  policyEpoch: number;
  artifactsOn: boolean;
}

type Marker = { kind: "a"; artifactId: string } | { kind: "u"; personId: string; sid: string } | { kind: "o"; orgId: string };

function markerPath(marker: Marker): string {
  if (marker.kind === "a") return `/m/a/${marker.artifactId}`;
  if (marker.kind === "u") return `/m/u/${marker.personId}/${marker.sid}`;
  return `/m/o/${marker.orgId}`;
}

function markerTag(marker: Marker): string {
  if (marker.kind === "a") return `a:${marker.artifactId}`;
  if (marker.kind === "u") return `u:${marker.personId}`;
  return `org:${marker.orgId}`;
}

/** Parse `/m/...` back into a marker; anything else is null. */
export function parseMarker(parts: string[]): Marker | null {
  const [kind, first, second, extra] = parts;
  if (extra !== undefined || !first) return null;
  if (kind === "a" && second === undefined && ARTIFACT_ID.test(first)) return { kind, artifactId: first };
  if (kind === "u" && second !== undefined && SUBJECT.test(first) && SUBJECT.test(second)) return { kind, personId: first, sid: second };
  if (kind === "o" && second === undefined && SUBJECT.test(first)) return { kind, orgId: first };
  return null;
}

/** A marker read from the primary. */
async function readMarker(env: PagesEnv, marker: Marker): Promise<ArtifactMarker | PersonMarker | OrgMarker> {
  const db = primary(env);
  if (marker.kind === "a") {
    const loaded = await loadGoverned(db, marker.artifactId);
    if (!loaded) return { live: false, takedown: false, grantEpoch: -1, orgId: null, currentVersion: null, allowViewerHistory: false, allowViewerSharedStorage: false, title: "", summary: "" };
    const { artifact } = loaded;
    return {
      publicLink: artifact.public_link_role === "viewer" && artifact.current_version !== null && artifact.takedown_at === null && linkCounts(loaded.policy),
      ogImageHash: artifact.og_image_hash,
      live: true,
      takedown: artifact.takedown_at !== null,
      grantEpoch: artifact.grant_epoch,
      orgId: loaded.governingOrg,
      currentVersion: artifact.current_version,
      allowViewerHistory: artifact.allow_viewer_history === 1,
      allowViewerSharedStorage: artifact.allow_viewer_shared_storage === 1,
      title: artifact.published_title,
      summary: artifact.published_summary,
    };
  }
  if (marker.kind === "u") {
    const [person, revoked] = await Promise.all([
      db.prepare("SELECT authz_epoch FROM persons WHERE id = ?1").bind(marker.personId).first<{ authz_epoch: number }>(),
      sessionRevoked(db, marker.sid),
    ]);
    return { authzEpoch: person?.authz_epoch ?? -1, sessionRevoked: revoked };
  }
  const org = await db
    .prepare("SELECT policy_epoch, coalesce(json_extract(policy, '$.artifacts'), 'on') AS artifacts FROM organizations WHERE id = ?1 AND deleted_at IS NULL")
    .bind(marker.orgId)
    .first<{ policy_epoch: number; artifacts: string }>();
  return { policyEpoch: org?.policy_epoch ?? -1, artifactsOn: org?.artifacts === "on" };
}

/**
 * `GET /m/...`, answered only through the Worker's own `SELF` binding (whose
 * `props` mark it internal): a cacheable, tagged JSON body. The cache keys on
 * `props`, so no outside request can read or poison these entries.
 */
export async function markerResponse(env: PagesEnv, parts: string[]): Promise<Response> {
  const marker = parseMarker(parts);
  if (!marker) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  const read = await readMarker(env, marker);
  // The organization's policy decides whether a public link counts, so its change drops an artifact's marker too.
  const org = "orgId" in read && read.orgId !== null ? `,org:${read.orgId}` : "";
  return new Response(JSON.stringify(read), {
    headers: { "content-type": "application/json", "cache-control": MARKER_CACHE, "cache-tag": `${markerTag(marker)}${org}` },
  });
}

/** A marker through the Workers Cache. Without a `SELF` binding (local dev), straight from D1. */
async function fetchMarker<T>(env: PagesEnv, marker: Marker): Promise<T | null> {
  if (!env.SELF || !env.PAGES_ORIGIN) return (await readMarker(env, marker)) as T;
  try {
    // The zone's own host: a purge by tag reaches entries cached under it (spike, 2026-12-12).
    const response = await env.SELF.fetch(`${env.PAGES_ORIGIN}${markerPath(marker)}`);
    return response.ok ? ((await response.json()) as T) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- the gate

export interface Allowed {
  ok: true;
  artifactId: string;
  role: PageRole;
  marker: ArtifactMarker;
  /** A fresh ticket to set, when one was minted on this request. */
  ticket: string | null;
}

export interface Refused {
  ok: false;
  /** What the reader may be told: only someone with a role hears more than "no access". */
  reason: "no_access" | "taken_down" | "policy_off" | "unpublished" | "signed_out";
  /** Only a member of the artifact's organization may ask its owner. */
  canRequest: boolean;
}

/** The artifact for this signed-in reader, from the ticket and markers when they agree, else from D1. */
export async function authorize(env: PagesEnv, request: Request, session: WebSession, artifactId: string): Promise<Allowed | Refused> {
  const ticket = await verify<ArtifactTicket>(env, readCookie(request, TICKET_COOKIE), "art_tkt", nowSeconds());
  if (ticket && ticket.artifactId === artifactId && ticket.personId === session.personId && ticket.sid === session.sid) {
    const [artifact, person, org] = await Promise.all([
      fetchMarker<ArtifactMarker>(env, { kind: "a", artifactId }),
      fetchMarker<PersonMarker>(env, { kind: "u", personId: session.personId, sid: session.sid }),
      ticket.orgId === null ? Promise.resolve(null) : fetchMarker<OrgMarker>(env, { kind: "o", orgId: ticket.orgId }),
    ]);
    const orgHolds = ticket.orgId === null || (org !== null && org.artifactsOn && org.policyEpoch === ticket.policyEpoch);
    if (
      artifact?.live &&
      !artifact.takedown &&
      artifact.currentVersion !== null &&
      artifact.grantEpoch === ticket.grantEpoch &&
      artifact.orgId === ticket.orgId &&
      person !== null &&
      !person.sessionRevoked &&
      person.authzEpoch === ticket.personEpoch &&
      orgHolds
    ) {
      return { ok: true, artifactId, role: ticket.role, marker: artifact, ticket: null };
    }
  }
  return recheck(env, session, artifactId);
}

/** The full check on the primary, then a fresh ticket. Epochs are read before the role, so a change in between fails the next ticket check. */
async function recheck(env: PagesEnv, session: WebSession, artifactId: string): Promise<Allowed | Refused> {
  // Every recheck reads the primary and mints a ticket; one reader looping
  // on new ids without a ticket is metered here, per person, not per IP.
  await rateLimit(env.RL_TOKEN_MINT, "RL_TOKEN_MINT", `person:${session.personId}`);
  const db = primary(env);
  const person = await db.prepare("SELECT authz_epoch FROM persons WHERE id = ?1").bind(session.personId).first<{ authz_epoch: number }>();
  if (!person || (await sessionRevoked(db, session.sid))) return { ok: false, reason: "signed_out", canRequest: false };
  const loaded = await loadGoverned(db, artifactId);
  if (!loaded) return { ok: false, reason: "no_access", canRequest: false };
  const { artifact, governingOrg, policy } = loaded;
  // Grants on a taken-down page are counted here only to tell a grantee it was taken down, just below.
  const role = highest(
    inheritedRole(await ownerAccess(db, session.personId, artifact.owner_id)),
    await grantRole(db, artifactId, session.personId, { includeTakenDown: true }),
  );
  if (role === null || !atLeast(role, "viewer")) {
    const member =
      governingOrg !== null &&
      artifact.takedown_at === null &&
      policy?.artifacts !== "off" &&
      (await db
        .prepare(
          `SELECT 1 AS ok FROM memberships m JOIN owners o ON o.id = m.owner_id
           WHERE m.person_id = ?1 AND o.kind = 'org' AND o.org_id = ?2 AND o.deleted_at IS NULL`,
        )
        .bind(session.personId, governingOrg)
        .first()) !== null;
    return { ok: false, reason: "no_access", canRequest: member };
  }
  if (artifact.takedown_at !== null) return { ok: false, reason: "taken_down", canRequest: false };
  if (policy?.artifacts === "off") return { ok: false, reason: "policy_off", canRequest: false };
  if (artifact.current_version === null) return { ok: false, reason: "unpublished", canRequest: false };
  const minted: ArtifactTicket = {
    typ: "art_tkt",
    artifactId,
    personId: session.personId,
    sid: session.sid,
    orgId: governingOrg,
    role,
    grantEpoch: artifact.grant_epoch,
    personEpoch: person.authz_epoch,
    policyEpoch: loaded.policyEpoch,
    exp: nowSeconds() + TICKET_TTL_S,
  };
  return {
    ok: true,
    artifactId,
    role,
    marker: {
      live: true,
      takedown: false,
      grantEpoch: artifact.grant_epoch,
      orgId: governingOrg,
      currentVersion: artifact.current_version,
      allowViewerHistory: artifact.allow_viewer_history === 1,
      allowViewerSharedStorage: artifact.allow_viewer_shared_storage === 1,
      title: artifact.published_title,
      summary: artifact.published_summary,
    },
    ticket: await sign(env, minted),
  };
}

/** Whether this reader may read older versions: editors and owners, or anyone when the owner allows history. */
export function historyAllowed(allowed: Allowed): boolean {
  return atLeast(allowed.role, "editor") || allowed.marker.allowViewerHistory;
}

export function mayReadVersion(allowed: Allowed, hash: string): boolean {
  return hash === allowed.marker.currentVersion || historyAllowed(allowed);
}

// ---------------------------------------------------------------- responses

function privateHeaders(extra: Record<string, string>): Headers {
  return new Headers({ ...SECURITY_HEADERS, "cache-control": PRIVATE_CACHE, ...extra });
}

/** Counts one call for the signed-in person; the `429` to answer past the limit, else null. */
async function overLimit(binding: RateLimit | undefined, name: RateLimitName, personId: string): Promise<Response | null> {
  if (!binding || (await binding.limit({ key: `person:${personId}` })).success) return null;
  const seconds = RATE_LIMITS[name].period;
  return new Response(JSON.stringify({ error: "rate_limited", retry_after_s: seconds }), {
    status: 429,
    headers: privateHeaders({ "content-type": "application/json", "content-security-policy": DATA_CSP, "retry-after": String(seconds) }),
  });
}

/** The ticket goes to the page's path and its API path; each artifact keeps its own. */
function ticketCookies(headers: Headers, artifactId: string, ticket: string | null, clear: boolean): void {
  if (ticket) {
    headers.append("set-cookie", setCookie(TICKET_COOKIE, ticket, `/a/${artifactId}`, TICKET_TTL_S));
    headers.append("set-cookie", setCookie(TICKET_COOKIE, ticket, `/api/a/${artifactId}`, TICKET_TTL_S));
  } else if (clear) {
    headers.append("set-cookie", clearCookie(TICKET_COOKIE, `/a/${artifactId}`));
    headers.append("set-cookie", clearCookie(TICKET_COOKIE, `/api/a/${artifactId}`));
  }
}

const GENERIC_TITLE = "Bridge Page";

/** The viewer page with boot data. A refused or signed-out reader sees the generic title only. */
async function page(env: PagesEnv, request: Request, url: URL, status: number, title: string, boot: Record<string, unknown>, cookies: (headers: Headers) => void, { csp = viewerCsp(sandboxOrigin(env.SANDBOX_ORIGIN)), card = genericCard(env.PAGES_ORIGIN ?? url.origin) }: { csp?: string; card?: Card } = {}): Promise<Response> {
  const template = await viewerTemplate(env, url.origin);
  const headers = privateHeaders({ "content-type": "text/html; charset=utf-8", "content-security-policy": csp });
  cookies(headers);
  return new Response(request.method === "HEAD" ? null : renderShell(template.html, { title, card, boot }), { status, headers });
}

/**
 * What a signed-out reader, such as a chat app drawing a preview, may be told
 * about an artifact: its card while its public link is on, since anyone may
 * read the page then, and nothing otherwise. The token is never named. Past
 * the limit it is nothing too, so a run through made-up ids learns no more.
 */
async function openMarker(env: PagesEnv, request: Request, artifactId: string): Promise<ArtifactMarker | null> {
  if (!ARTIFACT_ID.test(artifactId)) return null;
  if (env.RL_PUBLIC_MISS && !(await env.RL_PUBLIC_MISS.limit({ key: ipKey(request) })).success) return null;
  const wanted: Marker = { kind: "a", artifactId };
  // A signed-in reader has the full check to fall back on when the cache does not answer; a preview has the primary.
  const marker = (await fetchMarker<ArtifactMarker>(env, wanted)) ?? ((await readMarker(env, wanted)) as ArtifactMarker);
  return marker.publicLink === true ? marker : null;
}

function dataNotFound(cookies: (headers: Headers) => void = () => {}): Response {
  const headers = privateHeaders({ "content-type": "application/json", "content-security-policy": DATA_CSP });
  cookies(headers);
  return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers });
}

/** `/a/:id`, `/a/:id/v/:hash`, `/a/:id/pointer`, `/a/:id/bundle/:hash.json`, `/a/:id/assets/:sha256`. */
export async function privateRoute(request: Request, env: PagesEnv, url: URL, parts: string[]): Promise<Response> {
  const [artifactId = "", kind, file, extra] = parts;
  const isPage = kind === undefined || (kind === "v" && file !== undefined && extra === undefined);
  const session = await readSession(env, request);
  if (kind === "og" && file !== undefined && extra === undefined) {
    const marker = await openMarker(env, request, artifactId);
    if (!marker?.ogImageHash || file !== `${marker.ogImageHash}.png`) return dataNotFound();
    const object = await env.PAGES_BUCKET.get(`artifacts/${artifactId}/og/${file}`);
    if (!object) return dataNotFound();
    const headers = privateHeaders({ "content-type": "image/png", "content-security-policy": ASSET_CSP, "cross-origin-resource-policy": "cross-origin" });
    return new Response(request.method === "HEAD" ? null : object.body, { headers });
  }
  if (!session) {
    if (!isPage) return dataNotFound();
    // Nothing about a private artifact, not even whether it exists.
    const marker = await openMarker(env, request, artifactId);
    const origin = env.PAGES_ORIGIN ?? url.origin;
    const card = marker
      ? {
          title: cardText(marker.title, 120) || "Untitled",
          description: cardText(marker.summary, 200),
          image: marker.ogImageHash ? signedOutOgImage(origin, artifactId, marker.ogImageHash) : fallbackImage(origin),
        }
      : undefined;
    return page(env, request, url, 200, GENERIC_TITLE, { mode: "signed_out", signIn: signInPath(url.pathname) }, () => {}, { card });
  }
  if (!ARTIFACT_ID.test(artifactId) || extra !== undefined) {
    return isPage ? page(env, request, url, 404, GENERIC_TITLE, { mode: "no_access", canRequest: false }, () => {}) : dataNotFound();
  }
  const verdict = await authorize(env, request, session, artifactId);
  if (!verdict.ok) {
    const clear = (headers: Headers) => ticketCookies(headers, artifactId, null, true);
    if (!isPage) return dataNotFound(clear);
    if (verdict.reason === "signed_out") {
      const headers = privateHeaders({ location: signInPath(url.pathname) });
      clear(headers);
      return new Response(null, { status: 302, headers });
    }
    return page(env, request, url, 404, GENERIC_TITLE, { mode: verdict.reason, canRequest: verdict.canRequest, artifactId: verdict.canRequest ? artifactId : null }, clear);
  }
  let allowed: Allowed = verdict;
  // A fresh ticket means the full D1 check ran; the ticket path skips it.
  if (verdict.ticket !== null) recordEvent(env, "private_ticket_mint", { org: verdict.marker.orgId, status: 200 });
  const cookies = (headers: Headers) => ticketCookies(headers, artifactId, allowed.ticket, false);
  /**
   * Whether the reader may have this. A publish moves no epoch, so for up to
   * 30 s the cached marker can still name the version before; a refusal based
   * on it asks the primary once before it stands.
   */
  const settles = async (holds: (reader: Allowed) => boolean | Promise<boolean>): Promise<boolean> => {
    if (await holds(allowed)) return true;
    if (allowed.ticket !== null) return false;
    const fresh = await recheck(env, session, artifactId);
    if (!fresh.ok) return false;
    allowed = fresh;
    return holds(allowed);
  };

  if (isPage) {
    const wanted = kind === "v" ? file : allowed.marker.currentVersion;
    if (!wanted || !CONTENT_HASH.test(wanted) || !(await settles((reader) => mayReadVersion(reader, wanted)))) {
      return page(env, request, url, 404, GENERIC_TITLE, { mode: "no_access", canRequest: false }, cookies);
    }
    const { marker } = allowed;
    recordEvent(env, "private_view", { org: marker.orgId, status: 200 });
    return page(
      env,
      request,
      url,
      200,
      marker.title || "Untitled",
      {
        mode: "private",
        artifactId,
        role: allowed.role,
        title: marker.title,
        currentVersion: marker.currentVersion,
        version: wanted,
        history: historyAllowed(allowed),
        sandboxOrigin: sandboxOrigin(env.SANDBOX_ORIGIN),
        viewerSharedWrites: marker.allowViewerSharedStorage === true,
      },
      cookies,
    );
  }
  if (kind === "pointer" && file === undefined) {
    const headers = privateHeaders({ "content-type": "application/json", "content-security-policy": DATA_CSP });
    cookies(headers);
    const { marker } = allowed;
    const pointer = {
      artifact_id: artifactId,
      mode: "private",
      role: allowed.role,
      title: marker.title,
      summary: marker.summary,
      current_version: marker.currentVersion,
      allow_history: historyAllowed(allowed),
    };
    return new Response(request.method === "HEAD" ? null : JSON.stringify(pointer), { headers });
  }
  if (kind === "bundle" && file !== undefined) {
    const hash = file.endsWith(".json") ? file.slice(0, -5) : "";
    if (!CONTENT_HASH.test(hash) || !(await settles((reader) => mayReadVersion(reader, hash)))) return dataNotFound(cookies);
    const key = `artifacts/${artifactId}/versions/${hash}.json`;
    // A deleted version waits in the GC queue; it is gone for readers at once.
    if (hash !== allowed.marker.currentVersion) {
      const queued = await primary(env).prepare("SELECT 1 AS hit FROM r2_gc_queue WHERE r2_key = ?1").bind(key).first();
      if (queued) return dataNotFound(cookies);
    }
    const object = await env.PAGES_BUCKET.get(key);
    if (!object) return dataNotFound(cookies);
    const headers = privateHeaders({ "content-type": "application/json", "content-security-policy": DATA_CSP });
    cookies(headers);
    return new Response(request.method === "HEAD" ? null : object.body, { headers });
  }
  if (kind === "assets" && file !== undefined && CONTENT_HASH.test(file)) {
    // History readers may see any recorded version's images; everyone else only the current one's.
    const listed = async (reader: Allowed) =>
      historyAllowed(reader) || (reader.marker.currentVersion !== null && (await versionImages(env, artifactId, reader.marker.currentVersion)).has(file));
    if (!(await settles(listed))) return dataNotFound(cookies);
    const asset = await assetOf(env, artifactId, file);
    if (!asset) return dataNotFound(cookies);
    const object = await env.PAGES_BUCKET.get(`owners/${asset.owner_id}/assets/${file}`);
    if (!object) return dataNotFound(cookies);
    // Never kept by the browser either: a sign-out or a revocation reaches images at once.
    const headers = new Headers({
      ...SECURITY_HEADERS,
      "cache-control": PRIVATE_CACHE,
      "content-type": asset.mime,
      "content-security-policy": ASSET_CSP,
      "cross-origin-resource-policy": "same-origin",
    });
    cookies(headers);
    return new Response(request.method === "HEAD" ? null : object.body, { headers });
  }
  return dataNotFound(cookies);
}

// ---------------------------------------------------------------- invites and the API

function acting(env: PagesEnv, session: WebSession): ActingWith {
  return {
    env: { DB: env.DB, WORKOS_API_KEY: env.WORKOS_API_KEY, WORKOS_API_BASE: env.WORKOS_API_BASE },
    caller: { personId: session.personId },
    deviceId: null,
    now: Date.now(),
  };
}

/**
 * `/i/:token`, the invite link A3 hands out. `GET` only asks: a link preview,
 * a prefetch or a mail scanner can open it without using it up. The reader's
 * same-origin `POST` from that page accepts with A3's rules and opens the page.
 * `HEAD` and anything else is refused.
 */
export async function inviteRoute(request: Request, env: PagesEnv, url: URL, token: string | undefined): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: privateHeaders({ allow: "GET, POST" }) });
  }
  if (!token || !INVITE_TOKEN.test(token)) return page(env, request, url, 404, GENERIC_TITLE, { mode: "no_access", canRequest: false }, () => {});
  if (request.method === "POST" && !sameOrigin(env, request, url)) {
    return new Response("Forbidden", { status: 403, headers: privateHeaders({ "content-type": "text/plain; charset=utf-8" }) });
  }
  const session = await readSession(env, request);
  const card = inviteCard(env.PAGES_ORIGIN ?? url.origin);
  if (!session) {
    if (request.method === "POST") return new Response(null, { status: 303, headers: privateHeaders({ location: signInPath(url.pathname) }) });
    // A page and not a redirect: a chat app would show the sign-in provider's preview.
    return page(env, request, url, 200, GENERIC_TITLE, { mode: "signed_out", signIn: signInPath(url.pathname) }, () => {}, { card });
  }
  if (request.method === "GET") return page(env, request, url, 200, GENERIC_TITLE, { mode: "invite" }, () => {}, { csp: INVITE_CSP, card });
  // Each accept asks WorkOS and the primary, so token probes are metered.
  const limited = await overLimit(env.RL_INVITE, "RL_INVITE", session.personId);
  if (limited) return limited;
  try {
    const accepted = await acceptInvite(acting(env, session), token);
    return new Response(null, { status: 303, headers: privateHeaders({ location: `/a/${accepted.artifact_id}` }) });
  } catch (error) {
    if (error instanceof HttpError && error.status !== 404) {
      return new Response("Could not accept the invite. Try again shortly.", { status: error.status, headers: privateHeaders({ "content-type": "text/plain; charset=utf-8" }) });
    }
    if (error instanceof HttpError) return page(env, request, url, 404, GENERIC_TITLE, { mode: "no_access", canRequest: false }, () => {});
    throw error;
  }
}

function apiJson(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: privateHeaders({ "content-type": "application/json", "content-security-policy": DATA_CSP }) });
}

/**
 * `/api/a/:id/*`, the viewer's same-origin API. A write or a WebSocket must
 * come from this site's own pages (`Origin` and `Sec-Fetch-Site`), so no
 * other site can act with the reader's cookies. A8, A9 and A13 add to it.
 */
export async function apiRoute(request: Request, env: PagesEnv, url: URL, parts: string[]): Promise<Response> {
  const [scope, artifactId = "", action, ...rest] = parts;
  const writes = (request.method !== "GET" && request.method !== "HEAD") || request.headers.get("upgrade") !== null;
  if (writes && !sameOrigin(env, request, url)) return apiJson(403, { error: "cross_origin" });
  const session = await readSession(env, request);
  if (!session) return apiJson(401, { error: "signed_out" });
  if (scope !== "a" || !ARTIFACT_ID.test(artifactId)) return apiJson(404, { error: "not_found" });
  if (action === "comments") return commentsRoute(request, env, session, artifactId, rest);
  if (action === "storage") return rest.length > 0 ? apiJson(404, { error: "not_found" }) : storageRoute(request, env, session, artifactId, url);
  if (rest.length > 0) return apiJson(404, { error: "not_found" });
  if (action === "access-requests" && request.method === "POST") {
    const limited = await overLimit(env.RL_INVITE, "RL_INVITE", session.personId);
    if (limited) return limited;
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiJson(400, { error: "bad_request" });
    }
    try {
      return apiJson(202, await requestAccess(acting(env, session), artifactId, body));
    } catch (error) {
      if (error instanceof HttpError) return apiJson(error.status, { error: error.code });
      throw error;
    }
  }
  return apiJson(404, { error: "not_found" });
}


// ---------------------------------------------------------------- comments (A8)

/** Fields only a Bridge app sends: its agent's replies. The web posts as the reader. */
const APP_ONLY_FIELDS = ["actor", "dispatch_id", "claim_token"];

/**
 * `/api/a/:id/comments*`: the signed-in reader's comments at the role the
 * gate gives them, through the same rules as `bridge-cloud`
 * (`page-comments.ts`) and the page's own `PageRoom`.
 */
async function commentsRoute(request: Request, env: PagesEnv, session: WebSession, artifactId: string, rest: string[]): Promise<Response> {
  if (!env.PAGE_ROOM) return apiJson(503, { error: "comments_unavailable" });
  const verdict = await authorize(env, request, session, artifactId);
  if (!verdict.ok) return apiJson(verdict.reason === "signed_out" ? 401 : 404, { error: verdict.reason === "signed_out" ? "signed_out" : "not_found" });
  const answer = (status: number, body: unknown) => {
    const response = apiJson(status, body);
    ticketCookies(response.headers, artifactId, verdict.ticket, false);
    return response;
  };
  try {
    const db = primary(env);
    const row = await db.prepare("SELECT page_id FROM artifacts WHERE id = ?1 AND deleted_at IS NULL").bind(artifactId).first<{ page_id: string | null }>();
    const cloudPage = row?.page_id ? await getCloudPage(db, row.page_id) : null;
    if (!cloudPage) return answer(404, { error: "not_found" });
    const scope: CommentScope = {
      db,
      room: env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(cloudPage.page_id)),
      page: cloudPage,
      artifactId,
      personId: session.personId,
      role: verdict.role,
      facts: await commentFacts(db, cloudPage, artifactId),
    };
    const [id, verb, ...more] = rest;
    if (more.length > 0) return answer(404, { error: "not_found" });
    const method = request.method;
    if (id === undefined) {
      if (method === "GET") return answer(200, await listComments(scope));
      if (method === "POST") {
        const body = await readJson(request, 64 * 1024);
        if (typeof body === "object" && body !== null && APP_ONLY_FIELDS.some((field) => field in body)) return answer(400, { error: "bad_request" });
        const added = await addComment(scope, body, hashClaimToken);
        return answer(added.status, added.body);
      }
      return answer(405, { error: "method_not_allowed" });
    }
    const commentId = parseRowId(id);
    if (verb === undefined && method === "PATCH") return answer(200, await editComment(scope, commentId, await readJson(request, 64 * 1024)));
    if (verb === undefined && method === "DELETE") return answer(200, await deleteComment(scope, commentId));
    if (verb === "resolve" && method === "POST") return answer(200, await resolveThread(scope, commentId, await readJson(request, 64 * 1024)));
    if (verb === "dispatch" && method === "POST") {
      const asked = await requestDispatch(scope, commentId, {});
      return answer(asked.status, asked.body);
    }
    return answer(404, { error: "not_found" });
  } catch (error) {
    if (error instanceof HttpError) return answer(error.status, { error: error.code });
    throw error;
  }
}

// ---------------------------------------------------------------- block storage (A9)

/**
 * `/api/a/:id/storage`: the signed-in reader's block storage at the role the
 * gate gives them, through the same rules as `bridge-cloud`
 * (`page-storage.ts`). Writes already passed the same-origin check.
 */
async function storageRoute(request: Request, env: PagesEnv, session: WebSession, artifactId: string, url: URL): Promise<Response> {
  if (!env.PAGE_ROOM) return apiJson(503, { error: "storage_unavailable" });
  const verdict = await authorize(env, request, session, artifactId);
  if (!verdict.ok) return apiJson(verdict.reason === "signed_out" ? 401 : 404, { error: verdict.reason === "signed_out" ? "signed_out" : "not_found" });
  const reply = (status: number, body: unknown) => {
    const response = apiJson(status, body);
    ticketCookies(response.headers, artifactId, verdict.ticket, false);
    return response;
  };
  try {
    const db = primary(env);
    const row = await db.prepare("SELECT page_id FROM artifacts WHERE id = ?1 AND deleted_at IS NULL").bind(artifactId).first<{ page_id: string | null }>();
    const cloudPage = row?.page_id ? await getCloudPage(db, row.page_id) : null;
    if (!cloudPage) return reply(404, { error: "not_found" });
    const caller: StorageCaller = {
      room: env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(cloudPage.page_id)),
      page: cloudPage,
      personId: session.personId,
      role: verdict.role,
      viewerSharedWrites: verdict.marker.allowViewerSharedStorage === true,
    };
    let done: StorageAnswer;
    if (request.method === "GET") done = await readStorage(caller, url);
    else if (request.method === "PUT") done = await writeStorage(caller, await readJson(request, STORAGE_BODY_BYTES));
    else if (request.method === "DELETE") done = await deleteStorage(caller, url);
    else return reply(405, { error: "method_not_allowed" });
    return reply(done.status, done.body);
  } catch (error) {
    if (error instanceof HttpError) return reply(error.status, { error: error.code });
    throw error;
  }
}
