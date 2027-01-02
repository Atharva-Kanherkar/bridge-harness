// The app's sealed cache, installed once by the root layout. Stores made
// before that, and every test that does not pass one, keep nothing on disk.

import type { SealedCache } from './sealed-cache'

let installed: SealedCache | null = null

export function installSealedCache(cache: SealedCache): void {
  installed = cache
}

export function sealedCache(): SealedCache | null {
  return installed
}
