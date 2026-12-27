import { Notes } from '../../../../src/places/notes/NotesList'
import { HostRoute } from '../../../../src/places/HostRoute'

export default function NotesScreen() {
  return <HostRoute>{(place) => <Notes {...place} />}</HostRoute>
}
