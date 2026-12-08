// The query cache. Server state from each Mac flows through it; only queries
// marked `meta.persist` are written to AsyncStorage, for a fast first paint,
// and nothing secret ever is.

import AsyncStorage from '@react-native-async-storage/async-storage'
import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister'
import { QueryClient, type Query } from '@tanstack/react-query'
import type { PersistQueryClientOptions } from '@tanstack/react-query-persist-client'
import { isRequestError } from '../transport/rpc/errors'

const DAY_MS = 24 * 60 * 60 * 1000

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // "Online" is per Mac, which the connection knows; not the phone's internet.
        networkMode: 'always',
        staleTime: 30_000,
        gcTime: DAY_MS,
        // The Mac's own refusal will not change on a retry; a lost line might.
        retry: (failures, error) => failures < 2 && !isRequestError(error, 'rpc') && !isRequestError(error, 'offline')
      }
    }
  })
}

export function shouldPersist(query: Query): boolean {
  return query.state.status === 'success' && query.meta?.['persist'] === true
}

export function persistOptions(buster: string): Omit<PersistQueryClientOptions, 'queryClient'> {
  return {
    persister: createAsyncStoragePersister({ storage: AsyncStorage, key: 'bridge.query-cache' }),
    maxAge: DAY_MS,
    buster,
    dehydrateOptions: { shouldDehydrateQuery: shouldPersist }
  }
}
