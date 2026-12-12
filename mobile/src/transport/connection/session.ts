// One signed-in socket to one endpoint (docs/phone-link.md): dial,
// `e2ee_hello`, `e2ee_ready`, the sealed sign-in, then one sealed JSON-RPC
// line per frame both ways. One deadline covers everything up to the
// sign-in reply; the caller spends what is left on `protocol/handshake`.

import {
  deviceKeyAuth,
  parseAuthReply,
  ticketAuth,
  type DeviceKey,
  type RejectCode
} from '../encryption/auth'
import { fromUtf8 } from '../encryption/bytes'
import { PHONE_API_VERSION } from '../encryption/constants'
import {
  createClientHandshake,
  HandshakeError,
  type ClientHandshake,
  type HandshakeErrorCode,
  type PhoneLinkSession
} from '../encryption/handshake'
import { directContext } from '../encryption/link-context'
import type { RandomBytes } from '../encryption/primitives'
import { systemClock, type Clock } from '../clock'
import type { Dial, Wire } from './wire'

export type SignIn =
  | { method: 'ticket'; device: DeviceKey; deviceId: string; ticket: string; deviceName: string }
  | { method: 'device-key'; device: DeviceKey; deviceId: string }

export type SessionFailure =
  /** The socket never opened: nothing listens there, or the Mac refused the upgrade. */
  | { kind: 'unreachable'; reason: string }
  /** It opened, then closed before sign-in finished. */
  | { kind: 'closed'; reason: string }
  | { kind: 'timeout' }
  | { kind: 'handshake'; code: HandshakeErrorCode | 'unexpected' }
  | { kind: 'refused'; code: RejectCode }
  /** An unreadable sign-in reply, or one for another device. */
  | { kind: 'protocol' }
  /** The caller gave up on it, so the socket closed early. */
  | { kind: 'cancelled' }

export class SessionError extends Error {
  constructor(readonly failure: SessionFailure) {
    super(`phone link session failed: ${describeFailure(failure)}`)
    this.name = 'SessionError'
  }
}

/** A short, secret-free description for the connection log. */
export function describeFailure(failure: SessionFailure): string {
  switch (failure.kind) {
    case 'unreachable':
    case 'closed':
      return `${failure.kind} (${failure.reason})`
    case 'handshake':
    case 'refused':
      return `${failure.kind} (${failure.code})`
    default:
      return failure.kind
  }
}

export type Session = {
  readonly endpoint: string
  readonly signIn: { protocolVersion: number; minPhoneVersion: number }
  /** Seal and send one line. False once the session is closed. */
  send: (line: string) => boolean
  close: () => void
}

export type OpenSessionArgs = {
  dial: Dial
  endpoint: string
  hostKey: Uint8Array
  signIn: SignIn
  timeoutMs: number
  clock?: Clock
  random?: RandomBytes
  /** Aborting it before sign-in finishes closes the socket and rejects as `cancelled`. */
  signal?: AbortSignal
  onLine: (line: string) => void
  /** Once, when an open session ends for any reason. */
  onClose: (reason: string) => void
}

type Stage = 'dialing' | 'hello' | 'auth' | 'open' | 'done'

/**
 * Sign in on `endpoint`. Resolves once the Mac accepted the sign-in; rejects
 * with a SessionError otherwise. The Dial must not fire events before it
 * returns (a real WebSocket never does).
 */
export function openSession(args: OpenSessionArgs): Promise<Session> {
  const clock = args.clock ?? systemClock
  return new Promise<Session>((resolve, reject) => {
    let stage: Stage = 'dialing'
    let handshake: ClientHandshake | null = null
    let link: PhoneLinkSession | null = null
    let wire: Wire | null = null

    const fail = (failure: SessionFailure): void => {
      if (stage === 'open' || stage === 'done') {
        return
      }
      stage = 'done'
      clock.clearTimeout(timer)
      args.signal?.removeEventListener('abort', cancel)
      wire?.close()
      reject(new SessionError(failure))
    }
    const cancel = (): void => fail({ kind: 'cancelled' })

    const end = (reason: string): void => {
      if (stage !== 'open') {
        return
      }
      stage = 'done'
      wire?.close()
      args.onClose(reason)
    }

    const timer = clock.setTimeout(() => fail({ kind: 'timeout' }), args.timeoutMs)

    const openFrame = (data: Uint8Array): string | null => {
      if (!link) {
        return null
      }
      try {
        const frame = link.open(data)
        return frame.kind === 'text' ? fromUtf8(frame.payload) : null
      } catch {
        return null
      }
    }

    const onAuthReply = (text: string | null): void => {
      const reply = text === null ? null : parseAuthReply(text)
      if (!reply) {
        fail({ kind: 'protocol' })
        return
      }
      if (reply.type === 'rejected') {
        fail({ kind: 'refused', code: reply.code })
        return
      }
      if (reply.deviceId !== args.signIn.deviceId) {
        fail({ kind: 'protocol' })
        return
      }
      stage = 'open'
      clock.clearTimeout(timer)
      args.signal?.removeEventListener('abort', cancel)
      const session = link
      resolve({
        endpoint: args.endpoint,
        signIn: { protocolVersion: reply.protocolVersion, minPhoneVersion: reply.minPhoneVersion },
        send: (line) => {
          if (stage !== 'open' || !session || !wire) {
            return false
          }
          try {
            wire.sendBinary(session.sealText(line))
            return true
          } catch {
            end('seal_failed')
            return false
          }
        },
        close: () => end('closed_by_phone')
      })
    }

    if (args.signal?.aborted) {
      cancel()
      return
    }
    args.signal?.addEventListener('abort', cancel)

    wire = args.dial(args.endpoint, {
      open: () => {
        if (stage !== 'dialing') {
          return
        }
        try {
          handshake = createClientHandshake({
            pinnedHostKey: args.hostKey,
            context: directContext(),
            ...(args.random ? { random: args.random } : {})
          })
        } catch {
          fail({ kind: 'handshake', code: 'unexpected' })
          return
        }
        stage = 'hello'
        wire?.sendText(handshake.helloText())
      },
      text: (data) => {
        if (stage === 'open') {
          end('plaintext_after_sign_in')
          return
        }
        if (stage !== 'hello' || !handshake) {
          fail({ kind: 'protocol' })
          return
        }
        try {
          link = handshake.finish(data)
        } catch (error) {
          fail({ kind: 'handshake', code: error instanceof HandshakeError ? error.code : 'unexpected' })
          return
        }
        const request =
          args.signIn.method === 'ticket'
            ? ticketAuth({
                device: args.signIn.device,
                transcriptHash: link.transcriptHash,
                deviceId: args.signIn.deviceId,
                ticket: args.signIn.ticket,
                deviceName: args.signIn.deviceName,
                protocolVersion: PHONE_API_VERSION
              })
            : deviceKeyAuth({
                device: args.signIn.device,
                transcriptHash: link.transcriptHash,
                deviceId: args.signIn.deviceId,
                protocolVersion: PHONE_API_VERSION
              })
        stage = 'auth'
        wire?.sendBinary(link.sealText(JSON.stringify(request)))
      },
      binary: (data) => {
        const text = openFrame(data)
        if (stage === 'auth') {
          onAuthReply(text)
        } else if (stage === 'open') {
          if (text === null) {
            end('bad_frame')
          } else {
            args.onLine(text)
          }
        } else {
          fail({ kind: 'protocol' })
        }
      },
      close: (reason) => {
        if (stage === 'open') {
          end(reason)
        } else {
          fail(stage === 'dialing' ? { kind: 'unreachable', reason } : { kind: 'closed', reason })
        }
      }
    })
  })
}
