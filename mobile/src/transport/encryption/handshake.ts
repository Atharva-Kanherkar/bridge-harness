// The handshake: `e2ee_hello` from the phone, `e2ee_ready` from the Mac, then
// a keyed session on each side (docs/phone-link.md).
//
// The phone refuses a Mac key other than the one pinned from the QR, a nonce
// it did not send, a context that differs from its hello, and a low-order
// point. The Mac side lives here too so the mock server and the tests speak
// the real protocol.

import * as z from 'zod'
import { constantTimeEqual, fromBase64, toBase64, utf8 } from './bytes'
import { LINK_VERSION, MAX_HANDSHAKE_TEXT_BYTES } from './constants'
import { FrameOpener, FrameSealer, type OpenedFrame, type PayloadKind } from './frame'
import { buildTranscript, deriveSessionKeys, type SessionKeys } from './key-schedule'
import {
  contextJson,
  contextsEqual,
  isValidContext,
  LinkContextShape,
  toLinkContext,
  type LinkContext
} from './link-context'
import { systemRandom, x25519, x25519PublicKey, type RandomBytes } from './primitives'

export type HandshakeErrorCode =
  | 'too_large'
  | 'malformed'
  | 'wrong_version'
  | 'wrong_context'
  | 'host_key_mismatch'
  | 'nonce_mismatch'
  | 'weak_key'

export class HandshakeError extends Error {
  constructor(
    readonly code: HandshakeErrorCode,
    readonly field?: string
  ) {
    super(field ? `phone link handshake refused: ${code} (${field})` : `phone link handshake refused: ${code}`)
    this.name = 'HandshakeError'
  }
}

const HelloSchema = z.strictObject({
  type: z.literal('e2ee_hello'),
  v: z.number(),
  clientKey: z.string(),
  clientNonce: z.string(),
  context: LinkContextShape
})

const ReadySchema = z.strictObject({
  type: z.literal('e2ee_ready'),
  v: z.number(),
  hostKey: z.string(),
  hostEphemeralKey: z.string(),
  clientNonce: z.string(),
  hostNonce: z.string(),
  context: LinkContextShape
})

/** One side's keyed session. */
export class PhoneLinkSession {
  readonly transcriptHash: Uint8Array
  private readonly sealer: FrameSealer
  private readonly opener: FrameOpener

  constructor(keys: SessionKeys, side: 'phone' | 'mac') {
    this.transcriptHash = keys.transcriptHash
    const [sendKey, receiveKey] =
      side === 'phone' ? [keys.phoneToMac, keys.macToPhone] : [keys.macToPhone, keys.phoneToMac]
    this.sealer = new FrameSealer(sendKey, keys.sessionId, side === 'phone' ? 'phone-to-mac' : 'mac-to-phone')
    this.opener = new FrameOpener(receiveKey, keys.sessionId, side === 'phone' ? 'mac-to-phone' : 'phone-to-mac')
  }

  seal(kind: PayloadKind, payload: Uint8Array): Uint8Array {
    return this.sealer.seal(kind, payload)
  }

  sealText(text: string): Uint8Array {
    return this.sealer.seal('text', utf8(text))
  }

  open(frame: Uint8Array): OpenedFrame {
    return this.opener.open(frame)
  }
}

function parseJson(text: string): unknown {
  if (utf8(text).length > MAX_HANDSHAKE_TEXT_BYTES) {
    throw new HandshakeError('too_large')
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new HandshakeError('malformed', 'shape')
  }
}

function key(text: string, field: string): Uint8Array {
  const bytes = fromBase64(text, 32)
  if (!bytes) {
    throw new HandshakeError('malformed', field)
  }
  return bytes
}

function dh(secret: Uint8Array, peer: Uint8Array): Uint8Array {
  const shared = x25519(secret, peer)
  if (!shared) {
    throw new HandshakeError('weak_key')
  }
  return shared
}

export type ClientHandshake = {
  helloText: () => string
  /** Check the Mac's `e2ee_ready` and derive the session. */
  finish: (readyText: string) => PhoneLinkSession
}

/** The phone's side, with fixed ephemeral inputs (vectors) or fresh ones. */
export function createClientHandshake(args: {
  pinnedHostKey: Uint8Array
  context: LinkContext
  random?: RandomBytes
  ephemeralSecret?: Uint8Array
  nonce?: Uint8Array
}): ClientHandshake {
  if (!isValidContext(args.context)) {
    throw new HandshakeError('wrong_context')
  }
  const random = args.random ?? systemRandom
  const secret = args.ephemeralSecret ?? random(32)
  const nonce = args.nonce ?? random(32)
  const clientKey = x25519PublicKey(secret)
  const context = args.context
  let finished = false

  return {
    helloText: () =>
      JSON.stringify({
        type: 'e2ee_hello',
        v: LINK_VERSION,
        clientKey: toBase64(clientKey),
        clientNonce: toBase64(nonce),
        context: contextJson(context)
      }),
    finish: (readyText) => {
      if (finished) {
        throw new Error('a handshake finishes once')
      }
      const parsed = ReadySchema.safeParse(parseJson(readyText))
      if (!parsed.success) {
        throw new HandshakeError('malformed', 'shape')
      }
      const ready = parsed.data
      if (ready.v !== LINK_VERSION) {
        throw new HandshakeError('wrong_version')
      }
      if (!contextsEqual(toLinkContext(ready.context), context)) {
        throw new HandshakeError('wrong_context')
      }
      const hostKey = key(ready.hostKey, 'hostKey')
      if (!constantTimeEqual(hostKey, args.pinnedHostKey)) {
        throw new HandshakeError('host_key_mismatch')
      }
      if (!constantTimeEqual(key(ready.clientNonce, 'clientNonce'), nonce)) {
        throw new HandshakeError('nonce_mismatch')
      }
      const hostEphemeralKey = key(ready.hostEphemeralKey, 'hostEphemeralKey')
      const hostNonce = key(ready.hostNonce, 'hostNonce')
      const es = dh(secret, hostKey)
      const ee = dh(secret, hostEphemeralKey)
      const transcript = buildTranscript({
        context,
        clientKey,
        clientNonce: nonce,
        hostKey,
        hostEphemeralKey,
        hostNonce
      })
      const keys = deriveSessionKeys({ es, ee, transcript, clientNonce: nonce, hostNonce })
      es.fill(0)
      ee.fill(0)
      secret.fill(0)
      finished = true
      return new PhoneLinkSession(keys, 'phone')
    }
  }
}

/** The Mac's side: answer a hello. For the mock server and tests. */
export function respondToHello(args: {
  hostSecret: Uint8Array
  helloText: string
  random?: RandomBytes
  ephemeralSecret?: Uint8Array
  nonce?: Uint8Array
}): { readyText: string; session: PhoneLinkSession; context: LinkContext } {
  const parsed = HelloSchema.safeParse(parseJson(args.helloText))
  if (!parsed.success) {
    throw new HandshakeError('malformed', 'shape')
  }
  const hello = parsed.data
  if (hello.v !== LINK_VERSION) {
    throw new HandshakeError('wrong_version')
  }
  const context = toLinkContext(hello.context)
  if (!isValidContext(context)) {
    throw new HandshakeError('wrong_context')
  }
  const clientKey = key(hello.clientKey, 'clientKey')
  const clientNonce = key(hello.clientNonce, 'clientNonce')
  const random = args.random ?? systemRandom
  const ephemeralSecret = args.ephemeralSecret ?? random(32)
  const hostNonce = args.nonce ?? random(32)
  const es = dh(args.hostSecret, clientKey)
  const ee = dh(ephemeralSecret, clientKey)
  const hostKey = x25519PublicKey(args.hostSecret)
  const hostEphemeralKey = x25519PublicKey(ephemeralSecret)
  const transcript = buildTranscript({ context, clientKey, clientNonce, hostKey, hostEphemeralKey, hostNonce })
  const keys = deriveSessionKeys({ es, ee, transcript, clientNonce, hostNonce })
  const readyText = JSON.stringify({
    type: 'e2ee_ready',
    v: LINK_VERSION,
    hostKey: toBase64(hostKey),
    hostEphemeralKey: toBase64(hostEphemeralKey),
    clientNonce: hello.clientNonce,
    hostNonce: toBase64(hostNonce),
    context: contextJson(context)
  })
  return { readyText, session: new PhoneLinkSession(keys, 'mac'), context }
}
