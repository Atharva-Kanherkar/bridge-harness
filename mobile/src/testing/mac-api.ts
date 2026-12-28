// A real MacApi over the mock Mac, for the chat-action tests.

import { act } from 'react'
import { MockChats } from './mock-mac/chats'
import { RequestError } from '../transport/rpc/errors'
import { MacApi } from '../transport/rpc/methods'
import type { HostConnection } from '../transport/connection/host-connection'
import type { HostEntry } from '../transport/hosts/host-registry'
import type { HostPlace } from '../places/HostRoute'

export function mockApi(prepare: (chats: MockChats) => void = () => {}) {
  const chats = new MockChats()
  chats.addChat({ id: 's1', title: 'Speed up CI' })
  prepare(chats)
  const calls: string[] = []
  const caller = {
    request: async (method: string, params?: unknown) => {
      calls.push(method)
      const answer = chats.handle(method, params)
      if (answer === undefined) {
        throw RequestError.rpc(method, { code: -32601, message: 'Method not found' })
      }
      return answer
    }
  }
  return { chats, api: new MacApi(caller), caller, calls }
}

export const settle = (ms = 0) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)))

export type Answer = (params: Record<string, unknown>) => unknown

/** A MacApi whose Mac answers only the methods named, each with its params recorded. */
export function fakeApi(answers: Record<string, Answer>) {
  const calls: { method: string; params: Record<string, unknown> }[] = []
  const caller = {
    request: async (method: string, params?: unknown) => {
      const input = (params ?? {}) as Record<string, unknown>
      calls.push({ method, params: input })
      const answer = answers[method]
      if (!answer) {
        throw RequestError.rpc(method, { code: -32601, message: 'Method not found' })
      }
      try {
        return await answer(input)
      } catch (error) {
        // What a Mac refuses arrives as its message, as over the wire.
        throw RequestError.rpc(method, { code: -32000, message: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  const listeners: { method: string; onEvent: (params: unknown) => void }[] = []
  const connection = {
    request: caller.request,
    getState: () => ({ status: 'online' }),
    streams: {
      add: (listener: { method: string; onEvent: (params: unknown) => void }) => {
        listeners.push(listener)
        return () => void listeners.splice(listeners.indexOf(listener), 1)
      }
    }
  } as unknown as HostConnection
  const api = new MacApi(caller)
  return {
    api,
    calls,
    sent: (method: string) => calls.filter((call) => call.method === method).map((call) => call.params),
    /** A screen's place on a Mac this fake stands for. */
    place: (online = true): HostPlace => ({ host: { hostId: 'mac', macName: 'Studio', connection } as unknown as HostEntry, api, online }),
    /** The Mac sends a notice, as its listeners hear it. */
    notify: (method: string, params: unknown = {}) => act(async () => listeners.filter((one) => one.method === method).forEach((one) => one.onEvent(params)))
  }
}
