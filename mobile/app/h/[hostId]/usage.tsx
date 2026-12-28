import { HostRoute } from '../../../src/places/HostRoute'
import { UsageView } from '../../../src/places/usage/UsageView'

export default function UsageScreen() {
  return <HostRoute>{(place) => <UsageView {...place} />}</HostRoute>
}
