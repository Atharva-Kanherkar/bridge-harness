import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatLog } from '../../diagnostics/connection-log'
import { BONJOUR, dropAll, events, LAN, pairedPhone, reach, supervise } from '../../testing/fixtures'
import { MockMac } from '../../testing/mock-mac/mac'
import { memoryNetwork } from '../../testing/mock-mac/memory-dial'
import { sha256Bytes } from '../encryption/primitives'
import { utf8 } from '../encryption/bytes'
import { isRequestError } from '../rpc/errors'
import { LIVENESS_IDLE_MS, LIVENESS_TIMEOUT_MS, THROTTLED_RETRY_MS } from './host-connection'
import { THROTTLE_FAILURES } from '../../testing/mock-mac/mac'
import { PHONE_RPC_VERSION } from './version-gate'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('host connection', () => {
  it('signs in with the device key, handshakes first, and goes online', async () => {
    const { mac, network, credential } = await pairedPhone({ serverVersion: '9.9.9' })
    const { connection } = supervise(credential, network)
    connection.start()
    await reach(connection, 'online')
    expect(mac.calls[0]).toBe('protocol/handshake')
    const state = connection.getState()
    expect(state).toMatchObject({ status: 'online', endpoint: LAN, mac: { serverVersion: '9.9.9' } })
    await expect(connection.request('health/health')).resolves.toMatchObject({ ok: true })
    const refused = await connection.request('settings/get_settings').catch((error: unknown) => error)
    expect(isRequestError(refused, 'rpc')).toBe(true)
  })

  it('dials the last good endpoint first, then the rest, and remembers what worked', async () => {
    const { network, credential } = await pairedPhone()
    const remembered: string[] = []
    network.reachable = new Set([LAN])
    const { connection } = supervise({ ...credential, lastGoodEndpoint: BONJOUR }, network, {
      onLastGoodEndpoint: (endpoint) => remembered.push(endpoint)
    })
    connection.start()
    await reach(connection, 'online')
    expect(network.dialed).toEqual([BONJOUR, LAN])
    expect(remembered).toEqual([LAN])
  })

  it('never has two sockets opening at once, however often it is asked', async () => {
    const { network, credential } = await pairedPhone()
    network.reachable = new Set()
    const { connection } = supervise(credential, network)
    connection.start()
    for (let index = 0; index < 20; index++) {
      connection.networkChanged()
      connection.reconnect()
      connection.setForeground(index % 2 === 0)
      connection.setForeground(true)
      await vi.advanceTimersByTimeAsync(index * 37)
    }
    network.reachable = null
    connection.networkChanged()
    await reach(connection, 'online')
    expect(network.peakAlive).toBe(1)
  })

  it('backs off while the Mac is away, and tries at once on a network change', async () => {
    const { network, credential } = await pairedPhone()
    network.reachable = new Set()
    const { connection, log } = supervise(credential, network)
    connection.start()
    await vi.advanceTimersByTimeAsync(3_700)
    expect(events(log).filter((event) => event.startsWith('retry'))).toEqual([
      'retry unreachable in 250ms',
      'retry unreachable in 500ms',
      'retry unreachable in 1000ms',
      'retry unreachable in 2000ms'
    ])
    const dialsBefore = network.dialed.length
    network.reachable = null
    connection.networkChanged()
    await vi.advanceTimersByTimeAsync(0)
    expect(network.dialed.length).toBe(dialsBefore + 1)
    await reach(connection, 'online', 0)
  })

  it('closes in the background and dials nothing until the foreground', async () => {
    const { mac, network, credential } = await pairedPhone()
    const { connection } = supervise(credential, network)
    connection.start()
    await reach(connection, 'online')
    connection.setForeground(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(connection.getState()).toEqual({ status: 'paused' })
    expect(mac.connections).toBe(0)
    const dials = network.dialed.length
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(network.dialed.length).toBe(dials)
    await expect(connection.request('health/health')).rejects.toSatisfy((error) => isRequestError(error, 'offline'))
    connection.setForeground(true)
    await reach(connection, 'online', 0)
  })

  it('gives up a dial still signing in when the app goes to the background, and dials at once on return', async () => {
    const { network, credential } = await pairedPhone()
    const realDial = network.dial
    let hang = true
    let hungOpen = 0
    network.dial = (url, wireEvents) => {
      if (!hang) {
        return realDial(url, wireEvents)
      }
      // A socket that opens nothing and never answers, as on a Wi-Fi that drops packets.
      hungOpen++
      return { sendText: () => {}, sendBinary: () => {}, close: () => hungOpen-- }
    }
    const { connection } = supervise(credential, network)
    connection.start()
    await vi.advanceTimersByTimeAsync(100)
    expect(connection.getState().status).toBe('connecting')
    expect(hungOpen).toBe(1)
    connection.setForeground(false)
    expect(hungOpen).toBe(0)
    hang = false
    connection.setForeground(true)
    // Well inside the dial's 10 s deadline: the abandoned dial does not hold the next one back.
    await reach(connection, 'online', 500)
  })

  it('a drop fails pending requests without resending them, then reconnects', async () => {
    const { mac, network, credential } = await pairedPhone()
    const { connection, log } = supervise(credential, network)
    connection.start()
    await reach(connection, 'online')
    mac.silent = true
    const pending = connection.request('sessions/list_sessions').catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)
    mac.silent = false
    mac.closeAll()
    expect(isRequestError(await pending, 'disconnected')).toBe(true)
    await reach(connection, 'online')
    expect(mac.calls.filter((method) => method === 'sessions/list_sessions')).toHaveLength(1)
    expect(events(log)).toContain('retry dropped in 250ms')
  })

  it('pings a quiet line and redials when the Mac stops answering', async () => {
    const { mac, network, credential } = await pairedPhone()
    const { connection, log } = supervise(credential, network)
    connection.start()
    await reach(connection, 'online')
    // A quiet Mac that answers the ping stays connected.
    await vi.advanceTimersByTimeAsync(LIVENESS_IDLE_MS + 10)
    expect(mac.calls.filter((method) => method === 'health/health')).toHaveLength(1)
    expect(connection.getState().status).toBe('online')
    // One that hangs is dropped after the ping's timeout.
    mac.silent = true
    await vi.advanceTimersByTimeAsync(LIVENESS_IDLE_MS + LIVENESS_TIMEOUT_MS + 10)
    expect(events(log)).toContain('watchdog timeout')
    mac.silent = false
    await reach(connection, 'online')
  })

  it('a slow call is not a dead line: no ping waits behind it', async () => {
    const { mac, network, credential } = await pairedPhone({
      handle: (method) =>
        method === 'sessions/submit_input' ? new Promise((resolve) => setTimeout(() => resolve('started'), 45_000)) : undefined
    })
    const { connection } = supervise(credential, network)
    connection.start()
    await reach(connection, 'online')
    const slow = connection.request('sessions/submit_input')
    await vi.advanceTimersByTimeAsync(44_000)
    expect(mac.calls).not.toContain('health/health')
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(slow).resolves.toBe('started')
    expect(connection.getState().status).toBe('online')
    // Then the line is watched as before.
    await vi.advanceTimersByTimeAsync(LIVENESS_IDLE_MS + 10)
    expect(mac.calls).toContain('health/health')
  })

  it('a revoked phone stops trying and says so', async () => {
    const { mac, network, credential } = await pairedPhone()
    const { connection } = supervise(credential, network)
    connection.start()
    await reach(connection, 'online')
    mac.revoke(credential.deviceId)
    await reach(connection, 'blocked')
    expect(connection.getState()).toEqual({ status: 'blocked', reason: 'revoked' })
    const dials = network.dialed.length
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    connection.networkChanged()
    connection.setForeground(false)
    connection.setForeground(true)
    expect(network.dialed.length).toBe(dials)
    expect(connection.getState().status).toBe('blocked')
  })

  it('a Mac that throttled this address is waited out, not taken for unreachable', async () => {
    const { mac, network, credential } = await pairedPhone()
    // Someone else on the Wi-Fi guessing: the Mac shuts the address out.
    for (let index = 0; index < THROTTLE_FAILURES; index++) {
      mac.signIn('not a sign-in', new Uint8Array(32))
    }
    const { connection, log } = supervise(credential, network)
    connection.start()
    await reach(connection, 'waiting')
    expect(connection.getState()).toMatchObject({ status: 'waiting', reason: 'throttled' })
    expect(events(log)).toContain(`retry throttled in ${THROTTLED_RETRY_MS}ms`)
    // One knock, then quiet until the wait is over: no backoff through the block.
    const dials = network.dialed.length
    await vi.advanceTimersByTimeAsync(THROTTLED_RETRY_MS - 1)
    expect(network.dialed.length).toBe(dials)
    await reach(connection, 'online')
  })

  it('a Mac with another host key at the same address is never trusted', async () => {
    const { credential } = await pairedPhone()
    const impostor = new MockMac({ hostSecret: sha256Bytes(utf8('another mac')) })
    const { connection } = supervise(credential, memoryNetwork(impostor))
    connection.start()
    await reach(connection, 'blocked')
    expect(connection.getState()).toEqual({ status: 'blocked', reason: 'mac_key_changed' })
    expect(impostor.calls).toEqual([])
  })

  it('says which side to update when the versions do not meet', async () => {
    const phoneTooOld = await pairedPhone()
    const newerMac = new MockMac({
      hostSecret: phoneTooOld.mac.hostSecret,
      devices: phoneTooOld.mac.paired(),
      phoneApi: { protocolVersion: 2, minPhoneVersion: 2 }
    })
    const first = supervise(phoneTooOld.credential, memoryNetwork(newerMac))
    first.connection.start()
    await reach(first.connection, 'blocked')
    expect(first.connection.getState()).toEqual({ status: 'blocked', reason: 'update_phone' })

    const nextMajor = new MockMac({
      hostSecret: phoneTooOld.mac.hostSecret,
      devices: phoneTooOld.mac.paired(),
      rpcVersion: { major: 0, minor: 50 }
    })
    const second = supervise(phoneTooOld.credential, memoryNetwork(nextMajor))
    second.connection.start()
    await reach(second.connection, 'blocked')
    expect(second.connection.getState()).toEqual({ status: 'blocked', reason: 'update_mac' })

    // A refused handshake names the Mac's version: the side behind is the one to update.
    for (const [refuseRpcAt, reason] of [
      [{ major: 1, minor: PHONE_RPC_VERSION.minor - 1 }, 'update_mac'],
      [{ major: 1, minor: PHONE_RPC_VERSION.minor }, 'update_phone'],
      [{ major: 2, minor: 0 }, 'update_phone']
    ] as const) {
      const refusing = new MockMac({ hostSecret: phoneTooOld.mac.hostSecret, devices: phoneTooOld.mac.paired(), refuseRpcAt })
      const run = supervise(phoneTooOld.credential, memoryNetwork(refusing))
      run.connection.start()
      await reach(run.connection, 'blocked')
      expect(run.connection.getState()).toEqual({ status: 'blocked', reason })
    }
  })

  it('streams hear notifications and resume once after each reconnect', async () => {
    const { mac, network, credential } = await pairedPhone()
    const { connection } = supervise(credential, network)
    connection.start()
    await reach(connection, 'online')
    const heard: unknown[] = []
    const resume = vi.fn<() => Promise<void>>(async () => {
      await connection.request('health/health')
    })
    const stop = connection.streams.add({ method: 'attention/changed', onEvent: (params) => heard.push(params), resume })
    mac.notify('attention/changed', { unread: 2 })
    mac.notify('agent-event', { ignored: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(heard).toEqual([{ unread: 2 }])
    expect(resume).not.toHaveBeenCalled()

    await dropAll(mac)
    await reach(connection, 'online')
    await vi.advanceTimersByTimeAsync(0)
    expect(resume).toHaveBeenCalledTimes(1)

    stop()
    await dropAll(mac)
    await reach(connection, 'online')
    await vi.advanceTimersByTimeAsync(0)
    expect(resume).toHaveBeenCalledTimes(1)
  })

  it('stop closes the socket for good', async () => {
    const { mac, network, credential } = await pairedPhone()
    const { connection } = supervise(credential, network)
    connection.start()
    await reach(connection, 'online')
    connection.stop()
    await vi.advanceTimersByTimeAsync(0)
    expect(mac.connections).toBe(0)
    connection.reconnect()
    connection.networkChanged()
    connection.setForeground(false)
    connection.setForeground(true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(connection.getState()).toEqual({ status: 'stopped' })
    expect(mac.connections).toBe(0)
  })

  it('logs no secret: no device id, ticket, key or seed', async () => {
    const { mac, network, credential, offer } = await pairedPhone()
    const { connection, log } = supervise(credential, network)
    connection.start()
    await reach(connection, 'online')
    await dropAll(mac)
    await reach(connection, 'online')
    mac.revoke(credential.deviceId)
    await reach(connection, 'blocked')
    const text = formatLog(log.entries())
    expect(text.length).toBeGreaterThan(0)
    for (const secret of [credential.deviceId, credential.deviceKeySeed, credential.hostKey, offer.ticket]) {
      expect(text).not.toContain(secret)
    }
  })
})
