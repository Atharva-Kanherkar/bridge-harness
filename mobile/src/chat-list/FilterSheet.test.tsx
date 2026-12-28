// @vitest-environment jsdom
import { DEFAULT_CHAT_VIEW, type ChatView } from '@bridge/shared'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { render } from '../testing/render'
import { FilterSheet } from './FilterSheet'

vi.mock('../services', () => ({}))

let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
})

it('narrows chats by status and agent, groups and sorts them, and resets to the default', async () => {
  const seen: ChatView[] = []
  function Harness() {
    const [view, setView] = useState<ChatView>(DEFAULT_CHAT_VIEW)
    return (
      <FilterSheet
        visible
        view={view}
        agents={[{ id: 'codex', label: 'Codex' }]}
        onChange={(next) => {
          seen.push(next)
          setView(next)
        }}
        onClose={() => {}}
      />
    )
  }
  const view = await render(<Harness />)
  close = view.close
  expect(view.has('Reset')).toBe(false)
  expect(view.has('Trail')).toBe(false)
  await view.press('Waiting')
  await view.press('Codex')
  await view.press('Date')
  await view.press('Name')
  expect(seen.at(-1)).toEqual({ ...DEFAULT_CHAT_VIEW, status: 'waiting', agent: 'codex', groupBy: 'date', sortBy: 'name' })
  await view.press('Reset')
  expect(seen.at(-1)).toEqual(DEFAULT_CHAT_VIEW)
  expect(view.has('Reset')).toBe(false)
})
