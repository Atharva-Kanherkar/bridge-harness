import type { Dial, Wire } from '../../transport/connection/wire'
import type { MockMac } from './mac'

export type MemoryNetwork = {
  dial: Dial
  reachable: Set<string> | null
  dialed: string[]
  alive: number
  peakAlive: number
}

export function memoryNetwork(mac: MockMac, reachable: string[] | null = null): MemoryNetwork {
  const network: MemoryNetwork = {
    dial: (url, events) => {
      network.dialed.push(url)
      network.alive++
      network.peakAlive = Math.max(network.peakAlive, network.alive)
      let closed = false
      const shut = (reason: string, notifyMac: boolean): void => {
        if (closed) {
          return
        }
        closed = true
        network.alive--
        if (notifyMac) {
          connection?.onClose()
        }
        events.close(reason)
      }
      if (network.reachable && !network.reachable.has(url)) {
        queueMicrotask(() => shut('closed_1006', false))
        return { sendText: () => {}, sendBinary: () => {}, close: () => shut('closed_by_phone', false) }
      }
      const connection = mac.accept({
        sendText: (text) => queueMicrotask(() => !closed && events.text(text)),
        sendBinary: (bytes) => queueMicrotask(() => !closed && events.binary(bytes)),
        close: () => queueMicrotask(() => shut('closed_1000', false))
      })
      queueMicrotask(() => !closed && events.open())
      const wire: Wire = {
        sendText: (text) => queueMicrotask(() => !closed && connection.onText(text)),
        sendBinary: (bytes) => {
          const copy = bytes.slice()
          queueMicrotask(() => !closed && connection.onBinary(copy))
        },
        close: () => shut('closed_by_phone', true)
      }
      return wire
    },
    reachable: reachable ? new Set(reachable) : null,
    dialed: [],
    alive: 0,
    peakAlive: 0
  }
  return network
}
