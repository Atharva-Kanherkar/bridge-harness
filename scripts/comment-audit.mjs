#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

import { compareCounts, totals } from './clippy-ratchet.mjs';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const baselinePath = join(projectRoot, 'comment-baseline.json');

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

const EXCLUDED_PREFIXES = [
  'src/protocol/generated/',
  'testing/fixtures/import/',
];

const EXCLUDED_FILES = new Set([
  'cloud/migrations/0001_directory.sql',
  'cloud/migrations/0002_artifacts.sql',
  'cloud/migrations/0003_artifact_sharing.sql',
  'cloud/migrations/0004_ingest_keys.sql',
  'cloud/migrations/0005_owner_assets_pending_owner.sql',
]);

export const RULES = {
  'comment/workaround':
    'Remove workaround/hack/TODO markers and fix the root cause instead.',
  'comment/unexplained-suppression':
    'Fix the underlying error instead of suppressing it, or document why inline (e.g. `-- <why>`).',
  'comment/commented-out-code':
    'Delete commented-out code; git history preserves old implementations.',
  'comment/divider':
    'Remove decorative ASCII/Unicode section dividers and banners.',
  'comment/issue-reference':
    'State the invariant directly instead of citing PR, issue, or review numbers in code.',
  'comment/futile-narration':
    'Remove empty, closing-brace, generic-label, or redundant narration comments that restate the code.',
};

export function isExcludedFile(filePath) {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (EXCLUDED_FILES.has(normalized)) return true;
  return EXCLUDED_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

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

const URL_GLOBAL_RE = /https?:\/\/[^\s"'<>`)\]]+/gi;
const INLINE_CODE_SPAN_RE = /`[^`\n]+`/g;
const SAFETY_PREFIX_RE = /^SAFETY\s*:/i;

const JS_NON_SUPPRESSION_DIRECTIVE_RE =
  /^(?:@vitest-environment\b|\/\s*<reference\b|(?:oxlint|eslint)-enable\b|prettier-ignore\b|biome-ignore\b|(?:v8|c8|istanbul)\s+ignore\b|@vite-ignore\b|[#@]__PURE__$|@jsx(?:ImportSource|Frag)?\b|@jest-environment\b|raw-error:)/;
const JS_SUPPRESSION_RE =
  /^(?:@ts-(?:ignore|nocheck|expect-error)\b|(?:oxlint|eslint)-disable(?:-next-line|-line)?\b)/;

const PYTHON_NON_SUPPRESSION_DIRECTIVE_RE =
  /^(?:pragma:\s*no\s+cover\b|fmt:\s*(?:off|on|skip)\b|(?:-\*-\s*)?coding[:=]\s*[-\w.]+|pylint:\s*enable=)/i;
const PYTHON_SUPPRESSION_RE =
  /^(?:type:\s*ignore\b|noqa\b|ruff:\s*noqa\b|pylint:\s*disable=|pyright:\s*ignore\b)/i;

const SHELL_DIRECTIVE_RE = /^shellcheck\b/;
const SWIFT_DIRECTIVE_RE = /^(?:swift-tools-version:|swiftlint:)/;
const CSS_DIRECTIVE_RE = /^stylelint-(?:disable(?:-next-line|-line)?|enable)\b/;

const WORKAROUND_CASE_SENSITIVE_MARKERS = /\b(?:TODO|FIXME|XXX|HACK|KLUDGE)\b/;
const WORKAROUND_PROSE_RE =
  /\b(?:todo|fixme|hack|kludge)\s*[:(]|\b(?:hacky|kludgy|workaround|band-?aid|monkey[- ]?patch|paper(?:s|ing)?\s+over)\b|\b(?:quick|dirty|ugly|temporary|temp)\s+(?:hack|fix|patch|workaround|bypass|stub)\b|\bfor\s+now\b/i;

const DIVIDER_PURE_RE = /^[-=~*#_─═•·+]{4,}$/;
const DIVIDER_BANNER_RE =
  /^(?:[-=~*#─═]{3,}\s*\S.*\S\s*[-=~*#─═]{3,}|[-=~*#─═]{2,}\s+\S.*\S\s+[-=~*#─═]{6,})$/;

const EXPLICIT_ISSUE_REF_RE =
  /\(\s*#[1-9]\d{1,5}(?:\s+(?:review|fix|pr|issue|followup|follow-up))?\s*\)|\b(?:PR|pull\s+request|issue|epic|ticket|review)\s*#[1-9]\d{1,5}\b/i;
const BARE_ISSUE_REF_RE = /(?<![A-Za-z0-9_&#])#[1-9]\d{1,4}(?![0-9a-zA-Z_])/;

const CLOSING_BRACE_LABEL_RE =
  /^(?:end(?:\s+of)?\s+(?:if|else|for|while|loop|match|switch|fn|function|method|class|struct|impl|mod|module|namespace|block|try|catch|case|section)|\}\s*)$/i;

const GENERIC_SECTION_LABEL_RE =
  /^(?:(?:helper|utility)\s+functions?|helpers?|utils?|utilities|constants?|types?|interfaces?|props?|state|hooks?|effects?|handlers?|callbacks?|render|imports?|exports?|getters?|setters?|constructor|methods?|fields?|properties|variables?|setup|teardown|cleanup|tests?|unit\s+tests?|main|init(?:ialize)?|end)$/i;

const JS_CODE_LINE_RE =
  /^(?:export\s+)?(?:(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*.+|(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\(|(?:interface|type|class|enum)\s+[A-Z][\w$]*\s*(?:<[^>]+>)?\s*(?:=|\{|extends|implements)|import\s+(?:type\s+)?(?:\{[^}]+\}|\*\s+as\s+\w+|\w+)\s+from\s+['"]|return\s+[^;]+;|throw\s+new\s+\w+\(|await\s+[a-zA-Z_$][\w$.]*\([^)]*\)\s*;?|console\.(?:log|warn|error|debug|info|trace)\s*\(|(?:if|for|while|switch)\s*\([^)]+\)\s*\{|\}\s*else(?:\s+if\s*\([^)]+\))?\s*\{)/;

const RUST_CODE_LINE_RE =
  /^(?:pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|mod|use|type|const|static)\s+\w+|(?:async\s+)?fn\s+[a-z_]\w*\s*(?:<[^>]*>)?\s*\(|let\s+(?:mut\s+)?[a-z_]\w*\s*(?::[^=]+)?=\s*.+;|use\s+[a-z_][\w:]+(?:::\{[^}]+\})?;|(?:println|eprintln|dbg|print|eprint)!\s*\(|(?:if|while)\s+.+\{\s*$|for\s+\w+\s+in\s+.+\{\s*$)/;

const PYTHON_CODE_LINE_RE =
  /^(?:def\s+[a-z_]\w*\s*\([^)]*\)\s*:|class\s+[A-Z]\w*\s*(?:\([^)]*\))?\s*:|from\s+[\w.]+\s+import\s+\w+|import\s+[\w.]+(?:\s+as\s+\w+)?$|print\s*\(.+\)$)/;

const SWIFT_C_CODE_LINE_RE =
  /^(?:(?:public|private|internal|fileprivate|open)\s+(?:func|struct|class|enum|let|var)\s+\w+|func\s+\w+\s*\(|#include\s+[<"]|printf\s*\(|NSLog\s*\()/;

const GENERIC_CALL_STMT_RE = /^[a-zA-Z_$][\w$.:]*\([^()]*\)\s*;$/;

const NARRATION_ACTION_VERBS = new Set([
  'set', 'sets', 'get', 'gets', 'return', 'returns', 'check', 'checks',
  'create', 'creates', 'update', 'updates', 'call', 'calls', 'invoke', 'invokes',
  'add', 'adds', 'remove', 'removes', 'delete', 'deletes', 'render', 'renders',
  'handle', 'handles', 'init', 'initialize', 'initializes', 'define', 'defines',
  'declare', 'declares', 'fetch', 'fetches', 'load', 'loads', 'save', 'saves',
  'build', 'builds', 'parse', 'parses', 'format', 'formats', 'convert', 'converts',
  'compute', 'computes', 'calculate', 'calculates', 'make', 'makes', 'run', 'runs',
  'execute', 'executes', 'start', 'starts', 'stop', 'stops', 'end', 'ends',
  'close', 'closes', 'open', 'opens', 'clear', 'clears', 'reset', 'resets',
  'increment', 'decrement', 'log', 'logs', 'print', 'prints', 'throw', 'throws',
  'emit', 'emits', 'send', 'sends', 'dispatch', 'pass', 'use', 'read', 'write',
  'import', 'imports', 'export', 'exports',
]);

const NARRATION_STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'to', 'of', 'in',
  'on', 'for', 'with', 'from', 'by', 'at', 'as', 'if', 'it', 'its', 'this',
  'that', 'these', 'those', 'or', 'and', 'do', 'does', 'into', 'onto', 'out',
  'up', 'all', 'new', 'old', 'our', 'their', 'here', 'now', 'then',
  ...NARRATION_ACTION_VERBS,
]);

const WHY_SIGNAL_RE =
  /\b(?:not|no|never|none|only|without|unless|until|instead|rather|must|cannot|can't|won't|doesn't|don't|isn't|aren't|already|still|even|though|although|before|after|during|when|while|because|since|otherwise|avoid|prevent|ensure|invariant|order|race|deadlock|bug|quirk|webkit|safari|macos|linux|windows|sqlite|tauri|react|ios|swift|rfc|spec|security|csrf|csp|xss|safety|note|caveat|warning|important|why|sync|atomic|lock|thread|async|stale|flush|drop|leak|crash|panic|hang|blocking|blocks|timeout|retry|fallback|compat|legacy|deprecated|protocol|wire|schema|byte|utf-?8|limit|cap|bound|max|min|inclusive|exclusive|regex|escape|matches|mirrors|duplicate|replayed|torn|damaged|empty|missing|invalid|unknown|optional|guard|debounce|throttle|backpressure|truncat\w*|overflow|underflow|round\w*|float\w*|precision|timezone|utc|epoch)\b/i;

function buildLineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineNumberAt(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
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

  const jsxTextSpans = [];
  function collectJsxTextSpans(node) {
    if (node.kind === ts.SyntaxKind.JsxText) {
      jsxTextSpans.push({ start: node.pos, end: node.end });
      return;
    }
    ts.forEachChild(node, collectJsxTextSpans);
  }
  collectJsxTextSpans(sourceFile);

  function isInsideJsxText(pos) {
    let lo = 0;
    let hi = jsxTextSpans.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const span = jsxTextSpans[mid];
      if (pos < span.start) hi = mid - 1;
      else if (pos >= span.end) lo = mid + 1;
      else return true;
    }
    return false;
  }

  function recordRanges(ranges) {
    if (!ranges) return;
    for (const range of ranges) {
      if (range.pos < shebangEnd) continue;
      if (isInsideJsxText(range.pos)) continue;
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
    if (node.kind === ts.SyntaxKind.JsxText) return;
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
        const closeSeq = `"${'#'.repeat(hashes)}`;
        const closeIdx = source.indexOf(closeSeq, j);
        i = closeIdx === -1 ? len : closeIdx + closeSeq.length;
        continue;
      }
    }

    if (ch === '"') {
      i++;
      while (i < len) {
        if (source[i] === '\\') i += 2;
        else if (source[i] === '"') {
          i++;
          break;
        } else i++;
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
        const closeSeq = `"""${'#'.repeat(hashes)}`;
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
        const closeSeq = `"${'#'.repeat(hashes)}`;
        const escSeq = `\\${'#'.repeat(hashes)}`;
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
        if (source[i] === '\\') i += 2;
        else if (source[i] === quote) {
          i++;
          break;
        } else i++;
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
        if (source[i] === '\\') i += 2;
        else if (source[i] === quote) {
          i++;
          break;
        } else i++;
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
        if (source[i] === '\\') i += 2;
        else if (source.startsWith(delim, i)) {
          i += delim.length;
          break;
        } else i++;
      }
      continue;
    }

    i++;
  }

  return comments;
}

function skipShellArithmetic(source, start) {
  const len = source.length;
  let i = start;
  let parenDepth = 0;
  while (i < len) {
    const ch = source[i];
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
        if (source[i] === '\\') i += 2;
        else if (source[i] === '"') {
          i++;
          break;
        } else i++;
      }
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) {
        parenDepth--;
        i++;
        continue;
      }
      if (source[i + 1] === ')') {
        return i + 2;
      }
      i++;
      continue;
    }
    i++;
  }
  return len;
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

  const pendingHeredocs = [];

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
        if (source[i] === '\\') i += 2;
        else if (source[i] === '"') {
          i++;
          break;
        } else i++;
      }
      continue;
    }

    if (ch === '$' && source[i + 1] === '(' && source[i + 2] === '(') {
      i = skipShellArithmetic(source, i + 3);
      continue;
    }

    if (ch === '(' && source[i + 1] === '(') {
      const prev = source[i - 1];
      const canStartArith =
        i === 0 ||
        prev === '\n' ||
        prev === '\r' ||
        prev === ' ' ||
        prev === '\t' ||
        prev === ';' ||
        prev === '&' ||
        prev === '|' ||
        prev === '!';
      if (canStartArith) {
        i = skipShellArithmetic(source, i + 2);
        continue;
      }
    }

    if (ch === '$' && source[i + 1] === '{') {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (source[i] === '\\') i += 2;
        else if (source[i] === '$' && source[i + 1] === '{') {
          depth++;
          i += 2;
        } else if (source[i] === '}') {
          depth--;
          i++;
        } else i++;
      }
      continue;
    }

    if (ch === '<' && source[i + 1] === '<') {
      if (source[i + 2] === '<') {
        i += 3;
        continue;
      }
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
          if (source[j] === '\\' && j + 1 < len) j++;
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
        i === 0 ||
        prev === '\n' ||
        prev === '\r' ||
        prev === ' ' ||
        prev === '\t' ||
        prev === ';' ||
        prev === '&' ||
        prev === '|' ||
        prev === '(' ||
        prev === ')';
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
        if (source[i] === quote && source[i + 1] === quote) i += 2;
        else if (source[i] === quote) {
          i++;
          break;
        } else i++;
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

function isDocComment(comment, language) {
  const { text, isBlock } = comment;
  if (language === 'rust' || language === 'swift') {
    if (!isBlock) return text.startsWith('///') || text.startsWith('//!');
    return (
      (text.startsWith('/**') || text.startsWith('/*!')) &&
      !/^\/\*+\/$/.test(text)
    );
  }
  if (language === 'js' || language === 'c' || language === 'css') {
    return isBlock && text.startsWith('/**') && !/^\/\*+\/$/.test(text);
  }
  return false;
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
  if (raw.startsWith('///') || raw.startsWith('//!')) {
    return raw.slice(3).trim();
  }
  if (raw.startsWith('//')) {
    return raw.slice(2).trim();
  }
  if (raw.startsWith('/*') && raw.endsWith('*/')) {
    return raw
      .slice(2, -2)
      .replace(/^[*!]+/, '')
      .split('\n')
      .map((line) => line.replace(/^\s*\*\s?/, '').trim())
      .join('\n')
      .trim();
  }
  return raw.trim();
}

function hasWorkaroundMarker(text) {
  return WORKAROUND_CASE_SENSITIVE_MARKERS.test(text) || WORKAROUND_PROSE_RE.test(text);
}

function hasIssueReference(text, language) {
  if (EXPLICIT_ISSUE_REF_RE.test(text)) return true;
  if (language === 'css') return false;
  return BARE_ISSUE_REF_RE.test(text);
}

function extractDirectiveText(comment, language) {
  const { inner, isBlock, isDoc } = comment;
  if (!inner) return null;
  if (language === 'js') {
    if (JS_NON_SUPPRESSION_DIRECTIVE_RE.test(inner) || JS_SUPPRESSION_RE.test(inner)) {
      return inner;
    }
    if (isBlock) {
      const lines = inner
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const lastLine = lines[lines.length - 1] ?? '';
      if (/^@ts-(?:ignore|expect-error)\b/.test(lastLine)) {
        return lastLine;
      }
    }
    return null;
  }
  if (isDoc) return null;
  if (language === 'python') {
    return PYTHON_NON_SUPPRESSION_DIRECTIVE_RE.test(inner) || PYTHON_SUPPRESSION_RE.test(inner)
      ? inner
      : null;
  }
  if (language === 'shell') return SHELL_DIRECTIVE_RE.test(inner) ? inner : null;
  if (language === 'swift') return SWIFT_DIRECTIVE_RE.test(inner) ? inner : null;
  if (language === 'css') return CSS_DIRECTIVE_RE.test(inner) ? inner : null;
  return null;
}

function isDividerLine(inner) {
  if (!inner) return false;
  return DIVIDER_PURE_RE.test(inner) || DIVIDER_BANNER_RE.test(inner);
}

function inspectSuppression(inner, language, prevLineTrimmed) {
  if (language === 'js') {
    if (/^@ts-(?:ignore|nocheck)\b/.test(inner)) {
      const reason = inner.replace(/^@ts-(?:ignore|nocheck)\b/, '').replace(/^[\s:-]+/, '').trim();
      return {
        problem:
          'Replace `@ts-ignore`/`@ts-nocheck` with a real type fix or `@ts-expect-error <reason>`.',
        reason,
      };
    }
    if (/^@ts-expect-error\b/.test(inner)) {
      const reason = inner.replace(/^@ts-expect-error\b/, '').replace(/^[\s:-]+/, '').trim();
      return {
        problem: reason.length < 6 ? 'Explain why `@ts-expect-error` is required.' : null,
        reason,
      };
    }
    if (/^(?:oxlint|eslint)-disable(?:-next-line|-line)?\b/.test(inner)) {
      const reason = inner.match(/\s--\s+([\s\S]+)$/)?.[1]?.trim() ?? '';
      return {
        problem:
          reason.length < 4
            ? 'Add an inline `-- <reason>` explanation or fix the suppressed rule.'
            : null,
        reason,
      };
    }
  }
  if (language === 'python') {
    if (PYTHON_SUPPRESSION_RE.test(inner)) {
      const reason =
        inner.match(/\s--\s+([\s\S]+)$/)?.[1]?.trim() ??
        inner.match(/\s#\s*([\s\S]+)$/)?.[1]?.trim() ??
        '';
      return {
        problem:
          reason.length < 4
            ? 'Explain why the Python lint/type suppression is required (e.g. `# <reason>`).'
            : null,
        reason,
      };
    }
  }
  if (language === 'shell' && /^shellcheck\s+disable=/.test(inner)) {
    const inlineReason = inner.match(/#\s*([\s\S]+)$/)?.[1]?.trim() ?? '';
    const hasPrevComment =
      prevLineTrimmed.startsWith('#') &&
      !prevLineTrimmed.startsWith('#!') &&
      !SHELL_DIRECTIVE_RE.test(prevLineTrimmed.replace(/^#+\s*/, ''));
    return {
      problem:
        inlineReason.length < 4 && !hasPrevComment
          ? 'Explain why `shellcheck disable=...` is required on the preceding comment line.'
          : null,
      reason: inlineReason,
    };
  }
  return { problem: null, reason: '' };
}

function isCommentedOutCodeLine(line, language) {
  const t = line.trim();
  if (!t || t.startsWith('`') || /^https?:\/\//i.test(t)) return false;
  if (language === 'js' && JS_CODE_LINE_RE.test(t)) return true;
  if (language === 'rust' && RUST_CODE_LINE_RE.test(t)) return true;
  if (language === 'python' && PYTHON_CODE_LINE_RE.test(t)) return true;
  if ((language === 'swift' || language === 'c') && SWIFT_C_CODE_LINE_RE.test(t)) return true;
  if (
    (language === 'js' || language === 'rust' || language === 'c' || language === 'swift') &&
    GENERIC_CALL_STMT_RE.test(t)
  ) {
    return true;
  }
  return false;
}

function splitIdentifierWords(text) {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word.length >= 2);
}

function restatesNextLine(commentText, nextLine) {
  if (!nextLine) return false;
  if (commentText.length > 70) return false;
  if (commentText.includes(';') || commentText.includes(':')) return false;
  if (/\b\d+\.\w+/.test(commentText)) return false;
  if (WHY_SIGNAL_RE.test(commentText)) return false;

  const trimmedNext = nextLine.trim();
  if (
    !trimmedNext ||
    trimmedNext.startsWith('//') ||
    trimmedNext.startsWith('#') ||
    trimmedNext.startsWith('/*') ||
    trimmedNext.startsWith('--') ||
    trimmedNext === '}' ||
    trimmedNext === '};' ||
    trimmedNext === ');' ||
    trimmedNext === '],' ||
    /=\s*\/[^/*]/.test(trimmedNext)
  ) {
    return false;
  }

  const allCommentWords = splitIdentifierWords(commentText);
  const startsWithActionVerb =
    allCommentWords.length >= 2 && NARRATION_ACTION_VERBS.has(allCommentWords[0]);

  const commentWords = allCommentWords.filter((word) => !NARRATION_STOP_WORDS.has(word));
  const nextWords = splitIdentifierWords(trimmedNext);
  if (nextWords.length === 0) return false;
  const nextWordSet = new Set(nextWords);

  if (startsWithActionVerb && commentWords.length === 1) {
    const verb = allCommentWords[0].replace(/s$/, '');
    const obj = commentWords[0];
    const objInNext =
      nextWordSet.has(obj) ||
      (obj.length >= 3 && nextWords.some((nw) => nw.includes(obj) || obj.includes(nw)));
    const verbInNext =
      nextWordSet.has(verb) ||
      (verb.length >= 3 && nextWords.some((nw) => nw.startsWith(verb))) ||
      (verb === 'increment' && /\+\+|\+=\s*1\b/.test(trimmedNext)) ||
      (verb === 'decrement' && /--|-=\s*1\b/.test(trimmedNext)) ||
      (verb === 'set' && /(?<![=!<>])=(?!=)/.test(trimmedNext));
    if (objInNext && verbInNext) return true;
  }

  if (commentWords.length < 2 || commentWords.length > 6) return false;

  let matched = 0;
  for (const word of commentWords) {
    if (
      nextWordSet.has(word) ||
      (word.length >= 3 && nextWords.some((nw) => nw.includes(word) || word.includes(nw)))
    ) {
      matched++;
    }
  }
  return matched / commentWords.length >= 0.85;
}

function makePreview(raw) {
  return raw.replace(/\s+/g, ' ').trim().slice(0, 110);
}

function groupComments(enriched, language) {
  const groups = [];
  for (const comment of enriched) {
    if (comment.isShebang) continue;
    const directiveText = extractDirectiveText(comment, language);
    const isDir = directiveText !== null;
    const isDiv = !comment.isDoc && !comment.isBlock && isDividerLine(comment.inner);
    const prev = groups[groups.length - 1];
    const canMerge =
      !comment.isBlock &&
      !comment.isTrailing &&
      !isDir &&
      !isDiv &&
      prev &&
      !prev.isBlock &&
      !prev.isTrailing &&
      !prev.isDirective &&
      !prev.isDivider &&
      prev.isDoc === comment.isDoc &&
      prev.endLine + 1 === comment.startLine;

    if (canMerge) {
      prev.endLine = comment.endLine;
      prev.items.push(comment);
    } else {
      groups.push({
        isDoc: comment.isDoc,
        isBlock: comment.isBlock,
        isTrailing: comment.isTrailing,
        isDirective: isDir,
        directiveText,
        isDivider: isDiv,
        startLine: comment.startLine,
        endLine: comment.endLine,
        items: [comment],
      });
    }
  }
  return groups;
}

export function auditSource(source, filePath) {
  if (isExcludedFile(filePath)) return [];
  const language = languageForFile(filePath);
  if (!language) return [];

  const rawComments = extractComments(source, filePath);
  if (rawComments.length === 0) return [];

  const lineStarts = buildLineStarts(source);
  const lines = source.split('\n');

  const enriched = rawComments.map((c) => {
    const startLine = lineNumberAt(lineStarts, c.start);
    const endLine = lineNumberAt(lineStarts, Math.max(c.start, c.end - 1));
    const lineStartOffset = lineStarts[startLine - 1] ?? 0;
    const before = source.slice(lineStartOffset, c.start).trim();
    return {
      ...c,
      startLine,
      endLine,
      isTrailing: before.length > 0,
      isDoc: isDocComment(c, language),
      inner: stripCommentDelimiters(c.text, language),
    };
  });

  const groups = groupComments(enriched, language);
  const violations = [];

  function push(rule, line, message, rawText) {
    violations.push({
      rule,
      file: filePath,
      line,
      message,
      preview: makePreview(rawText),
    });
  }

  for (const group of groups) {
    const first = group.items[0];
    const joinedInner = group.items.map((item) => item.inner).join('\n').trim();
    const firstRaw = first.text;

    if (group.isDirective) {
      const prevLineTrimmed = (lines[group.startLine - 2] ?? '').trim();
      const directiveText = group.directiveText ?? first.inner;
      const { problem, reason } = inspectSuppression(directiveText, language, prevLineTrimmed);
      if (problem) {
        push('comment/unexplained-suppression', group.startLine, problem, firstRaw);
      }
      const extraPrefix =
        group.isBlock && directiveText !== joinedInner
          ? joinedInner.slice(0, joinedInner.lastIndexOf(directiveText)).trim()
          : '';
      const textToAudit = [extraPrefix, reason].filter(Boolean).join('\n');
      if (textToAudit) {
        const cleanText = textToAudit
          .replace(URL_GLOBAL_RE, ' ')
          .replace(INLINE_CODE_SPAN_RE, ' ');
        if (hasWorkaroundMarker(cleanText)) {
          push('comment/workaround', group.startLine, RULES['comment/workaround'], firstRaw);
        }
        if (hasIssueReference(cleanText, language)) {
          push('comment/issue-reference', group.startLine, RULES['comment/issue-reference'], firstRaw);
        }
      }
      continue;
    }

    if (group.isDivider) {
      push('comment/divider', group.startLine, RULES['comment/divider'], firstRaw);
      continue;
    }

    if (!joinedInner) {
      if (!group.isDoc) {
        push(
          'comment/futile-narration',
          group.startLine,
          'Remove empty comment.',
          firstRaw,
        );
      }
      continue;
    }

    if (group.isBlock && !group.isDoc) {
      const blockLines = joinedInner.split('\n').map((l) => l.trim()).filter(Boolean);
      if (blockLines.length > 0 && blockLines.every((l) => isDividerLine(l))) {
        push('comment/divider', group.startLine, RULES['comment/divider'], firstRaw);
        continue;
      }
    }

    const withoutUrls = joinedInner.replace(URL_GLOBAL_RE, ' ').trim();
    if (!withoutUrls) continue;

    if (SAFETY_PREFIX_RE.test(withoutUrls)) continue;

    const proseForMarkers = withoutUrls.replace(INLINE_CODE_SPAN_RE, ' ');

    if (hasWorkaroundMarker(proseForMarkers)) {
      const matchItem =
        group.items.find((item) => {
          const clean = item.inner
            .replace(URL_GLOBAL_RE, ' ')
            .replace(INLINE_CODE_SPAN_RE, ' ');
          return hasWorkaroundMarker(clean);
        }) ?? first;
      push(
        'comment/workaround',
        matchItem.startLine,
        RULES['comment/workaround'],
        matchItem.text,
      );
    }

    if (hasIssueReference(proseForMarkers, language)) {
      const matchItem =
        group.items.find((item) =>
          hasIssueReference(
            item.inner.replace(URL_GLOBAL_RE, ' ').replace(INLINE_CODE_SPAN_RE, ' '),
            language,
          ),
        ) ?? first;
      push(
        'comment/issue-reference',
        matchItem.startLine,
        RULES['comment/issue-reference'],
        matchItem.text,
      );
    }

    if (group.isDoc) continue;

    const nextLineAfterGroup = (lines[group.endLine] ?? '').trim();
    const documentsRegex = /=\s*\/[^/*]|Regex::new\b/.test(nextLineAfterGroup);
    const codeItem = documentsRegex
      ? undefined
      : group.items.find((item) =>
          item.inner
            .replace(URL_GLOBAL_RE, ' ')
            .split('\n')
            .some((line) => isCommentedOutCodeLine(line, language)),
        );
    if (codeItem) {
      push(
        'comment/commented-out-code',
        codeItem.startLine,
        RULES['comment/commented-out-code'],
        codeItem.text,
      );
      continue;
    }

    if (group.items.length === 1 && !group.isBlock) {
      if (CLOSING_BRACE_LABEL_RE.test(withoutUrls)) {
        push(
          'comment/futile-narration',
          group.startLine,
          'Remove closing-brace label comment.',
          firstRaw,
        );
        continue;
      }
      if (!group.isTrailing) {
        const strippedLabel = withoutUrls.replace(/[:.\-—]+$/, '').trim();
        if (GENERIC_SECTION_LABEL_RE.test(strippedLabel)) {
          push(
            'comment/futile-narration',
            group.startLine,
            'Remove generic section-label comment.',
            firstRaw,
          );
          continue;
        }
        const nextLine = lines[group.endLine] ?? '';
        if (restatesNextLine(withoutUrls, nextLine)) {
          push(
            'comment/futile-narration',
            group.startLine,
            'Remove comment that only restates the following line.',
            firstRaw,
          );
        }
      }
    }
  }

  return violations;
}

export function collectCounts(violations) {
  const counts = {};
  for (const v of violations) {
    counts[v.rule] ??= {};
    counts[v.rule][v.file] = (counts[v.rule][v.file] ?? 0) + 1;
  }
  const sorted = {};
  for (const rule of Object.keys(counts).sort()) {
    sorted[rule] = {};
    for (const file of Object.keys(counts[rule]).sort()) {
      sorted[rule][file] = counts[rule][file];
    }
  }
  return sorted;
}

export function risenViolations(violations, rises) {
  const risen = new Set(rises.map((entry) => `${entry.lint}\u0000${entry.file}`));
  return violations.filter((v) => risen.has(`${v.rule}\u0000${v.file}`));
}

export function formatViolation(v) {
  return `  ${v.file}:${v.line}  ${v.rule}\n      ${v.preview}\n      ${v.message}`;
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

function scanFiles(root, files) {
  const violations = [];
  for (const relPath of files) {
    const fullPath = join(root, relPath);
    if (!existsSync(fullPath)) continue;
    const source = readFileSync(fullPath, 'utf8');
    violations.push(...auditSource(source, relPath));
  }
  return violations;
}

function gitStdout(root, args) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function gitRefExists(root, spec) {
  try {
    execFileSync('git', ['cat-file', '-e', spec], {
      cwd: root,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

export function resolveBaseRef(root, explicitBaseRef) {
  if (explicitBaseRef) return explicitBaseRef;
  return gitStdout(root, ['merge-base', 'origin/main', 'HEAD']) ?? gitStdout(root, ['rev-parse', '--verify', 'HEAD']);
}

export function readBaseBaseline(root, baseRef, { requireRef = false } = {}) {
  if (!baseRef) return null;
  if (!gitRefExists(root, `${baseRef}^{commit}`)) {
    if (requireRef) {
      throw new Error(`Base revision not found in git history: ${baseRef}`);
    }
    return null;
  }
  if (!gitRefExists(root, `${baseRef}:comment-baseline.json`)) {
    return null;
  }
  const raw = execFileSync('git', ['show', `${baseRef}:comment-baseline.json`], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return JSON.parse(raw);
}

function printSummary(violations) {
  const byRule = totals(collectCounts(violations));
  console.log('Totals by rule:');
  console.table(byRule);

  const byArea = {};
  for (const v of violations) {
    const parts = v.file.split('/');
    const area =
      parts[0] === 'src' && parts[1] === 'components'
        ? 'src/components/'
        : parts[0] === 'src-tauri'
          ? `src-tauri/${parts[1] ?? ''}/`
          : parts.length > 1
            ? `${parts[0]}/`
            : '(root)';
    byArea[area] = (byArea[area] ?? 0) + 1;
  }
  const sortedAreas = Object.fromEntries(
    Object.entries(byArea).sort((a, b) => b[1] - a[1]),
  );
  console.log('Totals by area:');
  console.table(sortedAreas);
}

function parseArgs(argv) {
  let update = false;
  let summary = false;
  let listMode = false;
  let listRule = '';
  let dir = null;
  let baseRef = '';
  const explicitFiles = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--update') {
      update = true;
    } else if (arg === '--summary') {
      summary = true;
    } else if (arg === '--list') {
      listMode = true;
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        listRule = argv[++i];
      }
    } else if (arg.startsWith('--list=')) {
      listMode = true;
      listRule = arg.slice('--list='.length);
    } else if (arg === '--dir') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        return { error: 'Missing directory argument after --dir.' };
      }
      dir = argv[++i];
    } else if (arg.startsWith('--dir=')) {
      const value = arg.slice('--dir='.length);
      if (!value) return { error: 'Missing directory argument after --dir=.' };
      dir = value;
    } else if (arg === '--base-ref') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        return { error: 'Missing git revision argument after --base-ref.' };
      }
      baseRef = argv[++i];
    } else if (arg.startsWith('--base-ref=')) {
      const value = arg.slice('--base-ref='.length);
      if (!value) return { error: 'Missing git revision argument after --base-ref=.' };
      baseRef = value;
    } else if (arg.startsWith('--')) {
      return { error: `Unknown option: ${arg}` };
    } else {
      explicitFiles.push(arg);
    }
  }

  return { update, summary, listMode, listRule, dir, baseRef, explicitFiles, error: null };
}

export function runCli(argv, options = {}) {
  const root = options.root ?? projectRoot;
  const activeBaselinePath = options.baselinePath ?? join(root, 'comment-baseline.json');
  const envBaseRef = (options.env?.COMMENT_AUDIT_BASE_REF ?? process.env.COMMENT_AUDIT_BASE_REF ?? '').trim();

  const parsed = parseArgs(argv);
  if (parsed.error) {
    console.error(parsed.error);
    return 1;
  }

  const { update, summary, listMode, listRule, dir, baseRef: cliBaseRef, explicitFiles } = parsed;

  if (update && (dir !== null || explicitFiles.length > 0 || listMode || summary)) {
    console.error(
      'Cannot combine --update with --dir, --list, --summary, or explicit file arguments; run without scope filters to update comment-baseline.json.',
    );
    return 1;
  }

  let files = explicitFiles.length > 0 ? explicitFiles : listTrackedFiles(root);
  if (dir !== null) {
    files = files.filter((file) => file.startsWith(dir));
  }

  const violations = scanFiles(root, files);

  if (summary) {
    printSummary(violations);
    return 0;
  }

  if (listMode) {
    const filtered = listRule ? violations.filter((v) => v.rule === listRule) : violations;
    for (const v of filtered) console.log(formatViolation(v));
    console.log(`\n${filtered.length} violation(s) found.`);
    return 0;
  }

  if (dir !== null) {
    for (const v of violations) console.log(formatViolation(v));
    console.log(`\n${violations.length} violation(s) in ${dir}.`);
    return 0;
  }

  if (explicitFiles.length > 0) {
    if (violations.length > 0) {
      for (const v of violations) console.error(formatViolation(v));
      console.error(`\nComment audit failed: ${violations.length} violation(s) in checked file(s).`);
      return 1;
    }
    console.log(`Comment audit passed (${files.length} file(s) checked).`);
    return 0;
  }

  const explicitBaseRef = cliBaseRef || envBaseRef;
  const baseRef = options.baseRef !== undefined ? options.baseRef : resolveBaseRef(root, explicitBaseRef);
  let baseBaseline = null;
  if ('baseBaseline' in options) {
    baseBaseline = options.baseBaseline;
  } else {
    try {
      baseBaseline = readBaseBaseline(root, baseRef, { requireRef: Boolean(cliBaseRef) });
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }

  const current = collectCounts(violations);

  if (update) {
    const existingBaseline = existsSync(activeBaselinePath)
      ? JSON.parse(readFileSync(activeBaselinePath, 'utf8'))
      : null;

    if (existingBaseline !== null) {
      const { rises } = compareCounts(current, existingBaseline);
      if (rises.length > 0) {
        console.error(
          'Refusing to update comment-baseline.json: these counts rose above the existing baseline.',
        );
        for (const entry of rises) {
          console.error(`  ${entry.lint}  ${entry.file}  ${entry.baseline} -> ${entry.current}`);
        }
        console.error('\nViolations in the files that rose:');
        for (const v of risenViolations(violations, rises)) console.error(formatViolation(v));
        console.error('\nFix the new comment violations instead of raising comment-baseline.json.');
        return 1;
      }
    }

    if (baseBaseline !== null) {
      const { rises: baseRises } = compareCounts(current, baseBaseline);
      if (baseRises.length > 0) {
        console.error(
          `Refusing to update comment-baseline.json: these counts rose above base revision (${baseRef}).`,
        );
        for (const entry of baseRises) {
          console.error(`  ${entry.lint}  ${entry.file}  ${entry.baseline} -> ${entry.current}`);
        }
        console.error('\nViolations in the files that rose:');
        for (const v of risenViolations(violations, baseRises)) console.error(formatViolation(v));
        console.error('\nFix the new comment violations instead of raising comment-baseline.json.');
        return 1;
      }
    }

    writeFileSync(activeBaselinePath, `${JSON.stringify(current, null, 2)}\n`);
    console.log('Wrote comment-baseline.json');
    console.table(totals(current));
    return 0;
  }

  const baseline = existsSync(activeBaselinePath)
    ? JSON.parse(readFileSync(activeBaselinePath, 'utf8'))
    : {};
  const baselineRises = baseBaseline ? compareCounts(baseline, baseBaseline).rises : [];
  const { rises, drops } = compareCounts(current, baseline);

  if (baselineRises.length > 0) {
    console.error(
      `Comment audit ratchet failed: comment-baseline.json raised counts above base revision (${baseRef}).`,
    );
    for (const entry of baselineRises) {
      console.error(`  ${entry.lint}  ${entry.file}  ${entry.baseline} -> ${entry.current}`);
    }
    console.error('\nRestore comment-baseline.json and fix the violations instead.');
    if (rises.length === 0) return 1;
  }

  if (rises.length > 0) {
    console.error('Comment audit ratchet failed: these counts rose above comment-baseline.json.');
    for (const entry of rises) {
      console.error(`  ${entry.lint}  ${entry.file}  ${entry.baseline} -> ${entry.current}`);
    }
    console.error('\nViolations in the files that rose:');
    for (const v of risenViolations(violations, rises)) console.error(formatViolation(v));
    console.error(
      '\nFix the new comment violations instead of raising comment-baseline.json. See AGENTS.md.',
    );
    return 1;
  }

  if (drops.length > 0) {
    const removed = drops.reduce((sum, entry) => sum + entry.baseline - entry.current, 0);
    console.log(
      `${removed} comment violation(s) fixed since the baseline. ` +
        'Lock them in with `bun run lint:comments:update`.',
    );
  }

  console.log(`Comment audit ratchet passed (${files.length} files checked).`);
  return 0;
}

function main(argv) {
  return runCli(argv, { root: projectRoot, baselinePath });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(main(process.argv.slice(2)));
}
