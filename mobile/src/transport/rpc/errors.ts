// How a request fails. Callers branch on `kind`, never on the message.

import type { RpcErrorBody } from './envelope'

/** Codes from the Mac's registry (src-tauri/bridge-protocol/src/error.rs) this app acts on. */
export const RPC_CODES = {
  methodNotFound: -32601,
  invalidParams: -32602,
  incompatibleProtocol: 2000,
  unauthorized: 2001,
  shuttingDown: 2003,
  overloaded: 2004
} as const

export type RequestErrorKind =
  /** No answer within the method's time. */
  | 'timeout'
  /** The socket dropped while the request was out; it may or may not have run. */
  | 'disconnected'
  /** Not connected when asked; nothing was sent. */
  | 'offline'
  /** The Mac answered with an error. */
  | 'rpc'

export class RequestError extends Error {
  readonly kind: RequestErrorKind
  readonly method: string
  readonly code: number | undefined
  readonly data: unknown

  private constructor(kind: RequestErrorKind, method: string, message: string, body?: RpcErrorBody) {
    super(message)
    this.name = 'RequestError'
    this.kind = kind
    this.method = method
    this.code = body?.code
    this.data = body?.data
  }

  static timeout(method: string): RequestError {
    return new RequestError('timeout', method, `${method} timed out`)
  }

  static disconnected(method: string): RequestError {
    return new RequestError('disconnected', method, `${method} lost its connection`)
  }

  static offline(method: string): RequestError {
    return new RequestError('offline', method, `${method} needs a connection to the Mac`)
  }

  static rpc(method: string, body: RpcErrorBody): RequestError {
    return new RequestError('rpc', method, body.message, body)
  }
}

export function isRequestError(error: unknown, kind?: RequestErrorKind): error is RequestError {
  return error instanceof RequestError && (kind === undefined || error.kind === kind)
}

/** The Mac is older than this app and has no such method, or keeps it from phones. */
export function isMissingMethod(error: unknown): boolean {
  return isRequestError(error, 'rpc') && error.code === RPC_CODES.methodNotFound
}
