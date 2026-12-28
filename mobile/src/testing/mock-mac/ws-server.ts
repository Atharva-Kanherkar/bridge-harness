// The mock Mac on a real WebSocket port, for the socket tests and
// `bun run mock-server`. Node only.

import { WebSocketServer, type RawData } from 'ws'
import type { AddressInfo } from 'node:net'
import type { MockMac } from './mac'

export type MockMacServer = {
  port: number
  close: () => Promise<void>
}

function bytesOf(data: RawData): Uint8Array {
  if (Array.isArray(data)) {
    return new Uint8Array(Buffer.concat(data))
  }
  return data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data)
}

export function serveMockMac(mac: MockMac, options: { host?: string; port?: number } = {}): Promise<MockMacServer> {
  return new Promise((resolve, reject) => {
    const server = new WebSocketServer({
      host: options.host ?? '127.0.0.1',
      port: options.port ?? 0,
      path: '/',
      // What the Mac takes from a signed-in phone.
      maxPayload: 32 * 1024 * 1024
    })
    server.on('error', reject)
    server.on('connection', (socket) => {
      const connection = mac.accept({
        sendText: (text) => socket.send(text),
        sendBinary: (bytes) => socket.send(bytes),
        close: () => socket.close()
      })
      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          connection.onBinary(bytesOf(data))
        } else {
          connection.onText(Buffer.from(bytesOf(data)).toString('utf8'))
        }
      })
      socket.on('close', () => connection.onClose())
      socket.on('error', () => socket.terminate())
    })
    server.on('listening', () => {
      const port = (server.address() as AddressInfo).port
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            for (const client of server.clients) {
              client.terminate()
            }
            server.close(() => done())
          })
      })
    })
  })
}
