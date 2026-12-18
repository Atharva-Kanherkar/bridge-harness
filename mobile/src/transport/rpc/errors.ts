import type { RpcErrorBody } from './envelope'

export const RPC_CODES = {
  methodNotFound: -32601,
  invalidParams: -32602,
  incompatibleProtocol: 2000,
  unauthorized: 2001,
  shuttingDown: 2003,
  overloaded: 2004
} as const

export type RequestErrorKind =
  | 'timeout'
  | 'disconnected'
  | 'offline'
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
