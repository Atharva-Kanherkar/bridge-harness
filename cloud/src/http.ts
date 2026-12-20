/** A request the API refuses on purpose. `code` is the stable, loggable reason. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    /** Names a field or rule for the client. Never a client-supplied value. */
    readonly detail?: string,
    /** Headers the answer carries, such as `retry-after`. */
    readonly headers?: Record<string, string>,
    /** More fields for the body, such as a quota's numbers. Never client input. */
    readonly extra?: Record<string, string | number>,
  ) {
    super(code);
  }
}

export const unauthorized = () => new HttpError(401, "unauthorized");
export const notFound = () => new HttpError(404, "not_found");
export const badRequest = (detail: string) => new HttpError(400, "bad_request", detail);

/** How long a caller waits after Cloudflare turned a call to a Durable Object or D1 away for load. */
export const OVERLOADED_RETRY_S = 5;

/**
 * Cloudflare's errors when a Durable Object's queue is too long or a D1
 * database has done too much in its 10-second window: the call did not run,
 * so the same request may go again after a wait.
 */
export function overloaded(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return Reflect.get(error, "overloaded") === true || error.message.includes("Durable Object is overloaded") || error.message.includes("D1 DB is overloaded");
}

export const telemetryBusy = (retryAfterS: number) => new HttpError(503, "telemetry_busy", undefined, { "retry-after": String(retryAfterS) });

const BASE_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

/** A JSON response. Pass `raw` to send JSON text that is already serialized. */
export function json(
  status: number,
  body: unknown,
  raw?: string,
  headers?: Record<string, string>,
): Response {
  return new Response(raw ?? JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, ...headers },
  });
}

export function errorResponse(error: HttpError, headers?: Record<string, string>): Response {
  const body: Record<string, string | number> = { ...error.extra, error: error.code };
  if (error.detail) body.detail = error.detail;
  return json(error.status, body, undefined, { ...error.headers, ...headers });
}
