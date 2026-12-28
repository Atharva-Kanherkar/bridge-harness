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

it('shows a short branch summary on one line, and opens a long one', async () => {
  const view = await render(<ForestLine label="Branch summary" text="Tried nextest." />)
  expect(view.text()).toBe('Branch summary · Tried nextest.')
  expect(view.has('Branch summary')).toBe(false)
  const long = 'Tried nextest first.\nIt cut the run from 9 minutes to 4, but two flaky tests failed twice.'
  await view.update(<ForestLine label="Branch summary" text={long} />)
  expect(view.text()).toBe('Branch summary · Tried nextest first.')
  await view.press('Branch summary')
  expect(view.text()).toContain('two flaky tests failed twice.')
  await view.close()
})
