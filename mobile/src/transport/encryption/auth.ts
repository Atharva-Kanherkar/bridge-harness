// Signing in: the phone's first sealed frame, and the Mac's answer
// (docs/phone-link.md).
//
// First time: the QR's single-use ticket, a fresh Ed25519 device key, and a
// signature over this connection's transcript hash. After: a signature over
// each connection's transcript hash with that key. There is no bearer secret
// to leak and a captured sign-in is worthless on any other connection.

import * as z from 'zod'
import {
  concatBytes,
  fromBase64,
  fromBase64Url,
  isDisplayName,
  isId,
  toBase64,
  utf8
} from './bytes'
import { MAX_DEVICE_NAME_CHARS, MAX_HANDSHAKE_TEXT_BYTES } from './constants'
import {
  ed25519FromSeed,
  ed25519Sign,
  ed25519Verify,
  sha256Bytes,
  systemRandom,
  type RandomBytes
} from './primitives'

const REGISTER_LABEL = utf8('bridge-phone-link/v2/register\0')
const AUTH_LABEL = utf8('bridge-phone-link/v2/auth\0')

/** The phone's device key. The seed lives in the Keychain; only the public half leaves the phone. */
export class DeviceKey {
  private constructor(
    private readonly secretKey: Uint8Array,
    readonly publicKey: Uint8Array
  ) {}

  static fromSeed(seed: Uint8Array): DeviceKey {
    const pair = ed25519FromSeed(seed)
    return new DeviceKey(pair.secretKey, pair.publicKey)
  }

  static generate(random: RandomBytes = systemRandom): { key: DeviceKey; seed: Uint8Array } {
    const seed = random(32)
    return { key: DeviceKey.fromSeed(seed), seed }
  }

  sign(label: 'register' | 'auth', transcriptHash: Uint8Array): Uint8Array {
    return ed25519Sign(proofMessage(label, transcriptHash), this.secretKey)
  }
}

function proofMessage(label: 'register' | 'auth', transcriptHash: Uint8Array): Uint8Array {
  return concatBytes([label === 'register' ? REGISTER_LABEL : AUTH_LABEL, transcriptHash])
}

export type TicketAuth = {
  type: 'auth'
  method: 'ticket'
  deviceId: string
  ticket: string
  deviceKey: string
  deviceName: string
  protocolVersion: number
  proof: string
}

export type DeviceKeyAuth = {
  type: 'auth'
  method: 'device-key'
  deviceId: string
  protocolVersion: number
  proof: string
}

export type AuthRequest = TicketAuth | DeviceKeyAuth

/** The first sign-in, in the Mac's key order. */
export function ticketAuth(args: {
  device: DeviceKey
  transcriptHash: Uint8Array
  deviceId: string
  ticket: string
  deviceName: string
  protocolVersion: number
}): TicketAuth {
  return {
    type: 'auth',
    method: 'ticket',
    deviceId: args.deviceId,
    ticket: args.ticket,
    deviceKey: toBase64(args.device.publicKey),
    deviceName: args.deviceName,
    protocolVersion: args.protocolVersion,
    proof: toBase64(args.device.sign('register', args.transcriptHash))
  }
}

export function deviceKeyAuth(args: {
  device: DeviceKey
  transcriptHash: Uint8Array
  deviceId: string
  protocolVersion: number
}): DeviceKeyAuth {
  return {
    type: 'auth',
    method: 'device-key',
    deviceId: args.deviceId,
    protocolVersion: args.protocolVersion,
    proof: toBase64(args.device.sign('auth', args.transcriptHash))
  }
}

export type RejectCode =
  | 'unknown_device'
  | 'revoked'
  | 'ticket_expired'
  | 'ticket_used'
  | 'bad_proof'
  | 'throttled'
  | 'incompatible'

export type AuthReply =
  | { type: 'authenticated'; deviceId: string; protocolVersion: number; minPhoneVersion: number }
  | { type: 'rejected'; code: RejectCode }

const u32 = z.number().int().min(0).max(0xffff_ffff)

const AuthReplySchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('authenticated'),
    deviceId: z.string(),
    protocolVersion: u32,
    minPhoneVersion: u32
  }),
  z.strictObject({
    type: z.literal('rejected'),
    code: z.enum([
      'unknown_device',
      'revoked',
      'ticket_expired',
      'ticket_used',
      'bad_proof',
      'throttled',
      'incompatible'
    ])
  })
])

/** The Mac's answer to a sign-in, or null for anything else. */
export function parseAuthReply(text: string): AuthReply | null {
  if (utf8(text).length > MAX_HANDSHAKE_TEXT_BYTES) {
    return null
  }
  try {
    const parsed = AuthReplySchema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

// --- the Mac's side, for the mock server and the tests ---------------------

const TicketAuthSchema = z.strictObject({
  type: z.literal('auth'),
  method: z.literal('ticket'),
  deviceId: z.string(),
  ticket: z.string(),
  deviceKey: z.string(),
  deviceName: z.string(),
  protocolVersion: u32,
  proof: z.string()
})

const DeviceKeyAuthSchema = z.strictObject({
  type: z.literal('auth'),
  method: z.literal('device-key'),
  deviceId: z.string(),
  protocolVersion: u32,
  proof: z.string()
})

/** Parse and check a sign-in's shape; signatures are checked separately. */
export function parseAuthRequest(text: string): AuthRequest | null {
  if (utf8(text).length > MAX_HANDSHAKE_TEXT_BYTES) {
    return null
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  const ticket = TicketAuthSchema.safeParse(value)
  const device = DeviceKeyAuthSchema.safeParse(value)
  const request = ticket.success ? ticket.data : device.success ? device.data : null
  if (!request || !isId(request.deviceId, 1, 64) || request.protocolVersion === 0) {
    return null
  }
  if (!fromBase64(request.proof, 64)) {
    return null
  }
  if (request.method === 'ticket') {
    if (
      !fromBase64Url(request.ticket, 32) ||
      !fromBase64(request.deviceKey, 32) ||
      !isDisplayName(request.deviceName, MAX_DEVICE_NAME_CHARS)
    ) {
      return null
    }
  }
  return request
}

export function verifyProof(
  label: 'register' | 'auth',
  transcriptHash: Uint8Array,
  deviceKey: Uint8Array,
  proof: Uint8Array
): boolean {
  return ed25519Verify(proofMessage(label, transcriptHash), proof, deviceKey)
}

/** What the Mac stores for a ticket: SHA-256 of its 32 bytes. */
export function hashTicket(ticket: string): Uint8Array | null {
  const raw = fromBase64Url(ticket, 32)
  return raw ? sha256Bytes(raw) : null
}
