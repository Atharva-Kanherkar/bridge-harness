import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ROW_EXTENT,
  MIN_OVERSCAN,
  blockExtent,
  blockExtents,
  blocksMeeting,
  estimateExtent,
  initialWindow,
  lastTranscriptViewport,
  noteTranscriptLayout,
  planWindow,
  resetTranscriptVirtual,
  rowHeights,
  transcriptLayoutSeen,
  windowParts,
} from "./transcriptVirtual";

afterEach(() => resetTranscriptVirtual());

/** `count` blocks of `size` pixels each, block 0 starting at 0. */
const even = (count: number, size: number) => Array.from({ length: count }, () => size);

describe("row heights", () => {
  it("averages the rows that drew as the stand-in for a row never measured", () => {
    const heights = rowHeights("chat:comfortable");
    expect(estimateExtent(heights)).toBe(DEFAULT_ROW_EXTENT);
    heights.set("a", 100);
    heights.set("b", 200);
    heights.set("absorbed", 0);
    expect(estimateExtent(heights)).toBe(150);
  });

  it("adds a block's rows, measured or not", () => {
    const heights = new Map([["a", 100], ["b", 0]]);
    expect(blockExtent(["a", "b", "c"], heights, 50)).toBe(150);
    expect(blockExtents([["a"], ["b", "c"]], keys => keys, heights)).toEqual([100, 100]);
  });

  it("keeps one map per chat and density, and forgets the least recent past the limit", () => {
    const first = rowHeights("first:comfortable");
    first.set("a", 1);
    expect(rowHeights("first:comfortable")).toBe(first);
    expect(rowHeights("first:compact")).not.toBe(first);
    for (let index = 0; index < 40; index += 1) rowHeights(`other-${index}:comfortable`);
    expect(rowHeights("first:comfortable").size).toBe(0);
  });
});

describe("blocksMeeting", () => {
  it("names the blocks that meet a span", () => {
    expect(blocksMeeting(even(10, 100), 0, 250, 450)).toEqual({ first: 2, last: 4 });
  });

  it("counts a block that only touches the span's top as outside it", () => {
    expect(blocksMeeting(even(10, 100), 0, 300, 450)).toEqual({ first: 3, last: 4 });
  });

  it("clamps to the nearest block past either end", () => {
    expect(blocksMeeting(even(4, 100), 0, 900, 1200)).toEqual({ first: 3, last: 3 });
    expect(blocksMeeting(even(4, 100), 500, 0, 300)).toEqual({ first: 0, last: 0 });
  });

  it("names nothing in an empty transcript", () => {
    expect(blocksMeeting([], 0, 0, 100)).toEqual({ first: 0, last: -1 });
  });
});

describe("planWindow", () => {
  const extents = even(100, 500);

  it("covers the viewport and an overscan each side", () => {
    const window = planWindow(extents, 0, 20_000, 800, null);
    const over = Math.max(MIN_OVERSCAN, 800);
    expect(window.first * 500).toBeLessThanOrEqual(20_000 - over);
    expect((window.last + 1) * 500).toBeGreaterThanOrEqual(20_000 + 800 + over);
    // Bounded: a few screens, not the chat.
    expect(window.last - window.first + 1).toBeLessThan(20);
  });

  it("keeps the current window while it still covers a small scroll", () => {
    const current = planWindow(extents, 0, 20_000, 800, null);
    expect(planWindow(extents, 0, 20_300, 800, current)).toBe(current);
    expect(planWindow(extents, 0, 19_700, 800, current)).toBe(current);
  });

  it("cuts a new window once the viewport leaves the old one", () => {
    const current = planWindow(extents, 0, 20_000, 800, null);
    const moved = planWindow(extents, 0, 40_000, 800, current);
    expect(moved).not.toBe(current);
    expect(moved.first * 500).toBeLessThanOrEqual(40_000);
    expect((moved.last + 1) * 500).toBeGreaterThanOrEqual(40_800);
  });

  it("drops a window that holds blocks far past the viewport", () => {
    const wide = { first: 0, last: 99 };
    const next = planWindow(extents, 0, 20_000, 800, wide);
    expect(next.first).toBeGreaterThan(0);
    expect(next.last).toBeLessThan(99);
  });

  it("reaches the last block at the bottom", () => {
    const bottom = extents.length * 500 - 800;
    expect(planWindow(extents, 0, bottom, 800, null).last).toBe(99);
  });

  it("reads block positions from where block 0 starts", () => {
    const window = planWindow(even(10, 100), 2_000, 0, 600, null);
    expect(window.first).toBe(0);
  });
});

describe("initialWindow", () => {
  it("opens on the newest blocks with room for a tall viewport", () => {
    const window = initialWindow(even(50, 400), 900);
    expect(window.last).toBe(49);
    expect((window.last - window.first + 1) * 400).toBeGreaterThanOrEqual(1_800);
    expect(window.first).toBeGreaterThan(30);
  });

  it("opens around the block the reader was on", () => {
    const window = initialWindow(even(50, 400), 900, 20);
    expect(window.first).toBeLessThan(20);
    expect(window.last).toBeGreaterThan(20);
    expect(window.last).toBeLessThan(49);
  });

  it("mounts a short chat whole", () => {
    expect(initialWindow(even(2, 100), 900)).toEqual({ first: 0, last: 1 });
  });
});

describe("windowParts", () => {
  it("draws mounted blocks and one spacer for each run of the others, less one gap", () => {
    const parts = windowParts(6, index => index === 2 || index === 3, [120, 120, 240, 120, 360, 120], 20);
    expect(parts).toEqual([
      { kind: "spacer", from: 0, to: 1, height: 220 },
      { kind: "block", index: 2 },
      { kind: "block", index: 3 },
      { kind: "spacer", from: 4, to: 5, height: 460 },
    ]);
  });

  it("draws no spacer for a run of rows that draw nothing", () => {
    expect(windowParts(3, index => index === 1, [0, 120, 0], 20)).toEqual([{ kind: "block", index: 1 }]);
  });

  it("draws every block when every block is mounted", () => {
    expect(windowParts(3, () => true, [1, 2, 3], 20).map(part => part.kind)).toEqual(["block", "block", "block"]);
  });
});

describe("page layout", () => {
  it("remembers that the page has real layout and its last viewport", () => {
    expect(transcriptLayoutSeen()).toBe(false);
    noteTranscriptLayout(700);
    expect(transcriptLayoutSeen()).toBe(true);
    expect(lastTranscriptViewport()).toBe(700);
    noteTranscriptLayout(0);
    expect(lastTranscriptViewport()).toBe(700);
  });
});
