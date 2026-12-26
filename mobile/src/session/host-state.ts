// A Mac's projects and chats, kept current while a screen shows them.
//
// The first read is the whole document; each later one is what changed since
// (`state/get_app_state_delta`). The Mac says only that something changed, so
// a burst of notices becomes one read. The last document stays through a
// disconnect. Held in memory only: chat titles are never written to disk.

import { createAppStateReader, type AppStateReader, type BridgeState } from '@bridge/shared'
import { systemClock, type Clock } from '../transport/clock'
import type { HostConnection } from '../transport/connection/host-connection'
import { isRequestError } from '../transport/rpc/errors'
import { MacApi } from '../transport/rpc/methods'
import { Coalesced } from './coalesced'

const COALESCE_MS = 400

export type HostStateSnapshot = {
  state: BridgeState | undefined
  /** When the read that brought `state` started. A live event later than this is newer. */
  readAt: number
  /** Why the last read failed, until one succeeds. */
  error: unknown
}

export class HostStateStore {
  private snapshot: HostStateSnapshot = { state: undefined, readAt: 0, error: null }
  private readonly listeners = new Set<() => void>()
  private readonly readState: AppStateReader
  private reads: Coalesced | null = null
  private detach: (() => void)[] = []

  constructor(
    private readonly connection: HostConnection,
    private readonly clock: Clock = systemClock
  ) {
    const api = new MacApi(connection)
    this.readState = createAppStateReader(
      (since) => api.appStateDelta(since),
      () => Promise.reject(new Error('this Mac has no state changes')),
      () => false
    )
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
      streams.add({ method: 'stream-lagged', onEvent: () => reads.request() })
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
      this.publish({ state: await this.readState(), readAt, error: null })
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
