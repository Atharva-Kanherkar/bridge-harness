import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { light } from '../../../theme/tokens'
import { htmlPage, MERMAID_URL, mermaidPage, PAGE_BASE_CSS, PAGE_CSP } from './page'

const desktop = (name: string): string => readFileSync(path.resolve(__dirname, '../../../../../src/html-render', name), 'utf8').trim()

describe('full-screen pages', () => {
  it('use the Mac page head files as they are', () => {
    expect(PAGE_CSP).toBe(desktop('page-csp.txt'))
    expect(PAGE_BASE_CSS).toBe(desktop('page-base-css.txt'))
  })

  it('load the Mermaid release the Mac bundles', () => {
    const lock = readFileSync(path.resolve(__dirname, '../../../../../bun.lock'), 'utf8')
    const installed = /"mermaid": \["mermaid@([^"]+)"/.exec(lock)?.[1]
    expect(installed).toBeDefined()
    expect(MERMAID_URL).toContain(`mermaid@${installed}/`)
  })

  it('put the policy and the theme ahead of the agent markup', () => {
    const page = htmlPage('<!doctype html><p>Hi</p>', light, 'light')
    expect(
      page.startsWith(
        '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy"'
      )
    ).toBe(true)
    expect(page).toContain(`--background:${light.background};`)
    expect(page).toContain('color-scheme:light')
    expect(page.endsWith('<p>Hi</p>')).toBe(true)
  })

  it('keep a diagram as text that cannot close its element', () => {
    const page = mermaidPage('graph TD\n A["</pre><script>x()</script>"] --> B', light, 'dark')
    expect(page).toContain('A[&quot;&lt;/pre&gt;&lt;script&gt;x()&lt;/script&gt;&quot;] --&gt; B')
    expect(page).not.toContain('<script>x()')
    expect(page).toContain('theme:"dark"')
  })
})
