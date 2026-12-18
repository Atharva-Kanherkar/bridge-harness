const path = require('node:path')
const { getDefaultConfig } = require('expo/metro-config')

const config = getDefaultConfig(__dirname)

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
config.resolver.blockList = [
  new RegExp(`^${escape(path.join(__dirname, 'scripts'))}/.*`),
  new RegExp(`^${escape(path.join(__dirname, 'src'))}/.*\\.test\\.tsx?$`),
  new RegExp(`^${escape(path.join(__dirname, 'src', 'testing'))}/.*`)
]

const nobleCrypto = path.join(__dirname, 'node_modules', '@noble', 'hashes', 'crypto.js')
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === '@noble/hashes/crypto' || moduleName === '@noble/hashes/crypto.js') {
    return { type: 'sourceFile', filePath: nobleCrypto }
  }
  return context.resolveRequest(context, moduleName, platform)
}

module.exports = config
