// The app's lifecycle into the connections: background pauses them, the
// foreground resumes them, and a network change wakes them.

import * as Network from 'expo-network'
import { useEffect } from 'react'
import { AppState } from 'react-native'
import type { HostRegistry } from '../transport/hosts/host-registry'

export function useAppLifecycle(registry: HostRegistry): void {
  useEffect(() => {
    registry.setForeground(AppState.currentState !== 'background')
    const app = AppState.addEventListener('change', (state) => {
      registry.setForeground(state !== 'background')
    })
    // The first event reports the network as it already is; every later one
    // that leaves the phone connected is a change worth a fresh look.
    let first = true
    let network: { remove: () => void } | null = null
    try {
      network = Network.addNetworkStateListener((event) => {
        if (!first && event.isConnected) {
          registry.networkChanged()
        }
        first = false
      })
    } catch {
      network = null
    }
    return () => {
      app.remove()
      network?.remove()
    }
  }, [registry])
}
