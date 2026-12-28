import type { AdapterDescriptor } from '@bridge/shared'
import { expect, it, vi } from 'vitest'
import { Refusal } from '../components/failure'
import { openAside, type AsideSend } from './aside'

const CLAUDE = { id: 'claude', label: 'Claude', available: true, capabilities: ['messages'], defaultModel: 'claude-opus-5-5', models: [{ id: 'claude-opus-5-5', label: 'Opus 5.5', tier: 'frontier' }] } as unknown as AdapterDescriptor
const send = async (): Promise<void> => {}
const SOURCE = { id: 's1', harness: 'claude', model: 'claude-opus-5-5' }

it('opens the side chat on the source chat’s agent and sends it the question', async () => {
  const createAside = vi.fn<(...args: unknown[]) => Promise<never>>(async () => ({ sessionId: 'aside-1' }) as never)
  const sent = vi.fn<AsideSend>(async () => {})
  const opened = await openAside({ createAside }, SOURCE, [CLAUDE], 'why is CI slow?', [], sent)
  expect(opened).toBe('aside-1')
  expect(createAside.mock.calls).toEqual([['s1', 'claude', 'claude-opus-5-5']])
  expect(sent.mock.calls).toEqual([['aside-1', 'why is CI slow?', []]])
})

it('refuses an empty question, a missing agent and an unavailable one, and makes no chat', async () => {
  const createAside = vi.fn<(...args: unknown[]) => Promise<never>>(async () => ({ sessionId: 'aside-1' }) as never)
  await expect(openAside({ createAside }, SOURCE, [CLAUDE], '  ', [], send)).rejects.toThrow(/type \/btw followed by your question/)
  await expect(openAside({ createAside }, SOURCE, [], 'q', [], send)).rejects.toBeInstanceOf(Refusal)
  await expect(openAside({ createAside }, SOURCE, [{ ...CLAUDE, available: false }], 'q', [], send)).rejects.toBeInstanceOf(Refusal)
  expect(createAside).not.toHaveBeenCalled()
})
