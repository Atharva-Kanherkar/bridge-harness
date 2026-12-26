import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { splitBundlePieces } from "../artifactBundle";
import type { ThemeFile } from "../protocol/generated/protocol";
import { BUILT_IN_THEMES } from "./active";
import { checkTheme, THEME_LIMITS } from "./check";
import { MAX_THEME_CSS_BYTES } from "./css";
import { themeText } from "./file";
import { randomThemes } from "./measure";
import { addedBefore, copyOfShared, isSameShared, MAX_SHARED_THEME_BYTES, openSharedTheme } from "./shared";
import { questionFor, questionForPage } from "./shareQuestion";

// Sharing a theme (testing/feat-themes-share.md). The core writes the page:
// src-tauri/bridge-core/src/themes/share_tests.rs holds that half.
const LINK = "https://pages.bridge.dev/a/art_0123456789abcdefABCDEFgh";
/** The page the core makes of a theme. */
const pageOf = ({ id: _id, ...shared }: ThemeFile) => `A color theme for Bridge, for dark mode.\n\n\`\`\`bridge-theme\n${JSON.stringify(shared)}\n\`\`\`\n`;
const readFrom = (markdown: string) => splitBundlePieces(markdown).flatMap(piece => (piece.kind === "theme" ? [openSharedTheme(piece.body)] : []));
const without = (theme: ThemeFile) => ({ ...theme, id: "x", source: { ...theme.source, url: undefined } });
const same = (one: ThemeFile, other: ThemeFile) => themeText(without(one)) === themeText(without(other));

describe("a theme on a shared page", () => {
  it("F1: 1,000 random themes come back whole, but for the id and the link to where they came from", () => {
    const random = randomThemes(1690);
    for (let run = 0; run < 1000; run += 1) {
      const theme = random();
      const [read] = readFrom(pageOf(theme));
      const copy = copyOfShared(read!, BUILT_IN_THEMES, LINK);
      if (!same(copy, theme)) expect(without(copy)).toEqual(without(theme));
      expect(copy.source).toEqual(theme.source ?? { url: LINK });
      expect(checkTheme(copy)).toEqual(copy);
    }
  });

  it("F1: so do the themes that ship with Bridge", () => {
    for (const theme of BUILT_IN_THEMES) {
      const copy = copyOfShared(readFrom(pageOf(theme))[0]!, BUILT_IN_THEMES, LINK);
      expect(same(copy, theme), theme.name).toBe(true);
      // Its own id belongs to Bridge, so the copy has another.
      expect(copy.id).toBe(`${theme.id}-2`);
    }
  });

  it("F6: accepts none of the broken files, whoever sends them, and never throws", () => {
    const cases = readFileSync("testing/fixtures/themes/cases.ndjson", "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as { id: string; text: string; ok: boolean; field?: string; padTo?: number });
    // A shared theme has no id, so one that is wrong is not looked at.
    const bad = cases.filter(item => !item.ok && item.field !== "id" && !item.padTo);
    expect(bad.length).toBeGreaterThan(150);
    expect(bad.filter(item => openSharedTheme(item.text)).map(item => item.id)).toEqual([]);
    for (const body of ["", "null", "[]", "7", "\"text\"", "{}", "{", "\u0000", "<script>alert(1)</script>"]) expect(openSharedTheme(body), body).toBeNull();
  });

  it("F6: what is changed on the way is a theme with those colors, or no theme", () => {
    const text = JSON.stringify({ ...BUILT_IN_THEMES[0], id: undefined });
    const noise = ['"', "{", "}", "[", ",", ":", "#", "G", "\u0000", "\u202e", "1e999", '"css":1,', "url(x)", "</style>"];
    let refused = 0;
    for (let run = 0; run < 5000; run += 1) {
      const at = (run * 7919) % text.length;
      const read = openSharedTheme(text.slice(0, at) + noise[run % noise.length] + text.slice(at + (run % 3)));
      if (read) expect(checkTheme(read)).toEqual(read);
      else refused += 1;
    }
    expect(refused).toBeGreaterThan(3000);
  });

  it("F7: is at most 192 KB, which holds all the CSS a theme may have", () => {
    const text = JSON.stringify({ version: 1, name: "Big", appearance: "dark", colors: { text: "#ffffff" } });
    const padded = (bytes: number) => text + " ".repeat(bytes - text.length);
    expect(openSharedTheme(padded(MAX_SHARED_THEME_BYTES))?.name).toBe("Big");
    expect(openSharedTheme(padded(MAX_SHARED_THEME_BYTES + 1))).toBeNull();
    const css = 'a{}\n""\n\n'.repeat(MAX_THEME_CSS_BYTES / 8);
    expect(openSharedTheme(JSON.stringify({ version: 1, name: "Big", appearance: "dark", colors: { text: "#ffffff" }, css }))?.css).toBe(css);
    // Counted in bytes, not in letters.
    expect(openSharedTheme(text.replace("Big", "Big\",\"more\":\"" + "夜".repeat(MAX_SHARED_THEME_BYTES / 3)))).toBeNull();
    for (const theme of BUILT_IN_THEMES) expect(pageOf(theme).length).toBeLessThan(10_000);
  });

  it("keeps an id it was sent out of the copy", () => {
    const read = openSharedTheme(JSON.stringify({ version: 1, id: "mine", name: "Night sky", appearance: "dark", colors: { text: "#ffffff" } }))!;
    expect(copyOfShared(read, [], LINK).id).toBe("night-sky");
    expect(openSharedTheme(JSON.stringify({ version: 1, id: "../../etc", name: "Night sky", appearance: "dark", colors: { text: "#ffffff" } }))?.id).toBe(read.id);
  });
});

describe("a copy of a shared theme", () => {
  const theme = (name: string, more: Partial<ThemeFile> = {}): ThemeFile => ({ version: 1, id: "shared", name, appearance: "dark", colors: { text: "#ffffff" }, ...more });

  it("never takes the place of a theme that is here", () => {
    const saved = [theme("Dusk", { id: "dusk" }), theme("Dusk", { id: "dusk-2" })];
    expect(copyOfShared(theme("Dusk"), saved, LINK).id).toBe("dusk-3");
    const long = "a".repeat(THEME_LIMITS.maxNameLength);
    const first = copyOfShared(theme(long), [], LINK);
    const second = copyOfShared(theme(long), [first], LINK);
    expect(second.id).not.toBe(first.id);
    expect(checkTheme(second)).toEqual(second);
  });

  it("F12: keeps who made it, and says where it came from only when nobody is named", () => {
    const source = { publisher: "Ana", license: "MIT", copyright: "Copyright (c) Ana", url: "https://a.b/c" };
    expect(copyOfShared(theme("A", { source }), [], LINK).source).toEqual(source);
    expect(copyOfShared(theme("A", { source: { license: "MIT" } }), [], LINK).source).toEqual({ license: "MIT" });
    expect(copyOfShared(theme("A"), [], LINK).source).toEqual({ url: LINK });
    // A test server, or a page on this Mac: no link a theme can hold.
    expect(copyOfShared(theme("A"), [], "http://localhost:8788/a/art_1").source).toBeUndefined();
    expect(copyOfShared(theme("A"), [], null).source).toBeUndefined();
  });

  it("is found again as it came, and not once it was changed", () => {
    for (const shared of [theme("A"), theme("A", { source: { publisher: "Ana" } })]) {
      const copy = copyOfShared(shared, [], LINK);
      expect(addedBefore(shared, [theme("B", { id: "b" }), copy])).toBe(copy);
      expect(addedBefore(shared, [{ ...copy, colors: { text: "#fffffe" } }])).toBeUndefined();
      expect(addedBefore({ ...shared, name: "C" }, [copy])).toBeUndefined();
    }
    // Somebody else's name on the same colors is another theme.
    expect(addedBefore(theme("A", { source: { publisher: "Ben" } }), [copyOfShared(theme("A", { source: { publisher: "Ana" } }), [], LINK)])).toBeUndefined();
    expect(isSameShared(theme("A"), theme("A"))).toBe(true);
    expect(isSameShared(theme("A"), theme("A", { accent: "#ffffff" }))).toBe(false);
  });
});

describe("the question before a public link", () => {
  it("F12: is asked for a theme that names nobody, and not for one with a credit", () => {
    expect(questionFor(null)).toBe("Did you make this theme, or may you share it?");
    expect(questionFor({ url: "https://a.b/c" })).toBeTruthy();
    expect(questionFor({ publisher: "Ana" })).toBeUndefined();
    const theme: ThemeFile = { version: 1, id: "a", name: "A", appearance: "dark", colors: { text: "#ffffff" } };
    expect(questionForPage(pageOf(theme))).toBeTruthy();
    expect(questionForPage(pageOf({ ...theme, source: { publisher: "Ana" } }))).toBeUndefined();
    expect(questionForPage("```bridge-theme\nnull\n```")).toBeTruthy();
    expect(questionForPage("```bridge-theme\n{\n```")).toBeTruthy();
    expect(questionForPage("A plan.\n\n```json\n{}\n```")).toBeUndefined();
  });
});

describe("the code colors a shared theme may name", () => {
  it("F2: are every one Bridge takes from VS Code, in the core's own list", () => {
    const names = (text: string) => [...text.matchAll(/"([a-z_.]+)"/g)].map(([, name]) => name);
    const allowed = new Set(names(/const TOKENS: \[&str; \d+\] = \[([^\]]*)\]/.exec(readFileSync("src-tauri/bridge-core/src/themes/share.rs", "utf8"))![1]));
    const table = /const SYNTAX_SCOPES[^=]*= \[\n([\s\S]*?)\n\];/.exec(readFileSync("src/themes/vscode.ts", "utf8"))![1];
    const read = [...table.matchAll(/^ {2}\["([^"]+)"/gm)].map(([, name]) => name);
    expect(read.length).toBeGreaterThan(20);
    expect(read.filter(name => !allowed.has(name))).toEqual([]);
    const shipped = BUILT_IN_THEMES.flatMap(theme => Object.values(theme.syntax ?? {}).flatMap(half => Object.keys(half ?? {})));
    expect(shipped.filter(name => !allowed.has(name))).toEqual([]);
  });
});
