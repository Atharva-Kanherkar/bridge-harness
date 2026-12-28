// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { fakeApi, settle } from '../../testing/mac-api'
import { render } from '../../testing/render'
import { pushed } from '../../testing/router'
import { RUN_POLL_MS, WorkflowsView } from './WorkflowsView'

vi.mock('expo-router', () => import('../../testing/router'))
vi.mock('../../services', () => ({}))
vi.mock('../../services/hooks', () => ({ useNow: () => Date.parse('2026-12-27T12:00:00Z') }))

let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
  pushed.length = 0
})

const run = (id: string, status: string, fields: object = {}) => ({
  id,
  workflowId: 'w1',
  status,
  createdAt: '2026-12-27T11:00:00Z',
  finishedAt: null,
  summary: null,
  sessionId: `chat-${id}`,
  dryRun: false,
  ...fields
})
const workflow = (id: string, name: string, fields: object = {}) => ({
  id,
  name,
  enabled: true,
  approved: true,
  harness: 'codex',
  model: 'gpt-5',
  trigger: { kind: 'manual' },
  lastRun: null,
  nextRunAt: null,
  ...fields
})

it('turns a workflow off, runs it now, and opens and stops its runs', async () => {
  let runs = [run('r1', 'running'), run('r0', 'succeeded', { summary: 'All green' })]
  const mac = fakeApi({
    'workflows/list_workflows': () => ({ workflows: [workflow('w2', 'Weekly digest', { approved: false }), workflow('w1', 'Nightly tests', { lastRun: run('r0', 'succeeded') })] }),
    'workflows/set_workflow_enabled': () => ({}),
    'workflows/run_workflow': () => ({ created: true, run: run('r2', 'queued') }),
    'workflows/list_workflow_runs': () => ({ runs }),
    'workflows/cancel_workflow_run': () => {
      runs = runs.map((one) => (one.id === 'r1' ? { ...one, status: 'cancelled' } : one))
      return {}
    }
  })
  const view = await render(<WorkflowsView {...mac.place()} />)
  close = view.close
  await settle()
  expect(view.text().indexOf('Nightly tests')).toBeLessThan(view.text().indexOf('Weekly digest'))
  expect(view.text()).toContain('Approve this workflow on your Mac before it can run.')
  expect(view.text()).toContain('Nightly testsOn demand · Codex')
  expect((view.labelled('Weekly digest on') as HTMLInputElement).disabled).toBe(true)
  await view.press('Nightly tests on')
  await settle()
  expect(mac.sent('workflows/set_workflow_enabled')).toEqual([{ workflowId: 'w1', enabled: false }])
  await view.press('Nightly tests')
  await settle()
  expect(view.text()).toContain('All green')
  await view.press('Open')
  expect(pushed.at(-1)).toEqual({ pathname: '/h/[hostId]/chat/[sessionId]', params: { hostId: 'mac', sessionId: 'chat-r0' } })
  await view.press('Stop')
  await settle()
  expect(mac.sent('workflows/cancel_workflow_run')).toEqual([{ runId: 'r1' }])
  expect(view.has('Stop')).toBe(false)
  await view.press('Run now')
  await settle()
  expect(mac.sent('workflows/run_workflow')).toEqual([{ workflowId: 'w1', requestId: expect.any(String) }])
  expect(view.text()).toContain('Last run queued')
})

it('says why a run did not start', async () => {
  const mac = fakeApi({
    'workflows/list_workflows': () => ({ workflows: [workflow('w1', 'Nightly tests')] }),
    'workflows/list_workflow_runs': () => ({ runs: [] }),
    'workflows/run_workflow': () => {
      throw new Error('This workflow is over its budget.')
    }
  })
  const view = await render(<WorkflowsView {...mac.place()} />)
  close = view.close
  await settle()
  await view.press('Nightly tests')
  await settle()
  expect(view.text()).toContain('No runs yet.')
  await view.press('Run now')
  await settle()
  expect(view.text()).toContain('This workflow is over its budget.')
})

it('reads an active run until it ends, then shows it as the last run', async () => {
  let status = 'running'
  const mac = fakeApi({
    'workflows/list_workflows': () => ({ workflows: [workflow('w1', 'Nightly tests', { lastRun: run('r1', status) })] }),
    'workflows/list_workflow_runs': () => ({ runs: [run('r1', status)] })
  })
  const view = await render(<WorkflowsView {...mac.place()} />)
  close = view.close
  await settle()
  await view.press('Nightly tests')
  await settle()
  expect(view.text()).toContain('Last run running')
  status = 'succeeded'
  await settle(RUN_POLL_MS + 100)
  await settle()
  expect(mac.sent('workflows/list_workflow_runs').length).toBeGreaterThanOrEqual(2)
  expect(view.text()).toContain('Last run succeeded')
  const reads = mac.sent('workflows/list_workflow_runs').length
  await settle(RUN_POLL_MS + 100)
  expect(mac.sent('workflows/list_workflow_runs')).toHaveLength(reads)
})
