// A control inside another control: VoiceOver and TalkBack read the outer one
// as a single element, so the inner control can never be reached. This walks
// every screen for an element with onPress inside another.

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { expect, it } from 'vitest'

const root = path.resolve(__dirname, '..')

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      return entry.name === 'node_modules' || entry.name === 'testing' ? [] : tsxFiles(full)
    }
    return entry.name.endsWith('.tsx') && !entry.name.endsWith('.test.tsx') ? [full] : []
  })
}

type Element = ts.JsxElement | ts.JsxSelfClosingElement

function opening(node: Element): ts.JsxOpeningLikeElement {
  return ts.isJsxElement(node) ? node.openingElement : node
}

function pressable(node: Element): boolean {
  return opening(node).attributes.properties.some(
    (attribute) => ts.isJsxAttribute(attribute) && ts.isIdentifier(attribute.name) && attribute.name.text === 'onPress'
  )
}

/** "file:line Outer > Inner" for each control inside a control. */
export function nestedPresses(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TSX)
  const found: string[] = []
  const visit = (node: ts.Node, outer: Element | null): void => {
    let inside = outer
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (pressable(node)) {
        if (outer) {
          const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1
          found.push(`${path.relative(root, file)}:${line} ${opening(outer).tagName.getText()} > ${opening(node).tagName.getText()}`)
        }
        inside = node
      }
    }
    // What a prop holds is drawn where the component puts it, such as a list's rows or a row's trailing action.
    if (ts.isJsxExpression(node) && ts.isJsxAttribute(node.parent)) {
      inside = null
    }
    ts.forEachChild(node, (child) => visit(child, inside))
  }
  visit(source, null)
  return found
}

it('finds a control inside a control', () => {
  expect(nestedPresses('x.tsx', '<Pressable onPress={go}><Text>Row</Text><TextButton onPress={undo} /></Pressable>')).toEqual([
    'x.tsx:1 Pressable > TextButton'
  ])
  expect(nestedPresses('x.tsx', '<View><Pressable onPress={go} /><TextButton onPress={undo} /></View>')).toEqual([])
})

it('no screen puts a control inside another', () => {
  const files = [...tsxFiles(path.join(root, 'app')), ...tsxFiles(path.join(root, 'src'))]
  expect(files.length).toBeGreaterThan(20)
  expect(files.flatMap((file) => nestedPresses(file, readFileSync(file, 'utf8')))).toEqual([])
})
