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
