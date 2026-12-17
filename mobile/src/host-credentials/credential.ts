// What the phone keeps per paired Mac. Everything here lives in the iPhone
// Keychain; the device key seed is the one secret that matters.

import * as z from 'zod'
import { DeviceKey } from '../transport/encryption/auth'
import { fromBase64, isDisplayName, isId, toHex } from '../transport/encryption/bytes'
import { sha256Bytes } from '../transport/encryption/primitives'
import type { HostTarget } from '../transport/connection/host-connection'
import { isEndpoint } from '../pairing/pairing-offer'

export const HostCredentialShape = z.strictObject({
  v: z.literal(1),
  hostId: z.string(),
  macName: z.string(),
  /** The Mac's X25519 host key, base64. Pinned: a Mac with another key is refused. */
  hostKey: z.string(),
  deviceId: z.string(),
  /** The phone's Ed25519 seed, base64. Never leaves the Keychain. */
  deviceKeySeed: z.string(),
  endpoints: z.array(z.string()),
  lastGoodEndpoint: z.string().optional(),
  pairedAt: z.number().int().min(0)
})

export type HostCredential = z.infer<typeof HostCredentialShape>

/** A Mac's stable id on this phone: the first 16 hex digits of SHA-256 of its host key. */
export function hostIdFor(hostKey: Uint8Array): string {
  return toHex(sha256Bytes(hostKey)).slice(0, 16)
}

/** Parse a stored credential and check every field, or null. */
export function parseCredential(text: string): HostCredential | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  const parsed = HostCredentialShape.safeParse(value)
  if (!parsed.success) {
    return null
  }
  const credential = parsed.data
  const hostKey = fromBase64(credential.hostKey, 32)
  if (
    !hostKey ||
    hostIdFor(hostKey) !== credential.hostId ||
    !fromBase64(credential.deviceKeySeed, 32) ||
    !isId(credential.deviceId, 1, 64) ||
    !isDisplayName(credential.macName, 100) ||
    credential.endpoints.length === 0 ||
    credential.endpoints.length > 8 ||
    !credential.endpoints.every(isEndpoint) ||
    (credential.lastGoodEndpoint !== undefined && !credential.endpoints.includes(credential.lastGoodEndpoint))
  ) {
    return null
  }
  return credential
}

/** What the connection supervisor needs, with the keys decoded. */
export function targetFor(credential: HostCredential): HostTarget {
  const hostKey = fromBase64(credential.hostKey, 32)
  const seed = fromBase64(credential.deviceKeySeed, 32)
  if (!hostKey || !seed) {
    throw new Error('credential keys do not decode; parse it with parseCredential first')
  }
  return {
    hostId: credential.hostId,
    hostKey,
    deviceId: credential.deviceId,
    device: DeviceKey.fromSeed(seed),
    endpoints: credential.endpoints,
    lastGoodEndpoint: credential.lastGoodEndpoint
  }
}
