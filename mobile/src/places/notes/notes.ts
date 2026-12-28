// Which notes the phone lists, as the desktop's All tab does.

import { noteDisplayTitle } from '@bridge/shared'
import type { NoteRow } from '../../transport/rpc/methods'

/** Pages, inbox notes and databases, newest first. A task under a page is part of that page. */
export function listedNotes(notes: readonly NoteRow[]): NoteRow[] {
  return notes
    .filter((note) => note.state !== 'archived' && !(note.kind === 'task' && note.parentId))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export const noteTitle = (note: Pick<NoteRow, 'title' | 'preview'>): string =>
  noteDisplayTitle({ title: note.title ?? null, preview: note.preview })
