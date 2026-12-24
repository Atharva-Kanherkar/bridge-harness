// Writes testing/fixtures/themes/cases.ndjson: theme files with the verdict
// every checker must give (testing/feat-themes-foundation.md, S1 and S3).
//
//   node scripts/theme-fixtures.mjs
//
// One case per line: { id, text, ok, field?, padTo? }. `field` is the field at
// fault. `padTo` asks the reader to add spaces up to that many bytes, so the
// file size limit does not put half a megabyte in the repository.
import { readFileSync, writeFileSync } from "node:fs";

const directory = new URL("../testing/fixtures/themes/", import.meta.url);
const rules = JSON.parse(readFileSync(new URL("rules.json", directory), "utf8"));

const base = () => ({ version: 1, id: "night-sky", name: "Night Sky", appearance: "dark", colors: { canvas: "#101418", text: "#e6e9ee" } });
const cases = [];
const add = (id, ok, value, field, extra = {}) =>
  cases.push({ id, text: typeof value === "string" ? value : JSON.stringify(value), ok, ...(ok ? {} : { field }), ...extra });
const good = (id, value, extra) => add(`good-${id}`, true, value, undefined, extra);
const bad = (id, field, value, extra) => add(`bad-${id}`, false, value, field, extra);
/** One case just inside a limit and one just outside. */
const limit = (id, field, inside, outside, extra = [{}, {}]) => {
  add(`limit-${id}-inside`, true, inside, undefined, extra[0]);
  add(`limit-${id}-outside`, false, outside, field, extra[1]);
};
const spot = (index, step) => `#${((index * step + 0x111111) % 0xffffff).toString(16).padStart(6, "0")}`;
const palette = step => Object.fromEntries(rules.colorRoles.map((role, index) => [role, spot(index, step)]));
const tokens = count => Object.fromEntries(Array.from({ length: count }, (_, index) => [`token.${index}`, { color: spot(index, 7919) }]));

// Every role on its own, and all of them together.
for (const [index, role] of rules.colorRoles.entries()) {
  good(`role-${role}`, { ...base(), id: `role-${index}`, appearance: index % 2 ? "light" : "dark", colors: { [role]: spot(index, 104729) } });
}
good("every-role", { ...base(), colors: palette(65537) });
good("both-halves", { ...base(), colors: palette(65537), variants: { light: palette(31337) } });
good("light-first", { ...base(), appearance: "light", variants: { dark: { canvas: "#000000" } } });
good("empty-variants", { ...base(), variants: {} });
good("two-seeds", { ...base(), canvas: "#101418", accent: "#7aa2f7" });
good("one-seed", { ...base(), canvas: "#101418" });
good("see-through-color", { ...base(), colors: { terminalSelection: "#7aa2f740" } });
good("collection", { ...base(), collection: { id: "Publisher.pack:1.0-x", label: "A Pack" } });
good("collection-extra-field", { ...base(), collection: { id: "pack", label: "A Pack", more: 1 } });
good("syntax", { ...base(), syntax: { dark: { keyword: { color: "#ff7b72", font_weight: 700 }, "variable.parameter": { font_style: "italic" }, comment_doc: { font_style: "normal", font_weight: 400 } } } });
good("syntax-both", { ...base(), syntax: { light: { string: { color: "#0a3069" } }, dark: { string: { color: "#a5d6ff" } } } });
good("syntax-empty", { ...base(), syntax: { light: {} } });
good("syntax-empty-style", { ...base(), syntax: { light: { string: {} } } });
good("syntax-token-constructor", { ...base(), syntax: { dark: { constructor: { color: "#a5d6ff" } } } });
good("syntax-weight-as-decimal", JSON.stringify({ ...base(), syntax: { dark: { keyword: { font_weight: 700 } } } }).replace("700", "7.0e2"));
good("source", { ...base(), source: { publisher: "Someone", license: "MIT", copyright: "Copyright (c) 2026 Someone\nAll rights reserved.", url: "https://example.com/themes/night?x=1#top" } });
good("source-empty", { ...base(), source: {} });
good("source-host-only", { ...base(), source: { url: "https://example.com" } });
const picture = more => ({ id: "assets/0123456789abcdef.jpg", dim: 30, blur: 0, solid: 86, x: 50, y: 50, ...more });
good("picture", { ...base(), picture: picture() });
for (const id of ["scene:ridge", "scene:not-in-this-version", "assets/00112233aabbccdd.png", "assets/ffffffffffffffff.webp"]) good(`picture-${id}`, { ...base(), picture: picture({ id }) });
good("picture-extra-field", { ...base(), picture: picture({ later: true }) });
good("picture-as-decimal", JSON.stringify({ ...base(), picture: picture() }).replace('"dim":30', '"dim":3.0e1'));
good("unknown-field", { ...base(), futureField: { anything: [1, 2, null] } });
good("t3-managed", { ...base(), managed: true });
good("proto-field", `{"__proto__":{"css":"x"},${JSON.stringify(base()).slice(1)}`);
good("version-as-decimal", JSON.stringify(base()).replace('"version":1', '"version":1.0'));
good("version-as-exponent", JSON.stringify(base()).replace('"version":1', '"version":1e0'));
good("pretty-printed", JSON.stringify(base(), null, 2));
good("spaces-around", `\n\t ${JSON.stringify(base())} \r\n`);
good("escaped-name", JSON.stringify(base()).replace("Night Sky", "Night\\u0020Sky \\ud83c\\udf19"));
good("same-field-twice-last-wins", JSON.stringify(base()).replace('"version":1', '"version":7,"version":1'));
for (const [id, name] of Object.entries({
  one: "N", accents: "Forêt brûlée", japanese: "夜の空", arabic: "سماء الليل", hindi: "रात का आसमान", emoji: "🌙 Moon", family: "👩‍👩‍👧 Home",
  quotes: 'The "Night"', slash: "a/b\\c", angle: "<b>Night</b>", dots: "...", "inner-spaces": "Night  Sky",
})) good(`name-${id}`, { ...base(), name });
for (const id of ["a", "0", "9-lives", "a--b", "a-", "t3-code", "default", "night-sky-2"]) good(`id-${id}`, { ...base(), id });

// Files that are not a theme at all.
for (const [id, text] of Object.entries({
  empty: "", space: "  ", word: "theme", "open-object": "{", "trailing-comma": `${JSON.stringify(base()).slice(0, -1)},}`, "two-objects": `${JSON.stringify(base())}{}`,
  comment: `// theme\n${JSON.stringify(base())}`, "byte-order-mark": `\ufeff${JSON.stringify(base())}`, "single-quotes": "{'version':1}", "not-a-number": '{"version":NaN}',
  "leading-zero": '{"version":01}', "raw-newline-in-text": JSON.stringify(base()).replace("Night Sky", "Night\nSky"), "bad-escape": JSON.stringify(base()).replace("Night Sky", "Night\\xSky"),
  "half-of-a-pair": JSON.stringify(base()).replace("Night Sky", "Night \\ud83c"), "half-of-a-pair-in-an-unknown-field": JSON.stringify({ ...base(), more: "@" }).replace("@", "\\udf19"),
  "half-of-a-pair-in-a-key": JSON.stringify({ ...base(), "@": 1 }).replace("@", "\\udf19"), "number-too-large": JSON.stringify({ ...base(), more: 1 }).replace('"more":1', '"more":1e999'),
  null: "null", array: "[]", number: "1", text: '"theme"', true: "true",
})) bad(`file-${id}`, "file", text);

const wrong = { null: null, number: 5, true: true, array: [], object: {}, "empty-text": "" };
const without = field => Object.fromEntries(Object.entries(base()).filter(([key]) => key !== field));
for (const field of ["version", "id", "name", "appearance", "colors"]) {
  bad(`missing-${field}`, field, without(field));
  for (const [id, value] of Object.entries(wrong)) bad(`${field}-${id}`, field, { ...base(), [field]: value });
}
for (const [id, value] of Object.entries(wrong)) bad(`picture-${id}`, id === "object" ? "picture.id" : "picture", { ...base(), picture: value });
for (const id of ["", 5, null, "ridge", "scene:", "scene:Ridge", "scene:../x", "https://example.com/x.jpg", "data:image/png;base64,AA", "assets/x.jpg", "assets/0123456789ABCDEF.jpg", "assets/0123456789abcdef.svg", "assets/0123456789abcdef.jpg/..", "/assets/0123456789abcdef.jpg", "assets/0123456789abcdef.jpg)"]) bad(`picture-id-is-${id}`, "picture.id", { ...base(), picture: picture({ id }) });
for (const field of ["dim", "blur", "solid", "x", "y"]) for (const value of [-1, 0.5, "5", null]) bad(`picture-${field}-is-${JSON.stringify(value)}`, `picture.${field}`, { ...base(), picture: picture({ [field]: value }) });
for (const field of ["canvas", "accent", "variants", "collection", "syntax", "source"]) {
  for (const [id, value] of Object.entries(wrong)) {
    if (id === "object" && ["variants", "syntax", "source"].includes(field)) continue;
    bad(`${field}-${id}`, field === "collection" && id === "object" ? "collection.id" : field, { ...base(), [field]: value });
  }
}
for (const [id, version] of Object.entries({ zero: 0, two: 2, half: 1.5, text: "1", minus: -1 })) bad(`version-${id}`, "version", { ...base(), version });
for (const [id, css] of Object.entries({
  empty: "", null: null, number: 1, list: ["a{}"], url: "a{background:url(https://example.com/x)}", "url-in-capitals": "a{background:URL(x)}", import: "@import 'x.css';", "import-in-capitals": "@IMPORT 'x.css';",
  src: "a{background:src('x')}", image: "a{background:image('x')}", "image-set": "a{background:-webkit-image-set('x' 1x)}", "cross-fade": "a{background:cross-fade(red, blue)}", "url-in-a-comment": "/* url( */",
  "spelled-another-way": "a{background:\\75 rl(x)}", "spelled-with-a-letter": "a{background:u\\rl(x)}", "backslash-at-the-end": "a{}\\", "backslash-before-a-new-line": "a{content:'\\\n'}",
  "two-backslashes-before-a-letter": "a{content:'\\\\a'}", "two-backslashes-before-a-new-line": "a{content:'\\\\\n'}", "two-backslashes-at-the-end": "a{}\\\\",
})) bad(`css-${id}`, "css", { ...base(), css });
for (const [id, css] of Object.entries({
  rules: "body{display:none}", spaces: " \n", "escaped-sign": ".hover\\:shadow-lg\\/50{color:red}", "escaped-accent": ".\\é{color:red}", variable: ":root{--mine:#fff} a{color:var(--mine)}", "end-of-a-style": "</style><script>alert(1)</script>",
  words: ".curl{} .images{} /* importing sources */", japanese: "/* 夜 */ .chat-markdown{color:red}",
})) good(`css-${id}`, { ...base(), css });
for (const id of ["Night", "night sky", "night_sky", "-night", "nïght", "night/../sky", "night.sky", "night\n", ...rules.reservedIds]) bad(`id-is-${JSON.stringify(id).slice(1, -1)}`, "id", { ...base(), id });
for (const [id, name] of Object.entries({
  space: " ", "space-first": " Night", "space-last": "Night ", "wide-space-last": "Night\u3000", newline: "Night\nSky", tab: "Night\tSky", zero: "Night\u0000", delete: "Night\u007f", "next-line": "Night\u0085Sky",
  "turned-around": "Night \u202egnp.exe", isolate: "\u2066Night\u2069", "left-to-right-mark": "Night\u200e", "arabic-mark": "Night\u061cSky", "zero-width-space": "Ni\u200bght", "word-joiner": "Ni\u2060ght", "soft-hyphen": "Ni\u00adght", "zero-width-no-break": "Ni\ufeffght", "line-separator": "Night\u2028Sky",
})) {
  bad(`name-${id}`, "name", { ...base(), name });
  bad(`collection-label-${id}`, "collection.label", { ...base(), collection: { id: "pack", label: name } });
}
for (const appearance of ["Dark", "system", "auto", "dark "]) bad(`appearance-is-${appearance.trim()}${appearance.length}`, "appearance", { ...base(), appearance });
const colors = {
  short: "#fff", "short-with-alpha": "#fff8", capitals: "#FFFFFF", "no-hash": "ffffff", seven: "#fffffff", nine: "#fffffffff", letters: "#gggggg", word: "red", function: "rgb(0,0,0)", oklch: "oklch(0.5 0.1 20)",
  link: "url(https://example.com/x.png)", variable: "var(--card)", injection: "#ffffff;}body{display:none", space: " #ffffff", newline: "#ffffff\n", "wide-digits": "#１２３４５６", ...wrong,
};
for (const [id, color] of Object.entries(colors)) {
  bad(`color-${id}`, "colors.canvas", { ...base(), colors: { canvas: color } });
  bad(`seed-${id}`, "accent", { ...base(), accent: color });
  bad(`variant-color-${id}`, "variants.light.text", { ...base(), variants: { light: { text: color } } });
  bad(`token-color-${id}`, "syntax.dark.keyword.color", { ...base(), syntax: { dark: { keyword: { color } } } });
}
for (const role of ["Canvas", "background", "--background", "canvas ", "", "constructor", "toString", "text\u0000"]) bad(`role-is-${JSON.stringify(role).slice(1, -1)}`, `colors.${role}`, { ...base(), colors: { [role]: "#ffffff" } });
bad("role-is-proto", "colors.__proto__", JSON.stringify(base()).replace('"canvas":', '"__proto__":"#ffffff","canvas":'));
bad("variant-same-half", "variants.dark", { ...base(), variants: { dark: { canvas: "#000000" } } });
bad("variant-unknown-half", "variants.dim", { ...base(), variants: { dim: { canvas: "#000000" } } });
bad("variant-empty-colors", "variants.light", { ...base(), variants: { light: {} } });
bad("variant-null", "variants.light", { ...base(), variants: { light: null } });
bad("variant-unknown-role", "variants.light.shadow", { ...base(), variants: { light: { shadow: "#000000" } } });
for (const id of ["", "-pack", "a b", "a/b", "päck", 5]) bad(`collection-id-is-${id}`, "collection.id", { ...base(), collection: { id, label: "Pack" } });
bad("collection-no-label", "collection.label", { ...base(), collection: { id: "pack" } });
bad("syntax-unknown-half", "syntax.dim", { ...base(), syntax: { dim: {} } });
bad("syntax-half-null", "syntax.dark", { ...base(), syntax: { dark: null } });
for (const token of ["Keyword", "key word", ".keyword", "", "kéyword", "keyword{}"]) bad(`token-is-${token}`, `syntax.dark.${token}`, { ...base(), syntax: { dark: { [token]: {} } } });
bad("token-proto", "syntax.dark.__proto__", JSON.stringify({ ...base(), syntax: "@" }).replace('"@"', '{"dark":{"__proto__":{}}}'));
bad("token-null", "syntax.dark.keyword", { ...base(), syntax: { dark: { keyword: null } } });
bad("token-unknown-style", "syntax.dark.keyword.background", { ...base(), syntax: { dark: { keyword: { background: "#000000" } } } });
for (const value of ["oblique", 1, null]) bad(`token-style-${value}`, "syntax.dark.keyword.font_style", { ...base(), syntax: { dark: { keyword: { font_style: value } } } });
for (const value of [500, "700", null, 700.5]) bad(`token-weight-${JSON.stringify(value)}`, "syntax.dark.keyword.font_weight", { ...base(), syntax: { dark: { keyword: { font_weight: value } } } });
bad("source-unknown-field", "source.email", { ...base(), source: { email: "a@example.com" } });
for (const field of ["publisher", "license", "copyright", "url"]) {
  for (const [id, value] of Object.entries({ empty: "", null: null, number: 5, "turned-around": "x\u202ey" })) bad(`source-${field}-${id}`, `source.${field}`, { ...base(), source: { [field]: value } });
}
bad("source-license-two-lines", "source.license", { ...base(), source: { license: "MIT\nBSD" } });
bad("source-copyright-only-lines", "source.copyright", { ...base(), source: { copyright: "\n \n" } });
for (const [id, url] of Object.entries({
  http: "http://example.com", script: "javascript:alert(1)", data: "data:text/html,x", file: "file:///etc/passwd", "capital-scheme": "HTTPS://example.com", "no-host": "https:///x", user: "https://bank.com@evil.com/", port: "https://example.com:8443/",
  space: "https://example.com/a b", quote: 'https://example.com/"x', angle: "https://example.com/<x>", backslash: "https://example.com\\x", accents: "https://exämple.com", "dot-host": "https://.com", "no-slash-query": "https://example.com?x",
  "script-before-link": "javascript:alert(1)//https://example.com/", "space-before-link": " https://example.com/", "newline-after-link": "https://example.com/\n",
})) bad(`url-${id}`, "source.url", { ...base(), source: { url } });

// Limits: just inside, just outside.
const nested = levels => `${JSON.stringify(base()).slice(0, -1)},"more":${"[".repeat(levels)}${"]".repeat(levels)}}`;
limit("name-length", "name", { ...base(), name: "n".repeat(rules.maxNameLength) }, { ...base(), name: "n".repeat(rules.maxNameLength + 1) });
limit("name-length-in-emoji", "name", { ...base(), name: "🌙".repeat(rules.maxNameLength / 2) }, { ...base(), name: `${"🌙".repeat(rules.maxNameLength / 2)}n` });
limit("id-length", "id", { ...base(), id: "i".repeat(rules.maxIdLength) }, { ...base(), id: "i".repeat(rules.maxIdLength + 1) });
limit("collection-id-length", "collection.id", { ...base(), collection: { id: "c".repeat(rules.maxCollectionIdLength), label: "Pack" } }, { ...base(), collection: { id: "c".repeat(rules.maxCollectionIdLength + 1), label: "Pack" } });
limit("collection-label-length", "collection.label", { ...base(), collection: { id: "pack", label: "l".repeat(rules.maxNameLength) } }, { ...base(), collection: { id: "pack", label: "l".repeat(rules.maxNameLength + 1) } });
limit("syntax-tokens", "syntax.dark", { ...base(), syntax: { dark: tokens(rules.maxSyntaxTokens) } }, { ...base(), syntax: { dark: tokens(rules.maxSyntaxTokens + 1) } });
limit("syntax-token-length", `syntax.dark.${"t".repeat(rules.maxSyntaxTokenLength + 1)}`, { ...base(), syntax: { dark: { ["t".repeat(rules.maxSyntaxTokenLength)]: {} } } }, { ...base(), syntax: { dark: { ["t".repeat(rules.maxSyntaxTokenLength + 1)]: {} } } });
for (const [field, max] of [["publisher", rules.maxPublisherLength], ["license", rules.maxLicenseLength], ["copyright", rules.maxCopyrightLength]]) {
  limit(`${field}-length`, `source.${field}`, { ...base(), source: { [field]: "p".repeat(max) } }, { ...base(), source: { [field]: "p".repeat(max + 1) } });
}
for (const [field, max] of [["dim", 100], ["blur", rules.maxBlur], ["solid", 100], ["x", 100], ["y", 100]]) {
  limit(`picture-${field}`, `picture.${field}`, { ...base(), picture: picture({ [field]: max }) }, { ...base(), picture: picture({ [field]: max + 1 }) });
}
const scene = length => `scene:${"s".repeat(length)}`;
limit("scene-length", "picture.id", { ...base(), picture: picture({ id: scene(rules.maxSceneLength) }) }, { ...base(), picture: picture({ id: scene(rules.maxSceneLength + 1) }) });
const link = length => `https://example.com/${"u".repeat(length - "https://example.com/".length)}`;
limit("url-length", "source.url", { ...base(), source: { url: link(rules.maxUrlLength) } }, { ...base(), source: { url: link(rules.maxUrlLength + 1) } });
limit("depth", "file", nested(rules.maxDepth - 1), nested(rules.maxDepth));
limit("file-size", "file", base(), base(), [{ padTo: rules.maxFileBytes }, { padTo: rules.maxFileBytes + 1 }]);
limit("css-size", "css", { ...base(), css: "a".repeat(rules.maxCssBytes) }, { ...base(), css: "a".repeat(rules.maxCssBytes + 1) });
limit("css-size-in-bytes", "css", { ...base(), css: "夜".repeat(Math.floor(rules.maxCssBytes / 3)) }, { ...base(), css: "夜".repeat(Math.ceil(rules.maxCssBytes / 3)) });
limit("colors", "colors", { ...base(), colors: { text: "#ffffff" } }, { ...base(), colors: {} });

const ids = new Set(cases.map(item => item.id));
if (ids.size !== cases.length) throw new Error("two cases share an id");
writeFileSync(new URL("cases.ndjson", directory), cases.map(item => `${JSON.stringify(item)}\n`).join(""));
console.log(`${cases.filter(item => item.ok).length} good, ${cases.filter(item => !item.ok).length} bad`);
