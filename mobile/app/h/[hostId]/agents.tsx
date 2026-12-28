import { AgentsView } from '../../../src/places/agents/AgentsView'
import { HostRoute } from '../../../src/places/HostRoute'

export default function AgentsScreen() {
  return <HostRoute>{(place) => <AgentsView {...place} />}</HostRoute>
}
