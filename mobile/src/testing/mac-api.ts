// A real MacApi over the mock Mac, for the chat-action tests.

import { act } from 'react'
import { MockChats } from './mock-mac/chats'
import { RequestError } from '../transport/rpc/errors'
import { MacApi } from '../transport/rpc/methods'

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
