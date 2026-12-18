import { createHighlighterCore, type HighlighterCore, type LanguageInput } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";

const CANONICAL_LANGS = new Set([
  "bash", "c", "cpp", "csharp", "css", "dart", "diff", "dockerfile", "elixir", "go",
  "graphql", "ini", "java", "javascript", "json", "kotlin", "lua", "makefile",
  "markdown", "objectivec", "perl", "php", "protobuf", "python", "ruby", "rust",
  "scala", "scss", "sql", "swift", "typescript", "xml", "yaml",
]);

const LANG_ALIASES: Record<string, string> = {
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  py: "python", rs: "rust", sh: "bash", zsh: "bash", shell: "bash", console: "bash",
  yml: "yaml", html: "xml", vue: "xml", svelte: "xml", md: "markdown",
  "c++": "cpp", objc: "objectivec", patch: "diff", toml: "ini",
  rb: "ruby", kt: "kotlin", kts: "kotlin", cs: "csharp", ex: "elixir", exs: "elixir",
  gql: "graphql", pl: "perl", sass: "scss", m: "objectivec", mm: "objectivec",
  h: "c", hpp: "cpp", cc: "cpp", cxx: "cpp", proto: "protobuf", make: "makefile",
  jsonc: "json", json5: "json", ndjson: "json", mdx: "markdown", plaintext: "", text: "",
};

const SHIKI_GRAMMAR_FOR: Partial<Record<string, string>> = {
  objectivec: "objective-c",
  ini: "toml",
  javascript: "jsx",
  typescript: "tsx",
};

const LANG_LOADERS: Record<string, () => LanguageInput> = {
  bash: () => import("shiki/langs/bash.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  dart: () => import("shiki/langs/dart.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  dockerfile: () => import("shiki/langs/dockerfile.mjs"),
  elixir: () => import("shiki/langs/elixir.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  graphql: () => import("shiki/langs/graphql.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  lua: () => import("shiki/langs/lua.mjs"),
  makefile: () => import("shiki/langs/makefile.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  "objective-c": () => import("shiki/langs/objective-c.mjs"),
  perl: () => import("shiki/langs/perl.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  protobuf: () => import("shiki/langs/protobuf.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  scala: () => import("shiki/langs/scala.mjs"),
  scss: () => import("shiki/langs/scss.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
};

const FILENAME_LANGS: Record<string, string> = {
  dockerfile: "dockerfile", containerfile: "dockerfile",
  makefile: "makefile", gnumakefile: "makefile", justfile: "makefile",
  gemfile: "ruby", rakefile: "ruby", podfile: "ruby", brewfile: "ruby",
  ".bashrc": "bash", ".zshrc": "bash", ".bash_profile": "bash", ".profile": "bash",
  ".env": "ini", ".editorconfig": "ini",
};

export function languageFromPath(path: string): string {
  const name = path.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (!name) return "";
  const byName = FILENAME_LANGS[name];
  if (byName) return normalizeLang(byName);
  const dot = name.lastIndexOf(".");
  if (dot > 0) {
    const direct = normalizeLang(name.slice(dot + 1));
    if (direct) return direct;
    const inner = name.slice(0, dot);
    const innerDot = inner.lastIndexOf(".");
    if (innerDot > 0) return normalizeLang(inner.slice(innerDot + 1));
  }
  return "";
}

export function normalizeLang(lang: string): string {
  const key = lang.trim().toLowerCase();
  if (!key) return "";
  const aliased = LANG_ALIASES[key] ?? key;
  return CANONICAL_LANGS.has(aliased) ? aliased : "";
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const DIFF_LINE = /^(\+\+\+|---|@@|\+[^+]|-[^-])/m;

export function looksLikeDiff(text: string): boolean {
  if (!text) return false;
  const sample = text.slice(0, 4000);
  if (/^@@ /m.test(sample)) return true;
  if (/^(diff --git|--- |\+\+\+ )/m.test(sample)) return true;
  const lines = sample.split("\n").filter(line => line.length > 0);
  if (lines.length < 3) return false;
  const diffLines = lines.filter(line => DIFF_LINE.test(line));
  return diffLines.length >= 3 && diffLines.length / lines.length > 0.4;
}

const SCOPE_THEME = "github-dark";

let corePromise: Promise<HighlighterCore> | null = null;
function core(): Promise<HighlighterCore> {
  corePromise ??= createHighlighterCore({
    engine: createJavaScriptRegexEngine(),
    themes: [import("shiki/themes/github-dark.mjs")],
    langs: [],
  });
  return corePromise;
}

function shikiLangFor(language: string): string {
  return SHIKI_GRAMMAR_FOR[language] ?? language;
}

async function highlighterFor(shikiLang: string): Promise<HighlighterCore | null> {
  const loader = LANG_LOADERS[shikiLang];
  if (!loader) return null;
  try {
    const highlighter = await core();
    await highlighter.loadLanguage(loader());
    return highlighter;
  } catch {
    return null;
  }
}

interface ScopedToken {
  content: string;
  explanation?: { content: string; scopes: { scopeName: string }[] }[];
}

const SCOPE_RULES: [prefix: string, className: string][] = [
  ["punctuation.definition.comment", "stx-comment"],
  ["punctuation.definition.string", "stx-string"],
  ["comment", "stx-comment"],
  ["markup.inserted", "stx-addition"],
  ["markup.deleted", "stx-deletion"],
  ["markup.bold", "stx-strong"],
  ["markup.italic", "stx-emphasis"],
  ["markup.strikethrough", "stx-strike"],
  ["markup.heading", "stx-heading"],
  ["markup.underline.link", "stx-link"],
  ["punctuation.definition.raw", "stx-string"],
  ["markup.inline.raw", "stx-string"],
  ["entity.name.section", "stx-heading"],
  ["constant.character.escape", "stx-regex"],
  ["constant.regexp", "stx-regex"],
  ["string", "stx-string"],
  ["constant.numeric", "stx-number"],
  ["constant.language", "stx-number"],
  ["constant.character", "stx-number"],
  ["constant.other", "stx-number"],
  ["storage.type.function.arrow", "stx-operator"],
  ["storage.type", "stx-keyword"],
  ["storage.modifier", "stx-keyword"],
  ["keyword.operator", "stx-operator"],
  ["keyword", "stx-keyword"],
  ["entity.name.function", "stx-function"],
  ["entity.name.namespace", "stx-type"],
  ["support.function", "stx-function"],
  ["entity.name.tag", "stx-tag"],
  ["support.class.component", "stx-tag"],
  ["entity.other.attribute-name", "stx-property"],
  ["entity.name.type", "stx-type"],
  ["entity.name.class", "stx-type"],
  ["entity.other.inherited-class", "stx-type"],
  ["support.type", "stx-type"],
  ["support.class", "stx-type"],
  ["punctuation.accessor", "stx-punct"],
  ["punctuation", "stx-punct"],
  ["variable.parameter", "stx-param"],
  ["variable.other.enummember", "stx-number"],
  ["variable.language", "stx-keyword"],
  ["variable.other.property", "stx-property"],
  ["variable.other.object.property", "stx-property"],
  ["support.variable.property", "stx-property"],
  ["meta.object-literal.key", "stx-property"],
  ["variable.function", "stx-function"],
  ["variable", "stx-variable"],
  ["invalid", "stx-invalid"],
];

export const SYNTAX_CLASSES: string[] = [
  "stx-comment", "stx-keyword", "stx-string", "stx-regex", "stx-number",
  "stx-function", "stx-type", "stx-tag", "stx-property", "stx-variable",
  "stx-param", "stx-operator", "stx-punct", "stx-meta", "stx-invalid",
  "stx-link", "stx-heading", "stx-emphasis", "stx-strong", "stx-strike",
  "stx-addition", "stx-deletion",
];

function classifyScopes(scopes: string[]): string | null {
  if (scopes.some(scope => scope === "string.regexp" || scope.startsWith("string.regexp."))) return "stx-regex";
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    const scope = scopes[i];
    const rule = SCOPE_RULES.find(([prefix]) => scope === prefix || scope.startsWith(`${prefix}.`));
    if (rule) return rule[1];
  }
  return null;
}

function wrap(text: string, className: string | null): string {
  const body = escapeHtml(text);
  return className ? `<span class="${className}">${body}</span>` : body;
}

function tokenToHtml(token: ScopedToken): string {
  const entries = token.explanation;
  if (entries?.length && entries.reduce((total, entry) => total + entry.content.length, 0) === token.content.length) {
    return entries.map(entry => wrap(entry.content, classifyScopes(entry.scopes.map(scope => scope.scopeName)))).join("");
  }
  const scopes = entries?.flatMap(entry => entry.scopes.map(scope => scope.scopeName)) ?? [];
  return wrap(token.content, classifyScopes(scopes));
}

function linesToHtml(lines: ScopedToken[][]): string[] {
  return lines.map(line => line.map(tokenToHtml).join(""));
}

export const MAX_HIGHLIGHT_CHARS = 50_000;

export const COLORIZE_DEBOUNCE_MS = 200;

export async function colorizeCode(code: string, lang: string): Promise<string> {
  const language = normalizeLang(lang);
  if (!language || code.length > MAX_HIGHLIGHT_CHARS) return escapeHtml(code);
  const shikiLang = shikiLangFor(language);
  const highlighter = await highlighterFor(shikiLang);
  if (!highlighter) return escapeHtml(code);
  try {
    const { tokens } = highlighter.codeToTokens(code, { lang: shikiLang, theme: SCOPE_THEME, includeExplanation: true });
    return linesToHtml(tokens).join("\n");
  } catch {
    return escapeHtml(code);
  }
}

export type DiffRowKind = "add" | "del" | "context" | "hunk" | "meta";

export interface DiffRow {
  kind: DiffRowKind;
  html: string;
  oldLine: number | null;
  newLine: number | null;
}

const PATCH_HEADER = /^(diff --git |index |--- |\+\+\+ |old mode |new mode |new file |deleted file |similarity index |dissimilarity index |rename |copy |Binary files |GIT binary patch)/;
const FILE_HEADER = /^diff --git /;
const HUNK_HEADER = /^@@+ (?:-(\d+)(?:,(\d+))? )?\+(\d+)(?:,(\d+))? @@/;

interface ParsedPatch {
  rows: DiffRow[];
  oldSide: string[];
  newSide: string[];
  source: (({ side: "old" | "new"; index: number }) | null)[];
  language: string;
}

function parsePatch(patch: string, path: string): ParsedPatch {
  const raw = patch.split("\n");
  while (raw.length && raw[raw.length - 1] === "") raw.pop();
  if (!raw.length) return { rows: [], oldSide: [], newSide: [], source: [], language: "" };

  const language = patch.length > MAX_HIGHLIGHT_CHARS ? "" : languageFromPath(path);
  const rows: DiffRow[] = [];
  const oldSide: string[] = [];
  const newSide: string[] = [];
  const source: ParsedPatch["source"] = [];
  let oldNo = 0;
  let newNo = 0;
  let oldLeft = 0;
  let newLeft = 0;

  const push = (row: DiffRow, from: ParsedPatch["source"][number]) => {
    rows.push(row);
    source.push(from);
  };
  const meta = (line: string) =>
    push({ kind: "meta", html: escapeHtml(line), oldLine: null, newLine: null }, null);

  for (const line of raw) {
    const hunk = HUNK_HEADER.exec(line);
    if (hunk) {
      oldNo = Number(hunk[1] ?? 0);
      newNo = Number(hunk[3]);
      oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
      push({ kind: "hunk", html: escapeHtml(line), oldLine: null, newLine: null }, null);
      continue;
    }
    if (FILE_HEADER.test(line)) {
      oldLeft = 0;
      newLeft = 0;
      meta(line);
      continue;
    }
    const inside = oldLeft > 0 || newLeft > 0;
    if (line.startsWith("\\") || (!inside && PATCH_HEADER.test(line))) {
      meta(line);
      continue;
    }
    const marker = line[0] ?? " ";
    if (!inside && marker !== "+" && marker !== "-" && marker !== " ") {
      meta(line);
      continue;
    }
    const body = line.slice(1);
    if (marker === "+") {
      push({ kind: "add", html: escapeHtml(body), oldLine: null, newLine: inside ? newNo++ : null }, { side: "new", index: newSide.length });
      newSide.push(body);
      if (inside) newLeft -= 1;
    } else if (marker === "-") {
      push({ kind: "del", html: escapeHtml(body), oldLine: inside ? oldNo++ : null, newLine: null }, { side: "old", index: oldSide.length });
      oldSide.push(body);
      if (inside) oldLeft -= 1;
    } else {
      push({ kind: "context", html: escapeHtml(body), oldLine: inside ? oldNo++ : null, newLine: inside ? newNo++ : null }, { side: "new", index: newSide.length });
      oldSide.push(body);
      newSide.push(body);
      if (inside) { oldLeft -= 1; newLeft -= 1; }
    }
  }

  return { rows, oldSide, newSide, source, language };
}

export function highlightPatch(patch: string, path = ""): DiffRow[] {
  return parsePatch(patch, path).rows;
}

async function highlightLines(lines: string[], language: string): Promise<string[] | null> {
  if (!lines.length) return [];
  const shikiLang = shikiLangFor(language);
  const highlighter = await highlighterFor(shikiLang);
  if (!highlighter) return null;
  const code = lines.join("\n");
  try {
    const { tokens } = highlighter.codeToTokens(code, { lang: shikiLang, theme: SCOPE_THEME, includeExplanation: true });
    const html = linesToHtml(tokens);
    return html.length === lines.length ? html : null;
  } catch {
    return null;
  }
}

export async function colorizePatch(patch: string, path = ""): Promise<DiffRow[]> {
  const parsed = parsePatch(patch, path);
  if (!parsed.language) return parsed.rows;
  const [oldHtml, newHtml] = await Promise.all([
    highlightLines(parsed.oldSide, parsed.language),
    highlightLines(parsed.newSide, parsed.language),
  ]);
  if (!oldHtml && !newHtml) return parsed.rows;
  parsed.rows.forEach((row, index) => {
    const from = parsed.source[index];
    if (!from) return;
    const html = from.side === "old" ? oldHtml : newHtml;
    if (html) row.html = html[from.index] ?? row.html;
  });
  return parsed.rows;
}
