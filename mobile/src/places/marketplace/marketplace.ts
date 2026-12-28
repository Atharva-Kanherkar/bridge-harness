// The marketplace as the phone lists it: one row per service, however many
// agents offer it, the most installed first, found by name or description.

import {
  MARKETPLACE_ALIASES,
  categoryLabel,
  friendlyError,
  groupMarketplaceServices,
  harnessLabel,
  isUnnamedService,
  serviceCategory,
  servicePopularity,
  type MarketplaceCatalog,
  type MarketplaceService
} from '@bridge/shared'

export type ServiceRow = { service: MarketplaceService; category: string | null; installedIn: string[] }

/** Every service once, the most installed first. Slow on a large directory, so read once per catalog. */
export function serviceRows(catalog: MarketplaceCatalog): ServiceRow[] {
  const variants = catalog.providers.filter((provider) => provider.available).flatMap((provider) => provider.variants)
  return groupMarketplaceServices(variants, MARKETPLACE_ALIASES)
    .filter((service) => !isUnnamedService(service))
    .sort((a, b) => servicePopularity(b) - servicePopularity(a) || a.name.localeCompare(b.name))
    .map((service) => {
      const category = serviceCategory(service)
      return {
        service,
        category: category ? categoryLabel(category) : null,
        installedIn: [...new Set(service.variants.filter((variant) => variant.installed).map((variant) => harnessLabel(variant.provider)))]
      }
    })
}

/** The rows whose name or description holds the words. */
export function matchingRows(rows: readonly ServiceRow[], query: string): readonly ServiceRow[] {
  const needle = query.trim().toLowerCase()
  return needle ? rows.filter((row) => `${row.service.name} ${row.service.description ?? ''}`.toLowerCase().includes(needle)) : rows
}

/** Each provider whose plugins could not be read, in the desktop's words. */
export function providerProblems(catalog: MarketplaceCatalog): string[] {
  return catalog.providers.flatMap((provider) =>
    provider.error ? [`${harnessLabel(provider.provider)}: ${friendlyError(provider.error, 'Couldn’t load its plugins.')}`] : []
  )
}
