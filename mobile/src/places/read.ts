// One read from the Mac for a screen: again whenever the Mac comes back, and
// on demand. Only the newest read lands, so a slow one never paints over it.

import { useCallback, useEffect, useRef, useState } from 'react'
import { failureText } from '../components/failure'

export type MacRead<T> = {
  data: T | undefined
  failure: string | null
  reload: () => Promise<void>
  /** Puts what an action got back in place of the last read. */
  replace: (next: T | ((current: T | undefined) => T)) => void
}

/** `read` must be stable (a useCallback); `online` false holds the last data. */
export function useMacRead<T>(read: () => Promise<T>, online: boolean, failed: string): MacRead<T> {
  const [data, setData] = useState<T>()
  const [failure, setFailure] = useState<string | null>(null)
  const generation = useRef(0)
  // Only the newest read lands; `.then` keeps every state change after the reply.
  const start = useCallback((): Promise<void> => {
    const asked = ++generation.current
    return read().then(
      (next) => {
        if (asked === generation.current) {
          setData(next)
          setFailure(null)
        }
      },
      (error: unknown) => {
        if (asked === generation.current) {
          setFailure(failureText(error, failed))
        }
      }
    )
  }, [read, failed])
  useEffect(() => {
    if (online) {
      void start()
    }
  }, [online, start])
  const replace = useCallback((next: T | ((current: T | undefined) => T)) => {
    generation.current += 1
    setData((current) => (typeof next === 'function' ? (next as (current: T | undefined) => T)(current) : next))
  }, [])
  return { data, failure, reload: start, replace }
}
