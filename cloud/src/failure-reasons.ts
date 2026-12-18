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
