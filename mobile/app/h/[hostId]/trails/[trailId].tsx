import { useLocalSearchParams } from 'expo-router'
import { HostRoute } from '../../../../src/places/HostRoute'
import { TrailPage } from '../../../../src/places/trails/TrailPage'

export default function TrailScreen() {
  const { trailId } = useLocalSearchParams<{ trailId: string }>()
  return <HostRoute>{(place) => <TrailPage {...place} trailId={trailId} />}</HostRoute>
}
