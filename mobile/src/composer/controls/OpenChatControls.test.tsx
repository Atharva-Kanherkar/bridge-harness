// @vitest-environment jsdom
import { compactCopy, fixPrompt, type AdapterDescriptor, type SessionPullRequest } from '@bridge/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { MockChats } from '../../testing/mock-mac/chats'
import { render } from '../../testing/render'
import { RequestError } from '../../transport/rpc/errors'
import { FavoriteStore } from './favorites'
import { modelChipText } from './ModelSheet'
import { useOpenChatControls } from './OpenChatControls'

vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))
vi.mock('../../services/hooks', () => ({ useNow: () => Date.parse('2026-12-26T10:00:00Z') }))

const FAILING: SessionPullRequest = {
  number: 12,
  title: 'Fix linking',
  url: 'https://github.com/o/r/pull/12',
  state: 'open',
  isDraft: false,
  headBranch: 'feat/x',
  headSha: 'abc1234',
  checks: { total: 2, queued: 0, inProgress: 0, passed: 1, failed: 1, skipped: 0, cancelled: 0 },
  checkDetails: [],
  attribution: 'toolCompletion',
  attachedAt: '2026-12-26T09:00:00Z',
  fetchedAt: '2026-12-26T09:59:00Z',
  stale: false,
  error: null
}

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))

let closeView: (() => Promise<void>) | undefined
afterEach(async () => {
  await closeView?.()
  closeView = undefined
})

async function openChat(options: { turnActive?: boolean; prs?: SessionPullRequest[] } = {}) {
  const chats = new MockChats()
  chats.addChat({ id: 's1' })
  const calls: { method: string; params: Record<string, unknown> }[] = []
  const caller = {
    request: async (method: string, params?: unknown) => {
      calls.push({ method, params: (params ?? {}) as Record<string, unknown> })
      if (method === 'github/github_session_prs') {
        return { pullRequests: options.prs ?? [] }
      }
      const answer = chats.handle(method, params)
      if (answer === undefined) {
        throw RequestError.rpc(method, { code: -32601, message: 'Method not found' })
      }
      return answer
    }
  }
  const adapters = (chats.handle('health/health', {}) as { adapters: readonly AdapterDescriptor[] }).adapters
  const stored = new Map<string, string>()
  const favorites = new FavoriteStore({
    getItem: async (key) => stored.get(key) ?? null,
    setItem: async (key, value) => void stored.set(key, value)
  })
  const drafted: string[] = []
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

  function Controls() {
    const controls = useOpenChatControls({
      hostId: 'mac',
      caller,
      session: chats.chat('s1').session,
      state: undefined,
      adapters,
      online: true,
      turnActive: options.turnActive ?? false,
      background: { items: [], latestTurn: 0 },
      favorites,
      onDraft: (text) => drafted.push(text),
      onRefreshModels: async () => {}
    })
    return (
      <>
        {controls.shelf}
        {controls.accessory}
        {controls.strip}
      </>
    )
  }
  const view = await render(
    <QueryClientProvider client={client}>
      <Controls />
    </QueryClientProvider>
  )
  closeView = view.close
  await settle()
  const chip = () => modelChipText(adapters, { harness: 'claude', model: chats.chat('s1').session.model ?? null, account: null }, chats.chat('s1').session.effort)
  const rerender = () =>
    view.update(
      <QueryClientProvider client={client}>
        <Controls />
      </QueryClientProvider>
    )
  return { chats, calls, view, chip, rerender, drafted, stored }
}

it('switches the model on the Mac with the person’s own login', async () => {
  const { chats, calls, view, chip, rerender } = await openChat()
  await view.press(chip().accessibilityLabel)
  await view.press('Sonnet 5.5')
  await settle()
  const change = calls.find((call) => call.method === 'sessions/update_chat_model')
  expect(change?.params).toMatchObject({ sessionId: 's1', harness: 'claude', model: 'claude-sonnet-5-5', account: 'claude' })
  expect(chats.chat('s1').session.model).toBe('claude-sonnet-5-5')
  await rerender()
  expect(view.has(chip().accessibilityLabel)).toBe(true)
})

it('locks the models while a reply comes, and keeps thinking open', async () => {
  const { calls, view, chip } = await openChat({ turnActive: true })
  await view.press(chip().accessibilityLabel)
  expect(view.text()).toContain('Wait for the current response before switching models')
  expect(view.disabled('Sonnet 5.5')).toBe(true)
  await view.press('High')
  await settle()
  expect(calls.find((call) => call.method === 'sessions/update_chat_model')?.params).toMatchObject({ effort: 'high' })
})

it('finds a model by search and stars it into Favorites', async () => {
  const { view, chip, stored } = await openChat()
  await view.press(chip().accessibilityLabel)
  await view.type('Search models', 'gpt')
  expect(view.has('GPT-5.6')).toBe(true)
  expect(view.has('Opus 5.5')).toBe(false)
  await view.type('Search models', '')
  expect(view.text()).not.toContain('Favorites')
  await view.press('Add Opus 5.5 to favorites')
  expect(view.text()).toContain('Favorites')
  expect(view.has('Remove Opus 5.5 from favorites')).toBe(true)
  expect([...stored.values()].join()).toContain('claude-opus-5-5')
})

it('saves access with the chat’s revision', async () => {
  const { chats, calls, view, chip } = await openChat()
  await view.press(chip().accessibilityLabel)
  await view.press('Full access')
  await settle()
  expect(calls.find((call) => call.method === 'sessions/update_chat_options')?.params).toMatchObject({
    expectedRevision: 1,
    access: 'full',
    activeTurnInput: 'steer'
  })
  expect(chats.chat('s1').options.access).toBe('full')
})

it('turns one tool off from Options, then says it was saved', async () => {
  const { chats, view } = await openChat()
  await view.press('Options')
  await view.pressStarting('Tools')
  await view.press('Linear')
  await settle()
  expect(chats.chat('s1').tools.selection).toMatchObject({ serversOff: ['linear'] })
  expect(view.text()).toContain('Saved')
})

it('opens the context lens from the ring and compacts the chat', async () => {
  const { chats, view } = await openChat()
  await view.pressStarting('Context')
  await settle()
  expect(view.text()).toContain('42%')
  expect(view.text()).toContain('Tool results')
  await view.press(compactCopy('claude', 'Claude Code', 'harness').label)
  await settle()
  expect(chats.submitted.map((sent) => sent.text)).toEqual(['/compact'])
})

it('shows a failing pull request above the box, and Fix it drafts the fix', async () => {
  const { view, drafted } = await openChat({ prs: [FAILING] })
  expect(view.text()).toContain('#12')
  await view.press('Fix it')
  expect(drafted).toEqual([fixPrompt(FAILING)])
})
