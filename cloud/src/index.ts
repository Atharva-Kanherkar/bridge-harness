import { runArtifactGc } from "./gc";
import { parseAllowlist, verifyCaller } from "./auth";
import { CONSOLE_ROUTE, corsOrigin, isConsoleRequest, preflight, serveConsole, withCors } from "./console";
import { agentStampOf, getDevice, sessionRevoked, touchDevice } from "./directory";
import type { Env } from "./env";
import { errorResponse, HttpError, notFound, OVERLOADED_RETRY_S, overloaded, unauthorized } from "./http";
import { logRequest } from "./log";
import { isPageToken, requirePageTokenLive, scopeFor, verifyPageToken } from "./page-tokens";
import { ROUTES, type Context, type PublicRoute, type Route } from "./routes";
import { wakeTelemetryStores } from "./telemetry-cron";
import { parseDeviceHeader } from "./validate";
import { workosApiBase } from "./workos-base";
import { rateLimit } from "./rate-limit";
import { countThemes } from "./theme-lists";
import { sweepThemePictures } from "./theme-pictures";

export { CloudAccess } from "./cloud-access";
export { CompanionHub } from "./companion-hub";
export { OrgTelemetry } from "./org-telemetry";
export { OwnerCatalog } from "./owner-catalog";
export { OwnerStore } from "./owner-store";
export { PageRoom } from "./page-room";

const deviceRevoked = () => new HttpError(401, "device_revoked");

const KNOWN_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

type Match = { route: Route | PublicRoute; params: string[] } | { allow: string[] } | null;

function match(method: string, pathname: string): Match {
  const allow: string[] = [];
  for (const route of ROUTES) {
    const found = route.pattern.exec(pathname);
    if (!found) continue;
    if (route.method === method) return { route, params: found.slice(1) };
    if ("hidden" in route && route.hidden) continue;
    allow.push(route.method);
  }
  return allow.length > 0 ? { allow } : null;
}

/** The route's edge rate limit, after the caller is known (A12). */
async function limitRoute(route: Route, ctx: Context): Promise<void> {
  if (!route.limit) return;
  // Route-table limits key only on the caller; a limit on a resource the
  // caller names runs in its handler, after access is checked.
  await rateLimit(ctx.env[route.limit.name], route.limit.name, `person:${ctx.caller.personId}`);
}

/**
 * Every request: route, then the token (401 before any read or write), then
 * the device header, then the handler. A phone route checks its own pairing
 * code or credential instead (`companion.ts`). Access to an owner is decided by the
 * handler against the directory, never by anything the client asserts.
 */
async function handle(request: Request, env: Env, route: Route | PublicRoute, params: string[], now: number) {
  if ("public" in route) {
    return route.handle({ request, env, url: new URL(request.url), params, now });
  }
  const authorization = request.headers.get("authorization");
  const bearer = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  // A page token (A6) is its own branch: only the routes that take one, only
  // for its own page, and no device header. Anything else answers 401.
  if (isPageToken(bearer)) {
    if (!route.pageToken) throw unauthorized();
    const token = await verifyPageToken(env, bearer, now);
    if (!token) throw unauthorized();
    await requirePageTokenLive(env, token, params[0] ?? "", scopeFor(route.name));
    const caller = { personId: token.minted_by, sessionId: `ptok:${token.jti}`, clientId: "page_tok" };
    const agent = agentStampOf(request);
    const ctx: Context = { request, env, url: new URL(request.url), params, caller, deviceId: token.jti, device: null, now, pageToken: token, agent };
    await limitRoute(route, ctx);
    return route.handle(ctx);
  }
  const caller = await verifyCaller(
    authorization,
    parseAllowlist(env.WORKOS_CLIENT_IDS),
    now,
    workosApiBase(env),
  );
  if (!caller) throw unauthorized();
  // The caller's own device or session was revoked: say so, so the app can
  // tell the person why it stopped syncing. Someone else's device id is
  // only ever `unauthorized`.
  if (await sessionRevoked(env.DB, caller.sessionId)) throw deviceRevoked();

  const deviceId = parseDeviceHeader(request.headers.get("x-bridge-device"));
  const agent = agentStampOf(request);
  const device = await getDevice(env.DB, deviceId);
  if (device && device.person_id !== caller.personId) throw unauthorized();
  if (device && device.revoked_at !== null) throw deviceRevoked();
  if (route.device === "registered" && !device) {
    throw new HttpError(403, "device_not_registered");
  }
  if (device) await touchDevice(env.DB, device, caller.sessionId, now);

  const ctx: Context = { request, env, url: new URL(request.url), params, caller, deviceId, device, now, agent };
  await limitRoute(route, ctx);
  return route.handle(ctx);
}

/** The WorkOS-authenticated routes on this path: the ones a browser may call. */
function browserRoutes(pathname: string): Route[] {
  return ROUTES.filter((route): route is Route => !("public" in route) && route.pattern.test(pathname));
}

export default {
  async fetch(request, env): Promise<Response> {
    const started = Date.now();
    const url = new URL(request.url);
    const method = KNOWN_METHODS.has(request.method) ? request.method : "OTHER";
    if (isConsoleRequest(url, env)) {
      const response = await serveConsole(request, env);
      logRequest({ method, route: CONSOLE_ROUTE, status: response.status, ms: Date.now() - started });
      return response;
    }
    const { pathname } = url;
    // The console's origin, and only it, may call the authenticated API from a
    // browser. Phone routes and webhooks never answer a browser.
    const cors = corsOrigin(request, env);
    const allowed = cors ? browserRoutes(pathname) : [];
    if (cors && allowed.length > 0 && request.method === "OPTIONS" && request.headers.has("access-control-request-method")) {
      const response = preflight(cors, [...new Set(allowed.map((route) => route.method))]);
      logRequest({ method, route: allowed[0]?.name ?? "unmatched", status: response.status, ms: Date.now() - started });
      return response;
    }
    const found = match(request.method, pathname);
    const routeName = found && "route" in found ? found.route.name : "unmatched";
    let response: Response;
    let code: string | undefined;
    let errorName: string | undefined;
    try {
      if (!found) throw notFound();
      if (!("route" in found)) {
        throw new HttpError(405, "method_not_allowed");
      }
      response = await handle(request, env, found.route, found.params, started);
    } catch (error) {
      if (error instanceof HttpError) {
        code = error.code;
        const allow = found && "allow" in found ? { allow: found.allow.join(", ") } : undefined;
        response = errorResponse(error, allow);
      } else if (overloaded(error)) {
        code = "busy";
        response = errorResponse(new HttpError(503, "busy", undefined, { "retry-after": String(OVERLOADED_RETRY_S) }));
      } else {
        code = "internal";
        errorName = error instanceof Error ? error.constructor.name : typeof error;
        response = errorResponse(new HttpError(500, "internal"));
      }
    }
    if (cors && allowed.length > 0) response = withCors(response, cors);
    logRequest({
      method,
      route: routeName,
      status: response.status,
      ...(code ? { code } : {}),
      ...(errorName ? { error: errorName } : {}),
      ms: Date.now() - started,
    });
    return response;
  },

  /** The hourly cron: wake this hour's organizations' telemetry stores (#1436), collect artifacts (A11), count the themes people added, and take away the pictures no theme uses. */
  async scheduled(controller, env, ctx): Promise<void> {
    ctx.waitUntil(wakeTelemetryStores(env, controller.scheduledTime));
    ctx.waitUntil(runArtifactGc(env, controller.scheduledTime));
    ctx.waitUntil(countThemes(env, controller.scheduledTime));
    ctx.waitUntil(sweepThemePictures(env, controller.scheduledTime));
  },
} satisfies ExportedHandler<Env>;
