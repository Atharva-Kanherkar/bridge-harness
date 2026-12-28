// Many reasons to read again, one read. A request waits a moment for more to
// join it; one that arrives while a read is out asks for one more after it,
// because that read may have missed what it was about.

import { systemClock, type Clock, type TimerHandle } from '../transport/clock'

export class Coalesced {
  private timer: TimerHandle | null = null
  private running = false
  private again = false
  private stopped = false

  constructor(
    private readonly run: () => Promise<void>,
    private readonly waitMs: number,
    private readonly clock: Clock = systemClock
  ) {}

  request(waitMs: number = this.waitMs): void {
    if (this.stopped) {
      return
    }
    if (this.running) {
      this.again = true
      return
    }
    if (this.timer !== null) {
      if (waitMs > 0) {
        return
      }
      this.clock.clearTimeout(this.timer)
      this.timer = null
    }
    if (waitMs <= 0) {
      void this.fire()
      return
    }
    this.timer = this.clock.setTimeout(() => {
      this.timer = null
      void this.fire()
    }, waitMs)
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer)
      this.timer = null
    }
  }

  private async fire(): Promise<void> {
    this.running = true
    try {
      await this.run()
    } finally {
      this.running = false
      if (this.again) {
        this.again = false
        this.request()
      }
    }
  }
}
