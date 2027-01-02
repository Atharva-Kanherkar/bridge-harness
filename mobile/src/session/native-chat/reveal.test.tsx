// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { render } from '../../testing/render'
import { ForestLine } from './Rows'
import { lineHolds, type Line } from './Transcript'

it('finds a stored entry in its own row or inside a group of tool work', () => {
  const alone = { key: 'a', row: { kind: 'item', item: { entryId: 'e1' } } } as unknown as Line
  const group = { key: 'g', row: { kind: 'group', items: [{ entryId: 'e2' }, { entryId: 'e3' }] } } as unknown as Line
  const sent = { key: 's', sent: { id: 's' } } as unknown as Line
  expect(lineHolds(alone, 'e1')).toBe(true)
  expect(lineHolds(group, 'e3')).toBe(true)
  expect(lineHolds(group, 'e1')).toBe(false)
  expect(lineHolds(sent, 'e1')).toBe(false)
})

it('names a summary on one line, and opens to its words', async () => {
  const view = await render(<ForestLine label="Context compacted" text="" />)
  expect(view.text()).toBe('Context compacted')
  expect(view.has('Context compacted')).toBe(false)
  await view.update(<ForestLine label="Switched to Opus" note="Only recent messages carried over" text="Previous model: Codex" />)
  expect(view.text()).not.toContain('Codex')
  await view.press('Switched to Opus. Only recent messages carried over')
  expect(view.text()).toContain('Previous model: Codex')
  await view.close()
})
