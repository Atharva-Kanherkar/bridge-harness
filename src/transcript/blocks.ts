import { sameItem, sameItems, type Rendered } from "../conversation";

/**
 * Identity caches and block cutting for the transcript. A live frame hands the
 * transcript fresh objects for every row; these keep last render's objects
 * wherever nothing changed, so `memo` can skip the rows (and whole blocks of
 * rows) a frame did not touch.
 */

/** Whether two renders of a row say the same thing. */
export function sameRendered(left: Rendered, right: Rendered): boolean {
  if (left.kind === "item") return right.kind === "item" && sameItem(left.item, right.item);
  return right.kind !== "item" && left.kind === right.kind && sameItems(left.items, right.items);
}

/**
 * `next`, with last render's object in place of each value that is the same,
 * by key. `held` is replaced with this render's values, so a key that left is
 * forgotten.
 */
export function keepStable<T>(held: { current: Map<string, T> }, next: readonly T[], keyOf: (value: T) => string, same: (old: T, value: T) => boolean): T[] {
  const previous = held.current;
  const kept = new Map<string, T>();
  const out = next.map(value => {
    const key = keyOf(value);
    const old = previous.get(key);
    const view = old !== undefined && same(old, value) ? old : value;
    kept.set(key, view);
    return view;
  });
  held.current = kept;
  return out;
}

/**
 * Rows per block: small enough that redrawing the live one is cheap, and that
 * the transcript's window, which mounts whole blocks, holds little more than
 * the screen.
 */
export const ROWS_PER_BLOCK = 16;

export type TranscriptBlock<Row> = { key: string; rows: Row[] };

/**
 * The rows cut into blocks, in order. A row stays in the block it was first
 * drawn in (`held`, row key to block key), so it is never remounted as rows
 * arrive below or a page of history lands above; nothing positional (an index
 * or a turn number, which an earlier page renumbers) decides it. A new row
 * joins the block before it while that block has room, else starts one keyed
 * by its own row.
 */
export function transcriptBlocks<Row>(rows: readonly Row[], keyOf: (row: Row) => string, held: ReadonlyMap<string, string>): { blocks: TranscriptBlock<Row>[]; placed: Map<string, string> } {
  const blocks: TranscriptBlock<Row>[] = [];
  const placed = new Map<string, string>();
  // A block that comes back after another one cannot reuse its key: two
  // siblings would share it. Its later rows go on under a new one.
  const renamed = new Map<string, string>();
  const opened = new Set<string>();
  let current: TranscriptBlock<Row> | undefined;
  for (const row of rows) {
    const rowKey = keyOf(row);
    let key = held.get(rowKey) ?? (current && current.rows.length < ROWS_PER_BLOCK ? current.key : `rows-${rowKey}`);
    key = renamed.get(key) ?? key;
    if (current?.key !== key) {
      if (opened.has(key)) {
        renamed.set(key, `rows-${rowKey}`);
        key = `rows-${rowKey}`;
      }
      opened.add(key);
      current = { key, rows: [] };
      blocks.push(current);
    }
    current.rows.push(row);
    placed.set(rowKey, key);
  }
  return { blocks, placed };
}

/** Last render's block wherever it holds the very same row objects. */
export function keepStableBlocks<Row>(held: { current: Map<string, TranscriptBlock<Row>> }, next: TranscriptBlock<Row>[]): TranscriptBlock<Row>[] {
  return keepStable(held, next, block => block.key, (old, block) => old.rows.length === block.rows.length && old.rows.every((row, index) => row === block.rows[index]));
}
