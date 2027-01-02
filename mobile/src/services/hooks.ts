// React's view of the registry, a connection and the log.

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Session } from '@bridge/shared'
import type { LogEntry } from '../diagnostics/connection-log'
import { hostKeys } from '../query/keys'
import type { ConnectionState, HostConnection } from '../transport/connection/host-connection'
import type { HostEntry } from '../transport/hosts/host-registry'
import { hostState, type HostStateSnapshot } from '../session/host-state'
import { sessionFeed, type FeedSnapshot, type SessionFeed } from '../session/session-feed'
import { MacApi, type Health } from '../transport/rpc/methods'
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
    queryFn: async (): Promise<Health> => {
      if (!host) {
        throw new Error('no such Mac')
      }
      return new MacApi(host.connection).health()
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

const NO_STATE: HostStateSnapshot = { state: undefined, window: null, readAt: 0, error: null }
const nothing = (): (() => void) => () => {}

/** The Mac's projects and chats, kept current while this is on screen. */
export function useHostState(connection: HostConnection | undefined): HostStateSnapshot {
  const store = connection && hostState(connection)
  return useSyncExternalStore(store?.subscribe ?? nothing, store?.getSnapshot ?? (() => NO_STATE))
}

/**
 * One chat's session: from the chat list while the list's window holds it,
 * else read on its own. An older finished chat opened from a notification or
 * a pull request is one. A chat that leaves the window is read again then, so
 * its last change is not lost; a finished chat outside it rarely changes, and
 * one that starts work comes back into the window.
 */
export function useChatSession(hostId: string, connection: HostConnection | undefined, sessionId: string, lookUp = true): Session | undefined {
  const { state } = useHostState(connection)
  const listed = state?.sessions.find((candidate) => candidate.id === sessionId)
  const online = useConnectionState(connection).status === 'online'
  const client = useQueryClient()
  const outside = lookUp && state !== undefined && !listed
  const alone = useQuery({
    queryKey: hostKeys.session(hostId, sessionId),
    queryFn: () => new MacApi(connection as HostConnection).session(sessionId),
    enabled: outside && Boolean(connection) && online
  })
  const wasListed = useRef(false)
  useEffect(() => {
    if (outside && wasListed.current) {
      void client.invalidateQueries({ queryKey: hostKeys.session(hostId, sessionId) })
    }
    wasListed.current = listed !== undefined
  }, [client, hostId, sessionId, outside, listed])
  return listed ?? (outside ? (alone.data ?? undefined) : undefined)
}

/** One chat, live while this is on screen. */
export function useSessionFeed(connection: HostConnection, sessionId: string): { feed: SessionFeed; chat: FeedSnapshot } {
  const [held, setHeld] = useState(() => ({ connection, sessionId, feed: sessionFeed(connection, sessionId) }))
  let { feed } = held
  if (held.connection !== connection || held.sessionId !== sessionId) {
    feed = sessionFeed(connection, sessionId)
    setHeld({ connection, sessionId, feed })
  }
  return { feed, chat: useSyncExternalStore(feed.subscribe, feed.getSnapshot) }
}
