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

module.exports = config
