export const BACKOFF_BASE_MS = 500
export const BACKOFF_MAX_MS = 30_000

export function backoffStep(attempt: number): number {
  const exponent = Math.min(Math.max(attempt, 1) - 1, 16)
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** exponent)
}

export function reconnectDelay(attempt: number, random: () => number = Math.random): number {
  const step = backoffStep(attempt)
  const unit = Math.min(Math.max(random(), 0), 1)
  return Math.round(step / 2 + unit * (step / 2))
}
