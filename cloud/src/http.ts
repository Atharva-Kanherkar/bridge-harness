export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail?: string,
    readonly headers?: Record<string, string>,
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
  const body: Record<string, string> = { error: error.code };
  if (error.detail) body.detail = error.detail;
  return json(error.status, body, undefined, { ...error.headers, ...headers });
}
