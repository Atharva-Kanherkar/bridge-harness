import { expect, it } from 'vitest'
import type { AttentionRow } from '../transport/rpc/methods'
import { AttentionFeed, openChatOf } from './attention-feed'

const item = (sequence: number, fields: Partial<AttentionRow> = {}): AttentionRow => ({
  id: `a${sequence}`,
  kind: 'needsYou',
  severity: 'actionable',
  title: 'Claude has a question',
  sequence,
  sessionId: 's1',
  createdAt: '2026-12-01T10:00:00Z',
  ...fields
})

it('toasts only what arrives after the first read, once, and skips resolved and unknown kinds', async () => {
  let items = [item(1), item(2)]
  const asked: (number | undefined)[] = []
  const feed = new AttentionFeed(async (after) => {
    asked.push(after)
    return { items: items.filter((one) => after === undefined || one.sequence > after), latestSequence: Math.max(...items.map((one) => one.sequence)) }
  })
  expect(await feed.next()).toEqual([])
  items = [...items, item(4, { kind: 'finished' }), item(3), item(5, { resolvedAt: '2026-12-01T10:01:00Z' }), item(6, { kind: 'other' })]
  expect((await feed.next()).map((one) => one.sequence)).toEqual([3, 4])
  expect(await feed.next()).toEqual([])
  expect(asked).toEqual([undefined, 2, 6])
})

it('folds a notice that lands mid-read into one more read', async () => {
  let release: (() => void) | undefined
  let reads = 0
  const feed = new AttentionFeed(async () => {
    reads += 1
    if (reads === 2) {
      await new Promise<void>((resolve) => (release = resolve))
    }
    return { items: reads >= 2 ? [item(reads + 1)] : [], latestSequence: reads + 1 }
  })
  await feed.next()
  const first = feed.next()
  expect(await feed.next()).toEqual([])
  release?.()
  expect((await first).map((one) => one.sequence)).toEqual([3, 4])
  expect(reads).toBe(3)
})

it('names the chat a route shows', () => {
  expect(openChatOf('/h/mac%201/chat/s1')).toEqual({ hostId: 'mac 1', sessionId: 's1' })
  expect(openChatOf('/h/mac/changes/s1')).toBeNull()
  expect(openChatOf('/')).toBeNull()
})
