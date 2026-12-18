import { sameItem, sameItems, type Rendered } from "../conversation";

export function sameRendered(left: Rendered, right: Rendered): boolean {
  if (left.kind === "item") return right.kind === "item" && sameItem(left.item, right.item);
  return right.kind !== "item" && left.kind === right.kind && sameItems(left.items, right.items);
}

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

export const ROWS_PER_BLOCK = 40;

export type TranscriptBlock<Row> = { key: string; rows: Row[] };

export function transcriptBlocks<Row>(rows: readonly Row[], keyOf: (row: Row) => string, held: ReadonlyMap<string, string>): { blocks: TranscriptBlock<Row>[]; placed: Map<string, string> } {
  const blocks: TranscriptBlock<Row>[] = [];
  const placed = new Map<string, string>();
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

export function keepStableBlocks<Row>(held: { current: Map<string, TranscriptBlock<Row>> }, next: TranscriptBlock<Row>[]): TranscriptBlock<Row>[] {
  return keepStable(held, next, block => block.key, (old, block) => old.rows.length === block.rows.length && old.rows.every((row, index) => row === block.rows[index]));
}
