import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BONJOUR, LAN } from '../testing/fixtures'
import { MockMac, THROTTLE_FAILURES } from '../testing/mock-mac/mac'
import { pairErrorText } from '../components/status'
import { memoryNetwork } from '../testing/mock-mac/memory-dial'
import { parseCredential, hostIdFor } from '../host-credentials/credential'
import { sha256Bytes } from '../transport/encryption/primitives'
import { fromBase64, utf8 } from '../transport/encryption/bytes'
import { hostKeyFingerprint } from './fingerprint'
import { deviceNameFor, pairWithOffer } from './pair'
import { OfferHolder } from './pending-offer'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('pairing', () => {
  it('registers a fresh device key and returns a credential the Keychain accepts', async () => {
    const mac = new MockMac({ macName: 'Studio' })
    const network = memoryNetwork(mac)
    const { offer } = mac.createOffer([LAN, BONJOUR])
    const result = await pairWithOffer({ offer, deviceName: '  Ada’s iPhone  ', dial: network.dial })
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    const credential = result.credential
    expect(parseCredential(JSON.stringify(credential))).toEqual(credential)
    expect(credential).toMatchObject({
      hostId: hostIdFor(mac.hostKey),
      macName: 'Studio',
      deviceId: offer.deviceId,
      endpoints: [LAN, BONJOUR],
      lastGoodEndpoint: LAN
    })
    expect(mac.paired()[offer.deviceId]?.name).toBe('Ada’s iPhone')
    // The pairing socket is closed; the supervisor opens its own.
    await vi.advanceTimersByTimeAsync(0)
    expect(network.alive).toBe(0)
  })

  it('tries the endpoints one at a time and skips a machine with another key', async () => {
    const mac = new MockMac()
    const impostor = new MockMac({ hostSecret: sha256Bytes(utf8('stale address')) })
    const real = memoryNetwork(mac)
    const stale = memoryNetwork(impostor)
    let alive = 0
    let peak = 0
    const { offer } = mac.createOffer(['ws://10.0.0.9:4319', LAN, BONJOUR])
    const result = await pairWithOffer({
      offer,
      deviceName: 'Phone',
      dial: (url, events) => {
        alive++
        peak = Math.max(peak, alive)
        const close = events.close
        const wire = (url === 'ws://10.0.0.9:4319' ? stale : real).dial(url, {
          ...events,
          close: (reason) => {
            alive--
            close(reason)
          }
        })
        return wire
      }
    })
    expect(result).toMatchObject({ ok: true, credential: { lastGoodEndpoint: LAN } })
    expect(peak).toBe(1)
    expect(real.dialed).toEqual([LAN])
  })

  it('a used code, an expired one and an unreachable Mac each say so', async () => {
    const mac = new MockMac()
    const network = memoryNetwork(mac)
    const { offer } = mac.createOffer([LAN])
    expect((await pairWithOffer({ offer, deviceName: 'A', dial: network.dial })).ok).toBe(true)
    expect(await pairWithOffer({ offer, deviceName: 'B', dial: network.dial })).toEqual({
      ok: false,
      error: { code: 'refused', reason: 'ticket_used' }
    })

    const short = mac.createOffer([LAN], 60_000).offer
    vi.setSystemTime(Date.now() + 61_000)
    expect(await pairWithOffer({ offer: short, deviceName: 'C', dial: network.dial })).toEqual({
      ok: false,
      error: { code: 'expired' }
    })

    const fresh = mac.createOffer([LAN]).offer
    network.reachable = new Set()
    expect(await pairWithOffer({ offer: fresh, deviceName: 'D', dial: network.dial })).toEqual({
      ok: false,
      error: { code: 'unreachable' }
    })
  })

  it('a Mac that throttled this address says to wait, not to check the network', async () => {
    const mac = new MockMac()
    const { offer } = mac.createOffer([LAN, BONJOUR])
    for (let index = 0; index < THROTTLE_FAILURES; index++) {
      mac.signIn('not a sign-in', new Uint8Array(32))
    }
    const network = memoryNetwork(mac)
    const result = await pairWithOffer({ offer, deviceName: 'Phone', dial: network.dial })
    expect(result).toEqual({ ok: false, error: { code: 'refused', reason: 'throttled' } })
    expect(network.dialed).toEqual([LAN])
    expect(pairErrorText({ code: 'refused', reason: 'throttled' })).toBe('Too many tries. Wait a minute, then try again.')
  })

  it('a code whose every address reaches another Mac says the key changed', async () => {
    const mac = new MockMac()
    const impostor = new MockMac({ hostSecret: sha256Bytes(utf8('elsewhere')) })
    const { offer } = mac.createOffer([LAN, BONJOUR])
    expect(await pairWithOffer({ offer, deviceName: 'Phone', dial: memoryNetwork(impostor).dial })).toEqual({
      ok: false,
      error: { code: 'mac_key_changed' }
    })
  })

  it('an older Mac that refuses this phone says to update the phone', async () => {
    const mac = new MockMac({ phoneApi: { protocolVersion: 2, minPhoneVersion: 2 } })
    const { offer } = mac.createOffer([LAN])
    expect(await pairWithOffer({ offer, deviceName: 'Phone', dial: memoryNetwork(mac).dial })).toEqual({
      ok: false,
      error: { code: 'update', side: 'phone' }
    })
  })

  it('sends a name the Mac accepts', () => {
    expect(deviceNameFor('iPhone 17 Pro')).toBe('iPhone 17 Pro')
    expect(deviceNameFor('   ')).toBe('iPhone')
    expect(deviceNameFor(null)).toBe('iPhone')
    expect(deviceNameFor('bad\u0007name')).toBe('iPhone')
    expect(Array.from(deviceNameFor('x'.repeat(300)))).toHaveLength(100)
  })
})

describe('pending offer', () => {
  it('holds one offer in memory until it expires or is dropped', () => {
    const holder = new OfferHolder()
    const mac = new MockMac()
    const { offer } = mac.createOffer([LAN], 60_000)
    holder.hold(offer)
    expect(holder.peek(Date.now())).toBe(offer)
    expect(holder.peek(offer.expiresAt)).toBeNull()
    holder.hold(offer)
    holder.drop()
    expect(holder.peek(Date.now())).toBeNull()
  })
})

describe('fingerprint', () => {
  it('is four groups of four hex digits from the key hash', () => {
    const key = fromBase64('Kn5wdhAKXCQVJDUbmcLsPwkbsj06g7vOkkSOVwUbz1c=', 32)
    expect(key).not.toBeNull()
    const fingerprint = hostKeyFingerprint(key ?? new Uint8Array(32))
    expect(fingerprint).toMatch(/^[0-9a-f]{4}( [0-9a-f]{4}){3}$/)
    expect(fingerprint.replaceAll(' ', '')).toBe(hostIdFor(key ?? new Uint8Array(32)))
  })
})
