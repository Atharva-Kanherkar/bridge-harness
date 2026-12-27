// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { mockApi, settle } from '../testing/mac-api'
import { render } from '../testing/render'
import { GitActions } from './GitActions'

let closeView: (() => Promise<void>) | undefined
afterEach(async () => {
  await closeView?.()
  closeView = undefined
})

async function open(options: { dirtyFiles?: number; remoteReady?: boolean; turnActive?: boolean; online?: boolean; pushed?: boolean } = {}) {
  const mac = mockApi((chats) => {
    chats.git.pushed = options.pushed ?? false
  })
  const onChanged = vi.fn<() => void>()
  const onRemoteChange = vi.fn<(ready: boolean) => void>()
  const view = await render(
    <GitActions
      api={mac.api}
      sessionId="s1"
      branch="feat/phone"
      dirtyFiles={options.dirtyFiles ?? 1}
      turnActive={options.turnActive ?? false}
      online={options.online ?? true}
      remoteReady={options.remoteReady}
      onRemoteChange={onRemoteChange}
      onChanged={onChanged}
    />
  )
  closeView = view.close
  return { ...mac, view, onChanged, onRemoteChange }
}

it('commits every uncommitted file with the message typed', async () => {
  const { view, chats, onChanged, onRemoteChange } = await open()
  await view.press('Commit')
  expect(view.text()).toContain('Commits all 1 uncommitted files on feat/phone, including any this chat did not make.')
  expect(view.disabled('Commit changes')).toBe(true)
  await view.type('Commit message', 'Speed up the app')
  await view.press('Commit changes')
  await settle()
  expect(view.text()).toContain('Committed fed4321 · 1 files, +1 −1')
  expect(chats.git.entries).toEqual([])
  expect(onChanged).toHaveBeenCalledOnce()
  expect(onRemoteChange).toHaveBeenCalledWith(false)
})

it('shows a refused commit with the hook output and keeps the form', async () => {
  const { view, onChanged } = await open()
  await view.press('Commit')
  await view.type('Commit message', 'please refuse')
  await view.press('Commit changes')
  await settle()
  expect(view.text()).toContain('The pre-commit hook failed.')
  expect(view.text()).toContain('lint: 1 error')
  expect(view.has('Commit changes')).toBe(true)
  expect(onChanged).not.toHaveBeenCalled()
})

it('prepares a push, shows what it will do, and pushes only on confirm', async () => {
  const { view, chats, onRemoteChange } = await open()
  await view.press('Push')
  await settle()
  expect(view.text()).toContain('Push feat/phone to origin at abc1234.')
  expect(chats.git.pushed).toBe(false)
  await view.press('Confirm push')
  await settle()
  expect(chats.git.pushed).toBe(true)
  expect(view.text()).toContain('Pushed feat/phone to origin')
  expect(onRemoteChange).toHaveBeenCalledWith(true)
})

it('opens a pull request in two steps once the branch is pushed', async () => {
  const { view, chats } = await open({ pushed: true, remoteReady: true })
  await view.press('Open pull request')
  expect(view.disabled('Prepare pull request')).toBe(true)
  await view.type('Pull request title', 'Speed up CI')
  await view.press('Prepare pull request')
  await settle()
  expect(view.text()).toContain('Open a pull request from feat/phone into main on acme/app.')
  await view.press('Confirm pull request')
  await settle()
  expect(view.text()).toContain('Pull request #8 opened')
  expect(chats.chat('s1').pullRequests.map((pr) => pr['title'])).toEqual(['Speed up CI'])
})

it('tells the branch is not pushed when the Mac refuses the pull request', async () => {
  const { view, onRemoteChange } = await open()
  await view.press('Open pull request')
  await view.type('Pull request title', 'Speed up CI')
  await view.press('Prepare pull request')
  await settle()
  expect(view.text()).toContain('Push the branch first.')
  expect(onRemoteChange).toHaveBeenCalledWith(false)
})

it('offers nothing to commit on a clean checkout, and waits on a running turn or an unpushed branch', async () => {
  const clean = await open({ dirtyFiles: 0, remoteReady: false })
  expect(clean.view.disabled('Commit')).toBe(true)
  expect(clean.view.text()).toContain('Nothing to commit')
  expect(clean.view.text()).toContain('Push first')
  expect(clean.view.disabled('Open pull request')).toBe(true)
  await clean.view.close()
  const running = await open({ turnActive: true })
  expect(running.view.text()).toContain('A turn is running')
  for (const label of ['Commit', 'Push', 'Open pull request']) {
    expect(running.view.disabled(label)).toBe(true)
  }
})
