export type StreamSpec = {
  method: string
  onEvent: (params: unknown) => void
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

  add(spec: StreamSpec): () => void {
    const entry: Entry = { ...spec, live: true }
    this.streams.add(entry)
    return () => {
      entry.live = false
      this.streams.delete(entry)
    }
  }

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
