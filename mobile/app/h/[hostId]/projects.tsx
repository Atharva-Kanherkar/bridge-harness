import { HostRoute } from '../../../src/places/HostRoute'
import { ProjectsView } from '../../../src/places/projects/ProjectsView'

export default function ProjectsScreen() {
  return <HostRoute>{(place) => <ProjectsView {...place} />}</HostRoute>
}
