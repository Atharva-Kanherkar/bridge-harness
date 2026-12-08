/// <reference types="node" />
// The golden vectors the Mac's crate generates (testing/phone-link/vectors.json):
// the phone must produce and accept exactly the same bytes.

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { decodePairingOffer, encodePairingLink, type OfferError } from '../../pairing/pairing-offer'
import { DeviceKey, deviceKeyAuth, hashTicket, parseAuthRequest, ticketAuth, verifyProof } from './auth'
import { fromBase64, fromHex, toBase64, toHex, utf8 } from './bytes'
import { PHONE_API_VERSION } from './constants'
import { createClientHandshake, respondToHello } from './handshake'
import { buildTranscript, deriveSessionKeys } from './key-schedule'
import { toLinkContext } from './link-context'
import { x25519, x25519PublicKey } from './primitives'

type FrameVector = { direction: 'phone-to-mac' | 'mac-to-phone'; kind: 'text' | 'binary'; payloadHex: string; frameHex: string }

type HandshakeVector = {
  name: string
  inputs: {
    hostStaticSecretHex: string
    clientEphemeralSecretHex: string
    clientNonceHex: string
    hostEphemeralSecretHex: string
    hostNonceHex: string
    context: { protocol: string; transport: 'direct' | 'relay'; relayHostId?: string }
  }
  hostKey: string
  hello: unknown
  ready: unknown
  esHex: string
  eeHex: string
  transcriptHex: string
  transcriptHashHex: string
  phoneToMacHex: string
  macToPhoneHex: string
  sessionIdHex: string
  frames: FrameVector[]
  auth: {
    deviceSeedHex: string
    deviceKey: string
    ticket: string
    ticketHashHex: string
    ticketRequest: { deviceId: string; deviceName: string }
    deviceKeyRequest: unknown
  }
}

type Vectors = {
  handshakes: HandshakeVector[]
  offers: {
    now: number
    valid: { link: string; offer: unknown }[]
    invalid: { name: string; input: string; error: string }[]
  }
}

const vectors = JSON.parse(
  readFileSync(new URL('../../../../testing/phone-link/vectors.json', import.meta.url), 'utf8')
) as Vectors

function errorCode(error: OfferError): string {
  switch (error.code) {
    case 'unsupported_version':
      return `unsupported_version:${error.version}`
    case 'invalid':
      return `invalid:${error.field}`
    default:
      return error.code
  }
}

describe.each(vectors.handshakes)('handshake vector: $name', (vector) => {
  const inputs = vector.inputs
  const context = toLinkContext(inputs.context)
  const hostSecret = fromHex(inputs.hostStaticSecretHex)

  function run() {
    const client = createClientHandshake({
      pinnedHostKey: x25519PublicKey(hostSecret),
      context,
      ephemeralSecret: fromHex(inputs.clientEphemeralSecretHex),
      nonce: fromHex(inputs.clientNonceHex)
    })
    const helloText = client.helloText()
    const mac = respondToHello({
      hostSecret,
      helloText,
      ephemeralSecret: fromHex(inputs.hostEphemeralSecretHex),
      nonce: fromHex(inputs.hostNonceHex)
    })
    return { helloText, readyText: mac.readyText, phone: client.finish(mac.readyText), mac: mac.session }
  }

  it('builds the same hello and ready', () => {
    const { helloText, readyText } = run()
    expect(toBase64(x25519PublicKey(hostSecret))).toBe(vector.hostKey)
    expect(JSON.parse(helloText)).toEqual(vector.hello)
    expect(JSON.parse(readyText)).toEqual(vector.ready)
  })

  it('derives the same transcript and keys', () => {
    const clientSecret = fromHex(inputs.clientEphemeralSecretHex)
    const hostEphemeral = fromHex(inputs.hostEphemeralSecretHex)
    const es = x25519(clientSecret, x25519PublicKey(hostSecret))
    const ee = x25519(clientSecret, x25519PublicKey(hostEphemeral))
    expect(es && toHex(es)).toBe(vector.esHex)
    expect(ee && toHex(ee)).toBe(vector.eeHex)
    const transcript = buildTranscript({
      context,
      clientKey: x25519PublicKey(clientSecret),
      clientNonce: fromHex(inputs.clientNonceHex),
      hostKey: x25519PublicKey(hostSecret),
      hostEphemeralKey: x25519PublicKey(hostEphemeral),
      hostNonce: fromHex(inputs.hostNonceHex)
    })
    expect(toHex(transcript)).toBe(vector.transcriptHex)
    const keys = deriveSessionKeys({
      es: fromHex(vector.esHex),
      ee: fromHex(vector.eeHex),
      transcript,
      clientNonce: fromHex(inputs.clientNonceHex),
      hostNonce: fromHex(inputs.hostNonceHex)
    })
    expect(toHex(keys.transcriptHash)).toBe(vector.transcriptHashHex)
    expect(toHex(keys.phoneToMac)).toBe(vector.phoneToMacHex)
    expect(toHex(keys.macToPhone)).toBe(vector.macToPhoneHex)
    expect(toHex(keys.sessionId)).toBe(vector.sessionIdHex)
    const { phone, mac } = run()
    expect(toHex(phone.transcriptHash)).toBe(vector.transcriptHashHex)
    expect(toHex(mac.transcriptHash)).toBe(vector.transcriptHashHex)
  })

  it('seals the same frames and opens the Mac’s', () => {
    const { phone, mac } = run()
    for (const frame of vector.frames) {
      const [sender, receiver] = frame.direction === 'phone-to-mac' ? [phone, mac] : [mac, phone]
      const payload = fromHex(frame.payloadHex)
      expect(toHex(sender.seal(frame.kind, payload))).toBe(frame.frameHex)
      expect(receiver.open(fromHex(frame.frameHex))).toEqual({ kind: frame.kind, payload })
    }
  })

  it('signs in with the same messages', () => {
    const { phone } = run()
    const device = DeviceKey.fromSeed(fromHex(vector.auth.deviceSeedHex))
    expect(toBase64(device.publicKey)).toBe(vector.auth.deviceKey)
    const ticketRequest = ticketAuth({
      device,
      transcriptHash: phone.transcriptHash,
      deviceId: vector.auth.ticketRequest.deviceId,
      ticket: vector.auth.ticket,
      deviceName: vector.auth.ticketRequest.deviceName,
      protocolVersion: PHONE_API_VERSION
    })
    expect(ticketRequest).toEqual(vector.auth.ticketRequest)
    const keyRequest = deviceKeyAuth({
      device,
      transcriptHash: phone.transcriptHash,
      deviceId: vector.auth.ticketRequest.deviceId,
      protocolVersion: PHONE_API_VERSION
    })
    expect(keyRequest).toEqual(vector.auth.deviceKeyRequest)
    expect(toHex(hashTicket(vector.auth.ticket) ?? new Uint8Array())).toBe(vector.auth.ticketHashHex)

    // The Mac-side checks accept the Rust-signed messages.
    const parsed = parseAuthRequest(JSON.stringify(vector.auth.ticketRequest))
    expect(parsed?.method).toBe('ticket')
    const proof = fromBase64(ticketRequest.proof, 64)
    expect(proof && verifyProof('register', phone.transcriptHash, device.publicKey, proof)).toBe(true)
    expect(proof && verifyProof('auth', phone.transcriptHash, device.publicKey, proof)).toBe(false)
    expect(proof && verifyProof('register', utf8('x'.repeat(32)), device.publicKey, proof)).toBe(false)
  })
})

describe('pairing offer vectors', () => {
  it.each(vectors.offers.valid)('decodes and re-encodes $link', ({ link, offer }) => {
    const result = decodePairingOffer(link, vectors.offers.now)
    expect(result).toEqual({ ok: true, offer })
    expect(result.ok && encodePairingLink(result.offer)).toBe(link)
  })

  it.each(vectors.offers.invalid)('refuses $name', ({ input, error }) => {
    const result = decodePairingOffer(input, vectors.offers.now)
    expect(result.ok ? 'accepted' : errorCode(result.error)).toBe(error)
  })
})
