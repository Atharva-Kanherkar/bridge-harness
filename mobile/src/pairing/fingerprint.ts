// A short, readable fingerprint of a Mac's host key, shown before pairing.

import { toHex } from '../transport/encryption/bytes'
import { sha256Bytes } from '../transport/encryption/primitives'

/** SHA-256 of the key, first 8 bytes, as four groups of four hex digits. */
export function hostKeyFingerprint(hostKey: Uint8Array): string {
  const hex = toHex(sha256Bytes(hostKey).slice(0, 8))
  return hex.match(/.{4}/g)?.join(' ') ?? hex
}
