// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import guide from "../../../src-tauri/bridge-core/src/notes/sketch-guide.md?raw";
import { HTML_POLICY } from "../../../shared/interactive/frame";
import { SKETCH_CALL } from "../../../shared/interactive/sketch";
import kit from "../../../shared/interactive/sketch-kit.js?raw";
import { CLIENT_SCRIPT, widgetDocument } from "./widget";

interface Made { title: string; problems: string[]; boxes: { name: string; inside: number }[]; arrows: { from: number; to: number; label: string; both: boolean }[]; accents: number }
type Pen = Record<"box" | "arrow" | "note" | "heading" | "tick" | "cross", (...args: unknown[]) => unknown>;
type Sketch = ((title: string, line: string, draw: (s: Pen) => void) => void) & { made: Made[]; checked: Promise<unknown> };

// Vitest empties a stylesheet it imports.
const kitCss = readFileSync("shared/interactive/sketch-kit.css", "utf8");
const appCss = readFileSync("src/index.css", "utf8");

const pen = () => (window as unknown as { sketch: Sketch }).sketch;
// oxlint-disable-next-line no-new-func -- runs the pen and a block's script as the block frame does
const run = (source: string) => new Function(source)();
/** jsdom measures no text. Close to the real width of each kind of text. */
const LETTER = { "sk-h": 8.6, "sk-s": 6.3, "sk-n": 7 };

beforeEach(() => {
  Object.defineProperty(SVGElement.prototype, "getBBox", {
    configurable: true,
    value(this: SVGElement) {
      const kind = Object.entries(LETTER).find(([name]) => this.classList.contains(name))!;
      const width = (this.textContent ?? "").length * kind[1];
      const x = Number(this.getAttribute("x")) - ({ middle: 0.5, end: 1 }[this.getAttribute("text-anchor") ?? ""] ?? 0) * width;
      return { x, y: Number(this.getAttribute("y")) - 15, width, height: 20 };
    },
  });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  run(kit);
});

afterEach(() => {
  document.body.replaceChildren();
  Reflect.deleteProperty(SVGElement.prototype, "getBBox");
  vi.restoreAllMocks();
});

async function drawn(draw: (s: Pen) => void) {
  pen()("A title", "A line", draw);
  await pen().checked;
  return pen().made.at(-1)!;
}

const example = () => guide.match(/<script>([\s\S]*?)<\/script>/)![1];

describe("a block that draws a sketch", () => {
  const theme = { theme: "light" as const, variables: {} };

  it("gets the pen, and any other block's document stays as it was", () => {
    const sketch = '<script>sketch("One", "", s => {})</script>';
    expect(widgetDocument(sketch, theme)).toContain(`<script>${kit}</script>${sketch}`);
    for (const html of ["<p>sketch</p>", "<script>function sketch(p) {}\nnew p5(sketch)</script>", "<script>p.sketch('x')</script>"]) {
      expect(widgetDocument(html, theme)).toMatch(new RegExp(`${CLIENT_SCRIPT.slice(-20).replace(/[^\w]/g, "\\$&")}</script>.{${html.length}}$`, "s"));
    }
    expect(SKETCH_CALL.test(guide)).toBe(true);
  });

  it("loads nothing from the network", () => {
    const urls = [...kitCss.matchAll(/url\(([^)]{0,30})/g)].map(match => match[1]);
    expect(urls.length).toBe(2);
    for (const url of urls) expect(url).toMatch(/^data:font\/woff2;base64,/);
    expect(kit + kitCss).not.toMatch(/https?:|fetch\(|import\(|@import/);
    expect(HTML_POLICY).toContain("font-src data:");
  });
});

describe("the guide", () => {
  it("has an example without a problem, drawn the same each time", async () => {
    run(example());
    run(example());
    await pen().checked;
    const [first, second] = [...document.querySelectorAll(".sk-paper")].map(paper => paper.outerHTML);
    expect(second).toBe(first);
    expect(first).toMatchSnapshot();
    expect(console.error).not.toHaveBeenCalled();
    expect(pen().made[0]).toMatchObject({ problems: [], accents: 2, arrows: [{ from: 0, to: 1 }, { from: 1, to: 2, label: "write" }, { from: 1, to: 3, label: "charge" }] });
  });

  it("names only functions and icons that exist", async () => {
    const made = await drawn(s => {
      for (const [, name] of guide.matchAll(/\bs\.(\w+)\(/g)) expect(typeof s[name as keyof Pen], name).toBe("function");
      const icons = guide.match(/- Icons: (.+)\./)![1].split(", ");
      icons.forEach((icon, i) => s.box((i % 6) * 98, Math.floor(i / 6) * 100, 96, 90, { icon }));
      expect(icons.length).toBe(14);
    });
    expect(made.problems).toEqual([]);
  });
});

describe("the check", () => {
  const two = (s: Pen, gap = 120) => [s.box(0, 0, 120, 80, { title: "One" }), s.box(120 + gap, 0, 120, 80, { title: "Two" })] as const;
  const cases: [string, (s: Pen) => void, RegExp][] = [
    ["boxes that overlap", s => two(s, -40), /"One" and "Two" overlap/],
    ["a box on top of another", s => { two(s); s.box(0, 0, 120, 80, { title: "Three" }); }, /"One" and "Three" overlap/],
    ["words wider than their box", s => s.box(0, 0, 100, 80, { title: "A title far too long" }), /touch the sides of "A title far too long"; make that box \d+ wide/],
    ["a box too low for its words", s => s.box(0, 0, 200, 40, { title: "One", text: "two\nlines" }), /40 tall; its words need 72 or more/],
    ["a box outside the picture", s => s.box(500, 0, 120, 80, { title: "One" }), /"One" is outside the picture, which is 592 wide/],
    ["words outside the picture", s => { two(s); s.note(500, 200, "a remark that goes on"); }, /leaves the picture by/],
    ["an arrow without room", s => s.arrow(...two(s, 20)), /from "One" to "Two" has no room/],
    ["a label on a box", s => s.arrow(...two(s, 40), { label: "a long label" }), /the label "a long label" runs into "One"; leave 100 or more/],
    ["a label that touches a box its arrow passes", s => {
      const [one, two] = [s.box(0, 60, 80, 80, { title: "One" }), s.box(480, 60, 80, 80, { title: "Two" })];
      s.box(200, 0, 160, 78, { title: "Three" });
      s.arrow(one, two, { label: "back" });
    }, /the label "back" touches "Three"; move that box away from the arrow from "One" to "Two"/],
    ["a remark on a box", s => { two(s); s.note(90, 40, "a remark"); }, /"a remark" runs into "One"/],
    ["a label on a label", s => { s.arrow(...two(s), { label: "first" }); s.note(165, 32, "second"); }, /"second" and "first" are on top of each other/],
    ["two arrows on one line", s => {
      const [one, two] = [s.box(0, 0, 80, 80, { title: "One" }), s.box(200, 0, 80, 80, { title: "Two" })];
      const all = s.box(0, 0, 80, 79, { title: "" });
      s.arrow(one, two);
      s.arrow(all, two);
    }, /from "One" to "Two" and the arrow from .+ lie on top of each other/],
    ["an arrow through a box", s => { const [one] = two(s); s.arrow(one, s.box(440, 0, 120, 80, { title: "Three" })); }, /to "Three" runs through "Two"/],
    ["an inner box on its outer box's words", s => { s.box(0, 0, 300, 200, { title: "Outer" }); s.box(80, 60, 140, 80, { title: "Inner" }); }, /"Inner" covers the words "Outer"/],
    ["an inner box on its outer box's edge", s => { s.box(0, 0, 300, 200, { title: "Outer", top: true }); s.box(180, 80, 120, 80, { title: "Inner" }); }, /"Inner" touches the edge of "Outer" around it; leave 12 or more/],
    ["an arrow through the words of the box it enters", s => {
      const outside = s.box(200, 0, 120, 60, { title: "Outside" });
      s.box(100, 120, 320, 240, { title: "Group", top: true });
      s.arrow(outside, s.box(200, 200, 120, 60, { title: "Inside" }));
    }, /to "Inside" runs through the words "Group"; let it enter that box from another side/],
    ["an icon that does not exist", s => s.box(0, 0, 120, 90, { title: "One", icon: "rocket" }), /no icon "rocket"; there is person, laptop/],
    ["a tone that does not exist", s => s.box(0, 0, 120, 90, { title: "One", tone: "red" }), /no tone "red"/],
    ["an arrow to nothing", s => s.arrow(two(s)[0], undefined), /joins two different boxes/],
    ["a place that is not a number", s => s.box(undefined, 0, 120, 90, { title: "One" }), /"One" needs numbers/],
    ["an accent on everything", s => { for (const x of [0, 200, 400]) s.box(x, 0, 120, 80, { title: `Box ${x}`, tone: "accent" }); }, /3 boxes and arrows have the accent/],
    ["an empty picture", () => undefined, /nothing is drawn/],
  ];

  it.each(cases)("reports %s", async (_, draw, words) => {
    const made = await drawn(draw);
    expect(made.problems.join("\n")).toMatch(words);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/^sketch: /));
  });

  it("draws slanted arrows both ways between two boxes side by side", async () => {
    for (const [x, y] of [[320, 180], [320, 0], [150, 260]]) {
      const made = await drawn(s => {
        const [one, two] = [s.box(0, 90, 130, 80, { title: "One" }), s.box(x, y > 90 ? y : y - 60, 130, 80, { title: "Two" })];
        s.arrow(one, two, { label: "ask" });
        s.arrow(two, one, { label: "tell" });
      });
      expect(made.problems, `${x} ${y}`).toEqual([]);
    }
  });

  it("draws arrows both ways between two boxes side by side, and lets a box hold others", async () => {
    const made = await drawn(s => {
      const one = s.box(0, 50, 120, 90, { title: "One" });
      s.box(300, 0, 290, 200, { title: "Group", top: true });
      const inner = s.box(320, 50, 120, 90, { title: "Two" });
      s.arrow(one, inner, { label: "ask" });
      s.arrow(inner, one, { label: "answer", tone: "accent" });
    });
    expect(made).toMatchObject({ problems: [], accents: 1, boxes: [{ inside: -1 }, { inside: -1 }, { inside: 1 }] });
  });

  it("reports an arrow typed as characters, not one inside a sentence", async () => {
    const note = (words: string) => drawn(s => { s.box(0, 0, 200, 80, { title: "API" }); s.note(0, 140, words); });
    expect((await note("●────▶")).problems).toEqual(['"●────▶" draws a line with characters; give each step its own box and join them with s.arrow']);
    expect((await note("10% → 100% of users")).problems).toEqual([]);
  });
});

describe("a sketch on the page", () => {
  it("is read as its title, its line and what joins what, and shows markup as words", async () => {
    pen()("A <b>claim</b>", "The line", s => {
      s.arrow(s.box(0, 0, 200, 80, { title: "Ana & <i>co</i>" }), s.box(320, 0, 200, 80, { title: "Bank", text: "may say\nno" }), { label: '"pay"' });
    });
    await pen().checked;
    const paper = document.querySelector(".sk-paper")!;
    expect(paper.querySelector("h2")!.textContent).toBe("A <b>claim</b>");
    expect(paper.querySelector("p")!.textContent).toBe("The line");
    expect(paper.querySelector("svg")!.getAttribute("aria-label")).toBe('Ana & <i>co</i>. Bank: may say no. Ana & <i>co</i> to Bank: "pay"');
    expect(paper.querySelector("b, i")).toBeNull();
  });

  it("is read with its headings and notes too, which may be all that names a group", async () => {
    await drawn(s => { s.heading(0, 0, "Our VPC"); s.box(0, 60, 200, 80, { title: "API" }); s.note(0, 180, "Nothing else\nis public."); });
    expect(document.querySelector(".sk-paper svg")!.getAttribute("aria-label")).toBe("API. Our VPC. Nothing else. is public.");
    expect(pen().made.at(-1)).toMatchObject({ marks: ["Our VPC", "Nothing else", "is public."] });
  });

  it("is as tall as what is drawn, with room for a heading at the top", async () => {
    await drawn(s => { s.heading(0, 0, "Before"); s.box(0, 60, 120, 80, { title: "One" }); });
    const [, top, , height] = document.querySelector(".sk-wide svg")!.getAttribute("viewBox")!.split(" ").map(Number);
    expect([top, top + height]).toEqual([-20, 148]);
  });

  it("scrolls sideways before its smallest text goes under 9 px", async () => {
    await drawn(s => s.box(0, 0, 120, 80, { title: "One" }));
    const least = parseFloat(document.querySelector<SVGElement>(".sk-wide svg")!.style.minWidth);
    const smallest = Math.min(...[...kitCss.matchAll(/\.sk-[hsn]\{font[^}]*?([\d.]+)px/g)].map(match => Number(match[1])));
    const width = Number(document.querySelector(".sk-wide svg")!.getAttribute("viewBox")!.split(" ")[2]);
    expect(smallest).toBe(12.5);
    expect((smallest * least) / width).toBeGreaterThanOrEqual(8.9);
    expect(kitCss).toMatch(/\.sk-wide\{[^}]*overflow-x:auto/);
  });

  it.each(["light", "dark"])("can be read in the %s theme", name => {
    const blocks = [...appCss.matchAll(/--card: (#\w{6});[\s\S]*?--foreground: (#\w{6});[\s\S]*?--muted-foreground: (#\w{6});/g)];
    const [, card, ink, quiet] = blocks[name === "light" ? 0 : 1];
    const rgb = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
    const mix = (a: number[], share: number, b: number[]) => a.map((value, i) => value * share + b[i] * (1 - share));
    const light = (color: number[]) => color.map(v => v / 255).map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const ratio = (a: number[], b: number[]) => { const [low, high] = [light(a), light(b)].sort((x, y) => x - y); return (high + 0.05) / (low + 0.05); };
    const share = (pattern: RegExp) => Number(kitCss.match(pattern)![1]) / 100;
    const warm = rgb("#b9a24f"), mark = rgb("#c9603c");
    const paper = mix(rgb(card), share(/--sk-paper:color-mix\(in srgb,var\(--card,#fff\) (\d+)%/), warm);
    const box = mix(rgb(card), share(/--sk-card:color-mix\(in srgb,var\(--card,#fff\) (\d+)%/), warm);
    const tint = mix(paper, share(/--sk-tint:color-mix\(in srgb,var\(--sk-paper\) (\d+)%/), rgb(ink));
    const accent = mix(mark, share(/sk-fill-accent\{fill:color-mix\(in srgb,var\(--sk-mark\) (\d+)%/), box);
    const said = mix(mark, share(/--sk-said:color-mix\(in srgb,#c9603c (\d+)%/), rgb(ink));
    for (const ground of [paper, box, tint, accent]) expect(ratio(rgb(ink), ground)).toBeGreaterThanOrEqual(7);
    for (const ground of [paper, box, accent]) expect(ratio(rgb(quiet), ground)).toBeGreaterThanOrEqual(4.5);
    expect(ratio(rgb(quiet), tint)).toBeGreaterThanOrEqual(3);
    expect(ratio(said, paper)).toBeGreaterThanOrEqual(4.5);
  });
});
