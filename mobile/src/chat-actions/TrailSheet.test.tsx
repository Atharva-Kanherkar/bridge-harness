// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import { mockApi, settle } from '../testing/mac-api'
import { render } from '../testing/render'
import { TrailSheet } from './TrailSheet'

let closeView: (() => Promise<void>) | undefined
afterEach(async () => {
  await closeView?.()
  closeView = undefined
})

async function open(prepare?: Parameters<typeof mockApi>[0], online = true) {
  const mac = mockApi(prepare)
  const onClose = vi.fn<() => void>()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = await render(
    <QueryClientProvider client={client}>
      <TrailSheet hostId="mac" api={mac.api} chat={{ id: 's1', title: 'Speed up CI', workspaceId: 'w1' }} online={online} onClose={onClose} />
    </QueryClientProvider>
  )
  closeView = view.close
  await settle()
  return { ...mac, view, onClose }
}

it('starts a new trail from the chat with the title typed', async () => {
  const { view, chats, onClose } = await open()
  expect(view.text()).toContain('Add “Speed up CI” to a trail')
  await view.type('Trail title', '  CI trail  ')
  await view.press('Create')
  await settle()
  expect(chats.trails.map((trail) => [trail.title, trail.sessionIds, trail.workspaceId])).toEqual([['CI trail', ['s1'], 'w1']])
  expect(onClose).toHaveBeenCalledOnce()
})

it('adds the chat to an open trail it is not on yet', async () => {
  const { view, chats, onClose } = await open((mock) => {
    mock.trails.push({ id: 't1', title: 'Release', stage: 0, sessionIds: ['s2'], workspaceId: 'w1' })
    mock.trails.push({ id: 't2', title: 'Already there', stage: 0, sessionIds: ['s1'], workspaceId: 'w1' })
  })
  expect(view.text()).not.toContain('Already there')
  await view.pressStarting('Release')
  await settle()
  expect(chats.trails[0]?.sessionIds).toEqual(['s2', 's1'])
  expect(onClose).toHaveBeenCalledOnce()
})

it('cannot create a trail while the Mac is away', async () => {
  const { view } = await open(undefined, false)
  expect(view.disabled('Create')).toBe(true)
})
