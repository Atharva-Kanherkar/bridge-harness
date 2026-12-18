import type { Env } from "./env";

export const WORKOS_API = "https://api.workos.com";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function workosApiBase(env: Pick<Env, "WORKOS_API_BASE">): string {
  const raw = env.WORKOS_API_BASE?.trim();
  if (!raw) return WORKOS_API;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return WORKOS_API;
  }
  if (url.protocol !== "http:" || !LOOPBACK.has(url.hostname)) return WORKOS_API;
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) return WORKOS_API;
  return url.origin;
}
