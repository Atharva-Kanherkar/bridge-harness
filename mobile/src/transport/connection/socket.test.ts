// The whole path on a real socket: Node's WebSocket client (the same global
// the app uses) against the mock Mac on a loopback port. Real timers.

import { afterEach, describe, expect, it } from 'vitest'
import { targetFor } from '../../host-credentials/credential'
import { pairWithOffer } from '../../pairing/pair'
import { MockMac, type PairedDevice } from '../../testing/mock-mac/mac'
import { serveMockMac, type MockMacServer } from '../../testing/mock-mac/ws-server'
import { HostConnection, type ConnectionState } from './host-connection'
import { dialWebSocket } from './wire'

const servers: MockMacServer[] = []
const connections: HostConnection[] = []

afterEach(async () => {
  for (const connection of connections.splice(0)) {
    connection.stop()
  }
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function serve(mac: MockMac, port?: number): Promise<MockMacServer> {
  const server = await serveMockMac(mac, port === undefined ? {} : { port })
  servers.push(server)
  return server
}

function until(connection: HostConnection, status: ConnectionState['status'], timeoutMs = 8_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const check = (): boolean => {
      if (connection.getState().status === status) {
        stop()
        clearTimeout(timer)
        resolve()
        return true
      }
      return false
    }
    const timer = setTimeout(() => {
      stop()
      reject(new Error(`never reached ${status}; ended ${JSON.stringify(connection.getState())}`))
    }, timeoutMs)
    const stop = connection.subscribe(check)
    check()
  })
}

describe('over a real WebSocket', () => {
  it('pairs, signs in again with the device key, answers, and comes back after the Mac restarts', async () => {
    const saved: Record<string, PairedDevice> = {}
    const mac = new MockMac({ macName: 'Loopback', onPaired: (id, device) => void (saved[id] = device) })
    const server = await serve(mac)
    const endpoint = `ws://127.0.0.1:${server.port}`
    const { offer } = mac.createOffer([endpoint])

    const paired = await pairWithOffer({ offer, deviceName: 'Socket test', dial: dialWebSocket })
    expect(paired.ok).toBe(true)
    if (!paired.ok) {
      return
    }
    // The ticket worked once.
    expect(await pairWithOffer({ offer, deviceName: 'Again', dial: dialWebSocket })).toEqual({
      ok: false,
      error: { code: 'refused', reason: 'ticket_used' }
    })

    const connection = new HostConnection({
      target: targetFor(paired.credential),
      dial: dialWebSocket,
      client: { name: 'bridge-phone-test', version: '0.0.0' },
      jitter: () => 0
    })
    connections.push(connection)
    connection.start()
    await until(connection, 'online')
    await expect(connection.request('health/health')).resolves.toMatchObject({ ok: true })

    // The Mac quits: the phone notices and waits.
    await server.close()
    servers.splice(servers.indexOf(server), 1)
    await until(connection, 'waiting')

    // It comes back on the same port with the same key and paired phones.
    await serve(new MockMac({ macName: 'Loopback', devices: saved }), server.port)
    await until(connection, 'online')
    await expect(connection.request('health/health')).resolves.toMatchObject({ ok: true })
  }, 20_000)

  it('refuses a socket that speaks plaintext after sign-in', async () => {
    const mac = new MockMac()
    const server = await serve(mac)
    const { offer } = mac.createOffer([`ws://127.0.0.1:${server.port}`])
    const paired = await pairWithOffer({ offer, deviceName: 'Phone', dial: dialWebSocket })
    expect(paired.ok).toBe(true)
    if (!paired.ok) {
      return
    }
    const connection = new HostConnection({
      target: targetFor(paired.credential),
      dial: dialWebSocket,
      client: { name: 'bridge-phone-test', version: '0.0.0' },
      jitter: () => 0
    })
    connections.push(connection)
    connection.start()
    await until(connection, 'online')
    // A raw socket from someone without the device key gets no further than the hello.
    const raw = new WebSocket(`ws://127.0.0.1:${server.port}`)
    const closed = new Promise<number>((resolve) => {
      raw.addEventListener('close', (event) => resolve(event.code))
    })
    raw.addEventListener('open', () => raw.send('{"type":"auth"}'))
    expect(await closed).toBeGreaterThan(0)
    expect(mac.connections).toBe(1)
  }, 20_000)
})
