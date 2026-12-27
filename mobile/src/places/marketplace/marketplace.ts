// The marketplace as the phone lists it: one row per service, however many
// agents offer it, the most installed first, found by name or description.

import {
  MARKETPLACE_ALIASES,
  categoryLabel,
  groupMarketplaceServices,
  harnessLabel,
  isUnnamedService,
  serviceCategory,
  servicePopularity,
  type MarketplaceCatalog,
  type MarketplaceService
} from '@bridge/shared'

export type ServiceRow = { service: MarketplaceService; category: string | null; installedIn: string[] }

export function serviceRows(catalog: MarketplaceCatalog, query: string): ServiceRow[] {
  const needle = query.trim().toLowerCase()
  const variants = catalog.providers.filter((provider) => provider.available).flatMap((provider) => provider.variants)
  return groupMarketplaceServices(variants, MARKETPLACE_ALIASES)
    .filter((service) => !isUnnamedService(service))
    .filter((service) => !needle || `${service.name} ${service.description ?? ''}`.toLowerCase().includes(needle))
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

/** Providers whose catalog could not be read, by name, for a notice. */
export function unreadProviders(catalog: MarketplaceCatalog): string[] {
  return catalog.providers.filter((provider) => !provider.available && provider.error).map((provider) => harnessLabel(provider.provider))
}
