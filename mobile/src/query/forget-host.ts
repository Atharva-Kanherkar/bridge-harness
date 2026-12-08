// Forgetting a Mac: its connection, its Keychain entry and every cached
// answer from it.

import type { QueryClient } from '@tanstack/react-query'
import type { HostRegistry } from '../transport/hosts/host-registry'
import { hostKeys } from './keys'

export async function forgetHost(registry: HostRegistry, queryClient: QueryClient, hostId: string): Promise<void> {
  await queryClient.cancelQueries({ queryKey: hostKeys.all(hostId) })
  queryClient.removeQueries({ queryKey: hostKeys.all(hostId) })
  await registry.forget(hostId)
}
