// The sealed cache's files: one folder in the app's cache directory, which
// the system may empty when space runs low and no backup carries.

import { Directory, File, Paths } from 'expo-file-system'
import type { CacheFiles } from './sealed-cache'

export function cacheFolder(name: string): CacheFiles {
  const folder = new Directory(Paths.cache, name)
  const file = (fileName: string): File => new File(folder, fileName)
  return {
    read: async (fileName) => {
      const one = file(fileName)
      return one.exists ? one.text() : null
    },
    write: async (fileName, text) => {
      folder.create({ idempotent: true, intermediates: true })
      await file(fileName).write(text)
    },
    remove: async (fileName) => {
      const one = file(fileName)
      if (one.exists) {
        one.delete()
      }
    },
    names: async () => (folder.exists ? folder.list().map((entry) => entry.name) : [])
  }
}
