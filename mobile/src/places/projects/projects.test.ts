import type { BridgeState } from '@bridge/shared'
import { expect, it } from 'vitest'
import { CHATS_SHOWN, cloneUrl, projectEntries } from './projects'

const chat = (id: string, workspaceId: string | null, startedAt: string, fields: object = {}) => ({
  id,
  label: 'New chat',
  title: id,
  harness: 'codex',
  kind: 'chat',
  status: 'idle',
  workspaceId,
  startedAt,
  ...fields
})

const state = {
  projects: [
    { id: 'p1', name: 'Bridge', path: '/code/bridge' },
    { id: 'p2', name: 'Docs', path: '/code/docs' }
  ],
  workspaces: [
    { id: 'main', projectId: 'p1', title: 'Bridge', path: '/code/bridge', branch: 'main' },
    { id: 'tree', projectId: 'p1', title: 'task', path: '/code/bridge/.worktrees/task', branch: 'feat/x' },
    { id: 'docs', projectId: 'p2', title: 'Docs', path: '/code/docs', branch: 'main' }
  ],
  sessions: [
    chat('a', 'main', '2026-12-01T09:00:00Z'),
    chat('b', 'tree', '2026-12-01T11:00:00Z'),
    chat('worker', 'tree', '2026-12-01T12:00:00Z', { parentSessionId: 'b' }),
    chat('hidden', 'docs', '2026-12-01T12:00:00Z', { kind: 'briefing' }),
    chat('loose', null, '2026-12-01T12:00:00Z')
  ],
  events: []
} as unknown as BridgeState

it('lists each project once with the chats of all its checkouts, the busiest first', () => {
  const entries = projectEntries(state)
  expect(entries.map((entry) => [entry.name, entry.workspaceId, entry.branch, entry.chats.map((one) => one.id), entry.chatCount])).toEqual([
    ['Bridge', 'main', 'main', ['b', 'a'], 2],
    ['Docs', 'docs', 'main', [], 0]
  ])
})

it('shows only the newest chats of a busy project, and counts the rest', () => {
  const busy = { ...state, sessions: Array.from({ length: CHATS_SHOWN + 2 }, (_, n) => chat(`c${n}`, 'docs', `2026-12-0${n + 1}T09:00:00Z`)) } as unknown as BridgeState
  const docs = projectEntries(busy).find((entry) => entry.name === 'Docs')
  expect(docs?.chats.map((one) => one.id)).toEqual(['c6', 'c5', 'c4', 'c3', 'c2'])
  expect(docs?.chatCount).toBe(CHATS_SHOWN + 2)
})

it('counts the chats the window left out in each checkout of the project', () => {
  const window = { settledLimit: 25, olderSettled: [{ workspaceId: 'tree', count: 7 }, { workspaceId: 'main', count: 1 }, { workspaceId: null, count: 4 }] }
  const entries = projectEntries(state, window)
  expect(entries.map((entry) => [entry.name, entry.chatCount])).toEqual([
    ['Bridge', 10],
    ['Docs', 0]
  ])
})

it('clones a pasted address or owner/name, and nothing else', () => {
  expect(cloneUrl(' octo/hello-world ')).toBe('https://github.com/octo/hello-world')
  expect(cloneUrl('https://github.com/octo/x.git')).toBe('https://github.com/octo/x.git')
  expect(cloneUrl('git@github.com:octo/x.git')).toBe('git@github.com:octo/x.git')
  expect(cloneUrl('hello world')).toBeNull()
  expect(cloneUrl('/Users/me/code')).toBeNull()
  expect(cloneUrl('')).toBeNull()
})
