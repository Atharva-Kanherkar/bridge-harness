// Forgetting a Mac: its Keychain entry, then its connection, its sealed
// cache (key first, then files), every cached answer from it and the drafts of
// its chats. A Keychain failure rejects and leaves the rest in place.

import type { QueryClient } from '@tanstack/react-query'
import type { HostRegistry } from '../transport/hosts/host-registry'
import type { DraftStore } from '../drafts/draft-store'
import { sealedCache } from '../cache/installed'
import type { SealedCache } from '../cache/sealed-cache'
import { hostKeys } from './keys'

export async function forgetHost(
  registry: HostRegistry,
  queryClient: QueryClient,
  drafts: Pick<DraftStore, 'forgetHost'>,
  hostId: string,
  cache: Pick<SealedCache, 'forgetHost'> | null = sealedCache()
): Promise<void> {
  await registry.forget(hostId)
  await cache?.forgetHost(hostId)
  await queryClient.cancelQueries({ queryKey: hostKeys.all(hostId) })
  queryClient.removeQueries({ queryKey: hostKeys.all(hostId) })
  await drafts.forgetHost(hostId)
}
