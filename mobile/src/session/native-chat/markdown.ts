// Markdown as plain data the screen can draw with native text.
//
// markdown-it parses; this folds its tokens into blocks and styled runs. Raw
// HTML stays text, except a line break, which breaks the line, and a comment,
// which is hidden as a web page hides it. An image is its description and is never fetched, and
// only a web or mail link can be opened.

import MarkdownIt, { type Token } from 'markdown-it'

export type Run = {
  text: string
  bold?: true
  italic?: true
  strike?: true
  code?: true
  href?: string
}

export type Block =
  | { kind: 'paragraph'; runs: Run[] }
  | { kind: 'heading'; level: number; runs: Run[] }
  | { kind: 'code'; language: string; text: string }
  | { kind: 'list'; ordered: boolean; start: number; items: Block[][] }
  | { kind: 'quote'; blocks: Block[] }
  | { kind: 'table'; head: Run[][]; rows: Run[][][] }
  | { kind: 'rule' }

const parser = new MarkdownIt({ html: false, linkify: true, breaks: true })
// A bare file name is not a web site: `main.rs` and `README.md` end in real domains.
parser.linkify.set({ fuzzyLink: false, fuzzyEmail: false })

const OPENABLE = /^(https?:|mailto:)/i

/** The address if tapping it may leave the app, else undefined. */
export function openableLink(href: string | null | undefined): string | undefined {
  return href && OPENABLE.test(href) ? href : undefined
}

type Style = Omit<Run, 'text'>

function sameStyle(left: Style, right: Style): boolean {
  return (
    left.bold === right.bold &&
    left.italic === right.italic &&
    left.strike === right.strike &&
    left.code === right.code &&
    left.href === right.href
  )
}

function inline(token: Token | undefined): Run[] {
  const runs: Run[] = []
  const open: { tag: string; style: Style }[] = []
  const push = (text: string, extra: Style = {}): void => {
    if (!text) {
      return
    }
    const style = Object.assign({}, ...open.map((entry) => entry.style), extra) as Style
    const last = runs.at(-1)
    if (last && sameStyle(last, style)) {
      last.text += text
    } else {
      runs.push({ ...style, text })
    }
  }
  for (const child of token?.children ?? []) {
    switch (child.type) {
      case 'text':
        push(child.content)
        break
      case 'code_inline':
        push(child.content, { code: true })
        break
      case 'softbreak':
      case 'hardbreak':
        push('\n')
        break
      case 'image':
        push(child.content || 'image', { italic: true })
        break
      case 'strong_open':
        open.push({ tag: 'strong', style: { bold: true } })
        break
      case 'em_open':
        open.push({ tag: 'em', style: { italic: true } })
        break
      case 's_open':
        open.push({ tag: 's', style: { strike: true } })
        break
      case 'link_open': {
        const href = openableLink(child.attrGet('href'))
        open.push({ tag: 'link', style: href ? { href } : {} })
        break
      }
      case 'strong_close':
      case 'em_close':
      case 's_close':
      case 'link_close':
        open.pop()
        break
      default:
        push(child.content)
    }
  }
  return runs.flatMap((run) => {
    if (run.code) {
      return [run]
    }
    const text = run.text.replace(HTML_COMMENT, '').replace(HTML_BREAK, '\n')
    return text ? [{ ...run, text }] : []
  })
}

const HTML_COMMENT = /<!--[\s\S]*?-->/g
const HTML_BREAK = /<br\s*\/?>/gi

/** Reads tokens from `at` until `close`, which it steps over. */
function blocksUntil(tokens: readonly Token[], cursor: { at: number }, close: string | null): Block[] {
  const blocks: Block[] = []
  while (cursor.at < tokens.length) {
    const token = tokens[cursor.at++]
    if (!token || token.type === close) {
      break
    }
    switch (token.type) {
      case 'paragraph_open': {
        const runs = inline(tokens[cursor.at])
        if (runs.some((run) => run.text.trim() !== '')) {
          blocks.push({ kind: 'paragraph', runs })
        }
        cursor.at += 2
        break
      }
      case 'heading_open':
        blocks.push({ kind: 'heading', level: Number(token.tag.slice(1)), runs: inline(tokens[cursor.at]) })
        cursor.at += 2
        break
      case 'fence':
      case 'code_block':
        blocks.push({
          kind: 'code',
          language: token.info.trim().split(/\s+/)[0] ?? '',
          text: token.content.replace(/\n$/, '')
        })
        break
      case 'bullet_list_open':
      case 'ordered_list_open': {
        const ordered = token.type === 'ordered_list_open'
        const items: Block[][] = []
        while (tokens[cursor.at]?.type === 'list_item_open') {
          cursor.at++
          const item = blocksUntil(tokens, cursor, 'list_item_close')
          // A reply cut after "- " has a bullet with nothing in it yet.
          if (item.some(hasContent)) {
            items.push(item)
          }
        }
        cursor.at++
        if (items.length > 0) {
          blocks.push({ kind: 'list', ordered, start: Number(token.attrGet('start') ?? 1), items })
        }
        break
      }
      case 'blockquote_open':
        blocks.push({ kind: 'quote', blocks: blocksUntil(tokens, cursor, 'blockquote_close') })
        break
      case 'table_open':
        blocks.push(table(tokens, cursor))
        break
      case 'hr':
        blocks.push({ kind: 'rule' })
        break
      default:
        if (token.content) {
          blocks.push({ kind: 'paragraph', runs: [{ text: token.content }] })
        }
    }
  }
  return blocks
}

function hasContent(block: Block): boolean {
  switch (block.kind) {
    case 'paragraph':
    case 'heading':
      return block.runs.some((run) => run.text.trim() !== '')
    case 'list':
      return block.items.length > 0
    case 'quote':
      return block.blocks.some(hasContent)
    default:
      return true
  }
}

function table(tokens: readonly Token[], cursor: { at: number }): Block {
  const rows: Run[][][] = []
  let headRows = 0
  while (cursor.at < tokens.length) {
    const token = tokens[cursor.at++]
    if (!token || token.type === 'table_close') {
      break
    }
    if (token.type === 'tr_open') {
      rows.push([])
    } else if (token.type === 'th_open' || token.type === 'td_open') {
      rows.at(-1)?.push(inline(tokens[cursor.at]))
    } else if (token.type === 'thead_close') {
      headRows = rows.length
    }
  }
  return { kind: 'table', head: rows.slice(0, headRows)[0] ?? [], rows: rows.slice(headRows) }
}

export function parseMarkdown(text: string): Block[] {
  return blocksUntil(parser.parse(text, {}), { at: 0 }, null)
}
