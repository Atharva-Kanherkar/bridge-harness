// The web preview has no Keychain. It keeps pairings in memory for the
// session only, so a browser never stores a device key. The phone app never
// loads this file.

import type { SecureStorage } from './credential-store'

const items = new Map<string, string>()

export const keychainStorage: SecureStorage = {
  getItem: async (key) => items.get(key) ?? null,
  setItem: async (key, value) => {
    items.set(key, value)
  },
  deleteItem: async (key) => {
    items.delete(key)
  }
}
