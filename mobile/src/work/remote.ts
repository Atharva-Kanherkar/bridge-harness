// Whether this chat's branch is on its remote at the same commit, read every
// ten seconds while the screen is open: Open pull request waits for it. A
// push or a commit on this phone moves the answer at once.

import { remoteBranchReady, type BaseBranchDivergence } from '@bridge/shared'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { hostKeys } from '../query/keys'
import type { MacApi } from '../transport/rpc/methods'

export const REMOTE_POLL_MS = 10_000

export function useRemoteBranch(props: { api: MacApi; hostId: string; sessionId: string; enabled: boolean }) {
  const { api, hostId, sessionId, enabled } = props
  const query = useQuery({
    queryKey: hostKeys.checkout(hostId, sessionId),
    queryFn: () => api.checkoutDivergence(sessionId),
    enabled,
    refetchInterval: enabled ? REMOTE_POLL_MS : false
  })
  // What this phone just did, until the next read says otherwise.
  const [recorded, setRecorded] = useState<{ at: number; ready: boolean } | null>(null)
  const checkout: BaseBranchDivergence | undefined = enabled ? query.data : undefined
  const read = checkout ? remoteBranchReady(checkout, checkout.branch) : undefined
  const ready = recorded && recorded.at >= query.dataUpdatedAt ? recorded.ready : read
  return {
    ready: enabled ? ready : undefined,
    checkout,
    record: (value: boolean) => setRecorded({ at: Date.now(), ready: value }),
    refresh: () => void query.refetch()
  }
}
