// react-native.config.js keeps some packages out of the native build. Their
// JS still resolves, so importing one would bundle fine and then fail on the
// phone when it looks for its native half. This names the import instead.

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { expect, it } from 'vitest'

const root = path.resolve(__dirname, '..')
const config = createRequire(import.meta.url)(path.join(root, 'react-native.config.js')) as {
  dependencies: Record<string, { platforms: Record<string, null> }>
}
const unlinked = Object.keys(config.dependencies)

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    return statSync(full).isDirectory() ? sources(full) : /\.tsx?$/.test(name) ? [full] : []
  })
}

it('imports no package that react-native.config.js unlinks', () => {
  const pattern = new RegExp(`(?:from\\s+|import\\s*\\(\\s*|require\\s*\\(\\s*|import\\s+)['"](${unlinked.join('|')})(?:/[^'"]*)?['"]`)
  const offenders = [...sources(path.join(root, 'src')), ...sources(path.join(root, 'app'))].flatMap((file) => {
    const match = readFileSync(file, 'utf8').match(pattern)
    return match ? [`${path.relative(root, file)}: ${match[1]}`] : []
  })
  expect(unlinked.length).toBeGreaterThan(0)
  expect(offenders).toEqual([])
})
