/**
 * Why a turn failed (#1439), as Bridge classes it on the Mac. The provider's
 * own words are never sent. Its own module so scripts can read it without
 * the Workers runtime.
 */
export const FAILURE_REASONS = [
  "usage_limit",
  "rate_limit",
  "auth",
  "capacity",
  "server_error",
  "connection",
  "context_full",
  "output_limit",
  "model_unavailable",
  "safety_block",
  "harness_denial",
  "unknown",
] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];
