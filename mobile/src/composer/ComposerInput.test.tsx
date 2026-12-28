// @vitest-environment jsdom
import type { ReplyTarget, SlashCommand, SuggestCompletionResult } from '@bridge/shared'
import { act } from 'react'
import { expect, it, vi } from 'vitest'
import { render } from '../testing/render'
import { Composer, SHELL_WITH_IMAGES, type ComposerExtras } from './Composer'

vi.mock('../platform/haptics', () => ({ answered: () => {}, tapped: () => {} }))
vi.mock('../services', () => ({ drafts: { load: async () => '', save: () => {} } }))
vi.mock('./photos', () => ({
  pickPhotos: async () => [{ id: 'p', uri: 'data:image/png;base64,aGk=', mediaType: 'image/png', base64Data: 'aGk=' }],
  photoFrom: () => ({})
}))
vi.mock('expo-audio', () => ({
  useAudioStream: () => ({ stream: { start: async () => {}, stop: () => {} } }),
  requestRecordingPermissionsAsync: async () => ({ granted: true }),
  setAudioModeAsync: async () => {}
}))
vi.mock('./input/files', () => ({ pickFiles: async () => [] }))

const box = { hostId: 'mac', online: true, turnActive: false, placeholder: 'Message Claude' }
const value = (view: Awaited<ReturnType<typeof render>>) => (view.labelled('Message') as HTMLTextAreaElement).value
const command = (name: string): SlashCommand => ({ name, description: `${name} it`, harness: 'claude', kind: 'builtin' })

it('a `/` lists the agent’s commands, and picking one puts it in the box', async () => {
  const extras: ComposerExtras = { commands: [command('compact'), command('review')] }
  const view = await render(<Composer {...box} chatId="s1" extras={extras} onSend={async () => {}} />)
  await view.type('Message', '/co')
  expect(view.has('/compact')).toBe(true)
  expect(view.has('/review')).toBe(false)
  await view.press('/compact')
  expect(value(view)).toBe('/compact ')
  await view.close()
})

it('an `@` reads the chat’s files once, and picking one mentions it', async () => {
  const load = vi.fn<() => void>()
  const files = (paths: string[] | null): ComposerExtras => ({ files: { paths, problem: null, load } })
  const view = await render(<Composer {...box} chatId="s2" extras={files(null)} onSend={async () => {}} />)
  await view.type('Message', 'look at @app')
  expect(load).toHaveBeenCalledTimes(1)
  await view.update(<Composer {...box} chatId="s2" extras={files(['src/app.ts', 'README.md'])} onSend={async () => {}} />)
  await view.press('src/app.ts')
  expect(value(view)).toBe('look at @src/app.ts ')
  await view.close()
})

it('a `!` line runs in the chat’s folder, a bare `!` cannot be sent, and photos are refused', async () => {
  const onSend = vi.fn<(...sent: unknown[]) => Promise<void>>(async () => {})
  const view = await render(<Composer {...box} chatId="s3" extras={{ shellFolder: 'bridge' }} onSend={onSend} />)
  await view.type('Message', '!')
  expect(view.text()).toContain('Runs in bridge.')
  expect(view.disabled('Run')).toBe(true)
  await view.press('Run')
  expect(onSend).not.toHaveBeenCalled()
  await view.type('Message', '!git status')
  await view.press('Add photo')
  await view.press('Run')
  expect(view.text()).toContain(SHELL_WITH_IMAGES)
  expect(onSend).not.toHaveBeenCalled()
  await view.press('Remove photo')
  await view.press('Run')
  expect(onSend.mock.calls).toEqual([['!git status', []]])
  await view.close()
})

it('shows what a reply answers, and Cancel reply drops it', async () => {
  const cancel = vi.fn<() => void>()
  const target: ReplyTarget = { excerpt: 'The tests pass now.' }
  const view = await render(<Composer {...box} chatId="s4" extras={{ reply: { target, cancel } }} onSend={async () => {}} />)
  expect(view.text()).toContain('Replying to')
  expect(view.text()).toContain('The tests pass now.')
  await view.press('Cancel reply')
  expect(cancel).toHaveBeenCalledTimes(1)
  await view.close()
})

it('a file picked on the phone is mentioned by the path the Mac saved it at', async () => {
  const attach = vi.fn<() => Promise<string[]>>(async () => ['/Users/me/.bridge/uploads/notes.txt'])
  const view = await render(<Composer {...box} chatId="s5" extras={{ attach }} onSend={async () => {}} />)
  await view.type('Message', 'read this')
  await view.press('Add file')
  expect(value(view)).toBe('read this @/Users/me/.bridge/uploads/notes.txt ')
  await view.close()
})

it('a failed upload says so and keeps the words', async () => {
  const attach = vi.fn<() => Promise<string[]>>(async () => {
    throw new Error('disk full')
  })
  const view = await render(<Composer {...box} chatId="s6" extras={{ attach }} onSend={async () => {}} />)
  await view.type('Message', 'read this')
  await view.press('Add file')
  expect(view.text()).toContain('That file could not be sent to your Mac. Try again.')
  expect(value(view)).toBe('read this')
  await view.close()
})

it('while a turn runs, Send says what it will do and why', async () => {
  const extras: ComposerExtras = { busyLabel: 'Queue', busyNote: 'Codex takes it after this turn.' }
  const view = await render(<Composer {...box} chatId="s7" turnActive extras={extras} onSend={async () => {}} onStop={async () => {}} />)
  await view.type('Message', 'also do the docs')
  expect(view.has('Queue')).toBe(true)
  expect(view.text()).toContain('Codex takes it after this turn.')
  await view.close()
})

it('offers the Mac’s next words after a pause, and Accept adds them', async () => {
  const request = vi.fn<(text: string) => Promise<SuggestCompletionResult>>(async () => ({ suggestion: ' and the docs', usedFallback: false }))
  const extras: ComposerExtras = { suggestion: { enabled: true, request } }
  const view = await render(<Composer {...box} chatId="s8" extras={extras} onSend={async () => {}} />)
  await view.type('Message', 'fix the tests')
  await act(() => new Promise((done) => setTimeout(done, 450)))
  expect(request).toHaveBeenCalledWith('fix the tests')
  await view.press('Accept suggestion')
  expect(value(view)).toBe('fix the tests and the docs')
  await view.close()
})
