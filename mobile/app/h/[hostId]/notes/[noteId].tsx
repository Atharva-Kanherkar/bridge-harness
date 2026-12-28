import { useLocalSearchParams } from 'expo-router'
import { HostRoute } from '../../../../src/places/HostRoute'
import { NotePage } from '../../../../src/places/notes/NotePage'

export default function NoteScreen() {
  const { noteId, edit } = useLocalSearchParams<{ noteId: string; edit?: string }>()
  return <HostRoute>{(place) => <NotePage {...place} noteId={noteId} startEditing={edit === '1'} />}</HostRoute>
}
