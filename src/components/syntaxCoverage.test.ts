import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { highlightTree } from "@lezer/highlight";
import type { Language } from "@codemirror/language";
import { javascriptLanguage, tsxLanguage } from "@codemirror/lang-javascript";
import { markdownLanguage } from "@codemirror/lang-markdown";
import { colorizeCode, SYNTAX_CLASSES } from "./highlight";
import { bridgeHighlighter } from "./editor/highlighter";

const SHIKI_FIXTURES: [code: string, lang: string][] = [
  ["const total = items.length;", "typescript"],
  ["const re = /a+b/g;", "typescript"],
  ["const f = (alpha: Foo) => alpha ?? bar.baz(1);", "typescript"],
  ['const s = "a\\nb";', "typescript"],
  ['<App title={x} className="y" />', "tsx"],
  ["class A { m() { return this.x; } }", "typescript"],
  ["# Title\n\n**bold**, *soft*, ~~gone~~, [link](https://example.com)\n", "markdown"],
  ["def f(a, b=2):\n  return a  # note", "python"],
  ["fn main() { let v: Vec<u8> = vec![]; }", "rust"],
  ['{"a": 1, "b": [true, null]}', "json"],
  ["body { color: #fff; }", "css"],
  ["<!-- c --><div id=\"x\">t</div>", "xml"],
  ["@@ -1 +1 @@\n-old\n+new", "diff"],
  ["class 1Bad:", "python"],
];

const LEZER_FIXTURES: [code: string, language: Language][] = [
  ["const f = (a) => obj.m(a) ?? /re/g;", javascriptLanguage],
  ["const el = <div className=\"x\">{y}</div>; type T = { k: number };", tsxLanguage],
  ["# Title\n\n**bold** *soft* ~~gone~~ <https://example.com>\n", markdownLanguage],
];

function shikiClasses(html: string): string[] {
  return [...html.matchAll(/class="(stx-[a-z]+)"/g)].map(match => match[1]);
}

function lezerClasses(code: string, language: Language): string[] {
  const emitted: string[] = [];
  highlightTree(language.parser.parse(code), bridgeHighlighter, (_from, _to, classes) => {
    emitted.push(...classes.split(" ").filter(Boolean));
  });
  return emitted;
}

describe("syntax bucket coverage", () => {
  beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(0); });
  afterEach(() => { vi.restoreAllMocks(); });

  it("emits nothing outside the shared vocabulary", async () => {
    for (const [code, lang] of SHIKI_FIXTURES) {
      for (const name of shikiClasses(await colorizeCode(code, lang))) {
        expect(SYNTAX_CLASSES, `shiki/${lang}: ${name}`).toContain(name);
      }
    }
    for (const [code, language] of LEZER_FIXTURES) {
      for (const name of lezerClasses(code, language)) {
        expect(SYNTAX_CLASSES, `lezer: ${name}`).toContain(name);
      }
    }
  });

  it("reaches every declared bucket from at least one renderer", async () => {
    const reached = new Set<string>();
    for (const [code, lang] of SHIKI_FIXTURES) shikiClasses(await colorizeCode(code, lang)).forEach(name => reached.add(name));
    for (const [code, language] of LEZER_FIXTURES) lezerClasses(code, language).forEach(name => reached.add(name));
    expect(SYNTAX_CLASSES.filter(name => !reached.has(name))).toEqual([]);
  });
});
