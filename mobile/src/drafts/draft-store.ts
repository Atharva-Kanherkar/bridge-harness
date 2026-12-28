// What a person has typed and not sent, per chat, across restarts. Text only,
// on this phone only; forgetting a Mac deletes its drafts.

import { systemClock, type Clock, type TimerHandle } from '../transport/clock'

export type DraftStorage = {
  getItem: (key: string) => Promise<string | null>
  setItem: (key: string, value: string) => Promise<void>
  removeItem: (key: string) => Promise<void>
  getAllKeys: () => Promise<readonly string[]>
}

/** The draft of a chat that does not exist yet. */
export const NEW_CHAT = 'new'
const SAVE_MS = 400

const hostPrefix = (hostId: string): string => `bridge.draft/${hostId}/`

export class DraftStore {
  private readonly held = new Map<string, string>()
  private readonly timers = new Map<string, TimerHandle>()
  /** One write at a time per store, so a late save never lands over a delete. */
  private writes: Promise<void> = Promise.resolve()

  constructor(
    private readonly storage: DraftStorage,
    private readonly clock: Clock = systemClock
  ) {}

  async load(hostId: string, chatId: string): Promise<string> {
    const key = hostPrefix(hostId) + chatId
    const held = this.held.get(key)
    if (held !== undefined) {
      return held
    }
    const stored = (await this.storage.getItem(key).catch(() => null)) ?? ''
    // Typing that began while the read was out wins.
    const now = this.held.get(key) ?? stored
    this.held.set(key, now)
    return now
  }

  save(hostId: string, chatId: string, text: string): void {
    const key = hostPrefix(hostId) + chatId
    this.held.set(key, text)
    const waiting = this.timers.get(key)
    if (waiting !== undefined) {
      this.clock.clearTimeout(waiting)
      this.timers.delete(key)
    }
    if (!text.trim()) {
      this.write(() => this.storage.removeItem(key))
      return
    }
    this.timers.set(
      key,
      this.clock.setTimeout(() => {
        this.timers.delete(key)
        this.write(() => this.storage.setItem(key, text))
      }, SAVE_MS)
    )
  }

  async forgetHost(hostId: string): Promise<void> {
    const prefix = hostPrefix(hostId)
    for (const [key, timer] of this.timers) {
      if (key.startsWith(prefix)) {
        this.clock.clearTimeout(timer)
        this.timers.delete(key)
      }
    }
    for (const key of this.held.keys()) {
      if (key.startsWith(prefix)) {
        this.held.delete(key)
      }
    }
    this.write(async () => {
      const keys = await this.storage.getAllKeys()
      await Promise.all(keys.filter((key) => key.startsWith(prefix)).map((key) => this.storage.removeItem(key)))
    })
    await this.writes
  }

  private write(job: () => Promise<void>): void {
    this.writes = this.writes.then(job).catch(() => {})
  }
}
