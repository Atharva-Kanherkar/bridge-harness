// The app's sealed cache: its files in the app's cache folder, its keys in
// the Keychain, its faults in the connection log.

import { cacheFolder } from '../cache/cache-files'
import { installSealedCache } from '../cache/installed'
import { SealedCache } from '../cache/sealed-cache'
import { keychainStorage } from '../host-credentials/secure-storage'
import { connectionLog } from '../services'

export function installAppCache(): void {
  installSealedCache(
    new SealedCache(cacheFolder('bridge-sealed'), keychainStorage, (hostId, fault) =>
      connectionLog.add(hostId, fault === 'unreadable' ? 'cache_unreadable' : 'cache_unsaved')
    )
  )
}
