import { describe, expect, it } from 'vitest'
import { diffLines, MAX_DIFF_LINES } from './diff'
import { openableLink, parseMarkdown } from './markdown'

describe('markdown', () => {
  it('reads a whole reply', () => {
    expect(
      parseMarkdown(
        [
          '# Plan',
          '',
          'Use **bold**, *lean*, ~~gone~~ and `code` at [the docs](https://example.com/a).',
          '',
          '3. three',
          '4. four',
          '   - nested',
          '',
          '> quoted',
          '',
          '```ts title="x"',
          'const a = 1',
          '',
          'done()',
          '```',
          '',
          '| a | b |',
          '| - | - |',
          '| 1 | **2** |',
          '',
          '---'
        ].join('\n')
      )
    ).toMatchSnapshot()
  })

  it('shows HTML as text and an image as its description', () => {
    expect(parseMarkdown('<script>alert(1)</script>\n\n![a cat](https://example.com/cat.png)')).toEqual([
      { kind: 'paragraph', runs: [{ text: '<script>alert(1)</script>' }] },
      { kind: 'paragraph', runs: [{ text: 'a cat', italic: true }] }
    ])
  })

  it('breaks a line at <br> and hides an HTML comment, but not in code', () => {
    expect(parseMarkdown('| step | note |\n| - | - |\n| 1 | one<br>two<br/>three |')).toEqual([
      { kind: 'table', head: [[{ text: 'step' }], [{ text: 'note' }]], rows: [[[{ text: '1' }], [{ text: 'one\ntwo\nthree' }]]] }
    ])
    expect(parseMarkdown('<!-- hidden\nfrom view -->\n\nShown <!-- not this --> here, `<br>` too')).toEqual([
      { kind: 'paragraph', runs: [{ text: 'Shown  here, ' }, { text: '<br>', code: true }, { text: ' too' }] }
    ])
  })

  it('opens web and mail links only', () => {
    expect(openableLink('https://example.com')).toBe('https://example.com')
    expect(openableLink('mailto:a@example.com')).toBe('mailto:a@example.com')
    for (const href of ['tel:123', 'bridge-companion://pair', 'file:///etc/hosts', '/relative', '', null]) {
      expect(openableLink(href)).toBeUndefined()
    }
    expect(parseMarkdown('[x](bridge-companion://pair)')).toEqual([{ kind: 'paragraph', runs: [{ text: 'x' }] }])
  })

  it('links a bare address but not a file name', () => {
    expect(parseMarkdown('see https://example.com and main.rs')).toEqual([
      {
        kind: 'paragraph',
        runs: [{ text: 'see ' }, { text: 'https://example.com', href: 'https://example.com' }, { text: ' and main.rs' }]
      }
    ])
  })

  it('survives a reply cut mid-stream', () => {
    expect(parseMarkdown('Look:\n\n```ts\nconst a =')).toEqual([
      { kind: 'paragraph', runs: [{ text: 'Look:' }] },
      { kind: 'code', language: 'ts', text: 'const a =' }
    ])
  })

  it('draws no bullet for a list item that has no words yet', () => {
    expect(parseMarkdown('Steps:\n\n- one\n- ')).toEqual([
      { kind: 'paragraph', runs: [{ text: 'Steps:' }] },
      { kind: 'list', ordered: false, start: 1, items: [[{ kind: 'paragraph', runs: [{ text: 'one' }] }]] }
    ])
    expect(parseMarkdown('Steps:\n\n- ')).toEqual([{ kind: 'paragraph', runs: [{ text: 'Steps:' }] }])
  })
})

describe('diff', () => {
  it('tints added and removed lines and drops the file headers', () => {
    const patch = 'diff --git a/x b/x\nindex 1..2\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n same\n-- old\n++ new\n'
    expect(diffLines(patch)).toEqual({
      lines: [
        { kind: 'hunk', text: '@@ -1,2 +1,2 @@' },
        { kind: 'context', text: ' same' },
        { kind: 'remove', text: '-- old' },
        { kind: 'add', text: '++ new' }
      ],
      hidden: 0
    })
  })

  it('cuts a long one and says by how much', () => {
    const { lines, hidden } = diffLines(`@@ -0,0 +1 @@\n${'+x\n'.repeat(MAX_DIFF_LINES + 9)}`)
    expect(lines).toHaveLength(MAX_DIFF_LINES)
    expect(hidden).toBe(10)
  })
})
