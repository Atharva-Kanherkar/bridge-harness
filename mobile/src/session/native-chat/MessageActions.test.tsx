// @vitest-environment jsdom
import type { ConversationItem, ReplyTarget } from '@bridge/shared'
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { copied } from '../../testing/clipboard'
import { render } from '../../testing/render'
import { RowActionsContext, TranscriptRow, type RowActions } from './Rows'

let sequence = 0
const item = (type: ConversationItem['type'], extra: Partial<ConversationItem> = {}): ConversationItem => {
  sequence += 1
  return { key: `${type}-${sequence}`, type, eventId: sequence, text: '', data: {}, sequence, turn: 1, ...extra }
}
const reply = (text: string, extra: Partial<ConversationItem> = {}) =>
  item('message', { role: 'assistant', text, status: 'completed', entryId: 'entry-a', ...extra })

function rows(items: ConversationItem[], actions: RowActions, turnActive = false) {
  return (
    <RowActionsContext.Provider value={actions}>
      {items.map((one) => (
        <TranscriptRow key={one.key} row={{ kind: 'item', key: one.key, item: one }} turnActive={turnActive} />
      ))}
    </RowActionsContext.Provider>
  )
}

afterEach(() => {
  copied.length = 0
  document.body.innerHTML = ''
})

it('a finished reply offers Copy, Reply, Select text and Fork from here', async () => {
  const onFork = vi.fn<(item: ConversationItem) => void>()
  const onReply = vi.fn<(target: ReplyTarget) => void>()
  const view = await render(rows([reply('Use **nextest**.')], { onFork, onReply }))
  await view.press('Copy')
  expect(copied).toEqual(['Use **nextest**.'])
  expect(view.has('Copied')).toBe(true)
  await view.press('Fork from here')
  expect(onFork.mock.calls[0]?.[0].entryId).toBe('entry-a')
  await view.press('Reply to this response')
  expect(onReply).toHaveBeenCalledWith({ entryId: 'entry-a', excerpt: 'Use **nextest**.' })
  expect(view.has('Select text')).toBe(true)
  await view.close()
})

it('a reply still streaming has no actions yet', async () => {
  const actions: RowActions = { onFork: () => {}, onReply: () => {} }
  const view = await render(rows([reply('Half a sen', { status: 'streaming' })], actions))
  expect(view.has('Copy')).toBe(false)
  await view.update(rows([item('message', { role: 'assistant', text: 'Done.', status: 'completed' })], actions))
  expect(view.has('Copy')).toBe(true)
  await view.close()
})

it('Select text cites the words picked, never the whole reply', async () => {
  const onCite = vi.fn<(target: ReplyTarget) => void>()
  const view = await render(rows([reply('The tests pass now. Ship it.')], { onCite }))
  await view.press('Select text')
  expect(view.disabled('Cite text')).toBe(true)
  const field = view.labelled('Message text') as HTMLTextAreaElement
  await act(async () => {
    field.focus()
    field.setSelectionRange(4, 18)
    document.dispatchEvent(new Event('selectionchange'))
    field.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }))
  })
  await view.press('Cite text')
  expect(onCite).toHaveBeenCalledWith({ entryId: 'entry-a', excerpt: 'tests pass now', cited: true })
  await view.close()
})

it('your own message opens its actions when held, and copies without the reply marker', async () => {
  vi.useFakeTimers()
  const onFork = vi.fn<(item: ConversationItem) => void>()
  const text = '<!-- bridge-reply entry-a: The user is replying to this earlier assistant message. -->\n> Done.\n\nand the docs'
  const view = await render(rows([item('message', { role: 'user', text, status: 'completed', entryId: 'entry-u' })], { onFork }))
  const bubble = [...document.body.querySelectorAll<HTMLElement>('[tabindex]')].find((node) => node.textContent?.includes('and the docs'))
  await act(async () => {
    bubble?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    vi.advanceTimersByTime(800)
  })
  vi.useRealTimers()
  await view.press('Copy')
  expect(copied).toEqual(['> Done.\n\nand the docs'])
  await act(async () => {
    bubble?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }))
  })
  await view.close()
})

it('the last failed turn offers Retry and Edit; a running turn or an older failure does not', async () => {
  const onRetry = vi.fn<(prompt: ConversationItem) => Promise<void>>(async () => {})
  const onEdit = vi.fn<(prompt: ConversationItem) => void>()
  const prompt = item('message', { role: 'user', text: 'fix it', status: 'completed' })
  const older = item('error', { text: 'Request timed out' })
  const failure = item('error', { text: 'Request timed out' })
  const actions: RowActions = { failed: { errorKey: failure.key, prompt }, onRetry, onEdit }
  const view = await render(rows([older, prompt, failure], actions))
  expect(view.host.querySelectorAll('[aria-label="Retry the same message"]')).toHaveLength(1)
  await view.press('Retry the same message')
  expect(onRetry).toHaveBeenCalledWith(prompt)
  await view.press('Edit in composer')
  expect(onEdit).toHaveBeenCalledWith(prompt)
  await view.update(rows([older, prompt, failure], actions, true))
  expect(view.has('Retry the same message')).toBe(false)
  expect(view.has('Edit in composer')).toBe(false)
  await view.close()
})

it('a shell block in a finished reply runs in the chat folder and says it went', async () => {
  let settle: ((failure?: Error) => void) | undefined
  const onRun = vi.fn<(command: string) => Promise<void>>(
    () => new Promise((resolve, reject) => (settle = (failure) => (failure ? reject(failure) : resolve())))
  )
  const view = await render(rows([reply('Try:\n\n```bash\n$ git status\n```\n\n```ts\nconst a = 1\n```')], { onRun }))
  expect(view.host.querySelectorAll('[aria-label="Run in the chat folder"]')).toHaveLength(1)
  await view.press('Run in the chat folder')
  expect(onRun).toHaveBeenCalledWith('git status')
  await act(async () => settle?.())
  expect(view.has('Sent')).toBe(true)
  await view.close()
})

it('a failed run says so, and a block anywhere but a finished reply has no Run', async () => {
  let fail: (() => void) | undefined
  const onRun = vi.fn<(command: string) => Promise<void>>(() => new Promise((_, reject) => (fail = () => reject(new Error('No folder')))))
  const view = await render(rows([reply('```sh\nls\n```')], { onRun }))
  await view.press('Run in the chat folder')
  await act(async () => fail?.())
  expect(view.has('Couldn’t run. No folder.')).toBe(true)
  await view.update(rows([reply('```sh\nls\n```', { status: 'streaming' })], { onRun }))
  expect(view.has('Run in the chat folder')).toBe(false)
  await view.update(rows([reply('```sh\nls\n```')], {}))
  expect(view.has('Run in the chat folder')).toBe(false)
  expect(view.has('Copy code')).toBe(true)
  await view.close()
})

it('draws a Bridge diagram, and opens an agent page full screen with the Mac page policy', async () => {
  const spec = {
    caption: 'Forks share history',
    ariaLabel: 'Two branches from one message',
    nodes: [
      { id: 'a', row: 0, col: 0, label: 'parent' },
      { id: 'b', row: 1, col: 1, label: 'fork', emphasis: 'active' }
    ],
    edges: [{ from: 'a', to: 'b', curve: true }]
  }
  const page = item('activity', {
    title: 'html_render',
    data: { name: 'mcp__bridge__html_render', input: { html: '<h1>Report</h1>', title: 'Weekly report' } }
  })
  const view = await render(rows([reply('```diagram\n' + JSON.stringify(spec) + '\n```'), page], {}))
  expect(view.text()).toContain('parent')
  expect(view.text()).toContain('Forks share history')
  expect(view.text()).toContain('Weekly report')
  const opens = [...document.body.querySelectorAll('[aria-label="Open full screen"]')]
  expect(opens).toHaveLength(2)
  await act(async () => (opens[1] as HTMLElement).click())
  const frame = document.body.querySelector('iframe[aria-label="Weekly report"]')
  expect(frame?.getAttribute('data-html')).toContain('Content-Security-Policy')
  expect(frame?.getAttribute('data-html')).toContain('<h1>Report</h1>')
  await view.close()
})

it('a diagram that does not read keeps its source', async () => {
  const view = await render(rows([reply('```diagram\n{"nodes": []}\n```')], {}))
  expect(view.text()).toContain('{"nodes": []}')
  expect(view.has('Open full screen')).toBe(false)
  await view.close()
})
