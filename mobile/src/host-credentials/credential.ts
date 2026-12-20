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
  hostKey: z.string(),
  deviceId: z.string(),
  deviceKeySeed: z.string(),
  endpoints: z.array(z.string()),
  lastGoodEndpoint: z.string().optional(),
  pairedAt: z.number().int().min(0)
})

export type HostCredential = z.infer<typeof HostCredentialShape>

export function hostIdFor(hostKey: Uint8Array): string {
  return toHex(sha256Bytes(hostKey)).slice(0, 16)
}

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
