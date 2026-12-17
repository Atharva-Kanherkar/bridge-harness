// The WebSocket, behind one seam. The global WebSocket is the same shape in
// React Native, a browser and Node, so one adapter serves the app, the web
// preview and the socket tests; the supervisor tests pass a fake.

export type WireEvents = {
  open: () => void
  text: (data: string) => void
  binary: (data: Uint8Array) => void
  /** Once, whether the socket failed to open or closed later. */
  close: (reason: string) => void
}

export type Wire = {
  sendText: (data: string) => void
  sendBinary: (data: Uint8Array) => void
  close: () => void
}

export type Dial = (url: string, events: WireEvents) => Wire

export const dialWebSocket: Dial = (url, events) => {
  let closed = false
  const finish = (reason: string): void => {
    if (!closed) {
      closed = true
      events.close(reason)
    }
  }
  let socket: WebSocket
  try {
    socket = new WebSocket(url)
  } catch {
    queueMicrotask(() => finish('invalid_url'))
    return { sendText: () => {}, sendBinary: () => {}, close: () => {} }
  }
  socket.binaryType = 'arraybuffer'
  socket.addEventListener('open', () => {
    if (!closed) {
      events.open()
    }
  })
  socket.addEventListener('message', (event: MessageEvent) => {
    if (closed) {
      return
    }
    const data: unknown = event.data
    if (typeof data === 'string') {
      events.text(data)
    } else if (data instanceof ArrayBuffer) {
      events.binary(new Uint8Array(data))
    } else {
      socket.close()
      finish('unexpected_message')
    }
  })
  // An error is always followed by a close; the close carries the outcome.
  socket.addEventListener('close', (event: CloseEvent) => finish(event.code === 1000 ? 'closed' : `closed_${event.code}`))
  return {
    sendText: (data) => {
      if (!closed) {
        socket.send(data)
      }
    },
    sendBinary: (data) => {
      if (!closed) {
        socket.send(data.slice())
      }
    },
    close: () => {
      socket.close()
      finish('closed_by_phone')
    }
  }
}
