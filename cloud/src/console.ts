import { parseAllowlist } from "./auth";
import type { Env } from "./env";
import { workosApiBase } from "./workos-base";

export const CONSOLE_ROUTE = "console";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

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

function origins(env: Env): ConsoleOrigins | null {
  const consoleOrigin = originOf(env.ADMIN_ORIGIN);
  const api = originOf(env.API_ORIGIN);
  if (!consoleOrigin || !api || consoleOrigin === api) return null;
  return { console: consoleOrigin, api };
}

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

function assetRequest(request: Request, url: URL): Request {
  if (url.pathname.startsWith("/assets/")) return request;
  const headers = new Headers(request.headers);
  for (const name of CONDITIONAL) headers.delete(name);
  return new Request(request, { headers });
}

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

export function corsOrigin(request: Request, env: Env): string | null {
  const origin = request.headers.get("origin");
  const found = origins(env);
  return origin !== null && found !== null && origin === found.console ? found.console : null;
}

const ALLOWED_HEADERS = "authorization, content-type, x-bridge-device, x-bridge-profile";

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

export function withCors(response: Response, origin: string): Response {
  const out = new Response(response.body, response);
  out.headers.set("access-control-allow-origin", origin);
  out.headers.set("access-control-expose-headers", "content-disposition");
  out.headers.append("vary", "Origin");
  return out;
}
