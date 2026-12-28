import type { Session } from '@bridge/shared'
import { describe, expect, it } from 'vitest'
import { chatActions, chatLive } from './menu'

const chat = (fields: Partial<Session> = {}): Session =>
  ({ id: 'c', label: 'New chat', harness: 'claude', kind: 'direct', status: 'idle', workspaceId: 'w1', ...fields }) as Session

describe('chatActions', () => {
  it('offers the row menu in a list, and the toolbar menu in the chat', () => {
    expect(chatActions(chat(), { inChat: false, pinned: false, branches: 1 })).toEqual(['pin', 'rename', 'share', 'trail', 'learn', 'archive'])
    expect(chatActions(chat(), { inChat: true, pinned: true, branches: 2 })).toEqual([
      'search',
      'branches',
      'unpin',
      'rename',
      'share',
      'trail',
      'learn',
      'router',
      'end',
      'archive'
    ])
  })

  it('keeps an incognito chat to itself and erases it at the end', () => {
    expect(chatActions(chat({ incognito: true, workspaceId: null }), { inChat: true, pinned: false, branches: 1 })).toEqual([
      'search',
      'pin',
      'rename',
      'end',
      'erase'
    ])
  })

  it('gives a worker its search alone, and an ended chat no End session', () => {
    expect(chatActions(chat({ parentSessionId: 'p' }), { inChat: true, pinned: false, branches: 3 })).toEqual(['search', 'branches'])
    expect(chatActions(chat({ status: 'stopped' }), { inChat: true, pinned: false, branches: 1 })).not.toContain('end')
    expect(chatLive(chat({ endedAt: '2026-12-01T00:00:00Z' }))).toBe(false)
  })
})
