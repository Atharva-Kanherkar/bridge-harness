// Notification streams for one Mac.
//
// A stream listens for one notification method. It may carry a resume step:
// after every reconnect each live stream's step runs once, so a screen that
// follows a session or a terminal picks up where it left off (a replay from
// its cursor, a reopen) without knowing a reconnect happened.

export type StreamSpec = {
  method: string
  onEvent: (params: unknown) => void
  /** Runs after each reconnect while the stream is live. */
  resume?: () => Promise<void>
}

export type StreamProblem = { method: string; stage: 'event' | 'resume'; error: unknown }

type Entry = StreamSpec & { live: boolean }

export class StreamRegistry {
  private readonly streams = new Set<Entry>()

  constructor(private readonly onProblem: (problem: StreamProblem) => void = () => {}) {}

  get size(): number {
    return this.streams.size
  }

  /** Start listening; call the returned function to stop. */
  add(spec: StreamSpec): () => void {
    const entry: Entry = { ...spec, live: true }
    this.streams.add(entry)
    return () => {
      entry.live = false
      this.streams.delete(entry)
    }
  }

  /** One notification to every live stream for its method. A throwing listener does not stop the rest. */
  dispatch(method: string, params: unknown): void {
    for (const entry of Array.from(this.streams)) {
      if (!entry.live || entry.method !== method) {
        continue
      }
      try {
        entry.onEvent(params)
      } catch (error) {
        this.onProblem({ method, stage: 'event', error })
      }
    }
  }

  /** After a reconnect: run each live stream's resume step once. */
  async resumeAll(): Promise<void> {
    const entries = Array.from(this.streams).filter((entry) => entry.resume)
    await Promise.all(
      entries.map(async (entry) => {
        if (!entry.live || !entry.resume) {
          return
        }
        try {
          await entry.resume()
        } catch (error) {
          if (entry.live) {
            this.onProblem({ method: entry.method, stage: 'resume', error })
          }
        }
      })
    )
  }
}
