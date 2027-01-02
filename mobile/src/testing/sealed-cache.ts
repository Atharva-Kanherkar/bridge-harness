// A sealed cache held in memory, with its files and Keychain items open to look at.

import type { SecureStorage } from '../host-credentials/credential-store'
import { SealedCache, type CacheFault, type CacheFiles } from '../cache/sealed-cache'

export function memoryCache(keychainItems = new Map<string, string>()): {
  cache: SealedCache
  files: Map<string, string>
  keys: Map<string, string>
  faults: CacheFault[]
  keychain: SecureStorage
} {
  const files = new Map<string, string>()
  const faults: CacheFault[] = []
  const folder: CacheFiles = {
    read: async (name) => files.get(name) ?? null,
    write: async (name, text) => void files.set(name, text),
    remove: async (name) => void files.delete(name),
    names: async () => [...files.keys()]
  }
  const keychain: SecureStorage = {
    getItem: async (key) => keychainItems.get(key) ?? null,
    setItem: async (key, value) => void keychainItems.set(key, value),
    deleteItem: async (key) => void keychainItems.delete(key)
  }
  return { cache: new SealedCache(folder, keychain, (_, fault) => faults.push(fault)), files, keys: keychainItems, faults, keychain }
}
