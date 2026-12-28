// @vitest-environment jsdom
import type { ChatSearchHit } from '@bridge/shared'
import { afterEach, expect, it, vi } from 'vitest'
import { mockApi, settle } from '../testing/mac-api'
import { render } from '../testing/render'
import { ChatSearchResults, searching } from './ChatSearch'

let closeView: (() => Promise<void>) | undefined
afterEach(async () => {
  await closeView?.()
  closeView = undefined
})

it('asks the Mac only once the words are long enough', () => {
  expect(searching(' a ')).toBe(false)
  expect(searching('ci')).toBe(true)
})

it('lists the chats that match, marks archived ones, and opens one', async () => {
  const { api } = mockApi((mock) => {
    mock.addEntry('s1', 'user.message', { role: 'user', text: 'the cache is cold' })
    mock.addChat({ id: 's2', title: 'Old cache work' }).archivedAt = '2026-12-01T00:00:00Z'
  })
  const onOpen = vi.fn<(hit: ChatSearchHit) => void>()
  const view = await render(<ChatSearchResults query="cache" api={api} now={Date.now()} onOpen={onOpen} />)
  closeView = view.close
  expect(view.text()).toContain('Searching for “cache”…')
  await settle(400)
  expect(view.text()).toContain('Said in the chat')
  await view.press('Old cache work, archived')
  expect(onOpen.mock.calls[0]?.[0]).toMatchObject({ sessionId: 's2', archived: true })
})

it('says when nothing matches, and can search deeper', async () => {
  const { api, calls } = mockApi()
  const view = await render(<ChatSearchResults query="zebra" api={api} now={Date.now()} onOpen={() => {}} />)
  closeView = view.close
  await settle(400)
  expect(view.text()).toContain('No matches for “zebra”.')
  await view.press('Search deeper')
  await settle()
  expect(calls.filter((method) => method === 'sessions/search_chats')).toHaveLength(2)
})
