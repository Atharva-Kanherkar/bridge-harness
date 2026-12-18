// @vitest-environment jsdom
import { composeTranscript, groupItems, reduceConversation, type AgentEvent } from '@bridge/shared'
import { expect, it, vi } from 'vitest'
import { render } from '../../testing/render'
import { SentRow, TranscriptRow } from './Rows'


let next = 0
const event = (kind: string, fields: object): AgentEvent =>
  ({
    id: ++next,
    sequence: next,
    sessionId: 's',
    protocolVersion: 1,
    kind,
    data: {},
    providerMeta: { adapter: 'claude' },
    createdAt: '2026-12-01T00:00:00Z',
    ...fields
  }) as unknown as AgentEvent

const rowsOf = (events: AgentEvent[]) =>
  groupItems(composeTranscript([], reduceConversation(events))).map((row) => (
    <TranscriptRow key={row.key} row={row} turnActive={false} />
  ))

it('draws a turn: the question, the work as one card, and the answer', async () => {
  const view = await render(
    rowsOf([
      event('message.completed', { itemId: 'u', role: 'user', text: 'fix it' }),
      event('command.completed', {
        itemId: 'c1',
        status: 'completed',
        title: 'Bash',
        data: { name: 'Bash', input: { command: 'bun run test' }, output: 'all green', exitCode: 0 }
      }),
      event('file_change.completed', {
        itemId: 'c2',
        status: 'completed',
        title: 'Edit',
        data: { name: 'Edit', input: { file_path: '/w/a.ts' }, diff: '@@ -1 +1 @@\n-old line\n+new line' }
      }),
      event('message.completed', { itemId: 'a', role: 'assistant', text: 'Fixed **it**.' })
    ])
  )
  expect(view.text()).toContain('fix it')
  expect(view.text()).toContain('Fixed it.')
  const card = 'Ran 1 command, edited 1 file'
  expect(view.has(card)).toBe(true)
  expect(view.text()).not.toContain('all green')
  await view.press(card)
  const edit = [...view.host.querySelectorAll('[role="button"]')].find((row) => row.textContent?.includes('a.ts'))
  await view.press(edit?.getAttribute('aria-label') ?? '')
  expect(view.text()).toContain('+new line')
  expect(view.text()).toContain('-old line')
  await view.close()
})

it('says a message with no answer may have arrived, and offers it back', async () => {
  const onTakeBack = vi.fn<() => void>()
  const view = await render(<SentRow message={{ id: 'x', text: 'hi', images: [], status: 'unknown' }} onTakeBack={onTakeBack} />)
  expect(view.text()).toContain('may have arrived')
  await view.press('Put back in the composer')
  expect(onTakeBack).toHaveBeenCalledTimes(1)
  await view.close()
})

it('a failure reads as words, and an open ask says it waits', async () => {
  const view = await render(
    rowsOf([
      event('permission.requested', { title: 'Run a command', status: 'pending', data: { command: 'ls' } }),
      event('error', { text: 'Error: 401 Unauthorized', status: 'failed' })
    ])
  )
  expect(view.text()).toContain('Waiting for you')
  expect(view.host.querySelector('[role="alert"]')).not.toBeNull()
  await view.close()
})

it('a run with one failed call says so, not that all went well', async () => {
  const view = await render(
    rowsOf([
      event('command.completed', { itemId: 'f1', status: 'completed', title: 'Bash', data: { name: 'Bash', input: { command: 'bun run lint' }, exitCode: 0 } }),
      event('command.completed', { itemId: 'f2', status: 'failed', title: 'Bash', data: { name: 'Bash', input: { command: 'bun run test' }, exitCode: 1 } })
    ])
  )
  expect(view.text()).toContain('1 failed')
  expect(view.host.querySelector('[aria-label="Failed"]')).not.toBeNull()
  expect(view.host.querySelector('[aria-label="Done"]')).toBeNull()
  await view.close()
})

it('a settled question shows what was answered', async () => {
  const asked = event('question.requested', {
    itemId: 'q',
    title: 'Storage',
    status: 'pending',
    data: { questions: [{ id: 'db', header: 'Storage', question: 'Where should drafts live?', options: [{ label: 'On the phone' }, { label: 'On the Mac' }] }] }
  })
  const view = await render(
    rowsOf([
      asked,
      event('question.resolved', {
        itemId: 'q',
        status: 'answered',
        data: { requestEventId: asked.id, decision: 'answer', resolvedBy: 'human', submittedAnswers: { db: ['On the Mac'] } }
      })
    ])
  )
  expect(view.text()).toContain('Where should drafts live?')
  expect(view.text()).toContain('On the Mac')
  expect(view.text()).not.toContain('On the phone')
  await view.close()
})
