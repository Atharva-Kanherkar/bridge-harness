// The four primitives the phone link uses, behind one seam: X25519, Ed25519
// and NaCl secretbox from tweetnacl, SHA-256 and HKDF from @noble/hashes.
// Both run on Hermes without native code. The app installs a native random
// source at startup (tweetnacl's setPRNG); tests use Node's.

import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha2'
import nacl from 'tweetnacl'

/** Fills a fresh array with cryptographically secure random bytes. */
export type RandomBytes = (length: number) => Uint8Array

export const systemRandom: RandomBytes = (length) => nacl.randomBytes(length)

// tweetnacl checks `instanceof Uint8Array`; arrays from other realms (Hermes
// natives, Node Buffers) fail that, so copy into a plain one.
function plain(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes)
}

export function x25519PublicKey(secret: Uint8Array): Uint8Array {
  return nacl.scalarMult.base(plain(secret))
}

/** Raw X25519, or null when the peer key is low order (an all-zero result). */
export function x25519(secret: Uint8Array, peerPublic: Uint8Array): Uint8Array | null {
  const shared = nacl.scalarMult(plain(secret), plain(peerPublic))
  let any = 0
  for (const byte of shared) {
    any |= byte
  }
  return any === 0 ? null : shared
}

export function sha256Bytes(data: Uint8Array): Uint8Array {
  return sha256(data)
}

export function hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  return hkdf(sha256, ikm, salt, info, length)
}

/** NaCl secretbox: the 16-byte tag followed by the ciphertext. */
export function secretboxSeal(plaintext: Uint8Array, nonce: Uint8Array, key: Uint8Array): Uint8Array {
  return nacl.secretbox(plain(plaintext), plain(nonce), plain(key))
}

export function secretboxOpen(box: Uint8Array, nonce: Uint8Array, key: Uint8Array): Uint8Array | null {
  return nacl.secretbox.open(plain(box), plain(nonce), plain(key))
}

export type Ed25519KeyPair = { publicKey: Uint8Array; secretKey: Uint8Array }

export function ed25519FromSeed(seed: Uint8Array): Ed25519KeyPair {
  const pair = nacl.sign.keyPair.fromSeed(plain(seed))
  return { publicKey: pair.publicKey, secretKey: pair.secretKey }
}

export function ed25519Sign(message: Uint8Array, secretKey: Uint8Array): Uint8Array {
  return nacl.sign.detached(plain(message), plain(secretKey))
}

export function ed25519Verify(message: Uint8Array, signature: Uint8Array, publicKey: Uint8Array): boolean {
  return nacl.sign.detached.verify(plain(message), plain(signature), plain(publicKey))
}
