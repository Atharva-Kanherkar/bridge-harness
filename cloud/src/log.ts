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

/** A scheduled job's one line: its fixed name, a count, the duration. */
export type CronLine =
  | { job: "evidence_purge"; deleted: number; ms: number }
  | { job: "factory_sweep"; resurfaced: number; escalated: number; requeued: number; ms: number };

export function logCron(line: CronLine): void {
  console.log(JSON.stringify({ event: "cron", ...line }));
}
