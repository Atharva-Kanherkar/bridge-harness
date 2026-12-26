// @vitest-environment jsdom
import { reduceConversation, type AgentEvent, type ConversationItem } from '@bridge/shared'
import { expect, it, vi } from 'vitest'
import { render } from '../testing/render'
import { RequestError } from '../transport/rpc/errors'
import { AskPanel } from './AskPanel'

vi.mock('../platform/haptics', () => ({ answered: () => {}, tapped: () => {} }))

const ask = (id: number, kind: string, data: object, title = 'Run a command'): ConversationItem => {
  const [item] = reduceConversation([
    {
      id,
      sequence: id,
      sessionId: 's',
      protocolVersion: 1,
      kind,
      title,
      text: '',
      status: 'pending',
      data,
      providerMeta: {},
      createdAt: '2026-12-01T00:00:00Z'
    } as unknown as AgentEvent
  ])
  if (!item) {
    throw new Error('no item')
  }
  return item
}

const permission = (id: number): ConversationItem =>
  ask(id, 'permission.requested', {
    command: 'rm -rf build',
    actions: [
      { decision: 'accept', label: 'Yes, run it' },
      { decision: 'decline', label: 'No', optionId: 'n' }
    ]
  })

const quiet = { onApproval: async () => {}, onQuestion: async () => {} }

it('shows only the actions the Mac offered, for the oldest, and how many wait', async () => {
  const view = await render(<AskPanel asks={[permission(1), permission(2)]} online {...quiet} />)
  expect(view.text()).toContain('rm -rf build')
  expect(view.text()).toContain('2 waiting')
  expect(view.has('Yes, run it')).toBe(true)
  expect(view.has('No')).toBe(true)
  expect(view.text()).not.toContain('Allow for session')
  await view.close()
})

it('answers once: the buttons are off until the Mac replies, then the next one shows', async () => {
  const waiting: (() => void)[] = []
  const onApproval = vi.fn<(...sent: unknown[]) => Promise<void>>(() => new Promise<void>((resolve) => waiting.push(resolve)))
  const asks = [permission(1), permission(2)]
  const view = await render(<AskPanel asks={asks} online {...quiet} onApproval={onApproval} />)
  await view.press('No')
  expect(view.disabled('Yes, run it')).toBe(true)
  await view.press('Yes, run it')
  expect(onApproval.mock.calls).toEqual([[1, 'decline', 'n']])
  waiting[0]?.()
  await view.update(<AskPanel asks={asks} online {...quiet} onApproval={onApproval} />)
  expect(view.text()).not.toContain('waiting')
  await view.press('Yes, run it')
  expect(onApproval.mock.calls[1]).toEqual([2, 'accept', undefined])
  await view.close()
})

it('an answered ask that is open again, as after the Mac restarts, shows again', async () => {
  const view = await render(<AskPanel asks={[permission(1)]} online {...quiet} />)
  await view.press('Yes, run it')
  expect(view.text()).toBe('')
  // The Mac stores the answer: the ask leaves the list.
  await view.update(<AskPanel asks={[]} online {...quiet} />)
  await view.update(<AskPanel asks={[permission(1)]} online {...quiet} />)
  expect(view.has('Yes, run it')).toBe(true)
  await view.close()
})

it('says when an answer did not arrive, and lets it be given again', async () => {
  const onApproval = vi.fn<() => Promise<void>>().mockRejectedValueOnce(RequestError.timeout('x')).mockResolvedValue(undefined)
  const view = await render(<AskPanel asks={[permission(1)]} online {...quiet} onApproval={onApproval} />)
  await view.press('Yes, run it')
  expect(view.text()).toContain('Your Mac took too long to answer.')
  expect(view.disabled('Yes, run it')).toBe(false)
  await view.press('Yes, run it')
  expect(view.text()).toBe('')
  await view.close()
})

it('answers nothing while the Mac is out of reach', async () => {
  const view = await render(<AskPanel asks={[permission(1)]} online={false} {...quiet} />)
  expect(view.disabled('Yes, run it')).toBe(true)
  await view.close()
})

it('sends a question’s answers only once each required one is given', async () => {
  const onQuestion = vi.fn<(...sent: unknown[]) => Promise<void>>(async () => {})
  const question = ask(
    5,
    'question.requested',
    {
      questions: [
        { id: 'db', header: 'Database', question: 'Which one?', options: [{ label: 'SQLite' }, { label: 'Postgres' }], allowOther: true },
        { id: 'days', question: 'Which days?', options: ['Mon', 'Tue', 'Wed'], multiSelect: true },
        { id: 'key', question: 'The key?', isSecret: true }
      ]
    },
    'Question'
  )
  const view = await render(<AskPanel asks={[question]} online {...quiet} onQuestion={onQuestion} />)
  expect(view.disabled('Send answer')).toBe(true)
  await view.press('SQLite')
  await view.press('Postgres')
  await view.press('Mon')
  await view.press('Wed')
  expect(view.disabled('Send answer')).toBe(true)
  expect(view.labelled('The key?').getAttribute('type')).toBe('password')
  await view.type('The key?', 'not-a-real-secret')
  await view.press('Send answer')
  expect(onQuestion.mock.calls).toEqual([
    [5, 'answer', { db: ['Postgres'], days: ['Mon', 'Wed'], key: ['not-a-real-secret'] }]
  ])
  await view.close()
})

it('a typed answer takes a single choice’s place, and Skip declines', async () => {
  const onQuestion = vi.fn<(...sent: unknown[]) => Promise<void>>(async () => {})
  const [one, two] = [1, 2].map((id) =>
    ask(id, 'question.requested', { questions: [{ id: 'q', question: 'Which?', options: ['a', 'b'], allowOther: true }] })
  )
  if (!one || !two) {
    throw new Error('no questions')
  }
  const view = await render(<AskPanel asks={[one, two]} online {...quiet} onQuestion={onQuestion} />)
  await view.press('a')
  await view.type('Something else', 'c')
  await view.press('Send answer')
  await view.press('Skip')
  expect(onQuestion.mock.calls).toEqual([
    [1, 'answer', { q: ['c'] }],
    [2, 'decline', {}]
  ])
  await view.close()
})
