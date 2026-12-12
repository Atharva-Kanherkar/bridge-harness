import { WorkerEntrypoint } from "cloudflare:workers";
import type { PagesEnv } from "./env";
import { DATA_CSP, SECURITY_HEADERS, logRequest } from "./http";
import { publicRoute } from "./public";
import { validTag, type PurgeResult } from "./purge-queue";

export { PurgeQueue } from "./purge-queue";

/** The route name for logs: never a raw token or id. */
function routeName(parts: string[]): string {
  const [head, , kind] = parts;
  if (head === "p") return kind ? `/p/:token/${kind}` : "/p/:token";
  return `/${head ?? ""}`;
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
      console.log(JSON.stringify({ event: "error", route: routeName(parts), error: error instanceof Error ? error.name : typeof error }));
      response = new Response("Something went wrong", { status: 500, headers: { ...SECURITY_HEADERS, "cache-control": "no-store", "content-security-policy": DATA_CSP } });
    }
    logRequest({ method: request.method, route: routeName(parts), status: response.status, ms: Date.now() - started });
    return response;
  }

  private async route(request: Request, url: URL, parts: string[]): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: { ...SECURITY_HEADERS, allow: "GET, HEAD", "cache-control": "no-store" } });
    }
    if (url.pathname === "/health") return new Response("ok", { headers: { "cache-control": "no-store", ...SECURITY_HEADERS } });
    if (parts[0] === "p") return publicRoute(request, this.env, url, parts.slice(1));
    return new Response("Not found", { status: 404, headers: { ...SECURITY_HEADERS, "cache-control": "no-store", "content-security-policy": DATA_CSP } });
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
