import { DEFAULT_CHAT_VIEW } from '@bridge/shared'
import { expect, it } from 'vitest'
import { CHAT_VIEW_KEY, ChatViewStore, readView } from './chat-view'

it('reads a stored view and falls back to the default for anything wrong', () => {
  expect(readView(JSON.stringify({ status: 'waiting', agent: 'codex', groupBy: 'agent', sortBy: 'name' }))).toEqual({
    status: 'waiting',
    agent: 'codex',
    groupBy: 'agent',
    sortBy: 'name'
  })
  // Trails group only on the Mac's trail board.
  expect(readView(JSON.stringify({ status: 'busy', agent: '', groupBy: 'trail', sortBy: 7 }))).toEqual(DEFAULT_CHAT_VIEW)
  expect(readView('not json')).toEqual(DEFAULT_CHAT_VIEW)
  expect(readView(null)).toEqual(DEFAULT_CHAT_VIEW)
})

it('loads the saved view once, tells listeners, and saves each change', async () => {
  const saved = new Map([[CHAT_VIEW_KEY, JSON.stringify({ status: 'failed' })]])
  const reads: string[] = []
  const store = new ChatViewStore({
    getItem: async (key) => {
      reads.push(key)
      return saved.get(key) ?? null
    },
    setItem: async (key, value) => void saved.set(key, value)
  })
  let heard = 0
  store.subscribe(() => (heard += 1))
  store.subscribe(() => {})
  await store.load()
  expect(store.get().status).toBe('failed')
  expect(reads).toEqual([CHAT_VIEW_KEY])
  store.set({ ...store.get(), groupBy: 'date' })
  expect(heard).toBe(2)
  expect(JSON.parse(saved.get(CHAT_VIEW_KEY) ?? '{}')).toMatchObject({ status: 'failed', groupBy: 'date' })
})
