// @vitest-environment jsdom
// The reading scale lives in a stylesheet, and its one real bug was a cascade
// bug: a rule that cleared margins outweighed the rule that spaced blocks. So
// this runs the real rules and asks what each block ends up with.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const css = readFileSync(resolve(process.cwd(), "src/index.css"), "utf8");
const from = css.indexOf("/* ── Markdown ──");
const to = css.indexOf("/* ── Code ──");
const blocks = "<h2>A</h2><p>One.</p><p>Two.</p><blockquote><p>Said.</p></blockquote><p>Three.</p><h2>B</h2><p>Four.</p><ul><li><p>x</p></li></ul>";

let style: HTMLStyleElement;
let host: HTMLElement;
beforeEach(() => {
  expect(from).toBeGreaterThan(-1);
  expect(to).toBeGreaterThan(from);
  style = document.createElement("style");
  style.textContent = css.slice(from, to);
  document.head.append(style);
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(() => { style.remove(); host.remove(); });

const top = (element: Element | null | undefined) => getComputedStyle(element!).marginTop;

describe.each([
  ["the editor", (body: string) => `<div class="note-editor">${body}</div>`],
  ["a read-only copy", (body: string) => `<div class="note-md"><div class="md">${body}</div></div>`],
])("the reading scale in %s", (_name, wrap) => {
  it("puts a gap between paragraphs and more above a heading than below it", () => {
    host.innerHTML = wrap(blocks);
    const page = host.querySelector("h2")!.parentElement!;
    const [first, one, two, quote, three, second, four, list] = Array.from(page.children);
    expect(top(two)).toBe("1em");
    expect(top(list)).toBe("1em");
    expect(top(one)).toBe("0.8em");
    expect(top(four)).toBe("0.8em");
    expect(top(second)).toBe("2.1em");
    expect(top(quote)).toBe("1.35em");
    expect(top(three)).toBe("1.35em");
    // The page opens flush, and blocks add nothing of their own below.
    expect(["0", "0px"]).toContain(top(first));
    expect(["0", "0px"]).toContain(getComputedStyle(two).marginBottom);
    expect(["0", "0px"]).toContain(top(list.querySelector("p")));
  });
});
