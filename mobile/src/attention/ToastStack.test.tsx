// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { render } from '../testing/render'
import { ATTENTION_TOAST_TTL_MS, ToastStack, type Toast } from './AttentionToasts'

vi.mock('expo-router', () => import('../testing/router'))
vi.mock('../services', () => ({}))

let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
  vi.useRealTimers()
})

const toast = (n: number, tone: Toast['copy']['tone'] = 'completed'): Toast => ({
  key: `mac:${n}`,
  hostId: 'mac',
  sessionId: `s${n}`,
  copy: { headline: `Chat ${n} finished`, detail: 'All tests pass', tone }
})

it('shows the newest three toasts, opens a chat from one, and hides each after its time', async () => {
  vi.useFakeTimers()
  let toasts = [toast(1), toast(2), toast(3, 'needs-you'), toast(4, 'failed')]
  const opened: string[] = []
  const dismiss = (key: string): void => {
    toasts = toasts.filter((one) => one.key !== key)
  }
  const stack = () => <ToastStack toasts={toasts} onOpen={(one) => opened.push(one.key)} onDismiss={dismiss} />
  const view = await render(stack())
  close = view.close
  expect(view.has('Chat 1 finished, open the chat')).toBe(false)
  expect(view.text()).toContain('1 more')
  await view.press('Chat 3 finished, open the chat')
  expect(opened).toEqual(['mac:3'])
  await view.update(stack())
  vi.advanceTimersByTime(ATTENTION_TOAST_TTL_MS)
  await view.update(stack())
  expect(toasts.map((one) => one.key)).toEqual(['mac:1'])
  expect(view.has('Chat 1 finished, open the chat')).toBe(true)
  await view.press('Dismiss')
  await view.update(stack())
  expect(view.text()).not.toContain('Chat 1 finished')
})
