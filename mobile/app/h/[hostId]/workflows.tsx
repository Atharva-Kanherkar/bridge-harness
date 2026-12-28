import { HostRoute } from '../../../src/places/HostRoute'
import { WorkflowsView } from '../../../src/places/workflows/WorkflowsView'

export default function WorkflowsScreen() {
  return <HostRoute>{(place) => <WorkflowsView {...place} />}</HostRoute>
}
