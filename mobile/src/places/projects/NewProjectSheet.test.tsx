// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { fakeApi, settle } from '../../testing/mac-api'
import { render } from '../../testing/render'
import { NewProjectSheet } from './NewProjectSheet'

vi.mock('expo-router', () => import('../../testing/router'))
vi.mock('../../services', () => ({}))

let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
})

const repo = (nameWithOwner: string, isPrivate = false) => ({ nameWithOwner, url: `https://github.com/${nameWithOwner}`, isPrivate, pushedAt: null })

it('finds a repository on GitHub, clones it, and starts a chat with no project', async () => {
  const mac = fakeApi({
    'workspaces/search_github_repos': () => ({ repositories: [repo('acme/site', true), repo('acme/api')] }),
    'workspaces/clone_workspace_repo': () => ({ projects: [], workspaces: [], sessions: [], events: [] })
  })
  const done = { cloned: 0, chat: 0 }
  const view = await render(
    <NewProjectSheet visible {...mac.place()} onClose={() => {}} onStartChat={() => (done.chat += 1)} onCloned={() => (done.cloned += 1)} />
  )
  close = view.close
  expect(view.disabled('Clone')).toBe(true)
  await view.type('Repository to clone', 'acme')
  await settle(400)
  expect(mac.sent('workspaces/search_github_repos')).toEqual([{ query: 'acme' }])
  expect(view.text()).toContain('Private')
  await view.pressStarting('acme/site')
  await view.press('Clone')
  await settle()
  expect(mac.sent('workspaces/clone_workspace_repo')).toEqual([{ url: 'https://github.com/acme/site' }])
  expect(done.cloned).toBe(1)
  await view.pressStarting('Start a chat')
  expect(done.chat).toBe(1)
})

it('clones a pasted URL without searching, and says why a clone failed', async () => {
  const mac = fakeApi({
    'workspaces/search_github_repos': () => ({ repositories: [] }),
    'workspaces/clone_workspace_repo': () => {
      throw new Error('That folder already exists.')
    }
  })
  const view = await render(<NewProjectSheet visible {...mac.place()} onClose={() => {}} onStartChat={() => {}} onCloned={() => {}} />)
  close = view.close
  await view.type('Repository to clone', 'git@github.com:acme/site.git')
  await settle(400)
  expect(mac.sent('workspaces/search_github_repos')).toEqual([])
  await view.press('Clone')
  await settle()
  expect(mac.sent('workspaces/clone_workspace_repo')).toEqual([{ url: 'git@github.com:acme/site.git' }])
  expect(view.text()).toContain('That folder already exists.')
})
