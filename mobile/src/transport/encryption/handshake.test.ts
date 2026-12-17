import { describe, expect, it } from 'vitest'
import { DeviceKey, deviceKeyAuth, parseAuthReply, parseAuthRequest, ticketAuth } from './auth'
import { fromBase64, toBase64, toBase64Url, utf8 } from './bytes'
import { FrameError, FrameOpener, FrameSealer, MIN_FRAME_LENGTH } from './frame'
import { createClientHandshake, HandshakeError, respondToHello } from './handshake'
import { directContext, relayContext } from './link-context'
import { systemRandom, x25519PublicKey } from './primitives'

function hostKeys() {
  const secret = systemRandom(32)
  return { secret, publicKey: x25519PublicKey(secret) }
}

function connect(context = directContext()) {
  const host = hostKeys()
  const client = createClientHandshake({ pinnedHostKey: host.publicKey, context })
  const mac = respondToHello({ hostSecret: host.secret, helloText: client.helloText() })
  return { phone: client.finish(mac.readyText), mac: mac.session }
}

function refusal(run: () => unknown): string {
  try {
    run()
    return 'accepted'
  } catch (error) {
    return error instanceof HandshakeError || error instanceof FrameError ? error.code : String(error)
  }
}

describe('handshake', () => {
  it('keys both sides alike, direct and relayed', () => {
    for (const context of [directContext(), relayContext('AbCdEfGhIjKlMnOp')]) {
      const { phone, mac } = connect(context)
      expect(phone.transcriptHash).toEqual(mac.transcriptHash)
      expect(mac.open(phone.sealText('{"id":1}'))).toEqual({ kind: 'text', payload: utf8('{"id":1}') })
      expect(phone.open(mac.seal('binary', new Uint8Array([7, 8])))).toEqual({
        kind: 'binary',
        payload: new Uint8Array([7, 8])
      })
    }
  })

  it('refuses a Mac that is not the pinned one', () => {
    const real = hostKeys()
    const impostor = hostKeys()
    const client = createClientHandshake({ pinnedHostKey: real.publicKey, context: directContext() })
    const { readyText } = respondToHello({ hostSecret: impostor.secret, helloText: client.helloText() })
    expect(refusal(() => client.finish(readyText))).toBe('host_key_mismatch')
  })

  it('refuses a tampered ready', () => {
    const host = hostKeys()
    const tamper = (edit: (ready: Record<string, unknown>) => void) => {
      const client = createClientHandshake({ pinnedHostKey: host.publicKey, context: directContext() })
      const { readyText } = respondToHello({ hostSecret: host.secret, helloText: client.helloText() })
      const ready = JSON.parse(readyText) as Record<string, unknown>
      edit(ready)
      return refusal(() => client.finish(JSON.stringify(ready)))
    }
    expect(tamper((r) => (r.clientNonce = toBase64(new Uint8Array(32))))).toBe('nonce_mismatch')
    expect(tamper((r) => (r.context = relayContext('AbCdEfGhIjKlMnOp')))).toBe('wrong_context')
    expect(tamper((r) => (r.v = 1))).toBe('wrong_version')
    expect(tamper((r) => (r.extra = true))).toBe('malformed')
    expect(tamper((r) => (r.hostEphemeralKey = toBase64(new Uint8Array(32))))).toBe('weak_key')
    expect(tamper((r) => (r.hostNonce = 'short'))).toBe('malformed')
  })

  it('the Mac refuses bad hellos', () => {
    const host = hostKeys()
    const client = createClientHandshake({ pinnedHostKey: host.publicKey, context: directContext() })
    const hello = JSON.parse(client.helloText()) as Record<string, unknown>
    const answer = (value: unknown) =>
      refusal(() => respondToHello({ hostSecret: host.secret, helloText: JSON.stringify(value) }))
    expect(answer({ ...hello, context: { protocol: 'bridge-phone-link', transport: 'relay' } })).toBe('wrong_context')
    expect(answer({ ...hello, context: { protocol: 'other', transport: 'direct' } })).toBe('wrong_context')
    expect(answer({ ...hello, clientKey: toBase64(new Uint8Array(32)) })).toBe('weak_key')
    expect(answer({ ...hello, v: 3 })).toBe('wrong_version')
    expect(refusal(() => respondToHello({ hostSecret: host.secret, helloText: 'x'.repeat(5000) }))).toBe('too_large')
    expect(() => createClientHandshake({ pinnedHostKey: host.publicKey, context: relayContext('short') })).toThrow(
      HandshakeError
    )
  })
})

describe('frames', () => {
  const key = new Uint8Array(32).fill(4)
  const session = new Uint8Array(32).fill(6)

  it('refuses replay, reorder and anything after a failure', () => {
    const sealer = new FrameSealer(key, session, 'phone-to-mac')
    const first = sealer.seal('text', utf8('a'))
    const second = sealer.seal('text', utf8('b'))
    const opener = new FrameOpener(key, session, 'phone-to-mac')
    expect(refusal(() => opener.open(second))).toBe('counter')
    expect(refusal(() => opener.open(first))).toBe('poisoned')

    const inOrder = new FrameOpener(key, session, 'phone-to-mac')
    inOrder.open(first)
    expect(refusal(() => inOrder.open(first))).toBe('counter')
  })

  it('refuses every single-bit flip, truncation and reflection', () => {
    const frame = new FrameSealer(key, session, 'phone-to-mac').seal('text', utf8('payload'))
    for (let index = 0; index < frame.length; index++) {
      const bad = frame.slice()
      bad[index] = (bad[index] ?? 0) ^ 1
      expect(refusal(() => new FrameOpener(key, session, 'phone-to-mac').open(bad))).not.toBe('accepted')
    }
    expect(refusal(() => new FrameOpener(key, session, 'phone-to-mac').open(frame.slice(0, -1)))).toBe(
      'authentication'
    )
    expect(refusal(() => new FrameOpener(key, session, 'phone-to-mac').open(frame.slice(0, MIN_FRAME_LENGTH - 1)))).toBe(
      'too_short'
    )
    expect(refusal(() => new FrameOpener(key, session, 'mac-to-phone').open(frame))).toBe('wrong_direction')
    expect(refusal(() => new FrameOpener(key, new Uint8Array(32), 'phone-to-mac').open(frame))).toBe('wrong_session')
  })
})

describe('sign-in messages', () => {
  it('the Mac side parses what the phone builds', () => {
    const { key: device } = DeviceKey.generate()
    const transcriptHash = new Uint8Array(32).fill(1)
    const ticket = ticketAuth({
      device,
      transcriptHash,
      deviceId: 'ph_1',
      ticket: toBase64Url(new Uint8Array(32).fill(2)),
      deviceName: 'Ana’s iPhone',
      protocolVersion: 1
    })
    expect(parseAuthRequest(JSON.stringify(ticket))).toEqual(ticket)
    const later = deviceKeyAuth({ device, transcriptHash, deviceId: 'ph_1', protocolVersion: 1 })
    expect(parseAuthRequest(JSON.stringify(later))).toEqual(later)
    expect(fromBase64(later.proof, 64)).not.toBeNull()
  })

  it('refuses malformed sign-ins', () => {
    const { key: device } = DeviceKey.generate()
    const good = ticketAuth({
      device,
      transcriptHash: new Uint8Array(32),
      deviceId: 'ph_1',
      ticket: toBase64Url(new Uint8Array(32)),
      deviceName: 'Phone',
      protocolVersion: 1
    })
    const bad = (edit: Partial<Record<keyof typeof good | 'extra', unknown>>) =>
      parseAuthRequest(JSON.stringify({ ...good, ...edit }))
    expect(bad({ method: 'password' })).toBeNull()
    expect(bad({ extra: 1 })).toBeNull()
    expect(bad({ deviceId: 'a b' })).toBeNull()
    expect(bad({ ticket: 'short' })).toBeNull()
    expect(bad({ deviceName: ' ' })).toBeNull()
    expect(bad({ protocolVersion: 0 })).toBeNull()
    expect(bad({ proof: toBase64(new Uint8Array(63)) })).toBeNull()
  })

  it('reads the Mac’s replies', () => {
    expect(parseAuthReply('{"type":"rejected","code":"bad_proof"}')).toEqual({ type: 'rejected', code: 'bad_proof' })
    expect(
      parseAuthReply('{"type":"authenticated","deviceId":"ph_1","protocolVersion":1,"minPhoneVersion":1}')
    ).toEqual({ type: 'authenticated', deviceId: 'ph_1', protocolVersion: 1, minPhoneVersion: 1 })
    expect(parseAuthReply('{"type":"rejected","code":"nope"}')).toBeNull()
    expect(parseAuthReply('not json')).toBeNull()
  })
})
