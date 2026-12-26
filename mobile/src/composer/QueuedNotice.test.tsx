// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { render } from '../testing/render'
import { QueuedNotice, queuedText } from './QueuedNotice'

it('counts the follow-ups that wait for the turn', () => {
  expect(queuedText(1)).toBe('1 follow-up queued — sent when this step finishes')
  expect(queuedText(3)).toBe('3 follow-ups queued — sent when this step finishes')
})

it('shows nothing when no follow-up waits', async () => {
  const view = await render(<QueuedNotice count={0} turnActive online onDeliver={async () => {}} />)
  expect(view.text()).toBe('')
  await view.close()
})

it('Deliver now shows once the turn ends, and a failure says so', async () => {
  const onDeliver = vi.fn<() => Promise<void>>(async () => {
    throw new Error('x')
  })
  const view = await render(<QueuedNotice count={2} turnActive online onDeliver={onDeliver} />)
  expect(view.has('Deliver now')).toBe(false)
  await view.update(<QueuedNotice count={2} turnActive={false} online onDeliver={onDeliver} />)
  await view.press('Deliver now')
  expect(onDeliver).toHaveBeenCalledTimes(1)
  expect(view.text()).toContain('Could not deliver the queued messages. Try again.')
  await view.close()
})
