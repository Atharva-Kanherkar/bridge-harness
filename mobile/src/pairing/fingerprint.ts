import { toHex } from '../transport/encryption/bytes'
import { sha256Bytes } from '../transport/encryption/primitives'

export function hostKeyFingerprint(hostKey: Uint8Array): string {
  const hex = toHex(sha256Bytes(hostKey).slice(0, 8))
  return hex.match(/.{4}/g)?.join(' ') ?? hex
}
