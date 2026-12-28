// @vitest-environment jsdom
import { act } from 'react'
import { Alert } from 'react-native'
import { afterEach, expect, it, vi } from 'vitest'
import { fakeApi, settle } from '../../testing/mac-api'
import { render } from '../../testing/render'
import { MemoryView } from './MemoryView'

vi.mock('expo-router', () => import('../../testing/router'))
vi.mock('../../services', () => ({}))

let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
  vi.restoreAllMocks()
})

const record = (id: string, body: string, status: string, fields: object = {}) => ({
  id,
  body,
  kind: 'preference',
  status,
  scopeKey: 'account:local',
  createdAt: '2026-12-20T10:00:00Z',
  rationale: null,
  ...fields
})

it('deletes a memory only once confirmed, and saves or rejects a waiting one', async () => {
  let saved = [record('m1', 'Prefers short replies', 'active'), record('m2', 'Uses bun', 'active')]
  let waiting = [record('p1', 'Likes dark mode', 'proposed'), record('p2', 'Writes Rust', 'proposed')]
  const mac = fakeApi({
    'memory/list_memory_records': (params) => ({ records: params['status'] === 'proposed' ? waiting : saved, nextCursor: null }),
    'memory/delete_memory_record': (params) => {
      saved = saved.filter((one) => one.id !== params['recordId'])
      return {}
    },
    'memory/approve_memory_record': (params) => {
      waiting = waiting.filter((one) => one.id !== params['recordId'])
      return record(String(params['recordId']), 'Likes dark mode', 'active')
    },
    'memory/reject_memory_record': (params) => {
      waiting = waiting.filter((one) => one.id !== params['recordId'])
      return record(String(params['recordId']), 'Writes Rust', 'rejected')
    }
  })
  const confirm = vi.spyOn(Alert, 'alert')
  const view = await render(<MemoryView {...mac.place()} />)
  close = view.close
  await settle()
  expect(mac.sent('memory/list_memory_records')[0]).toEqual({ scopeKey: 'account:local' })
  await view.press('Delete Uses bun')
  expect(mac.sent('memory/delete_memory_record')).toEqual([])
  const buttons = confirm.mock.calls[0]?.[2] ?? []
  expect(buttons.map((one) => one.text)).toEqual(['Keep', 'Delete'])
  await act(async () => buttons[1]?.onPress?.())
  await settle()
  expect(mac.sent('memory/delete_memory_record')).toEqual([{ recordId: 'm2' }])
  expect(view.text()).not.toContain('Uses bun')
  await view.press('Waiting')
  await settle()
  expect(mac.sent('memory/list_memory_records').at(-1)).toEqual({ scopeKey: 'account:local', status: 'proposed' })
  await view.press('Save Likes dark mode')
  await settle()
  await view.press('Reject Writes Rust')
  await settle()
  expect(mac.sent('memory/approve_memory_record')).toEqual([{ recordId: 'p1' }])
  expect(mac.sent('memory/reject_memory_record')).toEqual([{ recordId: 'p2' }])
  expect(view.text()).toContain('Nothing waits for you.')
})

it('keeps a proposed taste rule and pauses one in use', async () => {
  let rules = {
    proposed: [record('r1', 'Name tests after behavior', 'proposed', { kind: 'code_prefer' })],
    active: [record('r2', 'No default exports', 'active', { kind: 'review_avoid', scopeKey: 'project:acme/site' })],
    paused: [] as object[]
  }
  const mac = fakeApi({
    'taste/list_taste_rules': (params) => ({ rules: rules[params['status'] as keyof typeof rules] }),
    'memory/review_memory_records': (params) => {
      rules = { ...rules, proposed: [], active: [...rules.active, record('r1', 'Name tests after behavior', 'active')] }
      expect(params).toEqual({ scopeKey: 'account:local', approve: ['r1'], reject: [] })
      return { refused: [] }
    },
    'taste/set_taste_rule_state': (params) => record(String(params['recordId']), 'No default exports', String(params['state']))
  })
  const view = await render(<MemoryView {...mac.place()} />)
  close = view.close
  await settle()
  await view.press('Taste rules')
  await settle()
  expect(view.text()).toContain('Proposed rules')
  expect(view.text()).toContain('Agents: do it this way · Every project')
  expect(view.text()).toContain("Reviews: don't raise this · acme/site")
  await view.press('Keep')
  await settle()
  expect(view.text()).not.toContain('Proposed rules')
  expect((view.labelled('Name tests after behavior on') as HTMLInputElement).checked).toBe(true)
  await view.press('No default exports on')
  await settle()
  expect(mac.sent('taste/set_taste_rule_state')).toEqual([{ recordId: 'r2', state: 'paused' }])
  expect((view.labelled('No default exports on') as HTMLInputElement).checked).toBe(false)
})
