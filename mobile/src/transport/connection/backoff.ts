// When to try a Mac again after a failed dial or a drop.
//
// Capped exponential steps (0.5 s doubling to 30 s), each delay a random
// point in the upper half of its step. The jitter keeps a phone with several
// Macs, or many phones after a Mac restart, from dialing in lockstep; the
// fixed half keeps a retry from ever being immediate.

export const BACKOFF_BASE_MS = 500
export const BACKOFF_MAX_MS = 30_000

/** The step for retry `attempt` (1 is the first retry), before jitter. */
export function backoffStep(attempt: number): number {
  const exponent = Math.min(Math.max(attempt, 1) - 1, 16)
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** exponent)
}

/** The wait before retry `attempt`, between half the step and the full step. */
export function reconnectDelay(attempt: number, random: () => number = Math.random): number {
  const step = backoffStep(attempt)
  const unit = Math.min(Math.max(random(), 0), 1)
  return Math.round(step / 2 + unit * (step / 2))
}
