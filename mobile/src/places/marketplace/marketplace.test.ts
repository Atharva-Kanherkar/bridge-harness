import type { MarketplaceCatalog, MarketplaceVariant } from '@bridge/shared'
import { expect, it } from 'vitest'
import { matchingRows, providerProblems, serviceRows } from './marketplace'

const variant = (provider: 'claude' | 'codex', pluginId: string, fields: Partial<MarketplaceVariant> = {}): MarketplaceVariant =>
  ({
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
    supportedActions: [],
    providerMetadata: {},
    ...fields
  }) as MarketplaceVariant

const catalog = {
  providers: [
    {
      provider: 'claude',
      available: true,
      error: null,
      variants: [
        variant('claude', 'linear@claude-plugins-official', { name: 'Linear', description: 'Issues', installed: true, category: 'project_management' }),
        variant('claude', 'lint', { name: 'Lint helper', providerMetadata: { installCount: 9 } })
      ]
    },
    { provider: 'codex', available: true, error: null, variants: [variant('codex', 'linear@openai-curated', { name: 'Linear' })] },
    { provider: 'opencode', available: true, error: 'Adapter: opencode command timed out', variants: [] },
    { provider: 'cursor', available: false, error: 'not installed', variants: [] }
  ]
} as unknown as MarketplaceCatalog

it('lists one row per service, most installed first, with where it is installed', () => {
  const rows = serviceRows(catalog)
  expect(rows.map((row) => [row.service.name, row.service.variants.length, row.installedIn, row.category])).toEqual([
    ['Lint helper', 1, [], null],
    ['Linear', 2, ['Claude'], 'Project management']
  ])
  expect(matchingRows(rows, ' ISSUES ').map((row) => row.service.name)).toEqual(['Linear'])
  expect(matchingRows(rows, '')).toBe(rows)
  expect(providerProblems(catalog)).toEqual([expect.stringMatching(/^OpenCode: /), expect.stringMatching(/^Cursor: /)])
})
