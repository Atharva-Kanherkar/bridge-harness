// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PatchView } from "./DiffView";
import * as highlight from "./highlight";

const PATCH = "@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;";

describe("PatchView", () => {
  let container: HTMLDivElement;
  let root: Root;
  let pending: Array<(rows: highlight.DiffRow[]) => void>;

  beforeEach(() => {
    vi.useFakeTimers();
    pending = [];
    vi.spyOn(highlight, "colorizePatch").mockImplementation(() => new Promise(resolve => { pending.push(resolve); }));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const startColorization = () => act(() => { vi.advanceTimersByTime(highlight.COLORIZE_DEBOUNCE_MS); });
  const coloredRows = (patch: string) => highlight.highlightPatch(patch, "a.ts").map(row => ({
    ...row,
    html: row.html.replace("const", '<span class="stx-keyword">const</span>'),
  }));

  it("lays out rows, kinds and the gutter on first render, before any colour arrives", () => {
    const patch = `${PATCH}\n+<script>&</script>`;
    act(() => { root.render(<PatchView patch={patch} path="a.ts" />); });
    // `.stx` is a column now — a scrolling rows area above an optional fold
    // bar — so the rows sit one level deeper than they used to.
    const rows = container.querySelectorAll(".stx > div > div > div");
    expect(rows.length).toBeGreaterThan(0);
    expect(container.textContent).toContain("const a = 1;");
    expect(container.textContent).toContain("const a = 2;");
    expect(container.innerHTML).not.toContain("stx-keyword");
    expect(container.innerHTML).toContain("&lt;script&gt;&amp;&lt;/script&gt;");
    expect(container.querySelector("script")).toBeNull();
    expect(highlight.colorizePatch).not.toHaveBeenCalled();
  });

  it("gives an add and a del row a coloured run edge", async () => {
    // C18. An 8–10% body tint has no boundary against surrounding context, so
    // a short run inside a long file was near-invisible; the edge is the cue.
    await act(async () => { root.render(<PatchView patch={PATCH} path="src/a.ts" />); });
    const rowFor = (marker: string) => [...container.querySelectorAll("div.group\\/hunk")]
      .find(node => node.textContent?.includes(marker));
    const edge = (node: Element | undefined) =>
      node?.querySelector('span[aria-hidden].absolute')?.className ?? "";
    expect(edge(rowFor("const a = 2;"))).toContain("bg-success");
    expect(edge(rowFor("const a = 1;"))).toContain("bg-destructive");
    // Context rows have no run to bound.
    expect(edge(rowFor("@@"))).toBe("");
  });

  it("shows one line number per row", () => {
    const patch = ["@@ -1,3 +1,3 @@", " keep", "-const a = 1;", "+const a = 2;"].join("\n");
    act(() => { root.render(<PatchView patch={patch} path="a.ts" />); });
    const numbers = (marker: string) => {
      const row = [...container.querySelectorAll("div.group\\/hunk")].find(node => node.textContent?.includes(marker))!;
      return [...row.querySelectorAll("span.sticky span")].filter(node => node.className.includes("tabular-nums"));
    };
    expect(numbers("keep")).toHaveLength(1);
    expect(numbers("keep")[0].textContent).toBe("1");
    expect(numbers("const a = 1;")).toHaveLength(1);
    expect(numbers("const a = 1;")[0].textContent).toBe("2");
    expect(numbers("const a = 2;")).toHaveLength(1);
    expect(numbers("const a = 2;")[0].textContent).toBe("2");
  });

  it("upgrades bodies to .stx-* coloured spans once colorization resolves", async () => {
    act(() => { root.render(<PatchView patch={PATCH} path="a.ts" />); });
    startColorization();
    expect(highlight.colorizePatch).toHaveBeenCalledTimes(1);
    expect(highlight.colorizePatch).toHaveBeenCalledWith(PATCH, "a.ts");
    expect(container.querySelector(".stx-keyword")).toBeNull();
    await act(async () => { pending[0](coloredRows(PATCH)); });
    expect(container.querySelector(".stx-keyword")?.textContent).toBe("const");
    expect(container.textContent).toContain("const a = 2;");
  });

  it("resets to plain text immediately on a new patch, instead of keeping the previous one's colour", async () => {
    act(() => { root.render(<PatchView patch={PATCH} path="a.ts" />); });
    startColorization();
    await act(async () => { pending[0](coloredRows(PATCH)); });
    expect(container.innerHTML).toContain("stx-keyword");

    const NEXT_PATCH = "@@ -1 +1 @@\n-const b = 1;\n+const b = 2;";
    act(() => { root.render(<PatchView patch={NEXT_PATCH} path="a.ts" />); });
    expect(container.innerHTML).not.toContain("stx-keyword");
    expect(container.textContent).toContain("const b = 2;");
  });

  it("ignores an old completion after the replacement patch has been coloured", async () => {
    act(() => { root.render(<PatchView patch={PATCH} path="a.ts" />); });
    startColorization();
    const next = "@@ -1 +1 @@\n-const b = 1;\n+const b = 2;";
    act(() => { root.render(<PatchView patch={next} path="a.ts" />); });
    startColorization();
    await act(async () => { pending[1](coloredRows(next)); });
    expect(container.innerHTML).toContain("stx-keyword");
    expect(container.textContent).toContain("const b = 2;");

    await act(async () => { pending[0](coloredRows(PATCH)); });
    expect(container.innerHTML).toContain("stx-keyword");
    expect(container.textContent).toContain("const b = 2;");
    expect(container.textContent).not.toContain("const a = 2;");
  });

  it("keeps escaped rows when colorization settles with a plain fallback", async () => {
    const patch = "@@ -1 +1 @@\n+<script>&</script>";
    act(() => { root.render(<PatchView patch={patch} path="a.ts" />); });
    startColorization();
    await act(async () => { pending[0](highlight.highlightPatch(patch, "a.ts")); });
    expect(container.innerHTML).toContain("&lt;script&gt;&amp;&lt;/script&gt;");
    expect(container.textContent).toContain("<script>&</script>");
    expect(container.querySelector("script, .stx-keyword")).toBeNull();
  });

  it("renders nothing for an empty patch", async () => {
    await act(async () => { root.render(<PatchView patch="" path="a.ts" />); });
    expect(container.innerHTML).toBe("");
  });

  // Folding by hunk is what lets an edit render inline by default: the reader
  // sees what changed first without a long patch taking over the transcript,
  // and — unlike the old `patch.slice(-8000)` — nothing is cut mid-hunk.
  describe("hunk folding", () => {
    const TWO_HUNKS = [
      "@@ -1,2 +1,2 @@",
      "-const a = 1;",
      "+const a = 2;",
      "@@ -40,2 +40,2 @@",
      "-const z = 9;",
      "+const z = 10;",
    ].join("\n");

    const foldBar = () => container.querySelector<HTMLButtonElement>(".stx button");

    it("shows the first hunk and folds the rest behind a bar", () => {
      act(() => { root.render(<PatchView patch={TWO_HUNKS} path="a.ts" foldAfterHunks={1} />); });
      expect(container.textContent).toContain("const a = 2;");
      expect(container.textContent).not.toContain("const z = 10;");
      expect(foldBar()?.textContent).toMatch(/1 more hunk\b.*expand/);
    });

    it("reveals the rest when the bar is pressed", () => {
      act(() => { root.render(<PatchView patch={TWO_HUNKS} path="a.ts" foldAfterHunks={1} />); });
      act(() => foldBar()!.click());
      expect(container.textContent).toContain("const a = 2;");
      expect(container.textContent).toContain("const z = 10;");
      expect(foldBar()).toBeNull();
    });

    it("pluralises the count", () => {
      const three = `${TWO_HUNKS}\n@@ -80,1 +80,1 @@\n+const q = 0;`;
      act(() => { root.render(<PatchView patch={three} path="a.ts" foldAfterHunks={1} />); });
      expect(foldBar()?.textContent).toMatch(/2 more hunks/);
    });

    it("adds no bar to a single-hunk patch", () => {
      act(() => { root.render(<PatchView patch={PATCH} path="a.ts" foldAfterHunks={1} />); });
      expect(foldBar()).toBeNull();
    });

    it("treats a fragment with no hunk header as one group", () => {
      act(() => { root.render(<PatchView patch={"+added line\n-removed line\n context"} path="a.ts" foldAfterHunks={1} />); });
      expect(container.textContent).toContain("added line");
      expect(foldBar()).toBeNull();
    });

    it("keeps the whole patch when no fold is asked for", () => {
      act(() => { root.render(<PatchView patch={TWO_HUNKS} path="a.ts" />); });
      expect(container.textContent).toContain("const z = 10;");
      expect(foldBar()).toBeNull();
    });

    it("keeps an expansion while the same patch keeps growing", () => {
      act(() => { root.render(<PatchView patch={TWO_HUNKS} path="a.ts" foldAfterHunks={1} />); });
      act(() => foldBar()!.click());
      act(() => { root.render(<PatchView patch={`${TWO_HUNKS}\n@@ -80,1 +80,1 @@\n+const q = 0;`} path="a.ts" foldAfterHunks={1} />); });
      expect(foldBar()).toBeNull();
      expect(container.textContent).toContain("const q = 0;");
    });

    it("re-folds when the patch is replaced, so one expansion does not leak into the next", () => {
      act(() => { root.render(<PatchView patch={TWO_HUNKS} path="a.ts" foldAfterHunks={1} />); });
      act(() => foldBar()!.click());
      expect(foldBar()).toBeNull();

      const other = TWO_HUNKS.replace("const z = 10;", "const z = 11;");
      act(() => { root.render(<PatchView patch={other} path="a.ts" foldAfterHunks={1} />); });
      expect(foldBar()?.textContent).toMatch(/1 more hunk\b/);
    });
  });
});

describe("PatchView selection", () => {
  const selectable = (el: Element) => el.closest(".select-none, .select-text")?.classList.contains("select-text") === true;

  it("keeps the code selectable inside a non-selectable shell, and the gutter out of it", () => {
    const container = document.createElement("div");
    container.className = "select-none";
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => { root.render(<PatchView patch={PATCH} path="a.ts" />); });
      const code = [...container.querySelectorAll(".stx span")].find(el => el.children.length === 0 && el.textContent === "const a = 2;");
      expect(code).toBeDefined();
      expect(selectable(code!)).toBe(true);
      const gutter = container.querySelector(".stx .sticky");
      expect(gutter).not.toBeNull();
      expect(selectable(gutter!)).toBe(false);
    } finally {
      act(() => { root.unmount(); });
      container.remove();
    }
  });
});
