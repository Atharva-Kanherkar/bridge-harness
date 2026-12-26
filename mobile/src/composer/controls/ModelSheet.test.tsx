// @vitest-environment jsdom
import type { AdapterDescriptor } from '@bridge/shared'
import { afterEach, expect, it, vi } from 'vitest'
import { labelled, render } from '../../testing/render'
import { ModelSheet, type ModelPick } from './ModelSheet'

vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))

const ADAPTERS = [
  {
    id: 'claude',
    label: 'Claude',
    available: true,
    capabilities: ['messages'],
    defaultModel: 'claude-opus-5-5',
    models: [
      { id: 'claude-opus-5-5', label: 'Opus 5.5' },
      { id: 'claude-haiku-5-5', label: 'Haiku 5.5', available: false }
    ]
  },
  {
    id: 'codex',
    label: 'Codex',
    available: false,
    unavailableReason: 'codex was not found on PATH',
    capabilities: ['messages'],
    models: [{ id: 'gpt-5.6', label: 'GPT-5.6' }]
  }
] as unknown as readonly AdapterDescriptor[]

let closeView: (() => Promise<void>) | undefined
afterEach(async () => {
  await closeView?.()
  closeView = undefined
})

async function sheet(onRefresh: () => Promise<void> = async () => {}) {
  const onModel = vi.fn<(pick: ModelPick) => void>()
  const onToggleFavorite = vi.fn<(pick: ModelPick) => void>()
  const view = await render(
    <ModelSheet
      visible
      onClose={() => {}}
      adapters={ADAPTERS}
      current={{ harness: 'claude', model: 'claude-opus-5-5', account: null }}
      effort={null}
      speed={null}
      access={undefined}
      favorites={[]}
      onToggleFavorite={onToggleFavorite}
      onModel={onModel}
      onEffort={() => {}}
      onSpeed={() => {}}
      onRefresh={onRefresh}
    />
  )
  closeView = view.close
  return { view, onModel, onToggleFavorite }
}

it('keeps a model that cannot run now in the list, but not pickable', async () => {
  const { view, onModel } = await sheet()
  expect(view.disabled('Opus 5.5')).toBe(false)
  expect(view.disabled('Haiku 5.5')).toBe(true)
  expect(view.disabled('GPT-5.6')).toBe(true)
  expect(view.text()).toMatch(/Codex · .+/)
  await view.press('GPT-5.6')
  expect(onModel).not.toHaveBeenCalled()
})

it('says when refreshing the models failed', async () => {
  const { view } = await sheet(async () => {
    throw new Error('offline')
  })
  await view.press('Refresh models')
  expect(view.text()).toContain('Could not refresh models. Try again.')
})

it('keeps the favorite star out of the model row, so VoiceOver can reach it', async () => {
  const { view, onModel, onToggleFavorite } = await sheet()
  expect(labelled('Add Opus 5.5 to favorites').closest('[role="radio"]')).toBeNull()
  await view.press('Add Opus 5.5 to favorites')
  expect(onToggleFavorite).toHaveBeenCalledWith({ harness: 'claude', model: 'claude-opus-5-5', account: null })
  expect(onModel).not.toHaveBeenCalled()
})
