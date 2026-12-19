import { WorkerEntrypoint } from "cloudflare:workers";
import type { PagesEnv } from "./env";
import { DATA_CSP, SECURITY_HEADERS, logRequest } from "./http";
import { authRoute } from "./auth";
import { apiRoute, inviteRoute, markerResponse, privateRoute } from "./private";
import { publicRoute } from "./public";
import { submitReport } from "./report";
import { validTag, type PurgeResult } from "./purge-queue";
import { HttpError } from "../../src/http";
import { ipKey, RATE_LIMITS, type RateLimitName } from "../../src/rate-limit";

export { PurgeQueue } from "./purge-queue";

/** `429 rate_limited`, never cached. */
function tooMany(name: RateLimitName): Response {
  const seconds = RATE_LIMITS[name].period;
  return new Response(JSON.stringify({ error: "rate_limited", retry_after_s: seconds }), {
    status: 429,
    headers: { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "retry-after": String(seconds), "content-security-policy": DATA_CSP },
  });
}

/** Whether this address is past the edge limit `name` (A12). Only runs when the cache missed. */
async function over(binding: RateLimit | undefined, request: Request): Promise<boolean> {
  if (!binding) return false;
  return !(await binding.limit({ key: ipKey(request) })).success;
}

function notFound(): Response {
  return new Response("Not found", { status: 404, headers: { ...SECURITY_HEADERS, "cache-control": "no-store", "content-security-policy": DATA_CSP } });
}

/** A path word safe to log: lowercase letters only. */
function word(value: string | undefined): string {
  return value && /^[a-z]{1,16}$/.test(value) ? value : "x";
}

/** The route name for logs: never a raw token or id. */
function routeName(parts: string[]): string {
  const [head, second, kind] = parts;
  if (head === "p") return kind ? `/p/:token/${word(kind)}` : "/p/:token";
  if (head === "a") return kind ? `/a/:id/${word(kind)}` : "/a/:id";
  if (head === "i") return "/i/:token";
  if (head === "api") return parts[3] ? `/api/:id/${word(parts[3].replace(/-/g, ""))}` : "/api/:id";
  if (head === "auth" || head === "m") return second ? `/${head}/${word(second)}` : `/${head}`;
  return `/${word(head)}`;
}

/**
 * `bridge-pages`: the web viewer's dynamic routes (`docs/artifacts.md`, A4).
 * The viewer's static files are served by `bridge-viewer` on `/assets/*` with
 * caching off; this Worker runs with Workers Cache on.
 */
export class PublicPages extends WorkerEntrypoint<PagesEnv> {
  override async fetch(request: Request): Promise<Response> {
    const started = Date.now();
    const url = new URL(request.url);
    const parts = url.pathname.split("/").slice(1);
    let response: Response;
    try {
      response = await this.route(request, url, parts);
    } catch (error) {
      if (error instanceof HttpError && error.code === "rate_limited") {
        response = tooMany("RL_TOKEN_MINT");
      } else {
        console.log(JSON.stringify({ event: "error", route: routeName(parts), error: error instanceof Error ? error.name : typeof error }));
        response = new Response("Something went wrong", { status: 500, headers: { ...SECURITY_HEADERS, "cache-control": "no-store", "content-security-policy": DATA_CSP } });
      }
    }
    logRequest({ method: request.method, route: routeName(parts), status: response.status, ms: Date.now() - started });
    return response;
  }

  private async route(request: Request, url: URL, parts: string[]): Promise<Response> {
    const [head] = parts;
    // Markers answer only this Worker's own binding, whose props mark it internal.
    if (head === "m") {
      const internal = (this.ctx as unknown as { props?: { internal?: boolean } }).props?.internal === true;
      return internal && request.method === "GET" ? markerResponse(this.env, parts.slice(1)) : notFound();
    }
    if (head === "auth") {
      // Only sign-in reaches WorkOS; signing out is never refused.
      const signIn = parts[1] === "start" || parts[1] === "callback";
      if (signIn && (await over(this.env.RL_AUTH, request))) return tooMany("RL_AUTH");
      return authRoute(request, this.env, url, parts[1]);
    }
    if (head === "api") return apiRoute(request, this.env, url, parts.slice(1));
    // An invite is accepted by POST only, so it takes its own methods.
    if (head === "i") return parts.length === 2 ? inviteRoute(request, this.env, url, parts[1]) : notFound();
    // A report is the one write under /p/: it never touches the cache.
    if (head === "p" && parts.length === 3 && parts[2] === "report" && request.method === "POST") {
      if (await over(this.env.RL_PUBLIC_MISS, request)) return tooMany("RL_PUBLIC_MISS");
      return submitReport(request, this.env, url, parts[1] ?? "");
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: { ...SECURITY_HEADERS, allow: "GET, HEAD", "cache-control": "no-store" } });
    }
    if (url.pathname === "/health") return new Response("ok", { headers: { "cache-control": "no-store", ...SECURITY_HEADERS } });
    if (head === "p") {
      // A cached public page never reaches this line, so this only meters
      // misses: token sprays and 404 probes, not readers of a popular page.
      if (await over(this.env.RL_PUBLIC_MISS, request)) return tooMany("RL_PUBLIC_MISS");
      return publicRoute(request, this.env, url, parts.slice(1));
    }
    if (head === "a") return privateRoute(request, this.env, url, parts.slice(1));
    return notFound();
  }

  /** `bridge-cloud` calls this (`PAGES_PURGE`) when access is cut. */
  async enqueueTags(tags: string[]): Promise<void> {
    const clean = tags.filter((tag) => typeof tag === "string" && validTag(tag));
    if (clean.length === 0) return;
    await this.env.PURGE_QUEUE.get(this.env.PURGE_QUEUE.idFromName("global")).enqueue(clean);
  }

  /** The queue's flush: the purge must run in this entrypoint to reach its cache. */
  async purgeNow(tags: string[]): Promise<PurgeResult> {
    const cache = this.ctx.cache;
    if (!cache) {
      console.log(JSON.stringify({ event: "purge_skipped", reason: "no_cache", tags: tags.length }));
      return { success: true, errors: [] };
    }
    return cache.purge({ tags });
  }
}

export default PublicPages;
