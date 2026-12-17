import { createRequire } from 'node:module'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const root = path.resolve(__dirname, '..')

describe('metro config', () => {
  it('resolves @noble/hashes/crypto to the file its browser field names', () => {
    const config = require(path.join(root, 'metro.config.js'))
    const fallback = { type: 'fallback' }
    const context = { resolveRequest: () => fallback }
    const file = path.join(root, 'node_modules', '@noble', 'hashes', 'crypto.js')

    for (const name of ['@noble/hashes/crypto', '@noble/hashes/crypto.js']) {
      expect(config.resolver.resolveRequest(context, name, 'ios')).toEqual({ type: 'sourceFile', filePath: file })
    }
    expect(config.resolver.resolveRequest(context, '@noble/hashes/sha256', 'ios')).toBe(fallback)
  })
})
