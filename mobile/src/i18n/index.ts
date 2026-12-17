// Every string the app shows goes through `t(key, fallback)`. English is the
// fallback itself, so there is no English file to drift from the code; a
// later language adds a resource bundle keyed the same way.

import { createInstance } from 'i18next'

const i18n = createInstance()

void i18n.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: {},
  initAsync: false,
  interpolation: { escapeValue: false },
  returnNull: false
})

export type TranslationValues = Record<string, string | number>

export function t(key: string, fallback: string, values?: TranslationValues): string {
  return i18n.t(key, { defaultValue: fallback, ...values })
}
