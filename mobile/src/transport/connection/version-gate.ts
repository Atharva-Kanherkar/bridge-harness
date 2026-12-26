// Whether this phone and this Mac can work together, and if not, which one
// to update. Checked twice: the phone link API in the sign-in reply, then the
// JSON-RPC protocol in `protocol/handshake`.

import { PROTOCOL_VERSION } from '@bridge/shared'
import * as z from 'zod'
import { MIN_MAC_API_VERSION, PHONE_API_VERSION } from '../encryption/constants'
import { RPC_CODES } from '../rpc/errors'

/**
 * The JSON-RPC protocol this app asks for: the one its shared code was built
 * against. The Mac refuses clients older than its latest minimum-client
 * boundary, so a pinned older minor stops pairing as soon as one is raised.
 */
export const PHONE_RPC_VERSION = PROTOCOL_VERSION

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

const RefusalShape = z.looseObject({
  serverProtocolVersion: z.looseObject({ major: z.number().int(), minor: z.number().int() })
})

/**
 * A refused handshake, and which side is behind. The Mac puts its own version
 * in the error's `data`: older than this app asks for, the Mac needs
 * updating; as new or newer and still refusing (a new major, or a raised
 * minimum), this app does. No version to read: the Mac, which is the likelier
 * to lag.
 */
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
