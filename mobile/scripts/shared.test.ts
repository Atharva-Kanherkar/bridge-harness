// The desktop modules the app bundles (@bridge/shared) must run on a phone:
// this walks everything they import.

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const src = path.resolve(__dirname, '../../src')

function resolveImport(from: string, name: string): string {
  const base = name.startsWith('@/') ? path.join(src, name.slice(2)) : path.resolve(path.dirname(from), name)
  const found = ['.ts', '.tsx', '/index.ts', ...(base.endsWith('.json') ? [''] : [])].map((end) => base + end).find(existsSync)
  if (!found) {
    throw new Error(`${from} imports ${name}, which is not there`)
  }
  return found
}

/** Every file the entry reaches at run time, and every package. Type-only imports are gone by then. */
function closure(entry: string): { files: Map<string, ts.SourceFile>; packages: Set<string> } {
  const files = new Map<string, ts.SourceFile>()
  const packages = new Set<string>()
  const queue = [entry]
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (files.has(file)) {
      continue
    }
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext, true)
    files.set(file, source)
    for (const statement of source.statements) {
      const named = ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement) ? statement.moduleSpecifier : undefined
      const typeOnly = ts.isImportDeclaration(statement)
        ? statement.importClause?.isTypeOnly === true
        : ts.isExportDeclaration(statement) && statement.isTypeOnly
      if (!named || typeOnly || !ts.isStringLiteral(named)) {
        continue
      }
      if (named.text.startsWith('.') || named.text.startsWith('@/')) {
        queue.push(resolveImport(file, named.text))
      } else {
        packages.add(named.text)
      }
    }
  }
  return { files, packages }
}

const BROWSER = new Set(['window', 'document', 'navigator', 'location', 'indexedDB', 'DOMParser', 'HTMLElement', 'Worker'])

/** Uses of a browser global as a value: not a property, a declaration, or a `typeof` guard. */
function browserUses(source: ts.SourceFile): string[] {
  const declared = new Set<string>()
  const uses: string[] = []
  const visit = (node: ts.Node): void => {
    if ((ts.isParameter(node) || ts.isVariableDeclaration(node) || ts.isBindingElement(node)) && ts.isIdentifier(node.name)) {
      declared.add(node.name.text)
    }
    if (ts.isTypeNode(node)) {
      return
    }
    if (ts.isIdentifier(node) && BROWSER.has(node.text)) {
      const { parent } = node
      const named =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isPropertySignature(parent) && parent.name === node) ||
        ts.isTypeOfExpression(parent)
      if (!named) {
        uses.push(node.text)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return uses.filter((name) => !declared.has(name))
}

// Hermes, the phone's JavaScript engine, has only these parts of Intl.
const HERMES_INTL = new Set(['Collator', 'DateTimeFormat', 'NumberFormat', 'getCanonicalLocales'])

/** Uses of a part of Intl the phone does not have, such as Intl.RelativeTimeFormat. */
function missingIntl(source: ts.SourceFile): string[] {
  const uses: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node)) {
      return
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Intl' && !HERMES_INTL.has(node.name.text)) {
      uses.push(`Intl.${node.name.text}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return uses
}

describe('what the app shares with the desktop', () => {
  const { files, packages } = closure(path.join(src, 'phoneShared.ts'))

  it('needs no package but React', () => {
    expect([...packages]).toEqual(['react'])
  })

  it('reaches no component and no Tauri call', () => {
    const names = [...files.keys()].map((file) => path.relative(src, file))
    expect(names.length).toBeGreaterThan(20)
    expect(names.filter((name) => name.endsWith('.tsx') || name === 'api.ts')).toEqual([])
  })

  it('touches no browser global', () => {
    const problems = [...files].flatMap(([file, source]) =>
      browserUses(source).map((name) => `${path.relative(src, file)} uses ${name}`)
    )
    expect(problems).toEqual([])
  })

  it('uses only the parts of Intl the phone has', () => {
    const problems = [...files].flatMap(([file, source]) =>
      missingIntl(source).map((name) => `${path.relative(src, file)} uses ${name}`)
    )
    expect(problems).toEqual([])
  })
})
