// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it } from 'vitest'
import { mockApi, settle } from '../testing/mac-api'
import { render } from '../testing/render'
import { ChangesView } from './ChangesView'

let closeView: (() => Promise<void>) | undefined
afterEach(async () => {
  await closeView?.()
  closeView = undefined
})

async function open(prepare?: Parameters<typeof mockApi>[0]) {
  const mac = mockApi(prepare)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = await render(
    <QueryClientProvider client={client}>
      <ChangesView api={mac.api} hostId="mac" workspaceId="w1" sessionId="s1" online polling={false} />
    </QueryClientProvider>
  )
  closeView = view.close
  await settle()
  return { ...mac, view }
}

it('names the branch and its base, and lists uncommitted and committed files', async () => {
  const { view } = await open()
  expect(view.host.ownerDocument.querySelector('[aria-label="feat/phone compared with origin/main"]')).not.toBeNull()
  expect(view.text()).toContain('↑1')
  expect(view.has('Changes, 1')).toBe(true)
  expect(view.has('Committed on branch, 1')).toBe(true)
  expect(view.text()).toContain('vs origin/main')
  expect(view.has('src/app.ts, modified')).toBe(true)
  expect(view.text()).toContain('2 files')
})

it('opens a file’s diff from the Mac', async () => {
  const { view, calls } = await open()
  expect(view.text()).not.toContain('const speed = 2')
  await view.press('src/app.ts, modified')
  await settle()
  expect(calls).toContain('workspaces/workspace_file_diff')
  expect(view.text()).toContain('+const speed = 2')
  expect(view.text()).toContain('-const speed = 1')
})

it('shows only what this chat changed, with its baseline and the patch it carries', async () => {
  const { view, calls } = await open()
  await view.pressStarting('This chat')
  await settle()
  expect(calls).toContain('workspaces/session_changes')
  expect(view.has('Changed in this chat, 1')).toBe(true)
  expect(view.text()).toContain('across 2 turns.')
  const before = calls.filter((method) => method === 'workspaces/workspace_file_diff').length
  await view.press('src/app.ts, modified')
  await settle()
  expect(view.text()).toContain('+const speed = 2')
  expect(calls.filter((method) => method === 'workspaces/workspace_file_diff').length).toBe(before)
})

it('says the working tree is clean when nothing changed', async () => {
  const { view } = await open((chats) => {
    chats.git.entries = []
    chats.git.committed = []
  })
  expect(view.text()).toContain('No changes')
  expect(view.text()).toContain('The working tree matches the last commit, and this branch has nothing beyond origin/main.')
})

it('folds a section away and back', async () => {
  const { view } = await open()
  await view.press('Changes, 1')
  expect(view.has('src/app.ts, modified')).toBe(false)
  await view.press('Changes, 1')
  expect(view.has('src/app.ts, modified')).toBe(true)
})
