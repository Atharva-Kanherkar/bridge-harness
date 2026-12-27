import { HostRoute } from '../../../../src/places/HostRoute'
import { TrailsList } from '../../../../src/places/trails/TrailsList'

export default function TrailsScreen() {
  return <HostRoute>{(place) => <TrailsList {...place} />}</HostRoute>
}
