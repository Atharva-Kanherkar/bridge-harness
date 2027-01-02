// A Mac's projects and chats, kept current while a screen shows them.
//
// The first read is the whole document; each later one is what changed since
// (`state/get_app_state_delta`). The phone reads a window of it: every chat
// that runs, waits or is pinned, and the newest finished ones; "Show older
// chats" widens it. The Mac says only that something changed, so a burst of
// notices becomes one read. The last document stays through a disconnect.
// It is also sealed to disk (`SealedCache`), so the next launch paints it
// before the Mac answers; the first read replaces it.

import type { SealedCache } from '../cache/sealed-cache'
import { sealedCache } from '../cache/installed'
import { createAppStateWindowReader, type AppStateWindow, type AppStateWindowReader, type BridgeState } from '@bridge/shared'
import { systemClock, type Clock } from '../transport/clock'
import type { HostConnection } from '../transport/connection/host-connection'
import { isRequestError } from '../transport/rpc/errors'
import { MacApi } from '../transport/rpc/methods'
import { Coalesced } from './coalesced'

const COALESCE_MS = 400
/** A busy Mac changes its list often; the disk copy needs only the latest now and then. */
const SAVE_MS = 2_000
const SLOT = 'chat-list'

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
  private readonly saves: Coalesced
  private detach: (() => void)[] = []
  private painted = false

  constructor(
    private readonly connection: HostConnection,
    private readonly clock: Clock = systemClock,
    private readonly cache: SealedCache | null = null
  ) {
    const api = new MacApi(connection)
    this.readState = createAppStateWindowReader((since, settledLimit) => api.appStateDelta(since, settledLimit))
    this.saves = new Coalesced(() => this.save(), SAVE_MS, clock)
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
    this.paintSaved()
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
      this.saves.request()
    } catch (error) {
      // Offline shows in the connection's own line; the reconnect reads again.
      if (!isRequestError(error, 'offline') && !isRequestError(error, 'disconnected')) {
        this.publish({ ...this.snapshot, error })
      }
    }
  }

  /** The list this phone sealed last time, while no read has brought one. */
  private paintSaved(): void {
    if (this.painted || !this.cache) {
      return
    }
    this.painted = true
    void this.cache.load(this.connection.hostId, SLOT).then((saved) => {
      const held = readSaved(saved)
      if (held && this.snapshot.state === undefined) {
        this.publish({ ...held, readAt: 0, error: null })
      }
    })
  }

  private async save(): Promise<void> {
    const { state, window } = this.snapshot
    // A forgotten Mac's connection stops first; nothing of it is written after.
    if (this.cache && state && this.connection.getState().status !== 'stopped') {
      await this.cache.save(this.connection.hostId, SLOT, { state, window })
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
    store = new HostStateStore(connection, systemClock, sealedCache())
    stores.set(connection, store)
  }
  return store
}

function readSaved(saved: unknown): Pick<HostStateSnapshot, 'state' | 'window'> | null {
  if (saved === null || typeof saved !== 'object') {
    return null
  }
  const { state, window } = saved as { state?: BridgeState; window?: AppStateWindow | null }
  return state && Array.isArray(state.sessions) ? { state, window: window ?? null } : null
}
