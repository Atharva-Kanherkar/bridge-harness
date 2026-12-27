// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it } from 'vitest'
import { mockApi, settle } from '../testing/mac-api'
import { render } from '../testing/render'
import type { HostConnection } from '../transport/connection/host-connection'
import { RouterSheet, runFigures } from './RouterSheet'

let closeView: (() => Promise<void>) | undefined
afterEach(async () => {
  await closeView?.()
  closeView = undefined
})

const connection = { streams: { add: () => () => {} } } as unknown as HostConnection

it('runs learning and approves the candidate it replayed', async () => {
  const { api, chats } = mockApi()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = await render(
    <QueryClientProvider client={client}>
      <RouterSheet hostId="mac" api={api} connection={connection} workspaceId="w1" online onClose={() => {}} />
    </QueryClientProvider>
  )
  closeView = view.close
  await settle()
  expect(view.text()).toContain('No learning runs yet.')
  await view.press('Run learning now')
  await settle()
  expect(view.text()).toContain('Replay found a cheaper model for small edits')
  expect(view.text()).toContain('12 runs · #40')
  expect(view.text()).toContain('92%')
  expect(view.text()).toContain('v1 → v2 · awaiting approval')
  await view.press('Approve replayed policy')
  await settle()
  expect((chats.learningRun as { promotionStatus: string }).promotionStatus).toBe('promoted')
  expect(view.has('Approve replayed policy')).toBe(false)
  expect(view.has('Cancel candidate')).toBe(false)
})

it('says a run that changed nothing in words', () => {
  const figures = runFigures({
    id: 'r1',
    status: 'completed',
    promotionStatus: 'none',
    duplicate: false,
    report: { reason: 'Nothing better', evidenceCount: 3, evidenceBoundary: 9, qualityBps: null, basePolicyVersion: 4, candidatePolicyVersion: null, replayPassed: null }
  } as never)
  expect(figures.map((figure) => figure.value)).toEqual(['3 runs · #9', 'Unknown', 'Not run', 'v4 → unchanged'])
})
