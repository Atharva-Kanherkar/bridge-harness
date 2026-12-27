// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { fakeApi, settle } from '../../testing/mac-api'
import { render } from '../../testing/render'
import { pushed } from '../../testing/router'
import { TrailPage } from './TrailPage'
import { TrailsList } from './TrailsList'

vi.mock('expo-router', () => import('../../testing/router'))
vi.mock('../../services', () => ({}))

let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
  pushed.length = 0
})

const trail = (id: string, title: string, state: string, fields: object = {}) => ({
  id,
  title,
  state,
  stage: 2,
  memberCount: 3,
  sessionIds: [],
  archivedAt: null,
  needsYouReason: null,
  ...fields
})

it('groups trails by what they need, reads again when they change, and opens one', async () => {
  let trails = [trail('t1', 'Ship billing', 'inProgress', { memberCount: 1 }), trail('t2', 'Fix login', 'needsYou', { needsYouReason: 'A review waits' })]
  const mac = fakeApi({ 'trails/list_trails': () => ({ trails }) })
  const view = await render(<TrailsList {...mac.place()} />)
  close = view.close
  await settle()
  const text = view.text()
  expect(text.indexOf('Needs you')).toBeLessThan(text.indexOf('In progress'))
  expect(text).toContain('A review waits · Chats · 3 items')
  expect(text).toMatch(/Ship billingChats · 1 item(?!s)/)
  trails = [...trails, trail('t3', 'Old work', 'shipped', { archivedAt: '2026-12-01T00:00:00Z' }), trail('t4', 'Docs', 'shipped')]
  await mac.notify('trails/changed')
  await settle()
  expect(view.text()).toContain('Docs')
  expect(view.text()).not.toContain('Old work')
  await view.pressStarting('Fix login')
  expect(pushed.at(-1)).toEqual({ pathname: '/h/[hostId]/trails/[trailId]', params: { hostId: 'mac', trailId: 't2' } })
})

it('shows what is open on a trail and its events by day, each opening its chat or note', async () => {
  const mac = fakeApi({
    'trails/read_trail': () => ({
      trail: {
        summary: { id: 't1', title: 'Ship billing', state: 'inProgress', stage: 2, needsYouReason: null, memberCount: 2 },
        branch: 'feat/billing',
        members: [],
        events: [
          { id: 'e1', at: '2026-12-27T09:00:00Z', title: 'Chat finished', detail: null, tone: 'ok', sessionId: 's1', member: { kind: 'session', ref: 's1' } }
        ],
        open: [{ kind: 'note', label: 'Billing plan', member: { kind: 'note', ref: 'n1' } }]
      }
    })
  })
  const view = await render(<TrailPage {...mac.place()} trailId="t1" />)
  close = view.close
  await settle()
  expect(mac.sent('trails/read_trail')).toEqual([{ trailId: 't1' }])
  await view.pressStarting('Billing plan')
  expect(pushed.at(-1)).toEqual({ pathname: '/h/[hostId]/notes/[noteId]', params: { hostId: 'mac', noteId: 'n1' } })
  await view.pressStarting('Chat finished')
  expect(pushed.at(-1)).toEqual({ pathname: '/h/[hostId]/chat/[sessionId]', params: { hostId: 'mac', sessionId: 's1' } })
})
