// How long each kind of request may take before it fails as `timeout`.

export type MethodClass = 'probe' | 'read' | 'write' | 'long'

export const CLASS_TIMEOUT_MS: Readonly<Record<MethodClass, number>> = {
  /** Liveness and the handshake: a Mac that is there answers at once. */
  probe: 8_000,
  read: 15_000,
  /** Starting a turn or writing input can wait on the agent's process. */
  write: 30_000,
  /** Replays and history pages can be large. */
  long: 60_000
}

const METHOD_CLASS: Readonly<Record<string, MethodClass>> = {
  'protocol/handshake': 'probe',
  'health/health': 'probe'
}

export function methodClass(method: string): MethodClass {
  return METHOD_CLASS[method] ?? 'read'
}

export function timeoutFor(method: string): number {
  return CLASS_TIMEOUT_MS[methodClass(method)]
}
