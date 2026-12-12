// Forgetting a Mac: its Keychain entry, then its connection and every cached
// answer from it. A Keychain failure rejects and leaves all of it in place.

import type { QueryClient } from '@tanstack/react-query'
import type { HostRegistry } from '../transport/hosts/host-registry'
import { hostKeys } from './keys'

export async function forgetHost(registry: HostRegistry, queryClient: QueryClient, hostId: string): Promise<void> {
  await registry.forget(hostId)
  await queryClient.cancelQueries({ queryKey: hostKeys.all(hostId) })
  queryClient.removeQueries({ queryKey: hostKeys.all(hostId) })
}
