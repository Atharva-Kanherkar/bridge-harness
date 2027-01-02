import type { BridgeState } from '@bridge/shared'
import { expect, it } from 'vitest'
import { chatSections, olderChatCount, projectChoices } from './chat-list'
import { turnRunning } from './turn'

const NOW = Date.parse('2026-12-01T12:00:00Z')

const session = (id: string, fields: object = {}): object => ({
  id,
  label: 'New chat',
  title: id,
  harness: 'claude',
  kind: 'chat',
  status: 'idle',
  workspaceId: null,
  startedAt: '2026-12-01T10:00:00Z',
  ...fields
})

const state = {
  projects: [
    { id: 'p1', name: 'Zeta', path: '/z' },
    { id: 'p2', name: 'Alpha', path: '/a' }
  ],
  workspaces: [
    { id: 'tree', projectId: 'p1', title: 'task', path: '/z/.worktrees/task' },
    { id: 'main', projectId: 'p1', title: 'Zeta', path: '/z/' },
    { id: 'a', projectId: 'p2', title: 'Alpha', path: '/a' },
    { id: 'folder', projectId: null, title: 'Scratch', path: '/s' }
  ],
  sessions: [
    session('old', { workspaceId: 'a', startedAt: '2026-11-28T10:00:00Z' }),
    session('newest', { workspaceId: 'main', startedAt: '2026-12-01T11:58:00Z', activeTurnId: 't' }),
    session('in a worktree', { workspaceId: 'tree', status: 'waiting' }),
    session('loose', { startedAt: '2026-12-01T11:59:50Z', status: 'failed' }),
    session('up but idle', { workspaceId: 'folder', status: 'working' }),
    session('busy worker', { workspaceId: 'a', parentSessionId: 'old', status: 'working' }),
    session('imported child', { parentSessionId: 'old', kind: 'imported' }),
    session('briefing', { kind: 'briefing' })
  ],
  events: []
} as unknown as BridgeState

it('groups chats by project, newest first, with loose ones last', () => {
  expect(
    chatSections(state, NOW).map((section) => [section.project, section.chats.map((chat) => [chat.title, chat.status, chat.age])])
  ).toEqual([
    [
      'Zeta',
      [
        ['newest', 'working', '2m'],
        ['in a worktree', 'waiting', '2h']
      ]
    ],
    ['Scratch', [['up but idle', 'idle', '2h']]],
    ['Alpha', [['old', 'working', '3d']]],
    [null, [['loose', 'failed', 'now']]]
  ])
})

it('lifts pinned chats out of their projects into a Pinned group, in pin order', () => {
  const sections = chatSections(state, NOW, ['old', 'gone', 'loose'])
  expect(sections.map((section) => [section.key, section.chats.map((chat) => chat.title)])).toEqual([
    ['pinned', ['old', 'loose']],
    ['p1', ['newest', 'in a worktree']],
    ['workspace:folder', ['up but idle']]
  ])
  expect(sections[0]?.chats.every((chat) => chat.pinned)).toBe(true)
  expect(sections[1]?.chats.some((chat) => chat.pinned)).toBe(false)
})

it('offers each project once, at its main checkout, and plain folders', () => {
  expect(projectChoices(state)).toEqual([
    { workspaceId: 'a', name: 'Alpha' },
    { workspaceId: 'folder', name: 'Scratch' },
    { workspaceId: 'main', name: 'Zeta' }
  ])
})

it('believes the newer of the stream and the Mac’s state about a turn', () => {
  const running = { activeTurnId: 't' } as unknown as BridgeState['sessions'][number]
  const idle = { activeTurnId: null } as unknown as BridgeState['sessions'][number]
  expect(turnRunning({ running: false, at: 20 }, running, 10)).toBe(false)
  expect(turnRunning({ running: true, at: 10 }, idle, 20)).toBe(false)
  expect(turnRunning(null, running, 20)).toBe(true)
  expect(turnRunning(null, undefined, 0)).toBe(false)
})

const titles = (sections: ReturnType<typeof chatSections>) => sections.map((section) => [section.title, section.chats.map((chat) => chat.title)])

it('hides chats the view filters out, by status and by agent', () => {
  const waiting = chatSections(state, NOW, [], { status: 'waiting', agent: 'all', groupBy: 'project', sortBy: 'recency' })
  expect(titles(waiting)).toEqual([['Zeta', ['in a worktree']]])
  const failed = chatSections(state, NOW, [], { status: 'failed', agent: 'all', groupBy: 'project', sortBy: 'recency' })
  expect(titles(failed)).toEqual([['', ['loose']]])
  expect(chatSections(state, NOW, [], { status: 'all', agent: 'codex', groupBy: 'project', sortBy: 'recency' })).toEqual([])
})

it('groups by status or not at all, and sorts by name or the Mac’s manual order', () => {
  const byStatus = chatSections(state, NOW, [], { status: 'all', agent: 'all', groupBy: 'status', sortBy: 'name' })
  // As on the desktop: a chat whose worker runs is active; the status alone decides the rest.
  expect(titles(byStatus)).toEqual([
    ['Active', ['old', 'up but idle']],
    ['Waiting on you', ['in a worktree']],
    ['Failed', ['loose']],
    ['Idle', ['newest']]
  ])
  const manual = chatSections(state, NOW, [], { status: 'all', agent: 'all', groupBy: 'none', sortBy: 'manual' }, ['old', 'loose'])
  // A chat never arranged leads, newest first; then the arranged ones in order.
  expect(titles(manual)).toEqual([['', ['newest', 'in a worktree', 'up but idle', 'old', 'loose']]])
})

it('keeps pinned chats on top under any grouping, and orders projects by name when sorted by name', () => {
  const sections = chatSections(state, NOW, ['old'], { status: 'all', agent: 'all', groupBy: 'project', sortBy: 'name' })
  expect(sections[0]?.pinned).toBe(true)
  expect(titles(sections)).toEqual([
    ['', ['old']],
    ['Scratch', ['up but idle']],
    ['Zeta', ['in a worktree', 'newest']],
    ['', ['loose']]
  ])
})

it('adds up the older chats the window left out, and none without a window', () => {
  expect(olderChatCount(null)).toBe(0)
  expect(olderChatCount({ settledLimit: 25, olderSettled: [{ workspaceId: 'w', count: 3 }, { workspaceId: null, count: 2 }] })).toBe(5)
})
