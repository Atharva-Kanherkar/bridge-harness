// @vitest-environment jsdom
import { act, createRef } from 'react'
import { expect, it, vi } from 'vitest'
import { render } from '../testing/render'
import { RequestError } from '../transport/rpc/errors'
import { Composer, type ComposerHandle } from './Composer'

const held = vi.hoisted(() => new Map<string, string>())

vi.mock('../platform/haptics', () => ({ answered: () => {}, tapped: () => {} }))
vi.mock('../services', () => ({
  drafts: {
    load: async (_host: string, chat: string) => held.get(chat) ?? '',
    save: (_host: string, chat: string, text: string) => void held.set(chat, text)
  }
}))
vi.mock('./photos', () => ({
  pickPhotos: async () => [{ id: 'p', uri: 'data:image/png;base64,aGk=', mediaType: 'image/png', base64Data: 'aGk=' }],
  photoFrom: (id: string, uri: string) => ({ id, uri, mediaType: 'image/png', base64Data: 'aGk=' })
}))
vi.mock('expo-audio', () => ({
  useAudioStream: () => ({ stream: { start: async () => {}, stop: () => {} } }),
  requestRecordingPermissionsAsync: async () => ({ granted: true }),
  setAudioModeAsync: async () => {}
}))
vi.mock('./input/files', () => ({ pickFiles: async () => [] }))

const box = { hostId: 'mac', online: true, turnActive: false, placeholder: 'Message Claude' }

it('opens with the chat’s draft, sends it once and clears it', async () => {
  held.set('a', 'half a thought')
  const onSend = vi.fn<(...sent: unknown[]) => Promise<void>>(async () => {})
  const view = await render(<Composer {...box} chatId="a" onSend={onSend} />)
  expect((view.labelled('Message') as HTMLTextAreaElement).value).toBe('half a thought')
  await view.type('Message', ' a whole thought ')
  expect(held.get('a')).toBe(' a whole thought ')
  await view.press('Send')
  expect(onSend.mock.calls).toEqual([['a whole thought', []]])
  expect((view.labelled('Message') as HTMLTextAreaElement).value).toBe('')
  expect(held.get('a')).toBe('')
  await view.close()
})

it('a failed send gives back the text and the photo, and says why', async () => {
  const onSend = vi.fn<() => Promise<void>>(async () => {
    throw RequestError.offline('x')
  })
  const view = await render(<Composer {...box} chatId="b" onSend={onSend} />)
  await view.press('Add photo')
  await view.type('Message', 'look')
  await view.press('Send')
  expect(view.text()).toContain('Not connected to your Mac.')
  expect((view.labelled('Message') as HTMLTextAreaElement).value).toBe('look')
  expect(view.has('Remove photo')).toBe(true)
  expect(held.get('b')).toBe('look')
  await view.press('Remove photo')
  expect(view.has('Remove photo')).toBe(false)
  await view.close()
})

it('shows Stop while a turn runs, and says when stopping failed', async () => {
  const onStop = vi.fn<() => Promise<void>>(async () => {
    throw RequestError.timeout('x')
  })
  const view = await render(<Composer {...box} chatId="c" turnActive onSend={async () => {}} onStop={onStop} />)
  await view.press('Stop')
  expect(onStop).toHaveBeenCalledTimes(1)
  expect(view.text()).toContain('Your Mac took too long to answer.')
  await view.update(<Composer {...box} chatId="c" onSend={async () => {}} onStop={onStop} />)
  expect(view.has('Stop')).toBe(false)
  await view.close()
})

it('a drafted message goes above what was typed and is not sent', async () => {
  const ref = createRef<ComposerHandle>()
  const onSend = vi.fn<() => Promise<void>>(async () => {})
  const view = await render(<Composer {...box} chatId="d" ref={ref} onSend={onSend} />)
  await act(async () => ref.current?.draft('Fix the failing checks'))
  expect((view.labelled('Message') as HTMLTextAreaElement).value).toBe('Fix the failing checks')
  await view.type('Message', 'and the lint')
  await act(async () => ref.current?.draft('Fix it'))
  expect((view.labelled('Message') as HTMLTextAreaElement).value).toBe('Fix it\n\nand the lint')
  expect(onSend).not.toHaveBeenCalled()
  expect(held.get('d')).toBe('Fix it\n\nand the lint')
  await view.close()
})

it('Edit puts a failed turn back once, ahead of what was typed, with its photos', async () => {
  const ref = createRef<ComposerHandle>()
  const view = await render(<Composer {...box} chatId="e" ref={ref} onSend={async () => {}} />)
  await view.type('Message', 'and the lint')
  const photo = 'data:image/png;base64,aGk='
  await act(async () => ref.current?.edit('Fix the failing checks', [photo]))
  await act(async () => ref.current?.edit('Fix the failing checks', [photo]))
  expect((view.labelled('Message') as HTMLTextAreaElement).value).toBe('Fix the failing checks\n\nand the lint')
  expect(view.host.querySelectorAll('[aria-label="Remove photo"]')).toHaveLength(1)
  await view.close()
})
