import { describe, expect, it } from "vitest";
import { addTab, appendToLastLeaf, autoSplitDirection, closeLeaf, closeLeaves, emptyLayout, insertSplit, leafDepth, leafIds, reorderTab, resizeNode, restoreLayout, type TerminalLayout } from "./layout";

describe("Orca split-tree actions", () => {
  it("nests splits and collapses redundant parents after close", () => {
    let layout = addTab(emptyLayout(), "a", "Shell");
    layout = insertSplit(layout, "a", "b", "horizontal");
    layout = insertSplit(layout, "b", "c", "vertical");
    expect(layout.tabs[0].root).toMatchObject({ type: "split", direction: "horizontal", second: { type: "split", direction: "vertical" } });
    layout = closeLeaf(layout, "b");
    expect(leafIds(layout.tabs[0].root)).toEqual(["a", "c"]);
    layout = closeLeaf(layout, "c");
    expect(layout.tabs[0].root).toEqual({ type: "leaf", leafId: "a" });
    expect(layout.activeLeafId).toBe("a");
    expect(closeLeaf(layout, "a").tabs).toEqual([]);
  });
  it("moves existing leaves across tabs without changing identities", () => {
    let layout = addTab(addTab(emptyLayout(), "a", "A"), "b", "B");
    layout = insertSplit(layout, "a", "c", "vertical");
    layout = insertSplit(layout, "b", "a", "horizontal", true);
    expect(layout.tabs.flatMap(t => leafIds(t.root))).toEqual(["c", "a", "b"]);
    const detached = addTab(closeLeaf(layout, "a"), "a", "A");
    expect(new Set(detached.tabs.map(t => t.id)).size).toBe(3);
    expect(detached.tabs.flatMap(t => leafIds(t.root)).sort()).toEqual(["a", "b", "c"]);
  });
  it("repairs corrupt, duplicate and missing references without losing valid terminals", () => {
    const layout = restoreLayout({ version: 1, activeLeafId: "gone", tabs: [{ id: "t", root: { type: "split", direction: "horizontal", ratio: 99, first: { type: "leaf", leafId: "a" }, second: { type: "leaf", leafId: "a" } } }, { id: "t", root: { type: "leaf", leafId: "b" } }] }, [{ terminalId: "a", title: "A" }, { terminalId: "b", title: "B" }]);
    expect(layout.tabs.flatMap(t => leafIds(t.root))).toEqual(["a", "b"]);
    expect(layout.activeLeafId).toBe("a");
    expect(layout.expandedLeafId).toBeNull();
  });
  it("retains nested ratios and clamps unusable dimensions", () => {
    const layout = insertSplit(addTab(emptyLayout(), "a", "A"), "a", "b", "vertical");
    expect(resizeNode(layout.tabs[0].root, "", 3)).toMatchObject({ ratio: .9 });
    const resized = { ...layout, tabs: [{ ...layout.tabs[0], root: resizeNode(layout.tabs[0].root, "", .35) }] };
    expect(restoreLayout(resized, [{ terminalId: "a", title: "A" }, { terminalId: "b", title: "B" }])).toEqual(resized);
  });
});

describe("auto placement helpers", () => {
  it("alternates split direction by leaf depth and defaults unknown leaves to horizontal", () => {
    let layout = addTab(emptyLayout(), "a", "A");
    expect(autoSplitDirection(layout.tabs[0].root, "a")).toBe("horizontal");
    layout = insertSplit(layout, "a", "b", "horizontal");
    expect(leafDepth(layout.tabs[0].root, "b")).toBe(1);
    expect(autoSplitDirection(layout.tabs[0].root, "b")).toBe("vertical");
    layout = insertSplit(layout, "b", "c", "vertical");
    expect(autoSplitDirection(layout.tabs[0].root, "c")).toBe("horizontal");
    expect(autoSplitDirection(layout.tabs[0].root, "missing")).toBe("horizontal");
  });
  it("appends to the last leaf of the active tab, moving leaves out of other tabs", () => {
    let layout = insertSplit(addTab(emptyLayout(), "a", "A"), "a", "b", "vertical");
    layout = appendToLastLeaf(layout, "c", "C");
    expect(leafIds(layout.tabs[0].root)).toEqual(["a", "b", "c"]);
    expect(layout.tabs[0].root).toMatchObject({ second: { type: "split", direction: "horizontal" } });
    expect(layout.activeLeafId).toBe("c");
    layout = appendToLastLeaf(layout, "a", "A");
    expect(leafIds(layout.tabs[0].root)).toEqual(["b", "c", "a"]);
    const two = addTab(layout, "d", "D");
    const merged = appendToLastLeaf({ ...two, activeTabId: layout.tabs[0].id }, "d", "D");
    expect(merged.tabs).toHaveLength(1);
    expect(leafIds(merged.tabs[0].root)).toEqual(["b", "c", "a", "d"]);
  });
  it("opens a tab when there is nothing to append to and ignores a lone leaf dropped on itself", () => {
    expect(appendToLastLeaf(emptyLayout(), "a", "A").tabs).toHaveLength(1);
    const single = addTab(emptyLayout(), "a", "A");
    expect(appendToLastLeaf(single, "a", "A")).toEqual(single);
  });
});

describe("tab strip helpers", () => {
  const strip = (...ids: string[]): TerminalLayout => ids.reduce((layout, id) => addTab(layout, id, id), emptyLayout());
  const order = (layout: TerminalLayout) => layout.tabs.map(tab => leafIds(tab.root)[0]);
  const tabOf = (layout: TerminalLayout, leaf: string) => layout.tabs.find(tab => leafIds(tab.root).includes(leaf))!.id;

  it("reorders a tab before or after its target", () => {
    const layout = strip("a", "b", "c", "d");
    expect(order(reorderTab(layout, tabOf(layout, "a"), tabOf(layout, "c"), false))).toEqual(["b", "a", "c", "d"]);
    expect(order(reorderTab(layout, tabOf(layout, "a"), tabOf(layout, "c"), true))).toEqual(["b", "c", "a", "d"]);
    expect(order(reorderTab(layout, tabOf(layout, "d"), tabOf(layout, "a"), false))).toEqual(["d", "a", "b", "c"]);
    expect(order(reorderTab(layout, tabOf(layout, "d"), tabOf(layout, "a"), true))).toEqual(["a", "d", "b", "c"]);
    expect(order(reorderTab(layout, tabOf(layout, "b"), tabOf(layout, "d"), true))).toEqual(["a", "c", "d", "b"]);
  });

  it("keeps the layout for self drops and unknown tabs", () => {
    const layout = strip("a", "b");
    expect(reorderTab(layout, tabOf(layout, "a"), tabOf(layout, "a"), true)).toBe(layout);
    expect(reorderTab(layout, "missing", tabOf(layout, "a"), true)).toBe(layout);
    expect(reorderTab(layout, tabOf(layout, "a"), "missing", true)).toBe(layout);
  });

  it("hands focus to the right neighbour when the active tab closes", () => {
    let layout = strip("a", "b", "c");
    layout = { ...layout, activeTabId: tabOf(layout, "b"), activeLeafId: "b" };
    const closed = closeLeaves(layout, ["b"]);
    expect(order(closed)).toEqual(["a", "c"]);
    expect(closed.activeTabId).toBe(tabOf(layout, "c"));
    expect(closed.activeLeafId).toBe("c");
  });

  it("picks the right neighbour, not the last tab, from the middle of the strip", () => {
    let layout = strip("a", "b", "c", "d");
    layout = { ...layout, activeTabId: tabOf(layout, "b"), activeLeafId: "b" };
    const closed = closeLeaves(layout, ["b"]);
    expect(closed.activeTabId).toBe(tabOf(layout, "c"));
    expect(closed.activeLeafId).toBe("c");
  });

  it("falls back to the left neighbour when the closed tab was last", () => {
    const layout = strip("a", "b", "c");
    const closed = closeLeaves(layout, ["c"]);
    expect(closed.activeTabId).toBe(tabOf(layout, "b"));
    expect(closed.activeLeafId).toBe("b");
  });

  it("counts only surviving tabs on the left when several close", () => {
    let layout = strip("a", "b", "c", "d", "e");
    layout = { ...layout, activeTabId: tabOf(layout, "c"), activeLeafId: "c" };
    const closed = closeLeaves(layout, ["a", "c", "d"]);
    expect(order(closed)).toEqual(["b", "e"]);
    expect(closed.activeTabId).toBe(tabOf(layout, "e"));
  });

  it("keeps the active tab when only other tabs close and clears a closed maximize", () => {
    let layout = strip("a", "b");
    layout = insertSplit(layout, "b", "b2", "horizontal");
    layout = { ...layout, expandedLeafId: "b2" };
    const closed = closeLeaves(layout, ["a", "b2"]);
    expect(order(closed)).toEqual(["b"]);
    expect(closed.activeTabId).toBe(layout.activeTabId);
    expect(closed.expandedLeafId).toBeNull();
  });

  it("empties the layout when every pane closes", () => {
    const closed = closeLeaves(strip("a", "b"), ["a", "b"]);
    expect(closed.tabs).toEqual([]);
    expect(closed.activeTabId).toBeNull();
    expect(closed.activeLeafId).toBeNull();
  });

  it("clears a maximized pane on the tab that takes over", () => {
    let layout = strip("a", "b");
    layout = insertSplit(layout, "a", "a2", "horizontal");
    layout = { ...layout, activeTabId: tabOf(layout, "b"), activeLeafId: "b", expandedLeafId: "b" };
    const closed = closeLeaves(layout, ["b"]);
    expect(closed.activeTabId).toBe(tabOf(layout, "a"));
    expect(closed.activeLeafId).toBe("a");
    expect(closed.expandedLeafId).toBeNull();
  });
});
