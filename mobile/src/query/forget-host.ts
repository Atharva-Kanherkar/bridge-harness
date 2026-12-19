// Forgetting a Mac: its Keychain entry, then its connection, every cached
// answer from it and the drafts of its chats. A Keychain failure rejects and leaves all of it in place.

import type { QueryClient } from '@tanstack/react-query'
import type { HostRegistry } from '../transport/hosts/host-registry'
import type { DraftStore } from '../drafts/draft-store'
import { hostKeys } from './keys'

export async function forgetHost(
  registry: HostRegistry,
  queryClient: QueryClient,
  drafts: Pick<DraftStore, 'forgetHost'>,
  hostId: string
): Promise<void> {
  await registry.forget(hostId)
  await queryClient.cancelQueries({ queryKey: hostKeys.all(hostId) })
  queryClient.removeQueries({ queryKey: hostKeys.all(hostId) })
  await drafts.forgetHost(hostId)
}
