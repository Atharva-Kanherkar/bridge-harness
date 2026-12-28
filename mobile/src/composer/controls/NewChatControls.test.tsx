// @vitest-environment jsdom
import { CONTEXT_TEXT, type AdapterDescriptor, type BridgeState } from '@bridge/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { MockChats } from '../../testing/mock-mac/chats'
import { render } from '../../testing/render'
import { RequestError } from '../../transport/rpc/errors'
import { FavoriteStore } from './favorites'
import { modelChipText } from './ModelSheet'
import { useNewChatControls, type NewChatControls } from './NewChatControls'

vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))

let closeView: (() => Promise<void>) | undefined
afterEach(async () => {
  await closeView?.()
  closeView = undefined
})

async function newChat() {
  const chats = new MockChats()
  const calls: { method: string; params: Record<string, unknown> }[] = []
  const caller = {
    request: async (method: string, params?: unknown) => {
      calls.push({ method, params: (params ?? {}) as Record<string, unknown> })
      const answer = chats.handle(method, params)
      if (answer === undefined) {
        throw RequestError.rpc(method, { code: -32601, message: 'Method not found' })
      }
      return answer
    }
  }
  const adapters = (chats.handle('health/health', {}) as { adapters: readonly AdapterDescriptor[] }).adapters
  const state = (chats.handle('state/get_app_state_delta', {}) as { full: BridgeState }).full
  const favorites = new FavoriteStore({ getItem: async () => null, setItem: async () => {} })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const latest: { controls?: NewChatControls } = {}

  function Controls() {
    const controls = useNewChatControls({
      hostId: 'mac',
      caller,
      state,
      adapters,
      online: true,
      favorites,
      onRefreshModels: async () => {}
    })
    latest.controls = controls
    return (
      <>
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
  const now = (): NewChatControls => {
    if (!latest.controls) {
      throw new Error('not drawn')
    }
    return latest.controls
  }
  const chipLabel = () => {
    const { choice } = now()
    const pick = { harness: choice.model?.harness ?? 'claude', model: choice.model?.model ?? 'claude-opus-5-5', account: null }
    return modelChipText(adapters, pick, choice.effort).accessibilityLabel
  }
  return { calls, view, now, chipLabel }
}

it('starts on the Mac’s defaults and sends no choice it did not make', async () => {
  const { view, now, chipLabel } = await newChat()
  expect(view.has(chipLabel())).toBe(true)
  expect(view.text()).toContain('Opus 5.5')
  expect(now().workspaceId).toBeNull()
  expect(now().choice).toEqual({ model: null, toolSelection: null })
  expect(now().speed).toBeNull()
})

it('carries the thinking effort to a new model, and drops a speed it lacks', async () => {
  const { view, now, chipLabel } = await newChat()
  await view.press(chipLabel())
  await view.press('High')
  await view.press('Fast')
  expect(now().speed).toBe('fast')
  await view.press('GPT-5.6')
  expect(now().choice).toMatchObject({ model: { harness: 'codex', model: 'gpt-5.6' }, effort: 'high' })
  expect(now().speed).toBeNull()
  await view.press('Full access')
  expect(now().choice.access).toBe('full')
})

it('sends the chat mode, the agent and Auto from Options', async () => {
  const { view, now } = await newChat()
  await view.press('Options')
  await view.press('Orchestrator')
  expect(now().choice.target).toEqual({ kind: 'orchestrator' })
  await view.press('Reviewer')
  expect(now().choice.target).toEqual({ kind: 'agent', agentId: 'reviewer' })
  await view.press('Auto')
  expect(now().choice.autoMode).toBe(true)
  await view.press('Queue')
  expect(now().choice.activeTurnInput).toBe('queue')
})

it('picks a project, and without a worktree switches its branch on the Mac', async () => {
  const { calls, view, now } = await newChat()
  await view.pressStarting('Project and branch')
  await view.press('bridge-harness')
  await settle()
  expect(now().workspaceId).toBe('w1')
  expect(view.has('feat/phone')).toBe(false)
  await view.press(CONTEXT_TEXT.worktree)
  expect(now().choice.createWorktree).toBe(false)
  await settle()
  await view.press('feat/phone')
  await settle()
  expect(calls.find((call) => call.method === 'workspaces/checkout_workspace_branch')?.params).toEqual({
    workspaceId: 'w1',
    branch: 'feat/phone'
  })
  await view.press(CONTEXT_TEXT.worktree)
  expect(now().choice.createWorktree).toBe(true)
  expect(view.has('feat/phone')).toBe(false)
})

it('keeps a tool turned off for the new chat, and forgets it with another model', async () => {
  const { view, now, chipLabel } = await newChat()
  await view.press('Options')
  await view.pressStarting('Tools')
  await settle()
  await view.press('Linear')
  expect(now().choice.toolSelection).toMatchObject({ serversOff: ['linear'] })
  await view.press('Done')
  await view.press(chipLabel())
  await view.press('Sonnet 5.5')
  expect(now().choice.toolSelection).toBeNull()
})
