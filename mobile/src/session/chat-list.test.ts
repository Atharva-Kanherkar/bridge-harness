import type { BridgeState } from '@bridge/shared'
import { expect, it } from 'vitest'
import { chatSections, projectChoices } from './chat-list'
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
