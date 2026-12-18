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
