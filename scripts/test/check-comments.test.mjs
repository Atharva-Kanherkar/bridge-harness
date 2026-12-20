import assert from 'node:assert/strict';
import test from 'node:test';

import {
  findDisallowedComments,
  stripDisallowedComments,
} from '../check-comments.mjs';

test('js/ts: blocks prose comments and keeps URL and mandatory directives', () => {
  const input = [
    '#!/usr/bin/env node',
    '// @vitest-environment jsdom',
    '// https://github.com/example/dep/issues/42',
    '// prose comment to remove',
    '/* block prose */',
    '/** jsdoc prose */',
    '// oxlint-disable-next-line bridge/button-standard',
    '// @ts-expect-error intentional mismatch',
    '/// <reference types="vite/client" />',
    'const errText = String(err); // raw-error: wire envelope',
    'const url = "https://example.com // not a comment";',
    'const re = /https?:\\/\\/foo/;',
    'const tpl = `hello // not a comment ${/* inner */ 1}`;',
    'export function f(x: number) {',
    '  return/*sep*/x + 1; // trailing prose',
    '}',
    '',
  ].join('\n');

  const violations = findDisallowedComments(input, 'sample.ts');
  assert.equal(violations.length, 6);

  const stripped = stripDisallowedComments(input, 'sample.ts');
  assert.equal(findDisallowedComments(stripped, 'sample.ts').length, 0);
  assert.match(stripped, /^#!\/usr\/bin\/env node/);
  assert.match(stripped, /\/\/ @vitest-environment jsdom/);
  assert.match(stripped, /\/\/ https:\/\/github\.com\/example\/dep\/issues\/42/);
  assert.match(stripped, /\/\/ oxlint-disable-next-line bridge\/button-standard/);
  assert.match(stripped, /\/\/ @ts-expect-error intentional mismatch/);
  assert.match(stripped, /\/\/\/ <reference types="vite\/client" \/>/);
  assert.match(stripped, /\/\/ raw-error: wire envelope/);
  assert.match(stripped, /const url = "https:\/\/example\.com \/\/ not a comment";/);
  assert.match(stripped, /const re = \/https\?:\\\/\\\/foo\/;/);
  assert.match(stripped, /const tpl = `hello \/\/ not a comment \$\{ 1\}`;/);
  assert.match(stripped, /return x \+ 1;/);
  assert.doesNotMatch(stripped, /prose comment/);
  assert.doesNotMatch(stripped, /trailing prose/);
});

test('tsx: removes JSX comment expressions without touching JSX text', () => {
  const input = [
    'export function View() {',
    '  return (',
    '    <div>',
    '      {/* remove this jsx comment */}',
    '      {/* https://react.dev/reference/react */}',
    "      <p>Don't touch https://example.com // literal text</p>",
    '    </div>',
    '  );',
    '}',
    '',
  ].join('\n');

  const violations = findDisallowedComments(input, 'View.tsx');
  assert.equal(violations.length, 1);

  const stripped = stripDisallowedComments(input, 'View.tsx');
  assert.equal(findDisallowedComments(stripped, 'View.tsx').length, 0);
  assert.doesNotMatch(stripped, /remove this jsx comment/);
  assert.doesNotMatch(stripped, /\{\s*\}/);
  assert.match(stripped, /\{\/\* https:\/\/react\.dev\/reference\/react \*\/\}/);
  assert.match(stripped, /<p>Don't touch https:\/\/example\.com \/\/ literal text<\/p>/);
});

test('rust: handles doc comments, nested block comments, raw strings, and lifetimes', () => {
  const input = [
    '//! module doc',
    '/// item doc',
    '// https://doc.rust-lang.org/std/',
    '/* outer /* nested */ still comment */',
    'pub fn parse<\'a>(s: &\'a str) -> &\'a str {',
    '    let raw = r#"// not a comment /* also not */"#;',
    '    let ch = \'/\';',
    '    let _ = (raw, ch); // trailing',
    '    s',
    '}',
    '',
  ].join('\n');

  const violations = findDisallowedComments(input, 'lib.rs');
  assert.equal(violations.length, 4);

  const stripped = stripDisallowedComments(input, 'lib.rs');
  assert.equal(findDisallowedComments(stripped, 'lib.rs').length, 0);
  assert.match(stripped, /\/\/ https:\/\/doc\.rust-lang\.org\/std\//);
  assert.match(stripped, /let raw = r#"\/\/ not a comment \/\* also not \*\/"#;/);
  assert.match(stripped, /pub fn parse<'a>\(s: &'a str\) -> &'a str \{/);
  assert.doesNotMatch(stripped, /module doc/);
  assert.doesNotMatch(stripped, /item doc/);
  assert.doesNotMatch(stripped, /nested/);
});

test('swift: handles nested block comments, extended strings, and swift-tools-version', () => {
  const input = [
    '// swift-tools-version: 5.9',
    '// remove me',
    '/* a /* b */ c */',
    'let s = #"// keep inside extended string"#',
    'let m = """',
    '// keep inside multiline',
    '"""',
    '',
  ].join('\n');

  const violations = findDisallowedComments(input, 'Package.swift');
  assert.equal(violations.length, 2);

  const stripped = stripDisallowedComments(input, 'Package.swift');
  assert.equal(findDisallowedComments(stripped, 'Package.swift').length, 0);
  assert.match(stripped, /\/\/ swift-tools-version: 5\.9/);
  assert.match(stripped, /let s = #"\/\/ keep inside extended string"#/);
  assert.match(stripped, /\/\/ keep inside multiline/);
});

test('css: strips block comments while preserving url() and stylelint directives', () => {
  const input = [
    '/* section header */',
    '/* stylelint-disable-next-line */',
    '/* https://tailwindcss.com/docs */',
    '.hero { background: url("https://example.com/a.png"); }',
    '',
  ].join('\n');

  const violations = findDisallowedComments(input, 'index.css');
  assert.equal(violations.length, 1);

  const stripped = stripDisallowedComments(input, 'index.css');
  assert.equal(findDisallowedComments(stripped, 'index.css').length, 0);
  assert.match(stripped, /stylelint-disable-next-line/);
  assert.match(stripped, /https:\/\/tailwindcss\.com\/docs/);
  assert.match(stripped, /url\("https:\/\/example\.com\/a\.png"\)/);
});

test('python: strips hash comments while preserving shebang, directives, and strings', () => {
  const input = [
    '#!/usr/bin/env python3',
    '# -*- coding: utf-8 -*-',
    '# prose comment',
    'x = 1  # type: ignore',
    's = """',
    '# inside triple quotes',
    '"""',
    'y = "# inside string"  # trailing prose',
    '',
  ].join('\n');

  const violations = findDisallowedComments(input, 'script.py');
  assert.equal(violations.length, 2);

  const stripped = stripDisallowedComments(input, 'script.py');
  assert.equal(findDisallowedComments(stripped, 'script.py').length, 0);
  assert.match(stripped, /^#!\/usr\/bin\/env python3/);
  assert.match(stripped, /# -\*- coding: utf-8 -\*-/);
  assert.match(stripped, /# type: ignore/);
  assert.match(stripped, /# inside triple quotes/);
  assert.match(stripped, /y = "# inside string"$/m);
});

test('shell: preserves shebang, shellcheck, parameter expansion, and heredocs', () => {
  const input = [
    '#!/usr/bin/env bash',
    '# shellcheck disable=SC2086',
    '# prose comment',
    'echo "${foo#bar}" $#',
    'cat <<\'EOF\'',
    '# literal inside heredoc',
    'EOF',
    'echo ok # trailing',
    '',
  ].join('\n');

  const violations = findDisallowedComments(input, 'run.sh');
  assert.equal(violations.length, 2);

  const stripped = stripDisallowedComments(input, 'run.sh');
  assert.equal(findDisallowedComments(stripped, 'run.sh').length, 0);
  assert.match(stripped, /^#!\/usr\/bin\/env bash/);
  assert.match(stripped, /# shellcheck disable=SC2086/);
  assert.match(stripped, /echo "\$\{foo#bar\}" \$#/);
  assert.match(stripped, /# literal inside heredoc/);
  assert.match(stripped, /^echo ok$/m);
});

test('sql: strips line and block comments while preserving strings and URL comments', () => {
  const input = [
    '-- migration note',
    '-- https://www.sqlite.org/pragma.html',
    '/* block note */',
    "SELECT '-- keep me' AS v;",
    '',
  ].join('\n');

  const violations = findDisallowedComments(input, '001.sql');
  assert.equal(violations.length, 2);

  const stripped = stripDisallowedComments(input, '001.sql');
  assert.equal(findDisallowedComments(stripped, '001.sql').length, 0);
  assert.match(stripped, /-- https:\/\/www\.sqlite\.org\/pragma\.html/);
  assert.match(stripped, /SELECT '-- keep me' AS v;/);
});

test('sql: skips immutable pinned cloud migrations while enforcing new ones', () => {
  const input = '-- pinned header\nCREATE TABLE t (id TEXT PRIMARY KEY);\n';

  assert.equal(findDisallowedComments(input, 'cloud/migrations/0001_directory.sql').length, 0);
  assert.equal(stripDisallowedComments(input, 'cloud/migrations/0001_directory.sql'), input);
  assert.equal(findDisallowedComments(input, 'cloud/migrations/0005_owner_assets_pending_owner.sql').length, 0);

  assert.equal(findDisallowedComments(input, 'cloud/migrations/0006_future.sql').length, 1);
  assert.equal(
    stripDisallowedComments(input, 'cloud/migrations/0006_future.sql'),
    'CREATE TABLE t (id TEXT PRIMARY KEY);\n',
  );
});
