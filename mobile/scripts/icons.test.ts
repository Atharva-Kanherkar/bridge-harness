// Component tests draw icons from the stand-ins in src/testing/icons.ts. An
// icon the app imports and the stand-ins lack fails a render test with
// "Element type is invalid"; this names it instead.

import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { expect, it } from 'vitest'

const root = path.resolve(__dirname, '..')

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    return statSync(full).isDirectory() ? sources(full) : /\.tsx?$/.test(name) ? [full] : []
  })
}

function iconImports(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext, true)
  return source.statements.flatMap((statement) => {
    if (!ts.isImportDeclaration(statement) || (statement.moduleSpecifier as ts.StringLiteral).text !== 'lucide-react-native') {
      return []
    }
    const bindings = statement.importClause?.namedBindings
    if (!bindings || !ts.isNamedImports(bindings) || statement.importClause?.isTypeOnly) {
      return []
    }
    return bindings.elements.filter((element) => !element.isTypeOnly).map((element) => (element.propertyName ?? element.name).text)
  })
}

it('has a stand-in for every icon the app imports', async () => {
  const standIns = new Set(Object.keys(await import('../src/testing/icons')))
  const used = [...sources(path.join(root, 'src')), ...sources(path.join(root, 'app'))].flatMap((file) =>
    iconImports(file).map((icon) => `${path.relative(root, file)}: ${icon}`)
  )
  expect(used.filter((entry) => !standIns.has(entry.split(': ')[1] ?? ''))).toEqual([])
})
