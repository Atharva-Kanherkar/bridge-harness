import { describe, expect, it } from 'vitest'
import { toBase64, toBase64Url, utf8 } from '../transport/encryption/bytes'
import { decodePairingOffer, encodePairingLink, isEndpoint, PAIRING_LINK_PREFIX, type PairingOffer } from './pairing-offer'

const NOW = 1_800_000_000_000

function offer(): PairingOffer {
  return {
    v: 2,
    macName: 'Studio Mac',
    endpoints: ['ws://192.168.1.20:4319'],
    hostKey: toBase64(new Uint8Array(32).fill(9)),
    deviceId: 'ph_01',
    ticket: toBase64Url(new Uint8Array(32).fill(3)),
    expiresAt: NOW + 60_000
  }
}

describe('pairing offer', () => {
  it('reads a link, a bare code and a padded paste', () => {
    const link = encodePairingLink(offer())
    expect(decodePairingOffer(link, NOW)).toEqual({ ok: true, offer: offer() })
    expect(decodePairingOffer(link.slice(PAIRING_LINK_PREFIX.length), NOW)).toEqual({ ok: true, offer: offer() })
    expect(decodePairingOffer(`  ${link}\n`, NOW)).toEqual({ ok: true, offer: offer() })
    expect(decodePairingOffer(link.replace('bridge-companion://pair', 'BRIDGE-COMPANION://Pair/'), NOW).ok).toBe(true)
  })

  it('tells an old Mac to update', () => {
    expect(decodePairingOffer('bridge-companion://pair?v=1&cloud=x&hub=h&code=', NOW)).toEqual({
      ok: false,
      error: { code: 'unsupported_version', version: 1 }
    })
    const newer = toBase64Url(utf8(JSON.stringify({ ...offer(), v: 3 })))
    expect(decodePairingOffer(newer, NOW)).toEqual({ ok: false, error: { code: 'unsupported_version', version: 3 } })
  })

  it('reads a null relay as no relay', () => {
    const code = toBase64Url(utf8(JSON.stringify({ ...offer(), relay: null })))
    expect(decodePairingOffer(code, NOW)).toEqual({ ok: true, offer: offer() })
  })

  it('checks endpoints like the Mac', () => {
    expect(isEndpoint('ws://[fe80::1]:4319')).toBe(true)
    expect(isEndpoint('wss://mac.tail1234.ts.net:443/')).toBe(true)
    expect(isEndpoint('ws://[fe80::1]4319')).toBe(false)
    expect(isEndpoint('ws://host name:1')).toBe(false)
    expect(isEndpoint('ws://:4319')).toBe(false)
    expect(isEndpoint('ws://1.2.3.4:65536')).toBe(false)
  })
})
