import { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { targetFor } from '../host-credentials/credential'
import { CredentialStore, type SecureStorage } from '../host-credentials/credential-store'
import { pairedPhone, reach } from '../testing/fixtures'
import { HostConnection } from '../transport/connection/host-connection'
import { HostRegistry } from '../transport/hosts/host-registry'
import { forgetHost } from './forget-host'
import { hostKeys } from './keys'
import { memoryCache } from '../testing/sealed-cache'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

it('forgetting a Mac removes its credential, its connection, its sealed cache and every cached answer and draft of it', async () => {
  const { network, credential } = await pairedPhone()
  const items = new Map<string, string>()
  const keychain: SecureStorage = {
    getItem: async (key) => items.get(key) ?? null,
    setItem: async (key, value) => void items.set(key, value),
    deleteItem: async (key) => void items.delete(key)
  }
  const registry = new HostRegistry(new CredentialStore(keychain), (entry) =>
    new HostConnection({ target: targetFor(entry), dial: network.dial, client: { name: 'test', version: '0' }, jitter: () => 0 })
  )
  const entry = await registry.add(credential)
  await reach(entry.connection, 'online')
  const queryClient = new QueryClient()
  queryClient.setQueryData(hostKeys.health(credential.hostId), { ok: true })
  queryClient.setQueryData(['host', credential.hostId, 'sessions'], ['s1'])
  queryClient.setQueryData(['host', 'someotherhost', 'sessions'], ['s2'])

  const sealed = memoryCache(items)
  await sealed.cache.save(credential.hostId, 'chat-list', { sessions: [] })

  const forgotten: string[] = []
  await forgetHost(registry, queryClient, { forgetHost: async (id) => void forgotten.push(id) }, credential.hostId, sealed.cache)

  expect(queryClient.getQueryData(hostKeys.health(credential.hostId))).toBeUndefined()
  expect(queryClient.getQueryData(['host', credential.hostId, 'sessions'])).toBeUndefined()
  expect(queryClient.getQueryData(['host', 'someotherhost', 'sessions'])).toEqual(['s2'])
  expect(registry.list()).toEqual([])
  expect([...items.keys()].filter((key) => key.includes(credential.hostId))).toEqual([])
  expect(forgotten).toEqual([credential.hostId])
  expect(sealed.files.size).toBe(0)
  queryClient.clear()
})
