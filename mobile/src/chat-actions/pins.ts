// The chats pinned on the Mac, as the desktop sidebar keeps them. Kept fresh
// by the Mac's layout notice, so a pin made on either side shows on both.

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo } from 'react'
import { hostKeys } from '../query/keys'
import type { HostConnection } from '../transport/connection/host-connection'
import { MacApi } from '../transport/rpc/methods'

const NONE: readonly string[] = []

export function usePins(hostId: string, connection: HostConnection | undefined, online: boolean) {
  const client = useQueryClient()
  const key = useMemo(() => hostKeys.chatLayout(hostId), [hostId])
  const api = useMemo(() => (connection ? new MacApi(connection) : null), [connection])
  const layout = useQuery({
    queryKey: key,
    queryFn: () => (api as MacApi).chatLayout(),
    enabled: api !== null && online
  })
  useEffect(
    () => connection?.streams.add({ method: 'sessions/chat_layout_changed', onEvent: () => void client.invalidateQueries({ queryKey: key }) }),
    [connection, client, key]
  )
  const pinned = layout.data?.pinned ?? NONE
  const order = layout.data?.order ?? NONE
  const toggle = useCallback(
    async (chatId: string): Promise<void> => {
      if (!api) {
        return
      }
      const next = pinned.includes(chatId) ? pinned.filter((id) => id !== chatId) : [...pinned, chatId]
      client.setQueryData(key, await api.setPinned(next))
    },
    [api, client, key, pinned]
  )
  return useMemo(() => ({ pinned, order, toggle }), [pinned, order, toggle])
}
