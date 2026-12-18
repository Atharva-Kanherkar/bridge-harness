// Requests in flight for one Mac: ids, deadlines and replies.
//
// Ids count up for the life of the client, across reconnects, so a reply can
// only ever settle the request it answers. A reply after its request timed
// out, or for an id never sent, is dropped. A dropped socket fails every
// pending request as `disconnected` and resends nothing: a write may already
// have run on the Mac.

import { systemClock, type Clock, type TimerHandle } from '../clock'
import type { RpcErrorBody } from './envelope'
import { RequestError } from './errors'

type Pending = {
  method: string
  timer: TimerHandle
  resolve: (result: unknown) => void
  reject: (error: RequestError) => void
}

export class RequestTracker {
  private nextId = 1
  private readonly pending = new Map<number, Pending>()

  constructor(private readonly clock: Clock = systemClock) {}

  get size(): number {
    return this.pending.size
  }

  /** Reserve an id and a deadline; send the line after this returns. */
  start(method: string, timeoutMs: number): { id: number; reply: Promise<unknown> } {
    const id = this.nextId++
    const reply = new Promise<unknown>((resolve, reject) => {
      const timer = this.clock.setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(RequestError.timeout(method))
        }
      }, timeoutMs)
      this.pending.set(id, { method, timer, resolve, reject })
    })
    return { id, reply }
  }

  /** A success for `id`. False when nothing waits for it. */
  succeed(id: number, result: unknown): boolean {
    const entry = this.take(id)
    entry?.resolve(result)
    return entry !== null
  }

  /** A failure for `id`. False when nothing waits for it. */
  fail(id: number, body: RpcErrorBody): boolean {
    const entry = this.take(id)
    entry?.reject(RequestError.rpc(entry.method, body))
    return entry !== null
  }

  /** Fail one request without an answer, for a line that could not be sent. */
  abandon(id: number, error: (method: string) => RequestError): void {
    const entry = this.take(id)
    entry?.reject(error(entry.method))
  }

  /** The socket dropped: fail everything still out. */
  failAll(): void {
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) {
      this.clock.clearTimeout(entry.timer)
      entry.reject(RequestError.disconnected(entry.method))
    }
  }

  private take(id: number): Pending | null {
    const entry = this.pending.get(id)
    if (!entry) {
      return null
    }
    this.pending.delete(id)
    this.clock.clearTimeout(entry.timer)
    return entry
  }
}
