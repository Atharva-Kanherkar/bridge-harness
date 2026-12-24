import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkTheme, checkThemeText, ThemeFault, THEME_LIMITS, THEME_VERSION } from "./check";
import { MAX_THEME_CSS_BYTES } from "./css";
import { RESERVED_THEME_IDS, THEME_COLOR_ROLES } from "./roles";

interface Case { id: string; text: string; ok: boolean; field?: string; padTo?: number }

const fixtures = "testing/fixtures/themes";
const cases = readFileSync(`${fixtures}/cases.ndjson`, "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as Case);
const rules = JSON.parse(readFileSync(`${fixtures}/rules.json`, "utf8")) as Record<string, unknown>;
const textOf = (item: Case) => (item.padTo ? item.text + " ".repeat(item.padTo - new TextEncoder().encode(item.text).length) : item.text);

function answer(text: string): { theme: unknown } | { field: string } {
  try {
    return { theme: checkThemeText(text) };
  } catch (error) {
    if (error instanceof ThemeFault) return { field: error.field };
    throw error;
  }
}

describe("the theme file check", () => {
  it("has at least 100 good and 200 bad shared examples", () => {
    expect(cases.filter(item => item.ok).length).toBeGreaterThanOrEqual(100);
    expect(cases.filter(item => !item.ok).length).toBeGreaterThanOrEqual(200);
  });

  it("gives every shared example its verdict, and names the field at fault", () => {
    const wrong = cases.flatMap(item => {
      const got = answer(textOf(item));
      return ("theme" in got) === item.ok && ("theme" in got || got.field === item.field) ? [] : [{ id: item.id, want: item.ok || item.field, got }];
    });
    expect(wrong).toEqual([]);
  });

  it("answers with the theme it was given, less the fields it does not know", () => {
    const known = ["version", "id", "name", "appearance", "canvas", "accent", "colors", "variants", "collection", "syntax", "source", "picture", "css"];
    for (const item of cases.filter(item => item.ok && item.id !== "good-collection-extra-field" && item.id !== "good-picture-extra-field")) {
      const given = Object.fromEntries(Object.entries(JSON.parse(item.text) as object).filter(([key]) => known.includes(key)));
      expect(canonical(checkThemeText(textOf(item))), item.id).toBe(canonical(given));
    }
    expect(checkTheme({ version: 1, id: "a", name: "A", appearance: "dark", colors: { text: "#ffffff" }, collection: { id: "p", label: "P", more: 1 } }).collection).toEqual({ id: "p", label: "P" });
  });

  it("knows the shared rules", () => {
    const { version, maxThemes: _maxThemes, builtInIds: _builtInIds, sceneIds: _sceneIds, reservedIds, colorRoles, maxCssBytes, ...limits } = rules;
    expect(THEME_VERSION).toBe(version);
    expect(THEME_LIMITS).toEqual(limits);
    expect(MAX_THEME_CSS_BYTES).toBe(maxCssBytes);
    expect([...RESERVED_THEME_IDS]).toEqual(reservedIds);
    expect([...THEME_COLOR_ROLES]).toEqual(colorRoles);
  });

  it("says what is wrong in words a person can act on", () => {
    const good = { version: 1, id: "mine", name: "Mine", appearance: "dark", colors: { text: "#ffffff" } };
    const deep = (levels: number): unknown => (levels ? [deep(levels - 1)] : 1);
    const wrong: [unknown, string][] = [
      ["x".repeat(256 * 1024 + 1), "file: a theme file is 256 KB or smaller"],
      ["{", "file: this is not valid JSON"],
      ['{"a":1e999}', "file: this is not valid JSON"],
      ['{"a":"\\ud800"}', "file: this is not valid JSON"],
      [{ ...good, more: deep(64) }, "file: this is nested too deeply for a theme"],
      [[], "file: a theme file holds one JSON object"],
      [{ ...good, version: 2 }, "version: only version 1 theme files are supported"],
      [{ ...good, css: "" }, "css: this must be text"],
      [{ ...good, css: "a".repeat(64 * 1024 + 1) }, "css: use 64 KB of CSS or less"],
      [{ ...good, css: "a{b:URL(x)}" }, "css: CSS cannot load anything, so url() is not allowed"],
      [{ ...good, css: "\\75rl" }, "css: a backslash can only stand before a sign such as : or /"],
      [{ ...good, id: "Mine" }, "id: use 1 to 48 lowercase letters, numbers and hyphens, starting with a letter or number"],
      [{ ...good, id: "grove" }, "id: this id is taken by Bridge"],
      [{ ...good, name: " Mine" }, "name: use 1 to 48 visible characters, with no space at the start or end"],
      [{ ...good, appearance: "dim" }, "appearance: use light or dark"],
      [{ ...good, canvas: 5 }, "canvas: use # and 6 or 8 lowercase hex digits"],
      [{ ...good, canvas: ["#ffffff"] }, "canvas: use # and 6 or 8 lowercase hex digits"],
      [{ ...good, colors: [] }, "colors: this must be an object of colors by role"],
      [{ ...good, colors: {} }, "colors: add at least one color"],
      [{ ...good, colors: { shadow: "#000000" } }, "colors.shadow: this is not a color role Bridge knows"],
      [{ ...good, variants: 1 }, "variants: this must be an object"],
      [{ ...good, variants: { dark: {} } }, "variants.dark: this theme can only add light colors here"],
      [{ ...good, collection: 1 }, "collection: this must be an object with an id and a label"],
      [{ ...good, collection: { id: "-", label: "P" } }, "collection.id: use 1 to 128 letters, numbers, dots, colons and hyphens"],
      [{ ...good, syntax: 1 }, "syntax: this must be an object"],
      [{ ...good, syntax: { dim: {} } }, "syntax.dim: use light or dark"],
      [{ ...good, syntax: { dark: 1 } }, "syntax.dark: this must be an object of styles by token"],
      [{ ...good, syntax: { dark: Object.fromEntries(Array.from({ length: 257 }, (_, at) => [`t${at}`, {}])) } }, "syntax.dark: use 256 token types or fewer"],
      [{ ...good, syntax: { dark: { K: {} } } }, "syntax.dark.K: token types are up to 64 lowercase letters, numbers, dots, underscores and hyphens"],
      [{ ...good, syntax: { dark: { k: 1 } } }, "syntax.dark.k: this must be an object"],
      [{ ...good, syntax: { dark: { k: { font_style: "bold" } } } }, "syntax.dark.k.font_style: use italic or normal"],
      [{ ...good, syntax: { dark: { k: { font_weight: 500 } } } }, "syntax.dark.k.font_weight: use 400 or 700"],
      [{ ...good, syntax: { dark: { k: { size: 1 } } } }, "syntax.dark.k.size: a token has a color, a font_style and a font_weight"],
      [{ ...good, source: 1 }, "source: this must be an object"],
      [{ ...good, source: { url: 1 } }, "source.url: this must be text"],
      [{ ...good, source: { publisher: "" } }, "source.publisher: use 1 to 100 visible characters"],
      [{ ...good, source: { license: "x".repeat(101) } }, "source.license: use 1 to 100 visible characters"],
      [{ ...good, source: { copyright: "a\u202e\nb" } }, "source.copyright: use 1 to 1000 visible characters"],
      [{ ...good, source: { url: "http://a.b" } }, "source.url: use a plain https link"],
      [{ ...good, picture: 1 }, "picture: this must be an object"],
      [{ ...good, picture: { id: "https://a.b/c.jpg" } }, "picture.id: use a scene of Bridge or a picture saved in Bridge"],
      [{ ...good, picture: { id: "scene:ridge", dim: 101 } }, "picture.dim: use a whole number from 0 to 100"],
      [{ ...good, source: { author: "x" } }, "source.author: a source has a publisher, a license, a copyright and a url"],
    ];
    for (const [given, message] of wrong) {
      let said: unknown;
      try { checkThemeText(typeof given === "string" ? given : JSON.stringify(given)); } catch (error) { said = error; }
      expect(said).toBeInstanceOf(ThemeFault);
      expect((said as ThemeFault).name).toBe("ThemeFault");
      expect((said as ThemeFault).message).toBe(`This theme was not accepted. ${message}`);
    }
  });

  it("reproduces the digest of 10,000 generated files that the core reproduces too", () => {
    const bases = cases.filter(item => item.ok && !item.padTo).map(item => item.text);
    const digest = createHash("sha256");
    let accepted = 0;
    for (let index = 0; index < 10_000; index += 1) {
      const got = answer(generatedThemeText(bases, index));
      if ("theme" in got) accepted += 1;
      if (index % 2 === 0) expect("theme" in got, `file ${index} stays good`).toBe(true);
      digest.update("theme" in got ? `${canonical(got.theme)}\n` : "refused\n");
    }
    const result = { count: 10_000, accepted, sha256: digest.digest("hex") };
    if (process.env.UPDATE_THEME_DIGEST) writeFileSync(`${fixtures}/generated.json`, `${JSON.stringify(result, null, 2)}\n`);
    expect(result).toEqual(JSON.parse(readFileSync(`${fixtures}/generated.json`, "utf8")));
  });
});

// The generated theme files. The same generator is in
// src-tauri/bridge-core/src/themes/check_tests.rs: both sides make the same
// files, check them, and compare one digest of the answers.

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return (mixed ^ (mixed >>> 14)) >>> 0;
  };
}

/** Members put at the end of a file, where they win over an earlier one. */
const BAD_MEMBERS = [
  '"version":2', '"css":"a{b:url(x)}"', '"id":"Night"', '"id":"grove"', '"name":""', '"name":"a\\u202eb"', '"appearance":"dim"', '"colors":{}', '"colors":{"canvas":"red"}', '"colors":{"shadow":"#000000"}',
  '"canvas":"#FFF"', '"variants":[]', '"collection":{"id":"p"}', '"syntax":{"dark":{"K":{}}}', '"source":{"url":"http://a.b"}', '"more":1e999', '"more":"\\ud800"', '"more":',
];
const NOISE = ['"', "{", "}", "[", "]", ",", ":", "\\", "#", "G", "é", "\u0000", "\u202e", "null", "1e999", "\\ud800", '"css":1,', " "];

/** File `index`: an even one stays a good theme, an odd one is broken. */
function generatedThemeText(bases: readonly string[], index: number): string {
  const next = random(index + 1);
  const pick = <T>(items: readonly T[]): T => items[next() % items.length];
  const text = Array.from(pick(bases));
  if (index % 2 === 0) {
    const hex = "0123456789abcdef";
    const starts = text.flatMap((character, at) => (character === "#" && text.slice(at + 1, at + 7).every(digit => hex.includes(digit)) && at + 6 < text.length ? [at] : []));
    for (let edits = 1 + (next() % 4); edits > 0 && starts.length > 0; edits -= 1) text[pick(starts) + 1 + (next() % 6)] = hex[next() % 16];
    return text.join("");
  }
  if (next() % 2 === 0) {
    const end = text.lastIndexOf("}");
    return `${text.slice(0, end).join("")},${pick(BAD_MEMBERS)}}`;
  }
  for (let edits = 1 + (next() % 3); edits > 0; edits -= 1) {
    const at = next() % text.length;
    text.splice(at, next() % 3, ...Array.from(pick(NOISE)));
  }
  return text.join("");
}

/** One spelling for equal values: keys in order, no spaces. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  const fields = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${fields.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
}
