// Shared test setup: a Mac, a network to it, and a phone paired with it.

import { expect, vi } from 'vitest'
import { ConnectionLog } from '../diagnostics/connection-log'
import { targetFor, type HostCredential } from '../host-credentials/credential'
import { pairWithOffer } from '../pairing/pair'
import { HostConnection, type ConnectionState, type HostConnectionOptions } from '../transport/connection/host-connection'
import { MockMac, type MockMacOptions } from './mock-mac/mac'
import { memoryNetwork, type MemoryNetwork } from './mock-mac/memory-dial'

export const LAN = 'ws://10.0.0.2:4319'
export const BONJOUR = 'ws://studio.local:4319'

export async function pairedPhone(options: MockMacOptions = {}, endpoints: string[] = [LAN, BONJOUR]) {
  const mac = new MockMac({ macName: 'Studio', ...options })
  const network = memoryNetwork(mac)
  const { offer } = mac.createOffer(endpoints)
  const result = await pairWithOffer({ offer, deviceName: 'Test iPhone', dial: network.dial })
  if (!result.ok) {
    throw new Error(`pairing failed: ${JSON.stringify(result.error)}`)
  }
  network.dialed.length = 0
  network.peakAlive = network.alive
  return { mac, network, credential: result.credential, offer }
}

export function supervise(
  credential: HostCredential,
  network: MemoryNetwork,
  extra: Partial<HostConnectionOptions> = {}
): { connection: HostConnection; log: ConnectionLog } {
  const log = new ConnectionLog()
  const connection = new HostConnection({
    target: targetFor(credential),
    dial: network.dial,
    client: { name: 'bridge-phone-test', version: '0.0.0' },
    jitter: () => 0,
    log: (event, detail) => log.add(credential.hostId, event, detail),
    ...extra
  })
  return { connection, log }
}

/** Advance fake time in small steps until the connection reaches `status`. */
export async function reach(
  connection: HostConnection,
  status: ConnectionState['status'],
  budgetMs = 120_000
): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
  for (let spent = 0; connection.getState().status !== status; spent += 50) {
    if (spent >= budgetMs) {
      expect.fail(`never reached ${status}; ended ${JSON.stringify(connection.getState())}`)
    }
    await vi.advanceTimersByTimeAsync(50)
  }
}

/** The Mac closes every socket, and the phone hears it. */
export async function dropAll(mac: MockMac): Promise<void> {
  mac.closeAll()
  await vi.advanceTimersByTimeAsync(0)
}

export function events(log: ConnectionLog): string[] {
  return log.entries().map((entry) => (entry.detail ? `${entry.event} ${entry.detail}` : entry.event))
}
