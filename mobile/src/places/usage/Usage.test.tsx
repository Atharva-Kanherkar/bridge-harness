// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { fakeApi, settle } from '../../testing/mac-api'
import { render } from '../../testing/render'
import { LimitBanner, RECOVERY_POLL_MS } from './LimitBanner'
import { UsageView } from './UsageView'

vi.mock('expo-router', () => import('../../testing/router'))
vi.mock('../../services', () => ({}))

let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
  vi.useRealTimers()
})

const today = new Date().toLocaleDateString('en-CA')
const bucket = (harness: string, model: string, costMicrousd: number, outputTokens: number) => ({
  cacheSavingsMicrousd: 0,
  costMicrousd,
  costSource: 'reported',
  day: today,
  harness,
  hourStart: null,
  model,
  records: 1,
  totals: { cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens, reasoningTokens: 0, uncachedInputTokens: 0 },
  unpricedRecords: 0
})

it('shows cost and tokens by agent and model, plan limits, and reads a new window', async () => {
  const now = Date.now() / 1000
  const mac = fakeApi({
    'usage/summary': () => ({ buckets: [bucket('codex', 'gpt-5', 2_500_000, 1200), bucket('claude', 'opus', 500_000, 300)], resolution: 'day', timeZone: 'UTC' }),
    'usage/get_provider_usage_overviews': () => ({
      providers: [
        {
          provider: 'claude',
          plan: 'Max',
          schemaVersion: 1,
          generatedAt: now,
          observedAt: now,
          windows: [{ id: 'five_hour', label: '5-hour limit', usedPercent: { status: 'current', value: 82, source: 'reported' }, resetsAt: now + 3600 }]
        }
      ]
    })
  })
  const view = await render(<UsageView {...mac.place()} />)
  close = view.close
  await settle()
  expect(view.text()).toContain('$3.00')
  expect(view.text()).toContain('By agent')
  expect(view.text()).toContain('gpt-5')
  expect(view.text()).toContain('opus')
  expect(document.querySelector('[aria-label="5-hour limit: 82% used"]')).not.toBeNull()
  expect(mac.sent('usage/summary')).toHaveLength(1)
  await view.press('30 days')
  await settle()
  expect(mac.sent('usage/summary')).toHaveLength(2)
  expect(mac.sent('usage/summary')[1]?.['sinceDay']).not.toEqual(mac.sent('usage/summary')[0]?.['sinceDay'])
})

it('says when no agent ran in the window', async () => {
  const mac = fakeApi({ 'usage/summary': () => ({ buckets: [], resolution: 'day', timeZone: 'UTC' }), 'usage/get_provider_usage_overviews': () => ({ providers: [] }) })
  const view = await render(<UsageView {...mac.place()} />)
  close = view.close
  await settle()
  expect(view.text()).toContain('No agent use in this window.')
})

const recovery = (fields: object = {}) => ({
  recovery: {
    attempts: 0,
    dueAt: new Date(Date.now() + 20 * 60_000).toISOString(),
    from: { harness: 'claude', model: null },
    mode: 'wait',
    outcome: null,
    resetAt: new Date(Date.now() + 20 * 60_000).toISOString(),
    sessionId: 's1',
    signal: 'usage limit',
    state: 'pending',
    switchesModel: false,
    target: { harness: 'claude', model: null },
    updatedAt: '2026-12-27T10:00:00Z',
    ...fields
  }
})

it('says when Bridge continues a chat after a limit, resumes it now, and reads again on a timer', async () => {
  let state = recovery()
  const mac = fakeApi({
    'sessions/limit_recovery_status': () => state,
    'sessions/resume_limit_recovery': () => (state = recovery({ state: 'acting' }))
  })
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const view = await render(<LimitBanner api={mac.api} sessionId="s1" online adapters={[]} />)
  close = view.close
  await settle()
  expect(view.text()).toContain('Usage limit reached. Bridge continues this chat at')
  await view.press('Resume now')
  await settle()
  expect(mac.sent('sessions/resume_limit_recovery')).toEqual([{ sessionId: 's1' }])
  expect(view.text()).toContain('Continuing after the usage limit')
  expect(view.has('Resume now')).toBe(false)
  vi.advanceTimersByTime(RECOVERY_POLL_MS)
  await settle()
  expect(mac.sent('sessions/limit_recovery_status')).toHaveLength(2)
})

it('shows why failover paused, says when cancel fails, and hides once dismissed', async () => {
  const mac = fakeApi({
    'sessions/limit_recovery_status': () => recovery({ state: 'paused', outcome: 'No other agent is set up.' }),
    'sessions/cancel_limit_recovery': () => {
      throw new Error('gone')
    }
  })
  const view = await render(<LimitBanner api={mac.api} sessionId="s1" online adapters={[]} />)
  close = view.close
  await settle()
  expect(view.text()).toContain('failover paused. No other agent is set up.')
  await view.press('Dismiss')
  expect(view.text()).not.toContain('failover paused')
  await view.close()
  const pending = fakeApi({
    'sessions/limit_recovery_status': () => recovery(),
    'sessions/cancel_limit_recovery': () => {
      throw new Error('The chat ended.')
    }
  })
  const again = await render(<LimitBanner api={pending.api} sessionId="s1" online adapters={[]} />)
  close = again.close
  await settle()
  await again.press('Cancel')
  await settle()
  expect(again.text()).toContain('The chat ended.')
})
