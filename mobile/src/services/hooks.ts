// React's view of the registry, a connection and the log.

import { useQuery } from '@tanstack/react-query'
import { useEffect, useState, useSyncExternalStore } from 'react'
import type { LogEntry } from '../diagnostics/connection-log'
import { hostKeys } from '../query/keys'
import type { ConnectionState, HostConnection } from '../transport/connection/host-connection'
import type { HostEntry } from '../transport/hosts/host-registry'
import { connectionLog, hostRegistry } from './index'

export function useHosts(): readonly HostEntry[] {
  return useSyncExternalStore(
    (listener) => hostRegistry.subscribe(listener),
    () => hostRegistry.list()
  )
}

export function useHost(hostId: string): HostEntry | undefined {
  const hosts = useHosts()
  return hosts.find((host) => host.hostId === hostId)
}

const STOPPED: ConnectionState = { status: 'stopped' }

export function useConnectionState(connection: HostConnection | undefined): ConnectionState {
  return useSyncExternalStore(
    (listener) => connection?.subscribe(listener) ?? (() => {}),
    () => connection?.getState() ?? STOPPED
  )
}

export function useConnectionLog(): readonly LogEntry[] {
  return useSyncExternalStore(
    (listener) => connectionLog.subscribe(listener),
    () => connectionLog.entries()
  )
}

/** The Mac's health, while it is connected. */
export function useHostHealth(host: HostEntry | undefined, online: boolean) {
  return useQuery({
    queryKey: hostKeys.health(host?.hostId ?? 'none'),
    queryFn: async () => {
      if (!host) {
        throw new Error('no such Mac')
      }
      return (await host.connection.request('health/health')) as { ok?: boolean; version?: string }
    },
    enabled: Boolean(host) && online
  })
}

/** The time, ticking every `intervalMs` while `active`. */
export function useNow(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) {
      return
    }
    const tick = (): void => setNow(Date.now())
    const first = setTimeout(tick, 0)
    const timer = setInterval(tick, intervalMs)
    return () => {
      clearTimeout(first)
      clearInterval(timer)
    }
  }, [active, intervalMs])
  return now
}
