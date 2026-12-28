// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { render } from '../testing/render'
import { MemoryChip, memoryChipLabel } from './MemoryChip'

it('counts the memories in words', () => {
  expect(memoryChipLabel(1)).toBe('Recalled 1 memory')
  expect(memoryChipLabel(3)).toBe('Recalled 3 memories')
})

it('is absent at zero, and opens the memories the chat started with', async () => {
  const view = await render(<MemoryChip audit={{ sessionId: 's1', selected: [], tokenEstimate: 0 } as never} />)
  expect(view.text()).toBe('')
  await view.update(
    <MemoryChip
      audit={
        {
          sessionId: 's1',
          tokenEstimate: 40,
          selected: [
            { recordId: 'm1', body: 'Prefers short answers.', kind: 'preference', reason: 'Matches the chat’s project' },
            { recordId: 'm2', body: 'Works on Bridge.', kind: 'fact', reason: '' }
          ]
        } as never
      }
    />
  )
  await view.press('Recalled 2 memories')
  expect(view.text()).toContain('Memory used in this chat')
  expect(view.text()).toContain('Prefers short answers.')
  expect(view.text()).toContain('Matches the chat’s project')
  expect(view.text()).toContain('Works on Bridge.')
  await view.close()
})
