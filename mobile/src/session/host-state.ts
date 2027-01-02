// A Mac's projects and chats, kept current while a screen shows them.
//
// The first read is the whole document; each later one is what changed since
// (`state/get_app_state_delta`). The phone reads a window of it: every chat
// that runs, waits or is pinned, and the newest finished ones; "Show older
// chats" widens it. The Mac says only that something changed, so a burst of
// notices becomes one read. The last document stays through a
// disconnect. Held in memory only: chat titles are never written to disk.

import { createAppStateWindowReader, type AppStateWindow, type AppStateWindowReader, type BridgeState } from '@bridge/shared'
import { systemClock, type Clock } from '../transport/clock'
import type { HostConnection } from '../transport/connection/host-connection'
import { isRequestError } from '../transport/rpc/errors'
import { MacApi } from '../transport/rpc/methods'
import { Coalesced } from './coalesced'

const COALESCE_MS = 400

/** Finished chats in the first window, and how many more each "Show older chats" adds. */
export const SETTLED_PAGE = 25

export type HostStateSnapshot = {
  state: BridgeState | undefined
  /** What the window left out; null when `state` holds every chat. */
  window: AppStateWindow | null
  /** When the read that brought `state` started. A live event later than this is newer. */
  readAt: number
  /** Why the last read failed, until one succeeds. */
  error: unknown
}

export class HostStateStore {
  private snapshot: HostStateSnapshot = { state: undefined, window: null, readAt: 0, error: null }
  private readonly listeners = new Set<() => void>()
  private readonly readState: AppStateWindowReader
  private settledLimit = SETTLED_PAGE
  private reads: Coalesced | null = null
  private detach: (() => void)[] = []

  constructor(
    private readonly connection: HostConnection,
    private readonly clock: Clock = systemClock
  ) {
    const api = new MacApi(connection)
    this.readState = createAppStateWindowReader((since, settledLimit) => api.appStateDelta(since, settledLimit))
  }

  getSnapshot = (): HostStateSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    if (this.listeners.size === 1) {
      this.attach()
    }
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) {
        this.stop()
      }
    }
  }

  /** Read now, for a person who asked. */
  refresh(): void {
    this.reads?.request(0)
  }

  /** Widen the window by one page of older finished chats, and read it now. */
  showOlder(): void {
    this.settledLimit += SETTLED_PAGE
    this.reads?.request(0)
  }

  private attach(): void {
    const reads = new Coalesced(() => this.read(), COALESCE_MS, this.clock)
    this.reads = reads
    const { streams } = this.connection
    this.detach = [
      streams.add({
        method: 'state-changed',
        onEvent: () => reads.request(),
        resume: async () => reads.request(0)
      }),
      streams.add({ method: 'stream-lagged', onEvent: () => reads.request() }),
      // A pin brings an older chat into the window, and an unpin can take it out.
      streams.add({ method: 'sessions/chat_layout_changed', onEvent: () => reads.request() })
    ]
    if (this.connection.getState().status === 'online') {
      reads.request(0)
    }
  }

  private stop(): void {
    this.reads?.stop()
    this.reads = null
    for (const detach of this.detach) {
      detach()
    }
    this.detach = []
  }

  private async read(): Promise<void> {
    const readAt = this.clock.now()
    try {
      const { state, window } = await this.readState(this.settledLimit)
      this.publish({ state, window, readAt, error: null })
    } catch (error) {
      // Offline shows in the connection's own line; the reconnect reads again.
      if (!isRequestError(error, 'offline') && !isRequestError(error, 'disconnected')) {
        this.publish({ ...this.snapshot, error })
      }
    }
  }

  private publish(next: HostStateSnapshot): void {
    this.snapshot = next
    for (const listener of this.listeners) {
      listener()
    }
  }
}

// One store per connection, so the list and an open chat share its reads, and
// forgetting a Mac drops its document with it.
const stores = new WeakMap<HostConnection, HostStateStore>()

export function hostState(connection: HostConnection): HostStateStore {
  let store = stores.get(connection)
  if (!store) {
    store = new HostStateStore(connection)
    stores.set(connection, store)
  }
  return store
}
