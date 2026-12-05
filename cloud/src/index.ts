import { parseAllowlist, verifyCaller } from "./auth";
import { CONSOLE_ROUTE, corsOrigin, isConsoleRequest, preflight, serveConsole, withCors } from "./console";
import { getDevice, sessionRevoked, touchDevice } from "./directory";
import type { Env } from "./env";
import { purgeExpiredEvidence } from "./evidence-vault";
import { sweepFactory } from "./factory";
import { requeueExpiredLeases } from "./runners";
import { errorResponse, HttpError, notFound, unauthorized } from "./http";
import { logCron, logRequest } from "./log";
import { ROUTES, type Context, type PublicRoute, type Route } from "./routes";
import { parseDeviceHeader } from "./validate";
import { workosApiBase } from "./workos-base";

/** The daily trigger in wrangler.jsonc; the other runs every 15 minutes. */
const DAILY_CRON = "17 3 * * *";

export { CompanionHub } from "./companion-hub";
export { OwnerStore } from "./owner-store";

const deviceRevoked = () => new HttpError(401, "device_revoked");

const KNOWN_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

type Match = { route: Route | PublicRoute; params: string[] } | { allow: string[] } | null;

function match(method: string, pathname: string): Match {
  const allow: string[] = [];
  for (const route of ROUTES) {
    const found = route.pattern.exec(pathname);
    if (!found) continue;
    if (route.method === method) return { route, params: found.slice(1) };
    allow.push(route.method);
  }
  return allow.length > 0 ? { allow } : null;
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
  const caller = await verifyCaller(
    request.headers.get("authorization"),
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
  const device = await getDevice(env.DB, deviceId);
  if (device && device.person_id !== caller.personId) throw unauthorized();
  if (device && device.revoked_at !== null) throw deviceRevoked();
  if (route.device === "registered" && !device) {
    throw new HttpError(403, "device_not_registered");
  }
  if (device) await touchDevice(env.DB, device, caller.sessionId, now);

  const ctx: Context = { request, env, url: new URL(request.url), params, caller, deviceId, device, now };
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

  /**
   * The crons (wrangler.jsonc `triggers`): every 15 minutes, bring back due
   * Factory cards, escalate overdue ones and return expired runner leases to
   * the queue; once a day, also delete evidence
   * past its retention.
   */
  async scheduled(controller, env): Promise<void> {
    let started = Date.now();
    const swept = await sweepFactory(env, controller.scheduledTime);
    const requeued = await requeueExpiredLeases(env, controller.scheduledTime);
    logCron({ job: "factory_sweep", ...swept, requeued, ms: Date.now() - started });
    if (controller.cron === DAILY_CRON) {
      started = Date.now();
      const deleted = await purgeExpiredEvidence(env, controller.scheduledTime);
      logCron({ job: "evidence_purge", deleted, ms: Date.now() - started });
    }
  },
} satisfies ExportedHandler<Env>;
