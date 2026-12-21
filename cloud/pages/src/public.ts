import { recordEvent } from "../../src/artifact-events";
import { tokenHash } from "../../src/artifact-tokens";
import { CONTENT_HASH, PUBLIC_TOKEN } from "../../src/artifact-ids";
import { parsePolicy } from "../../src/directory";
import { linkCounts } from "../../src/page-access";
import { publicPolicy } from "../../src/policy";
import type { PagesEnv } from "./env";
import { cardText, fallbackImage, ogImage, renderShell, viewerTemplate } from "./html";
import { reportPage } from "./report";
import { ASSET_CSP, DATA_CSP, EMBED_CSP, PUBLIC_CACHE, SECURITY_HEADERS, publicNotFound, sandboxOrigin, viewerCsp } from "./http";

/**
 * Public links (`/p/<token>`), served from the Workers Cache. Every answer is
 * the same for every reader: cookies and credentials are ignored and never
 * set, so the edge can share it. A link that does not open (bad, off,
 * unpublished, taken down, or refused by the organization's policy) answers
 * one uniform 404.
 */

interface PublicArtifact {
  id: string;
  owner_id: string;
  published_title: string;
  published_summary: string;
  current_version: string | null;
  og_image_hash: string | null;
  last_published_at: string | null;
  g_org: string | null;
  tag_hash: string;
}

/** The primary, never a replica: a lagging read could refill the cache with revoked content. */
function primary(env: PagesEnv): D1Database {
  const db = env.DB as D1Database & { withSession?: (constraint: string) => unknown };
  return (db.withSession ? db.withSession("first-primary") : db) as D1Database;
}

export async function openLink(env: PagesEnv, token: string): Promise<PublicArtifact | null> {
  if (!PUBLIC_TOKEN.test(token)) return null;
  const hash = await tokenHash(token);
  const row = await primary(env)
    .prepare(
      `SELECT a.id, a.owner_id, a.published_title, a.published_summary, a.current_version, a.og_image_hash, a.last_published_at,
              a.takedown_at, a.public_link_role, coalesce(ow.org_id, a.org_id) AS g_org, org.policy AS g_policy
       FROM artifacts a LEFT JOIN owners ow ON ow.id = a.owner_id
       LEFT JOIN organizations org ON org.id = coalesce(ow.org_id, a.org_id)
       WHERE a.public_token_hash = ?1 AND a.deleted_at IS NULL`,
    )
    .bind(hash)
    .first<Omit<PublicArtifact, "tag_hash"> & { takedown_at: string | null; public_link_role: string | null; g_policy: string | null }>();
  if (!row || row.takedown_at !== null || row.public_link_role !== "viewer" || row.current_version === null) return null;
  if (row.g_org !== null && !linkCounts(publicPolicy(parsePolicy(row.g_policy)))) return null;
  return { ...row, tag_hash: hash.slice(0, 16) };
}

function cacheHeaders(artifact: PublicArtifact, etag: string): Record<string, string> {
  return {
    ...SECURITY_HEADERS,
    "cache-control": PUBLIC_CACHE,
    "cache-tag": `a:${artifact.id},pt:${artifact.tag_hash},org:${artifact.g_org ?? "personal"}`,
    etag: `"${etag}"`,
  };
}

/** `If-None-Match` matched: a 304 that keeps the tags, so a purge still reaches it. */
function notModified(request: Request, headers: Record<string, string>): Response | null {
  const wanted = request.headers.get("if-none-match");
  if (!wanted) return null;
  const tags = wanted.split(",").map((tag) => tag.trim().replace(/^W\//, ""));
  return tags.includes(headers.etag ?? "") || tags.includes("*") ? new Response(null, { status: 304, headers }) : null;
}

export async function publicRoute(request: Request, env: PagesEnv, url: URL, parts: string[]): Promise<Response> {
  // Junk query strings would split the cache (spike R2): one hop to the bare path.
  if (url.search !== "") {
    return new Response(null, { status: 301, headers: { location: url.pathname, "cache-control": "public, max-age=0, s-maxage=300", ...SECURITY_HEADERS } });
  }
  const [token, kind, file, extra] = parts;
  if (extra !== undefined || token === undefined) return publicNotFound();
  if (kind === "report" && file === undefined) return reportPage(request, env, url, token);
  const artifact = await openLink(env, token);
  if (!artifact || artifact.current_version === null) return publicNotFound();
  const version = artifact.current_version;

  // The embed (A10) is the same page for another site's iframe: framable by
  // anyone, no referrer, and the public link's tags, so a reset or unpublish
  // drops it from the cache like the page itself.
  const embed = kind === "embed" && file === undefined;
  if (kind === undefined || embed) {
    // The page names the viewer build's script files, so its ETag changes with the build.
    const template = await viewerTemplate(env, url.origin);
    // No interactive blocks in an embed: the sandbox relay may be framed by
    // this host only, and CSP checks every ancestor, so they show their notice.
    const sandbox = embed ? null : sandboxOrigin(env.SANDBOX_ORIGIN);
    // The card names the preview image, so a new image is a new ETag too.
    const base = cacheHeaders(artifact, `${embed ? "e" : "p"}-${version}-${template.build}-${artifact.og_image_hash?.slice(0, 16) ?? "og0"}`);
    const headers: Record<string, string> = { ...base, "content-type": "text/html; charset=utf-8", "content-security-policy": viewerCsp(sandbox, embed ? EMBED_CSP : undefined) };
    if (embed) {
      delete headers["x-frame-options"];
      headers["referrer-policy"] = "no-referrer";
    }
    const same = notModified(request, headers);
    if (same) return same;
    const origin = env.PAGES_ORIGIN ?? url.origin;
    const html = renderShell(template.html, {
      title: cardText(artifact.published_title, 200) || "Untitled",
      card: { title: cardText(artifact.published_title, 120) || "Untitled", description: cardText(artifact.published_summary, 200), image: artifact.og_image_hash ? ogImage(origin, token, artifact.og_image_hash) : fallbackImage(origin) },
      boot: { mode: "public", title: artifact.published_title, currentVersion: version, sandboxOrigin: sandbox, ...(embed ? { embed: true } : {}) },
    });
    // This code ran, so the cache missed (a cached page never reaches it).
    recordEvent(env, "public_cache_miss", { owner: artifact.owner_id, org: artifact.g_org, status: 200, bytesOut: html.length });
    return new Response(request.method === "HEAD" ? null : html, { headers });
  }
  if (kind === "pointer" && file === undefined) {
    // Fresh every time: the viewer reads it to find a version published after
    // its cached page (an image the new version dropped fails to load).
    const headers = { ...SECURITY_HEADERS, "cache-control": "no-store", "content-type": "application/json", "content-security-policy": DATA_CSP };
    const pointer = {
      artifact_id: null,
      mode: "public",
      role: "viewer",
      title: artifact.published_title,
      summary: artifact.published_summary,
      current_version: version,
      og_image_hash: artifact.og_image_hash,
      last_published_at: artifact.last_published_at,
    };
    return new Response(request.method === "HEAD" ? null : JSON.stringify(pointer), { headers });
  }
  if (kind === "bundle" && file !== undefined) {
    // Public links serve the current version only. A cached shell can name the
    // version before a publish (a crawler may have cached it alone), so any
    // other version points to the current one rather than failing the page.
    // Never cached: a kept V1 -> V2 redirect plus a restore of V1 would loop.
    if (file !== `${version}.json`) {
      if (!/^[0-9a-f]{64}\.json$/.test(file)) return publicNotFound();
      return new Response(null, { status: 302, headers: { ...SECURITY_HEADERS, "cache-control": "no-store", location: `/p/${token}/bundle/${version}.json` } });
    }
    const headers = { ...cacheHeaders(artifact, version), "content-type": "application/json", "content-security-policy": DATA_CSP };
    const same = notModified(request, headers);
    if (same) return same;
    const object = await env.PAGES_BUCKET.get(`artifacts/${artifact.id}/versions/${version}.json`);
    if (!object) return publicNotFound();
    return new Response(request.method === "HEAD" ? null : object.body, { headers });
  }
  if (kind === "og" && file !== undefined) {
    // The link card's image (A10): only the one the row names, readable by
    // the unfurl proxies of Slack, X and iMessage on any origin.
    if (artifact.og_image_hash === null || file !== `${artifact.og_image_hash}.png`) return publicNotFound();
    const headers = {
      ...cacheHeaders(artifact, `og-${artifact.og_image_hash}`),
      "content-type": "image/png",
      "content-security-policy": ASSET_CSP,
      "cross-origin-resource-policy": "cross-origin",
      "referrer-policy": "no-referrer",
    };
    const same = notModified(request, headers);
    if (same) return same;
    const object = await env.PAGES_BUCKET.get(`artifacts/${artifact.id}/og/${artifact.og_image_hash}.png`);
    if (!object) return publicNotFound();
    return new Response(request.method === "HEAD" ? null : object.body, { headers });
  }
  if (kind === "assets" && file !== undefined && CONTENT_HASH.test(file)) {
    // Only the current version's images: one another version lists (an
    // unpublished draft, or an image the page has since dropped) stays private.
    if (!(await versionImages(env, artifact.id, version)).has(file)) return publicNotFound();
    const asset = await assetOf(env, artifact.id, file);
    if (!asset) return publicNotFound();
    const headers = {
      ...cacheHeaders(artifact, file),
      "content-type": asset.mime,
      "content-security-policy": ASSET_CSP,
      "cross-origin-resource-policy": "same-origin",
    };
    const same = notModified(request, headers);
    if (same) return same;
    const object = await env.PAGES_BUCKET.get(`owners/${asset.owner_id}/assets/${file}`);
    if (!object) return publicNotFound();
    return new Response(request.method === "HEAD" ? null : object.body, { headers });
  }
  return publicNotFound();
}

/**
 * An image the artifact itself lists. An owner's other uploads are never
 * readable through it, nor one still uploading.
 */
export async function assetOf(env: PagesEnv, artifactId: string, sha256: string): Promise<{ owner_id: string; mime: string } | null> {
  return primary(env)
    .prepare(
      `SELECT aa.owner_id, oa.mime FROM artifact_assets aa
       JOIN owner_assets oa ON oa.owner_id = aa.owner_id AND oa.sha256 = aa.sha256
       WHERE aa.artifact_id = ?1 AND aa.sha256 = ?2 AND oa.status = 'committed'`,
    )
    .bind(artifactId, sha256)
    .first<{ owner_id: string; mime: string }>();
}

const IMAGE_LISTS_KEPT = 256;
const imageLists = new Map<string, Set<string>>();

/**
 * The images one version's bundle lists. A version's bytes never change, so
 * the list is kept per isolate (the newest few hundred). A missing or
 * unreadable bundle lists nothing.
 */
export async function versionImages(env: PagesEnv, artifactId: string, version: string): Promise<Set<string>> {
  const key = `${artifactId}/${version}`;
  const kept = imageLists.get(key);
  if (kept) return kept;
  const object = await env.PAGES_BUCKET.get(`artifacts/${artifactId}/versions/${version}.json`);
  if (!object) return new Set();
  const images = new Set<string>();
  try {
    const listed = (JSON.parse(await object.text()) as { images?: unknown }).images;
    if (Array.isArray(listed)) {
      for (const image of listed) {
        const sha = (image as { sha256?: unknown } | null)?.sha256;
        if (typeof sha === "string" && CONTENT_HASH.test(sha)) images.add(sha);
      }
    }
  } catch {
    return images;
  }
  if (imageLists.size >= IMAGE_LISTS_KEPT) imageLists.delete(imageLists.keys().next().value ?? "");
  imageLists.set(key, images);
  return images;
}
