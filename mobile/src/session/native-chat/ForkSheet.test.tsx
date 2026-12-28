// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { render } from '../../testing/render'
import type { ForkWorktree } from '../../transport/rpc/methods'
import { ForkSheet } from './ForkSheet'

const sheet = { visible: true, chatName: 'Speed up CI', online: true, onClose: () => {} }

it('forks with the title and the worktree picked, sharing the workspace by default', async () => {
  const onFork = vi.fn<(title: string | null, worktree: ForkWorktree) => Promise<void>>(async () => {})
  const view = await render(<ForkSheet {...sheet} onFork={onFork} />)
  expect(view.text()).toContain('New branch of Speed up CI from this message')
  expect(view.text()).toContain('Two sessions writing the same files')
  await view.press('Create fork')
  await view.pressStarting('New worktree and branch')
  expect(view.text()).toContain('bridge/fork/')
  await view.type('Fork title', '  Try nextest  ')
  await view.press('Create fork')
  expect(onFork.mock.calls).toEqual([
    [null, 'shared'],
    ['Try nextest', 'new']
  ])
  await view.close()
})

it('says why a fork failed, and cannot fork while the Mac is away', async () => {
  const view = await render(
    <ForkSheet
      {...sheet}
      onFork={async () => {
        throw new Error('That message is not in this chat.')
      }}
    />
  )
  await view.press('Create fork')
  expect(view.text()).toContain('That message is not in this chat.')
  await view.update(<ForkSheet {...sheet} online={false} onFork={async () => {}} />)
  expect(view.disabled('Create fork')).toBe(true)
  await view.close()
})
