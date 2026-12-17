// A unified diff as lines to tint. A long one is cut: a phone shows the
// change, the Mac shows the file.

export type DiffLine = { kind: 'add' | 'remove' | 'hunk' | 'context'; text: string }

export const MAX_DIFF_LINES = 400

const META = /^(diff --git |index |similarity index |old mode |new mode |new file mode |deleted file mode |rename |\\ No newline)/

export function diffLines(patch: string): { lines: DiffLine[]; hidden: number } {
  const lines: DiffLine[] = []
  let inHunk = false
  for (const text of patch.replace(/\n$/, '').split('\n')) {
    if (text.startsWith('@@')) {
      inHunk = true
      lines.push({ kind: 'hunk', text })
    } else if (META.test(text)) {
      inHunk = text.startsWith('\\') && inHunk
    } else if (!inHunk && (text.startsWith('+++ ') || text.startsWith('--- '))) {
      // The file names are on the row above.
    } else if (text.startsWith('+')) {
      lines.push({ kind: 'add', text })
    } else if (text.startsWith('-')) {
      lines.push({ kind: 'remove', text })
    } else {
      lines.push({ kind: 'context', text })
    }
  }
  return { lines: lines.slice(0, MAX_DIFF_LINES), hidden: Math.max(0, lines.length - MAX_DIFF_LINES) }
}
