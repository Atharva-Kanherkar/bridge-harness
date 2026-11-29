/**
 * The only log line the Worker writes. Every field is fixed by the code, never
 * copied from a request, so a token, payload, email, name or record id cannot
 * reach a log: `route` is the route template, `code` a constant error code.
 */
export interface RequestLine {
  method: string;
  route: string;
  status: number;
  code?: string;
  /** For a 500 only: the error's constructor name, never its message. */
  error?: string;
  ms: number;
}

export function logRequest(line: RequestLine): void {
  console.log(JSON.stringify({ event: "request", ...line }));
}
