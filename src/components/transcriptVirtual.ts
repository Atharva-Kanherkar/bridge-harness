/**
 * Which blocks of a long transcript are in the page.
 *
 * The transcript is cut into blocks of rows (`src/transcript/blocks.ts`). With
 * real layout, only the blocks that meet the viewport and an overscan around
 * it are mounted; each run of the others is one spacer as tall as they are.
 * Heights are measured per row and kept per chat, so a spacer for rows that
 * were on screen before is exactly as tall as they were, and a row never
 * measured stands in at the chat's average.
 *
 * Everything here is pure or a bounded module cache, so the planning can be
 * tested without a browser.
 */

/** A row's height plus the gap after it, by row key. Zero for a row that draws nothing. */
export type RowHeights = Map<string, number>;

/** First and last mounted block, inclusive. */
export interface WindowRange { first: number; last: number }

/** A row's height before it was ever measured, when the chat has nothing measured either. */
export const DEFAULT_ROW_EXTENT = 140;
/** The gap between rows, until the transcript's own is read. */
export const DEFAULT_ROW_GAP = 20;
/** At least this much is mounted above and below the viewport, in pixels. */
export const MIN_OVERSCAN = 600;
/** A window that needs to move grows to this many overscans each side, so the next small scroll does not move it again. */
const GROW = 1.5;
/** A mounted block stays until it is this many overscans past the viewport. */
const KEEP = 3;

const HEIGHT_CACHE_LIMIT = 32;
const heightCache = new Map<string, RowHeights>();

/**
 * The heights measured for one chat at one density. Most recently used last;
 * the least recently used chat is forgotten past the limit.
 */
export function rowHeights(key: string): RowHeights {
  let heights = heightCache.get(key);
  if (heights) heightCache.delete(key);
  else heights = new Map();
  heightCache.set(key, heights);
  if (heightCache.size > HEIGHT_CACHE_LIMIT) {
    const oldest = heightCache.keys().next();
    if (!oldest.done) heightCache.delete(oldest.value);
  }
  return heights;
}

/** The stand-in for a row never measured: the average of the rows that were, drawn rows only. */
export function estimateExtent(heights: RowHeights): number {
  let sum = 0;
  let count = 0;
  for (const value of heights.values()) {
    if (value <= 0) continue;
    sum += value;
    count += 1;
  }
  return count ? sum / count : DEFAULT_ROW_EXTENT;
}

/** How much of the column a block takes, its trailing gap included. */
export function blockExtent(rowKeys: Iterable<string>, heights: RowHeights, estimate: number): number {
  let extent = 0;
  for (const key of rowKeys) extent += heights.get(key) ?? estimate;
  return extent;
}

/** Every block's extent, rows never measured at the chat's average. */
export function blockExtents<Block>(blocks: readonly Block[], rowKeys: (block: Block) => Iterable<string>, heights: RowHeights): number[] {
  const estimate = estimateExtent(heights);
  return blocks.map(block => blockExtent(rowKeys(block), heights, estimate));
}

/**
 * The blocks that meet `[from, to)`, with block 0 starting at `origin`. Past
 * either end it clamps to the nearest block, so a viewport over the notices
 * above the rows, or past the last row, still names a block.
 */
export function blocksMeeting(extents: readonly number[], origin: number, from: number, to: number): WindowRange {
  if (!extents.length) return { first: 0, last: -1 };
  let first = -1;
  let last = -1;
  let y = origin;
  for (let index = 0; index < extents.length; index += 1) {
    if (y >= to) break;
    const end = y + extents[index]!;
    if (first < 0 && end > from) first = index;
    last = index;
    y = end;
  }
  if (first < 0) first = last < 0 ? 0 : extents.length - 1;
  if (last < first) last = first;
  return { first, last };
}

/**
 * The window for a viewport. The current window stands while it covers the
 * viewport and its overscan and holds nothing far past it; otherwise a new one
 * is cut, a little wider than needed.
 */
export function planWindow(extents: readonly number[], origin: number, scrollTop: number, viewport: number, current: WindowRange | null): WindowRange {
  const over = Math.max(MIN_OVERSCAN, viewport);
  const top = scrollTop;
  const bottom = scrollTop + viewport;
  const need = blocksMeeting(extents, origin, top - over, bottom + over);
  if (current) {
    const allow = blocksMeeting(extents, origin, top - over * KEEP, bottom + over * KEEP);
    if (current.first <= need.first && current.last >= need.last && current.first >= allow.first && current.last <= allow.last) return current;
  }
  return blocksMeeting(extents, origin, top - over * GROW, bottom + over * GROW);
}

/**
 * The window before anything is measured on screen: around the block the
 * reader was on, or the newest blocks, with room for a tall viewport.
 */
export function initialWindow(extents: readonly number[], viewport: number, around?: number): WindowRange {
  if (!extents.length) return { first: 0, last: -1 };
  const need = Math.max(MIN_OVERSCAN, viewport) * 2;
  if (around === undefined || around < 0 || around >= extents.length) {
    let first = extents.length - 1;
    let covered = extents[first]!;
    while (first > 0 && covered < need) {
      first -= 1;
      covered += extents[first]!;
    }
    return { first, last: extents.length - 1 };
  }
  let first = around;
  let last = around;
  let above = 0;
  let below = extents[around]!;
  while (first > 0 && above < need) {
    first -= 1;
    above += extents[first]!;
  }
  while (last < extents.length - 1 && below < need) {
    last += 1;
    below += extents[last]!;
  }
  return { first, last };
}

/** One piece of the drawn column: a mounted block, or a spacer for a run of blocks that are not. */
export type WindowPart = { kind: "block"; index: number } | { kind: "spacer"; from: number; to: number; height: number };

/**
 * The column, in order. A spacer stands for a run of unmounted blocks: it is
 * one child of the column where they were several, so it takes one gap where
 * they took one each, and its height is their extents less that gap. A run
 * that draws nothing at all gets no spacer.
 */
export function windowParts(count: number, mounted: (index: number) => boolean, extents: readonly number[], gap: number): WindowPart[] {
  const parts: WindowPart[] = [];
  let from = -1;
  let total = 0;
  const flush = (to: number) => {
    if (from >= 0 && total > 0) parts.push({ kind: "spacer", from, to, height: Math.max(0, total - gap) });
    from = -1;
    total = 0;
  };
  for (let index = 0; index < count; index += 1) {
    if (mounted(index)) {
      flush(index - 1);
      parts.push({ kind: "block", index });
      continue;
    }
    if (from < 0) from = index;
    total += extents[index] ?? 0;
  }
  flush(count - 1);
  return parts;
}

// Whether this page has laid out a transcript row with a real height. Until it
// has (jsdom, a pane that was hidden from the start), the transcript mounts
// every row the way it always did.
let layoutSeen = false;
// The last transcript viewport height seen, for planning a window before the
// scroller of a new chat has been measured.
let viewportSeen = 900;

export function transcriptLayoutSeen(): boolean {
  return layoutSeen;
}

export function noteTranscriptLayout(viewport: number): void {
  layoutSeen = true;
  if (viewport > 0) viewportSeen = viewport;
}

export function lastTranscriptViewport(): number {
  return viewportSeen;
}

/** Tests only: forget the page's layout and every chat's heights. */
export function resetTranscriptVirtual(): void {
  layoutSeen = false;
  viewportSeen = 900;
  heightCache.clear();
}
