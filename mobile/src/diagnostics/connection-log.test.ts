import { describe, expect, it } from 'vitest'
import { ConnectionLog, formatLog } from './connection-log'

describe('connection log', () => {
  it('keeps the newest entries up to its limit', () => {
    let now = 0
    const log = new ConnectionLog(3, () => now++)
    for (const endpoint of ['a', 'b', 'c', 'd', 'e']) {
      log.add('h1', 'dial', endpoint)
    }
    expect(log.entries().map((entry) => entry.detail)).toEqual(['c', 'd', 'e'])
  })

  it('hands out a stable snapshot until the next entry, and tells listeners', () => {
    const log = new ConnectionLog()
    let heard = 0
    log.subscribe(() => heard++)
    log.add('h1', 'online', 'ws://10.0.0.2:4319')
    const first = log.entries()
    expect(log.entries()).toBe(first)
    log.add('h1', 'dropped', 'closed_1006')
    expect(log.entries()).not.toBe(first)
    log.clear()
    expect(log.entries()).toEqual([])
    expect(heard).toBe(3)
  })

  it('formats as plain lines with the Mac name', () => {
    const log = new ConnectionLog(10, () => Date.UTC(2026, 0, 2, 3, 4, 5))
    log.add('h1', 'retry', 'unreachable in 500ms')
    expect(formatLog(log.entries(), () => 'Studio')).toBe('2026-01-02T03:04:05.000Z  Studio  retry  unreachable in 500ms')
  })
})
