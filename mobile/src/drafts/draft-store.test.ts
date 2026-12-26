import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DraftStore } from './draft-store'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

function setUp(items = new Map<string, string>()) {
  const storage = {
    getItem: async (key: string) => items.get(key) ?? null,
    setItem: async (key: string, value: string) => void items.set(key, value),
    removeItem: async (key: string) => void items.delete(key),
    getAllKeys: async () => [...items.keys()]
  }
  return { items, storage, store: new DraftStore(storage) }
}

it('keeps each chat’s draft across a restart', async () => {
  const { items, store } = setUp()
  store.save('mac', 'a', 'one')
  store.save('mac', 'b', 'two')
  await vi.advanceTimersByTimeAsync(500)
  const { store: restarted } = setUp(items)
  await expect(restarted.load('mac', 'a')).resolves.toBe('one')
  await expect(restarted.load('mac', 'b')).resolves.toBe('two')
  await expect(restarted.load('other', 'a')).resolves.toBe('')
})

it('a sent draft is gone, also when a save was still waiting', async () => {
  const { items, store } = setUp()
  store.save('mac', 'a', 'one')
  store.save('mac', 'a', '')
  await vi.advanceTimersByTimeAsync(1000)
  expect(items.size).toBe(0)
  await expect(store.load('mac', 'a')).resolves.toBe('')
})

it('forgetting a Mac deletes its drafts and no other’s', async () => {
  const { items, store } = setUp()
  store.save('mac', 'a', 'one')
  store.save('mac2', 'a', 'kept')
  await vi.advanceTimersByTimeAsync(500)
  store.save('mac', 'b', 'still waiting')
  await store.forgetHost('mac')
  await vi.advanceTimersByTimeAsync(1000)
  expect([...items.values()]).toEqual(['kept'])
  await expect(store.load('mac', 'a')).resolves.toBe('')
})

it('storage that fails loses nothing on screen', async () => {
  const { storage } = setUp()
  const store = new DraftStore({ ...storage, setItem: () => Promise.reject(new Error('full')) })
  store.save('mac', 'a', 'one')
  await vi.advanceTimersByTimeAsync(500)
  await expect(store.load('mac', 'a')).resolves.toBe('one')
})
