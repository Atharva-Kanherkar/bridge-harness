import { describe, expect, it } from 'vitest'
import { BACKOFF_MAX_MS, backoffStep, reconnectDelay } from './backoff'
import { endpointOrder } from './host-connection'
import { PROTOCOL_VERSION } from '@bridge/shared'
import { gateHandshake, gateHandshakeError, gateSignIn, PHONE_RPC_VERSION } from './version-gate'

describe('reconnect schedule', () => {
  it('doubles from half a second and stops at thirty', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 100].map(backoffStep)).toEqual([
      500, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000
    ])
    expect(backoffStep(0)).toBe(500)
    expect(backoffStep(Number.MAX_SAFE_INTEGER)).toBe(BACKOFF_MAX_MS)
  })

  it('waits between half the step and the full step, never zero', () => {
    for (const attempt of [1, 3, 9]) {
      const step = backoffStep(attempt)
      expect(reconnectDelay(attempt, () => 0)).toBe(step / 2)
      expect(reconnectDelay(attempt, () => 0.999999)).toBeLessThanOrEqual(step)
      expect(reconnectDelay(attempt, () => 0.5)).toBe(step * 0.75)
    }
    // A broken random source cannot make it immediate or unbounded.
    expect(reconnectDelay(1, () => -5)).toBe(250)
    expect(reconnectDelay(1, () => 7)).toBe(500)
  })
})

describe('endpoint order', () => {
  const offer = ['ws://10.0.0.2:4319', 'ws://100.64.1.2:4319', 'ws://studio.local:4319']

  it('puts the last good endpoint first and keeps the rest in order', () => {
    expect(endpointOrder('ws://studio.local:4319', offer)).toEqual([
      'ws://studio.local:4319',
      'ws://10.0.0.2:4319',
      'ws://100.64.1.2:4319'
    ])
  })

  it('ignores a last good endpoint the Mac never offered', () => {
    expect(endpointOrder('ws://evil.example:1', offer)).toEqual(offer)
    expect(endpointOrder(undefined, offer)).toEqual(offer)
  })
})

/** The Mac's refusal of this app's handshake, from a Mac at `major.minor`. */
function refused(major: number, minor: number) {
  return gateHandshakeError(2000, {
    clientProtocolVersion: PHONE_RPC_VERSION,
    serverProtocolVersion: { major, minor }
  })
}

function answer(major: number) {
  return { protocolVersion: { major, minor: 95 }, server: { name: 'bridged', version: '1.2.3' }, capabilities: [] }
}

describe('version gate', () => {
  // A Mac refuses any client below its newest minimum-client boundary, which
  // can be as new as the protocol itself. Pinning an older minor here once
  // left every current Mac answering "Update Bridge on this phone".
  it('asks for the protocol its shared code was built with', () => {
    expect(PHONE_RPC_VERSION).toEqual(PROTOCOL_VERSION)
  })

  it('lets matching versions through', () => {
    expect(gateSignIn({ protocolVersion: 1, minPhoneVersion: 1 })).toEqual({ ok: true })
    expect(gateSignIn({ protocolVersion: 3, minPhoneVersion: 1 })).toEqual({ ok: true })
  })

  it('says which side to update', () => {
    expect(gateSignIn({ protocolVersion: 0, minPhoneVersion: 0 })).toEqual({ ok: false, update: 'mac' })
    expect(gateSignIn({ protocolVersion: 2, minPhoneVersion: 2 })).toEqual({ ok: false, update: 'phone' })
    expect(gateSignIn({ protocolVersion: 2, minPhoneVersion: 2 }, 2)).toEqual({ ok: true })
  })

  it('checks the JSON-RPC handshake answer', () => {
    expect(gateHandshake(answer(1))).toEqual({ ok: true, serverVersion: '1.2.3', protocol: { major: 1, minor: 95 } })
    expect(gateHandshake(answer(2))).toEqual({ ok: false, update: 'phone' })
    expect(gateHandshake(answer(0))).toEqual({ ok: false, update: 'mac' })
    expect(gateHandshake({ nope: true })).toEqual({ ok: false, update: null })
    expect(gateHandshakeError(2000)).toEqual({ ok: false, update: 'mac' })
    expect(gateHandshakeError(-32603)).toBeNull()
  })

  it('reads which side is behind from a refused handshake', () => {
    const { major, minor } = PHONE_RPC_VERSION
    // An older Mac: before the phone link, or an older major.
    expect(refused(major, minor - 1)).toEqual({ ok: false, update: 'mac' })
    expect(refused(major - 1, minor + 10)).toEqual({ ok: false, update: 'mac' })
    // A newer Mac that still refuses: a new major, or a raised minimum.
    expect(refused(major + 1, 0)).toEqual({ ok: false, update: 'phone' })
    expect(refused(major, minor + 7)).toEqual({ ok: false, update: 'phone' })
    expect(refused(major, minor)).toEqual({ ok: false, update: 'phone' })
    // Nothing to read: the Mac.
    expect(gateHandshakeError(2000, { serverProtocolVersion: 'new' })).toEqual({ ok: false, update: 'mac' })
    expect(gateHandshakeError(2000, null)).toEqual({ ok: false, update: 'mac' })
  })
})
