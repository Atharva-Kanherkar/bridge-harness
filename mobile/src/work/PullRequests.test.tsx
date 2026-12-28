// @vitest-environment jsdom
import type { SessionPullRequest } from '@bridge/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Alert, Linking } from 'react-native'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mockPullRequest } from '../testing/mock-mac/chats'
import { mockApi, settle } from '../testing/mac-api'
import { render } from '../testing/render'
import { PullRequestList, repoOf } from './PullRequests'

type Button = { text?: string; onPress?: () => void }
let alerts: { title: string; detail: string; buttons: Button[] }[] = []
let closeView: (() => Promise<void>) | undefined
beforeEach(() => {
  alerts = []
  vi.spyOn(Alert, 'alert').mockImplementation((title, detail, buttons) => void alerts.push({ title: title ?? '', detail: detail ?? '', buttons: (buttons ?? []) as Button[] }))
})
afterEach(async () => {
  vi.restoreAllMocks()
  await closeView?.()
  closeView = undefined
})

async function open(fields: Record<string, unknown> = {}, onFix?: (pr: SessionPullRequest) => void) {
  const pr = mockPullRequest(fields)
  const mac = mockApi((chats) => {
    chats.chat('s1').pullRequests.push(pr)
  })
  const onChanged = vi.fn<() => void>()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = await render(
    <QueryClientProvider client={client}>
      <PullRequestList
        api={mac.api}
        hostId="mac"
        sessionId="s1"
        workspaceId="w1"
        prs={[pr as unknown as SessionPullRequest]}
        online
        refreshing={false}
        now={Date.parse('2026-12-01T10:06:00Z')}
        onRetry={() => {}}
        onChanged={onChanged}
        onFix={onFix}
      />
    </QueryClientProvider>
  )
  closeView = view.close
  return { ...mac, view, pr, onChanged }
}

it('reads the repository from a pull request address', () => {
  expect(repoOf('https://github.com/acme/app/pull/7')).toBe('acme/app')
})

it('opens a row on its checks, failures first, with their logs', async () => {
  const opened = vi.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
  const onFix = vi.fn<(pr: SessionPullRequest) => void>()
  const { view } = await open({}, onFix)
  expect(view.text()).not.toContain('lint')
  await view.pressStarting('#7 Speed up CI')
  await settle()
  const checks = [...view.host.querySelectorAll('[aria-label^="Checks on #7"] [aria-label]')].map((row) => row.getAttribute('aria-label'))
  expect(checks.filter((label) => label?.includes(', '))).toEqual(['test, Failed', 'lint, Passed', 'build, Passed'])
  expect(view.text()).toContain('updated 1m ago')
  await view.press('Logs for test')
  expect(opened).toHaveBeenCalledWith('https://github.com/acme/app/runs/2')
  await view.press('Fix the failing check')
  expect(onFix).toHaveBeenCalledOnce()
})

it('merges with the strategy picked and the subject GitHub would write', async () => {
  const { view, chats, onChanged } = await open()
  await view.pressStarting('#7 Speed up CI')
  await settle()
  await view.press('Squash and merge')
  expect((view.labelled('Commit subject') as HTMLInputElement).value).toBe('Speed up CI (#7)')
  await view.press('Create a merge commit')
  expect((view.labelled('Commit subject') as HTMLInputElement).value).toBe('Merge pull request #7 from feat/phone')
  expect(view.has('Rebase and merge')).toBe(false)
  await view.press('Confirm Create a merge commit')
  await settle()
  expect(chats.git.acted).toEqual([expect.objectContaining({ kind: 'merge', number: 7, strategy: 'merge', subject: 'Merge pull request #7 from feat/phone' })])
  expect(view.text()).toContain('Merged')
  expect(onChanged).toHaveBeenCalled()
})

it('asks before it closes a pull request, and closes it on confirm', async () => {
  const { view, chats } = await open()
  await view.pressStarting('#7 Speed up CI')
  await settle()
  await view.press('Close')
  expect(alerts[0]?.title).toBe('Close #7 without merging')
  expect(alerts[0]?.detail).toBe('The branch stays on GitHub. You can reopen it from this pane.')
  expect(chats.git.acted).toEqual([])
  await settle()
  alerts[0]?.buttons.find((button) => button.text === 'Close pull request')?.onPress?.()
  await settle()
  expect(chats.git.acted).toEqual([{ kind: 'setState', target: 'pullRequest', number: 7, operation: 'close' }])
  expect(chats.chat('s1').pullRequests[0]?.['state']).toBe('closed')
})

it('offers Ready for review on a draft and Re-run failed when a check failed', async () => {
  const { view } = await open({ isDraft: true })
  await view.pressStarting('#7 Speed up CI')
  await settle()
  expect(view.has('Ready for review')).toBe(true)
  expect(view.has('Re-run failed')).toBe(true)
})

it('offers only Reopen on a closed pull request', async () => {
  const { view } = await open({ state: 'closed', checkDetails: [] })
  await view.pressStarting('#7 Speed up CI')
  await settle()
  expect(view.has('Reopen')).toBe(true)
  expect(view.has('Close')).toBe(false)
  expect(view.has('Squash and merge')).toBe(false)
  expect(view.text()).toContain('Checks no longer matter on a settled pull request.')
})

it('attaches a pull request by its number', async () => {
  const { view, chats, onChanged } = await open()
  await view.press('Attach a pull request')
  await view.type('Pull request URL or number', '#12')
  await view.press('Attach')
  await settle()
  expect(chats.chat('s1').pullRequests.map((pr) => pr['number'])).toEqual([7, 12])
  expect(onChanged).toHaveBeenCalledOnce()
})
