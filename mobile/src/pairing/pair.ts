// Pairing: sign in once with the offer's ticket and a fresh device key, and
// turn the answer into a credential for the Keychain.
//
// The ticket works once, so the endpoints are tried one at a time and never
// together. An endpoint that answers with another host key is some other
// machine at a stale address; it is skipped, never trusted.

import { DeviceKey, type RejectCode } from '../transport/encryption/auth'
import { isDisplayName, toBase64 } from '../transport/encryption/bytes'
import { MAX_DEVICE_NAME_CHARS } from '../transport/encryption/constants'
import type { RandomBytes } from '../transport/encryption/primitives'
import type { LogEvent } from '../diagnostics/connection-log'
import { systemClock, type Clock } from '../transport/clock'
import { describeFailure, openSession, SessionError } from '../transport/connection/session'
import { SESSION_DEADLINE_MS } from '../transport/connection/host-connection'
import { gateSignIn } from '../transport/connection/version-gate'
import type { Dial } from '../transport/connection/wire'
import { hostIdFor, type HostCredential } from '../host-credentials/credential'
import { offerHostKey, type PairingOffer } from './pairing-offer'

export type PairError =
  | { code: 'expired' }
  | { code: 'unreachable' }
  | { code: 'mac_key_changed' }
  | { code: 'refused'; reason: RejectCode }
  | { code: 'update'; side: 'mac' | 'phone' }

export type PairResult = { ok: true; credential: HostCredential } | { ok: false; error: PairError }

/** A name the Mac accepts: the phone's model, trimmed and capped, or "iPhone". */
export function deviceNameFor(candidate: string | null | undefined): string {
  const name = Array.from((candidate ?? '').trim()).slice(0, MAX_DEVICE_NAME_CHARS).join('')
  return isDisplayName(name, MAX_DEVICE_NAME_CHARS) ? name : 'iPhone'
}

export async function pairWithOffer(args: {
  offer: PairingOffer
  deviceName: string
  dial: Dial
  clock?: Clock
  random?: RandomBytes
  log?: (event: LogEvent, detail?: string) => void
}): Promise<PairResult> {
  const clock = args.clock ?? systemClock
  const { offer } = args
  const hostKey = offerHostKey(offer)
  if (!hostKey) {
    return { ok: false, error: { code: 'unreachable' } }
  }
  const hostId = hostIdFor(hostKey)
  const log = (event: LogEvent, detail?: string): void => args.log?.(event, detail)
  const { key, seed } = DeviceKey.generate(args.random)
  let sawOtherMac = false
  let sawThisMac = false

  for (const endpoint of offer.endpoints) {
    if (clock.now() >= offer.expiresAt) {
      return { ok: false, error: { code: 'expired' } }
    }
    log('pair_dial', endpoint)
    try {
      const session = await openSession({
        dial: args.dial,
        endpoint,
        hostKey,
        signIn: {
          method: 'ticket',
          device: key,
          deviceId: offer.deviceId,
          ticket: offer.ticket,
          deviceName: deviceNameFor(args.deviceName)
        },
        timeoutMs: SESSION_DEADLINE_MS,
        clock,
        ...(args.random ? { random: args.random } : {}),
        onLine: () => {},
        onClose: () => {}
      })
      // Paired. The supervisor signs in again with the device key; this
      // socket's only job was to register it.
      session.close()
      const gate = gateSignIn(session.signIn)
      if (!gate.ok) {
        log('pair_failed', `update_${gate.update}`)
        return { ok: false, error: { code: 'update', side: gate.update } }
      }
      log('paired', endpoint)
      return {
        ok: true,
        credential: {
          v: 1,
          hostId,
          macName: offer.macName,
          hostKey: offer.hostKey,
          deviceId: offer.deviceId,
          deviceKeySeed: toBase64(seed),
          endpoints: [...offer.endpoints],
          lastGoodEndpoint: endpoint,
          pairedAt: clock.now()
        }
      }
    } catch (error) {
      if (!(error instanceof SessionError)) {
        throw error
      }
      const failure = error.failure
      log('pair_failed', `${endpoint} ${describeFailure(failure)}`)
      if (failure.kind === 'refused') {
        if (failure.code === 'incompatible') {
          return { ok: false, error: { code: 'update', side: 'phone' } }
        }
        return { ok: false, error: { code: 'refused', reason: failure.code } }
      }
      if (failure.kind === 'handshake' && failure.code === 'host_key_mismatch') {
        sawOtherMac = true
      } else if (failure.kind !== 'unreachable') {
        sawThisMac = true
      }
    }
  }
  return { ok: false, error: { code: sawOtherMac && !sawThisMac ? 'mac_key_changed' : 'unreachable' } }
}
