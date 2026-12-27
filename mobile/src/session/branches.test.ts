import type { SessionEntry } from '@bridge/shared'
import { expect, it } from 'vitest'
import { branchTips } from './branches'

const entry = (id: string, parent: string | null, kind: string, text: string, at: string): SessionEntry =>
  ({ id, sessionId: 's', parentEntryId: parent, sequence: 0, kind, payload: { text }, createdAt: at }) as unknown as SessionEntry

const a = entry('a', null, 'user.message', 'Plan the release', '2026-12-01T10:00:00Z')
const b = entry('b', 'a', 'assistant.message', 'Ship on Friday', '2026-12-01T10:01:00Z')
const c = entry('c', 'a', 'assistant.message', 'Ship on Monday', '2026-12-01T10:05:00Z')
const d = entry('d', 'c', 'tool.completed', '', '2026-12-01T10:06:00Z')

it('lists each tip, newest first, with the last message on its path', () => {
  expect(branchTips([a, b, c, d], [b, d], 'b')).toEqual([
    { entryId: 'd', said: 'Ship on Monday', role: 'assistant', createdAt: d.createdAt, current: false },
    { entryId: 'b', said: 'Ship on Friday', role: 'assistant', createdAt: b.createdAt, current: true }
  ])
})

it('keeps a tip whose branch is not loaded, saying what it can', () => {
  const told = entry('told', 'a', 'user.message', 'Try Tuesday', '2026-12-02T00:00:00Z')
  const bare = entry('bare', 'zz', 'usage.updated', '', '2026-12-03T00:00:00Z')
  expect(branchTips([a, b], [b, told, bare], 'b').map((tip) => [tip.entryId, tip.said])).toEqual([
    ['bare', ''],
    ['told', 'Try Tuesday'],
    ['b', 'Ship on Friday']
  ])
})
