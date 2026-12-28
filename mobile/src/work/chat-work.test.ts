import type { BridgeState, Session, Workspace } from '@bridge/shared'
import { expect, it } from 'vitest'
import { chatWork } from './chat-work'

const workspace = (fields: Partial<Workspace>) => ({ id: 'w1', path: '/repo', ...fields }) as Workspace
const session = (fields: Partial<Session>) => ({ id: 's1', kind: 'chat', workspaceId: 'w1', parentSessionId: null, ...fields }) as Session
const state = (...workspaces: Workspace[]): Pick<BridgeState, 'workspaces'> => ({ workspaces })

it('offers Changes and the Git actions to a chat in a checkout', () => {
  expect(chatWork(session({}), state(workspace({})))).toEqual({ workspace: workspace({}), hasRepo: true, gitActions: true })
})

it('offers nothing to a chat with no folder', () => {
  expect(chatWork(session({ workspaceId: null }), state(workspace({})))).toMatchObject({ hasRepo: false, gitActions: false })
  expect(chatWork(session({}), state(workspace({ path: '' })))).toMatchObject({ hasRepo: false, gitActions: false })
  expect(chatWork(session({}), null)).toMatchObject({ hasRepo: false, gitActions: false })
})

it('shows a worker its changes but leaves commit, push and pull requests to its orchestrator', () => {
  expect(chatWork(session({ kind: 'worker' }), state(workspace({})))).toMatchObject({ hasRepo: true, gitActions: false })
  expect(chatWork(session({ parentSessionId: 'lead' }), state(workspace({})))).toMatchObject({ hasRepo: true, gitActions: false })
})
