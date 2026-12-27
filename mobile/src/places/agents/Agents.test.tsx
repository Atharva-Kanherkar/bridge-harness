// @vitest-environment jsdom
import type { AdapterDescriptor } from '@bridge/shared'
import { Linking } from 'react-native'
import { afterEach, expect, it, vi } from 'vitest'
import { fakeApi, settle } from '../../testing/mac-api'
import { render } from '../../testing/render'
import { agentState } from './AgentsView'
import { LOGIN_POLL_MS, SignInSheet } from './SignInSheet'

vi.mock('expo-router', () => import('../../testing/router'))
vi.mock('../../services', () => ({}))

let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
  vi.restoreAllMocks()
})

const adapter = (fields: Partial<AdapterDescriptor>): AdapterDescriptor =>
  ({ id: 'codex', label: 'Codex', available: true, authState: 'unknown', unavailableReason: null, unavailableKind: null, ...fields }) as AdapterDescriptor

it('says whether each agent can start and is signed in, and offers sign-in only where the phone can run it', () => {
  expect(agentState(adapter({ authState: 'signed_in' }))).toEqual({ line: 'Sign-in found', tone: 'success', canSignIn: true })
  expect(agentState(adapter({ authState: 'signed_out', available: false, unavailableKind: 'not_ready' }))).toEqual({ line: 'Sign in to use this agent.', tone: 'warning', canSignIn: true })
  expect(agentState(adapter({ available: false, unavailableKind: 'not_ready' }))).toMatchObject({ tone: 'warning', canSignIn: true })
  expect(agentState(adapter({ id: 'copilot', label: 'Copilot', authState: 'signed_out' })).canSignIn).toBe(false)
  expect(agentState(adapter({ available: false, unavailableKind: 'cannot_start', unavailableReason: 'codex was not found on PATH' }))).toMatchObject({ tone: 'destructive', canSignIn: false })
})

const snapshot = (ansi: string, status = 'running') => ({ ansi, sequence: 1, record: { status, exitCode: null } })

it('follows a sign-in on the Mac: its page, its code, an answer typed on the phone, and the result', async () => {
  let output = snapshot('Open https://auth.openai.com/codex/device and enter code ABCD-1234')
  let state: 'signed_in' | 'signed_out' = 'signed_out'
  const mac = fakeApi({
    'auth/start_provider_login': () => ({ workspaceId: 'w', terminalId: 'term' }),
    'terminal/get_terminal_snapshot': () => output,
    'terminal/write_terminal': () => ({}),
    'auth/cancel_provider_login': () => ({})
  })
  const opened = vi.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
  const view = await render(<SignInSheet api={mac.api} provider="codex" label="Codex" online check={async () => state} onClose={() => {}} />)
  close = view.close
  await settle()
  expect(mac.sent('auth/start_provider_login')).toEqual([{ provider: 'codex' }])
  expect(document.querySelector('[aria-label="One-time code ABCD-1234"]')).not.toBeNull()
  await view.press('Open sign-in page')
  expect(opened).toHaveBeenCalledWith('https://auth.openai.com/codex/device')
  await view.type('Reply to the Codex sign-in prompt', ' y ')
  await view.press('Send')
  await settle()
  expect(mac.sent('terminal/write_terminal')).toEqual([{ workspaceId: 'w', terminalId: 'term', data: 'y\r' }])
  await view.press('Check sign-in')
  await settle()
  expect(view.text()).not.toContain('Signed in to Codex')
  state = 'signed_in'
  output = snapshot('Signed in.', 'exited')
  await settle(LOGIN_POLL_MS + 50)
  expect(view.text()).toContain('Signed in to Codex')
  await view.close()
  close = undefined
  expect(mac.sent('auth/cancel_provider_login')).toEqual([])
})

it('stops the sign-in when closed early, and says when it could not start', async () => {
  const mac = fakeApi({
    'auth/start_provider_login': () => ({ workspaceId: 'w', terminalId: 'term' }),
    'terminal/get_terminal_snapshot': () => snapshot('Waiting'),
    'auth/cancel_provider_login': () => ({})
  })
  const early = await render(<SignInSheet api={mac.api} provider="claude" label="Claude" online check={async () => 'signed_out'} onClose={() => {}} />)
  await settle()
  await early.close()
  expect(mac.sent('auth/cancel_provider_login')).toEqual([{ provider: 'claude' }])
  const broken = fakeApi({
    'auth/start_provider_login': () => {
      throw new Error('claude was not found on PATH')
    },
    'auth/cancel_provider_login': () => ({})
  })
  const view = await render(<SignInSheet api={broken.api} provider="claude" label="Claude" online check={async () => 'signed_out'} onClose={() => {}} />)
  close = view.close
  await settle()
  expect(view.text()).toContain('Claude was not found on PATH.')
})
