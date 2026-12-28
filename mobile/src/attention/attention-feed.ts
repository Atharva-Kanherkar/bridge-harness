// What becomes a toast: attention items that arrive after the phone started
// listening to a Mac, once each, and never for the chat the person is in.

import type { AttentionRow } from '../transport/rpc/methods'

export type AttentionReader = (afterSequence: number | undefined) => Promise<{ items: AttentionRow[]; latestSequence: number }>

export class AttentionFeed {
  /** Undefined until the first read: what was there before is not news. */
  private after: number | undefined
  private reading: Promise<AttentionRow[]> | null = null
  private again = false

  constructor(private readonly read: AttentionReader) {}

  /** The items new since the last call, oldest first. Calls while one runs fold into one more read. */
  async next(): Promise<AttentionRow[]> {
    if (this.reading) {
      this.again = true
      return []
    }
    const found: AttentionRow[] = []
    do {
      this.again = false
      this.reading = this.readOnce()
      try {
        found.push(...(await this.reading))
      } finally {
        this.reading = null
      }
    } while (this.again)
    return found
  }

  private async readOnce(): Promise<AttentionRow[]> {
    const first = this.after === undefined
    const page = await this.read(this.after)
    const fresh = first ? [] : page.items.filter((item) => item.sequence > (this.after ?? 0) && !item.resolvedAt && item.kind !== 'other')
    this.after = Math.max(this.after ?? 0, page.latestSequence, ...page.items.map((item) => item.sequence))
    return fresh.sort((a, b) => a.sequence - b.sequence)
  }
}

/** The chat a route shows, so its own news does not toast. */
export function openChatOf(pathname: string): { hostId: string; sessionId: string } | null {
  const match = /^\/h\/([^/]+)\/chat\/([^/?]+)/.exec(pathname)
  return match ? { hostId: decodeURIComponent(match[1] ?? ''), sessionId: decodeURIComponent(match[2] ?? '') } : null
}
