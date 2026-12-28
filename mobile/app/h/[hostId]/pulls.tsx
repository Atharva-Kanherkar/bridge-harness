import { HostRoute } from '../../../src/places/HostRoute'
import { PullsView } from '../../../src/places/pulls/PullsView'

export default function PullsScreen() {
  return <HostRoute>{(place) => <PullsView {...place} />}</HostRoute>
}
