import { HostRoute } from '../../../src/places/HostRoute'
import { MemoryView } from '../../../src/places/memory/MemoryView'

export default function MemoryScreen() {
  return <HostRoute>{(place) => <MemoryView {...place} />}</HostRoute>
}
