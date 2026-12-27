// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { fakeApi, settle } from '../../testing/mac-api'
import { render } from '../../testing/render'
import { MarketplaceView } from './MarketplaceView'

vi.mock('expo-router', () => import('../../testing/router'))
vi.mock('../../services', () => ({}))

let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
})

const variant = (provider: string, pluginId: string, fields: object = {}) => ({
  provider,
  pluginId,
  name: pluginId,
  description: null,
  category: null,
  marketplace: null,
  version: null,
  source: null,
  repository: null,
  iconDataUrl: null,
  publisher: null,
  capabilities: [],
  mcpEndpoint: null,
  connectorType: null,
  appConnectorIds: [],
  installed: false,
  enabled: false,
  authenticationState: 'unknown',
  sharedAuthMechanism: null,
  portableMcp: false,
  compatibilityNotes: [],
  supportedActions: ['install'],
  providerMetadata: {},
  ...fields
})

it('browses plugins, searches them, and shows where one is installed without offering to install it', async () => {
  const mac = fakeApi({
    'marketplace/marketplace_catalog': () => ({
      providers: [
        {
          provider: 'claude',
          available: true,
          error: null,
          variants: [
            variant('claude', 'linear@claude-plugins-official', { name: 'Linear', description: 'Track issues', installed: true, enabled: true }),
            variant('claude', 'lint', { name: 'Lint helper' })
          ]
        },
        { provider: 'codex', available: true, error: null, variants: [variant('codex', 'linear@openai-curated', { name: 'Linear' })] },
        { provider: 'cursor', available: false, error: 'not installed', variants: [] }
      ]
    })
  })
  const view = await render(<MarketplaceView {...mac.place()} />)
  close = view.close
  await settle()
  expect(view.text()).toContain('Couldn’t read: Cursor')
  expect(view.text()).toContain('Installed in Claude')
  await view.type('Search plugins', 'issues')
  expect(view.text()).not.toContain('Lint helper')
  await view.pressStarting('Linear')
  expect(view.text()).toContain('Track issues')
  expect(view.text()).toContain('For your agents')
  expect(view.text()).toContain('Not installed')
  expect(view.has('Install')).toBe(false)
  await view.type('Search plugins', 'nothing like this')
  expect(view.text()).toContain('No plugin matches that.')
})
