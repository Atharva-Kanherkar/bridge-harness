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
