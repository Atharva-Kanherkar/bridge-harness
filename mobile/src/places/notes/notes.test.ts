import { expect, it } from 'vitest'
import type { NoteRow } from '../../transport/rpc/methods'
import { listedNotes, noteTitle } from './notes'

const note = (id: string, fields: Partial<NoteRow> = {}): NoteRow => ({
  id,
  title: id,
  kind: 'note',
  preview: '',
  state: 'open',
  parentId: null,
  updatedAt: '2026-12-01T10:00:00Z',
  seq: 1,
  ...fields
})

it('lists notes as the desktop All tab does, newest first', () => {
  const notes = [
    note('old', { updatedAt: '2026-11-01T10:00:00Z' }),
    note('archived', { state: 'archived' }),
    note('task in a page', { kind: 'task', parentId: 'old' }),
    note('loose task', { kind: 'task', updatedAt: '2026-12-02T10:00:00Z' }),
    note('table', { kind: 'database' })
  ]
  expect(listedNotes(notes).map((one) => one.id)).toEqual(['loose task', 'table', 'old'])
  expect(noteTitle({ title: null, preview: '\n# Launch plan\nmore' })).toBe('Launch plan')
})
