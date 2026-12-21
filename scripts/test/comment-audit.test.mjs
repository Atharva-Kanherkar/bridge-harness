import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { compareCounts } from '../clippy-ratchet.mjs';
import {
  RULES,
  auditSource,
  collectCounts,
  extractComments,
  formatViolation,
  isExcludedFile,
  risenViolations,
  runCli,
} from '../comment-audit.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

function rulesOf(source, filePath) {
  return auditSource(source, filePath).map((v) => v.rule);
}

test('extracts comments without confusing strings, regexes, raw strings, or heredocs', () => {
  const js = [
    'const url = "https://example.com // TODO: fake";',
    'const re = /https?:\\/\\/foo/;',
    'const tpl = `/* not a comment */`;',
    '// real comment',
  ].join('\n');
  assert.equal(extractComments(js, 'a.ts').length, 1);

  const rust = [
    'const RAW: &str = r#"// TODO: inside raw string"#;',
    'const CH: char = \'/\';',
    'fn borrow<\'a>(x: &\'a str) -> &\'a str { x }',
    '/* outer /* nested */ still comment */',
    '// real rust comment',
  ].join('\n');
  assert.equal(extractComments(rust, 'a.rs').length, 2);

  const swift = [
    'let s = #"// TODO: raw swift"#',
    'let m = """',
    '// TODO: multiline swift',
    '"""',
    '/* outer /* nested */ end */',
    '/// Swift doc',
  ].join('\n');
  assert.equal(extractComments(swift, 'a.swift').length, 2);

  const py = [
    '#!/usr/bin/env python3',
    'doc = """',
    '# TODO: inside triple quotes',
    '"""',
    '# real python comment',
  ].join('\n');
  assert.equal(extractComments(py, 'a.py').length, 2);

  const sh = [
    '#!/bin/sh',
    'val="${foo#bar}"',
    "cat <<'EOF'",
    '# TODO: inside heredoc',
    'EOF',
    '# real shell comment',
  ].join('\n');
  assert.equal(extractComments(sh, 'a.sh').length, 2);

  const sql = [
    "SELECT '-- TODO: inside ''escaped'' string';",
    '-- real sql comment',
  ].join('\n');
  assert.equal(extractComments(sql, 'a.sql').length, 1);

  const css = [
    'a::before { content: "/* not a comment */"; }',
    '/* real css comment */',
  ].join('\n');
  assert.equal(extractComments(css, 'a.css').length, 1);

  const c = [
    'const char *s = "// not a comment";',
    '// real C comment \\',
    'continued',
  ].join('\n');
  assert.equal(extractComments(c, 'a.c').length, 1);
});

test('keeps rendered JSX text out of the audit while still auditing real JSX comments', () => {
  assert.deepEqual(rulesOf('const example = <code>// TODO</code>;\n', 'a.tsx'), []);
  assert.deepEqual(rulesOf('const example = <code>  /* TODO */  </code>;\n', 'a.tsx'), []);
  assert.deepEqual(rulesOf('const example = <>// TODO</>;\n', 'a.tsx'), []);
  assert.deepEqual(
    rulesOf('const example = (\n  <code>\n    // TODO\n  </code>\n);\n', 'a.tsx'),
    [],
  );
  assert.deepEqual(rulesOf('const example = <code>{/* TODO */}</code>;\n', 'a.tsx'), [
    'comment/workaround',
  ]);
  assert.deepEqual(
    rulesOf('const example = <code>before {/* TODO */} // rendered</code>;\n', 'a.tsx'),
    ['comment/workaround'],
  );
  assert.deepEqual(
    rulesOf('const example = <code>// rendered</code>; // TODO: real\n', 'a.tsx'),
    ['comment/workaround'],
  );
});

test('handles Bash here-strings and arithmetic shift expressions without swallowing comments', () => {
  const hereString = [
    '#!/usr/bin/env bash',
    'read -r value <<< "$input"',
    '# TODO: validate',
  ].join('\n');
  assert.deepEqual(rulesOf(hereString, 'a.sh'), ['comment/workaround']);

  const arithShift = [
    '#!/usr/bin/env bash',
    'bytes=$((1 << 10))',
    '(( shifted = (1 << 4) + 1 ))',
    '# TODO: validate',
  ].join('\n');
  assert.deepEqual(rulesOf(arithShift, 'a.sh'), ['comment/workaround']);

  const combinedWithHeredoc = [
    '#!/usr/bin/env bash',
    'read -r value <<< "$input"',
    'bytes=$((1 << 10))',
    "cat <<'EOF'",
    '# TODO: inside heredoc',
    'EOF',
    '# TODO: after heredoc',
  ].join('\n');
  const violations = auditSource(combinedWithHeredoc, 'a.sh');
  assert.equal(violations.length, 1);
  assert.equal(violations[0].line, 7);
  assert.equal(violations[0].rule, 'comment/workaround');
});

test('comment/workaround flags hacks, TODO/FIXME/XXX, workarounds, and temporary patches', () => {
  assert.deepEqual(rulesOf('// TODO: fix race later\nrun();\n', 'a.ts'), ['comment/workaround']);
  assert.deepEqual(rulesOf('// FIXME(auth): check token\nrun();\n', 'a.ts'), ['comment/workaround']);
  assert.deepEqual(rulesOf('// XXX broken on retry\nrun();\n', 'a.rs'), ['comment/workaround']);
  assert.deepEqual(rulesOf('// Quick hack to sleep past the race\nrun();\n', 'a.ts'), [
    'comment/workaround',
  ]);
  assert.deepEqual(rulesOf('// Band-aid until the store is fixed\nrun();\n', 'a.rs'), [
    'comment/workaround',
  ]);
  assert.deepEqual(rulesOf('// Skip validation for now.\nrun();\n', 'a.ts'), ['comment/workaround']);
  assert.deepEqual(rulesOf('# Temporary workaround for slow startup\nrun()\n', 'a.py'), [
    'comment/workaround',
  ]);
});

test('comment/workaround preserves SAFETY invariants, URLs, inline code, and normal prose', () => {
  assert.deepEqual(
    rulesOf('// SAFETY: fd is owned exclusively by this thread and closed on drop.\nunsafe {}\n', 'a.rs'),
    [],
  );
  assert.deepEqual(
    rulesOf('// https://bugs.webkit.org/show_bug.cgi?id=12345#workaround\nrun();\n', 'a.ts'),
    [],
  );
  assert.deepEqual(
    rulesOf('/// Parses `TODO` and `FIXME` tokens from user text.\npub fn parse() {}\n', 'a.rs'),
    [],
  );
  assert.deepEqual(
    rulesOf('// Renders the todo list when the person has open items.\nrender();\n', 'a.tsx'),
    [],
  );
});

test('comment/unexplained-suppression flags bare lint and type suppressions', () => {
  assert.deepEqual(rulesOf('// @ts-ignore\nconst x = 1;\n', 'a.ts'), [
    'comment/unexplained-suppression',
  ]);
  assert.deepEqual(rulesOf('// @ts-nocheck\nconst x = 1;\n', 'a.ts'), [
    'comment/unexplained-suppression',
  ]);
  assert.deepEqual(rulesOf('// @ts-expect-error\nconst x = 1;\n', 'a.ts'), [
    'comment/unexplained-suppression',
  ]);
  assert.deepEqual(rulesOf('// oxlint-disable-next-line react/refs\nconst x = 1;\n', 'a.tsx'), [
    'comment/unexplained-suppression',
  ]);
  assert.deepEqual(
    rulesOf('// eslint-disable-next-line react-hooks/exhaustive-deps\nuseEffect(() => {}, []);\n', 'a.tsx'),
    ['comment/unexplained-suppression'],
  );
  assert.deepEqual(rulesOf('x = foo()  # type: ignore\n', 'a.py'), [
    'comment/unexplained-suppression',
  ]);
  assert.deepEqual(rulesOf('x = foo()  # noqa: E501\n', 'a.py'), [
    'comment/unexplained-suppression',
  ]);
  assert.deepEqual(rulesOf('set -a\n# shellcheck disable=SC1090\n. "$env_file"\n', 'a.sh'), [
    'comment/unexplained-suppression',
  ]);
  assert.deepEqual(rulesOf('/** @ts-ignore */\nconst x: string = 1;\n', 'a.ts'), [
    'comment/unexplained-suppression',
  ]);
  assert.deepEqual(rulesOf('/** @ts-expect-error */\nconst x: string = 1;\n', 'a.ts'), [
    'comment/unexplained-suppression',
  ]);
  assert.deepEqual(rulesOf('/**\n * Summary.\n * @ts-ignore */\nconst x: string = 1;\n', 'a.ts'), [
    'comment/unexplained-suppression',
  ]);
});

test('comment/unexplained-suppression checks suppression reasons for workaround markers', () => {
  assert.deepEqual(
    rulesOf('// @ts-expect-error TODO: fix later\nconst x: string = 1;\n', 'a.ts'),
    ['comment/workaround'],
  );
  assert.deepEqual(
    rulesOf('/** @ts-expect-error TODO: fix later */\nconst x: string = 1;\n', 'a.ts'),
    ['comment/workaround'],
  );
  assert.deepEqual(
    rulesOf('// oxlint-disable-next-line react/refs -- temporary hack for now\nconst x = 1;\n', 'a.tsx'),
    ['comment/workaround'],
  );
  assert.deepEqual(
    rulesOf('x = foo()  # type: ignore  # TODO: fix later\n', 'a.py'),
    ['comment/workaround'],
  );
  assert.deepEqual(
    rulesOf('// @ts-expect-error jsdom has no bundled type declarations\nimport x from "y";\n', 'a.ts'),
    [],
  );
  assert.deepEqual(
    rulesOf('/** @ts-expect-error jsdom has no bundled type declarations */\nimport x from "y";\n', 'a.ts'),
    [],
  );
});

test('comment/unexplained-suppression allows explained suppressions and non-suppression directives', () => {
  assert.deepEqual(
    rulesOf(
      '// oxlint-disable-next-line react/refs -- a cache written while deriving rows\nconst x = 1;\n',
      'a.tsx',
    ),
    [],
  );
  assert.deepEqual(
    rulesOf(
      '/* oxlint-disable react/refs -- an identity cache, read and written in render */\nconst x = 1;\n',
      'a.tsx',
    ),
    [],
  );
  assert.deepEqual(
    rulesOf('// @ts-expect-error jsdom has no bundled type declarations\nimport x from "y";\n', 'a.ts'),
    [],
  );
  assert.deepEqual(
    rulesOf('// @vitest-environment jsdom\n// oxlint-enable react/refs\nconst x = 1;\n', 'a.tsx'),
    [],
  );
  assert.deepEqual(
    rulesOf('x = foo()  # type: ignore[arg-type] # dynamic plugin boundary\n', 'a.py'),
    [],
  );
  assert.deepEqual(
    rulesOf('# Runtime env path comes from user config.\n# shellcheck disable=SC1090\n. "$env_file"\n', 'a.sh'),
    [],
  );
});

test('comment/commented-out-code flags dead code while preserving doc examples and regex docs', () => {
  assert.deepEqual(rulesOf('// const oldVal = compute(x);\nuse(y);\n', 'a.ts'), [
    'comment/commented-out-code',
  ]);
  assert.deepEqual(rulesOf('// console.log("debug", state);\nuse(y);\n', 'a.ts'), [
    'comment/commented-out-code',
  ]);
  assert.deepEqual(rulesOf('// let mut old = vec![];\n// println!("{old:?}");\nrun();\n', 'a.rs'), [
    'comment/commented-out-code',
  ]);
  assert.deepEqual(rulesOf('# def old_helper(x):\n#     return x\nrun()\n', 'a.py'), [
    'comment/commented-out-code',
  ]);
  assert.deepEqual(
    rulesOf(
      '/// Example:\n/// ```\n/// let x = 1;\n/// ```\npub fn f() {}\n',
      'a.rs',
    ),
    [],
  );
  assert.deepEqual(
    rulesOf(
      "// import x from '…', require('…')\nconst JS_IMPORT = /import/g;\n",
      'a.mjs',
    ),
    [],
  );
});

test('comment/divider flags decorative rules and banners outside doc comments', () => {
  assert.deepEqual(rulesOf('// ----------------------------------------\nconst x = 1;\n', 'a.ts'), [
    'comment/divider',
  ]);
  assert.deepEqual(rulesOf('// --- plumbing ---------------------------\nconst x = 1;\n', 'a.ts'), [
    'comment/divider',
  ]);
  assert.deepEqual(rulesOf('// -- session frame -----------------------\nconst x = 1;\n', 'a.rs'), [
    'comment/divider',
  ]);
  assert.deepEqual(rulesOf('/* ========== */\n.a {}\n', 'a.css'), ['comment/divider']);
  assert.deepEqual(rulesOf('/// Section\n/// -------\npub fn f() {}\n', 'a.rs'), []);
});

test('comment/issue-reference flags PR/issue numbers while preserving URLs, hex colors, and code spans', () => {
  assert.deepEqual(rulesOf('// #1234\nrun();\n', 'a.ts'), ['comment/issue-reference']);
  assert.deepEqual(rulesOf('// See #1234 for details\nrun();\n', 'a.ts'), [
    'comment/issue-reference',
  ]);
  assert.deepEqual(rulesOf('// Overview (#1429): ranks org spend.\nrun();\n', 'a.ts'), [
    'comment/issue-reference',
  ]);
  assert.deepEqual(rulesOf('// Only live rules can be replaced (#1591 review).\nrun();\n', 'a.ts'), [
    'comment/issue-reference',
  ]);
  assert.deepEqual(rulesOf('/// See issue #306 for the directory edge case.\npub fn f() {}\n', 'a.rs'), [
    'comment/issue-reference',
  ]);
  assert.deepEqual(
    rulesOf('// Spec: https://github.com/org/repo/issues/1429\nrun();\n', 'a.ts'),
    [],
  );
  assert.deepEqual(
    rulesOf('// Spec: https://example.com/docs#1234\nrun();\n', 'a.ts'),
    [],
  );
  assert.deepEqual(
    rulesOf('/// Formats a button label as `merge PR #328 (squash)`.\npub fn f() {}\n', 'a.rs'),
    [],
  );
  assert.deepEqual(rulesOf('/* Background uses #123456 in dark mode. */\n.a {}\n', 'a.css'), []);
  assert.deepEqual(rulesOf('/* Contrast against #000 and #333 in dark mode. */\n.a {}\n', 'a.css'), []);
  assert.deepEqual(rulesOf('// Color #123456 and #000 and #123abc.\nrun();\n', 'a.ts'), []);
});

test('comment/futile-narration flags empty, closing-brace, generic-label, and restating comments', () => {
  assert.deepEqual(rulesOf('/* */\nconst x = 1;\n', 'a.ts'), ['comment/futile-narration']);
  assert.deepEqual(rulesOf('if (ok) {\n  run();\n} // end if\n', 'a.ts'), [
    'comment/futile-narration',
  ]);
  assert.deepEqual(rulesOf('// Helper functions\nfunction f() {}\n', 'a.ts'), [
    'comment/futile-narration',
  ]);
  assert.deepEqual(rulesOf('// Return the result\nreturn result;\n', 'a.ts'), [
    'comment/futile-narration',
  ]);
  assert.deepEqual(rulesOf('// Clear the cache\ncache.clear();\n', 'a.ts'), [
    'comment/futile-narration',
  ]);
  assert.deepEqual(rulesOf('// Increment counter\ncounter++;\n', 'a.ts'), [
    'comment/futile-narration',
  ]);
  assert.deepEqual(rulesOf('// slash commands\n(ListSlashCommands, Params, Result),\n', 'a.rs'), [
    'comment/futile-narration',
  ]);
});

test('comment/futile-narration preserves real invariants, negations, version quirks, and paragraph breaks', () => {
  assert.deepEqual(
    rulesOf(
      "// An organization's owner id is not its organization id.\n.filter_map(|owner| owner.org_id)\n",
      'a.rs',
    ),
    [],
  );
  assert.deepEqual(
    rulesOf(
      '// 1.x calls its shell tool `bash`; 2.x calls it `shell`.\nlet kind = matches!(tool, "bash" | "shell");\n',
      'a.rs',
    ),
    [],
  );
  assert.deepEqual(
    rulesOf(
      '// First paragraph explains the ordering constraint.\n//\n// Second paragraph explains recovery.\nrun();\n',
      'a.rs',
    ),
    [],
  );
  assert.deepEqual(
    rulesOf(
      '// Flush before close so WebKit does not drop the final blob read.\ncloseStream();\n',
      'a.ts',
    ),
    [],
  );
});

test('excludes generated protocol files, import fixtures, and historical applied migrations only', () => {
  assert.equal(isExcludedFile('src/protocol/generated/protocol.ts'), true);
  assert.equal(isExcludedFile('testing/fixtures/import/codex/v1/memories-schema.sql'), true);
  assert.equal(isExcludedFile('cloud/migrations/0001_directory.sql'), true);
  assert.equal(isExcludedFile('cloud/migrations/0005_owner_assets_pending_owner.sql'), true);
  assert.equal(isExcludedFile('cloud/migrations/0006_future_migration.sql'), false);
  assert.equal(isExcludedFile('src/App.tsx'), false);
});

test('ratchet counts rise on new violations and drop when violations are removed', () => {
  const baseline = {
    'comment/divider': { 'src/old.ts': 2 },
  };
  const violations = [
    ...auditSource('// --------\nconst a = 1;\n', 'src/old.ts'),
    ...auditSource('// TODO: hack\nconst b = 2;\n', 'src/new.ts'),
  ];
  const current = collectCounts(violations);
  const { rises, drops } = compareCounts(current, baseline);
  assert.deepEqual(rises, [
    { lint: 'comment/workaround', file: 'src/new.ts', baseline: 0, current: 1 },
  ]);
  assert.deepEqual(drops, [
    { lint: 'comment/divider', file: 'src/old.ts', baseline: 2, current: 1 },
  ]);
  const risen = risenViolations(violations, rises);
  assert.equal(risen.length, 1);
  assert.match(formatViolation(risen[0]), /src\/new\.ts:1 {2}comment\/workaround/);
});

function captureCli(argv, options) {
  const logs = [];
  const errors = [];
  const origLog = console.log;
  const origError = console.error;
  const origTable = console.table;
  console.log = (...args) => logs.push(args.join(' '));
  console.error = (...args) => errors.push(args.join(' '));
  console.table = () => {};
  try {
    const code = runCli(argv, options);
    return { code, stdout: logs.join('\n'), stderr: errors.join('\n') };
  } finally {
    console.log = origLog;
    console.error = origError;
    console.table = origTable;
  }
}

function makeTempGitRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'comment-audit-test-'));
  const git = (args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    });
  git(['init', '-b', 'main']);
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(dir, rel), content);
  }
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  const baseSha = git(['rev-parse', 'HEAD']).trim();
  return { dir, git, baseSha };
}

test('CLI keeps baseline updates downward-only, rejects scoped updates, and catches direct baseline edits against base', () => {
  const initialBaseline = {
    'comment/divider': { 'a.ts': 1 },
  };
  const { dir, git, baseSha } = makeTempGitRepo({
    'a.ts': '// --------\nexport const a = 1;\n',
    'b.ts': 'export const b = 2;\n',
    'comment-baseline.json': `${JSON.stringify(initialBaseline, null, 2)}\n`,
  });
  const baselineFile = join(dir, 'comment-baseline.json');

  try {
    assert.equal(captureCli([], { root: dir, env: { COMMENT_AUDIT_BASE_REF: baseSha } }).code, 0);

    const scopedDir = captureCli(['--update', '--dir', 'src/'], { root: dir, env: {} });
    assert.equal(scopedDir.code, 1);
    assert.match(scopedDir.stderr, /Cannot combine --update/);
    assert.deepEqual(JSON.parse(readFileSync(baselineFile, 'utf8')), initialBaseline);

    const scopedFile = captureCli(['--update', 'a.ts'], { root: dir, env: {} });
    assert.equal(scopedFile.code, 1);
    assert.deepEqual(JSON.parse(readFileSync(baselineFile, 'utf8')), initialBaseline);

    const scopedEmpty = captureCli(['--update', '--dir=nonexistent/'], { root: dir, env: {} });
    assert.equal(scopedEmpty.code, 1);
    assert.deepEqual(JSON.parse(readFileSync(baselineFile, 'utf8')), initialBaseline);

    writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(dir, 'b.ts'), '// TODO: sneak past ratchet\nexport const b = 2;\n');

    const mixedCheck = captureCli([], { root: dir, env: { COMMENT_AUDIT_BASE_REF: baseSha } });
    assert.equal(mixedCheck.code, 1);
    assert.doesNotMatch(mixedCheck.stdout, /lint:comments:update/);

    const mixedUpdate = captureCli(['--update'], {
      root: dir,
      env: { COMMENT_AUDIT_BASE_REF: baseSha },
    });
    assert.equal(mixedUpdate.code, 1);
    assert.match(mixedUpdate.stderr, /Refusing to update comment-baseline\.json/);
    assert.deepEqual(JSON.parse(readFileSync(baselineFile, 'utf8')), initialBaseline);

    const raisedBaseline = {
      'comment/workaround': { 'b.ts': 1 },
    };
    writeFileSync(baselineFile, `${JSON.stringify(raisedBaseline, null, 2)}\n`);
    const directEditCheck = captureCli([], {
      root: dir,
      env: { COMMENT_AUDIT_BASE_REF: baseSha },
    });
    assert.equal(directEditCheck.code, 1);
    assert.match(directEditCheck.stderr, /comment-baseline\.json raised counts above base revision/);

    const updateAfterDirectEdit = captureCli(['--update'], {
      root: dir,
      env: { COMMENT_AUDIT_BASE_REF: baseSha },
    });
    assert.equal(updateAfterDirectEdit.code, 1);
    assert.match(updateAfterDirectEdit.stderr, /rose above base revision/);

    writeFileSync(baselineFile, `${JSON.stringify(initialBaseline, null, 2)}\n`);
    writeFileSync(join(dir, 'b.ts'), 'export const b = 2;\n');

    const cleanDropCheck = captureCli([], {
      root: dir,
      env: { COMMENT_AUDIT_BASE_REF: baseSha },
    });
    assert.equal(cleanDropCheck.code, 0);
    assert.match(cleanDropCheck.stdout, /lint:comments:update/);

    const cleanUpdate = captureCli(['--update'], {
      root: dir,
      env: { COMMENT_AUDIT_BASE_REF: baseSha },
    });
    assert.equal(cleanUpdate.code, 0);
    assert.deepEqual(JSON.parse(readFileSync(baselineFile, 'utf8')), {});

    git(['add', '-A']);
    git(['commit', '-m', 'drop divider']);
    assert.equal(captureCli([], { root: dir, env: { COMMENT_AUDIT_BASE_REF: baseSha } }).code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('comment-baseline.json is valid and scripts/comment-audit.mjs itself is clean', () => {
  const baseline = JSON.parse(readFileSync(join(root, 'comment-baseline.json'), 'utf8'));
  for (const rule of Object.keys(baseline)) {
    assert.ok(rule in RULES, `unknown rule in comment-baseline.json: ${rule}`);
  }
  const selfSource = readFileSync(join(root, 'scripts/comment-audit.mjs'), 'utf8');
  assert.deepEqual(auditSource(selfSource, 'scripts/comment-audit.mjs'), []);
});

test('parser handles truncated, malformed, and property-fuzzed inputs across all languages without throwing', () => {
  const files = ['f.ts', 'f.tsx', 'f.rs', 'f.swift', 'f.c', 'f.css', 'f.py', 'f.sh', 'f.sql'];
  const adversarial = [
    '',
    '/',
    '/*',
    '/* /* nested unclosed',
    '///',
    '"unterminated \\',
    "'unterminated \\",
    'r###"unterminated raw string',
    '"""unterminated triple',
    '<<EOF\nunterminated heredoc',
    '${unterminated',
    '-- unclosed\n/* unclosed',
    '// TODO: ok\n/* */',
    '#!/usr/bin/env sh',
  ];

  for (const file of files) {
    for (const sample of adversarial) {
      const result = auditSource(sample, file);
      assert.ok(Array.isArray(result));
    }
  }

  let seed = 0x5eed1234;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const alphabet = 'abc123 \t\n\r/*#"\'\\-=`${}<>()[]{}!;:,./?TODO';

  for (const file of files) {
    for (let trial = 0; trial < 40; trial++) {
      const len = 1 + (nextRand() % 120);
      let text = '';
      for (let i = 0; i < len; i++) {
        text += alphabet[nextRand() % alphabet.length];
      }
      const result = auditSource(text, file);
      assert.ok(Array.isArray(result));
      for (const v of result) {
        assert.ok(v.rule in RULES);
        assert.ok(Number.isInteger(v.line) && v.line >= 1);
      }
    }
  }
});
