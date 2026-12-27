// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { fakeApi, settle } from '../../testing/mac-api'
import { render } from '../../testing/render'
import { pushed } from '../../testing/router'
import { NotePage } from './NotePage'
import { Notes } from './NotesList'

vi.mock('expo-router', () => import('../../testing/router'))
vi.mock('../../services', () => ({}))

let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
  pushed.length = 0
})

const row = (id: string, title: string, fields: object = {}) => ({
  id,
  title,
  kind: 'note',
  preview: '',
  state: 'open',
  parentId: null,
  updatedAt: '2026-12-01T10:00:00Z',
  seq: 1,
  ...fields
})

it('lists notes, searches them, captures a thought and starts a page', async () => {
  let notes = [row('n1', 'Launch plan'), row('t1', 'Subtask', { kind: 'task', parentId: 'n1' })]
  const mac = fakeApi({
    'notes/list_notes': (params) => ({ notes: notes.filter((one) => !params['query'] || one.title.includes(String(params['query']))), root: '/notes' }),
    'notes/capture_note': (params) => {
      const made = row('n2', String(params['body']))
      notes = [made, ...notes]
      return made
    },
    'notes/create_page': () => row('n3', 'Untitled')
  })
  const view = await render(<Notes {...mac.place()} />)
  close = view.close
  await settle()
  expect(view.text()).toContain('Launch plan')
  expect(view.text()).not.toContain('Subtask')
  await view.type('Capture a thought', 'Ship on Friday')
  await view.press('Save to inbox')
  await settle()
  expect(mac.sent('notes/capture_note')).toEqual([{ body: 'Ship on Friday' }])
  expect(view.text()).toContain('Ship on Friday')
  await view.type('Search notes', 'Launch')
  await settle(250)
  expect(mac.sent('notes/list_notes').at(-1)).toEqual({ query: 'Launch' })
  expect(view.text()).not.toContain('Ship on Friday')
  await view.press('New page')
  await settle()
  expect(mac.sent('notes/create_page')).toEqual([{ title: 'Untitled', content: '' }])
  expect(pushed.at(-1)).toEqual({ pathname: '/h/[hostId]/notes/[noteId]', params: { hostId: 'mac', noteId: 'n3', edit: '1' } })
})

it('reads a note, saves an edit against the version it read, and says when the Mac refused it', async () => {
  let page = { markdown: '# Plan\n\nShip it.', seq: 4, note: row('n1', 'Plan'), databaseId: null }
  let refuse = false
  const mac = fakeApi({
    'notes/read_page': () => page,
    'notes/edit_page': (params) => {
      if (refuse) {
        throw new Error('The page changed since you opened it.')
      }
      page = { ...page, markdown: String(params['text']), seq: 5 }
      return { seq: 5 }
    }
  })
  const view = await render(<NotePage {...mac.place()} noteId="n1" />)
  close = view.close
  await settle()
  expect(view.text()).toContain('Ship it.')
  await view.press('Edit')
  await view.type('Note text', '# Plan\n\nShip it Friday.')
  await view.press('Save')
  await settle()
  expect(mac.sent('notes/edit_page')).toEqual([{ id: 'n1', text: '# Plan\n\nShip it Friday.', baseSeq: 4 }])
  expect(view.text()).toContain('Ship it Friday.')
  refuse = true
  await view.press('Edit')
  await view.type('Note text', 'Other words')
  await view.press('Save')
  await settle()
  expect(mac.sent('notes/edit_page').at(-1)).toMatchObject({ baseSeq: 5 })
  expect(view.text()).toContain('The page changed since you opened it.')
})

it('opens a new page ready to type, and leaves a database to the Mac', async () => {
  const mac = fakeApi({ 'notes/read_page': (params) => ({ markdown: '', seq: 1, note: row(String(params['id']), 'Untitled'), databaseId: params['id'] === 'db' ? 'db' : null }) })
  const fresh = await render(<NotePage {...mac.place()} noteId="n3" startEditing />)
  await settle()
  expect(fresh.has('Note text')).toBe(true)
  await fresh.close()
  const table = await render(<NotePage {...mac.place()} noteId="db" />)
  close = table.close
  await settle()
  expect(table.text()).toContain('Open it on your Mac')
  expect(table.has('Edit')).toBe(false)
})
