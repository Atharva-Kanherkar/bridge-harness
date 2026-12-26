import { HttpError } from "./http";

/**
 * Edge rate limits (A12). Workers Rate Limiting counts per Cloudflare
 * location and only in 10 or 60 second windows, so these are a cheap shield
 * against floods, never an exact cap: quotas live in D1 `owner_usage`, and the
 * hourly agent caps in `PageRoom`. API buckets key on the signed-in person,
 * owner or artifact, never an IP a whole office shares; the public list of
 * themes has nobody signed in to key on.
 *
 * Staging and production declare these numbers in their wrangler config; the
 * local and test config raises them so suites that publish in bulk are not
 * throttled. `cloud/test/rate-limit.test.ts` keeps the two in step.
 */
export const RATE_LIMITS = {
  /** `assets:presign`, per owner. */
  RL_PRESIGN: { limit: 60, period: 60 },
  /** Version publish, per artifact. */
  RL_PUBLISH: { limit: 10, period: 60 },
  /** Invites and access requests, per person. */
  RL_INVITE: { limit: 20, period: 60 },
  /** Page token mint, per person. */
  RL_TOKEN_MINT: { limit: 30, period: 60 },
  /** The public list of themes, which needs no account, per IP. */
  RL_THEMES: { limit: 120, period: 60 },
  /** bridge-pages `/auth/*`, per IP. */
  RL_AUTH: { limit: 30, period: 60 },
  /** bridge-pages `/p/*` when the cache missed, per IP. */
  RL_PUBLIC_MISS: { limit: 120, period: 60 },
  /** bridge-pages abuse reports, per IP and artifact. */
  RL_REPORT: { limit: 5, period: 60 },
} as const satisfies Record<string, { limit: number; period: 10 | 60 }>;

export type RateLimitName = keyof typeof RATE_LIMITS;

/** `429 rate_limited` with `Retry-After` and `retry_after_s`. */
export function rateLimited(name: RateLimitName): HttpError {
  const seconds = RATE_LIMITS[name].period;
  return new HttpError(429, "rate_limited", undefined, { "retry-after": String(seconds) }, { retry_after_s: seconds });
}

/** Counts one call against `key`; throws `rate_limited` past the limit. A missing binding never limits. */
export async function rateLimit(binding: RateLimit | undefined, name: RateLimitName, key: string): Promise<void> {
  if (!binding) return;
  const { success } = await binding.limit({ key });
  if (!success) throw rateLimited(name);
}

/** The caller's address as a bucket: IPv4 whole, IPv6 by its /64. */
export function ipKey(request: Request): string {
  const ip = request.headers.get("cf-connecting-ip") ?? "";
  if (!ip.includes(":")) return `ip:${ip || "none"}`;
  // Expand `::` against eight groups first: it may sit inside the prefix.
  const [head = "", tail] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail === undefined ? [] : tail ? tail.split(":") : [];
  const fill = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  const full = [...left, ...Array.from({ length: fill }, () => "0"), ...right];
  return `ip6:${full
    .slice(0, 4)
    .map((group) => group.toLowerCase().replace(/^0+(?=.)/, "") || "0")
    .join(":")}`;
}
