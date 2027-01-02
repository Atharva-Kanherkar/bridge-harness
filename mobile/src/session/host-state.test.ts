import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { dropAll, pairedPhone, reach, supervise } from '../testing/fixtures'
import { MockChats } from '../testing/mock-mac/chats'
import { MacRefusal } from '../testing/mock-mac/mac'
import type { SealedCache } from '../cache/sealed-cache'
import { memoryCache } from '../testing/sealed-cache'
import { systemClock } from '../transport/clock'
import { HostStateStore, SETTLED_PAGE } from './host-state'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const DELTA = 'state/get_app_state_delta'

async function setUp(wrap: (next: MockChats['handle']) => MockChats['handle'] = (next) => next, cache: SealedCache | null = null) {
  const chats = new MockChats()
  chats.addChat({ id: 's1', title: 'First' })
  const asked: unknown[] = []
  const limits: unknown[] = []
  const handle = wrap(chats.handle)
  const { mac, network, credential } = await pairedPhone({
    handle: (method, params) => {
      if (method === DELTA) {
        asked.push((params as { since?: string }).since)
        limits.push((params as { settledLimit?: number }).settledLimit)
      }
      return handle(method, params)
    }
  })
  chats.attach(mac)
  const { connection } = supervise(credential, network)
  connection.start()
  await reach(connection, 'online')
  const store = new HostStateStore(connection, systemClock, cache)
  const close = store.subscribe(() => {})
  await vi.advanceTimersByTimeAsync(50)
  return { chats, mac, connection, store, close, asked, limits }
}

const titles = (store: HostStateStore): unknown[] => (store.getSnapshot().state?.sessions ?? []).map((session) => session.title)

it('reads everything once, then only what changed', async () => {
  const { chats, store, asked } = await setUp()
  expect(titles(store)).toEqual(['First'])
  chats.change('s1', { title: 'Renamed' })
  await vi.advanceTimersByTimeAsync(1000)
  expect(titles(store)).toEqual(['Renamed'])
  expect(asked).toEqual([undefined, '1'])
})

it('a burst of changes is one read, and a change during a read is one more', async () => {
  const { chats, store, asked } = await setUp((next) => (method, params) =>
    method === DELTA ? new Promise((resolve) => setTimeout(() => resolve(next(method, params)), 300)) : next(method, params)
  )
  await vi.advanceTimersByTimeAsync(1000)
  asked.length = 0
  for (let index = 0; index < 30; index++) {
    chats.change('s1', { title: `t${index}` })
  }
  await vi.advanceTimersByTimeAsync(450)
  expect(asked).toHaveLength(1)
  for (let index = 0; index < 5; index++) {
    chats.change('s1', { title: 'last' })
  }
  await vi.advanceTimersByTimeAsync(3000)
  expect(asked).toHaveLength(2)
  expect(titles(store)).toEqual(['last'])
})

it('keeps the last list through a drop and catches up after it', async () => {
  const { chats, mac, connection, store } = await setUp()
  await dropAll(mac)
  expect(titles(store)).toEqual(['First'])
  chats.change('s1', { title: 'Meanwhile' })
  await reach(connection, 'online')
  await vi.advanceTimersByTimeAsync(100)
  expect(titles(store)).toEqual(['Meanwhile'])
})

it('says when a read failed, until one succeeds', async () => {
  let broken = true
  const { store } = await setUp((next) => (method, params) => {
    if (broken && method === DELTA) {
      throw new MacRefusal('disk I/O error')
    }
    return next(method, params)
  })
  expect(store.getSnapshot().error).toBeInstanceOf(Error)
  broken = false
  store.refresh()
  await vi.advanceTimersByTimeAsync(50)
  expect(store.getSnapshot().error).toBeNull()
  expect(titles(store)).toEqual(['First'])
})

it('reads nothing once nobody is looking', async () => {
  const { chats, close, asked } = await setUp()
  close()
  asked.length = 0
  chats.change('s1', { title: 'x' })
  await vi.advanceTimersByTimeAsync(3000)
  expect(asked).toEqual([])
})

it('asks for a window of settled chats, counts the rest, and shows more on request', async () => {
  const { chats, store, limits } = await setUp()
  for (let index = 0; index < SETTLED_PAGE + 3; index++) {
    chats.addChat({ id: `old${index}`, title: `old${index}`, status: 'completed', startedAt: new Date(Date.UTC(2020, 0, 1, 0, index)).toISOString() })
  }
  chats.changed()
  await vi.advanceTimersByTimeAsync(1000)
  expect(limits.every((limit) => limit === SETTLED_PAGE)).toBe(true)
  expect(store.getSnapshot().state?.sessions).toHaveLength(SETTLED_PAGE)
  expect(store.getSnapshot().window?.olderSettled.reduce((sum, one) => sum + one.count, 0)).toBe(4)
  store.showOlder()
  await vi.advanceTimersByTimeAsync(50)
  expect(limits.at(-1)).toBe(2 * SETTLED_PAGE)
  expect(store.getSnapshot().state?.sessions).toHaveLength(SETTLED_PAGE + 4)
  expect(store.getSnapshot().window?.olderSettled).toEqual([])
})

it('reads again when the pins change', async () => {
  const { mac, asked } = await setUp()
  asked.length = 0
  mac.notify('sessions/chat_layout_changed', {})
  await vi.advanceTimersByTimeAsync(1000)
  expect(asked).toHaveLength(1)
})

it('paints the list sealed last time before the Mac answers, then the Mac\'s', async () => {
  const sealed = memoryCache()
  const first = await setUp(undefined, sealed.cache)
  await vi.advanceTimersByTimeAsync(2500)
  first.close()
  expect(sealed.files.size).toBe(1)

  const { store } = await setUp(
    (next) => (method, params) => (method === DELTA ? new Promise((resolve) => setTimeout(() => resolve(next(method, params)), 1000)) : next(method, params)),
    sealed.cache
  )
  expect(titles(store)).toEqual(['First'])
  expect(store.getSnapshot().readAt).toBe(0)
  await vi.advanceTimersByTimeAsync(1500)
  expect(store.getSnapshot().readAt).toBeGreaterThan(0)
})

it('writes nothing of a Mac once its connection has stopped', async () => {
  const sealed = memoryCache()
  const { chats, connection } = await setUp(undefined, sealed.cache)
  connection.stop()
  chats.change('s1', { title: 'after' })
  await vi.advanceTimersByTimeAsync(5000)
  expect(sealed.files.size).toBe(0)
})
