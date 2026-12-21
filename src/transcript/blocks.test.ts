import { describe, expect, it } from "vitest";
import { keepStable, keepStableBlocks, ROWS_PER_BLOCK, transcriptBlocks, type TranscriptBlock } from "./blocks";

type Row = { key: string; text: string };
const rows = (from: number, to: number): Row[] => Array.from({ length: to - from }, (_, index) => ({ key: `r${from + index}`, text: `row ${from + index}` }));
const keyOf = (row: Row) => row.key;
const shape = (blocks: TranscriptBlock<Row>[]) => blocks.map(block => [block.key, block.rows.length]);

describe("transcriptBlocks", () => {
  it("fills a block before it starts the next, keyed by its first row", () => {
    const { blocks } = transcriptBlocks(rows(0, ROWS_PER_BLOCK * 2 + 5), keyOf, new Map());
    expect(shape(blocks)).toEqual([["rows-r0", ROWS_PER_BLOCK], [`rows-r${ROWS_PER_BLOCK}`, ROWS_PER_BLOCK], [`rows-r${ROWS_PER_BLOCK * 2}`, 5]]);
  });

  it("adds a new row to the last block while it has room", () => {
    const first = transcriptBlocks(rows(0, 10), keyOf, new Map());
    const next = transcriptBlocks(rows(0, 11), keyOf, first.placed);
    expect(shape(next.blocks)).toEqual([["rows-r0", 11]]);
  });

  it("keeps every row in its block when a page of history lands above", () => {
    const first = transcriptBlocks(rows(100, 150), keyOf, new Map());
    const next = transcriptBlocks(rows(0, 150), keyOf, first.placed);
    for (const [key, block] of first.placed) expect(next.placed.get(key)).toBe(block);
    // The page above gets blocks of its own; it never joins the ones below.
    const below = next.blocks.findIndex(block => block.key === "rows-r100");
    expect(below).toBeGreaterThan(0);
    expect(next.blocks[below - 1]?.rows.at(-1)?.key).toBe("r99");
    expect(next.blocks.flatMap(block => block.rows)).toEqual(rows(0, 150));
  });

  it("gives a block that comes back after another one a key of its own", () => {
    const held = new Map([["a", "rows-a"], ["b", "rows-b"], ["c", "rows-a"]]);
    const { blocks } = transcriptBlocks([{ key: "a", text: "" }, { key: "b", text: "" }, { key: "c", text: "" }], keyOf, held);
    expect(blocks.map(block => block.key)).toEqual(["rows-a", "rows-b", "rows-c"]);
    expect(new Set(blocks.map(block => block.key)).size).toBe(blocks.length);
  });
});

describe("keepStable", () => {
  it("keeps last render's object where the value says the same, by key", () => {
    const held = { current: new Map<string, Row>() };
    const same = (left: Row, right: Row) => left.text === right.text;
    const first = keepStable(held, rows(0, 3), keyOf, same);
    const next = keepStable(held, [...rows(0, 2), { key: "r2", text: "changed" }], keyOf, same);
    expect(next[0]).toBe(first[0]);
    expect(next[1]).toBe(first[1]);
    expect(next[2]).not.toBe(first[2]);
    expect(next[2].text).toBe("changed");
  });

  it("forgets a key that left", () => {
    const held = { current: new Map<string, Row>() };
    keepStable(held, rows(0, 3), keyOf, () => true);
    keepStable(held, rows(1, 3), keyOf, () => true);
    expect([...held.current.keys()]).toEqual(["r1", "r2"]);
  });
});

describe("keepStableBlocks", () => {
  it("keeps a block whose rows are the same objects and replaces the one that changed", () => {
    const all = rows(0, ROWS_PER_BLOCK + 3);
    const held = { current: new Map<string, TranscriptBlock<Row>>() };
    const first = keepStableBlocks(held, transcriptBlocks(all, keyOf, new Map()).blocks);
    const live = [...all.slice(0, -1), { ...all.at(-1)!, text: "streaming" }];
    const next = keepStableBlocks(held, transcriptBlocks(live, keyOf, new Map()).blocks);
    expect(next[0]).toBe(first[0]);
    expect(next[1]).not.toBe(first[1]);
  });
});
