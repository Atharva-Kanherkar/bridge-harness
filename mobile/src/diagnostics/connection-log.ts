export type LogEvent =
  | 'dial'
  | 'failed'
  | 'online'
  | 'dropped'
  | 'retry'
  | 'paused'
  | 'resumed'
  | 'network'
  | 'blocked'
  | 'watchdog'
  | 'late_reply'
  | 'bad_line'
  | 'stream_error'
  | 'stopped'
  | 'pair_dial'
  | 'pair_failed'
  | 'paired'
  | 'credential_unreadable'

export type LogEntry = { at: number; hostId: string; event: LogEvent; detail?: string }

export const LOG_LIMIT = 500

export class ConnectionLog {
  private items: LogEntry[] = []
  private readonly listeners = new Set<() => void>()

  constructor(
    private readonly limit: number = LOG_LIMIT,
    private readonly now: () => number = () => Date.now()
  ) {}

  add(hostId: string, event: LogEvent, detail?: string): void {
    const entry: LogEntry = detail === undefined ? { at: this.now(), hostId, event } : { at: this.now(), hostId, event, detail }
    const next = this.items.length >= this.limit ? this.items.slice(this.items.length - this.limit + 1) : this.items.slice()
    next.push(entry)
    this.items = next
    for (const listener of this.listeners) {
      listener()
    }
  }

  entries(): readonly LogEntry[] {
    return this.items
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  clear(): void {
    this.items = []
    for (const listener of this.listeners) {
      listener()
    }
  }
}

export function formatLog(entries: readonly LogEntry[], macName: (hostId: string) => string = (id) => id): string {
  return entries
    .map((entry) => {
      const parts = [new Date(entry.at).toISOString(), macName(entry.hostId), entry.event]
      if (entry.detail) {
        parts.push(entry.detail)
      }
      return parts.join('  ')
    })
    .join('\n')
}
