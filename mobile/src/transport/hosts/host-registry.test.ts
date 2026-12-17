import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CredentialStore, type SecureStorage } from '../../host-credentials/credential-store'
import { targetFor } from '../../host-credentials/credential'
import { pairedPhone, reach } from '../../testing/fixtures'
import { HostConnection } from '../connection/host-connection'
import { HostRegistry } from './host-registry'

function memoryKeychain(): SecureStorage {
  const items = new Map<string, string>()
  return {
    getItem: async (key) => items.get(key) ?? null,
    setItem: async (key, value) => void items.set(key, value),
    deleteItem: async (key) => void items.delete(key)
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('host registry', () => {
  it('saves a pairing, connects it, and starts it again from the Keychain', async () => {
    const { mac, network, credential } = await pairedPhone()
    const keychain = memoryKeychain()
    const factory = (entry: typeof credential) =>
      new HostConnection({ target: targetFor(entry), dial: network.dial, client: { name: 'test', version: '0' }, jitter: () => 0 })
    const registry = new HostRegistry(new CredentialStore(keychain), factory)
    const entry = await registry.add(credential)
    await reach(entry.connection, 'online')
    expect(registry.list().map((host) => host.macName)).toEqual(['Studio'])

    // A fresh launch reads the Keychain.
    entry.connection.stop()
    const relaunched = new HostRegistry(new CredentialStore(keychain), factory)
    await relaunched.load()
    const again = relaunched.get(credential.hostId)
    expect(again).toBeDefined()
    if (again) {
      await reach(again.connection, 'online')
    }
    expect(mac.connections).toBe(1)
  })

  it('fans the app lifecycle out to every Mac, and a Mac added in the background waits', async () => {
    const { network, credential } = await pairedPhone()
    const registry = new HostRegistry(new CredentialStore(memoryKeychain()), (entry) =>
      new HostConnection({ target: targetFor(entry), dial: network.dial, client: { name: 'test', version: '0' }, jitter: () => 0 })
    )
    registry.setForeground(false)
    const entry = await registry.add(credential)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(entry.connection.getState()).toEqual({ status: 'paused' })
    expect(network.dialed).toEqual([])
    registry.setForeground(true)
    await reach(entry.connection, 'online')
  })

  it('a Mac the Keychain will not forget stays listed and connected, and the caller hears why', async () => {
    const { mac, network, credential } = await pairedPhone()
    const keychain = memoryKeychain()
    const registry = new HostRegistry(new CredentialStore({ ...keychain, deleteItem: async () => Promise.reject(new Error('locked')) }), (entry) =>
      new HostConnection({ target: targetFor(entry), dial: network.dial, client: { name: 'test', version: '0' }, jitter: () => 0 })
    )
    const entry = await registry.add(credential)
    await reach(entry.connection, 'online')
    await expect(registry.forget(credential.hostId)).rejects.toThrow('locked')
    expect(registry.list().map((host) => host.hostId)).toEqual([credential.hostId])
    expect(entry.connection.getState().status).toBe('online')
    expect(mac.connections).toBe(1)
  })

  it('a Keychain read that fails at launch is tried again on the next foreground', async () => {
    const { network, credential } = await pairedPhone()
    const keychain = memoryKeychain()
    await new CredentialStore(keychain).save(credential)
    let locked = true
    const store = new CredentialStore({
      ...keychain,
      getItem: async (key) => (locked ? Promise.reject(new Error('before first unlock')) : keychain.getItem(key))
    })
    const registry = new HostRegistry(store, (entry) =>
      new HostConnection({ target: targetFor(entry), dial: network.dial, client: { name: 'test', version: '0' }, jitter: () => 0 })
    )
    await expect(registry.load()).rejects.toThrow('before first unlock')
    expect(registry.list()).toEqual([])

    locked = false
    registry.setForeground(false)
    registry.setForeground(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(registry.list().map((host) => host.hostId)).toEqual([credential.hostId])
    // Loaded once: a later foreground does not start a second supervisor.
    registry.setForeground(false)
    registry.setForeground(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(registry.list()).toHaveLength(1)
  })

  it('forgetting a Mac stops it and deletes its credential', async () => {
    const { mac, network, credential } = await pairedPhone()
    const store = new CredentialStore(memoryKeychain())
    const registry = new HostRegistry(store, (entry) =>
      new HostConnection({ target: targetFor(entry), dial: network.dial, client: { name: 'test', version: '0' }, jitter: () => 0 })
    )
    const entry = await registry.add(credential)
    await reach(entry.connection, 'online')
    const changes = vi.fn<() => void>()
    registry.subscribe(changes)
    await registry.forget(credential.hostId)
    await vi.advanceTimersByTimeAsync(0)
    expect(registry.list()).toEqual([])
    expect(changes).toHaveBeenCalled()
    expect(await store.list()).toEqual([])
    expect(entry.connection.getState()).toEqual({ status: 'stopped' })
    expect(mac.connections).toBe(0)
  })
})
