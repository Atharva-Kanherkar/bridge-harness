import * as z from 'zod'
import { MIN_MAC_API_VERSION, PHONE_API_VERSION } from '../encryption/constants'
import { RPC_CODES } from '../rpc/errors'

export const PHONE_RPC_VERSION = { major: 1, minor: 113 } as const

export type Gate = { ok: true } | { ok: false; update: 'mac' | 'phone' }

export function gateSignIn(
  reply: { protocolVersion: number; minPhoneVersion: number },
  phoneVersion: number = PHONE_API_VERSION,
  minMacVersion: number = MIN_MAC_API_VERSION
): Gate {
  if (reply.protocolVersion < minMacVersion) {
    return { ok: false, update: 'mac' }
  }
  if (reply.minPhoneVersion > phoneVersion) {
    return { ok: false, update: 'phone' }
  }
  return { ok: true }
}

const HandshakeShape = z.looseObject({
  protocolVersion: z.looseObject({ major: z.number().int(), minor: z.number().int() }),
  server: z.looseObject({ name: z.string(), version: z.string() })
})

export type MacInfo = { serverVersion: string; protocol: { major: number; minor: number } }

export type HandshakeGate = ({ ok: true } & MacInfo) | { ok: false; update: 'mac' | 'phone' } | { ok: false; update: null }

export function gateHandshake(result: unknown): HandshakeGate {
  const parsed = HandshakeShape.safeParse(result)
  if (!parsed.success) {
    return { ok: false, update: null }
  }
  const { major, minor } = parsed.data.protocolVersion
  if (major !== PHONE_RPC_VERSION.major) {
    return { ok: false, update: major < PHONE_RPC_VERSION.major ? 'mac' : 'phone' }
  }
  return { ok: true, serverVersion: parsed.data.server.version, protocol: { major, minor } }
}

const RefusalShape = z.looseObject({
  serverProtocolVersion: z.looseObject({ major: z.number().int(), minor: z.number().int() })
})

export function gateHandshakeError(code: number | undefined, data?: unknown): Gate | null {
  if (code !== RPC_CODES.incompatibleProtocol) {
    return null
  }
  const refusal = RefusalShape.safeParse(data)
  if (!refusal.success) {
    return { ok: false, update: 'mac' }
  }
  const { major, minor } = refusal.data.serverProtocolVersion
  const macIsBehind =
    major < PHONE_RPC_VERSION.major || (major === PHONE_RPC_VERSION.major && minor < PHONE_RPC_VERSION.minor)
  return { ok: false, update: macIsBehind ? 'mac' : 'phone' }
}
