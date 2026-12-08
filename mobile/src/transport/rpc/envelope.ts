// JSON-RPC 2.0 lines as bridged speaks them
// (src-tauri/bridge-protocol/src/envelope.rs). After sign-in every sealed
// text frame holds exactly one of these.

import * as z from 'zod'

export type RpcErrorBody = { code: number; message: string; data?: unknown }

export type Incoming =
  | { kind: 'success'; id: number; result: unknown }
  | { kind: 'failure'; id: number | null; error: RpcErrorBody }
  | { kind: 'notification'; method: string; params: unknown }

const ErrorShape = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional()
})

// The Mac answers with the id it was sent; this client only sends numbers.
const Id = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)

const SuccessShape = z.strictObject({ jsonrpc: z.literal('2.0'), id: Id, result: z.unknown() })
const FailureShape = z.strictObject({ jsonrpc: z.literal('2.0'), id: Id.nullable(), error: ErrorShape })
const NotificationShape = z.strictObject({
  jsonrpc: z.literal('2.0'),
  method: z.string().min(1),
  params: z.unknown().optional()
})

/** One line from the Mac, or null for anything that is not a JSON-RPC message. */
export function parseIncoming(line: string): Incoming | null {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return null
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  // A success is exactly `result` and a failure exactly `error`; a reply
  // with both, or neither, is not one.
  if ('result' in value && !('error' in value)) {
    const parsed = SuccessShape.safeParse(value)
    return parsed.success ? { kind: 'success', id: parsed.data.id, result: parsed.data.result } : null
  }
  if ('error' in value && !('result' in value)) {
    const parsed = FailureShape.safeParse(value)
    if (!parsed.success) {
      return null
    }
    const { code, message, data } = parsed.data.error
    return {
      kind: 'failure',
      id: parsed.data.id,
      error: data === undefined ? { code, message } : { code, message, data }
    }
  }
  if ('method' in value && !('id' in value)) {
    const parsed = NotificationShape.safeParse(value)
    return parsed.success
      ? { kind: 'notification', method: parsed.data.method, params: parsed.data.params }
      : null
  }
  return null
}

/** A request line. `params` is left out when absent: the Mac refuses `"params": null`. */
export function encodeRequest(id: number, method: string, params?: unknown): string {
  return JSON.stringify(
    params === undefined ? { jsonrpc: '2.0', id, method } : { jsonrpc: '2.0', id, method, params }
  )
}
