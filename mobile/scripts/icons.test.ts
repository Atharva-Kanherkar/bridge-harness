// The app takes each icon from its own file, through src/icons.ts. Importing
// from the package's main entry puts all of Lucide's icons, over 2,000, in the
// bundle and builds every one of them at start-up.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { expect, it } from 'vitest'

const root = path.resolve(__dirname, '..')
const iconsFile = path.join(root, 'src', 'icons.ts')

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    return statSync(full).isDirectory() ? sources(full) : /\.tsx?$/.test(name) ? [full] : []
  })
}

function lucideValueImports(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext, true)
  return source.statements.flatMap((statement) => {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) {
      return []
    }
    const specifier = statement.moduleSpecifier
    if (!specifier || !ts.isStringLiteral(specifier) || !specifier.text.startsWith('lucide-react-native')) {
      return []
    }
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause
      if (!clause || clause.isTypeOnly) {
        return []
      }
      const bindings = clause.namedBindings
      if (!clause.name && bindings && ts.isNamedImports(bindings) && bindings.elements.every((element) => element.isTypeOnly)) {
        return []
      }
    } else if (statement.isTypeOnly) {
      return []
    }
    return [specifier.text]
  })
}

it('imports icons only through src/icons.ts', () => {
  const files = [...sources(path.join(root, 'src')), ...sources(path.join(root, 'app'))].filter(
    (file) => file !== iconsFile && !file.includes(`${path.sep}testing${path.sep}`)
  )
  const offenders = files.flatMap((file) => lucideValueImports(file).map((from) => `${path.relative(root, file)}: ${from}`))
  expect(offenders).toEqual([])
})

it('takes every icon in src/icons.ts from its own file', () => {
  const imports = lucideValueImports(iconsFile)
  expect(imports.length).toBeGreaterThan(0)
  const wrong = imports.filter(
    (from) =>
      !/^lucide-react-native\/icons\/[a-z0-9-]+$/.test(from) ||
      !existsSync(path.join(root, 'node_modules', from.replace('/icons/', '/dist/esm/icons/') + '.mjs'))
  )
  expect(wrong).toEqual([])
})
