const path = require('node:path')
const { getDefaultConfig } = require('expo/metro-config')

const config = getDefaultConfig(__dirname)

// Tests and the mock Mac never ship in the app.
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
config.resolver.blockList = [
  new RegExp(`^${escape(path.join(__dirname, 'scripts'))}/.*`),
  new RegExp(`^${escape(path.join(__dirname, 'src'))}/.*\\.test\\.tsx?$`),
  new RegExp(`^${escape(path.join(__dirname, 'src', 'testing'))}/.*`)
]

// @noble/hashes maps ./crypto to ./crypto.js in its browser field, but its
// exports only list ./crypto, so Metro warns on every bundle. Point it at the
// file the package means.
const nobleCrypto = path.join(__dirname, 'node_modules', '@noble', 'hashes', 'crypto.js')

// The transcript's rules are the desktop's own (src/phoneShared.ts at the
// repository root), so a chat reads the same on both. Metro watches only that
// folder, and a package those files import resolves to the phone's copy.
const desktopSrc = path.join(__dirname, '..', 'src')
const sharedEntry = path.join(desktopSrc, 'phoneShared.ts')
config.watchFolders = [...(config.watchFolders ?? []), desktopSrc]
const fromPhone = path.join(__dirname, 'package.json')

config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === '@bridge/shared') {
    return { type: 'sourceFile', filePath: sharedEntry }
  }
  if (context.originModulePath?.startsWith(desktopSrc + path.sep) && !moduleName.startsWith('.')) {
    return context.resolveRequest({ ...context, originModulePath: fromPhone }, moduleName, platform)
  }
  if (moduleName === '@noble/hashes/crypto' || moduleName === '@noble/hashes/crypto.js') {
    return { type: 'sourceFile', filePath: nobleCrypto }
  }
  return context.resolveRequest(context, moduleName, platform)
}

module.exports = config
