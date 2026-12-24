/**
 * A unified diff between two versions of a file's text.
 *
 * ACP sends an edit as the text before and the text after, often the whole
 * file. The search is bounded: past `MAX_EDITS` changed lines the whole changed
 * region is reported as replaced, so a rewritten file costs a fixed amount of
 * work rather than a render that never ends.
 */

const CONTEXT = 3;
const MAX_EDITS = 600;

/** Lines `[oldStart, oldEnd)` replaced by lines `[newStart, newEnd)`. */
interface Change { oldStart: number; oldEnd: number; newStart: number; newEnd: number }

export interface LineDiff { patch: string; additions: number; deletions: number }

function toLines(text: string): string[] {
  if (!text) return [];
  return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
}

/** Myers' shortest edit script, or undefined past the edit bound. */
function shortestScript(a: string[], b: string[]): Change[] | undefined {
  const limit = Math.min(a.length + b.length, MAX_EDITS);
  const offset = limit + 1;
  const reach = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  const cameDown = (row: Int32Array, d: number, k: number) => k === -d || (k !== d && row[offset + k - 1] < row[offset + k + 1]);
  for (let d = 0; d <= limit; d += 1) {
    trace.push(reach.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = cameDown(reach, d, k) ? reach[offset + k + 1] : reach[offset + k - 1] + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x += 1;
      reach[offset + k] = x;
      if (x >= a.length && x - k >= b.length) return walkBack(a.length, b.length, d);
    }
  }
  return undefined;

  function walkBack(endX: number, endY: number, found: number): Change[] {
    const changes: Change[] = [];
    let x = endX;
    let y = endY;
    for (let d = found; d > 0; d -= 1) {
      const row = trace[d];
      const k = x - y;
      const down = cameDown(row, d, k);
      const fromK = down ? k + 1 : k - 1;
      const fromX = row[offset + fromK];
      const fromY = fromX - fromK;
      const toX = down ? fromX : fromX + 1;
      const toY = down ? fromY + 1 : fromY;
      const next = changes[changes.length - 1];
      if (next && next.oldStart === toX && next.newStart === toY) {
        next.oldStart = fromX;
        next.newStart = fromY;
      } else {
        changes.push({ oldStart: fromX, oldEnd: toX, newStart: fromY, newEnd: toY });
      }
      x = fromX;
      y = fromY;
    }
    return changes.reverse();
  }
}

function changesBetween(before: string[], after: string[]): Change[] {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
  let oldEnd = before.length;
  let newEnd = after.length;
  while (oldEnd > head && newEnd > head && before[oldEnd - 1] === after[newEnd - 1]) { oldEnd -= 1; newEnd -= 1; }
  if (oldEnd === head && newEnd === head) return [];
  const whole = [{ oldStart: head, oldEnd, newStart: head, newEnd }];
  if (oldEnd === head || newEnd === head) return whole;
  const script = shortestScript(before.slice(head, oldEnd), after.slice(head, newEnd));
  return script?.map(change => ({
    oldStart: change.oldStart + head, oldEnd: change.oldEnd + head,
    newStart: change.newStart + head, newEnd: change.newEnd + head,
  })) ?? whole;
}

/** A hunk range: an empty side names the line before it, as `diff -u` does. */
function range(start: number, end: number): string {
  return `${end > start ? start + 1 : start},${end - start}`;
}

/** `before` is undefined for a file the edit created. Undefined when no line changed. */
export function lineDiff(path: string, before: string | undefined, after: string): LineDiff | undefined {
  const old = toLines(before ?? "");
  const now = toLines(after);
  const changes = changesBetween(old, now);
  if (!changes.length) return undefined;

  const out = [before === undefined ? "--- /dev/null" : `--- a/${path}`, `+++ b/${path}`];
  let additions = 0;
  let deletions = 0;
  for (let index = 0; index < changes.length;) {
    let last = index;
    while (last + 1 < changes.length && changes[last + 1].oldStart - changes[last].oldEnd <= CONTEXT * 2) last += 1;
    const first = changes[index];
    const lead = Math.min(CONTEXT, first.oldStart);
    const tail = Math.min(CONTEXT, old.length - changes[last].oldEnd);
    out.push(`@@ -${range(first.oldStart - lead, changes[last].oldEnd + tail)} +${range(first.newStart - lead, changes[last].newEnd + tail)} @@`);
    let shown = first.oldStart - lead;
    for (const change of changes.slice(index, last + 1)) {
      for (; shown < change.oldStart; shown += 1) out.push(` ${old[shown]}`);
      for (; shown < change.oldEnd; shown += 1) out.push(`-${old[shown]}`);
      for (let line = change.newStart; line < change.newEnd; line += 1) out.push(`+${now[line]}`);
      deletions += change.oldEnd - change.oldStart;
      additions += change.newEnd - change.newStart;
    }
    for (const end = shown + tail; shown < end; shown += 1) out.push(` ${old[shown]}`);
    index = last + 1;
  }
  return { patch: out.join("\n"), additions, deletions };
}

/** One of ACP's `diff` content blocks, read once however often its row is redrawn. */
export interface AcpFileDiff extends Partial<LineDiff> {
  path?: string;
  /** ACP leaves `oldText` out for a file the call created. */
  created: boolean;
}

const blockCache = new WeakMap<object, AcpFileDiff>();

/** The `diff` blocks of a call's newest content that has any. */
export function acpFileDiffs(data: Record<string, unknown>): AcpFileDiff[] {
  const start = data.update as { content?: unknown } | null | undefined;
  for (const blocks of [data.content, start?.content]) {
    if (!Array.isArray(blocks)) continue;
    const diffs = blocks.flatMap((block: unknown): AcpFileDiff[] => {
      if (!block || typeof block !== "object" || !("type" in block) || block.type !== "diff") return [];
      const cached = blockCache.get(block);
      if (cached) return [cached];
      const entry = block as { path?: unknown; oldText?: unknown; newText?: unknown };
      const path = typeof entry.path === "string" && entry.path.trim() ? entry.path : undefined;
      const before = typeof entry.oldText === "string" ? entry.oldText : undefined;
      const after = typeof entry.newText === "string" ? entry.newText : "";
      const read = { path, created: before === undefined, ...lineDiff(path ?? "file", before, after) };
      blockCache.set(block, read);
      return [read];
    });
    if (diffs.length) return diffs;
  }
  return [];
}
