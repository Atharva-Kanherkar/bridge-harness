import { parseAllowlist } from "./auth";
import type { Env } from "./env";
import { workosApiBase } from "./workos-base";

/**
 * The admin console (`admin/`): static files this Worker serves on their own
 * hostname, `ADMIN_ORIGIN`. The console calls the API on `API_ORIGIN` like any
 * other client, so it adds no power of its own; this file only serves it,
 * locks its pages down, and lets its origin, and no other, call the API from a
 * browser.
 */

/** The route template logged for every console request. */
export const CONSOLE_ROUTE = "console";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** An origin from a var: https anywhere, or http on loopback for local runs. */
function originOf(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const secure = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
  if (!secure || url.pathname !== "/" || url.search || url.hash || url.username || url.password) return null;
  return url.origin;
}

interface ConsoleOrigins {
  console: string;
  api: string;
}

/** Both origins, or null when either is missing or they are the same host. */
function origins(env: Env): ConsoleOrigins | null {
  const consoleOrigin = originOf(env.ADMIN_ORIGIN);
  const api = originOf(env.API_ORIGIN);
  if (!consoleOrigin || !api || consoleOrigin === api) return null;
  return { console: consoleOrigin, api };
}

/** Whether this request is for the console's hostname. */
export function isConsoleRequest(url: URL, env: Env): boolean {
  return origins(env)?.console === url.origin;
}

function contentSecurityPolicy(api: string, workos: string): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src ${api} ${workos}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "manifest-src 'self'",
  ].join("; ");
}

/** What the console needs to know, written into each page by the Worker. */
function consoleConfig(env: Env, api: string): string {
  const [clientId = ""] = parseAllowlist(env.WORKOS_CLIENT_IDS);
  return JSON.stringify({ api, client_id: clientId, workos: workosApiBase(env) });
}

function secured(response: Response, url: URL, env: Env, found: ConsoleOrigins): Response {
  const out = new Response(response.body, response);
  const headers = out.headers;
  headers.set("content-security-policy", contentSecurityPolicy(found.api, workosApiBase(env)));
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-frame-options", "DENY");
  headers.set("cross-origin-opener-policy", "same-origin");
  headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
  if (url.protocol === "https:") headers.set("strict-transport-security", "max-age=31536000");
  return out;
}

function isHtml(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").startsWith("text/html");
}

const CONDITIONAL = ["if-none-match", "if-modified-since", "if-match", "if-unmodified-since", "if-range"];

/**
 * The request to look the file up with. Only `/assets/` holds the built,
 * content-hashed files; anything else may be a page, whose bytes depend on the
 * vars as well as the file, so it is never revalidated against the file's own
 * ETag (a 304 would skip the rewrite and keep the old config).
 */
function assetRequest(request: Request, url: URL): Request {
  if (url.pathname.startsWith("/assets/")) return request;
  const headers = new Headers(request.headers);
  for (const name of CONDITIONAL) headers.delete(name);
  return new Request(request, { headers });
}

/**
 * A request on the console's hostname: its files for GET and HEAD, with the
 * single-page fallback, and never the API.
 */
export async function serveConsole(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const found = origins(env);
  if (!found) return new Response("Not found", { status: 404 });
  let response: Response;
  if (request.method !== "GET" && request.method !== "HEAD") {
    response = new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  } else if (url.pathname === "/v1" || url.pathname.startsWith("/v1/") || !env.ASSETS) {
    response = new Response("Not found", { status: 404 });
  } else {
    response = await env.ASSETS.fetch(assetRequest(request, url));
    if (isHtml(response)) {
      const config = consoleConfig(env, found.api);
      response = new HTMLRewriter()
        .on('meta[name="bridge-console"]', {
          element(element) {
            element.setAttribute("content", config);
          },
        })
        .transform(response);
      response = new Response(response.body, response);
      response.headers.delete("etag");
      response.headers.delete("last-modified");
      response.headers.set("cache-control", "no-store");
    }
  }
  return secured(response, url, env, found);
}

/** The console's origin when this request comes from it, else null. */
export function corsOrigin(request: Request, env: Env): string | null {
  const origin = request.headers.get("origin");
  const found = origins(env);
  return origin !== null && found !== null && origin === found.console ? found.console : null;
}

const ALLOWED_HEADERS = "authorization, content-type, x-bridge-device, x-bridge-profile";

/** The answer to the console's preflight for a path these methods serve. */
export function preflight(origin: string, methods: string[]): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": methods.join(", "),
      "access-control-allow-headers": ALLOWED_HEADERS,
      "access-control-max-age": "600",
      vary: "Origin",
    },
  });
}

/** An API response the console's page may read. */
export function withCors(response: Response, origin: string): Response {
  const out = new Response(response.body, response);
  out.headers.set("access-control-allow-origin", origin);
  out.headers.set("access-control-expose-headers", "content-disposition");
  out.headers.append("vary", "Origin");
  return out;
}
