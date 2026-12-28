// A stand-in Mac that speaks the real phone link: the handshake, sealed
// sign-in with tickets and device keys, and sealed JSON-RPC. The rules
// follow bridged's listener (src-tauri/bridged/src/phone.rs). It knows no
// transport: the WebSocket server and the in-memory dialer both drive it.
// Development and tests only; Metro never bundles this directory.

import { PROTOCOL_VERSION } from '@bridge/shared'
import {
  hashTicket,
  parseAuthRequest,
  verifyProof,
  type AuthReply,
  type RejectCode
} from '../../transport/encryption/auth'
import { constantTimeEqual, fromBase64, fromUtf8, toBase64, toBase64Url, utf8 } from '../../transport/encryption/bytes'
import { LINK_VERSION, MAX_HANDSHAKE_TEXT_BYTES } from '../../transport/encryption/constants'
import { respondToHello, type PhoneLinkSession } from '../../transport/encryption/handshake'
import { sha256Bytes, systemRandom, x25519PublicKey, type RandomBytes } from '../../transport/encryption/primitives'
import { encodePairingLink, OFFER_TTL_MS, type PairingOffer } from '../../pairing/pairing-offer'
import { RPC_CODES } from '../../transport/rpc/errors'

/** The fixed development host key, so a phone paired with one run still trusts the next. */
export const DEV_HOST_SECRET = sha256Bytes(utf8('bridge mock mac host key'))

export const MIN_PHONE_API_VERSION = 1

/** The Mac's sign-in throttle (bridge-core phone_link/throttle.rs), for one address. */
export const THROTTLE_FAILURES = 5
export const THROTTLE_WINDOW_MS = 60_000
export const THROTTLE_FIRST_BLOCK_MS = 30_000

export type PairedDevice = { deviceKey: string; name: string; pairedAt: number; revoked?: boolean }

export type MockMacOptions = {
  hostSecret?: Uint8Array
  macName?: string
  now?: () => number
  random?: RandomBytes
  devices?: Record<string, PairedDevice>
  onPaired?: (deviceId: string, device: PairedDevice) => void
  /** What `authenticated` says. */
  phoneApi?: { protocolVersion: number; minPhoneVersion: number }
  /** What `protocol/handshake` answers. */
  rpcVersion?: { major: number; minor: number }
  /** Refuse `protocol/handshake` as `incompatible_protocol`, as a Mac at this version that does not accept the phone. */
  refuseRpcAt?: { major: number; minor: number }
  serverVersion?: string
  /**
   * Answers for methods beyond the handshake: a result, a promise of one for
   * a slow call, or undefined for "not found". Throw `MacRefusal` for an error.
   */
  handle?: (method: string, params: unknown) => unknown
}

/** An error answer from `handle`, as the Mac words them. */
export class MacRefusal extends Error {
  constructor(message: string, readonly code = 1000) {
    super(message)
  }
}

export type MacPeer = {
  sendText: (text: string) => void
  sendBinary: (bytes: Uint8Array) => void
  close: () => void
}

type Offer = { ticketHash: Uint8Array; expiresAt: number }

type RpcErrorAnswer = { code: number; message: string; data?: unknown }

type Answer = { result: unknown } | { error: RpcErrorAnswer }

function refusal(error: unknown): Answer {
  if (error instanceof MacRefusal) {
    return { error: { code: error.code, message: error.message } }
  }
  throw error
}

function reject(code: RejectCode): { reply: AuthReply } {
  return { reply: { type: 'rejected', code } }
}

export class MockMac {
  readonly hostKey: Uint8Array
  readonly macName: string
  /** While true, signed-in requests get no answer: a Mac that hung. */
  silent = false
  /** Every JSON-RPC method a phone called, in order. */
  readonly calls: string[] = []

  /** @internal */
  readonly hostSecret: Uint8Array
  private readonly now: () => number
  private readonly random: RandomBytes
  private readonly devices: Map<string, PairedDevice>
  private readonly offers = new Map<string, Offer>()
  private readonly open = new Set<MacConnection>()
  // Every phone shares one address here, as on a single Wi-Fi.
  private failures: number[] = []
  private blockedUntil = 0
  private strikes = 0

  constructor(readonly options: MockMacOptions = {}) {
    this.hostSecret = options.hostSecret ?? DEV_HOST_SECRET
    this.hostKey = x25519PublicKey(this.hostSecret)
    this.macName = options.macName ?? 'Mock Mac'
    this.now = options.now ?? (() => Date.now())
    this.random = options.random ?? systemRandom
    this.devices = new Map(Object.entries(options.devices ?? {}))
  }

  /** A fresh single-use offer; any earlier unredeemed one stops working. */
  createOffer(endpoints: string[], ttlMs: number = OFFER_TTL_MS): { offer: PairingOffer; link: string } {
    this.offers.clear()
    const deviceId = `ph_${toBase64Url(this.random(16))}`
    const ticket = toBase64Url(this.random(32))
    const ticketHash = hashTicket(ticket)
    if (!ticketHash) {
      throw new Error('ticket did not hash')
    }
    const expiresAt = this.now() + ttlMs
    this.offers.set(deviceId, { ticketHash, expiresAt })
    const offer: PairingOffer = {
      v: LINK_VERSION,
      macName: this.macName,
      endpoints,
      hostKey: toBase64(this.hostKey),
      deviceId,
      ticket,
      expiresAt
    }
    return { offer, link: encodePairingLink(offer) }
  }

  paired(): Record<string, PairedDevice> {
    return Object.fromEntries(this.devices)
  }

  /** Revoke a phone and close its sockets, as the Mac's Settings does. */
  revoke(deviceId: string): void {
    const device = this.devices.get(deviceId)
    if (device) {
      this.devices.set(deviceId, { ...device, revoked: true })
    }
    for (const connection of this.open) {
      if (connection.deviceId === deviceId) {
        connection.close()
      }
    }
  }

  get connections(): number {
    return this.open.size
  }

  /** Close every socket, as a Mac that quits does. */
  closeAll(): void {
    for (const connection of this.open) {
      connection.close()
    }
  }

  /** A notification to every signed-in phone. */
  notify(method: string, params?: unknown): void {
    for (const connection of this.open) {
      connection.notify(method, params)
    }
  }

  accept(peer: MacPeer): MacConnection {
    const connection = new MacConnection(this, peer)
    this.open.add(connection)
    return connection
  }

  /** @internal */
  forget(connection: MacConnection): void {
    this.open.delete(connection)
  }

  /**
   * @internal The Mac's throttle around its sign-in rules: five refusals in a
   * minute shut the address out for 30 s (doubling each time), and while it
   * is out every sign-in is answered `throttled`, sealed, without a check.
   */
  signIn(text: string, transcriptHash: Uint8Array): { reply: AuthReply; deviceId?: string } {
    const now = this.now()
    if (now < this.blockedUntil) {
      return reject('throttled')
    }
    const outcome = this.checkSignIn(text, transcriptHash)
    if (outcome.reply.type === 'authenticated') {
      this.failures = []
      this.strikes = 0
      return outcome
    }
    this.failures = [...this.failures.filter((at) => now - at < THROTTLE_WINDOW_MS), now]
    if (this.failures.length >= THROTTLE_FAILURES) {
      this.blockedUntil = now + THROTTLE_FIRST_BLOCK_MS * 2 ** Math.min(this.strikes, 5)
      this.strikes += 1
      this.failures = []
    }
    return outcome
  }

  /** The sign-in rules, in the Mac's order. */
  private checkSignIn(text: string, transcriptHash: Uint8Array): { reply: AuthReply; deviceId?: string } {
    const request = parseAuthRequest(text)
    if (!request) {
      return reject('bad_proof')
    }
    if (request.protocolVersion < MIN_PHONE_API_VERSION) {
      return reject('incompatible')
    }
    const proof = fromBase64(request.proof, 64)
    if (!proof) {
      return reject('bad_proof')
    }
    const known = this.devices.get(request.deviceId)
    if (request.method === 'ticket') {
      const offer = this.offers.get(request.deviceId)
      const presented = hashTicket(request.ticket)
      if (!presented) {
        return reject('bad_proof')
      }
      if (!offer) {
        return known ? reject('ticket_used') : reject('unknown_device')
      }
      if (!constantTimeEqual(presented, offer.ticketHash)) {
        return reject('bad_proof')
      }
      if (offer.expiresAt <= this.now()) {
        return reject('ticket_expired')
      }
      const deviceKey = fromBase64(request.deviceKey, 32)
      if (!deviceKey || !verifyProof('register', transcriptHash, deviceKey, proof)) {
        return reject('bad_proof')
      }
      this.offers.delete(request.deviceId)
      const device: PairedDevice = { deviceKey: request.deviceKey, name: request.deviceName, pairedAt: this.now() }
      this.devices.set(request.deviceId, device)
      this.options.onPaired?.(request.deviceId, device)
    } else {
      if (!known) {
        return reject('unknown_device')
      }
      if (known.revoked) {
        return reject('revoked')
      }
      const deviceKey = fromBase64(known.deviceKey, 32)
      if (!deviceKey || !verifyProof('auth', transcriptHash, deviceKey, proof)) {
        return reject('bad_proof')
      }
    }
    const api = this.options.phoneApi ?? { protocolVersion: 1, minPhoneVersion: MIN_PHONE_API_VERSION }
    return {
      reply: { type: 'authenticated', deviceId: request.deviceId, ...api },
      deviceId: request.deviceId
    }
  }

  /** @internal One JSON-RPC request; null means no answer. */
  answer(method: string, params: unknown): Answer | Promise<Answer> | null {
    this.calls.push(method)
    if (this.silent) {
      return null
    }
    if (method === 'protocol/handshake' && this.options.refuseRpcAt) {
      const asked = (params as { protocolVersion?: unknown } | undefined)?.protocolVersion
      return {
        error: {
          code: RPC_CODES.incompatibleProtocol,
          message: 'client and server protocol versions do not meet',
          data: { clientProtocolVersion: asked, serverProtocolVersion: this.options.refuseRpcAt }
        }
      }
    }
    if (method === 'protocol/handshake') {
      return {
        result: {
          protocolVersion: this.options.rpcVersion ?? PROTOCOL_VERSION,
          server: { name: 'bridged', version: this.options.serverVersion ?? '0.0.0-mock' },
          capabilities: ['health', 'protocol']
        }
      }
    }
    let handled: unknown
    try {
      handled = this.options.handle?.(method, params)
    } catch (error) {
      return refusal(error)
    }
    if (handled instanceof Promise) {
      return handled.then((result: unknown) => ({ result }), refusal)
    }
    if (handled !== undefined) {
      return { result: handled }
    }
    if (method === 'health/health') {
      return { result: { ok: true, version: this.options.serverVersion ?? '0.0.0-mock' } }
    }
    return { error: { code: RPC_CODES.methodNotFound, message: 'The method is not in the registry' } }
  }
}

type Stage = 'hello' | 'auth' | 'open' | 'closed'

export class MacConnection {
  deviceId: string | null = null
  private stage: Stage = 'hello'
  private session: PhoneLinkSession | null = null
  private handshaken = false

  constructor(
    private readonly mac: MockMac,
    private readonly peer: MacPeer
  ) {}

  onText(text: string): void {
    if (this.stage !== 'hello' || utf8(text).length > MAX_HANDSHAKE_TEXT_BYTES) {
      this.close()
      return
    }
    try {
      const { readyText, session, context } = respondToHello({
        hostSecret: this.mac.hostSecret,
        helloText: text
      })
      if (context.transport !== 'direct') {
        this.close()
        return
      }
      this.session = session
      this.stage = 'auth'
      this.peer.sendText(readyText)
    } catch {
      this.close()
    }
  }

  onBinary(bytes: Uint8Array): void {
    const session = this.session
    if (!session || (this.stage !== 'auth' && this.stage !== 'open')) {
      this.close()
      return
    }
    let text: string | null
    try {
      const frame = session.open(bytes)
      text = frame.kind === 'text' ? fromUtf8(frame.payload) : null
    } catch {
      text = null
    }
    if (text === null) {
      this.close()
      return
    }
    if (this.stage === 'auth') {
      const { reply, deviceId } = this.mac.signIn(text, session.transcriptHash)
      this.send(JSON.stringify(reply))
      if (reply.type === 'rejected' || !deviceId) {
        this.close()
        return
      }
      this.deviceId = deviceId
      this.stage = 'open'
      return
    }
    this.onRequest(text)
  }

  onClose(): void {
    this.stage = 'closed'
    this.mac.forget(this)
  }

  notify(method: string, params?: unknown): void {
    if (this.stage === 'open' && this.handshaken) {
      this.send(JSON.stringify(params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params }))
    }
  }

  close(): void {
    if (this.stage === 'closed') {
      return
    }
    this.stage = 'closed'
    this.mac.forget(this)
    this.peer.close()
  }

  private onRequest(text: string): void {
    let request: { id?: unknown; method?: unknown; params?: unknown }
    try {
      request = JSON.parse(text) as typeof request
    } catch {
      this.close()
      return
    }
    if (typeof request.method !== 'string' || typeof request.id !== 'number') {
      this.close()
      return
    }
    if (!this.handshaken && request.method !== 'protocol/handshake') {
      this.reply(request.id, { error: { code: RPC_CODES.unauthorized, message: 'The connection has not authenticated' } })
      return
    }
    const answer = this.mac.answer(request.method, request.params)
    if (!answer) {
      return
    }
    const { id } = request
    if (answer instanceof Promise) {
      void answer.then((late) => this.reply(id, late))
      return
    }
    if (request.method === 'protocol/handshake' && 'result' in answer) {
      this.handshaken = true
    }
    this.reply(request.id, answer)
  }

  private reply(id: number, answer: Answer): void {
    this.send(JSON.stringify({ jsonrpc: '2.0', id, ...answer }))
  }

  private send(text: string): void {
    if (this.session && this.stage !== 'closed') {
      this.peer.sendBinary(this.session.sealText(text))
    }
  }
}
