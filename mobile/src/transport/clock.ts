// Time behind one seam so the transport's timers run under vitest's fake
// timers. The system clock reads the globals at call time on purpose.

export type TimerHandle = ReturnType<typeof globalThis.setTimeout>

export type Clock = {
  now: () => number
  setTimeout: (callback: () => void, ms: number) => TimerHandle
  clearTimeout: (handle: TimerHandle) => void
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle)
}
