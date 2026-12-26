// @vitest-environment jsdom
import type { ConversationItem } from '@bridge/shared'
import { expect, it, vi } from 'vitest'
import { render } from '../../testing/render'
import { RowActionsContext, TranscriptRow } from './Rows'

const shell = (overrides: Partial<ConversationItem> = {}): ConversationItem => ({
  key: 'shell-1',
  itemId: 'shell-1',
  type: 'activity',
  eventId: 1,
  sequence: 1,
  turn: 0,
  text: '',
  status: 'inProgress',
  data: { type: 'commandExecution', command: 'git status', origin: 'person', phase: 'running' },
  ...overrides
})

const answer: ConversationItem = {
  key: 'a1',
  itemId: 'a1',
  entryId: 'e1',
  type: 'message',
  role: 'assistant',
  eventId: 2,
  sequence: 2,
  turn: 1,
  text: 'The tests pass now.',
  status: 'completed',
  data: {}
}

const row = (item: ConversationItem) => <TranscriptRow row={{ kind: 'item', key: item.key, item }} turnActive={false} />

it('a running `!` command can be stopped, and a failed stop says so', async () => {
  const onStopShell = vi.fn<(itemId: string) => Promise<void>>(async () => {
    throw new Error('gone')
  })
  const view = await render(<RowActionsContext.Provider value={{ onStopShell }}>{row(shell())}</RowActionsContext.Provider>)
  expect(view.text()).toContain('$ git status')
  await view.press('Stop command')
  expect(onStopShell).toHaveBeenCalledWith('shell-1')
  expect(view.text()).toContain('Could not stop the command. Try again.')
  await view.close()
})

it('a finished `!` command has no Stop', async () => {
  const done = shell({ status: 'completed', data: { type: 'commandExecution', command: 'ls', origin: 'person', phase: 'completed' } })
  const view = await render(<RowActionsContext.Provider value={{ onStopShell: async () => {} }}>{row(done)}</RowActionsContext.Provider>)
  expect(view.has('Stop command')).toBe(false)
  await view.close()
})

it('Reply on an answer hands its opening to the composer', async () => {
  const onReply = vi.fn<(target: unknown) => void>()
  const view = await render(<RowActionsContext.Provider value={{ onReply }}>{row(answer)}</RowActionsContext.Provider>)
  await view.press('Reply to this response')
  expect(onReply).toHaveBeenCalledWith({ entryId: 'e1', excerpt: 'The tests pass now.' })
  await view.close()
})

it('a worker card opens its worker, where it is steered', async () => {
  const worker: ConversationItem = {
    ...answer,
    key: 'spawn-1',
    itemId: 'spawn-1',
    type: 'delegation',
    role: 'system',
    title: 'Delegated to Verification · fast',
    text: 'Run the suite 200 times.',
    data: { childSessionId: 'w1' }
  }
  const onOpenWorker = vi.fn<(sessionId: string) => void>()
  const view = await render(<RowActionsContext.Provider value={{ onOpenWorker }}>{row(worker)}</RowActionsContext.Provider>)
  await view.press('Delegated to Verification · fast')
  expect(onOpenWorker).toHaveBeenCalledWith('w1')
  await view.close()
})
