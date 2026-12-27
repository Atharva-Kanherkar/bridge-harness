// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { mockApi, settle } from '../testing/mac-api'
import { render } from '../testing/render'
import { LearnSheet } from './LearnSheet'

let closeView: (() => Promise<void>) | undefined
afterEach(async () => {
  await closeView?.()
  closeView = undefined
})

it('reads the chat, then approves or removes what it learned', async () => {
  const { api, chats } = mockApi()
  const view = await render(<LearnSheet api={api} chat={{ id: 's1', title: 'Speed up CI' }} onClose={() => {}} />)
  closeView = view.close
  await settle()
  expect(view.text()).toContain('Reading the chat. You can close this')
  await settle(1_100)
  expect(view.text()).toContain('Answer in short sentences.')
  expect(view.text()).toContain('You said “keep it short”')
  expect(view.text()).toContain('1 thing it found was already known.')
  const approvals = [...view.host.ownerDocument.body.querySelectorAll('[aria-label="Approve"]')] as HTMLElement[]
  expect(approvals).toHaveLength(2)
  await view.press('Approve')
  expect(chats.reviewed).toEqual([{ approve: ['rule-1'], reject: [] }])
  expect(view.text()).toContain('Waiting for you')
  await view.press('Remove')
  expect(chats.deletedMemories).toEqual(['rule-1'])
  expect(view.text()).not.toContain('Answer in short sentences.')
})

it('says why a reading could not start, and tries again', async () => {
  let fail = true
  const { api } = mockApi()
  const flaky = {
    ...api,
    learnFromChat: (sessionId: string, restOf?: string) => {
      if (fail) {
        fail = false
        return Promise.reject(new Error('down'))
      }
      return api.learnFromChat(sessionId, restOf)
    },
    chatLearning: (runId: string) => api.chatLearning(runId),
    reviewMemory: api.reviewMemory.bind(api),
    deleteMemory: api.deleteMemory.bind(api)
  }
  const view = await render(<LearnSheet api={flaky} chat={{ id: 's1', title: 'Speed up CI' }} onClose={() => {}} />)
  closeView = view.close
  await settle()
  expect(view.text()).toContain('Couldn’t read this chat.')
  await view.press('Try again')
  await settle()
  expect(view.text()).toContain('Reading the chat.')
})
