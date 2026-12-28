// @vitest-environment jsdom
import type { Session } from '@bridge/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Alert, Pressable, Text } from 'react-native'
import { afterEach, expect, it, vi } from 'vitest'
import { mockApi, settle } from '../testing/mac-api'
import { render } from '../testing/render'
import type { HostConnection } from '../transport/connection/host-connection'
import { useChatMenu, type InChat } from './ChatMenu'

let closeView: (() => Promise<void>) | undefined
afterEach(async () => {
  await closeView?.()
  closeView = undefined
  vi.restoreAllMocks()
})

type Button = { text?: string; onPress?: () => void }

async function open(options: { incognito?: boolean; inChat?: InChat; pinned?: string[] } = {}) {
  const mac = mockApi((mock) => {
    mock.chat('s1').session.incognito = options.incognito ?? false
  })
  const connection = {
    request: mac.caller.request,
    streams: { add: () => () => {} }
  } as unknown as HostConnection
  const toggle = vi.fn<(chatId: string) => Promise<void>>(async () => {})
  const alerts: { message: string; buttons: Button[] }[] = []
  vi.spyOn(Alert, 'alert').mockImplementation((message, _detail, buttons) => void alerts.push({ message: message ?? '', buttons: (buttons ?? []) as Button[] }))
  const session = (): Session => mac.chats.chat('s1').session

  function Host() {
    const menu = useChatMenu({
      hostId: 'mac',
      connection,
      online: true,
      pins: { pinned: options.pinned ?? [], toggle },
      ...(options.inChat ? { inChat: options.inChat } : {})
    })
    return (
      <>
        <Pressable accessibilityRole="button" accessibilityLabel="Open menu" onPress={() => menu.open(session())}>
          <Text>Open menu</Text>
        </Pressable>
        {menu.element}
      </>
    )
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = await render(
    <QueryClientProvider client={client}>
      <Host />
    </QueryClientProvider>
  )
  closeView = view.close
  await view.press('Open menu')
  return { ...mac, view, toggle, alerts }
}

it('pins, renames and archives a chat from its row, with the desktop’s words', async () => {
  const { view, chats, toggle, alerts } = await open()
  expect(view.has('Search this chat')).toBe(false)
  await view.press('Pin chat')
  expect(toggle.mock.calls).toEqual([['s1']])

  await view.press('Open menu')
  await view.press('Rename chat')
  await view.type('Name', 'Faster CI')
  await view.press('Save')
  await settle()
  expect(chats.chat('s1').session.title).toBe('Faster CI')

  await view.press('Open menu')
  await view.press('Archive')
  expect(alerts[0]?.message).toBe(
    'Archive Faster CI? Any running session will stop automatically. Its history is kept, and its worktree is reclaimed if nothing is unsaved there.'
  )
  alerts[0]?.buttons.find((button) => button.text === 'Archive')?.onPress?.()
  await settle()
  expect(chats.chat('s1').archivedAt).toBeDefined()
  expect(alerts[1]?.message).toBe('Faster CI was archived. Its history is kept in Archived chats.')
})

it('in the chat, offers its search and branches and ends the session', async () => {
  const inChat = { branches: 2, onSearch: vi.fn<() => void>(), onBranches: vi.fn<() => void>(), onGone: vi.fn<() => void>() }
  const { view, chats } = await open({ inChat, pinned: ['s1'] })
  expect(view.has('Unpin chat')).toBe(true)
  await view.press('Search this chat')
  expect(inChat.onSearch).toHaveBeenCalledOnce()
  await view.press('Open menu')
  await view.press('Branches')
  expect(inChat.onBranches).toHaveBeenCalledOnce()
  await view.press('Open menu')
  await view.press('End session')
  await settle()
  expect(chats.chat('s1').session.status).toBe('stopped')
})

it('erases an incognito chat after its own warning, and offers nothing to share', async () => {
  const inChat = { branches: 1, onSearch: () => {}, onBranches: () => {}, onGone: vi.fn<() => void>() }
  const { view, chats, alerts } = await open({ incognito: true, inChat })
  expect(view.has('Share chat')).toBe(false)
  expect(view.has('Add to trail…')).toBe(false)
  await view.press('End and erase')
  expect(alerts[0]?.message).toBe('End Speed up CI? Bridge erases this incognito chat and keeps nothing of it. This cannot be undone.')
  alerts[0]?.buttons.find((button) => button.text === 'End and erase')?.onPress?.()
  await settle()
  expect(chats.chats.has('s1')).toBe(false)
  expect(inChat.onGone).toHaveBeenCalledOnce()
  expect(alerts[1]?.message).toBe('Speed up CI was erased. Bridge kept nothing of it.')
})
