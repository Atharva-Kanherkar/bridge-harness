import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, expect } from "vitest";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

/**
 * Every console line a test file causes, checked when it ends: fixed keys and
 * a route template only, so no line can carry a token, cookie or id.
 */
const captured: string[] = [];
for (const method of ["log", "info", "warn", "error", "debug"] as const) {
  console[method] = (...args: unknown[]) => {
    captured.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  };
}

const KEYS = new Set(["event", "method", "route", "status", "ms", "error", "reason", "tags", "codes"]);

afterAll(() => {
  for (const line of captured) {
    expect(line, line).not.toMatch(/pub_[A-Za-z0-9_-]{20,}|ainv_[A-Za-z0-9_-]{20,}|art_[A-Za-z0-9]{24}|bridge_(web_session|at)=/);
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(Object.keys(parsed).every((key) => KEYS.has(key)), line).toBe(true);
    if ("route" in parsed) expect(String(parsed.route), line).toMatch(/^\/[a-z]*(\/:token(\/[a-z]+)?|\/:id(\/[a-z]+)?|\/[a-z]+)?$/);
  }
});
