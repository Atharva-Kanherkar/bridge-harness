import type { BridgeState } from '@bridge/shared'
import { expect, it } from 'vitest'
import { chatSections, projectChoices } from './chat-list'
import { modelChoices, modelName } from './models'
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

it('offers each project once, at its main checkout, and plain folders', () => {
  expect(projectChoices(state)).toEqual([
    { workspaceId: 'a', name: 'Alpha' },
    { workspaceId: 'folder', name: 'Scratch' },
    { workspaceId: 'main', name: 'Zeta' }
  ])
})

it('offers only models that can start now', () => {
  const adapters = [
    { id: 'claude', label: 'Claude', available: true, models: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B', available: false }] },
    { id: 'codex', label: 'Codex', available: false, models: [{ id: 'c', label: 'C' }] }
  ]
  expect(modelChoices(adapters)).toEqual([{ harness: 'claude', label: 'Claude', models: [{ model: 'a', label: 'A' }] }])
  expect(modelName(adapters, { harness: 'codex', model: 'c' })).toBe('C')
  expect(modelName(adapters, { harness: 'grok', model: 'g' })).toBe('g')
})

it('believes the newer of the stream and the Mac’s state about a turn', () => {
  const running = { activeTurnId: 't' } as unknown as BridgeState['sessions'][number]
  const idle = { activeTurnId: null } as unknown as BridgeState['sessions'][number]
  expect(turnRunning({ running: false, at: 20 }, running, 10)).toBe(false)
  expect(turnRunning({ running: true, at: 10 }, idle, 20)).toBe(false)
  expect(turnRunning(null, running, 20)).toBe(true)
  expect(turnRunning(null, undefined, 0)).toBe(false)
})
