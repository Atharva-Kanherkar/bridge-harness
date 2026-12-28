import { HostRoute } from '../../../src/places/HostRoute'
import { MarketplaceView } from '../../../src/places/marketplace/MarketplaceView'

export default function MarketplaceScreen() {
  return <HostRoute>{(place) => <MarketplaceView {...place} />}</HostRoute>
}
