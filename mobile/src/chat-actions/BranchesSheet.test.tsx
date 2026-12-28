// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { Refusal } from '../components/failure'
import type { BranchTip } from '../session/branches'
import { render } from '../testing/render'
import { BranchesSheet } from './BranchesSheet'

const NOW = Date.parse('2026-12-26T10:00:00Z')
const TIPS: BranchTip[] = [
  { entryId: 'e9', said: 'Use nextest instead', role: 'user', createdAt: '2026-12-26T09:58:00Z', current: true },
  { entryId: 'e4', said: 'Cache the target folder', role: 'assistant', createdAt: '2026-12-26T09:00:00Z', current: false }
]

it('marks the current branch and switches to another one', async () => {
  const onSwitch = vi.fn<(entryId: string) => Promise<void>>(async () => {})
  const onClose = vi.fn<() => void>()
  const view = await render(<BranchesSheet branches={TIPS} now={NOW} online onSwitch={onSwitch} onClose={onClose} />)
  expect(view.text()).toContain('Your history is kept and no files are changed.')
  await view.press('Current branch: Use nextest instead')
  expect(onSwitch).not.toHaveBeenCalled()
  await view.press('Cache the target folder')
  expect(onSwitch.mock.calls).toEqual([['e4']])
  expect(onClose).toHaveBeenCalledOnce()
  await view.close()
})

it('says why a switch failed, and cannot switch while the Mac is away', async () => {
  const view = await render(
    <BranchesSheet
      branches={TIPS}
      now={NOW}
      online
      onSwitch={async () => {
        throw new Refusal('That message is not in this chat.')
      }}
      onClose={() => {}}
    />
  )
  await view.press('Cache the target folder')
  expect(view.text()).toContain('That message is not in this chat.')
  await view.update(<BranchesSheet branches={TIPS} now={NOW} online={false} onSwitch={async () => {}} onClose={() => {}} />)
  expect(view.labelled('Cache the target folder').getAttribute('aria-disabled')).toBe('true')
  await view.close()
})
