// The transcript and the key schedule (docs/phone-link.md).
//
// The transcript length-prefixes every field both sides agreed on, in a fixed
// order. Its hash binds the session keys and the sign-in signature to this
// one connection, and to its transport: a relayed session cannot be replayed
// as a direct one.

import { concatBytes, utf8 } from './bytes'
import { hkdfSha256, sha256Bytes } from './primitives'
import type { LinkContext } from './link-context'

const TRANSCRIPT_DOMAIN = 'bridge-phone-link/v2/transcript'
const SALT_LABEL = utf8('bridge-phone-link/v2/salt\0')
const INFO_LABEL = utf8('bridge-phone-link/v2/session\0')

export type TranscriptFields = {
  context: LinkContext
  clientKey: Uint8Array
  clientNonce: Uint8Array
  hostKey: Uint8Array
  hostEphemeralKey: Uint8Array
  hostNonce: Uint8Array
}

export function buildTranscript(fields: TranscriptFields): Uint8Array {
  const parts = [
    utf8(TRANSCRIPT_DOMAIN),
    utf8(fields.context.protocol),
    utf8(fields.context.transport),
    utf8(fields.context.relayHostId ?? ''),
    fields.clientKey,
    fields.clientNonce,
    fields.hostKey,
    fields.hostEphemeralKey,
    fields.hostNonce
  ]
  const out: Uint8Array[] = []
  for (const part of parts) {
    const length = new Uint8Array(4)
    new DataView(length.buffer).setUint32(0, part.length, false)
    out.push(length, part)
  }
  return concatBytes(out)
}

export type SessionKeys = {
  phoneToMac: Uint8Array
  macToPhone: Uint8Array
  sessionId: Uint8Array
  transcriptHash: Uint8Array
}

/**
 * HKDF-SHA256 over both Diffie-Hellman results: `es` (phone ephemeral with
 * the pinned Mac key) authenticates the Mac, `ee` (both ephemeral) gives
 * forward secrecy.
 */
export function deriveSessionKeys(args: {
  es: Uint8Array
  ee: Uint8Array
  transcript: Uint8Array
  clientNonce: Uint8Array
  hostNonce: Uint8Array
}): SessionKeys {
  const transcriptHash = sha256Bytes(args.transcript)
  const salt = sha256Bytes(concatBytes([SALT_LABEL, args.clientNonce, args.hostNonce]))
  const info = concatBytes([INFO_LABEL, transcriptHash])
  const ikm = concatBytes([args.es, args.ee])
  const okm = hkdfSha256(ikm, salt, info, 96)
  ikm.fill(0)
  const keys = {
    phoneToMac: okm.slice(0, 32),
    macToPhone: okm.slice(32, 64),
    sessionId: okm.slice(64, 96),
    transcriptHash
  }
  okm.fill(0)
  return keys
}
