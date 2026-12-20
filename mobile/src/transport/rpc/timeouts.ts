export type MethodClass = 'probe' | 'read' | 'write' | 'long'

export const CLASS_TIMEOUT_MS: Readonly<Record<MethodClass, number>> = {
  probe: 8_000,
  read: 15_000,
  write: 30_000,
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
