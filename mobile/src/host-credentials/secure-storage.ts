// The iPhone Keychain through expo-secure-store. Readable only while the
// phone is unlocked and never restored to another device from a backup.

import * as SecureStore from 'expo-secure-store'
import type { SecureStorage } from './credential-store'

const options: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY
}

export const keychainStorage: SecureStorage = {
  getItem: (key) => SecureStore.getItemAsync(key, options),
  setItem: (key, value) => SecureStore.setItemAsync(key, value, options),
  deleteItem: (key) => SecureStore.deleteItemAsync(key, options)
}
