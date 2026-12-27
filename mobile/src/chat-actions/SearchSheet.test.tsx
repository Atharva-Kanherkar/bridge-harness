// @vitest-environment jsdom
import { RECALL_PAGE_SIZE, RECALL_UNAVAILABLE } from '@bridge/shared'
import { afterEach, expect, it, vi } from 'vitest'
import { mockApi, settle } from '../testing/mac-api'
import { render } from '../testing/render'
import { SearchSheet } from './SearchSheet'

const NOW = Date.now()

let closeView: (() => Promise<void>) | undefined
afterEach(async () => {
  await closeView?.()
  closeView = undefined
})

function withEntries(count: number) {
  return mockApi((chats) => {
    for (let index = 0; index < count; index += 1) {
      chats.addEntry('s1', 'user.message', { text: `cache step ${index}` })
    }
    chats.addEntry('s1', 'user.message', { text: 'unrelated' })
  })
}

it('pages the matches and shows the one tapped in the chat', async () => {
  const { api, chats } = withEntries(RECALL_PAGE_SIZE + 2)
  const onJump = vi.fn<(entryId: string) => boolean>(() => true)
  const onClose = vi.fn<() => void>()
  const view = await render(<SearchSheet sessionId="s1" api={api} now={NOW} onJump={onJump} onClose={onClose} />)
  closeView = view.close
  await view.type('Search this chat', 'cache')
  await settle(250)
  expect(view.text()).toContain(`This chat only · ${RECALL_PAGE_SIZE} loaded`)
  await view.press('Show more')
  await settle()
  expect(view.text()).toContain(`${RECALL_PAGE_SIZE + 2} matches`)
  expect(view.has('Show more')).toBe(false)
  await view.press('You: cache step 0')
  expect(onJump.mock.calls).toEqual([[chats.chat('s1').entries[0]?.id]])
  expect(onClose).toHaveBeenCalledOnce()
})

it('says when the chat cannot show a match, and when nothing matches', async () => {
  const { api } = withEntries(1)
  const view = await render(<SearchSheet sessionId="s1" api={api} now={NOW} onJump={() => false} onClose={() => {}} />)
  closeView = view.close
  await view.type('Search this chat', 'cache')
  await settle(250)
  await view.press('You: cache step 0')
  expect(view.text()).toContain(RECALL_UNAVAILABLE)
  await view.type('Search this chat', 'nothing like this')
  expect(view.text()).not.toContain(RECALL_UNAVAILABLE)
  await settle(250)
  expect(view.text()).toContain('No matches in this chat.')
})
