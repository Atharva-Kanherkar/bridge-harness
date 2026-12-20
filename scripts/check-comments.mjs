#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

const JS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const RUST_EXTENSIONS = new Set(['.rs']);
const SWIFT_EXTENSIONS = new Set(['.swift']);
const C_EXTENSIONS = new Set(['.c', '.h', '.m', '.mm', '.cpp', '.hpp']);
const CSS_EXTENSIONS = new Set(['.css']);
const PYTHON_EXTENSIONS = new Set(['.py']);
const SHELL_EXTENSIONS = new Set(['.sh', '.bash', '.zsh']);
const SQL_EXTENSIONS = new Set(['.sql']);

const ALL_EXTENSIONS = new Set([
  ...JS_EXTENSIONS,
  ...RUST_EXTENSIONS,
  ...SWIFT_EXTENSIONS,
  ...C_EXTENSIONS,
  ...CSS_EXTENSIONS,
  ...PYTHON_EXTENSIONS,
  ...SHELL_EXTENSIONS,
  ...SQL_EXTENSIONS,
]);

const EXCLUDED_FILES = new Set([
  'cloud/migrations/0001_directory.sql',
  'cloud/migrations/0002_artifacts.sql',
  'cloud/migrations/0003_artifact_sharing.sql',
  'cloud/migrations/0004_ingest_keys.sql',
  'cloud/migrations/0005_owner_assets_pending_owner.sql',
]);

export function isExcludedFile(filePath) {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  return EXCLUDED_FILES.has(normalized);
}

const URL_PATTERN = /https?:\/\/[^\s"'<>`]+/i;

const JS_DIRECTIVE_PATTERNS = [
  /^@vitest-environment\b/,
  /^@ts-(?:expect-error|ignore|nocheck|check)\b/,
  /^\/\s*<reference\b/,
  /^(?:oxlint|eslint)-(?:disable(?:-next-line|-line)?|enable)\b/,
  /^prettier-ignore\b/,
  /^biome-ignore\b/,
  /^(?:v8|c8|istanbul)\s+ignore\b/,
  /^@vite-ignore\b/,
  /^[#@]__PURE__$/,
  /^@jsx(?:ImportSource|Frag)?\b/,
  /^@jest-environment\b/,
  /^raw-error:/,
];

const PYTHON_DIRECTIVE_PATTERNS = [
  /^type:\s*ignore\b/,
  /^noqa\b/i,
  /^ruff:\s*noqa\b/i,
  /^pragma:\s*no\s+cover\b/i,
  /^fmt:\s*(?:off|on|skip)\b/,
  /^(?:-\*-\s*)?coding[:=]\s*[-\w.]+/,
  /^pylint:\s*(?:disable|enable)=/,
  /^pyright:\s*/,
];

const SHELL_DIRECTIVE_PATTERNS = [
  /^shellcheck\b/,
];

const SWIFT_DIRECTIVE_PATTERNS = [
  /^swift-tools-version:/,
  /^swiftlint:/,
];

const CSS_DIRECTIVE_PATTERNS = [
  /^stylelint-(?:disable(?:-next-line|-line)?|enable)\b/,
];

export function languageForFile(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (JS_EXTENSIONS.has(ext)) return 'js';
  if (RUST_EXTENSIONS.has(ext)) return 'rust';
  if (SWIFT_EXTENSIONS.has(ext)) return 'swift';
  if (C_EXTENSIONS.has(ext)) return 'c';
  if (CSS_EXTENSIONS.has(ext)) return 'css';
  if (PYTHON_EXTENSIONS.has(ext)) return 'python';
  if (SHELL_EXTENSIONS.has(ext)) return 'shell';
  if (SQL_EXTENSIONS.has(ext)) return 'sql';
  return null;
}

function stripCommentDelimiters(raw, language) {
  if (raw.startsWith('#!')) return raw;
  if (language === 'python' || language === 'shell') {
    return raw.replace(/^#+/, '').trim();
  }
  if (language === 'sql') {
    if (raw.startsWith('--')) return raw.slice(2).trim();
    if (raw.startsWith('/*') && raw.endsWith('*/')) return raw.slice(2, -2).trim();
  }
  if (raw.startsWith('//')) return raw.slice(2).trim();
  if (raw.startsWith('/*') && raw.endsWith('*/')) {
    return raw
      .slice(2, -2)
      .replace(/^\*+/, '')
      .split('\n')
      .map((line) => line.replace(/^\s*\*\s?/, '').trim())
      .join('\n')
      .trim();
  }
  return raw.trim();
}

export function isAllowedComment(comment, language) {
  if (comment.isShebang) return true;
  if (URL_PATTERN.test(comment.text)) return true;
  const inner = stripCommentDelimiters(comment.text, language);
  if (!inner) return false;

  const patterns =
    language === 'js'
      ? JS_DIRECTIVE_PATTERNS
      : language === 'python'
        ? PYTHON_DIRECTIVE_PATTERNS
        : language === 'shell'
          ? SHELL_DIRECTIVE_PATTERNS
          : language === 'swift'
            ? SWIFT_DIRECTIVE_PATTERNS
            : language === 'css'
              ? CSS_DIRECTIVE_PATTERNS
              : [];

  for (const pattern of patterns) {
    if (pattern.test(inner)) return true;
  }
  if (language === 'js' && inner.includes('\n')) {
    const lines = inner.split('\n').map((line) => line.trim()).filter(Boolean);
    if (lines.length > 0 && lines.every((line) => JS_DIRECTIVE_PATTERNS.some((p) => p.test(line)))) {
      return true;
    }
  }
  return false;
}

function scriptKindForJs(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function extractJsComments(source, filePath) {
  const comments = [];
  const seen = new Set();

  let shebangEnd = 0;
  if (source.startsWith('#!')) {
    const nl = source.indexOf('\n');
    shebangEnd = nl === -1 ? source.length : nl;
    comments.push({
      start: 0,
      end: shebangEnd,
      text: source.slice(0, shebangEnd),
      isBlock: false,
      isShebang: true,
    });
    seen.add(`0:${shebangEnd}`);
  }

  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForJs(filePath),
  );

  const emptyJsxExpressions = [];

  function recordRanges(ranges) {
    if (!ranges) return;
    for (const range of ranges) {
      if (range.pos < shebangEnd) continue;
      const key = `${range.pos}:${range.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      comments.push({
        start: range.pos,
        end: range.end,
        text: source.slice(range.pos, range.end),
        isBlock: range.kind === ts.SyntaxKind.MultiLineCommentTrivia,
        isShebang: false,
      });
    }
  }

  function visit(node) {
    if (ts.isJsxExpression(node) && !node.expression) {
      emptyJsxExpressions.push({
        start: node.getStart(sourceFile),
        end: node.end,
      });
    }
    const children = node.getChildren(sourceFile);
    if (children.length === 0) {
      recordRanges(ts.getLeadingCommentRanges(source, node.pos));
      recordRanges(ts.getTrailingCommentRanges(source, node.end));
      return;
    }
    for (const child of children) {
      visit(child);
    }
  }

  visit(sourceFile);
  comments.sort((a, b) => a.start - b.start);

  for (const expr of emptyJsxExpressions) {
    const inside = comments.filter((c) => c.start >= expr.start && c.end <= expr.end);
    if (inside.length > 0) {
      for (const c of inside) {
        c.jsxContainer = expr;
      }
    }
  }

  return comments;
}

function isIdentChar(ch) {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

function extractRustComments(source) {
  const comments = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      const start = i;
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      const end = i > start && source[i - 1] === '\r' ? i - 1 : i;
      comments.push({ start, end, text: source.slice(start, end), isBlock: false, isShebang: false });
      continue;
    }

    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      comments.push({ start, end: i, text: source.slice(start, i), isBlock: true, isShebang: false });
      continue;
    }

    if (
      (ch === 'r' || ((ch === 'b' || ch === 'c') && next === 'r')) &&
      !isIdentChar(source[i - 1])
    ) {
      let j = ch === 'r' ? i + 1 : i + 2;
      let hashes = 0;
      while (j < len && source[j] === '#') {
        hashes++;
        j++;
      }
      if (j < len && source[j] === '"') {
        j++;
        const closeSeq = '"' + '#'.repeat(hashes);
        const closeIdx = source.indexOf(closeSeq, j);
        i = closeIdx === -1 ? len : closeIdx + closeSeq.length;
        continue;
      }
    }

    if (ch === '"') {
      i++;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
        } else if (source[i] === '"') {
          i++;
          break;
        } else {
          i++;
        }
      }
      continue;
    }

    if (ch === '\'') {
      if (source[i + 1] === '\\') {
        let j = i + 2;
        if (j < len) j++;
        while (j < len && source[j] !== '\'' && source[j] !== '\n' && j - i < 16) j++;
        if (j < len && source[j] === '\'') {
          i = j + 1;
          continue;
        }
      } else if (i + 2 < len && source[i + 1] !== '\n' && source[i + 2] === '\'') {
        i += 3;
        continue;
      }
      i++;
      continue;
    }

    i++;
  }

  return comments;
}

function extractSwiftComments(source) {
  const comments = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      const start = i;
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      const end = i > start && source[i - 1] === '\r' ? i - 1 : i;
      comments.push({ start, end, text: source.slice(start, end), isBlock: false, isShebang: false });
      continue;
    }

    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      comments.push({ start, end: i, text: source.slice(start, i), isBlock: true, isShebang: false });
      continue;
    }

    if (ch === '#' || ch === '"') {
      let hashes = 0;
      let j = i;
      while (j < len && source[j] === '#') {
        hashes++;
        j++;
      }
      if (source.startsWith('"""', j)) {
        const closeSeq = '"""' + '#'.repeat(hashes);
        j += 3;
        while (j < len) {
          if (hashes === 0 && source[j] === '\\') {
            j += 2;
            continue;
          }
          if (source.startsWith(closeSeq, j)) {
            j += closeSeq.length;
            break;
          }
          j++;
        }
        i = j;
        continue;
      }
      if (j < len && source[j] === '"') {
        const closeSeq = '"' + '#'.repeat(hashes);
        const escSeq = '\\' + '#'.repeat(hashes);
        j++;
        while (j < len) {
          if (source.startsWith(escSeq, j)) {
            j += escSeq.length + 1;
            continue;
          }
          if (source.startsWith(closeSeq, j)) {
            j += closeSeq.length;
            break;
          }
          j++;
        }
        i = j;
        continue;
      }
    }

    i++;
  }

  return comments;
}

function extractCComments(source) {
  const comments = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      const start = i;
      i += 2;
      while (i < len) {
        if (source[i] === '\n') {
          if (source[i - 1] === '\\' || (source[i - 1] === '\r' && source[i - 2] === '\\')) {
            i++;
            continue;
          }
          break;
        }
        i++;
      }
      const end = i > start && source[i - 1] === '\r' ? i - 1 : i;
      comments.push({ start, end, text: source.slice(start, end), isBlock: false, isShebang: false });
      continue;
    }

    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      if (i < len) i += 2;
      comments.push({ start, end: i, text: source.slice(start, i), isBlock: true, isShebang: false });
      continue;
    }

    if (ch === '"' || ch === '\'') {
      const quote = ch;
      i++;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
        } else if (source[i] === quote) {
          i++;
          break;
        } else {
          i++;
        }
      }
      continue;
    }

    i++;
  }

  return comments;
}

function extractCssComments(source) {
  const comments = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];

    if (ch === '/' && source[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      if (i < len) i += 2;
      comments.push({ start, end: i, text: source.slice(start, i), isBlock: true, isShebang: false });
      continue;
    }

    if (ch === '"' || ch === '\'') {
      const quote = ch;
      i++;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
        } else if (source[i] === quote) {
          i++;
          break;
        } else {
          i++;
        }
      }
      continue;
    }

    i++;
  }

  return comments;
}

function extractPythonComments(source) {
  const comments = [];
  const len = source.length;
  let i = 0;

  if (source.startsWith('#!')) {
    const nl = source.indexOf('\n');
    const end = nl === -1 ? len : nl;
    comments.push({ start: 0, end, text: source.slice(0, end), isBlock: false, isShebang: true });
    i = end;
  }

  while (i < len) {
    const ch = source[i];

    if (ch === '#') {
      const start = i;
      while (i < len && source[i] !== '\n') i++;
      const end = i > start && source[i - 1] === '\r' ? i - 1 : i;
      comments.push({ start, end, text: source.slice(start, end), isBlock: false, isShebang: false });
      continue;
    }

    if (ch === '"' || ch === '\'') {
      const triple = source[i + 1] === ch && source[i + 2] === ch;
      const delim = triple ? ch + ch + ch : ch;
      i += delim.length;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
        } else if (source.startsWith(delim, i)) {
          i += delim.length;
          break;
        } else {
          i++;
        }
      }
      continue;
    }

    i++;
  }

  return comments;
}

function extractShellComments(source) {
  const comments = [];
  const len = source.length;
  let i = 0;

  if (source.startsWith('#!')) {
    const nl = source.indexOf('\n');
    const end = nl === -1 ? len : nl;
    comments.push({ start: 0, end, text: source.slice(0, end), isBlock: false, isShebang: true });
    i = end;
  }

  let pendingHeredocs = [];

  function consumeHeredocs() {
    while (pendingHeredocs.length > 0 && i < len) {
      const { delimiter, stripTabs } = pendingHeredocs.shift();
      while (i < len) {
        const lineStart = i;
        const nl = source.indexOf('\n', i);
        const lineEnd = nl === -1 ? len : nl;
        let line = source.slice(lineStart, lineEnd);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        const candidate = stripTabs ? line.replace(/^\t+/, '') : line;
        i = nl === -1 ? len : nl + 1;
        if (candidate === delimiter) break;
      }
    }
  }

  while (i < len) {
    const ch = source[i];

    if (ch === '\n') {
      i++;
      if (pendingHeredocs.length > 0) consumeHeredocs();
      continue;
    }

    if (ch === '\\') {
      i += 2;
      continue;
    }

    if (ch === '\'') {
      i++;
      while (i < len && source[i] !== '\'') i++;
      if (i < len) i++;
      continue;
    }

    if (ch === '"') {
      i++;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
        } else if (source[i] === '"') {
          i++;
          break;
        } else {
          i++;
        }
      }
      continue;
    }

    if (ch === '$' && source[i + 1] === '{') {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (source[i] === '\\') {
          i += 2;
        } else if (source[i] === '$' && source[i + 1] === '{') {
          depth++;
          i += 2;
        } else if (source[i] === '}') {
          depth--;
          i++;
        } else {
          i++;
        }
      }
      continue;
    }

    if (ch === '<' && source[i + 1] === '<' && source[i + 2] !== '<') {
      let j = i + 2;
      let stripTabs = false;
      if (source[j] === '-') {
        stripTabs = true;
        j++;
      }
      while (j < len && (source[j] === ' ' || source[j] === '\t')) j++;
      let delimiter = '';
      if (source[j] === '\'' || source[j] === '"') {
        const q = source[j++];
        while (j < len && source[j] !== q && source[j] !== '\n') delimiter += source[j++];
        if (source[j] === q) j++;
      } else {
        while (j < len && !/[\s;&|<>()]/.test(source[j])) {
          if (source[j] === '\\' && j + 1 < len) {
            j++;
          }
          delimiter += source[j++];
        }
      }
      if (delimiter.length > 0) {
        pendingHeredocs.push({ delimiter, stripTabs });
        i = j;
        continue;
      }
    }

    if (ch === '#') {
      const prev = source[i - 1];
      const canStartComment =
        i === 0 || prev === '\n' || prev === '\r' || prev === ' ' || prev === '\t' ||
        prev === ';' || prev === '&' || prev === '|' || prev === '(' || prev === ')';
      if (canStartComment) {
        const start = i;
        while (i < len && source[i] !== '\n') i++;
        const end = i > start && source[i - 1] === '\r' ? i - 1 : i;
        comments.push({ start, end, text: source.slice(start, end), isBlock: false, isShebang: false });
        continue;
      }
    }

    i++;
  }

  return comments;
}

function extractSqlComments(source) {
  const comments = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '-' && next === '-') {
      const start = i;
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      const end = i > start && source[i - 1] === '\r' ? i - 1 : i;
      comments.push({ start, end, text: source.slice(start, end), isBlock: false, isShebang: false });
      continue;
    }

    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      if (i < len) i += 2;
      comments.push({ start, end: i, text: source.slice(start, i), isBlock: true, isShebang: false });
      continue;
    }

    if (ch === '\'' || ch === '"') {
      const quote = ch;
      i++;
      while (i < len) {
        if (source[i] === quote && source[i + 1] === quote) {
          i += 2;
        } else if (source[i] === quote) {
          i++;
          break;
        } else {
          i++;
        }
      }
      continue;
    }

    i++;
  }

  return comments;
}

export function extractComments(source, filePath) {
  const language = languageForFile(filePath);
  if (!language) return [];
  if (language === 'js') {
    if (!source.includes('//') && !source.includes('/*') && !source.startsWith('#!')) return [];
    return extractJsComments(source, filePath);
  }
  if (language === 'rust') {
    if (!source.includes('//') && !source.includes('/*')) return [];
    return extractRustComments(source);
  }
  if (language === 'swift') {
    if (!source.includes('//') && !source.includes('/*')) return [];
    return extractSwiftComments(source);
  }
  if (language === 'c') {
    if (!source.includes('//') && !source.includes('/*')) return [];
    return extractCComments(source);
  }
  if (language === 'css') {
    if (!source.includes('/*')) return [];
    return extractCssComments(source);
  }
  if (language === 'python') {
    if (!source.includes('#')) return [];
    return extractPythonComments(source);
  }
  if (language === 'shell') {
    if (!source.includes('#')) return [];
    return extractShellComments(source);
  }
  if (language === 'sql') {
    if (!source.includes('--') && !source.includes('/*')) return [];
    return extractSqlComments(source);
  }
  return [];
}

function lineNumberAt(source, offset) {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (source[i] === '\n') line++;
  }
  return line;
}

export function findDisallowedComments(source, filePath) {
  if (isExcludedFile(filePath)) return [];
  const language = languageForFile(filePath);
  if (!language) return [];
  const comments = extractComments(source, filePath);
  const violations = [];
  for (const comment of comments) {
    if (!isAllowedComment(comment, language)) {
      violations.push({
        ...comment,
        line: lineNumberAt(source, comment.start),
      });
    }
  }
  return violations;
}

function needsSeparatorSpace(leftChar, rightChar) {
  if (!leftChar || !rightChar) return false;
  const word = /[A-Za-z0-9_$]/;
  if (word.test(leftChar) && word.test(rightChar)) return true;
  if (leftChar === '/' && (rightChar === '/' || rightChar === '*')) return true;
  if (leftChar === '+' && rightChar === '+') return true;
  if (leftChar === '-' && rightChar === '-') return true;
  return false;
}

export function stripDisallowedComments(source, filePath) {
  if (isExcludedFile(filePath)) return source;
  const language = languageForFile(filePath);
  if (!language) return source;
  const allComments = extractComments(source, filePath);
  const disallowed = allComments.filter((c) => !isAllowedComment(c, language));
  if (disallowed.length === 0) return source;

  const disallowedSet = new Set(disallowed);
  const jsxHandled = new Set();
  const spans = [];

  for (const comment of disallowed) {
    if (comment.jsxContainer) {
      const key = `${comment.jsxContainer.start}:${comment.jsxContainer.end}`;
      if (jsxHandled.has(key)) continue;
      const allInside = allComments.filter(
        (c) => c.start >= comment.jsxContainer.start && c.end <= comment.jsxContainer.end,
      );
      if (allInside.every((c) => disallowedSet.has(c))) {
        jsxHandled.add(key);
        spans.push({ start: comment.jsxContainer.start, end: comment.jsxContainer.end });
        continue;
      }
    }
    spans.push({ start: comment.start, end: comment.end });
  }

  spans.sort((a, b) => a.start - b.start);

  const merged = [];
  for (const span of spans) {
    const prev = merged[merged.length - 1];
    if (prev && span.start <= prev.end) {
      prev.end = Math.max(prev.end, span.end);
    } else {
      merged.push({ ...span });
    }
  }

  const removeMask = new Uint8Array(source.length);
  const insertSpaceAt = new Set();

  for (const span of merged) {
    for (let i = span.start; i < span.end; i++) removeMask[i] = 1;
  }

  let out = '';
  let lineStart = 0;
  let removedAnyFullLine = false;
  const lineRanges = [];
  for (let i = 0; i <= source.length; i++) {
    if (i === source.length || source[i] === '\n') {
      lineRanges.push({ start: lineStart, end: i, hasNewline: i < source.length });
      lineStart = i + 1;
    }
  }

  const keptLines = [];
  for (const line of lineRanges) {
    let hadRemoved = false;
    let hasKeptNonWs = false;
    for (let i = line.start; i < line.end; i++) {
      if (removeMask[i]) {
        hadRemoved = true;
      } else if (source[i] !== ' ' && source[i] !== '\t' && source[i] !== '\r') {
        hasKeptNonWs = true;
      }
    }

    if (hadRemoved && !hasKeptNonWs) {
      removedAnyFullLine = true;
      continue;
    }

    if (!hadRemoved) {
      keptLines.push(source.slice(line.start, line.end));
      continue;
    }

    let rebuilt = '';
    let idx = line.start;
    while (idx < line.end) {
      if (!removeMask[idx]) {
        rebuilt += source[idx];
        idx++;
        continue;
      }
      const gapStart = idx;
      while (idx < line.end && removeMask[idx]) idx++;
      const leftChar = rebuilt.length > 0 ? rebuilt[rebuilt.length - 1] : '';
      const rightChar = idx < line.end ? source[idx] : '';
      if (needsSeparatorSpace(leftChar, rightChar)) {
        rebuilt += ' ';
      } else if (leftChar === ' ' && rightChar === ' ') {
        idx++;
      }
      void gapStart;
    }

    rebuilt = rebuilt.replace(/[ \t]+$/, '');
    keptLines.push(rebuilt);
  }

  void insertSpaceAt;

  const cleaned = [];
  for (let i = 0; i < keptLines.length; i++) {
    const line = keptLines[i];
    if (removedAnyFullLine && line === '' && cleaned.length > 0 && cleaned[cleaned.length - 1] === '') {
      continue;
    }
    cleaned.push(line);
  }

  if (removedAnyFullLine) {
    while (cleaned.length > 0 && cleaned[0] === '') {
      if (source.startsWith('\n') || source.startsWith('\r\n')) break;
      cleaned.shift();
    }
  }

  const trailingNewline = source.endsWith('\n');
  out = cleaned.join('\n');
  if (trailingNewline && !out.endsWith('\n') && out.length > 0) {
    out += '\n';
  }
  return out;
}

function listTrackedFiles(root) {
  const output = execFileSync('git', ['ls-files', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
  return output
    .split('\0')
    .filter(Boolean)
    .filter((file) => !isExcludedFile(file) && ALL_EXTENSIONS.has(extname(file).toLowerCase()));
}

function main(argv) {
  const stripMode = argv.includes('--strip');
  const explicitFiles = argv.filter((arg) => !arg.startsWith('--'));
  const files = explicitFiles.length > 0 ? explicitFiles : listTrackedFiles(projectRoot);

  if (stripMode) {
    let modified = 0;
    for (const relPath of files) {
      const fullPath = join(projectRoot, relPath);
      const original = readFileSync(fullPath, 'utf8');
      const stripped = stripDisallowedComments(original, relPath);
      if (stripped !== original) {
        writeFileSync(fullPath, stripped, 'utf8');
        modified++;
      }
    }
    console.log(`Stripped disallowed comments from ${modified} file(s).`);
    return 0;
  }

  const allViolations = [];
  for (const relPath of files) {
    const fullPath = join(projectRoot, relPath);
    const source = readFileSync(fullPath, 'utf8');
    const violations = findDisallowedComments(source, relPath);
    for (const v of violations) {
      allViolations.push({ file: relPath, line: v.line, text: v.text });
    }
  }

  if (allViolations.length > 0) {
    const limit = 100;
    console.error(`Comment check failed: ${allViolations.length} disallowed comment(s) found.`);
    for (const v of allViolations.slice(0, limit)) {
      const preview = v.text.replace(/\s+/g, ' ').slice(0, 100);
      console.error(`  ${v.file}:${v.line}  ${preview}`);
    }
    if (allViolations.length > limit) {
      console.error(`  ... and ${allViolations.length - limit} more.`);
    }
    console.error(
      '\nCode comments are blocked across the repo. Only URL comments (referencing an external dependency) and mandatory tool directives are allowed.',
    );
    return 1;
  }

  console.log(`Comment check passed (${files.length} files checked).`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(main(process.argv.slice(2)));
}
