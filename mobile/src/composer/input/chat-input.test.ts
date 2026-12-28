import { parseReplyPrompt, type AdapterDescriptor } from '@bridge/shared'
import { expect, it, vi } from 'vitest'
import { sendFromChat, type SendContext } from './chat-input'

vi.mock('./files', () => ({ pickFiles: async () => [] }))

function context(overrides: Partial<SendContext> = {}) {
  const calls: unknown[][] = []
  const base: SendContext = {
    api: {
      runShell: async (...args) => (calls.push(['runShell', ...args]), 'item-1'),
      resolveSlash: async (...args) => (calls.push(['resolveSlash', ...args]), null),
      updateChatModel: async (...args) => void calls.push(['updateChatModel', ...args])
    },
    sessionId: 's1',
    kind: 'direct',
    adapters: [],
    reply: null,
    items: [],
    feed: { send: async (...args) => (calls.push(['send', ...args]), 'sent') },
    activeTurnInput: 'queue',
    ...overrides
  }
  return { base, calls }
}

it('a `!` line runs on the Mac and is never a turn', async () => {
  const { base, calls } = context({ reply: { excerpt: 'Done.' } })
  expect(await sendFromChat(base, '!git status', [])).toBeNull()
  expect(calls).toEqual([['runShell', 's1', 'git status']])
})

it('a message goes with the chat’s choice for a running turn', async () => {
  const { base, calls } = context()
  await sendFromChat(base, 'also the docs', [{ id: 'p', uri: 'u', base64Data: 'aGk=', mediaType: 'image/png' }])
  expect(calls).toEqual([['send', 'also the docs', [{ base64Data: 'aGk=', mediaType: 'image/png' }], 'queue']])
})

it('a reply rides in front of the words, and a `/` command never takes it', async () => {
  const reply = { excerpt: 'The tests pass now.' }
  const { base, calls } = context({ reply })
  expect(await sendFromChat(base, 'and lint?', [])).toBe(reply)
  const sent = calls[0]?.[1] as string
  expect(parseReplyPrompt(sent)).toEqual({ target: reply, text: 'and lint?' })

  const slash = context({ reply })
  expect(await sendFromChat(slash.base, '/compact', [])).toBeNull()
  expect(slash.calls.at(-1)).toEqual(['send', '/compact', [], 'queue'])
})

it('a command owned by another agent moves a direct chat to it first', async () => {
  const adapters = [{ id: 'codex', defaultModel: 'gpt-5' }] as unknown as AdapterDescriptor[]
  const { base, calls } = context({ adapters })
  base.api.resolveSlash = async (...args) => (
    calls.push(['resolveSlash', ...args]), { name: 'review', harness: 'codex', kind: 'command', switchHarness: true }
  )
  await sendFromChat(base, '/review', [])
  expect(calls.map((call) => call[0])).toEqual(['resolveSlash', 'updateChatModel', 'send'])
  expect(calls[1]).toEqual(['updateChatModel', 's1', { harness: 'codex', model: 'gpt-5' }])

  const worker = context({ adapters, kind: 'worker' })
  worker.base.api.resolveSlash = base.api.resolveSlash
  await sendFromChat(worker.base, '/review', [])
  expect(worker.calls.map((call) => call[0])).toEqual(['send'])
})

it('a command the Mac cannot resolve still goes as typed', async () => {
  const { base, calls } = context()
  base.api.resolveSlash = async () => {
    throw new Error('offline')
  }
  await sendFromChat(base, '/compact', [])
  expect(calls).toEqual([['send', '/compact', [], 'queue']])
})
