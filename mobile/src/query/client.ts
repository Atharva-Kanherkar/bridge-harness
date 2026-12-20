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
        networkMode: 'always',
        staleTime: 30_000,
        gcTime: DAY_MS,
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
