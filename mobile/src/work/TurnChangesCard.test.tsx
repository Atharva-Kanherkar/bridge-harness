// @vitest-environment jsdom
import type { TurnChanges } from '@bridge/shared'
import { afterEach, expect, it, vi } from 'vitest'
import { render } from '../testing/render'
import { SHOWN_FILES, TurnChangesCard, TurnEndBlock } from './TurnChangesCard'

let closeView: (() => Promise<void>) | undefined
afterEach(async () => {
  await closeView?.()
  closeView = undefined
})

const PATCH = '--- a/src/policy.rs\n+++ b/src/policy.rs\n@@ -1,2 +1,2 @@\n fn a() {}\n-fn b() {}\n+fn b() { 1 }'

function changes(count: number): TurnChanges {
  const files = Array.from({ length: count }, (_, index) => ({
    path: index === 0 ? 'src/policy.rs' : `docs/note-${index}.md`,
    mark: index === 0 ? ('M' as const) : ('A' as const),
    additions: 1,
    deletions: index === 0 ? 1 : 0,
    patches: index === 0 ? [PATCH] : []
  }))
  return { files, additions: count, deletions: 1 }
}

const shows = (label: string) => document.body.querySelector(`[aria-label="${label}"]`) !== null

async function open(node: Parameters<typeof render>[0]) {
  const view = await render(node)
  closeView = view.close
  return view
}

it('totals the turn and opens a file to the diffs this turn applied', async () => {
  const view = await open(<TurnChangesCard changes={changes(2)} />)
  expect(shows('2 files changed in this turn')).toBe(true)
  expect(view.text()).toContain('+2')
  expect(view.text()).not.toContain('fn b() { 1 }')
  await view.press('src/policy.rs, modified')
  expect(view.text()).toContain('fn b() { 1 }')
  await view.press('src/policy.rs, modified')
  expect(view.text()).not.toContain('fn b() { 1 }')
})

it('expands and collapses every file with a diff at once', async () => {
  const view = await open(<TurnChangesCard changes={changes(2)} />)
  await view.press('Expand all')
  expect(view.text()).toContain('fn b() { 1 }')
  await view.press('Collapse all')
  expect(view.text()).not.toContain('fn b() { 1 }')
})

it('folds a folder away and back', async () => {
  const view = await open(<TurnChangesCard changes={changes(3)} />)
  expect(shows('docs/note-1.md, added')).toBe(true)
  await view.press('docs/')
  expect(shows('docs/note-1.md, added')).toBe(false)
  await view.press('docs/')
  expect(shows('docs/note-1.md, added')).toBe(true)
})

it('shows the first files of a long turn and a way to the rest', async () => {
  const view = await open(<TurnChangesCard changes={changes(SHOWN_FILES + 3)} />)
  expect(shows('src/policy.rs, modified')).toBe(false)
  await view.press('Show 3 more files')
  expect(shows('src/policy.rs, modified')).toBe(true)
  expect(view.has('Show 3 more files')).toBe(false)
})

it('reviews the chat changes from the turn end, under its caption', async () => {
  const onReview = vi.fn<() => void>()
  const view = await open(<TurnEndBlock end={{ turn: 1, signature: 'a', changes: changes(1), line: '6:17 PM · 31s · GPT Luna' }} onReview={onReview} />)
  expect(view.text()).toContain('6:17 PM · 31s · GPT Luna')
  await view.press('Review')
  expect(onReview).toHaveBeenCalledOnce()
})

it('draws no card for a turn that changed nothing', async () => {
  const view = await open(<TurnEndBlock end={{ turn: 1, signature: 'b', changes: null, line: 'GPT Luna' }} />)
  expect(view.has('Review')).toBe(false)
  expect(view.text()).toBe('GPT Luna')
})
