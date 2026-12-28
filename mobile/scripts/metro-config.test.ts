import { createRequire } from 'node:module'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const root = path.resolve(__dirname, '..')

const resolveRequest = (context: { originModulePath: string }) => ({ type: 'from', origin: context.originModulePath })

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

  it('resolves @bridge/shared to the desktop file, and its packages to the phone’s copies', () => {
    const config = require(path.join(root, 'metro.config.js'))
    const desktop = path.resolve(root, '..', 'src')
    const from = (originModulePath: string, name: string) =>
      config.resolver.resolveRequest({ originModulePath, resolveRequest }, name, 'ios')

    expect(from(path.join(root, 'app', 'index.tsx'), '@bridge/shared')).toEqual({
      type: 'sourceFile',
      filePath: path.join(desktop, 'phoneShared.ts')
    })
    expect(from(path.join(desktop, 'acpRegistry.ts'), 'react').origin).toBe(path.join(root, 'package.json'))
    expect(from(path.join(desktop, 'phoneShared.ts'), './errors').origin).toBe(path.join(desktop, 'phoneShared.ts'))
    expect(config.watchFolders).toContain(desktop)
  })
})
