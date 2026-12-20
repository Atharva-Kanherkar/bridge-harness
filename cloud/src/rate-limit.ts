import { HttpError } from "./http";

export const RATE_LIMITS = {
  RL_PRESIGN: { limit: 60, period: 60 },
  RL_PUBLISH: { limit: 10, period: 60 },
  RL_INVITE: { limit: 20, period: 60 },
  RL_TOKEN_MINT: { limit: 30, period: 60 },
  RL_AUTH: { limit: 30, period: 60 },
  RL_PUBLIC_MISS: { limit: 120, period: 60 },
} as const satisfies Record<string, { limit: number; period: 10 | 60 }>;

export type RateLimitName = keyof typeof RATE_LIMITS;

export function rateLimited(name: RateLimitName): HttpError {
  const seconds = RATE_LIMITS[name].period;
  return new HttpError(429, "rate_limited", undefined, { "retry-after": String(seconds) }, { retry_after_s: seconds });
}

export async function rateLimit(binding: RateLimit | undefined, name: RateLimitName, key: string): Promise<void> {
  if (!binding) return;
  const { success } = await binding.limit({ key });
  if (!success) throw rateLimited(name);
}

export function ipKey(request: Request): string {
  const ip = request.headers.get("cf-connecting-ip") ?? "";
  if (!ip.includes(":")) return `ip:${ip || "none"}`;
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
