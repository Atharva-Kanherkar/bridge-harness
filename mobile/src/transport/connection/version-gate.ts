// Whether this phone and this Mac can work together, and if not, which one
// to update. Checked twice: the phone link API in the sign-in reply, then the
// JSON-RPC protocol in `protocol/handshake`.

import * as z from 'zod'
import { MIN_MAC_API_VERSION, PHONE_API_VERSION } from '../encryption/constants'
import { RPC_CODES } from '../rpc/errors'

/** The JSON-RPC protocol this app asks for: 1.92 added the phone link. */
export const PHONE_RPC_VERSION = { major: 1, minor: 92 } as const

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

/** The `protocol/handshake` result. `update: null` means the answer was unreadable. */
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

/** A refused handshake: the Mac's protocol is too old for this app. */
export function gateHandshakeError(code: number | undefined): Gate | null {
  return code === RPC_CODES.incompatibleProtocol ? { ok: false, update: 'mac' } : null
}
