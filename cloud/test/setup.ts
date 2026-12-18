import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, expect } from "vitest";
import { CONSOLE_ROUTE } from "../src/console";
import { ROUTES } from "../src/routes";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

const captured: string[] = [];
for (const method of ["log", "info", "warn", "error", "debug"] as const) {
  console[method] = (...args: unknown[]) => {
    captured.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  };
}

const ROUTE_NAMES = new Set([...ROUTES.map((route) => route.name), "unmatched", CONSOLE_ROUTE]);
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "OTHER"]);
const KEYS = new Set(["event", "method", "route", "status", "code", "error", "ms"]);
const STORE_JOB_CODES: Record<string, string[]> = {
  decisions: ["run_failed"],
  org_store: ["audit_failed"],
  retention: ["policy_unavailable", "bodies_failed", "run_failed"],
  erase: ["bodies_failed"],
  person_delete: ["bodies_failed", "run_failed"],
  telemetry_wake: ["wake_failed"],
  live: ["recheck_failed"],
};

afterAll(() => {
  for (const line of captured) {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed.event === "page_room") {
      expect(Object.keys(parsed).toSorted(), line).toEqual(["code", "event", "failures"]);
      expect(parsed.code, line).toMatch(/^[a-z_]+$/);
      continue;
    }
    const jobCodes = STORE_JOB_CODES[String(parsed.event)];
    if (jobCodes) {
      expect(Object.keys(parsed).toSorted(), line).toEqual(["code", "event"]);
      expect(jobCodes, line).toContain(parsed.code);
      continue;
    }
    expect(Object.keys(parsed).every((key) => KEYS.has(key)), line).toBe(true);
    expect(parsed.event, line).toBe("request");
    expect(METHODS.has(String(parsed.method)), line).toBe(true);
    expect(ROUTE_NAMES.has(String(parsed.route)), line).toBe(true);
    expect(Number.isInteger(parsed.status), line).toBe(true);
    expect(typeof parsed.ms, line).toBe("number");
    if ("code" in parsed) expect(parsed.code, line).toMatch(/^[a-z_]+$/);
    if ("error" in parsed) expect(parsed.error, line).toMatch(/^[A-Za-z]+$/);
  }
});
